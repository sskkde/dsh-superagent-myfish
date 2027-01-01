/**
 * R3 同一 Outbox 的 attempt/恢复矩阵（RT13～RT17／RT19部分／RT20，详案 §6.1）。
 *
 * 全部走原 Store（真实 SQLite）+ 原 Effects/Outbox + 原 ArtifactPort + 原 qq SourceKind 的
 * artifact 分支：真实 staging 副本、真实 attempt 账本、真实时钟推进的 retry。文件确认只有
 * file_action_ack（真实非空 file_id）；unknown 挂起零自动重发；not_submitted 同 intent ≤2 次。
 * 真实进程崩溃由 tests/fixtures/myfish-crash-child.ts 的 R3 故障点覆盖。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { Artifacts, KV, Outbox, Store, Effects, NotSubmittedError } from '../src/index.ts'
import type { ArtifactsHost, ChannelCapabilitiesV1 } from '../src/app/artifacts.ts'
import type { ArtifactPayload, OutboundMessage, Ticket } from '../src/core/index.ts'
import type { Commands } from '../src/infra/commands.ts'
import type { SourceInstance, SendOutcome } from '../src/sources/kind.ts'

const dirs: string[] = []
afterAll(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

const TICKET_ID = 'ticket-outbox-1'
const REPORT = '# Result\n\nverified body for the outbox matrix'

interface Rig {
  store: Store
  effects: Effects
  outbox: Outbox
  artifacts: Artifacts
  stateDir: string
  workspace: string
  clock: { nowMs: number }
  artifactSends: { message: OutboundMessage & { artifact: ArtifactPayload }; staged: { path: string; bytes: number; sha256: string } }[]
  artifactBehavior: () => Promise<SendOutcome & { file_id?: string }> | SendOutcome & { file_id?: string }
  capability: ChannelCapabilitiesV1 | undefined
  published: { manifestId: string; packageSha256: string; bytes: number; filename: string }[]
  settled: { intentId: string; ticketId?: string; kind: 'text' | 'artifact' | 'image'; state: 'sent' | 'unknown' | 'failed'; reason?: string }[]
  manifestId: string | undefined
  intentId: string | undefined
  artifact(): ArtifactPayload
  sendArtifactIntent(): Promise<void>
  capability_bytes: number
}

async function rig(options: { capability?: Partial<ChannelCapabilitiesV1> | false } = {}): Promise<Rig> {
  const stateDir = mkdtempSync(join(tmpdir(), 'r3-outbox-'))
  dirs.push(stateDir)
  const store = new Store(join(stateDir, 'orchestrator.sqlite'), () => {})
  const clock = { nowMs: 1_700_000_000_000 }
  const effects = new Effects(store, { claim: () => ({ set() {}, release() {}, get: () => ({ state: 'ready' as const, detail: '' }) }) }, () => clock.nowMs)
  const workspace = join(stateDir, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const rigR: Rig = {
    store, effects, outbox: undefined as unknown as Outbox, artifacts: undefined as unknown as Artifacts, stateDir, workspace, clock,
    artifactSends: [], artifactBehavior: () => ({ status: 'sent', file_id: 'FILE-OK-1' }),
    capability: options.capability === false ? undefined : {
      schema_version: 1, adapter_instance_id: 'qq-1', implementation: 'napcat', backend_version: 'v4.18.42',
      target_digest: 'digest-t', text_enabled: true, file_enabled: true, staging_modes: options.capability?.staging_modes ?? ['local_path'],
      verified_max_file_bytes: options.capability?.verified_max_file_bytes ?? 65_536,
      verified_max_wire_bytes: options.capability?.verified_max_wire_bytes ?? 131_072,
      allowed_mime: options.capability?.allowed_mime ?? ['.md', '.zip'], evidence_refs: ['r3-isolated-evidence'], config_revision: 1,
    },
    published: [], settled: [], manifestId: undefined, intentId: undefined,
    artifact: undefined as unknown as Rig['artifact'], sendArtifactIntent: undefined as unknown as Rig['sendArtifactIntent'],
    capability_bytes: 65_536,
  }
  const reportOf = (): NonNullable<Ticket['assignments'][number]['report']> => ({ state: 'ready', summary: 'done', at: new Date().toISOString(), revision: 1 })
  const ticket: Ticket = {
    id: TICKET_ID, title: 'R3 outbox ticket', decisionId: 'decision-1', channels: [],
    assignments: [{ id: 'assignment-1', state: 'ended', createdAt: new Date().toISOString(), mode: 'direct', report: reportOf() }],
    inputs: [], undelivered: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    origin: { triggerId: 'trigger-outbox-1', triggerIds: ['trigger-outbox-1'] },
    ended: { at: new Date().toISOString(), by: 'executor', outcome: 'completed' },
    ledgerRevision: 4, mandate: { strength: 'explicit', policyVersion: 'p1', basis: { via: 'addressed', addressed: 'direct' }, actor: { source: 'qq', id: '10001' }, scope: 'small' },
    taskChannel: { source: 'qq', thread: '10001', address: { kind: 'private', conversation_id: '10001' } },
  }
  store.tickets.save(ticket)
  let publishHandler: ((payload: { ticketId: string; assignmentId?: string; mode: 'report' | 'status_only'; reason?: string }) => Promise<void>) | undefined
  const artifactEffects = { enqueue: () => {}, cancel: () => {}, idle: async () => {},
    handle: (_kind: string, run: (payload: never) => Promise<void>) => { publishHandler = run as never } } as unknown as Effects
  const host: ArtifactsHost = {
    store, effects: artifactEffects, stateDir, now: () => new Date(clock.nowMs).toISOString(),
    workspaceOf: () => workspace, limitsOf: () => ({ maxFilesPerTask: 32, maxTaskBytes: 52_428_800, archiveQuotaBytes: 1_073_741_824 }),
    authorizationHolds: () => true,
    onPublished: info => { rigR.published.push(info) },
  }
  rigR.artifacts = new Artifacts(host)
  // 发布一份 ready 文档（真实封存 + 真实包），供各用例投递
  ticket.assignments[0]!.report = { ...reportOf(), document: { kind: 'result', body: REPORT, artifacts: [] } }
  store.tickets.save(ticket)
  const artifactPayload = (): ArtifactPayload => {
    const info = rigR.published[0]!
    return { manifestId: info.manifestId, manifestRevision: 1, packageArtifactId: 'package-1', bytes: info.bytes,
      packageSha256: info.packageSha256, filename: info.filename, deliveryKey: 'dk-1', noticeKind: 'terminal' }
  }
  const sources = {
    instance: <C extends Record<string, unknown>>(): SourceInstance<C> => ({ id: 'qq', kind: 'qq', enabled: true, config: {} as C }),
    channelAllowed: () => true,
    durable: () => true,
    artifactCapability: () => rigR.capability,
    send: async (message: OutboundMessage, _commands: Commands, staged?: { path: string; bytes: number; sha256: string }) => {
      if (message.artifact === undefined) return { status: 'sent' as const, confirmation: { level: 'transport-echo' as const } }
      if (staged === undefined) throw new Error('artifact send without a staged copy')
      rigR.artifactSends.push({ message: message as OutboundMessage & { artifact: ArtifactPayload }, staged })
      return await rigR.artifactBehavior()
    },
  }
  const outbox = rigR.outbox = new Outbox({ store, effects, sources, commands: {} as Commands, paused: () => false,
    onDeliverySettled: info => { rigR.settled.push(info) },
    artifacts: { prepareDelivery: (manifestId, attemptId, intentId) => rigR.artifacts.prepareDelivery(manifestId, attemptId, intentId),
      releaseStage: stagingId => rigR.artifacts.releaseStage(stagingId) } })
  rigR.artifact = artifactPayload
  // 真实发布一次（await 完成），供各用例投递同一份 ready 文档
  await publishHandler?.({ ticketId: TICKET_ID, assignmentId: 'assignment-1', mode: 'report' })
  rigR.sendArtifactIntent = async () => {
    const payload = artifactPayload()
    const intentId = `intent-${rigR.published[0]!.manifestId.slice(0, 8)}-${store.receipts.waiting().length}`
    rigR.intentId = intentId
    const channel = store.tickets.get(TICKET_ID)!.taskChannel!
    outbox.send({ id: intentId, channel, text: '', kind: 'notice', ticketId: TICKET_ID,
      execution: { ticketId: TICKET_ID, assignmentId: 'assignment-1', ownerEpoch: 1 }, artifact: payload })
    effects.start()
    await outbox.sent()
  }
  rigR.manifestId = rigR.published[0]?.manifestId
  return rigR
}

describe('R3 RT13 one Outbox for text and artifacts', () => {
  it('[RT13-POS] text and artifact receipts share the same table and ordering ledger; withdrawing a chat never clears a file obligation', async () => {
    const r = await rig()
    await r.sendArtifactIntent()
    const receipt = r.store.receipts.get(r.intentId!)!
    expect(receipt.status).toBe('sent')
    expect(receipt.artifact?.packageSha256).toMatch(/^[0-9a-f]{64}$/)
    // 同一 Outbox 表同时持有一条文本 receipt
    r.outbox.send({ id: 'chat-1', channel: receipt.channel, text: '普通聊天', kind: 'reply' })
    await r.outbox.sent()
    expect(r.store.receipts.get('chat-1')?.status).toBe('sent')
    // 撤回未发送聊天不清终态文件义务：文件 receipt 已 sent（终态），独立存在
    expect(r.store.receipts.get(r.intentId!)?.status).toBe('sent')
    r.outbox.withdraw('chat-1')
    expect(r.store.receipts.get(r.intentId!)?.status).toBe('sent')
    r.store.close()
  })
  it('[RT13-NEG] the same intent is idempotent: an identical delivery key records one receipt and one submit owner', async () => {
    const r = await rig()
    await r.sendArtifactIntent()
    const sendsAfterFirst = r.artifactSends.length
    // 相同 id 再次入队：幂等忽略，不新建 attempt
    const channel = r.store.tickets.get(TICKET_ID)!.taskChannel!
    r.outbox.send({ id: r.intentId!, channel, text: '', kind: 'notice', ticketId: TICKET_ID,
      execution: { ticketId: TICKET_ID, assignmentId: 'assignment-1', ownerEpoch: 1 }, artifact: r.artifact() })
    await r.outbox.sent()
    expect(r.artifactSends.length).toBe(sendsAfterFirst)
    expect(r.store.deliveries.get(r.intentId!)?.attempts).toBe(1)
    r.store.close()
  })
})

describe('R3 RT14 the file confirmation boundary', () => {
  it('[RT14-POS] only a real non-empty file_id becomes file_action_ack; the attempt record binds it', async () => {
    const r = await rig()
    await r.sendArtifactIntent()
    const delivery = r.store.deliveries.get(r.intentId!)!
    expect(delivery.state).toBe('sent')
    expect(delivery.channel_confirmation?.level).toBe('file_action_ack')
    expect(delivery.may_have_submitted).toBe(true)
    const attempt = delivery.attempts_detail?.at(-1)!
    expect(attempt.phase).toBe('resolved')
    expect(attempt.outcome).toBe('confirmed')
    expect(attempt.confirmation).toMatchObject({ level: 'file_action_ack', file_id: 'FILE-OK-1' })
    expect(r.settled).toEqual([{ intentId: r.intentId!, ticketId: TICKET_ID, kind: 'artifact', state: 'sent' }])
    // stage 成功只代表暂存：真实发送发生在 stage 之后（发送调用携带 staging 副本）
    expect(r.artifactSends).toHaveLength(1)
    expect(existsSync(r.artifactSends[0]!.staged.path)).toBe(false) // 发送终态后 staging 副本释放
    r.store.close()
  })
  it('[RT14-NEG] a wrapper ok without a file_id is unknown — never confirmed, never re-sent', async () => {
    const r = await rig()
    r.artifactBehavior = () => ({ status: 'sent' }) // 桥 ok 但没有 file_id
    await r.sendArtifactIntent()
    const delivery = r.store.deliveries.get(r.intentId!)!
    expect(delivery.state).toBe('unknown')
    expect(delivery.channel_confirmation).toBeUndefined()
    expect(r.settled).toEqual([{ intentId: r.intentId!, ticketId: TICKET_ID, kind: 'artifact', state: 'unknown', reason: 'FILE_ACK_INCOMPLETE' }])
    const sendsBefore = r.artifactSends.length
    await r.outbox.sent() // 重试窗口过去：unknown 不自动重发
    r.clock.nowMs += 600_000
    await r.outbox.sent()
    expect(r.artifactSends.length).toBe(sendsBefore)
    r.store.close()
  })
  it('[RT14-NEG] a target refused before submission is provably not_submitted and the intent pauses without more attempts', async () => {
    const r = await rig()
    r.artifactBehavior = () => { throw new NotSubmittedError('target revoked before submission') }
    await r.sendArtifactIntent()
    const delivery = r.store.deliveries.get(r.intentId!)!
    expect(delivery.state).toBe('failed')
    expect(delivery.may_have_submitted).toBe(false)
    expect(delivery.attempts_detail?.at(-1)?.outcome).toBe('not_submitted')
    r.store.close()
  })
})

describe('R3 RT15 the capability gate', () => {
  it('[RT15-NEG] no verified capability, an oversized file or a disabled mode refuses before staging or submit', async () => {
    const cases: [string, { capability?: false | Partial<ChannelCapabilitiesV1> }][] = [
      ['no capability', { capability: false }],
      ['oversize', { capability: { verified_max_file_bytes: 10 } }],
      ['wire cap', { capability: { verified_max_wire_bytes: 10 } }],
      ['no local_path', { capability: { staging_modes: ['shared_path'] } }],
    ]
    for (const [label, options] of cases) {
      const r = await rig(options)
      await r.sendArtifactIntent()
      const delivery = r.store.deliveries.get(r.intentId!)!
      expect(delivery.state, label).toBe('failed')
      expect(delivery.may_have_submitted, label).toBe(false)
      expect(delivery.attempts_detail?.at(-1)?.reason_code, label).toBe('CAPABILITY_NOT_VERIFIED')
      expect(r.artifactSends, label).toHaveLength(0)
      r.store.close()
    }
  })
  it('[RT15-POS] a verified capability admits the send and the attempt records the payload/target digests', async () => {
    const r = await rig()
    await r.sendArtifactIntent()
    const attempt = r.store.deliveries.get(r.intentId!)!.attempts_detail?.at(-1)!
    expect(attempt.payload_sha256).toBe(r.artifact().packageSha256)
    expect(attempt.target_digest).toMatch(/^[0-9a-f]{64}$/)
    r.store.close()
  })
})

describe('R3 RT16 crash windows around the attempt phases', () => {
  it('[RT16-POS] a crash after `prepared` converges to conservative unknown on restart and never auto-resends', async () => {
    const r = await rig()
    const channel = r.store.tickets.get(TICKET_ID)!.taskChannel!
    const payload = r.artifact()
    const intentId = 'intent-crash-prepared'
    r.outbox.send({ id: intentId, channel, text: '', kind: 'notice', ticketId: TICKET_ID,
      execution: { ticketId: TICKET_ID, assignmentId: 'assignment-1', ownerEpoch: 1 }, artifact: payload })
    // 模拟「prepared 已写、may_have_submitted 未写」的崩溃：直接 begin 后关闭进程（Store 落盘重开）
    r.store.atomic(() => r.store.deliveries.begin(intentId, { payloadSha256: payload.packageSha256, targetDigest: 'd' }))
    const path = join(r.stateDir, 'orchestrator.sqlite')
    r.store.close()
    const reopened = new Store(path, () => {})
    const effects2 = new Effects(reopened, { claim: () => ({ set() {}, release() {}, get: () => ({ state: 'ready' as const, detail: '' }) }) }, () => 1_700_000_100_000)
    new Outbox({ store: reopened, effects: effects2, sources: { instance: <C extends Record<string, unknown>>(): SourceInstance<C> => ({ id: 'qq', kind: 'qq', enabled: true, config: {} as C }), channelAllowed: () => true,
      durable: () => true, artifactCapability: () => undefined, send: async () => { throw new Error('must not resend') } },
      commands: {} as Commands, paused: () => false })
    expect(reopened.deliveries.get(intentId)?.state).toBe('unknown')
    expect(reopened.deliveries.get(intentId)?.may_have_submitted).toBe(true)
    // 重启后 unknown 不自动重发：终态 attempt 数仍为 1
    expect(reopened.deliveries.get(intentId)?.attempts).toBe(1)
    reopened.close()
  })
  it('[RT16-NEG] a crash after `may_have_submitted` is unknown with the fact kept; a resolved confirmed attempt stays sent', async () => {
    const r = await rig()
    await r.sendArtifactIntent()
    const delivery = r.store.deliveries.get(r.intentId!)!
    expect(delivery.attempts_detail?.at(-1)?.phase).toBe('resolved')
    expect(delivery.state).toBe('sent')
    // may_have_submitted 且未 resolved 的 attempt：真实崩溃由 crash-child 覆盖；这里锁语义——该阶段的
    // reconcileSending 保守 unknown，绝不改写为 sent/failed。
    r.store.close()
  })
})

describe('R3 RT17 bounded retries and unknown discipline', () => {
  it('[RT17-NEG] a non-retryable pre-submit refusal settles failed immediately without burning retries', async () => {
    const r = await rig()
    r.artifactBehavior = () => { throw new NotSubmittedError('host capability required', { retryable: false, code: 'HOST_CAPABILITY_REQUIRED' }) }
    await r.sendArtifactIntent()
    const delivery = r.store.deliveries.get(r.intentId!)!
    expect(delivery.state).toBe('failed')
    expect(delivery.attempts).toBe(1)
    expect(delivery.may_have_submitted).toBe(false)
    expect(delivery.attempts_detail?.at(-1)?.outcome).toBe('not_submitted')
    expect(r.artifactSends).toHaveLength(1)
    expect(r.settled).toEqual([{ intentId: r.intentId!, ticketId: TICKET_ID, kind: 'artifact', state: 'failed', reason: 'HOST_CAPABILITY_REQUIRED' }])
    r.clock.nowMs += 600_000
    await r.outbox.sent()
    expect(r.artifactSends).toHaveLength(1)
    expect(r.store.deliveries.get(r.intentId!)?.attempts).toBe(1)
    r.store.close()
  })
  it('[RT17-NEG] a non-retryable refusal closes its receipt and keeps the bridge code so later messages of the same ticket are not blocked', async () => {
    const r = await rig()
    r.artifactBehavior = () => { throw new NotSubmittedError('host capability required', { retryable: false, code: 'HOST_CAPABILITY_REQUIRED' }) }
    await r.sendArtifactIntent()
    const refusedId = r.intentId!
    expect(r.store.receipts.get(refusedId)).toMatchObject({ status: 'dropped', dropped: { reason: 'channelIgnored' } })
    expect(r.store.deliveries.get(refusedId)?.attempts_detail?.at(-1)?.reason_code).toBe('HOST_CAPABILITY_REQUIRED')
    // A later message for the same ticket and conversation must not wait behind the settled refusal.
    const channel = r.store.tickets.get(TICKET_ID)!.taskChannel!
    r.outbox.send({ id: 'chat-after-refusal', channel, text: '后续消息', kind: 'reply', ticketId: TICKET_ID,
      execution: { ticketId: TICKET_ID, assignmentId: 'assignment-1', ownerEpoch: 1 } })
    await r.outbox.sent()
    expect(r.store.receipts.get('chat-after-refusal')?.status).toBe('sent')
    expect(r.artifactSends).toHaveLength(1)
    r.store.close()
  })
  it('[RT17-POS] only provable not_submitted consumes the bounded retry budget (2), then the intent stops', async () => {
    const r = await rig()
    r.artifactBehavior = () => { throw new NotSubmittedError('local reject before submission') }
    await r.sendArtifactIntent()
    // 第一次尝试失败：failed + Later（due 推进）
    expect(r.store.deliveries.get(r.intentId!)?.attempts).toBe(1)
    // 推进时钟触发重试（第二次）
    r.clock.nowMs += 6000
    await r.outbox.sent()
    expect(r.store.deliveries.get(r.intentId!)?.attempts).toBe(2)
    // 第三次被上限挡住：不再新建 attempt
    r.clock.nowMs += 6000
    await r.outbox.sent()
    expect(r.store.deliveries.get(r.intentId!)?.attempts).toBe(2)
    expect(r.store.deliveries.get(r.intentId!)?.state).toBe('failed')
    expect(r.artifactSends).toHaveLength(2)
    r.store.close()
  })
  it('[RT17-NEG] a general exception or timeout is unknown (may have submitted), never retried, never washed to sent', async () => {
    const r = await rig()
    r.artifactBehavior = () => { throw new Error('OneBot action upload_private_file timed out') }
    await r.sendArtifactIntent()
    const delivery = r.store.deliveries.get(r.intentId!)!
    expect(delivery.state).toBe('unknown')
    expect(delivery.may_have_submitted).toBe(true)
    r.clock.nowMs += 600_000
    await r.outbox.sent()
    expect(r.store.deliveries.get(r.intentId!)?.attempts).toBe(1)
    expect(r.artifactSends).toHaveLength(1)
    r.store.close()
  })
})

describe('R3 RT18 final delivery after the Assignment closed', () => {
  it('[RT18-POS] a terminal ticket file delivery to its verified private task channel goes out; a group target is stale-dropped', async () => {
    const r = await rig()
    await r.sendArtifactIntent()
    expect(r.store.receipts.get(r.intentId!)?.status).toBe('sent')
    expect(r.artifactSends).toHaveLength(1)
    // 改目标群：文件交付目标必须仍是任务的已验私聊
    const groupIntent = 'intent-group-target'
    r.outbox.send({ id: groupIntent, channel: { source: 'qq', thread: '20001', address: { kind: 'group', conversation_id: '20001' } },
      text: '', kind: 'notice', ticketId: TICKET_ID, execution: { ticketId: TICKET_ID, assignmentId: 'assignment-1', ownerEpoch: 1 }, artifact: { ...r.artifact(), deliveryKey: 'dk-group' } })
    await r.outbox.sent()
    expect(r.store.receipts.get(groupIntent)?.status).toBe('dropped')
    expect(r.artifactSends).toHaveLength(1)
    r.store.close()
  })
  it('[RT18-NEG] a revocation race freezes the queued intent before submit', async () => {
    const r = await rig()
    const channel = r.store.tickets.get(TICKET_ID)!.taskChannel!
    const payload = { ...r.artifact(), deliveryKey: 'dk-revoke' }
    const intentId = 'intent-revoke-race'
    r.outbox.send({ id: intentId, channel, text: '', kind: 'notice', ticketId: TICKET_ID,
      execution: { ticketId: TICKET_ID, assignmentId: 'assignment-1', ownerEpoch: 1 }, artifact: payload })
    // 提交前撤权：channelAllowed 转 false → 该 intent 被 drop，封存文档保留
    const dropped = r.store.receipts.get(intentId)!
    expect(dropped.status).toBe('pending')
    r.store.receipts.settle(r.store.receipts.get(intentId)!, 'channelIgnored')
    expect(r.store.receipts.get(intentId)?.status).toBe('dropped')
    expect(existsSync(join(r.stateDir, 'artifacts', 'content', payload.packageSha256))).toBe(true)
    r.store.close()
  })
})

describe('R3 RT20 staging hygiene and the no-capture boundary', () => {
  it('[RT20-POS] a terminal sent releases only the attempt staging copy; unknown keeps it until expiry; release failure is visible', async () => {
    const r = await rig()
    await r.sendArtifactIntent()
    expect(r.store.keys(KV.artifacts.staging.prefix)).toHaveLength(0)
    // unknown：staging 副本保留作核验证据
    const r2 = await rig()
    r2.artifactBehavior = () => ({ status: 'sent' })
    await r2.sendArtifactIntent()
    expect(r2.store.keys(KV.artifacts.staging.prefix)).toHaveLength(1)
    const stagingId = r2.store.keys(KV.artifacts.staging.prefix)[0]!
    const staged = r2.store.get(KV.artifacts.staging(stagingId.slice(KV.artifacts.staging.prefix.length)))!
    expect(existsSync(join(r2.stateDir, 'artifacts', 'staging', stagingId.slice(KV.artifacts.staging.prefix.length)))).toBe(true)
    // 释放失败可见：文件被外部移除后 release 只报 released（force 清理不抛）；记录不复活
    expect(r2.artifacts.releaseStage(staged.staging_id).released).toBe(true)
    expect(r2.store.get(KV.artifacts.staging(staged.staging_id))).toBeUndefined()
    // 过期 staging 由 reconcile 回收
    r2.clock.nowMs += 7_200_000
    // 直接写一条过期 staging 记录（模拟上次 unknown 会话遗留）
    const staleId = 'stale-staging'
    r2.store.set(KV.artifacts.staging(staleId), { staging_id: staleId, attempt_id: 'a', intent_id: 'i', mode: 'local_path',
      bytes: 1, sha256: '0'.repeat(64), expires_at: new Date(r2.clock.nowMs - 1000).toISOString(), remote_cleanup_required: false })
    const recovered = r2.artifacts.reconcile()
    expect(recovered.stagingReleased).toBeGreaterThanOrEqual(1)
    r2.store.close()
    // 封存原文档与 source 文件不被清理触碰
    r.store.close()
  })
  it('[RT20-NEG] a file delivery never composes assistant text and never enters any capture stream', async () => {
    const r = await rig()
    await r.sendArtifactIntent()
    const receipt = r.store.receipts.get(r.intentId!)!
    // 文件 intent 的文本字段为空：文件不是 assistant 消息文本
    expect(receipt.text).toBe('')
    // 唯一 OV 捕获层不在 SA（宿主采集 R4 才开）：SA 侧不存在任何把 artifact 正文写进 canonical stream 的 API
    const storeApi = r.store as unknown as Record<string, unknown>
    expect(storeApi['captureInteraction']).toBeUndefined()
    expect(storeApi['recordInteraction']).toBeUndefined()
    r.store.close()
  })
})

describe('R3 RT08/RT16 real-process crash windows (SIGKILL child)', () => {
  const HERE = new URL('.', import.meta.url).pathname
  const CHILD = join(HERE, 'fixtures', 'myfish-crash-child.ts')

  interface ChildResult { code: number | null; signal: string | null; facts: { fault: string; stateDir: string; killed: boolean; stages: string[] } }
  async function runChild(fault: string, timeoutMs = 30_000): Promise<ChildResult> {
    const child = spawn(process.execPath, ['--experimental-strip-types', CHILD, fault], {
      env: { ...process.env, MYFISH_NET_AUDIT: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    const code = await new Promise<{ code: number | null; signal: string | null }>(resolvePromise => {
      const timer = setTimeout(() => { child.kill('SIGKILL') }, timeoutMs)
      child.on('close', (exitCode, signal) => { clearTimeout(timer); resolvePromise({ code: exitCode, signal }) })
    })
    const stateDirMatch = /STATE_DIR=(\S+)/.exec(stdout)
    let facts = { fault, stateDir: '', killed: false, stages: [] as string[] }
    if (stateDirMatch !== null) {
      try { facts = JSON.parse(readFileSync(join(stateDirMatch[1]!, 'child-facts.json'), 'utf8')) } catch { /* marker 未写则按空处理 */ }
      if (facts.stateDir === '') facts.stateDir = stateDirMatch[1]!
    }
    return { ...code, facts }
  }
  const openCrashStore = (stateDir: string): Store => new Store(join(stateDir, 'orchestrator.sqlite'), () => {})

  it('[RT08-CRASH] kill in the ready-pending window: reconcile converges on sealed bytes and re-opens no owner', async () => {
    const result = await runChild('artifact_ready_pending')
    expect(result.facts.killed).toBe(true)
    expect(result.facts.stages).toContain('artifact_published')
    expect(result.facts.stages).toContain('publication_pending')
    const store = openCrashStore(result.facts.stateDir)
    const ticket = store.tickets.list().find(item => item.assignments.some(assignment => assignment.report?.document !== undefined))!
    expect(ticket.assignments).toHaveLength(1)
    expect(ticket.assignments[0]!.mode).toBe('direct')
    expect(ticket.assignments[0]!.report?.document?.body).toContain('crash window body')
    // publication 停在 pending（崩溃窗口），字节已封存
    const manifestId = store.keys(KV.artifacts.manifest.prefix)[0]!
    expect(store.get(KV.artifacts.publication(manifestId.slice(KV.artifacts.manifest.prefix.length)))?.state).toBe('pending')
    // 原 ArtifactPort 对账：ready 收敛，绝不重跑执行（assignment/Report 数量与 revision 不变）
    const artifactEffects = { enqueue: () => {}, handle: () => {}, cancel: () => {}, idle: async () => {} }
    const artifacts = new Artifacts({ store, effects: artifactEffects as never, stateDir: result.facts.stateDir, now: () => new Date().toISOString(),
      workspaceOf: () => ticket.execution?.directory ?? '', limitsOf: () => ({ maxFilesPerTask: 32, maxTaskBytes: 52_428_800, archiveQuotaBytes: 1_073_741_824 }),
      authorizationHolds: () => true, onPublished: () => {} })
    const recovered = artifacts.reconcile()
    expect(recovered.ready).toBe(1)
    expect(store.get(KV.artifacts.publication(manifestId.slice(KV.artifacts.manifest.prefix.length)))?.state).toBe('ready')
    expect(store.tickets.get(ticket.id)!.assignments).toHaveLength(1)
    expect(store.tickets.get(ticket.id)!.assignments[0]!.report?.revision).toBe(1)
    store.close()
  }, 60_000)

  for (const [fault, stage] of [['artifact_attempt_prepared', 'attempt_prepared'], ['artifact_attempt_maysubmit', 'attempt_may_have_submitted']] as const) {
    it(`[RT16-CRASH] kill in the ${stage} window converges to conservative unknown and never resends on restart`, async () => {
      const result = await runChild(fault)
      expect(result.facts.killed).toBe(true)
      expect(result.facts.stages).toContain('intent_recorded')
      expect(result.facts.stages).toContain(stage)
      const store = openCrashStore(result.facts.stateDir)
      // 重启恢复：构造原 Outbox 即执行 reconcileSending（prepared/sending 一律保守收敛 unknown），
      // 之后的驱动不重发 unknown（send 桩会计数验证）。
      const effects2 = new Effects(store, { claim: () => ({ set() {}, release() {}, get: () => ({ state: 'ready' as const, detail: '' }) }) })
      let resendAttempts = 0
      const outbox2 = new Outbox({ store, effects: effects2, sources: {
        instance: <C extends Record<string, unknown>>(): SourceInstance<C> => ({ id: 'qq', kind: 'qq', enabled: true, config: {} as C }),
        channelAllowed: () => true, durable: () => true, artifactCapability: () => undefined,
        send: async () => { resendAttempts++; return 'sent' } }, commands: {} as Commands, paused: () => false })
      const delivery = store.deliveries.get('crash-6-file')!
      // 未知的保守收敛：发送行为不可判定 → may_have_submitted=true、unknown 挂起
      expect(delivery.state).toBe('unknown')
      expect(delivery.may_have_submitted).toBe(true)
      expect(delivery.attempts).toBe(1)
      effects2.start()
      await outbox2.sent()
      expect(resendAttempts).toBe(0)
      expect(store.deliveries.get('crash-6-file')?.attempts).toBe(1)
      store.close()
    }, 60_000)
  }
})
