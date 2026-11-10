/**
 * R1-W1-4（ISOLATED）：ChannelPort —— QQ 桥 router-only 入站的宿主侧接缝。
 *
 * 桥把已门禁/去重的 `NormalizedInbound` 交进来；本端口：
 *   - 用 schema v1 严格校验（未知字段/超限/伪造 key 一律拒绝）；
 *   - 以 transport 事实构造 `AuthContext`（正文/模型 JSON 无法覆盖身份）；
 *   - 经 `RouterAccept` 幂等接收，至多建一张 Ticket；
 *   - 把结果作为结构化回执返回桥，桥只追踪、不回落旧路径。
 *
 * 去重/Ticket 落 SQLite（W3-4 合成 Store）；跨重启保持。不是产品 Store，也不发 QQ。
 */
import { join } from 'node:path'
import type { AuthContextV1, NormalizedInboundV1 } from '../contract/schema-v1.ts'
import { bindAuthToInbound, validateExecutionRef, validateNormalizedInbound } from '../contract/schema-v1.ts'
import { RouterAccept, type AcceptOutcome, type FenceOutcome } from '../router/accept.ts'
import { authorize, type ChannelPolicy } from './acl.ts'
import { SqliteChannelStore, channelDbPath, type ChannelTicketRecord } from './store.ts'

export type QqChannelReceipt =
  | { status: 'accepted'; ticket_id: string; receive_id: string }
  | { status: 'duplicate'; ticket_id: string; receive_id: string }
  | { status: 'conflict'; code: string }
  | { status: 'rejected'; code: string; field?: string }

export interface QqOutboxOutcome { ok: boolean; code?: string; state?: string; attempts?: number; may_have_submitted?: boolean }

export interface QqChannelPort {
  handler(inbound: unknown): Promise<QqChannelReceipt>
  /** QR04：当前 owner 的晚报围栏；final 只允许当前 assignment/epoch。 */
  report(refRaw: unknown, final: boolean): FenceOutcome
  outboxStart(intentId: string): QqOutboxOutcome
  /** 崩溃恢复：sending → unknown（may_have_submitted=true），不可重试。 */
  outboxCrash(intentId: string): QqOutboxOutcome
  outboxSettle(intentId: string, result: 'sent' | 'unknown' | 'failed', provablyNotSubmitted?: boolean): QqOutboxOutcome
  outboxState(intentId: string): QqOutboxOutcome
  tickets(): ChannelTicketRecord[]
  close(): void
}

function transportAuth(inbound: NormalizedInboundV1): AuthContextV1 {
  return {
    schema_version: 1,
    issued_by: 'transport',
    actor_id: inbound.actor.id,
    bot_id: inbound.bot_id,
    channel: inbound.channel,
    conversation_id: inbound.conversation_id,
    owner_private: inbound.channel === 'private',
    group: inbound.channel === 'group',
  }
}

function receiptOf(outcome: AcceptOutcome): QqChannelReceipt {
  switch (outcome.status) {
    case 'accepted':
      return { status: 'accepted', ticket_id: outcome.receive.execution?.ticket_id ?? '', receive_id: outcome.receive.receive_id }
    case 'duplicate':
      return { status: 'duplicate', ticket_id: outcome.receive.execution?.ticket_id ?? '', receive_id: outcome.receive.receive_id }
    case 'conflict':
      return { status: 'conflict', code: outcome.code }
    case 'rejected':
      return { status: 'rejected', code: outcome.code, ...(outcome.field === undefined ? {} : { field: outcome.field }) }
  }
}

export function createQqChannelPort(stateDir: string, options: { policy?: ChannelPolicy | (() => ChannelPolicy | undefined) } = {}): QqChannelPort {
  const store = new SqliteChannelStore(channelDbPath(stateDir))
  const accept = new RouterAccept({
    store,
    createTicket: (input) => store.createTicket({ event_key: input.event_key, audience: input.audience }),
  })
  const outbox = (intentId: string): QqOutboxOutcome => {
    const row = store.outboxGet(intentId)
    return row === undefined
      ? { ok: false, code: 'UNKNOWN_INTENT' }
      : { ok: true, state: row.state, attempts: row.attempts, may_have_submitted: row.may_have_submitted }
  }
  return {
    async handler(inboundRaw: unknown): Promise<QqChannelReceipt> {
      const validated = validateNormalizedInbound(inboundRaw)
      if (!validated.ok) {
        return { status: 'rejected', code: validated.error.code, ...(validated.error.field === undefined ? {} : { field: validated.error.field }) }
      }
      const auth = transportAuth(validated.value)
      const policy = typeof options.policy === 'function' ? options.policy() : options.policy
      if (policy !== undefined) {
        const bound = bindAuthToInbound(validated.value, auth)
        if (!bound.ok) return { status: 'rejected', code: bound.error.code, ...(bound.error.field === undefined ? {} : { field: bound.error.field }) }
        const acl = authorize(auth, bound.value.audience, policy)
        if (!acl.ok) return { status: 'rejected', code: acl.code }
      }
      return receiptOf(accept.accept(validated.value, auth))
    },
    report(refRaw: unknown, final: boolean): FenceOutcome {
      const ref = validateExecutionRef(refRaw)
      if (!ref.ok) return 'unknown_ref'
      const owner = store.ownerOf(ref.value.ticket_id)
      if (owner === undefined) return 'unknown_ref'
      if (owner.terminal) return 'terminal'
      if (owner.assignment_id !== ref.value.assignment_id || owner.owner_epoch !== ref.value.owner_epoch) return 'stale_owner'
      if (final) store.markTerminal(ref.value.ticket_id, ref.value.assignment_id, ref.value.owner_epoch)
      return 'accepted'
    },
    outboxStart(intentId: string): QqOutboxOutcome {
      const row = store.outboxGet(intentId)
      if (row === undefined) {
        store.outboxPut(intentId, 'sending', 1, false)
        return outbox(intentId)
      }
      if (row.state !== 'queued' && row.state !== 'failed') return { ok: false, code: 'ILLEGAL_TRANSITION' }
      if (row.state === 'failed' && row.may_have_submitted) return { ok: false, code: 'MAY_HAVE_SUBMITTED' }
      store.outboxPut(intentId, 'sending', row.attempts + 1, false)
      return outbox(intentId)
    },
    outboxCrash(intentId: string): QqOutboxOutcome {
      const row = store.outboxGet(intentId)
      if (row === undefined) return { ok: false, code: 'UNKNOWN_INTENT' }
      if (row.state !== 'sending') return { ok: false, code: 'ILLEGAL_TRANSITION' }
      store.outboxPut(intentId, 'unknown', row.attempts, true)
      return outbox(intentId)
    },
    outboxSettle(intentId: string, result: 'sent' | 'unknown' | 'failed', provablyNotSubmitted = false): QqOutboxOutcome {
      const row = store.outboxGet(intentId)
      if (row === undefined) return { ok: false, code: 'UNKNOWN_INTENT' }
      if (row.state !== 'sending') return { ok: false, code: 'ILLEGAL_TRANSITION' }
      const mayHaveSubmitted = result === 'failed' ? !provablyNotSubmitted : result === 'unknown'
      const state = result === 'sent' ? 'sent' : result === 'unknown' ? 'unknown' : 'failed'
      store.outboxPut(intentId, state, row.attempts, mayHaveSubmitted)
      return outbox(intentId)
    },
    outboxState: (intentId: string) => outbox(intentId),
    tickets: () => store.tickets(),
    close: () => store.close(),
  }
}

export function channelPath(stateDir: string): string {
  return join(stateDir, 'channel.sqlite')
}
