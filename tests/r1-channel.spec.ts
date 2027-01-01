/**
 * R1 收口（ISOLATED）：可信入口 + 原账本接入的真实组合测试。
 *
 * 使用真实 Store（orchestrator.sqlite at tmpdir）、真实 Engine、真实 Effects/Outbox 与
 * 重写后的通道宿主。证明（方案 §7.1/§7.2/§7.3，UT02/UT03/UT05）：
 *   - transport 会话认证 + 缺策略拒绝 + 受众/名单 ACL，拒绝项零副作用；
 *   - 稳定 key 幂等接收：同键同摘要 duplicate、异摘要 IDEMPOTENCY_CONFLICT；
 *   - 普通聊天只有可靠接收记录，零 Ticket/Assignment/执行派发；
 *   - 只有授权 Decision/Mandate 经原 Engine 建票，唯一 owner 围栏；
 *   - 回执经原 Outbox 六态 attempt 账本送达（模拟桥 seam）。
 * 真实 QQ 送达 NOT_RUN（模拟对端 ISOLATED）。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Store, Effects, Outbox, Engine, createQqChannelHost, qqSourceKind } from '../src/index.ts'
import type { OutboundMessage, ScopeResult, Ticket, Trigger } from '../src/core/index.ts'
import { resolveDecision } from '../src/channel/qq-channel.ts'
import type { Commands } from '../src/infra/commands.ts'
import type { SendOutcome, SourceInstance } from '../src/sources/kind.ts'
import type { SourceRegistry } from '../src/sources/registry.ts'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

interface HarnessOptions {
  policy?: { owner_ids: string[]; allowed_groups: string[] } | (() => { owner_ids: string[]; allowed_groups: string[] } | undefined) | undefined
  token?: string | undefined
}

/**
 * Minimal `SourceRegistry` stand-in for the Outbox host: the real kind's channel still performs the send in each case,
 * so the test exercises the product send path rather than a second delivery implementation.
 */
