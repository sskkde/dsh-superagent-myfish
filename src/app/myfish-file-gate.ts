/**
 * R4/R5 file gate: the closed R3 M34 permit is not reused here. A new owner-private Markdown delivery must carry a
 * consumed, durable ApprovalRequest in the existing Store and the same Outbox intent id. No second auth or delivery ledger.
 */
import { createHash } from 'node:crypto'
import { executionRefOf, type ExecutionRef, type OutboundMessage, type Trigger } from '../core/index.ts'
import { KV, type Key } from '../kv.ts'
import { acceptApproval } from '../router/decide.ts'
import { Approvals, MYFISH_FILE_UPLOAD_ACTION, type ApprovalRequest, type FileDeliveryApprovalV1 } from '../router/approval.ts'
import type { Store } from './store.ts'
import type { Outbox } from './outbox.ts'
import { INLINE_BASE64_MAX_BYTES, type ArtifactManifestV1 } from './artifacts.ts'
import type { FileGateAcceptance } from './acceptance-adapter.ts'

export const MYFISH_FILE_ATTEMPT_LIMIT = 4
export const MYFISH_FILE_MAX_BYTES = 65_536
/** #48 D9: the regular (non-B5) private-file cap is the same raw 5 MiB bound the inline-base64 transport accepts. */
export const MYFISH_FILE_REGULAR_MAX_BYTES = INLINE_BASE64_MAX_BYTES
/** Regular sealed packages are a Markdown report or a workspace ZIP attachment package. */
const MYFISH_FILE_REGULAR_EXTENSIONS = ['.md', '.zip'] as const
/** The isolated B5 supplement keeps its original Markdown-only bound. */
const MYFISH_FILE_B5_EXTENSIONS = ['.md'] as const
function fileExtensionAllowed(filename: string, extensions: readonly string[]): boolean {
  const lower = filename.toLowerCase()
  return extensions.some(extension => lower.endsWith(extension))
}
export const B5_FILE_SUPPLEMENT_RUN_ID = 'r4r5-20261129T090500Z-7c2d94b1'
export const B5_FILE_SUPPLEMENT_EXPIRES_AT = '2026-12-02T18:00:00+08:00'
export const B5_FILE_SUPPLEMENT_CASE_WINDOW_MS = 60 * 60 * 1000
const B5_FILE_SUPPLEMENT_PRIOR_ATTEMPTS = 4
const MYFISH_FILE_ATTEMPTS_KEY = 'myfish.file-attempts'
const B5_FILE_SUPPLEMENT_KEY = 'myfish.file-attempt-supplement' as Key<B5FileSupplementMarker>
const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

/** Trusted run-only authorization facts plus the exact post-seal artifact binding, supplied by the isolated Machine config. */
export interface B5FileSupplement {
  readonly runId: string
  readonly authorizationRef: string
  readonly priorAttempts: 4
  readonly ownerId: string
  readonly groupId: string
  readonly expiresAt: string
  readonly caseStartedAt: string
  readonly ticketId: string
  readonly assignmentId: string
  readonly ownerEpoch: number
  readonly intentId: string
  readonly approvalId: string
  readonly manifestId: string
  readonly manifestRevision: number
  readonly manifestDigest: string
  readonly packageArtifactId: string
  readonly packageSha256: string
  readonly bytes: number
  readonly filename: string
  readonly deliveryKey: string
}

interface B5FileSupplementMarker {
  readonly schema_version: 1
  readonly run_id: typeof B5_FILE_SUPPLEMENT_RUN_ID
  readonly prior_attempts: 4
  readonly mode: 'required' | 'armed' | 'consumed' | 'invalid'
  readonly grant?: B5FileSupplement
  readonly binding?: B5FileSupplementBinding
  readonly consumed_at?: string
}

interface B5FileSupplementBinding {
  readonly approvalId: string
  readonly intentId: string
  readonly ticketId: string
  readonly assignmentId: string
  readonly ownerEpoch: number
  readonly ownerId: string
  readonly groupId: string
  readonly manifestId: string
  readonly manifestRevision: number
  readonly manifestDigest: string
  readonly packageArtifactId: string
  readonly packageSha256: string
  readonly bytes: number
  readonly filename: string
  readonly deliveryKey: string
}

const B5_FILE_SUPPLEMENT_KEYS = [
  'runId', 'authorizationRef', 'priorAttempts', 'ownerId', 'groupId', 'expiresAt', 'caseStartedAt', 'ticketId',
  'assignmentId', 'ownerEpoch', 'intentId', 'approvalId', 'manifestId', 'manifestRevision', 'manifestDigest',
  'packageArtifactId', 'packageSha256', 'bytes', 'filename', 'deliveryKey',
] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort()
  const expected = [...keys].sort()
  return actual.length === expected.length && actual.every((key, index) => key === expected[index])
}

function boundedId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_.@-]{1,128}$/u.test(value)
}

