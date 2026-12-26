/**
 * T04 / Issue #39: the 8-character high-entropy one-time pairing-code state machine.
 *
 * A pairing window is single-active, expires after five minutes and burns itself after five wrong
 * submissions. Only a real owner-private QQ message from a valid QQ account may consume it: injected
 * or replayed bridge events are refused before any state is read, and code comparison is constant-time.
 * On success the runtime owner binding is written and the window cleared in one Store transaction.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { KV, type Key } from '../kv.ts'
import {
  isValidQqAccountId,
  isValidRuntimeOwnerBindingRecord,
  type ChannelBindingEntry,
  type RuntimeOwnerBindingRecord,
  type StaticOwnerPolicyView,
  type SupportedChannelKind,
} from './channel-binding.ts'

/** Unambiguous alphabet (no 0/O, 1/I/L) with exactly 32 symbols. */
export const PAIRING_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'
export const PAIRING_CODE_LENGTH = 8
export const PAIRING_TTL_MS = 5 * 60 * 1000
export const PAIRING_MAX_ATTEMPTS = 5

const PAIRING_CODE_RE = new RegExp(`^[${PAIRING_CODE_ALPHABET}]{${PAIRING_CODE_LENGTH}}$`, 'u')

/** The active pairing window stored under `KV.onboarding.pairingWindow` (at most one exists). */
export interface PairingWindowRecord {
  readonly schemaVersion: 1
  readonly code: string
  readonly channel: SupportedChannelKind
  readonly createdAt: string
  readonly expiresAt: string
  readonly attempts: number
}

/** The subset of `Store` this state machine needs; the real Store also supplies `atomic`. */
export interface PairingStore {
  get<V>(key: Key<V>): V | undefined
  set<V>(key: Key<V>, value: V): void
  delete(key: string): void
  atomic?<T>(operation: () => T): T
}

export type StartPairingErrorCode = 'ALREADY_BOUND' | 'PAIRING_ALREADY_ACTIVE' | 'STATIC_LOCKED' | 'INVALID_TIME'

export type StartPairingResult =
  | { readonly ok: true; readonly window: PairingWindowRecord; readonly code: string }
  | { readonly ok: false; readonly code: StartPairingErrorCode }

export type ActivePairingStatus =
  | { readonly active: false }
  | {
    readonly active: true
    readonly code: string
    readonly channel: SupportedChannelKind
    readonly createdAt: string
    readonly expiresAt: string
    readonly attemptsRemaining: number
    readonly remainingMs: number
  }

export interface ConsumePairingAttemptInput {
  readonly channel: SupportedChannelKind
  readonly accountId: string
  readonly text: string
  readonly audience: 'private' | 'owner_private' | 'group'
  readonly injected?: boolean
  readonly replayed?: boolean
  readonly now: string
}

export type PairingAttemptErrorCode =
  | 'NOT_REAL_PRIVATE'
  | 'INVALID_ACCOUNT'
  | 'NO_ACTIVE_WINDOW'
  | 'WINDOW_EXPIRED'
  | 'CHANNEL_MISMATCH'
  | 'NOT_A_CODE'
  | 'CODE_MISMATCH'
  | 'TOO_MANY_ATTEMPTS'
  | 'ALREADY_BOUND'

export type PairingAttemptResult =
  | { readonly ok: true; readonly record: RuntimeOwnerBindingRecord }
  | { readonly ok: false; readonly code: PairingAttemptErrorCode; readonly attemptsRemaining?: number }

export interface ManualBindInput {
  readonly channel: SupportedChannelKind
  readonly accountId: string
}

export type ManualBindErrorCode = 'INVALID_ACCOUNT' | 'ALREADY_BOUND' | 'STATIC_LOCKED' | 'INVALID_TIME'

export type ManualBindResult =
  | { readonly ok: true; readonly record: RuntimeOwnerBindingRecord }
  | { readonly ok: false; readonly code: ManualBindErrorCode }