function sourcesStub(
  send: (message: OutboundMessage, commands: Commands) => Promise<'sent' | 'gone' | 'unknown' | 'waiting' | SendOutcome>,
  durable: (source: string) => boolean = () => false,
  channelAllowed: (channel: { source: string; address: Record<string, string> }) => boolean = () => true,
): Pick<SourceRegistry, 'instance' | 'channelAllowed' | 'send' | 'durable' | 'artifactCapability'> {
  return {
    instance: <C extends Record<string, unknown>>(): SourceInstance<C> => ({ id: 'qq', kind: 'qq', enabled: true, config: {} as C }),
    channelAllowed,
    send,
    durable,
    artifactCapability: () => undefined,
  }
}
function harness(options: HarnessOptions = {}, existingDir?: string) {
  const dir = existingDir ?? mkdtempSync(join(tmpdir(), 'r1-channel-real-'))
  dirs.push(dir)
  const store = new Store(join(dir, 'orchestrator.sqlite'), () => {})
  const launches: [string, string][] = []
  const assessorRequests: unknown[] = []
  const assessor = { request: (candidate: never) => { assessorRequests.push(candidate) }, release: () => {} }
  const executor = {
    start: (ticket: { id: string }, assignment: { id: string }) => { launches.push([ticket.id, assignment.id]) },
    deliver: () => {},
    stop: () => {},
  }
  const scope: { scope(input: { source: string; meta: Record<string, unknown> }): ScopeResult } = { scope: () => ({ listened: true, observed: false }) }
  const policy = {
    version: 'r1-test-policy-v1', paused: false, evalTimeoutMs: 60_000,
    gate: (trigger: Trigger) => trigger.human && trigger.addressed !== undefined
      ? { admissible: true as const, strength: 'explicit' as const, basis: { source: 'qq', scope: trigger.meta, via: 'addressed' as const, addressed: trigger.addressed } }
      : { admissible: false as const, reason: 'not_human' },
    revalidate: () => true,
    admitsInferred: () => false,
  }
  // Controllable clock: the durable retry is bounded by a 5s backoff, so tests advance time instead of sleeping.
  const clock = { nowMs: Date.now() }
  const effects = new Effects(store, { claim: () => ({ set() {}, release() {}, get: () => ({ state: 'ready' as const, detail: '' }) }) }, () => clock.nowMs)
  const bridgeSends: { channel: string; conversation_id: string; text: string; client_msg_id: string }[] = []
  const bridgeMode: { mode: 'ok' | 'unknown' | 'presubmit-refused' | 'presubmit-permanent' } = { mode: 'ok' }
  const sendViaBridge = async (payload: { channel: 'private' | 'group'; conversation_id: string; text: string; client_msg_id: string }) => {
    bridgeSends.push(payload)
    if (bridgeMode.mode === 'unknown') return { status: 'unknown' as const, reason: 'echo timeout' }
    if (bridgeMode.mode === 'presubmit-refused') return { status: 'failed' as const, provably_not_submitted: true, reason: 'refused pre-submission' }
    if (bridgeMode.mode === 'presubmit-permanent') {
      return { status: 'failed' as const, provably_not_submitted: true, retryable: false, code: 'HOST_CAPABILITY_REQUIRED',
        reason: 'host capability required' }
    }
    return { status: 'sent' as const, message_id: `MOCK-${bridgeSends.length}` }
  }
  // 与产物一致：入站 ACL 与出站授权读同一个 policy 取值点，出站每次派发都重新核。
  // 既接受固定 policy，也接受「读当前值」的访问器（撤权负例需要后者）。
  const livePolicy = () => ('policy' in options
    ? (typeof options.policy === 'function' ? options.policy() : options.policy)
    : { owner_ids: ['10001'], allowed_groups: ['20001'] })
  const outbox = new Outbox({
    store, effects,
    sources: sourcesStub(async message => {
      const kind = kindRef.current
      if (kind === undefined) throw new Error('qq kind not registered')
      return await kind.channel.send({ commands: {} as never }, message)
    }, source => source === 'qq', channel => kindRef.current?.channel.allowed(channel.address, {}) ?? false),
    commands: {} as Commands,
    paused: () => false,
  })
  const engine = new Engine({
    repo: store, scope, policy: () => policy, assessor, executor, outbox,
    now: () => new Date().toISOString(),
    emit: () => {},
  })
  const kindRef: { current: ReturnType<typeof qqSourceKind> | undefined } = { current: undefined }
  const channel = createQqChannelHost({
    store,
    receive: trigger => engine.receive(trigger),
    policy: livePolicy,
    transportToken: () => options.token ?? 'r1-test-token',
    sendViaBridge,
    paused: () => false,
  })
  kindRef.current = qqSourceKind({ sendViaBridge, policy: livePolicy })
  effects.start()
  const auth = channel.authenticateTransport('r1-test-token', 90000)
  if (!auth.ok) throw new Error('auth failed in harness')
  // 认证成功后的会话 ID 单独取出，供闭包使用（联合类型收窄不会跨闭包保留）。
  const sessionId = auth.session_id
  const close = () => { store.close() }
  function inbound(eventId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      schema_version: 1, source: 'qq', bot_id: 90000, channel: 'group', conversation_id: '20001',
      source_event_id: eventId, event_key: `qq:v1:90000:group:20001:${eventId}`,
      actor: { id: '10001', display_name: 'tester' }, content: { text: '请修复 README 里的拼写错误' },
      signals: { mentioned_bot: true, reply_to: null, injected: false, replayed: false }, received_at_ms: 1_700_000_000_000,
      ...overrides,
    }
  }
  /**
   * Product path after R1/R2: the QQ Router records the event and hands it to the Brain role; the Brain's decision is the
   * Engine's direct decide (no legacy Eval). The harness plays that role turn by calling decide with the trigger id.
   */
  async function acceptTicket(eventId: string, overrides: Record<string, unknown> = {}) {
    const receipt = await channel.handler(inbound(eventId, overrides), { session_id: sessionId })
    expect(receipt.status).toBe('accepted')
    const triggerId = `qq:v1:90000:group:20001:${eventId}`
    const decision = engine.decide(triggerId, { kind: 'accept', title: 'Fix', scope: 'small', reason: 'requested' })
    for (const launch of launches.splice(0)) engine.assignmentStarted(launch[0], launch[1])
    return { receipt, decision }
  }
  return { dir, store, engine, effects, outbox, channel, session_id: sessionId, inbound, acceptTicket, bridgeSends, bridgeMode, launches, assessorRequests, close, advance: (ms: number) => { clock.nowMs += ms }, storePath: join(dir, 'orchestrator.sqlite') }
}

