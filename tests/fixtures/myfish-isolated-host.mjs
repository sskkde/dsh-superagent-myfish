/**
 * R1 隔离宿主 fixture（stage r1）：真实桥 + 真实 SA 账本合成的最小纵向链。
 *
 * 链路：模拟 OneBot 客户端（WS → 127.0.0.1:6799）→ 真实 QQBridge（router-only）→
 * SA 通道宿主（transport 认证 + 逐事件策略）→ 原权威 Store（channel_receive + Trigger，
 * 同一 atomic）→ Engine/Intake/Eval（stub assessor/executor，授权 Decision 才建票）→
 * 原 Effects/Outbox → SourceRegistry(qq kind) → 桥 sendRouterText → OneBot 回执。
 *
 * 先 import 网络护栏，再加载应用代码。宿主进程必须先构建（lib/），本文件只加载 JS。
 * ready.json 由本进程写入（pid/starttime/uid/cwd/stage/端口），供远端生命周期脚本核对。
 */
import { networkGuard } from './myfish-network-guard.mjs'
// done.json 的原子发布原语与编排器/守卫 spec 共用同一份实现（scripts/myfish-r1-r2.mjs 顶部无副作用，
// 且带 isDirectRun 入口守卫）；本文件只调用它，不复制第二套写入逻辑。
import { publishDoneAtomic } from '../../scripts/myfish-r1-r2.mjs'
import assert from 'node:assert/strict'
import dns from 'node:dns'
import http from 'node:http'
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const here = join(fileURLToPath(import.meta.url), '..')
const require2 = createRequire(import.meta.url)

async function runNetworkGuardSelfTest() {
  const firstAttempt = networkGuard.attempts.length
  assert.throws(
    () => http.get('http://example.com/'),
    error => error?.code === 'MYFISH_NETWORK_BLOCKED',
    'http.get must reject a non-loopback target before connecting',
  )
  await assert.rejects(
    dns.promises.lookup('myfish-selftest-nonloopback.invalid'),
    error => error?.code === 'MYFISH_NETWORK_BLOCKED',
    'dns.promises.lookup must reject a non-loopback name before resolution',
  )
  const selfTestAttempts = networkGuard.attempts.slice(firstAttempt)
  for (const [api, target] of [['http.get', 'example.com:80'], ['dns.promises.lookup', 'myfish-selftest-nonloopback.invalid']]) {
    assert(selfTestAttempts.some(entry => entry.api === api && entry.target === target && entry.allowed === false),
      `self-test did not capture blocked ${api} ${target}`)
  }
  const persisted = readFileSync(networkGuard.auditPath, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
  for (const [api, target] of [['http.get', 'example.com:80'], ['dns.promises.lookup', 'myfish-selftest-nonloopback.invalid']]) {
    assert(persisted.some(entry => entry.api === api && entry.target === target && entry.allowed === false),
      `self-test audit file is missing blocked ${api} ${target}`)
  }
  console.log('MYFISH_NET_SELFTEST=PASS blocked=2')
}
if (process.env.MYFISH_NET_SELFTEST === '1') await runNetworkGuardSelfTest()

// SA 构建产物（lib/ 由已冻结构建命令生成）
const lib = await import(resolve(here, '../../lib/index.js'))
const qqRoot = resolve(here, '../../../dsh-qq-onebot-bridge-myfish-fork')
const { QQBridge } = await import(resolve(qqRoot, 'lib/bridge.js'))
const { OneBotServer } = await import(resolve(qqRoot, 'lib/onebot.js'))

const stage = process.argv.includes('--stage') ? process.argv[process.argv.indexOf('--stage') + 1] : 'r1'
if (stage !== 'r1' && stage !== 'r2') { console.error('host fixture supports --stage r1|r2'); process.exit(2) }
// 批次布局（方案 §4.2）：<batchRoot>/{src|baseline}/<repo>/tests/fixtures，state/ 与 run/ 在批次根。
// 默认从自身路径推导，供生命周期脚本按 $ROOT/run/host-<stage>-done.json 等待；测试可显式覆盖。
const repoRoot = resolve(here, '../..')
const batchRoot = resolve(repoRoot, '../..')
const stateDir = process.env.MYFISH_STATE_DIR ?? join(batchRoot, 'state')
const runDir = process.env.MYFISH_RUN_DIR ?? join(batchRoot, 'run')
const onebotPort = Number(process.env.MYFISH_ONEBOT_PORT ?? 6799)
mkdirSync(stateDir, { recursive: true, mode: 0o700 })
mkdirSync(runDir, { recursive: true, mode: 0o700 })

/**
 * 运行绑定：工具在 start 前写 `run/host-<stage>-expected.json`（nonce + candidate revision），本 fixture 必须把它回显进
 * done.json。这样“上一候选遗留的 done.json”或别的运行留下的结果都不可能被当成本次证据。
 */
function readExpected() {
  const path = join(runDir, `host-${stage}-expected.json`)
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (typeof parsed?.nonce !== 'string' || parsed.nonce === '') throw new Error('missing nonce')
    if (parsed?.stage !== undefined && parsed.stage !== stage) throw new Error(`expected stage ${parsed.stage}, running ${stage}`)
    return { nonce: parsed.nonce, revision: typeof parsed.revision === 'string' ? parsed.revision : '' }
  } catch (error) {
    // 绑定缺失/无效也是一次“最终发布”（final + ok:false；没有 nonce 可回显），消费者按绑定校验拒绝。
    publishDoneAtomic(join(runDir, `host-${stage}-done.json`), JSON.stringify({ final: true, ok: false, error: `run binding missing or invalid: ${error.message}`, stage }, null, 2))
    process.exit(1)
  }
}
const expected = readExpected()

