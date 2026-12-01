/**
 * R3 详案 §5.3 / J-SL02a — M34 单任务批次许可与一次 attempt（ISOLATED/MOCK）。
 *
 * 真实 Runtime 组合根（真实 Store/Effects/Outbox/Engine/角色轮/ArtifactPort/qq SourceKind）+ 真实
 * qq 通道宿主接缝；模型为宿主 fake（REAL Channel seam = 通道宿主与账本，MOCK Product Model，模型调用 0）。
 * 全局 `paused=true` 全程保持：armed 许可且 bot/owner/recipient/输入 sha256 精确匹配的唯一入站在接收
 * 事务内原子认领，获得窄的有效运行视图；绑定任务只推进其 report 发布与唯一 artifact intent；一次
 * attempt 后无论结果许可关闭；未绑定工作一律滞留，第二条输入不启新任务；旧记录不清空。
 * 真实 QQ/SnowLuma 送达 NOT_RUN——桥文件 seam 是受控 stub，file_action_ack 只是渠道确认层级。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { KV } from '../src/kv.ts'
import { SettingsSchema } from '../src/policy.ts'
import { startRuntime, type Host } from './fixtures/host.ts'
import { createQqChannelHost, qqSourceKind, type QqBridgeFileResult, type QqBridgeSendResult } from '../src/channel/qq-channel.ts'
import { bindM34Artifact, deliveryTargetDigest, parseM34RunPermit, sha256OfText, type M34RunPermitV1 } from '../src/app/m34-run-permit.ts'
import { NotSubmittedError } from '../src/sources/kind.ts'
import type { ChannelCapabilitiesV1 } from '../src/app/artifacts.ts'
import type { ChannelV1 } from '../src/contract/schema-v1.ts'

const BOT = 3000000001
const OWNER = '200000001'
const INPUT_TEXT = 'M34固定低风险测试输入：请生成一份状态说明文档并发给我。'
const snapshot = { revision: 'core-r2', personaRevision: 'p1', diaryRevision: 'd1', moodRevision: 'm1', moodAsOf: null as string | null, audience: 'owner_private' as const, diary: [] as { entry_id: string; at: string; text: string }[], sections: [] as { id: string; text: string }[] }

let h: Host
afterEach(async () => { await h.stop() })

/** The role Sessions this Runtime created: `RoleSessions` names them `role-<digest>`. */
const roleSessions = () => [...h.agents.keys()].filter(id => id.startsWith('role-'))
const until = async (predicate: () => boolean): Promise<void> => { await vi.waitFor(() => expect(predicate()).toBe(true)) }
const endTurn = (sessionId: string) => { h.agents.get(sessionId)!.status = 'idle' }
const permitNow = (): M34RunPermitV1 | undefined => parseM34RunPermit(h.runtime.store.get(KV.m34.permit))

/** A valid armed permit over an empty namespace (the J0 freeze facts, bounded to this spec's input text). */
function permitFixture(overrides: Partial<M34RunPermitV1> = {}): M34RunPermitV1 {
  return {
    schema: 'm34-permit', version: 1, revision: 1,
    permit_id: 'permit-m34-spec',
    j0_authority_ref: 'J0 2026-11-17 用户开工指令；batch r3-20261117T000334Z-5752bd8b',
    plan_hashes: ['b064182074983ce9a7bdec9530435876608c0953e729f8040723216610fe8081'],
    candidate_hashes: { sa: 'c'.repeat(64), qq: 'd'.repeat(64) },
    config_revision: 'e'.repeat(64),
    bot: String(BOT), owner: OWNER, recipient: OWNER,
    expected_input_sha256: sha256OfText(INPUT_TEXT),
    execution_mode: 'direct', tool_profile_hash: 'f'.repeat(64), fake_model_binding: 'fake-model-stub',
    deadline_at: new Date(Date.now() + 3_600_000).toISOString(), armed_at: new Date().toISOString(),
    status: 'armed', ...overrides,
  }
}

