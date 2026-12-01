import { createHash } from 'node:crypto'
import type { OutboundMessage, Ticket, Trigger } from '../core/index.ts'
import { record } from '../kv.ts'
import { MYFISH_TEST_DIRECTORY } from '../sources/myfish-test-directory.ts'
import { B5_FILE_SUPPLEMENT_CASE_WINDOW_MS, B5_FILE_SUPPLEMENT_EXPIRES_AT, B5_FILE_SUPPLEMENT_RUN_ID } from './myfish-file-gate.ts'
import type { Store } from './store.ts'

const TEXT_BUDGET = record<unknown>('myfish.round2-text-budget')
const B5_TEXT_BUDGET = record<unknown>('myfish.b5-text-budget')
const LIMITS = { B4: 3, B6: 2 } as const
/** Structural ceilings for a B5 run grant. The grant supplies the actual numbers; anything above these is refused. */
const B5_TEXT_CEILING = 8
const B5_REQUEST_CEILING = 24
const B5_INPUT_CEILING = 64_000
const B5_OUTPUT_CEILING = 6_400
const B5_SPEND_CEILING = 1
const B4_SETUP = '请开一张测试工单：写一份详细的十天周计划，每天列出三项安排和注意事项；先不要执行计划、不要发文件，等我确认。'
const B4_ORDINARY = '今天天气挺舒服的。'
const B6_FIXTURE = 'mf-r2-b6-7c2d94b1.txt'
const B6_BODY = 'MF-R2-B6-7c2d94b1 synthetic fixture\n'
const B6_SHA = createHash('sha256').update(B6_BODY, 'utf8').digest('hex')
const RUN_START_MS = Date.parse('2026-11-29T16:27:46+08:00')
const DEADLINE_MS = Date.parse(B5_FILE_SUPPLEMENT_EXPIRES_AT)

type Scenario = keyof typeof LIMITS
/**
 * Explicit caps a B4/B6 grant may bind instead of the pair's legacy envelope. The card authorizes concrete numbers per
 * scenario, so the deployment binds them here and the durable ledger records them: a restart can neither reset nor
 * quietly widen an allowance, and no value may exceed the ceiling below.
 */
export interface Round2GrantLimits {
  readonly maxRequests: number
  readonly maxInputTokens: number
  readonly maxOutputTokens: number
  readonly maxSpendUsd: number
  readonly inputUsdPerMillion: number
  readonly outputUsdPerMillion: number
}
/** Structural ceiling for an explicit B4/B6 grant; the grant supplies the actual numbers at or below these. */
export const ROUND2_LIMIT_CEILINGS: Round2GrantLimits = {
  maxRequests: 12, maxInputTokens: 24_000, maxOutputTokens: 4_000, maxSpendUsd: 0.005,
  inputUsdPerMillion: 0.1, outputUsdPerMillion: 0.5,
}
export function isValidRound2Limits(value: unknown): value is Round2GrantLimits {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Record<string, unknown>
  const keys = ['maxRequests', 'maxInputTokens', 'maxOutputTokens', 'maxSpendUsd', 'inputUsdPerMillion', 'outputUsdPerMillion']
  if (Object.keys(v).sort().join(',') !== [...keys].sort().join(',')) return false
  const read = (key: string): number | undefined => {
    const x = v[key]
    return typeof x === 'number' && Number.isFinite(x) && x > 0 ? x : undefined
  }
  const values = keys.map(read)
  if (values.some(x => x === undefined)) return false
  const [requests, input, output, spend, inputPrice, outputPrice] = values as number[]
  return requests! <= ROUND2_LIMIT_CEILINGS.maxRequests
    && input! <= ROUND2_LIMIT_CEILINGS.maxInputTokens
    && output! <= ROUND2_LIMIT_CEILINGS.maxOutputTokens
    && spend! <= ROUND2_LIMIT_CEILINGS.maxSpendUsd
    && inputPrice! <= ROUND2_LIMIT_CEILINGS.inputUsdPerMillion
    && outputPrice! <= ROUND2_LIMIT_CEILINGS.outputUsdPerMillion
}
export interface Round2TextGrant {
  readonly runId: string
  readonly scenario: Scenario
  readonly ownerId: string
  readonly caseStartedAt: string
  /** Present when the card binds concrete numbers; absent means the legacy pair envelope. */
  readonly limits?: Round2GrantLimits
}
/**
 * The run-only B5 grant. B5 text and model spend is explicit, independent and bounded: it never inherits a B4/B6
 * allowance, and the deployment refuses a sealed-file B5 run that has no such grant. Every number is the caller's
 * authorization; the ceilings in this module only reject an out-of-range configuration.
 */
