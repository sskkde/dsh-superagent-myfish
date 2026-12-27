import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { UserError, type Ticket } from '../src/core/index.ts'
import { KV } from '../src/kv.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host

beforeEach(async () => {
  h = await startRuntime(undefined, { local: true })
  h.runtime.setCoreSource(() => ({
    revision: 'dual-projection-stub',
    snapshot: (input: { role: 'brain' | 'dialogue'; audience: 'group' | 'private' | 'task'; at: string; basePromptOverride?: string }) => ({
      revision: `dual-${input.role}-${input.audience}`,
      personaRevision: 'p1',
      diaryRevision: 'd1',
      moodRevision: 'm1',
      moodAsOf: null,
      audience: input.audience === 'group' ? 'group' as const : input.audience === 'private' ? 'owner_private' as const : 'task_private' as const,
      diary: [],
      sections: [{ id: 'identity', text: input.basePromptOverride ?? 'base role prompt' }],
    }),
    management: { parse: () => ({ ok: false as const, code: 'NOT_A_COMMAND' }),
      execute: async () => ({ ok: false as const, code: 'NOT_A_COMMAND' }) },
  }))
})

afterEach(async () => { await h.stop() })

const memoryScope = (sessionId: string) =>
  (h.runtime as unknown as { memoryAuthority: { memoryScopeOfSession(id: string): unknown } })
    .memoryAuthority.memoryScopeOfSession(sessionId)
const recordMemoryScope = (sessionId: string, input: Record<string, unknown>, role?: 'brain' | 'dialogue' | 'worker') =>
  (h.runtime as unknown as { recordMemoryScope(id: string, input: Record<string, unknown>, role?: 'brain' | 'dialogue' | 'worker'): void })
    .recordMemoryScope(sessionId, input, role)
const openRole = (input: Parameters<Host['runtime']['roleSessions']['open']>[0]) => h.runtime.roleSessions.open(input)
const brainSession = () => [...h.tools.keys()].find(id => h.tools.get(id)?.has('brain_decide') || h.tools.get(id)?.has('brain_progress_notify'))
const dialogueSession = () => [...h.agents.keys()].find(id => h.deliveries.mock.calls.some(([call]) => call.sessionId === id
  && (call.text.startsWith('请按你的日常说话风格自然回复') || call.text.includes('Express this task progress notice')
    || call.text.includes('Express this fixed progress fallback') || call.text.includes('Express this fixed local project notice'))))
const deliveries = () => h.deliveries.mock.calls.map(([call]) => call)
const traces = (kind: string) => h.runtime.store.keys('myfish:router:trace:')
  .map(key => h.runtime.store.get<Record<string, unknown>>(key))
  .filter((entry): entry is Record<string, unknown> => entry !== undefined && entry.kind === kind)

async function waitFor(predicate: () => boolean): Promise<void> {
  await vi.waitFor(() => { expect(predicate()).toBe(true) }, { timeout: 5_000, interval: 20 })
}

function brainTrigger(id: string, text = '你好') {
  return feishu(id, text)
}

const endTurn = (sessionId: string) => { h.agents.get(sessionId)!.status = 'idle' }
const promptOf = (sessionId: string) => deliveries().filter(call => call.sessionId === sessionId
  && (h.tools.get(sessionId)?.has('brain_decide') || h.tools.get(sessionId)?.has('brain_progress_notify')
    ? call.text.includes('A message reached the Router') || call.text.includes('A trusted Worker callback event reached the Router')
    : call.text.includes('请按你的日常说话风格自然回复') || call.text.includes('Express this task progress notice')
      || call.text.includes('Express this fixed progress fallback') || call.text.includes('Express this fixed local project notice'))).at(-1)?.text ?? ''
