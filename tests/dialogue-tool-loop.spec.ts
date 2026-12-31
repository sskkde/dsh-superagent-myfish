/**
 * T05 (docs #36, spec D1–D9): the Dialogue tool loop. The evidence layer is mixed explicitly:
 * - pure policy helpers (limits/truncation/receipt ids/emoji whitelist) are unit-tested directly;
 * - the host tool executor is driven against the real Runtime + Outbox fixture: a fake agent exposes the registered
 *   `send_bubble` / `react_emoji` / `finish_turn` tools and the test invokes them as the model would;
 * - queue/debounce, barge-in and bridge ports are tested through their public Runtime seams.
 * No product or bridge code is copied into this file.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { key } from '../src/core/index.ts'
import {
  dialogueBubbleLimit, dialogueBubbleReceiptId, resolveDialogueReaction, truncateDialogueBubble,
} from '../src/app/runtime.ts'
import { startRuntime, feishu, type Host } from './fixtures/host.ts'

const DIALOGUE_DEFAULTS = {
  toolLoopEnabled: true,
  maxBubblesPrivate: 4,
  maxBubblesGroup: 2,
  maxBubbleChars: 500,
  debounceCoalesceMs: 1500,
  debounceMaxWaitMs: 5000,
  typingEnabled: true,
  typingDebounceExtendEnabled: true,
  typingExtendMs: 1500,
  ackEmojiEnabled: false,
  ackDelayMs: 0,
}

let host: Host | undefined
afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  await host?.stop()
  host = undefined
})

const waitFor = async (predicate: () => boolean): Promise<void> => {
  await vi.waitFor(() => { expect(predicate()).toBe(true) }, { timeout: 5_000, interval: 20 })
}

/** Run multi-bubble tool calls under fake setTimeout so the character-curve typing pause never costs real time. */
async function withBubbleTimers<T>(work: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const pending = work()
    await vi.advanceTimersByTimeAsync(5_000)
    return await pending
  } finally {
    vi.useRealTimers()
  }
}

async function startDialogueHost(dialogue: Partial<typeof DIALOGUE_DEFAULTS> = {}): Promise<Host> {
  const started = await startRuntime()
  await started.runtime.settings.save('dialogue', { ...DIALOGUE_DEFAULTS, ...dialogue },
    started.runtime.store.blockRevision('dialogue'), 'panel')
  // The role snapshot source is a required host dependency; this minimal stub is the same shape the product core serves.
  started.runtime.setCoreSource(() => ({
    revision: 'dialogue-tool-loop-stub',
    snapshot: (input: { role: 'brain' | 'dialogue'; audience: 'group' | 'private' | 'task'; at: string; basePromptOverride?: string }) => ({
      revision: `stub-${input.role}-${input.audience}`,
      personaRevision: 'p1', diaryRevision: 'd1', moodRevision: 'm1', moodAsOf: null,
      audience: input.audience === 'group' ? 'group' as const : input.audience === 'private' ? 'owner_private' as const : 'task_private' as const,
      diary: [], sections: [{ id: 'identity', text: input.basePromptOverride ?? 'base role prompt' }],
    }),
    management: { parse: () => ({ ok: false as const, code: 'NOT_A_COMMAND' }), execute: async () => ({ ok: false as const, code: 'NOT_A_COMMAND' }) },
  }))
  host = started
  return started
}

function dialogueSession(current: Host): string | undefined {
  return [...current.tools.entries()].find(([, tools]) => tools.has('send_bubble'))?.[0]
}

async function startDialogueTurn(current: Host, trigger: ReturnType<typeof feishu>): Promise<string> {
  current.runtime.receive(trigger)
  current.runtime.afterReceive(trigger, { action: 'dialogue', reason: 'chat', ticketId: null, needsClarification: false })
  await waitFor(() => dialogueSession(current) !== undefined)
  const sessionId = dialogueSession(current)!
  await waitFor(() => current.deliveries.mock.calls.some(([call]) => call.sessionId === sessionId))
  return sessionId
}

function fakeAgent(current: Host, sessionId: string): {
  status: string
  session: { append(type: string, data: unknown): void }
} {
  return current.agents.get(sessionId) as unknown as { status: string; session: { append(type: string, data: unknown): void } }
}

function toolState(current: Host, overrides: Record<string, unknown> = {}): Record<string, any> {
  const controller = new AbortController()
  const conversationId = 'tool-room'
  return {
    logicalSessionId: 'dialogue:group:tool-room',
    job: {
      trigger: { id: 'trigger-tool', text: 'hello', meta: { source_event_id: 'source-message-1' },
        channel: { source: 'feishu', thread: conversationId, address: { kind: 'group', conversation_id: conversationId } } },
      logicalSessionId: 'dialogue:group:tool-room', scope: 'qq:group:tool-room', audience: 'group',
      prompt: '', receiptId: 'dialogue:trigger-tool', kind: 'reply', generation: 1, sourceEventId: 'source-message-1',
    },
    roleInput: { logicalSessionId: 'dialogue:group:tool-room', role: 'dialogue', purpose: 'chat', generation: 1, audience: 'group', at: new Date().toISOString() },
    handle: { agentSessionId: 'tool-session' }, agent: {}, controller,
    maxBubbles: 2, maxBubbleChars: 500, maxSteps: 6, notice: false, allowSilent: true,
    typingEnabled: false, typingChannel: 'group',
    bubbles: 0, nextBubbleIndex: 0, bubbleTail: Promise.resolve(), emojis: 0, emojiSuccesses: 0, steps: 0, turnEventStart: 0,
    interrupted: false, concluded: false, typingStarted: false,
    sent: [], captureByMessage: new Map(),
    ...overrides,
  }
}

