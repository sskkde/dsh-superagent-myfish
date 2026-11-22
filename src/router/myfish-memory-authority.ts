/**
 * R4 §4.2/§5: the narrow same-process authority the OpenViking broker consults before every read/write/capture.
 *
 * It is deliberately NOT an access view: the broker still signs and validates short-lived views per operation; this
 * service only supplies trusted facts (current deployment owner binding, policy epoch, audience of a conversation
 * scope, durable source deny state, and the unique Outbox's confirmed-sent receipt). Nothing here is derived from a
 * request body, a model answer or a page-provided `authorized` flag.
 *
 * R4 §6.2 (实现与隔离验证记录 v1.0 §6): the canonical-capture facts are bound by DSH message id, not by prompt text.
 * The Router records one durable row when it delivers a REAL inbound into the Dialogue session and one when it hands
 * an assistant final text to the unique Outbox; the broker can therefore admit exactly those events and replace the
 * Router-generated prompt with the verbatim inbound text before the provider sees it.
 */
import type { ContractAudience, SourceRef } from 'dsh-my-fish'

/** One policy epoch for MyFish management and memory capture; bumped by the existing admission barrier, never re-signed here. */
export const MYFISH_POLICY_SCOPE = 'myfish:owner'

export interface AuthoritySourceState {
  readonly denied: boolean
  readonly generation: number
  readonly revision: string | null
}

export interface AuthoritySentReceipt {
  readonly intent_id: string
  readonly message_id: string | null
  readonly channel: { readonly source: string; readonly thread: string; readonly kind: 'private' | 'group' } | null
  readonly at: string | null
}

/**
 * The Outbox receipt state of one intent, distinguished so a durably `dropped` intent is never confused with one that
 * is merely still in flight (`pending`). `missing` means the ledger holds no row for the id at all.
 */
export type AuthorityReceiptStatus = 'sent' | 'pending' | 'dropped' | 'missing'

/** One durable binding: a Dialogue-session user message the Router created from a real, already-received inbound. */
export interface AuthorityInboundCapture {
  readonly inbound_id: string
  readonly text: string
  readonly audience: ContractAudience
  readonly source_event_id: string | null
  readonly delivered_at: string
}

/** The durable channel-receive row that must still exist for an inbound capture to stay canonical. */
export interface AuthorityInboundReceipt {
  readonly trigger_id: string
  /** The transport-verified audience (`private`/`group`), with no trust derived from the message body. */
  readonly audience: string | null
}

export interface MyFishMemoryAuthoritySource {
  /** The single explicit deployment management owner (empty string when unbound). */
  ownerId(): string
  policyEpoch(): number
  /** Audience of a trusted host scope (`qq:private:<id>`, `qq:group:<id>`, `task:<id>`); null when unknown. */
  audienceOf(scope: string): ContractAudience | null
  /** Durable tombstone/generation for one source id; an unknown source is not denied but carries generation 0. */
  sourceState(sourceId: string): AuthoritySourceState
  /** The Outbox receipt for one intent; only a durable `sent` receipt may authorize assistant capture. */
  sentReceipt(intentId: string): AuthoritySentReceipt | null
  /**
   * The full receipt state of one intent. Optional so existing sources keep working; when absent the authority
   * falls back to the `sentReceipt`-only view (`sent`/`missing`), which cannot distinguish `pending` from `dropped`.
   */
  receiptStatus?(intentId: string): AuthorityReceiptStatus
  /** Durable inbound binding for one DSH user-message id (written when the Router delivered the real inbound). */
  inboundCapture(messageId: string): AuthorityInboundCapture | null
  /** Durable channel-receive row by inbound id; the second, independent proof that the inbound was really received. */
  inboundReceipt(inboundId: string): AuthorityInboundReceipt | null
  /** Durable binding from an assistant message id to the Outbox intent that carried its final text. */
  sentCapture(messageId: string): string | null
  /** Whether this DSH session is a Dialogue role session (the only place an assistant final may be captured). */
  dialogueSession(sessionId: string): boolean
}