async function runDialogueReply(trigger: ReturnType<typeof feishu>, text: string): Promise<{ sessionId: string; receiptId: string }> {
  await h.runtime.settings.pause(true, 'panel')
  h.runtime.receive(trigger)
  h.runtime.afterReceive(trigger, { action: 'dialogue', reason: 'chat', ticketId: null, needsClarification: false })
  await waitFor(() => dialogueSession() !== undefined)
  const sessionId = dialogueSession()!
  const agent = h.agents.get(sessionId) as unknown as { status: string; session: { append(type: string, data: unknown): void } }
  agent.session.append('assistant/message', { message: { id: `assistant-${trigger.id}`, content: [{ type: 'text', text }] } })
  agent.status = 'idle'
  const receiptId = `dialogue:${trigger.id}`
  await waitFor(() => h.runtime.store.receipts.get(receiptId) !== undefined)
  return { sessionId, receiptId }
}
async function runBrainTurn(trigger: ReturnType<typeof feishu>): Promise<string> {
  h.runtime.receive(trigger)
  h.runtime.afterReceive(trigger, { action: 'brain', reason: 'ADDRESSED', ticketId: null, needsClarification: false })
  await waitFor(() => brainSession() !== undefined)
  const sessionId = brainSession()!
  await waitFor(() => promptOf(sessionId) !== '')
  return sessionId
}

const QQ_PRIVATE_CHANNEL = { source: 'qq', thread: 'owner-1', address: { conversation_id: 'owner-1', kind: 'private' as const } }
function seedDelegatedTicket(id: string, privateTarget = true): { trigger: ReturnType<typeof feishu>; ticket: Ticket; assignmentId: string } {
  const trigger = feishu(`wake-${id}`, '@bot 执行任务')
  h.runtime.store.triggers.save(trigger)
  const at = new Date().toISOString()
  const assignmentId = `assignment-${id}`
  const ticket = {
    id: `wake-ticket-${id}`, title: `wake ticket ${id}`, decisionId: `decision-${id}`,
    mandate: { strength: 'explicit' as const, policyVersion: 'p1', basis: { via: 'addressed' as const, addressed: 'mention' as const },
      actor: { source: 'feishu', id: 'ou_alice' }, scope: `qq:group:${trigger.channel!.thread}` },
    channels: trigger.channel === undefined ? [] : [trigger.channel],
    assignments: [{ id: assignmentId, state: 'running' as const, createdAt: at, startedAt: at, mode: 'delegated' as const }],
    inputs: [], undelivered: [], createdAt: at, updatedAt: at, origin: { triggerId: trigger.id, triggerIds: [trigger.id] }, ledgerRevision: 1,
    ...(privateTarget ? { taskChannel: QQ_PRIVATE_CHANNEL } : {}),
  } as unknown as Ticket
  h.runtime.store.tickets.save(ticket)
  return { trigger, ticket, assignmentId }
}
function finishDialogue(sessionId: string, text: string): void {
  const agent = h.agents.get(sessionId) as unknown as { status: string; session: { append(type: string, data: unknown): void } }
  agent.session.append('assistant/message', { message: { id: `assistant-progress-${sessionId}`, content: [{ type: 'text', text }] } })
  agent.status = 'idle'
}
function reportEventId(ticketId: string, assignmentId: string): string {
  const report = h.runtime.store.tickets.get(ticketId)!.assignments.find(item => item.id === assignmentId)!.report!
  return `report:${ticketId}:${assignmentId}:${report.revision}`
}

