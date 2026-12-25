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
  /** Optional verbatim body captured with the sent bubble (D8 multi-bubble aggregation). */
  readonly text?: string | null
}

/** A durable sent binding: the legacy single `intent_id`, an ordered `intent_ids` array, or the equivalent row object. */
export type AuthoritySentBinding =
  | string
  | readonly string[]
  | { readonly intent_id?: string | null; readonly intent_ids?: readonly string[] | null }

/**
 * The Outbox receipt state of one intent, distinguished so a durably `dropped` intent is never confused with one that
 * is merely still in flight (`pending`). `missing` means the ledger holds no row for the id at all.
 */
export type AuthorityReceiptStatus = 'sent' | 'pending' | 'dropped' | 'missing'

/**
 * Trusted memory scope of one opened role Session. `scoped` is the exact
 * self/peer view the plugin may hand to OV; `none` means the Session has no
 * memory at all (Worker/task). `null` means unregistered and the plugin keeps
 * its upstream workspace-peer behavior.
 */
export type AuthorityMemoryScope =
  | { readonly kind: 'scoped'; readonly allow_self: boolean; readonly peer_ids: readonly string[]
    readonly allow_read?: boolean; readonly allow_capture?: boolean }
  | { readonly kind: 'none' }

/**
 * Trusted audience scope of one opened DSH role Session: the exact memory namespace its permits cover. The scope id is
 * a host scope (`qq:private:<thread>` / `qq:group:<thread>`), never a caller-supplied audience label.
 */
export interface AuthorityMaintenanceSessionScope {
  readonly scopeId: string
  readonly allow_self: boolean
  readonly peer_ids: readonly string[]
}

/**
 * One exact tuple the memory plugin relays to the OpenViking authority admission endpoint
 * (`POST /api/v1/myfish/authority/admit`). `subject` is the deployment owner the protected memory namespace belongs
 * to; `sources` are the currently registered canonical sources of the SAME audience with their live generations.
 * Nothing here is wide: an absent/ambiguous tuple is `null` (the plugin then acquires no permit and the server's
 * storage gate denies the protected surface).
 */
export interface MaintenanceScopeInputs {
  readonly subject: string
  readonly allow_self: boolean
  readonly peer_ids: readonly string[]
  readonly sources: readonly { readonly source_id: string; readonly generation: number }[]
  readonly policy_epoch: number
}

/**
 * One entry of the durable strict-v2 provenance window: a canonical source whose exact revision/generation was
 * verified when it was captured. The row is the only strict-v2 input that survives capture-binding retention; it is
 * never trusted over a tombstone, sourceMeta disagreement or owner/policy fence.
 */
export interface AuthorityProvenanceSource {
  readonly id: string
  readonly ownerId: string
  readonly scopeId: string
  readonly revision: string
  readonly generation: number
}

/**
 * One read-only defensive-relay withdrawal. `ownerId` is the owner that held the source/scope at withdrawal time
 * (the plugin compares it locally; it is not server-side authorization). A `sources` entry names one exact canonical
 * source and generation; an empty list means the whole scope was revoked and carries no trusted source. `scope: null`
 * is reserved for an undescribable scope and must be treated as fail-closed.
 */
export interface MaintenanceWithdrawal {
  readonly ownerId: string
  readonly scope: { readonly allow_self: boolean; readonly peer_ids: readonly string[] } | null
  readonly sources: readonly { readonly source_id: string; readonly generation: number }[]
}

/** One durable binding: a Dialogue-session user message the Router created from a real, already-received inbound. */
export interface AuthorityInboundCapture {
  readonly inbound_id: string
  readonly text: string
  readonly audience: ContractAudience
  readonly source_event_id: string | null
  readonly delivered_at: string
  /** Trusted stable member id for group attribution; null when the source did not provide one. */
  readonly member_id?: string | null
}

/** The durable channel-receive row that must still exist for an inbound capture to stay canonical. */
export interface AuthorityInboundReceipt {
  readonly trigger_id: string
  /** The transport-verified audience (`private`/`group`), with no trust derived from the message body. */
  readonly audience: string | null
}

export type MaintenancePhase = 'extract' | 'merge'

/** Caller-supplied source identifiers are references only; scope and owner come from the trusted source callback. */
export interface MaintenanceSourceRef {
  readonly id: string
  readonly revision: string
  readonly generation: number
}

/** Canonical source facts returned only by the trusted controller callback. */
export interface AuthorityMaintenanceSource {
  readonly id: string
  readonly scopeId: string
  readonly ownerId: string
  readonly revision: string
  readonly generation: number
}

/** One exact policy decision view. scopeId is supplied from trusted target/source facts, never caller Audience fields. */
export interface MaintenanceView {
  readonly ownerId: string
  readonly policyEpoch: number
  readonly targetScopeId: string
  readonly scopeId: string
  readonly sourceId: string | null
  readonly revision: string | null
  readonly generation: number | null
  readonly purpose: 'memory_maintenance'
  readonly phase: MaintenancePhase
}

