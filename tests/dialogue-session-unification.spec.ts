/**
 * docs #74 (#71): Dialogue keeps only channel/audience, role and generation isolation. One physical DSH Session serves
 * chat, acknowledgements, result delivery, sealed-document notices and follow-ups within a generation; private/group and
 * different-group conversations stay isolated, E03 still fences and cuts a new generation, and Outbox delivery checks
 * accept both the new unified receipts and the legacy task-bound in-flight receipts.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  key, type ChannelRef, type DialogueRoleDeliveryBinding, type OutboundMessage, type Ticket, type Trigger,
} from '../src/core/index.ts'
import { currentWorkerSessionId } from '../src/executor/dsh.ts'
import { SettingsSchema } from '../src/policy.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

const OWNER = '10001'
const GROUP_A = '20001'
const GROUP_B = '30002'
const T0 = '2026-12-28T00:00:00.000Z'
const LOGICAL_PRIVATE = `dialogue:private:${OWNER}`
const privateChannel: ChannelRef = { source: 'qq', thread: OWNER, address: { conversation_id: OWNER, kind: 'private' } }
const groupChannel = (id: string): ChannelRef => ({ source: 'qq', thread: id, address: { conversation_id: id, kind: 'group' } })

let h: Host | undefined
afterEach(async () => {
  if (h !== undefined) {
    const host = h
    // Settle any still-open role turns so their idle watchdog timers are cleared before shutdown.
    for (let round = 0; round < 6; round += 1) {
      const running = [...host.agents.entries()].filter(([id, agent]) => id.startsWith('role-') && agent.status !== 'idle')
      if (running.length === 0) break
      for (const [, agent] of running) agent.status = 'idle'
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    await new Promise(resolve => setTimeout(resolve, 20))
    await host.stop()
    h = undefined
  }
  vi.restoreAllMocks()
})

const roleCore = (input: { role: 'brain' | 'dialogue'; audience: 'group' | 'private' | 'task'; at: string }) => ({
  revision: `core-${input.role}-${input.audience}`,
  personaRevision: 'p1', diaryRevision: 'd1', moodRevision: 'm1', moodAsOf: null as string | null,
  audience: input.audience === 'group' ? 'group' as const : input.audience === 'private' ? 'owner_private' as const : 'task_private' as const,
  diary: [], sections: [{ id: 'identity', text: 'session unification role prompt' }],
})
const setRoleCore = (host: Host): void => {
  host.runtime.setCoreSource(() => ({ revision: 'stub-core', snapshot: roleCore,
    management: { parse: () => ({ ok: false as const, code: 'NOT_A_COMMAND' }), execute: async () => ({ ok: false as const, code: 'NOT_A_COMMAND' }) } }))
}
const until = async (predicate: () => boolean): Promise<void> => {
  await vi.waitFor(() => { expect(predicate()).toBe(true) }, { timeout: 5_000, interval: 20 })
}

/** Owner-private QQ is the only source the assertions accept, and legacy Dialogue keeps the two-message drive below simple. */
function configureHost(host: Host): void {
  const settings = host.runtime.store.settings()
  host.runtime.store.saveSettings(SettingsSchema.parse({ ...settings,
    dialogue: { ...settings.dialogue, toolLoopEnabled: false, debounceCoalesceMs: 0, debounceMaxWaitMs: 0 },
    policy: { ...settings.policy, sources: { ...settings.policy.sources, qq: { allowed: [{ id: OWNER, name: 'Owner' }] } } } }))
}

function qqTrigger(id: string, text: string, channel: ChannelRef): Trigger {
  return {
    id, source: 'qq', threads: [{ source: 'qq', id: channel.thread }],
    actor: { source: 'qq', id: OWNER }, human: true,
    addressed: channel.address.kind === 'private' ? 'direct' : 'mention',
    at: T0, text, channel, privateChannel, meta: { event_key: id },
  }
}

function mandate(channel: ChannelRef) {
  return {
    strength: 'explicit' as const, policyVersion: 'p1',
    basis: { via: 'addressed' as const, addressed: channel.address.kind === 'private' ? 'direct' as const : 'mention' as const },
    actor: { source: 'qq', id: OWNER },
    scope: `qq:${channel.address.kind}:${channel.thread}`,
  }
}

