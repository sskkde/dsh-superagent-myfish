import { afterEach, describe, expect, it, vi } from 'vitest'
import { digestOf } from '../src/router/tool-profile.ts'
import { KV, type PendingTriggerRecord } from '../src/kv.ts'
import type { Trigger } from '../src/core/index.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

type RuntimeInternals = {
  brainJobs: Map<string, unknown>
  enqueueBrain: (trigger: Trigger, freshMessage?: boolean) => void
  brainDispatchLimit: (logicalSessionId: string) => number
  expectedBrainArgsDigests: (logicalSessionId: string) => ReadonlySet<string>
  brainDecide: (session: string, args: Record<string, unknown>) => Record<string, unknown>
  persistPendingTrigger: (logicalSessionId: string, trigger: Trigger) => void
  pendingTriggerRecords: (logicalSessionId: string) => PendingTriggerRecord[]
  removePendingTrigger: (logicalSessionId: string, triggerId: string) => void
  retryPendingBrainJob: (job: Record<string, unknown>, error: unknown) => Promise<void>
}

const internals = (host: Host): RuntimeInternals => host.runtime as unknown as RuntimeInternals
const LOGICAL = 'brain:group:oc_team'

let host: Host | undefined
afterEach(async () => {
  await host?.stop()
  host = undefined
})

describe('durable Brain pending triggers', () => {
  it('keeps an undecided trigger, rotates the generation and records a retry', async () => {
    const current = await startRuntime(undefined, { keep: true })
    host = current
    const trigger = feishu('1', '@bot 帮我查一下今天的天气')
    const api = internals(current)
    api.persistPendingTrigger(LOGICAL, trigger)
    await api.retryPendingBrainJob({
      trigger, triggers: [trigger], logicalSessionId: LOGICAL, decided: false, decisionResults: new Map(),
      generation: current.runtime.store.get(KV.router.sessionGeneration(LOGICAL)) ?? 1,
    }, new Error('provider 402'))
    await vi.waitFor(() => {
      const retried = api.pendingTriggerRecords(LOGICAL).find(item => item.triggerId === trigger.id)
      expect(retried?.attempts ?? 0).toBeGreaterThanOrEqual(1)
    }, { timeout: 1_000 })

    const records = internals(current).pendingTriggerRecords(LOGICAL)
    const record = records.find(item => item.triggerId === trigger.id)
    expect(record).toBeDefined()
    expect(record!.attempts).toBeGreaterThanOrEqual(1)
    expect(record!.lastError).toBeTruthy()
    expect(host.runtime.store.get(KV.router.sessionGeneration(LOGICAL)) ?? 1).toBeGreaterThanOrEqual(2)

    const directory = host.directory
    await host.stop()
    host = await startRuntime(undefined, { directory, keep: true })
    expect(internals(host).pendingTriggerRecords(LOGICAL).some(item => item.triggerId === trigger.id)).toBe(true)
  })

  it('persists each pending trigger once and clears it after a decision', async () => {
    host = await startRuntime()
    const first = feishu('11', '@bot 第一条')
    const second = feishu('12', '@bot 第二条')
    const api = internals(host)
    api.persistPendingTrigger(LOGICAL, first)
    api.persistPendingTrigger(LOGICAL, second)
    api.persistPendingTrigger(LOGICAL, first)
    expect(api.pendingTriggerRecords(LOGICAL).map(item => item.triggerId)).toEqual([first.id, second.id])
    api.removePendingTrigger(LOGICAL, first.id)
    expect(api.pendingTriggerRecords(LOGICAL).map(item => item.triggerId)).toEqual([second.id])
  })

  it('admits the whole active batch through the guard set and rejects a trigger outside it', async () => {
    host = await startRuntime()
    const first = feishu('21', '@bot 第一条')
    const second = feishu('22', '@bot 第二条')
    const api = internals(host)
    api.brainJobs.set(LOGICAL, {
      trigger: first, triggers: [first, second], logicalSessionId: LOGICAL, decided: false,
      decisionResults: new Map(), generation: host.runtime.store.get(KV.router.sessionGeneration(LOGICAL)) ?? 1,
    })
    expect(api.brainDispatchLimit(LOGICAL)).toBe(5)
    const digests = api.expectedBrainArgsDigests(LOGICAL)
    expect(digests.has(digestOf({ trigger_id: first.id }))).toBe(true)
    expect(digests.has(digestOf({ trigger_id: second.id }))).toBe(true)
    expect(api.brainDecide(LOGICAL, { trigger_id: 'not-in-batch', kind: 'ignore', reason: 'no' }))
      .toEqual({ refused: 'TRIGGER_NOT_IN_ACTIVE_BATCH' })
  })
})
