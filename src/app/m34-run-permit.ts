/**
 * M34 单任务批次许可（R3 SnowLuma 接入与收口详案 §5.3）：原 Store/KV 内的一条授权控制记录，
 * 不是第二任务状态机。它只保存许可事实（账号/目标、获准输入、截止、trigger/ticket/artifact
 * 绑定与关闭标记）；任何消费都同时读取原 Ticket/Assignment/Outbox 当前事实，attempt 计数
 * 永远以原 delivery ledger 为准，本模块不复制任务执行态、attempt 或发送账。
 *
 * 全局 `paused=true` 全程保持。许可只在全新空任务 namespace 启用（认领时复核无旧 Ticket/
 * 待发 receipt/Effect，发现旧记录拒绝且不清空）；armed 许可且 bot/owner/recipient/输入
 * sha256 精确匹配的唯一入站在接收事务内原子认领，获得窄的有效运行视图；其余一切保持
 * POLICY_PAUSED。attempt 一次后无论结果如何许可关闭（closed 终态），重启只恢复同一事实。
 */
import { createHash } from 'node:crypto'
import { KV } from '../kv.ts'
import type { Store } from './store.ts'
import type { OutboundMessage } from '../core/index.ts'

/** 单条许可记录（V1）：字段集合封闭，新字段必须升 version，不得夹带。 */
export interface M34RunPermitV1 {
  readonly schema: 'm34-permit'
  readonly version: 1
  /** 每次原子更新 +1 的单调修订号（CAS 乐观锁的读侧对照）。 */
  readonly revision: number
  readonly permit_id: string
  /** J0 整体开工授权引用（联合方案三文 SHA-256＋批次 ref），与 freeze 输入一致。 */
  readonly j0_authority_ref: string
  readonly plan_hashes: readonly string[]
  /** 仓 → 工作树 manifest SHA-256（J-SL01 冻结的 candidate）。 */
  readonly candidate_hashes: Readonly<Record<string, string>>
  /** 隔离 profile 配置 revision（批内冻结 sha256）。 */
  readonly config_revision: string
  readonly bot: string
  readonly owner: string
  readonly recipient: string
  /** 获准固定低风险输入的 SHA-256（唯一匹配的入站正文）。 */
  readonly expected_input_sha256: string
  readonly execution_mode: 'direct'
  readonly tool_profile_hash: string
  /** 固定假模型绑定描述（隔离实例唯一模型面），M35 证据对照用。 */
  readonly fake_model_binding: string
  /** J0 有效窗口的绝对截止（ISO）；过期后仅存"仍全局暂停"状态。 */
  readonly deadline_at: string
  readonly armed_at: string
  readonly status: 'armed' | 'claimed' | 'closed'
  readonly claimed_at?: string
  /** 原子认领的唯一入站 event_key；第二条非控制输入不启新任务。 */
  readonly trigger_ref?: string
  /** 原 Engine 创建 Ticket 后一次绑定的票号；用户/模型自填的 ticket_id 不获准。 */
  readonly ticket_ref?: string
  /** Artifact 封存后机器一次绑定的交付义务事实（与 Outbox intent/delivery ledger 对账）。 */
  readonly artifact_binding?: M34ArtifactBinding
  readonly closed_at?: string
  readonly closed_reason?: string
}

export interface M34ArtifactBinding {
  readonly intent_id: string
  readonly manifest_id: string
  readonly manifest_revision: number
  readonly package_sha256: string
  readonly bytes: number
  readonly mime: string
  readonly filename: string
  readonly delivery_key: string
  readonly target_digest: string
}

const HEX64 = /^[0-9a-f]{64}$/
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/

const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.trim() !== ''

