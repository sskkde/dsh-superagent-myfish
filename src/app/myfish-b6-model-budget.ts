/**
 * B6 run-only model budget. The guard sits on the RC2 `llm/stream` waterfall, reserves one request before `next()`,
 * settles the provider-reported usage afterwards, and locks the case on any unknown outcome. The ledger is durable and
 * bound to the approved B6 case window/provider/model/caps/prices, so a restart cannot refill or drift the allowance.
 */
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { LlmError, type GenerateOptions, type StreamChunk, type TokenUsage } from '@deepseek-ai/dsh-llm'
import type { B6ActionGrant } from './myfish-b6-action-budget.ts'

export const B6_MODEL_PROVIDER = 'pinaic'
export const B6_MODEL_NAME = 'gpt-6-luna'
export const B6_MODEL_MAX_REQUESTS = 4
export const B6_MODEL_MAX_INPUT_TOKENS = 16_000
export const B6_MODEL_MAX_OUTPUT_TOKENS = 1_600
export const B6_MODEL_MAX_SPEND_USD = 0.003
export const B6_MODEL_INPUT_USD_PER_MILLION = 0.1
export const B6_MODEL_OUTPUT_USD_PER_MILLION = 0.5
export const B6_MODEL_RESERVE_OUTPUT_TOKENS = 800
export const B6_MODEL_INPUT_OVERHEAD_TOKENS = 1_024
export const B6_MODEL_CASE_WINDOW_MS = 60 * 60 * 1000

export interface B6ModelLimits {
  readonly maxRequests: number
  readonly maxInputTokens: number
  readonly maxOutputTokens: number
  readonly maxSpendUsd: number
  readonly inputUsdPerMillion: number
  readonly outputUsdPerMillion: number
  readonly reserveOutputTokens: number
  readonly inputOverheadTokens: number
  readonly caseWindowMs: number
}

export const B6_MODEL_LIMITS: B6ModelLimits = Object.freeze({
  maxRequests: B6_MODEL_MAX_REQUESTS,
  maxInputTokens: B6_MODEL_MAX_INPUT_TOKENS,
  maxOutputTokens: B6_MODEL_MAX_OUTPUT_TOKENS,
  maxSpendUsd: B6_MODEL_MAX_SPEND_USD,
  inputUsdPerMillion: B6_MODEL_INPUT_USD_PER_MILLION,
  outputUsdPerMillion: B6_MODEL_OUTPUT_USD_PER_MILLION,
  reserveOutputTokens: B6_MODEL_RESERVE_OUTPUT_TOKENS,
  inputOverheadTokens: B6_MODEL_INPUT_OVERHEAD_TOKENS,
  caseWindowMs: B6_MODEL_CASE_WINDOW_MS,
})

export type B6ModelGrant = Pick<B6ActionGrant, 'runId' | 'authorizationRef' | 'caseStartedAt' | 'expiresAt'>

export interface B6ModelEntry {
  id: string
  seq: number
  session_id: string
  at: string
  provider: string
  model: string
  request_sha256: string
  request_bytes: number
  estimated_input_tokens: number
  reserved_input: number
  reserved_output: number
  input_tokens: number
  output_tokens: number
  settled: boolean
  outcome: 'pending' | 'ok' | 'error' | 'aborted'
}

export interface B6ModelLedger {
  schema_version: 1
  kind: 'b6-model-budget'
  state: 'open' | 'locked'
  locked_reason?: string
  locked_at?: string
  run_id: string
  authorization_ref: string
  case_started_at: string
  expires_at: string
  case_deadline_at: string
  provider: string
  model: string
  max_requests: number
  max_input_tokens: number
  max_output_tokens: number
  max_spend_usd: number
  input_usd_per_million: number
  output_usd_per_million: number
  reserve_output_tokens: number
  input_overhead_tokens: number
  case_window_ms: number
  entries: B6ModelEntry[]
}

export interface B6ModelTotals {
  requests: number
  input_tokens: number
  output_tokens: number
  spend_usd: number
}

