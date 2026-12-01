/** Synthetic tests for the B6-only pre-provider model budget. No Runtime, provider, network, or credential is used. */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { GenerateOptions, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import {
  B6_MODEL_LIMITS,
  budgetedB6Stream,
  createB6ModelBudget,
  type B6ModelGrant,
  type B6ModelLimits,
} from '../src/app/myfish-b6-model-budget.ts'

const APPROVED_AUTH = '.verification/r4-r5/approved-ov-b6-20261130/preflight.md#L3'
const CASE_START = '2026-11-30T19:10:00+08:00'
const EXPIRES = '2026-12-01T18:00:00+08:00'
const NOW = Date.parse('2026-11-30T19:20:00+08:00')
const SESSION = 'session-b6'
const dirs: string[] = []

afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function grantOf(overrides: Partial<B6ModelGrant> = {}): B6ModelGrant {
  return {
    runId: 'r4r5-20261130T191000Z-a1b2c3d4',
    authorizationRef: APPROVED_AUTH,
    caseStartedAt: CASE_START,
    expiresAt: EXPIRES,
    ...overrides,
  }
}

function budgetOf(options: { grant?: B6ModelGrant; now?: () => number; limits?: B6ModelLimits } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'b6-model-budget-'))
  dirs.push(dir)
  const path = join(dir, 'b6-model-budget.json')
  const budget = createB6ModelBudget(path, options.grant ?? grantOf(), options.now ?? (() => NOW), options.limits)
  budget.registerSession(SESSION)
  return { budget, path }
}

function optionsOf(overrides: Record<string, unknown> = {}): GenerateOptions {
  return {
    provider: 'pinaic',
    model: 'gpt-6-luna',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'MF-B6 synthetic fixture' }] }],
    maxTokens: 800,
    sessionId: SESSION,
    ...overrides,
  } as unknown as GenerateOptions
}

function largeOptions(bytes: number): GenerateOptions {
  return optionsOf({
    messages: [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(bytes) }] }],
  } as unknown as Record<string, unknown>)
}

function usage(inputTokens = 1, outputTokens = 1): TokenUsage {
  return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens }
}

async function drain(iterable: AsyncIterable<StreamChunk>): Promise<void> {
  for await (const chunk of iterable) { void chunk }
}

function expectReserved(budget: ReturnType<typeof budgetOf>['budget'], options = optionsOf()): string {
  const reserved = budget.reserve(options, NOW)
  if (!reserved.ok) throw new Error(`expected reservation, got ${reserved.code}`)
  return reserved.id
}