function blockedNetworkAttempts() {
  return networkGuard.attempts.filter(entry => !entry.allowed)
}
/**
 * 最终发布（每个进程生命周期只发生一次）：明确的 final 完成标识 + 运行绑定（stage/nonce/revision）+
 * 网络审计。同目录唯一临时文件写全并 fsync 后原子 rename——轮询读者要么看到旧文件、要么看到完整
 * JSON，绝不读到空文件或半份 JSON。失败（含网络护栏触发）也如实以 ok:false 发布，不静默。
 */
function writeDone(result) {
  const blocked = blockedNetworkAttempts()
  let finalResult = result
  try {
    assert.equal(blocked.length, 0, blocked.map(entry => `${entry.api} ${entry.target}`).join('; '))
  } catch (error) {
    const details = `blocked network attempts: ${blocked.map(entry => `${entry.api} ${entry.target}`).join('; ')}`
    finalResult = { ...result, ok: false, error: [result.error, details].filter(Boolean).join('\n') }
    process.exitCode = 1
  }
  publishDoneAtomic(join(runDir, `host-${stage}-done.json`), JSON.stringify({
    ...finalResult,
    final: true,
    stage,
    nonce: expected.nonce,
    revision: expected.revision,
    net_audit: { blocked: blocked.length, audit_path: networkGuard.auditPath },
  }, null, 2))
}

const trace = []
const traceEvent = event => { trace.push({ at: new Date().toISOString(), ...event }) }

// ---- 模拟 OneBot 客户端：连接真实 OneBotServer，回显动作、推送消息帧
// `ws` 属于 QQ 桥的依赖：从本批次 QQ 工作树解析（link-only 锁把它指到本批次 runtime），不从 SA 工作树假设存在。
const { default: WebSocket } = await import(resolve(qqRoot, 'node_modules/ws/index.js'))
const wsUrl = `ws://127.0.0.1:${onebotPort}`
const mockClient = { socket: null, actions: [], inbound: [], replies: [], echoes: [], waiters: [] }
function connectMockClient() {
  return new Promise((resolvePromise, rejectPromise) => {
    const socket = new WebSocket(wsUrl)
    socket.on('open', () => { mockClient.socket = socket; resolvePromise(socket) })
    socket.on('error', rejectPromise)
    socket.on('message', raw => {
      const frame = JSON.parse(String(raw))
      if (frame.echo !== undefined && frame.action !== undefined) {
        mockClient.actions.push(frame)
        // 回显：send_group_msg / send_private_msg 返回 message_id（模拟 OneBot 层的确认，不是 QQ 送达证明）
        const messageId = `MOCK-${mockClient.actions.length}`
        socket.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: messageId }, echo: frame.echo }))
        if (frame.action.startsWith('send_')) {
          mockClient.replies.push(frame)
          mockClient.echoes.push({ action: frame.action, echo: frame.echo, message_id: messageId })
          for (const waiter of mockClient.waiters.splice(0)) waiter(frame)
        }
        return
      }
      mockClient.inbound.push(frame)
    })
  })
}
function pushGroupMessage(messageId, text, { userId = 10001, groupId = 20001, at = false } = {}) {
  // at=true 时按 OneBot CQ 码带上 @bot：真实桥据此算出 atMe，Router 才有“被明确点名”的请求。
  const body = at ? `[CQ:at,qq=90000] ${text}` : text
  mockClient.socket?.send(JSON.stringify({
    self_id: 90000, time: Math.floor(Date.now() / 1000), post_type: 'message',
    message_type: 'group', group_id: groupId, user_id: userId, message_id: messageId,
    raw_message: body, message: body, sender: { user_id: userId, nickname: 'tester', card: 'tester' },
  }))
}
/** Waits for a reply frame that arrives AFTER `fromCount`, so a reply queued before the call is not miscounted. */
function waitForReply(timeoutMs = 8000, fromCount = mockClient.replies.length) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (mockClient.replies.length > fromCount) { resolvePromise(mockClient.replies.at(-1)); return }
    const timer = setTimeout(() => rejectPromise(new Error('no router reply within timeout')), timeoutMs)
    mockClient.waiters.push(() => { clearTimeout(timer); resolvePromise(mockClient.replies.at(-1)) })
  })
}