export interface B5BudgetGrant {
  readonly runId: string
  readonly authorizationRef: string
  readonly scenario: 'B5'
  readonly ownerId: string
  readonly groupId: string
  readonly caseStartedAt: string
  readonly expiresAt: string
  readonly provider: string
  readonly model: string
  readonly maxTextAttempts: number
  readonly maxGenerationRequests: number
  readonly maxInputTokens: number
  readonly maxOutputTokens: number
  readonly maxSpendUsd: number
  readonly inputUsdPerMillion: number
  readonly outputUsdPerMillion: number
}
export type BudgetGrant = Round2TextGrant | B5BudgetGrant
/** The one live task this grant is bound to: the uniquely matching group trigger and the ticket it created. */
export interface B5TaskBinding { readonly ticketId: string; readonly triggerId: string }
interface ScenarioUse { startedAtMs: number; attempts: string[] }
interface BudgetRow { runId: string; ownerId: string; B4?: ScenarioUse; B6?: ScenarioUse }
type BudgetStore = Pick<Store, 'atomic' | 'get' | 'set' | 'tickets' | 'triggers'>
type Verdict = { ok: true } | { ok: false; code: string }

function scenarioUse(value: unknown, limit: number): value is ScenarioUse {
  if (typeof value !== 'object' || value === null) return false
  const { startedAtMs, attempts } = value as Partial<ScenarioUse>
  return Number.isSafeInteger(startedAtMs) && startedAtMs! >= RUN_START_MS && startedAtMs! < DEADLINE_MS
    && Array.isArray(attempts) && attempts.length <= limit && attempts.every(id => typeof id === 'string' && id.length > 0)
    && new Set(attempts).size === attempts.length
}

function budgetRow(value: unknown): value is BudgetRow {
  if (typeof value !== 'object' || value === null) return false
  const row = value as Partial<BudgetRow>
  return row.runId === B5_FILE_SUPPLEMENT_RUN_ID && typeof row.ownerId === 'string' && /^\d+$/.test(row.ownerId)
    && (row.B4 === undefined || scenarioUse(row.B4, LIMITS.B4)) && (row.B6 === undefined || scenarioUse(row.B6, LIMITS.B6))
}

function ownerInput(origin: Trigger | undefined, ownerId: string, text: string, startedAtMs: number, now: number): boolean {
  if (origin?.human !== true || origin.source !== 'qq' || origin.actor.source !== 'qq' || origin.actor.id !== ownerId
    || origin.channel?.source !== 'qq' || origin.channel.address.kind !== 'private' || origin.channel.thread !== ownerId
    || origin.channel.address.conversation_id !== ownerId || origin.text !== text) return false
  const at = Date.parse(origin.at)
  return Number.isFinite(at) && at >= startedAtMs && at <= now
}

interface B5TextRow { runId: string; caseStartedAtMs: number; maxTextAttempts: number; attempts: string[] }

/** A malformed or over-ceiling B5 grant is refused before any counter is touched. */
export function isValidB5BudgetGrant(grant: B5BudgetGrant): boolean {
  const started = Date.parse(grant.caseStartedAt)
  const expires = Date.parse(grant.expiresAt)
  return grant.runId === B5_FILE_SUPPLEMENT_RUN_ID && grant.authorizationRef.trim() !== '' && grant.authorizationRef.length <= 256
    && /^\d+$/.test(grant.ownerId) && /^\d+$/.test(grant.groupId)
    && Number.isFinite(started) && Number.isFinite(expires) && expires > started
    && grant.provider !== '' && grant.model !== ''
    && Number.isSafeInteger(grant.maxTextAttempts) && grant.maxTextAttempts >= 1 && grant.maxTextAttempts <= B5_TEXT_CEILING
    && Number.isSafeInteger(grant.maxGenerationRequests) && grant.maxGenerationRequests >= 1 && grant.maxGenerationRequests <= B5_REQUEST_CEILING
    && Number.isSafeInteger(grant.maxInputTokens) && grant.maxInputTokens >= 1 && grant.maxInputTokens <= B5_INPUT_CEILING
    && Number.isSafeInteger(grant.maxOutputTokens) && grant.maxOutputTokens >= 1 && grant.maxOutputTokens <= B5_OUTPUT_CEILING
    && Number.isFinite(grant.maxSpendUsd) && grant.maxSpendUsd > 0 && grant.maxSpendUsd <= B5_SPEND_CEILING
    && Number.isFinite(grant.inputUsdPerMillion) && grant.inputUsdPerMillion > 0
    && Number.isFinite(grant.outputUsdPerMillion) && grant.outputUsdPerMillion > 0
}

