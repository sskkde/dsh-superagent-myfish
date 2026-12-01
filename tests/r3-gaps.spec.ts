/**
 * R3 交接清单 A1–A9 缺口收口矩阵（交接 §2.1；对应 J30 映射的 planned 断言）。
 *
 * 覆盖：A2 unknown 核验出口（reconcile/inspectAttempt/deliveryStatus）、A3 task_notice 完整契约投影、
 * A4 per-task 交付约束收窄视图＋扩 manifest 重核授权（含 Approvals 吊销）、A5 direct 轮新输入投递、
 * A6 tokens 结算接线、A7 未决副作用绑定式强制（端到端经真实 Runtime）、A8 配额阈值告警/staging 运维
 * 待办/六态查询/TaskDocument DTO。全部 ISOLATED/MOCK：真实 SQLite/真实文件、无真实 QQ/OV/Jev/模型。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { Artifacts, KV, Outbox, Store, Effects, Engine, executionRefOf } from '../src/index.ts'
import { validateDialogueFinal, executionStateProjection, noticeKindOfState } from '../src/core/replies.ts'
import { Approvals } from '../src/router/approval.ts'
import { digestOf } from '../src/router/tool-profile.ts'
import { DshExecutor } from '../src/executor/dsh.ts'
import type { ArtifactsHost, ArtifactManifestV1, SealedDeliveryRefV1 } from '../src/app/artifacts.ts'
import type { ArtifactPayload, OutboundMessage, Ticket } from '../src/core/index.ts'
import type { SourceInstance } from '../src/sources/kind.ts'
import type { Effects as EffectsType } from '../src/app/effects.ts'
import { startRuntime, feishu } from './fixtures/host.ts'
import { workerSessionId } from '../src/executor/dsh.ts'

const dirs: string[] = []
afterAll(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

// ---- Shared minimal fixtures ----

const ticketOf = (store: Store, id: string): Ticket => store.tickets.get(id)!
const baseTicket = (id: string, overrides: Partial<Ticket> = {}): Ticket => ({
  id, title: 'R3 gaps ticket', decisionId: 'decision-1', channels: [],
  assignments: [], inputs: [], undelivered: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  origin: { triggerId: `trigger-${id}`, triggerIds: [`trigger-${id}`] },
  mandate: { strength: 'explicit', policyVersion: 'p1', basis: { via: 'addressed', addressed: 'direct' }, actor: { source: 'qq', id: '10001' }, scope: 'small' },
  ...overrides,
})

/** A2 rig: a real Store + real Outbox whose source layer never runs (the attempt ledger is driven directly). */
function outboxRig() {
  const stateDir = mkdtempSync(join(tmpdir(), 'r3-gaps-outbox-'))
  dirs.push(stateDir)
  const store = new Store(join(stateDir, 'orchestrator.sqlite'), () => {})
  const effects = new Effects(store, { claim: () => ({ set() {}, release() {}, get: () => ({ state: 'ready' as const, detail: '' }) }) })
  const outbox = new Outbox({
    store, effects,
    sources: { instance: <C extends Record<string, unknown>>(): SourceInstance<C> => ({ id: 'qq', kind: 'qq', enabled: true, config: {} as C }),
      channelAllowed: () => true, send: async () => ({ status: 'sent' as const }), durable: () => true, artifactCapability: () => undefined },
    commands: {} as never, paused: () => false,
  })
  const channel = { source: 'qq', thread: '10001', address: { kind: 'private' as const, conversation_id: '10001' } }
  const artifactMessage = (id: string): OutboundMessage => ({ id, channel, text: '', kind: 'notice',
    artifact: { manifestId: `manifest-${id}`, manifestRevision: 1, packageArtifactId: 'pkg', bytes: 128, packageSha256: 'a'.repeat(64), filename: 'task-x-r1.md', deliveryKey: id, noticeKind: 'terminal' } })
  /** Drives the durable attempt ledger to an UNKNOWN aggregate (as a crash or an unclear submit leaves it). */
  const driveUnknown = (id: string, opts: { resolve?: 'unknown' | 'not_submitted' } = {}) => {
    let attemptId: string | undefined
    store.atomic(() => { attemptId = store.deliveries.begin(id, { payloadSha256: 'a'.repeat(64), targetDigest: 'digest-t' }) })
    const detail = store.deliveries.get(id)!.attempts_detail!
    if (opts.resolve === undefined) store.atomic(() => store.deliveries.maySubmit(id, attemptId!))
    if (opts.resolve === 'not_submitted') store.atomic(() => store.deliveries.resolveAttempt(id, detail[0]!.attempt_id, 'not_submitted', undefined, 'NOT_SUBMITTED'))
    else if (opts.resolve === 'unknown') store.atomic(() => store.deliveries.resolveAttempt(id, detail[0]!.attempt_id, 'unknown', undefined, 'OUTCOME_UNKNOWN'))
    store.atomic(() => store.deliveries.settle(id, 'unknown', true))
  }
  return { store, effects, outbox, channel, artifactMessage, driveUnknown, stateDir }
}

