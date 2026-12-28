/**
 * docs #75 (#70): colloquial Chinese notices, and the owner-private "react first, confirm by text after a bounded wait"
 * acknowledgement. Covers the reaction alternation, delay/cancel/short-circuit/fallback paths, the B03 group boundary,
 * the B6 deterministic environment acknowledgement, shutdown cleanup and all six Chinese notice prompts.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ENVIRONMENT_QUEUE_TEXT } from '../src/app/intent.ts'
import type { DialogueBridgePorts } from '../src/app/runtime.ts'
import { REACT_EMOJI_MAP } from '../src/router/dialogue-turn-control.ts'
import { SettingsSchema } from '../src/policy.ts'
import { MYFISH_TEST_DIRECTORY } from '../src/sources/myfish-test-directory.ts'
import type { ChannelRef, Ticket, Trigger } from '../src/core/index.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

const OWNER = '10001'
const GROUP = '20001'
const T0 = '2026-12-28T00:00:00.000Z'
const privateChannel: ChannelRef = { source: 'qq', thread: OWNER, address: { conversation_id: OWNER, kind: 'private' } }
const channelFor = (thread: string): ChannelRef => ({ source: 'qq', thread, address: { conversation_id: thread, kind: 'private' } })

type Internals = {
  enqueueTicketAck(ticketId: string): void
  enqueueTicketTerminal(ticketId: string, messages: readonly unknown[]): void
  enqueueTaskNotice(ticket: Ticket, channel: ChannelRef, filename: string, intentId: string): void
  enqueueApprovalStatus(trigger: Trigger, channel: ChannelRef, approvalId: string, status: 'approved' | 'rejected' | 'invalid'): void
  enqueueBrainProgressNotice(job: unknown, summary: string | undefined, nextAction: string | undefined, fallback: boolean): void
  enqueueBrainLocalProjectNotice(job: unknown, code: string): void
  enqueueResultDelivery(ticket: Ticket, channel: ChannelRef, origin: Trigger | undefined, assignment: Ticket['assignments'][number] | undefined, text: string): void
  pendingAckTimers: Map<string, ReturnType<typeof setTimeout>>
  shouldEmitDeferredAck(ticketId: string): boolean
}
const internals = (host: Host): Internals => host.runtime as unknown as Internals

const hosts: Host[] = []
afterEach(async () => {
  for (const host of hosts) {
    // Settle any still-open role turns so their idle watchdog timers are cleared before shutdown.
    for (let round = 0; round < 6; round += 1) {
      const running = [...host.agents.entries()].filter(([id, agent]) => id.startsWith('role-') && agent.status !== 'idle')
      if (running.length === 0) break
      for (const [, agent] of running) agent.status = 'idle'
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    await new Promise(resolve => setTimeout(resolve, 20))
    await host.stop()
  }
  hosts.length = 0
  vi.restoreAllMocks()
})

const until = async (predicate: () => boolean): Promise<void> => {
  await vi.waitFor(() => { expect(predicate()).toBe(true) }, { timeout: 5_000, interval: 10 })
}
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

const roleCore = (input: { role: 'brain' | 'dialogue'; audience: 'group' | 'private' | 'task'; at: string }) => ({
  revision: `core-${input.role}-${input.audience}`,
  personaRevision: 'p1', diaryRevision: 'd1', moodRevision: 'm1', moodAsOf: null as string | null,
  audience: input.audience === 'group' ? 'group' as const : input.audience === 'private' ? 'owner_private' as const : 'task_private' as const,
  diary: [], sections: [{ id: 'identity', text: 'natural ack role prompt' }],
})
const setRoleCore = (host: Host): void => {
  host.runtime.setCoreSource(() => ({ revision: 'stub-core', snapshot: roleCore,
    management: { parse: () => ({ ok: false as const, code: 'NOT_A_COMMAND' }), execute: async () => ({ ok: false as const, code: 'NOT_A_COMMAND' }) } }))
}

function configureHost(host: Host, dialogue: Record<string, unknown> = {}): void {
  const settings = host.runtime.store.settings()
  host.runtime.store.saveSettings(SettingsSchema.parse({
    ...settings,
    dialogue: { ...settings.dialogue, toolLoopEnabled: false, debounceCoalesceMs: 0, debounceMaxWaitMs: 0,
      ackDelayMs: 60, ackEmojiEnabled: true, ...dialogue },
    // The private owner is admitted by the channel policy; no group is ever an outbound target.
    policy: { ...settings.policy, sources: { ...settings.policy.sources, qq: { allowed: [{ id: OWNER, name: 'Owner' }] } } },
  }))
}

async function startHost(dialogue: Record<string, unknown> = {}): Promise<Host> {
  const host = await startRuntime()
  hosts.push(host)
  setRoleCore(host)
  configureHost(host, dialogue)
  return host
}

function installBridge(host: Host, handler: DialogueBridgePorts['sendEmojiLike']) {
  const spy = vi.fn(handler)
  host.runtime.setDialogueBridgePorts({ sendInputStatus: async () => ({ ok: true }), sendEmojiLike: spy })
  return spy
}

function qqTrigger(id: string, text: string, overrides: Partial<Trigger> = {}): Trigger {
  return {
    id, source: 'qq', threads: [{ source: 'qq', id: OWNER }],
    actor: { source: 'qq', id: OWNER }, human: true, addressed: 'direct', at: T0, text,
    channel: privateChannel, privateChannel, meta: { event_key: id, source_event_id: `msg-${id}` },
    ...overrides,
  }
}

function seedTicket(host: Host, ticketId: string, trigger: Trigger, overrides: Record<string, unknown> = {}): Ticket {
  host.runtime.store.triggers.save(trigger)
  const kind = trigger.channel?.address.kind === 'private' ? 'private' : 'group'
  const ticket = {
    id: ticketId, title: `Task ${ticketId}`, decisionId: `decision-${ticketId}`,
    mandate: {
      strength: 'explicit' as const, policyVersion: 'p1',
      basis: { via: 'addressed' as const, addressed: kind === 'private' ? 'direct' as const : 'mention' as const },
      actor: { source: 'qq', id: OWNER }, scope: `qq:${kind}:${trigger.channel?.thread ?? OWNER}`,
    },
    channels: trigger.channel === undefined ? [] : [trigger.channel],
    assignments: [{ id: `assignment-${ticketId}`, state: 'running' as const, createdAt: T0, startedAt: T0, mode: 'delegated' as const }],
    inputs: [], undelivered: [], createdAt: T0, updatedAt: T0,
    origin: { triggerId: trigger.id, triggerIds: [trigger.id] }, ledgerRevision: 1,
    ...overrides,
  } as unknown as Ticket
  host.runtime.store.tickets.save(ticket)
  return ticket
}

const delivered = (host: Host) => host.deliveries.mock.calls.map(([call]) => call)
const promptWith = (host: Host, marker: string): string | undefined => delivered(host).map(call => call.text).find(text => text.includes(marker))
const traces = (host: Host, kind: string): Record<string, unknown>[] => host.runtime.store.keys('myfish:router:trace:')
  .map(key => host.runtime.store.get<Record<string, unknown>>(key))
  .filter((entry): entry is Record<string, unknown> => entry !== undefined && entry.kind === kind)
/** D3: every notice prompt must explicitly forbid machine wording and invented facts. */
function expectNoticeConstraints(prompt: string): void {
  expect(prompt).toContain('“已排队”“任务已受理”“工单”这类机器内部说法')
  expect(prompt).toContain('仅当系统明确说明当前并发已满时')
  expect(prompt).toContain('不要编造结果、耗时、数字、路径、命令或堆栈')
}