describe('Dialogue tool-loop pure policy (D1/D2/D3/D4)', () => {
  it('applies private/group quotas and the one-bubble task-notice cap', () => {
    expect(dialogueBubbleLimit({ maxBubblesPrivate: 4, maxBubblesGroup: 2 }, 'private', false)).toBe(4)
    expect(dialogueBubbleLimit({ maxBubblesPrivate: 4, maxBubblesGroup: 2 }, 'group', false)).toBe(2)
    expect(dialogueBubbleLimit({ maxBubblesPrivate: 8, maxBubblesGroup: 4 }, 'private', true)).toBe(1)
    expect(dialogueBubbleLimit({ maxBubblesPrivate: 8, maxBubblesGroup: 4 }, 'group', true)).toBe(1)
  })

  it('truncates over-long bubbles by Unicode code point and leaves fitting text untouched', () => {
    expect(truncateDialogueBubble('hello', 5)).toBe('hello')
    expect(truncateDialogueBubble('hello!', 5)).toBe('hello')
    expect(truncateDialogueBubble('你好世界', 2)).toBe('你好')
    expect(truncateDialogueBubble('😀😀😀', 2)).toBe('😀😀')
  })

  it('builds independent bubble intent ids and accepts only verified semantic reactions', () => {
    expect(dialogueBubbleReceiptId('dialogue:trigger', 0)).toBe('dialogue:trigger:b0')
    expect(dialogueBubbleReceiptId('dialogue:trigger', 3)).toBe('dialogue:trigger:b3')
    expect(resolveDialogueReaction('thumbs_up')).toEqual({ emoji: 'thumbs_up', emojiId: '128077' })
    expect(resolveDialogueReaction('128077')).toBeUndefined()
    expect(resolveDialogueReaction('unknown')).toBeUndefined()
  })
})