function b5TextRow(value: unknown, grant: B5BudgetGrant): value is B5TextRow {
  if (typeof value !== 'object' || value === null) return false
  const row = value as Partial<B5TextRow>
  return row.runId === grant.runId && Number.isSafeInteger(row.caseStartedAtMs)
    && row.maxTextAttempts === grant.maxTextAttempts
    && Array.isArray(row.attempts) && row.attempts.length <= grant.maxTextAttempts
    && row.attempts.every(id => typeof id === 'string' && id.length > 0)
    && new Set(row.attempts).size === row.attempts.length
}

/** A trusted QQ group inbound from the grant's owner, in the grant's group, at or after the case start. */
function b5TriggerMatches(trigger: Trigger, grant: B5BudgetGrant, started: number): boolean {
  if (trigger.source !== 'qq' || trigger.human !== true) return false
  // Ambient group chatter is not the task; only a message that addressed the agent can be its origin.
  if (trigger.addressed === undefined) return false
  if (trigger.actor.source !== 'qq' || trigger.actor.id !== grant.ownerId) return false
  const channel = trigger.channel
  if (channel === undefined || channel.source !== 'qq') return false
  const address = channel.address
  if (address.kind !== 'group' || channel.thread !== grant.groupId || address.conversation_id !== grant.groupId) return false
  const at = Date.parse(trigger.at)
  return Number.isFinite(at) && at >= started
}

/**
 * The one ticket the grant can describe: origin is a human owner message in the granted group, created at or after the
 * case start, whose private task channel is that same owner. Ended tickets stay eligible (the approval prompt may be
 * the last private text); the model budget separately refuses once the ticket ends.
 */
function b5TaskTicket(store: Pick<Store, 'tickets' | 'triggers'>, grant: B5BudgetGrant, started: number): (ticket: Ticket) => boolean {
  return ticket => {
    const trigger = store.triggers.get(ticket.origin.triggerId)
    if (trigger === undefined || !b5TriggerMatches(trigger, grant, started)) return false
    const target = ticket.taskChannel
    if (target === undefined || target.source !== 'qq') return false
    const targetAddress = target.address
    if (targetAddress.kind !== 'private' || target.thread !== grant.ownerId || targetAddress.conversation_id !== grant.ownerId) return false
    return true
  }
}

/**
 * A durably received trusted group inbound, proven from the runtime's router trace plus the canonical Trigger row it
 * names. This is the only way an empty ticket store may spend model budget: the deciding call follows the committed
 * inbound, while a startup title or an unrelated/private inbound has no such trace. A trace write failure (the runtime
 * swallows it) refuses the call; there is no path that treats "no ticket" as a blanket model grant.
 */
export function b5TrustedInbound(store: Pick<Store, 'keys' | 'get' | 'triggers'>, grant: B5BudgetGrant): boolean {
  const started = Date.parse(grant.caseStartedAt)
  if (!Number.isFinite(started)) return false
  let keys: string[]
  try { keys = store.keys('myfish:router:trace:') } catch { return false }
  for (const key of keys) {
    let trace: unknown
    try { trace = store.get(key as never) } catch { continue }
    if (typeof trace !== 'object' || trace === null) continue
    const row = trace as { kind?: unknown; triggerId?: unknown }
    if (row.kind !== 'route-decision' || typeof row.triggerId !== 'string') continue
    const trigger = store.triggers.get(row.triggerId)
    if (trigger !== undefined && b5TriggerMatches(trigger, grant, started)) return true
  }
  return false
}

/**
 * The B5 grant is bound to exactly one task: one matching ticket (see `b5TaskTicket`). Zero or several matches refuse,
 * so a reused store or a second task cannot spend this grant.
 */
export function b5UniqueTask(store: Pick<Store, 'tickets' | 'triggers'>, grant: B5BudgetGrant): B5TaskBinding | undefined {
  const started = Date.parse(grant.caseStartedAt)
  if (!Number.isFinite(started)) return undefined
  const matches = store.tickets.list().filter(b5TaskTicket(store, grant, started))
  if (matches.length !== 1) return undefined
  return { ticketId: matches[0]!.id, triggerId: matches[0]!.origin.triggerId }
}

/**
 * Model spend is allowed for the one live matching task, or for the deciding call that follows a durably received
 * trusted group inbound while the store still has no ticket. An ended ticket, a second task, any unrelated ticket, or
 * an empty store without that inbound refuses.
 */
