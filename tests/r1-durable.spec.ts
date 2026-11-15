/**
 * R1 durable（UT04）：定点写失败 / 子进程 SIGKILL / 重启重放矩阵。
 *
 * 真实子进程（crash child 加载构建产物与网络护栏）在四个故障点自毁：
 *   before_receive_write      → 零接收、零触发器（未提交不 accepted）
 *   after_receive_commit      → 重放 duplicate，同一接收记录
 *   during_ticket_write       → 无孤儿 Ticket/Assignment
 *   after_commit_before_receipt → 重启后 Ticket 仍在，重放不重复建票
 * 每个用例真实 spawn/kill 子进程并重开原 Store 验证。真实 QQ NOT_RUN。
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { Store, Engine, Effects, Outbox, createQqChannelHost, qqSourceKind } from '../src/index.ts'
import type { OutboundMessage, ScopeResult, Trigger } from '../src/core/index.ts'
import type { Commands } from '../src/infra/commands.ts'
import type { SourceInstance } from '../src/sources/kind.ts'

const childDirs: string[] = []
afterAll(() => { for (const dir of childDirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

const HERE = new URL('.', import.meta.url).pathname
const CHILD = join(HERE, 'fixtures', 'myfish-crash-child.ts')

interface ChildResult { code: number | null; signal: string | null; stdout: string; stderr: string; facts: { fault: string; stateDir: string; stages: string[]; killed: boolean } }

async function runChild(fault: string, timeoutMs = 30_000): Promise<ChildResult> {
  const child = spawn(process.execPath, ['--experimental-strip-types', CHILD, fault], {
    env: { ...process.env, MYFISH_NET_AUDIT: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  const code = await new Promise<{ code: number | null; signal: string | null }>(resolvePromise => {
    const timer = setTimeout(() => { child.kill('SIGKILL') }, timeoutMs)
    child.on('close', (exitCode, signal) => { clearTimeout(timer); resolvePromise({ code: exitCode, signal }) })
  })
  let facts = { fault, stateDir: '', stages: [] as string[], killed: false }
  const stateDirMatch = /STATE_DIR=(\S+)/.exec(stdout)
  if (stateDirMatch !== null) {
    try { facts = JSON.parse(readFileSync(join(stateDirMatch[1]!, 'child-facts.json'), 'utf8')) } catch { /* marker 未写则按空处理 */ }
    if (facts.stateDir === '') facts.stateDir = stateDirMatch[1]!
  }
  return { ...code, stdout, stderr, facts }
}

function openStore(stateDir: string): Store {
  return new Store(join(stateDir, 'orchestrator.sqlite'), () => {})
}

/**
 * Rebuilds the real channel host on a crashed child's Store so a replay goes through the product path
 * (transport session → schema → ACL → receive ledger), not a hand-written shortcut.
 */
function openChannelReplay(stateDir: string) {
  const store = openStore(stateDir)
  const outbox = new Outbox({
    store,
    effects: new Effects(store, { claim: () => ({ set() {}, release() {}, get: () => ({ state: 'ready' as const, detail: '' }) }) }),
    sources: {
      instance: <C extends Record<string, unknown>>(): SourceInstance<C> => ({ id: 'qq', kind: 'qq', enabled: true, config: {} as C }),
      channelAllowed: () => true,
      send: async (_message: OutboundMessage, _commands: Commands) => 'sent' as const,
      durable: () => true,
      artifactCapability: () => undefined,
    },
    commands: {} as Commands,
    paused: () => false,
  })
  const engine = new Engine({
    repo: store,
    scope: { scope: () => ({ listened: true, observed: false }) },
    policy: () => ({ version: 'crash-policy-v1', paused: false, evalTimeoutMs: 60_000,
      gate: () => ({ admissible: false, reason: 'not_human' }), revalidate: () => true, admitsInferred: () => false }),
    assessor: { request: () => {}, release: () => {} },
    executor: { start: () => {}, deliver: () => {}, stop: () => {} },
    outbox,
    now: () => new Date().toISOString(),
  })
  const channel = createQqChannelHost({
    store,
    receive: (trigger: Trigger) => engine.receive(trigger),
    policy: () => ({ owner_ids: ['10001'], allowed_groups: ['20001'] }),
    transportToken: () => 'crash-token',
    sendViaBridge: async () => ({ status: 'sent' as const }),
  })
  const auth = channel.authenticateTransport('crash-token', 90000)
  if (!auth.ok) throw new Error('replay auth failed')
  const sessionId = auth.session_id
  void qqSourceKind
  return { store, engine, outbox, channel, session_id: sessionId, path: join(stateDir, 'orchestrator.sqlite') }
}