/** Every durable ledger table the channel could touch; a rejected event must leave all of them unchanged (§7.1 零副作用). */
function ledgerCounts(store: Store): { receive: number; trigger: number; ticket: number; decision: number; outbox: number; effect: number } {
  const count = (table: string) => Number((store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n)
  return { receive: count('channel_receive'), trigger: count('trigger'), ticket: count('ticket'), decision: count('decision'), outbox: count('outbox'), effect: count('effect') }
}

describe('owner-private precise continuation', () => {
  it('starts a new Brain decision despite an exhausted open ticket; only explicit reply_to continues it', async () => {
    const h = harness()
    const privateChannel = { source: 'qq', thread: '10001', address: { kind: 'private' as const, conversation_id: '10001' } }
    const oldId = 'qq:v1:90000:private:10001:old-task'
    const oldAt = '2026-11-21T14:27:26.176Z'
    h.store.triggers.save({ id: oldId, source: 'qq', threads: [{ source: 'qq', id: '10001' }], actor: { source: 'qq', id: '10001' },
      human: true, addressed: 'direct', at: oldAt, text: 'old task', channel: privateChannel, meta: {} })
    const old: Ticket = { id: 'old-open-ticket', title: 'Old task', decisionId: 'decision-old',
      mandate: { strength: 'explicit', policyVersion: 'p1', basis: { source: 'qq', scope: {}, via: 'addressed', addressed: 'direct' },
        actor: { source: 'qq', id: '10001' }, scope: 'qq:private:10001' },
      channels: [privateChannel], assignments: [{ id: 'assignment-old', state: 'running', createdAt: oldAt, startedAt: oldAt, mode: 'direct' }],
      inputs: [], undelivered: [], createdAt: oldAt, updatedAt: oldAt, origin: { triggerId: oldId, triggerIds: [oldId] },
      taskBudget: { dispatches: 2, toolMs: 4 }, ledgerRevision: 3 }
    h.store.tickets.save(old)
    const policy = { owner_ids: ['10001'], allowed_groups: ['20001'] }
    const makeTrigger = (id: string, replyTo: string | null): Trigger => ({
      id: `qq:v1:90000:private:10001:${id}`, source: 'qq', threads: [{ source: 'qq', id: '10001' }],
      actor: { source: 'qq', id: '10001' }, human: true, addressed: 'direct', at: '2026-11-21T15:49:30.150Z',
      text: '帮我生成一份测试说明 Markdown，文件名 task-r4r5-task1.md', channel: privateChannel,
      meta: { reply_to: replyTo },
    })
    const fresh = makeTrigger('new-task', null)
    expect(resolveDecision(h.store, fresh, { channel: 'private', conversation_id: '10001', bot_id: 90000 }, policy, false))
      .toMatchObject({ action: 'brain', reason: 'ADDRESSED', ticketId: null })
    const freshReceipt = await h.channel.handler(h.inbound('new-task', {
      channel: 'private', conversation_id: '10001', event_key: fresh.id, source_event_id: 'new-task', content: { text: fresh.text },
      signals: { mentioned_bot: false, reply_to: null, injected: false, replayed: false },
    }), { session_id: h.session_id })
    expect(freshReceipt.status).toBe('accepted')
    expect(h.store.triggers.get(fresh.id)?.meta.route).toEqual({ mode: 'none' })
    expect(h.store.tickets.get(old.id)!.inputs).toHaveLength(0)
    const continuePhrase = { ...makeTrigger('continue-phrase', null), text: '继续' }
    expect(resolveDecision(h.store, continuePhrase, { channel: 'private', conversation_id: '10001', bot_id: 90000 }, policy, false))
      .toMatchObject({ action: 'ticket', reason: 'ACTIVE_TICKET', ticketId: old.id })
    const accepted = h.engine.decide(fresh.id, { kind: 'accept', title: 'New owner task', scope: 'new task',
      reason: { code: 'explicitRouted' }, executionMode: 'direct' })
    const newTicket = h.store.tickets.get(accepted.ticketId!)!
    expect(newTicket.id).not.toBe(old.id)
    expect(newTicket.assignments).toHaveLength(1)
    expect(newTicket.assignments[0]?.mode).toBe('direct')
    expect(newTicket.taskBudget?.dispatches ?? 0).toBe(0)
    expect(h.store.tickets.get(old.id)!.taskBudget?.dispatches).toBe(2)
    const continuation = makeTrigger('continued-task', 'old-task')
    expect(resolveDecision(h.store, continuation, { channel: 'private', conversation_id: '10001', bot_id: 90000 }, policy, false))
      .toMatchObject({ action: 'ticket', reason: 'ACTIVE_TICKET', ticketId: old.id })
    const replyReceipt = await h.channel.handler(h.inbound('continued-task', {
      channel: 'private', conversation_id: '10001', event_key: continuation.id, source_event_id: 'continued-task', content: { text: continuation.text },
      signals: { mentioned_bot: false, reply_to: 'old-task', injected: false, replayed: false },
    }), { session_id: h.session_id })
    expect(replyReceipt.status).toBe('accepted')
    expect(h.store.triggers.get(continuation.id)?.meta.route).toEqual({ mode: 'exact', ticketId: old.id })
    expect(h.store.tickets.get(old.id)!.inputs).toHaveLength(1)
    h.close()
  })
})

describe('UT02 trusted entry and default-deny', () => {
  it('[UT02-NEG-01] rejects every event while channelPolicy is missing and creates no ledger row', async () => {
    const h = harness({ policy: undefined })
    const receipt = await h.channel.handler(h.inbound('evt-1'), { session_id: h.session_id })
    expect(receipt).toMatchObject({ status: 'rejected', code: 'CHANNEL_POLICY_MISSING' })
    expect(h.store.channelReceive.get('qq:v1:90000:group:20001:evt-1')).toBeUndefined()
    expect(ledgerCounts(h.store)).toEqual({ receive: 0, trigger: 0, ticket: 0, decision: 0, outbox: 0, effect: 0 })
    h.close()
  })

  it('[UT02-NEG-02] rejects events without an authenticated transport session', async () => {
    const h = harness()
    const noSession = await h.channel.handler(h.inbound('evt-2'), undefined)
    expect(noSession).toMatchObject({ status: 'rejected', code: 'TRANSPORT_SESSION_REQUIRED' })
    const fakeSession = await h.channel.handler(h.inbound('evt-2b'), { session_id: 'forged-by-content' })
    expect(fakeSession).toMatchObject({ status: 'rejected', code: 'TRANSPORT_SESSION_REQUIRED' })
    expect(ledgerCounts(h.store)).toEqual({ receive: 0, trigger: 0, ticket: 0, decision: 0, outbox: 0, effect: 0 })
    h.close()
  })

  it('[UT02-NEG-03] refuses authentication with a wrong token and binds bot identity to the session', async () => {
    const h = harness()
    const badAuth = h.channel.authenticateTransport('wrong-token', 90000)
    expect(badAuth).toMatchObject({ ok: false, code: 'TRANSPORT_AUTH_FAILED' })
    const session = h.channel.authenticateTransport('r1-test-token', 90000)
    if (!session.ok) throw new Error('unreachable')
    const botMismatch = await h.channel.handler(h.inbound('evt-3', { bot_id: 12345, event_key: 'qq:v1:12345:group:20001:evt-3' }), { session_id: session.session_id })
    expect(botMismatch).toMatchObject({ status: 'rejected', code: 'BOT_ID_MISMATCH' })
    h.close()
  })

  it('[UT02-NEG-04] applies owner/group ACL and rejects mismatches with zero side effects', async () => {
    const h = harness({ policy: { owner_ids: ['10001'], allowed_groups: ['20001'] } })
    const ownerDenied = await h.channel.handler(h.inbound('evt-4', {
      channel: 'private', conversation_id: '99999', actor: { id: '99999', display_name: 'stranger' },
      event_key: 'qq:v1:90000:private:99999:evt-4',
    }), { session_id: h.session_id })
    expect(ownerDenied).toMatchObject({ status: 'rejected', code: 'OWNER_NOT_ALLOWED' })
    const mismatch = await h.channel.handler(h.inbound('evt-4b', {
      channel: 'private', conversation_id: '99999',
      event_key: 'qq:v1:90000:private:99999:evt-4b',
    }), { session_id: h.session_id })
    expect(mismatch).toMatchObject({ status: 'rejected', code: 'PRIVATE_ACTOR_MISMATCH', field: 'actor.id' })
    expect(h.store.channelReceive.get('qq:v1:90000:private:99999:evt-4')).toBeUndefined()
    expect(h.store.channelReceive.get('qq:v1:90000:private:99999:evt-4b')).toBeUndefined()
    const groupDenied = await h.channel.handler(h.inbound('evt-5', {
      conversation_id: '20002', event_key: 'qq:v1:90000:group:20002:evt-5',
    }), { session_id: h.session_id })
    expect(groupDenied).toMatchObject({ status: 'rejected', code: 'GROUP_NOT_ALLOWED' })
    expect(h.store.channelReceive.get('qq:v1:90000:group:20002:evt-5')).toBeUndefined()
    expect(ledgerCounts(h.store)).toEqual({ receive: 0, trigger: 0, ticket: 0, decision: 0, outbox: 0, effect: 0 })
    h.close()
  })

  it('[UT02-NEG-05] rejects unknown fields, oversized text and forged keys before the ledger', async () => {
    const h = harness()
    for (const [name, override] of [['unknown-field', { extra: true }], ['oversized', { content: { text: 'x'.repeat(32 * 1024 + 1) } }], ['forged-key', { event_key: 'qq:v1:90000:group:20001:other' }]] as const) {
      const receipt = await h.channel.handler(h.inbound(`evt-6-${name}`, override), { session_id: h.session_id })
      expect(receipt.status).toBe('rejected')
    }
    expect(ledgerCounts(h.store)).toEqual({ receive: 0, trigger: 0, ticket: 0, decision: 0, outbox: 0, effect: 0 })
    h.close()
  })

  it('[UT02-NEG-07] an inbound carrying attachments (unsupported in R1) or no text is refused with zero side effects', async () => {
    const h = harness()
    for (const [name, override] of [
      ['images', { content: { text: '', images: [{ file: 'a.jpg' }] } }],
      ['files+text', { content: { text: '看这个文件', files: [{ name: 'a.pdf' }] } }],
      ['empty-text', { content: { text: '' } }],
      ['record', { content: { text: '', record: { file: 'a.amr' } } }],
    ] as const) {
      const receipt = await h.channel.handler(h.inbound(`evt-attach-${name}`, override), { session_id: h.session_id })
      expect(receipt.status).toBe('rejected')
    }
    // 附件/空正文一律在账本之前被拒：六张表都没有新行
    expect(ledgerCounts(h.store)).toEqual({ receive: 0, trigger: 0, ticket: 0, decision: 0, outbox: 0, effect: 0 })
    h.close()
  })

  it('[UT05-NEG-03] revoking the host grant stops an already-queued outbound receipt (no stale-admission send)', async () => {
    // 用真实的 qqSourceKind.channel.allowed（读当前 policy），而不是 `() => true` 的桩：入队后才撤权，
    // Outbox 派发时必须重新核授权，不得把已入队的回执发出去。
    let policy: { owner_ids: string[]; allowed_groups: string[] } = { owner_ids: ['10001'], allowed_groups: ['20001'] }
    const h = harness({ policy: () => policy })
    // 1) 入站按当时的授权被接收（可靠接收记录已提交）
    const accepted = await h.channel.handler(h.inbound('evt-revoke-queued'), { session_id: h.session_id })
    expect(accepted.status).toBe('accepted')
    // 2) 决策建立之前撤掉 owner 私聊授权（任务回执按 R1 §7.1 走 owner 私聊，不再回群）
    policy = { owner_ids: [], allowed_groups: ['20001'] }
    // 3) 之后才产生的确认回执在派发时必须被当前授权拦下（Brain 决策 + Dialogue 产出以显式请求代表）
    const decision = h.engine.decide('qq:v1:90000:group:20001:evt-revoke-queued', { kind: 'accept', title: 'Fix', scope: 'small', reason: 'requested' })
    for (const launch of h.launches.splice(0)) h.engine.assignmentStarted(launch[0], launch[1])
    h.engine.reply({ purpose: 'acknowledgement', ticketId: decision.ticketId!, triggerId: 'qq:v1:90000:group:20001:evt-revoke-queued', text: '收到' })
    const pending = h.store.receipts.waiting().at(-1)
    expect(pending).toBeDefined()
    await h.effects.idle('reply')
    expect(h.bridgeSends).toEqual([])
    // 终态是 dropped（拒发理由 channelIgnored），不是 sent、也不会再重试
    const settled = h.store.receipts.get(pending!.id)
    expect(settled?.status).toBe('dropped')
    expect(settled?.dropped?.reason).toBe('channelIgnored')
    h.close()
  })

  it('[UT02-NEG-06] revoking a grant takes effect on the very next event, without re-authenticating', async () => {
    const policy = { owner_ids: ['10001'], allowed_groups: ['20001'] }
    const h = harness({ policy })
    const allowed = await h.channel.handler(h.inbound('rev-1'), { session_id: h.session_id })
    expect(allowed.status).toBe('accepted')
    const before = ledgerCounts(h.store)
    // 撤掉群授权（同一个可变 policy 对象，通道每次事件重新读取）
    policy.allowed_groups.length = 0
    const revoked = await h.channel.handler(h.inbound('rev-2'), { session_id: h.session_id })
    expect(revoked).toMatchObject({ status: 'rejected', code: 'GROUP_NOT_ALLOWED' })
    // 拒绝不写任何新行：接收/触发器/票/决策/出站/效应计数保持撤权前的值
    expect(ledgerCounts(h.store)).toEqual(before)
    expect(h.store.channelReceive.get('qq:v1:90000:group:20001:rev-2')).toBeUndefined()
    // 私聊 owner 仍然可用（撤权只作用于被撤的受众）
    const privateStillAllowed = await h.channel.handler(h.inbound('rev-3', {
      channel: 'private', conversation_id: '10001', actor: { id: '10001', display_name: 'owner' },
      event_key: 'qq:v1:90000:private:10001:rev-3',
    }), { session_id: h.session_id })
    expect(privateStillAllowed.status).toBe('accepted')
    h.close()
  })
})

describe('UT03 idempotent receive on the original ledger', () => {
  it('[UT03-POS-01] a normal chat gets a reliable receive and zero tickets/assignments/dispatch', async () => {
    const h = harness()
    const receipt = await h.channel.handler(h.inbound('chat-1', { signals: { mentioned_bot: false, reply_to: null, injected: false, replayed: false } }), { session_id: h.session_id })
    expect(receipt.status).toBe('accepted')
    expect(h.store.channelReceive.get('qq:v1:90000:group:20001:chat-1')).toBeDefined()
    expect(h.store.triggers.get('qq:v1:90000:group:20001:chat-1')).toBeDefined()
    h.engine.evaluateDue()
    expect(h.store.tickets.list()).toHaveLength(0)
    expect(h.bridgeSends).toHaveLength(0)
    h.close()
  })

  it('[UT03-NEG-01] same key same digest returns the original receive reference', async () => {
    const h = harness()
    const first = await h.channel.handler(h.inbound('chat-2'), { session_id: h.session_id })
    const second = await h.channel.handler(h.inbound('chat-2'), { session_id: h.session_id })
    expect(first.status).toBe('accepted')
    expect(second).toMatchObject({ status: 'duplicate', receive_id: first.status === 'accepted' ? first.receive_id : '' })
    expect(h.store.tickets.list()).toHaveLength(0)
    h.close()
  })

  it('[UT03-NEG-02] same key different digest is an IDEMPOTENCY_CONFLICT and keeps the original payload', async () => {
    const h = harness()
    await h.channel.handler(h.inbound('chat-3'), { session_id: h.session_id })
    const tampered = await h.channel.handler(h.inbound('chat-3', { content: { text: '别的正文' } }), { session_id: h.session_id })
    expect(tampered).toMatchObject({ status: 'conflict', code: 'IDEMPOTENCY_CONFLICT' })
    const original = h.store.triggers.get('qq:v1:90000:group:20001:chat-3')
    expect(original?.text).toBe('请修复 README 里的拼写错误')
    h.close()
  })

  it('[UT03-POS-02] dedup and receive survive a full store restart', async () => {
    const key = 'qq:v1:90000:group:20001:chat-4'
    const h = harness()
    const first = await h.channel.handler(h.inbound('chat-4'), { session_id: h.session_id })
    expect(first.status).toBe('accepted')
    const originalRow = h.store.channelReceive.get(key)
    const originalTrigger = h.store.triggers.get(key)
    const originalCounts = ledgerCounts(h.store)
    h.close()
    // 重启后在同一 SQLite 上重建通道宿主并真实重放同键：必须 duplicate + 复用同一条接收记录与触发器
    const again = harness({}, h.dir)
    const replay = await again.channel.handler(again.inbound('chat-4'), { session_id: again.session_id })
    expect(replay).toMatchObject({ status: 'duplicate', receive_id: key })
    const replayRow = again.store.channelReceive.get(key)
    expect(replayRow?.payload_sha256).toBe(originalRow?.payload_sha256)
    expect(replayRow?.trigger_id).toBe(originalRow?.trigger_id)
    expect(again.store.triggers.get(key)?.at).toBe(originalTrigger?.at)
    expect(again.store.tickets.list()).toHaveLength(0)
    // 不新增接收/触发器/票/决策行（重放只做幂等去重）
    expect(ledgerCounts(again.store)).toEqual(originalCounts)
    again.close()
  })
})

describe('UT05 authorized tickets and owner fencing on the original ledger', () => {
  it('[UT05-POS-01] only an authorized Decision creates a ticket, with exactly one current assignment', async () => {
    const h = harness()
    const { decision } = await h.acceptTicket('task-1')
    expect(decision.ticketId).toBeDefined()
    const tickets = h.store.tickets.list()
    expect(tickets).toHaveLength(1)
    const ticket = tickets[0]!
    expect(ticket.assignments).toHaveLength(1)
    expect(ticket.assignments[0]!.state).toBe('running')
    // 确认回执由 Dialogue 角色生成后入原 Outbox；本测试以显式 acknowledgement 请求代表该角色产出。
    expect(h.engine.reply({ purpose: 'acknowledgement', ticketId: ticket.id, triggerId: 'qq:v1:90000:group:20001:task-1', text: '收到，我按当前权限处理' }))
      .toMatchObject({ status: 'pending' })
    await h.effects.idle('reply')
    // The acknowledgement goes to the owner's private conversation (R1 §7.1), never back to the group.
    expect(h.bridgeSends[0]).toMatchObject({ channel: 'private', conversation_id: '10001' })
    h.engine.report({ ticketId: ticket.id, assignmentId: ticket.assignments.at(-1)!.id, ownerEpoch: ticket.assignments.length }, { state: 'ready', summary: 'done' })
    await h.effects.idle('reply')
    expect(h.bridgeSends.length).toBeGreaterThanOrEqual(1)
    expect(h.bridgeSends[0]!.text).toContain('收到')
    h.close()
  })

  it('[UT05-NEG-01] the read-only fence rejects stale assignments, epochs and terminal tickets', async () => {
    const h = harness()
    const { decision } = await h.acceptTicket('task-2')
    const ticket = h.store.tickets.get(decision.ticketId!)!
    const current = ticket.assignments.at(-1)!
    const ref = { ticket_id: ticket.id, assignment_id: current.id, owner_epoch: ticket.assignments.length }
    expect(h.channel.report(ref, false)).toBe('accepted')
    expect(h.channel.report({ ...ref, assignment_id: 'asg-stale' }, false)).toBe('stale_owner')
    expect(h.channel.report({ ...ref, owner_epoch: ticket.assignments.length + 1 }, false)).toBe('stale_owner')
    expect(h.channel.report({ ticket_id: 'nope', assignment_id: 'a', owner_epoch: 1 }, false)).toBe('unknown_ref')
    engineEnd(h, ticket.id)
    expect(h.channel.report(ref, false)).toBe('terminal')
    h.close()
  })

  it('[UT05-NEG-02] a decided trigger cannot spawn a duplicate ticket on replay', async () => {
    const h = harness()
    const { decision } = await h.acceptTicket('task-3')
    await h.channel.handler(h.inbound('task-3'), { session_id: h.session_id })
    expect(h.store.tickets.list().filter(ticket => ticket.decisionId === decision.id)).toHaveLength(1)
    expect(h.store.tickets.list()).toHaveLength(1)
    h.close()
  })
})

describe('UT06 original Outbox durable attempts (simulated bridge)', () => {
  it('[UT06-NEG-01] an unknown bridge result freezes the attempt and never re-sends', async () => {
    // 承载消息 = accept 的确认回执（决策事务内入原 Outbox 的真实出站消息）。
    const h = harness()
    h.bridgeMode.mode = 'unknown'
    const { decision } = await h.acceptTicket('task-4')
    h.engine.reply({ purpose: 'acknowledgement', ticketId: decision.ticketId!, triggerId: 'qq:v1:90000:group:20001:task-4', text: '收到' })
    await h.effects.idle('reply')
    expect(h.bridgeSends).toHaveLength(1)
    const messageId = h.bridgeSends[0]!.client_msg_id
    // 回执 id 是 Engine 的 key('ack', trigger) 摘要：稳定、可重放，但不是可读串
    expect(messageId).toMatch(/^[0-9a-f]{32}$/)
    expect(h.store.deliveries.get(messageId)).toMatchObject({ state: 'unknown', attempts: 1, may_have_submitted: true })
    // 冻结：即使时间推进、普通 retry 再到点、再加一次报告，这条消息也不会再发
    h.advance(600_000)
    const done = h.store.tickets.get(decision.ticketId!)!
    h.engine.report({ ticketId: done.id, assignmentId: done.assignments.at(-1)!.id, ownerEpoch: done.assignments.length }, { state: 'ready', summary: 'done' })
    await h.effects.idle('reply')
    expect(h.bridgeSends).toHaveLength(1)
    expect(h.store.deliveries.get(messageId)).toMatchObject({ state: 'unknown' })
    h.close()
  })

  it('[UT06-POS-01] a provably-not-submitted refusal retries within the bounded policy and then settles', async () => {
    const h = harness()
    h.bridgeMode.mode = 'presubmit-refused'
    const accepted5 = await h.acceptTicket('task-5')
    h.engine.reply({ purpose: 'acknowledgement', ticketId: accepted5.decision.ticketId!, triggerId: 'qq:v1:90000:group:20001:task-5', text: '收到' })
    // 第一次派发：桥证明未提交 → failed（不是 unknown），由原 effect 的有界退避重试
    await h.effects.idle('reply')
    expect(h.bridgeSends).toHaveLength(1)
    const messageId = h.bridgeSends[0]!.client_msg_id
    expect(h.store.deliveries.get(messageId)).toMatchObject({ state: 'failed', attempts: 1, may_have_submitted: false })
    // 退避到点后重发一次：这次成功，账本落 sent，回执也落 sent
    h.bridgeMode.mode = 'ok'
    h.advance(6_000)
    await h.effects.idle('reply')
    expect(h.bridgeSends).toHaveLength(2)
    expect(h.store.deliveries.get(messageId)).toMatchObject({ state: 'sent', attempts: 2, may_have_submitted: true })
    // §7.3：成功发送时 attempt 上还要有渠道确认层级与渠道消息 id（`MOCK-n`），而不是只有一个 `sent` 字样
    expect(h.store.deliveries.get(messageId)?.channel_confirmation).toMatchObject({ level: 'transport-echo', channel_message_id: expect.stringMatching(/^MOCK-\d+$/) })
    expect(h.store.receipts.get(messageId)?.status).toBe('sent')
    h.close()
  })

  it('[UT06-NEG-02] crash recovery converges residual sending attempts to unknown', async () => {
    const h = harness()
    h.bridgeMode.mode = 'unknown'
    const accepted6 = await h.acceptTicket('task-6')
    h.engine.reply({ purpose: 'acknowledgement', ticketId: accepted6.decision.ticketId!, triggerId: 'qq:v1:90000:group:20001:task-6', text: '收到' })
    await h.effects.idle('reply')
    const messageId = h.bridgeSends[0]!.client_msg_id
    // 模拟崩溃残留：派发已提交 attempt，结算前进程死掉 —— 账本停在 sending
    h.store.atomic(() => h.store.deliveries.begin(messageId))
    expect(h.store.deliveries.get(messageId)?.state).toBe('sending')
    const attempts = h.store.deliveries.get(messageId)!.attempts
    h.close()
    const reopened = new Store(h.storePath, () => {})
    const effects2 = new Effects(reopened, { claim: () => ({ set() {}, release() {}, get: () => undefined }) })
    void effects2
    // 重启收敛：残留 sending 一律按保守 unknown 挂起，且不因此多发一次
    const outbox2 = new Outbox({ store: reopened, effects: effects2, sources: sourcesStub(async () => 'sent', () => true), commands: {} as Commands, paused: () => false })
    void outbox2
    expect(reopened.deliveries.get(messageId)).toMatchObject({ state: 'unknown', may_have_submitted: true, attempts })
    expect(reopened.receipts.get(messageId)?.status).toBe('pending')
    reopened.close()
  })

  it('[UT06-NEG-03] a non-retryable pre-submit refusal settles failed directly and burns no retry', async () => {
    const h = harness()
    h.bridgeMode.mode = 'presubmit-permanent'
    const accepted = await h.acceptTicket('task-7')
    h.engine.reply({ purpose: 'acknowledgement', ticketId: accepted.decision.ticketId!, triggerId: 'qq:v1:90000:group:20001:task-7', text: '收到' })
    await h.effects.idle('reply')
    expect(h.bridgeSends).toHaveLength(1)
    const messageId = h.bridgeSends[0]!.client_msg_id
    expect(h.store.deliveries.get(messageId)).toMatchObject({ state: 'failed', attempts: 1, may_have_submitted: false })
    expect(h.store.deliveries.get(messageId)?.attempts_detail?.at(-1)?.outcome).toBe('not_submitted')
    // The terminal refusal does not schedule a retry even after the retry window passes.
    h.advance(600_000)
    await h.effects.idle('reply')
    expect(h.bridgeSends).toHaveLength(1)
    expect(h.store.deliveries.get(messageId)?.attempts).toBe(1)
    h.close()
  })

  it('[UT06-NEG-04] the QQ SourceKind carries retryable and code from the bridge refusal', async () => {
    const kind = qqSourceKind({
      sendViaBridge: async () => ({ status: 'failed' as const, provably_not_submitted: true, retryable: false,
        code: 'TARGET_NOT_ALLOWED', reason: 'target not allowed' }),
      policy: () => ({ owner_ids: ['10001'], allowed_groups: ['20001'] }),
    })
    const message: OutboundMessage = {
      id: 'bridge-refusal-1', text: 'hi', kind: 'reply',
      channel: { source: 'qq', thread: '10001', address: { kind: 'private', conversation_id: '10001' } },
    }
    await expect(kind.channel.send({ commands: {} as Commands }, message))
      .rejects.toMatchObject({ retryable: false, code: 'TARGET_NOT_ALLOWED' })
  })
})

/** 结束一张 ticket（executor 侧终态），走原 Engine 路径。 */
function engineEnd(h: ReturnType<typeof harness>, ticketId: string): void {
  const ticket = h.store.tickets.get(ticketId)!
  h.engine.report({ ticketId, assignmentId: ticket.assignments.at(-1)!.id, ownerEpoch: ticket.assignments.length }, { state: 'ready', summary: 'final' })
}