/** Drive one legacy Dialogue turn: each turn asks once, regenerates once, then records its Outbox receipt. */
async function driveLegacyDialogueTurn(host: Host, sessionId: string, receiptId: string): Promise<void> {
  for (let round = 0; round < 8; round += 1) {
    if (host.runtime.store.receipts.get(receiptId) !== undefined) return
    const agent = host.agents.get(sessionId)
    if (agent?.status === 'running') { agent.status = 'idle'; continue }
    await until(() => host.runtime.store.receipts.get(receiptId) !== undefined || host.agents.get(sessionId)?.status === 'running')
  }
  await until(() => host.runtime.store.receipts.get(receiptId) !== undefined)
}

describe('owner-private natural acknowledgement (#70 D4)', () => {
  it('reacts with alternating ok / thumbs_up on the original message before any text', async () => {
    const host = await startHost({ ackDelayMs: 60_000 })
    const sendEmojiLike = installBridge(host, async () => ({ ok: true }))
    const api = internals(host)
    const first = qqTrigger('toggle-1', '帮我看一眼')
    const second = qqTrigger('toggle-2', '再看一眼')
    seedTicket(host, 'ticket-toggle-1', first)
    seedTicket(host, 'ticket-toggle-2', second)

    api.enqueueTicketAck('ticket-toggle-1')
    await until(() => sendEmojiLike.mock.calls.length === 1)
    api.enqueueTicketAck('ticket-toggle-2')
    await until(() => sendEmojiLike.mock.calls.length === 2)

    expect(sendEmojiLike.mock.calls.map(([payload]) => payload)).toEqual([
      { channel: 'private', conversation_id: OWNER, message_id: 'msg-toggle-1', emoji_id: REACT_EMOJI_MAP.ok },
      { channel: 'private', conversation_id: OWNER, message_id: 'msg-toggle-2', emoji_id: REACT_EMOJI_MAP.thumbs_up },
    ])
    await until(() => api.pendingAckTimers.size === 2)
    expect(traces(host, 'ack-emoji-sent')).toHaveLength(2)
    expect(traces(host, 'ack-deferred-scheduled').map(entry => entry.ticketId).sort()).toEqual(['ticket-toggle-1', 'ticket-toggle-2'])
    expect(promptWith(host, '一句自然的日常口语')).toBeUndefined()
  })

  it('cancels the deferred text confirmation when the ticket ends inside the delay window', async () => {
    const host = await startHost({ ackDelayMs: 80 })
    const sendEmojiLike = installBridge(host, async () => ({ ok: true }))
    const api = internals(host)
    const trigger = qqTrigger('end-window', '帮我处理一下')
    const ticket = seedTicket(host, 'ticket-end-window', trigger)

    api.enqueueTicketAck(ticket.id)
    await until(() => sendEmojiLike.mock.calls.length === 1 && api.pendingAckTimers.has(ticket.id))
    host.runtime.engine.endTicketByExecutor(ticket.id, 'completed')
    expect(api.pendingAckTimers.has(ticket.id)).toBe(false)
    expect(traces(host, 'ack-deferred-cancelled').some(entry => entry.ticketId === ticket.id)).toBe(true)
    await sleep(140)
    expect(host.runtime.store.receipts.get(`ack:${trigger.id}`)).toBeUndefined()
    expect(delivered(host).some(call => call.text.includes('"noticeKind":"ack"'))).toBe(false)
    expect(api.shouldEmitDeferredAck(ticket.id)).toBe(false)
  })

  it('cancels the deferred text confirmation when a result delivery supersedes it', async () => {
    const host = await startHost({ ackDelayMs: 80 })
    const sendEmojiLike = installBridge(host, async () => ({ ok: true }))
    const api = internals(host)
    const trigger = qqTrigger('result-window', '帮我出个结论')
    const ticket = seedTicket(host, 'ticket-result-window', trigger)

    api.enqueueTicketAck(ticket.id)
    await until(() => sendEmojiLike.mock.calls.length === 1 && api.pendingAckTimers.has(ticket.id))
    api.enqueueResultDelivery(ticket, privateChannel, trigger, ticket.assignments[0], '结果正文')
    expect(api.pendingAckTimers.has(ticket.id)).toBe(false)
    expect(traces(host, 'ack-deferred-cancelled').some(entry => entry.ticketId === ticket.id)).toBe(true)
    await sleep(140)
    expect(host.runtime.store.receipts.get(`ack:${trigger.id}`)).toBeUndefined()
    expect(delivered(host).some(call => call.text.includes('"noticeKind":"ack"'))).toBe(false)
  })

  it('speaks one colloquial confirmation after the delay with clipped original words and no queue wording', async () => {
    const host = await startHost({ ackDelayMs: 150 })
    const sendEmojiLike = installBridge(host, async () => ({ ok: true }))
    const api = internals(host)
    const original = 'A'.repeat(100) + 'B'.repeat(40) + 'TAIL-UNIQUE'
    const trigger = qqTrigger('delay-window', original)
    const ticket = seedTicket(host, 'ticket-delay-window', trigger)

    api.enqueueTicketAck(ticket.id)
    await until(() => sendEmojiLike.mock.calls.length === 1)
    expect(promptWith(host, '一句自然的日常口语')).toBeUndefined()
    await until(() => promptWith(host, '一句自然的日常口语') !== undefined)
    const prompt = promptWith(host, '一句自然的日常口语')!
    expect(prompt).toContain('已接手开始处理')
    expect(prompt).not.toContain('需要排队')
    expect(prompt).toContain('A'.repeat(100) + 'B'.repeat(20))
    expect(prompt).not.toContain('TAIL-UNIQUE')
    expect(prompt).toContain('"noticeKind":"ack"')
    expect(traces(host, 'ack-deferred-scheduled').some(entry => entry.ticketId === ticket.id && entry.delayMs === 150)).toBe(true)
  })

  it('re-checks liveness when the timer fires and stays silent once a report supersedes the greeting', async () => {
    const host = await startHost({ ackDelayMs: 50 })
    installBridge(host, async () => ({ ok: true }))
    const api = internals(host)
    const trigger = qqTrigger('timer-guard', '帮我处理')
    const ticket = seedTicket(host, 'ticket-timer-guard', trigger)

    api.enqueueTicketAck(ticket.id)
    await until(() => api.pendingAckTimers.has(ticket.id))
    // Bypass the explicit cancel paths: the timer's own `shouldEmitDeferredAck` re-check must catch the report.
    host.runtime.store.tickets.save({ ...ticket, assignments: [{ ...ticket.assignments[0]!, report: { state: 'blocked', at: T0, revision: 1, summary: 'blocked' } }] } as unknown as Ticket)
    await sleep(110)
    expect(api.pendingAckTimers.has(ticket.id)).toBe(false)
    expect(host.runtime.store.receipts.get(`ack:${trigger.id}`)).toBeUndefined()
    expect(delivered(host).some(call => call.text.includes('"noticeKind":"ack"'))).toBe(false)
    expect(traces(host, 'ack-deferred-cancelled').some(entry => entry.ticketId === ticket.id && entry.reason === 'state-changed')).toBe(true)
  })

  it('skips the wait and immediately reminds about the queue when the worker pool is busy', async () => {
    const host = await startHost({ ackDelayMs: 60 })
    installBridge(host, async () => ({ ok: true }))
    const api = internals(host)
    const trigger = qqTrigger('busy-ack', '帮我看一下')
    const ticket = seedTicket(host, 'ticket-busy-ack', trigger)
    // Another open ticket still waiting for a worker slot is real contention (the acknowledged ticket itself is not).
    seedTicket(host, 'ticket-busy-other', qqTrigger('busy-other', '另一件事'), {
      assignments: [{ id: 'assignment-busy-other', state: 'pending', createdAt: T0, mode: 'delegated' }],
    })

    api.enqueueTicketAck(ticket.id)
    await until(() => promptWith(host, '一句自然的日常口语') !== undefined)
    const prompt = promptWith(host, '一句自然的日常口语')!
    expect(prompt).toContain('需要排队')
    expect(prompt).not.toContain('已接手开始处理')
    expect(api.pendingAckTimers.has(ticket.id)).toBe(false)
    expect(traces(host, 'ack-deferred-skipped').some(entry => entry.ticketId === ticket.id && entry.reason === 'queue-busy')).toBe(true)
    expect(traces(host, 'ack-deferred-scheduled')).toHaveLength(0)
  })
})