function normalizeB5FileSupplement(value: unknown): B5FileSupplement | undefined {
  if (!isRecord(value) || !hasExactKeys(value, B5_FILE_SUPPLEMENT_KEYS)) return undefined
  if (value.runId !== B5_FILE_SUPPLEMENT_RUN_ID || typeof value.authorizationRef !== 'string'
    || value.authorizationRef.trim() === '' || value.authorizationRef.length > 256
    || value.priorAttempts !== B5_FILE_SUPPLEMENT_PRIOR_ATTEMPTS || !boundedId(value.ownerId) || !boundedId(value.groupId)
    || typeof value.expiresAt !== 'string' || Date.parse(value.expiresAt) !== Date.parse(B5_FILE_SUPPLEMENT_EXPIRES_AT)
    || typeof value.caseStartedAt !== 'string' || !Number.isFinite(Date.parse(value.caseStartedAt))
    || !boundedId(value.ticketId) || !boundedId(value.assignmentId)
    || !Number.isSafeInteger(value.ownerEpoch) || (value.ownerEpoch as number) < 1
    || typeof value.intentId !== 'string' || !/^[0-9a-f]{32}$/u.test(value.intentId)
    || value.approvalId !== value.intentId || !boundedId(value.manifestId)
    || !Number.isSafeInteger(value.manifestRevision) || (value.manifestRevision as number) < 1
    || typeof value.manifestDigest !== 'string' || !/^[0-9a-f]{64}$/u.test(value.manifestDigest)
    || !boundedId(value.packageArtifactId) || typeof value.packageSha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(value.packageSha256)
    || !Number.isSafeInteger(value.bytes) || (value.bytes as number) < 1 || (value.bytes as number) > MYFISH_FILE_MAX_BYTES
    || typeof value.filename !== 'string' || !value.filename.toLowerCase().endsWith('.md')
    || value.deliveryKey !== value.intentId) return undefined
  return {
    runId: B5_FILE_SUPPLEMENT_RUN_ID, authorizationRef: value.authorizationRef, priorAttempts: B5_FILE_SUPPLEMENT_PRIOR_ATTEMPTS,
    ownerId: value.ownerId, groupId: value.groupId, expiresAt: B5_FILE_SUPPLEMENT_EXPIRES_AT, caseStartedAt: value.caseStartedAt,
    ticketId: value.ticketId, assignmentId: value.assignmentId, ownerEpoch: value.ownerEpoch as number,
    intentId: value.intentId, approvalId: value.approvalId, manifestId: value.manifestId,
    manifestRevision: value.manifestRevision as number, manifestDigest: value.manifestDigest,
    packageArtifactId: value.packageArtifactId, packageSha256: value.packageSha256, bytes: value.bytes as number,
    filename: value.filename, deliveryKey: value.deliveryKey,
  }
}

function sameB5FileSupplement(left: B5FileSupplement, right: B5FileSupplement): boolean {
  return B5_FILE_SUPPLEMENT_KEYS.every(key => left[key] === right[key])
}

const B5_FILE_SUPPLEMENT_BINDING_KEYS = [
  'approvalId', 'intentId', 'ticketId', 'assignmentId', 'ownerEpoch', 'ownerId', 'groupId', 'manifestId',
  'manifestRevision', 'manifestDigest', 'packageArtifactId', 'packageSha256', 'bytes', 'filename', 'deliveryKey',
] as const

function normalizeB5FileSupplementBinding(value: unknown): B5FileSupplementBinding | undefined {
  if (!isRecord(value) || !hasExactKeys(value, B5_FILE_SUPPLEMENT_BINDING_KEYS)
    || typeof value.approvalId !== 'string' || !/^[0-9a-f]{32}$/u.test(value.approvalId)
    || value.intentId !== value.approvalId || !boundedId(value.ticketId) || !boundedId(value.assignmentId)
    || !Number.isSafeInteger(value.ownerEpoch) || (value.ownerEpoch as number) < 1
    || !boundedId(value.ownerId) || !boundedId(value.groupId) || !boundedId(value.manifestId)
    || !Number.isSafeInteger(value.manifestRevision) || (value.manifestRevision as number) < 1
    || typeof value.manifestDigest !== 'string' || !/^[0-9a-f]{64}$/u.test(value.manifestDigest)
    || !boundedId(value.packageArtifactId) || typeof value.packageSha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(value.packageSha256)
    || !Number.isSafeInteger(value.bytes) || (value.bytes as number) < 1 || (value.bytes as number) > MYFISH_FILE_MAX_BYTES
    || typeof value.filename !== 'string' || !value.filename.toLowerCase().endsWith('.md') || value.deliveryKey !== value.intentId) return undefined
  return {
    approvalId: value.approvalId, intentId: value.intentId, ticketId: value.ticketId, assignmentId: value.assignmentId,
    ownerEpoch: value.ownerEpoch as number, ownerId: value.ownerId, groupId: value.groupId, manifestId: value.manifestId,
    manifestRevision: value.manifestRevision as number, manifestDigest: value.manifestDigest,
    packageArtifactId: value.packageArtifactId, packageSha256: value.packageSha256, bytes: value.bytes as number,
    filename: value.filename, deliveryKey: value.deliveryKey,
  }
}

function isB5FileSupplementMarker(value: unknown): value is B5FileSupplementMarker {
  if (!isRecord(value) || value.schema_version !== 1 || value.run_id !== B5_FILE_SUPPLEMENT_RUN_ID
    || value.prior_attempts !== B5_FILE_SUPPLEMENT_PRIOR_ATTEMPTS
    || !['required', 'armed', 'consumed', 'invalid'].includes(String(value.mode))) return false
  const base = ['schema_version', 'run_id', 'prior_attempts', 'mode']
  if (value.mode === 'invalid' || value.mode === 'required') return hasExactKeys(value, base)
  const grant = normalizeB5FileSupplement(value.grant)
  if (grant === undefined || !hasExactKeys(value, value.mode === 'armed'
    ? [...base, 'grant'] : [...base, 'grant', 'binding', 'consumed_at'])) return false
  if (value.mode === 'armed') return true
  return normalizeB5FileSupplementBinding(value.binding) !== undefined
    && typeof value.consumed_at === 'string' && Number.isFinite(Date.parse(value.consumed_at))
}

/** True for an armed, consumed, malformed, or unreadable marker; callers must suppress legacy/M34 file routing. */
export function hasB5FileSupplementMarker(store: Pick<Store, 'get'>): boolean {
  try { return store.get(B5_FILE_SUPPLEMENT_KEY) !== undefined }
  catch { return true }
}

interface B5FileSupplementSetup {
  readonly strict: boolean
  readonly grant?: B5FileSupplement
  readonly code?: string
}