function timeOf(value: string): number | undefined {
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function isPairingWindowRecord(value: unknown): value is PairingWindowRecord {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Partial<PairingWindowRecord>
  return record.schemaVersion === 1
    && typeof record.code === 'string' && PAIRING_CODE_RE.test(record.code)
    && record.channel === 'qq'
    && typeof record.createdAt === 'string' && Number.isFinite(Date.parse(record.createdAt))
    && typeof record.expiresAt === 'string' && Number.isFinite(Date.parse(record.expiresAt))
    && typeof record.attempts === 'number' && Number.isInteger(record.attempts) && record.attempts >= 0
}

function hasStaticOwnerConfig(staticPolicy: StaticOwnerPolicyView | undefined): boolean {
  if ((staticPolicy?.managementOwnerId ?? '').trim() !== '') return true
  return [...(staticPolicy?.ownerIds ?? []), ...(staticPolicy?.owner_ids ?? [])].some(ownerId => ownerId.trim() !== '')
}

/** Defense in depth: the runtime's last observed channel ACL is also a static owner signal when no explicit view is supplied. */
function observedStaticOwnerPolicy(store: PairingStore): StaticOwnerPolicyView | undefined {
  const observed = store.get(KV.router.channelPolicy)
  return observed === undefined ? undefined : { ownerIds: observed.owner_ids }
}

function atomically<T>(store: PairingStore, operation: () => T): T {
  return store.atomic === undefined ? operation() : store.atomic(operation)
}

function makeBindingRecord(
  channel: SupportedChannelKind,
  accountId: string,
  at: string,
  via: ChannelBindingEntry['via'],
): RuntimeOwnerBindingRecord {
  const entry: ChannelBindingEntry = Object.freeze({ channel, accountId, boundAt: at, via })
  const record: RuntimeOwnerBindingRecord = {
    schemaVersion: 1,
    managementOwnerId: accountId,
    channels: Object.freeze([entry]),
    updatedAt: at,
  }
  return Object.freeze(record)
}

function generatePairingCode(): string {
  const bytes = randomBytes(PAIRING_CODE_LENGTH)
  let code = ''
  for (let index = 0; index < PAIRING_CODE_LENGTH; index += 1) {
    code += PAIRING_CODE_ALPHABET.charAt((bytes[index] ?? 0) & 31)
  }
  return code
}

/** Normalize a user utterance to the uppercase exact code form without changing its length semantics. */
export function normalizePairingCode(text: string): string {
  return text.trim().toUpperCase()
}

/** True when `text` is already one well-formed 8-character pairing code. */
export function isPairingCodeShape(text: string): boolean {
  return PAIRING_CODE_RE.test(text)
}

/** Constant-time equality over fixed-length digests so a near miss never leaks prefix information. */
function constantTimeEquals(left: string, right: string): boolean {
  const leftDigest = createHash('sha256').update(left, 'utf8').digest()
  const rightDigest = createHash('sha256').update(right, 'utf8').digest()
  return timingSafeEqual(leftDigest, rightDigest)
}

/**
 * Open one five-minute pairing window. Refuses when YAML statically locked the owner, when the
 * instance is already bound, or when another window is still active (single-active invariant).
 */
export function startPairing(
  store: PairingStore,
  channel: SupportedChannelKind,
  now: string,
  staticPolicy?: StaticOwnerPolicyView,
): StartPairingResult {
  const at = timeOf(now)
  if (at === undefined) return { ok: false, code: 'INVALID_TIME' }
  if (hasStaticOwnerConfig(staticPolicy) || hasStaticOwnerConfig(observedStaticOwnerPolicy(store))) {
    return { ok: false, code: 'STATIC_LOCKED' }
  }
  if (isValidRuntimeOwnerBindingRecord(store.get(KV.onboarding.channelBindings))) return { ok: false, code: 'ALREADY_BOUND' }
  const existing = store.get(KV.onboarding.pairingWindow)
  if (existing !== undefined) {
    if (isPairingWindowRecord(existing) && at < Date.parse(existing.expiresAt) && existing.attempts < PAIRING_MAX_ATTEMPTS) {
      return { ok: false, code: 'PAIRING_ALREADY_ACTIVE' }
    }
    store.delete(KV.onboarding.pairingWindow)
  }
  const window: PairingWindowRecord = Object.freeze({
    schemaVersion: 1,
    code: generatePairingCode(),
    channel,
    createdAt: new Date(at).toISOString(),
    expiresAt: new Date(at + PAIRING_TTL_MS).toISOString(),
    attempts: 0,
  })
  store.set(KV.onboarding.pairingWindow, window)
  return { ok: true, window, code: window.code }
}

/** Cancel and remove the active window; true when one existed. */
export function cancelPairing(store: PairingStore): boolean {
  if (store.get(KV.onboarding.pairingWindow) === undefined) return false
  store.delete(KV.onboarding.pairingWindow)
  return true
}

/** Owner-facing status of the active window; an expired or malformed window is removed and reported inactive. */
export function activePairingStatus(store: PairingStore, now: string): ActivePairingStatus {
  const window = store.get(KV.onboarding.pairingWindow)
  if (window === undefined) return { active: false }
  if (!isPairingWindowRecord(window)) {
    store.delete(KV.onboarding.pairingWindow)
    return { active: false }
  }
  const at = timeOf(now)
  if (at === undefined) return { active: false }
  const expiresAt = Date.parse(window.expiresAt)
  if (at >= expiresAt || window.attempts >= PAIRING_MAX_ATTEMPTS) {
    store.delete(KV.onboarding.pairingWindow)
    return { active: false }
  }
  return {
    active: true,
    code: window.code,
    channel: window.channel,
    createdAt: window.createdAt,
    expiresAt: window.expiresAt,
    attemptsRemaining: PAIRING_MAX_ATTEMPTS - window.attempts,
    remainingMs: Math.max(0, expiresAt - at),
  }
}

/**
 * Consume one candidate message against the active window. Only real owner-private traffic from a
 * valid QQ account can consume an attempt; a well-formed wrong code burns one attempt and the fifth
 * wrong submission invalidates the window immediately.
 */
export function consumePairingAttempt(store: PairingStore, input: ConsumePairingAttemptInput): PairingAttemptResult {
  if (input.injected === true || input.replayed === true || (input.audience !== 'private' && input.audience !== 'owner_private')) {
    return { ok: false, code: 'NOT_REAL_PRIVATE' }
  }
  if (!isValidQqAccountId(input.accountId)) return { ok: false, code: 'INVALID_ACCOUNT' }
  const at = timeOf(input.now)
  if (at === undefined) return { ok: false, code: 'WINDOW_EXPIRED' }
  const window = store.get(KV.onboarding.pairingWindow)
  if (window === undefined) return { ok: false, code: 'NO_ACTIVE_WINDOW' }
  if (!isPairingWindowRecord(window)) {
    store.delete(KV.onboarding.pairingWindow)
    return { ok: false, code: 'NO_ACTIVE_WINDOW' }
  }
  if (at >= Date.parse(window.expiresAt)) {
    store.delete(KV.onboarding.pairingWindow)
    return { ok: false, code: 'WINDOW_EXPIRED' }
  }
  if (window.attempts >= PAIRING_MAX_ATTEMPTS) {
    store.delete(KV.onboarding.pairingWindow)
    return { ok: false, code: 'TOO_MANY_ATTEMPTS', attemptsRemaining: 0 }
  }
  if (window.channel !== input.channel) return { ok: false, code: 'CHANNEL_MISMATCH' }
  if (isValidRuntimeOwnerBindingRecord(store.get(KV.onboarding.channelBindings))) {
    store.delete(KV.onboarding.pairingWindow)
    return { ok: false, code: 'ALREADY_BOUND' }
  }
  const candidate = normalizePairingCode(input.text)
  if (!isPairingCodeShape(candidate)) return { ok: false, code: 'NOT_A_CODE' }
  if (constantTimeEquals(window.code, candidate)) {
    const record = makeBindingRecord(input.channel, input.accountId, new Date(at).toISOString(), 'pairing_code')
    atomically(store, () => {
      store.set(KV.onboarding.channelBindings, record)
      store.delete(KV.onboarding.pairingWindow)
    })
    return { ok: true, record }
  }
  const attempts = window.attempts + 1
  if (attempts >= PAIRING_MAX_ATTEMPTS) {
    store.delete(KV.onboarding.pairingWindow)
    return { ok: false, code: 'TOO_MANY_ATTEMPTS', attemptsRemaining: 0 }
  }
  const next: PairingWindowRecord = Object.freeze({ ...window, attempts })
  store.set(KV.onboarding.pairingWindow, next)
  return { ok: false, code: 'CODE_MISMATCH', attemptsRemaining: PAIRING_MAX_ATTEMPTS - attempts }
}

/**
 * Fold-in manual Web fallback: bind a valid positive QQ account without a pairing code. Refuses a
 * static YAML lock, an existing runtime owner, or an invalid account; a successful bind closes any window.
 */
export function bindOwnerManual(
  store: PairingStore,
  input: ManualBindInput,
  now: string,
  staticPolicy?: StaticOwnerPolicyView,
): ManualBindResult {
  const at = timeOf(now)
  if (at === undefined) return { ok: false, code: 'INVALID_TIME' }
  if (!isValidQqAccountId(input.accountId)) return { ok: false, code: 'INVALID_ACCOUNT' }
  if (hasStaticOwnerConfig(staticPolicy) || hasStaticOwnerConfig(observedStaticOwnerPolicy(store))) {
    return { ok: false, code: 'STATIC_LOCKED' }
  }
  if (isValidRuntimeOwnerBindingRecord(store.get(KV.onboarding.channelBindings))) return { ok: false, code: 'ALREADY_BOUND' }
  const record = makeBindingRecord(input.channel, input.accountId, new Date(at).toISOString(), 'manual_web')
  atomically(store, () => {
    store.set(KV.onboarding.channelBindings, record)
    store.delete(KV.onboarding.pairingWindow)
  })
  return { ok: true, record }
}