export interface AuthorizeMaintenanceSourcesInput {
  readonly ownerId: string
  readonly policyEpoch: number
  readonly targetScopeId: string
  readonly purpose: 'memory_maintenance'
  readonly phase: MaintenancePhase
  readonly sources: readonly MaintenanceSourceRef[]
}

export interface MaintenancePermit {
  readonly ownerId: string
  readonly policyEpoch: number
  readonly targetScopeId: string
  readonly purpose: 'memory_maintenance'
  readonly phase: MaintenancePhase
  readonly sources: readonly MaintenanceSourceRef[]
}

export type MaintenanceAuthorization =
  | { readonly ok: true; readonly permit: MaintenancePermit }
  | { readonly ok: false; readonly code: 'MAINTENANCE_INPUT_INVALID' | 'MAINTENANCE_AUTHORITY_UNAVAILABLE' | 'MAINTENANCE_OWNER_MISMATCH' | 'MAINTENANCE_POLICY_EPOCH_STALE' | 'MAINTENANCE_SCOPE_DENIED' | 'MAINTENANCE_SOURCE_UNKNOWN' | 'MAINTENANCE_SOURCE_REVOKED' | 'MAINTENANCE_SOURCE_STALE' }

export interface MyFishMemoryAuthoritySource {
  /** The single explicit deployment management owner (empty string when unbound). */
  ownerId(): string
  policyEpoch(): number
  /** Audience of a trusted host scope (`qq:private:<id>`, `qq:group:<id>`, `task:<id>`); null when unknown. */
  audienceOf(scope: string): ContractAudience | null
  /** Trusted self/peer memory scope of one opened role Session; null when unregistered. */
  memoryScopeOfSession?(sessionId: string): AuthorityMemoryScope | null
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
  /**
   * Durable binding from an assistant message id to the Outbox intent that carried its final text. A legacy single
   * `intent_id` string and an ordered multi-bubble `intent_ids` array are both accepted; the array shape preserves the
   * bubble order used by `canonicalSent` aggregation.
   */
  sentCapture(messageId: string): AuthoritySentBinding | null
  /** Optional multi-bubble binding; when implemented it is authoritative over `sentCapture` for this message id. */
  sentCaptureIntents?(messageId: string): readonly string[] | null
  /** Optional verbatim body of one durably sent intent, used to join multi-bubble canonical text. */
  sentReceiptText?(intentId: string): string | null
  /** Whether this DSH session is a Dialogue role session (the only place an assistant final may be captured). */
  dialogueSession(sessionId: string): boolean
  /**
   * Optional: whether a tool-loop Dialogue turn is still running in this DSH session. While a multi-bubble turn is active
   * the plugin's periodic replay may observe the assistant message before `finalizeDialogueToolTurn` writes its binding;
   * that race must stay waitable (`RECEIPT_NOT_SENT`) instead of being dropped as an unbound replay.
   */
  dialogueTurnActive?(sessionId: string): boolean
  /** Canonical durable source facts. Missing/unknown sources are refused by maintenance authorization. */
  maintenanceSource?(sourceId: string): AuthorityMaintenanceSource | null
  /** Current policy decision for the target scope or one source scope. Missing/throwing callbacks deny. */
  maintenanceViewAllowed?(view: MaintenanceView): boolean
  /**
   * Exact DSH agent-session id -> the trusted audience scope of its memory namespace. The host re-checks the current
   * admission barrier, channel policy and any locally withdrawn (never relayed) canonical source on every read; null
   * means unregistered, revoked, not a memory Session, or a scope whose stale provider data must not be re-admitted.
   */
  maintenanceScopeOfSession?(sessionId: string): AuthorityMaintenanceSessionScope | null
  /**
   * Candidate canonical source ids registered for one trusted audience scope. The authority re-verifies every id
   * (canonical binding, owner, same scope, live generation, tombstone); a malformed answer fails closed to `null`.
   */
  maintenanceSourceIds?(scopeId: string): readonly string[] | null
  /**
   * Strict-v2 durable active window (≤32) of already-verified canonical sources for one trusted audience scope. The
   * host re-checks the preserved sourceMeta row, owner/scope and tombstones; a binding pruned by retention is not a
   * reason to forget the verified record. Any disagreement fails the whole window closed.
   */
  maintenanceProvenanceWindow?(scopeId: string): readonly AuthorityProvenanceSource[] | null
  /**
   * Read-only defensive-relay facts: canonical source tombstones (original owner/scope) plus provably revoked scopes
   * with no trusted source. `[]` means nothing to relay; `null` means the state cannot be verified and the caller
   * must reject rather than guess. Never filtered by the current owner and never auto-cleared.
   */
  maintenanceWithdrawals?(): readonly MaintenanceWithdrawal[] | null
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
  /** Scoped, read-only authorization for one extraction/merge candidate set; denied results never include source IDs. */
  authorizeMaintenanceSources(input: AuthorizeMaintenanceSourcesInput): MaintenanceAuthorization
  /**
   * The exact admission tuple for one opened DSH Session's memory namespace, in the shape the memory plugin's permit
   * relay consumes, or null when the Session has no current same-audience tuple. A null answer is fail-closed: the
   * plugin acquires no permit and the OpenViking storage gate denies the protected memory surface.
   */
  maintenanceScopeInputs(sessionId: string): MaintenanceScopeInputs | null
  /**
   * Strict-v2 admission tuple over the durable ≤32 active provenance window. This is a SEPARATE interface for a fresh
   * v2 provider; the legacy v1 provider must keep using `maintenanceScopeInputs` (full live window, no truncation).
   */
  maintenanceScopeInputsV2(sessionId: string): MaintenanceScopeInputs | null
  /** Read-only defensive-relay withdrawal metadata; see `MaintenanceWithdrawal` and the source callback. */
  maintenanceWithdrawals(): readonly MaintenanceWithdrawal[] | null
  /**
   * Canonical inbound for one session event: the verbatim user text plus its durable inbound/audience provenance, or a
   * closed refusal code. Both the message binding AND the channel-receive row must still exist.
   */
  canonicalInbound(event: unknown): ({ readonly ok: true } & AuthorityInboundCapture) | { readonly ok: false; readonly code: string }
  /**
   * Canonical assistant capture. The message must belong to a Dialogue session; a bound final is admitted only after
   * its Outbox intent is durably `sent`, and an unbound assistant message in such a session is a *candidate* final
   * (`RECEIPT_NOT_SENT`) that the runtime may defer until the Router records the binding. An unbound message is also
   * waitable while its Dialogue tool-loop turn is still active, even on replay; once that turn is gone, replay is a
   * rejected draft (`SENT_UNBOUND`) and drops instead of blocking the pending queue forever.
   * A multi-bubble binding (array of intent ids) aggregates only the bubbles whose own receipt is `sent`; the result
   * carries the first sent `intent_id` plus the concatenated sent text, and never includes drafts or cancelled bubbles.
   */
  canonicalSent(event: unknown, context?: { readonly sessionId?: string | null; readonly replay?: boolean }):
    { readonly ok: true; readonly intent_id: string; readonly text?: string } | { readonly ok: false; readonly code: string }
  /** Boolean convenience for the upstream capture gate (same checks, no payload). */
  isTrustedInbound(event: unknown): boolean
  isConfirmedSent(event: unknown): boolean
  /** Trusted self/peer memory scope of one opened role Session; null when unregistered. */
  memoryScopeOfSession(sessionId: string): AuthorityMemoryScope | null
  /**
   * The payload the provider may store for a canonical inbound: raw text only, never the Router instruction. `null`
   * when the event is not a canonical inbound.
   */
  capturePayload(event: unknown): { readonly role: 'user'; readonly text: string; readonly inbound_id: string; readonly audience: ContractAudience; readonly member_id?: string | null } | null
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

const MAX_MAINTENANCE_SOURCES = 64
const MAX_MAINTENANCE_TOKEN_LENGTH = 256

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function hasExactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false
  const actual = Reflect.ownKeys(value)
  return actual.length === keys.length && keys.every(key => Object.hasOwn(value, key))
    && actual.every(key => typeof key === 'string' && keys.includes(key))
}

