import { randomUUID } from 'node:crypto'
import { KV } from '../kv.ts'

export interface FileDeliveryApprovalV1 {
  /** The one Outbox intent id; using the same id makes an approval unable to mint a second upload. */
  readonly intentId: string
  readonly channel: { readonly source: string; readonly thread: string; readonly address: { readonly conversation_id: string; readonly kind: 'private' } }
  readonly manifestId: string
  readonly manifestRevision: number
  readonly packageArtifactId: string
  readonly bytes: number
  readonly packageSha256: string
  readonly filename: string
  readonly deliveryKey: string
  readonly noticeKind: 'terminal'
}

export interface ApprovalRequest {
  readonly id: string
  readonly ticketId: string
  /** The assignment the approval was issued to; a retry/handoff that starts another assignment invalidates it. */
  readonly assignmentId: string
  /** The owner epoch the approval was issued under (the ticket's assignment count); any handoff invalidates it. */
  readonly ownerEpoch: number
  /** The Router scope this approval was issued in (principal + conversation + purpose), so it cannot be reused elsewhere. */
  readonly scope: string
  /** Who the approval belongs to (the deployment owner's identity), checked again when it is consumed. */
  readonly recipient: string
  /** Digest of the manifest the action was approved against (target set, audience, file list). */
  readonly manifestDigest: string
  readonly action: string
  readonly argsDigest: string
  readonly target: string
  readonly audience: string
  readonly createdAt: string
  readonly expiresAt: string
  readonly consumedAt: string | null
  readonly revokedAt: string | null
  /** R4/R5 sealed-file upload facts; kept in this same approval authority, not a parallel authorization ledger. */
  readonly fileDelivery?: FileDeliveryApprovalV1
}

export type ApprovalFailure =
  | 'APPROVAL_UNKNOWN'
  | 'APPROVAL_ALREADY_CONSUMED'
  | 'APPROVAL_REVOKED'
  | 'APPROVAL_EXPIRED'
  | 'APPROVAL_ARGS_MISMATCH'
  | 'APPROVAL_TARGET_MISMATCH'
  | 'APPROVAL_AUDIENCE_MISMATCH'
  | 'APPROVAL_ACTION_MISMATCH'
  | 'APPROVAL_SCOPE_MISMATCH'
  | 'APPROVAL_RECIPIENT_MISMATCH'
  | 'APPROVAL_MANIFEST_MISMATCH'
  | 'APPROVAL_TICKET_MISMATCH'
  | 'APPROVAL_ASSIGNMENT_MISMATCH'
  | 'APPROVAL_EPOCH_MISMATCH'
  | 'APPROVAL_MUST_REFERENCE_EVENT'

/** The durable record shape; kv.ts types the `KV.approvals.request` family with it. */
export interface StoredApproval {
  id: string
  ticketId: string
  assignmentId: string
  ownerEpoch: number
  scope: string
  recipient: string
  manifestDigest: string
  action: string
  argsDigest: string
  target: string
  audience: string
  createdAt: string
  expiresAt: string
  consumedAt: string | null
  revokedAt: string | null
  fileDelivery?: FileDeliveryApprovalV1
}

/**
 * The one durable authority approval records live in: the original Store's KV (the same authority the Ticket ledger
 * uses), read and written per record. `Approvals` keeps no state of its own, so a restart (or a second instance over the
 * same Store) sees exactly what was consumed — an in-memory second truth cannot exist.
 */
export interface ApprovalAuthority {
  get(name: string): unknown
  set(name: string, value: unknown): void
  keys(prefix: string): string[]
}

export const MYFISH_FILE_UPLOAD_ACTION = 'myfish.file.upload' as const
const DEFAULT_TTL_MS = 5 * 60 * 1000

/** Every binding of an approval is required: an empty one would make the approval cover "anything". */
function requireNonEmpty(field: string, value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') throw new RangeError(`approval ${field} must be a non-empty string`)
  return value
}

/** One-time approvals bound to one ticket action, its current ExecutionRef (ticket/assignment/owner epoch), argument digest, target and audience. */
export class Approvals {
  readonly #authority: ApprovalAuthority
  readonly #now: () => string
  readonly #ttlMs: number

