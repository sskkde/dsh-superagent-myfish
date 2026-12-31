/**
 * T05 (docs #99): Runtime integration for the chat sticker library.
 * Covers compact Dialogue tag injection, send_sticker (private/group, single-sticker turn limit, anti-repeat,
 * bubbleTail ordering, standalone finish_turn), owner-private background auto-fill, group read-only isolation,
 * controlled inbound image attachments in Brain/Dialogue model input, and owner-driven image/URL ingest tool loops.
 * All network, reviewer, model and Outbox effects are injected fakes; no test touches the network or a real model.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { key, type ChannelRef, type Ticket, type Trigger } from '../src/core/index.ts'
import { ALLOWED_LOCAL_TOOLS, assertLocalToolSurface } from '../src/app/sessions.ts'
import { executorTools } from '../src/app/tools/executor.ts'
import { SettingsSchema } from '../src/policy.ts'
import {
  StickerIngestService,
  StickerStore,
  type StickerFetch,
  type StickerHostResolver,
  type StickerVisionReviewer,
} from '../src/stickers/index.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

const OWNER = '10001'
const OTHER = '10002'
const GROUP = '20001'
const T0 = '2026-12-28T00:00:00.000Z'
const PUBLIC_IP = '1.2.3.4'
const DIALOGUE = {
  toolLoopEnabled: true,
  maxBubblesPrivate: 4,
  maxBubblesGroup: 2,
  maxBubbleChars: 500,
  debounceCoalesceMs: 0,
  debounceMaxWaitMs: 0,
  typingEnabled: false,
  typingDebounceExtendEnabled: false,
  typingExtendMs: 0,
  ackEmojiEnabled: false,
  ackDelayMs: 0,
}

const hosts: Host[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const host of hosts.splice(0)) {
    for (let round = 0; round < 6; round += 1) {
      const running = [...host.agents.entries()].filter(([, agent]) => agent.status !== 'idle')
      if (running.length === 0) break
      for (const [, agent] of running) agent.status = 'idle'
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    await new Promise(resolve => setTimeout(resolve, 20))
    await host.stop()
  }
})

const until = async (predicate: () => boolean): Promise<void> => {
  await vi.waitFor(() => { expect(predicate()).toBe(true) }, { timeout: 5_000, interval: 20 })
}

function png(width = 64, height = 64, padding = 0): Buffer {
  const bytes = Buffer.alloc(24 + padding)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0)
  bytes.writeUInt32BE(13, 8)
  bytes.write('IHDR', 12, 'ascii')
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return bytes
}

function fakeResponse(body: Uint8Array): Response {
  const payload = body
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (payload.byteLength > 0) controller.enqueue(payload)
      controller.close()
    },
  })
  return { status: 200, headers: new Headers({ 'content-type': 'image/png' }), body: stream } as unknown as Response
}

const roleCore = (input: { role: 'brain' | 'dialogue'; audience: 'group' | 'private' | 'task'; at: string; basePromptOverride?: string }) => ({
  revision: `core-${input.role}-${input.audience}`,
  personaRevision: 'p1', diaryRevision: 'd1', moodRevision: 'm1', moodAsOf: null as string | null,
  audience: input.audience === 'group' ? 'group' as const : input.audience === 'private' ? 'owner_private' as const : 'task_private' as const,
  diary: [], sections: [{ id: 'identity', text: input.basePromptOverride ?? 'base role prompt' }],
})

async function makeHost(): Promise<Host> {
  const host = await startRuntime(undefined, { local: true })
  hosts.push(host)
  host.runtime.setCoreSource(() => ({
    revision: 'sticker-runtime-core',
    snapshot: roleCore,
    management: { parse: () => ({ ok: false as const, code: 'NOT_A_COMMAND' }), execute: async () => ({ ok: false as const, code: 'NOT_A_COMMAND' }) },
  }))
  host.runtime.setManagementOwnerIdSource(() => OWNER)
  host.runtime.setChannelPolicySource(() => ({ owner_ids: [OWNER], allowed_groups: [GROUP] }))
  const settings = host.runtime.store.settings()
  host.runtime.store.saveSettings(SettingsSchema.parse({
    ...settings,
    policy: { ...settings.policy, sources: { ...settings.policy.sources, qq: { allowed: [{ id: OWNER, name: 'Owner' }, { id: OTHER, name: 'Other' }] } } },
  }))
  await host.runtime.settings.save('dialogue', DIALOGUE, host.runtime.store.blockRevision('dialogue'), 'panel')
  return host
}

const privateChannel = (owner = OWNER): ChannelRef => ({ source: 'qq', thread: owner, address: { kind: 'private', conversation_id: owner } })
const groupChannel = (): ChannelRef => ({ source: 'qq', thread: GROUP, address: { kind: 'group', conversation_id: GROUP } })

function qqTrigger(id: string, text: string, channel: ChannelRef, meta: Record<string, unknown> = {}, actorId = OWNER): Trigger {
  return {
    id, source: 'qq', threads: [{ source: 'qq', id: channel.thread }], actor: { source: 'qq', id: actorId },
    human: true, addressed: channel.address.kind === 'private' ? 'direct' : 'mention', at: T0, text, channel,
    meta: {
      event_key: id, injected: false, replayed: false,
      audience: channel.address.kind === 'private' ? { kind: 'owner_private' } : { kind: 'group' },
      ...meta,
    },
  }
}

function agentOf(host: Host, sessionId: string): {
  status: string
  session: { append(type: string, data: unknown): void }
  inbox: { nextTurn: { content?: readonly unknown[] }[]; nextStep: { content?: readonly unknown[] }[] }
} {
  return host.agents.get(sessionId) as unknown as {
    status: string
    session: { append(type: string, data: unknown): void }
    inbox: { nextTurn: { content?: readonly unknown[] }[]; nextStep: { content?: readonly unknown[] }[] }
  }
}

function imageBlocksOf(host: Host, sessionId: string): { type: string; attachment: { attachmentId: string } }[] {
  const agent = agentOf(host, sessionId)
  const messages = [...agent.inbox.nextTurn, ...agent.inbox.nextStep]
  return messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
    .filter((block): block is { type: string; attachment: { attachmentId: string } } =>
      typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'image')
}

function dialogueToolTurns(host: Host): Map<string, { sent: { receiptId: string; text: string }[]; stickers: number; bubbles: number }> {
  return (host.runtime as unknown as { dialogueToolTurns: Map<string, { sent: { receiptId: string; text: string }[]; stickers: number; bubbles: number }> }).dialogueToolTurns
}

async function startDialogue(host: Host, trigger: Trigger): Promise<{ sessionId: string; logical: string; agent: ReturnType<typeof agentOf> }> {
  const kind = trigger.channel!.address.kind === 'private' ? 'private' : 'group'
  const logical = `dialogue:${kind}:${trigger.channel!.thread}`
  const before = host.deliveries.mock.calls.length
  host.runtime.receive(trigger)
  host.runtime.afterReceive(trigger, { action: 'dialogue', reason: 'chat', ticketId: null, needsClarification: false })
  await until(() => {
    const sessionId = host.runtime.roleSessions.agentSessionIdOf(logical)
    return sessionId !== undefined && host.deliveries.mock.calls.slice(before).some(([call]) => call.sessionId === sessionId)
  })
  const sessionId = host.runtime.roleSessions.agentSessionIdOf(logical)!
  return { sessionId, logical, agent: agentOf(host, sessionId) }
}

async function runDialogueTool(host: Host, sessionId: string, name: string, args: unknown): Promise<Record<string, unknown>> {
  return await host.runTool(sessionId, name, args)
}

async function finishDialogueTurn(host: Host, state: { sessionId: string; logical: string; agent: ReturnType<typeof agentOf> }): Promise<void> {
  await runDialogueTool(host, state.sessionId, 'finish_turn', { mode: 'done' })
  state.agent.status = 'idle'
  await until(() => !dialogueToolTurns(host).has(state.logical) && host.runtime.roleQueues.pending('dialogue', state.logical) === 0)
}

async function startBrain(host: Host, trigger: Trigger): Promise<{ sessionId: string; logical: string }> {
  const kind = trigger.channel!.address.kind === 'private' ? 'private' : 'group'
  const logical = `brain:${kind}:${trigger.channel!.thread}`
  const before = host.deliveries.mock.calls.length
  host.runtime.receive(trigger)
  host.runtime.afterReceive(trigger, { action: 'brain', reason: 'ADDRESSED', ticketId: null, needsClarification: false })
  await until(() => {
    const sessionId = host.runtime.roleSessions.agentSessionIdOf(logical)
    return sessionId !== undefined && host.deliveries.mock.calls.slice(before).some(([call]) => call.sessionId === sessionId)
  })
  return { sessionId: host.runtime.roleSessions.agentSessionIdOf(logical)!, logical }
}

async function endBrain(host: Host, trigger: Trigger, sessionId: string): Promise<void> {
  await host.runTool(sessionId, 'brain_decide', { trigger_id: trigger.id, kind: 'ignore', reason: 'no work' })
  agentOf(host, sessionId).status = 'idle'
}

function addSticker(host: Host, tags: readonly string[], padding = 0, filename = 'secret-name.png'): { id: string } {
  const added = host.runtime.stickerStore.addImage({ buffer: png(64, 64, padding), source: 'qq_private', filename, tags })
  if (!added.ok) throw new Error(`sticker add failed: ${added.reason}`)
  return added.record
}

describe('Dialogue sticker prompt and send_sticker (#99)', () => {
  it('injects only compact available tag names and omits filenames and paths', async () => {
    const host = await makeHost()
    addSticker(host, ['大笑'], 1, 'hidden-laugh.png')
    addSticker(host, ['摸鱼'], 2, 'secret-moyu.png')
    const trigger = qqTrigger('dialogue-tag-prompt', '在吗', privateChannel())
    const state = await startDialogue(host, trigger)
    const initial = host.deliveries.mock.calls.find(([call]) => call.sessionId === state.sessionId)![0].text
    expect(initial).toContain('大笑')
    expect(initial).toContain('摸鱼')
    expect(initial).not.toContain('hidden-laugh')
    expect(initial).not.toContain('secret-moyu')
    expect(initial).not.toContain('.png')
    expect(initial).not.toContain(host.directory)
    expect(initial).not.toContain('stickers/')
    await finishDialogueTurn(host, state)
  })

  it('never injects sticker tags into a task notice and refuses send_sticker there', async () => {
    const host = await makeHost()
    addSticker(host, ['摸鱼'], 15)
    const trigger = qqTrigger('dialogue-notice-sticker', '审批回来了', privateChannel())
    const send = vi.spyOn(host.runtime.outbox, 'send').mockImplementation(() => {})
    const logical = `dialogue:private:${OWNER}`
    ;(host.runtime as unknown as {
      enqueueApprovalStatus(trigger: Trigger, channel: ChannelRef, id: string, status: string): void
    }).enqueueApprovalStatus(trigger, trigger.channel!, 'approval-123', 'approved')
    await until(() => {
      const sessionId = host.runtime.roleSessions.agentSessionIdOf(logical)
      return sessionId !== undefined && host.deliveries.mock.calls.some(([call]) => call.sessionId === sessionId)
    })
    const sessionId = host.runtime.roleSessions.agentSessionIdOf(logical)!
    const initial = host.deliveries.mock.calls.find(([call]) => call.sessionId === sessionId)![0].text
    expect(initial).not.toContain('当前可用表情包标签')
    expect(initial).not.toContain('摸鱼')
    const agent = agentOf(host, sessionId)
    stateAppendix(agent, 'assistant-notice-sticker')
    expect(await runDialogueTool(host, sessionId, 'send_sticker', { tag: '摸鱼' }))
      .toEqual({ ok: false, code: 'STICKER_NOTICE_FORBIDDEN' })
    expect(send).not.toHaveBeenCalled()
    expect(host.runtime.stickerStore.list({ tag: '摸鱼' })[0]?.lastSentAt).toBeNull()
    expect(await runDialogueTool(host, sessionId, 'finish_turn', { mode: 'done' }))
      .toMatchObject({ ok: true, mode: 'done', bubbles: 0, stickers: 0 })
    agent.status = 'idle'
    await until(() => !dialogueToolTurns(host).has(logical))
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0]![0]).toMatchObject({
      id: `${key('approval-status', 'approval-123', trigger.id)}:b0`,
      text: '审批已通过。',
    })
    expect(send.mock.calls[0]![0].sticker).toBeUndefined()
  })

  it('sends a sticker in private and group chats, rejects a second sticker in the same turn, and finishes with done', async () => {
    const host = await makeHost()
    const record = addSticker(host, ['摸鱼'], 3)
    const send = vi.spyOn(host.runtime.outbox, 'send').mockImplementation(() => {})
    const bytes = png(64, 64, 3)

    const privateTrigger = qqTrigger('dialogue-sticker-private', '来张摸鱼图', privateChannel())
    const privateTurn = await startDialogue(host, privateTrigger)
    stateAppendix(privateTurn.agent, 'assistant-sticker-private')
    const first = await runDialogueTool(host, privateTurn.sessionId, 'send_sticker', { tag: '摸鱼' })
    expect(first).toMatchObject({ ok: true, tag: '摸鱼', sticker_id: record.id, stickers: 1, remaining: 0 })
    const second = await runDialogueTool(host, privateTurn.sessionId, 'send_sticker', { tag: '摸鱼' })
    expect(second).toEqual({ ok: false, code: 'STICKER_TURN_LIMIT' })
    expect(send).toHaveBeenCalledTimes(1)
    const message = send.mock.calls[0]![0]
    expect(message.id).toBe(`dialogue:${privateTrigger.id}:b0`)
    expect(message.text).toBe('[表情包: 摸鱼]')
    expect(message.sticker).toMatchObject({
      kind: 'sticker', stickerId: record.id, tag: '摸鱼', mime: 'image/png',
      contentBase64: bytes.toString('base64'), subType: 1, summary: '[动画表情]',
    })
    expect(message.roleSession).toMatchObject({ role: 'dialogue', logicalSessionId: privateTurn.logical })
    const finished = await runDialogueTool(host, privateTurn.sessionId, 'finish_turn', { mode: 'done' })
    expect(finished).toMatchObject({ ok: true, mode: 'done', bubbles: 0, stickers: 1 })
    expect(dialogueToolTurns(host).get(privateTurn.logical)!.sent.map(item => item.text)).toEqual(['[表情包: 摸鱼]'])
    privateTurn.agent.status = 'idle'
    await until(() => !dialogueToolTurns(host).has(privateTurn.logical))

    send.mockClear()
    const groupTrigger = qqTrigger('dialogue-sticker-group', '群聊来张图', groupChannel())
    const groupTurn = await startDialogue(host, groupTrigger)
    stateAppendix(groupTurn.agent, 'assistant-sticker-group')
    const groupFirst = await runDialogueTool(host, groupTurn.sessionId, 'send_sticker', { tag: '摸鱼' })
    expect(groupFirst).toMatchObject({ ok: true, tag: '摸鱼', sticker_id: record.id })
    expect(await runDialogueTool(host, groupTurn.sessionId, 'send_sticker', { tag: '摸鱼' }))
      .toEqual({ ok: false, code: 'STICKER_TURN_LIMIT' })
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0]![0].channel.address.kind).toBe('group')
    expect(send.mock.calls[0]![0].text).toBe('[表情包: 摸鱼]')
    expect(await runDialogueTool(host, groupTurn.sessionId, 'finish_turn', { mode: 'done' }))
      .toMatchObject({ ok: true, mode: 'done', stickers: 1 })
    groupTurn.agent.status = 'idle'
    await until(() => !dialogueToolTurns(host).has(groupTurn.logical))
  })

  it('avoids consecutive repeats across same-tag turns and keeps recent sticker ids in MRU order', async () => {
    const host = await makeHost()
    host.runtime.stickerStore = new StickerStore({ stateDir: host.directory, random: () => 0.99 })
    addSticker(host, ['摸鱼'], 4)
    addSticker(host, ['摸鱼'], 5)
    vi.spyOn(host.runtime.outbox, 'send').mockImplementation(() => {})
    const stickers: string[] = []
    for (let index = 0; index < 4; index += 1) {
      const trigger = qqTrigger(`dialogue-no-repeat-${index + 1}`, '再来一张', privateChannel())
      const turn = await startDialogue(host, trigger)
      stateAppendix(turn.agent, `assistant-no-repeat-${index + 1}`)
      const sent = await runDialogueTool(host, turn.sessionId, 'send_sticker', { tag: '摸鱼' })
      expect(sent.ok).toBe(true)
      stickers.push(sent.sticker_id as string)
      await finishDialogueTurn(host, turn)
      if (index === 2) {
        expect(stickers[2]).not.toBe(stickers[1])
        expect((host.runtime as unknown as { stickerRecentIds: string[] }).stickerRecentIds)
          .toEqual([stickers[1], stickers[2]])
      }
    }
    expect(stickers[3]).not.toBe(stickers[2])
    expect((host.runtime as unknown as { stickerRecentIds: string[] }).stickerRecentIds)
      .toEqual([stickers[2], stickers[3]])
  })

  it('serializes send_bubble and send_sticker through the same bubbleTail and preserves summary order', async () => {
    const host = await makeHost()
    addSticker(host, ['摸鱼'], 6)
    const trigger = qqTrigger('dialogue-serial-sticker', '先说一句再来图', privateChannel())
    const state = await startDialogue(host, trigger)
    stateAppendix(state.agent, 'assistant-serial-sticker')
    const send = vi.spyOn(host.runtime.outbox, 'send').mockImplementation(() => {})
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let results: Record<string, unknown>[] | undefined
    try {
      const pending = Promise.all([
        runDialogueTool(host, state.sessionId, 'send_bubble', { text: '先说一句。' }),
        runDialogueTool(host, state.sessionId, 'send_sticker', { tag: '摸鱼' }),
      ])
      await vi.advanceTimersByTimeAsync(5_000)
      results = await pending
    } finally {
      vi.useRealTimers()
    }
    expect(results!.every(result => result.ok === true)).toBe(true)
    expect(send.mock.calls.map(([message]) => ({ id: message.id, text: message.text }))).toEqual([
      { id: `dialogue:${trigger.id}:b0`, text: '先说一句。' },
      { id: `dialogue:${trigger.id}:b1`, text: '[表情包: 摸鱼]' },
    ])
    expect(send.mock.calls[1]![0].sticker).toBeDefined()
    expect(dialogueToolTurns(host).get(state.logical)!.sent.map(item => item.text))
      .toEqual(['先说一句。', '[表情包: 摸鱼]'])
    expect(await runDialogueTool(host, state.sessionId, 'finish_turn', { mode: 'done' }))
      .toMatchObject({ ok: true, bubbles: 1, stickers: 1 })
    state.agent.status = 'idle'
    await until(() => !dialogueToolTurns(host).has(state.logical))
  })

  it('cancels a queued sticker on barge-in without writing an Outbox intent', async () => {
    const host = await makeHost()
    addSticker(host, ['摸鱼'], 7)
    const trigger = qqTrigger('dialogue-barge-sticker', '打断测试', privateChannel())
    const state = await startDialogue(host, trigger)
    stateAppendix(state.agent, 'assistant-barge-sticker')
    const send = vi.spyOn(host.runtime.outbox, 'send').mockImplementation(() => {})
    expect(await runDialogueTool(host, state.sessionId, 'send_bubble', { text: '第一句。' })).toMatchObject({ ok: true })
    const pending = runDialogueTool(host, state.sessionId, 'send_sticker', { tag: '摸鱼' })
    host.runtime.noteDialogueInbound({
      channel: 'private', conversationId: trigger.channel!.thread, mentionedBot: false, replyToBot: false, human: true,
    })
    expect(await pending).toMatchObject({ ok: false, code: 'USER_INTERRUPTED' })
    expect(send.mock.calls.map(([message]) => message.id)).toEqual([`dialogue:${trigger.id}:b0`])
    expect(host.runtime.store.receipts.get(`dialogue:${trigger.id}:b1`)).toBeUndefined()
    state.agent.status = 'idle'
    await until(() => !dialogueToolTurns(host).has(state.logical))
  })
})

function stateAppendix(agent: ReturnType<typeof agentOf>, messageId: string): void {
  agent.session.append('assistant/message', { message: { id: messageId, content: [] } })
}

describe('owner-private auto-fill and group read-only isolation (#99)', () => {
  it('triggers asynchronous auto-fill for a thin tag only in owner private, never in group chat', async () => {
    const host = await makeHost()
    addSticker(host, ['摸鱼'], 8)
    vi.spyOn(host.runtime.outbox, 'send').mockImplementation(() => {})
    let resolveAutoFill!: (value: unknown) => void
    const autoFill = vi.fn((_input: unknown) => new Promise(resolve => { resolveAutoFill = resolve }))
    const autoFillStatus = vi.fn(() => ({
      allowed: true, tag: '摸鱼', tagCount: 1, dailyUsed: 0, dailyLimit: 10, remainingToday: 10, cooldownUntil: null,
    }))
    ;(host.runtime as unknown as { stickerIngest: unknown }).stickerIngest = {
      store: host.runtime.stickerStore,
      autoFill, autoFillStatus,
      ingestFromPrivateChat: vi.fn(), downloadImage: vi.fn(), ingestFromConsole: vi.fn(), ingestWebSearch: vi.fn(),
    }

    const privateTrigger = qqTrigger('dialogue-autofill-private', '再来张摸鱼', privateChannel())
    const privateTurn = await startDialogue(host, privateTrigger)
    stateAppendix(privateTurn.agent, 'assistant-autofill-private')
    const sent = await runDialogueTool(host, privateTurn.sessionId, 'send_sticker', { tag: '摸鱼' })
    expect(sent).toMatchObject({ ok: true, tag: '摸鱼' })
    await until(() => autoFill.mock.calls.length === 1)
    expect(autoFillStatus).toHaveBeenCalledWith('摸鱼', { audience: 'owner_private' })
    expect(autoFill.mock.calls[0]![0]).toMatchObject({ audience: 'owner_private', tag: '摸鱼', candidates: [] })
    resolveAutoFill({
      allowed: true, tag: '摸鱼', tagCount: 1, dailyUsed: 0, dailyLimit: 10, remainingToday: 10, cooldownUntil: null, added: [], attempts: [],
    })
    await finishDialogueTurn(host, privateTurn)

    autoFill.mockClear()
    autoFillStatus.mockClear()
    const groupTrigger = qqTrigger('dialogue-autofill-group', '群里来张摸鱼', groupChannel())
    const groupTurn = await startDialogue(host, groupTrigger)
    stateAppendix(groupTurn.agent, 'assistant-autofill-group')
    expect(await runDialogueTool(host, groupTurn.sessionId, 'send_sticker', { tag: '摸鱼' })).toMatchObject({ ok: true })
    await finishDialogueTurn(host, groupTurn)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(autoFill).not.toHaveBeenCalled()
    expect(autoFillStatus).not.toHaveBeenCalled()
  })

  it('keeps group Brain sticker tools strictly read-only and rejects every write tool call', async () => {
    const host = await makeHost()
    const record = addSticker(host, ['摸鱼'], 9)
    const groupTrigger = qqTrigger('brain-sticker-group-readonly', '列一下表情包', groupChannel())
    const brain = await startBrain(host, groupTrigger)
    const internals = host.runtime as unknown as {
      roleProfile(input: { role: 'brain'; purpose?: string; audience: 'group' | 'private' | 'task' }): { tools: readonly string[] } | undefined
    }
    const groupTools = internals.roleProfile({ role: 'brain', purpose: 'decision', audience: 'group' })?.tools ?? []
    expect(groupTools).toContain('sticker_list')
    for (const tool of ['sticker_ingest_current_image', 'sticker_ingest_url', 'sticker_update_tags', 'sticker_delete']) {
      expect(groupTools).not.toContain(tool)
    }
    const guard = host.toolGuards.get(brain.sessionId)?.at(-1)
    expect(guard).toBeDefined()
    expect(guard!({ name: 'sticker_delete', arguments: { sticker_id: record.id } })).toBe('TOOL_NOT_IN_PROFILE')
    expect(await host.runTool(brain.sessionId, 'sticker_list', {})).toMatchObject({ ok: true })
    for (const [name, args] of [
      ['sticker_ingest_current_image', { tags: ['摸鱼'] }],
      ['sticker_ingest_url', { urls: ['https://images.example.invalid/a.png'] }],
      ['sticker_update_tags', { sticker_id: record.id, tags: ['大笑'] }],
      ['sticker_delete', { sticker_id: record.id }],
    ] as const) {
      expect(await host.runTool(brain.sessionId, name, args)).toEqual({ ok: false, code: 'STICKER_WRITE_NOT_ALLOWED' })
    }
    expect(host.runtime.stickerStore.list()).toHaveLength(1)
    await endBrain(host, groupTrigger, brain.sessionId)
  })
})

describe('inbound image attachments and owner-driven ingest tools (#99)', () => {
  it('reviews a private-chat image after attachments and the prepared LLM call mount lazily', async () => {
    const host = await makeHost()
    const attachmentService = {
      saveImage: vi.fn(async (input: { data: Buffer; mediaType: string; name: string }) => ({
        attachmentId: 'att-review-1', mediaType: input.mediaType, bytes: input.data.byteLength, width: 64, height: 64,
      })),
      readImage: vi.fn(),
    }
    host.ctx.reflect.provide('attachments', attachmentService as never)
    const llm = host.ctx.get('llm' as never) as unknown as {
      prepareCall?: (config: { provider: string; model: string }, signal?: AbortSignal) => Promise<{
        inputModalities: string[]
        config: { provider: string; model: string }
        stream: () => AsyncIterable<{ type: 'text-delta'; text: string }>
      }>
    }
    const prepareCall = vi.fn(async (config: { provider: string; model: string }) => ({
      inputModalities: ['text', 'image'],
      config: { provider: config.provider, model: config.model },
      async *stream() { yield { type: 'text-delta' as const, text: '{"tags":["摸鱼"]}' } },
    }))
    llm.prepareCall = prepareCall as never

    const result = await host.runtime.stickerIngest.ingestFromPrivateChat({ buffer: png(64, 64, 70) })
    expect(result).toMatchObject({ ok: true, status: 'added', tagsApplied: ['摸鱼'], fallbackUsed: false })
    if (result.ok) {
      expect(result.record.source).toBe('qq_private')
      expect(result.record.tags).toEqual(['摸鱼'])
    }
    expect(attachmentService.saveImage).toHaveBeenCalledTimes(1)
    expect(prepareCall).toHaveBeenCalledTimes(1)
    expect(prepareCall.mock.calls[0]![0]).toMatchObject({
      provider: 'host-provider', model: 'host-model', maxTokens: 512, temperature: 0,
    })
    expect(prepareCall.mock.calls[0]![0]).not.toHaveProperty('reasoningEffort')
  })

  it('treats a failed model capability lookup as image-capable and only explicit text-only arrays as false', async () => {
    const host = await makeHost()
    const llm = host.ctx.get('llm' as never) as unknown as {
      resolveModelInfo?: (provider: string, model: string, signal?: AbortSignal) => Promise<{ inputModalities?: string[] }>
    }
    const runtime = host.runtime as unknown as { modelSupportsImages(agent: unknown): Promise<boolean> }
    const agent = { options: { provider: 'host-provider', model: 'host-model' } }
    llm.resolveModelInfo = vi.fn(async () => { throw new Error('capability unavailable') })
    expect(await runtime.modelSupportsImages(agent)).toBe(true)
    llm.resolveModelInfo = vi.fn(async () => ({ inputModalities: ['text'] }))
    expect(await runtime.modelSupportsImages(agent)).toBe(false)
    llm.resolveModelInfo = vi.fn(async () => ({ inputModalities: ['text', 'image'] }))
    expect(await runtime.modelSupportsImages(agent)).toBe(true)
  })

  it('passes controlled trigger image attachments to Dialogue and Brain model input and ignores malformed refs', async () => {
    const host = await makeHost()
    const image = png(64, 64, 10)
    const ref = { attachmentId: 'att-1', mediaType: 'image/png', bytes: image.byteLength, width: 64, height: 64 }
    const dialogueTrigger = qqTrigger('dialogue-image-attachment', '看看这张图 [图片]', privateChannel(),
      { attachments: [ref], image_kinds: ['image'] })
    const dialogue = await startDialogue(host, dialogueTrigger)
    expect(imageBlocksOf(host, dialogue.sessionId).map(block => block.attachment.attachmentId)).toEqual(['att-1'])
    await finishDialogueTurn(host, dialogue)
    // The test Agent inbox keeps every queued message; DSH claims a turn's messages, so clear the finished turn before
    // asserting the next (malformed) Dialogue turn adds no image blocks.
    dialogue.agent.inbox.nextTurn.length = 0
    dialogue.agent.inbox.nextStep.length = 0

    const brainTrigger = qqTrigger('brain-image-attachment', '看看这张图 [图片]', privateChannel(),
      { attachments: [ref], image_kinds: ['image'] })
    const brain = await startBrain(host, brainTrigger)
    expect(imageBlocksOf(host, brain.sessionId).map(block => block.attachment.attachmentId)).toEqual(['att-1'])
    expect(host.deliveries.mock.calls.some(([call]) => call.sessionId === brain.sessionId && call.text.includes('brain-image-attachment'))).toBe(true)
    await endBrain(host, brainTrigger, brain.sessionId)

    const malformedTrigger = qqTrigger('dialogue-image-malformed', '坏附件', privateChannel(),
      { attachments: [{ attachmentId: '', mediaType: 'image/png', bytes: 1, width: 64, height: 64 }], image_kinds: ['image'] })
    const malformed = await startDialogue(host, malformedTrigger)
    expect(imageBlocksOf(host, malformed.sessionId)).toEqual([])
    expect(host.deliveries.mock.calls.some(([call]) => call.sessionId === malformed.sessionId && call.text.includes('坏附件'))).toBe(true)
    await finishDialogueTurn(host, malformed)
  })

  it('stores an owner-requested screenshot, ingests a reviewed HTTPS URL, and manages tags and deletion', async () => {
    const host = await makeHost()
    const screenshot = png(64, 64, 11)
    const attachmentService = {
      saveImage: vi.fn(),
      readImage: vi.fn(async (ref: unknown) => ({ ref, data: screenshot })),
    }
    host.ctx.reflect.provide('attachments', attachmentService as never)
    const reviewer: StickerVisionReviewer = {
      reviewImage: vi.fn(async () => ({ approved: true, tags: ['摸鱼'] })),
    }
    const fetchSpy = vi.fn(async () => fakeResponse(png(64, 64, 12)))
    const resolveHost: StickerHostResolver = async () => [PUBLIC_IP]
    const ingest = new StickerIngestService({
      store: host.runtime.stickerStore, reviewer,
      fetch: fetchSpy as unknown as StickerFetch, resolveHost,
    })
    ;(host.runtime as unknown as { stickerIngest: unknown }).stickerIngest = ingest
    const ref = { attachmentId: 'att-shot-1', mediaType: 'image/png', bytes: screenshot.byteLength, width: 64, height: 64 }
    const trigger = qqTrigger('brain-owner-ingest', '把这张截图存进表情包库', privateChannel(),
      { attachments: [ref], image_kinds: ['image'] })
    const brain = await startBrain(host, trigger)

    const stored = await host.runTool(brain.sessionId, 'sticker_ingest_current_image', { tags: ['摸鱼'] })
    expect(stored).toMatchObject({
      ok: true, status: 'added', tagsApplied: ['摸鱼'], fallbackUsed: false, sticker: { source: 'qq_private' },
    })
    expect(attachmentService.readImage).toHaveBeenCalledWith(ref, expect.anything())
    expect(host.runtime.stickerStore.list({ tag: '摸鱼' })).toHaveLength(1)
    expect(JSON.stringify(stored)).not.toContain(host.directory)

    const web = await host.runTool(brain.sessionId, 'sticker_ingest_url', {
      urls: ['https://images.example.invalid/cat.png'], tag: '大笑',
    })
    expect(web).toMatchObject({ ok: true })
    expect((web.added as { tags: string[] }[])).toHaveLength(1)
    expect((web.added as { tags: string[] }[])[0]!.tags).toEqual(expect.arrayContaining(['大笑', '摸鱼']))
    expect(web.attempts).toEqual([{ status: 'added' }])
    expect(fetchSpy).toHaveBeenCalledWith('https://images.example.invalid/cat.png', expect.objectContaining({ redirect: 'manual' }))
    expect(reviewer.reviewImage).toHaveBeenCalledWith(expect.objectContaining({ mode: 'quality', targetTag: '大笑' }))
    expect(host.runtime.stickerStore.list({ tag: '大笑' })).toHaveLength(1)

    const blocked = await host.runTool(brain.sessionId, 'sticker_ingest_url', {
      urls: ['https://127.0.0.1/private.png'],
    })
    expect(blocked).toMatchObject({ ok: true, added: [], attempts: [{ status: 'rejected', reason: 'blocked_address' }] })
    expect(fetchSpy).toHaveBeenCalledTimes(1)

    const listed = await host.runTool(brain.sessionId, 'sticker_list', {})
    expect(listed).toMatchObject({ ok: true })
    const serialized = JSON.stringify(listed)
    expect(serialized).not.toContain(host.directory)
    expect(serialized).not.toContain('.png')
    expect((listed.tags as { tag: string; count: number }[])).toEqual(expect.arrayContaining([
      expect.objectContaining({ tag: '摸鱼', count: 2 }),
      expect.objectContaining({ tag: '大笑', count: 1 }),
    ]))

    const target = host.runtime.stickerStore.list({ tag: '摸鱼' })[0]!
    const updated = await host.runTool(brain.sessionId, 'sticker_update_tags', { sticker_id: target.id, tags: ['开心', '大笑'] })
    expect(updated).toMatchObject({ ok: true, sticker: { id: target.id, tags: ['开心', '大笑'] } })
    expect(host.runtime.stickerStore.list().find(record => record.id === target.id)?.tags).toEqual(['开心', '大笑'])
    expect(await host.runTool(brain.sessionId, 'sticker_delete', { sticker_id: target.id }))
      .toEqual({ ok: true, removed: true, sticker_id: target.id })
    expect(host.runtime.stickerStore.list().some(record => record.id === target.id)).toBe(false)
    await endBrain(host, trigger, brain.sessionId)
  })

  it('exposes the shared ingest service and the sticker console port through Runtime and HttpHost', async () => {
    const host = await makeHost()
    expect(typeof host.runtime.stickerIngest.ingestFromPrivateChat).toBe('function')
    expect(typeof host.runtime.stickerIngest.downloadImage).toBe('function')
    expect(host.runtime.stickerIngestService).toBe(host.runtime.stickerIngest)
    addSticker(host, ['开心'], 13)
    const port = host.runtime.stickerConsole()
    expect(await port.listAvailableTags()).toEqual(['开心'])
    expect(await port.listTagsWithCounts()).toEqual(expect.arrayContaining([
      expect.objectContaining({ tag: '开心', count: 1 }),
    ]))
    const httpHost = (host.runtime as unknown as { httpHost(): { stickerConsole?: () => unknown } }).httpHost()
    expect(httpHost.stickerConsole?.()).toBeDefined()
  })
})

describe('worker URL ingest bridge (#99 T05)', () => {
  it('adds sticker_ingest_url only when the host allows it and forwards the trusted execution ref', async () => {
    const stored = { id: 'ticket-sticker-bridge' } as unknown as Ticket
    const assertCurrent = vi.fn()
    const ingestStickerUrl = vi.fn(async () => ({ ok: true, added: [], attempts: [] }))
    const baseHost = {
      engine: { assertCurrent },
      store: { tickets: { get: () => stored }, atomic: <T>(work: () => T) => work() },
      sessions: {},
      resources: {},
      github: { deployment: { mode: 'repository' } },
    }
    const execution = { ticketId: 'ticket-sticker-bridge', assignmentId: 'assignment-1', ownerEpoch: 1 }
    const ownerHost = { ...baseHost, canIngestStickerUrl: () => true, ingestStickerUrl }
    const baseNames = executorTools(baseHost as never, stored, execution).map(tool => tool.name)
    const ownerTools = executorTools(ownerHost as never, stored, execution)
    expect(ownerTools.filter(tool => tool.name !== 'sticker_ingest_url').map(tool => tool.name)).toEqual(baseNames)
    const sticker = ownerTools.find(tool => tool.name === 'sticker_ingest_url')
    expect(sticker).toBeDefined()
    const result = await sticker!.execute({
      urls: ['https://images.example.invalid/cat.png'], tag: '摸鱼', tags: ['猫猫'],
    }, new AbortController().signal)
    expect(result).toEqual({ ok: true, added: [], attempts: [] })
    expect(assertCurrent).toHaveBeenCalledWith(execution)
    expect(ingestStickerUrl).toHaveBeenCalledWith({
      ticketId: 'ticket-sticker-bridge', execution,
      urls: ['https://images.example.invalid/cat.png'], tag: '摸鱼', tags: ['猫猫'],
    })

    assertCurrent.mockImplementationOnce(() => { throw new Error('STALE_EXECUTION_REF') })
    await expect(sticker!.execute({ urls: ['https://images.example.invalid/stale.png'] }, new AbortController().signal))
      .rejects.toThrow('STALE_EXECUTION_REF')
    expect(ingestStickerUrl).toHaveBeenCalledTimes(1)

    const deniedHost = { ...baseHost, canIngestStickerUrl: () => false, ingestStickerUrl }
    const onlyCan = { ...baseHost, canIngestStickerUrl: () => true }
    const onlyIngest = { ...baseHost, ingestStickerUrl }
    for (const host of [baseHost, deniedHost, onlyCan, onlyIngest]) {
      expect(executorTools(host as never, stored, execution).some(tool => tool.name === 'sticker_ingest_url')).toBe(false)
    }
    expect(ALLOWED_LOCAL_TOOLS as readonly string[]).toContain('sticker_ingest_url')
    expect(() => assertLocalToolSurface(['sticker_ingest_url'])).not.toThrow()
  })

  it('exposes and executes URL ingest only for a live owner-private ticket, never for group-origin tickets', async () => {
    const host = await makeHost()
    const ownerTrigger = qqTrigger('sticker-worker-owner-private', '找几张猫猫摸鱼表情包存进库', privateChannel())
    host.runtime.store.triggers.save(ownerTrigger)
    const baseTicket = {
      id: 'ticket-sticker-owner-private', title: 'sticker worker', decisionId: 'decision', mandate: {} as Ticket['mandate'],
      channels: [privateChannel()], assignments: [], inputs: [], undelivered: [],
      createdAt: T0, updatedAt: T0, origin: { triggerId: ownerTrigger.id, triggerIds: [ownerTrigger.id] },
    } as unknown as Ticket
    host.runtime.store.tickets.save(baseTicket)
    const internals = host.runtime as unknown as {
      toolHost: {
        canIngestStickerUrl?(ticket: Ticket): boolean
        ingestStickerUrl?(input: {
          ticketId: string
          execution: { ticketId: string; assignmentId: string; ownerEpoch: number }
          urls: string[]; tag?: string; tags?: string[]
        }): Promise<Record<string, unknown>>
      }
    }
    const ownerRef = { ticketId: baseTicket.id, assignmentId: 'assignment-1', ownerEpoch: 1 }
    expect(internals.toolHost.canIngestStickerUrl?.(baseTicket)).toBe(true)
    expect(executorTools(internals.toolHost as never, baseTicket, ownerRef).some(tool => tool.name === 'sticker_ingest_url')).toBe(true)

    const record = addSticker(host, ['猫猫'], 14, 'secret-web-image.png')
    const ingestWebSearch = vi.fn(async () => ({ added: [record], attempts: [{ status: 'added' }] }))
    ;(host.runtime as unknown as { stickerIngest: unknown }).stickerIngest = { ingestWebSearch }
    const result = await internals.toolHost.ingestStickerUrl!({
      ticketId: baseTicket.id, execution: ownerRef,
      urls: ['https://images.example.invalid/cat.png'], tag: '摸鱼', tags: ['猫猫'],
    })
    expect(ingestWebSearch).toHaveBeenCalledWith({
      candidates: [{ url: 'https://images.example.invalid/cat.png', suggestedTags: ['猫猫'] }], tag: '摸鱼',
    })
    expect(result).toMatchObject({
      ok: true, added: [{ id: record.id, tags: ['猫猫'] }], attempts: [{ status: 'added' }],
    })
    expect((result.added as Record<string, unknown>[])[0]).not.toHaveProperty('filename')
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain(host.directory)
    expect(serialized).not.toContain('secret-web-image.png')
    expect(serialized).not.toContain('base64')

    const groupTrigger = qqTrigger('sticker-worker-group-origin', '群里找几张表情包', groupChannel())
    host.runtime.store.triggers.save(groupTrigger)
    const groupTicket = {
      ...baseTicket, id: 'ticket-sticker-group-origin', channels: [groupChannel()],
      origin: { triggerId: groupTrigger.id, triggerIds: [groupTrigger.id] },
    } as Ticket
    host.runtime.store.tickets.save(groupTicket)
    expect(internals.toolHost.canIngestStickerUrl?.(groupTicket)).toBe(false)
    expect(executorTools(internals.toolHost as never, groupTicket, { ...ownerRef, ticketId: groupTicket.id })
      .some(tool => tool.name === 'sticker_ingest_url')).toBe(false)
    expect(await internals.toolHost.ingestStickerUrl!({
      ticketId: groupTicket.id, execution: { ...ownerRef, ticketId: groupTicket.id },
      urls: ['https://images.example.invalid/group.png'],
    })).toEqual({ ok: false, code: 'STICKER_WRITE_NOT_ALLOWED' })

    const groupTask = { ...baseTicket, id: 'ticket-sticker-group-task', taskChannel: privateChannel() } as Ticket
    host.runtime.store.tickets.save(groupTask)
    expect(internals.toolHost.canIngestStickerUrl?.(groupTask)).toBe(false)
    expect(await internals.toolHost.ingestStickerUrl!({
      ticketId: groupTask.id, execution: { ...ownerRef, ticketId: groupTask.id },
      urls: ['https://images.example.invalid/task.png'],
    })).toEqual({ ok: false, code: 'STICKER_WRITE_NOT_ALLOWED' })

    const ended = {
      ...baseTicket, id: 'ticket-sticker-ended', ended: { at: T0, by: 'executor' as const, outcome: 'completed' as const },
    } as Ticket
    host.runtime.store.tickets.save(ended)
    expect(internals.toolHost.canIngestStickerUrl?.(ended)).toBe(false)
    expect(ingestWebSearch).toHaveBeenCalledTimes(1)
  })
})
