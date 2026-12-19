import { describe, expect, it } from 'vitest'
import { Runtime } from '../src/app/runtime.ts'
import type { Trigger } from '../src/core/index.ts'
import { KV } from '../src/kv.ts'
import { createJevAdapter } from '../src/router/jev-adapter.ts'
import type { JevDeploymentConfig } from '../src/deployment.ts'

type RuntimeHarness = Record<string, any>

type HarnessOptions = {
  mode?: JevDeploymentConfig['mode']
  enabled?: boolean
  confidence?: number
  intent?: string
  fail?: boolean
  activeTickets?: unknown[]
  dialogueQueueRefuse?: boolean
  dialogueFail?: boolean
  minConfidence?: number
}

const channel = {
  source: 'qq-onebot',
  thread: 'thread-1',
  address: { kind: 'private' as const, conversation_id: 'owner-1' },
}

function trigger(overrides: Partial<Trigger> = {}): Trigger {
  return {
    id: 'trigger-1', text: '你好，今天天气不错', human: true,
    actor: { id: 'owner-1' }, channel, threads: [], meta: {},
    ...overrides,
  } as Trigger
}

function makeRuntime(options: HarnessOptions = {}) {
  const rows = new Map<string, unknown>()
  const audits: unknown[] = []
  const queued: Array<{ kind: string; logical: string; item: unknown }> = []
  let classifyCalls = 0
  let brainCalls = 0
  let capturedJob: Record<string, any> | undefined
  let scheduledWork: (() => Promise<void>) | undefined
  const mode = options.mode ?? 'bypass'
  const config: JevDeploymentConfig = {
    enabled: options.enabled ?? true,
    mode,
    provider: 'openai-chat',
    endpoint: 'http://127.0.0.1:9',
    model: 'small-chat-model',
    apiKeyEnv: 'OPENAI_JEV_TEST_KEY',
    bypassMinConfidence: options.minConfidence ?? 0.85,
  }
  const runtime = Object.create(Runtime.prototype) as RuntimeHarness
  runtime.machine = { jev: { get: () => config } }
  runtime.jevOptions = { questionRevision: 'jev-q-v1' }
  runtime.stopped = new AbortController()
  runtime.jevRequestCount = 0
  runtime.lastJevOutcome = null
  runtime.ctx = { logger: { warn: () => undefined } }
  runtime.store = {
    set: (key: string, value: unknown) => { rows.set(key, value) },
    get: (key: string) => rows.get(key),
    keys: (prefix: string) => [...rows.keys()].filter(key => key.startsWith(prefix)),
    delete: (key: string) => { rows.delete(key) },
    tickets: { active: () => options.activeTickets ?? [] },
    receipts: { get: () => undefined },
  }
  runtime.jevAuditLog = () => ({ record: (audit: unknown) => { audits.push(audit) } })
  runtime.jevAdapter = createJevAdapter({
    transport: {
      send: async request => {
        classifyCalls++
        if (options.fail === true) throw new Error('test-only provider failure')
        return {
          schema_version: 1, request_id: request.request_id, question_revision: request.question_revision,
          input_sha256: request.input_sha256, received_at: new Date().toISOString(),
          signal: { kind: 'route', intent: options.intent ?? 'chat', confidence: options.confidence ?? 0.95 },
        }
      },
    },
    enabled: () => options.enabled !== false,
    shadow: () => mode !== 'bypass',
    questionRevision: 'jev-q-v1', policyEpoch: () => 1, deadlineMs: 50,
  })
  runtime.roleQueues = {
    enqueue: (kind: string, logical: string, item: unknown) => {
      if (kind === 'dialogue' && options.dialogueQueueRefuse === true) return { accepted: false, code: 'TEST_QUEUE_FULL' }
      queued.push({ kind, logical, item })
      return { accepted: true }
    },
    next: () => undefined,
    complete: () => undefined,
  }
  runtime.privateThreadOwners = new Map()
  runtime.roleScopes = new Map()
  runtime.sessionGeneration = () => 1
  runtime.schedule = (_key: string, work: () => Promise<void>) => { scheduledWork = work }
  runtime.dialogueTurn = async (job: Record<string, any>) => {
    if (options.dialogueFail === true) throw new Error('test-only dialogue failure')
    capturedJob = job
    runtime.recordMemoryScope('test-dialogue-session', {
      logicalSessionId: job.logicalSessionId, audience: job.audience, generation: job.generation,
    }, 'dialogue')
    runtime.recordBrainReplyProjection(job, 'A friendly dialogue reply', new Date().toISOString())
  }
  runtime.enqueueBrain = () => { brainCalls++ }
  runtime.traceRouter = () => undefined
  runtime.admission = { state: () => ({ denied: false }) }
  return {
    runtime, rows, audits, queued,
    get classifyCalls() { return classifyCalls },
    get brainCalls() { return brainCalls },
    get capturedJob() { return capturedJob },
    get scheduledWork() { return scheduledWork },
  }
}

async function settleBypass(harness: ReturnType<typeof makeRuntime>, item = trigger()): Promise<void> {
  harness.runtime.afterReceive(item, { action: 'brain', reason: 'brain', needsClarification: false } as never)
  await new Promise<void>(resolve => setTimeout(resolve, 0))
  await harness.scheduledWork?.()
}

