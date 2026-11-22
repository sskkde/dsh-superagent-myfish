/**
 * R4D-03: the owner management intake at the QQ trusted seam (R4 详案 §8.4).
 *
 * 覆盖：非 owner/群/伪造（非 human）不进管理面；普通聊天原路径不变；管理消息只留可靠接收记录
 * （零 Ticket/trigger/decision、零 Engine 接收）；结构化回执挂在 accepted；真实 core 端口
 * （inspect → approve → selector 可选）经同进程 myFishCore.management 完成；幂等重放 duplicate。
 * 全部 ISOLATED/MOCK：真实 SQLite、无真实 QQ/OV/Jev/模型。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createMyFishCore, type ExpressionSample } from 'dsh-my-fish'
import { createQqChannelHost } from '../src/channel/qq-channel.ts'
import { Store } from '../src/app/store.ts'
import { createMyFishManagementIntake, validateManagementSurface, validateMyFishCoreShape } from '../src/router/myfish-management.ts'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

const QUOTE = '这句话是我本人想保留的表达样例。'
const SOURCE = `前缀：${QUOTE}（后缀）`
const QUOTE_START = 3
const QUOTE_END = QUOTE_START + [...QUOTE].length

function storeOf(): Store {
  const dir = mkdtempSync(join(tmpdir(), 'r4-mgmt-'))
  dirs.push(dir)
  return new Store(join(dir, 'orchestrator.sqlite'), () => {})
}

/** The exact wiring index.ts performs: validated core surface + per-event admission epoch. */
function intakeOf(core: unknown, epochs: Record<string, number> = {}) {
  return createMyFishManagementIntake({
    surface: () => validateManagementSurface(core),
    policyEpoch: scope => epochs[scope] ?? 0,
    managementOwnerId: () => '10001',
  })
}

function channelHarness(core: unknown, epochs: Record<string, number> = {}) {
  const store = storeOf()
  const received: string[] = []
  const channel = createQqChannelHost({
    store,
    receive: trigger => { received.push(trigger.id); return 'stored' as const },
    policy: () => ({ owner_ids: ['10001'], allowed_groups: ['20001'] }),
    transportToken: () => 'r4-token',
    sendViaBridge: async () => ({ status: 'sent' as const, message_id: 'MOCK-1' }),
    myFishManagement: intakeOf(core, epochs),
  })
  const auth = channel.authenticateTransport('r4-token', 90000)
  if (!auth.ok) throw new Error('auth failed')
  const inbound = (eventId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    schema_version: 1, source: 'qq', bot_id: 90000, channel: 'private', conversation_id: '10001',
    source_event_id: eventId, event_key: `qq:v1:90000:private:10001:${eventId}`,
    actor: { id: '10001', display_name: 'owner' }, content: { text: '你好' },
    signals: { mentioned_bot: false, reply_to: null, injected: false, replayed: false }, received_at_ms: 1_700_000_000_000,
    ...overrides,
  })
  return { store, channel, received, session: auth.session_id, inbound }
}

async function seedPendingSample(core: ReturnType<typeof createMyFishCore>): Promise<void> {
  const result = await core.stores.expression.propose({
    sample: { sample_id: 's-m', quote_start: QUOTE_START, quote_end: QUOTE_END, text: QUOTE, tags: ['样例'], audience: 'owner_private' },
    source_ref: { id: 'src-m', revision: 'rev-1', generation: 0, audience: 'owner_private', purpose: 'interaction' },
    source_event_id: 'evt-src-m',
    source_text: SOURCE,
  })
  expect(result.ok).toBe(true)
}

