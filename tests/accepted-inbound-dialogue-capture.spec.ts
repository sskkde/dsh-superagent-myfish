/**
 * #79 T04 (D4): same-audience accepted/attached ticket words are recorded once in the Dialogue role history
 * independently of the ack timeline; the first same-audience Dialogue turn binds the origin's canonical inbound
 * capture exactly once (with strict-v2 provenance); and a group-origin ticket delivered through the owner's private
 * `taskChannel` never leaks group words into the private history or private inbound capture.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { KV } from '../src/kv.ts'
import { SettingsSchema } from '../src/policy.ts'
import type { RuntimeOwnerBindingRecord } from '../src/app/channel-binding.ts'
import type { ChannelRef, Ticket, Trigger } from '../src/core/index.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

const OWNER = '10001'
const GROUP = '20001'
const BOT = 90000
const T0 = '2026-12-28T00:00:00.000Z'
const LOGICAL_PRIVATE = `dialogue:private:${OWNER}`
const privateChannel: ChannelRef = { source: 'qq', thread: OWNER, address: { conversation_id: OWNER, kind: 'private' } }
const groupChannel: ChannelRef = { source: 'qq', thread: GROUP, address: { conversation_id: GROUP, kind: 'group' } }

const hosts: Host[] = []
afterEach(async () => {
  for (const host of hosts.splice(0).reverse()) {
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
  vi.restoreAllMocks()
})

const until = async (predicate: () => boolean): Promise<void> => {
  await vi.waitFor(() => { expect(predicate()).toBe(true) }, { timeout: 5_000, interval: 20 })
}

const roleCore = (input: { role: 'brain' | 'dialogue'; audience: 'group' | 'private' | 'task'; at: string }) => ({
  revision: `core-${input.role}-${input.audience}`,
  personaRevision: 'p1', diaryRevision: 'd1', moodRevision: 'm1', moodAsOf: null as string | null,
  audience: input.audience === 'group' ? 'group' as const : input.audience === 'private' ? 'owner_private' as const : 'task_private' as const,
  diary: [], sections: [{ id: 'identity', text: 't04 inbound capture role prompt' }],
})

function bindingRecord(): RuntimeOwnerBindingRecord {
  return {
    schemaVersion: 1,
    managementOwnerId: OWNER,
    channels: [{ channel: 'qq', accountId: OWNER, boundAt: T0, via: 'pairing_code' }],
    updatedAt: T0,
  }
}

async function makeHost(options: { ackDelayMs?: number; ackEmojiEnabled?: boolean } = {}): Promise<{ host: Host; observed: unknown[] }> {
  const host = await startRuntime()
  hosts.push(host)
  const observed: unknown[] = []
  host.runtime.setStaticOwnerPolicySource(() => undefined)
  host.runtime.setManagementOwnerIdSource(() => OWNER)
  host.runtime.setChannelPolicySource(() => ({ owner_ids: [OWNER], allowed_groups: [GROUP] }))
  host.runtime.setCoreSource(() => ({
    revision: 'stub-core', snapshot: roleCore,
    management: { parse: () => ({ ok: false as const, code: 'NOT_A_COMMAND' }), execute: async () => ({ ok: false as const, code: 'NOT_A_COMMAND' }) },
  }))
  host.runtime.setMyFishCoreSource(() => ({
    observeInteraction: async (input: unknown) => {
      observed.push(input)
      return { ok: true, code: 'RECORDED', diary_entry_id: 'diary-test', sample_id: 'sample-test' }
    },
  }))
  host.runtime.store.set(KV.onboarding.channelBindings, bindingRecord())
  const settings = host.runtime.store.settings()
  host.runtime.store.saveSettings(SettingsSchema.parse({
    ...settings,
    dialogue: {
      ...settings.dialogue, toolLoopEnabled: false, debounceCoalesceMs: 0, debounceMaxWaitMs: 0,
      ackDelayMs: options.ackDelayMs ?? 0, ackEmojiEnabled: options.ackEmojiEnabled ?? false,
    },
    policy: { ...settings.policy, sources: { ...settings.policy.sources, qq: { allowed: [{ id: OWNER, name: 'Owner' }] } } },
  }))
  host.runtime.observeChannelPolicy()
  return { host, observed }
}

function privateTrigger(eventId: string, text: string, replyTo?: string): Trigger {
  const id = `qq:v1:${BOT}:private:${OWNER}:${eventId}`
  return {
    id, source: 'qq', threads: [{ source: 'qq', id: OWNER }],
    actor: { source: 'qq', id: OWNER }, human: true, addressed: 'direct', at: T0, text,
    channel: privateChannel,
    meta: {
      event_key: id, source_event_id: eventId, bot_id: BOT, mentioned_bot: false,
      reply_to: replyTo ?? null, injected: false, replayed: false, audience: { kind: 'owner_private' },
    },
  }
}

function groupTrigger(eventId: string, text: string): Trigger {
  const id = `qq:v1:${BOT}:group:${GROUP}:${eventId}`
  return {
    id, source: 'qq', threads: [{ source: 'qq', id: GROUP }],
    actor: { source: 'qq', id: OWNER }, human: true, addressed: 'mention', at: T0, text,
    channel: groupChannel, privateChannel,
    meta: {
      event_key: id, source_event_id: eventId, bot_id: BOT, mentioned_bot: true, reply_to: null,
      injected: false, replayed: false, audience: { kind: 'group', id: GROUP },
    },
  }
}

function admitChannelReceive(host: Host, trigger: Trigger): void {
  const channel = trigger.channel
  host.runtime.store.channelReceive.put({
    event_key: trigger.id,
    payload_sha256: 'a'.repeat(64),
    args_digest: 'test',
    trigger_id: trigger.id,
    audience: channel?.address.kind === 'group' ? { kind: 'group', id: channel.thread } : { kind: 'owner_private' },
    received_at_ms: Date.now(),
  })
}

type Internals = {
  enqueueResultDelivery(ticket: Ticket, channel: ChannelRef, origin: Trigger | undefined, assignment: Ticket['assignments'][number] | undefined, text: string): void
}
const internals = (host: Host): Internals => host.runtime as unknown as Internals

const deliveries = (host: Host) => host.deliveries.mock.calls.map(([call]) => call)

async function runTool(host: Host, session: string, name: string, args: unknown): Promise<Record<string, unknown>> {
  const tool = host.tools.get(session)?.get(name)
  if (tool === undefined) throw new Error(`Tool ${name} is not registered for ${session}`)
  return await tool.execute(args, { signal: new AbortController().signal, concludeTurn: () => {} }) as Record<string, unknown>
}

const captureRows = (host: Host, inboundId: string) => host.runtime.store.keys('myfish:capture:inbound:')
  .map(key => host.runtime.store.get<{ schema_version?: number; inbound_id?: string }>(key))
  .filter(row => row?.schema_version === 1 && row.inbound_id === inboundId)

const provenanceIds = (host: Host, scopeId: string): string[] => {
  const row = host.runtime.store.get<{ active?: { source_id?: string }[] }>(`myfish:memory:provenance:${scopeId}`)
  return (row?.active ?? []).map(item => String(item.source_id))
}

const dialogueHistory = (host: Host, logical: string = LOGICAL_PRIVATE) =>
  host.runtime.store.get<{ id: string; at: string; kind: string; text: string }[]>(`router-role-history:${logical}`) ?? []

async function startBrain(host: Host, trigger: Trigger): Promise<string> {
  host.runtime.store.triggers.save(trigger)
  host.runtime.receive(trigger)
  host.runtime.afterReceive(trigger, { action: 'brain', reason: 'ADDRESSED', ticketId: null, needsClarification: false })
  let session: string | undefined
  await until(() => {
    session = [...host.tools.keys()].find(id => host.tools.get(id)?.has('brain_decide')
      && deliveries(host).some(call => call.sessionId === id && call.text.includes(trigger.id)))
    return session !== undefined
  })
  return session!
}

async function acceptThroughBrain(host: Host, trigger: Trigger, text: string): Promise<Ticket> {
  admitChannelReceive(host, trigger)
  const brain = await startBrain(host, trigger)
  const result = await runTool(host, brain, 'brain_decide', {
    trigger_id: trigger.id, kind: 'accept', title: text.slice(0, 30), scope: text.slice(0, 60), worktree_name: 'dialog-capture',
  })
  expect(result.decision).toBe('accept')
  if (typeof result.ticket !== 'string') throw new Error('brain_decide accept returned no ticket')
  const ticket = host.runtime.store.tickets.get(result.ticket)
  if (ticket === undefined) throw new Error('accepted ticket missing')
  host.agents.get(brain)!.status = 'idle'
  return ticket
}

/** Drive one legacy Dialogue turn: each turn asks once, regenerates once, then records its Outbox receipt. */
async function driveDialogue(host: Host, receiptId: string, logical: string = LOGICAL_PRIVATE): Promise<void> {
  await until(() => host.runtime.roleSessions.agentSessionIdOf(logical) !== undefined)
  const sessionId = host.runtime.roleSessions.agentSessionIdOf(logical)!
  for (let round = 0; round < 8; round += 1) {
    if (host.runtime.store.receipts.get(receiptId) !== undefined) return
    const agent = host.agents.get(sessionId)
    if (agent?.status === 'running') { agent.status = 'idle'; continue }
    await until(() => host.runtime.store.receipts.get(receiptId) !== undefined
      || host.agents.get(sessionId)?.status === 'running')
  }
  await until(() => host.runtime.store.receipts.get(receiptId) !== undefined)
}