/** 严格结构校验（fail-closed）：任何字段缺失/形状不符/状态-字段组合矛盾都返回 undefined。 */
export function parseM34RunPermit(value: unknown): M34RunPermitV1 | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const p = value as Record<string, unknown>
  if (p.schema !== 'm34-permit' || p.version !== 1) return undefined
  if (typeof p.revision !== 'number' || !Number.isSafeInteger(p.revision) || p.revision < 1) return undefined
  for (const field of ['permit_id', 'j0_authority_ref', 'config_revision', 'bot', 'owner', 'recipient',
    'tool_profile_hash', 'fake_model_binding', 'deadline_at', 'armed_at'] as const) {
    if (!nonEmpty(p[field])) return undefined
  }
  if (!Array.isArray(p.plan_hashes) || p.plan_hashes.length === 0 || !p.plan_hashes.every(item => nonEmpty(item) && HEX64.test(item))) return undefined
  if (p.candidate_hashes === null || typeof p.candidate_hashes !== 'object' || Array.isArray(p.candidate_hashes)) return undefined
  if (!Object.values(p.candidate_hashes).every(item => nonEmpty(item))) return undefined
  if (!nonEmpty(p.expected_input_sha256) || !HEX64.test(p.expected_input_sha256)) return undefined
  if (p.execution_mode !== 'direct') return undefined
  if (!nonEmpty(p.deadline_at) || !ISO_TIME.test(p.deadline_at) || Number.isNaN(Date.parse(p.deadline_at))) return undefined
  if (!nonEmpty(p.armed_at) || !ISO_TIME.test(p.armed_at)) return undefined
  if (p.status !== 'armed' && p.status !== 'claimed' && p.status !== 'closed') return undefined
  if (p.status !== 'armed' && (!nonEmpty(p.claimed_at) || !nonEmpty(p.trigger_ref))) return undefined
  if (p.status === 'closed' && (!nonEmpty(p.closed_at) || !nonEmpty(p.closed_reason))) return undefined
  let artifact: M34ArtifactBinding | undefined
  if (p.artifact_binding !== undefined) {
    const a = p.artifact_binding as Record<string, unknown>
    for (const field of ['intent_id', 'manifest_id', 'delivery_key', 'mime', 'filename', 'target_digest'] as const) {
      if (!nonEmpty(a[field])) return undefined
    }
    if (typeof a.manifest_revision !== 'number' || !Number.isSafeInteger(a.manifest_revision) || a.manifest_revision < 1) return undefined
    if (!nonEmpty(a.package_sha256) || !HEX64.test(a.package_sha256)) return undefined
    if (typeof a.bytes !== 'number' || !Number.isSafeInteger(a.bytes) || a.bytes <= 0) return undefined
    artifact = a as unknown as M34ArtifactBinding
  }
  return { ...(p as unknown as M34RunPermitV1), ...(artifact === undefined ? {} : { artifact_binding: artifact }) }
}

/** 获准固定输入的正文摘要（QQ 通道入站正文按 UTF-8 原文计算）。 */
export function sha256OfText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** 窄的有效运行视图判定：armed 且五元组（bot/owner/recipient/输入摘要/截止）全部精确匹配。 */
export function m34InboundView(permit: M34RunPermitV1 | undefined,
  probe: { bot_id: number; actor_id: string; conversation_id: string; text: string; nowMs: number }):
  { ok: true; permit_id: string } | { ok: false; code: string } {
  if (permit === undefined) return { ok: false, code: 'M34_NO_PERMIT' }
  if (permit.status !== 'armed') return { ok: false, code: 'M34_PERMIT_NOT_ARMED' }
  if (probe.nowMs >= Date.parse(permit.deadline_at)) return { ok: false, code: 'M34_PERMIT_EXPIRED' }
  if (permit.bot !== String(probe.bot_id) || permit.owner !== probe.actor_id || permit.recipient !== probe.conversation_id) {
    return { ok: false, code: 'M34_TARGET_MISMATCH' }
  }
  if (sha256OfText(probe.text) !== permit.expected_input_sha256) return { ok: false, code: 'M34_INPUT_MISMATCH' }
  return { ok: true, permit_id: permit.permit_id }
}

/**
 * 原子认领（在调用方的接收事务内）：armed → claimed 并绑定唯一 trigger_ref。
 * namespace 复核（无旧 Ticket/待发 receipt/Effect 行）在此执行——发现旧记录拒绝且不清空；
 * evals 不检查，因为 paused-从不启动的 namespace 里不可能存在已启动的 Eval。
 * 已 claimed 到同一 trigger 是幂等重放；claimed 到不同 trigger 拒绝（第二条不启新任务）。
 */