describe('B6 model budget', () => {
  it('rejects the fifth request without invoking the provider stream', async () => {
    const { budget } = budgetOf()
    for (let index = 0; index < 4; index += 1) {
      const id = expectReserved(budget)
      budget.settle(id, usage(), 'ok')
    }
    let nextCalls = 0
    const stream = budgetedB6Stream(budget, optionsOf(), async function* () {
      nextCalls += 1
      yield { type: 'finish', reason: { kind: 'stop' } } as unknown as StreamChunk
    })
    await expect(drain(stream)).rejects.toThrow(/B6_MODEL_REQUESTS_EXHAUSTED/u)
    expect(nextCalls).toBe(0)
    expect(budget.snapshot().totals.requests).toBe(4)
  })

  it('rejects a single request whose conservative input upper bound exceeds 16,000', () => {
    const { budget } = budgetOf()
    expect(budget.reserve(largeOptions(60_000), NOW)).toEqual({ ok: false, code: 'B6_MODEL_REQUEST_INPUT_EXCEEDED' })
  })

  it('rejects cumulative input over 16,000', () => {
    const { budget } = budgetOf()
    const large = largeOptions(30_000)
    const first = budget.reserve(large, NOW)
    if (!first.ok) throw new Error(first.code)
    budget.settle(first.id, usage(10_500, 1), 'ok')
    expect(budget.reserve(large, NOW)).toEqual({ ok: false, code: 'B6_MODEL_INPUT_EXHAUSTED' })
  })

  it('rejects cumulative output over 1,600', () => {
    const { budget } = budgetOf()
    for (let index = 0; index < 2; index += 1) {
      const id = expectReserved(budget)
      budget.settle(id, usage(1, 800), 'ok')
    }
    expect(budget.reserve(optionsOf(), NOW)).toEqual({ ok: false, code: 'B6_MODEL_OUTPUT_EXHAUSTED' })
  })

  it('rejects spend over the configured USD ceiling', () => {
    const limits: B6ModelLimits = { ...B6_MODEL_LIMITS, maxInputTokens: 100_000 }
    const { budget } = budgetOf({ limits })
    const large = largeOptions(30_000)
    for (let index = 0; index < 2; index += 1) {
      const reserved = budget.reserve(large, NOW)
      if (!reserved.ok) throw new Error(reserved.code)
      budget.settle(reserved.id, usage(10_500, 1), 'ok')
    }
    expect(budget.reserve(large, NOW)).toEqual({ ok: false, code: 'B6_MODEL_SPEND_EXHAUSTED' })
  })

  it('rejects non-800 maxTokens, auxiliary purposes, foreign sessions and wrong routes before any provider call', () => {
    const { budget } = budgetOf()
    expect(budget.reserve(optionsOf({ maxTokens: 799 }), NOW)).toEqual({ ok: false, code: 'B6_MODEL_OUTPUT_BOUND_UNKNOWN' })
    expect(budget.reserve(optionsOf({ purpose: 'session-title' }), NOW)).toEqual({ ok: false, code: 'B6_MODEL_AUXILIARY_DENIED' })
    expect(budget.reserve(optionsOf({ sessionId: 'another-session' }), NOW)).toEqual({ ok: false, code: 'B6_MODEL_FOREIGN_SESSION' })
    expect(budget.reserve(optionsOf({ provider: 'other' }), NOW)).toEqual({ ok: false, code: 'B6_MODEL_ROUTE_DENIED' })
    expect(budget.snapshot().totals.requests).toBe(0)
  })

  it('rejects requests before the case starts and after the case window', () => {
    const before = budgetOf({ now: () => Date.parse('2026-11-30T19:05:00+08:00') }).budget
    expect(before.reserve(optionsOf(), undefined)).toEqual({ ok: false, code: 'B6_MODEL_NOT_STARTED' })

    const closedGrant = grantOf({ expiresAt: '2026-11-30T19:15:00+08:00' })
    const closed = budgetOf({ grant: closedGrant, now: () => Date.parse('2026-11-30T19:20:00+08:00') }).budget
    expect(closed.reserve(optionsOf(), undefined)).toEqual({ ok: false, code: 'B6_MODEL_WINDOW_CLOSED' })
  })

  it('locks the case on an unknown result, never retries, and refuses later reservations', async () => {
    const { budget } = budgetOf()
    let nextCalls = 0
    const stream = budgetedB6Stream(budget, optionsOf(), async function* () {
      nextCalls += 1
      yield { type: 'finish', reason: { kind: 'error' } } as unknown as StreamChunk
    })
    await drain(stream)
    expect(nextCalls).toBe(1)
    expect(budget.locked()).toBe(true)
    expect(budget.snapshot().locked_reason).toBe('B6_MODEL_UNKNOWN_OUTCOME')
    expect(budget.reserve(optionsOf(), NOW)).toEqual({ ok: false, code: 'B6_MODEL_CASE_LOCKED' })

    let retryCalls = 0
    const retry = budgetedB6Stream(budget, optionsOf(), async function* () {
      retryCalls += 1
      yield { type: 'finish', reason: { kind: 'stop' } } as unknown as StreamChunk
    })
    await expect(drain(retry)).rejects.toThrow(/B6_MODEL_CASE_LOCKED/u)
    expect(retryCalls).toBe(0)
  })

  it('locks when actual usage breaches the reserved token bound', () => {
    const { budget } = budgetOf()
    const id = expectReserved(budget)
    budget.settle(id, usage(1_000_000, 1), 'ok')
    expect(budget.locked()).toBe(true)
    expect(budget.snapshot().locked_reason).toBe('B6_MODEL_TOKEN_BOUND_BREACHED')
    expect(budget.reserve(optionsOf(), NOW)).toEqual({ ok: false, code: 'B6_MODEL_CASE_LOCKED' })
  })

  it('rejects a restarted ledger whose header drifted, and refuses a missing/corrupt ledger', () => {
    const { budget, path } = budgetOf()
    expect(budget.locked()).toBe(false)
    expect(() => createB6ModelBudget(path, grantOf({ runId: 'r4r5-20261130T191000Z-deadbeef' }))).toThrow(/B6_MODEL_LEDGER_MISMATCH/u)
    expect(() => createB6ModelBudget(path, grantOf())).not.toThrow()

    writeFileSync(path, '{not-json', 'utf8')
    expect(() => createB6ModelBudget(path, grantOf())).toThrow(/B6_MODEL_LEDGER_UNAVAILABLE/u)
  })
})