function isBoundedToken(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_MAINTENANCE_TOKEN_LENGTH
    && value === value.trim()
    && !/\s/u.test(value)
}

function maintenanceScopeKind(scopeId: string): 'private' | 'group' | null {
  const match = /^qq:(private|group):([^:]+)$/u.exec(scopeId)
  return match && isBoundedToken(match[2]) ? match[1] as 'private' | 'group' : null
}

function maintenanceDenial(
  code: Extract<MaintenanceAuthorization, { readonly ok: false }>['code'],
): MaintenanceAuthorization {
  return { ok: false, code }
}

/** Closed shape of one trusted Session scope; a private scope is exactly the owner's own namespace. */
function closedMaintenanceSessionScope(
  value: unknown,
  owner: string,
): AuthorityMaintenanceSessionScope | null {
  if (!hasExactKeys(value, ['scopeId', 'allow_self', 'peer_ids'])) return null
  const scopeId = value.scopeId
  const allowSelf = value.allow_self
  const rawPeers = value.peer_ids
  if (!isBoundedToken(scopeId) || typeof allowSelf !== 'boolean' || !Array.isArray(rawPeers)) return null
  const kind = maintenanceScopeKind(scopeId)
  if (kind === null) return null
  const peers: string[] = []
  for (const peer of rawPeers) {
    if (!isBoundedToken(peer) || peers.includes(peer)) return null
    peers.push(peer)
  }
  if (kind === 'private') {
    if (!allowSelf || peers.length !== 0 || scopeId !== `qq:private:${owner}`) return null
    return Object.freeze({ scopeId, allow_self: true as const, peer_ids: Object.freeze([] as string[]) })
  }
  const groupId = scopeId.slice('qq:group:'.length)
  if (allowSelf || peers.length !== 1 || peers[0] !== `qq-group-${groupId}`) return null
  return Object.freeze({ scopeId, allow_self: false as const, peer_ids: Object.freeze([peers[0]!]) })
}

