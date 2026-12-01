/**
 * B4-R3 isolated coverage: the private-chat attach guard over ONE genuinely attachable active candidate.
 *
 * `VERDICT.md` of `.verification/r4-r5/round2/b4r3-20261129T2138Z/` records the real-run chain and claims the
 * `attach-target-private-new-intent` branch was not reached; the same directory's `traces.jsonl` actually holds it
 * (`candidateCount: 1`, `brain-enqueued attachTarget: null`), plus `ticket.json` `inputs: []` and an Outbox
 * `dialogue:…` reply `sent`. This spec reproduces that chain deterministically through the real QQ channel Router
 * decision + real Runtime ledger, and adds the counterfactual the real run has no instance of:
 *
 *   1. ordinary owner private chat, exactly one live/running ticket on the exact private channel:
 *      Router evaluates exactly that candidate, the guard refuses attach, the Brain cannot attach even when asked,
 *      the chat is handed to Dialogue and gets a normal `reply` receipt `sent`; no new ticket and no new input;
 *   2. a genuine follow-up — the owner replies to the assistant's own message (`reply_to` set, so it is not the
 *      ordinary-new-intent case) — is offered that same ticket as attach target and really attaches to it.
 *
 * The model itself stays a fake (session events are injected exactly as the fake host would see an assistant final);
 * the guard, the ledger, the Router decision and the Outbox are the product code paths.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Ticket, Trigger } from '../src/core/index.ts'
import { startRuntime, type Host } from './fixtures/host.ts'
import { createQqChannelHost, qqSourceKind } from '../src/channel/qq-channel.ts'
import { SettingsSchema } from '../src/policy.ts'

const BOT = 3000000001
const OWNER = '200000001'
const TICKET = 'b4r3-active-ticket'
const CHAT_TEXT = '今天天气挺舒服的。'
const CHAT_REPLY = '是啊，天气舒服的时候，心情也会跟着轻松些。'
const BOT_REPLY_ID = 'MOCK-BOT-REPLY-1'
const privateChannel = { source: 'qq', thread: OWNER, address: { conversation_id: OWNER, kind: 'private' as const } }
const snapshot = {
  revision: 'b4-attach', personaRevision: 'p1', diaryRevision: 'd1', moodRevision: 'm1', moodAsOf: null as string | null,
  audience: 'owner_private' as const, diary: [] as { entry_id: string; at: string; text: string }[], sections: [] as { id: string; text: string }[],
}

let h: Host

afterEach(async () => { await h.stop(); h = undefined as unknown as Host })

const deliveries = () => h.deliveries.mock.calls.map(([call]) => call)
const endTurn = (sessionId: string) => { h.agents.get(sessionId)!.status = 'idle' }
const until = async (predicate: () => boolean, timeout = 5_000) => { await vi.waitFor(() => { expect(predicate()).toBe(true) }, { timeout, interval: 20 }) }
const traces = (kind: string) => h.runtime.store.keys('myfish:router:trace:')
  .map(key => h.runtime.store.get<Record<string, unknown>>(key))
  .filter((entry): entry is Record<string, unknown> => entry !== undefined && entry.kind === kind)
const traceFor = (kind: string, triggerId: string) => traces(kind).find(entry => entry.triggerId === triggerId)
const brainSession = () => [...h.tools.keys()].find(id => h.tools.get(id)?.has('brain_decide'))
const dialogueSession = () => [...h.agents.keys()].find(id => deliveries().some(call => call.sessionId === id && call.text.startsWith('Reply naturally')))

function inbound(eventId: string, text: string, replyTo: string | null = null) {
  return {
    schema_version: 1, source: 'qq', bot_id: BOT, channel: 'private' as const, conversation_id: OWNER,
    source_event_id: eventId, event_key: `qq:v1:${BOT}:private:${OWNER}:${eventId}`,
    actor: { id: OWNER, display_name: 'Owner' },
    content: { text },
    signals: { mentioned_bot: false, reply_to: replyTo, injected: false, replayed: false },
    received_at_ms: Date.now(),
  }
}

/** One live ticket on the owner's exact private channel with a running direct assignment — the B4-R3 preparation task. */
function seedActiveCandidate(): void {
  const at = new Date().toISOString()
  const triggerId = `qq:v1:${BOT}:private:${OWNER}:seed-b4r3-ticket`
  h.runtime.store.triggers.save({
    id: triggerId, source: 'qq', threads: [{ source: 'qq', id: OWNER }], actor: { source: 'qq', id: OWNER },
    human: true, addressed: 'direct', at, text: '写一份十天周计划，仅准备草稿并等待确认。',
    channel: privateChannel, meta: { event_key: triggerId },
  } satisfies Trigger)
  h.runtime.store.tickets.save({
    id: TICKET, title: '撰写十天周计划测试工单', decisionId: 'decision-b4r3',
    mandate: { strength: 'explicit', policyVersion: 'p1', basis: { via: 'addressed', addressed: 'direct' },
      actor: { source: 'qq', id: OWNER }, scope: `qq:private:${OWNER}` },
    channels: [privateChannel],
    assignments: [{ id: 'assignment-b4r3', state: 'running', createdAt: at, startedAt: at, mode: 'direct' }],
    inputs: [], undelivered: [], createdAt: at, updatedAt: at,
    origin: { triggerId, triggerIds: [triggerId] }, ledgerRevision: 1,
  } satisfies Ticket)
}