describe('Dialogue tool loop through the host executor (D1/D2/D4/D8)', () => {
  it('sends parallel bubbles as independent receipts and binds one assistant tool message to all intent ids', async () => {
    const h = await startDialogueHost({ debounceCoalesceMs: 0, debounceMaxWaitMs: 0 })
    const trigger = feishu('9101', '@bot 你好')
    const sessionId = await startDialogueTurn(h, trigger)
    const agent = fakeAgent(h, sessionId)
    const send = vi.spyOn(h.runtime.outbox, 'send')
    agent.session.append('assistant/message', { message: { id: 'assistant-tool-loop', content: [] } })
    const initial = h.deliveries.mock.calls.find(([call]) => call.sessionId === sessionId)![0].text
    expect(initial).toContain('react_emoji')
    expect(initial).toContain('send_bubble({text})')

    const results = await withBubbleTimers(() => Promise.all([
      h.runTool(sessionId, 'send_bubble', { text: '第一句。' }),
      h.runTool(sessionId, 'send_bubble', { text: '第二句。' }),
    ]))
    expect(results.every(result => result.ok === true)).toBe(true)
    expect(await h.runTool(sessionId, 'finish_turn', { mode: 'done' })).toMatchObject({ ok: true, bubbles: 2 })
    expect(send.mock.calls.map(([message]) => ({ id: message.id, text: message.text }))).toEqual([
      { id: `dialogue:${trigger.id}:b0`, text: '第一句。' },
      { id: `dialogue:${trigger.id}:b1`, text: '第二句。' },
    ])
    const state = (h.runtime as unknown as { dialogueToolTurns: Map<string, { sent: { receiptId: string; text: string }[]; captureByMessage: Map<string, string[]> }> })
      .dialogueToolTurns.get(`dialogue:group:${trigger.channel!.thread}`)!
    expect(state.sent.map(item => item.receiptId)).toEqual([`dialogue:${trigger.id}:b0`, `dialogue:${trigger.id}:b1`])
    expect([...state.captureByMessage.values()][0]).toEqual([`dialogue:${trigger.id}:b0`, `dialogue:${trigger.id}:b1`])
    agent.status = 'idle'
  })

  it('binds a single tool bubble to intent_ids so the memory authority still returns the sent text', async () => {
    const h = await startDialogueHost({ debounceCoalesceMs: 0, debounceMaxWaitMs: 0 })
    const trigger = feishu('9105', '@bot 单条')
    const sessionId = await startDialogueTurn(h, trigger)
    const agent = fakeAgent(h, sessionId)
    const send = vi.spyOn(h.runtime.outbox, 'send')
    agent.session.append('assistant/message', { message: { id: 'assistant-single-bubble', content: [] } })

    expect(await h.runTool(sessionId, 'send_bubble', { text: '单条回复。' })).toMatchObject({ ok: true })
    expect(await h.runTool(sessionId, 'finish_turn', { mode: 'done' })).toMatchObject({ ok: true, bubbles: 1 })
    expect(send.mock.calls.map(([message]) => ({ id: message.id, text: message.text })))
      .toEqual([{ id: `dialogue:${trigger.id}:b0`, text: '单条回复。' }])
    const state = (h.runtime as unknown as { dialogueToolTurns: Map<string, { captureByMessage: Map<string, string[]> }> })
      .dialogueToolTurns.get(`dialogue:group:${trigger.channel!.thread}`)!
    expect([...state.captureByMessage.values()][0]).toEqual([`dialogue:${trigger.id}:b0`])
    agent.status = 'idle'
  })

  it('enforces the group quota at two bubbles and concludes the turn at the hard limit', async () => {
    const h = await startDialogueHost({ debounceCoalesceMs: 0, debounceMaxWaitMs: 0 })
    const trigger = feishu('9102', '@bot 群聊')
    const sessionId = await startDialogueTurn(h, trigger)
    const agent = fakeAgent(h, sessionId)
    const send = vi.spyOn(h.runtime.outbox, 'send')
    agent.session.append('assistant/message', { message: { id: 'assistant-group-limit', content: [] } })

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let third: Record<string, unknown> | undefined
    try {
      expect((await h.runTool(sessionId, 'send_bubble', { text: '一' })).ok).toBe(true)
      const second = h.runTool(sessionId, 'send_bubble', { text: '二' })
      await vi.advanceTimersByTimeAsync(5_000)
      expect((await second).ok).toBe(true)
      third = await h.runTool(sessionId, 'send_bubble', { text: '三' })
    } finally {
      vi.useRealTimers()
    }
    expect(third?.ok).toBe(false)
    expect(['BUBBLE_LIMIT', 'TURN_CONCLUDED']).toContain(third?.code)
    expect(send.mock.calls.map(([message]) => message.id)).toEqual([`dialogue:${trigger.id}:b0`, `dialogue:${trigger.id}:b1`])
    agent.status = 'idle'
  })

  it('enforces the private quota at four bubbles', async () => {
    const h = await startDialogueHost({ debounceCoalesceMs: 0, debounceMaxWaitMs: 0 })
    const trigger = feishu('9103', '@bot 私聊', { chat_type: 'p2p' })
    const sessionId = await startDialogueTurn(h, trigger)
    const agent = fakeAgent(h, sessionId)
    const send = vi.spyOn(h.runtime.outbox, 'send')
    agent.session.append('assistant/message', { message: { id: 'assistant-private-limit', content: [] } })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let fifth: Record<string, unknown> | undefined
    try {
      expect((await h.runTool(sessionId, 'send_bubble', { text: '第1条' })).ok).toBe(true)
      for (let index = 1; index < 4; index++) {
        const pending = h.runTool(sessionId, 'send_bubble', { text: `第${index + 1}条` })
        await vi.advanceTimersByTimeAsync(5_000)
        expect((await pending).ok).toBe(true)
      }
      fifth = await h.runTool(sessionId, 'send_bubble', { text: '第五条' })
    } finally {
      vi.useRealTimers()
    }
    expect(fifth?.ok).toBe(false)
    expect(['BUBBLE_LIMIT', 'TURN_CONCLUDED']).toContain(fifth?.code)
    expect(send.mock.calls.map(([message]) => message.id)).toEqual([
      `dialogue:${trigger.id}:b0`, `dialogue:${trigger.id}:b1`, `dialogue:${trigger.id}:b2`, `dialogue:${trigger.id}:b3`,
    ])
    agent.status = 'idle'
  })

  it('hard-limits a task notice to one complete bubble and forbids silent', async () => {
    const h = await startDialogueHost({ debounceCoalesceMs: 0, debounceMaxWaitMs: 0 })
    const trigger = feishu('9104', '@bot 审批')
    const receiptId = key('approval-status', 'approval-123', trigger.id)
    ;(h.runtime as unknown as { enqueueApprovalStatus(trigger: unknown, channel: unknown, id: string, status: string): void })
      .enqueueApprovalStatus(trigger, trigger.channel, 'approval-123', 'approved')
    await waitFor(() => dialogueSession(h) !== undefined)
    const sessionId = dialogueSession(h)!
    await waitFor(() => h.deliveries.mock.calls.some(([call]) => call.sessionId === sessionId))
    const agent = fakeAgent(h, sessionId)
    const send = vi.spyOn(h.runtime.outbox, 'send')
    agent.session.append('assistant/message', { message: { id: 'assistant-notice-limit', content: [] } })

    expect(await h.runTool(sessionId, 'finish_turn', { mode: 'silent' })).toMatchObject({ ok: false, code: 'SILENT_FORBIDDEN' })
    expect((await h.runTool(sessionId, 'send_bubble', { text: '审批已通过。' })).ok).toBe(true)
    expect((await h.runTool(sessionId, 'send_bubble', { text: '第二条' })).ok).toBe(false)
    expect(send.mock.calls.map(([message]) => ({ id: message.id, text: message.text })))
      .toEqual([{ id: `${receiptId}:b0`, text: '审批已通过。' }])
    agent.status = 'idle'
  })
})

