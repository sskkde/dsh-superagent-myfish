/**
 * R1-W2-1/W2-2（MOCK 层）：接口契约 v1.0 §2.1/§2.2/§3 的运行时校验切片。
 *
 * 这些校验器只回答“这份输入是否满足 schema v1”；它们不证明真实 transport 已建立
 * AuthContext，也不代替 W2-3/W2-4/W2-5 的账本/围栏/出站状态机（见 router/accept.ts）。
 * 失败一律 fail-closed，返回有限错误码，不把内部细节回显给模型或用户。
 */

export type ChannelV1 = 'private' | 'group'
export type AudienceKind = 'owner_private' | 'group' | 'task_private'

export interface ValidationError {
  code: string
  field?: string
}
export type Ok<T> = { ok: true; value: T }
export type Err = { ok: false; error: ValidationError }
export type Result<T> = Ok<T> | Err

export const NORMALIZED_INBOUND_MAX_BYTES = 32 * 1024
export const SCHEMA_VERSION_V1 = 1 as const

export interface ActorV1 {
  id: string
  display_name: string
}

export interface SignalsV1 {
  mentioned_bot: boolean
  reply_to: string | null
  injected: boolean
  replayed: boolean
}

export interface NormalizedInboundV1 {
  schema_version: 1
  source: 'qq'
  bot_id: number
  channel: ChannelV1
  conversation_id: string
  source_event_id: string
  event_key: string
  actor: ActorV1
  content: { text: string }
  signals: SignalsV1
  received_at_ms: number
}

export interface AuthContextV1 {
  schema_version: 1
  issued_by: 'transport'
  actor_id: string
  bot_id: number
  channel: ChannelV1
  conversation_id: string
  owner_private: boolean
  group: boolean
}

export interface AudienceV1 {
  kind: AudienceKind
  id?: string
}

export interface ExecutionRefV1 {
  ticket_id: string
  assignment_id: string
  owner_epoch: number
}