function supplementMarkerBase(mode: B5FileSupplementMarker['mode']): Pick<B5FileSupplementMarker, 'schema_version' | 'run_id' | 'prior_attempts' | 'mode'> {
  return { schema_version: 1, run_id: B5_FILE_SUPPLEMENT_RUN_ID, prior_attempts: B5_FILE_SUPPLEMENT_PRIOR_ATTEMPTS, mode }
}

export interface MyFishFilePolicy {
  readonly owner_ids: readonly string[]
  readonly allowed_groups: readonly string[]
}

export interface MyFishFileApprovalInput {
  readonly ticketId: string
  readonly execution: ExecutionRef
  readonly recipient: string
  readonly manifestDigest: string
  readonly fileDelivery: FileDeliveryApprovalV1
  /** True only for the isolated B5 supplement run: keeps the 64 KiB Markdown-only bound. */
  readonly b5Strict?: boolean
}

export interface MyFishFileGate {
  verifyIntent(intentId: string, receipt: {
    ticketId?: string
    execution?: OutboundMessage['execution']
    channel: OutboundMessage['channel']
    artifact?: OutboundMessage['artifact']
  }): { ok: true } | { ok: false; code: string }
}

/**
 * Bind every value which can change the file action into the existing ApprovalRequest's argsDigest. Keep key order fixed so
 * the same binding is reproduced from the durable receipt after restart.
 */
export function myFishFileOriginScopeCode(store: Store, ticketId: string, currentPolicy?: MyFishFilePolicy | null): string | undefined {
  const ticket = store.tickets.get(ticketId)
  if (ticket === undefined) return 'FILE_TICKET_UNKNOWN'
  const origin = store.triggers.get(ticket.origin.triggerId)
  if (origin === undefined) return 'FILE_ORIGIN_UNKNOWN'
  if (origin.channel?.address.kind === 'group') {
    const groupId = origin.channel.address.conversation_id
    const policy = currentPolicy === undefined ? store.get(KV.router.channelPolicy) : currentPolicy
    if (typeof groupId !== 'string' || groupId === '' || policy === undefined || policy === null
      || !Array.isArray(policy.allowed_groups) || !policy.allowed_groups.includes(groupId)) return 'FILE_ORIGIN_SCOPE_REVOKED'
  }
  return undefined
}

export function myFishFileManifestExecutionCode(store: Store, manifest: ArtifactManifestV1, expected: ExecutionRef): string | undefined {
  const ticket = store.tickets.get(manifest.ticket_id)
  if (ticket === undefined || ticket.id !== expected.ticketId) return 'FILE_TICKET_UNKNOWN'
  const current = executionRefOf(ticket)
  if (current === undefined || current.ticketId !== expected.ticketId || current.assignmentId !== expected.assignmentId
    || current.ownerEpoch !== expected.ownerEpoch) return 'FILE_EXECUTION_STALE'
  if (manifest.origin.kind === 'execution_report') {
    const origin = manifest.origin.execution
    if (origin.ticketId !== expected.ticketId || origin.assignmentId !== expected.assignmentId || origin.ownerEpoch !== expected.ownerEpoch) {
      return 'FILE_REPORT_EXECUTION_MISMATCH'
    }
    const assignment = ticket.assignments.find(item => item.id === origin.assignmentId)
    if ((assignment?.report?.revision ?? 1) !== manifest.origin.report_revision) return 'FILE_REPORT_REVISION_MISMATCH'
    return undefined
  }
  const origin = manifest.origin
  if (origin.ticket_id !== ticket.id || origin.ledger_revision !== ticket.ledgerRevision) return 'FILE_STATUS_LEDGER_REVISION_MISMATCH'
  const last = origin.last_execution
  if (last === undefined || last.ticket_id !== expected.ticketId || last.assignment_id !== expected.assignmentId
    || last.owner_epoch !== expected.ownerEpoch) return 'FILE_STATUS_EXECUTION_MISMATCH'
  return undefined
}

export function myFishFileApprovalArgsDigest(input: MyFishFileApprovalInput): string {
  const file = input.fileDelivery
  return sha256(JSON.stringify({
    action: MYFISH_FILE_UPLOAD_ACTION,
    intentId: file.intentId,
    ticketId: input.ticketId,
    assignmentId: input.execution.assignmentId,
    ownerEpoch: input.execution.ownerEpoch,
    recipient: input.recipient,
    target: `qq:private:${input.recipient}`,
    audience: 'owner_private',
    scope: `qq:private:${input.recipient}`,
    manifestDigest: input.manifestDigest,
    fileDelivery: {
      intentId: file.intentId,
      source: file.channel.source,
      thread: file.channel.thread,
      conversationId: file.channel.address.conversation_id,
      manifestId: file.manifestId,
      manifestRevision: file.manifestRevision,
      packageArtifactId: file.packageArtifactId,
      bytes: file.bytes,
      packageSha256: file.packageSha256,
      filename: file.filename,
      deliveryKey: file.deliveryKey,
      noticeKind: file.noticeKind,
    },
  }))
}

/**
 * Idempotently issues the one file-upload ApprovalRequest. `id` is the future Outbox intent id, so a repeated publish can
 * neither mint another authorization nor create another upload identity.
 */