/** Starts the real Runtime, then (post-init, as the product settings path does) seeds global paused=true,
 * the qq Source + the Engine-side member policy, and finally the caller's permit/namespace records. */
async function startM34Runtime(seed?: (store: Host['runtime']['store']) => void, options: { directory?: string; keep?: boolean } = {}) {
  const host = await startRuntime(undefined, options)
  const settings = host.runtime.store.settings()
  host.runtime.store.saveSettings(SettingsSchema.parse({ ...settings, paused: true,
    policy: { ...settings.policy, sources: { ...settings.policy.sources, qq: { allowed: [{ id: OWNER, name: 'Owner' }] } } },
    sources: { ...settings.sources, qq: { enabled: true, config: {} } } }))
  seed?.(host.runtime.store)
  return host
}

interface Bridge {
  readonly textSends: { channel: ChannelV1; conversation_id: string; text: string }[]
  readonly fileActions: { channel: ChannelV1; conversation_id: string; name: string; hasPath: boolean }[]
  files: (payload: { channel: ChannelV1; conversation_id: string; name: string }) => Promise<QqBridgeFileResult>
}

/** The real qq channel host over the real Runtime ledger, with controlled bridge seams and one source kind. */
function wireChannel(bridge: Bridge, capabilities?: () => ChannelCapabilitiesV1 | undefined) {
  h.runtime.setCoreSource(() => ({ revision: 'stub-core', snapshot: () => snapshot, management: { parse: () => ({ ok: false as const, code: 'NOT_A_COMMAND' }), execute: async () => ({ ok: false as const, code: 'NOT_A_COMMAND' }) } }))
  h.runtime.setChannelPolicySource(() => ({ owner_ids: [OWNER], allowed_groups: [] }))
  const kind = qqSourceKind({ sendViaBridge: async payload => {
    bridge.textSends.push(payload)
    return { status: 'sent', message_id: `bridge-${bridge.textSends.length}` } as QqBridgeSendResult
  }, sendViaBridgeFile: async payload => bridge.files(payload),
    fileCapabilities: capabilities, policy: () => ({ owner_ids: [OWNER], allowed_groups: [] }) })
  h.runtime.sources.register(kind as never)
  return createQqChannelHost({
    store: h.runtime.store,
    receive: trigger => h.runtime.receive(trigger),
    policy: () => ({ owner_ids: [OWNER], allowed_groups: [] }),
    transportToken: () => 'm34-transport-token',
    sendViaBridge: async payload => {
      bridge.textSends.push(payload)
      return { status: 'sent', message_id: `bridge-${bridge.textSends.length}` } as QqBridgeSendResult
    },
    sendViaBridgeFile: async payload => bridge.files(payload),
    fileCapabilities: capabilities,
    paused: () => h.runtime.processingPaused,
    afterReceive: (trigger, decision) => h.runtime.afterReceive(trigger, decision),
  })
}

const capability = (): ChannelCapabilitiesV1 => ({
  schema_version: 1, adapter_instance_id: 'snowluma-isolated', implementation: 'snowluma', backend_version: '2.4.2',
  target_digest: 't'.repeat(64), text_enabled: true, file_enabled: true, staging_modes: ['local_path'],
  verified_max_file_bytes: 65_536, verified_max_wire_bytes: 131_072, allowed_mime: [], evidence_refs: ['spec'], config_revision: 1,
})

/** The bridge's normalized inbound (post J-SL02 canonicalization: numeric message ids arrive as strings). */
function inboundFor(eventKey: string, text: string) {
  return {
    schema_version: 1, source: 'qq', bot_id: BOT, channel: 'private' as const, conversation_id: OWNER,
    source_event_id: eventKey, event_key: `qq:v1:${BOT}:private:${OWNER}:${eventKey}`,
    actor: { id: OWNER, display_name: 'owner' },
    content: { text },
    signals: { mentioned_bot: false, reply_to: null, injected: false, replayed: false },
    received_at_ms: Date.now(),
  }
}