const INBOUND_KEYS = new Set([
  'schema_version', 'source', 'bot_id', 'channel', 'conversation_id', 'source_event_id',
  'event_key', 'actor', 'content', 'signals', 'received_at_ms',
])
const AUTH_KEYS = new Set([
  'schema_version', 'issued_by', 'actor_id', 'bot_id', 'channel', 'conversation_id',
  'owner_private', 'group',
])
const EXECUTION_KEYS = new Set(['ticket_id', 'assignment_id', 'owner_epoch'])
const ACTOR_KEYS = new Set(['id', 'display_name'])
const CONTENT_KEYS = new Set(['text'])
const SIGNALS_KEYS = new Set(['mentioned_bot', 'reply_to', 'injected', 'replayed'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== ''
}

function safeNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function safePositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function unknownKeys(value: Record<string, unknown>, allowed: Set<string>): string[] {
  return Object.keys(value).filter(key => !allowed.has(key))
}

export function eventKeyOf(input: {
  botId: number
  channel: ChannelV1
  conversationId: string
  sourceEventId: string
}): string {
  return `qq:v${SCHEMA_VERSION_V1}:${input.botId}:${input.channel}:${input.conversationId}:${input.sourceEventId}`
}

export function validateNormalizedInbound(value: unknown): Result<NormalizedInboundV1> {
  if (!isRecord(value)) return { ok: false, error: { code: 'NOT_AN_OBJECT' } }
  const extra = unknownKeys(value, INBOUND_KEYS)
  if (extra.length > 0) return { ok: false, error: { code: 'UNKNOWN_FIELD', field: extra[0] } }
  if (value.schema_version !== SCHEMA_VERSION_V1) {
    return { ok: false, error: { code: 'UNSUPPORTED_SCHEMA_VERSION', field: 'schema_version' } }
  }
  if (value.source !== 'qq') return { ok: false, error: { code: 'UNSUPPORTED_SOURCE', field: 'source' } }
  if (!safeNonNegativeInt(value.bot_id)) return { ok: false, error: { code: 'INVALID_BOT_ID', field: 'bot_id' } }
  const channel = value.channel
  if (channel !== 'private' && channel !== 'group') {
    return { ok: false, error: { code: 'INVALID_CHANNEL', field: 'channel' } }
  }
  if (!nonEmptyString(value.conversation_id)) {
    return { ok: false, error: { code: 'INVALID_CONVERSATION_ID', field: 'conversation_id' } }
  }
  if (!nonEmptyString(value.source_event_id)) {
    return { ok: false, error: { code: 'INVALID_SOURCE_EVENT_ID', field: 'source_event_id' } }
  }
  const expectedKey = eventKeyOf({
    botId: value.bot_id, channel, conversationId: value.conversation_id,
    sourceEventId: value.source_event_id,
  })
  if (value.event_key !== expectedKey) {
    return { ok: false, error: { code: 'EVENT_KEY_MISMATCH', field: 'event_key' } }
  }
  if (!isRecord(value.actor) || !nonEmptyString(value.actor.id)) {
    return { ok: false, error: { code: 'INVALID_ACTOR', field: 'actor' } }
  }
  const actorExtra = unknownKeys(value.actor, ACTOR_KEYS)
  if (actorExtra.length > 0) return { ok: false, error: { code: 'UNKNOWN_FIELD', field: `actor.${actorExtra[0]}` } }
  if (typeof value.actor.display_name !== 'string') {
    return { ok: false, error: { code: 'INVALID_ACTOR', field: 'actor.display_name' } }
  }
  // A private conversation is keyed by the other party's QQ id: an actor id that disagrees cannot become the owner's
  // private audience, so the payload is rejected before any ledger row exists (§7.1).
  if (channel === 'private' && value.conversation_id !== value.actor.id) {
    return { ok: false, error: { code: 'PRIVATE_ACTOR_MISMATCH', field: 'actor.id' } }
  }
  if (!isRecord(value.content) || typeof value.content.text !== 'string') {
    return { ok: false, error: { code: 'INVALID_CONTENT', field: 'content' } }
  }
  const contentExtra = unknownKeys(value.content, CONTENT_KEYS)
  if (contentExtra.length > 0) return { ok: false, error: { code: 'UNKNOWN_FIELD', field: `content.${contentExtra[0]}` } }
  if (Buffer.byteLength(value.content.text, 'utf8') > NORMALIZED_INBOUND_MAX_BYTES) {
    return { ok: false, error: { code: 'INPUT_TOO_LARGE', field: 'content.text' } }
  }
  // R1 的可信入站只有文本：附件型消息（图片/文件/语音/转发）必须由桥侧 fail-closed 拒绝；若仍到达这里，
  // 空正文说明真正的载荷没有被受控指针表达，按缺内容拒绝，不能当成「无附件的普通文本」接收。
  if (value.content.text.trim() === '') {
    return { ok: false, error: { code: 'EMPTY_CONTENT', field: 'content.text' } }
  }
  if (!isRecord(value.signals)) return { ok: false, error: { code: 'INVALID_SIGNALS', field: 'signals' } }
  const signals = value.signals
  const signalsExtra = unknownKeys(signals, SIGNALS_KEYS)
  if (signalsExtra.length > 0) return { ok: false, error: { code: 'UNKNOWN_FIELD', field: `signals.${signalsExtra[0]}` } }
  if (typeof signals.mentioned_bot !== 'boolean' || typeof signals.injected !== 'boolean' ||
      typeof signals.replayed !== 'boolean' ||
      !(signals.reply_to === null || nonEmptyString(signals.reply_to))) {
    return { ok: false, error: { code: 'INVALID_SIGNALS', field: 'signals' } }
  }
  if (typeof value.received_at_ms !== 'number' || !Number.isFinite(value.received_at_ms)) {
    return { ok: false, error: { code: 'INVALID_RECEIVED_AT', field: 'received_at_ms' } }
  }
  return {
    ok: true,
    value: {
      schema_version: 1,
      source: 'qq',
      bot_id: value.bot_id,
      channel,
      conversation_id: value.conversation_id,
      source_event_id: value.source_event_id,
      event_key: value.event_key,
      actor: { id: value.actor.id, display_name: value.actor.display_name },
      content: { text: value.content.text },
      signals: {
        mentioned_bot: signals.mentioned_bot,
        reply_to: signals.reply_to as string | null,
        injected: signals.injected,
        replayed: signals.replayed,
      },
      received_at_ms: value.received_at_ms,
    },
  }
}

export function validateAuthContext(value: unknown): Result<AuthContextV1> {
  if (!isRecord(value)) return { ok: false, error: { code: 'NOT_AN_OBJECT' } }
  const extra = unknownKeys(value, AUTH_KEYS)
  if (extra.length > 0) return { ok: false, error: { code: 'UNKNOWN_FIELD', field: extra[0] } }
  if (value.schema_version !== SCHEMA_VERSION_V1) {
    return { ok: false, error: { code: 'UNSUPPORTED_SCHEMA_VERSION', field: 'schema_version' } }
  }
  if (value.issued_by !== 'transport') {
    return { ok: false, error: { code: 'AUTH_NOT_FROM_TRANSPORT', field: 'issued_by' } }
  }
  if (!nonEmptyString(value.actor_id)) return { ok: false, error: { code: 'INVALID_ACTOR', field: 'actor_id' } }
  if (!safeNonNegativeInt(value.bot_id)) return { ok: false, error: { code: 'INVALID_BOT_ID', field: 'bot_id' } }
  if (value.channel !== 'private' && value.channel !== 'group') {
    return { ok: false, error: { code: 'INVALID_CHANNEL', field: 'channel' } }
  }
  if (!nonEmptyString(value.conversation_id)) {
    return { ok: false, error: { code: 'INVALID_CONVERSATION_ID', field: 'conversation_id' } }
  }
  if (typeof value.owner_private !== 'boolean' || typeof value.group !== 'boolean') {
    return { ok: false, error: { code: 'INVALID_PERMISSIONS', field: 'permissions' } }
  }
  return {
    ok: true,
    value: {
      schema_version: 1,
      issued_by: 'transport',
      actor_id: value.actor_id,
      bot_id: value.bot_id,
      channel: value.channel,
      conversation_id: value.conversation_id,
      owner_private: value.owner_private,
      group: value.group,
    },
  }
}

/** 认证上下文必须与事件来自同一 transport 会话（正文/模型 JSON 无法覆盖）。 */
export function bindAuthToInbound(
  inbound: NormalizedInboundV1,
  auth: AuthContextV1,
): Result<{ audience: AudienceV1 }> {
  if (auth.actor_id !== inbound.actor.id ||
      auth.bot_id !== inbound.bot_id ||
      auth.channel !== inbound.channel ||
      auth.conversation_id !== inbound.conversation_id) {
    return { ok: false, error: { code: 'AUTH_CONTEXT_MISMATCH' } }
  }
  if (inbound.channel === 'private') {
    if (!auth.owner_private) return { ok: false, error: { code: 'AUDIENCE_DENIED' } }
    return { ok: true, value: { audience: { kind: 'owner_private' } } }
  }
  if (!auth.group) return { ok: false, error: { code: 'AUDIENCE_DENIED' } }
  return { ok: true, value: { audience: { kind: 'group', id: inbound.conversation_id } } }
}

export function validateExecutionRef(value: unknown): Result<ExecutionRefV1> {
  if (!isRecord(value)) return { ok: false, error: { code: 'NOT_AN_OBJECT' } }
  const extra = unknownKeys(value, EXECUTION_KEYS)
  if (extra.length > 0) return { ok: false, error: { code: 'UNKNOWN_FIELD', field: extra[0] } }
  if (!nonEmptyString(value.ticket_id)) return { ok: false, error: { code: 'INVALID_TICKET_ID', field: 'ticket_id' } }
  if (!nonEmptyString(value.assignment_id)) {
    return { ok: false, error: { code: 'INVALID_ASSIGNMENT_ID', field: 'assignment_id' } }
  }
  if (!safePositiveInt(value.owner_epoch)) {
    return { ok: false, error: { code: 'INVALID_OWNER_EPOCH', field: 'owner_epoch' } }
  }
  return {
    ok: true,
    value: {
      ticket_id: value.ticket_id,
      assignment_id: value.assignment_id,
      owner_epoch: value.owner_epoch,
    },
  }
}