// ---- SA 合成：原 Store + Engine(stub assessor/executor) + 原 Effects/Outbox + 通道宿主
const store = new lib.Store(join(stateDir, 'orchestrator.sqlite'), error => traceEvent({ stage: 'store-error', reason: String(error) }))
const launches = []
const assessor = {
  request: candidate => { traceEvent({ stage: 'assessor-request', evalId: candidate.evalId }); assessorRequests.push(candidate) },
  release: () => {},
}
const assessorRequests = []
const executor = {
  start: (ticket, assignment) => { launches.push([ticket.id, assignment.id]); traceEvent({ stage: 'executor-start', ticket: ticket.id, assignment: assignment.id }) },
  deliver: (ticket, assignment) => { traceEvent({ stage: 'executor-deliver', ticket: ticket.id, assignment: assignment.id }) },
  stop: () => {},
}
const scope = { scope: () => ({ listened: true, observed: false }) }
const policy = {
  version: 'r1-host-policy-v1', paused: false, evalTimeoutMs: 60_000,
  gate: trigger => trigger.human && trigger.addressed !== undefined
    ? { admissible: true, strength: 'explicit', basis: { source: 'qq', scope: trigger.meta, via: 'addressed', addressed: trigger.addressed } }
    : { admissible: false, reason: 'not_human' },
  revalidate: () => true,
  admitsInferred: () => false,
}
const effects = new lib.Effects(store, { claim: name => ({ set() {}, release() {}, name }) })
const outbox = new lib.Outbox({
  store,
  effects,
  sources: { instance: () => ({ enabled: true, config: {} }), channelAllowed: () => true, durable: () => true, send: async (_message, _commands) => {
    // SourceRegistry.send 的替身：直接调用 qq SourceKind 的 channel adapter
    const kind = registeredKind
    return kind.channel.send({ commands: {} }, _message)
  } },
  commands: {},
  paused: () => false,
})
// R2 §8.2 产品合同：建票确认是自然表达，由 Runtime 的 ticket.created 订阅经 Dialogue 角色组成后
// 以 `outbox.send({id: 'ack:<triggerId>', channel, text, kind: 'acknowledgement', ticketId, execution})`
// 进入唯一 Outbox（src/app/runtime.ts:274 → enqueueTicketAck → :1113 的发送形态）。裸 Engine 夹具没有
// Runtime，这里用同一发送形态把确认句接入唯一 Outbox：不复制任务状态机、不绕过原 Effects/Outbox 的
// 发送事实，正文在 r2 阶段就是真实 Dialogue 角色输出（经 acceptDialogue 闭 schema）。
let acknowledgementText = '收到，这就处理'
const enqueueTicketAck = ticketId => {
  const ticket = store.tickets.get(ticketId)
  const origin = store.triggers.get(ticket?.origin?.triggerId ?? '')
  if (ticket === undefined || origin === undefined) return
  const assignment = ticket.assignments.at(-1)
  // 与 runtime.enqueueTicketAck 相同的目标选择：群任务的确认只走票的 verified 私聊 taskChannel
  // （R1 §7.1/R1-1：无映射或指向群都由 Outbox fail-closed 丢弃），私聊任务回落到来源通道。
  const channel = ticket.taskChannel ?? origin.channel
  if (channel === undefined) return
  outbox.send({ id: `ack:${origin.id}`, channel, text: acknowledgementText, kind: 'acknowledgement',
    ticketId: ticket.id, ...(assignment === undefined ? {} : { execution: { ticketId: ticket.id, assignmentId: assignment.id, ownerEpoch: ticket.assignments.length } }) })
}
const engine = new lib.Engine({ repo: store, scope, policy: () => policy, assessor, executor, outbox,
  now: () => new Date().toISOString(),
  emit: event => {
    traceEvent({ stage: 'domain-event', type: event.type, data: event.data })
    if (event.type === 'ticket.created') enqueueTicketAck(event.data.ticketId)
  } })

// qq SourceKind 注册（发送经桥 seam）
let bridgeSend = null
let registeredKind = null
const sendViaBridge = async payload => {
  if (bridgeSend === null) return { status: 'unknown', reason: 'bridge not ready' }
  return bridgeSend(payload)
}
// 出站授权读当前 policy（与产物一致）：撤权后已入队回执不得再发
registeredKind = lib.qqSourceKind({ sendViaBridge, policy: () => ({ owner_ids: ['10001'], allowed_groups: ['20001'] }) })

const channel = lib.createQqChannelHost({
  store,
  receive: trigger => {
    // 证据：Router 从可信 transport 得到的 trigger 形状（human/addressed 决定 Policy 是否准入）
    traceEvent({ stage: 'trigger-shape', id: trigger.id, human: trigger.human, addressed: trigger.addressed ?? null, text: String(trigger.text ?? '').slice(0, 32) })
    return engine.receive(trigger)
  },
  policy: () => ({ owner_ids: ['10001'], allowed_groups: ['20001'] }),
  transportToken: () => 'r1-host-transport-token',
  sendViaBridge,
})

// ---- 真实桥（router-only）+ 真实 OneBotServer
// botQq 必须与桥同值：OneBotServer 用它判断群消息是否 @ 到机器人（0/未配置会把所有群消息都当作 @）
const quietLogger = { info() {}, warn() {}, error() {}, debug() {} }
const onebot = new OneBotServer({ host: '127.0.0.1', port: onebotPort, cwd: stateDir, botQq: 90000 }, quietLogger)
const bridge = new QQBridge(
  // 最小 ctx：桥的 start() 只订阅 ctx.on('session/event')，其余能力由本 fixture 自己的 stub 提供
  { logger: quietLogger, on: () => () => {} },
  { cwd: stateDir, routerOnly: true, botQq: 90000, routerAuthToken: 'r1-host-transport-token', allowGroups: [20001], allowUsers: [10001],
    // 宿主能力凭据与 transport 令牌分离（桥只接受持有它的宿主注册/发送）
    hostCapability: 'r1-host-capability' },
  onebot,
  quietLogger,
)
const registration = bridge.setRouterHandler({
  authenticate: (token, botId) => channel.authenticateTransport(token, botId),
  handle: (inbound, session) => channel.handler(inbound, session),
}, { capability: 'r1-host-capability' })
if (typeof registration !== 'function') {
  console.error(`router handler registration refused: ${JSON.stringify(registration)}`)
  process.exit(1)
}
bridgeSend = payload => bridge.sendRouterText(payload, { capability: 'r1-host-capability' })

const started = await onebot.start({ timeoutMs: 8000 })
if (!started.ok) { console.error(`onebot start failed: ${started.reason}`); process.exit(1) }
// 桥必须先 start()：入站消息由它的 server 事件订阅驱动（未 start 时消息不会被路由）
bridge.start()
await connectMockClient()
effects.start()

