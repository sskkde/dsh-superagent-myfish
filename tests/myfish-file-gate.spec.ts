/** Focused R4/R5 file gate checks: one consumed durable approval, owner-private target, size/type and four-attempt cap. */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/app/store.ts'
import { createMyFishFileGate, MYFISH_FILE_ATTEMPT_LIMIT, MYFISH_FILE_REGULAR_MAX_BYTES, requestMyFishFileApproval } from '../src/app/myfish-file-gate.ts'
import { KV } from '../src/kv.ts'
import { Approvals } from '../src/router/approval.ts'
import type { ArtifactManifestV1 } from '../src/app/artifacts.ts'
import type { Ticket, Trigger } from '../src/core/index.ts'

const OWNER = '10001'
const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
const id = (value: number): string => value.toString(16).padStart(32, '0')
const authority = (store: Store) => ({
  get: (name: string): unknown => store.get(name as never),
  set: (name: string, value: unknown): void => { store.set(name as never, value as never) },
  keys: (prefix: string): string[] => store.keys(prefix),
})
const originTrigger: Trigger = {
  id: 'origin-event', source: 'qq', threads: [{ source: 'qq', id: OWNER }], actor: { source: 'qq', id: OWNER },
  human: true, addressed: 'direct', at: '2026-11-29T00:00:00.000Z', text: 'create task',
  channel: { source: 'qq', thread: OWNER, address: { conversation_id: OWNER, kind: 'private' } }, meta: {},
}
const ticket: Ticket = {
  id: 'ticket-1', title: 'file gate test', decisionId: 'decision-1', channels: [], inputs: [], undelivered: [],
  assignments: [{ id: 'assignment-1', state: 'ended', createdAt: '2026-11-29T00:00:00.000Z', mode: 'direct' }],
  createdAt: '2026-11-29T00:00:00.000Z', updatedAt: '2026-11-29T00:00:00.000Z',
  origin: { triggerId: 'origin-event', triggerIds: ['origin-event'] }, ended: { at: '2026-11-29T00:00:00.000Z', by: 'executor', outcome: 'completed' },
  ledgerRevision: 1, mandate: { strength: 'explicit', policyVersion: 'p1', basis: { via: 'addressed', addressed: 'direct' },
    actor: { source: 'qq', id: OWNER }, scope: `qq:private:${OWNER}` },
  taskChannel: { source: 'qq', thread: OWNER, address: { conversation_id: OWNER, kind: 'private' } },
}
function rig() {
  const dir = mkdtempSync(join(tmpdir(), 'file-gate-'))
  dirs.push(dir)
  const store = new Store(join(dir, 'gate.sqlite'))
  const approvals = new Approvals({ authority: authority(store), now: () => '2026-11-29T00:00:00.000Z', ttlMs: 60_000 })
  const gate = createMyFishFileGate(store, { ownerId: () => OWNER, now: () => '2026-11-29T00:00:30.000Z' })
  store.triggers.save(originTrigger)
  store.tickets.save(ticket)
  store.set(KV.router.channelPolicy, { owner_ids: [OWNER], allowed_groups: [] })
  return { store, approvals, gate }
}
function approvedIntent(store: Store, approvals: Approvals, number: number, options: { bytes?: number; filename?: string; approved?: boolean } = {}) {
  const intentId = id(number)
  const manifestId = `manifest-${number}`
  const bytes = options.bytes ?? 212
  const filename = options.filename ?? `task-${number}-r1.md`
  const packageSha256 = number.toString(16).padStart(64, 'a').slice(-64)
  const manifestDigest = (number + 1).toString(16).padStart(64, 'b').slice(-64)
  const channel = { source: 'qq', thread: OWNER, address: { conversation_id: OWNER, kind: 'private' as const } }
  const manifest: ArtifactManifestV1 = {
    schema_version: 1, manifest_id: manifestId, manifest_revision: 1, ticket_id: 'ticket-1',
    origin: { kind: 'ledger_status', ticket_id: 'ticket-1', ledger_revision: 1,
      last_execution: { ticket_id: 'ticket-1', assignment_id: 'assignment-1', owner_epoch: 1 } }, subject_id: 'ticket-1',
    audience: 'owner_private', entries: [], manifest_sha256: manifestDigest, created_at: '2026-11-29T00:00:00.000Z',
  }
  store.set(KV.artifacts.manifest(manifestId), manifest)
  store.set(KV.artifacts.publication(manifestId), { manifest_id: manifestId, state: 'ready', at: manifest.created_at })
  store.set(KV.artifacts.package(manifestId), { package_artifact_id: `package-${number}`, sha256: packageSha256, bytes, filename, mime: 'text/markdown' })
  const input = {
    ticketId: 'ticket-1', execution: { ticketId: 'ticket-1', assignmentId: 'assignment-1', ownerEpoch: 1 }, recipient: OWNER,
    manifestDigest,
    fileDelivery: { intentId, channel, manifestId, manifestRevision: 1, packageArtifactId: `package-${number}`, bytes,
      packageSha256, filename, deliveryKey: intentId, noticeKind: 'terminal' as const },
  }
  const issued = requestMyFishFileApproval(approvals, input)
  if (!issued.ok) throw new Error(issued.code)
  if (options.approved !== false) {
    const request = issued.request
    const consumed = approvals.consume(request.id, {
      approvalRef: request.id, ticketId: request.ticketId, assignmentId: request.assignmentId, ownerEpoch: request.ownerEpoch,
      argsDigest: request.argsDigest, target: request.target, audience: request.audience, action: request.action, scope: request.scope,
      recipient: request.recipient, manifestDigest: request.manifestDigest,
    })
    if (!consumed.ok) throw new Error(consumed.code)
  }
  const receipt = {
    ticketId: 'ticket-1', execution: { ticketId: 'ticket-1', assignmentId: 'assignment-1', ownerEpoch: 1 }, channel,
    artifact: { manifestId, manifestRevision: 1, packageArtifactId: `package-${number}`, bytes, packageSha256, filename,
      deliveryKey: intentId, noticeKind: 'terminal' as const },
  }
  return { intentId, receipt }
}