/** Closed shape of a host source state; malformed state means the authority is unavailable, not "revoked". */
function closedMaintenanceSourceState(value: unknown): AuthoritySourceState | null {
  if (!hasExactKeys(value, ['denied', 'generation', 'revision'])) return null
  if (typeof value.denied !== 'boolean' || !Number.isSafeInteger(value.generation)
    || (value.generation as number) < 0 || !(value.revision === null || isBoundedToken(value.revision))) return null
  return { denied: value.denied, generation: value.generation as number, revision: value.revision as string | null }
}

/**
 * Closed shape of a withdrawal scope. A private withdrawal carries no thread/peer id (only self is allowed); a
 * group withdrawal names exactly one `qq-group-<id>` peer. Never invents a scope from an unknown value.
 */
function closedWithdrawalScope(
  value: unknown,
): { readonly allow_self: boolean; readonly peer_ids: readonly string[] } | null {
  if (!hasExactKeys(value, ['allow_self', 'peer_ids'])) return null
  if (typeof value.allow_self !== 'boolean' || !Array.isArray(value.peer_ids)) return null
  const peers: string[] = []
  for (const peer of value.peer_ids) {
    if (!isBoundedToken(peer) || peers.includes(peer)) return null
    peers.push(peer)
  }
  if (value.allow_self) {
    if (peers.length !== 0) return null
    return Object.freeze({ allow_self: true, peer_ids: Object.freeze([] as string[]) })
  }
  if (peers.length !== 1 || !peers[0]!.startsWith('qq-group-')) return null
  if (!isBoundedToken(peers[0]!.slice('qq-group-'.length))) return null
  return Object.freeze({ allow_self: false, peer_ids: Object.freeze([peers[0]!]) })
}