describe('Dialogue tool-loop serialization, barge-in and end-to-end capture (D1/D4/D6/D7/D8)', () => {
  it('sends parallel private bubbles strictly in claim order with the character-curve pause and a final stop', async () => {
    const h = await startDialogueHost({ debounceCoalesceMs: 0, debounceMaxWaitMs: 0 })
    const typing: string[] = []
    h.runtime.setDialogueBridgePorts({
      sendInputStatus: vi.fn(async payload => { typing.push(payload.event_type); return { ok: true } }),
      sendEmojiLike: vi.fn(async () => ({ ok: true })),
    })
    const trigger = feishu('9501', '@bot 私聊', { chat_type: 'p2p' })
    // Feishu's private address has no conversation_id; the private typing seam keys on it.
    trigger.channel!.address.conversation_id = trigger.channel!.thread
    const sessionId = await startDialogueTurn(h, trigger)
    const agent = fakeAgent(h, sessionId)
    const sentAt: number[] = []
    const send = vi.spyOn(h.runtime.outbox, 'send').mockImplementation(() => { sentAt.push(Date.now()) })
    agent.session.append('assistant/message', { message: { id: 'assistant-serial', content: [] } })
    const initial = h.deliveries.mock.calls.find(([call]) => call.sessionId === sessionId)![0].text
    expect(initial).not.toContain('react_emoji')
    expect(initial).toContain('send_bubble({text})')

    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5)
    let results: Record<string, unknown>[] | undefined
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      const pending = Promise.all([
        h.runTool(sessionId, 'send_bubble', { text: '第一句。' }),
        h.runTool(sessionId, 'send_bubble', { text: '第二句。' }),
        h.runTool(sessionId, 'send_bubble', { text: '第三句。' }),
      ])
      await vi.advanceTimersByTimeAsync(5_000)
      results = await pending
    } finally {
      random.mockRestore()
      vi.useRealTimers()
    }
    expect(results!.every(result => result.ok === true)).toBe(true)
    expect(send.mock.calls.map(([message]) => message.id)).toEqual([
      `dialogue:${trigger.id}:b0`, `dialogue:${trigger.id}:b1`, `dialogue:${trigger.id}:b2`,
    ])
    expect(sentAt).toHaveLength(3)
    // Deterministic jitter 50ms: 450 + 4 chars * 55 + 50 = 720ms for both later bubbles.
    expect(sentAt[1]! - sentAt[0]!).toBe(720)
    expect(sentAt[2]! - sentAt[1]!).toBe(720)
    expect(typing).toEqual(['typing', 'stop', 'typing', 'stop'])
    agent.status = 'idle'
    await waitFor(() => !(h.runtime as unknown as { dialogueToolTurns: Map<string, unknown> })
      .dialogueToolTurns.has(`dialogue:private:${trigger.channel!.thread}`))
    // The turn's finally always emits the trailing stop for the private typing lifecycle.
    expect(typing).toEqual(['typing', 'stop', 'typing', 'stop', 'stop'])
  })

  it('interrupts a queued second bubble during its pause and never writes the unsent bubble', async () => {
    const h = await startDialogueHost({ debounceCoalesceMs: 0, debounceMaxWaitMs: 0 })
    const typing: string[] = []
    h.runtime.setDialogueBridgePorts({
      sendInputStatus: vi.fn(async payload => { typing.push(payload.event_type); return { ok: true } }),
      sendEmojiLike: vi.fn(async () => ({ ok: true })),
    })
    const trigger = feishu('9502', '@bot 打断', { chat_type: 'p2p' })
    trigger.channel!.address.conversation_id = trigger.channel!.thread
    const sessionId = await startDialogueTurn(h, trigger)
    const agent = fakeAgent(h, sessionId)
    const send = vi.spyOn(h.runtime.outbox, 'send')
    agent.session.append('assistant/message', { message: { id: 'assistant-barge', content: [] } })

    expect(await h.runTool(sessionId, 'send_bubble', { text: '已发第一句。' })).toMatchObject({ ok: true })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const second = h.runTool(sessionId, 'send_bubble', { text: '不应发出的第二句。' })
      for (let round = 0; round < 20 && !typing.includes('typing'); round += 1) await vi.advanceTimersByTimeAsync(0)
      expect(typing).toContain('typing')
      h.runtime.noteDialogueInbound({ channel: 'private', conversationId: trigger.channel!.thread,
        mentionedBot: false, replyToBot: false, human: true })
      expect(await second).toMatchObject({ ok: false, code: 'USER_INTERRUPTED' })
    } finally {
      vi.useRealTimers()
    }
    agent.status = 'idle'
    const logical = `dialogue:private:${trigger.channel!.thread}`
    await waitFor(() => !(h.runtime as unknown as { dialogueToolTurns: Map<string, unknown> }).dialogueToolTurns.has(logical))

    expect(send.mock.calls.map(([message]) => message.id)).toEqual([`dialogue:${trigger.id}:b0`])
    expect(h.runtime.store.receipts.get(`dialogue:${trigger.id}:b1`)).toBeUndefined()
    // The sent binding must contain the sent bubble only; the interrupted draft is never bound.
    expect(h.runtime.store.get<{ intent_ids?: string[] }>('myfish:capture:sent:assistant-barge')?.intent_ids)
      .toEqual([`dialogue:${trigger.id}:b0`])
    const projection = h.runtime.store.get<{ replies: { text: string; receipt_id: string }[] }>(
      `router-brain-replies:brain:private:${trigger.channel!.thread}`)
    expect(projection?.replies ?? []).toHaveLength(1)
    expect(projection!.replies[0]).toMatchObject({ text: '已发第一句。', receipt_id: `dialogue:${trigger.id}:b0` })
    expect(typing.at(-1)).toBe('stop')
  })

  it('corrects one bare model text then degrades the second legal bare text to one traced bubble', async () => {
    const h = await startDialogueHost({ debounceCoalesceMs: 0, debounceMaxWaitMs: 0 })
    const trigger = feishu('9503', '@bot 裸文本')
    const sessionId = await startDialogueTurn(h, trigger)
    const agent = fakeAgent(h, sessionId)
    const send = vi.spyOn(h.runtime.outbox, 'send')
    agent.session.append('assistant/message', { message: { id: 'assistant-bare-1', content: [{ type: 'text', text: '第一次裸文本。' }] } })
    agent.status = 'idle'
    const deliveries = () => h.deliveries.mock.calls.filter(([call]) => call.sessionId === sessionId)
    await waitFor(() => deliveries().length >= 2)
    expect(deliveries()[1]![0].text).toContain('send_bubble')

    agent.session.append('assistant/message', { message: { id: 'assistant-bare-2', content: [{ type: 'text', text: '第二次裸文本。' }] } })
    agent.status = 'idle'
    await waitFor(() => send.mock.calls.length === 1)
    expect(send.mock.calls[0]![0]).toMatchObject({ id: `dialogue:${trigger.id}:b0`, text: '第二次裸文本。' })
    const kinds = h.runtime.store.keys('myfish:router:trace:')
      .map(traceKey => h.runtime.store.get<{ kind?: string }>(traceKey)?.kind)
    expect(kinds).toContain('dialogue-tool-loop-bare-text')
    expect(kinds).toContain('dialogue-tool-loop-bare-fallback')
  })

  it('creates a Dialogue session immediately for an approval-status notice even with a long debounce window', async () => {
    const h = await startDialogueHost({ debounceCoalesceMs: 10_000, debounceMaxWaitMs: 30_000 })
    const immediateQueues = (h.runtime as unknown as { immediateQueues: { enqueue: (...args: any[]) => unknown } }).immediateQueues
    const roleQueues = (h.runtime as unknown as { roleQueues: { enqueue: (...args: any[]) => unknown } }).roleQueues
    const immediate = vi.spyOn(immediateQueues, 'enqueue')
    const debounced = vi.spyOn(roleQueues, 'enqueue')
    const trigger = feishu('9504', '@bot 审批')
    ;(h.runtime as unknown as { enqueueApprovalStatus(trigger: unknown, channel: unknown, id: string, status: string): void })
      .enqueueApprovalStatus(trigger, trigger.channel, 'approval-d6', 'approved')
    await waitFor(() => dialogueSession(h) !== undefined)
    expect(immediate.mock.calls.some(([role]) => role === 'dialogue')).toBe(true)
    expect(debounced.mock.calls.filter(([role]) => role === 'dialogue')).toHaveLength(0)
    const agent = fakeAgent(h, dialogueSession(h)!)
    agent.status = 'idle'
  })

  it('aggregates two bubbles into canonicalSent and the Brain projection after both receipts are sent', async () => {
    const h = await startDialogueHost({ debounceCoalesceMs: 0, debounceMaxWaitMs: 0 })
    const trigger = feishu('9505', '@bot 多气泡')
    const sessionId = await startDialogueTurn(h, trigger)
    const agent = fakeAgent(h, sessionId)
    // Keep the Outbox ledger entirely under this test: the fake host has no real Feishu sender, and a real delivery
    // attempt could settle these intents as `dropped` before the assertions below mark them sent.
    const send = vi.spyOn(h.runtime.outbox, 'send').mockImplementation(() => {})
    agent.session.append('assistant/message', { message: { id: 'assistant-multi', content: [] } })

    const results = await withBubbleTimers(() => Promise.all([
      h.runTool(sessionId, 'send_bubble', { text: '第一句。' }),
      h.runTool(sessionId, 'send_bubble', { text: '第二句。' }),
    ]))
    expect(results.every(result => result.ok === true)).toBe(true)
    expect(await h.runTool(sessionId, 'finish_turn', { mode: 'done' })).toMatchObject({ ok: true, bubbles: 2 })
    agent.status = 'idle'
    const logical = `dialogue:group:${trigger.channel!.thread}`
    await waitFor(() => !(h.runtime as unknown as { dialogueToolTurns: Map<string, unknown> }).dialogueToolTurns.has(logical))

    const outbound = send.mock.calls.map(([message]) => message)
    expect(outbound.map(message => message.id)).toEqual([`dialogue:${trigger.id}:b0`, `dialogue:${trigger.id}:b1`])
    for (const message of outbound) h.runtime.store.receipts.settle(message, 'sent')
    const authority = (h.runtime as unknown as {
      memoryAuthority: { canonicalSent(event: unknown, context?: { sessionId?: string }): unknown }
    }).memoryAuthority
    expect(authority.canonicalSent({ type: 'assistant/message', data: { message: { id: 'assistant-multi' } } }, { sessionId }))
      .toEqual({ ok: true, intent_id: `dialogue:${trigger.id}:b0`, text: '第一句。第二句。' })
    const projection = h.runtime.store.get<{ replies: { text: string; receipt_id: string }[] }>(
      `router-brain-replies:brain:group:${trigger.channel!.thread}`)
    expect(projection?.replies.at(-1)).toMatchObject({ text: '第一句。第二句。', receipt_id: `dialogue:${trigger.id}:b0` })
  })
})