  constructor(options: { authority: ApprovalAuthority; now?: () => string; ttlMs?: number }) {
    if (options.authority === undefined || typeof options.authority.get !== 'function'
      || typeof options.authority.set !== 'function' || typeof options.authority.keys !== 'function') {
      throw new TypeError('Approvals needs a durable authority (the original Store); no in-memory second ledger is allowed')
    }
    this.#authority = options.authority
    this.#now = options.now ?? (() => new Date().toISOString())
    this.#ttlMs = options.ttlMs ?? DEFAULT_TTL_MS
    if (!Number.isFinite(this.#ttlMs) || this.#ttlMs < 0) throw new RangeError('ttlMs must be a finite non-negative number')
  }

  #read(id: string): StoredApproval | undefined {
    const value = this.#authority.get(KV.approvals.request(id))
    return value !== undefined && typeof value === 'object' ? value as StoredApproval : undefined
  }

  #write(record: StoredApproval): void {
    this.#authority.set(KV.approvals.request(record.id), Object.freeze({ ...record }))
  }

  request(input: {
    ticketId: string
    assignmentId: string
    ownerEpoch: number
    action: string
    argsDigest: string
    target: string
    audience: string
    scope: string
    recipient: string
    manifestDigest: string
    id?: string
    fileDelivery?: FileDeliveryApprovalV1
  }): ApprovalRequest {
    const createdAt = this.#now()
    const createdAtMs = Date.parse(createdAt)
    if (!Number.isFinite(createdAtMs)) throw new RangeError('now must return a valid ISO date-time')
    if (!Number.isInteger(input.ownerEpoch) || input.ownerEpoch < 1) throw new RangeError('approval ownerEpoch must be a positive integer')
    const id = input.id ?? randomUUID()
    if (input.fileDelivery !== undefined && (input.action !== MYFISH_FILE_UPLOAD_ACTION || input.fileDelivery.intentId !== id)) {
      throw new RangeError('file-delivery approval must name its exact Outbox intent')
    }
    if (this.#read(id) !== undefined) throw new Error(`Approval id already exists: ${id}`)
    const record: StoredApproval = {
      id,
      ticketId: requireNonEmpty('ticketId', input.ticketId),
      assignmentId: requireNonEmpty('assignmentId', input.assignmentId),
      ownerEpoch: input.ownerEpoch,
      scope: requireNonEmpty('scope', input.scope),
      recipient: requireNonEmpty('recipient', input.recipient),
      manifestDigest: requireNonEmpty('manifestDigest', input.manifestDigest),
      action: input.action,
      argsDigest: input.argsDigest,
      target: input.target,
      audience: input.audience,
      createdAt,
      expiresAt: new Date(createdAtMs + this.#ttlMs).toISOString(),
      consumedAt: null,
      revokedAt: null,
      ...(input.fileDelivery === undefined ? {} : { fileDelivery: Object.freeze({ ...input.fileDelivery,
        channel: Object.freeze({ ...input.fileDelivery.channel, address: Object.freeze({ ...input.fileDelivery.channel.address }) }) }) }),
    }
    this.#write(record)
    return this.#public(record)
  }

  /** The stored request, for the product route that acts on an approval reference (no mutation). */
  get(id: string): ApprovalRequest | undefined {
    const request = this.#read(id)
    return request === undefined ? undefined : this.#public(request)
  }

  consume(
    id: string,
    proof: {
      replyRef?: string | null; approvalRef?: string | null
      ticketId: string; assignmentId: string; ownerEpoch: number
      argsDigest: string; target: string; audience: string
      action: string; scope: string; recipient: string; manifestDigest: string
    },
  ): { ok: true; request: ApprovalRequest } | { ok: false; code: ApprovalFailure } {
    const request = this.#read(id)
    if (!request) return { ok: false, code: 'APPROVAL_UNKNOWN' }
    if (proof.replyRef !== request.id && proof.approvalRef !== request.id) {
      return { ok: false, code: 'APPROVAL_MUST_REFERENCE_EVENT' }
    }
    // 批准覆盖的是那一次具体操作：动作、参数、目标、受众、scope、recipient、manifest 任一变化都使旧批准失效。
    // 这七项都是**必填**：缺一个就不是"这次具体操作"的批准，直接拒绝。
    if (proof.action !== request.action) return { ok: false, code: 'APPROVAL_ACTION_MISMATCH' }
    if (proof.argsDigest !== request.argsDigest) return { ok: false, code: 'APPROVAL_ARGS_MISMATCH' }
    if (proof.scope !== request.scope) return { ok: false, code: 'APPROVAL_SCOPE_MISMATCH' }
    if (proof.recipient !== request.recipient) return { ok: false, code: 'APPROVAL_RECIPIENT_MISMATCH' }
    if (proof.manifestDigest !== request.manifestDigest) return { ok: false, code: 'APPROVAL_MANIFEST_MISMATCH' }
    if (proof.target !== request.target) return { ok: false, code: 'APPROVAL_TARGET_MISMATCH' }
    if (proof.audience !== request.audience) return { ok: false, code: 'APPROVAL_AUDIENCE_MISMATCH' }
    // ExecutionRef 绑定：换票、换 assignment（重试/交接）或换代（owner epoch 前进）都使旧批准失效——
    // 一个票上发的批准不能给另一张票或下一任 owner 用。
    if (proof.ticketId !== request.ticketId) return { ok: false, code: 'APPROVAL_TICKET_MISMATCH' }
    if (proof.assignmentId !== request.assignmentId) return { ok: false, code: 'APPROVAL_ASSIGNMENT_MISMATCH' }
    if (proof.ownerEpoch !== request.ownerEpoch) return { ok: false, code: 'APPROVAL_EPOCH_MISMATCH' }
    if (request.consumedAt !== null) return { ok: false, code: 'APPROVAL_ALREADY_CONSUMED' }
    if (request.revokedAt !== null) return { ok: false, code: 'APPROVAL_REVOKED' }
    if (this.#expired(request)) return { ok: false, code: 'APPROVAL_EXPIRED' }
    this.#write({ ...request, consumedAt: this.#now() })
    return { ok: true, request: this.#public(this.#read(id)!) }
  }

  revoke(id: string): void {
    const request = this.#read(id)
    if (!request || request.revokedAt !== null) return
    this.#write({ ...request, revokedAt: this.#now() })
  }

  /**
   * A4 — revoke every still-pending approval of one ticket, because the artifact manifest it may have been granted
   * against has EXPANDED (new entries the approved set did not have). A pending approval issued against a smaller
   * manifest must never ride the expansion: the manifest digest binding alone does not stop a consumer from
   * re-presenting the old digest's approval for a delivery the approval never saw, so the Router revokes them here,
   * machine-side, at the expansion decision point.
   * @returns the ids that were revoked (already-consumed or already-revoked records are not touched).
   */
  revokePendingForTicket(ticketId: string): string[] {
    const revoked: string[] = []
    for (const request of this.pending(ticketId)) {
      this.#write({ ...request, revokedAt: this.#now() })
      revoked.push(request.id)
    }
    return revoked
  }

  pending(ticketId?: string): readonly ApprovalRequest[] {
    const nowMs = Date.parse(this.#now())
    if (!Number.isFinite(nowMs)) throw new RangeError('now must return a valid ISO date-time')
    return Object.freeze(this.#authority.keys(KV.approvals.request.prefix)
      .map(name => this.#authority.get(name))
      .filter((value): value is StoredApproval => value !== undefined && typeof value === 'object')
      .filter(request => (ticketId === undefined || request.ticketId === ticketId)
        && request.consumedAt === null && request.revokedAt === null && Date.parse(request.expiresAt) > nowMs)
      .map(request => this.#public(request)))
  }

  #expired(request: StoredApproval): boolean {
    const nowMs = Date.parse(this.#now())
    if (!Number.isFinite(nowMs)) throw new RangeError('now must return a valid ISO date-time')
    return nowMs >= Date.parse(request.expiresAt)
  }

  #public(request: StoredApproval): ApprovalRequest {
    return Object.freeze({ ...request })
  }
}
