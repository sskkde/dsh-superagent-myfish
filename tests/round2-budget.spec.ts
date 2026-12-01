/**
 * Round-2 B4/B6 run grants: the one-shot text reservation wired through the ONE Outbox, and the pre-provider model
 * budget ledger. These are run-only guards (default off), so the tests drive their exact refusal and settlement paths
 * with a disposable store and ledger.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Effects, Outbox, Store } from '../src/index.ts'
import { createRound2TextReservation, type Round2GrantLimits, type Round2TextGrant } from '../src/app/myfish-round2-text-budget.ts'
import { reserveRound2ModelCall, round2ModelBudgetSnapshot, settleRound2ModelCall } from '../src/app/myfish-round2-model-budget.ts'
import { createMyFishFileGate, hasB5FileSupplementMarker } from '../src/app/myfish-file-gate.ts'
import type { OutboundMessage, Trigger } from '../src/core/index.ts'
import type { Commands } from '../src/infra/commands.ts'

const OWNER = '10001'
const CASE_START = '2026-11-29T10:00:00.000Z'
const CASE_START_MS = Date.parse(CASE_START)
const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function dirOf(): string {
  const dir = mkdtempSync(join(tmpdir(), 'round2-budget-'))
  dirs.push(dir)
  return dir
}

function triggerOf(id: string, text: string, at = '2026-11-29T10:01:00.000Z'): Trigger {
  return {
    id, source: 'qq', threads: [{ source: 'qq', id: OWNER }], actor: { source: 'qq', id: OWNER }, human: true,
    addressed: 'direct', at, text,
    channel: { source: 'qq', thread: OWNER, address: { conversation_id: OWNER, kind: 'private' } }, meta: {},
  }
}

function receiptOf(id: string, text = 'reply'): OutboundMessage {
  return {
    id, kind: 'reply', text,
    channel: { source: 'qq', thread: OWNER, address: { kind: 'private', conversation_id: OWNER } },
    roleSession: { role: 'dialogue', logicalSessionId: `dialogue:private:${OWNER}`, purpose: 'chat', generation: 1,
      audience: 'private', agentSessionId: 'agent-round2' },
  }
}

function grantOf(scenario: 'B4' | 'B6', caseStartedAt = CASE_START): Round2TextGrant {
  return { runId: 'r4r5-20261129T090500Z-7c2d94b1', scenario, ownerId: OWNER, caseStartedAt }
}

/** The B4 action card's concrete numbers, bound through the grant instead of the legacy pair envelope. */
const B4_LIMITS: Round2GrantLimits = {
  maxRequests: 12, maxInputTokens: 24_000, maxOutputTokens: 4_000, maxSpendUsd: 0.005,
  inputUsdPerMillion: 0.1, outputUsdPerMillion: 0.5,
}

function boundGrantOf(limits: Round2GrantLimits = B4_LIMITS, scenario: 'B4' | 'B6' = 'B4'): Round2TextGrant {
  return { ...grantOf(scenario), limits }
}

function outboxRig(reserve: (receipt: OutboundMessage) => { ok: true } | { ok: false; code: string }) {
  const store = new Store(join(dirOf(), 'orchestrator.sqlite'), () => {})
  const effects = new Effects(store, { claim: () => ({ set() { }, release() { }, get: () => ({ state: 'ready' as const, detail: '' }) }) }, () => Date.now())
  const sends: OutboundMessage[] = []
  const sources = {
    instance: () => ({ id: 'qq', kind: 'qq', enabled: true, config: {} }),
    channelAllowed: () => true,
    durable: () => true,
    artifactCapability: () => undefined,
    send: async (message: OutboundMessage): Promise<{ status: 'sent' }> => { sends.push(message); return { status: 'sent' } },
  }
  const outbox = new Outbox({
    store, effects, sources: sources as never, commands: {} as Commands, paused: () => false,
    validateDialogueDelivery: () => true, reserveTextAttempt: reserve,
  })
  effects.start()
  return { store, effects, outbox, sends }
}