export function requestMyFishFileApproval(approvals: Approvals, input: MyFishFileApprovalInput):
  { ok: true; request: ApprovalRequest; created: boolean } | { ok: false; code: string } {
  const file = input.fileDelivery
  if (file.intentId === '' || file.intentId !== file.deliveryKey || !/^[0-9a-f]{32}$/u.test(file.intentId)) return { ok: false, code: 'FILE_APPROVAL_INTENT_INVALID' }
  if (input.execution.ticketId !== input.ticketId || !Number.isSafeInteger(input.execution.ownerEpoch) || input.execution.ownerEpoch < 1
    || input.recipient.trim() === '' || !/^[0-9a-f]{64}$/u.test(input.manifestDigest)) return { ok: false, code: 'FILE_APPROVAL_BINDING_INVALID' }
  if (file.channel.source !== 'qq' || file.channel.address.kind !== 'private'
    || file.channel.thread !== input.recipient || file.channel.address.conversation_id !== input.recipient) {
    return { ok: false, code: 'FILE_TARGET_NOT_OWNER_PRIVATE' }
  }
  const b5Strict = input.b5Strict === true
  const maxBytes = b5Strict ? MYFISH_FILE_MAX_BYTES : MYFISH_FILE_REGULAR_MAX_BYTES
  const extensions = b5Strict ? MYFISH_FILE_B5_EXTENSIONS : MYFISH_FILE_REGULAR_EXTENSIONS
  if (file.manifestId === '' || file.manifestRevision < 1 || !Number.isSafeInteger(file.manifestRevision)
    || file.packageArtifactId === '' || !Number.isSafeInteger(file.bytes) || file.bytes <= 0 || file.bytes > maxBytes
    || !/^[0-9a-f]{64}$/u.test(file.packageSha256) || !fileExtensionAllowed(file.filename, extensions) || file.noticeKind !== 'terminal') {
    return { ok: false, code: 'FILE_APPROVAL_ARTIFACT_INVALID' }
  }
  const target = `qq:private:${input.recipient}`
  const scope = target
  const argsDigest = myFishFileApprovalArgsDigest(input)
  const existing = approvals.get(file.intentId)
  if (existing !== undefined) {
    const same = existing.action === MYFISH_FILE_UPLOAD_ACTION && existing.ticketId === input.ticketId
      && existing.assignmentId === input.execution.assignmentId && existing.ownerEpoch === input.execution.ownerEpoch
      && existing.recipient === input.recipient && existing.target === target && existing.audience === 'owner_private'
      && existing.scope === scope && existing.manifestDigest === input.manifestDigest && existing.argsDigest === argsDigest
      && JSON.stringify(existing.fileDelivery) === JSON.stringify(file)
    return same ? { ok: true, request: existing, created: false } : { ok: false, code: 'FILE_APPROVAL_BINDING_CONFLICT' }
  }
  try {
    const request = approvals.request({
      id: file.intentId, ticketId: input.ticketId, assignmentId: input.execution.assignmentId, ownerEpoch: input.execution.ownerEpoch,
      action: MYFISH_FILE_UPLOAD_ACTION, argsDigest, target, audience: 'owner_private', scope, recipient: input.recipient,
      manifestDigest: input.manifestDigest, fileDelivery: file,
    })
    return { ok: true, request, created: true }
  } catch {
    return { ok: false, code: 'FILE_APPROVAL_REQUEST_FAILED' }
  }
}

/**
 * Consume/revoke a sealed-file approval only for the canonical, authenticated owner-private QQ ingress. Approve and the
 * single existing Outbox receipt/effect are committed inside the same Store transaction; after a restart the durable
 * request is already consumed and the durable Outbox remains queued/sending/unknown/sent, never minted a second time.
 * D4 (#103): the returned status only proves approval and Outbox enqueue; it never implies the file was sent. The host
 * advances its recent summary to `file_sent` only when the Outbox durable receipt later settles `sent`.
 */
export function consumeMyFishFileApproval(input: {
  readonly store: Store
  readonly approvals: Approvals
  readonly outbox: Pick<Outbox, 'send'>
  readonly trigger: Trigger
  readonly approvalId: string
  readonly decision: 'approve' | 'reject'
  readonly ownerId: string
  readonly policy?: () => MyFishFilePolicy | undefined
  readonly now?: () => string
  /** Historical B5 acceptance mode; absent keeps the legacy durable-marker probe. */
  readonly acceptance?: FileGateAcceptance
}): { ok: true; status: 'approved' | 'rejected' } | { ok: false; code: string } {
  const { store, approvals, outbox, trigger, approvalId, decision, ownerId } = input
  return store.atomic(() => {
    const request = approvals.get(approvalId)
    if (request === undefined || request.action !== MYFISH_FILE_UPLOAD_ACTION || request.fileDelivery === undefined) {
      return { ok: false, code: 'FILE_APPROVAL_UNKNOWN' } as const
    }
    let currentPolicy: MyFishFilePolicy | null | undefined
    try { currentPolicy = input.policy === undefined ? store.get(KV.router.channelPolicy) : input.policy() ?? null }
    catch { currentPolicy = null }
    if (currentPolicy === undefined || currentPolicy === null) return { ok: false, code: 'CHANNEL_POLICY_UNAVAILABLE' } as const
    if (!canonicalOwnerApprovalIngress(store, trigger, approvalId, decision, ownerId, request.recipient, currentPolicy)) {
      return { ok: false, code: 'FILE_APPROVAL_INGRESS_UNTRUSTED' } as const
    }
    if (request.id !== request.fileDelivery.intentId || request.fileDelivery.deliveryKey !== request.id) {
      return { ok: false, code: 'FILE_APPROVAL_BINDING_MISMATCH' } as const
    }
    if (decision === 'reject') {
      if (request.consumedAt !== null) return { ok: false, code: 'APPROVAL_ALREADY_CONSUMED' } as const
      if (request.revokedAt !== null) return { ok: false, code: 'APPROVAL_REVOKED' } as const
      approvals.revoke(request.id)
      return { ok: true, status: 'rejected' } as const
    }
    const now = input.now ?? (() => new Date().toISOString())
    const nowMs = Date.parse(now())
    const expiresAtMs = Date.parse(request.expiresAt)
    if (!Number.isFinite(nowMs) || !Number.isFinite(expiresAtMs) || nowMs >= expiresAtMs) return { ok: false, code: 'APPROVAL_EXPIRED' } as const
    if (request.revokedAt !== null) return { ok: false, code: 'APPROVAL_REVOKED' } as const
    if (request.consumedAt !== null) return { ok: false, code: 'APPROVAL_ALREADY_CONSUMED' } as const
    const file = request.fileDelivery
    const ticket = store.tickets.get(request.ticketId)
    const current = ticket === undefined ? undefined : executionRefOf(ticket)
    if (current === undefined || current.ticketId !== request.ticketId || current.assignmentId !== request.assignmentId
      || current.ownerEpoch !== request.ownerEpoch) return { ok: false, code: 'APPROVAL_REF_STALE' } as const
    const b5Strict = input.acceptance === undefined ? hasB5FileSupplementMarker(store) : input.acceptance.strict
    const artifactCode = verifySealedArtifact(store, request, file, currentPolicy, b5Strict)
    if (artifactCode !== undefined) return { ok: false, code: artifactCode } as const
    if (store.receipts.get(request.id) !== undefined) return { ok: false, code: 'FILE_OUTBOX_INTENT_ALREADY_EXISTS' } as const
    const actualInput: MyFishFileApprovalInput = {
      ticketId: request.ticketId, execution: current, recipient: ownerId, manifestDigest: request.manifestDigest, fileDelivery: file,
    }
    const target = `qq:private:${ownerId}`
    const proof = {
      replyRef: null, approvalRef: approvalId, ticketId: current.ticketId, assignmentId: current.assignmentId, ownerEpoch: current.ownerEpoch,
      argsDigest: myFishFileApprovalArgsDigest(actualInput), target, audience: 'owner_private', action: MYFISH_FILE_UPLOAD_ACTION,
      scope: target, recipient: ownerId, manifestDigest: request.manifestDigest,
    }
    const accepted = acceptApproval({ approvals, approvalId, proof, current })
    if (!accepted.ok) return { ok: false, code: accepted.code } as const
    outbox.send({
      id: request.id, channel: file.channel, text: '', kind: 'notice', ticketId: request.ticketId, execution: current,
      artifact: {
        manifestId: file.manifestId, manifestRevision: file.manifestRevision, packageArtifactId: file.packageArtifactId,
        bytes: file.bytes, packageSha256: file.packageSha256, filename: file.filename, deliveryKey: file.deliveryKey,
        noticeKind: file.noticeKind,
      },
    })
    return { ok: true, status: 'approved' } as const
  })
}

