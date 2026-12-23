/**
 * T06 / Issue #29: runtime orchestration for first-run QQ onboarding, daily two-step profile edits, prompt-section
 * injection and the unified console aggregation ports. The tests drive the REAL Runtime/Store/RoleSessions plus a
 * real in-memory `dsh-my-fish` core; OpenViking and QQ Bridge are fakes (never a live network or process).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMyFishCore, type BaseProfileFields } from 'dsh-my-fish'
import type { ProfileSyncResult } from '../src/app/views/myfish.ts'
import { createQqChannelHost } from '../src/channel/qq-channel.ts'
import { KV } from '../src/kv.ts'
import type { Trigger } from '../src/core/index.ts'
import type { RoleOpenInput } from '../src/router/role-sessions.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

const OWNER = '10001'
const GROUP = '20001'
const BOT = 90000
const T0 = Date.parse('2026-01-01T00:00:00Z')

const PROFILE_AUTH = { actor: 'owner', audience: 'owner_private', updatedBy: 'web_panel' } as const

const hosts: Host[] = []
afterEach(async () => { for (const host of hosts.splice(0)) await host.stop() })

/** Boot the real Runtime with the in-memory MyFish core mounted as both the snapshot and owner port. */
async function boot() {
  const h = await startRuntime()
  hosts.push(h)
  const core = createMyFishCore()
  h.runtime.setCoreSource(() => core)
  h.runtime.setMyFishCoreSource(() => core as never)
  h.runtime.setManagementOwnerIdSource(() => OWNER)
  return { h, core }
}

/** Minimal `openvikingMemory` control port for the aggregate console + profile sync. */
function memoryPort(options: { snapshot?: unknown; sync?: (fields: BaseProfileFields, options?: { dshSessionId?: string }) => Promise<ProfileSyncResult> } = {}) {
  return {
    getControlSnapshot: vi.fn(async () => options.snapshot ?? {
      connected: true, drainHealth: 'ok', mode: 'myfish_standard', strictEnabled: false, endpoint: '',
      activeSessions: { total: 0, ready: 0, pendingWrites: 0, disabled: 0 },
      pendingQueueCount: 0, heldCount: 0, lastCommitAt: null, effectiveConfig: {}, overrideConflicts: [],
    }),
    checkHealthNow: vi.fn(async () => ({ ok: true, status: 200, checkedAt: '2026-01-01T00:00:00.000Z' })),
    triggerDrainNow: vi.fn(async () => ({ ok: true, health: 'ok', replayed: 0, failed: 0, skipped: 0, held: 0,
      pendingQueueCount: 0, heldCount: 0, drainedAt: '2026-01-01T00:00:00.000Z' })),
    syncOwnerProfile: vi.fn(options.sync ?? (async () => ({ status: 'synced' as const }))),
  }
}

let sequence = 0
/** One normalized QQ inbound (private by default); private conversation ids must equal the actor id. */
function inbound(text: string, options: { channel?: 'private' | 'group'; eventId?: string; atMs?: number; actorId?: string } = {}) {
  const channel = options.channel ?? 'private'
  const conversation = channel === 'private' ? options.actorId ?? OWNER : GROUP
  const eventId = options.eventId ?? `evt-${++sequence}`
  return {
    schema_version: 1 as const,
    source: 'qq' as const,
    bot_id: BOT,
    channel,
    conversation_id: conversation,
    source_event_id: eventId,
    event_key: `qq:v1:${BOT}:${channel}:${conversation}:${eventId}`,
    actor: { id: options.actorId ?? OWNER, display_name: 'Owner' },
    content: { text },
    signals: { mentioned_bot: channel === 'group', reply_to: null, injected: false, replayed: false },
    received_at_ms: options.atMs ?? T0 + (++sequence) * 1000,
  }
}

