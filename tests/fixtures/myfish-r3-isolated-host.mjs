/**
 * R3 隔离宿主 fixture：真实桥 + 真实 SA 账本 + 真实 ArtifactPort + 唯一 Outbox 的文件交付纵向链。
 *
 * 链路：模拟 OneBot 客户端（WS）→ 真实 QQBridge（router-only）→ 真实通道宿主（transport 认证 +
 * 逐事件策略）→ 原权威 Store → Brain 决策（真实 RoleSessions + 捕获的 brain_decide 工具体 +
 * 真实 profile guard；accept 固定 executionMode=direct，Worker 启动数 0）→ direct 任务执行轮
 * （真实 RoleSessions purpose 隔离 + 真实 executorTools 绑定可信 ExecutionRef + 真实原子直接
 * 预算）→ orchestrator_report 带结果文档 → 真实 artifact_publish 效果（封存 + 包构建）→
 * 唯一 Outbox artifact intent → SourceRegistry(qq) artifact 分支 → 桥 sendRouterFile →
 * 真实 OneBotServer upload_private_file → 非空 file_id → file_action_ack。
 *
 * 角色轮的 RC2 agent loop 机制由 R2 既有隔离证据覆盖（create→setup→commit→created、真实模型
 * 请求、guard 拒绝）；本 fixture 按同一 r1/r2 fixture 口径以真实 RoleSessions + 捕获工具面驱动
 * R3 新增层（工具调用前都过真实 profile guard）。先 import 网络护栏，再加载应用代码；宿主进程
 * 必须先构建（lib/）。done.json 原子发布。真实 QQ 送达 NOT_RUN。
 */
import { networkGuard } from './myfish-network-guard.mjs'
import { publishDoneAtomic } from '../../scripts/myfish-r1-r2.mjs'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = join(fileURLToPath(import.meta.url), '..')

// SA 构建产物（lib/ 由已冻结构建命令生成）
const lib = await import(resolve(here, '../../lib/index.js'))
const qqRoot = resolve(here, '../../../dsh-qq-onebot-bridge-myfish-fork')
const { QQBridge } = await import(resolve(qqRoot, 'lib/bridge.js'))
const { OneBotServer } = await import(resolve(qqRoot, 'lib/onebot.js'))

const stage = 'r3'
const repoRoot = resolve(here, '../..')
const batchRoot = resolve(repoRoot, '..')
const stateDir = process.env.MYFISH_STATE_DIR ?? join(batchRoot, 'state')
const runDir = process.env.MYFISH_RUN_DIR ?? join(batchRoot, 'run')
const onebotPort = Number(process.env.MYFISH_ONEBOT_PORT ?? 6811)
mkdirSync(stateDir, { recursive: true, mode: 0o700 })
mkdirSync(runDir, { recursive: true, mode: 0o700 })

function readExpected() {
  const path = join(runDir, `host-${stage}-expected.json`)
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (typeof parsed?.nonce !== 'string' || parsed.nonce === '') throw new Error('missing nonce')
    if (parsed?.stage !== undefined && parsed.stage !== stage) throw new Error(`expected stage ${parsed.stage}, running ${stage}`)
    return { nonce: parsed.nonce, revision: typeof parsed.revision === 'string' ? parsed.revision : '' }
  } catch (error) {
    publishDoneAtomic(join(runDir, `host-${stage}-done.json`), JSON.stringify({ final: true, ok: false, error: `run binding missing or invalid: ${error.message}`, stage }, null, 2))
    process.exit(1)
  }
}
const expected = readExpected()

function blockedNetworkAttempts() {
  return networkGuard.attempts.filter(entry => !entry.allowed)
}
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

// ---- 核心插件同阶段快照（真实构建产物，不是内联假数据）
const coreRoot = process.env.MYFISH_CORE_ROOT ?? resolve(repoRoot, '..', 'dsh-my-fish')
const coreEntry = resolve(coreRoot, 'lib/index.js')
if (!existsSync(coreEntry)) throw new Error(`same-stage core build output missing: ${coreEntry} (build THIS stage's core first)`)
const core = await import(coreEntry)
const myFish = core.createMyFishCore()