describe('react_emoji and bridge ports (D3)', () => {
  it('uses only the host-bound source message id, allows one reaction, and combines with finish_turn(silent)', async () => {
    const h = await startDialogueHost()
    const calls: unknown[] = []
    h.runtime.setDialogueBridgePorts({
      sendInputStatus: vi.fn(async () => ({ ok: true })),
      sendEmojiLike: vi.fn(async payload => { calls.push(payload); return { ok: true } }),
    })
    const state = toolState(h)
    ;(h.runtime as unknown as { dialogueToolTurns: Map<string, unknown> }).dialogueToolTurns.set(state.logicalSessionId as string, state)
    const exec = { signal: new AbortController().signal }
    const result = await (h.runtime as unknown as { dialogueReactEmoji(id: string, args: unknown, exec: unknown): Promise<Record<string, unknown>> })
      .dialogueReactEmoji(state.logicalSessionId, { emoji: 'thumbs_up' }, exec)
    expect(result.ok).toBe(true)
    expect(calls[0]).toMatchObject({ channel: 'group', conversation_id: 'tool-room', message_id: 'source-message-1', emoji_id: '128077' })
    const second = await (h.runtime as unknown as { dialogueReactEmoji(id: string, args: unknown, exec: unknown): Promise<Record<string, unknown>> })
      .dialogueReactEmoji(state.logicalSessionId, { emoji: 'heart' }, exec)
    expect(second).toMatchObject({ ok: false, code: 'EMOJI_LIMIT' })
    expect((h.runtime as unknown as { dialogueFinishTurn(id: string, args: unknown, exec: unknown): Record<string, unknown> })
      .dialogueFinishTurn(state.logicalSessionId, { mode: 'silent' }, exec)).toMatchObject({ ok: true, mode: 'silent' })
  })

  it('rejects unknown semantic names and reports the missing bridge seam without affecting text', async () => {
    const h = await startDialogueHost()
    const state = toolState(h)
    ;(h.runtime as unknown as { dialogueToolTurns: Map<string, unknown> }).dialogueToolTurns.set(state.logicalSessionId as string, state)
    const exec = { signal: new AbortController().signal }
    expect(await (h.runtime as unknown as { dialogueReactEmoji(id: string, args: unknown, exec: unknown): Promise<Record<string, unknown>> })
      .dialogueReactEmoji(state.logicalSessionId, { emoji: '128077' }, exec)).toMatchObject({ ok: false, code: 'UNKNOWN_EMOJI' })
    expect(await (h.runtime as unknown as { dialogueReactEmoji(id: string, args: unknown, exec: unknown): Promise<Record<string, unknown>> })
      .dialogueReactEmoji(state.logicalSessionId, { emoji: 'heart' }, exec)).toMatchObject({ ok: false, code: 'BRIDGE_SEAM_UNAVAILABLE' })
  })

  it('rejects react_emoji in private chats without consuming quota or calling the bridge', async () => {
    const h = await startDialogueHost()
    const sendEmojiLike = vi.fn(async () => ({ ok: true }))
    h.runtime.setDialogueBridgePorts({
      sendInputStatus: vi.fn(async () => ({ ok: true })),
      sendEmojiLike,
    })
    const base = toolState(h)
    const state = toolState(h, {
      logicalSessionId: 'dialogue:private:tool-owner',
      job: {
        ...base.job,
        logicalSessionId: 'dialogue:private:tool-owner', audience: 'private',
        channel: { source: 'feishu', thread: 'tool-owner', address: { kind: 'private', conversation_id: 'tool-owner' } },
      },
      typingChannel: 'private',
    })
    ;(h.runtime as unknown as { dialogueToolTurns: Map<string, unknown> }).dialogueToolTurns.set(state.logicalSessionId as string, state)
    const exec = { signal: new AbortController().signal }
    const react = (emoji: string) => (h.runtime as unknown as {
      dialogueReactEmoji(id: string, args: unknown, exec: unknown): Promise<Record<string, unknown>>
    }).dialogueReactEmoji(state.logicalSessionId, { emoji }, exec)
    expect(await react('thumbs_up')).toEqual({ ok: false, code: 'PRIVATE_EMOJI_UNSUPPORTED' })
    expect(await react('heart')).toEqual({ ok: false, code: 'PRIVATE_EMOJI_UNSUPPORTED' })
    expect(sendEmojiLike).not.toHaveBeenCalled()
    expect(state.emojis).toBe(0)
    expect(state.emojiSuccesses).toBe(0)
  })

  it('forbids silent on task notices and permits it for ordinary chat', async () => {
    const h = await startDialogueHost()
    const exec = { signal: new AbortController().signal }
    const notice = toolState(h, { notice: true, allowSilent: false, logicalSessionId: 'dialogue:group:notice' })
    ;(h.runtime as unknown as { dialogueToolTurns: Map<string, unknown> }).dialogueToolTurns.set(notice.logicalSessionId as string, notice)
    expect((h.runtime as unknown as { dialogueFinishTurn(id: string, args: unknown, exec: unknown): Record<string, unknown> })
      .dialogueFinishTurn(notice.logicalSessionId, { mode: 'silent' }, exec)).toMatchObject({ ok: false, code: 'SILENT_FORBIDDEN' })
    const chat = toolState(h, { logicalSessionId: 'dialogue:group:chat' })
    ;(h.runtime as unknown as { dialogueToolTurns: Map<string, unknown> }).dialogueToolTurns.set(chat.logicalSessionId as string, chat)
    expect((h.runtime as unknown as { dialogueFinishTurn(id: string, args: unknown, exec: unknown): Record<string, unknown> })
      .dialogueFinishTurn(chat.logicalSessionId, { mode: 'silent' }, exec)).toMatchObject({ ok: true, mode: 'silent' })
  })
})