describe('round-2 text reservation', () => {
  it('reserves one attempt per receipt and refuses a duplicate or an unlisted scenario', () => {
    const store = new Store(join(dirOf(), 'orchestrator.sqlite'), () => {})
    store.triggers.save(triggerOf('trigger-b4', '今天天气挺舒服的。'))
    const reserve = createRound2TextReservation(store, grantOf('B4'), () => OWNER, () => CASE_START_MS + 120_000)
    expect(reserve(receiptOf('dialogue:trigger-b4'))).toEqual({ ok: true })
    expect(reserve(receiptOf('dialogue:trigger-b4'))).toEqual({ ok: false, code: 'ROUND2_TEXT_QUOTA_DENIED' })
    store.triggers.save(triggerOf('trigger-other', '你好'))
    expect(reserve(receiptOf('dialogue:trigger-other'))).toEqual({ ok: false, code: 'ROUND2_TEXT_SCENARIO_DENIED' })
    store.close()
  })

  it('drops the receipt at the external-submit boundary when the budget refuses', async () => {
    const { store, outbox, sends } = outboxRig(() => ({ ok: false, code: 'ROUND2_TEXT_QUOTA_DENIED' }))
    outbox.send(receiptOf('dialogue:trigger-denied'))
    await outbox.sent()
    expect(sends).toHaveLength(0)
    expect(store.deliveries.get('dialogue:trigger-denied')).toMatchObject({ state: 'failed', attempts: 1, may_have_submitted: false })
    expect(store.deliveries.get('dialogue:trigger-denied')!.attempts_detail!.at(-1)).toMatchObject({
      outcome: 'not_submitted', reason_code: 'ROUND2_TEXT_QUOTA_DENIED',
    })
    expect(store.receipts.get('dialogue:trigger-denied')?.status).toBe('dropped')
    store.close()
  })

  it('sends exactly once when the reservation succeeds', async () => {
    const { store, outbox, sends } = outboxRig(() => ({ ok: true }))
    outbox.send(receiptOf('dialogue:trigger-allowed'))
    await outbox.sent()
    expect(sends).toHaveLength(1)
    expect(store.deliveries.get('dialogue:trigger-allowed')).toMatchObject({ state: 'sent', may_have_submitted: true })
    store.close()
  })
})

describe('round-2 model budget ledger', () => {
  const options = { provider: 'pinaic', model: 'gpt-6-luna', messages: [] }
  const usage = { inputTokens: 100, outputTokens: 10 }

  it('caps one scenario at twelve reserved requests and shares a twenty-four request pair budget', () => {
    const ledger = join(dirOf(), 'round2-model-budget.json')
    for (let index = 0; index < 12; index += 1) {
      const reserved = reserveRound2ModelCall(ledger, grantOf('B4'), options, CASE_START_MS + 1000 + index)
      expect(reserved.ok).toBe(true)
      if (reserved.ok) settleRound2ModelCall(ledger, reserved.entry.id, usage, 'ok')
    }
    expect(reserveRound2ModelCall(ledger, grantOf('B4'), options, CASE_START_MS + 2000)).toEqual({
      ok: false, code: 'ROUND2_MODEL_SCENARIO_REQUESTS_EXHAUSTED',
    })
    for (let index = 0; index < 12; index += 1) {
      const reserved = reserveRound2ModelCall(ledger, grantOf('B6'), options, CASE_START_MS + 3000 + index)
      expect(reserved.ok).toBe(true)
      if (reserved.ok) settleRound2ModelCall(ledger, reserved.entry.id, usage, 'ok')
    }
    expect(reserveRound2ModelCall(ledger, grantOf('B6'), options, CASE_START_MS + 4000)).toEqual({
      ok: false, code: 'ROUND2_MODEL_REQUESTS_EXHAUSTED',
    })
    expect(round2ModelBudgetSnapshot(ledger)?.totals).toMatchObject({ requests: 24, input: 2400, output: 240 })
  })

  it('refuses an auxiliary call before writing a ledger entry', () => {
    const ledger = join(dirOf(), 'round2-model-budget.json')
    const before = round2ModelBudgetSnapshot(ledger)?.totals.requests ?? 0
    expect(reserveRound2ModelCall(ledger, grantOf('B4'), { ...options, purpose: 'session-title' as const }, CASE_START_MS + 1000))
      .toEqual({ ok: false, code: 'ROUND2_MODEL_AUXILIARY_DENIED' })
    expect(round2ModelBudgetSnapshot(ledger)?.totals.requests ?? 0).toBe(before)
  })

  it('refuses before a call that could exceed the token ceilings', () => {
    const ledger = join(dirOf(), 'round2-model-budget.json')
    for (let index = 0; index < 6; index += 1) {
      const reserved = reserveRound2ModelCall(ledger, grantOf('B4'), options, CASE_START_MS + 1000 + index)
      expect(reserved.ok).toBe(true)
      // Settle at the worst-case reservation so the next call cannot fit the shared input ceiling.
      if (reserved.ok) settleRound2ModelCall(ledger, reserved.entry.id, { inputTokens: 8000, outputTokens: 800 }, 'ok')
    }
    expect(reserveRound2ModelCall(ledger, grantOf('B4'), options, CASE_START_MS + 2000)).toEqual({
      ok: false, code: 'ROUND2_MODEL_INPUT_EXHAUSTED',
    })
  })
})

