/**
 * R1-W2（MOCK 层）：Router accept + 唯一 owner 围栏 + Outbox 六状态状态机。
 *
 * 本文件只实现契约切片（§2.2/§2.3/§5/§8.1–§8.2）的**纯逻辑**：
 *   - 入站接收按 `event_key` 幂等：同 key 同摘要返回同一接收记录，异摘要 conflict；
 *   - Ticket/Assignment 只经注入的 createTicket 创建一次，不新建第二账本；
 *   - owner fencing：旧 assignment/epoch 的晚报返回 stale，终态不复活；
 *   - Outbox 六状态：sending 崩溃→unknown（may_have_submitted），只有可证未提交才可重试。
 * 持久化、真实 Store、真实 Channel 均不在本层（ISOLATED 另行）。
 */

import { createHash } from 'node:crypto'
import type { AudienceV1, AuthContextV1, ExecutionRefV1, NormalizedInboundV1 } from '../contract/schema-v1.ts'
import { bindAuthToInbound, validateAuthContext, validateExecutionRef, validateNormalizedInbound } from '../contract/schema-v1.ts'

export interface ReceiveRecord {
  receive_id: string
  event_key: string
  payload_sha256: string
  args_digest: string
  received_at_ms: number
  audience: AudienceV1
  execution: ExecutionRefV1 | null
}

export interface TicketInput {
  event_key: string
  audience: AudienceV1
  inbound: NormalizedInboundV1
  args_digest: string
}

export interface AcceptHooks {
  createTicket?: (input: TicketInput) => { execution: ExecutionRefV1 } | null
  store?: ReceiveStore
  now?: () => number
  idGenerator?: () => string
}

/** Durable receive ledger supplied by the isolated/synthetic Store (W3-4). */
export interface ReceiveStore {
  load(eventKey: string): ReceiveRecord | undefined
  save(record: ReceiveRecord): void
}

