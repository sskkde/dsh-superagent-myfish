/**
 * Round-2 B5 run grant: the explicit, independent text/model allowance that must accompany the exact sealed-file
 * supplement. Fictional ids, owners, groups, caps and prices only; no real quota, channel or model is touched.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { Store } from '../src/index.ts'
import type { OutboundMessage, Ticket, Trigger } from '../src/core/index.ts'
import { Config, machineOf } from '../src/deployment.ts'
import { B5_FILE_SUPPLEMENT_EXPIRES_AT, B5_FILE_SUPPLEMENT_RUN_ID, createMyFishFileGate, hasB5FileSupplementMarker, type B5FileSupplement } from '../src/app/myfish-file-gate.ts'
import { b5ModelTaskLive, b5TrustedInbound, b5UniqueTask, createRound2TextReservation, type B5BudgetGrant } from '../src/app/myfish-round2-text-budget.ts'
import { b5ModelBudgetSnapshot, checkB5BudgetPin, reserveB5ModelCall, settleB5ModelCall } from '../src/app/myfish-round2-model-budget.ts'

const OWNER = '10001'
const GROUP = '20001'
const RUN = B5_FILE_SUPPLEMENT_RUN_ID
const CASE_START = '2026-11-29T10:00:00.000Z'
const NOW = Date.parse('2026-11-29T10:05:00.000Z')
const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
const dirOf = (): string => { const dir = mkdtempSync(join(tmpdir(), 'b5-budget-')); dirs.push(dir); return dir }

const grantOf = (overrides: Partial<B5BudgetGrant> = {}): B5BudgetGrant => ({
  runId: RUN, authorizationRef: 'synthetic test grant', scenario: 'B5', ownerId: OWNER, groupId: GROUP,
  caseStartedAt: CASE_START, expiresAt: B5_FILE_SUPPLEMENT_EXPIRES_AT,
  provider: 'fake-provider', model: 'fake-model',
  maxTextAttempts: 2, maxGenerationRequests: 2, maxInputTokens: 16_000, maxOutputTokens: 1_600, maxSpendUsd: 0.01,
  inputUsdPerMillion: 0.1, outputUsdPerMillion: 0.5, ...overrides,
})

const fileGrantOf = (overrides: Partial<B5FileSupplement> = {}): B5FileSupplement => ({
  runId: RUN, authorizationRef: 'synthetic sealed file grant', priorAttempts: 4, ownerId: OWNER, groupId: GROUP,
  expiresAt: B5_FILE_SUPPLEMENT_EXPIRES_AT, caseStartedAt: CASE_START,
  ticketId: 'ticket-b5-1', assignmentId: 'assignment-b5-1', ownerEpoch: 1,
  intentId: 'a'.repeat(32), approvalId: 'a'.repeat(32),
  manifestId: 'manifest-b5-1', manifestRevision: 1, manifestDigest: 'b'.repeat(64),
  packageArtifactId: 'package-b5-1', packageSha256: 'c'.repeat(64), bytes: 10,
  filename: 'b5-test.md', deliveryKey: 'a'.repeat(32), ...overrides,
})

const privateChannel = { source: 'qq', thread: OWNER, address: { kind: 'private', conversation_id: OWNER } } as const

const triggerOf = (id = 'qq-group-task-1', at = '2026-11-29T10:01:00.000Z'): Trigger => ({
  id, source: 'qq', threads: [{ source: 'qq', id: GROUP }], actor: { source: 'qq', id: OWNER }, human: true,
  addressed: 'mention', at, text: 'b5 group task',
  channel: { source: 'qq', thread: GROUP, address: { kind: 'group', conversation_id: GROUP } },
  privateChannel: { source: 'qq', thread: OWNER, address: { kind: 'private', conversation_id: OWNER } },
  meta: {},
})

const ticketOf = (id: string, triggerId: string): Ticket => ({
  id, title: 'b5 task', decisionId: `decision-${id}`, channels: [], inputs: [], undelivered: [], assignments: [],
  createdAt: '2026-11-29T10:01:00.000Z', updatedAt: '2026-11-29T10:01:00.000Z',
  origin: { triggerId, triggerIds: [triggerId] },
  mandate: { strength: 'explicit', policyVersion: 'p1', basis: { via: 'addressed', addressed: 'mention' },
    actor: { source: 'qq', id: OWNER }, scope: `qq:private:${OWNER}` },
  taskChannel: privateChannel,
})

function rig(): { store: Store; path: string } {
  const store = new Store(join(dirOf(), 'store.sqlite'), () => {})
  store.triggers.save(triggerOf())
  store.tickets.save(ticketOf('ticket-b5-1', 'qq-group-task-1'))
  return { store, path: join(dirOf(), 'b5-model-budget.json') }
}

const receiptOf = (overrides: Partial<OutboundMessage> = {}): OutboundMessage => ({
  id: 'ack-b5-1', kind: 'acknowledgement', text: 'queued', ticketId: 'ticket-b5-1',
  channel: { source: 'qq', thread: OWNER, address: { kind: 'private', conversation_id: OWNER } },
  ...overrides,
})

const options = { provider: 'fake-provider', model: 'fake-model', messages: [] }

describe('B5 text grant', () => {
  it('reserves owner-private text for the unique group task, once per receipt id', () => {
    const { store } = rig()
    const reserve = createRound2TextReservation(store, grantOf(), () => OWNER, () => NOW)
    expect(reserve(receiptOf())).toEqual({ ok: true })
    expect(reserve(receiptOf())).toEqual({ ok: false, code: 'B5_TEXT_DUPLICATE' })
    expect(reserve(receiptOf({ id: 'reply-b5-1', kind: 'reply' }))).toEqual({ ok: true })
    expect(reserve(receiptOf({ id: 'reply-b5-2' }))).toEqual({ ok: false, code: 'B5_TEXT_QUOTA_DENIED' })
    store.close()
  })

  it('refuses a group target, an artifact receipt, another ticket and another owner', () => {
    const { store } = rig()
    const reserve = createRound2TextReservation(store, grantOf(), () => OWNER, () => NOW)
    expect(reserve(receiptOf({ channel: { source: 'qq', thread: GROUP, address: { kind: 'group', conversation_id: GROUP } } })))
      .toEqual({ ok: false, code: 'B5_TEXT_TARGET_DENIED' })
    expect(reserve(receiptOf({ artifact: { manifestId: 'm', manifestRevision: 1, packageArtifactId: 'p', bytes: 1,
      packageSha256: 'd'.repeat(64), filename: 'x.md', deliveryKey: 'e'.repeat(32), noticeKind: 'terminal' } })))
      .toEqual({ ok: false, code: 'B5_TEXT_NOT_FOR_FILE' })
    expect(reserve(receiptOf({ ticketId: 'ticket-other' }))).toEqual({ ok: false, code: 'B5_TEXT_TASK_BINDING_DENIED' })
    expect(reserve(receiptOf({ id: 'ack-b5-2' }))).toEqual({ ok: true })
    const otherOwner = createRound2TextReservation(store, grantOf(), () => '19999', () => NOW)
    expect(otherOwner(receiptOf({ id: 'ack-b5-3' }))).toEqual({ ok: false, code: 'B5_TEXT_OWNER_DENIED' })
    store.close()
  })

  it('refuses a second matching task and a changed case start instead of opening a second ledger', () => {
    const { store } = rig()
    store.triggers.save(triggerOf('qq-group-task-2', '2026-11-29T10:02:00.000Z'))
    store.tickets.save(ticketOf('ticket-b5-2', 'qq-group-task-2'))
    const ambiguous = createRound2TextReservation(store, grantOf(), () => OWNER, () => NOW)
    expect(b5UniqueTask(store, grantOf())).toBeUndefined()
    expect(ambiguous(receiptOf({ id: 'ack-ambiguous' }))).toEqual({ ok: false, code: 'B5_TEXT_TASK_BINDING_DENIED' })

    const fresh = rig()
    const pinned = createRound2TextReservation(fresh.store, grantOf(), () => OWNER, () => NOW)
    expect(pinned(receiptOf({ id: 'ack-pin-1' }))).toEqual({ ok: true })
    const changed = createRound2TextReservation(fresh.store, grantOf({ caseStartedAt: '2026-11-29T10:01:00.000Z' }), () => OWNER, () => NOW)
    expect(changed(receiptOf({ id: 'ack-pin-2' }))).toEqual({ ok: false, code: 'B5_TEXT_GRANT_CHANGED' })
    fresh.store.close()
    store.close()
  })

  it('refuses a grant above the structural ceiling', () => {
    const { store } = rig()
    const reserve = createRound2TextReservation(store, grantOf({ maxTextAttempts: 9 }), () => OWNER, () => NOW)
    expect(reserve(receiptOf())).toEqual({ ok: false, code: 'B5_TEXT_GRANT_INVALID' })
    store.close()
  })
})

describe('B5 model grant', () => {
  it('reserves against the unique task and exact model within its own ceilings', () => {
    const { path } = rig()
    expect(reserveB5ModelCall(path, grantOf(), options, NOW, () => true).ok).toBe(true)
    expect(reserveB5ModelCall(path, grantOf(), options, NOW, () => true).ok).toBe(true)
    expect(reserveB5ModelCall(path, grantOf(), options, NOW, () => true)).toEqual({ ok: false, code: 'B5_MODEL_REQUESTS_EXHAUSTED' })
  })

  it('refuses no task, a different model and an unknown provider before spending', () => {
    const { path } = rig()
    expect(reserveB5ModelCall(path, grantOf(), options, NOW, () => false)).toEqual({ ok: false, code: 'B5_MODEL_TASK_NOT_READY' })
    expect(reserveB5ModelCall(path, grantOf(), { provider: 'fake-provider', model: 'other-model', messages: [] }, NOW, () => true))
      .toEqual({ ok: false, code: 'B5_MODEL_MODEL_DENIED' })
    expect(reserveB5ModelCall(path, grantOf(), { provider: 'other-provider', model: 'fake-model', messages: [] }, NOW, () => true))
      .toEqual({ ok: false, code: 'B5_MODEL_MODEL_DENIED' })
    expect(b5ModelBudgetSnapshot(path, grantOf())?.entries.length ?? 0).toBe(0)
  })

  it('settles reported usage, charges a failed call at its reservation and keeps the ledger on restart', () => {
    const { path } = rig()
    const first = reserveB5ModelCall(path, grantOf(), options, NOW, () => true)
    if (!first.ok) throw new Error(first.code)
    settleB5ModelCall(path, first.entry.id, { inputTokens: 100, outputTokens: 10 } satisfies TokenUsage, 'ok')
    const afterUsage = b5ModelBudgetSnapshot(path, grantOf())
    expect(afterUsage?.totals.input).toBe(100)
    expect(afterUsage?.totals.output).toBe(10)
    expect(afterUsage?.totals.spend).toBeCloseTo(100 * 0.1 / 1_000_000 + 10 * 0.5 / 1_000_000, 12)

    const second = reserveB5ModelCall(path, grantOf(), options, NOW, () => true)
    if (!second.ok) throw new Error(second.code)
    settleB5ModelCall(path, second.entry.id, undefined, 'error')
    const afterError = b5ModelBudgetSnapshot(path, grantOf())
    expect(afterError?.totals.input).toBe(100 + 8_000)
    expect(afterError?.totals.output).toBe(10 + 800)

    const restarted = reserveB5ModelCall(path, grantOf(), options, NOW, () => true)
    expect(restarted).toEqual({ ok: false, code: 'B5_MODEL_REQUESTS_EXHAUSTED' })
  })

  it('refuses a ledger whose header no longer matches the grant instead of resetting it', () => {
    const { path } = rig()
    expect(reserveB5ModelCall(path, grantOf(), options, NOW, () => true).ok).toBe(true)
    expect(reserveB5ModelCall(path, grantOf({ caseStartedAt: '2026-11-29T10:01:00.000Z' }), options, NOW, () => true))
      .toEqual({ ok: false, code: 'B5_MODEL_LEDGER_MISMATCH' })
    const ledger = JSON.parse(readFileSync(path, 'utf8')) as { provider: string }
    ledger.provider = 'tampered-provider'
    writeFileSync(path, `${JSON.stringify(ledger, null, 2)}\n`)
    expect(reserveB5ModelCall(path, grantOf(), options, NOW, () => true)).toEqual({ ok: false, code: 'B5_MODEL_LEDGER_MISMATCH' })
  })

  it('refuses input, output and spend ceilings before the call', () => {
    const { path } = rig()
    expect(reserveB5ModelCall(path, grantOf({ maxInputTokens: 8_000 }), options, NOW, () => true).ok).toBe(true)
    expect(reserveB5ModelCall(path, grantOf({ maxInputTokens: 8_000 }), options, NOW, () => true))
      .toEqual({ ok: false, code: 'B5_MODEL_INPUT_EXHAUSTED' })

    const { path: spendPath } = rig()
    expect(reserveB5ModelCall(spendPath, grantOf({ maxSpendUsd: 0.000001, inputUsdPerMillion: 1, outputUsdPerMillion: 1 }), options, NOW, () => true))
      .toEqual({ ok: false, code: 'B5_MODEL_SPEND_EXHAUSTED' })
  })

  it('binds model spend to the unique live task and the deciding call, and refuses ended or ambiguous stores', () => {
    const { store, path } = rig()
    expect(b5ModelTaskLive(store, grantOf())).toBe(true)
    const ticket = store.tickets.get('ticket-b5-1')!
    store.tickets.save({ ...ticket, ended: { at: '2026-11-29T10:03:00.000Z', by: 'executor', outcome: 'completed' } })
    expect(b5ModelTaskLive(store, grantOf())).toBe(false)
    expect(reserveB5ModelCall(path, grantOf(), options, NOW, () => b5ModelTaskLive(store, grantOf())))
      .toEqual({ ok: false, code: 'B5_MODEL_TASK_NOT_READY' })
    store.close()

    const empty = new Store(join(dirOf(), 'empty.sqlite'), () => {})
    expect(b5ModelTaskLive(empty, grantOf())).toBe(false)
    empty.close()

    const ambiguous = rig()
    ambiguous.store.triggers.save(triggerOf('qq-group-task-2', '2026-11-29T10:02:00.000Z'))
    ambiguous.store.tickets.save(ticketOf('ticket-b5-2', 'qq-group-task-2'))
    expect(b5ModelTaskLive(ambiguous.store, grantOf())).toBe(false)
    ambiguous.store.close()
  })
})

describe('B5 deployment guard', () => {
  const fileSupplementOf = () => fileGrantOf()
  /** The host config carries no `scenario` field; the run id is the grant's identity. */
  const budgetConfigOf = (overrides: Partial<B5BudgetGrant> = {}) => {
    const grant = grantOf(overrides)
    return {
      runId: grant.runId, authorizationRef: grant.authorizationRef, ownerId: grant.ownerId, groupId: grant.groupId,
      caseStartedAt: grant.caseStartedAt, expiresAt: grant.expiresAt, provider: grant.provider, model: grant.model,
      maxTextAttempts: grant.maxTextAttempts, maxGenerationRequests: grant.maxGenerationRequests,
      maxInputTokens: grant.maxInputTokens, maxOutputTokens: grant.maxOutputTokens, maxSpendUsd: grant.maxSpendUsd,
      inputUsdPerMillion: grant.inputUsdPerMillion, outputUsdPerMillion: grant.outputUsdPerMillion,
    }
  }

  it('refuses a B5 file-only configuration and lets the pre-seal budget phase start with files closed', () => {
    expect(() => machineOf(Config({ stateDir: '/srv/b5-state', requireB5FileSupplement: true, b5FileSupplement: fileSupplementOf() })))
      .toThrow('b5FileSupplement requires the matching b5BudgetGrant')
    // Phase 1 arms only the text/model grant; the file gate stays in `required` mode until the exact seal exists.
    const preSeal = machineOf(Config({ stateDir: '/srv/b5-state', requireB5FileSupplement: true, b5BudgetGrant: budgetConfigOf() }))
    expect(preSeal.b5BudgetGrant?.scenario).toBe('B5')
    expect(preSeal.b5FileSupplement).toBeUndefined()
    expect(() => machineOf(Config({ stateDir: '/srv/b5-state', b5BudgetGrant: budgetConfigOf() })))
      .toThrow('b5BudgetGrant requires explicit run-only file mode')
  })

  it('refuses a budget that disagrees with the supplement on run, owner, group or window', () => {
    const raw = { stateDir: '/srv/b5-state', requireB5FileSupplement: true, b5FileSupplement: fileSupplementOf() }
    expect(() => machineOf(Config({ ...raw, b5BudgetGrant: budgetConfigOf({ ownerId: '19999' }) })))
      .toThrow('b5BudgetGrant must match the file supplement run, owner, group and case window')
    expect(() => machineOf(Config({ ...raw, b5BudgetGrant: budgetConfigOf({ caseStartedAt: '2026-11-29T10:01:00.000Z' }) })))
      .toThrow('b5BudgetGrant must match the file supplement run, owner, group and case window')
  })

  it('keeps B4/B6 and B5 grants mutually exclusive and accepts the matched pair', () => {
    expect(() => machineOf(Config({
      stateDir: '/srv/b5-state', requireB5FileSupplement: true,
      round2TextGrant: { runId: RUN, scenario: 'B4', ownerId: OWNER, caseStartedAt: CASE_START },
      b5BudgetGrant: budgetConfigOf(),
    }))).toThrow('b5BudgetGrant cannot be combined with a B4/B6 text grant')

    const machine = machineOf(Config({
      stateDir: '/srv/b5-state', requireB5FileSupplement: true,
      b5FileSupplement: fileSupplementOf(), b5BudgetGrant: budgetConfigOf(),
    }))
    expect(machine.requireB5FileSupplement).toBe(true)
    expect(machine.b5BudgetGrant?.scenario).toBe('B5')
    expect(machine.b5BudgetGrant?.maxTextAttempts).toBe(2)
    expect(machine.b5FileSupplement?.ownerId).toBe(OWNER)
    expect(machine.round2TextGrant).toBeUndefined()
  })
})