describe('acknowledgement fallback and isolation', () => {
  const fallbackCases: [string, DialogueBridgePorts['sendEmojiLike']][] = [
    ['refused', async () => ({ ok: false, code: 'ACTION_GATE_RATE_LIMITED' })],
    ['thrown', async () => { throw new Error('bridge unavailable') }],
  ]
  it.each(fallbackCases)('immediately confirms in text when the reaction is %s', async (label, handler) => {
    const host = await startHost({ ackDelayMs: 60 })
    installBridge(host, handler)
    const api = internals(host)
    const trigger = qqTrigger(`fallback-${label}`, '帮我处理')
    const ticket = seedTicket(host, `ticket-fallback-${label}`, trigger)

    api.enqueueTicketAck(ticket.id)
    await until(() => promptWith(host, '一句自然的日常口语') !== undefined)
    const prompt = promptWith(host, '一句自然的日常口语')!
    expect(prompt).toContain('已接手开始处理')
    expect(api.pendingAckTimers.has(ticket.id)).toBe(false)
    expect(traces(host, 'ack-emoji-fallback').some(entry => entry.ticketId === ticket.id)).toBe(true)
    expect(traces(host, 'ack-emoji-sent')).toHaveLength(0)
  })

  it('skips the reaction for a disabled switch, a zero delay and a missing message id', async () => {
    const disabledHost = await startHost({ ackEmojiEnabled: false })
    const disabledSpy = installBridge(disabledHost, async () => ({ ok: true }))
    const disabledApi = internals(disabledHost)
    const disabledTrigger = qqTrigger('disabled-ack', '帮我处理')
    const disabledTicket = seedTicket(disabledHost, 'ticket-disabled-ack', disabledTrigger)
    disabledApi.enqueueTicketAck(disabledTicket.id)
    await until(() => promptWith(disabledHost, '一句自然的日常口语') !== undefined)
    expect(disabledSpy).not.toHaveBeenCalled()
    expect(disabledApi.pendingAckTimers.has(disabledTicket.id)).toBe(false)
    expect(traces(disabledHost, 'ack-emoji-fallback').some(entry => entry.ticketId === disabledTicket.id && entry.reason === 'ACK_EMOJI_DISABLED')).toBe(true)

    const zeroHost = await startHost({ ackDelayMs: 0 })
    const zeroSpy = installBridge(zeroHost, async () => ({ ok: true }))
    const zeroApi = internals(zeroHost)
    const zeroTrigger = qqTrigger('zero-ack', '帮我处理')
    const zeroTicket = seedTicket(zeroHost, 'ticket-zero-ack', zeroTrigger)
    zeroApi.enqueueTicketAck(zeroTicket.id)
    await until(() => zeroSpy.mock.calls.length === 1 && promptWith(zeroHost, '一句自然的日常口语') !== undefined)
    expect(zeroApi.pendingAckTimers.has(zeroTicket.id)).toBe(false)
    expect(traces(zeroHost, 'ack-deferred-skipped').some(entry => entry.ticketId === zeroTicket.id && entry.reason === 'delay-disabled')).toBe(true)

    const missingHost = await startHost({ ackDelayMs: 60 })
    const missingSpy = installBridge(missingHost, async () => ({ ok: true }))
    const missingApi = internals(missingHost)
    const missingTrigger = qqTrigger('missing-ack', '帮我处理', { meta: { event_key: 'missing-ack' } })
    const missingTicket = seedTicket(missingHost, 'ticket-missing-ack', missingTrigger)
    missingApi.enqueueTicketAck(missingTicket.id)
    await until(() => promptWith(missingHost, '一句自然的日常口语') !== undefined)
    expect(missingSpy).not.toHaveBeenCalled()
    expect(traces(missingHost, 'ack-emoji-fallback').some(entry => entry.ticketId === missingTicket.id && entry.reason === 'SOURCE_EVENT_UNAVAILABLE')).toBe(true)
  })

  it('never reacts in a group and confirms a group task only in the owner private channel', async () => {
    const host = await startHost({ ackDelayMs: 60 })
    const sendEmojiLike = installBridge(host, async () => ({ ok: true }))
    const api = internals(host)
    const groupChannel: ChannelRef = { source: 'qq', thread: `qq:group:${GROUP}`, address: { conversation_id: GROUP, kind: 'group' } }
    const trigger = qqTrigger('group-ack', 'GROUP-ONLY-CONTEXT', {
      threads: [{ source: 'qq', id: groupChannel.thread }], channel: groupChannel, privateChannel, addressed: 'mention',
    })
    const ticket = seedTicket(host, 'ticket-group-ack', trigger, { taskChannel: privateChannel })

    api.enqueueTicketAck(ticket.id)
    await until(() => promptWith(host, '一句自然的日常口语') !== undefined)
    const prompt = promptWith(host, '一句自然的日常口语')!
    expect(sendEmojiLike).not.toHaveBeenCalled()
    expect(prompt).not.toContain('GROUP-ONLY-CONTEXT')
    expect(prompt).not.toContain(GROUP)
    expect(prompt).not.toContain('需要排队')
    expect(traces(host, 'ack-deferred-scheduled')).toHaveLength(0)
    const call = delivered(host).find(item => item.text.includes('一句自然的日常口语'))!
    await driveLegacyDialogueTurn(host, call.sessionId, `ack:${trigger.id}`)
    const receipt = host.runtime.store.receipts.get(`ack:${trigger.id}`)!
    expect(receipt.channel.address.kind).toBe('private')
    expect(receipt.channel.address.conversation_id).toBe(OWNER)
    const keys = host.runtime.roleSessions.keys()
    expect(keys.some(key => key.includes('dialogue:private:'))).toBe(true)
    expect(keys.some(key => key.includes('dialogue:group:'))).toBe(false)
  })

  it('keeps the B6 non-human environment acknowledgement deterministic and reaction-free', async () => {
    const host = await startHost()
    const sendEmojiLike = installBridge(host, async () => ({ ok: true }))
    host.runtime.setChannelPolicySource(() => ({ owner_ids: [OWNER], allowed_groups: [] }))
    const api = internals(host)
    const trigger: Trigger = {
      id: `myfish-dir:sub-1:file.txt:${'a'.repeat(64)}`,
      source: MYFISH_TEST_DIRECTORY,
      threads: [{ source: MYFISH_TEST_DIRECTORY, id: '/env-source' }],
      actor: { source: MYFISH_TEST_DIRECTORY, id: 'test-directory' },
      human: false, addressed: 'direct', at: T0, text: 'Test-directory file changed',
      channel: privateChannel,
      meta: { relative_path: 'file.txt', bytes: 3, sha256: 'a'.repeat(64), rule_id: 'rule-1' },
    }
    const ticket = seedTicket(host, 'ticket-env-ack', trigger)

    api.enqueueTicketAck(ticket.id)
    const ack = host.runtime.store.receipts.get(`ack:${trigger.id}`)!
    expect(ack).toMatchObject({ kind: 'acknowledgement', text: ENVIRONMENT_QUEUE_TEXT, ticketId: ticket.id })
    expect(ack.channel.address.kind).toBe('private')
    expect(sendEmojiLike).not.toHaveBeenCalled()
    expect(api.pendingAckTimers.size).toBe(0)
    expect(host.runtime.roleSessions.keys().some(key => key.includes('dialogue:'))).toBe(false)
  })

  it('clears pending acknowledgement timers on shutdown', async () => {
    const host = await startHost({ ackDelayMs: 60_000 })
    const sendEmojiLike = installBridge(host, async () => ({ ok: true }))
    const api = internals(host)
    const trigger = qqTrigger('shutdown-ack', '帮我处理')
    const ticket = seedTicket(host, 'ticket-shutdown-ack', trigger)

    api.enqueueTicketAck(ticket.id)
    await until(() => sendEmojiLike.mock.calls.length === 1 && api.pendingAckTimers.has(ticket.id))
    await host.runtime.stop()
    expect(api.pendingAckTimers.size).toBe(0)
    await sleep(30)
    expect(api.pendingAckTimers.size).toBe(0)
  })
})