function initializeB5FileSupplement(store: Store, requireSupplement: boolean | undefined, rawSupplement: unknown): B5FileSupplementSetup {
  let observed: unknown
  try { observed = store.get(B5_FILE_SUPPLEMENT_KEY) }
  catch { return { strict: true, code: 'FILE_SUPPLEMENT_STATE_UNAVAILABLE' } }
  const supplied = rawSupplement !== undefined
  const strict = requireSupplement === true || supplied || observed !== undefined
  return initializeB5FileSupplementMode(store, {
    strict,
    requireSupplement: requireSupplement === true,
    ...(supplied ? { supplement: rawSupplement as B5FileSupplement } : {}),
  })
}

function initializeB5FileSupplementMode(store: Store, mode: FileGateAcceptance): B5FileSupplementSetup {
  if (!mode.strict) return { strict: false }
  const supplied = mode.supplement !== undefined
  const grant = supplied ? normalizeB5FileSupplement(mode.supplement) : undefined
  let setupCode: string | undefined
  try {
    store.atomic(() => {
      const current = store.get(B5_FILE_SUPPLEMENT_KEY)
      if (current === undefined) {
        let marker: B5FileSupplementMarker
        if (mode.requireSupplement !== true || (supplied && grant === undefined)) {
          marker = { ...supplementMarkerBase('invalid') }
          setupCode = 'FILE_SUPPLEMENT_CONFIGURATION_INVALID'
        } else if (grant === undefined) {
          marker = { ...supplementMarkerBase('required') }
          setupCode = 'FILE_SUPPLEMENT_NOT_BOUND'
        } else {
          marker = { ...supplementMarkerBase('armed'), grant }
        }
        store.set(B5_FILE_SUPPLEMENT_KEY, marker)
        return
      }
      if (!isB5FileSupplementMarker(current)) { setupCode = 'FILE_SUPPLEMENT_STATE_INVALID'; return }
      if (current.mode === 'invalid') { setupCode = 'FILE_SUPPLEMENT_STATE_INVALID'; return }
      if (mode.requireSupplement !== true) { setupCode = 'FILE_SUPPLEMENT_CONFIG_REQUIRED'; return }
      if (grant === undefined) { setupCode = 'FILE_SUPPLEMENT_NOT_BOUND'; return }
      if (current.mode === 'required') {
        store.set(B5_FILE_SUPPLEMENT_KEY, { ...supplementMarkerBase('armed'), grant })
        return
      }
      if (current.grant === undefined || !sameB5FileSupplement(current.grant, grant)) {
        setupCode = 'FILE_SUPPLEMENT_CONFIGURATION_CONFLICT'
      }
    })
  } catch {
    return { strict: true, code: 'FILE_SUPPLEMENT_STATE_UNAVAILABLE' }
  }
  return { strict: true, ...(grant === undefined ? {} : { grant }), ...(setupCode === undefined ? {} : { code: setupCode }) }
}