describe('R4 management intake authority and fall-through', () => {
  it('validates the core service object shape and rejects unknown shapes (no casts)', () => {
    const core = createMyFishCore()
    expect(validateMyFishCoreShape(core)).toBe(true)
    expect(validateManagementSurface(core)).toBeDefined()
    expect(validateMyFishCoreShape({ revision: 'x' })).toBe(false)
    expect(validateMyFishCoreShape({})).toBe(false)
    expect(validateMyFishCoreShape(undefined)).toBe(false)
    // A core-like object whose snapshot probe returns the wrong audience mapping is refused.
    const badAudience = { ...core, snapshot: () => ({ revision: 'r', personaRevision: 'p', diaryRevision: 'd', moodRevision: 'm', moodAsOf: null, audience: 'self', sections: [], diary: [] }) }
    expect(validateMyFishCoreShape(badAudience)).toBe(false)
    // A core-like object without the management port is refused (fail closed, not degraded).
    const noManagement = { revision: core.revision, snapshot: core.snapshot }
    expect(validateMyFishCoreShape(noManagement)).toBe(false)
  })

  it('lets non-owner, group and synthetic events fall through to ordinary routing (undefined)', async () => {
    const core = createMyFishCore()
    const intake = intakeOf(core)
    const notOwner = await intake.handle({ text: 'myfish inspect-sample', actorId: '99999', channel: 'private', conversationId: '99999', ownerIds: ['10001'], human: true, sourceEventRef: 'evt-1', at: '2026-11-18T00:00:00.000Z' })
    expect(notOwner).toBeUndefined()
    const group = await intake.handle({ text: 'myfish inspect-sample', actorId: '10001', channel: 'group', conversationId: '20001', ownerIds: ['10001'], human: true, sourceEventRef: 'evt-2', at: '2026-11-18T00:00:00.000Z' })
    expect(group).toBeUndefined()
    const synthetic = await intake.handle({ text: 'myfish inspect-sample', actorId: '10001', channel: 'private', conversationId: '10001', ownerIds: ['10001'], human: false, sourceEventRef: 'evt-3', at: '2026-11-18T00:00:00.000Z' })
    expect(synthetic).toBeUndefined()
    // Ordinary chat text is not a management command even from the verified owner.
    const chat = await intake.handle({ text: '今天天气不错', actorId: '10001', channel: 'private', conversationId: '10001', ownerIds: ['10001'], human: true, sourceEventRef: 'evt-4', at: '2026-11-18T00:00:00.000Z' })
    expect(chat).toBeUndefined()
    // An orphan "确认" is refused control traffic, never an approval.
    const orphan = await intake.handle({ text: '确认', actorId: '10001', channel: 'private', conversationId: '10001', ownerIds: ['10001'], human: true, sourceEventRef: 'evt-5', at: '2026-11-18T00:00:00.000Z' })
    expect(orphan).toBeUndefined()
  })

  it('refuses a malformed command verb as control traffic (not ordinary chat)', async () => {
    const core = createMyFishCore()
    const intake = intakeOf(core)
    const refused = await intake.handle({ text: 'myfish delete-everything', actorId: '10001', channel: 'private', conversationId: '10001', ownerIds: ['10001'], human: true, sourceEventRef: 'evt-6', at: '2026-11-18T00:00:00.000Z' })
    expect(refused).toEqual({ kind: 'refused', code: 'UNKNOWN_VERB' })
  })
})