describe('B5 pin, trusted inbound and file arming', () => {
  it('does not treat an empty ticket store as a model grant; only a durable trusted group inbound counts', () => {
    const store = new Store(join(dirOf(), 'empty-store.sqlite'), () => {})
    expect(b5TrustedInbound(store, grantOf())).toBe(false)
    expect(b5ModelTaskLive(store, grantOf())).toBe(false)
    store.triggers.save(triggerOf())
    store.set('myfish:router:trace:test-1' as never, { kind: 'route-decision', triggerId: 'qq-group-task-1' } as never)
    expect(b5TrustedInbound(store, grantOf())).toBe(true)
    expect(b5ModelTaskLive(store, grantOf())).toBe(true)
    expect(reserveB5ModelCall(join(dirOf(), 'aux.json'), grantOf(), { ...options, purpose: 'session-title' }, NOW,
      () => b5ModelTaskLive(store, grantOf()))).toEqual({ ok: false, code: 'B5_MODEL_AUXILIARY_DENIED' })
    store.close()

    const privateStore = new Store(join(dirOf(), 'private-store.sqlite'), () => {})
    const privateTrigger: Trigger = { ...triggerOf('qq-private-1'),
      channel: { source: 'qq', thread: OWNER, address: { kind: 'private', conversation_id: OWNER } } }
    privateStore.triggers.save(privateTrigger)
    privateStore.set('myfish:router:trace:test-2' as never, { kind: 'route-decision', triggerId: 'qq-private-1' } as never)
    expect(b5TrustedInbound(privateStore, grantOf())).toBe(false)
    privateStore.close()
  })

  it('pins the whole budget grant and refuses removal or any cap/window drift on restart', () => {
    const pinPath = join(dirOf(), 'b5-budget-pin.json')
    expect(checkB5BudgetPin(pinPath, grantOf())).toEqual({ ok: true })
    expect(checkB5BudgetPin(pinPath, undefined)).toEqual({ ok: false, code: 'B5_BUDGET_PIN_WITHOUT_GRANT' })
    expect(checkB5BudgetPin(pinPath, grantOf({ maxTextAttempts: 3 }))).toEqual({ ok: false, code: 'B5_BUDGET_PIN_MISMATCH' })
    expect(checkB5BudgetPin(pinPath, grantOf({ caseStartedAt: '2026-11-29T10:01:00.000Z' }))).toEqual({ ok: false, code: 'B5_BUDGET_PIN_MISMATCH' })
    expect(checkB5BudgetPin(pinPath, grantOf())).toEqual({ ok: true })
  })

  it('refuses a text cap raise and a model cap raise once the durable counters exist', () => {
    const { store, path } = rig()
    const reserve = createRound2TextReservation(store, grantOf(), () => OWNER, () => NOW)
    expect(reserve(receiptOf())).toEqual({ ok: true })
    const raisedText = createRound2TextReservation(store, grantOf({ maxTextAttempts: 3 }), () => OWNER, () => NOW)
    expect(raisedText(receiptOf({ id: 'ack-raise' }))).toEqual({ ok: false, code: 'B5_TEXT_GRANT_CHANGED' })

    expect(reserveB5ModelCall(path, grantOf(), options, NOW, () => true).ok).toBe(true)
    expect(reserveB5ModelCall(path, grantOf({ maxGenerationRequests: 3 }), options, NOW, () => true))
      .toEqual({ ok: false, code: 'B5_MODEL_LEDGER_MISMATCH' })
    store.close()
  })

  it('arms the sealed-file gate only with the exact grant and refuses a drifted one', () => {
    const store = new Store(join(dirOf(), 'gate.sqlite'), () => {})
    const intentId = 'a'.repeat(32)
    const receipt = { channel: { source: 'qq', thread: OWNER, address: { kind: 'private', conversation_id: OWNER } },
      artifact: { manifestId: 'm', manifestRevision: 1, packageArtifactId: 'p', bytes: 10, packageSha256: 'c'.repeat(64),
        filename: 'x.md', deliveryKey: intentId, noticeKind: 'terminal' as const } }
    const required = createMyFishFileGate(store, { ownerId: () => OWNER, requireSupplement: true })
    expect(hasB5FileSupplementMarker(store)).toBe(true)
    expect(required.verifyIntent(intentId, receipt)).toEqual({ ok: false, code: 'FILE_SUPPLEMENT_NOT_BOUND' })
    const armed = createMyFishFileGate(store, { ownerId: () => OWNER, requireSupplement: true, supplement: fileGrantOf() })
    expect(armed.verifyIntent(intentId, receipt)).toEqual({ ok: false, code: 'FILE_APPROVAL_REQUIRED' })
    // B5 strict keeps the original Markdown-only 64 KiB bound for the sealed file.
    expect(armed.verifyIntent(intentId, { ...receipt, artifact: { ...receipt.artifact, filename: 'x.zip' } }))
      .toEqual({ ok: false, code: 'FILE_NOT_MARKDOWN' })
    expect(armed.verifyIntent(intentId, { ...receipt, artifact: { ...receipt.artifact, bytes: 65_537 } }))
      .toEqual({ ok: false, code: 'FILE_OVERSIZE' })
    const drifted = createMyFishFileGate(store, { ownerId: () => OWNER, requireSupplement: true, supplement: fileGrantOf({ ticketId: 'other-ticket' }) })
    expect(drifted.verifyIntent(intentId, receipt)).toEqual({ ok: false, code: 'FILE_SUPPLEMENT_CONFIGURATION_CONFLICT' })
    store.close()
  })
})