export function claimM34RunPermit(store: Store, triggerRef: string): { ok: true } | { ok: false; code: string } {
  const permit = parseM34RunPermit(store.get(KV.m34.permit))
  if (permit === undefined) return { ok: false, code: 'M34_NO_PERMIT' }
  if (store.tickets.list().length > 0 || store.receipts.waiting().length > 0) return { ok: false, code: 'M34_NAMESPACE_NOT_EMPTY' }
  if ((store.db.prepare('SELECT COUNT(*) AS n FROM effect').get() as { n: number } | undefined)?.n) return { ok: false, code: 'M34_NAMESPACE_NOT_EMPTY' }
  if (permit.status === 'claimed') return permit.trigger_ref === triggerRef ? { ok: true } : { ok: false, code: 'M34_ALREADY_CLAIMED' }
  if (permit.status === 'closed') return { ok: false, code: 'M34_PERMIT_CLOSED' }
  if (Date.now() >= Date.parse(permit.deadline_at)) return { ok: false, code: 'M34_PERMIT_EXPIRED' }
  store.set(KV.m34.permit, { ...permit, revision: permit.revision + 1, status: 'claimed',
    claimed_at: new Date().toISOString(), trigger_ref: triggerRef })
  return { ok: true }
}

/** 原 Engine 创建 Ticket 后一次绑定票号（CAS：只认当前 trigger 绑定；已有绑定一致则幂等）。 */
export function bindM34Ticket(store: Store, triggerRef: string, ticketId: string): boolean {
  const permit = parseM34RunPermit(store.get(KV.m34.permit))
  if (permit === undefined || permit.status !== 'claimed' || permit.trigger_ref !== triggerRef) return false
  if (permit.ticket_ref !== undefined) return permit.ticket_ref === ticketId
  store.set(KV.m34.permit, { ...permit, revision: permit.revision + 1, ticket_ref: ticketId })
  return true
}

/** Artifact 封存后机器一次绑定交付义务事实（CAS once；重复绑定仅值完全一致才幂等通过）。 */
export function bindM34Artifact(store: Store, binding: M34ArtifactBinding): boolean {
  const permit = parseM34RunPermit(store.get(KV.m34.permit))
  if (permit === undefined || permit.status !== 'claimed' || permit.ticket_ref === undefined) return false
  if (permit.artifact_binding !== undefined) {
    return JSON.stringify(permit.artifact_binding) === JSON.stringify(binding)
  }
  store.set(KV.m34.permit, { ...permit, revision: permit.revision + 1, artifact_binding: binding })
  return true
}

/** 一次 attempt 结束后无论结果如何关闭许可（closed 终态；重复关闭幂等保留首个原因）。 */
export function closeM34RunPermit(store: Store, reason: string): boolean {
  const permit = parseM34RunPermit(store.get(KV.m34.permit))
  if (permit === undefined) return false
  if (permit.status === 'closed') return true
  store.set(KV.m34.permit, { ...permit, revision: permit.revision + 1, status: 'closed',
    closed_at: new Date().toISOString(), closed_reason: reason.slice(0, 200) })
  return true
}

/** 许可存续（armed/claimed 且未过期）；closed/过期后运行视图只剩"仍全局暂停"。 */
export function m34PermitActive(store: Pick<Store, 'get'>, nowMs = Date.now()): boolean {
  const permit = parseM34RunPermit(store.get(KV.m34.permit))
  return permit !== undefined && permit.status !== 'closed' && nowMs < Date.parse(permit.deadline_at)
}

/** 交付目标摘要，与 Outbox attempt 行写入的 `target_digest` 同公式（契约 §8.1）。 */
export function deliveryTargetDigest(channel: OutboundMessage['channel']): string {
  return createHash('sha256').update(`${channel.source}:${channel.address.kind}:${channel.address.conversation_id}:${channel.thread}`, 'utf8').digest('hex')
}

/**
 * Effects dispatch 的 permit 过滤（在真实执行入口生效，不是事后检查）：许可存续时只放行
 * 绑定 ticket 的 report 发布行与绑定 artifact intent 的 reply 行；未绑定工作一律滞留，
 * armed/closed/过期阶段一行都不放行。无许可记录时 active()=false，行为与原 dispatch 完全一致。
 */
export interface M34EffectGate {
  active(): boolean
  allow(kind: string, key: string): boolean
}

