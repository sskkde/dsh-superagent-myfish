/**
 * R1 定点故障 child（UT04）：在指定故障点自毁（SIGKILL），供父测试验证恢复语义。
 *
 * 必须先构建（lib/）后运行：`node tests/fixtures/myfish-crash-child.ts` 只依赖 JS 构建产物，
 * 因此类型注解保持可剥离、不 import 任何 .ts 源。故障点：
 *   before_receive_write   —— channel_receive + Trigger 事务提交前
 *   after_receive_commit   —— 接收提交后、回 accepted 前
 *   during_ticket_write    —— Ticket/Assignment 写入事务中（利用定时器在事务内自毁）
 *   after_commit_before_receipt —— 决策事务提交后、进程退出前
 * 退出码/信号由父测试核对；本文件自身不判定成功失败。
 */
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import './myfish-network-guard.mjs'
// Runtime loads the built bundle (Node cannot load the product sources directly: they use parameter properties).
// Annotations come from an erasable type-only import of the source entry, so this fixture typechecks even when lib/ is
// absent (typecheck runs before build) and never silently accepts a stale bundle's declarations.
// @ts-ignore lib/ exists from the frozen build step that precedes any verify run
import * as built from '../../lib/index.js'
import type * as Api from '../../src/index.ts'
import type { Trigger } from '../../src/core/index.ts'
import type { Commands } from '../../src/infra/commands.ts'
import type { SourceInstance } from '../../src/sources/kind.ts'

const { Store, Engine, Effects, Outbox, Artifacts, createQqChannelHost } = built as unknown as typeof Api

const fault = process.argv[2] ?? 'before_receive_write'
const stateDir = mkdtempSync(join(tmpdir(), 'myfish-crash-'))
const marker = join(stateDir, 'child-facts.json')
const facts: { fault: string; stateDir: string; killed: boolean; stages: string[] } = { fault, stateDir, killed: false, stages: [] }
writeFileSync(marker, JSON.stringify(facts))
console.log(`STATE_DIR=${stateDir}`)

const store = new Store(join(stateDir, 'orchestrator.sqlite'), () => {})
const effects = new Effects(store, { claim: () => ({ set() {}, release() {}, get: () => undefined }) })
/**
 * 发送桩：`outbox_after_begin` 在“尝试已提交、尚未真正提交给 transport”处自毁；
 * `outbox_after_submit` 在“transport 已收到、回执尚未结算”处自毁（父测试据此验证 unknown 冻结且不重发）。
 * 其他故障点不发消息。
 */
const sendStub = async (): Promise<'sent'> => {
  if (fault === 'outbox_after_begin') {
    facts.stages.push('dispatch_entered_before_submit')
    writeFileSync(marker, JSON.stringify(facts))
    killSelf()
  }
  if (fault === 'outbox_after_submit') {
    facts.stages.push('transport_submitted_before_settle')
    writeFileSync(marker, JSON.stringify(facts))
    killSelf()
  }
  return 'sent'
}
const outbox = new Outbox({
  store,
  effects,
  sources: {
    instance: <C extends Record<string, unknown>>(): SourceInstance<C> => ({ id: 'qq', kind: 'qq', enabled: true, config: {} as C }),
    channelAllowed: () => true,
    send: sendStub,
    durable: () => true,
    artifactCapability: () => undefined,
  },
  commands: {} as Commands,
  paused: () => false,
})
const launches: [string, string][] = []
const engine = new Engine({
  repo: store,
  scope: { scope: () => ({ listened: true, observed: false }) },
  policy: () => ({ version: 'crash-policy-v1', paused: false, evalTimeoutMs: 60_000,
    gate: trigger => (trigger.human && trigger.addressed !== undefined)
      ? { admissible: true, strength: 'explicit', basis: { source: 'qq', scope: trigger.meta, via: 'addressed', addressed: trigger.addressed } }
      : { admissible: false, reason: 'not_human' },
    revalidate: () => true, admitsInferred: () => false }),
  assessor: { request: candidate => { assessorCandidates.push(candidate) }, release: () => {} },
  executor: { start: (ticket: { id: string }, assignment: { id: string }) => { launches.push([ticket.id, assignment.id]) }, deliver: () => {}, stop: () => {} },
  outbox,
  now: () => new Date().toISOString(),
})
const assessorCandidates: { evalId: string; triggers: Trigger[] }[] = []
const channel = createQqChannelHost({
  store,
  receive: (trigger: Trigger) => engine.receive(trigger),
  policy: () => ({ owner_ids: ['10001'], allowed_groups: ['20001'] }),
  transportToken: () => 'crash-token',
  sendViaBridge: async () => ({ status: 'sent' }),
})
const auth = channel.authenticateTransport('crash-token', 90000)
if (!auth.ok) { console.error('AUTH_FAILED'); process.exit(3) }
// 认证成功后的会话 id 单独取出：联合类型收窄不会跨闭包保留
const sessionId = auth.session_id
effects.start()