describe('inbound debounce, typing extension and zero-delay control paths (D6)', () => {
  it('aggregates a debounced batch into one Dialogue job with all messages', async () => {
    const h = await startDialogueHost({ debounceCoalesceMs: 0, debounceMaxWaitMs: 0 })
    const runtime = h.runtime as unknown as {
      schedule(key: string, work: () => Promise<void>): void
      dialogueTurn(job: unknown): Promise<void>
      enqueueDialogue(trigger: unknown, clarification: boolean): boolean
    }
    const works: (() => Promise<void>)[] = []
    runtime.schedule = (_key, work) => { works.push(work) }
    const turn = vi.fn(async (_job: unknown) => {})
    runtime.dialogueTurn = turn
    const first = feishu('9201', '@bot 第一条')
    const second = feishu('9202', '@bot 第二条')
    expect(runtime.enqueueDialogue(first, false)).toBe(true)
    expect(runtime.enqueueDialogue(second, false)).toBe(true)
    await works.at(-1)!()
    expect(turn).toHaveBeenCalledTimes(1)
    const job = turn.mock.calls[0]![0] as unknown as { prompt: string; receiptId: string; trigger: { id: string } }
    expect(job.receiptId).toBe(`dialogue:${first.id}`)
    expect(job.prompt).toContain('第一条')
    expect(job.prompt).toContain('第二条')
    expect(job.trigger.id).toBe(second.id)
  })

  it('extends the private debounce window for typing but never past maxWaitMs', async () => {
    const h = await startDialogueHost({ debounceCoalesceMs: 1000, debounceMaxWaitMs: 2500, typingExtendMs: 1500 })
    const runtime = h.runtime as unknown as {
      schedule(key: string, work: () => Promise<void>): void
      enqueueDialogue(trigger: unknown, clarification: boolean): boolean
    }
    runtime.schedule = () => {}
    const trigger = feishu('9203', '@bot 私聊', { chat_type: 'p2p' })
    expect(runtime.enqueueDialogue(trigger, false)).toBe(true)
    const logical = `dialogue:private:${trigger.channel!.thread}`
    const before = h.runtime.roleQueues.nextReadyAt('dialogue', logical)!
    const extend = vi.spyOn(h.runtime.roleQueues, 'extendCoalesce')
    h.runtime.notePeerTyping({ channel: 'private', conversation_id: trigger.channel!.thread, event_type: 'typing', at_ms: Date.now() })
    expect(extend).toHaveBeenCalledWith('dialogue', logical, 1500)
    const after = h.runtime.roleQueues.nextReadyAt('dialogue', logical)!
    expect(after).toBeGreaterThanOrEqual(before)
    const firstEnqueued = before - 1000
    expect(after).toBeLessThanOrEqual(firstEnqueued + 2500)
    const calls = extend.mock.calls.length
    h.runtime.notePeerTyping({ channel: 'private', conversation_id: trigger.channel!.thread, event_type: 'stop', at_ms: Date.now() })
    expect(extend.mock.calls.length).toBe(calls)
  })

})

