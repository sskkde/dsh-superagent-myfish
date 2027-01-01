/**
 * D9/D10 (#48): controlled file delivery picks `inline_base64` when the channel's verified capability offers it
 * (the 5 MiB hard cap and `verified_max_wire_bytes` wire cap both apply, the sealed package bytes ride the delivery
 * ref as `contentBase64`), falls back to `local_path` otherwise, and reports a redacted reason code through
 * `onArtifactDeliveryFailed` whenever a file intent is refused by the gate or settles as failed/unknown.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { Artifacts, Effects, Outbox, Store, qqSourceKind } from '../src/index.ts'
import { INLINE_BASE64_MAX_BYTES, inlineBase64WireBytes, type ArtifactsHost, type ChannelCapabilitiesV1 } from '../src/app/artifacts.ts'
import type { ArtifactPayload, OutboundMessage, Ticket } from '../src/core/index.ts'
import type { Commands } from '../src/infra/commands.ts'
import { NotSubmittedError, type SendOutcome, type SourceInstance } from '../src/sources/kind.ts'

const dirs: string[] = []
afterAll(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

const TICKET_ID = 'ticket-inline-1'
const BODY = '# Result\n\ninline base64 body for the outbox'

type Staged = { path: string; bytes: number; sha256: string; mode?: 'local_path' | 'inline_base64'; contentBase64?: string }

interface Rig {
  store: Store
  outbox: Outbox
  artifactSends: { message: OutboundMessage & { artifact: ArtifactPayload }; staged: Staged }[]
  failures: { intentId: string; ticketId?: string; reason: string; mayHaveSubmitted: boolean }[]
  settled: { intentId: string; ticketId?: string; kind: 'text' | 'artifact' | 'image'; state: 'sent' | 'unknown' | 'failed'; reason?: string }[]
  artifact(): ArtifactPayload
  sendArtifactIntent(): Promise<string>
  artifactBehavior: () => Promise<SendOutcome & { file_id?: string }> | SendOutcome & { file_id?: string }
}

const CAPABILITY = (overrides: Partial<ChannelCapabilitiesV1> = {}): ChannelCapabilitiesV1 => ({
  schema_version: 1, adapter_instance_id: 'qq-1', implementation: 'napcat', backend_version: 'v4.18.42',
  target_digest: 'digest-t', text_enabled: true, file_enabled: true,
  staging_modes: ['local_path'],
  verified_max_file_bytes: 65_536, verified_max_wire_bytes: 131_072,
  allowed_mime: ['.md', '.zip'], evidence_refs: ['r3-isolated-evidence'], config_revision: 1, ...overrides,
})

async function rig(options: {
  capability?: ChannelCapabilitiesV1 | false
  /** Workspace attachment entries sealed into the manifest (they make the package a ZIP). */
  artifacts?: { relative_name: string; mime: string }[]
  files?: Record<string, Buffer>
} = {}): Promise<Rig> {
  const stateDir = mkdtempSync(join(tmpdir(), 'outbox-inline-'))
  dirs.push(stateDir)
  const store = new Store(join(stateDir, 'orchestrator.sqlite'), () => {})
  const effects = new Effects(store, { claim: () => ({ set() {}, release() {}, get: () => ({ state: 'ready' as const, detail: '' }) }) }, () => 1_700_000_000_000)
  const workspace = join(stateDir, 'workspace')
  mkdirSync(workspace, { recursive: true })
  for (const [name, bytes] of Object.entries(options.files ?? {})) writeFileSync(join(workspace, name), bytes)
  let publishHandler: ((payload: { ticketId: string; assignmentId?: string; mode: 'report' | 'status_only'; reason?: string }) => Promise<void>) | undefined
  const artifactEffects = { enqueue: () => {}, cancel: () => {}, idle: async () => {},
    handle: (_kind: string, run: (payload: never) => Promise<void>) => { publishHandler = run as never } } as unknown as Effects
  const published: { manifestId: string; bytes: number; packageSha256: string; filename: string }[] = []
  const host: ArtifactsHost = {
    store, effects: artifactEffects, stateDir, now: () => new Date(1_700_000_000_000).toISOString(),
    workspaceOf: () => workspace, limitsOf: () => ({ maxFilesPerTask: 32, maxTaskBytes: 52_428_800, archiveQuotaBytes: 1_073_741_824 }),
    authorizationHolds: () => true,
    onPublished: info => { published.push(info) },
  }
  const artifacts = new Artifacts(host)
  const ticket: Ticket = {
    id: TICKET_ID, title: 'inline base64 ticket', decisionId: 'decision-1', channels: [],
    assignments: [{ id: 'assignment-1', state: 'ended', createdAt: new Date(1_700_000_000_000).toISOString(), mode: 'direct',
      report: { state: 'ready', summary: 'done', at: new Date(1_700_000_000_000).toISOString(), revision: 1,
        document: { kind: 'result', body: BODY, artifacts: options.artifacts ?? [] } } }],
    inputs: [], undelivered: [], createdAt: new Date(1_700_000_000_000).toISOString(), updatedAt: new Date(1_700_000_000_000).toISOString(),
    origin: { triggerId: 'trigger-inline-1', triggerIds: ['trigger-inline-1'] },
    ended: { at: new Date(1_700_000_000_000).toISOString(), by: 'executor', outcome: 'completed' },
    ledgerRevision: 4, mandate: { strength: 'explicit', policyVersion: 'p1', basis: { via: 'addressed', addressed: 'direct' }, actor: { source: 'qq', id: '10001' }, scope: 'small' },
    taskChannel: { source: 'qq', thread: '10001', address: { kind: 'private', conversation_id: '10001' } },
  }
  store.tickets.save(ticket)
  await publishHandler?.({ ticketId: TICKET_ID, assignmentId: 'assignment-1', mode: 'report' })
  const info = published[0]!
  const capability = options.capability === false ? undefined : options.capability ?? CAPABILITY()
  const rigR: Rig = {
    store, outbox: undefined as unknown as Outbox, artifactSends: [], failures: [], settled: [],
    artifact: () => ({ manifestId: info.manifestId, manifestRevision: 1, packageArtifactId: 'package-1', bytes: info.bytes,
      packageSha256: info.packageSha256, filename: info.filename, deliveryKey: 'dk-1', noticeKind: 'terminal' }),
    sendArtifactIntent: async () => {
      const intentId = `intent-${rigR.artifactSends.length}-${rigR.failures.length}`
      rigR.outbox.send({ id: intentId, channel: ticket.taskChannel!, text: '', kind: 'notice', ticketId: TICKET_ID,
        execution: { ticketId: TICKET_ID, assignmentId: 'assignment-1', ownerEpoch: 1 }, artifact: { ...rigR.artifact(), deliveryKey: intentId } })
      effects.start()
      await rigR.outbox.sent()
      return intentId
    },
    artifactBehavior: () => ({ status: 'sent', file_id: 'FILE-OK-1' }),
  }
  const sources = {
    instance: <C extends Record<string, unknown>>(): SourceInstance<C> => ({ id: 'qq', kind: 'qq', enabled: true, config: {} as C }),
    channelAllowed: () => true,
    durable: () => true,
    artifactCapability: () => capability,
    send: async (message: OutboundMessage, _commands: Commands, staged?: Staged) => {
      if (message.artifact === undefined) return { status: 'sent' as const, confirmation: { level: 'transport-echo' as const } }
      if (staged === undefined) throw new Error('artifact send without a staged ref')
      rigR.artifactSends.push({ message: message as OutboundMessage & { artifact: ArtifactPayload }, staged })
      return await rigR.artifactBehavior()
    },
  }
  rigR.outbox = new Outbox({ store, effects, sources, commands: {} as Commands, paused: () => false,
    artifacts: { prepareDelivery: (manifestId, attemptId, intentId, mode) => artifacts.prepareDelivery(manifestId, attemptId, intentId, mode),
      releaseStage: stagingId => artifacts.releaseStage(stagingId) },
    onArtifactDeliveryFailed: info => { rigR.failures.push(info) },
    onDeliverySettled: info => { rigR.settled.push(info) } })
  return rigR
}