async function setup() {
  h = await startRuntime()
  h.runtime.setCoreSource(() => ({
    revision: 'stub-core',
    snapshot: (input: { role: 'brain' | 'dialogue'; audience: 'group' | 'private' | 'task'; at: string }) => ({
      ...snapshot, audience: input.audience === 'group' ? 'group' as const : input.audience === 'private' ? 'owner_private' as const : 'task_private' as const,
    }),
    management: { parse: () => ({ ok: false as const, code: 'NOT_A_COMMAND' }), execute: async () => ({ ok: false as const, code: 'NOT_A_COMMAND' }) },
  }))
  seedActiveCandidate()
  // The Engine's own gate (not the channel ACL) must also admit the owner for qq: otherwise the Brain's ignore/attach
  // decision is `notAdmissible` and never reaches the Router paths this spec targets.
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings(SettingsSchema.parse({ ...settings,
    policy: { ...settings.policy, sources: { ...settings.policy.sources, qq: { allowed: [{ id: OWNER, name: 'Owner' }] } } } }))
  const sent: { conversation_id: string; text: string; client_msg_id: string }[] = []
  const policy = () => ({ owner_ids: [OWNER], allowed_groups: [] as string[] })
  h.runtime.sources.register(qqSourceKind({
    sendViaBridge: async payload => {
      sent.push({ conversation_id: payload.conversation_id, text: payload.text, client_msg_id: payload.client_msg_id })
      return { status: 'sent' as const, message_id: sent.length === 1 ? BOT_REPLY_ID : `MOCK-SENT-${sent.length}` }
    },
    policy,
  }) as never)
  const channel = createQqChannelHost({
    store: h.runtime.store,
    receive: trigger => h.runtime.receive(trigger),
    policy,
    transportToken: () => 'b4-attach-token',
    sendViaBridge: async payload => {
      sent.push({ conversation_id: payload.conversation_id, text: payload.text, client_msg_id: payload.client_msg_id })
      return { status: 'sent' as const, message_id: sent.length === 1 ? BOT_REPLY_ID : `MOCK-SENT-${sent.length}` }
    },
    paused: () => h.runtime.processingPaused,
    afterReceive: (trigger, decision) => h.runtime.afterReceive(trigger, decision),
  })
  const auth = channel.authenticateTransport('b4-attach-token', BOT)
  if (!auth.ok) throw new Error('transport auth failed')
  return { channel, session: auth.session_id, sent }
}

