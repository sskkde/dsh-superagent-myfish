/**
 * D7 Step 2 (#110 / docs #120, #121): Runtime coordinator boundaries.
 *
 * Proves that the extracted coordinators are the single owners of their business facts while Runtime keeps the
 * thin orchestration surface: dispatch-intent progression lives in InboundDispatcher, queue retry/dead-letter/expiry
 * live in RoleScheduler, terminal ticket summaries are derived only from the Outbox durable receipt through
 * DeliveryCoordinator, and Brain decision/callback turns, Dialogue tool-loop turns and memory provenance live in
 * BrainCoordinator, DialogueCoordinator and MemoryCoordinator. The fault-injection cases cross Runtime, the six
 * coordinators and the durable Store/KV records.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { KV, type DispatchIntentRecord, type Key, type QueueRetryRecord, type RecentTicketSummaryRecord } from '../src/kv.ts'
import type { ChannelRef, Ticket, Trigger } from '../src/core/index.ts'
import type { BrainCallback } from '../src/app/runtime.ts'
import { InboundDispatcher } from '../src/app/coordinators/inbound-dispatcher.ts'
import { RoleScheduler } from '../src/app/coordinators/role-scheduler.ts'
import { DeliveryCoordinator } from '../src/app/coordinators/delivery-coordinator.ts'
import { BrainCoordinator } from '../src/app/coordinators/brain-coordinator.ts'
import { DialogueCoordinator } from '../src/app/coordinators/dialogue-coordinator.ts'
import { MemoryCoordinator } from '../src/app/coordinators/memory-coordinator.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

const OWNER = '10001'
const T0 = '2026-12-28T00:00:00.000Z'
const PRIVATE_CHANNEL: ChannelRef = { source: 'qq', thread: OWNER, address: { conversation_id: OWNER, kind: 'private' } }

type RuntimeInternals = {
  inboundCoordinatorInstance?: unknown
  roleSchedulerCoordinatorInstance?: unknown
  deliveryCoordinatorInstance?: unknown
  brainCoordinatorInstance?: unknown
  dialogueCoordinatorInstance?: unknown
  memoryCoordinatorInstance?: unknown
  immediateQueues: {
    enqueue: (role: 'brain' | 'dialogue', sessionId: string, item: { id: string; at: number }, lane?: string)
      => { accepted: boolean; code?: string }
  }
  brainTurn: (job: unknown) => Promise<void>
  dialogueTurn: (job: unknown) => Promise<void>
  afterReceive(trigger: Trigger, decision: { action: 'silent' | 'ticket' | 'brain' | 'dialogue' | 'deny'; reason: string; ticketId: string | null; needsClarification: boolean }): void
  enqueueBrain(trigger: Trigger, freshMessage?: boolean): void
  enqueueBrainCallback(callback: BrainCallback, origin: Trigger,
    options?: { wake?: { key: Key<unknown>; value: unknown } }): boolean
  processQueueRetry(id: string): void
  onArtifactPublished(info: { ticketId: string; manifestId: string; manifestRevision: number; filename: string; bytes: number; packageSha256: string }): void
  onDeliverySettled(info: { intentId: string; ticketId?: string; kind: 'text' | 'artifact' | 'image'; state: 'sent' | 'unknown' | 'failed'; reason?: string }): void
  recordRecentTicketSummary(ticket: Ticket, channel: ChannelRef, deliveryState: RecentTicketSummaryRecord['deliveryState'],
    input: { summary: string; filename?: string; completedAt?: string }): void
  brainProgressNotify: (session: string, args: { event_id: string; action: 'notify' | 'silent' }) => Record<string, unknown>
  enqueueBrainProgressNotice: (job: unknown, summary: string | undefined, nextAction: string | undefined, fallback: boolean,
    fallbackTrace?: string) => void
  dialogueSendBubble: (logicalSessionId: string, args: { text: string }, exec: unknown) => Promise<Record<string, unknown>>
  observeOwnerDiary: (job: unknown, inboundMessageId: string | null) => Promise<void>
  recordInboundCapture: (messageId: string, trigger: Trigger, audience: 'group' | 'private' | 'task') => void
  recordMemoryScope: (sessionId: string, input: {
    logicalSessionId: string; audience: 'group' | 'private' | 'task'; groupId?: string | null; generation?: number
  }, role?: 'brain' | 'dialogue' | 'worker') => void
}
const internals = (current: Host): RuntimeInternals => current.runtime as unknown as RuntimeInternals

let host: Host | undefined
afterEach(async () => {
  await host?.stop()
  host = undefined
  vi.restoreAllMocks()
})

function triggerOf(id: string): Trigger {
  return {
    id, source: 'qq', threads: [{ source: 'qq', id: OWNER }], actor: { source: 'qq', id: OWNER },
    human: true, addressed: 'direct' as const, at: T0, text: '你好', channel: PRIVATE_CHANNEL, meta: {},
  }
}

function intentOf(triggerId: string, state: DispatchIntentRecord['state'], createdAtMs = Date.now()): DispatchIntentRecord {
  return {
    schema_version: 1, eventKey: triggerId, triggerId, role: 'none', action: 'silent', reason: 'SILENT',
    ticketId: null, needsClarification: false, logicalSessionId: null, routeGeneration: 1, createdAtMs, state,
  }
}

function seedTicket(current: Host, id: string, report: { summary: string; body: string }): Ticket {
  const triggerId = `origin-${id}`
  current.runtime.store.triggers.save(triggerOf(triggerId))
  const ticket = {
    id, title: `Ticket ${id}`, decisionId: `decision-${id}`,
    mandate: { strength: 'explicit', policyVersion: 'p1', basis: { via: 'addressed', addressed: 'direct' },
      actor: { source: 'qq', id: OWNER }, scope: `qq:private:${OWNER}` },
    channels: [PRIVATE_CHANNEL],
    assignments: [{ id: `assignment-${id}`, state: 'ended', createdAt: T0, startedAt: T0, endedAt: T0, mode: 'delegated',
      report: { state: 'ready', summary: report.summary, at: T0, revision: 1,
        document: { kind: 'result', body: report.body, artifacts: [] } } }],
    inputs: [], undelivered: [], createdAt: T0, updatedAt: T0,
    origin: { triggerId, triggerIds: [triggerId] }, ledgerRevision: 1, taskChannel: PRIVATE_CHANNEL,
    ended: { at: T0, by: 'executor', outcome: 'completed' },
    execution: { backend: 'local', project: 'general', directory: '/tmp/general', tier: 'read-only',
      baseTier: 'read-only', tierSource: 'global', tierRevision: 't', projectRevision: 'p', name: 'general', assignment: '' },
  } as unknown as Ticket
  current.runtime.store.tickets.save(ticket)
  return ticket
}

describe('Runtime coordinator composition', () => {
  it('keeps dispatch-intent progression in InboundDispatcher and never downgrades terminal intents', async () => {
    host = await startRuntime(undefined, { local: true })
    const current = host
    const api = internals(current)

    const trigger = triggerOf('inbound-silent')
    const intentKey = KV.router.dispatchIntent(trigger.id)
    current.runtime.store.set(intentKey, intentOf(trigger.id, 'pending'))
    api.afterReceive(trigger, { action: 'silent', reason: 'SILENT', ticketId: null, needsClarification: false })
    expect(current.runtime.store.get<DispatchIntentRecord>(intentKey)).toMatchObject({ state: 'delivered' })

    const expiredTrigger = triggerOf('inbound-expired')
    const expiredKey = KV.router.dispatchIntent(expiredTrigger.id)
    current.runtime.store.set(expiredKey, intentOf(expiredTrigger.id, 'expired'))
    api.afterReceive(expiredTrigger, { action: 'silent', reason: 'SILENT', ticketId: null, needsClarification: false })
    expect(current.runtime.store.get<DispatchIntentRecord>(expiredKey)).toMatchObject({ state: 'expired' })
    expect(api.inboundCoordinatorInstance).toBeInstanceOf(InboundDispatcher)
  })

  it('routes Brain triggers and callbacks through isolated lanes owned by RoleScheduler', async () => {
    host = await startRuntime(undefined, { local: true })
    const current = host
    const api = internals(current)
    api.brainTurn = async () => {}
    const trigger = triggerOf('lane-trigger')
    current.runtime.store.triggers.save(trigger)
    const enqueue = vi.spyOn(api.immediateQueues, 'enqueue')

    api.enqueueBrain(trigger, false)
    expect(enqueue.mock.calls.some(([role, _logical, _item, lane]) => role === 'brain' && lane === 'trigger')).toBe(true)

    const callback: BrainCallback = {
      eventId: 'lane-callback', ticketId: 'ticket-lane', state: 'blocked', summary: '任务被阻塞', channel: PRIVATE_CHANNEL,
    }
    expect(api.enqueueBrainCallback(callback, trigger)).toBe(true)
    expect(enqueue.mock.calls.some(([role, _logical, _item, lane]) => role === 'brain' && lane === 'callback')).toBe(true)
    expect(api.roleSchedulerCoordinatorInstance).toBeInstanceOf(RoleScheduler)
  })
})

describe('RoleScheduler durable recovery and fault injection', () => {
  it('records a refused callback as a durable retry and re-drives it through the scheduler', async () => {
    host = await startRuntime(undefined, { local: true })
    const current = host
    const api = internals(current)
    api.brainTurn = async () => {}
    const trigger = triggerOf('retry-trigger')
    current.runtime.store.triggers.save(trigger)
    const enqueue = vi.spyOn(api.immediateQueues, 'enqueue')
      .mockReturnValue({ accepted: false, code: 'TEST_QUEUE_FULL' })
    const callback: BrainCallback = {
      eventId: 'retry-callback', ticketId: 'ticket-retry', state: 'blocked', summary: '任务被阻塞', channel: PRIVATE_CHANNEL,
    }
    const wakeKey = KV.router.brainWake(callback.eventId)
    expect(api.enqueueBrainCallback(callback, trigger, {
      wake: { key: wakeKey, value: { schema_version: 1, at: T0, kind: 'report' } },
    })).toBe(true)
    const retryId = 'brain-callback:retry-callback'
    expect(current.runtime.store.get<QueueRetryRecord>(KV.router.retryQueue(retryId))).toMatchObject({
      kind: 'brain-callback', payloadId: 'retry-callback', attempts: 1, lane: 'callback',
    })
    // D2 (#104): the wake dedupe key exists only once the refused callback has a recoverable registration.
    expect(current.runtime.store.get(wakeKey)).toBeDefined()

    enqueue.mockRestore()
    api.processQueueRetry(retryId)
    expect(current.runtime.store.get(KV.router.retryQueue(retryId))).toBeUndefined()
    const traces = current.runtime.store.keys('myfish:router:trace:')
      .map(key => current.runtime.store.get<{ kind?: string }>(key))
      .filter(entry => entry?.kind === 'brain-callback-enqueued')
    expect(traces).toHaveLength(1)
  })

  it('expires an overdue Dialogue retry and dead-letters an orphaned callback through the scheduler', async () => {
    host = await startRuntime(undefined, { local: true })
    const current = host
    const api = internals(current)
    const triggerId = 'dialogue-expired-trigger'
    const retryId = `dialogue-chat:${triggerId}`
    const old = Date.now() - 6 * 60_000
    current.runtime.store.set(KV.router.dispatchIntent(triggerId), {
      ...intentOf(triggerId, 'queued', old),
      role: 'dialogue', action: 'dialogue', reason: 'CHAT', logicalSessionId: `dialogue:private:${OWNER}`,
      dialogue: { logicalSessionId: `dialogue:private:${OWNER}`, clarification: false, bypass: false },
    } satisfies DispatchIntentRecord)
    current.runtime.store.set(KV.router.retryQueue(retryId), {
      schema_version: 1, id: retryId, kind: 'dialogue-chat', role: 'dialogue',
      logicalSessionId: `dialogue:private:${OWNER}`, payloadId: triggerId, attempts: 1, maxAttempts: 5,
      createdAtMs: old, firstFailedAtMs: old, nextRetryAtMs: Date.now(), expiresAtMs: old + 5 * 60_000,
    } satisfies QueueRetryRecord)
    api.processQueueRetry(retryId)
    expect(current.runtime.store.get<DispatchIntentRecord>(KV.router.dispatchIntent(triggerId))).toMatchObject({
      state: 'expired', detail: 'DIALOGUE_DISPATCH_WINDOW_EXPIRED',
    })
    expect(current.runtime.store.get(KV.router.retryQueue(retryId))).toBeUndefined()

    const orphanId = 'brain-callback:orphan-callback'
    current.runtime.store.set(KV.router.retryQueue(orphanId), {
      schema_version: 1, id: orphanId, kind: 'brain-callback', role: 'brain',
      logicalSessionId: `brain:private:${OWNER}`, lane: 'callback', payloadId: 'orphan-callback', payload: {},
      attempts: 1, maxAttempts: 5, createdAtMs: Date.now(), firstFailedAtMs: Date.now(), nextRetryAtMs: Date.now(),
    } satisfies QueueRetryRecord)
    api.processQueueRetry(orphanId)
    expect(current.runtime.store.get(KV.router.retryQueue(orphanId))).toBeUndefined()
    expect(current.runtime.store.get(KV.router.deadLetter(orphanId))).toMatchObject({
      reason: 'BRAIN_CALLBACK_PAYLOAD_MISSING',
    })
    expect(api.roleSchedulerCoordinatorInstance).toBeInstanceOf(RoleScheduler)
  })
})

describe('DeliveryCoordinator single fact source', () => {
  it('derives a ticket summary only from the Outbox durable receipt and never washes a terminal state', async () => {
    host = await startRuntime(undefined, { local: true })
    const current = host
    const api = internals(current)
    api.brainTurn = async () => {}
    const ticket = seedTicket(current, 'coord-summary', { summary: '结论：测试完成。', body: '结论：测试完成。' })
    const summary = (): RecentTicketSummaryRecord | undefined => current.runtime.store
      .get<RecentTicketSummaryRecord[]>(KV.router.recentTicketSummaries(`brain:private:${OWNER}`))
      ?.find(record => record.ticketId === ticket.id)

    api.onArtifactPublished({
      ticketId: ticket.id, manifestId: 'manifest-1', manifestRevision: 1, filename: 'report.md', bytes: 10,
      packageSha256: 'a'.repeat(64),
    })
    // Submission can only record `queued`; no durable Outbox receipt has settled yet.
    expect(summary()).toMatchObject({ ticketId: ticket.id, deliveryState: 'queued' })
    expect(api.deliveryCoordinatorInstance).toBeInstanceOf(DeliveryCoordinator)

    api.onDeliverySettled({ intentId: 'receipt-text', ticketId: ticket.id, kind: 'text', state: 'sent' })
    expect(summary()?.deliveryState).toBe('chat_delivered')

    api.recordRecentTicketSummary(ticket, PRIVATE_CHANNEL, 'queued', { summary: '结论：测试完成。' })
    api.onDeliverySettled({ intentId: 'receipt-file', ticketId: ticket.id, kind: 'artifact', state: 'sent' })
    expect(summary()?.deliveryState).toBe('file_sent')

    api.recordRecentTicketSummary(ticket, PRIVATE_CHANNEL, 'queued', { summary: '结论：测试完成。' })
    api.onDeliverySettled({ intentId: 'receipt-unknown', ticketId: ticket.id, kind: 'artifact', state: 'unknown' })
    expect(summary()?.deliveryState).toBe('delivery_unknown')
    // A later success receipt never rewrites an already-terminal unknown/failed summary.
    api.onDeliverySettled({ intentId: 'receipt-late', ticketId: ticket.id, kind: 'text', state: 'sent' })
    expect(summary()?.deliveryState).toBe('delivery_unknown')
  })
})

describe('Brain, Dialogue and Memory coordinator collaboration', () => {
  it('runs Brain callback progress through the Brain/Dialogue seam and refuses stale Dialogue tools without throwing', async () => {
    host = await startRuntime(undefined, { local: true })
    const current = host
    const api = internals(current)
    api.brainTurn = async () => {}
    api.dialogueTurn = async () => {}
    const trigger = triggerOf('brain-progress-trigger')
    current.runtime.store.triggers.save(trigger)
    const callback: BrainCallback = {
      eventId: 'report:progress-ticket:a:1', ticketId: 'progress-ticket', state: 'blocked', summary: '任务被阻塞', channel: PRIVATE_CHANNEL,
    }
    const job = {
      trigger, triggers: [trigger], scope: `qq:private:${OWNER}`, logicalSessionId: `brain:private:${OWNER}`,
      control: false, decisionResults: new Map(), decided: false, terminal: false, generation: 1, callback,
    }
    api.enqueueBrainProgressNotice(job, undefined, undefined, true)
    expect(api.brainCoordinatorInstance).toBeInstanceOf(BrainCoordinator)
    expect(current.runtime.store.get(KV.router.brainNotify(callback.eventId))).toMatchObject({
      kind: 'fallback', receipt_id: `brain-progress:${callback.eventId}`,
    })
    const traces = current.runtime.store.keys('myfish:router:trace:')
      .map(key => current.runtime.store.get<{ kind?: string; eventId?: string }>(key))
    expect(traces).toContainEqual(expect.objectContaining({ kind: 'brain-progress-fallback', eventId: callback.eventId }))
    // The callback tool contract is owned by BrainCoordinator even when its job already ended.
    expect(() => api.brainProgressNotify(`brain:private:${OWNER}`, { event_id: callback.eventId, action: 'notify' }))
      .toThrow('BRAIN_JOB_MISSING')

    current.runtime.noteDialogueInbound({ channel: 'private', conversationId: OWNER, mentionedBot: false, replyToBot: false, human: true })
    expect(api.dialogueCoordinatorInstance).toBeInstanceOf(DialogueCoordinator)
    await expect(api.dialogueSendBubble('dialogue:private:no-turn', { text: '你好' }, {}))
      .resolves.toMatchObject({ ok: false, code: 'DIALOGUE_TURN_NOT_ACTIVE' })
  })

  it('binds inbound provenance through MemoryCoordinator and keeps diary failures off the reply path', async () => {
    host = await startRuntime(undefined, { local: true })
    const current = host
    const api = internals(current)
    current.runtime.setManagementOwnerIdSource(() => OWNER)
    const trigger = triggerOf('memory-inbound')
    current.runtime.store.triggers.save(trigger)
    current.runtime.store.channelReceive.put({
      event_key: trigger.id, payload_sha256: 'c'.repeat(64), args_digest: '', trigger_id: trigger.id,
      audience: { kind: 'owner_private' }, received_at_ms: Date.now(),
    })
    api.recordInboundCapture('msg-memory', trigger, 'private')
    expect(api.memoryCoordinatorInstance).toBeInstanceOf(MemoryCoordinator)
    expect(current.runtime.store.get('myfish:capture:inbound:msg-memory')).toMatchObject({
      inbound_id: trigger.id, audience: 'owner_private',
    })
    // No channel-receive proof: fail closed and write no binding.
    const unbound = triggerOf('memory-unbound')
    current.runtime.store.triggers.save(unbound)
    api.recordInboundCapture('msg-unbound', unbound, 'private')
    expect(current.runtime.store.get('myfish:capture:inbound:msg-unbound')).toBeUndefined()
    // An ingestion failure is traced by the coordinator; it never rethrows into the committed reply path.
    current.runtime.setMyFishCoreSource(() => { throw new Error('TEST_CORE_FAILURE') })
    const job = {
      trigger, logicalSessionId: `dialogue:private:${OWNER}`, scope: `qq:private:${OWNER}`, audience: 'private',
      prompt: 'x', receiptId: 'dialogue:memory-inbound', kind: 'reply', captureInbound: true, generation: 1,
    }
    await api.observeOwnerDiary(job, 'msg-memory')
    const traces = current.runtime.store.keys('myfish:router:trace:')
      .map(key => current.runtime.store.get<{ kind?: string; triggerId?: string }>(key))
    expect(traces).toContainEqual(expect.objectContaining({ kind: 'diary-failed', triggerId: trigger.id }))
  })

  it('composes six separate coordinator instances behind the Runtime facade', async () => {
    host = await startRuntime(undefined, { local: true })
    const current = host
    const api = internals(current)
    api.brainTurn = async () => {}
    api.dialogueTurn = async () => {}
    const trigger = triggerOf('six-coordinator-trigger')
    current.runtime.store.triggers.save(trigger)
    current.runtime.store.set(KV.router.dispatchIntent(trigger.id), intentOf(trigger.id, 'pending'))
    api.afterReceive(trigger, { action: 'silent', reason: 'SILENT', ticketId: null, needsClarification: false })
    api.enqueueBrain(trigger, false)
    api.onDeliverySettled({ intentId: 'six-receipt', kind: 'text', state: 'sent' })
    api.enqueueBrainProgressNotice({}, undefined, undefined, false)
    current.runtime.noteDialogueInbound({ channel: 'private', conversationId: '', mentionedBot: false, replyToBot: false, human: false })
    api.recordMemoryScope('six-scope', { logicalSessionId: `brain:group:${OWNER}`, audience: 'group', groupId: OWNER })
    const instances = [
      api.inboundCoordinatorInstance, api.roleSchedulerCoordinatorInstance, api.deliveryCoordinatorInstance,
      api.brainCoordinatorInstance, api.dialogueCoordinatorInstance, api.memoryCoordinatorInstance,
    ]
    expect(instances.every(instance => instance !== undefined)).toBe(true)
    expect(new Set(instances).size).toBe(6)
    expect(api.inboundCoordinatorInstance).toBeInstanceOf(InboundDispatcher)
    expect(api.roleSchedulerCoordinatorInstance).toBeInstanceOf(RoleScheduler)
    expect(api.deliveryCoordinatorInstance).toBeInstanceOf(DeliveryCoordinator)
    expect(api.brainCoordinatorInstance).toBeInstanceOf(BrainCoordinator)
    expect(api.dialogueCoordinatorInstance).toBeInstanceOf(DialogueCoordinator)
    expect(api.memoryCoordinatorInstance).toBeInstanceOf(MemoryCoordinator)
  })
})