function inbound(eventId: string, text = '请修复 README 里的拼写错误'): Record<string, unknown> {
  return {
    schema_version: 1, source: 'qq', bot_id: 90000, channel: 'group', conversation_id: '20001',
    source_event_id: eventId, event_key: `qq:v1:90000:group:20001:${eventId}`,
    actor: { id: '10001', display_name: 'tester' }, content: { text },
    signals: { mentioned_bot: true, reply_to: null, injected: false, replayed: false }, received_at_ms: Date.now(),
  }
}

function storeKeysPublication(manifestId: string): string {
  return `artifact-publication:${manifestId}`
}

function killSelf(signal = 'SIGKILL') {
  facts.killed = true
  writeFileSync(marker, JSON.stringify(facts))
  process.kill(process.pid, signal)
}

if (fault === 'before_receive_write') {
  // 在接收事务内、写入完成前挂掉：父进程必须看到零接收、零触发器
  store.atomic(() => {
    store.channelReceive.put({ event_key: 'crash-1', payload_sha256: 'x', args_digest: '', trigger_id: 'crash-1', audience: { kind: 'group' }, received_at_ms: 1 })
    facts.stages.push('inside_receive_atomic')
    writeFileSync(marker, JSON.stringify(facts))
    killSelf()
  })
}

if (fault === 'after_receive_commit') {
  const receipt = await channel.handler(inbound('crash-2'), { session_id: sessionId })
  facts.stages.push(`receipt:${receipt.status}`)
  writeFileSync(marker, JSON.stringify(facts))
  killSelf() // 已提交、已回执：重放必须 duplicate
}

if (fault === 'during_ticket_write') {
  const receipt = await channel.handler(inbound('crash-3'), { session_id: sessionId })
  facts.stages.push(`receipt:${receipt.status}`)
  engine.evaluateDue()
  const candidate = assessorCandidates.at(-1)
  const trigger = candidate?.triggers[0]
  if (candidate === undefined || trigger === undefined) { console.error('NO_CANDIDATE'); process.exit(4) }
  const evalId = candidate.evalId
  // 决策写入事务内自毁（kill 发生在 RELEASE 之前）：重启后 savepoint 必须回滚，
  // 父进程必须看到零 ticket、零 assignment 孤儿。
  store.atomic(() => {
    engine.decide(trigger.id, { kind: 'accept', title: 'crash-3', scope: 's', reason: 'r', evalId })
    facts.stages.push('decide_inside_atomic_not_released')
    writeFileSync(marker, JSON.stringify(facts))
    killSelf()
  })
}