/** Drives the whole bound chain: claim → Brain accept → direct round → report → publish → one file submit.
 * `afterTaskTurn` runs SYNCHRONOUSLY right after the task turn ends, before any microtask (publish/dispatch)
 * can run — the deterministic pre-bind window. */
async function driveBoundChain(channelHost: ReturnType<typeof createQqChannelHost>, bridge: Bridge, eventKey = 'm34-in-1',
  afterTaskTurn?: () => void) {
  const receipt = await channelHost.handler(inboundFor(eventKey, INPUT_TEXT), { session_id: channelHostAuthenticate() })
  expect(receipt.status).toBe('accepted')
  await until(() => roleSessions().length >= 1)
  const brain = roleSessions()[0]!
  await until(() => h.deliveries.mock.calls.some(([call]) => call.sessionId === brain))
  const decided = await h.runTool(brain, 'brain_decide', { trigger_id: `qq:v1:${BOT}:private:${OWNER}:${eventKey}`, kind: 'accept', title: 'M34 first send doc', scope: 'm34-first-send', worktree_name: 'first-send-doc' }) as { decision?: string; ticket?: string | null }
  expect(decided.decision).toBe('accept')
  endTurn(brain)
  await until(() => roleSessions().length >= 2)
  const task = roleSessions().at(-1)!
  await until(() => h.deliveries.mock.calls.some(([call]) => call.sessionId === task && call.text.includes('Execute the accepted task')))
  await h.runTool(task, 'orchestrator_report', { state: 'ready', summary: '说明文档已生成。', document_kind: 'result',
    document_body: '# M34 首发说明\n\n本文件是隔离批次合成的中性测试产物，不含私人内容或凭据。' })
  endTurn(task)
  afterTaskTurn?.()
  return { eventKey, ticketId: String(decided.ticket) }
}

let transportSessionId: string | undefined
function channelHostAuthenticate(): string {
  return transportSessionId ??= 'spec-transport-session'
}

// ---- 正控：空隔离库 + 有效许可 + 匹配输入 → 原链完成，唯一文件提交一次 ----

