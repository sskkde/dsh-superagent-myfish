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

/**
 * Trusted memory scope of one opened role Session. `scoped` is the exact
 * self/peer view the plugin may hand to OV; `none` means the Session has no
 * memory at all (Worker/task). `null` means unregistered and the plugin keeps
 * its upstream workspace-peer behavior.
 */
export type AuthorityMemoryScope =
  | { readonly kind: 'scoped'; readonly allow_self: boolean; readonly peer_ids: readonly string[] }
  | { readonly kind: 'none' }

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
  /** Durable binding from an assistant message id to the Outbox intent that carried its final text. */
  sentCapture(messageId: string): string | null
  /** Whether this DSH session is a Dialogue role session (the only place an assistant final may be captured). */
  dialogueSession(sessionId: string): boolean
  /** Canonical durable source facts. Missing/unknown sources are refused by maintenance authorization. */
  maintenanceSource?(sourceId: string): AuthorityMaintenanceSource | null
  /** Current policy decision for the target scope or one source scope. Missing/throwing callbacks deny. */
  maintenanceViewAllowed?(view: MaintenanceView): boolean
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
        return Object.freeze({ kind: 'scoped' as const, allow_self: scope.allow_self, peer_ids: Object.freeze(peerIds) })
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