// ---- 模拟 OneBot 客户端 + 真实 OneBotServer（WS 回环；upload_private_file 返回非空 file_id）
const { default: WebSocket } = await import(resolve(qqRoot, 'node_modules/ws/index.js'))
const mockClient = { socket: null, actions: [], uploads: [], inbound: [], replies: [], echoes: [], waiters: [] }
const quietLogger = { info() {}, warn() {}, error() {} }
// botQq 必须与桥同值：OneBotServer 用它判断群消息是否 @ 到机器人（与 r1 fixture 同一构造形态）
const onebotServer = new OneBotServer({ host: '127.0.0.1', port: onebotPort, cwd: stateDir, botQq: 90000 }, quietLogger)
function connectMockClient() {
  return new Promise((resolvePromise, rejectPromise) => {
    const socket = new WebSocket(`ws://127.0.0.1:${onebotPort}`)
    socket.on('open', () => { mockClient.socket = socket; resolvePromise(socket) })
    socket.on('error', rejectPromise)
    socket.on('message', raw => {
      const frame = JSON.parse(String(raw))
      if (frame.echo !== undefined && frame.action !== undefined) {
        mockClient.actions.push(frame)
        const messageId = `MOCK-${mockClient.actions.length}`
        if (frame.action === 'upload_private_file' || frame.action === 'upload_group_file') {
          // NapCat 兼容扩展语义：action 成功并返回非空 file_id（模拟层事实，不是 QQ 送达证明）
          mockClient.uploads.push({ action: frame.action, name: frame.params?.name, has_file_path: typeof frame.params?.file === 'string' })
          socket.send(JSON.stringify({ status: 'ok', retcode: 0, data: { file_id: 'MOCK-FILE-1' }, echo: frame.echo }))
          return
        }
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
function pushPrivateMessage(messageId, text, { userId = 10001 } = {}) {
  mockClient.socket?.send(JSON.stringify({
    self_id: 90000, time: Math.floor(Date.now() / 1000), post_type: 'message',
    message_type: 'private', user_id: userId, message_id: messageId,
    raw_message: text, message: text, sender: { user_id: userId, nickname: 'owner' },
  }))
}

// ---- SA 合成：原 Store + Engine(stub assessor/executor) + 原 Effects/Outbox/ArtifactPort + 通道宿主
const store = new lib.Store(join(stateDir, 'orchestrator.sqlite'), error => traceEvent({ stage: 'store-error', reason: String(error) }))
const launches = []
const assessor = { request: () => {}, release: () => {} }
const executor = {
  start: (ticket, assignment) => { launches.push([ticket.id, assignment.id]); traceEvent({ stage: 'executor-start', ticket: ticket.id, assignment: assignment.id }) },
  deliver: () => {},
  stop: () => {},
}
const scope = { scope: () => ({ listened: true, observed: false }) }
const policy = {
  version: 'r3-host-policy-v1', paused: false, evalTimeoutMs: 60_000,
  gate: trigger => trigger.human && trigger.addressed !== undefined
    ? { admissible: true, strength: 'explicit', basis: { source: 'qq', scope: trigger.meta, via: 'addressed', addressed: trigger.addressed } }
    : { admissible: false, reason: 'not_human' },
  revalidate: () => true,
  admitsInferred: () => false,
}
// artifact_publish 的真实 handler 由 Artifacts 构造器注册并在此捕获（非第二实现）
let publishHandler = null
let publishedInfo = null
const effects = new lib.Effects(store, { claim: name => ({ set() {}, release() {}, name }) })
const artifactEffects = { enqueue: () => {}, cancel: () => {}, idle: async () => {},
  handle: (_kind, run) => { publishHandler = run } }
const artifacts = new lib.Artifacts({
  store, effects: artifactEffects, stateDir, now: () => new Date().toISOString(),
  workspaceOf: ticketId => store.tickets.get(ticketId)?.execution?.directory ?? undefined,
  limitsOf: () => ({ maxFilesPerTask: 32, maxTaskBytes: 52_428_800, archiveQuotaBytes: 1_073_741_824 }),
  authorizationHolds: ticket => {
    const origin = store.triggers.get(ticket.origin.triggerId)
    return origin !== undefined && origin.actor.id === '10001'
  },
  onPublished: info => { publishedInfo = info },
})
let registeredKind = null
const sendViaBridge = async payload => bridge.sendRouterText(payload, { capability: 'r3-host-capability' })
const sendViaBridgeFile = async payload => bridge.sendRouterFile(payload, { capability: 'r3-host-capability' })
// 已验证文件能力：持久 KV 证据（本批次隔离验证登记，evidence_refs 指向本批次）
store.set(lib.KV.channel.capability('qq'), {
  schema_version: 1, adapter_instance_id: 'qq-isolated', implementation: 'napcat', backend_version: 'v4.18.42',
  target_digest: 'isolated-target', text_enabled: true, file_enabled: true, staging_modes: ['local_path'],
  verified_max_file_bytes: 65536, verified_max_wire_bytes: 131072, allowed_mime: ['.md', '.zip'],
  evidence_refs: ['r3-isolated-evidence'], config_revision: 1,
})
const outbox = new lib.Outbox({
  store,
  effects,
  sources: { instance: () => ({ enabled: true, config: {} }), channelAllowed: () => true, durable: () => true,
    artifactCapability: () => registeredKind?.channel?.capabilities?.(),
    send: async (message, _commands, staged) => {
      const kind = registeredKind
      if (message.artifact !== undefined) return kind.channel.sendArtifact({ commands: {} }, message, staged)
      return kind.channel.send({ commands: {} }, message)
    } },
  commands: {},
  paused: () => false,
  artifacts: { prepareDelivery: (manifestId, attemptId, intentId) => artifacts.prepareDelivery(manifestId, attemptId, intentId),
    releaseStage: stagingId => artifacts.releaseStage(stagingId) },
})
// Runtime 的发布订阅等价物：assignment.reported → 真实 artifact_publish handler；onPublished → 唯一 Outbox intent
// + Dialogue 闭 schema 任务通知（fixture 站位 Runtime 组合根，通知 JSON 只含封闭字段）。
let noticeJson = null
const engine = new lib.Engine({ repo: store, scope, policy: () => policy, assessor, executor, outbox,
  now: () => new Date().toISOString(),
  emit: event => {
    traceEvent({ stage: 'domain-event', type: event.type, data: event.data })
    if (event.type === 'assignment.reported' && event.data.hasDocument) {
      void publishHandler?.({ ticketId: event.data.ticketId, assignmentId: event.data.assignmentId, mode: 'report' })
    }
  } })

const bridgeWarnings = []
const bridgeLogger = { info() {}, warn: (...args) => { bridgeWarnings.push(args.map(String).join(' ')) }, error: (...args) => { bridgeWarnings.push('ERROR ' + args.map(String).join(' ')) } }
const bridge = new QQBridge(
  // 最小 ctx：桥的 start() 只订阅 ctx.on('session/event')，其余能力由本 fixture 自己的 stub 提供
  { logger: bridgeLogger, on: () => () => {} },
  { cwd: stateDir, routerOnly: true, botQq: 90000, routerAuthToken: 'r3-isolated-token', hostCapability: 'r3-host-capability',
    allowGroups: [20001], allowUsers: [10001], routerFileRoots: [stateDir] },
  onebotServer,
  quietLogger,
)
registeredKind = lib.qqSourceKind({ sendViaBridge, sendViaBridgeFile, fileCapabilities: () => store.get(lib.KV.channel.capability('qq')),
  policy: () => ({ owner_ids: ['10001'], allowed_groups: ['20001'] }) })

// 真实通道宿主 + Router（与产品 index.ts 相同的接线）
const channel = lib.createQqChannelHost({
  store,
  receive: trigger => engine.receive(trigger),
  policy: () => ({ owner_ids: ['10001'], allowed_groups: ['20001'] }),
  transportToken: () => 'r3-isolated-token',
  sendViaBridge,
  sendViaBridgeFile,
  paused: () => false,
  afterReceive: (trigger, decision) => {
    traceEvent({ stage: 'router-decision', action: decision.action, ticket: decision.ticketId })
    console.error('AFTER_RECEIVE', decision.action, trigger.id)
    if (decision.action === 'brain') runBrainTurn(trigger).catch(error => { traceEvent({ stage: 'brain-turn-error', reason: String(error?.stack ?? error) }) })
  },
})
const auth = channel.authenticateTransport('r3-isolated-token', 90000)
if (!auth.ok) { writeDone({ ok: false, error: `transport auth failed: ${auth.code}` }); process.exit(1) }
const sessionId = auth.session_id
const registration = bridge.setRouterHandler({
  authenticate: (token, botId) => channel.authenticateTransport(token, botId),
  handle: (inbound, session) => channel.handler(inbound, session),
}, { capability: 'r3-host-capability' })
if (registration && typeof registration === 'object' && registration.ok === false) {
  writeDone({ ok: false, error: `router registration refused: ${registration.code}` })
  process.exit(1)
}
effects.start()

// ---- 真实 RoleSessions + 捕获的工具面（每次工具调用先过真实 profile guard，再执行真实工具体）
const TASK_TOOLS = ['orchestrator_read', 'orchestrator_thread_unrelated', 'orchestrator_thread_follow', 'orchestrator_trigger_handback', 'orchestrator_report']
const toolExecutions = { brain_decide: 0, orchestrator_report: 0 }
const guardRefusals = { foreign_tool: 0, changed_args: 0 }
const createdAgents = new Map()
const brainJobs = new Map()
let currentTriggerId = ''

const roles = new lib.RoleSessions({
  agents: {
    // 最小 agent 桩（R2 既有证据已覆盖真实 RC2 create→setup→commit→created 顺序与真实模型请求）：
    // setup 在发布前完成、真实 profile restrict/guard 在 setup 里安装、工具经捕获面调用。
    async create(options) {
      const registered = new Map()
      const agent = {
        id: String(options.sessionId),
        followup: () => {},
        whenIdle: async () => {},
        session: { snapshotEvents: () => [] },
        __tools: registered,
        __profileGuard: undefined,
      }
      const agentCtx = {
        tools: {
          register: def => { registered.set(def.name, def) },
          restrict: () => () => {},
          guard: fn => { agent.__profileGuard = fn; return () => {} },
          schemas: () => [...registered.keys()].map(name => ({ name })),
        },
        systemPrompt: { section: () => () => {} },
      }
      const commit = await options.setup(agentCtx, agent)
      commit?.commit?.()
      createdAgents.set(agent.id, agent)
      return { agent, dispose: async () => {} }
    },
  },
  snapshot: input => myFish.snapshot({ role: input.role, audience: input.audience, at: input.at }),
  profile: input => {
    if (input.role === 'worker') return undefined
    if (input.role === 'dialogue') return lib.computeProfile({ router_required: [], principal_grant: [], role_allowed: [], ticket_mandate: [], current_state: [] })
    const names = input.purpose === 'task-execution' ? TASK_TOOLS : ['brain_decide']
    return lib.computeProfile({ router_required: names, principal_grant: names, role_allowed: names, ticket_mandate: names, current_state: names })
  },
  decorate: (agentCtx, _agent, input) => {
    const register = (name, description, schema, execute) => {
      agentCtx.tools.register({ name, description, parameters: schema, output: { schema: { type: 'object', additionalProperties: true }, render: () => 'ok' },
        execute: async args => execute(args) })
    }
    if (input.role === 'brain' && input.purpose === 'decision') {
      // 与 Runtime.decorateRole 同一绑定形态：trigger 由 Router 绑定，模型不可改
      const job = brainJobs.get(input.logicalSessionId)
      if (job === undefined) throw new Error('BRAIN_JOB_MISSING')
      register('brain_decide', 'Record the routing decision.', {
        type: 'object', properties: { trigger_id: { type: 'string' }, kind: { type: 'string', enum: ['accept', 'attach', 'stop', 'ignore'] },
          title: { type: 'string' }, scope: { type: 'string' } }, required: ['trigger_id', 'kind'], additionalProperties: false },
      args => {
        if (args.trigger_id !== job.trigger.id) throw new Error('BRAIN_TRIGGER_MISMATCH')
        if (job.decided) return { refused: 'already decided' }
        job.decided = true
        toolExecutions.brain_decide += 1
        const decided = engine.decide(job.trigger.id, { kind: 'accept', title: args.title ?? job.trigger.text.slice(0, 60),
          scope: args.scope ?? 'small', reason: { code: 'explicitRouted' }, executionMode: 'direct' })
        job.ticketId = decided.ticketId
        return { decision: decided.kind, ticket: decided.ticketId ?? null }
      })
    }
    if (input.role === 'brain' && input.purpose === 'task-execution') {
      // 与 Runtime.decorateTaskExecution 同一绑定形态：真实 executorTools 绑定当前可信 ExecutionRef，
      // 每次调用先 assertCurrent，执行后把真实耗时记入票的直接预算。
      const ticket = store.tickets.get(input.taskRef)
      if (ticket === undefined) throw new Error('TASK_EXECUTION_TICKET_MISSING')
      const assignment = ticket.assignments.at(-1)
      if (assignment === undefined || assignment.mode !== 'direct') throw new Error('TASK_EXECUTION_NEEDS_DIRECT_OWNER')
      const ref = { ticketId: ticket.id, assignmentId: assignment.id, ownerEpoch: ticket.assignments.length }
      const toolHost = {
        engine,
        store,
        sessions: { relay: () => {}, notify: () => {} },
        resources: { pages: { get: () => undefined, set: () => {} }, mayRead: () => true, promptVersion: () => ({ revision: 0, config: {} }) },
        github: { deployment: { github: { login: 'fixture' } } },
      }
      for (const tool of lib.executorTools(toolHost, ticket, ref)) {
        register(tool.name, tool.description, JSON.parse(JSON.stringify({ type: 'object' })), async args => {
          const parsed = tool.schema.parse(args)
          const started = Date.now()
          try { return await tool.execute(parsed, undefined) }
          finally { try { engine.recordTaskDispatch(ref, Date.now() - started) } catch { /* superseded owner */ } }
        })
      }
    }
  },
  scopeLocal: input => (input.role === 'brain' ? (input.purpose === 'task-execution' ? TASK_TOOLS : ['brain_decide']) : []),
  agentOptions: () => ({ provider: 'fake-myfish', model: 'fake-model' }),
  admissionDenied: () => false,
  terminal: id => {
    const ticket = id.startsWith('task:') ? store.tickets.get(id.slice('task:'.length)) : undefined
    return ticket !== undefined ? ticket.ended !== undefined : false
  },
  dispatchCount: id => {
    const ticket = id.startsWith('task:') ? store.tickets.get(id.slice('task:'.length)) : undefined
    return ticket !== undefined ? (ticket.taskBudget?.dispatches ?? 0) : 0
  },
  maxDispatches: () => 2,
  elapsedMs: id => {
    const ticket = id.startsWith('task:') ? store.tickets.get(id.slice('task:'.length)) : undefined
    return ticket !== undefined ? (ticket.taskBudget?.toolMs ?? 0) : 0
  },
  maxElapsedMs: () => 10_000,
  reserveDispatch: id => {
    const ticket = id.startsWith('task:') ? store.tickets.get(id.slice('task:'.length)) : undefined
    if (ticket !== undefined) {
      const assignment = ticket.assignments.at(-1)
      if (assignment === undefined) return false
      try {
        engine.reserveTaskDispatch({ ticketId: ticket.id, assignmentId: assignment.id, ownerEpoch: ticket.assignments.length }, 2, 10_000)
        return true
      } catch { return false }
    }
    return true
  },
  expectedArgsDigest: id => (id.startsWith('task:') ? lib.digestOf({ task_execution: true }) : lib.digestOf({ trigger_id: currentTriggerId })),
  policyEpoch: id => {
    const ticket = id.startsWith('task:') ? store.tickets.get(id.slice('task:'.length)) : undefined
    return ticket !== undefined ? ticket.assignments.length : 1
  },
  projectArguments: (tool, args) => tool === 'brain_decide'
    ? { trigger_id: args?.trigger_id }
    : TASK_TOOLS.includes(tool) ? { task_execution: true } : undefined,
})

function hostProjectArguments(tool, args) {
  return tool === 'brain_decide' ? { trigger_id: args?.trigger_id } : TASK_TOOLS.includes(tool) ? { task_execution: true } : undefined
}
function rolesExpectedDigestFor(agent) {
  const logical = String(agent.id ?? '')
  return logical.startsWith('task:') ? lib.digestOf({ task_execution: true }) : lib.digestOf({ trigger_id: currentTriggerId })
}

/** 真实调用一个捕获的工具：先过本会话的真实 profile guard（RC2 agent loop 在 R2 证据里的调用次序）。 */
async function callCapturedTool(agent, toolName, args) {
  const tool = agent.__tools.get(toolName)
  if (tool === undefined) throw new Error(`tool ${toolName} was not registered in this scope`)
  const guard = agent.__profileGuard
  if (typeof guard === 'function') {
    const verdict = guard({ tool: toolName, arguments: args })
    if (verdict !== undefined) {
      traceEvent({ stage: 'guard-refused', tool: toolName, verdict,
        projected: lib.digestOf(hostProjectArguments(toolName, args)),
        expected: rolesExpectedDigestFor(agent) })
      throw new Error(`GUARD_REFUSED:${verdict}`)
    }
  }
  return await tool.execute(args)
}

async function runBrainTurn(trigger) {
  currentTriggerId = trigger.id
  const logical = 'brain:private:p'
  brainJobs.set(logical, { trigger, decided: false, ticketId: undefined })
  const handle = await roles.open({ logicalSessionId: logical, role: 'brain', purpose: 'decision', generation: 1, audience: 'private', at: new Date().toISOString() })
  const agent = createdAgents.get(handle.agentSessionId)
  if (agent === undefined) throw new Error('decision agent missing')
  const decided = await callCapturedTool(agent, 'brain_decide', { trigger_id: trigger.id, kind: 'accept', title: '整理一句话纪要', scope: 'small' })
  if (decided?.ticket === null || decided?.ticket === undefined) throw new Error(`brain decide did not create a ticket: ${JSON.stringify(decided)}`)
  await runTaskRound(decided.ticket)
}

async function runTaskRound(ticketId) {
  const logical = `task:${ticketId}`
  const handle = await roles.open({ logicalSessionId: logical, role: 'brain', purpose: 'task-execution', generation: 1, audience: 'task', taskRef: ticketId, at: new Date().toISOString() })
  const agent = createdAgents.get(handle.agentSessionId)
  if (agent === undefined) throw new Error('task agent missing')
  // 结果文档正文经真实工具提交：封存与发布是固定代码效果，不产生新的模型轮
  const result = await callCapturedTool(agent, 'orchestrator_report', {
    state: 'ready', summary: '纪要已完成并通过核对', report_revision: 1,
    document_body: '# 任务结果\n\n这是封存的结果文档正文，只进文件，不进对话。',
    document_kind: 'result',
  })
  if (result?.reported !== true) throw new Error(`orchestrator_report refused: ${JSON.stringify(result)}`)
  // guard 负例（真实 profile guard 本体）：外工具与参数漂移在 direct 任务轮都被拒
  const guard = agent.__profileGuard
  if (typeof guard === 'function') {
    if (guard({ tool: 'bash', arguments: {} }) !== undefined) guardRefusals.foreign_tool += 1
    if (guard({ tool: 'orchestrator_report', arguments: { state: 'ready', summary: '漂移', report_revision: 9 } }) !== undefined) guardRefusals.changed_args += 1
  }
  // 等真实发布链落定（assignment.reported → artifact_publish → ready）
  for (let i = 0; i < 50 && publishedInfo === null; i++) await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
}

// onPublished 后：唯一 Outbox artifact intent（Runtime.onArtifactPublished 的等价组合）+ 闭 schema 任务通知
function recordDeliveryIntent() {
  const ticket = store.tickets.get(publishedInfo.ticketId)
  const origin = store.triggers.get(ticket?.origin?.triggerId ?? '')
  if (ticket === undefined || origin === undefined) return
  const channelRef = ticket.taskChannel ?? origin.channel
  if (channelRef === undefined) return
  const assignment = ticket.assignments.at(-1)
  const deliveryKey = lib.key('delivery', `${channelRef.source}:${channelRef.address.kind}:${channelRef.address.conversation_id}`,
    'terminal', JSON.stringify({ ticket_id: ticket.id, origin: ticket.origin, ended: ticket.ended?.outcome ?? null }),
    String(publishedInfo.manifestRevision), publishedInfo.packageSha256)
  const intentId = lib.key('artifact-delivery', deliveryKey)
  outbox.send({ id: intentId, channel: channelRef, text: '', kind: 'notice', ticketId: ticket.id,
    ...(assignment === undefined ? {} : { execution: { ticketId: ticket.id, assignmentId: assignment.id, ownerEpoch: ticket.assignments.length } }),
    artifact: { manifestId: publishedInfo.manifestId, manifestRevision: publishedInfo.manifestRevision, packageArtifactId: 'pkg',
      bytes: publishedInfo.bytes, packageSha256: publishedInfo.packageSha256, filename: publishedInfo.filename,
      deliveryKey: intentId, noticeKind: 'terminal' } })
  // 任务通知是 Dialogue 闭 schema（fixture 站位 Runtime.enqueueTaskNotice）：只含封闭字段，无正文/数字
  noticeJson = { kind: 'task_notice', ticketId: ticket.id, status: 'done', noticeKind: 'terminal', executionState: 'completed', publicationState: 'ready', deliveryState: 'queued', file: publishedInfo.filename, nextAction: 'none' }
}

// ---- 主链：认证私聊消息 → Router → Brain 决策轮 → direct 任务轮 → 封存 → Outbox → file_action_ack
async function runChain() {
  const started = await onebotServer.start({ timeoutMs: 8000 })
  if (!started.ok) throw new Error(`onebot start failed: ${started.reason}`)
  // 诊断：OneBotServer 的 message 发射是否发生（桥内订阅在同一事件源上）
  onebotServer.on('message', message => traceEvent({ stage: 'onebot-message', type: message.messageType, user: message.userId, text: String(message.text).slice(0, 40) }))
  // 桥必须先 start()：入站消息由它的 server 事件订阅驱动（未 start 时消息不会被路由）
  bridge.start()
  await connectMockClient()
  await new Promise(resolvePromise => setTimeout(resolvePromise, 200))
  const ticketsBefore = store.tickets.list().length
  pushPrivateMessage('r3-msg-1', '请把这句话整理成纪要并存成文件发给我')
  // 等发布链完成并入队交付 intent
  for (let i = 0; i < 100 && publishedInfo === null; i++) await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
  if (publishedInfo !== null) recordDeliveryIntent()
  // 等文件发送 attempt 落定（receipt sent 或超时）
  for (let i = 0; i < 100; i++) {
    const rows = store.db.prepare('SELECT value FROM outbox').all().map(row => JSON.parse(String(row.value)))
    if (rows.some(row => row.artifact !== undefined && row.status === 'sent')) break
    await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
  }
  await outbox.sent()
  const ticketsAfter = store.tickets.list().length
  const ticket = store.tickets.list().at(-1)
  const manifestId = store.keys('artifact-manifest:')[0]?.slice('artifact-manifest:'.length)
  const manifest = manifestId === undefined ? null : store.get(lib.KV.artifacts.manifest(manifestId))
  const publication = manifestId === undefined ? null : store.get(lib.KV.artifacts.publication(manifestId))
  const rows = store.db.prepare('SELECT value FROM outbox').all().map(row => JSON.parse(String(row.value)))
  const fileReceipt = rows.find(row => row.artifact !== undefined) ?? null
  const delivery = fileReceipt === null ? null : store.deliveries.get(fileReceipt.id)
  // 任务通知闭 schema 校验（真实 validateDialogueFinal）
  const noticeChecked = noticeJson === null ? { ok: false } : lib.acceptDialogue({ final: noticeJson })
  return {
    ok: true,
    trace,
    bridge_warnings: bridgeWarnings.slice(0, 10),
    inbound_seen: mockClient.inbound.length,
    actions_seen: mockClient.actions.length,
    channel_receive_rows: store.db.prepare('SELECT COUNT(*) AS n FROM channel_receive').get()?.n ?? 0,
    tickets_created: ticketsAfter - ticketsBefore,
    worker_launches: launches.length,
    assignment_mode: ticket?.assignments.at(-1)?.mode ?? null,
    direct_budget: ticket?.taskBudget ?? null,
    brain_decide_executions: toolExecutions.brain_decide,
    report_executions: toolExecutions.orchestrator_report,
    manifest_publication: publication?.state ?? null,
    manifest_entries: manifest?.entries.map(entry => ({ name: entry.relative_name, bytes: entry.bytes, sha256: entry.sha256.slice(0, 8) })) ?? [],
    file_intent_id: fileReceipt?.id ?? null,
    file_receipt_status: fileReceipt?.status ?? null,
    file_delivery_state: delivery?.state ?? null,
    file_confirmation: delivery?.channel_confirmation ?? null,
    attempt_detail: delivery?.attempts_detail ?? [],
    upload_actions: mockClient.uploads,
    notice_closed_schema_ok: noticeChecked.ok === true,
    notice_has_no_body: noticeJson === null ? false : !JSON.stringify(noticeJson).includes('这是封存的结果文档正文'),
    guard_refusals: guardRefusals,
    staging_left: store.keys('artifact-staging:').length,
    text_sends: mockClient.replies.length,
  }
}

runChain().then(result => {
  writeDone(result)
  process.exit(result.ok === true ? 0 : 1)
}).catch(error => {
  writeDone({ ok: false, error: String(error?.stack ?? error) })
  process.exit(1)
})