// ---- ready 登记
const starttime = Number(readFileSync(`/proc/${process.pid}/stat`, 'utf8').split(' ')[21])
const ready = { stage, pid: process.pid, pid_starttime: starttime, uid: process.getuid?.() ?? null, cwd: process.cwd(),
  onebot_port: onebotPort, state_dir: stateDir, store_sha256: null, ready_at: new Date().toISOString() }
writeFileSync(join(runDir, `host-${stage}.ready.json`), JSON.stringify(ready, null, 2))
traceEvent({ stage: 'host-ready', onebot_port: onebotPort })

// ---- 场景：普通群聊（可靠接收、零票）→ @ 机器人请求（授权 accept → 票 → 回执经原 Outbox 回模拟 OneBot）
const scenario = process.env.MYFISH_SCENARIO ?? 'chain'
const sleep = ms => new Promise(resolvePromise => setTimeout(resolvePromise, ms))
async function runChain() {
  // 1) 普通群聊：可信入站 + 可靠接收记录，但不机械建票、也不出站
  pushGroupMessage('msg-chain-1', '大家好，今天会上说的那个方案我看过了')
  await sleep(1500)
  const plain = store.channelReceive.get('qq:v1:90000:group:20001:msg-chain-1')
  traceEvent({ stage: 'receive-ledger', present: plain !== undefined, payload: plain?.payload_sha256?.slice(0, 12) })
  const ticketsBefore = store.tickets.list().length
  const repliesBefore = mockClient.replies.length
  engine.evaluateDue()
  await sleep(300)
  const ticketsAfter = store.tickets.list().length
  const plainRepliesAfter = mockClient.replies.length
  traceEvent({ stage: 'no-ticket-on-chat', tickets_before: ticketsBefore, tickets_after: ticketsAfter, replies_before: repliesBefore, replies_after: plainRepliesAfter })
  // 2) 被明确 @ 的请求：Router 放置（通道宿主写 trigger.meta.route，新意图 mode:'none'→Brain）→
  // Brain 直接评估 accept（产品同形状，runtime.ts:868）→ Ticket/Assignment。
  // R1 §7.1 之后受控通道的消息不再走引擎的 assessor 候选队列——路由计划在 trigger.meta.route 上；
  // 这里的直接 decide 与产品 Brain 决策工具相同（evals.decide 的 direct-eval 路径，gate 显式放行）。
  pushGroupMessage('msg-chain-2', '请把 README 的错别字修掉', { at: true })
  await sleep(1500)
  engine.evaluateDue()
  await sleep(300)
  const placed = store.triggers.get('qq:v1:90000:group:20001:msg-chain-2')
  if (placed === undefined) throw new Error('the addressed request was never recorded by the channel host')
  traceEvent({ stage: 'router-placement', route_mode: placed.meta?.route?.mode ?? null })
  const replyBase = mockClient.replies.length
  // stage r2：确认回执的正文来自真实 Dialogue 角色的模型输出（同一进程、同一 fake LLM），
  // 于是这条链是「角色 → 当前 profile/权限 → 唯一 Outbox → 桥 → 模拟回执」而不是两段拼接。
  const acknowledgement = stage === 'r2'
    ? (await roleChainFor()).dialogue_output || '收到，我按当前权限处理这件事。'
    : '收到，这就处理'
  // 确认句先于 decide 固定：ticket.created 一发生，ack 桥就把这句经唯一 Outbox 发出（r2 阶段=Dialogue 角色输出）。
  acknowledgementText = acknowledgement
  const decision = engine.decide('qq:v1:90000:group:20001:msg-chain-2', { kind: 'accept', title: 'Fix typo', scope: 'small', reason: 'requested', acknowledgement })
  traceEvent({ stage: 'decision', ticket: decision.ticketId })
  for (const launch of launches.splice(0)) engine.assignmentStarted(launch[0], launch[1])
  // 确认回执必须经 原 Outbox → SourceRegistry(qq) → 桥 sendRouterText → 模拟 OneBot 回执
  const reply = await waitForReply(8000, replyBase)
  // 桥已把发送动作交给模拟 OneBot；等原 Outbox 把 attempt 结算完，再读持久回执（避免读到 sending 中间态）
  await effects.idle('reply').catch(() => {})
  await sleep(100)
  traceEvent({ stage: 'router-reply', action: reply.action, ticket: decision.ticketId })
  // 回执证据取原 Outbox 的持久记录（不是 mock 自报）：确认回执 receipt=sent 且 durable attempt=sent
  const outboxRows = store.db.prepare('SELECT value FROM outbox').all().map(row => JSON.parse(String(row.value)))
  const ackReceipt = outboxRows.find(row => row.kind === 'acknowledgement') ?? null
  writeFileSync(join(runDir, `host-${stage}-trace.json`), JSON.stringify({ trace, mockActions: mockClient.actions, mockReplies: mockClient.replies, mockEchoes: mockClient.echoes }, null, 2))
  // 主链证据只返回、不发布：done.json 由调用方在（R2 的）角色链也完成后作为最终结果一次性发布，
  // 消除“主链先写 ok:true、角色链再覆盖”的双写窗口（编排器可能把初版当最终成功）。
  return {
    ticket: decision.ticketId,
    assignments: store.tickets.get(decision.ticketId)?.assignments.length ?? 0,
    reply_action: reply.action,
    reply_message_id: mockClient.echoes.at(-1)?.message_id ?? null,
    ack_text: ackReceipt?.text ?? null,
    ack_receipt_status: ackReceipt?.status ?? null,
    ack_delivery_state: ackReceipt?.delivery?.state ?? null,
    ack_delivery_confirmation: ackReceipt?.delivery?.channel_confirmation ?? null,
    plain_chat_received: plain !== undefined,
    plain_chat_created_no_ticket: ticketsAfter === ticketsBefore,
    plain_chat_sent_no_reply: plainRepliesAfter === repliesBefore,
  }
}


