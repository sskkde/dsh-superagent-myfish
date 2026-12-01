/**
 * Round-2 run-only model budgets. The B4/B6 pair is capped at 24 generation requests, 48,000 input tokens, 6,000
 * output tokens and USD 1.00 in total. The B5 grant is a separate, explicit allowance with its own durable ledger, the
 * exact provider/model, and the one live task it is bound to. Both guards sit on the RC2 `llm/stream` waterfall (the
 * last seam before the provider adapter), reserve one request with a fixed worst-case headroom before `next()`, settle
 * the provider-reported usage afterwards, and fail closed on an exhausted or unreadable ledger. Each durable ledger
 * lives beside the run's state directory so a restart of the isolated host cannot refill the allowance.
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { LlmError, type GenerateOptions, type StreamChunk, type TokenUsage } from '@deepseek-ai/dsh-llm'
import type { B5BudgetGrant, BudgetGrant, Round2GrantLimits, Round2TextGrant } from './myfish-round2-text-budget.ts'
import { isValidB5BudgetGrant, isValidRound2Limits } from './myfish-round2-text-budget.ts'

/** Authorized ceilings for the whole B4+B6 pair. The per-scenario request cap is 12, the pair shares the rest. */
const MAX_REQUESTS = 24
const MAX_REQUESTS_PER_SCENARIO = 12
const MAX_INPUT_TOKENS = 48_000
const MAX_OUTPUT_TOKENS = 6_000
const MAX_SPEND_USD = 1
/** gpt-6-luna list price (USD per million tokens); the token ceilings alone bound the worst case at under one cent. */
const INPUT_USD_PER_TOKEN = 0.1 / 1_000_000
const OUTPUT_USD_PER_TOKEN = 0.5 / 1_000_000
/** Worst-case reservation per call. Observed product calls are far smaller; a call exceeding this fails the case. */
const RESERVE_INPUT_TOKENS = 8_000
const RESERVE_OUTPUT_TOKENS = 800
const CASE_WINDOW_MS = 60 * 60 * 1000
const EXPIRES_AT = Date.parse('2026-12-02T18:00:00+08:00')

export interface BudgetEntry {
  id: string
  scenario: 'B4' | 'B6' | 'B5'
  at: string
  provider: string
  model: string
  purpose?: string
  reserved_input: number
  reserved_output: number
  input_tokens: number
  output_tokens: number
  settled: boolean
  outcome: 'ok' | 'error' | 'aborted'
}

export interface BudgetLedger {
  schema_version: 1
  run_id: string
  scenario: 'B4' | 'B6'
  case_started_at: string
  expires_at: string
  /** Written when the grant binds explicit caps; a later grant with different numbers is refused, not adopted. */
  limits?: Round2GrantLimits
  entries: BudgetEntry[]
}

/** The caps actually in force: the grant's own numbers when bound, otherwise the legacy B4+B6 pair envelope. */
const PAIR_LIMITS: Round2GrantLimits = {
  maxRequests: MAX_REQUESTS, maxInputTokens: MAX_INPUT_TOKENS, maxOutputTokens: MAX_OUTPUT_TOKENS,
  maxSpendUsd: MAX_SPEND_USD, inputUsdPerMillion: 0.1, outputUsdPerMillion: 0.5,
}

function limitsOf(grant: Round2TextGrant): Round2GrantLimits {
  if (grant.limits === undefined) return PAIR_LIMITS
  if (!isValidRound2Limits(grant.limits)) throw new Error('ROUND2_MODEL_GRANT_INVALID')
  return grant.limits
}

function sameLimits(left: Round2GrantLimits, right: Round2GrantLimits): boolean {
  return left.maxRequests === right.maxRequests && left.maxInputTokens === right.maxInputTokens
    && left.maxOutputTokens === right.maxOutputTokens && left.maxSpendUsd === right.maxSpendUsd
    && left.inputUsdPerMillion === right.inputUsdPerMillion && left.outputUsdPerMillion === right.outputUsdPerMillion
}

function billedInput(usage: TokenUsage | undefined): number {
  if (usage === undefined) return 0
  return usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
}