describe('Wave 4A memory scope projection', () => {
  it('gives Brain read-only and Dialogue write-only scopes, with task/worker disabled', async () => {
    const brain = await openRole({
      logicalSessionId: 'brain:group:20001', role: 'brain', purpose: 'decision', generation: 1,
      audience: 'group', groupId: '20001', at: '2026-12-05T12:00:00.000Z',
    })
    expect(memoryScope(brain.agentSessionId)).toEqual({
      kind: 'scoped', allow_self: false, peer_ids: ['qq-group-20001'], allow_read: true, allow_capture: false,
    })

    const dialogue = await openRole({
      logicalSessionId: 'dialogue:private:owner-1', role: 'dialogue', purpose: 'chat', generation: 1,
      audience: 'private', at: '2026-12-05T12:01:00.000Z',
    })
    expect(memoryScope(dialogue.agentSessionId)).toEqual({
      kind: 'scoped', allow_self: true, peer_ids: [], allow_read: false, allow_capture: true,
    })

    recordMemoryScope('task-scope', { logicalSessionId: 'task:t-1', audience: 'task' }, 'brain')
    recordMemoryScope('worker-scope', { logicalSessionId: 'brain:group:20001', audience: 'group', groupId: '20001' }, 'worker')
    expect(memoryScope('task-scope')).toEqual({ kind: 'none' })
    expect(memoryScope('worker-scope')).toEqual({ kind: 'none' })
  })

  it('keeps legacy rows read/write enabled by default and closes a revoked scope', async () => {
    h.runtime.store.set('myfish:memory:scope:legacy-row', {
      schema_version: 1, kind: 'scoped', allow_self: true, peer_ids: [], scope_id: null, opened_at: '2026-12-05T12:00:00.000Z',
    })
    expect(memoryScope('legacy-row')).toEqual({
      kind: 'scoped', allow_self: true, peer_ids: [], allow_read: true, allow_capture: true,
    })

    const brain = await openRole({
      logicalSessionId: 'brain:group:20002', role: 'brain', purpose: 'decision', generation: 1,
      audience: 'group', groupId: '20002', at: '2026-12-05T12:02:00.000Z',
    })
    h.runtime.admission.deny('qq:group:20002', 'test revocation')
    expect(memoryScope(brain.agentSessionId)).toEqual({ kind: 'none' })
  })
})

