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
import { validateNormalizedInbound } from '../contract/schema-v1.ts'
import { RouterAccept, type AcceptOutcome } from '../router/accept.ts'
import { SqliteChannelStore, channelDbPath, type ChannelTicketRecord } from './store.ts'

export type QqChannelReceipt =
  | { status: 'accepted'; ticket_id: string; receive_id: string }
  | { status: 'duplicate'; ticket_id: string; receive_id: string }
  | { status: 'conflict'; code: string }
  | { status: 'rejected'; code: string; field?: string }

export interface QqChannelPort {
  handler(inbound: unknown): Promise<QqChannelReceipt>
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

export function createQqChannelPort(stateDir: string): QqChannelPort {
  const store = new SqliteChannelStore(channelDbPath(stateDir))
  const accept = new RouterAccept({
    store,
    createTicket: (input) => store.createTicket({ event_key: input.event_key, audience: input.audience }),
  })
  return {
    async handler(inboundRaw: unknown): Promise<QqChannelReceipt> {
      const validated = validateNormalizedInbound(inboundRaw)
      if (!validated.ok) {
        return { status: 'rejected', code: validated.error.code, ...(validated.error.field === undefined ? {} : { field: validated.error.field }) }
      }
      return receiptOf(accept.accept(validated.value, transportAuth(validated.value)))
    },
    tickets: () => store.tickets(),
    close: () => store.close(),
  }
}

export function channelPath(stateDir: string): string {
  return join(stateDir, 'channel.sqlite')
}