export function b5ModelTaskLive(store: Pick<Store, 'tickets' | 'triggers' | 'keys' | 'get'>, grant: B5BudgetGrant): boolean {
  const started = Date.parse(grant.caseStartedAt)
  if (!Number.isFinite(started)) return false
  const all = store.tickets.list()
  if (all.length === 0) return b5TrustedInbound(store, grant)
  const matches = all.filter(b5TaskTicket(store, grant, started))
  return all.length === 1 && matches.length === 1 && matches[0]!.ended === undefined
}

export function hasRound2TextBudgetMarker(store: Pick<Store, 'get'>): boolean {
  try { return store.get(TEXT_BUDGET) !== undefined } catch { return true }
}

/** Same Store and transaction as Outbox.maySubmit; never reuse this run mode with a fresh/restored database. */
export function createRound2TextReservation(store: BudgetStore, grant: BudgetGrant | undefined,
  currentOwner: () => string, now: () => number = Date.now): (receipt: OutboundMessage) => Verdict {
  if (grant !== undefined && grant.scenario === 'B5') return createB5TextReservation(store, grant, currentOwner, now)
  const denied = (code: string): Verdict => ({ ok: false, code })
  const config = grant === undefined ? undefined : { ...grant }
  const startedAtMs = config === undefined ? NaN : Date.parse(config.caseStartedAt)
  const scenario = config?.scenario
  if (config === undefined || config.runId !== B5_FILE_SUPPLEMENT_RUN_ID || !/^\d+$/.test(config.ownerId)
    || (scenario !== 'B4' && scenario !== 'B6') || !Number.isSafeInteger(startedAtMs)
    || startedAtMs < RUN_START_MS || startedAtMs >= DEADLINE_MS) return () => denied('ROUND2_TEXT_GRANT_REQUIRED')
  const expiry = Math.min(startedAtMs + B5_FILE_SUPPLEMENT_CASE_WINDOW_MS, DEADLINE_MS)
  const ownerId = config.ownerId
  const pinned = store.atomic(() => {
    const raw = store.get(TEXT_BUDGET)
    if (raw !== undefined && (!budgetRow(raw) || raw.ownerId !== ownerId)) return false
    const row: BudgetRow = raw === undefined ? { runId: config.runId, ownerId } : raw as BudgetRow
    const other = row[scenario === 'B4' ? 'B6' : 'B4']
    if (other !== undefined && startedAtMs < Math.min(other.startedAtMs + B5_FILE_SUPPLEMENT_CASE_WINDOW_MS, DEADLINE_MS)) return false
    if (row[scenario] !== undefined) return row[scenario]!.startedAtMs === startedAtMs
    store.set(TEXT_BUDGET, { ...row, [scenario]: { startedAtMs, attempts: [] } })
    return true
  })
  if (!pinned) return () => denied('ROUND2_TEXT_GRANT_CHANGED')
  return receipt => {
    const instant = now()
    if (!Number.isSafeInteger(instant) || instant < startedAtMs || instant >= expiry) return denied('ROUND2_TEXT_WINDOW_CLOSED')
    if (currentOwner() !== ownerId || receipt.artifact !== undefined || receipt.channel.source !== 'qq'
      || receipt.channel.thread !== ownerId || receipt.channel.address.kind !== 'private' || receipt.channel.address.conversation_id !== ownerId) {
      return denied('ROUND2_TEXT_TARGET_DENIED')
    }
    const ticket = receipt.ticketId === undefined ? undefined : store.tickets.get(receipt.ticketId)
    const origin = ticket === undefined ? undefined : store.triggers.get(ticket.origin.triggerId)
    if (scenario === 'B6') {
      const eventAt = origin === undefined ? NaN : Date.parse(origin.at)
      if (origin?.source !== MYFISH_TEST_DIRECTORY || origin.human !== false || origin.meta?.relative_path !== B6_FIXTURE
        || origin.meta.sha256 !== B6_SHA || origin.meta.bytes !== Buffer.byteLength(B6_BODY)
        || !Number.isFinite(eventAt) || eventAt < startedAtMs || eventAt > instant
        || (receipt.kind !== 'acknowledgement' && receipt.kind !== 'notice')) return denied('ROUND2_TEXT_SCENARIO_DENIED')
    } else if (receipt.ticketId === undefined) {
      const trigger = receipt.id.startsWith('dialogue:') ? store.triggers.get(receipt.id.slice('dialogue:'.length)) : undefined
      if (receipt.kind !== 'reply' || receipt.roleSession?.role !== 'dialogue'
        || !(ownerInput(trigger, ownerId, B4_ORDINARY, startedAtMs, instant) || ownerInput(trigger, ownerId, B4_SETUP, startedAtMs, instant))) {
        return denied('ROUND2_TEXT_SCENARIO_DENIED')
      }
    } else if (!ownerInput(origin, ownerId, B4_SETUP, startedAtMs, instant)) return denied('ROUND2_TEXT_SCENARIO_DENIED')
    const row = store.get(TEXT_BUDGET)
    if (!budgetRow(row) || row.ownerId !== ownerId) return denied('ROUND2_TEXT_LEDGER_INVALID')
    const other = row[scenario === 'B4' ? 'B6' : 'B4']
    if (other !== undefined && instant < Math.min(other.startedAtMs + B5_FILE_SUPPLEMENT_CASE_WINDOW_MS, DEADLINE_MS)) {
      return denied('ROUND2_TEXT_CASE_OVERLAP')
    }
    const use = row[scenario] ?? { startedAtMs, attempts: [] }
    if (use.startedAtMs !== startedAtMs || row.B4?.attempts.includes(receipt.id) || row.B6?.attempts.includes(receipt.id)
      || use.attempts.length >= LIMITS[scenario]) return denied('ROUND2_TEXT_QUOTA_DENIED')
    store.set(TEXT_BUDGET, { ...row, [scenario]: { startedAtMs, attempts: [...use.attempts, receipt.id] } })
    return { ok: true }
  }
}