export interface B6ModelSnapshot {
  state: 'open' | 'locked'
  locked_reason?: string
  entries: readonly B6ModelEntry[]
  totals: B6ModelTotals
}

export type B6ModelReserve =
  | { ok: true; id: string; reserved_input: number; reserved_output: number }
  | { ok: false; code: string }

export interface B6ModelBudget {
  readonly ledgerPath: string
  reserve(options: GenerateOptions, nowMs?: number): B6ModelReserve
  settle(id: string, usage: TokenUsage | undefined, outcome: 'ok' | 'error' | 'aborted'): void
  snapshot(): B6ModelSnapshot
  registerSession(sessionId: string): void
  locked(): boolean
}

/**
 * Refusal raised from the `llm/stream` gate. Every code it carries is a stop condition for this case: the listener
 * throws before `next()`, so a refused request never reaches the provider and never spends budget.
 */
export class B6ModelBudgetError extends Error {
  constructor(readonly code: string) {
    super(code)
    this.name = 'B6ModelBudgetError'
  }
}

const RUN_ID_RE = /^r4r5-\d{8}T\d{6}Z-[0-9a-f]{8}$/u
const RFC3339_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u
const AUTHORIZATION_REF = '.verification/r4-r5/approved-ov-b6-20261130/preflight.md#L3'
const APPROVED_AT = Date.parse('2026-11-30T19:02:20+08:00')
const ACTION_EXPIRES_AT = Date.parse('2026-12-01T18:00:00+08:00')