/** A4/A8 rig: a real Store + real Artifacts over a real state directory (the r3-artifacts rig's pattern). */
interface ArtifactRig {
  store: Store
  artifacts: Artifacts
  stateDir: string
  workspace: string
  ticket: Ticket
  published: { ticketId: string; manifestId: string; manifestRevision: number }[]
  expanded: { ticketId: string; manifestId: string; previousManifestId: string; expanded: readonly string[] }[]
  alerts: { exceeded: boolean; archiveBytes: number; limit: number }[]
  approvals: Approvals
  current: { maxFilesPerTask: number; maxTaskBytes: number; archiveQuotaBytes: number }
  authorized: boolean
  /** Writes the durable document onto the ticket's final Report, then runs the real publish effect once. */
  runPublish(body: string, artifacts?: { relative_name: string; mime: string }[], kind?: 'result' | 'status_only'): Promise<void>
}

function artifactRig(constraints?: Ticket['deliveryConstraints']): ArtifactRig {
  const stateDir = mkdtempSync(join(tmpdir(), 'r3-gaps-artifacts-'))
  dirs.push(stateDir)
  const store = new Store(join(stateDir, 'orchestrator.sqlite'), () => {})
  const workspace = join(stateDir, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const ticket = baseTicket('ticket-gaps-1', {
    assignments: [{ id: 'assignment-1', state: 'ended', createdAt: new Date().toISOString(), mode: 'direct',
      report: { state: 'ready', summary: 'done', at: new Date().toISOString(), revision: 1 } }],
    ended: { at: new Date().toISOString(), by: 'executor', outcome: 'completed' }, ledgerRevision: 7,
    ...(constraints !== undefined ? { deliveryConstraints: constraints } : {}),
  })
  store.tickets.save(ticket)
  const rig: ArtifactRig = {
    store, artifacts: undefined as unknown as Artifacts, stateDir, workspace, ticket, published: [], expanded: [], alerts: [],
    current: { maxFilesPerTask: 32, maxTaskBytes: 52_428_800, archiveQuotaBytes: 1_073_741_824 }, authorized: true,
    approvals: undefined as unknown as Approvals,
    runPublish: async () => {},
  }
  // The same authority the Runtime gives its Approvals: the ticket ledger's own KV.
  rig.approvals = new Approvals({ authority: { get: name => store.get(name as never), set: (name, value) => store.set(name as never, value as never), keys: prefix => store.keys(prefix) } })
  let publishHandler: ((payload: { ticketId: string; assignmentId?: string; mode: 'report' | 'status_only'; reason?: string }) => Promise<void>) | undefined
  const effects = { enqueue: () => {}, cancel: () => {}, idle: async () => {},
    handle: (_kind: string, run: (payload: never) => Promise<void>) => { publishHandler = run as never } } as unknown as EffectsType
  const host: ArtifactsHost = {
    store, effects, stateDir, now: () => new Date().toISOString(), workspaceOf: () => workspace,
    // The host's narrowed view, exactly as the Runtime serves it: the acceptance snapshot min'd with the current settings.
    limitsOf: item => {
      const settings = rig.current
      const recorded = item.deliveryConstraints
      return recorded === undefined ? { ...settings } : {
        maxFilesPerTask: Math.min(recorded.maxFilesPerTask, settings.maxFilesPerTask),
        maxTaskBytes: Math.min(recorded.maxTaskBytes, settings.maxTaskBytes),
        archiveQuotaBytes: Math.min(recorded.archiveQuotaBytes, settings.archiveQuotaBytes),
      }
    },
    authorizationHolds: () => rig.authorized,
    onPublished: info => { rig.published.push(info) },
    // The Runtime's exact machine wiring: an expansion revokes the smaller manifest's pending approvals.
    onManifestExpanded: info => {
      rig.expanded.push(info)
      rig.approvals.revokePendingForTicket(info.ticketId)
    },
    onQuotaAlert: info => { rig.alerts.push(info) },
  }
  rig.artifacts = new Artifacts(host)
  rig.runPublish = async (body, artifacts = [], kind = 'result') => {
    const current = store.tickets.get(ticket.id)!
    const assignment = current.assignments[0]!
    assignment.report = { state: kind === 'result' ? 'ready' : 'progress', summary: 'done', at: new Date().toISOString(), revision: 1,
      document: { kind, body, artifacts, document_id: `document-${current.assignments.length}`, execution_outcome: kind === 'result' ? 'ready' : 'progress',
        source_refs: [{ id: current.origin.triggerId, generation: 1 }] } }
    store.tickets.save(current)
    if (publishHandler === undefined) throw new Error('artifact_publish handler not registered')
    await publishHandler({ ticketId: ticket.id, assignmentId: assignment.id, mode: 'report' })
  }
  return rig
}

const publishBody = async (rig: ArtifactRig, body: string, artifacts: { relative_name: string; mime: string }[] = []): Promise<ArtifactManifestV1 | undefined> =>
  await rig.artifacts.publishFromDocument(ticketOf(rig.store, rig.ticket.id), ticketOf(rig.store, rig.ticket.id).assignments[0]!, { kind: 'result', body, artifacts })

// ---- A3: the closed task-notice projection ----

describe('R3 gaps A3: the task-notice contract projection', () => {
  it('[RT19-SCHEMA] execution_state is a deterministic read-only ledger projection, and the D15 kind follows it', () => {
    const ended = (outcome: 'completed' | 'merged' | 'closed' | 'dropped' | 'stopped') =>
      baseTicket('t', { ended: { at: new Date().toISOString(), by: 'executor', outcome } })
    expect(executionStateProjection(ended('completed'))).toBe('completed')
    expect(executionStateProjection(ended('merged'))).toBe('completed')
    expect(executionStateProjection(ended('closed'))).toBe('completed')
    expect(executionStateProjection(ended('stopped'))).toBe('cancelled')
    expect(executionStateProjection(ended('dropped'))).toBe('cancelled')
    const live = (overrides: Partial<Ticket>): Ticket => baseTicket('t', { assignments: [], ...overrides })
    expect(executionStateProjection(live({}))).toBe('queued')
    expect(executionStateProjection(live({ assignments: [{ id: 'a', state: 'running', createdAt: new Date().toISOString() }] }))).toBe('running')
    expect(executionStateProjection(live({ attention: { id: 'a1', question: 'which one?' } }))).toBe('waiting_approval')
    const reportOn = (state: 'blocked' | 'failed' | 'waiting'): Ticket => live({
      assignments: [{ id: 'a', state: 'running', createdAt: new Date().toISOString(), report: { state, summary: 's', at: new Date().toISOString(), revision: 1 } }] })
    expect(executionStateProjection(reportOn('blocked'))).toBe('waiting_approval')
    expect(executionStateProjection(reportOn('failed'))).toBe('failed')
    expect(executionStateProjection(reportOn('waiting'))).toBe('waiting_input')
    // The projection never invents `unknown`; the D15 kind follows the state (document-ready terminals stay terminal).
    expect(executionStateProjection(live({}))).not.toBe('unknown')
    expect(noticeKindOfState('completed')).toBe('terminal')
    expect(noticeKindOfState('cancelled')).toBe('terminal')
    expect(noticeKindOfState('failed')).toBe('important_exception')
    expect(noticeKindOfState('waiting_input')).toBe('needs_input')
    expect(noticeKindOfState('waiting_approval')).toBe('needs_input')
    expect(noticeKindOfState('queued')).toBe('ack')
    expect(noticeKindOfState('queued', true)).toBe('terminal')
    // The full contract projection passes the closed validator; made-up states do not.
    expect(validateDialogueFinal({ kind: 'task_notice', ticketId: 't1', status: 'done', noticeKind: 'terminal', executionState: 'completed',
      publicationState: 'ready', deliveryState: 'sent' })).toMatchObject({ ok: true })
    expect(validateDialogueFinal({ kind: 'task_notice', ticketId: 't1', status: 'running', noticeKind: 'important_exception', executionState: 'unknown' })).toMatchObject({ ok: true })
  })
})

// ---- A2: the unknown verification exit ----

describe('R3 gaps A2: the unknown verification exit (reconcile / inspectAttempt / deliveryStatus)', () => {
  it('[RT16-INSPECT] inspect_attempt returns the durable attempt ledger without mutating it', () => {
    const r = outboxRig()
    r.store.receipts.add(r.artifactMessage('intent-1'))
    r.driveUnknown('intent-1')
    const view = r.outbox.inspectAttempt('intent-1')
    expect(view).toMatchObject({ state: 'unknown', attempts: 1, may_have_submitted: true })
    expect(view?.attempt?.phase).toBe('may_have_submitted')
    // Read-only: a second inspect is identical, and no attempt was resolved by looking.
    expect(r.outbox.inspectAttempt('intent-1')).toEqual(view)
    expect(r.outbox.inspectAttempt('intent-1')?.attempt?.outcome).toBeUndefined()
    expect(r.outbox.inspectAttempt('intent-unknown')).toBeUndefined()
  })

  it('[RT14-RECON] unknown only becomes sent through a matching trusted file_action_ack; non-matching evidence refuses', () => {
    const r = outboxRig()
    r.store.receipts.add(r.artifactMessage('intent-2'))
    r.driveUnknown('intent-2')
    // Evidence without a file id, for an unknown intent, or naming no admissible attempt is refused.
    expect(r.outbox.reconcile('intent-2', { kind: 'file_action_ack', fileId: '  ', verifiedVia: 'get_msg' })).toMatchObject({ ok: false, code: 'EVIDENCE_FILE_ID_REQUIRED' })
    expect(r.outbox.reconcile('intent-none', { kind: 'file_action_ack', fileId: 'F', verifiedVia: 'get_msg' })).toMatchObject({ ok: false, code: 'DELIVERY_INTENT_UNKNOWN' })
    expect(r.outbox.reconcile('intent-2', { kind: 'file_action_ack', fileId: 'F', verifiedVia: 'get_msg', attemptId: 'attempt-nope' })).toMatchObject({ ok: false, code: 'EVIDENCE_ATTEMPT_NOT_ADMISSIBLE' })
    // A text-only intent (no durable ledger) has nothing to reconcile.
    r.store.receipts.add({ id: 'text-1', channel: r.channel, text: 'hi', kind: 'reply' })
    expect(r.outbox.reconcile('text-1', { kind: 'file_action_ack', fileId: 'F', verifiedVia: 'get_msg' })).toMatchObject({ ok: false, code: 'DELIVERY_INTENT_UNKNOWN' })
    // The matching evidence settles unknown → sent, binding the attempt, the level and the real file_id.
    const result = r.outbox.reconcile('intent-2', { kind: 'file_action_ack', fileId: 'FILE-REAL-1', messageId: 'm-1', verifiedVia: 'file_id_recheck' })
    expect(result).toMatchObject({ ok: true, outcome: 'sent' })
    const ledger = r.store.deliveries.get('intent-2')!
    expect(ledger.state).toBe('sent')
    expect(ledger.channel_confirmation).toMatchObject({ level: 'file_action_ack', channel_message_id: 'm-1' })
    expect(ledger.attempts_detail?.[0]).toMatchObject({ outcome: 'confirmed', confirmation: { level: 'file_action_ack', file_id: 'FILE-REAL-1' } })
    expect(ledger.attempts_detail?.[0]?.reason_code).toBe('RECONCILED_VIA_FILE_ID_RECHECK')
    expect(r.store.receipts.get('intent-2')?.status).toBe('sent')
    expect(r.outbox.deliveryStatus('intent-2')).toMatchObject({ state: 'sent', may_have_submitted: true })
    // Already-sent refuses (evidence is for the unknown state, not a replay).
    expect(r.outbox.reconcile('intent-2', { kind: 'file_action_ack', fileId: 'F', verifiedVia: 'get_msg' })).toMatchObject({ ok: false, code: 'DELIVERY_NOT_UNKNOWN' })
    // A provably not-submitted attempt cannot be reinterpreted either.
    r.store.receipts.add(r.artifactMessage('intent-3'))
    r.driveUnknown('intent-3', { resolve: 'not_submitted' })
    r.store.atomic(() => r.store.deliveries.settle('intent-3', 'unknown', false))
    expect(r.outbox.reconcile('intent-3', { kind: 'file_action_ack', fileId: 'F', verifiedVia: 'get_msg' })).toMatchObject({ ok: false, code: 'EVIDENCE_ATTEMPT_NOT_ADMISSIBLE' })
  })

  it('[RT17-STOP] stop_verification marks the disposition without washing the unknown state or re-sending', () => {
    const r = outboxRig()
    r.store.receipts.add(r.artifactMessage('intent-4'))
    r.driveUnknown('intent-4')
    const before = r.store.deliveries.get('intent-4')
    expect(r.outbox.reconcile('intent-4', { kind: 'stop_verification', reason: 'owner decided to stop verifying' })).toMatchObject({ ok: true, outcome: 'verification_stopped' })
    const after = r.store.deliveries.get('intent-4')!
    expect(after.state).toBe('unknown')
    expect(after.verification_stopped).toMatchObject({ reason: 'owner decided to stop verifying' })
    expect(after.attempts_detail).toEqual(before?.attempts_detail)
    expect(r.store.receipts.get('intent-4')?.status).toBe('pending')
    expect(r.outbox.deliveryStatus('intent-4')).toMatchObject({ state: 'unknown', verification_stopped: { reason: 'owner decided to stop verifying' } })
    // Stopping again is refused on a non-unknown state only; on unknown it is idempotent-in-effect but records once.
    expect(r.outbox.reconcile('intent-4', { kind: 'stop_verification', reason: 'again' })).toMatchObject({ ok: true, outcome: 'verification_stopped' })
    expect(r.outbox.reconcile('intent-none', { kind: 'stop_verification', reason: 'x' })).toMatchObject({ ok: false, code: 'DELIVERY_INTENT_UNKNOWN' })
  })

  it('[A8-VIEW] deliveryStatuses lists the six-state views of one ticket\u2019s intents', () => {
    const r = outboxRig()
    const ticket = baseTicket('ticket-gaps-2', { taskChannel: r.channel })
    r.store.tickets.save(ticket)
    const message = { ...r.artifactMessage('intent-5'), ticketId: ticket.id }
    r.store.receipts.add(message)
    r.driveUnknown('intent-5')
    const views = r.outbox.deliveryStatuses(ticket.id)
    expect(views).toHaveLength(1)
    expect(views[0]).toMatchObject({ intent_id: 'intent-5', kind: 'notice', artifact: { filename: 'task-x-r1.md' }, delivery: { state: 'unknown' } })
    expect(r.outbox.deliveryStatuses('ticket-none')).toEqual([])
  })
})

// ---- A4: per-task delivery constraints and the manifest-expansion authorization re-check ----

describe('R3 gaps A4: the per-task delivery constraints view and the expansion re-check', () => {
  it('[RT18-CONSTRAINT] publication uses the per-ticket snapshot narrowed by current settings, never the raw settings', async () => {
    // A snapshot taken at acceptance binds the ticket: widening the deployment defaults never widens it.
    const bound = artifactRig({ maxFilesPerTask: 1, maxTaskBytes: 200, archiveQuotaBytes: 10_000_000 })
    bound.current = { maxFilesPerTask: 64, maxTaskBytes: 52_428_800, archiveQuotaBytes: 1_073_741_824 }
    await expect(publishBody(bound, 'x'.repeat(300))).rejects.toThrow('ARTIFACT_QUOTA_EXCEEDED')
    await expect(publishBody(bound, 'small body', [{ relative_name: 'a.txt', mime: 'text/plain' }, { relative_name: 'b.txt', mime: 'text/plain' }]))
      .rejects.toThrow('ARTIFACT_QUOTA_FILES')
    const manifest = await publishBody(bound, 'fits the bound view')
    expect(manifest).toBeDefined()
    // A legacy ticket without a snapshot falls back to the current settings alone.
    const legacy = artifactRig(undefined)
    legacy.current = { maxFilesPerTask: 32, maxTaskBytes: 100, archiveQuotaBytes: 1_073_741_824 }
    await expect(publishBody(legacy, 'x'.repeat(150))).rejects.toThrow('ARTIFACT_QUOTA_EXCEEDED')
    // A later NARROWING applies to the open ticket too (min of both views).
    bound.current = { maxFilesPerTask: 1, maxTaskBytes: 52_428_800, archiveQuotaBytes: 20 }
    await expect(publishBody(bound, 'y'.repeat(40))).rejects.toThrow('ARTIFACT_QUOTA_EXCEEDED')
  })

  it('[RT18-EXPAND] a manifest expansion re-checks the current authorization and revokes the smaller manifest\u2019s pending approvals', async () => {
    const rig = artifactRig()
    writeFileSync(join(rig.workspace, 'a.txt'), 'first artifact')
    const first = await publishBody(rig, '# v1\n\nfirst body', [{ relative_name: 'a.txt', mime: 'text/plain' }])
    expect(first).toBeDefined()
    writeFileSync(join(rig.workspace, 'b.txt'), 'b')
    // A grant that lapses between the entry check and the expansion re-check fails closed AT the expansion decision point.
    let grantCalls = 0
    const grantAfterFirst = rig.authorized
    rig.authorized = true
    const holdsOriginal = Object.getOwnPropertyDescriptor(rig, 'authorized')
    void holdsOriginal
    // The host re-checks authorization on every call: the first (entry) passes, the second (expansion) fails.
    const flip = { calls: 0 }
    const originalArtifact = rig.artifacts
    const withFlip = new Proxy(rig, {})
    void withFlip
    void originalArtifact
    rig.authorized = grantAfterFirst
    // Drive the flip through a dedicated rig: entry true, expansion false.
    const flipping = artifactRig()
    flipping.authorized = true
    writeFileSync(join(flipping.workspace, 'a.txt'), 'first artifact')
    const flipFirst = await publishBody(flipping, '# v1\n\nfirst body', [{ relative_name: 'a.txt', mime: 'text/plain' }])
    expect(flipFirst).toBeDefined()
    writeFileSync(join(flipping.workspace, 'b.txt'), 'b')
    const artifactHost = flipping.artifacts as unknown as { host: ArtifactsHost }
    const originalHolds = artifactHost.host.authorizationHolds
    artifactHost.host.authorizationHolds = ticket => (flip.calls++ === 0 ? originalHolds(ticket) : false)
    flip.calls = 0 // the entry check passes; the expansion re-check inside the SAME publish fails
    await expect(publishBody(flipping, '# v2\n\nsecond body with one more file', [{ relative_name: 'a.txt', mime: 'text/plain' }, { relative_name: 'b.txt', mime: 'text/plain' }]))
      .rejects.toThrow('ARTIFACT_EXPANSION_UNAUTHORIZED')
    artifactHost.host.authorizationHolds = originalHolds
    // With a live grant the expansion proceeds and the machine-side revocation fires.
    const approvals = flipping.approvals
    const request = approvals.request({ ticketId: flipping.ticket.id, assignmentId: 'assignment-1', ownerEpoch: 1, action: 'deliver',
      argsDigest: 'd', target: 't', audience: 'owner_private', scope: 's', recipient: '10001', manifestDigest: 'old-manifest-digest' })
    expect(approvals.pending(flipping.ticket.id)).toHaveLength(1)
    const second = await publishBody(flipping, '# v2\n\nsecond body with one more file', [{ relative_name: 'a.txt', mime: 'text/plain' }, { relative_name: 'b.txt', mime: 'text/plain' }])
    expect(second?.manifest_revision).toBe(2)
    expect(second?.supersedes_manifest_id).toBe(flipFirst?.manifest_id)
    expect(flipping.expanded).toHaveLength(1)
    expect(flipping.expanded[0]).toMatchObject({ ticketId: flipping.ticket.id, previousManifestId: flipFirst?.manifest_id, expanded: ['b.txt'] })
    // The pending approval granted against the OLD manifest did not survive the expansion.
    expect(approvals.pending(flipping.ticket.id)).toHaveLength(0)
    expect(approvals.consume(request.id, { approvalRef: request.id, ticketId: rig.ticket.id, assignmentId: 'assignment-1', ownerEpoch: 1,
      argsDigest: 'd', target: 't', audience: 'owner_private', action: 'deliver', scope: 's', recipient: '10001', manifestDigest: 'old-manifest-digest' }))
      .toMatchObject({ ok: false, code: 'APPROVAL_REVOKED' })
  })
})

// ---- A7: the binding-form enforcement of unresolved effects ----

describe('R3 gaps A7: unresolved-effect bindings are machine-enforced', () => {
  it('[RT04-BIND] the report keeps well-formed bindings durably, the handoff names them, and the new owner\u2019s matching call is refused', async () => {
    const host = await startRuntime()
    host.runtime.setCoreSource(() => ({ revision: 'core-r1', snapshot: () => ({ revision: 'core-r1', personaRevision: 'p1', diaryRevision: 'd1', moodRevision: 'm1', moodAsOf: null as string | null, audience: 'owner_private' as const, diary: [] as { entry_id: string; at: string; text: string }[], sections: [] }), management: { parse: () => ({ ok: false as const, code: 'NOT_A_COMMAND' }), execute: async () => ({ ok: false as const, code: 'NOT_A_COMMAND' }) } }))
    try {
      const { ticket, sessionId } = await startRuntimeTicket(host)
      const digest = digestOf({ thread: 'github:99', reason: 'watch CI' })
      // A malformed binding is refused at the closed tool schema itself.
      await expect(host.runTool(sessionId, 'orchestrator_report', { state: 'blocked', summary: 'x',
        unresolved_effect_bindings: [{ tool: '', args_digest: 'nothex' }] })).rejects.toThrow()
      // The first owner reports blocked WITH its unresolved binding; it persists durably with that report.
      await host.runTool(sessionId, 'orchestrator_report', { state: 'blocked', summary: 'stuck on the side effect',
        unresolved_effect_bindings: [{ tool: 'orchestrator_thread_follow', args_digest: digest }] })
      const stored = host.runtime.store.tickets.get(ticket.id)!.assignments.at(-1)?.report
      expect(stored?.unresolvedBindings).toEqual([{ tool: 'orchestrator_thread_follow', argsDigest: digest }])
      // A blocked report lets a person retry: the stalled Assignment ends and a NEW one starts under the same mandate.
      host.runtime.engine.retryTicket(ticket.id)
      await host.runtime.idle()
      const retried = host.runtime.store.tickets.get(ticket.id)!
      const assignment2 = retried.assignments.at(-1)!
      expect(assignment2.id).not.toBe(retried.assignments[0]!.id)
      // The NEW owner's session refuses the exact {tool, args} call before any dispatch — and a different call passes.
      const session2 = workerSessionId(ticket.id, assignment2.id)
      await expect(host.runTool(session2, 'orchestrator_thread_follow', { thread: 'github:99', reason: 'watch CI' }))
        .rejects.toThrow(/UNRESOLVED_EFFECT_BOUND.*owner #1/)
      await expect(host.runTool(session2, 'orchestrator_report', { state: 'progress', summary: 'continuing' })).resolves.toMatchObject({ reported: true })
    } finally { await host.stop() }
  })
})

/** The acceptedTicket flow, local to this spec for clarity. */
async function startRuntimeTicket(host: Awaited<ReturnType<typeof startRuntime>>): Promise<{ ticket: Ticket; sessionId: string }> {
  const trigger = feishu('81', '@bot 给我导出这份报告')
  host.runtime.receive(trigger)
  await host.runtime.idle()
  const result = await host.route({ kind: 'accept', trigger_id: trigger.id, title: 'Export the report', worktree_name: 'export-report' })
  await host.runtime.idle()
  const ticket = host.runtime.store.tickets.get((result.ticket as { ticket_id: string }).ticket_id)!
  return { ticket, sessionId: host.acceptedSession(ticket) }
}

// ---- A5: direct-round new-input delivery ----

describe('R3 gaps A5: new inputs reach a direct round\u2019s task session', () => {
  it('[RT24-INPUT] the delivery effect drives a direct owner\u2019s pending inputs into the task session and marks them read', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'r3-gaps-direct-'))
    dirs.push(stateDir)
    const store = new Store(join(stateDir, 'orchestrator.sqlite'), () => {})
    const engine = new Engine({
      repo: store, scope: { scope: () => ({ listened: true, observed: false }) }, policy: () => ({ version: 'p', paused: false,
        gate: () => ({ admissible: false, reason: 'no admission in this test' }), revalidate: () => true, admitsInferred: () => false, evalTimeoutMs: 1000 }),
      assessor: { request: () => {}, release: () => {} }, executor: { start: () => {}, deliver: () => {}, stop: () => {} },
      outbox: { send: () => {}, status: () => undefined, withdraw: () => {} },
    })
    const ticket = baseTicket('ticket-direct-1', {
      assignments: [{ id: 'assignment-1', state: 'running', createdAt: new Date().toISOString(), mode: 'direct', startedAt: new Date().toISOString() }],
    })
    store.tickets.save(ticket)
    // A note Input reaches the ticket the domain way; the direct assignment is its running owner.
    store.atomic(() => engine.note(ticket.id, 'also include the appendix'))
    const withInput = store.tickets.get(ticket.id)!
    expect(withInput.undelivered.length).toBeGreaterThan(0)
    // The executor's direct branch delivers each pending input through the task-session seam, then marks it delivered.
    const deliveredToTask: { ticketId: string; inputId: string; text: string }[] = []
    let reachable = true
    const handlers: Record<string, (payload: never, key: string) => Promise<void> | void> = {}
    new DshExecutor({
      context: {} as never, engine, store, effects: { enqueue: () => {}, handle: (kind: string, run: unknown) => { handlers[kind] = run as never } } as never,
      health: { set: () => {}, get: () => ({ state: 'ready' as const, detail: '' }), claim: () => ({ set: () => {}, release: () => {}, get: () => ({ state: 'ready' as const, detail: '' }) }) } as never,
      machine: { stateDir } as never, lifetime: new AbortController().signal,
      sessions: { ensure: async () => { throw new Error('worker launch must not run for a direct owner') }, prompt: async () => {}, promptedId: () => 'id', relay: () => {}, holds: async () => false } as never,
      closing: () => false, paused: () => false, environment: () => [], sourceLink: async () => ({}), repliedTo: () => undefined,
      deliverToDirectTask: async (ticketId, inputId, text) => {
        if (!reachable) return false
        deliveredToTask.push({ ticketId, inputId, text })
        return true
      },
    })
    await handlers.delivery!({ ticketId: ticket.id } as never, 'key')
    expect(deliveredToTask).toHaveLength(1)
    expect(deliveredToTask[0]!.text).toContain('also include the appendix')
    const settled = store.tickets.get(ticket.id)!
    expect(settled.undelivered).toHaveLength(0)
    const input = settled.inputs.find(item => item.kind === 'note')
    expect(input?.deliveredTo).toBe('assignment-1')
    // Without a reachable task session the inputs keep waiting (never a worker launch fallback).
    store.atomic(() => engine.note(ticket.id, 'and the appendix has two pages'))
    reachable = false
    await handlers.delivery!({ ticketId: ticket.id } as never, 'key2')
    expect(store.tickets.get(ticket.id)!.undelivered.length).toBeGreaterThan(0)
  })
})

