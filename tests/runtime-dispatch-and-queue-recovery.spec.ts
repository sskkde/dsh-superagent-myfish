/**
 * T06 (#117 / docs #102 #104): durable dispatch intents and queue-refused retry/dead-letter recovery.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { KV, type DeadLetterRecord, type DispatchIntentRecord, type QueueRetryRecord } from '../src/kv.ts'
import { createQqChannelHost } from '../src/channel/qq-channel.ts'
import type { ChannelRef, Trigger } from '../src/core/index.ts'
import type { Decision } from '../src/router/decide.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

const OWNER = '10001'
const T0 = '2026-12-27T00:00:00.000Z'
const TOKEN = 't06-dispatch-test-token'
const PRIVATE_CHANNEL: ChannelRef = { source: 'qq', thread: OWNER, address: { conversation_id: OWNER, kind: 'private' } }

type QueueInternals = {
  immediateQueues: {
    enqueue: (role: 'brain' | 'dialogue', sessionId: string, item: { id: string; at: number }, lane?: string)
      => { accepted: boolean; code?: string }
    cancel: (role: 'brain' | 'dialogue', sessionId: string, lane?: string) => string[]
  }
  processQueueRetry: (id: string) => void
}
const queueInternals = (host: Host): QueueInternals => host.runtime as unknown as QueueInternals

let host: Host | undefined
afterEach(async () => {
  vi.useRealTimers()
  await host?.stop()
  host = undefined
  vi.restoreAllMocks()
})

const roleCore = (input: { role: 'brain' | 'dialogue'; audience: 'group' | 'private' | 'task'; at: string }) => ({
  revision: `core-${input.role}-${input.audience}`,
  personaRevision: 'p1', diaryRevision: 'd1', moodRevision: 'm1', moodAsOf: null as string | null,
  audience: input.audience === 'group' ? 'group' as const : input.audience === 'private' ? 'owner_private' as const : 'task_private' as const,
  diary: [], sections: [{ id: 'identity', text: 'base role prompt' }],
})
const setRoleCore = (current: Host): void => {
  current.runtime.setCoreSource(() => ({ revision: 'stub-core', snapshot: roleCore,
    management: { parse: () => ({ ok: false as const, code: 'NOT_A_COMMAND' }), execute: async () => ({ ok: false as const, code: 'NOT_A_COMMAND' }) } }))
}
const until = async (predicate: () => boolean): Promise<void> => {
  await vi.waitFor(() => { expect(predicate()).toBe(true) }, { timeout: 5_000, interval: 20 })
}
const traces = (current: Host, kind: string) => current.runtime.store.keys('myfish:router:trace:')
  .map(key => current.runtime.store.get<Record<string, unknown>>(key))
  .filter((entry): entry is Record<string, unknown> => entry?.kind === kind)

function eventKey(eventId: string, channel: 'private' | 'group' = 'private', conversationId = OWNER): string {
  return `qq:v1:90000:${channel}:${conversationId}:${eventId}`
}

function inbound(eventId: string, text: string): Record<string, unknown> {
  return {
    schema_version: 1, source: 'qq', bot_id: 90000, channel: 'private', conversation_id: OWNER,
    source_event_id: eventId, event_key: eventKey(eventId),
    actor: { id: OWNER, display_name: 'tester' }, content: { text },
    signals: { mentioned_bot: false, reply_to: null, injected: false, replayed: false },
    received_at_ms: 1_700_000_000_000,
  }
}

function createTestChannel(current: Host, afterReceive?: (trigger: Trigger, decision: Decision) => void) {
  const channel = createQqChannelHost({
    store: current.runtime.store,
    receive: trigger => current.runtime.receive(trigger),
    policy: () => ({ owner_ids: [OWNER], allowed_groups: [] }),
    transportToken: () => TOKEN,
    sendViaBridge: async () => ({ status: 'sent' as const, message_id: 'm-1' }),
    paused: () => false,
    ...(afterReceive === undefined ? {} : { afterReceive }),
  })
  const auth = channel.authenticateTransport(TOKEN, 90000)
  if (!auth.ok) throw new Error('test transport auth failed')
  return { channel, sessionId: auth.session_id }
}

/** Seed two live owner-private QQ tickets so a private "继续" resolves to the ambiguous Dialogue decision. */
function seedOpenTickets(current: Host): void {
  for (let index = 0; index < 2; index++) {
    const triggerId = `t06-origin-${index}`
    const trigger = {
      id: triggerId, source: 'qq', threads: [{ source: 'qq', id: OWNER }], actor: { source: 'qq', id: OWNER },
      human: true, addressed: 'direct' as const, at: T0, text: 'task', channel: PRIVATE_CHANNEL, meta: {},
    }
    current.runtime.store.triggers.save(trigger as never)
    current.runtime.store.tickets.save({
      id: `t06-ticket-${index}`, title: `ticket ${index}`, decisionId: `decision-${index}`,
      mandate: { strength: 'explicit', policyVersion: 'p1', basis: { via: 'addressed', addressed: 'direct' },
        actor: { source: 'qq', id: OWNER }, scope: `qq:private:${OWNER}` },
      channels: [PRIVATE_CHANNEL],
      assignments: [{ id: `assignment-${index}`, state: 'running', createdAt: T0, startedAt: T0, mode: 'delegated' }],
      inputs: [], undelivered: [], createdAt: T0, updatedAt: T0,
      origin: { triggerId, triggerIds: [triggerId] }, ledgerRevision: 1, taskChannel: PRIVATE_CHANNEL,
      execution: { backend: 'local', project: 'general', directory: '/tmp/general', tier: 'read-only',
        baseTier: 'read-only', tierSource: 'global', tierRevision: 't', projectRevision: 'p', name: 'general', assignment: '' },
    } as never)
  }
}