export function createM34EffectGate(store: Pick<Store, 'get'>, now = Date.now): M34EffectGate {
  return {
    active: () => m34PermitActive(store, now()),
    allow: (kind, key) => {
      const permit = parseM34RunPermit(store.get(KV.m34.permit))
      if (permit === undefined || permit.status === 'closed' || now() >= Date.parse(permit.deadline_at)) return false
      if (permit.status === 'armed' || permit.ticket_ref === undefined) return false
      if (kind === 'artifact_publish') return key.startsWith(`artifact:${permit.ticket_ref}:`)
      if (kind === 'reply') return permit.artifact_binding !== undefined && key === permit.artifact_binding.intent_id
      return false
    },
  }
}

/**
 * Outbox 实际 deliver 入口的 permit 核验（M34 专用分支）：唯一绑定 artifact intent、
 * 绑定事实逐项相符、目标 digest 相符，且原 delivery ledger 尚无 attempt（cap=1 的账本侧）。
 * 一切不符都在任何 begin/submit 之前拒绝。
 */
export interface M34OutboxGate {
  verifyIntent(intentId: string, receipt: { ticketId?: string; channel: OutboundMessage['channel']; artifact?: OutboundMessage['artifact'] }):
    { ok: true } | { ok: false; code: string }
  close(reason: string, detail: string): void
}

export function createM34OutboxGate(store: Store, log: (message: string) => void): M34OutboxGate {
  return {
    verifyIntent: (intentId, receipt) => {
      const permit = parseM34RunPermit(store.get(KV.m34.permit))
      if (permit === undefined) return { ok: false, code: 'M34_NO_PERMIT' }
      if (permit.status === 'closed') return { ok: false, code: 'M34_PERMIT_CLOSED' }
      if (Date.now() >= Date.parse(permit.deadline_at)) return { ok: false, code: 'M34_PERMIT_EXPIRED' }
      if (permit.status !== 'claimed') return { ok: false, code: 'M34_PERMIT_NOT_CLAIMED' }
      if (receipt.ticketId === undefined || receipt.ticketId !== permit.ticket_ref) return { ok: false, code: 'M34_TICKET_MISMATCH' }
      const artifact = receipt.artifact
      if (artifact === undefined) return { ok: false, code: 'M34_INTENT_NOT_ARTIFACT' }
      const binding = permit.artifact_binding
      if (binding === undefined) return { ok: false, code: 'M34_ARTIFACT_UNBOUND' }
      if (binding.intent_id !== intentId || binding.delivery_key !== artifact.deliveryKey
        || binding.package_sha256 !== artifact.packageSha256 || binding.bytes !== artifact.bytes
        || binding.manifest_id !== artifact.manifestId || binding.manifest_revision !== artifact.manifestRevision) {
        return { ok: false, code: 'M34_BINDING_MISMATCH' }
      }
      if (binding.target_digest !== deliveryTargetDigest(receipt.channel)) return { ok: false, code: 'M34_TARGET_MISMATCH' }
      // attempt cap=1 的账本侧：原 delivery ledger 已有任何 attempt 即拒绝（绝不复制本地计数）。
      if ((store.deliveries.get(intentId)?.attempts ?? 0) > 0) return { ok: false, code: 'M34_ATTEMPT_CONSUMED' }
      return { ok: true }
    },
    close: (reason, detail) => {
      closeM34RunPermit(store, `${reason}: ${detail}`)
      log(`M34 permit closed: ${reason}: ${detail}`)
    },
  }
}

/** Runtime 装配用的整套 M34 门（Effects gate / Outbox gate / pass 评估保持）。 */
export interface M34Gates {
  readonly effectGate: M34EffectGate
  readonly outboxGate: M34OutboxGate
  /** 许可存续期间本 pass 不评估任何到期 Eval（绑定任务轮次由 Router 后提交调度驱动）。 */
  holdEvaluateDue(): boolean
}

export function createM34Gates(store: Store, log: (message: string) => void): M34Gates {
  const effectGate = createM34EffectGate(store)
  return {
    effectGate,
    outboxGate: createM34OutboxGate(store, log),
    holdEvaluateDue: () => m34PermitActive(store),
  }
}