describe('Jev safe dialogue bypass', () => {
  it('bypasses Brain only for confident chat and preserves dialogue capture and Brain reply projection', async () => {
    const harness = makeRuntime()
    harness.runtime.observeJev({ text: 'hello', scope: 'private' }) // BYPASS uses the afterReceive call, not the shadow observer.
    await settleBypass(harness)

    expect(harness.classifyCalls).toBe(1)
    expect(harness.brainCalls).toBe(0)
    expect(harness.queued).toHaveLength(1)
    expect(harness.queued[0]).toMatchObject({ kind: 'dialogue', logical: 'dialogue:private:thread-1' })
    expect(harness.capturedJob).toMatchObject({ kind: 'reply', captureInbound: true, receiptId: 'dialogue:trigger-1' })
    const memoryScope = [...harness.rows.values()].find((value): value is Record<string, unknown> =>
      typeof value === 'object' && value !== null && 'allow_capture' in value)
    expect(memoryScope).toMatchObject({ allow_capture: true })
    expect(harness.rows.get(KV.router.brainReplies('brain:private:thread-1'))).toMatchObject({
      schema_version: 1, replies: [{ receipt_id: 'dialogue:trigger-1', kind: 'reply', text: 'A friendly dialogue reply' }],
    })
    expect(harness.audits).toMatchObject([{ shadow: false, outcome: 'ok', attempts: 1 }])
  })

  it('routes active tickets, clarification, commands, tasks and cross-turn references to Brain without Jev', async () => {
    const activeTicket = { channels: [{ ...channel }] }
    const cases: Array<{ name: string; options?: HarnessOptions; trigger?: Trigger; clarification?: boolean }> = [
      { name: 'active clarification ticket', options: { activeTickets: [activeTicket] } },
      { name: 'decision requiring clarification', clarification: true },
      { name: 'management command', trigger: trigger({ text: '/management status' }) },
      { name: 'approval command', trigger: trigger({ text: '审批通过' }) },
      { name: 'task request', trigger: trigger({ text: '请帮我生成报告' }) },
      { name: 'cross-turn text', trigger: trigger({ text: '继续刚才的内容' }) },
      { name: 'cross-turn reply reference', trigger: trigger({ meta: { reply_to: 'previous-message' } }) },
    ]
    for (const testCase of cases) {
      const harness = makeRuntime(testCase.options)
      harness.runtime.afterReceive(testCase.trigger ?? trigger(), {
        action: 'brain', reason: 'brain', needsClarification: testCase.clarification ?? false,
      } as never)
      await new Promise<void>(resolve => setTimeout(resolve, 0))
      expect(harness.brainCalls, testCase.name).toBe(1)
      expect(harness.queued, testCase.name).toHaveLength(0)
      expect(harness.classifyCalls, testCase.name).toBe(0)
    }
  })

  it('falls back to Brain for Jev errors, low confidence and every non-chat route', async () => {
    for (const options of [
      { fail: true },
      { confidence: 0.84 },
      { intent: 'task_candidate' },
      { intent: 'unclear' },
    ]) {
      const harness = makeRuntime(options)
      await settleBypass(harness)
      expect(harness.brainCalls).toBe(1)
      expect(harness.queued).toHaveLength(0)
      expect(harness.classifyCalls).toBe(1)
    }
  })

  it('falls back to one Brain dispatch when Dialogue queue refuses the bypass', async () => {
    const harness = makeRuntime({ dialogueQueueRefuse: true })
    await settleBypass(harness)
    expect(harness.classifyCalls).toBe(1)
    expect(harness.brainCalls).toBe(1)
    expect(harness.queued).toHaveLength(0)
  })

  it('falls back to one Brain dispatch when the accepted bypass Dialogue turn fails before Outbox', async () => {
    const harness = makeRuntime({ dialogueFail: true })
    harness.runtime.afterReceive(trigger(), { action: 'brain', reason: 'brain', needsClarification: false } as never)
    await new Promise<void>(resolve => setTimeout(resolve, 0))
    await expect(harness.scheduledWork?.()).rejects.toThrow('test-only dialogue failure')
    expect(harness.classifyCalls).toBe(1)
    expect(harness.brainCalls).toBe(1)
    expect(harness.queued).toHaveLength(1)
  })

  it('does not change OFF or SHADOW routing; shadow observation never dispatches Dialogue', async () => {
    for (const mode of ['off', 'shadow'] as const) {
      const harness = makeRuntime({ mode, enabled: mode === 'shadow' })
      harness.runtime.observeJev({ text: 'hello', scope: 'private' })
      harness.runtime.afterReceive(trigger(), { action: 'brain', reason: 'brain', needsClarification: false } as never)
      await new Promise<void>(resolve => setTimeout(resolve, 0))
      expect(harness.brainCalls).toBe(1)
      expect(harness.queued).toHaveLength(0)
      expect(harness.classifyCalls).toBe(mode === 'shadow' ? 1 : 0)
    }
  })
})