function seedRunningTicket(current: Host, id: string): { ticketId: string; assignmentId: string } {
  const triggerId = `t06-running-origin-${id}`
  const trigger = {
    id: triggerId, source: 'qq', threads: [{ source: 'qq', id: OWNER }], actor: { source: 'qq', id: OWNER },
    human: true, addressed: 'direct' as const, at: T0, text: 'task', channel: PRIVATE_CHANNEL, meta: {},
  }
  current.runtime.store.triggers.save(trigger as never)
  const ticketId = `t06-running-${id}`
  const assignmentId = `t06-assignment-${id}`
  current.runtime.store.tickets.save({
    id: ticketId, title: `running ${id}`, decisionId: `decision-${id}`,
    mandate: { strength: 'explicit', policyVersion: 'p1', basis: { via: 'addressed', addressed: 'direct' },
      actor: { source: 'qq', id: OWNER }, scope: `qq:private:${OWNER}` },
    channels: [PRIVATE_CHANNEL],
    assignments: [{ id: assignmentId, state: 'running', createdAt: T0, startedAt: T0, mode: 'delegated' }],
    inputs: [], undelivered: [], createdAt: T0, updatedAt: T0,
    origin: { triggerId, triggerIds: [triggerId] }, ledgerRevision: 1, taskChannel: PRIVATE_CHANNEL,
    execution: { backend: 'local', project: 'general', directory: '/tmp/general', tier: 'read-only',
      baseTier: 'read-only', tierSource: 'global', tierRevision: 't', projectRevision: 'p', name: 'general', assignment: '' },
  } as never)
  return { ticketId, assignmentId }
}

async function brainPromptFor(current: Host, triggerId: string): Promise<{ sessionId: string; text: string }> {
  await until(() => current.deliveries.mock.calls.some(([call]) => call.sessionId.startsWith('role-')
    && call.text.includes('Only decide listed trigger cards') && call.text.includes(triggerId)))
  const call = current.deliveries.mock.calls.map(([item]) => item)
    .find(item => item.sessionId.startsWith('role-')
      && item.text.includes('Only decide listed trigger cards') && item.text.includes(triggerId))!
  return { sessionId: call.sessionId, text: call.text }
}

