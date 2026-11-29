/** R4/R5 sealed-file approval: canonical owner ingress, exact durable binding, atomic one-Outbox enqueue and crash-safe UNKNOWN. */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Effects } from '../src/app/effects.ts'
import { Outbox } from '../src/app/outbox.ts'
import { Store, type Receipt } from '../src/app/store.ts'
import { createMyFishFileGate, consumeMyFishFileApproval, requestMyFishFileApproval } from '../src/app/myfish-file-gate.ts'
import { KV } from '../src/kv.ts'
import { Approvals } from '../src/router/approval.ts'
import type { ArtifactManifestV1 } from '../src/app/artifacts.ts'
import type { Trigger, Ticket } from '../src/core/index.ts'
import type { Commands } from '../src/infra/commands.ts'

const OWNER = '10001'
const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
const approvalId = 'a'.repeat(32)
const manifestId = 'manifest-approved-1'
const intentId = approvalId
const packageSha256 = 'b'.repeat(64)
const manifestDigest = 'c'.repeat(64)
const channel = { source: 'qq', thread: OWNER, address: { conversation_id: OWNER, kind: 'private' as const } }
const execution = { ticketId: 'ticket-1', assignmentId: 'assignment-1', ownerEpoch: 1 }
const fileDelivery = {
  intentId, channel, manifestId, manifestRevision: 1, packageArtifactId: 'package-1', bytes: 212,
  packageSha256, filename: 'sealed-result-r1.md', deliveryKey: intentId, noticeKind: 'terminal' as const,
}
const dirsFor = () => { const dir = mkdtempSync(join(tmpdir(), 'myfish-file-approval-')); dirs.push(dir); return dir }
const authority = (store: Store) => ({
  get: (name: string): unknown => store.get(name as never),
  set: (name: string, value: unknown): void => { store.set(name as never, value as never) },
  keys: (prefix: string): string[] => store.keys(prefix),
})
const ticketOf = (): Ticket => {
  const at = '2026-11-29T00:00:00.000Z'
  return {
    id: execution.ticketId, title: 'sealed file task', decisionId: 'decision-1', channels: [], inputs: [], undelivered: [],
    assignments: [{ id: execution.assignmentId, state: 'ended', createdAt: at, mode: 'direct',
      report: { state: 'ready', summary: 'complete', at, revision: 1, document: { kind: 'result', body: 'sealed body', artifacts: [] } } }],
    createdAt: at, updatedAt: at, origin: { triggerId: 'origin-event', triggerIds: ['origin-event'] },
    ended: { at, by: 'executor', outcome: 'completed' }, ledgerRevision: 3,
    mandate: { strength: 'explicit', policyVersion: 'p1', basis: { via: 'addressed', addressed: 'direct' },
      actor: { source: 'qq', id: OWNER }, scope: `qq:private:${OWNER}` },
    taskChannel: channel,
  }
}
const manifestOf = (): ArtifactManifestV1 => ({
  schema_version: 1, manifest_id: manifestId, manifest_revision: 1, ticket_id: execution.ticketId,
  origin: { kind: 'ledger_status', ticket_id: execution.ticketId, ledger_revision: 3,
    last_execution: { ticket_id: execution.ticketId, assignment_id: execution.assignmentId, owner_epoch: execution.ownerEpoch } }, subject_id: execution.ticketId,
  audience: 'owner_private', entries: [], manifest_sha256: manifestDigest, created_at: '2026-11-29T00:00:00.000Z',
})
function triggerOf(id: string, decision: 'approve' | 'reject' = 'approve', actorId = OWNER): Trigger {
  return {
    id, source: 'qq', threads: [{ source: 'qq', id: OWNER }], actor: { source: 'qq', id: actorId }, human: true,
    addressed: 'direct', at: '2026-11-29T00:01:00.000Z',
    text: `${decision === 'approve' ? '批准' : '拒绝'} ${approvalId}`,
    channel: { source: 'qq', thread: OWNER, address: { conversation_id: OWNER, kind: 'private' } },
    meta: { injected: false, replayed: false, audience: { kind: 'owner_private' }, approval: { id: approvalId, decision } },
  }
}
function originTriggerOf(kind: 'private' | 'group' = 'private'): Trigger {
  const conversationId = kind === 'private' ? OWNER : '20001'
  return {
    id: 'origin-event', source: 'qq', threads: [{ source: 'qq', id: conversationId }],
    actor: { source: 'qq', id: OWNER }, human: true, addressed: 'direct', at: '2026-11-29T00:00:00.000Z', text: 'create task',
    channel: { source: 'qq', thread: conversationId, address: { conversation_id: conversationId, kind } }, meta: {},
  }
}
function rig(options: { originKind?: 'private' | 'group' } = {}) {
  const store = new Store(join(dirsFor(), 'store.sqlite'))
  const clock = { now: '2026-11-29T00:00:00.000Z' }
  const approvals = new Approvals({ authority: authority(store), now: () => clock.now, ttlMs: 60_000 })
  store.tickets.save(ticketOf())
  store.triggers.save(originTriggerOf(options.originKind))
  store.set(KV.router.channelPolicy, { owner_ids: [OWNER], allowed_groups: options.originKind === 'group' ? ['20001'] : [] })
  const manifest = manifestOf()
  store.set(KV.artifacts.manifest(manifestId), manifest)
  store.set(KV.artifacts.publication(manifestId), { manifest_id: manifestId, state: 'ready', at: manifest.created_at })
  store.set(KV.artifacts.package(manifestId), {
    package_artifact_id: fileDelivery.packageArtifactId, sha256: packageSha256, bytes: fileDelivery.bytes,
    filename: fileDelivery.filename, mime: 'text/markdown',
  })
  const input = { ticketId: execution.ticketId, execution, recipient: OWNER, manifestDigest, fileDelivery }
  const issued = requestMyFishFileApproval(approvals, input)
  if (!issued.ok) throw new Error(issued.code)
  return { store, clock, approvals, request: issued.request, gate: createMyFishFileGate(store, { ownerId: () => OWNER, now: () => clock.now }) }
}
function canonicalIngress(store: Store, trigger: Trigger): void {
  store.triggers.save(trigger)
  store.channelReceive.put({ event_key: trigger.id, payload_sha256: 'd'.repeat(64), args_digest: '', trigger_id: trigger.id,
    audience: { kind: 'owner_private' }, received_at_ms: Date.parse(trigger.at) })
}
function outboxOf(store: Store, gate: ReturnType<typeof createMyFishFileGate>, sends: OutboundMessageLike[], stagedBytes = fileDelivery.bytes) {
  const board = { claim: () => ({ set() { }, release() { }, get: () => ({ state: 'ready' as const, detail: '' }) }) }
  const effects = new Effects(store, board, () => Date.now())
  const sources = {
    instance: () => ({ id: 'qq', kind: 'qq', enabled: true, config: {} }),
    channelAllowed: () => true,
    durable: () => true,
    artifactCapability: () => ({ file_enabled: true, staging_modes: ['local_path'], allowed_mime: ['.md'], verified_max_file_bytes: 65_536 }),
    send: async (message: OutboundMessageLike) => { sends.push(message); return { status: 'sent' as const, file_id: `file-${sends.length}` } },
  }
  const outbox = new Outbox({ store, effects, sources: sources as never, commands: {} as Commands, paused: () => false,
    artifactGate: { verifyIntent: gate.verifyIntent, close: () => { } },
    artifacts: { prepareDelivery: (_manifest, attempt, id) => ({ manifestId, manifestRevision: 1,
      packageArtifactId: fileDelivery.packageArtifactId, bytes: stagedBytes, packageSha256, filename: fileDelivery.filename,
      mime: 'text/markdown', stagingId: `stage-${attempt}`, stagingPath: `/tmp/${id}`, expiresAt: '2026-11-29T00:10:00.000Z' }),
      releaseStage: () => ({ released: true }) },
  })
  return { outbox, effects }
}
type OutboundMessageLike = Pick<Receipt, 'id' | 'channel' | 'artifact' | 'ticketId' | 'execution'> & { text?: string }
function consume(r: ReturnType<typeof rig>, trigger: Trigger = triggerOf('approve-event-1'), stagedBytes = fileDelivery.bytes) {
  canonicalIngress(r.store, trigger)
  const sends: OutboundMessageLike[] = []
  const { outbox, effects } = outboxOf(r.store, r.gate, sends, stagedBytes)
  const result = consumeMyFishFileApproval({ store: r.store, approvals: r.approvals, outbox, trigger, approvalId,
    decision: (trigger.meta.approval as { decision: 'approve' | 'reject' }).decision, ownerId: OWNER, now: () => r.clock.now })
  return { result, sends, outbox, effects }
}