/** The real channel host with its trusted seams faked and the runtime's onboarding intake wired in. */
function channelHarness(h: Host, memory = memoryPort()) {
  h.ctx.reflect.provide('openvikingMemory', memory)
  const sends: { channel: string; conversation_id: string; text: string; client_msg_id: string }[] = []
  const received: Trigger[] = []
  const channel = createQqChannelHost({
    store: h.runtime.store,
    receive: trigger => { received.push(trigger); return 'stored' },
    policy: () => ({ owner_ids: [OWNER], allowed_groups: [GROUP] }),
    transportToken: () => 'transport-token',
    sendViaBridge: async payload => { sends.push(payload); return { status: 'sent', message_id: `m-${sends.length}` } },
    onboarding: h.runtime.onboarding,
  })
  const auth = channel.authenticateTransport('transport-token', BOT)
  if (!auth.ok) throw new Error(auth.code)
  return { channel, sessionId: auth.session_id, sends, received, memory }
}

const sectionText = (spec: { text: string | ((context: unknown) => string) }): string =>
  typeof spec.text === 'function' ? spec.text({}) : spec.text

describe('role prompt profile section', () => {
  it('injects onboarding-profile right after the identity anchor for Brain and Dialogue, and refreshes it on next open', async () => {
    const { h, core } = await boot()
    const saved = await core.profileWrite.save({ aiName: '小鱼', ownerAddress: '小明' }, undefined, PROFILE_AUTH, { status: 'completed' })
    expect(saved.ok).toBe(true)

    const brainInput: RoleOpenInput = { logicalSessionId: 'brain:private:owner-1', role: 'brain', purpose: 'decision',
      generation: 1, audience: 'private', at: '2026-01-01T00:00:00.000Z' }
    const brain = await h.runtime.roleSessions.open(brainInput)
    const brainSpec = h.promptSectionCalls.get(brain.agentSessionId)![0]!
    const brainText = sectionText(brainSpec)
    expect(brainText.startsWith('你是 小鱼')).toBe(true)
    expect(brainText).toContain('以下是由主人确认的基础档案')
    expect(brainText).toContain('AI 名字：小鱼')
    expect(brainText).toContain('对主人的称呼：小明')
    expect(brainText.indexOf('以下是由主人确认的基础档案')).toBeGreaterThan(brainText.indexOf('提示词基线'))

    const current = await core.admin.profile()
    const updated = await core.profileWrite.save({ aiName: '阿鲸' }, current.revision, PROFILE_AUTH)
    expect(updated.ok).toBe(true)

    const again = await h.runtime.roleSessions.open({ ...brainInput, at: '2026-01-01T00:01:00.000Z' })
    expect(again.agentSessionId).toBe(brain.agentSessionId)
    const refreshed = sectionText(brainSpec)
    expect(refreshed.startsWith('你是 阿鲸')).toBe(true)
    expect(refreshed).toContain('AI 名字：阿鲸')
    expect(refreshed).not.toContain('AI 名字：小鱼')

    const dialogueInput: RoleOpenInput = { logicalSessionId: 'dialogue:private:owner-1', role: 'dialogue', purpose: 'chat',
      generation: 1, audience: 'private', at: '2026-01-01T00:02:00.000Z' }
    const dialogue = await h.runtime.roleSessions.open(dialogueInput)
    const dialogueText = sectionText(h.promptSectionCalls.get(dialogue.agentSessionId)![0]!)
    expect(dialogueText.startsWith('我是 阿鲸')).toBe(true)
    expect(dialogueText).toContain('以下是由主人确认的基础档案')
  })

})