describe('B4-R3 attach guard: one active candidate, ordinary chat refused, genuine follow-up attached', () => {
  it('refuses implicit private attach for an ordinary chat despite the one active candidate, still replies through Dialogue, and attaches only the reply-to follow-up', async () => {
    const { channel, session, sent } = await setup()
    // The candidate is genuinely attachable in the ledger sense: one active ticket, last assignment running.
    expect(h.runtime.store.tickets.active().map(ticket => ticket.id)).toEqual([TICKET])
    expect(h.runtime.store.tickets.get(TICKET)!.assignments.at(-1)!.state).toBe('running')

    // ---- 1. Ordinary owner private chat: the Router evaluates exactly this one candidate and refuses the attach ----
    const chat = inbound('b4r3-chat-1', CHAT_TEXT)
    expect((await channel.handler(chat, { session_id: session })).status).toBe('accepted')
    expect(traceFor('route-decision', chat.event_key)).toMatchObject({ action: 'brain', reason: 'ADDRESSED', ticketId: null })
    expect(traceFor('attach-target-private-new-intent', chat.event_key)).toMatchObject({ candidateCount: 1 })
    expect(traceFor('brain-enqueued', chat.event_key)).toMatchObject({ attachTarget: null })
    // The refusal is the private-new-intent rule, not staleness.
    expect(traces('attach-target-stale')).toEqual([])
    expect(h.runtime.store.tickets.list().map(ticket => ticket.id)).toEqual([TICKET])
    expect(h.runtime.store.tickets.get(TICKET)!.inputs).toEqual([])
    // The chat neither ended the preparation ticket nor fenced its running assignment.
    expect(h.runtime.store.tickets.get(TICKET)!.ended).toBeUndefined()
    expect(h.runtime.store.tickets.get(TICKET)!.assignments.at(-1)!.state).toBe('running')

    // The Brain turn even asking to attach to that candidate is refused by the Router (the model cannot pick a target).
    await until(() => brainSession() !== undefined && traceFor('brain-followup-sent', chat.event_key) !== undefined)
    const brain = brainSession()!
    expect(await h.runTool(brain, 'brain_decide', { trigger_id: chat.event_key, kind: 'attach', ticket_id: TICKET })).toMatchObject({
      refused: 'Attach needs exactly one live ticket on this conversation; reply to its message instead',
    })
    // The ordinary chat is chat, not work: ignore → Dialogue says the one reply.
    expect(await h.runTool(brain, 'brain_decide', { trigger_id: chat.event_key, kind: 'ignore', reason: 'ordinary chat' }))
      .toMatchObject({ decision: 'ignore', ticket: null })
    endTurn(brain)
    await until(() => dialogueSession() !== undefined && deliveries().some(call => call.sessionId === dialogueSession() && call.text.includes(CHAT_TEXT)))
    const dialogue = dialogueSession()!
    // The fake model's assistant final for this turn (the host fixture records no model events, so it is injected).
    const agent = h.agents.get(dialogue)! as unknown as { status: string; session: { snapshotEvents: () => unknown[]; append: (type: string, data: unknown) => void } }
    const events: { type: string; data: unknown }[] = []
    agent.session.snapshotEvents = () => events
    agent.session.append = (type, data) => { events.push({ type, data }) }
    agent.session.append('assistant/message', { message: { id: 'assistant-b4r3-chat-1', content: [{ type: 'text', text: CHAT_REPLY }] } })
    endTurn(dialogue)
    await until(() => h.runtime.store.receipts.get(`dialogue:${chat.event_key}`) !== undefined)
    await h.runtime.sendReplies()

    // Normal Dialogue receipt to the owner's private channel, nothing ticket-bound, and the ledger untouched.
    const receipt = h.runtime.store.receipts.get(`dialogue:${chat.event_key}`)!
    expect(receipt).toMatchObject({
      kind: 'reply', status: 'sent', channel: privateChannel, text: CHAT_REPLY,
      // The intent was composed by the Dialogue role for THIS private conversation, not by a task path.
      roleSession: expect.objectContaining({ role: 'dialogue', logicalSessionId: `dialogue:private:${OWNER}`, audience: 'private' }),
    })
    expect(receipt.ticketId).toBeUndefined()
    expect(receipt.delivery).toMatchObject({ state: 'sent', may_have_submitted: true })
    expect(h.runtime.store.receipts.list().map(item => item.kind)).toEqual(['reply'])
    expect(sent).toEqual([expect.objectContaining({ conversation_id: OWNER, text: CHAT_REPLY })])
    expect(h.runtime.store.tickets.list().map(ticket => ticket.id)).toEqual([TICKET])
    expect(h.runtime.store.tickets.get(TICKET)!.inputs).toEqual([])

    // ---- 2. Genuine follow-up: replying to the assistant's own message is offered the same ticket and attaches ----
    // The replied message is the assistant's (not the ticket origin), so the channel leaves it to the Brain: the
    // 30-minute window + the reply_to exemption is exactly the counterfactual of the refused chat above.
    const followup = inbound('b4r3-followup-1', '继续刚才那份周计划。', BOT_REPLY_ID)
    expect((await channel.handler(followup, { session_id: session })).status).toBe('accepted')
    expect(traceFor('route-decision', followup.event_key)).toMatchObject({ action: 'brain', reason: 'ADDRESSED', ticketId: null })
    expect(traceFor('attach-target-private-new-intent', followup.event_key)).toBeUndefined()
    expect(traceFor('brain-enqueued', followup.event_key)).toMatchObject({ attachTarget: TICKET })

    await until(() => traceFor('brain-followup-sent', followup.event_key) !== undefined)
    expect(await h.runTool(brain, 'brain_decide', { trigger_id: followup.event_key, kind: 'attach', ticket_id: TICKET }))
      .toMatchObject({ decision: 'attach', ticket: TICKET })
    const attached = h.runtime.store.tickets.get(TICKET)!
    expect(h.runtime.store.tickets.list().map(ticket => ticket.id)).toEqual([TICKET])
    expect(attached.inputs).toHaveLength(1)
    expect(attached.inputs[0]).toMatchObject({ kind: 'trigger', triggerId: followup.event_key, human: true })
  }, 60_000)
})