function supplementBindingFor(store: Store, grant: B5FileSupplement, request: ApprovalRequest,
  intentId: string, receipt: { ticketId?: string; execution?: OutboundMessage['execution'] }, ownerId: string,
  policy: MyFishFilePolicy): B5FileSupplementBinding | undefined {
  const file = request.fileDelivery
  if (file === undefined || grant.intentId !== intentId || grant.approvalId !== request.id || request.id !== intentId
    || grant.ticketId !== request.ticketId || receipt.ticketId !== grant.ticketId
    || grant.assignmentId !== request.assignmentId || grant.ownerEpoch !== request.ownerEpoch
    || receipt.execution?.ticketId !== grant.ticketId || receipt.execution.assignmentId !== grant.assignmentId
    || receipt.execution.ownerEpoch !== grant.ownerEpoch || ownerId !== grant.ownerId || request.recipient !== grant.ownerId
    || request.manifestDigest !== grant.manifestDigest || file.intentId !== grant.intentId || file.deliveryKey !== grant.deliveryKey
    || file.manifestId !== grant.manifestId || file.manifestRevision !== grant.manifestRevision
    || file.packageArtifactId !== grant.packageArtifactId || file.packageSha256 !== grant.packageSha256
    || file.bytes !== grant.bytes || file.filename !== grant.filename || file.channel.source !== 'qq'
    || file.channel.address.kind !== 'private' || file.channel.thread !== grant.ownerId
    || file.channel.address.conversation_id !== grant.ownerId || !policy.owner_ids.includes(grant.ownerId)
    || !policy.allowed_groups.includes(grant.groupId)) return undefined
  const ticket = store.tickets.get(grant.ticketId)
  const origin = ticket === undefined ? undefined : store.triggers.get(ticket.origin.triggerId)
  if (origin === undefined || origin.source !== 'qq' || origin.human !== true || origin.actor.source !== 'qq'
    || origin.actor.id !== grant.ownerId || origin.channel?.source !== 'qq' || origin.channel.address?.kind !== 'group'
    || origin.channel.thread !== grant.groupId || origin.channel.address.conversation_id !== grant.groupId) return undefined
  return {
    approvalId: request.id, intentId, ticketId: request.ticketId, assignmentId: request.assignmentId,
    ownerEpoch: request.ownerEpoch, ownerId: grant.ownerId, groupId: grant.groupId,
    manifestId: file.manifestId, manifestRevision: file.manifestRevision, manifestDigest: request.manifestDigest,
    packageArtifactId: file.packageArtifactId, packageSha256: file.packageSha256, bytes: file.bytes,
    filename: file.filename, deliveryKey: file.deliveryKey,
  }
}

function supplementBindingMatchesGrant(binding: B5FileSupplementBinding, grant: B5FileSupplement): boolean {
  return binding.approvalId === grant.approvalId && binding.intentId === grant.intentId && binding.ticketId === grant.ticketId
    && binding.assignmentId === grant.assignmentId && binding.ownerEpoch === grant.ownerEpoch && binding.ownerId === grant.ownerId
    && binding.groupId === grant.groupId && binding.manifestId === grant.manifestId
    && binding.manifestRevision === grant.manifestRevision && binding.manifestDigest === grant.manifestDigest
    && binding.packageArtifactId === grant.packageArtifactId && binding.packageSha256 === grant.packageSha256
    && binding.bytes === grant.bytes && binding.filename === grant.filename && binding.deliveryKey === grant.deliveryKey
}

function supplementDeadlineCode(grant: B5FileSupplement, requestExpiresAt: string, nowMs: number): string | undefined {
  const caseStartedAt = Date.parse(grant.caseStartedAt)
  const runExpiresAt = Date.parse(grant.expiresAt)
  const approvalExpiresAt = Date.parse(requestExpiresAt)
  if (!Number.isFinite(caseStartedAt) || !Number.isFinite(runExpiresAt) || !Number.isFinite(approvalExpiresAt)
    || !Number.isFinite(nowMs)) return 'FILE_SUPPLEMENT_TIME_INVALID'
  if (nowMs < caseStartedAt) return 'FILE_SUPPLEMENT_NOT_STARTED'
  const deadline = Math.min(runExpiresAt, caseStartedAt + B5_FILE_SUPPLEMENT_CASE_WINDOW_MS, approvalExpiresAt)
  return nowMs >= deadline ? 'FILE_SUPPLEMENT_EXPIRED' : undefined
}