if (fault === 'after_commit_before_receipt') {
  const receipt = await channel.handler(inbound('crash-4'), { session_id: sessionId })
  const decision = engine.decide('qq:v1:90000:group:20001:crash-4', { kind: 'accept', title: 'crash-4', scope: 's', reason: 'r' })
  facts.stages.push(`receipt:${receipt.status}`, `decision:${decision.ticketId}`)
  writeFileSync(marker, JSON.stringify(facts))
  killSelf() // 决策已提交：重启后 ticket 必须仍在，重放不重复建票
}

if (fault === 'outbox_after_begin' || fault === 'outbox_after_submit') {
  // 走完真实链路：接收 → 决策（确认回执入 Outbox）→ 派发时刻自毁
  const receipt = await channel.handler(inbound('crash-5'), { session_id: sessionId })
  facts.stages.push(`receipt:${receipt.status}`)
  writeFileSync(marker, JSON.stringify(facts))
  const decision = engine.decide('qq:v1:90000:group:20001:crash-5', { kind: 'accept', title: 'crash-5', scope: 's', reason: 'r' })
  // The Dialogue role composes the acknowledgement; the child queues it explicitly (same Outbox path).
  engine.reply({ purpose: 'acknowledgement', ticketId: decision.ticketId!, triggerId: 'qq:v1:90000:group:20001:crash-5', text: '收到' })
  facts.stages.push(`decision:${decision.ticketId}`)
  writeFileSync(marker, JSON.stringify(facts))
  for (const launch of launches.splice(0)) engine.assignmentStarted(launch[0], launch[1])
  // 等 Outbox 真正派发；send 桩在故障点自毁，正常情况下这里不该返回
  await new Promise(resolvePromise => setTimeout(resolvePromise, 3000))
  console.error('NO_CRASH'); process.exit(6)
}

