/**
 * 2026-11-21 real-run fix integration (UT follow-ups to the R4/R5 real repair round):
 *   1. a canonical owner-private chat turn now feeds the core's deterministic diary/sample ingestion, so a real owner
 *      input produces a reviewable record (the round's item 1 failure);
 *   2. an ordinary owner message on a QQ private channel is never an implicit follow-up attach to an existing ticket
 *      — the restored 2026-11-22 real-run guard traces `attach-target-private-new-intent` and starts a new intent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Trigger } from '../src/core/index.ts'
import { startRuntime, type Host } from './fixtures/host.ts'
import { SettingsSchema } from '../src/policy.ts'

const snapshot = { revision: 'core-fix', personaRevision: 'p1', diaryRevision: 'd1', moodRevision: 'm1', moodAsOf: null as string | null, audience: 'owner_private' as const, diary: [] as { entry_id: string; at: string; text: string }[], sections: [] as { id: string; text: string }[] }
let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })

const roleSessions = () => [...h.agents.keys()].filter(id => id.startsWith('role-'))
const until = async (predicate: () => boolean): Promise<void> => { await vi.waitFor(() => expect(predicate()).toBe(true)) }
const endTurn = (sessionId: string) => { h.agents.get(sessionId)!.status = 'idle' }
async function driveDialogue(receiptId: string): Promise<void> {
  await until(() => roleSessions().length >= 1)
  const role = roleSessions().at(-1)!
  await until(() => h.deliveries.mock.calls.some(([call]) => call.sessionId === role))
  endTurn(role)
  await until(() => h.deliveries.mock.calls.filter(([call]) => call.sessionId === role).length >= 2)
  endTurn(role)
  await until(() => h.runtime.store.receipts.get(receiptId) !== undefined)
}
const traceOf = (kind: string) => h.runtime.store.keys('myfish:router:trace:').map(key => h.runtime.store.get(key) as { kind: string } & Record<string, unknown>).filter(entry => entry.kind === kind)

function admitChannelReceive(trigger: Trigger): void {
  h.runtime.store.channelReceive.put({ event_key: String(trigger.meta.event_key), payload_sha256: 'test', args_digest: 'test',
    trigger_id: trigger.id, audience: { kind: 'private' }, received_at_ms: Date.now() })
}
function allowQqOwner(): void {
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings(SettingsSchema.parse({ ...settings,
    policy: { ...settings.policy, sources: { ...settings.policy.sources, qq: { allowed: [{ id: 'owner-1', name: 'Owner' }] } } } }))
}
function privateChat(overrides: Partial<Trigger> = {}): Trigger {
  return {
    id: 'qq-priv-1', source: 'qq', threads: [{ source: 'qq', id: 'owner-1' }],
    actor: { source: 'qq', id: 'owner-1' }, human: true, addressed: 'mention', at: '2026-11-21T13:48:33.000Z',
    text: '我是电气工程师，我喜欢小龙虾', meta: { event_key: 'qq-priv-1' },
    channel: { source: 'qq', thread: 'owner-1', address: { conversation_id: 'owner-1', kind: 'private' } },
    ...overrides,
  } as Trigger
}

describe('2026-11-21 R4/R5 real-run fixes', () => {
  it('feeds a canonical owner-private chat turn into the core diary/sample ingestion with the verbatim inbound', async () => {
    const observed: unknown[] = []
    h.runtime.setCoreSource(() => ({ revision: 'stub-core', snapshot: () => snapshot, management: { parse: () => ({ ok: false as const, code: 'NOT_A_COMMAND' }), execute: async () => ({ ok: false as const, code: 'NOT_A_COMMAND' }) } }))
    h.runtime.setMyFishCoreSource(() => ({ observeInteraction: async (input: unknown) => { observed.push(input); return { ok: true, code: 'RECORDED', diary_entry_id: 'diary-test', sample_id: 'sample-test' } } }))
    h.runtime.setManagementOwnerIdSource(() => 'owner-1')
    const trigger = privateChat()
    allowQqOwner()
    admitChannelReceive(trigger)
    h.runtime.receive(trigger)
    h.runtime.afterReceive(trigger, { action: 'dialogue', reason: 'chat', ticketId: null, needsClarification: false })
    await driveDialogue(`dialogue:${trigger.id}`)
    await until(() => observed.length === 1)
    const input = observed[0] as { inbound_id: string; text: string; audience: string; at: string }
    expect(input.inbound_id).toBe('qq-priv-1')
    expect(input.text).toBe('我是电气工程师，我喜欢小龙虾')
    expect(input.audience).toBe('owner_private')
    expect(input.at).toBe('2026-11-21T13:48:33.000Z')
    await until(() => traceOf('diary-observed').length === 1)
    expect(traceOf('diary-observed')[0]).toMatchObject({ triggerId: 'qq-priv-1', code: 'RECORDED', diaryEntryId: 'diary-test' })
  })

  it('does not offer an old idle ticket on the same private channel as the follow-up attach target, and traces the skip', async () => {
    h.runtime.setCoreSource(() => ({ revision: 'stub-core', snapshot: () => snapshot, management: { parse: () => ({ ok: false as const, code: 'NOT_A_COMMAND' }), execute: async () => ({ ok: false as const, code: 'NOT_A_COMMAND' }) } }))
    const trigger = privateChat({ id: 'qq-priv-2', meta: { event_key: 'qq-priv-2' } })
    allowQqOwner()
    h.runtime.receive(trigger)
    const decided = h.runtime.engine.decide(trigger.id, { kind: 'accept', title: '旧任务', scope: '旧任务', reason: { code: 'explicitRouted' } })
    expect(decided.kind).toBe('accept')
    // Let the asynchronous ack turn settle, then age the ticket's LAST ACTIVITY facts: the fix reads the newest
    // previous input/assignment, not `updatedAt` (intake of the follow-up message itself bumps that one first).
    await driveDialogue(`ack:${trigger.id}`)
    await new Promise(resolve => setTimeout(resolve, 200))
    const current = h.runtime.store.tickets.get(decided.ticketId!)!
    h.runtime.store.tickets.save({ ...current, createdAt: '2026-11-01T00:00:00.000Z',
      inputs: current.inputs.map(input => ({ ...input, at: '2026-11-01T00:00:00.000Z' })),
      assignments: current.assignments.map(assignment => ({ ...assignment, createdAt: '2026-11-01T00:00:00.000Z',
        ...(assignment.startedAt !== undefined ? { startedAt: '2026-11-01T00:00:00.000Z' } : {}),
        ...(assignment.endedAt !== undefined ? { endedAt: '2026-11-01T00:00:00.000Z' } : {}) })) })
    const next = privateChat({ id: 'qq-priv-3', meta: { event_key: 'qq-priv-3' } })
    allowQqOwner()
    h.runtime.receive(next)
    h.runtime.afterReceive(next, { action: 'brain', reason: 'ADDRESSED', ticketId: null, needsClarification: false })
    await until(() => traceOf('brain-enqueued').some(entry => entry.triggerId === 'qq-priv-3'))
    expect(traceOf('brain-enqueued').find(entry => entry.triggerId === 'qq-priv-3')).toMatchObject({ attachTarget: null })
    expect(traceOf('attach-target-private-new-intent')).toMatchObject([{ triggerId: 'qq-priv-3', candidateCount: 1 }])
  })

  it('still does not attach a new owner private message even when a recently active ticket is on the same channel — the final private guard wins (2026-11-22 semantics adjustment)', async () => {
    h.runtime.setCoreSource(() => ({ revision: 'stub-core', snapshot: () => snapshot, management: { parse: () => ({ ok: false as const, code: 'NOT_A_COMMAND' }), execute: async () => ({ ok: false as const, code: 'NOT_A_COMMAND' }) } }))
    const trigger = privateChat({ id: 'qq-priv-4', meta: { event_key: 'qq-priv-4' } })
    allowQqOwner()
    h.runtime.receive(trigger)
    const decided = h.runtime.engine.decide(trigger.id, { kind: 'accept', title: '新任务', scope: '新任务', reason: { code: 'explicitRouted' } })
    expect(decided.kind).toBe('accept')
    const next = privateChat({ id: 'qq-priv-5', meta: { event_key: 'qq-priv-5' } })
    allowQqOwner()
    h.runtime.receive(next)
    h.runtime.afterReceive(next, { action: 'brain', reason: 'ADDRESSED', ticketId: null, needsClarification: false })
    await until(() => traceOf('brain-enqueued').some(entry => entry.triggerId === 'qq-priv-5'))
    // 2026-11-22: the restored real-run private guard (`attach-target-private-new-intent`) takes precedence over the
    // 30-minute activity window for QQ private channels; this is the single test whose semantics this fix adjusts.
    expect(traceOf('brain-enqueued').find(entry => entry.triggerId === 'qq-priv-5')).toMatchObject({ attachTarget: null })
    expect(traceOf('attach-target-private-new-intent')).toMatchObject([{ triggerId: 'qq-priv-5', candidateCount: 1 }])
    expect(traceOf('attach-target-stale')).toHaveLength(0)
  })
})
