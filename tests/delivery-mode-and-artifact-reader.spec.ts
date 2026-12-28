import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { Engine, MemoryRepositories, ticketDeliveryMode } from '../src/core/index.ts'
import type { Assessor, AssessmentOutcome, Candidate, Executor, Outcome, Policy, Ticket, Trigger } from '../src/core/index.ts'
import { Artifacts, DEFAULT_SEALED_REPORT_CHARS, MAX_SEALED_REPORT_CHARS, readSealedReportText } from '../src/app/artifacts.ts'
import type { ArtifactManifestV1, ArtifactsHost } from '../src/app/artifacts.ts'
import type { Effects } from '../src/app/effects.ts'
import { Store } from '../src/app/store.ts'
import { KV, type RecentTicketSummaryRecord } from '../src/kv.ts'
import { RoleSessions } from '../src/router/role-sessions.ts'
import type { RoleOpenInput, RoleSessionHost } from '../src/router/role-sessions.ts'

const dirs: string[] = []
const stores: Store[] = []
afterAll(() => {
  for (const store of stores.splice(0)) {
    try { store.close() } catch { /* Already closed by the test. */ }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

type AcceptOutcome = Extract<AssessmentOutcome, { kind: 'accept' }>

/** Accept one explicit trigger through the real core so the persisted ticket is what Engine.decide creates. */
function acceptTicket(deliveryMode?: AcceptOutcome['deliveryMode']): Ticket {
  const repo = new MemoryRepositories()
  const requests: Candidate[] = []
  const assessor: Assessor = { request: candidate => { requests.push(candidate) } }
  const executor: Executor = { start: () => {}, deliver: () => {}, stop: () => {} }
  const policy: Policy = {
    version: 'v1',
    paused: false,
    evalTimeoutMs: 60_000,
    gate: () => ({ admissible: true, strength: 'explicit', basis: { via: 'listed' } }),
    revalidate: () => true,
    admitsInferred: () => true,
  }
  const engine = new Engine({
    repo,
    scope: { scope: () => ({ listened: true, observed: false }) },
    policy: () => policy,
    assessor,
    executor,
    outbox: { send: () => {}, status: () => undefined, withdraw: () => {} },
    now: () => '2026-12-28T00:00:00.000Z',
  })
  const trigger: Trigger = {
    id: 'trigger-delivery-mode', source: 'chat', threads: [{ source: 'chat', id: 't1' }],
    actor: { source: 'chat', id: 'owner' }, human: true, at: '2026-12-28T00:00:00.000Z',
    text: 'please answer or export', meta: {},
  }
  engine.receive(trigger)
  engine.evaluateDue()
  const candidate = requests[0]
  if (candidate === undefined) throw new Error('evaluation did not request an assessment')
  const outcome: Outcome = {
    kind: 'accept', title: 'Delivery mode', scope: 'small', reason: 'requested',
    ...(deliveryMode === undefined ? {} : { deliveryMode }),
  }
  const decision = engine.decide(trigger.id, { ...outcome, evalId: candidate.evalId })
  const ticket = decision.ticketId === undefined ? undefined : repo.tickets.get(decision.ticketId)
  if (ticket === undefined) throw new Error('accept did not create a ticket')
  return ticket
}

describe('ticket delivery mode persistence (#58)', () => {
  it('records the default chat delivery mode when the accept carries none', () => {
    expect(acceptTicket().deliveryMode).toBe('chat')
  })

  it.each(['file', 'chat'] as const)('persists an explicit %s delivery mode from the accept outcome', mode => {
    expect(acceptTicket(mode).deliveryMode).toBe(mode)
  })

  it('reads a historical ticket without a recorded mode as chat', () => {
    const ticket = acceptTicket()
    delete ticket.deliveryMode
    expect(ticketDeliveryMode(ticket)).toBe('chat')
  })
})

const TICKET_ID = 'ticket-sealed-reader-1'

interface PublishPayload {
  ticketId: string
  assignmentId?: string
  mode: 'report' | 'status_only'
  reason?: string
}

interface ReaderRig {
  readonly store: Store
  readonly stateDir: string
  readonly workspace: string
  readonly artifacts: Artifacts
  publish(body: string, registered?: { relative_name: string; mime: string }[]): Promise<ArtifactManifestV1>
  latestManifest(): ArtifactManifestV1
}

/** A real Store + real ArtifactPort over temp files: publishing goes through the registered effect handler. */
function makeReaderRig(): ReaderRig {
  const stateDir = mkdtempSync(join(tmpdir(), 'myfish-sealed-reader-'))
  dirs.push(stateDir)
  const store = new Store(join(stateDir, 'orchestrator.sqlite'), () => {})
  stores.push(store)
  const workspace = join(stateDir, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const now = '2026-12-28T00:00:00.000Z'
  const ticket: Ticket = {
    id: TICKET_ID,
    title: 'Sealed reader ticket',
    decisionId: 'decision-reader',
    channels: [],
    assignments: [{
      id: 'assignment-reader', state: 'ended', createdAt: now, mode: 'direct',
      report: { state: 'ready', summary: 'done', at: now, revision: 1 },
    }],
    inputs: [],
    undelivered: [],
    createdAt: now,
    updatedAt: now,
    origin: { triggerId: 'trigger-reader', triggerIds: ['trigger-reader'] },
    ended: { at: now, by: 'executor', outcome: 'completed' },
    ledgerRevision: 7,
    mandate: { strength: 'explicit', policyVersion: 'p1', basis: { via: 'addressed', addressed: 'direct' }, actor: { source: 'qq', id: '10001' }, scope: 'small' },
  }
  store.tickets.save(ticket)
  let publishHandler: ((payload: PublishPayload) => Promise<void>) | undefined
  const effects = {
    enqueue: () => {},
    cancel: () => {},
    idle: async () => {},
    handle: (_kind: string, run: (payload: PublishPayload) => Promise<void>) => { publishHandler = run },
  } as unknown as Effects
  const host: ArtifactsHost = {
    store,
    effects,
    stateDir,
    now: () => now,
    workspaceOf: () => workspace,
    limitsOf: () => ({ maxFilesPerTask: 32, maxTaskBytes: 52_428_800, archiveQuotaBytes: 1_073_741_824 }),
    authorizationHolds: () => true,
    onPublished: () => {},
  }
  const artifacts = new Artifacts(host)
  const manifestsOfTicket = (): ArtifactManifestV1[] => store.keys(KV.artifacts.manifest.prefix)
    .map(name => store.get(KV.artifacts.manifest(name.slice(KV.artifacts.manifest.prefix.length))))
    .filter((manifest): manifest is ArtifactManifestV1 => manifest !== undefined && manifest.ticket_id === TICKET_ID)
    .sort((a, b) => a.manifest_revision - b.manifest_revision)
  const latestManifest = (): ArtifactManifestV1 => {
    const manifest = manifestsOfTicket().at(-1)
    if (manifest === undefined) throw new Error('publish produced no manifest')
    return manifest
  }
  return {
    store,
    stateDir,
    workspace,
    artifacts,
    async publish(body, registered = []) {
      const handler = publishHandler
      if (handler === undefined) throw new Error('artifact_publish handler was not registered')
      const current = store.tickets.get(TICKET_ID)
      if (current === undefined) throw new Error('reader ticket missing')
      const assignment = current.assignments[0]
      if (assignment === undefined) throw new Error('reader assignment missing')
      const revision = (assignment.report?.revision ?? 0) + 1
      assignment.report = {
        state: 'ready', summary: 'done', at: now, revision,
        document: { kind: 'result', body, artifacts: registered },
      }
      store.tickets.save(current)
      await handler({ ticketId: TICKET_ID, assignmentId: assignment.id, mode: 'report' })
      return latestManifest()
    },
    latestManifest,
  }
}

describe('readSealedReportText (#59)', () => {
  it('reads the latest ready single-Markdown package and skips a newer unready manifest', async () => {
    const rig = makeReaderRig()
    const body = '# Result\n\nVerified concise conclusion.'
    const first = await rig.publish(body)
    const result = readSealedReportText(rig.store, rig.stateDir, TICKET_ID)
    expect(result).toMatchObject({ ok: true, text: body, totalChars: body.length, truncated: false })
    expect(result.filename).toMatch(/\.md$/)
    expect(result.filename).not.toContain('/')
    expect(result.entries).toBeUndefined()
    expect(JSON.stringify(result)).not.toContain(rig.stateDir)
    expect(JSON.stringify(result)).not.toContain(rig.workspace)

    const newerBody = '# New result\n\nSecond sealed conclusion.'
    const newer = await rig.publish(newerBody)
    const newerPublication = rig.store.get(KV.artifacts.publication(newer.manifest_id))
    if (newerPublication === undefined) throw new Error('newer publication missing')
    expect(newer.manifest_id).not.toBe(first.manifest_id)
    rig.store.set(KV.artifacts.publication(newer.manifest_id), { ...newerPublication, state: 'pending' })
    expect(readSealedReportText(rig.store, rig.stateDir, TICKET_ID).text).toBe(body)
    rig.store.set(KV.artifacts.publication(newer.manifest_id), newerPublication)
    expect(readSealedReportText(rig.store, rig.stateDir, TICKET_ID).text).toBe(newerBody)
  })

  it('reads index.md and text members from a zip package with a safe relative file list', async () => {
    const rig = makeReaderRig()
    writeFileSync(join(rig.workspace, 'notes.md'), '# Notes\n\n- point one\n')
    writeFileSync(join(rig.workspace, 'data.txt'), 'alpha\nbeta\n')
    writeFileSync(join(rig.workspace, 'image.bin'), Buffer.from([0, 1, 2, 3]))
    await rig.publish('# Report\n\nZip body.', [
      { relative_name: 'notes.md', mime: 'text/markdown' },
      { relative_name: 'data.txt', mime: 'text/plain' },
      { relative_name: 'image.bin', mime: 'application/octet-stream' },
    ])
    const result = readSealedReportText(rig.store, rig.stateDir, TICKET_ID)
    expect(result.ok).toBe(true)
    expect(result.filename).toMatch(/\.zip$/)
    expect(result.entries).toEqual(expect.arrayContaining(['index.md', 'manifest.json', 'data.txt', 'image.bin', 'notes.md', 'report.md']))
    expect(result.entries).toHaveLength(6)
    expect(result.text).toContain('# Task package')
    expect(result.text).toContain('# Report\n\nZip body.')
    expect(result.text).toContain('# Notes\n\n- point one')
    expect(result.text).toContain('alpha\nbeta')
    for (const name of result.entries ?? []) {
      expect(name.startsWith('/')).toBe(false)
      expect(name).not.toContain('..')
      expect(name).not.toContain('\\')
    }
    expect(JSON.stringify(result)).not.toContain(rig.stateDir)
    expect(JSON.stringify(result)).not.toContain(rig.workspace)
  })

  it('caps maxChars at 4000, pages by offset and marks truncation', async () => {
    const rig = makeReaderRig()
    const body = `${'A'.repeat(4_200)}TAIL`
    await rig.publish(body)
    const crossing = readSealedReportText(rig.store, rig.stateDir, TICKET_ID, { offset: 4_195, maxChars: 60 })
    expect(crossing).toMatchObject({ ok: true, text: 'AAAAATAIL', totalChars: 4_204, truncated: false })
    const capped = readSealedReportText(rig.store, rig.stateDir, TICKET_ID, { maxChars: 99_999 })
    expect(capped.text).toHaveLength(MAX_SEALED_REPORT_CHARS)
    expect(capped.totalChars).toBe(4_204)
    expect(capped.truncated).toBe(true)
    const firstPage = readSealedReportText(rig.store, rig.stateDir, TICKET_ID, { maxChars: 10 })
    expect(firstPage.text).toBe('A'.repeat(10))
    expect(firstPage.truncated).toBe(true)
    const beyond = readSealedReportText(rig.store, rig.stateDir, TICKET_ID, { offset: 5_000 })
    expect(beyond).toMatchObject({ ok: true, text: '', totalChars: 4_204, truncated: false })
    expect(readSealedReportText(rig.store, rig.stateDir, TICKET_ID).text).toHaveLength(DEFAULT_SEALED_REPORT_CHARS)
  })

  it('returns structured failures for missing or corrupt manifests, packages and content', async () => {
    const rig = makeReaderRig()
    expect(readSealedReportText(rig.store, rig.stateDir, 'ticket-unknown')).toEqual({ ok: false, code: 'NO_SEALED_REPORT' })
    const manifest = await rig.publish('# Report\n\nBody.')
    const manifestId = manifest.manifest_id
    const publication = rig.store.get(KV.artifacts.publication(manifestId))
    if (publication === undefined) throw new Error('publication missing')
    rig.store.set(KV.artifacts.publication(manifestId), { ...publication, state: 'pending' })
    expect(readSealedReportText(rig.store, rig.stateDir, TICKET_ID)).toEqual({ ok: false, code: 'ARTIFACT_NOT_READY' })
    rig.store.set(KV.artifacts.publication(manifestId), publication)
    const pkg = rig.store.get(KV.artifacts.package(manifestId))
    if (pkg === undefined) throw new Error('package missing')
    rig.store.delete(KV.artifacts.package(manifestId))
    expect(readSealedReportText(rig.store, rig.stateDir, TICKET_ID)).toEqual({ ok: false, code: 'ARTIFACT_PACKAGE_MISSING' })
    rig.store.set(KV.artifacts.package(manifestId), pkg)
    const contentPath = join(rig.stateDir, 'artifacts', 'content', pkg.sha256)
    unlinkSync(contentPath)
    expect(readSealedReportText(rig.store, rig.stateDir, TICKET_ID)).toEqual({ ok: false, code: 'ARTIFACT_BLOB_MISSING' })
    writeFileSync(contentPath, 'corrupt bytes')
    const corrupted = readSealedReportText(rig.store, rig.stateDir, TICKET_ID)
    expect(corrupted).toEqual({ ok: false, code: 'ARTIFACT_BLOB_HASH_MISMATCH' })
    expect(JSON.stringify(corrupted)).not.toContain(rig.stateDir)
  })

  it('rejects a zip whose verified bytes are corrupt even when the package hash matches', async () => {
    const rig = makeReaderRig()
    writeFileSync(join(rig.workspace, 'notes.md'), '# Notes')
    const manifest = await rig.publish('# Report\n\nZip.', [{ relative_name: 'notes.md', mime: 'text/markdown' }])
    const pkg = rig.store.get(KV.artifacts.package(manifest.manifest_id))
    if (pkg === undefined) throw new Error('package missing')
    const corrupt = Buffer.from('this is not a zip package')
    const hash = createHash('sha256').update(corrupt).digest('hex')
    rig.store.set(KV.artifacts.package(manifest.manifest_id), { ...pkg, sha256: hash, bytes: corrupt.length })
    writeFileSync(join(rig.stateDir, 'artifacts', 'content', hash), corrupt)
    expect(readSealedReportText(rig.store, rig.stateDir, TICKET_ID)).toEqual({ ok: false, code: 'ARTIFACT_PACKAGE_CORRUPT' })
  })
})

describe('recent ticket summary KV family (#59)', () => {
  it('exposes the per-audience record family and its delivery states', () => {
    expect(KV.router.recentTicketSummaries('brain:private:owner')).toBe('router-recent-tickets:brain:private:owner')
    const record: RecentTicketSummaryRecord = {
      ticketId: 'ticket-1', title: 'Title', completedAt: '2026-12-28T00:00:00.000Z',
      deliveryState: 'sealed_silent', filename: 'task.md', summary: 'sanitized summary',
    }
    expect(record.deliveryState).toBe('sealed_silent')
  })
})

describe('role session audience propagation', () => {
  it('passes audience to profile and scopeLocal on open and on a profile refresh', async () => {
    type ProfileInput = Pick<RoleOpenInput, 'role' | 'purpose' | 'taskRef' | 'turn' | 'audience'>
    const profileInputs: ProfileInput[] = []
    const scopeInputs: ProfileInput[] = []
    let hash = 'profile-hash-1'
    const agentCtx = {
      systemPrompt: {
        section: () => () => {},
        suppressRuntimeContext: () => () => {},
      },
      tools: {
        restrict: () => () => {},
        guard: () => () => {},
      },
    }
    const host: RoleSessionHost = {
      agents: {
        create: async raw => {
          const options = raw as { sessionId: string; setup: (agentCtx: unknown, agent: unknown) => Promise<unknown> }
          await options.setup(agentCtx, { id: options.sessionId })
          return {}
        },
      },
      snapshot: input => ({
        revision: `snapshot-${input.at}`,
        personaRevision: 'persona-1',
        diaryRevision: 'diary-1',
        moodRevision: 'mood-1',
        sections: [{ id: 'identity', text: 'IDENTITY' }],
        personaSources: [],
      }),
      profile: input => {
        profileInputs.push(input)
        return { tools: ['brain_decide'], hash }
      },
      scopeLocal: input => {
        scopeInputs.push(input)
        return ['brain_decide']
      },
      admissionDenied: () => false,
      terminal: () => false,
      dispatchCount: () => 0,
      maxDispatches: () => 8,
      elapsedMs: () => 0,
      maxElapsedMs: () => 10_000,
      expectedArgsDigest: () => 'digest',
      policyEpoch: () => 1,
    }
    const sessions = new RoleSessions(host)
    const input: RoleOpenInput = {
      logicalSessionId: 'brain:private:owner',
      role: 'brain',
      purpose: 'decision',
      turn: 'decision',
      audience: 'private',
      taskRef: 'ticket-1',
      generation: 1,
      at: '2026-12-28T00:00:00.000Z',
    }
    await sessions.open(input)
    const expected = { role: 'brain', purpose: 'decision', taskRef: 'ticket-1', turn: 'decision', audience: 'private' }
    expect(profileInputs).toEqual([expected])
    expect(scopeInputs).toEqual([expected])

    hash = 'profile-hash-2'
    await sessions.open({ ...input, at: '2026-12-28T00:01:00.000Z' })
    expect(profileInputs).toHaveLength(2)
    expect(profileInputs.at(-1)).toEqual(expected)
    expect(scopeInputs).toHaveLength(2)
    expect(scopeInputs.at(-1)).toEqual(expected)
  })
})