describe('QQ first-run onboarding', () => {
  it('starts on a truly empty instance, finishes in three owner replies and persists the profile', async () => {
    const { h, core } = await boot()
    const qq = channelHarness(h)

    const opened = await qq.channel.handler(inbound('你好'), { session_id: qq.sessionId })
    expect(opened.status).toBe('accepted')
    expect(qq.received).toHaveLength(0)
    expect(qq.sends).toHaveLength(1)
    expect(qq.sends[0]!.text).toContain('称呼')
    expect(qq.sends[0]!.text).toContain('名字')
    expect((await core.admin.profile()).status).toBe('in_progress')
    expect(h.runtime.store.get(KV.onboarding.session(OWNER))).toMatchObject({ turn: 0, stage: 'collecting' })

    const answers = await qq.channel.handler(inbound('叫我小明，你叫小鱼'), { session_id: qq.sessionId })
    expect(answers.status).toBe('accepted')
    expect(qq.sends.at(-1)!.text).toContain('复述')
    expect(qq.sends.at(-1)!.text).toContain('小鱼')

    const confirmed = await qq.channel.handler(inbound('好的'), { session_id: qq.sessionId })
    expect(confirmed.status).toBe('accepted')
    expect(qq.sends.at(-1)!.text).toContain('设置完成')
    const profile = await core.admin.profile()
    expect(profile.status).toBe('completed')
    expect(profile.fields).toMatchObject({ aiName: '小鱼', ownerAddress: '小明' })
    expect(profile.ovSync.state).toBe('synced')
    expect(qq.memory.syncOwnerProfile).toHaveBeenCalledTimes(1)
    expect(h.runtime.store.get(KV.onboarding.session(OWNER))).toBeUndefined()
    expect(qq.received).toHaveLength(0)
  })

  it('pauses the guide on a formal work instruction and hands the message back to the ordinary route', async () => {
    const { h } = await boot()
    const qq = channelHarness(h)
    await qq.channel.handler(inbound('你好'), { session_id: qq.sessionId })
    const sendsBefore = qq.sends.length
    const paused = await qq.channel.handler(inbound('帮我修复一下登录页的报错'), { session_id: qq.sessionId })
    expect(paused.status).toBe('accepted')
    expect(qq.sends).toHaveLength(sendsBefore)
    expect(qq.received).toHaveLength(1)
    expect(h.runtime.store.get(KV.onboarding.session(OWNER))).toMatchObject({ stage: 'paused_for_task' })
  })

  it('resumes the guide on the next answer once no task is live, and lets the answer count immediately', async () => {
    const { h } = await boot()
    const qq = channelHarness(h)
    await qq.channel.handler(inbound('你好'), { session_id: qq.sessionId })
    await qq.channel.handler(inbound('帮我修复一下登录页的报错'), { session_id: qq.sessionId })
    expect(h.runtime.store.get(KV.onboarding.session(OWNER))).toMatchObject({ stage: 'paused_for_task' })

    const resumed = await qq.channel.handler(inbound('叫我小明，你叫小鱼'), { session_id: qq.sessionId })
    expect(resumed.status).toBe('accepted')
    expect(qq.sends.at(-1)!.text).toContain('复述')
    expect(h.runtime.store.get(KV.onboarding.session(OWNER))).toMatchObject({
      stage: 'awaiting_confirm', draft: { aiName: '小鱼', ownerAddress: '小明' },
    })
    // Only the work instruction reached the ordinary route; the resume answer never became a Brain turn.
    expect(qq.received).toHaveLength(1)
  })

  it('keeps the guide paused while a task is live, and accepts an explicit skip while paused', async () => {
    const { h, core } = await boot()
    const qq = channelHarness(h)
    await qq.channel.handler(inbound('你好'), { session_id: qq.sessionId })
    await qq.channel.handler(inbound('帮我修复一下登录页的报错'), { session_id: qq.sessionId })
    h.runtime.store.tickets.save({
      id: 'live-task-1', title: 'Live task', decisionId: 'decision-1',
      mandate: { strength: 'explicit', policyVersion: 'v1', basis: { via: 'listed' }, actor: { source: 'qq', id: OWNER }, scope: 'private' },
      channels: [], assignments: [], inputs: [], undelivered: [], createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z', origin: { triggerId: 'trigger-1', triggerIds: ['trigger-1'] }, ledgerRevision: 1,
    } as never)
    const sendsBefore = qq.sends.length
    const followUp = await qq.channel.handler(inbound('继续处理'), { session_id: qq.sessionId })
    expect(followUp.status).toBe('accepted')
    expect(qq.sends).toHaveLength(sendsBefore)
    expect(qq.received).toHaveLength(2)
    expect(h.runtime.store.get(KV.onboarding.session(OWNER))).toMatchObject({ stage: 'paused_for_task' })

    const skipped = await qq.channel.handler(inbound('跳过吧'), { session_id: qq.sessionId })
    expect(skipped.status).toBe('accepted')
    expect(qq.sends.at(-1)!.text).toContain('跳过')
    expect((await core.admin.profile()).status).toBe('skipped')
    expect(h.runtime.store.get(KV.onboarding.session(OWNER))).toBeUndefined()
    expect(qq.received).toHaveLength(2)
  })

  it('ends immediately and durably when the owner says skip', async () => {
    const { h, core } = await boot()
    const qq = channelHarness(h)
    await qq.channel.handler(inbound('你好'), { session_id: qq.sessionId })
    const skipped = await qq.channel.handler(inbound('跳过吧'), { session_id: qq.sessionId })
    expect(skipped.status).toBe('accepted')
    expect(qq.sends.at(-1)!.text).toContain('跳过')
    expect((await core.admin.profile()).status).toBe('skipped')
    expect(h.runtime.store.get(KV.onboarding.session(OWNER))).toBeUndefined()
    expect(qq.received).toHaveLength(0)
  })

  it('marks a legacy deployment legacy_exempt instead of interrupting it', async () => {
    const { h, core } = await boot()
    h.runtime.store.triggers.save({ id: 'legacy-trigger-1', source: 'qq', threads: [], actor: { source: 'qq', id: 'old-user' },
      human: true, addressed: 'direct', at: '2025-01-01T00:00:00.000Z', text: '旧会话', meta: {} } as never)
    const qq = channelHarness(h)
    const receipt = await qq.channel.handler(inbound('你好'), { session_id: qq.sessionId })
    expect(receipt.status).toBe('accepted')
    expect(qq.sends).toHaveLength(0)
    expect(qq.received).toHaveLength(1)
    expect((await core.admin.profile()).status).toBe('legacy_exempt')
  })

  it('never starts onboarding from a group chat', async () => {
    const { h, core } = await boot()
    const qq = channelHarness(h)
    const receipt = await qq.channel.handler(inbound('你好', { channel: 'group' }), { session_id: qq.sessionId })
    expect(receipt.status).toBe('accepted')
    expect(qq.sends).toHaveLength(0)
    expect((await core.admin.profile()).status).toBe('uninitialized')
    expect(h.runtime.store.get(KV.onboarding.session(OWNER))).toBeUndefined()
  })
})