export function createMyFishFileGate(store: Store, options: {
  ownerId: () => string; policy?: () => MyFishFilePolicy | undefined; now?: () => string
  requireSupplement?: boolean; supplement?: B5FileSupplement
  /** The acceptance boundary's file mode; takes precedence over the legacy direct options. */
  acceptance?: FileGateAcceptance
}): MyFishFileGate {
  const now = options.now ?? (() => new Date().toISOString())
  const supplementSetup = options.acceptance === undefined
    ? initializeB5FileSupplement(store, options.requireSupplement, options.supplement)
    : initializeB5FileSupplementMode(store, options.acceptance)
  return {
    verifyIntent: (intentId, receipt) => {
      try {
        return store.atomic(() => {
          if (supplementSetup.strict && supplementSetup.code !== undefined) return { ok: false, code: supplementSetup.code }
          const supplementMarker = supplementSetup.strict ? store.get(B5_FILE_SUPPLEMENT_KEY) : undefined
          if (supplementSetup.strict && !isB5FileSupplementMarker(supplementMarker)) {
            return { ok: false, code: 'FILE_SUPPLEMENT_STATE_INVALID' }
          }
          if (supplementSetup.strict && supplementMarker?.mode === 'invalid') return { ok: false, code: 'FILE_SUPPLEMENT_STATE_INVALID' }
          if (supplementSetup.strict && supplementMarker?.mode === 'required') return { ok: false, code: 'FILE_SUPPLEMENT_NOT_BOUND' }
          if (supplementSetup.strict && supplementMarker?.mode === 'consumed') return { ok: false, code: 'FILE_SUPPLEMENT_CONSUMED' }
          if (supplementSetup.strict && (supplementSetup.grant === undefined || supplementMarker?.grant === undefined
            || !sameB5FileSupplement(supplementSetup.grant, supplementMarker.grant))) {
            return { ok: false, code: 'FILE_SUPPLEMENT_CONFIGURATION_CONFLICT' }
          }
          const artifact = receipt.artifact
          if (artifact === undefined) return { ok: false, code: 'FILE_INTENT_NOT_ARTIFACT' }
          if (receipt.channel.address?.kind !== 'private') return { ok: false, code: 'FILE_TARGET_NOT_PRIVATE' }
          const b5Strict = supplementSetup.strict
          if (!fileExtensionAllowed(artifact.filename, b5Strict ? MYFISH_FILE_B5_EXTENSIONS : MYFISH_FILE_REGULAR_EXTENSIONS)) {
            return { ok: false, code: 'FILE_NOT_MARKDOWN' }
          }
          if (artifact.bytes <= 0 || artifact.bytes > (b5Strict ? MYFISH_FILE_MAX_BYTES : MYFISH_FILE_REGULAR_MAX_BYTES)) {
            return { ok: false, code: 'FILE_OVERSIZE' }
          }
          if ((store.deliveries.get(intentId)?.attempts ?? 0) > 0) return { ok: false, code: 'FILE_ATTEMPT_CONSUMED' }
          const storedAttempts = store.get(MYFISH_FILE_ATTEMPTS_KEY)
          const used = typeof storedAttempts === 'number' && Number.isSafeInteger(storedAttempts) && storedAttempts >= 0 ? storedAttempts : 0
          if (supplementSetup.strict ? used !== 0 : used >= MYFISH_FILE_ATTEMPT_LIMIT) {
            return { ok: false, code: supplementSetup.strict ? 'FILE_SUPPLEMENT_LOCAL_ATTEMPT_PRESENT' : 'FILE_BUDGET_EXCEEDED' }
          }
          const request = store.get(KV.approvals.request(intentId))
          if (request === undefined || request.action !== MYFISH_FILE_UPLOAD_ACTION || request.fileDelivery === undefined
            || request.consumedAt === null) return { ok: false, code: 'FILE_APPROVAL_REQUIRED' }
          if (request.revokedAt !== null) return { ok: false, code: 'FILE_APPROVAL_REVOKED' }
          const nowMs = Date.parse(now())
          const expiresAtMs = Date.parse(request.expiresAt)
          const consumedAtMs = request.consumedAt === null ? NaN : Date.parse(request.consumedAt)
          if (!Number.isFinite(nowMs) || !Number.isFinite(expiresAtMs) || nowMs >= expiresAtMs) return { ok: false, code: 'FILE_APPROVAL_EXPIRED' }
          if (!Number.isFinite(consumedAtMs) || consumedAtMs > nowMs) return { ok: false, code: 'FILE_APPROVAL_REQUIRED' }
          let ownerId = ''
          let currentPolicy: MyFishFilePolicy | null | undefined
          try { ownerId = options.ownerId() } catch { /* missing owner binding is a refusal */ }
          try { currentPolicy = options.policy === undefined ? store.get(KV.router.channelPolicy) : options.policy() ?? null }
          catch { currentPolicy = null }
          if (currentPolicy === undefined || currentPolicy === null) return { ok: false, code: 'CHANNEL_POLICY_UNAVAILABLE' }
          if (!sameIntent(request, intentId, receipt, ownerId, currentPolicy)) return { ok: false, code: 'FILE_APPROVAL_BINDING_MISMATCH' }
          const artifactCode = verifySealedArtifact(store, request, request.fileDelivery, currentPolicy, b5Strict)
          if (artifactCode !== undefined) return { ok: false, code: artifactCode }
          if (supplementSetup.strict) {
            const grant = supplementSetup.grant!
            const timeCode = supplementDeadlineCode(grant, request.expiresAt, nowMs)
            if (timeCode !== undefined) return { ok: false, code: timeCode }
            const binding = supplementBindingFor(store, grant, request, intentId, receipt, ownerId, currentPolicy)
            if (binding === undefined || !supplementBindingMatchesGrant(binding, grant)) {
              return { ok: false, code: 'FILE_SUPPLEMENT_BINDING_MISMATCH' }
            }
            const marker = supplementMarker!
            store.set(B5_FILE_SUPPLEMENT_KEY, { ...marker, mode: 'consumed', binding, consumed_at: new Date(nowMs).toISOString() })
          }
          // Count the real current-Store attempt; the historical four remain solely in the bound run authorization.
          store.set(MYFISH_FILE_ATTEMPTS_KEY, used + 1)
          return { ok: true }
        })
      } catch {
        return supplementSetup.strict
          ? { ok: false, code: 'FILE_SUPPLEMENT_STATE_UNAVAILABLE' }
          : { ok: false, code: 'FILE_GATE_STATE_UNAVAILABLE' }
      }
    },
  }
}