describe('Wave 4A Brain to Dialogue handoff', () => {
  it('carries decision_basis and a filtered OV summary only when include_memory_summary is true', async () => {
    const trigger = brainTrigger('dual-summary-1', '@bot 请记住我喜欢简洁')
    h.runtime.receive(trigger)
    h.runtime.afterReceive(trigger, { action: 'brain', reason: 'ADDRESSED', ticketId: null, needsClarification: false })
    await waitFor(() => brainSession() !== undefined)
    const brain = brainSession()!
    const events: { type: string; data: unknown }[] = []
    const agent = h.agents.get(brain) as unknown as { status: string; session: { snapshotEvents: () => unknown[] } }
    agent.session.snapshotEvents = () => events

    const longTail = 'x'.repeat(1800)
    events.push({
      type: 'user/message',
      data: {
        id: 'ov-summary-1', role: 'user', source: { kind: 'plugin:openviking-memory', plugin: 'openviking-memory', form: 'recall' },
        content: [{ type: 'text', text: `<openviking-context source="recall">\n用户喜欢简洁；路径 /vol1/private/secret.txt；api_key=sk-abcdef1234567890；${longTail}\n</openviking-context>` }],
      },
    })
    expect(await h.runTool(brain, 'brain_decide', {
      trigger_id: trigger.id, kind: 'ignore', reason: 'ordinary chat', decision_basis: '用户只是打招呼，无需建工单', include_memory_summary: true,
    })).toMatchObject({ decision: 'ignore' })
    h.agents.get(brain)!.status = 'idle'
    await waitFor(() => dialogueSession() !== undefined)
    const dialogue = dialogueSession()!
    await waitFor(() => deliveries().some(call => call.sessionId === dialogue && call.text.includes('本轮交接：')))
    const prompt = deliveries().find(call => call.sessionId === dialogue && call.text.includes('本轮交接：'))!.text
    const handoff = JSON.parse(prompt.split('本轮交接：')[1]!.split('\n')[0]!) as Record<string, unknown>
    expect(handoff.user_input).toBe(trigger.text)
    expect(handoff.decision_basis).toBe('用户只是打招呼，无需建工单')
    expect(typeof handoff.memory_summary).toBe('string')
    expect(String(handoff.memory_summary)).toContain('用户喜欢简洁')
    expect(String(handoff.memory_summary)).not.toContain('/vol1/')
    expect(String(handoff.memory_summary)).not.toContain('sk-abcdef1234567890')
    expect(String(handoff.memory_summary).length).toBeLessThanOrEqual(1200)
  })

  it.each([undefined, false])('does not carry an OV summary when include_memory_summary is %s', async include => {
    const trigger = brainTrigger(`dual-summary-${String(include)}`, '@bot 普通聊天')
    h.runtime.receive(trigger)
    h.runtime.afterReceive(trigger, { action: 'brain', reason: 'ADDRESSED', ticketId: null, needsClarification: false })
    await waitFor(() => brainSession() !== undefined)
    const brain = brainSession()!
    const events: { type: string; data: unknown }[] = []
    ;(h.agents.get(brain) as unknown as { session: { snapshotEvents: () => unknown[] } }).session.snapshotEvents = () => events
    events.push({
      type: 'user/message',
      data: { id: `ov-${String(include)}`, role: 'user', source: { kind: 'plugin:openviking-memory', plugin: 'openviking-memory', form: 'recall' },
        content: [{ type: 'text', text: '<openviking-context>不应透传的摘要</openviking-context>' }] },
    })
    expect(await h.runTool(brain, 'brain_decide', {
      trigger_id: trigger.id, kind: 'ignore', reason: 'ordinary chat', decision_basis: '普通聊天',
      ...(include === undefined ? {} : { include_memory_summary: include }),
    })).toMatchObject({ decision: 'ignore' })
    h.agents.get(brain)!.status = 'idle'
    await waitFor(() => dialogueSession() !== undefined)
    const dialogue = dialogueSession()!
    await waitFor(() => deliveries().some(call => call.sessionId === dialogue && call.text.includes('本轮交接：')))
    const prompt = deliveries().find(call => call.sessionId === dialogue && call.text.includes('本轮交接：'))!.text
    const handoff = JSON.parse(prompt.split('本轮交接：')[1]!.split('\n')[0]!) as Record<string, unknown>
    expect(handoff.decision_basis).toBe('普通聊天')
    expect(handoff.memory_summary).toBeUndefined()
  })

  it('does not attach a handoff block on the non-Brain Dialogue path', async () => {
    const trigger = feishu('dual-direct-dialogue', '@bot 直接聊天')
    h.runtime.receive(trigger)
    h.runtime.afterReceive(trigger, { action: 'dialogue', reason: 'chat', ticketId: null, needsClarification: false })
    await waitFor(() => dialogueSession() !== undefined)
    const dialogue = dialogueSession()!
    await waitFor(() => deliveries().some(call => call.sessionId === dialogue && call.text.includes('请按你的日常说话风格自然回复')))
    const prompt = deliveries().find(call => call.sessionId === dialogue)!.text
    expect(prompt).not.toContain('本轮交接：')
    expect(prompt).not.toContain('<openviking-context')
  })
})