describe('outbox inline_base64 delivery (D9 / #48)', () => {
  it('chooses inline_base64 when the channel offers it and carries the sealed bytes as contentBase64 (no local path)', async () => {
    const r = await rig({ capability: CAPABILITY({ staging_modes: ['inline_base64', 'local_path'] }) })
    const intentId = await r.sendArtifactIntent()
    expect(r.artifactSends).toHaveLength(1)
    const { staged } = r.artifactSends[0]!
    expect(staged.mode).toBe('inline_base64')
    expect(staged.path).toBe('')
    expect(typeof staged.contentBase64).toBe('string')
    const decoded = Buffer.from(staged.contentBase64!, 'base64')
    // The sealed package's exact bytes crossed the wire; base64 length is the ceil-3 expansion.
    expect(decoded.length).toBe(staged.bytes)
    expect(staged.bytes).toBe(r.artifact().bytes)
    expect(staged.contentBase64!.length).toBe(4 * Math.ceil(staged.bytes / 3))
    expect(r.store.deliveries.get(intentId)?.state).toBe('sent')
    expect(r.settled).toEqual([{ intentId, ticketId: TICKET_ID, kind: 'artifact', state: 'sent' }])
    expect(r.failures).toHaveLength(0)
    r.store.close()
  })

  it('prefers inline_base64 over local_path when both verified modes are offered', async () => {
    const r = await rig({ capability: CAPABILITY({ staging_modes: ['local_path', 'inline_base64'] }) })
    await r.sendArtifactIntent()
    expect(r.artifactSends[0]!.staged.mode).toBe('inline_base64')
    expect(r.artifactSends[0]!.staged.contentBase64).toBeTruthy()
    r.store.close()
  })

  it('falls back to local_path when only local_path is verified', async () => {
    const r = await rig({ capability: CAPABILITY({ staging_modes: ['local_path'] }) })
    await r.sendArtifactIntent()
    const { staged } = r.artifactSends[0]!
    expect(staged.mode).toBe('local_path')
    expect(staged.contentBase64).toBeUndefined()
    expect(staged.path).not.toBe('')
    r.store.close()
  })

  it('delivers a 4 MiB .zip workspace package through inline_base64 under the verified 5 MiB wire cap', async () => {
    const r = await rig({
      capability: CAPABILITY({ staging_modes: ['inline_base64'], verified_max_file_bytes: 10 * 1024 * 1024,
        verified_max_wire_bytes: inlineBase64WireBytes(INLINE_BASE64_MAX_BYTES), allowed_mime: ['.md', '.zip'] }),
      artifacts: [{ relative_name: 'bundle.bin', mime: 'application/octet-stream' }],
      files: { 'bundle.bin': Buffer.alloc(4 * 1024 * 1024, 0x61) },
    })
    const intentId = await r.sendArtifactIntent()
    expect(r.failures).toHaveLength(0)
    expect(r.artifactSends).toHaveLength(1)
    const { message, staged } = r.artifactSends[0]!
    // The real sealed package is a ZIP just above 4 MiB: far beyond the old 64 KiB Markdown-only bound.
    expect(message.artifact.filename.endsWith('.zip')).toBe(true)
    expect(message.artifact.bytes).toBeGreaterThan(4 * 1024 * 1024)
    expect(message.artifact.bytes).toBeLessThanOrEqual(INLINE_BASE64_MAX_BYTES)
    expect(inlineBase64WireBytes(message.artifact.bytes)).toBeLessThanOrEqual(inlineBase64WireBytes(INLINE_BASE64_MAX_BYTES))
    expect(staged.mode).toBe('inline_base64')
    expect(staged.path).toBe('')
    expect(staged.bytes).toBe(message.artifact.bytes)
    expect(typeof staged.contentBase64).toBe('string')
    expect(Buffer.from(staged.contentBase64!, 'base64').length).toBe(staged.bytes)
    expect(r.store.deliveries.get(intentId)?.state).toBe('sent')
    r.store.close()
  })

  it('refuses with CAPABILITY_NOT_VERIFIED and fires the failure hook with a redacted reason when inline wire bytes exceed the cap', async () => {
    // The package body is the report; a small body still yields a package larger than a 10-byte wire cap,
    // and inline_base64 expands the wire size by 4/3 before the scheme prefix.
    const r = await rig({ capability: CAPABILITY({ staging_modes: ['inline_base64'], verified_max_wire_bytes: 10 }) })
    const intentId = await r.sendArtifactIntent()
    expect(r.artifactSends).toHaveLength(0)
    const delivery = r.store.deliveries.get(intentId)!
    expect(delivery.state).toBe('failed')
    expect(delivery.may_have_submitted).toBe(false)
    expect(delivery.attempts_detail?.at(-1)?.reason_code).toBe('CAPABILITY_NOT_VERIFIED')
    expect(r.failures).toEqual([{ intentId, ticketId: TICKET_ID, reason: 'CAPABILITY_NOT_VERIFIED', mayHaveSubmitted: false }])
    expect(r.settled).toEqual([{ intentId, ticketId: TICKET_ID, kind: 'artifact', state: 'failed', reason: 'CAPABILITY_NOT_VERIFIED' }])
    expect(r.failures[0]!.reason).not.toMatch(/\/(home|tmp|Users)\//)
    r.store.close()
  })

  it('refuses an unverified capability and fires the failure hook', async () => {
    const r = await rig({ capability: false })
    const intentId = await r.sendArtifactIntent()
    expect(r.artifactSends).toHaveLength(0)
    expect(r.failures).toEqual([{ intentId, ticketId: TICKET_ID, reason: 'CAPABILITY_NOT_VERIFIED', mayHaveSubmitted: false }])
    r.store.close()
  })

  it('exposes the 5 MiB inline hard cap and its base64 wire-size helper', () => {
    expect(INLINE_BASE64_MAX_BYTES).toBe(5 * 1024 * 1024)
    // base64 expands 3 bytes into 4 chars, plus the `base64://` scheme prefix.
    expect(inlineBase64WireBytes(3)).toBe(4 + 9)
    expect(inlineBase64WireBytes(5 * 1024 * 1024)).toBe(4 * Math.ceil((5 * 1024 * 1024) / 3) + 9)
  })

  it('fires the failure hook with a redacted reason when the artifact port rejects staging (INLINE_BASE64_TOO_LARGE)', async () => {
    const r = await rig({ capability: CAPABILITY({ staging_modes: ['inline_base64'], verified_max_wire_bytes: 100_000_000, verified_max_file_bytes: 100_000_000 }) })
    const seam = r.outbox as unknown as { host: { artifacts: { prepareDelivery: (...args: never[]) => never } } }
    seam.host.artifacts.prepareDelivery = () => { throw new Error('INLINE_BASE64_TOO_LARGE') }
    const intentId = await r.sendArtifactIntent()
    expect(r.artifactSends).toHaveLength(0)
    expect(r.store.deliveries.get(intentId)?.state).toBe('failed')
    expect(r.failures).toEqual([{ intentId, ticketId: TICKET_ID, reason: 'INLINE_BASE64_TOO_LARGE', mayHaveSubmitted: false }])
    r.store.close()
  })

  it('fires the failure hook with a redacted reason when a bounded NotSubmitted attempt exhausts its retry budget', async () => {
    const r = await rig({ capability: CAPABILITY({ staging_modes: ['inline_base64'] }) })
    r.artifactBehavior = () => { throw new NotSubmittedError('local reject before submission') }
    const intentId = await r.sendArtifactIntent()
    // The first not_submitted attempt settles failed and fires the hook once with a redacted code.
    expect(r.failures).toEqual([{ intentId, ticketId: TICKET_ID, reason: 'NOT_SUBMITTED', mayHaveSubmitted: false }])
    // A retryable pre-submit refusal has not reached a terminal state yet (the Outbox cannot retry it into a summary yet).
    expect(r.settled).toEqual([])
    r.store.close()
  })

  it('settles a non-retryable pre-submit refusal as failed immediately and never retries it', async () => {
    const r = await rig({ capability: CAPABILITY({ staging_modes: ['inline_base64'] }) })
    r.artifactBehavior = () => { throw new NotSubmittedError('host capability required', { retryable: false, code: 'HOST_CAPABILITY_REQUIRED' }) }
    const intentId = await r.sendArtifactIntent()
    expect(r.artifactSends).toHaveLength(1)
    expect(r.store.deliveries.get(intentId)).toMatchObject({ state: 'failed', attempts: 1, may_have_submitted: false })
    expect(r.settled).toEqual([{ intentId, ticketId: TICKET_ID, kind: 'artifact', state: 'failed', reason: 'HOST_CAPABILITY_REQUIRED' }])
    expect(r.store.receipts.get(intentId)).toMatchObject({ status: 'dropped', dropped: { reason: 'channelIgnored' } })
    expect(r.store.deliveries.get(intentId)?.attempts_detail?.at(-1)?.reason_code).toBe('HOST_CAPABILITY_REQUIRED')
    // A later message for the same ticket and conversation must not wait behind the settled refusal.
    const channel = r.store.tickets.get(TICKET_ID)!.taskChannel!
    r.outbox.send({ id: 'chat-after-refusal', channel, text: '后续消息', kind: 'reply', ticketId: TICKET_ID,
      execution: { ticketId: TICKET_ID, assignmentId: 'assignment-1', ownerEpoch: 1 } })
    await r.outbox.sent()
    expect(r.store.receipts.get('chat-after-refusal')?.status).toBe('sent')
    expect(r.artifactSends).toHaveLength(1)
    r.store.close()
  })

  it('still fires a redacted failure hook for an unknown (maybe-submitted) outcome', async () => {
    const r = await rig({ capability: CAPABILITY({ staging_modes: ['inline_base64'] }) })
    r.artifactBehavior = () => { throw new Error('OneBot action upload_private_file timed out') }
    const intentId = await r.sendArtifactIntent()
    expect(r.store.deliveries.get(intentId)?.state).toBe('unknown')
    expect(r.failures).toEqual([{ intentId, ticketId: TICKET_ID, reason: 'SUBMIT_OUTCOME_UNCLEAR', mayHaveSubmitted: true }])
    expect(r.settled).toEqual([{ intentId, ticketId: TICKET_ID, kind: 'artifact', state: 'unknown', reason: 'SUBMIT_OUTCOME_UNCLEAR' }])
    r.store.close()
  })

  it('[UT06-NEG-04] the QQ SourceKind carries retryable and code from the bridge refusal', async () => {
    const kind = qqSourceKind({
      sendViaBridge: async () => ({ status: 'failed' as const, provably_not_submitted: true, retryable: false,
        code: 'TARGET_NOT_ALLOWED', reason: 'target not allowed' }),
      policy: () => ({ owner_ids: ['10001'], allowed_groups: ['20001'] }),
    })
    const message: OutboundMessage = {
      id: 'bridge-refusal-1', text: 'hi', kind: 'reply',
      channel: { source: 'qq', thread: '10001', address: { kind: 'private', conversation_id: '10001' } },
    }
    await expect(kind.channel.send({ commands: {} as Commands }, message))
      .rejects.toMatchObject({ retryable: false, code: 'TARGET_NOT_ALLOWED' })
  })
})