function sameIntent(request: ApprovalRequest, intentId: string, receipt: {
  ticketId?: string; execution?: OutboundMessage['execution']; channel: OutboundMessage['channel']; artifact?: OutboundMessage['artifact']
}, ownerId: string, policy: MyFishFilePolicy): boolean {
  const file = request.fileDelivery
  const artifact = receipt.artifact
  const execution = receipt.execution
  if (file === undefined || artifact === undefined || execution === undefined || receipt.ticketId === undefined) return false
  const target = `qq:private:${ownerId}`
  if (ownerId === '' || !Array.isArray(policy.owner_ids) || !policy.owner_ids.includes(ownerId)
    || request.id !== intentId || file.intentId !== intentId || file.deliveryKey !== intentId
    || request.action !== MYFISH_FILE_UPLOAD_ACTION || request.recipient !== ownerId || request.target !== target
    || request.scope !== target || request.audience !== 'owner_private' || receipt.ticketId !== request.ticketId
    || execution.ticketId !== request.ticketId || execution.assignmentId !== request.assignmentId || execution.ownerEpoch !== request.ownerEpoch
    || receipt.channel.source !== 'qq' || receipt.channel.thread !== ownerId || receipt.channel.address.kind !== 'private'
    || receipt.channel.address.conversation_id !== ownerId || file.channel.source !== receipt.channel.source
    || file.channel.thread !== receipt.channel.thread || file.channel.address.kind !== receipt.channel.address.kind
    || file.channel.address.conversation_id !== receipt.channel.address.conversation_id) return false
  if (artifact.manifestId !== file.manifestId || artifact.manifestRevision !== file.manifestRevision
    || artifact.packageArtifactId !== file.packageArtifactId || artifact.bytes !== file.bytes || artifact.packageSha256 !== file.packageSha256
    || artifact.filename !== file.filename || artifact.deliveryKey !== file.deliveryKey || artifact.noticeKind !== file.noticeKind) return false
  return request.argsDigest === myFishFileApprovalArgsDigest({
    ticketId: request.ticketId,
    execution: { ticketId: execution.ticketId, assignmentId: execution.assignmentId, ownerEpoch: execution.ownerEpoch },
    recipient: ownerId,
    manifestDigest: request.manifestDigest,
    fileDelivery: file,
  })
}

function verifySealedArtifact(store: Store, request: ApprovalRequest, file: FileDeliveryApprovalV1, currentPolicy: MyFishFilePolicy,
  b5Strict: boolean): string | undefined {
  const originCode = myFishFileOriginScopeCode(store, request.ticketId, currentPolicy)
  if (originCode !== undefined) return originCode
  const manifest = store.get(KV.artifacts.manifest(file.manifestId))
  const publication = store.get(KV.artifacts.publication(file.manifestId))
  const pkg = store.get(KV.artifacts.package(file.manifestId))
  if (publication?.state !== 'ready') return 'FILE_MANIFEST_NOT_READY'
  if (manifest === undefined || manifest.manifest_id !== file.manifestId || manifest.manifest_revision !== file.manifestRevision
    || manifest.ticket_id !== request.ticketId || manifest.manifest_sha256 !== request.manifestDigest
    || (manifest.audience !== 'owner_private' && manifest.audience !== 'task_private')) return 'FILE_MANIFEST_MISMATCH'
  const executionCode = myFishFileManifestExecutionCode(store, manifest, {
    ticketId: request.ticketId, assignmentId: request.assignmentId, ownerEpoch: request.ownerEpoch,
  })
  if (executionCode !== undefined) return executionCode
  const maxBytes = b5Strict ? MYFISH_FILE_MAX_BYTES : MYFISH_FILE_REGULAR_MAX_BYTES
  const extensions = b5Strict ? MYFISH_FILE_B5_EXTENSIONS : MYFISH_FILE_REGULAR_EXTENSIONS
  if (pkg === undefined || pkg.package_artifact_id !== file.packageArtifactId || pkg.sha256 !== file.packageSha256
    || pkg.bytes !== file.bytes || pkg.filename !== file.filename || !Number.isSafeInteger(file.bytes)
    || file.bytes <= 0 || file.bytes > maxBytes
    || !/^[0-9a-f]{64}$/u.test(file.packageSha256) || !fileExtensionAllowed(file.filename, extensions)) return 'FILE_PACKAGE_MISMATCH'
  if (file.intentId !== request.id || file.deliveryKey !== request.id) return 'FILE_DELIVERY_KEY_MISMATCH'
  return undefined
}

function canonicalOwnerApprovalIngress(store: Store, trigger: Trigger, approvalId: string, decision: 'approve' | 'reject', ownerId: string,
  recipient: string, policy: MyFishFilePolicy): boolean {
  const channel = trigger.channel
  const event = store.triggers.get(trigger.id)
  const receive = store.channelReceive.get(trigger.id)
  const meta = trigger.meta as Record<string, unknown> | undefined
  const metaAudience = meta?.audience
  const receiveAudience = receive?.audience
  const metaApproval = meta?.approval
  const command = /^\s*(批准|同意|拒绝|approve|reject)\s+([0-9a-fA-F][0-9a-fA-F-]{7,63})\s*$/iu.exec(trigger.text)
  const approved = command !== null && command[2]!.toLowerCase() === approvalId.toLowerCase()
    && (/^(批准|同意|approve)$/iu.test(command[1]!) ? 'approve' : 'reject') === decision
  const audienceIsOwnerPrivate = (value: unknown): boolean => typeof value === 'object' && value !== null
    && (value as { kind?: unknown }).kind === 'owner_private'
  return ownerId !== '' && recipient === ownerId && trigger.id !== '' && trigger.human === true
    && trigger.source === 'qq' && trigger.actor.source === 'qq' && trigger.actor.id === ownerId
    && channel?.source === 'qq' && channel.address?.kind === 'private' && channel.address.conversation_id === ownerId && channel.thread === ownerId
    && meta?.injected === false && meta.replayed === false && audienceIsOwnerPrivate(metaAudience)
    && approved && typeof metaApproval === 'object' && metaApproval !== null
    && (metaApproval as { id?: unknown }).id === approvalId
    && ((metaApproval as { decision?: unknown }).decision === decision)
    && event !== undefined && event.id === trigger.id && event.source === 'qq' && event.human === true
    && event.actor.source === 'qq' && event.actor.id === ownerId && event.text === trigger.text
    && event.channel?.source === 'qq' && event.channel.address?.kind === 'private'
    && event.channel.address.conversation_id === ownerId && event.channel.thread === ownerId
    && receive !== undefined && receive.event_key === trigger.id && receive.trigger_id === trigger.id
    && audienceIsOwnerPrivate(receiveAudience) && policy !== undefined && Array.isArray(policy.owner_ids) && policy.owner_ids.includes(ownerId)
}