describe('daily owner-private two-step profile edits', () => {
  async function completedRuntime() {
    const booted = await boot()
    const saved = await booted.core.profileWrite.save({ aiName: 'my-fish', ownerAddress: '小明' }, undefined, PROFILE_AUTH, { status: 'completed' })
    expect(saved.ok).toBe(true)
    return booted
  }

  it('proposes then applies a change on natural confirmation, and syncs OV', async () => {
    const { h, core } = await completedRuntime()
    const qq = channelHarness(h)
    const proposal = await qq.channel.handler(inbound('以后改叫你小鱼'), { session_id: qq.sessionId })
    expect(proposal.status).toBe('accepted')
    expect(qq.sends.at(-1)!.text).toContain('AI 名字')
    expect(qq.sends.at(-1)!.text).toContain('5 分钟')
    expect(h.runtime.store.get(KV.onboarding.pendingEdit(OWNER))).toBeDefined()
    expect(qq.received).toHaveLength(0)

    const confirmed = await qq.channel.handler(inbound('确认'), { session_id: qq.sessionId })
    expect(confirmed.status).toBe('accepted')
    expect(qq.sends.at(-1)!.text).toContain('已更新')
    const profile = await core.admin.profile()
    expect(profile.fields.aiName).toBe('小鱼')
    expect(profile.ovSync.state).toBe('synced')
    expect(qq.memory.syncOwnerProfile).toHaveBeenCalledTimes(1)
    expect(h.runtime.store.get(KV.onboarding.pendingEdit(OWNER))).toBeUndefined()
  })

  it('cancels a proposal without touching the profile', async () => {
    const { h, core } = await completedRuntime()
    const qq = channelHarness(h)
    await qq.channel.handler(inbound('以后改叫你小鲸'), { session_id: qq.sessionId })
    const cancelled = await qq.channel.handler(inbound('算了'), { session_id: qq.sessionId })
    expect(cancelled.status).toBe('accepted')
    expect(qq.sends.at(-1)!.text).toContain('已取消')
    expect((await core.admin.profile()).fields.aiName).toBe('my-fish')
    expect(h.runtime.store.get(KV.onboarding.pendingEdit(OWNER))).toBeUndefined()
  })

  it('expires a proposal after its five-minute TTL and never applies it', async () => {
    const { h, core } = await completedRuntime()
    const qq = channelHarness(h)
    await qq.channel.handler(inbound('以后叫我老王', { atMs: T0 }), { session_id: qq.sessionId })
    const expired = await qq.channel.handler(inbound('确认', { atMs: T0 + 301_000 }), { session_id: qq.sessionId })
    expect(expired.status).toBe('accepted')
    expect(qq.sends.at(-1)!.text).toContain('超过 5 分钟')
    expect((await core.admin.profile()).fields.ownerAddress).toBe('小明')
    expect(h.runtime.store.get(KV.onboarding.pendingEdit(OWNER))).toBeUndefined()
  })

  it('rejects a profile edit from a group chat', async () => {
    const { h, core } = await completedRuntime()
    const qq = channelHarness(h)
    const receipt = await qq.channel.handler(inbound('以后改叫你小鱼', { channel: 'group' }), { session_id: qq.sessionId })
    expect(receipt.status).toBe('accepted')
    expect(qq.sends).toHaveLength(0)
    expect(qq.received).toHaveLength(1)
    expect(h.runtime.store.get(KV.onboarding.pendingEdit(OWNER))).toBeUndefined()
    expect((await core.admin.profile()).fields.aiName).toBe('my-fish')
  })

  it('keeps the pending proposal when the profile write fails, so confirmation can retry', async () => {
    const { h, core } = await completedRuntime()
    const qq = channelHarness(h)
    await qq.channel.handler(inbound('以后改叫你小鱼'), { session_id: qq.sessionId })
    const save = vi.spyOn(core.profileWrite!, 'save').mockRejectedValueOnce(new Error('disk full'))

    const failed = await qq.channel.handler(inbound('确认'), { session_id: qq.sessionId })
    expect(failed.status).toBe('accepted')
    expect(qq.sends.at(-1)!.text).toContain('失败')
    expect(h.runtime.store.get(KV.onboarding.pendingEdit(OWNER))).toBeDefined()
    expect((await core.admin.profile()).fields.aiName).toBe('my-fish')

    const retried = await qq.channel.handler(inbound('确认'), { session_id: qq.sessionId })
    expect(retried.status).toBe('accepted')
    expect(qq.sends.at(-1)!.text).toContain('已更新')
    expect((await core.admin.profile()).fields.aiName).toBe('小鱼')
    expect(h.runtime.store.get(KV.onboarding.pendingEdit(OWNER))).toBeUndefined()
    save.mockRestore()
  })
})