describe('Wave 4B Dialogue reply projection into Brain', () => {
  it('projects a reply only after its receipt is sent, truncates to 600 characters, and never repeats it', async () => {
    const replyText = `回复开头-${'A'.repeat(700)}`
    const dialogueTrigger = feishu('proj-dialogue-1', '@bot 先回复我')
    const { receiptId } = await runDialogueReply(dialogueTrigger, replyText)
    const brainLogical = `brain:group:${dialogueTrigger.channel!.thread}`
    expect(h.runtime.store.get(KV.router.brainReplies(brainLogical))).toBeDefined()
    const pending = h.runtime.store.receipts.get(receiptId)!
    expect(pending.status).toBe('pending')

    const brain1 = await runBrainTurn(feishu('proj-brain-1', '下一轮消息'))
    expect(promptOf(brain1)).not.toContain('自上次 Brain 轮次以来已发给用户的对话回复：')
    endTurn(brain1)
    await h.runtime.idle()

    const brainAgent = h.agents.get(brain1) as unknown as { session: { append(type: string, data: unknown): void; snapshotEvents(): unknown[] } }
    brainAgent.session.append('assistant/message', { message: { id: 'pre-brain-event', content: [{ type: 'text', text: '既有历史事件' }] } })
    const beforeEvents = JSON.parse(JSON.stringify(brainAgent.session.snapshotEvents())) as unknown[]

    h.runtime.store.receipts.settle(h.runtime.store.receipts.get(receiptId)!, 'sent')
    expect(h.runtime.store.receipts.get(receiptId)!.status).toBe('sent')
    const brain2 = await runBrainTurn(feishu('proj-brain-2', '确认后的下一轮'))
    const prompt2 = promptOf(brain2)
    expect(prompt2).toContain('自上次 Brain 轮次以来已发给用户的对话回复：')
    expect(prompt2).toContain(Array.from(replyText).slice(0, 600).join(''))
    expect(prompt2).not.toContain(replyText)
    expect(JSON.parse(JSON.stringify(brainAgent.session.snapshotEvents())) as unknown[]).toEqual(beforeEvents)
    endTurn(brain2)
    await h.runtime.idle()

    const brain3 = await runBrainTurn(feishu('proj-brain-3', '再次下一轮'))
    expect(promptOf(brain3)).not.toContain('自上次 Brain 轮次以来已发给用户的对话回复：')
    endTurn(brain3)
    await h.runtime.idle()
  })

  it('keeps the projection queue bounded and deduplicates a receipt id', () => {
    const logical = 'brain:group:bounded-test'
    const key = KV.router.brainReplies(logical)
    h.runtime.store.set(key, {
      schema_version: 1,
      replies: Array.from({ length: 20 }, (_, index) => ({ receipt_id: `r${index}`, at: '2026-12-05T12:00:00.000Z', kind: 'reply' as const, text: `t${index}` })),
    })
    const record = (job: Record<string, unknown>, text: string, at: string) =>
      (h.runtime as unknown as { recordBrainReplyProjection(job: Record<string, unknown>, text: string, at: string): void })
        .recordBrainReplyProjection(job, text, at)
    const job = { logicalSessionId: 'dialogue:group:bounded-test', receiptId: 'r20', kind: 'reply' }
    record(job, 'new reply', '2026-12-05T12:01:00.000Z')
    let row = h.runtime.store.get<{ replies: readonly { receipt_id: string }[] }>(key)!
    expect(row.replies).toHaveLength(20)
    expect(row.replies[0]!.receipt_id).toBe('r1')
    record(job, 'duplicate reply', '2026-12-05T12:02:00.000Z')
    row = h.runtime.store.get<{ replies: readonly { receipt_id: string }[] }>(key)!
    expect(row.replies).toHaveLength(20)
    expect(row.replies.filter(entry => entry.receipt_id === 'r20')).toHaveLength(1)
  })
})