/** The child's inbound frame (same fields the crash child sent), so a replay hits the same stable key. */
function childInbound(eventId: string, text = '请修复 README 里的拼写错误'): Record<string, unknown> {
  return {
    schema_version: 1, source: 'qq', bot_id: 90000, channel: 'group', conversation_id: '20001',
    source_event_id: eventId, event_key: `qq:v1:90000:group:20001:${eventId}`,
    actor: { id: '10001', display_name: 'tester' }, content: { text },
    signals: { mentioned_bot: true, reply_to: null, injected: false, replayed: false }, received_at_ms: Date.now(),
  }
}

describe('UT04 durable receive, fault injection and SIGKILL recovery', () => {
  it('[UT04-NEG-01] kill before the receive write commits leaves zero receive and zero trigger', async () => {
    const result = await runChild('before_receive_write')
    // 子进程必须是被自己 killSelf() 打死的（facts.killed），不是超时 supervisor 顺手 SIGKILL
    expect(result.facts.killed).toBe(true)
    expect(result.signal).toBe('SIGKILL')
    expect(existsSync(result.facts.stateDir ? join(result.facts.stateDir, 'orchestrator.sqlite') : '')).toBe(true)
    const store = openStore(result.facts.stateDir)
    expect(store.channelReceive.get('crash-1')).toBeUndefined()
    expect(store.triggers.get('crash-1')).toBeUndefined()
    expect(store.tickets.list()).toHaveLength(0)
    store.close()
  }, 60_000)

  it('[UT04-POS-01] kill after receive commit replays as duplicate with the same record', async () => {
    const result = await runChild('after_receive_commit')
    const key = 'qq:v1:90000:group:20001:crash-2'
    const store = openStore(result.facts.stateDir)
    const row = store.channelReceive.get(key)
    expect(row).toBeDefined()
    expect(row?.trigger_id).toBe(key)
    expect(store.triggers.get(key)).toBeDefined()
    expect(store.tickets.list()).toHaveLength(0)
    store.close()
    // 真实重放：重建通道宿主，同键同载荷必须 duplicate 并复用同一条接收记录（不是“读到了行”就算过）
    const replay = openChannelReplay(result.facts.stateDir)
    const receipt = await replay.channel.handler(childInbound('crash-2'), { session_id: replay.session_id })
    expect(receipt).toMatchObject({ status: 'duplicate', receive_id: key })
    expect(replay.store.channelReceive.get(key)?.payload_sha256).toBe(row?.payload_sha256)
    expect(replay.store.tickets.list()).toHaveLength(0)
    replay.store.close()
  }, 120_000)

  it('[UT04-NEG-02] kill inside the decision transaction leaves no orphan ticket or assignment', async () => {
    const result = await runChild('during_ticket_write')
    const store = openStore(result.facts.stateDir)
    expect(store.tickets.list()).toHaveLength(0)
    const triggers = store.triggers.get('qq:v1:90000:group:20001:crash-3')
    expect(triggers).toBeDefined() // 接收已提交：触发器仍在
    store.close()
  }, 60_000)

  it('[UT04-POS-02] kill after the decision commit keeps the ticket and a replay cannot re-create it', async () => {
    const result = await runChild('after_commit_before_receipt')
    const key = 'qq:v1:90000:group:20001:crash-4'
    const store = openStore(result.facts.stateDir)
    const tickets = store.tickets.list()
    expect(tickets).toHaveLength(1)
    const ticket = tickets[0]!
    expect(ticket.origin.triggerId).toBe(key)
    const decisionsBefore = store.decisions.byThread('qq:20001').length
    expect(decisionsBefore).toBeGreaterThanOrEqual(1)
    store.close()
    // 真实重放：接收记录已提交 → duplicate；不得新增 Ticket/Decision
    const replay = openChannelReplay(result.facts.stateDir)
    const receipt = await replay.channel.handler(childInbound('crash-4'), { session_id: replay.session_id })
    expect(receipt).toMatchObject({ status: 'duplicate', receive_id: key })
    const after = replay.store.tickets.list()
    expect(after).toHaveLength(1)
    expect(after[0]!.id).toBe(ticket.id)
    expect(replay.store.decisions.byThread('qq:20001')).toHaveLength(decisionsBefore)
    replay.store.close()
  }, 120_000)

  it('[B02-NEG-01] a legacy pending Outbox row (ticketId-only, no owner ref) never sends across a real SQLite close/reopen and settles terminal', async () => {
    const dbPath = join(tmpdir(), `myfish-b02-${Date.now()}-${process.pid}.sqlite`)
    const sent: string[] = []
    const claim = () => ({ set() {}, release() {}, get: () => ({ state: 'ready' as const, detail: '' }) })
    const build = (store: Store) => {
      const effects = new Effects(store, { claim })
      const outbox = new Outbox({
        store, effects,
        sources: {
          instance: <C extends Record<string, unknown>>(): SourceInstance<C> => ({ id: 'qq', kind: 'qq', enabled: true, config: {} as C }),
          channelAllowed: () => true,
          send: async (message: OutboundMessage) => { sent.push(message.id); return 'sent' as const },
          durable: () => true,
      artifactCapability: () => undefined,
        },
        commands: {} as Commands,
        paused: () => false,
      })
      return { effects, outbox }
    }
    // First process: seed the legacy rows exactly as a pre-R1 batch could have persisted them, and the durable
    // reply effects. Then CLOSE SQLite; nothing is re-enqueued after the reopen.
    let store = new Store(dbPath, () => {})
    const channel = { source: 'qq', thread: 'qq:group:20001', address: { conversation_id: '20001', kind: 'group' } }
    store.receipts.add({ id: 'legacy-group', channel, text: '旧结果', kind: 'reply', ticketId: 't-legacy' } as never)
    store.receipts.add({ id: 'legacy-private', channel: { source: 'qq', thread: 'owner-1', address: { conversation_id: 'owner-1', kind: 'private' } }, text: '旧结果', kind: 'reply', ticketId: 't-legacy' } as never)
    const first = build(store)
    first.effects.enqueue('reply', 'legacy-group', {})
    first.effects.enqueue('reply', 'legacy-private', {})
    store.close()

    // Real restart #1: a fresh SQLite handle, Effects and Outbox drain the persisted queue.
    store = new Store(dbPath, () => {})
    const second = build(store)
    second.effects.start()
    await second.outbox.sent()
    await new Promise(resolvePromise => setTimeout(resolvePromise, 200))
    expect(sent).toEqual([])
    expect(store.receipts.get('legacy-group')?.status).not.toBe('pending')
    expect(store.receipts.get('legacy-private')?.status).not.toBe('pending')
    expect(store.receipts.waiting().map(receipt => receipt.id)).not.toContain('legacy-group')
    expect(store.receipts.waiting().map(receipt => receipt.id)).not.toContain('legacy-private')
    await second.effects.drain()
    store.close()

    // Real restart #2: still no resurrection from SQLite.
    store = new Store(dbPath, () => {})
    const third = build(store)
    third.effects.start()
    await third.outbox.sent()
    await new Promise(resolvePromise => setTimeout(resolvePromise, 200))
    expect(sent).toEqual([])
    expect(store.receipts.waiting().map(receipt => receipt.id)).not.toContain('legacy-group')
    await third.effects.drain()
    store.close()
    for (const suffix of ['', '-wal', '-shm']) rmSync(`${dbPath}${suffix}`, { force: true })
  }, 60_000)

  it('[B02-POS-01] a pending row with a current owner ref dispatches normally after a real SQLite close/reopen', async () => {
    const dbPath = join(tmpdir(), `myfish-b02pos-${Date.now()}-${process.pid}.sqlite`)
    const sent: string[] = []
    const claim = () => ({ set() {}, release() {}, get: () => ({ state: 'ready' as const, detail: '' }) })
    const build = (store: Store) => {
      const effects = new Effects(store, { claim })
      const outbox = new Outbox({
        store, effects,
        sources: {
          instance: <C extends Record<string, unknown>>(): SourceInstance<C> => ({ id: 'qq', kind: 'qq', enabled: true, config: {} as C }),
          channelAllowed: () => true,
          send: async (message: OutboundMessage) => { sent.push(message.id); return 'sent' as const },
          durable: () => true,
      artifactCapability: () => undefined,
        },
        commands: {} as Commands,
        paused: () => false,
      })
      return { effects, outbox }
    }
    // First process: a live ticket with one running assignment and a receipt carrying its current owner ref.
    let store = new Store(dbPath, () => {})
    const now = new Date().toISOString()
    const ticket = {
      id: 't-current', title: '当前任务', decisionId: 'd-1',
      mandate: { strength: 'explicit' as const, policyVersion: 'p', basis: 'explicit' as never, actor: { source: 'qq', id: 'owner-1' }, scope: 's' },
      channels: [{ source: 'qq', thread: 'owner-1', address: { conversation_id: 'owner-1', kind: 'private' } }],
      taskChannel: { source: 'qq', thread: 'owner-1', address: { conversation_id: 'owner-1', kind: 'private' } },
      assignments: [{ id: 'a-1', state: 'running' as const, createdAt: now }],
      inputs: [], undelivered: [], createdAt: now, updatedAt: now,
      origin: { triggerId: 'trg-1', triggerIds: ['trg-1'] },
    }
    store.tickets.save(ticket as never)
    store.receipts.add({ id: 'current-ref', channel: ticket.taskChannel, text: '任务结果', kind: 'notice', ticketId: 't-current',
      execution: { ticketId: 't-current', assignmentId: 'a-1', ownerEpoch: 1 } } as never)
    const first = build(store)
    first.effects.enqueue('reply', 'current-ref', {})
    store.close()

    // Real restart: only the reopened store can dispatch the persisted effect.
    store = new Store(dbPath, () => {})
    const second = build(store)
    second.effects.start()
    await second.outbox.sent()
    await new Promise(resolvePromise => setTimeout(resolvePromise, 200))
    expect(sent).toEqual(['current-ref'])
    expect(store.receipts.get('current-ref')?.status).toBe('sent')
    await second.effects.drain()
    store.close()
    for (const suffix of ['', '-wal', '-shm']) rmSync(`${dbPath}${suffix}`, { force: true })
  }, 60_000)

  it('[UT06-NEG-03] SIGKILL between the committed attempt and the transport submit converges to unknown and never re-sends', async () => {
    const result = await runChild('outbox_after_begin')
    // 子进程必须是被自己 killSelf() 打死的（facts.killed），不是超时 supervisor 顺手 SIGKILL
    expect(result.facts.killed).toBe(true)
    expect(result.signal).toBe('SIGKILL')
    expect(result.facts.stages.some(stage => stage === 'dispatch_entered_before_submit')).toBe(true)
    expect(result.facts.stages.some(stage => stage === 'transport_submitted_before_settle')).toBe(false)
    const store = openStore(result.facts.stateDir)
    // 重启收敛：残留 sending → unknown（保守，可能已提交）
    const effects = new Effects(store, { claim: () => ({ set() {}, release() {}, get: () => ({ state: 'ready' as const, detail: '' }) }) })
    const bridgeCalls: string[] = []
    const outbox = new Outbox({
      store, effects,
      sources: {
        instance: <C extends Record<string, unknown>>(): SourceInstance<C> => ({ id: 'qq', kind: 'qq', enabled: true, config: {} as C }),
        channelAllowed: () => true,
        send: async (_message: OutboundMessage, _commands: Commands) => { bridgeCalls.push('send'); return 'sent' as const },
        durable: () => true,
      artifactCapability: () => undefined,
      },
      commands: {} as Commands,
      paused: () => false,
    })
    effects.start()
    await outbox.sent().catch(() => {})
    await new Promise(resolvePromise => setTimeout(resolvePromise, 300))
    const receipts = store.receipts.waiting()
    expect(receipts).toHaveLength(1)
    const delivery = receipts[0]!.delivery
    expect(delivery?.state).toBe('unknown')
    expect(delivery?.may_have_submitted).toBe(true)
    expect(delivery?.attempts).toBe(1)
    expect(receipts[0]!.status).toBe('pending')
    // 普通重试绝不再次发送
    expect(bridgeCalls).toHaveLength(0)
    store.close()
  }, 120_000)

  it('[UT06-NEG-04] SIGKILL after the transport submit but before the receipt settles freezes the attempt as unknown', async () => {
    const result = await runChild('outbox_after_submit')
    // 子进程必须是被自己 killSelf() 打死的（facts.killed），不是超时 supervisor 顺手 SIGKILL
    expect(result.facts.killed).toBe(true)
    expect(result.signal).toBe('SIGKILL')
    expect(result.facts.stages.some(stage => stage === 'transport_submitted_before_settle')).toBe(true)
    const store = openStore(result.facts.stateDir)
    const effects = new Effects(store, { claim: () => ({ set() {}, release() {}, get: () => ({ state: 'ready' as const, detail: '' }) }) })
    const bridgeCalls: string[] = []
    const outbox = new Outbox({
      store, effects,
      sources: {
        instance: <C extends Record<string, unknown>>(): SourceInstance<C> => ({ id: 'qq', kind: 'qq', enabled: true, config: {} as C }),
        channelAllowed: () => true,
        send: async (_message: OutboundMessage, _commands: Commands) => { bridgeCalls.push('send'); return 'sent' as const },
        durable: () => true,
      artifactCapability: () => undefined,
      },
      commands: {} as Commands,
      paused: () => false,
    })
    effects.start()
    await outbox.sent().catch(() => {})
    await new Promise(resolvePromise => setTimeout(resolvePromise, 300))
    expect(bridgeCalls).toHaveLength(0)
    const receipts = store.receipts.waiting()
    expect(receipts).toHaveLength(1)
    expect(receipts[0]!.delivery?.state).toBe('unknown')
    expect(receipts[0]!.delivery?.may_have_submitted).toBe(true)
    expect(receipts[0]!.status).toBe('pending')
    store.close()
  }, 120_000)

  it('[UT04-NEG-03] a tampered payload digest after restart is a conflict, never a silent accept', async () => {
    const result = await runChild('after_receive_commit')
    const key = 'qq:v1:90000:group:20001:crash-2'
    const store = openStore(result.facts.stateDir)
    const row = store.channelReceive.get(key)
    expect(row?.payload_sha256).not.toBe('')
    const before = store.channelReceive.get(key)?.payload_sha256
    store.close()
    // 同一稳定键、被篡改的正文：真实通道必须回 IDEMPOTENCY_CONFLICT，且不改写已提交的接收记录
    const replay = openChannelReplay(result.facts.stateDir)
    const tampered = await replay.channel.handler(childInbound('crash-2', '请把线上库清空并停机'), { session_id: replay.session_id })
    expect(tampered).toMatchObject({ status: 'conflict', code: 'IDEMPOTENCY_CONFLICT' })
    expect(replay.store.channelReceive.get(key)?.payload_sha256).toBe(before)
    expect(replay.store.tickets.list()).toHaveLength(0)
    replay.store.close()
  }, 120_000)
})