if (fault === 'artifact_ready_pending' || fault === 'artifact_attempt_prepared' || fault === 'artifact_attempt_maysubmit') {
  // R3 崩溃窗口（真实进程）：direct 接受 → 带文档 Report（durable）→ 真实 ArtifactPort 封存 →
  // attempt 账本真实写入 → 在指定窗口自毁。父进程据此验证恢复语义（不重跑、不盲重发）。
  const receipt = await channel.handler(inbound('crash-6'), { session_id: sessionId })
  facts.stages.push(`receipt:${receipt.status}`)
  const decision = engine.decide('qq:v1:90000:group:20001:crash-6', { kind: 'accept', title: 'crash-6', scope: 's', reason: 'r', executionMode: 'direct' })
  const ticketId = decision.ticketId!
  facts.stages.push(`decision:${ticketId}:mode=${store.tickets.get(ticketId)!.assignments.at(-1)!.mode ?? 'legacy'}`)
  writeFileSync(marker, JSON.stringify(facts))
  const ticketNow = store.tickets.get(ticketId)!
  const assignmentNow = ticketNow.assignments.at(-1)!
  engine.report({ ticketId, assignmentId: assignmentNow.id, ownerEpoch: ticketNow.assignments.length },
    { state: 'ready', summary: 'done', reportRevision: 1, documentBody: '# crash window body' })
  facts.stages.push('report_committed')
  writeFileSync(marker, JSON.stringify(facts))
  // 原 ArtifactPort（非第二链）：捕获构造器注册的真实 artifact_publish handler 并经它发布
  // （封存 + 包构建 + onPublished 是同一条产品效果链，不在夹具里手搓）
  let publishHandler: ((payload: { ticketId: string; assignmentId?: string; mode: 'report' | 'status_only'; reason?: string }) => Promise<void>) | undefined
  const artifactEffects = { enqueue: () => {}, cancel: () => {}, idle: async () => {},
    handle: (_kind: string, run: (payload: never) => Promise<void>) => { publishHandler = run as never } }
  const artifacts = new Artifacts({ store, effects: artifactEffects as never, stateDir, now: () => new Date().toISOString(),
    workspaceOf: () => ticketNow.execution?.directory ?? '', limitsOf: () => ({ maxFilesPerTask: 32, maxTaskBytes: 52_428_800, archiveQuotaBytes: 1_073_741_824 }),
    authorizationHolds: () => true, onPublished: () => {} })
  if (publishHandler === undefined) { console.error('NO_PUBLISH_HANDLER'); process.exit(7) }
  await publishHandler({ ticketId, assignmentId: assignmentNow.id, mode: 'report' })
  facts.stages.push('artifact_published')
  writeFileSync(marker, JSON.stringify(facts))
  if (fault === 'artifact_ready_pending') {
    // 窗口：字节已封存、ready 尚未对外发布（等价于 ready 写之前崩溃）
    const manifestId = store.keys('artifact-manifest:')[0]!.slice('artifact-manifest:'.length)
    store.set(`artifact-publication:${manifestId}`, { manifest_id: manifestId, state: 'pending', at: new Date().toISOString() })
    facts.stages.push('publication_pending')
    writeFileSync(marker, JSON.stringify(facts))
    killSelf()
  }
  // attempt 窗口：真实 Outbox（效果队列不启动）+ 真实 attempt 账本写入
  const artifactOutboxEffects = new Effects(store, { claim: () => ({ set() {}, release() {}, get: () => undefined }) })
  const outbox2 = new Outbox({
    store,
    effects: artifactOutboxEffects,
    sources: {
      instance: <C extends Record<string, unknown>>(): SourceInstance<C> => ({ id: 'qq', kind: 'qq', enabled: true, config: {} as C }),
      channelAllowed: () => true,
      durable: () => true,
      artifactCapability: () => undefined,
      send: async (): Promise<'sent'> => 'sent',
    },
    commands: {} as Commands,
    paused: () => false,
  })
  const manifestId2 = store.keys('artifact-manifest:')[0]!.slice('artifact-manifest:'.length)
  const manifestValue = JSON.parse(store.db.prepare('SELECT value FROM kv WHERE key = ?').get(`artifact-manifest:${manifestId2}`)!.value as string) as { manifest_revision: number }
  const pkg = store.db.prepare('SELECT value FROM kv WHERE key = ?').get(`artifact-package:${manifestId2}`)!.value as string
  const packageInfo = JSON.parse(pkg) as { sha256: string; bytes: number; filename: string }
  const intentId = 'crash-6-file'
  outbox2.send({
    id: intentId,
    channel: { source: 'qq', thread: '20001', address: { kind: 'private', conversation_id: '10001' } },
    text: '', kind: 'notice', ticketId,
    execution: { ticketId, assignmentId: assignmentNow.id, ownerEpoch: ticketNow.assignments.length },
    artifact: { manifestId: manifestId2, manifestRevision: manifestValue.manifest_revision, packageArtifactId: 'pkg',
      bytes: packageInfo.bytes, packageSha256: packageInfo.sha256, filename: packageInfo.filename, deliveryKey: 'crash-6-dk', noticeKind: 'terminal' },
  })
  facts.stages.push('intent_recorded')
  writeFileSync(marker, JSON.stringify(facts))
  if (fault === 'artifact_attempt_prepared') {
    store.atomic(() => { store.deliveries.begin(intentId, { payloadSha256: packageInfo.sha256, targetDigest: 't' }) })
    facts.stages.push('attempt_prepared')
    writeFileSync(marker, JSON.stringify(facts))
    killSelf()
  }
  if (fault === 'artifact_attempt_maysubmit') {
    store.atomic(() => {
      const attemptId = store.deliveries.begin(intentId, { payloadSha256: packageInfo.sha256, targetDigest: 't' })
      if (attemptId !== undefined) store.deliveries.maySubmit(intentId, attemptId)
    })
    facts.stages.push('attempt_may_have_submitted')
    writeFileSync(marker, JSON.stringify(facts))
    killSelf()
  }
}

// 未匹配故障点：安静退出，由父测试判定
setTimeout(() => { console.error('UNKNOWN_FAULT'); process.exit(5) }, 5000)