describe('fine-grained Barge-in (D5)', () => {
  it('interrupts every private human message but only @bot/reply-to-bot group messages', async () => {
    const h = await startDialogueHost()
    const controller = (h.runtime as unknown as { dialogueBargeIn: { begin(id: string): AbortController } })
      .dialogueBargeIn.begin('dialogue:private:10001')
    h.runtime.noteDialogueInbound({ channel: 'private', conversationId: '10001', mentionedBot: false, replyToBot: false, human: true })
    expect(controller.signal.aborted).toBe(true)

    const group = (h.runtime as unknown as { dialogueBargeIn: { begin(id: string): AbortController } })
      .dialogueBargeIn.begin('dialogue:group:20001')
    h.runtime.noteDialogueInbound({ channel: 'group', conversationId: '20001', mentionedBot: false, replyToBot: false, human: true })
    expect(group.signal.aborted).toBe(false)
    h.runtime.noteDialogueInbound({ channel: 'group', conversationId: '20001', mentionedBot: true, replyToBot: false, human: true })
    expect(group.signal.aborted).toBe(true)

    const nonHuman = (h.runtime as unknown as { dialogueBargeIn: { begin(id: string): AbortController } })
      .dialogueBargeIn.begin('dialogue:group:20002')
    h.runtime.noteDialogueInbound({ channel: 'group', conversationId: '20002', mentionedBot: true, replyToBot: false, human: false })
    expect(nonHuman.signal.aborted).toBe(false)
  })
})