describe('R4/R5 file gate', () => {
  it('accepts a consumed owner-private Markdown approval and charges its slot permanently', () => {
    const { store, approvals, gate } = rig()
    const intent = approvedIntent(store, approvals, 1)
    expect(gate.verifyIntent(intent.intentId, intent.receipt)).toEqual({ ok: true })
    expect(store.get('myfish.file-attempts')).toBe(1)
    store.close()
  })

  it('refuses group targets, unsupported extensions, oversize and pre-approval intents without charging a slot', () => {
    const { store, approvals, gate } = rig()
    const good = approvedIntent(store, approvals, 2)
    expect(gate.verifyIntent(id(20), { ...good.receipt, channel: { ...good.receipt.channel, address: { conversation_id: OWNER, kind: 'group' } } }))
      .toEqual({ ok: false, code: 'FILE_TARGET_NOT_PRIVATE' })
    expect(gate.verifyIntent(good.intentId, { ...good.receipt, artifact: { ...good.receipt.artifact, filename: 'task.txt' } }))
      .toEqual({ ok: false, code: 'FILE_NOT_MARKDOWN' })
    expect(gate.verifyIntent(good.intentId, { ...good.receipt, artifact: { ...good.receipt.artifact, bytes: MYFISH_FILE_REGULAR_MAX_BYTES + 1 } }))
      .toEqual({ ok: false, code: 'FILE_OVERSIZE' })
    const pending = approvedIntent(store, approvals, 3, { approved: false })
    expect(gate.verifyIntent(pending.intentId, pending.receipt)).toEqual({ ok: false, code: 'FILE_APPROVAL_REQUIRED' })
    expect(store.get('myfish.file-attempts')).toBeUndefined()
    store.close()
  })

  it('accepts a regular .zip workspace package up to the 5 MiB inline cap and charges one slot', () => {
    const { store, approvals, gate } = rig()
    const zip = approvedIntent(store, approvals, 4, { bytes: 4 * 1024 * 1024, filename: 'task-4-r1.zip' })
    expect(gate.verifyIntent(zip.intentId, zip.receipt)).toEqual({ ok: true })
    expect(store.get('myfish.file-attempts')).toBe(1)
    store.close()
  })

  it('stops at four owner-private approvals and refuses every later file intent', () => {
    const { store, approvals, gate } = rig()
    for (let i = 1; i <= MYFISH_FILE_ATTEMPT_LIMIT; i++) {
      const intent = approvedIntent(store, approvals, i)
      expect(gate.verifyIntent(intent.intentId, intent.receipt)).toEqual({ ok: true })
    }
    const over = approvedIntent(store, approvals, 9)
    expect(gate.verifyIntent(over.intentId, over.receipt)).toEqual({ ok: false, code: 'FILE_BUDGET_EXCEEDED' })
    expect(store.get('myfish.file-attempts')).toBe(MYFISH_FILE_ATTEMPT_LIMIT)
    store.close()
  })
})