export interface MyFishMemoryAuthority {
  readonly schema_version: 1
  currentOwner(): { readonly ok: true; readonly owner_id: string; readonly policy_epoch: number }
    | { readonly ok: false; readonly code: 'OWNER_UNBOUND' | 'POLICY_EPOCH_UNKNOWN' }
  audienceOf(scope: string): ContractAudience | null
  sourceState(sourceId: string): AuthoritySourceState
  sentReceipt(intentId: string): ({ readonly ok: true } & AuthoritySentReceipt) | { readonly ok: false; readonly code: 'RECEIPT_NOT_SENT' }
  /** The full receipt state of one intent (`sent`/`pending`/`dropped`/`missing`), for the capture replay gate. */
  receiptStatus(intentId: string): AuthorityReceiptStatus
  /** Reference for a confirmed capture; the broker re-checks the current audience/deny state on every use. */
  sourceRef(input: { id: string; revision: string; audience: ContractAudience; purpose: string }): SourceRef | null
  /**
   * Canonical inbound for one session event: the verbatim user text plus its durable inbound/audience provenance, or a
   * closed refusal code. Both the message binding AND the channel-receive row must still exist.
   */
  canonicalInbound(event: unknown): ({ readonly ok: true } & AuthorityInboundCapture) | { readonly ok: false; readonly code: string }
  /**
   * Canonical assistant capture. The message must belong to a Dialogue session; a bound final is admitted only after
   * its Outbox intent is durably `sent`, and an unbound assistant message in such a session is a *candidate* final
   * (`RECEIPT_NOT_SENT`) that the runtime may defer until the Router records the binding. On replay an unbound
   * message is refused (`SENT_UNBOUND`), so rejected drafts wait and then drop instead of being captured.
   */
  canonicalSent(event: unknown, context?: { readonly sessionId?: string | null; readonly replay?: boolean }): { readonly ok: true; readonly intent_id: string } | { readonly ok: false; readonly code: string }
  /** Boolean convenience for the upstream capture gate (same checks, no payload). */
  isTrustedInbound(event: unknown): boolean
  isConfirmedSent(event: unknown): boolean
  /**
   * The payload the provider may store for a canonical inbound: raw text only, never the Router instruction. `null`
   * when the event is not a canonical inbound.
   */
  capturePayload(event: unknown): { readonly role: 'user'; readonly text: string; readonly inbound_id: string; readonly audience: ContractAudience } | null
}

function parseAudience(scope: string): ContractAudience | null {
  if (/^qq:private:[^:]+$/u.test(scope)) return 'owner_private'
  if (/^qq:group:[^:]+$/u.test(scope)) return 'group'
  if (/^task:[^:]+$/u.test(scope)) return 'task_private'
  return null
}

/**
 * DSH message id of one session event. A user message carries it on `data`; an assistant message carries the message
 * itself on `data.message`, so its id lives one level deeper. Nothing else is a message this authority can bind.
 */
function messageIdOf(event: unknown): string | null {
  if (typeof event !== 'object' || event === null) return null
  const data = (event as { data?: unknown }).data
  const nested = typeof data === 'object' && data !== null
    ? (data as { message?: { id?: unknown } }).message?.id
    : undefined
  const candidates = [
    nested,
    typeof data === 'object' && data !== null ? (data as { id?: unknown }).id : undefined,
    (event as { id?: unknown }).id,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate !== '') return candidate
  }
  return null
}