describe('durable dispatch intent recovery (#102)', () => {
  it('writes pending intent inside the receive transaction and auto-dispatches Brain after a crash before afterReceive', async () => {
    host = await startRuntime(undefined, { local: true, keep: true })
    setRoleCore(host)
    const { channel, sessionId } = createTestChannel(host)
    const event = inbound('evt-brain-crash', '停止')
    const receipt = await channel.handler(event, { session_id: sessionId })
    expect(receipt.status).toBe('accepted')
    const intentKey = KV.router.dispatchIntent(eventKey('evt-brain-crash'))
    const intent = host.runtime.store.get<DispatchIntentRecord>(intentKey)!
    expect(intent).toMatchObject({
      eventKey: eventKey('evt-brain-crash'), triggerId: eventKey('evt-brain-crash'),
      role: 'brain', action: 'brain', state: 'pending', routeGeneration: 1,
    })
    expect(intent.createdAtMs).toEqual(expect.any(Number))
    expect(host.runtime.store.tickets.list()).toHaveLength(0)
    expect(host.runtime.store.triggers.get(eventKey('evt-brain-crash'))).toBeDefined()

    // A duplicate inbound before recovery is idempotent: same trigger row, no second intent or Ticket.
    expect((await channel.handler(event, { session_id: sessionId })).status).toBe('duplicate')
    expect(host.runtime.store.get<DispatchIntentRecord>(intentKey)).toMatchObject({ state: 'pending' })
    expect(host.runtime.store.db.prepare('SELECT COUNT(*) AS n FROM trigger').get()).toMatchObject({ n: 1 })
    expect(host.runtime.store.tickets.list()).toHaveLength(0)

    const directory = host.directory
    await host.stop()
    host = undefined
    host = await startRuntime(undefined, { directory, keep: true, local: true })
    setRoleCore(host)
    const brain = await brainPromptFor(host, eventKey('evt-brain-crash'))
    expect(traces(host, 'brain-enqueued').filter(entry => Array.isArray(entry.triggerIds)
      && entry.triggerIds.includes(eventKey('evt-brain-crash')))).toHaveLength(1)
    expect(await host.runTool(brain.sessionId, 'brain_decide', {
      trigger_id: eventKey('evt-brain-crash'), kind: 'ignore', reason: 'no active ticket',
    })).toMatchObject({ decision: 'ignore' })
    host.agents.get(brain.sessionId)!.status = 'idle'
    await until(() => host!.runtime.store.get<DispatchIntentRecord>(intentKey)?.state === 'delivered')
    expect(traces(host, 'dialogue-enqueued').some(entry => entry.triggerId === eventKey('evt-brain-crash'))).toBe(false)

    // Replaying the same inbound after the recovered dispatch still creates neither a second trigger nor a second turn.
    const restarted = createTestChannel(host)
    expect((await restarted.channel.handler(event, { session_id: restarted.sessionId })).status).toBe('duplicate')
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(host.deliveries.mock.calls.filter(([call]) => call.sessionId.startsWith('role-')
      && call.text.includes('Only decide listed trigger cards') && call.text.includes(eventKey('evt-brain-crash')))).toHaveLength(1)
    expect(host.runtime.store.db.prepare('SELECT COUNT(*) AS n FROM trigger').get()).toMatchObject({ n: 1 })
  })

  it('expires an aged Dialogue chat intent without replaying it after restart', async () => {
    host = await startRuntime(undefined, { local: true, keep: true })
    setRoleCore(host)
    seedOpenTickets(host)
    const { channel, sessionId } = createTestChannel(host)
    const event = inbound('evt-dialogue-expired', '继续')
    expect((await channel.handler(event, { session_id: sessionId })).status).toBe('accepted')
    const intentKey = KV.router.dispatchIntent(eventKey('evt-dialogue-expired'))
    const intent = host.runtime.store.get<DispatchIntentRecord>(intentKey)!
    expect(intent).toMatchObject({ role: 'dialogue', action: 'dialogue', state: 'pending', needsClarification: true })
    host.runtime.store.set(intentKey, { ...intent, createdAtMs: Date.now() - 300_001 })
    const directory = host.directory
    await host.stop()
    host = undefined
    host = await startRuntime(undefined, { directory, keep: true, local: true })
    setRoleCore(host)
    expect(host.runtime.store.get<DispatchIntentRecord>(intentKey)).toMatchObject({ state: 'expired' })
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(host.deliveries.mock.calls.some(([call]) => call.sessionId.startsWith('role-')
      && (call.text.includes('请简短自然地确认') || call.text.includes('继续')))).toBe(false)
    expect(traces(host, 'dialogue-enqueued').some(entry => entry.triggerId === eventKey('evt-dialogue-expired'))).toBe(false)
  })

  it('auto-dispatches an in-window Dialogue chat after restart within the five-minute limit', async () => {
    host = await startRuntime(undefined, { local: true, keep: true })
    setRoleCore(host)
    seedOpenTickets(host)
    const { channel, sessionId } = createTestChannel(host)
    const event = inbound('evt-dialogue-window', '继续')
    expect((await channel.handler(event, { session_id: sessionId })).status).toBe('accepted')
    const intentKey = KV.router.dispatchIntent(eventKey('evt-dialogue-window'))
    expect(host.runtime.store.get<DispatchIntentRecord>(intentKey)).toMatchObject({
      role: 'dialogue', action: 'dialogue', state: 'pending', needsClarification: true,
    })
    const directory = host.directory
    await host.stop()
    host = undefined
    host = await startRuntime(undefined, { directory, keep: true, local: true })
    setRoleCore(host)
    await until(() => host!.deliveries.mock.calls.some(([call]) => call.sessionId.startsWith('role-')
      && call.text.includes('请简短自然地确认对方指的是哪一个任务') && call.text.includes('继续')))
    expect(host.runtime.store.get<DispatchIntentRecord>(intentKey)?.state).toBe('queued')
  })
})