function billedOutput(usage: TokenUsage | undefined): number {
  if (usage === undefined) return 0
  return usage.outputTokens + (usage.reasoningTokens ?? 0)
}

function emptyLedger(grant: Round2TextGrant): BudgetLedger {
  return {
    schema_version: 1, run_id: grant.runId, scenario: grant.scenario, case_started_at: grant.caseStartedAt,
    expires_at: '2026-12-02T18:00:00+08:00',
    ...(grant.limits === undefined ? {} : { limits: limitsOf(grant) }), entries: [],
  }
}

function readLedger(path: string, grant: Round2TextGrant): BudgetLedger {
  let raw: string
  try { raw = readFileSync(path, 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyLedger(grant)
    throw error
  }
  const parsed = JSON.parse(raw) as Partial<BudgetLedger>
  if (parsed.schema_version !== 1 || parsed.run_id !== grant.runId || !Array.isArray(parsed.entries)) {
    throw new Error('ROUND2_MODEL_LEDGER_INVALID')
  }
  // A pinned allowance must match exactly; a ledger pinned by an older grant may not be silently widened or narrowed.
  if (parsed.limits !== undefined && (grant.limits === undefined || !sameLimits(parsed.limits, limitsOf(grant)))) {
    throw new Error('ROUND2_MODEL_LEDGER_MISMATCH')
  }
  return parsed as BudgetLedger
}

function writeDurable(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.tmp-${process.pid}`
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  renameSync(temporary, path)
}

function writeLedger(path: string, ledger: BudgetLedger): void {
  writeDurable(path, ledger)
}

function totals(entries: readonly BudgetEntry[], prices: { input: number; output: number } = {
  input: INPUT_USD_PER_TOKEN, output: OUTPUT_USD_PER_TOKEN,
}): { input: number; output: number; spend: number; requests: number } {
  let input = 0
  let output = 0
  for (const entry of entries) {
    input += entry.settled ? entry.input_tokens : entry.reserved_input
    output += entry.settled ? entry.output_tokens : entry.reserved_output
  }
  return { input, output, spend: input * prices.input + output * prices.output, requests: entries.length }
}

function deadlineOf(grant: Round2TextGrant): number {
  const started = Date.parse(grant.caseStartedAt)
  return Math.min(EXPIRES_AT, started + CASE_WINDOW_MS)
}

/** Synchronous reserve-before-request. The read-modify-write holds no await, so concurrent calls serialize in one tick. */
function reserve(path: string, grant: Round2TextGrant, options: GenerateOptions, nowMs: number):
  { ok: true; entry: BudgetEntry } | { ok: false; code: string } {
  // Auxiliary model calls are outside the run's product allowance; refuse them before touching the ledger.
  if (options.purpose !== undefined) return { ok: false, code: 'ROUND2_MODEL_AUXILIARY_DENIED' }
  const started = Date.parse(grant.caseStartedAt)
  if (!Number.isFinite(started) || nowMs < started) return { ok: false, code: 'ROUND2_MODEL_NOT_STARTED' }
  if (nowMs >= deadlineOf(grant)) return { ok: false, code: 'ROUND2_MODEL_WINDOW_CLOSED' }
  let limits: Round2GrantLimits
  try { limits = limitsOf(grant) } catch { return { ok: false, code: 'ROUND2_MODEL_GRANT_INVALID' } }
  let ledger: BudgetLedger
  try { ledger = readLedger(path, grant) } catch (error) {
    const mismatch = error instanceof Error && error.message === 'ROUND2_MODEL_LEDGER_MISMATCH'
    return { ok: false, code: mismatch ? 'ROUND2_MODEL_LEDGER_MISMATCH' : 'ROUND2_MODEL_LEDGER_UNAVAILABLE' }
  }
  const entries = ledger.entries
  const prices = { input: limits.inputUsdPerMillion / 1_000_000, output: limits.outputUsdPerMillion / 1_000_000 }
  if (entries.length >= limits.maxRequests) return { ok: false, code: 'ROUND2_MODEL_REQUESTS_EXHAUSTED' }
  if (entries.filter(entry => entry.scenario === grant.scenario).length >= MAX_REQUESTS_PER_SCENARIO) {
    return { ok: false, code: 'ROUND2_MODEL_SCENARIO_REQUESTS_EXHAUSTED' }
  }
  const used = totals(entries, prices)
  if (used.input + RESERVE_INPUT_TOKENS > limits.maxInputTokens) return { ok: false, code: 'ROUND2_MODEL_INPUT_EXHAUSTED' }
  if (used.output + RESERVE_OUTPUT_TOKENS > limits.maxOutputTokens) return { ok: false, code: 'ROUND2_MODEL_OUTPUT_EXHAUSTED' }
  if (used.spend + RESERVE_INPUT_TOKENS * prices.input + RESERVE_OUTPUT_TOKENS * prices.output > limits.maxSpendUsd) {
    return { ok: false, code: 'ROUND2_MODEL_SPEND_EXHAUSTED' }
  }
  const entry: BudgetEntry = {
    id: randomUUID(), scenario: grant.scenario, at: new Date(nowMs).toISOString(),
    provider: options.provider, model: options.model,
    ...(options.purpose === undefined ? {} : { purpose: options.purpose }),
    reserved_input: RESERVE_INPUT_TOKENS, reserved_output: RESERVE_OUTPUT_TOKENS,
    input_tokens: RESERVE_INPUT_TOKENS, output_tokens: RESERVE_OUTPUT_TOKENS, settled: false, outcome: 'ok',
  }
  ledger.entries.push(entry)
  try { writeLedger(path, ledger) } catch { return { ok: false, code: 'ROUND2_MODEL_LEDGER_UNAVAILABLE' } }
  return { ok: true, entry }
}

function settle(path: string, id: string, usage: TokenUsage | undefined, outcome: BudgetEntry['outcome']): void {
  let ledger: BudgetLedger
  try { ledger = JSON.parse(readFileSync(path, 'utf8')) as BudgetLedger } catch { return }
  const entry = ledger.entries.find(item => item.id === id)
  if (entry === undefined) return
  const input = outcome === 'ok' ? billedInput(usage) : entry.reserved_input
  const output = outcome === 'ok' ? billedOutput(usage) : entry.reserved_output
  entry.input_tokens = input
  entry.output_tokens = output
  entry.settled = true
  entry.outcome = outcome
  writeLedger(path, ledger)
}

/**
 * The B5 ledger is a separate durable file with its own header. A header that no longer matches the grant (run, case
 * start, expiry, provider, model, or any cap/price) is refused instead of being recreated, so a restart cannot split,
 * reset or quietly raise the allowance.
 */
interface B5BudgetLedger {
  schema_version: 1
  kind: 'b5-budget'
  run_id: string
  authorization_ref: string
  case_started_at: string
  expires_at: string
  provider: string
  model: string
  max_generation_requests: number
  max_input_tokens: number
  max_output_tokens: number
  max_spend_usd: number
  input_usd_per_million: number
  output_usd_per_million: number
  entries: BudgetEntry[]
}

function emptyB5Ledger(grant: B5BudgetGrant): B5BudgetLedger {
  return {
    schema_version: 1, kind: 'b5-budget', run_id: grant.runId, authorization_ref: grant.authorizationRef,
    case_started_at: grant.caseStartedAt, expires_at: grant.expiresAt, provider: grant.provider, model: grant.model,
    max_generation_requests: grant.maxGenerationRequests, max_input_tokens: grant.maxInputTokens,
    max_output_tokens: grant.maxOutputTokens, max_spend_usd: grant.maxSpendUsd,
    input_usd_per_million: grant.inputUsdPerMillion, output_usd_per_million: grant.outputUsdPerMillion,
    entries: [],
  }
}

function readB5Ledger(path: string, grant: B5BudgetGrant): B5BudgetLedger {
  let raw: string
  try { raw = readFileSync(path, 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyB5Ledger(grant)
    throw error
  }
  const parsed = JSON.parse(raw) as Partial<B5BudgetLedger>
  if (parsed.schema_version !== 1 || parsed.kind !== 'b5-budget' || parsed.run_id !== grant.runId
    || parsed.authorization_ref !== grant.authorizationRef
    || parsed.case_started_at !== grant.caseStartedAt || parsed.expires_at !== grant.expiresAt
    || parsed.provider !== grant.provider || parsed.model !== grant.model
    || parsed.max_generation_requests !== grant.maxGenerationRequests
    || parsed.max_input_tokens !== grant.maxInputTokens || parsed.max_output_tokens !== grant.maxOutputTokens
    || parsed.max_spend_usd !== grant.maxSpendUsd
    || parsed.input_usd_per_million !== grant.inputUsdPerMillion
    || parsed.output_usd_per_million !== grant.outputUsdPerMillion
    || !Array.isArray(parsed.entries)) {
    throw new Error('B5_MODEL_LEDGER_MISMATCH')
  }
  return parsed as B5BudgetLedger
}

function b5Spend(input: number, output: number, grant: B5BudgetGrant): number {
  return (input * grant.inputUsdPerMillion + output * grant.outputUsdPerMillion) / 1_000_000
}

interface B5BudgetPin {
  schema_version: 1
  kind: 'b5-budget-pin'
  run_id: string
  authorization_ref: string
  owner_id: string
  group_id: string
  case_started_at: string
  expires_at: string
  provider: string
  model: string
  max_text_attempts: number
  max_generation_requests: number
  max_input_tokens: number
  max_output_tokens: number
  max_spend_usd: number
  input_usd_per_million: number
  output_usd_per_million: number
}

const B5_PIN_KEYS = ['schema_version', 'kind', 'run_id', 'authorization_ref', 'owner_id', 'group_id', 'case_started_at',
  'expires_at', 'provider', 'model', 'max_text_attempts', 'max_generation_requests', 'max_input_tokens',
  'max_output_tokens', 'max_spend_usd', 'input_usd_per_million', 'output_usd_per_million'] as const

function pinOf(grant: B5BudgetGrant): B5BudgetPin {
  return {
    schema_version: 1, kind: 'b5-budget-pin', run_id: grant.runId, authorization_ref: grant.authorizationRef,
    owner_id: grant.ownerId, group_id: grant.groupId, case_started_at: grant.caseStartedAt, expires_at: grant.expiresAt,
    provider: grant.provider, model: grant.model, max_text_attempts: grant.maxTextAttempts,
    max_generation_requests: grant.maxGenerationRequests, max_input_tokens: grant.maxInputTokens,
    max_output_tokens: grant.maxOutputTokens, max_spend_usd: grant.maxSpendUsd,
    input_usd_per_million: grant.inputUsdPerMillion, output_usd_per_million: grant.outputUsdPerMillion,
  }
}

function isB5Pin(value: unknown): value is B5BudgetPin {
  if (typeof value !== 'object' || value === null) return false
  const row = value as Record<string, unknown>
  if (Object.keys(row).length !== B5_PIN_KEYS.length || !B5_PIN_KEYS.every(key => key in row)) return false
  if (row.schema_version !== 1 || row.kind !== 'b5-budget-pin') return false
  const strings = ['run_id', 'authorization_ref', 'owner_id', 'group_id', 'case_started_at', 'expires_at', 'provider', 'model'] as const
  if (!strings.every(key => typeof row[key] === 'string')) return false
  const numbers = ['max_text_attempts', 'max_generation_requests', 'max_input_tokens', 'max_output_tokens',
    'max_spend_usd', 'input_usd_per_million', 'output_usd_per_million'] as const
  return numbers.every(key => typeof row[key] === 'number' && Number.isFinite(row[key]))
}

function samePin(left: B5BudgetPin, right: B5BudgetPin): boolean {
  return B5_PIN_KEYS.every(key => left[key] === right[key])
}

/**
 * Startup pin for the B5 budget grant: written once on the first armed start and only ever compared afterwards. A
 * restart with the grant removed (`B5_BUDGET_PIN_WITHOUT_GRANT`) or with any window/cap/price drift
 * (`B5_BUDGET_PIN_MISMATCH`) refuses before the host runs, so removing or raising the grant cannot silently drop the
 * metering while the sealed file path stays usable.
 */
export function checkB5BudgetPin(path: string, grant: B5BudgetGrant | undefined): { ok: true } | { ok: false; code: string } {
  let raw: string | undefined
  try { raw = readFileSync(path, 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { ok: false, code: 'B5_BUDGET_PIN_UNAVAILABLE' }
  }
  if (raw === undefined) {
    if (grant === undefined) return { ok: true }
    try { writeDurable(path, pinOf(grant)) } catch { return { ok: false, code: 'B5_BUDGET_PIN_UNAVAILABLE' } }
    return { ok: true }
  }
  if (grant === undefined) return { ok: false, code: 'B5_BUDGET_PIN_WITHOUT_GRANT' }
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { return { ok: false, code: 'B5_BUDGET_PIN_INVALID' } }
  if (!isB5Pin(parsed)) return { ok: false, code: 'B5_BUDGET_PIN_INVALID' }
  return samePin(parsed, pinOf(grant)) ? { ok: true } : { ok: false, code: 'B5_BUDGET_PIN_MISMATCH' }
}

function b5Totals(entries: readonly BudgetEntry[], grant: B5BudgetGrant): { input: number; output: number; spend: number; requests: number } {
  let input = 0
  let output = 0
  for (const entry of entries) {
    input += entry.settled ? entry.input_tokens : entry.reserved_input
    output += entry.settled ? entry.output_tokens : entry.reserved_output
  }
  return { input, output, spend: b5Spend(input, output, grant), requests: entries.length }
}

/** Reserve-before-request for the B5 grant: exact provider/model, the unique live task, and the grant's own ceilings. */
function reserveB5(path: string, grant: B5BudgetGrant, options: GenerateOptions, nowMs: number,
  allowed: (() => boolean) | undefined): { ok: true; entry: BudgetEntry } | { ok: false; code: string } {
  if (!isValidB5BudgetGrant(grant)) return { ok: false, code: 'B5_MODEL_GRANT_INVALID' }
  // An auxiliary naming call is not part of the B5 task; refusing it keeps a startup title from spending the grant.
  if (options.purpose === 'session-title') return { ok: false, code: 'B5_MODEL_AUXILIARY_DENIED' }
  const started = Date.parse(grant.caseStartedAt)
  if (nowMs < started) return { ok: false, code: 'B5_MODEL_NOT_STARTED' }
  if (nowMs >= Math.min(Date.parse(grant.expiresAt), started + CASE_WINDOW_MS)) return { ok: false, code: 'B5_MODEL_WINDOW_CLOSED' }
  if (allowed?.() !== true) return { ok: false, code: 'B5_MODEL_TASK_NOT_READY' }
  if (options.provider !== grant.provider || options.model !== grant.model) return { ok: false, code: 'B5_MODEL_MODEL_DENIED' }
  let ledger: B5BudgetLedger
  try { ledger = readB5Ledger(path, grant) } catch (error) {
    const mismatch = error instanceof Error && error.message === 'B5_MODEL_LEDGER_MISMATCH'
    return { ok: false, code: mismatch ? 'B5_MODEL_LEDGER_MISMATCH' : 'B5_MODEL_LEDGER_UNAVAILABLE' }
  }
  const entries = ledger.entries
  if (entries.length >= grant.maxGenerationRequests) return { ok: false, code: 'B5_MODEL_REQUESTS_EXHAUSTED' }
  const used = b5Totals(entries, grant)
  if (used.input + RESERVE_INPUT_TOKENS > grant.maxInputTokens) return { ok: false, code: 'B5_MODEL_INPUT_EXHAUSTED' }
  if (used.output + RESERVE_OUTPUT_TOKENS > grant.maxOutputTokens) return { ok: false, code: 'B5_MODEL_OUTPUT_EXHAUSTED' }
  const reserveSpend = (RESERVE_INPUT_TOKENS * grant.inputUsdPerMillion + RESERVE_OUTPUT_TOKENS * grant.outputUsdPerMillion) / 1_000_000
  if (used.spend + reserveSpend > grant.maxSpendUsd) return { ok: false, code: 'B5_MODEL_SPEND_EXHAUSTED' }
  const entry: BudgetEntry = {
    id: randomUUID(), scenario: 'B5', at: new Date(nowMs).toISOString(), provider: options.provider, model: options.model,
    ...(options.purpose === undefined ? {} : { purpose: options.purpose }),
    reserved_input: RESERVE_INPUT_TOKENS, reserved_output: RESERVE_OUTPUT_TOKENS,
    input_tokens: RESERVE_INPUT_TOKENS, output_tokens: RESERVE_OUTPUT_TOKENS, settled: false, outcome: 'ok',
  }
  ledger.entries.push(entry)
  try { writeDurable(path, ledger) } catch { return { ok: false, code: 'B5_MODEL_LEDGER_UNAVAILABLE' } }
  return { ok: true, entry }
}

/** Verdict for evidence: the durable ledger rows and their charged totals. */
export function round2ModelBudgetSnapshot(path: string, grant?: Round2TextGrant): { entries: BudgetEntry[]; totals: ReturnType<typeof totals> } | undefined {
  try {
    const ledger = JSON.parse(readFileSync(path, 'utf8')) as BudgetLedger
    const limits = ledger.limits ?? (grant?.limits ?? PAIR_LIMITS)
    return { entries: ledger.entries, totals: totals(ledger.entries, {
      input: limits.inputUsdPerMillion / 1_000_000, output: limits.outputUsdPerMillion / 1_000_000,
    }) }
  } catch { return undefined }
}

/** Evidence view of the B5 ledger with the grant's own price table. */
export function b5ModelBudgetSnapshot(path: string, grant: B5BudgetGrant):
  { entries: BudgetEntry[]; totals: { input: number; output: number; spend: number; requests: number } } | undefined {
  try {
    const ledger = JSON.parse(readFileSync(path, 'utf8')) as B5BudgetLedger
    return { entries: ledger.entries, totals: b5Totals(ledger.entries, grant) }
  } catch { return undefined }
}

export function installRound2ModelBudget(ctx: Context, grant: BudgetGrant, ledgerPath: string,
  b5Allowed?: () => boolean): void {
  ctx.effect(() => ctx.on('llm/stream', (options, next) => budgetedStream(options, next, ledgerPath, grant, b5Allowed), { prepend: true }))
}

async function* budgetedStream(options: GenerateOptions, next: () => AsyncIterable<StreamChunk>,
  ledgerPath: string, grant: BudgetGrant, b5Allowed?: () => boolean): AsyncIterable<StreamChunk> {
  const reservation = grant.scenario === 'B5'
    ? reserveB5(ledgerPath, grant, options, Date.now(), b5Allowed)
    : reserve(ledgerPath, grant as Round2TextGrant, options, Date.now())
  if (!reservation.ok) {
    throw new LlmError(`round-2 model budget refused: ${reservation.code}`, reservation.code)
  }
  let usage: TokenUsage | undefined
  let outcome: BudgetEntry['outcome'] = 'ok'
  try {
    for await (const chunk of next()) {
      if (chunk.type === 'usage') usage = chunk.usage
      if (chunk.type === 'finish' && chunk.reason.kind === 'error') outcome = 'error'
      yield chunk
    }
    if (usage === undefined) outcome = 'error'
  } catch (error) {
    outcome = 'error'
    throw error
  } finally {
    settle(ledgerPath, reservation.entry.id, usage, outcome)
  }
}

/** Test and evidence hooks: the runtime path uses the installed listener, these expose the same ledger operations. */
export { reserve as reserveRound2ModelCall, settle as settleRound2ModelCall }
export { reserveB5 as reserveB5ModelCall }
export function settleB5ModelCall(path: string, id: string, usage: TokenUsage | undefined, outcome: BudgetEntry['outcome']): void {
  settle(path, id, usage, outcome)
}