async function runResultDelivery(host: Host, trigger: Trigger, ticket: Ticket, text: string): Promise<string> {
  const assignment = ticket.assignments.at(-1)
  const withReport = assignment === undefined ? undefined : {
    ...assignment,
    report: { state: 'ready' as const, summary: 'done', at: T0, revision: 1 },
  }
  const eventId = `result:${ticket.id}:${String(withReport?.report?.revision ?? '')}`
  internals(host).enqueueResultDelivery(ticket, privateChannel, trigger, withReport, text)
  await until(() => deliveries(host).some(call => call.sessionId.startsWith('role-') && call.text.includes('result_text')))
  const brainCall = deliveries(host).find(call => call.sessionId.startsWith('role-') && call.text.includes('result_text'))!
  await runTool(host, brainCall.sessionId, 'brain_progress_notify', { event_id: eventId, action: 'notify' })
  host.agents.get(brainCall.sessionId)!.status = 'idle'
  await until(() => deliveries(host).some(call => call.sessionId.startsWith('role-') && call.text.includes('本轮是任务结果交付')))
  await driveDialogue(host, `result-delivery:${eventId}`)
  return eventId
}

describe('same-audience accepted ticket capture (#79 T04/D4)', () => {
  it('records private words and the inbound binding exactly once across a direct ack and result delivery', async () => {
    const { host, observed } = await makeHost()
    const original = '帮我把这个季度的数据整理成结论'
    const trigger = privateTrigger('slow-1', original)
    const ticket = await acceptThroughBrain(host, trigger, original)

    await driveDialogue(host, `ack:${trigger.id}`)
    expect(dialogueHistory(host).filter(entry => entry.id === trigger.id))
      .toEqual([{ id: trigger.id, at: T0, kind: 'user', text: original }])
    expect(captureRows(host, trigger.id)).toHaveLength(1)
    expect(provenanceIds(host, `qq:private:${OWNER}`).filter(id => id === `myfish:inbound:${trigger.id}`)).toHaveLength(1)
    expect(observed).toHaveLength(0)

    const eventId = await runResultDelivery(host, trigger, ticket, '结果正文')
    expect(host.runtime.store.receipts.get(`result-delivery:${eventId}`)).toBeDefined()
    expect(dialogueHistory(host).filter(entry => entry.id === trigger.id)).toHaveLength(1)
    expect(captureRows(host, trigger.id)).toHaveLength(1)
    expect(provenanceIds(host, `qq:private:${OWNER}`).filter(id => id === `myfish:inbound:${trigger.id}`)).toHaveLength(1)
    expect(observed).toHaveLength(0)
  })

  it('ignores a legacy ack config and records private words and the inbound binding exactly once for a direct ack followed by result delivery', async () => {
    const { host, observed } = await makeHost({ ackDelayMs: 60_000, ackEmojiEnabled: true })
    const sendEmojiLike = vi.fn(async () => ({ ok: true }))
    host.runtime.setDialogueBridgePorts({ sendInputStatus: async () => ({ ok: true }), sendEmojiLike })
    const original = '快单：直接告诉我结果'
    const trigger = privateTrigger('fast-1', original)
    const ticket = await acceptThroughBrain(host, trigger, original)
    // The legacy flags would have delayed the text for 60s; the direct acknowledgement is queued immediately.
    await until(() => deliveries(host).some(call => call.text.includes('"noticeKind":"ack"')))
    expect(sendEmojiLike).not.toHaveBeenCalled()
    await driveDialogue(host, `ack:${trigger.id}`)
    expect(host.runtime.store.receipts.get(`ack:${trigger.id}`)).toBeDefined()

    const eventId = await runResultDelivery(host, trigger, ticket, '已完成')
    expect(host.runtime.store.receipts.get(`result-delivery:${eventId}`)).toBeDefined()
    expect(dialogueHistory(host).filter(entry => entry.id === trigger.id))
      .toEqual([{ id: trigger.id, at: T0, kind: 'user', text: original }])
    expect(captureRows(host, trigger.id)).toHaveLength(1)
    expect(provenanceIds(host, `qq:private:${OWNER}`).filter(id => id === `myfish:inbound:${trigger.id}`)).toHaveLength(1)
    expect(observed).toHaveLength(0)
  })

  it('includes the accepted private words in the rotated Dialogue handoff seed', async () => {
    const { host } = await makeHost()
    const original = '换代之后也要记得我的原话'
    const trigger = privateTrigger('rotate-1', original)
    // Mark the Dialogue role cold BEFORE accepting: the direct acknowledgement schedules the ack Dialogue turn as a
    // microtask inside acceptThroughBrain, and its rotateColdRole runs as soon as that turn starts. Writing the old
    // activity after accept would race the already-rotated (or about-to-rotate) turn and miss the rotation.
    host.runtime.store.set(KV.router.roleActivity(LOGICAL_PRIVATE), {
      lastActivityAt: new Date(Date.now() - 9 * 60 * 60_000).toISOString(),
    })
    const before = host.runtime.sessionGenerationOf(LOGICAL_PRIVATE)
    await acceptThroughBrain(host, trigger, original)
    await driveDialogue(host, `ack:${trigger.id}`)
    expect(host.runtime.sessionGenerationOf(LOGICAL_PRIVATE)).toBe(before + 1)
    const seeded = deliveries(host).find(call => call.text.includes('Recent conversation handoff seed'))
    expect(seeded).toBeDefined()
    expect(seeded!.text).toContain('Recent conversation handoff seed')
    expect(seeded!.text).toContain(original)
    expect(seeded!.text).toContain('"kind":"user"')
  })

  it('never writes a group-origin taskChannel ticket into the private Dialogue history or private inbound capture', async () => {
    const { host, observed } = await makeHost()
    const original = '群里说的秘密原话'
    const trigger = groupTrigger('leak-1', original)
    const ticket = await acceptThroughBrain(host, trigger, original)
    expect(ticket.taskChannel).toMatchObject({ source: 'qq', thread: OWNER, address: { conversation_id: OWNER, kind: 'private' } })

    await driveDialogue(host, `ack:${trigger.id}`)
    await runResultDelivery(host, trigger, ticket, '私聊结果')
    expect(dialogueHistory(host).some(entry => entry.id === trigger.id || entry.text.includes(original))).toBe(false)
    expect(captureRows(host, trigger.id)).toHaveLength(0)
    expect(provenanceIds(host, `qq:private:${OWNER}`)).not.toContain(`myfish:inbound:${trigger.id}`)
    expect(observed).toHaveLength(0)
  })

  it('records an attached same-audience human trigger in the Dialogue history', async () => {
    const { host } = await makeHost()
    const first = privateTrigger('attach-origin', '先把这件事接下来')
    const ticket = await acceptThroughBrain(host, first, '先把这件事接下来')

    const followup = privateTrigger('attach-follow', '补充一句同受众的追问', 'bot-message')
    const brain = await startBrain(host, followup)
    const result = await runTool(host, brain, 'brain_decide', {
      trigger_id: followup.id, kind: 'attach', ticket_id: ticket.id, note: 'follow-up',
    })
    expect(result).toMatchObject({ decision: 'attach', ticket: ticket.id })
    host.agents.get(brain)!.status = 'idle'
    expect(dialogueHistory(host).filter(entry => entry.id === followup.id))
      .toEqual([{ id: followup.id, at: T0, kind: 'user', text: '补充一句同受众的追问' }])
    expect(dialogueHistory(host).filter(entry => entry.id === first.id)).toHaveLength(1)
  })
})