describe('R4 management intake over the QQ trusted seam', () => {
  it('consumes an inspect command through the real core port with zero ticket/trigger rows', async () => {
    const core = createMyFishCore()
    await seedPendingSample(core)
    const h = channelHarness(core)
    const receipt = await h.channel.handler(h.inbound('evt-10', { content: { text: 'myfish inspect-sample' } }), { session_id: h.session })
    expect(receipt.status).toBe('accepted')
    if (receipt.status !== 'accepted' || receipt.management === undefined) throw new Error('no management dispatch')
    expect(receipt.management.kind).toBe('receipt')
    const preview = receipt.management.receipt as { sample_id: string; text: string; audience: string; review_revision: string }
    expect(preview.sample_id).toBe('s-m')
    expect(preview.text).toBe(QUOTE)
    expect(preview.audience).toBe('owner_private')
    // Durable receive exists for reconciliation; the Engine never saw the message (no trigger row, no ticket).
    expect(h.store.channelReceive.get('qq:v1:90000:private:10001:evt-10')).toBeDefined()
    expect(h.received).toHaveLength(0)
    const count = (table: string) => Number((h.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n)
    expect({ ticket: count('ticket'), trigger: count('trigger'), decision: count('decision') }).toEqual({ ticket: 0, trigger: 0, decision: 0 })
    h.store.close()
  })

  it('keeps ordinary chat on the normal path (Engine receives, no management field)', async () => {
    const core = createMyFishCore()
    const h = channelHarness(core)
    const receipt = await h.channel.handler(h.inbound('evt-11', { content: { text: '在吗' } }), { session_id: h.session })
    expect(receipt.status).toBe('accepted')
    expect((receipt as { management?: unknown }).management).toBeUndefined()
    expect(h.received).toHaveLength(1)
    h.store.close()
  })

  it('returns duplicate for a replayed management event without re-executing it', async () => {
    const core = createMyFishCore()
    await seedPendingSample(core)
    const h = channelHarness(core)
    const first = await h.channel.handler(h.inbound('evt-12', { content: { text: 'myfish inspect-sample' } }), { session_id: h.session })
    expect(first.status).toBe('accepted')
    const replay = await h.channel.handler(h.inbound('evt-12', { content: { text: 'myfish inspect-sample' } }), { session_id: h.session })
    expect(replay.status).toBe('duplicate')
    expect((replay as { management?: unknown }).management).toBeUndefined()
    h.store.close()
  })

  it('runs the full owner review flow through the port and never grants model access', async () => {
    const core = createMyFishCore()
    await seedPendingSample(core)
    const h = channelHarness(core)
    // 1) owner asks for the pending preview.
    const pending = await h.channel.handler(h.inbound('evt-13', { content: { text: 'myfish inspect-sample' } }), { session_id: h.session })
    if (pending.status !== 'accepted' || pending.management === undefined) throw new Error('no preview')
    const preview = pending.management.receipt as { sample_id: string; quote_sha256: string; review_revision: string }
    expect(preview.sample_id).toBe('s-m')
    // 2) owner approves with the exact preview bindings.
    const approve = await h.channel.handler(h.inbound('evt-14', {
      content: { text: `myfish approve-sample s-m ${preview.quote_sha256} ${preview.review_revision} 2099-01-01T00:00:00.000Z` },
    }), { session_id: h.session })
    if (approve.status !== 'accepted' || approve.management === undefined) throw new Error('no approve receipt')
    const approveReceipt = approve.management.receipt as { disposition: string; object_id: string; after_revision: string | null }
    expect(approveReceipt.disposition).toBe('accepted')
    expect(approveReceipt.object_id).toBe('s-m')
    expect(approveReceipt.after_revision).not.toBeNull()
    // 3) the approved sample is now selectable for the owner view only.
    const selected = core.stores.expression.select({ audience: 'owner_private' })
    expect(selected.map((sample: ExpressionSample) => sample.sample_id)).toEqual(['s-m'])
    expect(core.stores.expression.select({ audience: 'group' })).toEqual([])
    // No model-facing tool was created by management traffic (the receive list stays empty; no executor surface).
    expect(h.received).toHaveLength(0)
    h.store.close()
  })

  it('refuses an expired approve command at the intake before the port runs', async () => {
    const core = createMyFishCore()
    await seedPendingSample(core)
    const h = channelHarness(core)
    const receipt = await h.channel.handler(h.inbound('evt-15', {
      content: { text: `myfish approve-sample s-m ${'a'.repeat(64)} review-initial-v1 2020-01-01T00:00:00.000Z` },
    }), { session_id: h.session })
    if (receipt.status !== 'accepted' || receipt.management === undefined) throw new Error('no dispatch')
    expect(receipt.management).toMatchObject({ kind: 'receipt' })
    const result = receipt.management.receipt as { ok?: boolean; code?: string; disposition?: string }
    expect(result.ok).toBe(false)
    expect(result.code).toBe('COMMAND_EXPIRED')
    expect(core.stores.expression.inspect('s-m').sample!.review).toBe('pending')
    h.store.close()
  })
})