function fail(code: string): never {
  throw new B6ModelBudgetError(code)
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const entries = Object.keys(value as Record<string, unknown>).sort()
      .map(key => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`)
    return `{${entries.join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function validGrant(grant: B6ModelGrant): boolean {
  if (typeof grant !== 'object' || grant === null) return false
  const started = Date.parse(grant.caseStartedAt)
  const expires = Date.parse(grant.expiresAt)
  return RUN_ID_RE.test(grant.runId)
    && grant.authorizationRef === AUTHORIZATION_REF
    && RFC3339_RE.test(grant.caseStartedAt) && Number.isFinite(started) && started >= APPROVED_AT
    && RFC3339_RE.test(grant.expiresAt) && Number.isFinite(expires) && expires > started && expires <= ACTION_EXPIRES_AT
}

function deadlineOf(grant: B6ModelGrant, limits: B6ModelLimits): number {
  return Math.min(Date.parse(grant.expiresAt), Date.parse(grant.caseStartedAt) + limits.caseWindowMs)
}

function expectedHeader(grant: B6ModelGrant, limits: B6ModelLimits): Omit<B6ModelLedger, 'entries' | 'state' | 'locked_reason' | 'locked_at'> {
  return {
    schema_version: 1,
    kind: 'b6-model-budget',
    run_id: grant.runId,
    authorization_ref: grant.authorizationRef,
    case_started_at: new Date(Date.parse(grant.caseStartedAt)).toISOString(),
    expires_at: new Date(Date.parse(grant.expiresAt)).toISOString(),
    case_deadline_at: new Date(deadlineOf(grant, limits)).toISOString(),
    provider: B6_MODEL_PROVIDER,
    model: B6_MODEL_NAME,
    max_requests: limits.maxRequests,
    max_input_tokens: limits.maxInputTokens,
    max_output_tokens: limits.maxOutputTokens,
    max_spend_usd: limits.maxSpendUsd,
    input_usd_per_million: limits.inputUsdPerMillion,
    output_usd_per_million: limits.outputUsdPerMillion,
    reserve_output_tokens: limits.reserveOutputTokens,
    input_overhead_tokens: limits.inputOverheadTokens,
    case_window_ms: limits.caseWindowMs,
  }
}

function headerMatches(ledger: B6ModelLedger, expected: ReturnType<typeof expectedHeader>): boolean {
  return Object.entries(expected).every(([key, value]) => (ledger as unknown as Record<string, unknown>)[key] === value)
}

function assertLedgerPath(path: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat?.isSymbolicLink() || (stat !== undefined && !stat.isFile())) fail('B6_MODEL_LEDGER_UNAVAILABLE')
}

function readLedger(path: string, grant: B6ModelGrant, limits: B6ModelLimits, createIfMissing = false): B6ModelLedger {
  assertLedgerPath(path)
  let raw: string
  try { raw = readFileSync(path, 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && createIfMissing) {
      const created: B6ModelLedger = { ...expectedHeader(grant, limits), state: 'open', entries: [] }
      writeLedger(path, created)
      return created
    }
    fail('B6_MODEL_LEDGER_UNAVAILABLE')
  }
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { fail('B6_MODEL_LEDGER_UNAVAILABLE') }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) fail('B6_MODEL_LEDGER_UNAVAILABLE')
  const ledger = parsed as Partial<B6ModelLedger>
  if (ledger.schema_version !== 1 || ledger.kind !== 'b6-model-budget' || !Array.isArray(ledger.entries)
    || (ledger.state !== 'open' && ledger.state !== 'locked')) fail('B6_MODEL_LEDGER_UNAVAILABLE')
  if (!headerMatches(ledger as B6ModelLedger, expectedHeader(grant, limits))) fail('B6_MODEL_LEDGER_MISMATCH')
  return ledger as B6ModelLedger
}

function writeLedger(path: string, ledger: B6ModelLedger): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`
  let fd: number | undefined
  try {
    fd = openSync(temporary, 'wx', 0o600)
    writeFileSync(fd, `${stableJson(ledger)}\n`, 'utf8')
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(temporary, path)
  } catch {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* keep the original failure */ }
    }
    try { unlinkSync(temporary) } catch { /* temporary may not exist */ }
    fail('B6_MODEL_LEDGER_UNAVAILABLE')
  }
}

function billedInput(usage: TokenUsage | undefined): number {
  if (usage === undefined) return 0
  return usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
}

function billedOutput(usage: TokenUsage | undefined): number {
  if (usage === undefined) return 0
  return usage.outputTokens + (usage.reasoningTokens ?? 0)
}

function spendUsd(input: number, output: number, limits: B6ModelLimits): number {
  return (input * limits.inputUsdPerMillion + output * limits.outputUsdPerMillion) / 1_000_000
}

function totals(entries: readonly B6ModelEntry[], limits: B6ModelLimits): B6ModelTotals {
  let input = 0
  let output = 0
  for (const entry of entries) {
    input += entry.settled ? entry.input_tokens : entry.reserved_input
    output += entry.settled ? entry.output_tokens : entry.reserved_output
  }
  return { requests: entries.length, input_tokens: input, output_tokens: output, spend_usd: spendUsd(input, output, limits) }
}

const CJK = /[\u2E80-\u303F\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/gu

/**
 * Conservative token estimate for one outbound request.
 *
 * Tokens cannot be counted exactly without the provider tokenizer, so the guard keeps a proven
 * upper bound: every CJK/full-width code point costs one token (CJK text is roughly one token
 * per character), and every three remaining characters cost one token (ASCII holds at least
 * three characters per token for the models in use). The JSON envelope is counted the same way.
 */
function estimateTokens(text: string): number {
  const cjk = text.match(CJK)?.length ?? 0
  return cjk + Math.ceil((text.length - cjk) / 3)
}

function modelRequestMeasure(options: GenerateOptions): { bytes: number, tokens: number } {
  const request = stableJson({
    provider: options.provider,
    model: options.model,
    ...(options.messages === undefined ? {} : { messages: options.messages }),
    ...(options.system === undefined ? {} : { system: options.system }),
    ...(options.tools === undefined ? {} : { tools: options.tools }),
    ...(options.toolHistory === undefined ? {} : { toolHistory: options.toolHistory }),
    ...(options.stop === undefined ? {} : { stop: options.stop }),
    ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
  })
  return { bytes: Buffer.byteLength(request, 'utf8'), tokens: estimateTokens(request) }
}

function lock(ledger: B6ModelLedger, reason: string): void {
  if (ledger.state === 'locked') return
  ledger.state = 'locked'
  ledger.locked_reason = reason
  ledger.locked_at = new Date().toISOString()
}

function grantFromLedger(path: string): B6ModelGrant {
  assertLedgerPath(path)
  let raw: string
  try { raw = readFileSync(path, 'utf8') } catch { fail('B6_MODEL_LEDGER_UNAVAILABLE') }
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { fail('B6_MODEL_LEDGER_UNAVAILABLE') }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) fail('B6_MODEL_LEDGER_UNAVAILABLE')
  const row = parsed as Record<string, unknown>
  if (typeof row.run_id !== 'string' || typeof row.authorization_ref !== 'string'
    || typeof row.case_started_at !== 'string' || typeof row.expires_at !== 'string') fail('B6_MODEL_LEDGER_UNAVAILABLE')
  return { runId: row.run_id, authorizationRef: row.authorization_ref, caseStartedAt: row.case_started_at, expiresAt: row.expires_at }
}

export function createB6ModelBudget(path: string, grantInput?: B6ModelGrant, now: () => number = Date.now,
  limits: B6ModelLimits = B6_MODEL_LIMITS): B6ModelBudget {
  if (typeof path !== 'string' || path === '') fail('B6_MODEL_LEDGER_UNAVAILABLE')
  const grant = grantInput ?? grantFromLedger(path)
  if (!validGrant(grant)) fail('B6_MODEL_LEDGER_MISMATCH')
  let cached = readLedger(path, grant, limits, true)
  if (cached.state === 'open' && cached.entries.some(entry => entry.settled !== true)) {
    lock(cached, 'B6_MODEL_UNRESOLVED_ATTEMPT')
    writeLedger(path, cached)
  }
  const sessions = new Set<string>()
  return {
    ledgerPath: path,
    registerSession(sessionId: string): void {
      if (typeof sessionId !== 'string' || sessionId === '') fail('B6_MODEL_FOREIGN_SESSION')
      sessions.add(sessionId)
    },
    locked(): boolean {
      cached = readLedger(path, grant, limits)
      return cached.state === 'locked'
    },
    snapshot(): B6ModelSnapshot {
      cached = readLedger(path, grant, limits)
      return {
        state: cached.state,
        ...(cached.locked_reason === undefined ? {} : { locked_reason: cached.locked_reason }),
        entries: cached.entries.map(entry => ({ ...entry })),
        totals: totals(cached.entries, limits),
      }
    },
    reserve(options: GenerateOptions, nowMs: number = now()): B6ModelReserve {
      cached = readLedger(path, grant, limits)
      if (cached.state === 'locked') return { ok: false, code: 'B6_MODEL_CASE_LOCKED' }
      if (typeof options.sessionId !== 'string' || !sessions.has(options.sessionId)) {
        return { ok: false, code: 'B6_MODEL_FOREIGN_SESSION' }
      }
      if (options.purpose !== undefined) return { ok: false, code: 'B6_MODEL_AUXILIARY_DENIED' }
      if (options.provider !== B6_MODEL_PROVIDER || options.model !== B6_MODEL_NAME) {
        return { ok: false, code: 'B6_MODEL_ROUTE_DENIED' }
      }
      if (options.maxTokens !== limits.reserveOutputTokens) return { ok: false, code: 'B6_MODEL_OUTPUT_BOUND_UNKNOWN' }
      const started = Date.parse(grant.caseStartedAt)
      if (!Number.isFinite(nowMs) || !Number.isFinite(started) || nowMs < started) return { ok: false, code: 'B6_MODEL_NOT_STARTED' }
      if (nowMs >= deadlineOf(grant, limits)) return { ok: false, code: 'B6_MODEL_WINDOW_CLOSED' }
      const entries = cached.entries
      if (entries.length >= limits.maxRequests) return { ok: false, code: 'B6_MODEL_REQUESTS_EXHAUSTED' }
      const measure = modelRequestMeasure(options)
      const requestBytes = measure.bytes
      const reservedInput = measure.tokens + limits.inputOverheadTokens
      const reservedOutput = limits.reserveOutputTokens
      if (reservedInput > limits.maxInputTokens) return { ok: false, code: 'B6_MODEL_REQUEST_INPUT_EXCEEDED' }
      const used = totals(entries, limits)
      if (used.input_tokens + reservedInput > limits.maxInputTokens) return { ok: false, code: 'B6_MODEL_INPUT_EXHAUSTED' }
      if (used.output_tokens + reservedOutput > limits.maxOutputTokens) return { ok: false, code: 'B6_MODEL_OUTPUT_EXHAUSTED' }
      if (used.spend_usd + spendUsd(reservedInput, reservedOutput, limits) > limits.maxSpendUsd) {
        return { ok: false, code: 'B6_MODEL_SPEND_EXHAUSTED' }
      }
      const entry: B6ModelEntry = {
        id: randomUUID(),
        seq: entries.length + 1,
        session_id: String(options.sessionId),
        at: new Date(nowMs).toISOString(),
        provider: options.provider,
        model: options.model,
        request_sha256: sha256(stableJson({ messages: options.messages, system: options.system, tools: options.tools, toolHistory: options.toolHistory })),
        request_bytes: requestBytes,
        estimated_input_tokens: measure.tokens,
        reserved_input: reservedInput,
        reserved_output: reservedOutput,
        input_tokens: reservedInput,
        output_tokens: reservedOutput,
        settled: false,
        outcome: 'pending',
      }
      cached.entries.push(entry)
      writeLedger(path, cached)
      return { ok: true, id: entry.id, reserved_input: reservedInput, reserved_output: reservedOutput }
    },
    settle(id: string, usage: TokenUsage | undefined, outcome: 'ok' | 'error' | 'aborted'): void {
      cached = readLedger(path, grant, limits)
      const entry = cached.entries.find(item => item.id === id)
      if (entry === undefined || entry.settled) return
      if (outcome !== 'ok' || usage === undefined) {
        entry.outcome = outcome === 'ok' ? 'error' : outcome
        lock(cached, 'B6_MODEL_UNKNOWN_OUTCOME')
        writeLedger(path, cached)
        return
      }
      const input = billedInput(usage)
      const output = billedOutput(usage)
      if (!Number.isSafeInteger(input) || !Number.isSafeInteger(output) || input < 0 || output < 0
        || input > entry.reserved_input || output > entry.reserved_output) {
        entry.outcome = 'error'
        lock(cached, 'B6_MODEL_TOKEN_BOUND_BREACHED')
        writeLedger(path, cached)
        return
      }
      entry.input_tokens = input
      entry.output_tokens = output
      entry.settled = true
      entry.outcome = 'ok'
      writeLedger(path, cached)
    },
  }
}

export function installB6ModelBudget(ctx: Context, ledgerPath: string, controller: B6ModelBudget): void {
  if (controller.ledgerPath !== ledgerPath) throw new Error('B6_MODEL_LEDGER_PATH_MISMATCH')
  ctx.effect(() => ctx.on('llm/stream', (options, next) => budgetedB6Stream(controller, options, next), { prepend: true }))
}

export async function* budgetedB6Stream(controller: B6ModelBudget, options: GenerateOptions,
  next: () => AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk> {
  const reservation = controller.reserve(options)
  if (!reservation.ok) throw new LlmError(`b6 model budget refused: ${reservation.code}`, reservation.code)
  let usage: TokenUsage | undefined
  let outcome: 'ok' | 'error' | 'aborted' = 'ok'
  try {
    for await (const chunk of next()) {
      if (chunk.type === 'usage') usage = chunk.usage
      if (chunk.type === 'finish') {
        const kind = (chunk.reason as { kind?: string }).kind
        if (kind === 'error') outcome = 'error'
        else if (kind === 'aborted') outcome = 'aborted'
      }
      yield chunk
    }
    if (usage === undefined) outcome = 'error'
  } catch (error) {
    outcome = 'error'
    throw error
  } finally {
    controller.settle(reservation.id, usage, outcome)
  }
}