describe('R3 §5.3 M34 单任务许可：正控', () => {
  it('[M34-POS-01] armed 许可匹配入站原子认领 → 原账本建票 → 封存 → 唯一 intent → 一次文件提交 → 许可关闭', async () => {
    h = await startM34Runtime(store => { store.set(KV.m34.permit, permitFixture()) })
    const bridge: Bridge = { textSends: [], fileActions: [], files: async payload => {
      bridge.fileActions.push({ channel: payload.channel, conversation_id: payload.conversation_id, name: payload.name, hasPath: 'path' in payload })
      return { status: 'sent', file_id: 'SNOW-FILE-1', message_id: '12001' } as QqBridgeFileResult
    } }
    const channelHost = wireChannel(bridge, capability)
    // 装配运输会话（server 侧令牌认证）
    const auth = channelHost.authenticateTransport('m34-transport-token', BOT)
    expect(auth.ok).toBe(true)
    transportSessionId = auth.ok ? auth.session_id : undefined

    const { ticketId } = await driveBoundChain(channelHost, bridge)
    const store = h.runtime.store
    // 全局 paused 全程未动
    expect(store.settings().paused).toBe(true)
    // 许可：claimed → ticket 绑定 → artifact 绑定 → 一次 attempt 后 closed
    await until(() => permitNow()?.status === 'closed')
    const permit = permitNow()!
    expect(permit.trigger_ref).toBe(`qq:v1:${BOT}:private:${OWNER}:m34-in-1`)
    expect(permit.ticket_ref).toBe(ticketId)
    expect(permit.artifact_binding).toBeDefined()
    expect(permit.closed_reason).toContain('sent')
    // 唯一票据、direct 模式、绑定票即唯一票
    expect(store.tickets.list()).toHaveLength(1)
    expect(store.tickets.get(ticketId)!.assignments[0]!.mode).toBe('direct')
    // 唯一 Outbox intent：一次 attempt、confirmed、真实非空 file_id、file_action_ack 绑定
    const intents = store.receipts.list()
    expect(intents).toHaveLength(1)
    const intent = intents[0]!
    expect(intent.artifact).toBeDefined()
    const delivery = store.deliveries.get(intent.id)!
    expect(delivery.state).toBe('sent')
    expect(delivery.attempts).toBe(1)
    expect(delivery.may_have_submitted).toBe(true)
    const attempt = delivery.attempts_detail!.at(-1)!
    expect(attempt.outcome).toBe('confirmed')
    expect(attempt.confirmation).toMatchObject({ level: 'file_action_ack', file_id: 'SNOW-FILE-1' })
    // 绑定事实与 attempt 账本互相印证：target digest 同公式、hash/bytes 绑定
    expect(permit.artifact_binding!.target_digest).toBe(attempt.target_digest)
    expect(permit.artifact_binding!.package_sha256).toBe(intent.artifact!.packageSha256)
    // 桥面：恰好一次 upload 文件动作（staging 路径在批内），文本外发 0
    expect(bridge.fileActions).toHaveLength(1)
    expect(bridge.fileActions[0]!.name.endsWith('.md')).toBe(true)
    expect(bridge.fileActions[0]!.hasPath).toBe(true)
    expect(bridge.textSends).toHaveLength(0)
    // 本批不排 ack/task_notice 自然通知轮：除唯一文件 intent 外无任何 receipt
    expect(store.receipts.waiting()).toHaveLength(0)
    expect(store.receipts.list().filter(item => item.id.startsWith('ack:') || item.id.startsWith('dialogue:'))).toHaveLength(0)
  }, 60_000)

  it('[M34-POS-02] 重启只恢复同一许可与 attempt 事实：closed 保持、新插入工作不外发、不清零', async () => {
    h = await startM34Runtime(store => { store.set(KV.m34.permit, permitFixture()) }, { keep: true })
    const directory = h.directory
    const bridge: Bridge = { textSends: [], fileActions: [], files: async () => ({ status: 'sent', file_id: 'SNOW-FILE-1' }) }
    const channelHost = wireChannel(bridge, capability)
    const auth = channelHost.authenticateTransport('m34-transport-token', BOT)
    transportSessionId = auth.ok ? auth.session_id : undefined
    const { eventKey } = await driveBoundChain(channelHost, bridge)
    await until(() => permitNow()?.status === 'closed')
    const before = { permit: permitNow()!, intents: h.runtime.store.receipts.list().length }
    const attemptsBefore = h.runtime.store.deliveries.get(h.runtime.store.receipts.list()[0]!.id)!.attempts
    await h.stop()
    transportSessionId = undefined
    // 重开同一状态目录（真实 restart；seed 不再运行）
    h = await startM34Runtime(undefined, { directory, keep: true })
    const reopened = permitNow()!
    expect(reopened.status).toBe('closed')
    expect(reopened.trigger_ref).toBe(before.permit.trigger_ref)
    expect(reopened.artifact_binding).toEqual(before.permit.artifact_binding)
    expect(h.runtime.store.receipts.list().length).toBe(before.intents)
    expect(h.runtime.store.deliveries.get(h.runtime.store.receipts.list()[0]!.id)!.attempts).toBe(attemptsBefore)
    // 重启后插入的新文本 intent 被滞留（closed 许可 → 只剩全局暂停语义），绝不外发
    const channel = { source: 'qq', thread: OWNER, address: { kind: 'private' as const, conversation_id: OWNER } }
    h.runtime.outbox.send({ id: 'foreign-after-restart', channel, text: '重启后的无关文本', kind: 'reply' })
    await h.runtime.pump()
    await h.runtime.idle()
    expect(h.runtime.outbox.status('foreign-after-restart')).toBe('pending')
    expect(eventKey).toBe('m34-in-1')
  }, 60_000)
})