// ---- A6: provider usage settlement ----

describe('R3 gaps A6: provider-reported usage settles onto the durable budget', () => {
  it('[RT23-TOKENS] an assistant/message usage event reaches the ticket\u2019s budget; unknown usage stays absent', async () => {
    const host = await startRuntime()
    host.runtime.setCoreSource(() => ({ revision: 'core-r1', snapshot: () => ({ revision: 'core-r1', personaRevision: 'p1', diaryRevision: 'd1', moodRevision: 'm1', moodAsOf: null as string | null, audience: 'owner_private' as const, diary: [] as { entry_id: string; at: string; text: string }[], sections: [] }), management: { parse: () => ({ ok: false as const, code: 'NOT_A_COMMAND' }), execute: async () => ({ ok: false as const, code: 'NOT_A_COMMAND' }) } }))
    try {
      const { ticket, sessionId } = await startRuntimeTicket(host)
      const agent = host.agents.get(sessionId)!
      expect(agent).toBeDefined()
      const agentSession = (agent as unknown as { session: unknown }).session
      const emitUsage = (usage: unknown) => (host.ctx as unknown as { emit: (...args: unknown[]) => void })
        .emit('session/event', agentSession, { type: 'assistant/message', seq: 0, time: 0, surfaceOp: 'append', data: { usage } })
      emitUsage({ inputTokens: 100, outputTokens: 23 })
      expect(host.runtime.store.tickets.get(ticket.id)!.taskBudget?.tokens).toBe(123)
      emitUsage({ totalTokens: 500, inputTokens: 400, outputTokens: 100 })
      expect(host.runtime.store.tickets.get(ticket.id)!.taskBudget?.tokens).toBe(623)
      // Unknown or unusable accounting never records anything (never 0).
      emitUsage(undefined)
      emitUsage({})
      emitUsage({ inputTokens: -5, outputTokens: 5 })
      expect(host.runtime.store.tickets.get(ticket.id)!.taskBudget?.tokens).toBe(623)
      // Usage after the ticket ended belongs to nobody.
      host.runtime.engine.stopTicket(ticket.id, 'done')
      emitUsage({ inputTokens: 10, outputTokens: 10 })
      expect(host.runtime.store.tickets.get(ticket.id)!.taskBudget?.tokens).toBe(623)
    } finally { await host.stop() }
  })
})