describe('round-2 B5 file supplement', () => {
  const channel = { source: 'qq', thread: OWNER, address: { kind: 'private', conversation_id: OWNER } } as const
  const artifact = {
    manifestId: 'manifest-1', manifestRevision: 1, packageArtifactId: 'package-1', bytes: 10,
    packageSha256: 'a'.repeat(64), filename: 'task-round2-r1.md', deliveryKey: 'b'.repeat(32),
    noticeKind: 'terminal' as const,
  }

  it('is off by default and leaves the ordinary four-slot mode untouched', () => {
    const store = new Store(join(dirOf(), 'orchestrator.sqlite'), () => {})
    createMyFishFileGate(store, { ownerId: () => OWNER })
    expect(hasB5FileSupplementMarker(store)).toBe(false)
    store.close()
  })

  it('fails closed when the run-only file mode is required without a bound supplement', () => {
    const store = new Store(join(dirOf(), 'orchestrator.sqlite'), () => {})
    const gate = createMyFishFileGate(store, { ownerId: () => OWNER, requireSupplement: true })
    expect(hasB5FileSupplementMarker(store)).toBe(true)
    expect(gate.verifyIntent('b'.repeat(32), { channel, artifact })).toEqual({
      ok: false, code: 'FILE_SUPPLEMENT_NOT_BOUND',
    })
    store.close()
  })
})

describe('B4 bound grant limits', () => {
  const options = { provider: 'pinaic', model: 'gpt-6-luna', messages: [] }
  const usage = { inputTokens: 100, outputTokens: 10 }

  it('pins the card numbers in the ledger and stops at the bound input ceiling instead of the pair envelope', () => {
    const ledger = join(dirOf(), 'b4-model-budget.json')
    const grant = boundGrantOf()
    // Unsettled reservations keep their worst-case 8,000 input charge, so three of them fill the bound 24,000.
    for (let index = 0; index < 3; index += 1) {
      expect(reserveRound2ModelCall(ledger, grant, options, CASE_START_MS + 1000 + index).ok).toBe(true)
    }
    expect(reserveRound2ModelCall(ledger, grant, options, CASE_START_MS + 2000)).toEqual({
      ok: false, code: 'ROUND2_MODEL_INPUT_EXHAUSTED',
    })
    expect(round2ModelBudgetSnapshot(ledger, grant)?.totals).toMatchObject({ requests: 3, input: 24_000 })
  })

  it('refuses a restart whose grant binds different numbers rather than adopting the new allowance', () => {
    const ledger = join(dirOf(), 'b4-model-budget.json')
    const first = reserveRound2ModelCall(ledger, boundGrantOf(), options, CASE_START_MS + 1000)
    expect(first.ok).toBe(true)
    if (first.ok) settleRound2ModelCall(ledger, first.entry.id, usage, 'ok')
    const widened = boundGrantOf({ ...B4_LIMITS, maxInputTokens: 16_000 })
    expect(reserveRound2ModelCall(ledger, widened, options, CASE_START_MS + 2000)).toEqual({
      ok: false, code: 'ROUND2_MODEL_LEDGER_MISMATCH',
    })
  })

  it('refuses a grant whose numbers exceed the authorized ceiling', () => {
    const ledger = join(dirOf(), 'b4-model-budget.json')
    const over = boundGrantOf({ ...B4_LIMITS, maxSpendUsd: 0.05 })
    expect(reserveRound2ModelCall(ledger, over, options, CASE_START_MS + 1000)).toEqual({
      ok: false, code: 'ROUND2_MODEL_GRANT_INVALID',
    })
  })
})