describe('Wave 4C Worker callback wake and progress notify', () => {
  it('wakes for blocked/human_action, locks the progress profile, and notifies once in the approved private task channel', async () => {
    const { ticket, assignmentId } = seedDelegatedTicket('blocked')
    h.runtime.engine.report({ ticketId: ticket.id, assignmentId, ownerEpoch: 1 }, {
      state: 'blocked', summary: 'task blocked', question: '是否继续？',
    })
    await waitFor(() => brainSession() !== undefined)
    const brain = brainSession()!
    const prompt = promptOf(brain)
    expect(prompt).toContain('A trusted Worker callback event reached the Router')
    expect(prompt).toContain('"state":"human_action"')
    const eventId = reportEventId(ticket.id, assignmentId)
    const guard = h.toolGuards.get(brain)?.at(-1)
    expect(guard?.({ name: 'brain_decide', arguments: { trigger_id: 'x', kind: 'ignore' } })).toBe('TOOL_NOT_IN_PROFILE')
    expect(guard?.({ name: 'brain_progress_notify', arguments: { event_id: eventId, action: 'silent' } })).toBeUndefined()

    expect(await h.runTool(brain, 'brain_progress_notify', {
      event_id: eventId, action: 'notify', summary: '需要人工确认',
    })).toMatchObject({ action: 'notify' })
    endTurn(brain)
    await waitFor(() => dialogueSession() !== undefined)
    const dialogue = dialogueSession()!
    expect(promptOf(dialogue)).toContain('需要人工确认')
    finishDialogue(dialogue, '请确认是否继续。')
    await waitFor(() => h.runtime.store.receipts.get(`brain-progress:${eventId}`) !== undefined)
    expect(h.runtime.store.receipts.get(`brain-progress:${eventId}`)?.channel).toEqual(QQ_PRIVATE_CHANNEL)
    expect(h.runtime.roleSessions.keys().some(key => key.includes('dialogue:private:owner-1'))).toBe(true)
    expect(h.runtime.roleSessions.keys().some(key => key.includes('dialogue:group:feishu:oc_team'))).toBe(false)

    // The same report event cannot enqueue a second callback.
    ;(h.runtime as unknown as { wakeBrainForEvent(event: { type: string; data: Record<string, unknown> }): void })
      .wakeBrainForEvent({ type: 'assignment.reported', data: { ticketId: ticket.id, assignmentId, state: 'blocked' } })
    expect(traces('brain-callback-enqueued')).toHaveLength(1)
  })

  it('keeps silent callbacks quiet and never wakes for a progress report', async () => {
    const blocked = seedDelegatedTicket('silent')
    h.runtime.engine.report({ ticketId: blocked.ticket.id, assignmentId: blocked.assignmentId, ownerEpoch: 1 }, { state: 'blocked', summary: 'blocked' })
    await waitFor(() => brainSession() !== undefined)
    const brain = brainSession()!
    const eventId = reportEventId(blocked.ticket.id, blocked.assignmentId)
    expect(await h.runTool(brain, 'brain_progress_notify', { event_id: eventId, action: 'silent' })).toMatchObject({ action: 'silent' })
    endTurn(brain)
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(traces('brain-progress-silent')).toHaveLength(1)
    expect(dialogueSession()).toBeUndefined()

    const progress = seedDelegatedTicket('progress')
    h.runtime.engine.report({ ticketId: progress.ticket.id, assignmentId: progress.assignmentId, ownerEpoch: 1 }, { state: 'progress', summary: 'working' })
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(traces('brain-callback-enqueued').filter(entry => entry.ticketId === progress.ticket.id)).toHaveLength(0)
  })

  it('wakes once for a ready report and suppresses the ended callback generated by the same report', async () => {
    const { ticket, assignmentId } = seedDelegatedTicket('ready')
    h.runtime.engine.report({ ticketId: ticket.id, assignmentId, ownerEpoch: 1 }, { state: 'ready', summary: 'done' })
    await waitFor(() => brainSession() !== undefined)
    // #48 D7/D8: a ready result is now closed through the controlled result_delivery callback, not the legacy ready notice.
    const sessionId = brainSession()!
    const prompt = deliveries().filter(call => call.sessionId === sessionId
      && call.text.includes('Trusted Worker callback, not a new user request.')).at(-1)?.text ?? ''
    expect(prompt).toContain('"state":"result"')
    expect(prompt).toContain('"result_delivery":true')
    expect(prompt).toContain('"result_text":"done"')
    expect(traces('brain-callback-enqueued').filter(entry => entry.ticketId === ticket.id)).toHaveLength(1)
    endTurn(brainSession()!)
  })

  it('wakes for ticket.ended and notifies through the same approved target exactly once', async () => {
    const { ticket, assignmentId } = seedDelegatedTicket('ended')
    h.runtime.engine.endTicketByExecutor(ticket.id, 'completed')
    await waitFor(() => brainSession() !== undefined)
    const brain = brainSession()!
    const ended = h.runtime.store.tickets.get(ticket.id)!.ended!
    const eventId = `ended:${ticket.id}:${ended.at}`
    expect(promptOf(brain)).toContain('"state":"ended"')
    expect(await h.runTool(brain, 'brain_progress_notify', { event_id: eventId, action: 'notify', summary: '任务结束' }))
      .toMatchObject({ action: 'notify' })
    endTurn(brain)
    await waitFor(() => dialogueSession() !== undefined)
    expect(promptOf(dialogueSession()!)).toContain('任务结束')
    expect(traces('brain-callback-enqueued').filter(entry => entry.ticketId === ticket.id)).toHaveLength(1)
  })

  it('falls back to the fixed desensitized notice once when the callback turn does not consume the event', async () => {
    const { ticket, assignmentId } = seedDelegatedTicket('fallback')
    h.runtime.engine.report({ ticketId: ticket.id, assignmentId, ownerEpoch: 1 }, { state: 'blocked', summary: 'blocked' })
    await waitFor(() => brainSession() !== undefined)
    const brain = brainSession()!
    const eventId = reportEventId(ticket.id, assignmentId)
    endTurn(brain)
    await waitFor(() => dialogueSession() !== undefined)
    const prompt = promptOf(dialogueSession()!)
    expect(prompt).toContain('Express this fixed progress fallback')
    expect(prompt).toContain('任务状态有更新')
    finishDialogue(dialogueSession()!, '任务状态有更新，请以任务记录中的最新状态为准。')
    await waitFor(() => h.runtime.store.receipts.get(`brain-progress:${eventId}`) !== undefined)
    expect(traces('brain-progress-fallback')).toHaveLength(1)

    ;(h.runtime as unknown as { wakeBrainForEvent(event: { type: string; data: Record<string, unknown> }): void })
      .wakeBrainForEvent({ type: 'assignment.reported', data: { ticketId: ticket.id, assignmentId, state: 'blocked' } })
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(traces('brain-progress-fallback')).toHaveLength(1)
    expect(traces('brain-callback-enqueued').filter(entry => entry.ticketId === ticket.id)).toHaveLength(1)
  })

  it('reuses the ordinary Brain physical Session for a delegated callback turn while switching the per-turn tool lock', async () => {
    const ordinary = await runBrainTurn(feishu('wake-session-ordinary', '普通消息'))
    const normalGuard = h.toolGuards.get(ordinary)?.at(-1)
    expect(normalGuard?.({ name: 'brain_progress_notify', arguments: { event_id: 'x', action: 'silent' } })).toBe('TOOL_NOT_IN_PROFILE')
    endTurn(ordinary)
    await h.runtime.idle()

    const { ticket, assignmentId } = seedDelegatedTicket('session-reuse', false)
    h.runtime.engine.report({ ticketId: ticket.id, assignmentId, ownerEpoch: 1 }, { state: 'blocked', summary: 'blocked' })
    await waitFor(() => brainSession() !== undefined)
    const callback = brainSession()!
    expect(callback).toBe(ordinary)
    const callbackGuard = h.toolGuards.get(callback)?.at(-1)
    expect(callbackGuard?.({ name: 'brain_decide', arguments: { trigger_id: 'x', kind: 'ignore' } })).toBe('TOOL_NOT_IN_PROFILE')
    expect(callbackGuard?.({ name: 'brain_progress_notify', arguments: { event_id: reportEventId(ticket.id, assignmentId), action: 'silent' } })).toBeUndefined()
  })
})