function seedRunningTicket(host: Host, ticketId: string, channel: ChannelRef): Trigger {
  const trigger = qqTrigger(`origin-${ticketId}`, '帮我处理一件事', channel)
  host.runtime.store.triggers.save(trigger)
  const assignmentId = `assignment-${ticketId}`
  const ticket = {
    id: ticketId, title: `Ticket ${ticketId}`, decisionId: `decision-${ticketId}`,
    mandate: mandate(channel), channels: [channel],
    assignments: [{ id: assignmentId, state: 'running' as const, createdAt: T0, startedAt: T0, mode: 'delegated' as const }],
    inputs: [], undelivered: [], createdAt: T0, updatedAt: T0,
    origin: { triggerId: trigger.id, triggerIds: [trigger.id] }, ledgerRevision: 1,
  } as unknown as Ticket
  host.runtime.store.tickets.save(ticket)
  return trigger
}

function seedReadyTicket(host: Host, ticketId: string, channel: ChannelRef, body: string): Ticket {
  const trigger = qqTrigger(`origin-${ticketId}`, '总结一下结果', channel)
  host.runtime.store.triggers.save(trigger)
  const assignmentId = `assignment-${ticketId}`
  const report = {
    state: 'ready' as const, summary: 'done', at: T0, revision: 1,
    document: { kind: 'result' as const, body, artifacts: [] },
  }
  const ticket = {
    id: ticketId, title: `Ticket ${ticketId}`, decisionId: `decision-${ticketId}`,
    mandate: mandate(channel), channels: [channel],
    assignments: [{ id: assignmentId, state: 'ended' as const, createdAt: T0, startedAt: T0, endedAt: T0,
      mode: 'delegated' as const, report }],
    inputs: [], undelivered: [], createdAt: T0, updatedAt: T0,
    origin: { triggerId: trigger.id, triggerIds: [trigger.id] }, ledgerRevision: 1,
    taskChannel: channel, deliveryMode: 'chat' as const,
    ended: { at: T0, by: 'executor' as const, outcome: 'completed' as const },
  } as unknown as Ticket
  host.runtime.store.tickets.save(ticket)
  return ticket
}

function seedDirectTicket(host: Host, ticketId: string, channel: ChannelRef): Ticket {
  const trigger = qqTrigger(`origin-${ticketId}`, '直接执行一件事', channel)
  host.runtime.store.triggers.save(trigger)
  const assignmentId = `assignment-${ticketId}`
  const ticket = {
    id: ticketId, title: `Ticket ${ticketId}`, decisionId: `decision-${ticketId}`,
    mandate: mandate(channel), channels: [channel],
    assignments: [{ id: assignmentId, state: 'running' as const, createdAt: T0, startedAt: T0, mode: 'direct' as const }],
    inputs: [], undelivered: [], createdAt: T0, updatedAt: T0,
    origin: { triggerId: trigger.id, triggerIds: [trigger.id] }, ledgerRevision: 1,
  } as unknown as Ticket
  host.runtime.store.tickets.save(ticket)
  return ticket
}

function internals(host: Host) {
  return host.runtime as unknown as {
    onArtifactPublished(info: {
      ticketId: string; manifestId: string; manifestRevision: number; filename: string; bytes: number; packageSha256: string
    }): void
    enqueueTicketAck(ticketId: string): void
    enqueueTaskNotice(ticket: Ticket, channel: ChannelRef, filename: string, intentId: string): void
    validateDialogueDelivery(binding: DialogueRoleDeliveryBinding, message: OutboundMessage): boolean
  }
}

/** Drive one legacy Dialogue turn: each turn asks once, regenerates once, then records its Outbox receipt. */
async function driveLegacyDialogueTurn(host: Host, sessionId: string, receiptId: string): Promise<void> {
  for (let round = 0; round < 8; round += 1) {
    if (host.runtime.store.receipts.get(receiptId) !== undefined) return
    const agent = host.agents.get(sessionId)
    if (agent?.status === 'running') { agent.status = 'idle'; continue }
    await until(() => host.runtime.store.receipts.get(receiptId) !== undefined
      || host.agents.get(sessionId)?.status === 'running')
  }
  await until(() => host.runtime.store.receipts.get(receiptId) !== undefined)
}