// ---- 负例：伪造/缺失/过期/换目标/换输入/旧工作/第二条输入/一次 attempt 各失败形态 ----

describe('R3 §5.3 M34 单任务许可：负例', () => {
  it('[M34-NEG-01] 无许可/过期/换输入/非 owner 入站一律 POLICY_PAUSED，不认领不建票', async () => {
    h = await startM34Runtime()
    const bridge: Bridge = { textSends: [], fileActions: [], files: async () => ({ status: 'sent', file_id: 'X' }) }
    const channelHost = wireChannel(bridge, capability)
    const auth = channelHost.authenticateTransport('m34-transport-token', BOT)
    transportSessionId = auth.ok ? auth.session_id : undefined
    // 无许可
    expect((await channelHost.handler(inboundFor('m34-no-permit', INPUT_TEXT), { session_id: transportSessionId })).status).toBe('accepted')
    await h.runtime.idle()
    expect(h.runtime.store.tickets.list()).toHaveLength(0)
    expect(roleSessions()).toHaveLength(0)
    // 过期许可
    h.runtime.store.set(KV.m34.permit, permitFixture({ deadline_at: new Date(Date.now() - 1000).toISOString() }))
    expect((await channelHost.handler(inboundFor('m34-expired', INPUT_TEXT), { session_id: transportSessionId })).status).toBe('accepted')
    await h.runtime.idle()
    expect(permitNow()?.status).toBe('armed')
    expect(h.runtime.store.tickets.list()).toHaveLength(0)
    // 换输入（hash 不匹配）
    h.runtime.store.set(KV.m34.permit, permitFixture())
    expect((await channelHost.handler(inboundFor('m34-wrong-text', '改过的输入文本'), { session_id: transportSessionId })).status).toBe('accepted')
    await h.runtime.idle()
    expect(permitNow()?.status).toBe('armed')
    expect(permitNow()?.trigger_ref).toBeUndefined()
    // 换账号/目标在 ACL 就被拒（正文自称 owner 不改变身份）
    const stranger = { ...inboundFor('m34-stranger', INPUT_TEXT), actor: { id: '99999999', display_name: 'x' } }
    expect((await channelHost.handler(stranger, { session_id: transportSessionId })).status).toBe('rejected')
    expect(permitNow()?.status).toBe('armed')
    // 全程没有桥外发
    expect(bridge.fileActions).toHaveLength(0)
    expect(bridge.textSends).toHaveLength(0)
  }, 60_000)

  it('[M34-NEG-02] namespace 非空（旧票/待发 receipt/Effect 行）拒绝认领且不清空旧记录', async () => {
    h = await startM34Runtime(store => {
      store.set(KV.m34.permit, permitFixture())
      const channel = { source: 'qq', thread: OWNER, address: { kind: 'private' as const, conversation_id: OWNER } }
      // 旧批残留：一张旧票 + 一条待发文本 receipt + 一行无关 effect
      store.receipts.add({ id: 'old-foreign-reply', channel, text: '旧批未发文本', kind: 'reply' })
      store.db.prepare('INSERT INTO effect (kind, key, value, seq, due, since) VALUES (?, ?, ?, ?, ?, ?)')
        .run('relay', 'old-foreign-relay', '{}', 1, 0, new Date().toISOString())
      store.tickets.save({ id: 'ticket-old', title: '旧批任务', decisionId: 'd0', channels: [], assignments: [], inputs: [], undelivered: [],
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        origin: { triggerId: 'trigger-old', triggerIds: ['trigger-old'] },
        mandate: { strength: 'explicit', policyVersion: 'p1', basis: { via: 'addressed', addressed: 'direct' }, actor: { source: 'qq', id: OWNER }, scope: 'small' } })
    })
    const bridge: Bridge = { textSends: [], fileActions: [], files: async () => ({ status: 'sent', file_id: 'X' }) }
    const channelHost = wireChannel(bridge, capability)
    const auth = channelHost.authenticateTransport('m34-transport-token', BOT)
    transportSessionId = auth.ok ? auth.session_id : undefined
    const receipt = await channelHost.handler(inboundFor('m34-old-ns', INPUT_TEXT), { session_id: transportSessionId })
    // 认领在接收事务内被拒 → 整事务回滚拒绝
    expect(receipt).toMatchObject({ status: 'rejected', code: 'RECEIVE_TRANSACTION_FAILED' })
    // 旧记录原样保留（不清空凑空库），许可保持 armed
    expect(h.runtime.store.tickets.list().map(ticket => ticket.id)).toEqual(['ticket-old'])
    expect(h.runtime.store.receipts.get('old-foreign-reply')).toBeDefined()
    expect(permitNow()?.status).toBe('armed')
    expect(bridge.fileActions).toHaveLength(0)
  }, 60_000)

  it('[M34-NEG-03] 认领后第二条不同输入不启新任务；同一输入重放复用同一绑定', async () => {
    h = await startM34Runtime(store => { store.set(KV.m34.permit, permitFixture()) })
    const bridge: Bridge = { textSends: [], fileActions: [], files: async payload => {
      bridge.fileActions.push({ channel: payload.channel, conversation_id: payload.conversation_id, name: payload.name, hasPath: 'path' in payload })
      return { status: 'sent', file_id: 'SNOW-FILE-1' } as QqBridgeFileResult
    } }
    const channelHost = wireChannel(bridge, capability)
    const auth = channelHost.authenticateTransport('m34-transport-token', BOT)
    transportSessionId = auth.ok ? auth.session_id : undefined
    const { eventKey } = await driveBoundChain(channelHost, bridge)
    await until(() => permitNow()?.status === 'closed')
    // 第二条不同输入：正常入账，但不认领、不建票、不排轮
    const second = await channelHost.handler(inboundFor('m34-second-input', '另一条不同的任务输入'), { session_id: transportSessionId })
    expect(second.status).toBe('accepted')
    await h.runtime.idle()
    expect(h.runtime.store.tickets.list()).toHaveLength(1)
    expect(roleSessions().length).toBeLessThanOrEqual(2)
    expect(permitNow()!.trigger_ref).toBe(`qq:v1:${BOT}:private:${OWNER}:${eventKey}`)
    // 同一输入重放：channel_receive 幂等去重，不重跑任务
    const replay = await channelHost.handler(inboundFor(eventKey, INPUT_TEXT), { session_id: transportSessionId })
    expect(replay.status).toBe('duplicate')
    expect(h.runtime.store.tickets.list()).toHaveLength(1)
    expect(bridge.fileActions).toHaveLength(1)
  }, 60_000)

  it('[M34-NEG-04] 能力未验证 → 可证未提交（not_submitted/failed），许可关闭，绝不重试、绝不上传', async () => {
    h = await startM34Runtime(store => { store.set(KV.m34.permit, permitFixture()) })
    const bridge: Bridge = { textSends: [], fileActions: [], files: async () => ({ status: 'sent', file_id: 'X' }) }
    const channelHost = wireChannel(bridge, () => undefined) // 文件能力未登记 → 提交前拒绝
    const auth = channelHost.authenticateTransport('m34-transport-token', BOT)
    transportSessionId = auth.ok ? auth.session_id : undefined
    const { ticketId } = await driveBoundChain(channelHost, bridge)
    await until(() => permitNow()?.status === 'closed')
    const intent = h.runtime.store.receipts.list()[0]!
    const delivery = h.runtime.store.deliveries.get(intent.id)!
    expect(delivery.state).toBe('failed')
    expect(delivery.may_have_submitted).toBe(false)
    expect(delivery.attempts).toBe(1)
    expect(delivery.attempts_detail!.at(-1)!.outcome).toBe('not_submitted')
    expect(delivery.attempts_detail!.at(-1)!.reason_code).toBe('CAPABILITY_NOT_VERIFIED')
    await h.runtime.pump()
    await h.runtime.idle()
    expect(h.runtime.store.deliveries.get(intent.id)!.attempts).toBe(1)
    expect(bridge.fileActions).toHaveLength(0)
    expect(permitNow()!.closed_reason).toContain('CAPABILITY_NOT_VERIFIED')
  }, 60_000)

  it('[M34-NEG-05] NotSubmittedError 与 unknown 都是终态：一次 attempt 消耗后许可关闭，不自动重发', async () => {
    // NotSubmitted：桥在提交前拒绝 → failed/not_submitted、无上传
    h = await startM34Runtime(store => { store.set(KV.m34.permit, permitFixture()) })
    const refused: Bridge = { textSends: [], fileActions: [], files: async () => ({ status: 'failed', provably_not_submitted: true, reason: 'bridge refused' }) }
    const hostA = wireChannel(refused, capability)
    const authA = hostA.authenticateTransport('m34-transport-token', BOT)
    transportSessionId = authA.ok ? authA.session_id : undefined
    await driveBoundChain(hostA, refused, 'm34-refused-1')
    await until(() => permitNow()?.status === 'closed')
    const intentA = h.runtime.store.receipts.list()[0]!
    const deliveryA = h.runtime.store.deliveries.get(intentA.id)!
    expect(deliveryA.state).toBe('failed')
    expect(deliveryA.may_have_submitted).toBe(false) // 可证未提交：聚合标记回落 false，attempt 行保留 may_have_submitted 历史
    expect(deliveryA.attempts_detail!.at(-1)!.outcome).toBe('not_submitted')
    await h.runtime.pump()
    await h.runtime.idle()
    expect(deliveryA.attempts).toBe(1)
    expect(refused.fileActions).toHaveLength(0)
    await h.stop()
    // unknown：提交结果不明 → unknown 终态、不重发、许可关闭
    transportSessionId = undefined
    h = await startM34Runtime(store => { store.set(KV.m34.permit, permitFixture()) })
    const unclear: Bridge = { textSends: [], fileActions: [], files: async payload => {
      unclear.fileActions.push({ channel: payload.channel, conversation_id: payload.conversation_id, name: payload.name, hasPath: 'path' in payload })
      return { status: 'unknown' } as QqBridgeFileResult
    } }
    const hostB = wireChannel(unclear, capability)
    const authB = hostB.authenticateTransport('m34-transport-token', BOT)
    transportSessionId = authB.ok ? authB.session_id : undefined
    await driveBoundChain(hostB, unclear, 'm34-unknown-1')
    await until(() => permitNow()?.status === 'closed')
    const deliveryB = h.runtime.store.deliveries.get(h.runtime.store.receipts.list()[0]!.id)!
    expect(deliveryB.state).toBe('unknown')
    expect(deliveryB.may_have_submitted).toBe(true)
    expect(deliveryB.attempts).toBe(1)
    await h.runtime.pump()
    await h.runtime.idle()
    expect(h.runtime.store.deliveries.get(h.runtime.store.receipts.list()[0]!.id)!.attempts).toBe(1)
    expect(unclear.fileActions).toHaveLength(1) // 一次真实提交动作已发生并如实记为 unknown
  }, 120_000)

  it('[M34-NEG-06] 绑定事实与 intent 不符（换 hash）→ deliver 入口提交前拒绝，不 submit、不追旧 hash', async () => {
    h = await startM34Runtime(store => { store.set(KV.m34.permit, permitFixture()) })
    const bridge: Bridge = { textSends: [], fileActions: [], files: async () => ({ status: 'sent', file_id: 'X' }) }
    const channelHost = wireChannel(bridge, capability)
    const auth = channelHost.authenticateTransport('m34-transport-token', BOT)
    transportSessionId = auth.ok ? auth.session_id : undefined
    // 真实认领 + 真实建票（本轮只走到票绑定，不产生真实产物）
    const eventKey = 'm34-tamper-1'
    expect((await channelHost.handler(inboundFor(eventKey, INPUT_TEXT), { session_id: transportSessionId })).status).toBe('accepted')
    await until(() => permitNow()?.status === 'claimed')
    await until(() => roleSessions().length >= 1)
    const brain = roleSessions()[0]!
    await until(() => h.deliveries.mock.calls.some(([call]) => call.sessionId === brain))
    const decided = await h.runTool(brain, 'brain_decide', { trigger_id: `qq:v1:${BOT}:private:${OWNER}:${eventKey}`, kind: 'accept', title: 'M34 first send doc', scope: 'm34-first-send', worktree_name: 'first-send-doc' }) as { ticket?: string | null }
    endTurn(brain)
    await until(() => permitNow()?.ticket_ref === String(decided.ticket))
    const ticketId = String(decided.ticket)
    // 机器一次绑定（换 hash 的绑定事实），再记同 id 但真实 hash 不同的 intent：deliver 入口逐项核验拒绝
    const channel = { source: 'qq', thread: OWNER, address: { kind: 'private' as const, conversation_id: OWNER } }
    expect(bindM34Artifact(h.runtime.store, { intent_id: 'intent-m34-tamper', manifest_id: 'manifest-tamper', manifest_revision: 1,
      package_sha256: 'a'.repeat(64), bytes: 128, mime: 'text/markdown', filename: 'myfish-m34-first-send.md',
      delivery_key: 'intent-m34-tamper', target_digest: deliveryTargetDigest(channel) })).toBe(true)
    const assignment = h.runtime.store.tickets.get(ticketId)!.assignments.at(-1)!
    h.runtime.outbox.send({ id: 'intent-m34-tamper', channel, text: '', kind: 'notice', ticketId,
      execution: { ticketId, assignmentId: assignment.id, ownerEpoch: 1 },
      artifact: { manifestId: 'manifest-tamper', manifestRevision: 1, packageArtifactId: 'pkg', bytes: 128,
        packageSha256: 'b'.repeat(64), filename: 'myfish-m34-first-send.md', deliveryKey: 'intent-m34-tamper', noticeKind: 'terminal' } })
    await h.runtime.pump()
    await h.runtime.idle()
    const delivery = h.runtime.store.deliveries.get('intent-m34-tamper')!
    expect(delivery.state).toBe('failed')
    expect(delivery.attempts).toBe(1)
    expect(delivery.may_have_submitted).toBe(false)
    expect(delivery.attempts_detail!.at(-1)!.outcome).toBe('not_submitted')
    expect(delivery.attempts_detail!.at(-1)!.reason_code).toBe('M34_BINDING_MISMATCH')
    expect(bridge.fileActions).toHaveLength(0)
    expect(permitNow()!.status).toBe('closed')
    expect(permitNow()!.closed_reason).toContain('M34_BINDING_MISMATCH')
  }, 60_000)

  it('[M34-NEG-07] 无许可记录时 gate 完全旁路：普通任务重试语义不回归（控制组）', async () => {
    // 默认 paused=false、无许可记录 → Effects/Outbox 行为与原语义一致（gate inactive 旁路）
    h = await startRuntime()
    const bridge: Bridge = { textSends: [], fileActions: [], files: async () => ({ status: 'sent', file_id: 'X' }) }
    wireChannel(bridge)
    const channel = { source: 'qq', thread: OWNER, address: { kind: 'private' as const, conversation_id: OWNER } }
    h.runtime.outbox.send({ id: 'plain-text-1', channel, text: '普通文本回复', kind: 'reply' })
    await h.runtime.sendReplies()
    expect(h.runtime.outbox.status('plain-text-1')).toBe('sent')
    expect(bridge.textSends).toHaveLength(1)
    expect(permitNow()).toBeUndefined()
  }, 60_000)
})