describe('local project dispatch failure notice', () => {
  const accept = (trigger: ReturnType<typeof feishu>) => ({
    trigger_id: trigger.id, kind: 'accept' as const, title: '本地任务', scope: '本地任务',
  })
  const privateTrigger = (id: string, text: string) => ({ ...feishu(id, text), privateChannel: QQ_PRIVATE_CHANNEL })

  it('queues one fixed desensitized notice for localProjectMissing and dedupes by trigger id', async () => {
    const trigger = privateTrigger('project-notice-missing', '用户私密原文 ProjectSecret /vol1/secret')
    const brain = await runBrainTurn(trigger)
    await expect(h.runTool(brain, 'brain_decide', accept(trigger))).rejects.toMatchObject({ code: 'localProjectMissing' })
    await waitFor(() => dialogueSession() !== undefined)
    const dialogue = dialogueSession()!
    const prompt = promptOf(dialogue)
    expect(prompt).toContain('Express this fixed local project notice')
    expect(prompt).not.toContain('ProjectSecret')
    expect(prompt).not.toContain('/vol1/secret')
    expect(prompt).not.toContain('用户私密原文')
    expect(h.runtime.roleSessions.keys().some(key => key.includes('dialogue:private:owner-1'))).toBe(true)
    const notice = traces('brain-project-notice')
    expect(notice).toHaveLength(1)
    expect(notice[0]).toMatchObject({ triggerId: trigger.id, code: 'localProjectMissing', receiptId: `brain-project-missing:${trigger.id}` })

    await expect(h.runTool(brain, 'brain_decide', accept(trigger))).rejects.toMatchObject({ code: 'localProjectMissing' })
    expect(traces('brain-project-notice')).toHaveLength(1)
    expect(traces('brain-project-notice-duplicate')).toHaveLength(1)

    finishDialogue(dialogue, '本地任务未派发，请先在管理面板登记项目名和绝对目录后重试。')
    const receiptId = `brain-project-missing:${trigger.id}`
    await waitFor(() => h.runtime.store.receipts.get(receiptId) !== undefined)
    expect(h.runtime.store.receipts.get(receiptId)?.channel).toEqual(QQ_PRIVATE_CHANNEL)
  })

  it.each(['localProjectUnknown', 'localProjectUnavailable'] as const)('notifies for %s without leaking values', async code => {
    const trigger = privateTrigger(`project-notice-${code}`, '用户原文')
    const brain = await runBrainTurn(trigger)
    const spy = vi.spyOn(h.runtime.engine, 'decide').mockImplementationOnce(() => {
      throw new UserError(code, { project: 'SecretProject', directory: '/vol1/secret' })
    })
    await expect(h.runTool(brain, 'brain_decide', accept(trigger))).rejects.toMatchObject({ code })
    await waitFor(() => dialogueSession() !== undefined)
    const prompt = promptOf(dialogueSession()!)
    expect(prompt).toContain('Express this fixed local project notice')
    expect(prompt).not.toContain('SecretProject')
    expect(prompt).not.toContain('/vol1/secret')
    expect(traces('brain-project-notice')[0]).toMatchObject({ triggerId: trigger.id, code, receiptId: `brain-project-missing:${trigger.id}` })
    spy.mockRestore()
  })

  it('does not notify for a non-project UserError', async () => {
    const trigger = feishu('project-notice-other-error', '普通消息')
    const brain = await runBrainTurn(trigger)
    const spy = vi.spyOn(h.runtime.engine, 'decide').mockImplementationOnce(() => {
      throw new UserError('notAdmissible', { reason: 'not_a_member' })
    })
    await expect(h.runTool(brain, 'brain_decide', accept(trigger))).rejects.toMatchObject({ code: 'notAdmissible' })
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(dialogueSession()).toBeUndefined()
    expect(traces('brain-project-notice')).toHaveLength(0)
    spy.mockRestore()
  })
})