export type AcceptOutcome =
  | { status: 'accepted'; receive: ReceiveRecord }
  | { status: 'duplicate'; receive: ReceiveRecord }
  | { status: 'conflict'; code: 'IDEMPOTENCY_CONFLICT' }
  | { status: 'rejected'; code: string; field?: string }

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * What the digest additionally binds beyond the normalized payload (R1 §7.2: 正文/附件受控指针、目标、
 * Audience、操作与授权）。The channel host passes the values it actually enforced, so a replay that
 * changed the target, the audience or the operation cannot be mistaken for a duplicate.
 */
export interface DigestContext {
  /** 本次接收的受控操作标识（当前只有 `receive`）。 */
  readonly operation?: string
  /** 实际生效的授权摘要（例如 `group-owner:<owner>`、`private-owner`）。 */
  readonly authorization?: string
  /** 受控附件指针（只放允许的定位符，不放正文）；缺省表示该输入没有附件。 */
  readonly attachments?: readonly string[]
}

/** Stable digest of the validated inbound event plus the enforced target/audience/operation/authorization (R1 §7.2). */
export function payloadDigest(inbound: NormalizedInboundV1, argsDigest: string, context: DigestContext = {}): string {
  return sha256(JSON.stringify({
    schema_version: inbound.schema_version,
    source: inbound.source,
    bot_id: inbound.bot_id,
    channel: inbound.channel,
    conversation_id: inbound.conversation_id,
    source_event_id: inbound.source_event_id,
    event_key: inbound.event_key,
    actor_id: inbound.actor.id,
    text: inbound.content.text,
    mentioned_bot: inbound.signals.mentioned_bot,
    reply_to: inbound.signals.reply_to,
    // 调试/回放标记也入摘要：同一 event_key 以不同来源标记到达是异参冲突，不能静默当作重复
    injected: inbound.signals.injected,
    replayed: inbound.signals.replayed,
    operation: context.operation ?? 'receive',
    authorization: context.authorization ?? '',
    attachments: context.attachments ?? [],
    args_digest: argsDigest,
  }))
}

/**
 * accept 接缝：校验 → 绑定 transport auth → 按 event_key 幂等接收 → 至多一次建票。
 * 同一实例内幂等；跨进程持久化由后续 ISOLATED Store 批次承担（本层不声称 durable）。
 */
export class RouterAccept {
  readonly #receives = new Map<string, ReceiveRecord>()
  readonly #args = new Map<string, string>()
  readonly #hooks: AcceptHooks

  constructor(hooks: AcceptHooks = {}) {
    this.#hooks = hooks
  }

  /**
   * @param inboundRaw - 未校验的 NormalizedInbound（来自 transport adapter）。
   * @param authRaw - 未校验的 AuthContext（必须由 transport out-of-band 注入）。
   * @param args - 本次处理的参数摘要（幂等比较的一部分）。
   */
  accept(inboundRaw: unknown, authRaw: unknown, args: { args_digest?: string } = {}): AcceptOutcome {
    const inbound = validateNormalizedInbound(inboundRaw)
    if (!inbound.ok) return { status: 'rejected', code: inbound.error.code, field: inbound.error.field }
    const auth = validateAuthContext(authRaw)
    if (!auth.ok) return { status: 'rejected', code: auth.error.code, field: auth.error.field }
    const bound = bindAuthToInbound(inbound.value, auth.value)
    if (!bound.ok) return { status: 'rejected', code: bound.error.code, field: bound.error.field }

    const argsDigest = args.args_digest ?? ''
    const digest = payloadDigest(inbound.value, argsDigest)
    const existing = this.#receives.get(inbound.value.event_key) ?? this.#hooks.store?.load(inbound.value.event_key)
    if (existing !== undefined) {
      this.#receives.set(inbound.value.event_key, existing)
      if (existing.payload_sha256 !== digest) {
        return { status: 'conflict', code: 'IDEMPOTENCY_CONFLICT' }
      }
      return { status: 'duplicate', receive: existing }
    }

    let execution: ExecutionRefV1 | null = null
    if (this.#hooks.createTicket !== undefined) {
      const created = this.#hooks.createTicket({
        event_key: inbound.value.event_key,
        audience: bound.value.audience,
        inbound: inbound.value,
        args_digest: argsDigest,
      })
      if (created === null) return { status: 'rejected', code: 'TICKET_CREATION_REFUSED' }
      const ref = validateExecutionRef(created.execution)
      if (!ref.ok) return { status: 'rejected', code: ref.error.code, field: ref.error.field }
      execution = ref.value
    }

    const receivedAt = this.#hooks.now?.() ?? Date.now()
    const receiveId = this.#hooks.idGenerator?.() ?? `rcv-${inbound.value.event_key}`
    const record: ReceiveRecord = {
      receive_id: receiveId,
      event_key: inbound.value.event_key,
      payload_sha256: digest,
      args_digest: argsDigest,
      received_at_ms: receivedAt,
      audience: bound.value.audience,
      execution,
    }
    try {
      this.#hooks.store?.save(record)
    } catch {
      return { status: 'rejected', code: 'STORE_ERROR' }
    }
    this.#receives.set(inbound.value.event_key, record)
    return { status: 'accepted', receive: record }
  }

  get size(): number {
    return this.#receives.size
  }
}

export type FenceOutcome = 'accepted' | 'stale_owner' | 'terminal' | 'unknown_ref'

/** 唯一 owner 围栏：每次 Report/Effect 必须引用当前 assignment+epoch。 */
export class OwnerLedger {
  readonly #owners = new Map<string, { assignment_id: string; epoch: number; terminal: boolean }>()

  /**
   * 登记初始 owner。终态不可被静默复活；同一引用的重复登记视为幂等；
   * 不同引用（换 assignment/epoch）不得走 register 覆盖，必须用 handoff。
   */
  register(ref: ExecutionRefV1): boolean {
    const current = this.#owners.get(ref.ticket_id)
    if (current !== undefined) {
      if (current.terminal) return false
      return current.assignment_id === ref.assignment_id && current.epoch === ref.owner_epoch
    }
    this.#owners.set(ref.ticket_id, {
      assignment_id: ref.assignment_id,
      epoch: ref.owner_epoch,
      terminal: false,
    })
    return true
  }

  /** 交接：epoch 单调递增，旧 owner 立即失效。 */
  handoff(ticketId: string, nextAssignmentId: string): ExecutionRefV1 | null {
    const owner = this.#owners.get(ticketId)
    if (owner === undefined || owner.terminal) return null
    const next = { assignment_id: nextAssignmentId, epoch: owner.epoch + 1, terminal: false }
    this.#owners.set(ticketId, next)
    return { ticket_id: ticketId, assignment_id: next.assignment_id, owner_epoch: next.epoch }
  }

  submit(refRaw: unknown, final: boolean): FenceOutcome {
    const ref = validateExecutionRef(refRaw)
    if (!ref.ok) return 'unknown_ref'
    const owner = this.#owners.get(ref.value.ticket_id)
    if (owner === undefined) return 'unknown_ref'
    if (owner.terminal) return 'terminal'
    if (owner.assignment_id !== ref.value.assignment_id) return 'stale_owner'
    if (owner.epoch !== ref.value.owner_epoch) return 'stale_owner'
    if (final) owner.terminal = true
    return 'accepted'
  }

  isTerminal(ticketId: string): boolean {
    return this.#owners.get(ticketId)?.terminal === true
  }
}