export function createMyFishMemoryAuthority(source: MyFishMemoryAuthoritySource): MyFishMemoryAuthority {
  const canonicalInbound = (event: unknown): ({ ok: true } & AuthorityInboundCapture) | { ok: false; code: string } => {
    const messageId = messageIdOf(event)
    if (messageId === null) return { ok: false, code: 'MESSAGE_ID_UNKNOWN' }
    const bound = source.inboundCapture(messageId)
    if (bound === null) return { ok: false, code: 'INBOUND_UNBOUND' }
    // Second, independent proof: the durable channel receive must still exist and agree on the audience. A deleted
    // receive (retention/cleanup) therefore closes capture instead of leaving a dangling binding.
    const receipt = source.inboundReceipt(bound.inbound_id)
    if (receipt === null) return { ok: false, code: 'INBOUND_RECEIPT_MISSING' }
    if (receipt.trigger_id !== bound.inbound_id) return { ok: false, code: 'INBOUND_RECEIPT_MISMATCH' }
    if (receipt.audience !== null) {
      const expected = receipt.audience === 'private' ? 'owner_private' : receipt.audience === 'group' ? 'group' : null
      if (expected === null || expected !== bound.audience) return { ok: false, code: 'INBOUND_AUDIENCE_MISMATCH' }
    }
    if (bound.text.trim() === '') return { ok: false, code: 'INBOUND_EMPTY' }
    return { ok: true, ...bound }
  }
  const canonicalSent = (
    event: unknown,
    context: { readonly sessionId?: string | null; readonly replay?: boolean } = {},
  ): { ok: true; intent_id: string } | { ok: false; code: string } => {
    const messageId = messageIdOf(event)
    if (messageId === null) return { ok: false, code: 'MESSAGE_ID_UNKNOWN' }
    const intent = source.sentCapture(messageId)
    if (intent !== null) {
      // rev5 (D1): the receipt state is read in full. A binding whose Outbox intent was durably `dropped` can never
      // become sent — it must be refused with a non-retryable, distinct code (the replay gate dequeues on it) instead
      // of the waitable `RECEIPT_NOT_SENT`, which used to block the whole pending queue behind a stale notice capture.
      const status = source.receiptStatus !== undefined
        ? source.receiptStatus(intent)
        : source.sentReceipt(intent) !== null ? 'sent' as const : 'missing' as const
      if (status === 'dropped') return { ok: false, code: 'SENT_DROPPED' }
      if (status !== 'sent') return { ok: false, code: 'RECEIPT_NOT_SENT' }
      const receipt = source.sentReceipt(intent)
      if (receipt === null) return { ok: false, code: 'RECEIPT_NOT_SENT' }
      return { ok: true, intent_id: receipt.intent_id }
    }
    // No binding yet: only a Dialogue-session final may wait for one. On replay an unbound message is a rejected
    // draft/regeneration and must drop, not wait forever.
    const sessionId = typeof context.sessionId === 'string' ? context.sessionId : ''
    if (sessionId !== '' && context.replay !== true && source.dialogueSession(sessionId)) {
      return { ok: false, code: 'RECEIPT_NOT_SENT' }
    }
    return { ok: false, code: 'SENT_UNBOUND' }
  }
  return Object.freeze({
    schema_version: 1 as const,
    currentOwner() {
      const owner = source.ownerId().trim()
      if (owner === '') return { ok: false as const, code: 'OWNER_UNBOUND' as const }
      const epoch = source.policyEpoch()
      if (!Number.isSafeInteger(epoch) || epoch < 0) return { ok: false as const, code: 'POLICY_EPOCH_UNKNOWN' as const }
      return { ok: true as const, owner_id: owner, policy_epoch: epoch }
    },
    audienceOf: (scope: string) => parseAudience(scope),
    sourceState: (sourceId: string) => source.sourceState(sourceId),
    sentReceipt(intentId: string) {
      const receipt = source.sentReceipt(intentId)
      return receipt === null ? { ok: false as const, code: 'RECEIPT_NOT_SENT' as const } : { ok: true as const, ...receipt }
    },
    receiptStatus: (intentId: string): AuthorityReceiptStatus => source.receiptStatus !== undefined
      ? source.receiptStatus(intentId)
      : source.sentReceipt(intentId) !== null ? 'sent' : 'missing',
    sourceRef(input: { id: string; revision: string; audience: ContractAudience; purpose: string }): SourceRef | null {
      const state = source.sourceState(input.id)
      if (state.denied) return null
      return Object.freeze({
        id: input.id,
        revision: input.revision,
        generation: state.generation,
        audience: input.audience,
        purpose: input.purpose,
      })
    },
    canonicalInbound,
    canonicalSent,
    isTrustedInbound: (event: unknown) => canonicalInbound(event).ok,
    isConfirmedSent: (event: unknown) => canonicalSent(event).ok,
    capturePayload(event: unknown) {
      const inbound = canonicalInbound(event)
      if (!inbound.ok) return null
      return Object.freeze({ role: 'user' as const, text: inbound.text, inbound_id: inbound.inbound_id, audience: inbound.audience })
    },
  })
}