describe('queue-refused Brain trigger retry and dead letter (#104)', () => {
  it('persists a refused Brain trigger, retries after the backoff and marks it delivered', async () => {
    host = await startRuntime(undefined, { local: true })
    setRoleCore(host)
    const internals = queueInternals(host)
    const logical = `brain:private:${OWNER}`
    for (let index = 0; index < 32; index++) {
      expect(internals.immediateQueues.enqueue('brain', logical, { id: `fill-${index}`, at: 0 }, 'trigger').accepted).toBe(true)
    }
    const { channel, sessionId } = createTestChannel(host, (trigger, decision) => host!.runtime.afterReceive(trigger, decision))
    const event = inbound('evt-brain-queue-full', '停止')
    expect((await channel.handler(event, { session_id: sessionId })).status).toBe('accepted')
    const triggerId = eventKey('evt-brain-queue-full')
    const retryKey = KV.router.retryQueue(`brain-trigger:${triggerId}`)
    await until(() => host!.runtime.store.get(retryKey) !== undefined)
    expect(host.runtime.store.get<QueueRetryRecord>(retryKey)).toMatchObject({ kind: 'brain-trigger', role: 'brain', attempts: 1 })
    expect(host.runtime.store.get<DispatchIntentRecord>(KV.router.dispatchIntent(triggerId))?.state).toBe('queued')
    expect(traces(host, 'brain-queue-refused').some(entry => entry.triggerId === triggerId)).toBe(true)

    internals.immediateQueues.cancel('brain', logical, 'trigger')
    internals.processQueueRetry(`brain-trigger:${triggerId}`)
    const brain = await brainPromptFor(host, triggerId)
    expect(host.runtime.store.get(retryKey)).toBeUndefined()
    expect(await host.runTool(brain.sessionId, 'brain_decide', {
      trigger_id: triggerId, kind: 'ignore', reason: 'no active ticket',
    })).toMatchObject({ decision: 'ignore' })
    host.agents.get(brain.sessionId)!.status = 'idle'
    await until(() => host!.runtime.store.get<DispatchIntentRecord>(KV.router.dispatchIntent(triggerId))?.state === 'delivered')
    expect(host.runtime.store.get(KV.router.pendingTriggers(logical))).toBeUndefined()
  })

  it('moves an exhausted Brain trigger to a durable dead letter and never revives it on restart', async () => {
    host = await startRuntime(undefined, { local: true, keep: true })
    setRoleCore(host)
    const internals = queueInternals(host)
    const logical = `brain:private:${OWNER}`
    for (let index = 0; index < 32; index++) {
      expect(internals.immediateQueues.enqueue('brain', logical, { id: `fill-${index}`, at: 0 }, 'trigger').accepted).toBe(true)
    }
    const { channel, sessionId } = createTestChannel(host, (trigger, decision) => host!.runtime.afterReceive(trigger, decision))
    const event = inbound('evt-brain-dead', '停止')
    expect((await channel.handler(event, { session_id: sessionId })).status).toBe('accepted')
    const triggerId = eventKey('evt-brain-dead')
    const retryId = `brain-trigger:${triggerId}`
    await until(() => host!.runtime.store.get(KV.router.retryQueue(retryId)) !== undefined)
    for (let attempt = 0; attempt < 5; attempt++) internals.processQueueRetry(retryId)
    expect(host.runtime.store.get(KV.router.retryQueue(retryId))).toBeUndefined()
    const dead = host.runtime.store.get<DeadLetterRecord>(KV.router.deadLetter(retryId))!
    expect(dead).toMatchObject({ kind: 'brain-trigger', payloadId: triggerId, reason: 'QUEUE_RETRY_EXHAUSTED' })
    expect(host.runtime.store.get<DispatchIntentRecord>(KV.router.dispatchIntent(triggerId))?.state).toBe('dead_letter')
    expect(host.runtime.store.get(KV.router.pendingTriggers(logical))).toBeUndefined()
    expect(traces(host, 'queue-dead-letter').some(entry => entry.retryId === retryId)).toBe(true)

    const directory = host.directory
    await host.stop()
    host = undefined
    host = await startRuntime(undefined, { directory, keep: true, local: true })
    setRoleCore(host)
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(host.deliveries.mock.calls.some(([call]) => call.sessionId.startsWith('role-')
      && call.text.includes('Only decide listed trigger cards') && call.text.includes(triggerId))).toBe(false)
    expect(host.runtime.store.get<DeadLetterRecord>(KV.router.deadLetter(retryId))).toMatchObject({ kind: 'brain-trigger' })
  })

  it('moves an exhausted Worker callback to a durable dead letter with a trace', async () => {
    host = await startRuntime(undefined, { local: true })
    setRoleCore(host)
    const internals = queueInternals(host)
    const logical = `brain:private:${OWNER}`
    for (let index = 0; index < 32; index++) {
      expect(internals.immediateQueues.enqueue('brain', logical, { id: `fill-${index}`, at: 0 }, 'callback').accepted).toBe(true)
    }
    const seeded = seedRunningTicket(host, 'callback-dead')
    host.runtime.engine.report({ ticketId: seeded.ticketId, assignmentId: seeded.assignmentId, ownerEpoch: 1 },
      { state: 'blocked', summary: 'need input' })
    await until(() => host!.runtime.store.keys(KV.router.retryQueue.prefix)
      .map(key => host!.runtime.store.get<QueueRetryRecord>(key as never))
      .some(record => record?.kind === 'brain-callback' && record.payloadId.startsWith(`report:${seeded.ticketId}:`)))
    const retryKey = host.runtime.store.keys(KV.router.retryQueue.prefix)
      .find(key => {
        const record = host!.runtime.store.get<QueueRetryRecord>(key as never)
        return record?.kind === 'brain-callback' && record.payloadId.startsWith(`report:${seeded.ticketId}:`)
      })!
    const retry = host.runtime.store.get<QueueRetryRecord>(retryKey as never)!
    for (let attempt = 0; attempt < 5; attempt++) internals.processQueueRetry(retry.id)
    expect(host.runtime.store.get(KV.router.retryQueue(retry.id))).toBeUndefined()
    expect(host.runtime.store.get<DeadLetterRecord>(KV.router.deadLetter(retry.id))).toMatchObject({
      kind: 'brain-callback', payloadId: retry.payloadId, reason: 'QUEUE_RETRY_EXHAUSTED',
    })
    expect(traces(host, 'queue-dead-letter').some(entry => entry.retryId === retry.id)).toBe(true)
    expect(host.deliveries.mock.calls.some(([call]) => call.sessionId.startsWith('role-')
      && call.text.includes('Trusted Worker callback') && call.text.includes(seeded.ticketId))).toBe(false)
  })

  it('recovers a persisted callback retry from the KV retry queue after restart', async () => {
    host = await startRuntime(undefined, { local: true, keep: true })
    setRoleCore(host)
    const internals = queueInternals(host)
    const logical = `brain:private:${OWNER}`
    for (let index = 0; index < 32; index++) {
      expect(internals.immediateQueues.enqueue('brain', logical, { id: `fill-${index}`, at: 0 }, 'callback').accepted).toBe(true)
    }
    const seeded = seedRunningTicket(host, 'callback-restart')
    host.runtime.engine.report({ ticketId: seeded.ticketId, assignmentId: seeded.assignmentId, ownerEpoch: 1 },
      { state: 'blocked', summary: 'need input' })
    await until(() => host!.runtime.store.keys(KV.router.retryQueue.prefix)
      .map(key => host!.runtime.store.get<QueueRetryRecord>(key as never))
      .some(record => record?.kind === 'brain-callback' && record.payloadId.startsWith(`report:${seeded.ticketId}:`)))
    const retryKey = host.runtime.store.keys(KV.router.retryQueue.prefix)
      .find(key => {
        const record = host!.runtime.store.get<QueueRetryRecord>(key as never)
        return record?.kind === 'brain-callback' && record.payloadId.startsWith(`report:${seeded.ticketId}:`)
      })!
    const retry = host.runtime.store.get<QueueRetryRecord>(retryKey as never)!
    const directory = host.directory
    await host.stop()
    host = undefined
    host = await startRuntime(undefined, { directory, keep: true, local: true })
    setRoleCore(host)
    await until(() => host!.deliveries.mock.calls.some(([call]) => call.sessionId.startsWith('role-')
      && call.text.includes('Trusted Worker callback') && call.text.includes(seeded.ticketId)))
    const callbackCall = host.deliveries.mock.calls.map(([call]) => call)
      .find(call => call.sessionId.startsWith('role-') && call.text.includes('Trusted Worker callback')
        && call.text.includes(seeded.ticketId))!
    expect(host.runtime.store.get(KV.router.retryQueue(retry.id))).toBeUndefined()
    await host.runTool(callbackCall.sessionId, 'brain_progress_notify', { event_id: retry.payloadId, action: 'silent' })
    host.agents.get(callbackCall.sessionId)!.status = 'idle'
  })
})