// ---- A8: quota alert, staging ops todo, and the full TaskDocument DTO ----

describe('R3 gaps A8: operational surfaces', () => {
  it('[RT22-WARN] crossing the archive-quota threshold raises a one-shot alert that resets after release', async () => {
    const rig = artifactRig()
    rig.current = { maxFilesPerTask: 32, maxTaskBytes: 52_428_800, archiveQuotaBytes: 1000 }
    const first = await publishBody(rig, 'x'.repeat(850))
    expect(first).toBeDefined()
    expect(rig.alerts).toEqual([expect.objectContaining({ exceeded: true, archiveBytes: expect.any(Number), limit: 1000 })])
    expect(rig.artifacts.opsPending().quotaAlert).toMatchObject({ exceeded: true })
    // Still above the threshold: no second alert.
    await publishBody(rig, 'y'.repeat(30))
    expect(rig.alerts).toHaveLength(1)
    // Revoking releases the bytes and resets the alert.
    rig.artifacts.revoke(first!.manifest_id, 'owner revoked')
    expect(rig.alerts.at(-1)).toMatchObject({ exceeded: false })
    expect(rig.artifacts.opsPending().quotaAlert).toMatchObject({ exceeded: false })
  })

  it('[RT20-OPS] a staging cleanup failure is a durable ops todo that a later successful release clears', async () => {
    const rig = artifactRig()
    await rig.runPublish('# body\n')
    const manifest = rig.store.keys(KV.artifacts.manifest.prefix).map(name => rig.store.get(KV.artifacts.manifest(name.slice(KV.artifacts.manifest.prefix.length))))[0]
    expect(manifest).toBeDefined()
    const staged: SealedDeliveryRefV1 = rig.artifacts.prepareDelivery(manifest!.manifest_id, 'attempt-1', 'intent-1')
    expect(rig.artifacts.opsPending().stagingCleanupFailed).toEqual([])
    // A directory squatting on the staging path makes the release fail; the failure is visible and durable.
    rmSync(staged.stagingPath, { force: true })
    mkdirSync(staged.stagingPath, { recursive: true })
    writeFileSync(join(staged.stagingPath, 'occupied'), 'x')
    const failed = rig.artifacts.releaseStage(staged.stagingId)
    expect(failed).toMatchObject({ released: false, cleanup_failed: true })
    const pending = rig.artifacts.opsPending().stagingCleanupFailed
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({ staging_id: staged.stagingId })
    // Once the obstacle is gone, a successful release clears the todo.
    rmSync(staged.stagingPath, { recursive: true, force: true })
    expect(rig.artifacts.releaseStage(staged.stagingId)).toMatchObject({ released: true })
    expect(rig.artifacts.opsPending().stagingCleanupFailed).toEqual([])
  })

  it('[RT21-DTO] the TaskDocument metadata view carries the full contract DTO and never a body or a path', async () => {
    const rig = artifactRig()
    writeFileSync(join(rig.workspace, 'a.txt'), 'registered artifact bytes')
    await rig.runPublish('# Result\n\nbody', [{ relative_name: 'a.txt', mime: 'text/plain' }])
    const manifest = rig.published.at(-1)
    expect(manifest).toBeDefined()
    const view = rig.artifacts.inspect(manifest!.manifestId)!
    expect(view).toMatchObject({
      schema_version: 1, document_kind: 'result', execution_outcome: 'ready',
      manifest_id: manifest!.manifestId, manifest_revision: 1, ticket_id: rig.ticket.id,
      audience: 'owner_private', publication: 'ready', created_at: expect.any(String), manifest_sha256: expect.any(String),
    })
    expect(view.document_id).toBe(manifest!.manifestId)
    expect(view.artifact_ids).toEqual(view.entries.map(entry => entry.artifact_id))
    expect(view.source_refs.length).toBeGreaterThan(0)
    // One registered artifact ships as a bounded ZIP package; a lone report would be the raw Markdown.
    expect(view.package).toMatchObject({ filename: expect.stringMatching(/^task-.+\.zip$/), mime: 'application/zip' })
    // RT21's teeth: metadata only — no body, no filesystem path anywhere in the view.
    expect(JSON.stringify(view)).not.toContain('body')
    expect(JSON.stringify(view)).not.toContain(rig.stateDir)
    expect(JSON.stringify(view)).not.toContain('stagingPath')
    // A changed content publishes a NEW revision that supersedes the old manifest, visible through the same view.
    const withFacts = await publishBody(rig, '# Result v2\n\nbody two')
    const view2 = rig.artifacts.inspect(withFacts!.manifest_id)!
    expect(view2.supersedes_manifest_id).toBe(manifest!.manifestId)
    expect(view2.manifest_revision).toBe(2)
    // A revoked manifest reads as denied through the same view; an unknown one is indistinguishable from no-permission.
    rig.artifacts.revoke(withFacts!.manifest_id, 'revoked for the DTO test')
    expect(rig.artifacts.inspect(withFacts!.manifest_id)?.publication).toBe('revoked')
    expect(rig.artifacts.inspect('manifest-none')).toBeUndefined()
  })
})