describe('bare-text fallback and one-click rollback (D7/D9)', () => {
  it('honours toolLoopEnabled=false, exposes no expression tools, and sends the legacy single receipt', async () => {
    const h = await startDialogueHost({ toolLoopEnabled: false, debounceCoalesceMs: 0, debounceMaxWaitMs: 0 })
    const trigger = feishu('9302', '@bot 回退')
    h.runtime.receive(trigger)
    h.runtime.afterReceive(trigger, { action: 'dialogue', reason: 'chat', ticketId: null, needsClarification: false })
    // D9: the disabled mode must not register send_bubble; locate the Session from the live role mapping instead of
    // a Brain candidate delivery that happens to quote the same message text.
    const logical = `dialogue:group:${trigger.channel!.thread}`
    await waitFor(() => h.runtime.roleSessions.agentSessionIdOf(logical) !== undefined)
    const sessionId = h.runtime.roleSessions.agentSessionIdOf(logical)!
    await waitFor(() => h.deliveries.mock.calls.some(([call]) => call.sessionId === sessionId))
    const initial = h.deliveries.mock.calls.find(([call]) => call.sessionId === sessionId)!
    expect(h.tools.get(sessionId)?.has('send_bubble')).toBe(false)
    expect(h.tools.get(sessionId)?.has('react_emoji')).toBe(false)
    expect(h.tools.get(sessionId)?.has('finish_turn')).toBe(false)
    const agent = fakeAgent(h, sessionId)
    const send = vi.spyOn(h.runtime.outbox, 'send')
    // The first-round prompt carries the explicit plain-text fallback instruction.
    expect(initial[0].text).toContain('当前为纯文本回退模式')
    agent.session.append('assistant/message', { message: { id: 'assistant-legacy', content: [{ type: 'text', text: '旧路径回复。' }] } })
    agent.status = 'idle'
    await waitFor(() => send.mock.calls.length === 1)
    expect(send.mock.calls.map(([message]) => ({ id: message.id, text: message.text })))
      .toEqual([{ id: `dialogue:${trigger.id}`, text: '旧路径回复。' }])
  })
})

describe('E03 revocation fence (D4/D8)', () => {
  it('refuses a bubble after the turn scope is revoked and never queues an Outbox intent', async () => {
    const h = await startDialogueHost({ debounceCoalesceMs: 0, debounceMaxWaitMs: 0 })
    const trigger = feishu('9401', '@bot 撤权')
    const sessionId = await startDialogueTurn(h, trigger)
    const agent = fakeAgent(h, sessionId)
    agent.session.append('assistant/message', { message: { id: 'assistant-revoked', content: [] } })
    const scope = (h.runtime as unknown as { roleScope(trigger: unknown): string }).roleScope(trigger)
    h.runtime.admission.deny(scope, 'test revocation')
    const refused = await h.runTool(sessionId, 'send_bubble', { text: '不应发送。' })
    expect(refused.ok).toBe(false)
    expect(h.runtime.store.receipts.get(`dialogue:${trigger.id}:b0`)).toBeUndefined()
    h.runtime.admission.allow(scope)
    agent.status = 'idle'
    expect(h.runtime.store.receipts.get(`dialogue:${trigger.id}:b0`)).toBeUndefined()
  })
})