const dialogueKeyOf = (host: Host, logical: string): readonly unknown[] | undefined => {
  const keyName = host.runtime.roleSessions.keys().find(candidate => candidate.includes(JSON.stringify(logical)))
  return keyName === undefined ? undefined : JSON.parse(keyName) as unknown[]
}

describe('Dialogue physical session unification (#71)', () => {
  it('reuses one unified Dialogue agentSessionId for chat, ack, result_delivery, a sealed-document notice and follow-up', async () => {
    const host = await startRuntime(undefined, { local: true })
    h = host
    setRoleCore(host)
    configureHost(host)
    const api = internals(host)

    const chat = qqTrigger('unify-chat-1', '今天辛苦了', privateChannel)
    host.runtime.receive(chat)
    host.runtime.afterReceive(chat, { action: 'dialogue', reason: 'chat', ticketId: null, needsClarification: false })
    await until(() => host.runtime.roleSessions.agentSessionIdOf(LOGICAL_PRIVATE) !== undefined)
    const dialogueSession = host.runtime.roleSessions.agentSessionIdOf(LOGICAL_PRIVATE)!
    await driveLegacyDialogueTurn(host, dialogueSession, `dialogue:${chat.id}`)

    const ackTrigger = seedRunningTicket(host, 'ticket-unify-ack', privateChannel)
    api.enqueueTicketAck('ticket-unify-ack')
    await driveLegacyDialogueTurn(host, dialogueSession, `ack:${ackTrigger.id}`)

    const longBody = '结论：统一会话结果。' + '详细说明。'.repeat(220)
    const ticket = seedReadyTicket(host, 'ticket-unify-result', privateChannel, longBody)
    api.onArtifactPublished({ ticketId: ticket.id, manifestId: 'manifest-unify-result', manifestRevision: 1,
      filename: 'report.md', bytes: 2048, packageSha256: 'a'.repeat(64) })
    await until(() => host.deliveries.mock.calls.some(([call]) => call.sessionId.startsWith('role-') && call.text.includes('result_text')))
    const brainCall = host.deliveries.mock.calls.map(([call]) => call)
      .find(call => call.sessionId.startsWith('role-') && call.text.includes('result_text'))!
    const brain = brainCall.sessionId
    const eventId = `result:${ticket.id}:1`
    await host.runTool(brain, 'brain_progress_notify', { event_id: eventId, action: 'notify' })
    host.agents.get(brain)!.status = 'idle'
    await until(() => host.deliveries.mock.calls.some(([call]) => call.sessionId === dialogueSession
      && call.text.includes('本轮是任务结果交付')))
    await driveLegacyDialogueTurn(host, dialogueSession, `result-delivery:${eventId}`)

    const noticeIntent = 'intent-unify-doc'
    api.enqueueTaskNotice(ticket, privateChannel, 'report.md', noticeIntent)
    await driveLegacyDialogueTurn(host, dialogueSession, key('artifact-notice', noticeIntent))

    const follow = qqTrigger('unify-chat-2', '刚才那个怎么样了', privateChannel)
    host.runtime.receive(follow)
    host.runtime.afterReceive(follow, { action: 'dialogue', reason: 'chat', ticketId: null, needsClarification: false })
    await driveLegacyDialogueTurn(host, dialogueSession, `dialogue:${follow.id}`)

    const receipts = [
      host.runtime.store.receipts.get(`dialogue:${chat.id}`),
      host.runtime.store.receipts.get(`ack:${ackTrigger.id}`),
      host.runtime.store.receipts.get(`result-delivery:${eventId}`),
      host.runtime.store.receipts.get(key('artifact-notice', noticeIntent)),
      host.runtime.store.receipts.get(`dialogue:${follow.id}`),
    ]
    for (const receipt of receipts) {
      expect(receipt).toBeDefined()
      expect(receipt!.roleSession).toMatchObject({
        role: 'dialogue', logicalSessionId: LOGICAL_PRIVATE, purpose: 'chat', generation: 1,
        audience: 'private', agentSessionId: dialogueSession,
      })
      expect(receipt!.roleSession!.taskRef).toBeUndefined()
    }
    expect(dialogueKeyOf(host, LOGICAL_PRIVATE)).toEqual([LOGICAL_PRIVATE, 'dialogue', 'chat', 1, 'private', null])
  })

  it('keeps private, group and different-group Dialogue sessions physically isolated', async () => {
    const host = await startRuntime()
    h = host
    setRoleCore(host)
    configureHost(host)
    const cases = [
      { logical: LOGICAL_PRIVATE, trigger: qqTrigger('iso-private', '你好', privateChannel) },
      { logical: `dialogue:group:${GROUP_A}`, trigger: qqTrigger('iso-group-a', '大家好', groupChannel(GROUP_A)) },
      { logical: `dialogue:group:${GROUP_B}`, trigger: qqTrigger('iso-group-b', '大家好', groupChannel(GROUP_B)) },
    ]
    const sessions: string[] = []
    for (const item of cases) {
      host.runtime.receive(item.trigger)
      host.runtime.afterReceive(item.trigger, { action: 'dialogue', reason: 'chat', ticketId: null, needsClarification: false })
      await until(() => host.runtime.roleSessions.agentSessionIdOf(item.logical) !== undefined)
      const sessionId = host.runtime.roleSessions.agentSessionIdOf(item.logical)!
      await driveLegacyDialogueTurn(host, sessionId, `dialogue:${item.trigger.id}`)
      sessions.push(sessionId)
      const receipt = host.runtime.store.receipts.get(`dialogue:${item.trigger.id}`)!
      expect(receipt.roleSession).toMatchObject({ logicalSessionId: item.logical, agentSessionId: sessionId })
    }
    expect(new Set(sessions).size).toBe(3)
    const dialogueKeys = host.runtime.roleSessions.keys().filter(keyName => keyName.includes('"dialogue:'))
    expect(dialogueKeys).toHaveLength(3)
  })

  it('fences the old Dialogue session on E03 revocation and opens a new generation session', async () => {
    const host = await startRuntime()
    h = host
    setRoleCore(host)
    configureHost(host)
    const api = internals(host)
    const first = qqTrigger('e03-chat-1', '撤回前的对话', privateChannel)
    host.runtime.receive(first)
    host.runtime.afterReceive(first, { action: 'dialogue', reason: 'chat', ticketId: null, needsClarification: false })
    await until(() => host.runtime.roleSessions.agentSessionIdOf(LOGICAL_PRIVATE) !== undefined)
    const oldSession = host.runtime.roleSessions.agentSessionIdOf(LOGICAL_PRIVATE)!
    await driveLegacyDialogueTurn(host, oldSession, `dialogue:${first.id}`)
    const oldReceipt = host.runtime.store.receipts.get(`dialogue:${first.id}`)!

    const revoked = host.runtime.revokeSourceScope(`qq:private:${OWNER}`, 'synthetic E03 withdrawal')
    expect(revoked.sessions).toBeGreaterThanOrEqual(1)
    expect(host.runtime.sessionGenerationOf(LOGICAL_PRIVATE)).toBe(2)
    expect(api.validateDialogueDelivery(oldReceipt.roleSession!, oldReceipt)).toBe(false)

    host.runtime.admission.allow(`qq:private:${OWNER}`)
    const second = qqTrigger('e03-chat-2', '撤回后的对话', privateChannel)
    host.runtime.receive(second)
    host.runtime.afterReceive(second, { action: 'dialogue', reason: 'chat', ticketId: null, needsClarification: false })
    await until(() => {
      const current = host.runtime.roleSessions.agentSessionIdOf(LOGICAL_PRIVATE)
      return current !== undefined && current !== oldSession
    })
    const newSession = host.runtime.roleSessions.agentSessionIdOf(LOGICAL_PRIVATE)!
    await driveLegacyDialogueTurn(host, newSession, `dialogue:${second.id}`)
    const newReceipt = host.runtime.store.receipts.get(`dialogue:${second.id}`)!
    expect(newSession).not.toBe(oldSession)
    expect(newReceipt.roleSession).toMatchObject({ generation: 2, agentSessionId: newSession })
    expect(api.validateDialogueDelivery(newReceipt.roleSession!, newReceipt)).toBe(true)
    const dialogueKeys = host.runtime.roleSessions.keys().filter(keyName => keyName.includes(JSON.stringify(LOGICAL_PRIVATE)))
    expect(dialogueKeys).toHaveLength(2)
    const generations = dialogueKeys.map(keyName => (JSON.parse(keyName) as unknown[])[3]).sort()
    expect(generations).toEqual([1, 2])
  })

  it('accepts unified and legacy in-flight receipts while rejecting mismatched ticket bindings', async () => {
    const host = await startRuntime()
    h = host
    setRoleCore(host)
    configureHost(host)
    const api = internals(host)
    const unified = await host.runtime.roleSessions.open({
      logicalSessionId: LOGICAL_PRIVATE, role: 'dialogue', purpose: 'chat', generation: 1, audience: 'private', at: T0,
    })
    const legacy = await host.runtime.roleSessions.open({
      logicalSessionId: LOGICAL_PRIVATE, role: 'dialogue', purpose: 'task_notice', generation: 1, audience: 'private',
      taskRef: 'ticket-old', at: T0,
    })
    const unifiedBinding: DialogueRoleDeliveryBinding = {
      role: 'dialogue', logicalSessionId: LOGICAL_PRIVATE, purpose: 'chat', generation: 1, audience: 'private',
      agentSessionId: unified.agentSessionId,
    }
    const legacyBinding: DialogueRoleDeliveryBinding = {
      role: 'dialogue', logicalSessionId: LOGICAL_PRIVATE, purpose: 'task_notice', generation: 1, audience: 'private',
      taskRef: 'ticket-old', agentSessionId: legacy.agentSessionId,
    }
    const message = (overrides: Partial<OutboundMessage> = {}): OutboundMessage => ({
      id: 'synthetic-outbox-intent', channel: privateChannel, text: 'synthetic reply', kind: 'reply', ...overrides,
    })
    // New unified receipts carry no binding.taskRef and may name their ticket in the Outbox message.
    expect(api.validateDialogueDelivery(unifiedBinding, message({ ticketId: 'ticket-new' }))).toBe(true)
    expect(api.validateDialogueDelivery(unifiedBinding, message())).toBe(true)
    // Pre-upgrade in-flight receipts keep their exact task binding and are still accepted.
    expect(api.validateDialogueDelivery(legacyBinding, message({ id: 'legacy-ok', kind: 'notice', ticketId: 'ticket-old' }))).toBe(true)
    // A legacy binding to another ticket (or no ticket) is still refused.
    expect(api.validateDialogueDelivery(legacyBinding, message({ id: 'legacy-wrong-ticket', kind: 'notice', ticketId: 'ticket-other' }))).toBe(false)
    expect(api.validateDialogueDelivery(legacyBinding, message({ id: 'legacy-no-ticket', kind: 'notice' }))).toBe(false)
    // role / generation / audience / channel / session checks remain in force.
    expect(api.validateDialogueDelivery({ ...unifiedBinding, agentSessionId: legacy.agentSessionId }, message())).toBe(false)
    expect(api.validateDialogueDelivery({ ...unifiedBinding, generation: 2 }, message())).toBe(false)
    expect(api.validateDialogueDelivery({ ...unifiedBinding, audience: 'group' }, message())).toBe(false)
    expect(api.validateDialogueDelivery(unifiedBinding, message({ channel: groupChannel(GROUP_A) }))).toBe(false)
    // The Outbox still requires a trusted execution ref for any ticket-bound intent.
    expect(() => host.runtime.outbox.send({
      id: 'ticket-bound-without-execution', channel: privateChannel, text: 'synthetic', kind: 'notice', ticketId: 'ticket-old',
    })).toThrow('EXECUTION_REF_REQUIRED')
  })

  it('keeps Brain task-execution taskRef isolation and Worker session ids unchanged', async () => {
    const host = await startRuntime()
    h = host
    setRoleCore(host)
    configureHost(host)
    const first = seedDirectTicket(host, 'task-a', privateChannel)
    const second = seedDirectTicket(host, 'task-b', privateChannel)
    const open = (ticketId: string) => host.runtime.roleSessions.open({
      logicalSessionId: `task:${ticketId}`, role: 'brain', purpose: 'task-execution', generation: 1,
      audience: 'task', taskRef: ticketId, at: T0,
    })
    const a = await open('task-a')
    const b = await open('task-b')
    expect(a.agentSessionId).not.toBe(b.agentSessionId)
    const again = await open('task-a')
    expect(again.agentSessionId).toBe(a.agentSessionId)
    expect(currentWorkerSessionId(first)).not.toBe(currentWorkerSessionId(second))
    expect(currentWorkerSessionId(first)).toBe(`worker-${first.id}-${first.assignments[0]!.id}`)
  })
})