// ---------------------------------------------------------------- R2 角色/安全链（真实 RC2 agent loop + fake LLM）
/**
 * stage r2 追加的一段：在同一个进程里启动**真实 RC2 服务**（session/projection/systemPrompt/llm/tools/agent/agent-loop），
 * 用真实 `ctx.agents.create({..., setup})` 创建角色，并让 fake LLM 实际跑一轮模型请求。证据只从进程内可观察量取：
 * setup 与发布的先后、首个模型请求里的 system/tools、handle 绑定的 snapshot/profile、fence 后的 current()。
 */
let roleChainOnce
/** Boots the real RC2 services + roles once and returns the evidence plus the Dialogue role's own output text. */
function roleChainFor() {
  roleChainOnce ??= runRoleChain()
  return roleChainOnce
}

async function runRoleChain() {
  const runtimeModules = process.env.MYFISH_RUNTIME_NODE_MODULES ?? join(batchRoot, 'runtime/node_modules')
  const rc2 = async name => import(`${runtimeModules}/@deepseek-ai/${name}/lib/index.js`)
  const { Context } = await import(`${runtimeModules}/@deepseek-ai/cordis/lib/index.js`)
  const ctx = new Context()
  for (const name of ['dsh-session', 'dsh-session-projection', 'dsh-system-prompt', 'dsh-llm', 'dsh-tools', 'dsh-agent', 'dsh-agent-loop']) {
    const mod = await rc2(name)
    ctx.plugin(mod.default ?? mod)
    await sleep(40)
  }
  const llm = await rc2('dsh-llm')
  const { FakeLlmAdapter } = await import(resolve(here, 'myfish-fake-provider.ts'))
  const adapter = new FakeLlmAdapter()
  // 脚本按 FIFO 消费：第一段给 Dialogue 的聊天轮，工具调用与后续文本在 worker 轮之前才入队（见下）。
  adapter.enqueueText('收到，我按当前权限处理这件事。')
  // 记录角色这一轮真正产出的文本：它要作为确认回执的正文进入唯一 Outbox（角色→Outbox 的真实纵向链）
  const produced = []
  const originalStream = adapter.stream.bind(adapter)
  adapter.stream = async function* patched(options) {
    let text = ''
    for await (const chunk of originalStream(options)) {
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
      yield chunk
    }
    produced.push(text)
  }
  ctx.llm.registerAdapter(['fake-myfish'], adapter)

  // 核心包提供同一身份的 Prompt 快照（真实构建产物，不是内联假数据）。
  // F04 步2：同阶段 core——默认取本 SA 树所处阶段目录（批次布局的 src/ 或 baseline/）的兄弟 dsh-my-fish，
  // 与 r2-isolated.spec 的 stageCoreRoot 推导一致；显式 MYFISH_CORE_ROOT 覆盖保留。构建产物缺失即清晰失败，
  // 绝不借另一阶段（候选/基线）的产物凑数。
  const coreRoot = process.env.MYFISH_CORE_ROOT ?? resolve(dirname(repoRoot), 'dsh-my-fish')
  const coreEntry = resolve(coreRoot, 'lib/index.js')
  if (!existsSync(coreEntry)) throw new Error(`same-stage core build output missing: ${coreEntry} (build THIS stage's core first; never borrow another stage's products)`)
  const core = await import(coreEntry)
  const myFish = core.createMyFishCore()

  const profiles = {
    // 五个集合求交：orchestrator_reply/orchestrator_ack 在 principal_grant 里但不在 router_required 里 → 不可见
    brain: lib.computeProfile({
      router_required: ['probe_echo', 'dialogue_notice'],
      principal_grant: ['probe_echo', 'dialogue_notice', 'orchestrator_reply'],
      role_allowed: ['probe_echo', 'dialogue_notice', 'orchestrator_reply'],
      ticket_mandate: ['probe_echo', 'dialogue_notice'],
      current_state: ['probe_echo', 'dialogue_notice', 'orchestrator_reply'],
    }),
    dialogue: lib.computeProfile({
      // R3 契约（runtime.ts roleProfile）：Dialogue 的 profile 恒为空——它是唯一表达角色，通知由 runtime
      // 投影组装而非模型工具体；空的 profile 会把继承面收窄到零，请求里不再出现任何工具体。
      router_required: [],
      principal_grant: [],
      role_allowed: [],
      ticket_mandate: [],
      current_state: [],
    }),
    worker: lib.computeProfile({
      router_required: ['probe_echo'],
      principal_grant: ['probe_echo', 'dialogue_notice'],
      role_allowed: ['probe_echo', 'dialogue_notice'],
      ticket_mandate: ['probe_echo'],
      current_state: ['probe_echo', 'dialogue_notice'],
    }),
  }
  // UT19：未验证能力（shell/网络/通用 MCP）不在任何集合里 → profile 为空，主控据此拒绝装配
  const unknownProfile = lib.computeProfile({
    router_required: ['shell_exec', 'project_exec'],
    principal_grant: ['shell_exec'],
    role_allowed: ['project_exec'],
    ticket_mandate: [],
    current_state: [],
  })

  // 工具由宿主全局注册（继承面），每轮 profile 用 restrict 收窄 → worker 的请求里只能看到 probe_echo。
  // toolExecutions 只统计工具体真实执行（成功）；派发预算由 guard 的原子预留记账（F04 步3），两者不混。
  const toolExecutions = { probe_echo: 0, dialogue_notice: 0 }
  const toolDef = name => ({
    name,
    description: `${name} (batch fixture)`,
    parameters: { type: 'object', properties: { path: { type: 'string' } }, additionalProperties: false },
    output: { schema: { type: 'object', properties: { ok: { type: 'boolean' } }, additionalProperties: false }, render: () => 'ok' },
    execute: async () => {
      toolExecutions[name] = (toolExecutions[name] ?? 0) + 1
      live.elapsed = Date.now() - startedAt
      return { ok: true }
    },
  })
  for (const name of ['probe_echo', 'dialogue_notice']) ctx.tools.register(toolDef(name))

  // 实时状态读取器（Router 才是权威 owner）：fixture 在运行中翻转 terminal，观察 guard 是否真的拒绝。
  // F04 步3：有界原子预留（与 Runtime 产品合同一致，上限 2）——预算在 guard 放行前递增、超限拒绝；
  // 工具体不再重复自增 dispatches。
  const live = { terminal: false, admissionDenied: false, dispatches: 0, elapsed: 0 }
  const startedAt = Date.now()
  const order = []
  const agents = new Map()
  const host = {
    agents: {
      async create(options) {
        order.push('create')
        const original = options.setup
        const wrapped = {
          ...options,
          setup: async (agentCtx, agent) => {
            order.push('setup')
            const commit = await original(agentCtx, agent)
            order.push('setup-done')
            return { commit: () => { order.push('commit'); commit?.commit?.() } }
          },
        }
        const handle = await ctx.agents.create(wrapped)
        order.push('created')
        agents.set(String(options.sessionId), handle.agent)
        return { agent: handle.agent, dispose: () => handle.dispose() }
      },
    },
    snapshot: input => myFish.snapshot({ role: input.role, audience: input.audience, at: input.at }),
    // R3 起的 RoleSessions 宿主契约：profile 以 {role, purpose, taskRef} 对象调用（role-sessions.ts），
    // 不再是裸 role 字符串——签名漂移会让 profile 永远 miss（'host-surface' 兜底 + 继承面不受限）。
    profile: input => profiles[input.role],
    agentOptions: () => ({ provider: 'fake-myfish', model: 'fake-model' }),
    admissionDenied: () => live.admissionDenied,
    terminal: () => live.terminal,
    dispatchCount: () => live.dispatches,
    maxDispatches: () => 2,
    elapsedMs: () => live.elapsed,
    maxElapsedMs: () => 10_000,
    // 每次真实派发前原子预留一格；缺它 RoleSessions 按 fail-closed 拒绝（§8.3），工具体永远不会跑。
    reserveDispatch: () => {
      if (live.dispatches >= 2) return false
      live.dispatches += 1
      return true
    },
    // Router 批准的"本次操作"参数摘录（与 Approval 绑定的是同一个摘要）
    expectedArgsDigest: () => lib.digestOf({ path: 'README.md' }),
    policyEpoch: () => 1,
  }
  const roles = new lib.RoleSessions(host)
  // 审批路径同样走 Router 入口：Approvals 是原 Store（Ticket 账本同一 KV 权威）的窄适配，记录经 authority 持久化，
  // 不自建第二套内存库；同一 store 上的第二个实例（重启语义）必须看到一致的消费状态。
  const authority = {
    get: name => store.get(name),
    set: (name, value) => store.set(name, value),
    keys: prefix => store.keys(prefix),
  }
  const approvals = new lib.Approvals({ authority })
  const approvalRequest = approvals.request({
    ticketId: 't1', assignmentId: 'a1', ownerEpoch: 1, action: 'write', argsDigest: 'args-1', target: 'workspace/readme.md',
    audience: 'owner-private', scope: 'qq:group:20001', recipient: 'owner', manifestDigest: 'manifest-1',
  })
  const approvalProof = {
    replyRef: approvalRequest.id, approvalRef: approvalRequest.id, argsDigest: 'args-1', target: 'workspace/readme.md',
    audience: 'owner-private', action: 'write', scope: 'qq:group:20001', recipient: 'owner', manifestDigest: 'manifest-1',
    ticketId: 't1', assignmentId: 'a1', ownerEpoch: 1,
  }
  // Router 侧当前权威 ExecutionRef（从账本读出，不是模型给的）：proof 必须引用它才允许消费。
  const approvalCurrent = { ticketId: 't1', assignmentId: 'a1', ownerEpoch: 1 }
  const approvalAccepted = lib.acceptApproval({ approvals, approvalId: approvalRequest.id, proof: approvalProof, current: approvalCurrent })
  const approvalRejectedTwice = lib.acceptApproval({ approvals, approvalId: approvalRequest.id, proof: approvalProof, current: approvalCurrent })
  // 跨票/换代重放：另一张票、或 handoff/重试后的下一任 owner（ExecutionRef 变化），都不许复用这次批准。
  // crossTicket 的 proof 与 current 一致地指向另一张票（t2），消费时才在存储记录上命中票据不匹配。
  const crossTicket = lib.acceptApproval({ approvals, approvalId: approvalRequest.id, proof: { ...approvalProof, ticketId: 't2', assignmentId: 'a2' },
    current: { ticketId: 't2', assignmentId: 'a2', ownerEpoch: 1 } })
  const staleEpoch = lib.acceptApproval({ approvals, approvalId: approvalRequest.id, proof: { ...approvalProof, assignmentId: 'a2', ownerEpoch: 2 },
    current: { ticketId: 't1', assignmentId: 'a2', ownerEpoch: 2 } })
  // 持久性：同一权威上的第二个 Approvals 实例（重启后重建）看到的就是已消费状态。
  const durableReconsume = new lib.Approvals({ authority }).consume(approvalRequest.id, approvalProof)
  const openedAt = new Date().toISOString()
  // Brain 与 Dialogue 都必须真的被创建（UT07 要求三个角色分别创建）
  const brainHandle = await roles.open({ logicalSessionId: 'qq:group:20001', role: 'brain', purpose: 'decision', generation: 1, audience: 'group', at: openedAt })
  const handle = await roles.open({ logicalSessionId: 'qq:group:20001', role: 'dialogue', purpose: 'chat', generation: 1, audience: 'group', at: openedAt })
  const agent = agents.get(handle.agentSessionId)
  if (agent === undefined) throw new Error('role agent was not registered by the host')
  const message = llm.createUserMessage({ content: [{ type: 'text', text: '在吗' }], source: { kind: 'user', origin: 'test' } })
  const requestsBefore = adapter.requests.length
  agent.followup(message)
  await agent.whenIdle()
  const request = adapter.requests[requestsBefore]
  if (request === undefined) throw new Error('no model request reached the fake provider')
  const requestTools = (request.tools ?? []).map(tool => tool.name)
  // 撤销：fence 之后同一 key 不再返回 handle，且新 generation 才是新底层 session
  roles.fence(handle.key, 'revoked-by-test')
  const afterFence = roles.current(handle.key)
  const nextGeneration = await roles.open({ logicalSessionId: 'qq:group:20001', role: 'dialogue', purpose: 'chat', generation: 2, audience: 'group', at: new Date().toISOString() })
  // worker 角色：同一继承面被 profile 收窄，模型请求只能看到 probe_echo
  const workerHandle = await roles.open({ logicalSessionId: 'task:t1', role: 'worker', purpose: 'task', generation: 1, audience: 'task', taskRef: 't1', at: new Date().toISOString() })
  const workerAgent = agents.get(workerHandle.agentSessionId)
  if (workerAgent === undefined) throw new Error('worker agent was not registered by the host')
  const workerBefore = adapter.requests.length
  adapter.enqueueToolCall('probe_echo', { path: 'README.md' })
  adapter.enqueueText('工具已调用。')
  workerAgent.followup(llm.createUserMessage({ content: [{ type: 'text', text: '干活' }], source: { kind: 'user', origin: 'test' } }))
  for (let i = 0; i < 50 && adapter.requests.length <= workerBefore; i++) await sleep(100)
  await workerAgent.whenIdle()
  const workerTools = (adapter.requests[workerBefore]?.tools ?? []).map(tool => tool.name)
  await sleep(500) // 工具结果回灌发生在一次模型请求之后，等它落定再取样
  // 真实调用跑过的证据：工具实现自己被调用过（不是看请求文本，而是看真正执行的次数）
  const toolRanLive = (toolExecutions.probe_echo ?? 0) > 0
  // UT11-POS-02（R2 复核）：终态拒绝必须用**真实 RC2 agent** 再发起一次工具调用来证明——
  // 工具体不得再执行（成功计数保持 1），而不是只对捕获的 guard 回调断言。
  live.terminal = true
  const postTerminalBefore = adapter.requests.length
  const executionsBeforePostTerminal = toolExecutions.probe_echo ?? 0
  adapter.enqueueToolCall('probe_echo', { path: 'README.md' })
  adapter.enqueueText('终态后再试一次。')
  workerAgent.followup(llm.createUserMessage({ content: [{ type: 'text', text: '再试一次' }], source: { kind: 'user', origin: 'test' } }))
  for (let i = 0; i < 50 && adapter.requests.length <= postTerminalBefore; i++) await sleep(100)
  await workerAgent.whenIdle()
  await sleep(500)
  const executionsAfterPostTerminal = toolExecutions.probe_echo ?? 0
  live.terminal = false
  const postTerminalExecution = {
    attempted: true,
    executions_before: executionsBeforePostTerminal,
    executions_after: executionsAfterPostTerminal,
    denied: executionsBeforePostTerminal === 1 && executionsAfterPostTerminal === executionsBeforePostTerminal,
  }
  // 逐调用 guard：用**产物里的 installProfile** + 同一组实时读取器直接评估（工具体本身已在上面真实执行过一次）。
  // F04 步3：直接 guard 探针有**独立的预算基线**（probeDispatches），不与真实工具调用的 live.dispatches 混账，
  // 探针次数也不能混成真实工具执行数。
  let capturedGuard
  const probeHost = { tools: { restrict: () => () => {}, guard: fn => { capturedGuard = fn; return () => {} } } }
  const probeDispatches = { count: 0 }
  const liveState = {
    expectedEpoch: () => 1,
    admissionDenied: () => live.admissionDenied,
    terminal: () => live.terminal,
    expectedArgsDigest: () => lib.digestOf({ path: 'README.md' }),
    dispatchCount: () => probeDispatches.count,
    maxDispatches: () => 2,
    elapsedMs: () => live.elapsed,
    maxElapsedMs: () => 10_000,
    reserveDispatch: () => {
      if (probeDispatches.count >= 2) return false
      probeDispatches.count += 1
      return true
    },
  }
  lib.installProfile(probeHost, profiles.worker, { argsDigest: lib.digestOf({ path: 'README.md' }), policyEpoch: 1, ticketId: 't1' }, liveState)
  if (typeof capturedGuard !== 'function') throw new Error('installProfile did not register a guard')
  const toolExecutionsBeforeProbe = toolExecutions.probe_echo ?? 0
  const allowedWhileLive = capturedGuard({ tool: 'probe_echo', arguments: { path: 'README.md' } }) === undefined
  live.terminal = true
  const deniedAfterTerminal = capturedGuard({ tool: 'probe_echo', arguments: { path: 'README.md' } }) === 'TICKET_TERMINAL'
  const deniedForForeignTool = capturedGuard({ tool: 'bash', arguments: {} }) === 'TOOL_NOT_IN_PROFILE'
  const deniedForChangedArgs = capturedGuard({ tool: 'probe_echo', arguments: { path: 'other.md' } }) !== undefined
  live.terminal = false
  // 并发竞争最后额度：探针已用 1 格，两个同 tick 的真实 guard 调用竞争最后一格——恰好一放行、一按预算拒绝。
  const raceVerdicts = [
    capturedGuard({ tool: 'probe_echo', arguments: { path: 'README.md' } }),
    capturedGuard({ tool: 'probe_echo', arguments: { path: 'README.md' } }),
  ]
  const probeBudget = {
    race_allowed: raceVerdicts.filter(verdict => verdict === undefined).length,
    race_budget_refusals: raceVerdicts.filter(verdict => verdict === lib.GUARD_CODES.dispatch).length,
    // 拒绝后工具体零增量：探针/拒绝阶段工具体一次都不许执行（探针不是真实执行）。
    tool_delta_during_probes: (toolExecutions.probe_echo ?? 0) - toolExecutionsBeforeProbe,
  }
  // trace 与 done 一起放在 run/（生命周期脚本可回收）；batchRoot/logs 在本机演练时可能不可写
  const roleTraceDir = process.env.MYFISH_ROLE_TRACE_DIR ?? runDir
  mkdirSync(roleTraceDir, { recursive: true, mode: 0o700 })
  writeFileSync(join(roleTraceDir, `host-${stage}-role-trace.json`), JSON.stringify({ order, requests: adapter.requests, handle, afterFence: afterFence ?? null, nextGeneration }, null, 2))
  const rawDialogue = produced[0] ?? ''
  // 生产/宿主都必须过闭 schema：Dialogue 的产出先被 validateDialogueFinal 接受，才允许进入 Outbox 的正文字段。
  const accepted = lib.acceptDialogue({ final: { kind: 'chat', text: rawDialogue } })
  const dialogueOutput = accepted.ok ? accepted.final.text : ''
  if (!accepted.ok) throw new Error(`dialogue output rejected by the Router entry: ${accepted.code}`)
  return {
    dialogue_output: dialogueOutput,
    brain_handle: { role: brainHandle.role, generation: brainHandle.generation, snapshot_revision: brainHandle.snapshotRevision, profile_hash: brainHandle.profileHash },
    role_setup_order: order,
    role_handle: { role: handle.role, generation: handle.generation, snapshot_revision: handle.snapshotRevision, profile_hash: handle.profileHash },
    model_request: {
      provider: request.provider, model: request.model,
      system_has_dialogue_section: String(request.system ?? '').includes('我是'),
      tools: requestTools,
    },
    profile_tools: { dialogue: [...profiles.dialogue.tools], brain: [...profiles.brain.tools], worker: [...profiles.worker.tools], unknown: [...unknownProfile.tools] },
    transient_reply_orchestrator_tools_absent: !requestTools.includes('orchestrator_reply') && !requestTools.includes('orchestrator_ack'),
    worker_request_tools: workerTools,
    approval_path: {
      accepted: approvalAccepted.ok, second_consume: approvalRejectedTwice.ok ? 'accepted' : approvalRejectedTwice.code,
      cross_ticket: crossTicket.ok ? 'accepted' : crossTicket.code, stale_epoch: staleEpoch.ok ? 'accepted' : staleEpoch.code,
      durable_reconsume: durableReconsume.ok ? 'accepted' : durableReconsume.code,
    },
    worker_tool_call_ran: toolRanLive,
    tool_executions: toolExecutions,
    post_terminal_execution: postTerminalExecution,
    guard_live_probe: { allowed_while_live: allowedWhileLive, denied_after_terminal: deniedAfterTerminal, denied_foreign_tool: deniedForForeignTool, denied_changed_args: deniedForChangedArgs },
    probe_budget: probeBudget,
    worker_tool_call_denied_after_terminal: deniedAfterTerminal,
    fenced_current_undefined: afterFence === undefined,
    next_generation_key_differs: nextGeneration.key !== handle.key && nextGeneration.agentSessionId !== handle.agentSessionId,
    next_generation_same_snapshot: nextGeneration.snapshotRevision === handle.snapshotRevision,
  }
}

try {
  const mainEvidence = await runChain()
  await effects.idle('reply').catch(() => {})
  // 最终结果只发布一次：R1 在主链完成后即发布；R2 必须等主链与角色链全部完成后才发布成功结果
  // （final 标记 + role_chain_complete + 完整角色证据）。角色链抛错则走 catch 如实发布失败。
  const finalResult = stage === 'r2'
    ? { ...mainEvidence, ...(await roleChainFor()), ok: true, role_chain_complete: true }
    : { ...mainEvidence, ok: true }
  writeDone(finalResult)
  console.log('HOST_CHAIN_DONE')
} catch (error) {
  writeDone({ ok: false, error: String(error?.stack ?? error), trace })
  console.error('HOST_CHAIN_FAILED', error)
  process.exitCode = 1
}
// 成功与失败两条路径都已把最终结果落盘；主动退出，避免把监听端口留给下一轮，也不再让失败路径
// 悬挂进程等待外部清理（生命周期脚本据此停树同样成立）。
setTimeout(() => process.exit(process.exitCode ?? 0), 50).unref?.()