describe('colloquial Chinese notices (#70 D3)', () => {
  it('switches all six Dialogue notice prompts to colloquial Chinese while keeping the closed payloads', async () => {
    const host = await startHost({ ackEmojiEnabled: false })
    installBridge(host, async () => ({ ok: true }))
    const api = internals(host)

    // 1. acknowledgement
    const ackChannel = channelFor('11001')
    const ackTrigger = qqTrigger('prompt-ack', '帮我处理', { threads: [{ source: 'qq', id: ackChannel.thread }], channel: ackChannel })
    const ackTicket = seedTicket(host, 'ticket-prompt-ack', ackTrigger)
    api.enqueueTicketAck(ackTicket.id)

    // 2. terminal status notice
    const terminalChannel = channelFor('11002')
    const terminalTrigger = qqTrigger('prompt-terminal', '把这件事收个尾', { threads: [{ source: 'qq', id: terminalChannel.thread }], channel: terminalChannel })
    const terminalTicket = seedTicket(host, 'ticket-prompt-terminal', terminalTrigger)
    api.enqueueTicketTerminal(terminalTicket.id, [{ id: 'terminal-msg', kind: 'notice', channel: terminalChannel, text: '这件事结束了。' }])

    // 3. published document notice
    const noticeChannel = channelFor('11003')
    const noticeTrigger = qqTrigger('prompt-notice', '整理成文档', { threads: [{ source: 'qq', id: noticeChannel.thread }], channel: noticeChannel })
    const noticeTicket = seedTicket(host, 'ticket-prompt-notice', noticeTrigger)
    api.enqueueTaskNotice(noticeTicket, noticeChannel, 'report.md', 'intent-prompt-notice')

    // 4. approval outcome
    const approvalChannel = channelFor('11004')
    const approvalTrigger = qqTrigger('prompt-approval', '批准一下', { threads: [{ source: 'qq', id: approvalChannel.thread }], channel: approvalChannel })
    api.enqueueApprovalStatus(approvalTrigger, approvalChannel, 'approval-12345678', 'approved')

    // 5. Brain progress fallback
    const progressChannel = channelFor('11005')
    const progressTrigger = qqTrigger('prompt-progress', '进展如何', { threads: [{ source: 'qq', id: progressChannel.thread }], channel: progressChannel })
    api.enqueueBrainProgressNotice({
      trigger: progressTrigger, triggers: [progressTrigger], scope: `qq:private:${progressChannel.thread}`,
      logicalSessionId: `brain:private:${progressChannel.thread}`, control: false, decisionResults: new Map(),
      decided: false, terminal: false, generation: 1,
      callback: { eventId: 'report:ticket-prompt-progress:a:1', ticketId: 'ticket-prompt-progress', state: 'blocked', summary: 'blocked', channel: progressChannel },
    }, undefined, undefined, true)

    // 6. local project notice
    const projectChannel = channelFor('11006')
    const projectTrigger = qqTrigger('prompt-project', '在本地开个项目', { threads: [{ source: 'qq', id: projectChannel.thread }], channel: projectChannel })
    api.enqueueBrainLocalProjectNotice({
      trigger: projectTrigger, triggers: [projectTrigger], scope: `qq:private:${projectChannel.thread}`,
      logicalSessionId: `brain:private:${projectChannel.thread}`, control: false, decisionResults: new Map(),
      decided: false, terminal: false, generation: 1,
    }, 'localProjectMissing')

    const markers = [
      '"ticketId":"ticket-prompt-ack"',
      '"ticketId":"ticket-prompt-terminal"',
      '"ticketId":"ticket-prompt-notice"',
      '"kind":"approval_status"',
      '已经定好的进展说明',
      '"kind":"local_project_notice"',
    ]
    await until(() => markers.every(marker => delivered(host).some(call => call.text.includes(marker))))
    for (const marker of markers) {
      const prompt = delivered(host).find(call => call.text.includes(marker))!.text
      expect(prompt).toContain('一句自然的日常口语')
      expectNoticeConstraints(prompt)
      expect(prompt).not.toContain('Express this')
      expect(prompt).not.toContain('one short neutral sentence')
    }
    // A3: the closed notice payloads stay intact.
    expect(delivered(host).find(call => call.text.includes('"ticketId":"ticket-prompt-ack"'))!.text).toContain('"noticeKind":"ack"')
    expect(delivered(host).find(call => call.text.includes('"ticketId":"ticket-prompt-terminal"'))!.text).toContain('"noticeKind":"terminal"')
    expect(delivered(host).find(call => call.text.includes('"ticketId":"ticket-prompt-notice"'))!.text).toContain('"file":"report.md"')
    expect(delivered(host).find(call => call.text.includes('"ticketId":"ticket-prompt-notice"'))!.text).toContain('"deliveryState":"none"')
    expect(delivered(host).find(call => call.text.includes('"kind":"local_project_notice"'))!.text).not.toContain('prompt-project')
  })

  it('carries both explicit constraints in every Brain progress/failure/gated prompt branch', async () => {
    const host = await startHost({ ackEmojiEnabled: false })
    const api = internals(host)
    const branches: { marker: string; channel: ChannelRef; callback: Record<string, unknown>; fallback: boolean }[] = [
      { marker: '把下面这件事的进展告诉对方', channel: channelFor('12101'), fallback: false,
        callback: { eventId: 'report:ticket-branch-notice:a:1', ticketId: 'ticket-branch-notice', state: 'running', summary: '进展', channel: channelFor('12101') } },
      { marker: '已经定好的进展说明', channel: channelFor('12102'), fallback: true,
        callback: { eventId: 'report:ticket-branch-fallback:a:1', ticketId: 'ticket-branch-fallback', state: 'blocked', summary: 'blocked', channel: channelFor('12102') } },
      { marker: '已经定好的失败说明', channel: channelFor('12103'), fallback: true,
        callback: { eventId: 'report:ticket-branch-failure-fallback:a:1', ticketId: 'ticket-branch-failure-fallback', state: 'failed', summary: 'failed', failureCategory: 'synthetic_failure', channel: channelFor('12103') } },
      { marker: '没办成的情况', channel: channelFor('12104'), fallback: false,
        callback: { eventId: 'report:ticket-branch-failure:a:1', ticketId: 'ticket-branch-failure', state: 'failed', summary: 'failed', failureCategory: 'synthetic_failure', channel: channelFor('12104') } },
      { marker: '文件没发出去的情况', channel: channelFor('12105'), fallback: false,
        callback: { eventId: 'report:ticket-branch-delivery-failure:a:1', ticketId: 'ticket-branch-delivery-failure', state: 'blocked', summary: 'blocked', deliveryFailure: 'SYNTHETIC_FILE_FAILURE', channel: channelFor('12105') } },
      { marker: '文件已封存', channel: channelFor('12106'), fallback: false,
        callback: { eventId: 'report:ticket-branch-gated:a:1', ticketId: 'ticket-branch-gated', state: 'blocked', summary: 'blocked', gatedFile: true, channel: channelFor('12106') } },
    ]
    for (const [index, branch] of branches.entries()) {
      const trigger = qqTrigger(`prompt-branch-${index}`, '看下进度', { threads: [{ source: 'qq', id: branch.channel.thread }], channel: branch.channel })
      api.enqueueBrainProgressNotice({
        trigger, triggers: [trigger], scope: `qq:private:${branch.channel.thread}`,
        logicalSessionId: `brain:private:${branch.channel.thread}`, control: false, decisionResults: new Map(),
        decided: false, terminal: false, generation: 1, callback: branch.callback,
      }, undefined, undefined, branch.fallback)
    }
    await until(() => branches.every(branch => delivered(host).some(call => call.text.includes(branch.marker))))
    for (const branch of branches) {
      const prompt = delivered(host).find(call => call.text.includes(branch.marker))!.text
      expectNoticeConstraints(prompt)
    }
  })

  it('treats a person decision or an existing report as superseding the delayed confirmation', async () => {
    const host = await startHost({ ackDelayMs: 60_000 })
    const api = internals(host)
    const trigger = qqTrigger('guard-ack', '帮我处理')
    const ticket = seedTicket(host, 'ticket-guard-ack', trigger)
    expect(api.shouldEmitDeferredAck(ticket.id)).toBe(true)
    host.runtime.store.tickets.save({ ...ticket, attention: { id: 'attention-1', question: '需要确认一下' } } as unknown as Ticket)
    expect(api.shouldEmitDeferredAck(ticket.id)).toBe(false)
    const blocked = seedTicket(host, 'ticket-guard-report', qqTrigger('guard-report', '另一件事'), {
      assignments: [{ id: 'assignment-guard', state: 'running', createdAt: T0, startedAt: T0, mode: 'delegated',
        report: { state: 'blocked', at: T0, revision: 1, summary: 'blocked' } }],
    })
    expect(api.shouldEmitDeferredAck(blocked.id)).toBe(false)
  })
})