export type OutboxState = 'queued' | 'sending' | 'sent' | 'unknown' | 'failed' | 'superseded'

export interface OutboxRecord {
  id: string
  state: OutboxState
  attempts: number
  may_have_submitted: boolean
}

export type OutboxOutcome =
  | { ok: true; record: OutboxRecord }
  | { ok: false; code: string }

const ALLOWED: Record<OutboxState, ReadonlySet<OutboxState>> = {
  queued: new Set(['sending', 'superseded']),
  sending: new Set(['sent', 'unknown', 'failed']),
  sent: new Set([]),
  unknown: new Set([]),
  failed: new Set(['sending', 'superseded']),
  superseded: new Set([]),
}

/**
 * Outbox 六状态机（§8.1）：一意图至多一个 submit owner。
 * - `sending` 期间崩溃必须由 `crash()` 收敛为 `unknown`（may_have_submitted=true）；
 * - `unknown` 冻结，不提供任何重试入口；
 * - `failed` 只有在可证未提交（may_have_submitted=false）时才允许再次 `beginAttempt`。
 */
export class OutboxMachine {
  readonly #records = new Map<string, OutboxRecord>()

  enqueue(id: string): OutboxOutcome {
    if (this.#records.has(id)) return { ok: false, code: 'DUPLICATE_INTENT' }
    const record: OutboxRecord = { id, state: 'queued', attempts: 0, may_have_submitted: false }
    this.#records.set(id, record)
    return { ok: true, record }
  }

  beginAttempt(id: string): OutboxOutcome {
    const record = this.#records.get(id)
    if (record === undefined) return { ok: false, code: 'UNKNOWN_INTENT' }
    if (record.state !== 'queued' && record.state !== 'failed') {
      return { ok: false, code: 'ILLEGAL_TRANSITION' }
    }
    if (record.state === 'failed' && record.may_have_submitted) {
      return { ok: false, code: 'MAY_HAVE_SUBMITTED' }
    }
    record.state = 'sending'
    record.attempts += 1
    return { ok: true, record }
  }

  /**
   * 结算一次发送。`failed` 默认按“可能已提交”处理（保守）；只有调用方给出
   * `provably_not_submitted: true` 才允许后续 beginAttempt 重试。
   */
  settle(
    id: string,
    result: 'sent' | 'unknown' | 'failed',
    options: { provably_not_submitted?: boolean } = {},
  ): OutboxOutcome {
    const record = this.#records.get(id)
    if (record === undefined) return { ok: false, code: 'UNKNOWN_INTENT' }
    if (record.state !== 'sending') return { ok: false, code: 'ILLEGAL_TRANSITION' }
    if (result === 'sent') record.state = 'sent'
    else if (result === 'unknown') {
      record.state = 'unknown'
      record.may_have_submitted = true
    } else {
      record.state = 'failed'
      record.may_have_submitted = options.provably_not_submitted !== true
    }
    return { ok: true, record }
  }

  /** 进程崩溃恢复：所有 sending 收敛为 unknown（保守，禁止普通 retry）。 */
  crash(): OutboxRecord[] {
    const converged: OutboxRecord[] = []
    for (const record of this.#records.values()) {
      if (record.state === 'sending') {
        record.state = 'unknown'
        record.may_have_submitted = true
        converged.push({ ...record })
      }
    }
    return converged
  }

  supersede(id: string): OutboxOutcome {
    const record = this.#records.get(id)
    if (record === undefined) return { ok: false, code: 'UNKNOWN_INTENT' }
    if (!ALLOWED[record.state].has('superseded')) return { ok: false, code: 'ILLEGAL_TRANSITION' }
    record.state = 'superseded'
    return { ok: true, record }
  }

  get(id: string): OutboxRecord | undefined {
    const record = this.#records.get(id)
    return record === undefined ? undefined : { ...record }
  }
}
