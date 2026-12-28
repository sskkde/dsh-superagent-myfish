/**
 * T05 (#57 / #61, docs #67): Brain callback turns never re-write an already-decided origin into the durable pending
 * queue, stale settled records self-heal on persist/restart, legal requeue/handback/aborted triggers stay recoverable,
 * and result_delivery sanitization keeps inline-code technical entities while still redacting secrets and host paths.
 */
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { KV, type PendingTriggerRecord } from '../src/kv.ts'
import type { ChannelRef, Trigger } from '../src/core/index.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

type RuntimeInternals = {
  persistPendingTrigger: (logicalSessionId: string, trigger: Trigger) => void
  pendingTriggerRecords: (logicalSessionId: string) => PendingTriggerRecord[]
  recoverPendingBrain: () => void
}

const internals = (host: Host): RuntimeInternals => host.runtime as unknown as RuntimeInternals

const OWNER = '10001'
const GROUP = '20001'
const T0 = '2026-12-27T00:00:00.000Z'
const LOGICAL_PRIVATE = `brain:private:${OWNER}`
const LOGICAL_GROUP = 'brain:group:feishu:oc_team'
const QQ_PRIVATE_CHANNEL: ChannelRef = { source: 'qq', thread: OWNER, address: { conversation_id: OWNER, kind: 'private' } }
const QQ_GROUP_CHANNEL: ChannelRef = { source: 'qq', thread: GROUP, address: { conversation_id: GROUP, kind: 'group' } }