describe('aggregate control ports on the real Runtime', () => {
  const QQ_SNAPSHOT = {
    ok: true, version: 1, pluginVersion: '1.0.0',
    connection: { connected: true, botOnline: true, lastInboundAt: 1, lastInboundAgoSeconds: 2, uptimeSeconds: 3, topReason: null },
    account: { botQq: 10001, online: true },
    napcat: { available: true, running: true, port: 6099, qr: { fresh: true, ageSeconds: 1, url: '/qr' } },
    access: { allowAllChats: true }, switches: { memoryEnabled: true }, groups: [], patch: { exists: true, reason: '' },
  }

  it('binds ctx.qqBridge / ctx.openvikingMemory and the real profile sync/restart implementations', async () => {
    const { h, core } = await boot()
    // Absent optional services degrade to `{ installed: false }`, never an error.
    expect(await h.api('GET', 'console/qq')).toEqual({ status: 200, body: { installed: false } })
    expect(await h.api('GET', 'console/memory')).toEqual({ status: 200, body: { installed: false } })

    const qq = {
      panelSnapshot: vi.fn(async () => QQ_SNAPSHOT),
      applyPanelPatch: vi.fn(async (entries: readonly { key: string; value: unknown }[]) => ({ ok: true, changed: true, count: entries.length,
        keys: entries.map(entry => entry.key) })),
      napcatStatus: vi.fn(async () => ({ ok: true, running: true, port: 6099 })),
      napcatQr: vi.fn(async () => ({ ok: true, fresh: true, ageSeconds: 1, dataUrl: 'data:image/png;base64,AAAA' })),
      napcatRelogin: vi.fn(async () => ({ ok: true, action: 'relogin', started: true, elevated: false, shimRan: true, pid: 1 })),
    }
    const memory = memoryPort()
    h.ctx.reflect.provide('qqBridge', qq)
    h.ctx.reflect.provide('openvikingMemory', memory)

    const qqView = await h.api('GET', 'console/qq')
    expect(qqView.status).toBe(200)
    expect(qqView.body).toMatchObject({ installed: true, ok: true, connection: { connected: true } })
    expect(await h.api('PUT', 'console/qq/settings', { entries: [{ key: 'dedupEnabled', value: true }] }))
      .toMatchObject({ status: 200, body: { installed: true, ok: true, keys: ['dedupEnabled'] } })
    const memoryView = await h.api('GET', 'console/memory')
    expect(memoryView.status).toBe(200)
    expect(memoryView.body).toMatchObject({ installed: true, connected: true, drainHealth: 'ok' })
    expect(await h.api('POST', 'console/memory/health-check')).toMatchObject({ status: 200, body: { installed: true, ok: true } })
    expect(await h.api('POST', 'console/memory/drain')).toMatchObject({ status: 200, body: { installed: true, ok: true } })

    // A live Brain session supplies the DSH session id to the strict-mode OV sync permit lookup.
    const logical = `brain:private:${OWNER}`
    expect(h.runtime.sessionGenerationOf(logical)).toBe(1)
    const brain = await h.runtime.roleSessions.open({ logicalSessionId: logical, role: 'brain', purpose: 'decision',
      generation: 1, audience: 'private', at: '2026-01-01T00:00:00.000Z' })
    const current = await core.admin.profile()
    const saved = await h.api('PUT', 'myfish/profile', { fields: { aiName: '小海' }, expectedRevision: current.revision })
    expect(saved.status).toBe(200)
    expect(saved.body).toMatchObject({ ok: true, profile: { fields: { aiName: '小海' }, ovSync: { state: 'synced' } } })
    expect(memory.syncOwnerProfile).toHaveBeenCalledWith(expect.objectContaining({ aiName: '小海' }), { dshSessionId: brain.agentSessionId })
    // A synced OV profile rotates only the live Brain generation so `profileDelivered` is re-evaluated.
    expect(h.runtime.sessionGenerationOf(logical)).toBe(2)

    // Restart clears the owner's guide records and returns the lifecycle to in_progress.
    h.runtime.store.set(KV.onboarding.session(OWNER), { turn: 1, stage: 'collecting', draft: { aiName: '小鱼' }, updatedAt: '2026-01-01T00:00:00.000Z' })
    h.runtime.store.set(KV.onboarding.pendingEdit(OWNER), { proposalId: 'pe-1', patch: { aiName: '小鲸' }, before: { aiName: '小海' },
      summary: 'AI 名字：小海 → 小鲸', createdAt: '2026-01-01T00:00:00.000Z', expiresAt: '2026-01-01T00:05:00.000Z' })
    const restarted = await h.api('POST', 'myfish/profile/restart-onboarding')
    expect(restarted.status).toBe(200)
    expect(restarted.body).toMatchObject({ ok: true, status: 'in_progress' })
    expect(h.runtime.store.get(KV.onboarding.session(OWNER))).toBeUndefined()
    expect(h.runtime.store.get(KV.onboarding.pendingEdit(OWNER))).toBeUndefined()
    expect((await core.admin.profile()).status).toBe('in_progress')
  })

  it('degrades OV sync to local_only when openvikingMemory is absent', async () => {
    const { h, core } = await boot()
    const current = await core.admin.profile()
    const saved = await h.api('PUT', 'myfish/profile', { fields: { ownerAddress: '小明' }, expectedRevision: current.revision })
    expect(saved.status).toBe(200)
    expect(saved.body).toMatchObject({ ok: true, profile: { fields: { ownerAddress: '小明' }, ovSync: { state: 'local_only', detail: 'ov_sync_unavailable' } } })
  })
})