/** Bound of one admission tuple: OpenViking accepts up to 512; the plugin relays a same-audience subset of that. */
const MAX_MAINTENANCE_SCOPE_SOURCES = 64
/** Strict-v2 active window bound (the long-term lifecycle keeps this persisted row small). */
const MAX_MAINTENANCE_WINDOW_SOURCES = 32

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
  /**
   * Normalize a durable sent binding to an ordered intent-id list. The legacy shape is a single string; the D8 shape
   * is an ordered array of per-bubble intent ids. Anything malformed fails closed as "no binding".
   */
  const normalizeIntentList = (value: readonly unknown[]): string[] | null => {
    const ids: string[] = []
    for (const id of value) {
      if (typeof id !== 'string' || id === '') return null
      if (!ids.includes(id)) ids.push(id)
    }
    return ids.length === 0 ? null : ids
  }
  const normalizeSentBinding = (value: AuthoritySentBinding | null): string[] | null => {
    if (typeof value === 'string') return value === '' ? null : [value]
    if (Array.isArray(value)) return normalizeIntentList(value)
    if (typeof value !== 'object' || value === null) return null
    const row = value as unknown as { readonly intent_id?: string | null; readonly intent_ids?: readonly string[] | null }
    if (Array.isArray(row.intent_ids)) return normalizeIntentList(row.intent_ids)
    return typeof row.intent_id === 'string' && row.intent_id !== '' ? [row.intent_id] : null
  }
  /**
   * Full receipt state plus whether it is decidable. Without the optional `receiptStatus` port a missing receipt is
   * indistinguishable from `pending` vs `dropped`, so it stays a waitable (`determinate: false`) state — never claimed
   * dropped. A malformed status from a host callback is also treated as undecidable.
   */
  const receiptStateOf = (intentId: string): { status: AuthorityReceiptStatus; determinate: boolean } => {
    if (source.receiptStatus !== undefined) {
      const status = source.receiptStatus(intentId)
      return status === 'sent' || status === 'pending' || status === 'dropped' || status === 'missing'
        ? { status, determinate: true }
        : { status: 'missing', determinate: false }
    }
    return source.sentReceipt(intentId) !== null
      ? { status: 'sent', determinate: true }
      : { status: 'missing', determinate: false }
  }
  const canonicalSent = (
    event: unknown,
    context: { readonly sessionId?: string | null; readonly replay?: boolean } = {},
  ): { ok: true; intent_id: string; text?: string } | { ok: false; code: string } => {
    const messageId = messageIdOf(event)
    if (messageId === null) return { ok: false, code: 'MESSAGE_ID_UNKNOWN' }
    const binding: AuthoritySentBinding | null = source.sentCaptureIntents?.(messageId) ?? source.sentCapture(messageId)
    const intentIds = normalizeSentBinding(binding)
    if (typeof binding === 'string' && intentIds !== null) {
      const intent = intentIds[0]!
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
    if (intentIds !== null) {
      const states = intentIds.map(intentId => ({ intentId, ...receiptStateOf(intentId) }))
      // Any in-flight bubble keeps the whole capture waiting; a still-unknown legacy receipt is waitable too.
      if (states.some(state => state.status === 'pending' || !state.determinate)) return { ok: false, code: 'RECEIPT_NOT_SENT' }
      const sent = states.filter(state => state.status === 'sent')
      // Every bound bubble reached a terminal state without one `sent`: the whole multi-bubble reply is dropped.
      if (sent.length === 0) return { ok: false, code: 'SENT_DROPPED' }
      const texts: string[] = []
      let firstIntentId: string | null = null
      for (const state of sent) {
        const receipt = source.sentReceipt(state.intentId)
        if (receipt === null) return { ok: false, code: 'RECEIPT_NOT_SENT' }
        if (firstIntentId === null) firstIntentId = receipt.intent_id
        // Only durably sent bubbles contribute text; dropped, pending and cancelled drafts are never mixed in.
        const text = source.sentReceiptText?.(state.intentId) ?? receipt.text ?? ''
        if (typeof text === 'string' && text.trim() !== '') texts.push(text)
      }
      return { ok: true, intent_id: firstIntentId!, text: texts.join('') }
    }
    // No binding yet: an actively running Dialogue tool-loop turn is always waitable, replay or not — the 2s plugin
    // replay may observe the final before the turn's `finally` writes the binding. Once the turn is gone, replay is a
    // rejected draft and must drop; a non-replay Dialogue final stays waitable for its binding.
    const sessionId = typeof context.sessionId === 'string' ? context.sessionId : ''
    if (sessionId !== '') {
      if (source.dialogueTurnActive?.(sessionId) === true) return { ok: false, code: 'RECEIPT_NOT_SENT' }
      if (context.replay !== true && source.dialogueSession(sessionId)) return { ok: false, code: 'RECEIPT_NOT_SENT' }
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
    memoryScopeOfSession(sessionId: string): AuthorityMemoryScope | null {
      if (typeof sessionId !== 'string' || sessionId === '') return null
      try {
        const scope = source.memoryScopeOfSession?.(sessionId) ?? null
        if (scope === null) return null
        if (scope.kind === 'none') return Object.freeze({ kind: 'none' as const })
        if (scope.kind !== 'scoped' || typeof scope.allow_self !== 'boolean' || !Array.isArray(scope.peer_ids)) return null
        const peerIds = scope.peer_ids.filter((peerId): peerId is string => typeof peerId === 'string' && /^[A-Za-z0-9_.@-]{1,128}$/u.test(peerId))
        if (peerIds.length !== scope.peer_ids.length) return null
        if (!scope.allow_self && peerIds.length === 0) return null
        const allowRead = scope.allow_read === undefined ? true : scope.allow_read
        const allowCapture = scope.allow_capture === undefined ? true : scope.allow_capture
        if (typeof allowRead !== 'boolean' || typeof allowCapture !== 'boolean') return null
        if (!allowRead && !allowCapture) return Object.freeze({ kind: 'none' as const })
        return Object.freeze({
          kind: 'scoped' as const,
          allow_self: scope.allow_self,
          peer_ids: Object.freeze(peerIds),
          allow_read: allowRead,
          allow_capture: allowCapture,
        })
      } catch {
        return null
      }
    },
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
    authorizeMaintenanceSources(input: unknown): MaintenanceAuthorization {
      try {
        if (!hasExactKeys(input, ['ownerId', 'policyEpoch', 'targetScopeId', 'purpose', 'phase', 'sources'])) {
          return maintenanceDenial('MAINTENANCE_INPUT_INVALID')
        }
        const ownerId = input.ownerId
        const policyEpoch = input.policyEpoch
        const targetScopeId = input.targetScopeId
        const purpose = input.purpose
        const phase = input.phase
        const sourceRefs = input.sources
        if (!isBoundedToken(ownerId) || !Number.isSafeInteger(policyEpoch) || (policyEpoch as number) < 0
          || !isBoundedToken(targetScopeId) || purpose !== 'memory_maintenance'
          || (phase !== 'extract' && phase !== 'merge') || !Array.isArray(sourceRefs)
          || sourceRefs.length === 0 || sourceRefs.length > MAX_MAINTENANCE_SOURCES) {
          return maintenanceDenial('MAINTENANCE_INPUT_INVALID')
        }
        const arrayKeys = Reflect.ownKeys(sourceRefs)
        if (arrayKeys.length !== sourceRefs.length + 1 || !arrayKeys.includes('length')) {
          return maintenanceDenial('MAINTENANCE_INPUT_INVALID')
        }
        for (let index = 0; index < sourceRefs.length; index++) {
          if (!Object.hasOwn(sourceRefs, index)) return maintenanceDenial('MAINTENANCE_INPUT_INVALID')
        }
        const targetKind = maintenanceScopeKind(targetScopeId)
        if (targetKind === null) return maintenanceDenial('MAINTENANCE_INPUT_INVALID')
        if (source.maintenanceSource === undefined || source.maintenanceViewAllowed === undefined) {
          return maintenanceDenial('MAINTENANCE_AUTHORITY_UNAVAILABLE')
        }

        const currentOwner = source.ownerId().trim()
        const currentEpoch = source.policyEpoch()
        if (!isBoundedToken(currentOwner) || !Number.isSafeInteger(currentEpoch) || currentEpoch < 0) {
          return maintenanceDenial('MAINTENANCE_AUTHORITY_UNAVAILABLE')
        }
        if (ownerId !== currentOwner) return maintenanceDenial('MAINTENANCE_OWNER_MISMATCH')
        if (policyEpoch !== currentEpoch) return maintenanceDenial('MAINTENANCE_POLICY_EPOCH_STALE')
        if (targetKind === 'private' && targetScopeId !== `qq:private:${currentOwner}`) {
          return maintenanceDenial('MAINTENANCE_SCOPE_DENIED')
        }

        const refs: MaintenanceSourceRef[] = []
        const seen = new Set<string>()
        for (const rawRef of sourceRefs) {
          if (!hasExactKeys(rawRef, ['id', 'revision', 'generation'])
            || !isBoundedToken(rawRef.id) || !isBoundedToken(rawRef.revision)
            || !Number.isSafeInteger(rawRef.generation) || (rawRef.generation as number) <= 0
            || seen.has(rawRef.id)) {
            return maintenanceDenial('MAINTENANCE_INPUT_INVALID')
          }
          seen.add(rawRef.id)
          refs.push(Object.freeze({ id: rawRef.id, revision: rawRef.revision, generation: rawRef.generation as number }))
        }

        const viewAllowed = (scopeId: string, sourceFact: AuthorityMaintenanceSource | null): boolean => {
          const view: MaintenanceView = Object.freeze({
            ownerId: currentOwner,
            policyEpoch: currentEpoch as number,
            targetScopeId,
            scopeId,
            sourceId: sourceFact?.id ?? null,
            revision: sourceFact?.revision ?? null,
            generation: sourceFact?.generation ?? null,
            purpose,
            phase,
          })
          return source.maintenanceViewAllowed?.(view) === true
        }
        if (!viewAllowed(targetScopeId, null)) return maintenanceDenial('MAINTENANCE_SCOPE_DENIED')

        const canonicalSources: AuthorityMaintenanceSource[] = []
        for (const ref of refs) {
          const canonical = source.maintenanceSource(ref.id)
          if (!hasExactKeys(canonical, ['id', 'scopeId', 'ownerId', 'revision', 'generation'])
            || canonical.id !== ref.id || !isBoundedToken(canonical.scopeId)
            || !isBoundedToken(canonical.ownerId) || !isBoundedToken(canonical.revision)
            || !Number.isSafeInteger(canonical.generation) || (canonical.generation as number) <= 0) {
            return maintenanceDenial('MAINTENANCE_SOURCE_UNKNOWN')
          }
          const sourceKind = maintenanceScopeKind(canonical.scopeId)
          if (sourceKind === null || canonical.ownerId !== currentOwner) {
            return maintenanceDenial('MAINTENANCE_SOURCE_UNKNOWN')
          }
          if (targetKind === 'group'
            && (sourceKind !== 'group' || canonical.scopeId !== targetScopeId)) {
            return maintenanceDenial('MAINTENANCE_SCOPE_DENIED')
          }
          if (targetKind === 'private' && sourceKind === 'private' && canonical.scopeId !== targetScopeId) {
            return maintenanceDenial('MAINTENANCE_SCOPE_DENIED')
          }
          if (canonical.revision !== ref.revision || canonical.generation !== ref.generation) {
            return maintenanceDenial('MAINTENANCE_SOURCE_STALE')
          }
          const state = source.sourceState(ref.id)
          if (!hasExactKeys(state, ['denied', 'generation', 'revision'])
            || typeof state.denied !== 'boolean' || !Number.isSafeInteger(state.generation)
            || (state.generation as number) < 0 || !(state.revision === null || isBoundedToken(state.revision))) {
            return maintenanceDenial('MAINTENANCE_AUTHORITY_UNAVAILABLE')
          }
          if (state.denied) return maintenanceDenial('MAINTENANCE_SOURCE_REVOKED')
          if (state.generation <= 0 || state.revision === null) return maintenanceDenial('MAINTENANCE_SOURCE_UNKNOWN')
          if (state.generation !== ref.generation || state.revision !== ref.revision) {
            return maintenanceDenial('MAINTENANCE_SOURCE_STALE')
          }
          if (!viewAllowed(canonical.scopeId, canonical)) return maintenanceDenial('MAINTENANCE_SCOPE_DENIED')
          canonicalSources.push(Object.freeze({
            id: canonical.id,
            scopeId: canonical.scopeId,
            ownerId: canonical.ownerId,
            revision: canonical.revision,
            generation: canonical.generation,
          }))
        }

        // Do not return a permit if revocation or policy changed during the evaluation.
        const finalOwner = source.ownerId().trim()
        const finalEpoch = source.policyEpoch()
        if (finalOwner !== currentOwner) return maintenanceDenial('MAINTENANCE_OWNER_MISMATCH')
        if (finalEpoch !== currentEpoch) return maintenanceDenial('MAINTENANCE_POLICY_EPOCH_STALE')
        for (const canonical of canonicalSources) {
          const latest = source.maintenanceSource?.(canonical.id)
          if (!hasExactKeys(latest, ['id', 'scopeId', 'ownerId', 'revision', 'generation'])
            || latest.id !== canonical.id || latest.scopeId !== canonical.scopeId
            || latest.ownerId !== canonical.ownerId || latest.revision !== canonical.revision
            || latest.generation !== canonical.generation) {
            return maintenanceDenial('MAINTENANCE_SOURCE_STALE')
          }
          const state = source.sourceState(canonical.id)
          if (!hasExactKeys(state, ['denied', 'generation', 'revision'])
            || typeof state.denied !== 'boolean' || !Number.isSafeInteger(state.generation)
            || (state.generation as number) < 0 || !(state.revision === null || isBoundedToken(state.revision))) {
            return maintenanceDenial('MAINTENANCE_AUTHORITY_UNAVAILABLE')
          }
          if (state.denied) return maintenanceDenial('MAINTENANCE_SOURCE_REVOKED')
          if (state.generation <= 0 || state.revision === null) return maintenanceDenial('MAINTENANCE_SOURCE_UNKNOWN')
          if (state.generation !== canonical.generation || state.revision !== canonical.revision) {
            return maintenanceDenial('MAINTENANCE_SOURCE_STALE')
          }
        }

        return {
          ok: true,
          permit: Object.freeze({
            ownerId: currentOwner,
            policyEpoch: currentEpoch as number,
            targetScopeId,
            purpose,
            phase,
            sources: Object.freeze(refs),
          }),
        }
      } catch {
        return maintenanceDenial('MAINTENANCE_AUTHORITY_UNAVAILABLE')
      }
    },
    maintenanceScopeInputs(sessionId: string): MaintenanceScopeInputs | null {
      try {
        if (!isBoundedToken(sessionId)) return null
        if (source.maintenanceScopeOfSession === undefined || source.maintenanceSourceIds === undefined
          || source.maintenanceSource === undefined) return null
        const owner = source.ownerId().trim()
        const epoch = source.policyEpoch()
        if (!isBoundedToken(owner) || !Number.isSafeInteger(epoch) || epoch < 0) return null
        const scope = closedMaintenanceSessionScope(source.maintenanceScopeOfSession(sessionId), owner)
        if (scope === null) return null
        const candidates = source.maintenanceSourceIds(scope.scopeId)
        if (!Array.isArray(candidates)) return null
        // A malformed candidate list is a broken authority answer, not a reason to guess: fail the whole tuple.
        const ids: string[] = []
        const seen = new Set<string>()
        for (const candidate of candidates) {
          if (!isBoundedToken(candidate)) return null
          if (seen.has(candidate)) continue
          seen.add(candidate)
          ids.push(candidate)
        }
        ids.sort()
        // Conserved posture: never authorize an empty or truncated source set. The plugin relays this tuple for a
        // whole-scope permit and the OpenViking grant accumulates sources, so admitting a subset (or nothing) after a
        // stale/revoked/missing candidate would silently leave old provenance usable. The scope refuses instead.
        if (ids.length === 0 || ids.length > MAX_MAINTENANCE_SCOPE_SOURCES) return null
        const sources: { source_id: string; generation: number }[] = []
        for (const id of ids) {
          const canonical = source.maintenanceSource(id)
          if (canonical === null
            || !hasExactKeys(canonical, ['id', 'scopeId', 'ownerId', 'revision', 'generation'])
            || canonical.id !== id || canonical.scopeId !== scope.scopeId || canonical.ownerId !== owner
            || !isBoundedToken(canonical.revision) || !Number.isSafeInteger(canonical.generation)
            || (canonical.generation as number) <= 0) return null
          const state = closedMaintenanceSourceState(source.sourceState(id))
          if (state === null) return null
          if (state.denied || state.generation <= 0 || state.revision === null) return null
          if (state.generation !== canonical.generation || state.revision !== canonical.revision) return null
          sources.push(Object.freeze({ source_id: id, generation: canonical.generation as number }))
        }
        // The tuple must describe one stable authorization moment: an owner, epoch or scope change during the
        // enumeration means the answer is stale and must not be admitted.
        if (source.ownerId().trim() !== owner || source.policyEpoch() !== epoch) return null
        const finalScope = closedMaintenanceSessionScope(source.maintenanceScopeOfSession(sessionId), owner)
        if (finalScope === null || finalScope.scopeId !== scope.scopeId
          || finalScope.allow_self !== scope.allow_self || finalScope.peer_ids.length !== scope.peer_ids.length
          || finalScope.peer_ids.some((peer, index) => peer !== scope.peer_ids[index])) return null
        return Object.freeze({
          subject: owner,
          allow_self: scope.allow_self,
          peer_ids: scope.peer_ids,
          sources: Object.freeze(sources),
          policy_epoch: epoch as number,
        })
      } catch {
        return null
      }
    },
    maintenanceScopeInputsV2(sessionId: string): MaintenanceScopeInputs | null {
      try {
        if (typeof sessionId !== 'string' || sessionId === '' || sessionId.length > MAX_MAINTENANCE_TOKEN_LENGTH) return null
        if (source.maintenanceScopeOfSession === undefined || source.maintenanceProvenanceWindow === undefined) return null
        const owner = source.ownerId().trim()
        const epoch = source.policyEpoch()
        if (!isBoundedToken(owner) || !Number.isSafeInteger(epoch) || epoch < 0) return null
        const scope = closedMaintenanceSessionScope(source.maintenanceScopeOfSession(sessionId), owner)
        if (scope === null) return null
        const window = source.maintenanceProvenanceWindow(scope.scopeId)
        if (!Array.isArray(window) || window.length === 0 || window.length > MAX_MAINTENANCE_WINDOW_SOURCES) return null
        const seen = new Set<string>()
        const sources: { source_id: string; generation: number }[] = []
        for (const entry of window) {
          if (!hasExactKeys(entry, ['id', 'ownerId', 'scopeId', 'revision', 'generation'])) return null
          const id = entry.id
          const entryOwner = entry.ownerId
          const entryScope = entry.scopeId
          const revision = entry.revision
          const generation = entry.generation
          if (!isBoundedToken(id) || entryOwner !== owner || entryScope !== scope.scopeId
            || !isBoundedToken(revision) || !Number.isSafeInteger(generation)
            || (generation as number) < 1 || seen.has(id)) return null
          seen.add(id)
          sources.push(Object.freeze({ source_id: id, generation: generation as number }))
        }
        // Stable snapshot: the owner, epoch and Session scope must not have changed during the window read.
        if (source.ownerId().trim() !== owner || source.policyEpoch() !== epoch) return null
        const finalScope = closedMaintenanceSessionScope(source.maintenanceScopeOfSession(sessionId), owner)
        if (finalScope === null || finalScope.scopeId !== scope.scopeId
          || finalScope.allow_self !== scope.allow_self || finalScope.peer_ids.length !== scope.peer_ids.length
          || finalScope.peer_ids.some((peer, index) => peer !== scope.peer_ids[index])) return null
        return Object.freeze({
          subject: owner,
          allow_self: scope.allow_self,
          peer_ids: scope.peer_ids,
          sources: Object.freeze(sources),
          policy_epoch: epoch as number,
        })
      } catch {
        return null
      }
    },
    maintenanceWithdrawals() {
      try {
        if (source.maintenanceWithdrawals === undefined) return null
        const raw = source.maintenanceWithdrawals()
        if (raw === null || !Array.isArray(raw)) return null
        const seen = new Set<string>()
        const out: MaintenanceWithdrawal[] = []
        for (const item of raw) {
          if (!hasExactKeys(item, ['ownerId', 'scope', 'sources'])) return null
          const ownerId = item.ownerId
          const rawSources = item.sources
          if (!isBoundedToken(ownerId) || !Array.isArray(rawSources)) return null
          const scope = item.scope === null ? null : closedWithdrawalScope(item.scope)
          if (item.scope !== null && scope === null) return null
          const sources: { source_id: string; generation: number }[] = []
          for (const entry of rawSources) {
            if (!hasExactKeys(entry, ['source_id', 'generation'])) return null
            const sourceId = entry.source_id
            const generation = entry.generation
            if (!isBoundedToken(sourceId) || !Number.isSafeInteger(generation)
              || (generation as number) < 1 || seen.has(sourceId)) return null
            seen.add(sourceId)
            sources.push(Object.freeze({ source_id: sourceId, generation: generation as number }))
          }
          out.push(Object.freeze({ ownerId, scope, sources: Object.freeze(sources) }))
        }
        return Object.freeze(out)
      } catch {
        return null
      }
    },
    canonicalInbound,
    canonicalSent,
    isTrustedInbound: (event: unknown) => canonicalInbound(event).ok,
    isConfirmedSent: (event: unknown) => canonicalSent(event).ok,
    capturePayload(event: unknown) {
      const inbound = canonicalInbound(event)
      if (!inbound.ok) return null
      return Object.freeze({ role: 'user' as const, text: inbound.text, inbound_id: inbound.inbound_id, audience: inbound.audience, member_id: inbound.member_id })
    },
  })
}