let host: Host | undefined
afterEach(async () => {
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
const pendingRecords = (current: Host, logical: string): PendingTriggerRecord[] =>
  current.runtime.store.get<PendingTriggerRecord[]>(KV.router.pendingTriggers(logical)) ?? []
const allPending = (current: Host): PendingTriggerRecord[] => current.runtime.store.keys(KV.router.pendingTriggers.prefix)
  .flatMap(key => current.runtime.store.get<PendingTriggerRecord[]>(key) ?? [])

function triggerOf(id: string, opts: { group?: boolean; text?: string } = {}): Trigger {
  const group = opts.group === true
  const channel = group ? QQ_GROUP_CHANNEL : QQ_PRIVATE_CHANNEL
  return {
    id, source: 'qq', threads: [{ source: 'qq', id: channel.thread }],
    actor: { source: 'qq', id: OWNER }, human: true, addressed: group ? 'mention' : 'direct',
    at: T0, text: opts.text ?? '执行任务', channel, meta: {},
  }
}

function markAccepted(current: Host, trigger: Trigger, ticketId: string): void {
  current.runtime.store.triggers.saveDisposition(trigger.id, {
    fanout: [ticketId], decisionId: `decision-${ticketId}`, at: T0,
  })
}

function ticketExecution(current: Host) {
  return {
    backend: 'local' as const, project: 'general', directory: join(current.directory, 'general'),
    tier: 'read-only' as const, baseTier: 'read-only' as const, tierSource: 'global' as const,
    tierRevision: 't', projectRevision: 'p', name: 'general', assignment: '',
  }
}

/** A delegated local ticket whose accepted origin is settled, ready for a real `engine.report` callback round trip. */
function seedRunningTicket(current: Host, id: string): { ticketId: string; assignmentId: string; trigger: Trigger } {
  const trigger = triggerOf(`qq-event-${id}`)
  current.runtime.store.triggers.save(trigger)
  const ticketId = `ticket-${id}`
  markAccepted(current, trigger, ticketId)
  const assignmentId = `assignment-${id}`
  const ticket = {
    id: ticketId, title: `ticket ${id}`, decisionId: `decision-${ticketId}`,
    mandate: { strength: 'explicit', policyVersion: 'p1', basis: { via: 'addressed', addressed: 'direct' },
      actor: { source: 'qq', id: OWNER }, scope: `qq:private:${OWNER}` },
    channels: [trigger.channel],
    assignments: [{ id: assignmentId, state: 'running', createdAt: T0, startedAt: T0, mode: 'delegated' }],
    inputs: [], undelivered: [], createdAt: T0, updatedAt: T0,
    origin: { triggerId: trigger.id, triggerIds: [trigger.id] }, ledgerRevision: 1,
    taskChannel: QQ_PRIVATE_CHANNEL, execution: ticketExecution(current),
  }
  current.runtime.store.tickets.save(ticket as never)
  return { ticketId, assignmentId, trigger }
}

/** A delegated local ticket whose accepted origin is settled; `summaryOnly` omits the document body. */
function seedReadyTicket(current: Host, id: string, text: string, opts: { group?: boolean; summaryOnly?: boolean; deliveryMode?: 'chat' | 'file' } = {}): {
  ticketId: string; trigger: Trigger
} {
  const group = opts.group === true
  const trigger = triggerOf(`qq-event-${id}`, { group })
  current.runtime.store.triggers.save(trigger)
  const ticketId = `ticket-${id}`
  markAccepted(current, trigger, ticketId)
  const assignmentId = `assignment-${id}`
  const at2 = '2026-12-27T00:00:05.000Z'
  const ticket = {
    id: ticketId, title: `ticket ${id}`, decisionId: `decision-${ticketId}`,
    mandate: { strength: 'explicit', policyVersion: 'p1', basis: { via: 'addressed', addressed: group ? 'mention' : 'direct' },
      actor: { source: 'qq', id: OWNER }, scope: group ? `qq:group:${GROUP}` : `qq:private:${OWNER}` },
    channels: [trigger.channel],
    assignments: [{ id: assignmentId, state: 'ended', createdAt: T0, startedAt: T0, endedAt: at2, mode: 'delegated',
      report: opts.summaryOnly === true
        ? { state: 'ready', summary: text, at: at2, revision: 1 }
        : { state: 'ready', summary: 'done', at: at2, revision: 1, document: { kind: 'result', body: text, artifacts: [] } } }],
    inputs: [], undelivered: [], createdAt: T0, updatedAt: T0,
    origin: { triggerId: trigger.id, triggerIds: [trigger.id] }, ledgerRevision: 1,
    ...(opts.deliveryMode === undefined ? {} : { deliveryMode: opts.deliveryMode }),
    ...(group ? {} : { taskChannel: QQ_PRIVATE_CHANNEL }),
    execution: ticketExecution(current),
    ended: { at: at2, by: 'executor', outcome: 'completed' },
  }
  current.runtime.store.tickets.save(ticket as never)
  const runtime = current.runtime as unknown as {
    onArtifactPublished(info: { ticketId: string; manifestId: string; manifestRevision: number; filename: string; bytes: number; packageSha256: string }): void
  }
  runtime.onArtifactPublished({ ticketId, manifestId: `manifest-${id}`, manifestRevision: 1,
    filename: 'report.md', bytes: 128, packageSha256: 'a'.repeat(64) })
  return { ticketId, trigger }
}

async function callbackSession(current: Host, ticketId: string): Promise<{ session: string; prompt: string; eventId: string }> {
  await until(() => traces(current, 'brain-callback-enqueued').some(entry => entry.ticketId === ticketId))
  const queued = traces(current, 'brain-callback-enqueued').find(entry => entry.ticketId === ticketId)!
  const eventId = String(queued.eventId)
  const matches = (call: { sessionId: string; text: string }): boolean => call.sessionId.startsWith('role-')
    && call.text.includes('Trusted Worker callback') && call.text.includes(ticketId)
  await until(() => current.deliveries.mock.calls.some(([call]) => matches(call)))
  const call = current.deliveries.mock.calls.map(([item]) => item).find(matches)!
  return { session: call.sessionId, prompt: call.text, eventId }
}

async function finishCallback(current: Host, session: string, eventId: string, action: 'silent' | 'notify'): Promise<void> {
  await current.runTool(session, 'brain_progress_notify', { event_id: eventId, action })
  current.agents.get(session)!.status = 'idle'
  await until(() => traces(current, 'brain-callback-done').some(entry => entry.eventId === eventId))
}

async function brainPromptFor(current: Host, needle: string): Promise<{ session: string; prompt: string }> {
  await until(() => current.deliveries.mock.calls.some(([call]) => call.sessionId.startsWith('role-') && call.text.includes(needle)))
  const call = current.deliveries.mock.calls.map(([item]) => item).find(item => item.sessionId.startsWith('role-') && item.text.includes(needle))!
  return { session: call.sessionId, prompt: call.text }
}

async function dialogueResultPrompt(current: Host): Promise<{ session: string; prompt: string }> {
  await until(() => current.deliveries.mock.calls.some(([call]) => call.text.includes('本轮是任务结果交付')))
  const call = current.deliveries.mock.calls.map(([item]) => item).find(item => item.text.includes('本轮是任务结果交付'))!
  return { session: call.sessionId, prompt: call.text }
}

describe('#57 Brain callback turns and durable pending triggers', () => {
  it('leaves no pending origin after a Worker report callback completes', async () => {
    host = await startRuntime(undefined, { local: true })
    setRoleCore(host)
    const seeded = seedRunningTicket(host, 'report-callback')
    host.runtime.engine.report({ ticketId: seeded.ticketId, assignmentId: seeded.assignmentId, ownerEpoch: 1 },
      { state: 'blocked', summary: 'need input' })
    const callback = await callbackSession(host, seeded.ticketId)
    expect(callback.prompt).toContain('brain_progress_notify')
    await finishCallback(host, callback.session, callback.eventId, 'silent')
    expect(allPending(host).some(record => record.triggerId === seeded.trigger.id)).toBe(false)
    expect(host.runtime.store.get(KV.router.pendingTriggers(LOGICAL_PRIVATE))).toBeUndefined()
  })

  it('leaves no pending origin after a result_delivery callback completes', async () => {
    host = await startRuntime(undefined, { local: true })
    setRoleCore(host)
    const seeded = seedReadyTicket(host, 'result-callback', '结论：测试通过。')
    const callback = await callbackSession(host, seeded.ticketId)
    expect(callback.prompt).toContain('"result_delivery":true')
    await finishCallback(host, callback.session, callback.eventId, 'silent')
    expect(allPending(host).some(record => record.triggerId === seeded.trigger.id)).toBe(false)
    expect(host.runtime.store.get(KV.router.pendingTriggers(LOGICAL_PRIVATE))).toBeUndefined()
  })

  it('leaves no pending origin after a file-gated callback completes', async () => {
    host = await startRuntime(undefined, { local: true })
    setRoleCore(host)
    const seeded = seedReadyTicket(host, 'gated-callback', '结'.repeat(1500), { deliveryMode: 'file' })
    const callback = await callbackSession(host, seeded.ticketId)
    expect(callback.prompt).toContain('"gated_file":true')
    await finishCallback(host, callback.session, callback.eventId, 'silent')
    expect(allPending(host).some(record => record.triggerId === seeded.trigger.id)).toBe(false)
    expect(host.runtime.store.get(KV.router.pendingTriggers(LOGICAL_PRIVATE))).toBeUndefined()
  })

  it('self-heals a settled stale record on restart without re-enqueueing the origin', async () => {
    host = await startRuntime(undefined, { local: true, keep: true })
    setRoleCore(host)
    const trigger = triggerOf('settled-restart')
    host.runtime.store.triggers.save(trigger)
    markAccepted(host, trigger, 'ticket-settled-restart')
    host.runtime.store.set(KV.router.pendingTriggers(LOGICAL_PRIVATE), [{ triggerId: trigger.id, at: trigger.at, attempts: 0 }])
    const directory = host.directory
    await host.stop()
    host = await startRuntime(undefined, { directory, keep: true, local: true })
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(host.runtime.store.get(KV.router.pendingTriggers(LOGICAL_PRIVATE))).toBeUndefined()
    expect(traces(host, 'brain-enqueued').some(entry =>
      Array.isArray(entry.triggerIds) && entry.triggerIds.includes(trigger.id))).toBe(false)
    expect(host.deliveries.mock.calls.some(([call]) => call.text.includes(trigger.id))).toBe(false)
  })

  it('sweeps a settled stale record before batching the next new message', async () => {
    host = await startRuntime(undefined, { local: true })
    setRoleCore(host)
    const stale = feishu('5701', '@bot 已裁决旧消息')
    host.runtime.store.triggers.save(stale)
    host.runtime.store.triggers.saveDisposition(stale.id, { fanout: [], decisionId: 'decision-stale', at: T0 })
    host.runtime.store.set(KV.router.pendingTriggers(LOGICAL_GROUP), [{ triggerId: stale.id, at: stale.at, attempts: 0 }])
    const fresh = feishu('5702', '@bot 新消息')
    host.runtime.receive(fresh)
    host.runtime.afterReceive(fresh, { action: 'brain', reason: 'ADDRESSED', ticketId: null, needsClarification: false })
    const prompt = await brainPromptFor(host, fresh.id)
    expect(prompt.prompt).toContain(fresh.id)
    expect(prompt.prompt).not.toContain(stale.id)
    expect(pendingRecords(host, LOGICAL_GROUP).map(record => record.triggerId)).toEqual([fresh.id])
    expect(await host.runTool(prompt.session, 'brain_decide', { trigger_id: fresh.id, kind: 'ignore', reason: 'not needed' }))
      .toMatchObject({ decision: 'ignore' })
    host.agents.get(prompt.session)!.status = 'idle'
    await until(() => host!.runtime.store.get(KV.router.pendingTriggers(LOGICAL_GROUP)) === undefined)
  })

  it('keeps a requeued trigger while sweeping settled stale records', async () => {
    host = await startRuntime(undefined, { local: true })
    const requeued = feishu('5711', '@bot 待复评')
    const settled = feishu('5712', '@bot 已裁决')
    host.runtime.store.triggers.saveDisposition(requeued.id, {
      fanout: [], decisionId: 'decision-old', requeued: true, at: T0,
    })
    host.runtime.store.triggers.saveDisposition(settled.id, { fanout: [], decisionId: 'decision-settled', at: T0 })
    host.runtime.store.set(KV.router.pendingTriggers(LOGICAL_GROUP), [
      { triggerId: requeued.id, at: requeued.at, attempts: 0 },
      { triggerId: settled.id, at: settled.at, attempts: 0 },
    ])
    internals(host).recoverPendingBrain()
    expect(pendingRecords(host, LOGICAL_GROUP).map(record => record.triggerId)).toEqual([requeued.id])
  })

  it('still recovers an undecided trigger that has no Decision (abnormal abort)', async () => {
    host = await startRuntime(undefined, { local: true })
    setRoleCore(host)
    const trigger = feishu('5721', '@bot 异常中止')
    host.runtime.store.triggers.save(trigger)
    host.runtime.store.triggers.saveDisposition(trigger.id, { fanout: [], evalId: 'eval-aborted', at: T0 })
    host.runtime.store.set(KV.router.pendingTriggers(LOGICAL_GROUP), [{ triggerId: trigger.id, at: trigger.at, attempts: 0 }])
    internals(host).recoverPendingBrain()
    const prompt = await brainPromptFor(host, trigger.id)
    expect(prompt.prompt).toContain(trigger.id)
    expect(await host.runTool(prompt.session, 'brain_decide', { trigger_id: trigger.id, kind: 'ignore', reason: 'not needed' }))
      .toMatchObject({ decision: 'ignore' })
    host.agents.get(prompt.session)!.status = 'idle'
    await until(() => host!.runtime.store.get(KV.router.pendingTriggers(LOGICAL_GROUP)) === undefined)
  })

  it('keeps a pending record while a worker handback ticket is still unresolved', async () => {
    host = await startRuntime(undefined, { local: true })
    const trigger = feishu('5731', '@bot 交回工单')
    host.runtime.store.triggers.save(trigger)
    const liveTicketId = 'ticket-handback-live'
    host.runtime.store.tickets.save({ id: liveTicketId, assignments: [] } as never)
    host.runtime.store.triggers.saveDisposition(trigger.id, {
      fanout: [liveTicketId], decisionId: 'decision-before-handback',
      handbacks: [{ ticketId: liveTicketId, reason: 'beyond this ticket', at: T0 }], at: T0,
    })
    host.runtime.store.set(KV.router.pendingTriggers(LOGICAL_GROUP), [{ triggerId: trigger.id, at: trigger.at, attempts: 0 }])
    const other = feishu('5732', '@bot 另一条')
    internals(host).persistPendingTrigger(LOGICAL_GROUP, other)
    expect(pendingRecords(host, LOGICAL_GROUP).map(record => record.triggerId)).toEqual([trigger.id, other.id])
  })
})

describe('#61 result_delivery sanitization', () => {
  it('keeps inline-code entities in the private result_delivery payload while redacting secrets and paths', async () => {
    host = await startRuntime(undefined, { local: true })
    setRoleCore(host)
    const apiKey = ['sk', 'demo0123456789'].join('-')
    const text = '设备 `nas-2`（型号 `DS920+`，版本 `v1.2.3`，服务 `nginx`）在线，局域网 IP `192.168.50.23`；'
      + '令牌 `' + apiKey + '`，配置在 `/srv/demo/app/config.json`。'
    const seeded = seedReadyTicket(host, 'private-sanitize', text)
    const callback = await callbackSession(host, seeded.ticketId)
    expect(callback.prompt).toContain('`nas-2`')
    expect(callback.prompt).toContain('`DS920+`')
    expect(callback.prompt).toContain('`v1.2.3`')
    expect(callback.prompt).toContain('`nginx`')
    expect(callback.prompt).toContain('`192.168.50.23`')
    expect(callback.prompt).toContain('[redacted]')
    expect(callback.prompt).toContain('[path]')
    expect(callback.prompt).not.toContain(apiKey)
    expect(callback.prompt).not.toContain('/srv/demo')
    expect(callback.prompt).not.toContain('[command]')
    await finishCallback(host, callback.session, callback.eventId, 'notify')
    const dialogue = await dialogueResultPrompt(host)
    expect(dialogue.prompt).toContain('`nas-2`')
    expect(dialogue.prompt).toContain('`DS920+`')
    expect(dialogue.prompt).toContain('`192.168.50.23`')
    expect(dialogue.prompt).toContain('[redacted]')
    expect(dialogue.prompt).toContain('[path]')
    expect(dialogue.prompt).not.toContain(apiKey)
    expect(dialogue.prompt).not.toContain('/srv/demo')
    expect(dialogue.prompt).not.toContain('[command]')
    expect(await host.runTool(dialogue.session, 'send_bubble', { text: '设备运行正常。', pause_ms: 0 })).toMatchObject({ ok: true })
    expect(await host.runTool(dialogue.session, 'finish_turn', { mode: 'done' })).toMatchObject({ ok: true })
    host.agents.get(dialogue.session)!.status = 'idle'
  })

  it('tightens group result_delivery payloads for private hosts, LAN addresses and credentials', async () => {
    host = await startRuntime(undefined, { local: true })
    setRoleCore(host)
    const apiKey = ['sk', 'demo0123456789'].join('-')
    const text = '主机 `nas-2`，型号 `DXP4800`，版本 `v1.2.3`，服务 `nginx`，内网 IP `192.168.50.23`，'
      + '公网 `203.0.113.10`，站点 `github.com`；令牌 `' + apiKey + '`，路径 `/srv/demo/app.json`。'
    const seeded = seedReadyTicket(host, 'group-sanitize', text, { group: true })
    const callback = await callbackSession(host, seeded.ticketId)
    expect(callback.prompt).toContain('[redacted]')
    expect(callback.prompt).toContain('`DXP4800`')
    expect(callback.prompt).toContain('`v1.2.3`')
    expect(callback.prompt).toContain('`nginx`')
    expect(callback.prompt).toContain('`203.0.113.10`')
    expect(callback.prompt).toContain('`github.com`')
    expect(callback.prompt).toContain('[path]')
    expect(callback.prompt).not.toContain('nas-2')
    expect(callback.prompt).not.toContain('192.168.50.23')
    expect(callback.prompt).not.toContain(apiKey)
    expect(callback.prompt).not.toContain('/srv/demo')
    await finishCallback(host, callback.session, callback.eventId, 'notify')
    const dialogue = await dialogueResultPrompt(host)
    expect(dialogue.prompt).not.toContain('nas-2')
    expect(dialogue.prompt).not.toContain('192.168.50.23')
    expect(dialogue.prompt).not.toContain(apiKey)
    expect(dialogue.prompt).not.toContain('/srv/demo')
    expect(dialogue.prompt).toContain('`DXP4800`')
    expect(await host.runTool(dialogue.session, 'send_bubble', { text: '设备状态正常。', pause_ms: 0 })).toMatchObject({ ok: true })
    expect(await host.runTool(dialogue.session, 'finish_turn', { mode: 'done' })).toMatchObject({ ok: true })
    host.agents.get(dialogue.session)!.status = 'idle'
  })

  it('keeps inline-code entities in a file-gated summary while redacting credentials', async () => {
    host = await startRuntime(undefined, { local: true })
    setRoleCore(host)
    const apiKey = ['sk', 'demo0123456789'].join('-')
    const text = '设备 `nas-2` 检查完成，令牌 `' + apiKey + '`。' + '结'.repeat(1200)
    const seeded = seedReadyTicket(host, 'gated-sanitize', text, { deliveryMode: 'file', summaryOnly: true })
    const callback = await callbackSession(host, seeded.ticketId)
    expect(callback.prompt).toContain('"gated_file":true')
    expect(callback.prompt).toContain('nas-2')
    expect(callback.prompt).toContain('[redacted]')
    expect(callback.prompt).not.toContain(apiKey)
    expect(callback.prompt).not.toContain('[command]')
    await finishCallback(host, callback.session, callback.eventId, 'silent')
  })
})
