/**
 * R4/R5 file gate: the closed R3 M34 permit is not reused here. A new owner-private Markdown delivery must carry a
 * consumed, durable ApprovalRequest in the existing Store and the same Outbox intent id. No second auth or delivery ledger.
 */
import { createHash } from 'node:crypto'
import { executionRefOf, type ExecutionRef, type OutboundMessage, type Trigger } from '../core/index.ts'
import { KV } from '../kv.ts'
import { acceptApproval } from '../router/decide.ts'
import { Approvals, MYFISH_FILE_UPLOAD_ACTION, type ApprovalRequest, type FileDeliveryApprovalV1 } from '../router/approval.ts'
import type { Store } from './store.ts'
import type { Outbox } from './outbox.ts'
import type { ArtifactManifestV1 } from './artifacts.ts'

export const MYFISH_FILE_ATTEMPT_LIMIT = 4
export const MYFISH_FILE_MAX_BYTES = 65_536
const MYFISH_FILE_ATTEMPTS_KEY = 'myfish.file-attempts'
const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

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
  if (file.manifestId === '' || file.manifestRevision < 1 || !Number.isSafeInteger(file.manifestRevision)
    || file.packageArtifactId === '' || !Number.isSafeInteger(file.bytes) || file.bytes <= 0 || file.bytes > MYFISH_FILE_MAX_BYTES
    || !/^[0-9a-f]{64}$/u.test(file.packageSha256) || !file.filename.toLowerCase().endsWith('.md') || file.noticeKind !== 'terminal') {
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
    const artifactCode = verifySealedArtifact(store, request, file, currentPolicy)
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

export function createMyFishFileGate(store: Store, options: {
  ownerId: () => string; policy?: () => MyFishFilePolicy | undefined; now?: () => string
}): MyFishFileGate {
  const now = options.now ?? (() => new Date().toISOString())
  return {
    verifyIntent: (intentId, receipt) => store.atomic(() => {
      const artifact = receipt.artifact
      if (artifact === undefined) return { ok: false, code: 'FILE_INTENT_NOT_ARTIFACT' }
      if (receipt.channel.address?.kind !== 'private') return { ok: false, code: 'FILE_TARGET_NOT_PRIVATE' }
      if (!artifact.filename.toLowerCase().endsWith('.md')) return { ok: false, code: 'FILE_NOT_MARKDOWN' }
      if (artifact.bytes <= 0 || artifact.bytes > MYFISH_FILE_MAX_BYTES) return { ok: false, code: 'FILE_OVERSIZE' }
      if ((store.deliveries.get(intentId)?.attempts ?? 0) > 0) return { ok: false, code: 'FILE_ATTEMPT_CONSUMED' }
      const used = typeof store.get(MYFISH_FILE_ATTEMPTS_KEY) === 'number' ? store.get<number>(MYFISH_FILE_ATTEMPTS_KEY)! : 0
      if (used >= MYFISH_FILE_ATTEMPT_LIMIT) return { ok: false, code: 'FILE_BUDGET_EXCEEDED' }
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
      const artifactCode = verifySealedArtifact(store, request, request.fileDelivery, currentPolicy)
      if (artifactCode !== undefined) return { ok: false, code: artifactCode }
      // The attempt budget is durable and consumed before Outbox stages bytes or marks may_have_submitted.
      store.set(MYFISH_FILE_ATTEMPTS_KEY, used + 1)
      return { ok: true }
    }),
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

function verifySealedArtifact(store: Store, request: ApprovalRequest, file: FileDeliveryApprovalV1, currentPolicy: MyFishFilePolicy): string | undefined {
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
  if (pkg === undefined || pkg.package_artifact_id !== file.packageArtifactId || pkg.sha256 !== file.packageSha256
    || pkg.bytes !== file.bytes || pkg.filename !== file.filename || !Number.isSafeInteger(file.bytes)
    || file.bytes <= 0 || file.bytes > MYFISH_FILE_MAX_BYTES
    || !/^[0-9a-f]{64}$/u.test(file.packageSha256) || !file.filename.toLowerCase().endsWith('.md')) return 'FILE_PACKAGE_MISMATCH'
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