describe('MyFish sealed-file owner approval', () => {
  it('keeps a pre-approval artifact off the Outbox and rejects wrong bytes, target and manifest after consent', () => {
    const r = rig()
    expect(r.store.receipts.get(intentId)).toBeUndefined()
    expect(r.gate.verifyIntent(intentId, { ticketId: execution.ticketId, execution, channel, artifact: {
      manifestId, manifestRevision: 1, packageArtifactId: fileDelivery.packageArtifactId, bytes: fileDelivery.bytes,
      packageSha256, filename: fileDelivery.filename, deliveryKey: intentId, noticeKind: 'terminal',
    } })).toEqual({ ok: false, code: 'FILE_APPROVAL_REQUIRED' })
    const { result } = consume(r)
    expect(result).toEqual({ ok: true, status: 'approved' })
    const base = r.store.receipts.get(intentId)!
    expect(r.gate.verifyIntent(intentId, { ...base, artifact: { ...base.artifact!, bytes: fileDelivery.bytes + 1 } }))
      .toEqual({ ok: false, code: 'FILE_APPROVAL_BINDING_MISMATCH' })
    expect(r.gate.verifyIntent(intentId, { ...base, channel: { ...channel, address: { conversation_id: '10002', kind: 'private' } } }))
      .toEqual({ ok: false, code: 'FILE_APPROVAL_BINDING_MISMATCH' })
    expect(r.gate.verifyIntent(intentId, { ...base, artifact: { ...base.artifact!, manifestId: 'manifest-other' } }))
      .toEqual({ ok: false, code: 'FILE_APPROVAL_BINDING_MISMATCH' })
    r.store.close()
  })

  it('rejects a sealed report whose manifest ExecutionRef no longer matches the current assignment', () => {
    const r = rig()
    const manifest = r.store.get(KV.artifacts.manifest(manifestId)!)!
    r.store.set(KV.artifacts.manifest(manifestId), { ...manifest, origin: {
      kind: 'execution_report', execution: { ticketId: execution.ticketId, assignmentId: 'old-assignment', ownerEpoch: 1 }, report_revision: 1,
    } })
    const trigger = triggerOf('approve-event-stale-report')
    canonicalIngress(r.store, trigger)
    const sends: OutboundMessageLike[] = []
    const { outbox } = outboxOf(r.store, r.gate, sends)
    expect(consumeMyFishFileApproval({ store: r.store, approvals: r.approvals, outbox, trigger, approvalId,
      decision: 'approve', ownerId: OWNER, now: () => r.clock.now })).toEqual({ ok: false, code: 'FILE_REPORT_EXECUTION_MISMATCH' })
    expect(r.approvals.get(approvalId)?.consumedAt).toBeNull()
    expect(r.store.receipts.get(intentId)).toBeUndefined()
    r.store.close()
  })

  it('requires canonical owner-private authenticated ingress; a non-owner or unbound event creates no upload', () => {
    const r = rig()
    const wrongActor = triggerOf('approve-event-wrong-actor', 'approve', '10002')
    canonicalIngress(r.store, wrongActor)
    const sends: OutboundMessageLike[] = []
    const { outbox } = outboxOf(r.store, r.gate, sends)
    expect(consumeMyFishFileApproval({ store: r.store, approvals: r.approvals, outbox, trigger: wrongActor, approvalId,
      decision: 'approve', ownerId: OWNER, now: () => r.clock.now })).toEqual({ ok: false, code: 'FILE_APPROVAL_INGRESS_UNTRUSTED' })
    const unbound = triggerOf('approve-event-unbound')
    expect(consumeMyFishFileApproval({ store: r.store, approvals: r.approvals, outbox, trigger: unbound, approvalId,
      decision: 'approve', ownerId: OWNER, now: () => r.clock.now })).toEqual({ ok: false, code: 'FILE_APPROVAL_INGRESS_UNTRUSTED' })
    expect(r.store.receipts.get(intentId)).toBeUndefined()
    expect(sends).toHaveLength(0)
    r.store.close()
  })

  it('persists one approval consumption and one Outbox file intent; duplicate approval cannot mint a second one', () => {
    const r = rig()
    const first = consume(r)
    expect(first.result).toEqual({ ok: true, status: 'approved' })
    expect(r.approvals.get(approvalId)?.consumedAt).not.toBeNull()
    expect(r.store.receipts.get(intentId)?.artifact?.packageSha256).toBe(packageSha256)
    const duplicateTrigger = triggerOf('approve-event-2')
    canonicalIngress(r.store, duplicateTrigger)
    const retry = consumeMyFishFileApproval({ store: r.store, approvals: r.approvals, outbox: first.outbox, trigger: duplicateTrigger,
      approvalId, decision: 'approve', ownerId: OWNER, now: () => r.clock.now })
    expect(retry).toEqual({ ok: false, code: 'APPROVAL_ALREADY_CONSUMED' })
    expect(r.store.receipts.list(execution.ticketId).filter(item => item.artifact !== undefined)).toHaveLength(1)
    expect(first.sends).toHaveLength(0)
    r.store.close()
  })

  it('dispatches exactly one owner-private file through the existing Outbox after atomic approval', async () => {
    const r = rig()
    const accepted = consume(r)
    expect(accepted.result).toEqual({ ok: true, status: 'approved' })
    accepted.effects.start()
    await accepted.outbox.sent()
    expect(accepted.sends).toHaveLength(1)
    expect(r.store.deliveries.get(intentId)).toMatchObject({ state: 'sent', attempts: 1, may_have_submitted: true })
    accepted.effects.enqueue('reply', intentId, {})
    await accepted.outbox.sent()
    expect(accepted.sends).toHaveLength(1)
    r.store.close()
  })

  it('refuses a staged ref whose immutable file identity differs from the approved receipt', async () => {
    const r = rig()
    const accepted = consume(r, triggerOf('approve-event-stage-mismatch'), fileDelivery.bytes + 1)
    expect(accepted.result).toEqual({ ok: true, status: 'approved' })
    accepted.effects.start()
    await accepted.outbox.sent()
    expect(accepted.sends).toHaveLength(0)
    expect(r.store.deliveries.get(intentId)).toMatchObject({ state: 'failed', attempts: 1, may_have_submitted: false })
    expect(r.store.deliveries.get(intentId)?.attempts_detail?.at(-1)?.reason_code).toBe('STAGED_FILE_BINDING_MISMATCH')
    r.store.close()
  })

  it('blocks a group-origin owner-private delivery after that source group is revoked', async () => {
    const r = rig({ originKind: 'group' })
    const accepted = consume(r)
    expect(accepted.result).toEqual({ ok: true, status: 'approved' })
    r.store.set(KV.router.channelPolicy, { owner_ids: [OWNER], allowed_groups: [] })
    accepted.effects.start()
    await accepted.outbox.sent()
    expect(accepted.sends).toHaveLength(0)
    expect(r.store.deliveries.get(intentId)).toMatchObject({ state: 'failed', attempts: 1, may_have_submitted: false })
    expect(r.store.deliveries.get(intentId)?.attempts_detail?.at(-1)?.reason_code).toBe('FILE_ORIGIN_SCOPE_REVOKED')
    r.store.close()
  })

  it('rejects expired or revoked approvals and never sends a group file', () => {
    const r = rig()
    r.clock.now = '2026-11-29T00:02:00.000Z'
    const expired = consume(r)
    expect(expired.result).toEqual({ ok: false, code: 'APPROVAL_EXPIRED' })
    expect(r.store.receipts.get(intentId)).toBeUndefined()
    r.clock.now = '2026-11-29T00:00:00.000Z'
    r.approvals.revoke(approvalId)
    const revoked = consume(r, triggerOf('approve-event-revoked'))
    expect(revoked.result).toEqual({ ok: false, code: 'APPROVAL_REVOKED' })
    expect(revoked.sends).toHaveLength(0)
    const groupReceipt = { ticketId: execution.ticketId, execution, channel: { source: 'qq', thread: '20001', address: { conversation_id: '20001', kind: 'group' } },
      artifact: { manifestId, manifestRevision: 1, packageArtifactId: fileDelivery.packageArtifactId, bytes: fileDelivery.bytes,
        packageSha256, filename: fileDelivery.filename, deliveryKey: intentId, noticeKind: 'terminal' as const } }
    expect(r.gate.verifyIntent(intentId, groupReceipt)).toEqual({ ok: false, code: 'FILE_TARGET_NOT_PRIVATE' })
    expect(r.store.receipts.get(intentId)).toBeUndefined()
    r.store.close()
  })

  it('reconciles a crash after may-submit to UNKNOWN and never resends after restart', async () => {
    const r = rig()
    const first = consume(r)
    expect(first.result).toEqual({ ok: true, status: 'approved' })
    const attemptId = r.store.deliveries.begin(intentId, { payloadSha256: packageSha256 })!
    r.store.deliveries.maySubmit(intentId, attemptId)
    const dbPath = join(dirs.at(-1)!, 'store.sqlite')
    r.store.close()
    const restarted = new Store(dbPath)
    const approvals = new Approvals({ authority: authority(restarted), now: () => '2026-11-29T00:00:20.000Z' })
    const gate = createMyFishFileGate(restarted, { ownerId: () => OWNER, now: () => '2026-11-29T00:00:20.000Z' })
    const sends: OutboundMessageLike[] = []
    const { outbox, effects } = outboxOf(restarted, gate, sends)
    expect(restarted.deliveries.get(intentId)).toMatchObject({ state: 'unknown', attempts: 1, may_have_submitted: true })
    expect(approvals.get(approvalId)?.consumedAt).not.toBeNull()
    effects.start()
    await outbox.sent()
    expect(sends).toHaveLength(0)
    effects.enqueue('reply', intentId, {})
    await outbox.sent()
    expect(sends).toHaveLength(0)
    restarted.close()
  })
})