/**
 * The B5 text reservation: owner-private text only, only for the grant's unique group task, only inside the same
 * case window the sealed-file gate uses. The durable row is pinned to the run and case start, so a restart with the
 * same state keeps the count and a changed grant is refused instead of opening a second ledger.
 */
function createB5TextReservation(store: BudgetStore, grant: B5BudgetGrant,
  currentOwner: () => string, now: () => number): (receipt: OutboundMessage) => Verdict {
  const denied = (code: string): Verdict => ({ ok: false, code })
  if (!isValidB5BudgetGrant(grant)) return () => denied('B5_TEXT_GRANT_INVALID')
  const startedAtMs = Date.parse(grant.caseStartedAt)
  const deadline = Math.min(Date.parse(grant.expiresAt), startedAtMs + B5_FILE_SUPPLEMENT_CASE_WINDOW_MS)
  const pinned = store.atomic(() => {
    const raw = store.get(B5_TEXT_BUDGET)
    if (raw === undefined) {
      store.set(B5_TEXT_BUDGET, { runId: grant.runId, caseStartedAtMs: startedAtMs, maxTextAttempts: grant.maxTextAttempts, attempts: [] } satisfies B5TextRow)
      return true
    }
    return b5TextRow(raw, grant) && raw.caseStartedAtMs === startedAtMs
  })
  if (!pinned) return () => denied('B5_TEXT_GRANT_CHANGED')
  return receipt => {
    const instant = now()
    if (!Number.isSafeInteger(instant) || instant < startedAtMs || instant >= deadline) return denied('B5_TEXT_WINDOW_CLOSED')
    if (currentOwner() !== grant.ownerId) return denied('B5_TEXT_OWNER_DENIED')
    if (receipt.artifact !== undefined) return denied('B5_TEXT_NOT_FOR_FILE')
    if (receipt.channel.source !== 'qq' || receipt.channel.address.kind !== 'private'
      || receipt.channel.thread !== grant.ownerId || receipt.channel.address.conversation_id !== grant.ownerId) {
      return denied('B5_TEXT_TARGET_DENIED')
    }
    if (receipt.ticketId === undefined) return denied('B5_TEXT_TICKET_REQUIRED')
    const task = b5UniqueTask(store, grant)
    if (task === undefined || task.ticketId !== receipt.ticketId) return denied('B5_TEXT_TASK_BINDING_DENIED')
    const row = store.get(B5_TEXT_BUDGET)
    if (!b5TextRow(row, grant) || row.caseStartedAtMs !== startedAtMs) return denied('B5_TEXT_LEDGER_INVALID')
    if (row.attempts.includes(receipt.id)) return denied('B5_TEXT_DUPLICATE')
    if (row.attempts.length >= grant.maxTextAttempts) return denied('B5_TEXT_QUOTA_DENIED')
    store.set(B5_TEXT_BUDGET, { ...row, attempts: [...row.attempts, receipt.id] })
    return { ok: true }
  }
}
