/**
 * R1 收口（ISOLATED）：QQ 可信入口 —— transport 认证会话、逐事件策略、原权威账本接入。
 *
 * 相对 W1-3/W1-4 合成层的实质变化（方案 §7.1/§7.2）：
 *   - AuthContext 不再从 normalized payload 派生：桥必须先经 server 侧令牌认证建立
 *     TransportSession（绑定 bot_id），事件只在持有有效会话时被处理；
 *   - 缺 channelPolicy（未配置/两个名单皆空）一律拒绝，不再"缺配置跳过 ACL"；
 *   - 接收走原权威 Store：稳定 key 的 channel_receive 摘要记录与 Engine.receive 在同一
 *     `repo.atomic` 内提交，之后才回 accepted；普通聊天只有可靠接收记录，不建 Ticket
 *     （Ticket 只能由授权 Decision/Mandate 经原 Engine 创建）；
 *   - accepted 只表示接收已落账：同事务写入的 dispatch_intent 负责 Brain/Dialogue 派发及其崩溃恢复；
 *   - 同键同摘要返回原接收引用，异摘要返回 IDEMPOTENCY_CONFLICT；
 *   - report 围栏只读校验原 Ticket/Assignment（terminal/stale 判定），不再维护第二份 owner 表；
 *   - 提供 `qq` SourceKind：出站经原 Outbox→SourceRegistry→桥 router-only 发送 seam，
 *     返回 sent/gone/unknown 供原 Outbox 的持久 attempt 账本使用。
 */
import { timingSafeEqual } from 'node:crypto'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { KV } from '../kv.ts'
import { createLegacyAcceptanceAdapter, type AcceptanceAdapter } from '../app/acceptance-adapter.ts'
import type { Store } from '../app/store.ts'
import type { ChannelRef, OutboundImagePayload, OutboundStickerPayload, ReceiveResult, Trigger } from '../core/index.ts'
import { isoTime } from '../core/index.ts'
import type { AuthContextV1, ChannelV1 } from '../contract/schema-v1.ts'
import { bindAuthToInbound, validateExecutionRef, validateNormalizedInbound } from '../contract/schema-v1.ts'
import { payloadDigest } from '../router/accept.ts'
import { decide, type Decision } from '../router/decide.ts'
import type { Ticket } from '../core/index.ts'
import { authorize, type ChannelPolicy } from './acl.ts'
import type { FenceOutcome } from '../router/accept.ts'
import { NotSubmittedError } from '../sources/kind.ts'
import type { ManagementIntakeResult, MyFishManagementIntake } from '../router/myfish-management.ts'
import type { ProjectManagementIntake } from '../router/project-management.ts'
import type { TierManagementIntake } from '../router/tier-management.ts'
import type { ToolBundleManagementIntake } from '../router/tool-bundle-management.ts'
import { inspectStickerImage, stickerSha256, STICKER_MAX_IMAGE_BYTES } from '../stickers/index.ts'

export type QqChannelReceipt =
  | { status: 'accepted'; receive_id: string; management?: QqManagementDispatch }
  | { status: 'duplicate'; receive_id: string }
  | { status: 'conflict'; code: string }
  | { status: 'rejected'; code: string; field?: string }

/**
 * R4 §8.4: the structured result of a management command consumed at the trusted intake. It rides on the accepted
 * receipt (still one durable receive record, still no Ticket); management traffic is never ordinary chat evidence.
 */
export interface QqManagementDispatch {
  readonly kind: 'receipt' | 'refused'
  readonly command_id: string | null
  /** Structured receipt/preview from the core's management port, or a refused code. */
  readonly receipt?: unknown
  readonly code?: string
}

/** 一次桥→宿主的已认证 transport 会话；bot 身份在此绑定，事件正文无法伪造。 */
export interface TransportSession {
  id: string
  bot_id: number
  authenticated_at_ms: number
}

export interface QqBridgeSendResult {
  status: 'sent' | 'unknown' | 'failed'
  provably_not_submitted?: boolean
  retryable?: boolean
  code?: string
  message_id?: string
  reason?: string
}

/** The structured result of one bridge file action (R3 §3.4): only a real non-empty file_id can become `file_action_ack`. */
export interface QqBridgeFileResult {
  status: 'sent' | 'unknown' | 'failed'
  provably_not_submitted?: boolean
  retryable?: boolean
  code?: string
  file_id?: string | null
  message_id?: string
  action?: string
  reason?: string
}

/** T04 (#98): one controlled image send over the QQ bridge (`sendRouterImage`). */
export interface QqBridgeImagePayload {
  channel: ChannelV1
  conversation_id: string
  content_base64: string
  mime: string
  sub_type?: number
  summary?: string
  client_msg_id: string
}
export interface QqBridgeImageResult {
  ok?: boolean
  status?: 'sent' | 'unknown' | 'failed'
  code?: string
  reason?: string
  provably_not_submitted?: boolean
  retryable?: boolean
  message_id?: string
}
/** T04 (#98): one bridge-provided inbound image/mface item (authorized owner private chat only). */
export interface QqInboundImage {
  kind: 'image' | 'mface'
  sub_type: number
  summary: string
  url: string
  file: string
}
export type QqImageMime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'
/** Structural subset of DSH's `ImageAttachmentRef` returned by `attachments.saveImage`. */
export interface QqAttachmentRef {
  attachmentId: string
  mediaType: string
  bytes: number
  width: number
  height: number
}

/** Shared bounded in-memory index of this bot's outbound message ids; a reply only counts as reply-to-bot when it hits an id the bridge confirmed. */
export interface QqBotMessageIndex {
  has(messageId: string): boolean
  remember(messageId: string): void
}

/**
 * T06: one owner-private onboarding/profile turn offered at the trusted intake. `handle()` returns the reply the
 * channel must deliver (the state itself is already durable) or `undefined` when the message must fall through to the
 * ordinary Brain/Dialogue route. Every state transition is gated again inside the intake; the channel only narrows
 * the candidate set to authenticated human owner-private traffic.
 */
export interface QqOnboardingInput {
  readonly text: string
  readonly actorId: string
  readonly channel: ChannelV1
  readonly conversationId: string
  readonly ownerIds: readonly string[]
  readonly human: boolean
  readonly at: string
  readonly eventKey: string
}
export interface QqOnboardingDispatch {
  readonly reply: string
}
export interface QqOnboardingIntake {
  handle(input: QqOnboardingInput): Promise<QqOnboardingDispatch | undefined>
}

/**
 * T07/D9: the controlled workspace-trash confirmation intake. `handle()` returns the natural reply the channel must
 * deliver (the durable proposal is already updated) or `undefined` when the message is not a trash-confirmation turn
 * and must fall through to the ordinary route. It shares the exact onboarding input shape and owner-private gate.
 */
export type QqWorkspaceTrashConfirmationInput = QqOnboardingInput
export interface QqWorkspaceTrashConfirmationDispatch {
  readonly reply: string
}
export interface QqWorkspaceTrashConfirmationIntake {
  handle(input: QqWorkspaceTrashConfirmationInput): Promise<QqWorkspaceTrashConfirmationDispatch | undefined>
}

export interface QqChannelHostDeps {
  /** 原权威仓储（orchestrator.sqlite）。 */
  store: Store
  /** Historical acceptance boundary; absent keeps the legacy M34 permit view for existing host wiring. */
  acceptance?: AcceptanceAdapter
  /** 原接收入口（Runtime.receive → passes.receive → Engine.receive）。 */
  receive: (trigger: Trigger) => ReceiveResult | Promise<ReceiveResult>
  /** 逐事件读取的宿主 ACL 策略；undefined 或空名单 = 未配置 = 拒绝。 */
  policy: () => ChannelPolicy | undefined
  /** 逐事件读取的 transport 令牌；未配置时认证一律拒绝。 */
  transportToken: () => string | undefined
  /** 桥的 router-only 文本发送 seam（结构化回执）。 */
  sendViaBridge: (payload: { channel: ChannelV1; conversation_id: string; text: string; client_msg_id: string })
    => Promise<QqBridgeSendResult>
  /** R3 §3.4 / D9 (#48): 桥的受控文件 seam（host capability 保护；staging 路径或 inline_base64 字节由宿主 ArtifactPort 生成）。 */
  sendViaBridgeFile?: (payload: { channel: ChannelV1; conversation_id: string; path: string; name: string; client_msg_id: string;
    mode?: 'local_path' | 'inline_base64'; contentBase64?: string; content_base64?: string })
    => Promise<QqBridgeFileResult>
  /** T04 (#98): 桥的受控发图 seam（host capability 保护，子类型与 summary 由宿主控制）。 */
  sendViaBridgeImage?: (payload: QqBridgeImagePayload) => Promise<QqBridgeImageResult>
  /** R3 §3.4: 已验证文件能力的可信读取器（来自持久 KV 证据，不由对端自报）。 */
  fileCapabilities?: () => import('../app/artifacts.ts').ChannelCapabilitiesV1 | undefined
  /** T04 (#98): 主人私聊入站图片的防 SSRF 拉取/受控下载器（https-only 由下游强制）。 */
  fetchImage?: (url: string) => Promise<{ ok: true; buffer: Uint8Array } | { ok: false; reason: string }>
  /** T04 (#98): DSH `attachments.saveImage`（宿主挂载附件服务时提供）。 */
  saveImage?: (input: { data: Uint8Array; mediaType: QqImageMime; name: string }) => Promise<QqAttachmentRef | undefined>
  /** T04 (#98): 后台静默表情包收录回调（StickerIngestService.ingestFromPrivateChat）；不阻塞聊天。 */
  ingestSticker?: (input: { buffer: Uint8Array; filename?: string }) => Promise<unknown> | unknown
  /** Whether processing is paused under the current settings (Router's policy input). */
  paused?: () => boolean
  /**
   * T05/D5: one authenticated human inbound reached the Router. Fired after transport auth + ACL and before any
   * management/onboarding/route branch, so a new message can immediately interrupt the matching live Dialogue turn.
   * Pure in-memory: no ledger row is written for this signal.
   */
  onHumanInbound?: (signal: { channel: 'private' | 'group'; conversationId: string; mentionedBot: boolean; replyToBot: boolean; human: boolean }) => void
  /**
   * T05/D5: optional shared index of bot outbound message ids. When present, only a `reply_to` that hits a message this
   * bot actually sent is treated as reply-to-bot; a user quoting another user's message no longer aborts a group reply.
   */
  botMessageIndex?: QqBotMessageIndex
  /**
   * Post-commit dispatch of the Router decision: the product Runtime schedules the Brain or Dialogue role turn. It runs
   * only after the durable receive committed, so no role ever sees a message the ledger does not hold.
   */
  afterReceive?: (trigger: Trigger, decision: Decision) => void
  /**
   * R4 §8.4: the owner-private management intake. Present and matching ⇒ the message is consumed as control traffic
   * (durable receive, NO Engine intake, no Ticket, no learning, no Brain turn) and the structured result rides on the
   * receipt. undefined keeps the legacy behavior byte-for-byte.
   */
  myFishManagement?: MyFishManagementIntake
  /** Owner-private tier management commands; checked before ordinary management/chat. */
  tierManagement?: TierManagementIntake
  /** Owner-private tool-bundle approval codes; checked after tier management and before project/MyFish management. */
  toolBundleManagement?: ToolBundleManagementIntake
  /** Owner-private project-creation commands; checked after tier management and before MyFish management. */
  projectManagement?: ProjectManagementIntake
  /**
   * T06: first-run onboarding and daily oral profile edits. Checked after every management command and BEFORE the
   * ordinary Router decision (`resolveDecision`), so an active onboarding turn can never be misrouted to Brain or the
   * Jev chat bypass. The intake itself enforces owner_private + human + authenticated owner.
   */
  onboarding?: QqOnboardingIntake
  /**
   * T07/D9: owner-private natural-language confirmation for a pending workspace-trash proposal. Checked immediately
   * after onboarding and BEFORE `resolveDecision`; it never writes a Trigger, Ticket, Diary or memory row and a
   * non-confirmation/deletion turn falls through untouched.
   */
  workspaceTrashConfirmation?: QqWorkspaceTrashConfirmationIntake
  /**
   * R4 §9: one shadow Jev observation per accepted, non-management input — after the durable receipt and before any
   * role turn. It never changes the decision (the Router already decided deterministically); undefined keeps Jev at 0.
   */
  jevObservation?: (input: { text: string; scope: string }) => void
}

export interface QqChannelHost {
  /** server 策略认证：令牌恒时比较，bot 身份绑定进会话。 */
  authenticateTransport(tokenRaw: string, botId: number): { ok: true; session_id: string } | { ok: false; code: string }
  handler(inboundRaw: unknown, sessionRef?: { session_id?: string }): Promise<QqChannelReceipt>
  /** 只读围栏：校验 ref 指向当前 ticket 的当前 assignment/epoch。 */
  report(refRaw: unknown, final: boolean): FenceOutcome
  close(): void
}

export const QQ_SOURCE = 'qq'

const QQ_INBOUND_IMAGE_LIMIT = 4
const QQ_INBOUND_IMAGE_KEYS = new Set(['kind', 'sub_type', 'summary', 'url', 'file'])
const BASE64_IMAGE = /^[A-Za-z0-9+/]+={0,2}$/

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * T04 (#98): strict parser for the bridge's normalized private-chat `content.images` array. Unknown fields, wrong
 * types, a non-whitelisted kind or more than four items reject the whole event before any ledger row exists.
 */
export function parseInboundImages(value: unknown): { ok: true; images: QqInboundImage[] } | { ok: false; code: string } {
  if (!Array.isArray(value)) return { ok: false, code: 'INVALID_IMAGES' }
  if (value.length > QQ_INBOUND_IMAGE_LIMIT) return { ok: false, code: 'TOO_MANY_IMAGES' }
  const images: QqInboundImage[] = []
  for (const item of value) {
    if (!isPlainRecord(item)) return { ok: false, code: 'INVALID_IMAGES' }
    if (Object.keys(item).some(key => !QQ_INBOUND_IMAGE_KEYS.has(key))) return { ok: false, code: 'INVALID_IMAGES' }
    const { kind, sub_type: subType, summary, url, file } = item
    if (kind !== 'image' && kind !== 'mface') return { ok: false, code: 'INVALID_IMAGES' }
    if (typeof subType !== 'number' || !Number.isSafeInteger(subType) || subType < 0) return { ok: false, code: 'INVALID_IMAGES' }
    if (typeof summary !== 'string' || summary.length > 256) return { ok: false, code: 'INVALID_IMAGES' }
    if (typeof url !== 'string' || url.length > 2048) return { ok: false, code: 'INVALID_IMAGES' }
    if (typeof file !== 'string' || file.length > 512) return { ok: false, code: 'INVALID_IMAGES' }
    images.push({ kind, sub_type: subType, summary, url, file })
  }
  return { ok: true, images }
}

interface LoadedQqImage {
  readonly buffer: Uint8Array
  readonly mime: QqImageMime
  readonly extension: string
  readonly sha256: string
  readonly name: string
  readonly sticker: boolean
}

/** Decodes a bounded `data:image/...;base64,` or `base64://` URL without any network access. */
function decodeInlineImage(url: string): Uint8Array | undefined {
  let base64: string | undefined
  if (url.startsWith('base64://')) base64 = url.slice('base64://'.length)
  else if (url.startsWith('data:')) {
    const marker = ';base64,'
    const index = url.indexOf(marker)
    if (index < 0) return undefined
    const header = url.slice(5, index)
    if (!header.startsWith('image/')) return undefined
    base64 = url.slice(index + marker.length)
  }
  if (base64 === undefined) return undefined
  if (base64.length > Math.ceil(STICKER_MAX_IMAGE_BYTES * 4 / 3) + 8) return undefined
  if (!BASE64_IMAGE.test(base64)) return undefined
  return Buffer.from(base64, 'base64')
}

/**
 * T04 (#98): downloads (SSRF-safe seam) or decodes one inbound image, then enforces the ≤5 MiB cap and whitelisted
 * magic bytes. Returns undefined when the image cannot be read; a private-chat message with text still proceeds.
 */
async function readInboundImage(image: QqInboundImage, deps: Pick<QqChannelHostDeps, 'fetchImage'>): Promise<LoadedQqImage | undefined> {
  let bytes: Uint8Array | undefined
  const url = image.url.trim()
  if (url.startsWith('base64://') || url.startsWith('data:')) {
    bytes = decodeInlineImage(url)
  } else if (/^https?:\/\//iu.test(url) && deps.fetchImage !== undefined) {
    try {
      const fetched = await deps.fetchImage(url)
      if (fetched.ok) bytes = fetched.buffer
    } catch { bytes = undefined }
  }
  if (bytes === undefined || bytes.byteLength === 0 || bytes.byteLength > STICKER_MAX_IMAGE_BYTES) return undefined
  const info = inspectStickerImage(bytes)
  if (info === null) return undefined
  const sha256 = stickerSha256(bytes)
  return {
    buffer: bytes,
    mime: info.mime,
    extension: info.extension,
    sha256,
    name: `qq-${sha256.slice(0, 12)}.${info.extension}`,
    sticker: image.kind === 'mface' || image.sub_type === 1,
  }
}

function channelOf(channel: ChannelV1, conversationId: string, mentioned: boolean): 'direct' | 'mention' | undefined {
  if (channel === 'private') return 'direct'
  return mentioned ? 'mention' : undefined
}

function authFromSession(session: TransportSession, inbound: { actor: { id: string }; bot_id: number; channel: ChannelV1; conversation_id: string }): AuthContextV1 {
  return {
    schema_version: 1,
    issued_by: 'transport',
    actor_id: inbound.actor.id,
    bot_id: session.bot_id,
    channel: inbound.channel,
    conversation_id: inbound.conversation_id,
    owner_private: inbound.channel === 'private',
    group: inbound.channel === 'group',
  }
}

/** Maps the intake result onto the serializable receipt field. */
function toDispatch(result: { kind: 'receipt'; command_id: string; result: unknown } | { kind: 'refused'; code: string }): QqManagementDispatch {
  if (result.kind === 'refused') return { kind: 'refused', command_id: null, code: result.code }
  return { kind: 'receipt', command_id: result.command_id, ...(result.kind === 'receipt' ? { receipt: result.result } : {}) }
}

/** Live tickets a replied-to trigger belongs to (open only, plus whether an ended one owns it so it is not resurrected). */
function ticketsOfTrigger(store: Store, triggerId: string): Ticket[] {
  return store.tickets.list().filter(ticket => ticket.origin.triggerId === triggerId || ticket.origin.triggerIds.includes(triggerId)
    || ticket.inputs.some(input => input.kind === 'trigger' && input.triggerId === triggerId))
}
/** The source of a ticket's origin trigger, taken from the authoritative ledger; undefined when none of them survives. */
function ticketOriginSource(store: Store, ticket: Ticket): string | undefined {
  for (const id of [ticket.origin.triggerId, ...ticket.origin.triggerIds]) {
    const source = store.triggers.get(id)?.source
    if (source !== undefined) return source
  }
  return undefined
}
/**
 * Open tickets whose delivery target is this conversation (private DM: the owner's task channel; group: its channels).
 * Only QQ-origin tickets count: a ticket opened by another source (e.g. an environment-report task that merely delivers
 * to the owner's private channel) is a delivery target, not a conversation counterpart — the owner's ordinary private
 * chat must stay a new conversation, never be swallowed as an input of that ticket (R4 real-run fix).
 */
function ticketsOfConversation(store: Store, conversationId: string, kind: 'private' | 'group'): Ticket[] {
  return store.tickets.list().filter(ticket => ticket.ended === undefined && ticketOriginSource(store, ticket) === QQ_SOURCE
    && [ticket.taskChannel, ...ticket.channels]
      .some(channel => channel !== undefined && channel.thread === conversationId && (channel.address?.kind ?? 'group') === kind))
}

/**
 * Router decision for one authenticated QQ event. An explicit reply reference or clear continuation phrase resolves private
 * continuation; a private stop command may target the sole live ticket. A new owner-private message is a fresh Brain decision, never
 * implicitly attached to an open task; ambiguity is a clarification, never a fan-out (R1 §7.1 precise continuation).
 * The actor/bot/conversation fields come from the transport session, not the message body.
 */
/** An explicit stop command from an owner: the only message that may authorize stopping a running ticket (R2 §8.1). */
export function isControlCommand(trigger: Trigger, policy: ChannelPolicy): boolean {
  // Injected/replayed frames are never a person's command, whatever their text or actor id says.
  if (trigger.human !== true || trigger.addressed === undefined || !policy.owner_ids.includes(trigger.actor.id)) return false
  return /^\s*(?:stop|cancel)\b|^\s*(?:停止|取消|别做了|不做了)/iu.test(trigger.text)
}

/** Explicit short continuation language may resume the sole live private task; a new task request never implies continuation. */
export function isExplicitContinuation(trigger: Trigger): boolean {
  if (trigger.human !== true || trigger.addressed === undefined) return false
  return /^(?:继续(?:上个|之前|刚才|这个)?(?:任务|工作)?|接着(?:做|处理|完成)?(?:这个任务)?|续做|resume(?: this task)?)[。！？.!?\s]*$/iu.test(trigger.text.trim())
}

/** A precise approval reference: an owner's private message that names the approval id and the decision, nothing else. */
export function approvalReference(trigger: Trigger, policy: ChannelPolicy, inbound: { channel: ChannelV1; conversation_id: string }): { id: string; decision: 'approve' | 'reject' } | undefined {
  if (trigger.human !== true || trigger.channel?.address?.kind !== 'private' || !policy.owner_ids.includes(trigger.actor.id)) return undefined
  const match = /^\s*(批准|同意|拒绝|approve|reject)\s+([0-9a-fA-F][0-9a-fA-F-]{7,63})\s*$/u.exec(trigger.text)
  if (match === null) return undefined
  return { id: match[2]!, decision: /^(批准|同意|approve)$/iu.test(match[1]!) ? 'approve' : 'reject' }
}

export function resolveDecision(store: Store, trigger: Trigger, inbound: { channel: ChannelV1; conversation_id: string; bot_id: number },
  policy: ChannelPolicy, paused: boolean): Decision {
  const replyTo = typeof trigger.meta.reply_to === 'string' && trigger.meta.reply_to !== '' ? trigger.meta.reply_to : undefined
  const control = isControlCommand(trigger, policy)
  let exact: string | null = null
  let ambiguous = false
  if (replyTo !== undefined) {
    const repliedKey = `qq:v1:${inbound.bot_id}:${inbound.channel}:${inbound.conversation_id}:${replyTo}`
    const tickets = ticketsOfTrigger(store, repliedKey)
    const live = tickets.filter(ticket => ticket.ended === undefined)
    if (live.length === 1) exact = live[0]!.id
    else if (live.length > 1) ambiguous = true
    // A reference to a terminal ticket wakes nothing: it is recorded, not resumed.
  } else if (inbound.channel === 'private' && (control || isExplicitContinuation(trigger))) {
    // A private task intent is new by default; only control commands or clear continuation language may infer a live ticket.
    const active = ticketsOfConversation(store, inbound.conversation_id, 'private')
    if (active.length === 1) exact = active[0]!.id
    else if (active.length > 1) ambiguous = true
  }
  const addressed = trigger.addressed !== undefined
  const approval = approvalReference(trigger, policy, inbound)
  if (approval !== undefined) trigger.meta.approval = approval
  if (control) {
    // The Router resolves the one ticket a stop command may end; no target or several means ask, never guess (R2 §8.1).
    if (exact !== null) trigger.meta.controlTarget = exact
  }
  return decide({
    knownActor: true,
    subscribed: true,
    addressed,
    fromOwner: policy.owner_ids.includes(trigger.actor.id),
    policyPaused: paused,
    scopeDenied: false,
    hasTaskIntent: addressed && policy.owner_ids.includes(trigger.actor.id),
    activeTicketId: exact,
    ambiguousTicket: ambiguous,
    hasApprovalRef: approval !== undefined,
    hasControlCommand: control,
  })
}

export function createQqChannelHost(deps: QqChannelHostDeps): QqChannelHost {
  const sessions = new Map<string, TransportSession>()
  const { store } = deps
  const acceptance = deps.acceptance ?? createLegacyAcceptanceAdapter({ store })

  const authenticateTransport = (tokenRaw: string, botId: number): { ok: true; session_id: string } | { ok: false; code: string } => {
    const expected = deps.transportToken()
    if (expected === undefined || expected === '') return { ok: false, code: 'TRANSPORT_TOKEN_UNSET' }
    const a = Buffer.from(String(tokenRaw), 'utf8')
    const b = Buffer.from(expected, 'utf8')
    if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, code: 'TRANSPORT_AUTH_FAILED' }
    if (!Number.isSafeInteger(botId) || botId <= 0) return { ok: false, code: 'INVALID_BOT_ID' }
    const session: TransportSession = { id: randomUUID(), bot_id: botId, authenticated_at_ms: Date.now() }
    sessions.set(session.id, session)
    return { ok: true, session_id: session.id }
  }

  const handler = async (inboundRaw: unknown, sessionRef?: { session_id?: string }): Promise<QqChannelReceipt> => {
    // T04 (#98): the bridge may attach a controlled `content.images` array on authorized owner-private chats. Pull it
    // out BEFORE the text-only contract validation, validate it strictly here, and let an image-only message pass the
    // text non-empty check with a temporary placeholder (the real trigger text is rebuilt from the summary below).
    let inboundImages: QqInboundImage[] = []
    let inboundOriginalText: string | undefined
    let inboundForValidation: unknown = inboundRaw
    if (isPlainRecord(inboundRaw) && isPlainRecord(inboundRaw.content) && 'images' in inboundRaw.content) {
      const parsedImages = parseInboundImages(inboundRaw.content.images)
      if (!parsedImages.ok) {
        return { status: 'rejected', code: parsedImages.code, field: 'content.images' }
      }
      inboundImages = parsedImages.images
      const { images: _images, ...restContent } = inboundRaw.content
      const rawText = restContent.text
      if (inboundImages.length > 0 && typeof rawText === 'string') inboundOriginalText = rawText
      inboundForValidation = {
        ...inboundRaw,
        content: {
          ...restContent,
          ...(inboundImages.length > 0 && typeof rawText === 'string' && rawText.trim() === '' ? { text: '[图片]' } : {}),
        },
      }
    }
    const validated = validateNormalizedInbound(inboundForValidation)
    if (!validated.ok) {
      return { status: 'rejected', code: validated.error.code, ...(validated.error.field === undefined ? {} : { field: validated.error.field }) }
    }
    const inbound = inboundOriginalText === undefined ? validated.value : { ...validated.value, content: { text: inboundOriginalText } }
    // transport 会话必须先存在，且 bot 身份由会话给出 —— 正文/模型 JSON 无法自授权
    const session = sessionRef?.session_id === undefined ? undefined : sessions.get(sessionRef.session_id)
    if (session === undefined) return { status: 'rejected', code: 'TRANSPORT_SESSION_REQUIRED' }
    if (session.bot_id !== inbound.bot_id) return { status: 'rejected', code: 'BOT_ID_MISMATCH' }

    // 缺策略 = 拒绝（fail-closed）；策略逐事件读取，撤权下一事件立即生效
    const policy = deps.policy()
    if (policy === undefined || (policy.owner_ids.length === 0 && policy.allowed_groups.length === 0)) {
      return { status: 'rejected', code: 'CHANNEL_POLICY_MISSING' }
    }
    const auth = authFromSession(session, inbound)
    const bound = bindAuthToInbound(inbound, auth)
    if (!bound.ok) return { status: 'rejected', code: bound.error.code }
    const acl = authorize(auth, bound.value.audience, policy)
    if (!acl.ok) return { status: 'rejected', code: acl.code }
    // T04 (#98): inbound images are only ever accepted from an authorized owner private chat; groups stay fail-closed.
    if (inboundImages.length > 0 && inbound.channel !== 'private') {
      return { status: 'rejected', code: 'GROUP_IMAGES_UNSUPPORTED', field: 'content.images' }
    }

    // T05/D5: an authenticated human inbound is the trusted Barge-in signal. It runs before management/onboarding
    // consumption so even a new control message can stop the previous expression; failures never block the intake.
    const human = !inbound.signals.injected && !inbound.signals.replayed
    try {
      deps.onHumanInbound?.({
        channel: inbound.channel,
        conversationId: inbound.conversation_id,
        mentionedBot: inbound.signals.mentioned_bot === true,
        replyToBot: inbound.signals.reply_to !== null && deps.botMessageIndex?.has(inbound.signals.reply_to) === true,
        human,
      })
    } catch { /* a Barge-in signal failure must never reject or delay the real inbound */ }

    // R4 §8.4: precise management control is consumed here — after transport auth + ACL, BEFORE normal routing/model
    // assembly. Owner-private human events only (checked inside the intake); anything else falls through untouched.
    const tierManagement = await deps.tierManagement?.handle({
      text: inbound.content.text, actorId: inbound.actor.id, channel: inbound.channel, conversationId: inbound.conversation_id,
      ownerIds: policy.owner_ids, human: !inbound.signals.injected && !inbound.signals.replayed,
      sourceEventRef: inbound.source_event_id, at: isoTime(new Date(inbound.received_at_ms).toISOString()),
    })
    const toolBundleManagement = tierManagement ?? await deps.toolBundleManagement?.handle({
      text: inbound.content.text, actorId: inbound.actor.id, channel: inbound.channel, conversationId: inbound.conversation_id,
      human: !inbound.signals.injected && !inbound.signals.replayed, sourceEventRef: inbound.source_event_id,
    })
    const projectManagement = toolBundleManagement ?? await deps.projectManagement?.handle({
      text: inbound.content.text, actorId: inbound.actor.id, channel: inbound.channel, conversationId: inbound.conversation_id,
      ownerIds: policy.owner_ids, human: !inbound.signals.injected && !inbound.signals.replayed,
      sourceEventRef: inbound.source_event_id, at: isoTime(new Date(inbound.received_at_ms).toISOString()),
    })
    const management = projectManagement ?? await deps.myFishManagement?.handle({
      text: inbound.content.text,
      actorId: inbound.actor.id,
      channel: inbound.channel,
      conversationId: inbound.conversation_id,
      ownerIds: policy.owner_ids,
      human: !inbound.signals.injected && !inbound.signals.replayed,
      sourceEventRef: inbound.source_event_id,
      at: isoTime(new Date(inbound.received_at_ms).toISOString()),
    })

    // T06: first-run onboarding and daily two-step profile edits are consumed BEFORE `resolveDecision`, so an active
    // onboarding turn cannot leak into Brain/Jev routing. Only authenticated human owner-private traffic is offered;
    // management commands already won above, and a duplicate event is never processed twice.
    const onboarding = management === undefined && deps.onboarding !== undefined
      && store.channelReceive.get(inbound.event_key) === undefined
      && inbound.channel === 'private'
      && inbound.signals.injected !== true && inbound.signals.replayed !== true
      && policy.owner_ids.includes(inbound.actor.id)
      ? await deps.onboarding.handle({
          text: inbound.content.text,
          actorId: inbound.actor.id,
          channel: inbound.channel,
          conversationId: inbound.conversation_id,
          ownerIds: policy.owner_ids,
          human: !inbound.signals.injected && !inbound.signals.replayed,
          at: isoTime(new Date(inbound.received_at_ms).toISOString()),
          eventKey: inbound.event_key,
        })
      : undefined

    // T07/D9: the two-step workspace-trash confirmation is the next owner-private controlled intake. It is checked
    // after onboarding and before `resolveDecision`, so a "确认删除"/"取消" answer can never become a Brain turn, a
    // Trigger, a Ticket or memory evidence; any unrelated text falls through unchanged.
    const trashConfirmation = onboarding === undefined && management === undefined && deps.workspaceTrashConfirmation !== undefined
      && store.channelReceive.get(inbound.event_key) === undefined
      && inbound.channel === 'private'
      && inbound.signals.injected !== true && inbound.signals.replayed !== true
      && policy.owner_ids.includes(inbound.actor.id)
      ? await deps.workspaceTrashConfirmation.handle({
          text: inbound.content.text,
          actorId: inbound.actor.id,
          channel: inbound.channel,
          conversationId: inbound.conversation_id,
          ownerIds: policy.owner_ids,
          human: !inbound.signals.injected && !inbound.signals.replayed,
          at: isoTime(new Date(inbound.received_at_ms).toISOString()),
          eventKey: inbound.event_key,
        })
      : undefined

    // T04 (#98): owner-private inbound images are fetched/decoded, bounded and magic-checked before anything reaches
    // the ledger. Viewing attachments (DSH attachments.saveImage) are attached to this turn's trigger; sticker-flagged
    // images are ALSO queued for silent background ingest after the receive commits (never blocking the chat).
    const loadedImages: LoadedQqImage[] = []
    for (const image of inboundImages) {
      const loaded = await readInboundImage(image, deps)
      if (loaded !== undefined) loadedImages.push(loaded)
    }
    if (inboundImages.length > 0 && loadedImages.length === 0 && inbound.content.text.trim() === '') {
      return { status: 'rejected', code: 'IMAGE_UNREADABLE', field: 'content.images' }
    }
    const attachmentRefs: QqAttachmentRef[] = []
    const attachmentKinds: ('sticker' | 'image')[] = []
    if (deps.saveImage !== undefined) {
      for (const image of loadedImages) {
        try {
          const ref = await deps.saveImage({ data: image.buffer, mediaType: image.mime, name: image.name })
          if (isPlainRecord(ref) && typeof ref.attachmentId === 'string' && ref.attachmentId !== '') {
            attachmentRefs.push(ref)
            attachmentKinds.push(image.sticker ? 'sticker' : 'image')
          }
        } catch { /* viewing is best effort; the chat still proceeds with the compact summary */ }
      }
    }
    const loadedKinds = loadedImages.map(image => image.sticker ? 'sticker' as const : 'image' as const)
    const imageSummary = loadedImages.length === 0 ? ''
      : loadedKinds.every(kind => kind === 'sticker') ? '[表情包]'
        : loadedKinds.some(kind => kind === 'sticker') ? '[表情包][图片]' : '[图片]'
    const triggerText = imageSummary === ''
      ? inbound.content.text
      : inbound.content.text.trim() === '' ? imageSummary : `${inbound.content.text} ${imageSummary}`

    // R1 §7.1: an execution task asked for in a group is private. The owner's private conversation is derived from the
    // server-side policy (actor listed as owner) and the transport's own conversation id — never from message content. When
    // the actor is not a known owner the mapping is absent and the Engine refuses to create a group-visible task.
    const privateChannel: ChannelRef | undefined = inbound.channel === 'group' && policy.owner_ids.includes(inbound.actor.id)
      ? { source: QQ_SOURCE, thread: inbound.actor.id, address: { conversation_id: inbound.actor.id, kind: 'private' } }
      : undefined
    const trigger: Trigger = {
      id: inbound.event_key,
      source: QQ_SOURCE,
      threads: [{ source: QQ_SOURCE, id: inbound.conversation_id }],
      actor: { source: QQ_SOURCE, id: inbound.actor.id },
      // 注入/回放帧是调试流量，不是真实人的消息
      human: !inbound.signals.injected && !inbound.signals.replayed,
      addressed: channelOf(inbound.channel, inbound.conversation_id, inbound.signals.mentioned_bot),
      at: isoTime(new Date(inbound.received_at_ms).toISOString()),
      text: triggerText,
      channel: { source: QQ_SOURCE, thread: inbound.conversation_id, address: { conversation_id: inbound.conversation_id, kind: inbound.channel } },
      ...(privateChannel ? { privateChannel } : {}),
      meta: {
        event_key: inbound.event_key,
        source_event_id: inbound.source_event_id,
        bot_id: inbound.bot_id,
        mentioned_bot: inbound.signals.mentioned_bot,
        reply_to: inbound.signals.reply_to,
        injected: inbound.signals.injected,
        replayed: inbound.signals.replayed,
        audience: bound.value.audience,
        ...(attachmentKinds.length > 0 ? { image_kinds: attachmentKinds } : {}),
        ...(attachmentRefs.length > 0 ? { attachments: attachmentRefs } : {}),
      },
    }
    // R1 §7.1/§8.1: the trusted Router places the message before it reaches the Engine. Only an explicit reply reference
    // maps an ordinary message to an existing Ticket; a new addressed owner-private intent goes to Brain, never to an
    // arbitrary open ticket. Stop commands may use the sole live ticket through the control-only target above.
    if (isControlCommand(trigger, policy)) trigger.meta.control = true
    // M34 单任务许可（R3 SnowLuma 详案 §5.3）：armed 许可且 bot/owner/recipient/输入 sha256/截止
    // 精确匹配的唯一入站获得窄的有效运行视图；其余任何入站（含全局 paused 下的一切）保持原判。
    const m34View = acceptance.m34.inboundView({ bot_id: inbound.bot_id, actor_id: inbound.actor.id,
      conversation_id: inbound.conversation_id, text: inbound.content.text, nowMs: Date.now() })
    const decision = resolveDecision(store, trigger, inbound, policy, (deps.paused?.() ?? false) && !m34View)
    trigger.meta.route = decision.action === 'ticket' && decision.ticketId !== null
      ? { mode: 'exact', ticketId: decision.ticketId }
      : { mode: 'none' }
    // 摘要绑定实际操作/授权/目标（R1 §7.2）：audience 来自 ACL 绑定结果，authorization 记录实际生效的授权口径。
    // 群侧口径必须包含实际生效的 allowed_groups（而不只是 owner_ids），否则撤/换群授权不会改变摘要；
    // owners 与 groups 都进摘要，任一变化都表现为「同键异参冲突」。
    // T04 (#98): inbound image attachments are registered as controlled pointers only (kind + content sha256) — never
    // the raw bridge URL (which may carry credentials) or any base64 bytes.
    const authorization = bound.value.audience.kind === 'group'
      ? `group-owner:owners=${(policy.owner_ids ?? []).join(',')};groups=${(policy.allowed_groups ?? []).join(',')}`
      : 'private-owner'
    const digest = payloadDigest(inbound, '', {
      operation: 'receive',
      authorization,
      attachments: loadedImages.map(image => `${image.sticker ? 'sticker' : 'image'}:${image.sha256}`),
    })

    // 原账本上的可靠接收：摘要记录与 Engine.receive 在同一事务内提交。
    // R4 §8.4：管理控制消息仍留一条可靠接收记录（幂等/对账），但绝不进 Engine.receive ——
    // 不建 Ticket、不算学习证据、不触发普通 Brain 决策；结构化回执挂在 accepted 上。
    const managementDispatch = management === undefined ? undefined : toDispatch(management)
    // #102 D2: the durable dispatch intent is written in this same receive transaction, so a crash after the commit
    // (before afterReceive, during the async Jev bypass, or while the Dialogue queue is not yet drained) is recoverable
    // from the Receive ledger alone. `accepted` still only means the receive is durably recorded.
    const dispatchRole: 'brain' | 'dialogue' | 'none' = decision.action === 'brain' ? 'brain' : decision.action === 'dialogue' ? 'dialogue' : 'none'
    const dispatchAudience: 'group' | 'private' = trigger.channel?.address.kind === 'private' ? 'private' : 'group'
    const dispatchLogicalSessionId = dispatchRole === 'none'
      ? null : `${dispatchRole}:${dispatchAudience}:${trigger.channel?.thread ?? trigger.threads[0]?.id ?? ''}`
    const dispatchRouteGeneration = dispatchLogicalSessionId === null
      ? 0 : store.get(KV.router.sessionGeneration(dispatchLogicalSessionId)) ?? 1
    const dispatchCreatedAtMs = Date.now()
    // Onboarding and the workspace-trash confirmation own their state transitions already; both still get the same
    // durable receive row for idempotency, but neither ever enters Engine.receive.
    const onboardingReply = onboarding?.reply
    const trashReply = trashConfirmation?.reply
    const controlledReply = onboardingReply ?? trashReply
    let result: { status: 'accepted' } | { status: 'duplicate' } | { status: 'conflict' }
    try {
      result = store.atomic(() => {
        const existing = store.channelReceive.get(inbound.event_key)
        if (existing !== undefined) {
          if (existing.payload_sha256 !== digest) return { status: 'conflict' as const }
          // Controlled (onboarding / trash-confirmation) traffic never enters Engine.receive; a replay must not
          // invent a chat trigger. Older rows carry the historical `onboarding` marker.
          if (existing.args_digest !== 'onboarding' && existing.args_digest !== 'controlled') void deps.receive(trigger) // 已入库：幂等重放，Engine 以 trigger.id 去重
          return { status: 'duplicate' as const }
        }
        if (m34View) {
          // M34：认领与接收同一事务——namespace 复核不过（旧 Ticket/待发 receipt/Effect）或已被
          // 其他 trigger 认领时整事务回滚拒绝，绝不清空旧记录，也绝不让第二条输入启新任务。
          const claimed = acceptance.m34.claimInbound(inbound.event_key)
          if (!claimed.ok) throw new Error(claimed.code)
        }
        if (managementDispatch === undefined && controlledReply === undefined) void deps.receive(trigger)
        store.channelReceive.put({
          event_key: inbound.event_key,
          payload_sha256: digest,
          args_digest: onboardingReply !== undefined ? 'onboarding' : trashReply !== undefined ? 'controlled' : '',
          trigger_id: inbound.event_key,
          audience: bound.value.audience,
          received_at_ms: Date.now(),
        })
        if (managementDispatch === undefined && controlledReply === undefined) {
          store.set(KV.router.dispatchIntent(inbound.event_key), {
            schema_version: 1,
            eventKey: inbound.event_key,
            triggerId: inbound.event_key,
            role: dispatchRole,
            action: decision.action,
            reason: decision.reason,
            ticketId: decision.ticketId,
            needsClarification: decision.needsClarification,
            logicalSessionId: dispatchLogicalSessionId,
            routeGeneration: dispatchRouteGeneration,
            createdAtMs: dispatchCreatedAtMs,
            state: 'pending',
          })
        }
        return { status: 'accepted' as const }
      })
    } catch {
      return { status: 'rejected', code: 'RECEIVE_TRANSACTION_FAILED' }
    }
    if (result.status === 'conflict') return { status: 'conflict', code: 'IDEMPOTENCY_CONFLICT' }
    if (result.status === 'accepted') {
      if (controlledReply !== undefined) {
        // The controlled state transition is durable before this courtesy reply is attempted. A send failure must not
        // turn a committed receive into a false rejection; the next user message resumes from the stored state.
        try {
          await deps.sendViaBridge({ channel: 'private', conversation_id: inbound.conversation_id, text: controlledReply,
            client_msg_id: `${onboardingReply !== undefined ? 'onboarding' : 'controlled'}:${inbound.event_key}` })
        } catch { /* state is durable; a lost reply is retried by the user's next turn */ }
      } else if (managementDispatch === undefined) {
        // Shadow observation only: local filter + typed adapter; its result is never consulted by the Router.
        try { deps.jevObservation?.({ text: inbound.content.text, scope: `qq:${inbound.channel}:${inbound.conversation_id}` }) } catch { /* shadow never blocks delivery */ }
        // The receive transaction has committed above: a hook failure here must NOT turn this receipt into a false
        // 'rejected' (the ledger does hold the receive) nor be swallowed by the transaction catch silently — the
        // Router hook traces its own durable reason for every dispatch step and failure.
        deps.afterReceive?.(trigger, decision)
        // T04 (#98): sticker-flagged private images (image sub_type 1 / mface) are ingested in the background AFTER the
        // receive commits. It never delays this turn, never emits a system notice, and its failure stays silent (the
        // StickerIngestService dedupes by sha256 and tags/falls back on its own). Ordinary sub_type 0 images are only
        // viewing context and are never auto-ingested.
        const ingest = deps.ingestSticker
        if (ingest !== undefined) {
          for (const image of loadedImages) {
            if (!image.sticker) continue
            void (async () => {
              try { await ingest({ buffer: image.buffer, filename: image.name }) } catch { /* silent background ingest */ }
            })()
          }
        }
      }
      return { status: 'accepted', receive_id: inbound.event_key, ...(managementDispatch === undefined ? {} : { management: managementDispatch }) }
    }
    return { status: result.status, receive_id: inbound.event_key }
  }

  const report = (refRaw: unknown, _final: boolean): FenceOutcome => {
    void _final // 终态只能由原 Engine 的执行路径写入；本围栏只读
    const ref = validateExecutionRef(refRaw)
    if (!ref.ok) return 'unknown_ref'
    const ticket = store.tickets.get(ref.value.ticket_id)
    if (ticket === undefined) return 'unknown_ref'
    if (ticket.ended !== undefined) return 'terminal'
    const latest = ticket.assignments.at(-1)
    if (latest === undefined) return 'unknown_ref'
    if (latest.id !== ref.value.assignment_id) return 'stale_owner'
    if (ticket.assignments.length !== ref.value.owner_epoch) return 'stale_owner'
    return 'accepted'
  }

  return { authenticateTransport, handler, report, close: () => sessions.clear() }
}

// ---------------------------------------------------------------- qq SourceKind

const QqSourceConfigSchema = z.object({}).strict()
type QqSourceConfig = z.infer<typeof QqSourceConfigSchema>

const QqPolicyPartSchema = z.object({ allowed: z.array(z.object({ id: z.string().trim().min(1), name: z.string().trim().optional() }).strict()).default([]) }).passthrough()

/** `qq` SourceKind：出站经原 Outbox→SourceRegistry，发送结果映射为六态账本输入。 */
/**
 * Outbound grant check against the CURRENT host policy (R1 §7.1/§7.3): the ACL that admitted an event is the same ACL
 * that must still allow the outbound target when the Outbox actually dispatches. `policy()` is read on every check, so
 * revoking a group/owner grant stops queued receipts instead of letting them ride a stale admission decision.
 */
export function policyAllowsTarget(policy: ChannelPolicy | undefined, address: Record<string, string>): boolean {
  if (policy === undefined) return false
  const target = address.conversation_id ?? ''
  if (target === '') return false
  return address.kind === 'private' ? policy.owner_ids.includes(target) : policy.allowed_groups.includes(target)
}

export function qqSourceKind(deps: { sendViaBridge: QqChannelHostDeps['sendViaBridge']; sendViaBridgeFile?: QqChannelHostDeps['sendViaBridgeFile'];
  sendViaBridgeImage?: QqChannelHostDeps['sendViaBridgeImage'];
  fileCapabilities?: QqChannelHostDeps['fileCapabilities']; policy?: () => ChannelPolicy | undefined; botMessageIndex?: QqBotMessageIndex }) {
  return {
    kind: QQ_SOURCE,
    title: { zh: 'QQ（OneBot 桥）', en: 'QQ (OneBot bridge)' },
    description: { zh: '经受控 QQ 桥 router-only 接缝收发的会话来源。', en: 'Conversations received through the controlled QQ bridge router-only seam.' },
    schema: QqSourceConfigSchema,
    fields: [],
    health: ['qq'],
    durableDelivery: true as const,
    scope: () => ({ listened: true, observed: false }),
    policy: {
      schema: QqPolicyPartSchema,
      fields: [{
        key: 'allowed',
        label: { zh: '允许发起任务的成员', en: 'Members allowed to originate work' },
        type: 'rows' as const,
        columns: [
          { key: 'id', label: { zh: 'QQ 号', en: 'QQ ID' }, type: 'text' as const },
          { key: 'name', label: { zh: '备注', en: 'Note' }, type: 'text' as const, optional: true },
        ],
      }],
      explicit: { zh: '私聊机器人或群里 @ 机器人', en: 'Direct message or @mention the bot' },
    },
    channel: {
      // 每次出站前由 Outbox 重新调用：撤权后已入队的回执不能再发（无 policy 即默认拒绝）
      allowed: (address: Record<string, string>, _config?: unknown) => policyAllowsTarget(deps.policy?.(), address),
      async send(_host: unknown, message: { id: string; channel: { thread: string; address: Record<string, string> }; text: string }) {
        const conversationId = message.channel.thread
        // 会话类型在 Trigger.channel.address.kind 里（private 会话的 id 即对方 QQ 号）
        const channelKind: ChannelV1 = message.channel.address.kind === 'private' ? 'private' : 'group'
        // 第二道闸：即使调用方跳过了 channelAllowed，撤权后的目标也不交给桥
        if (!policyAllowsTarget(deps.policy?.(), message.channel.address)) return 'gone' as const
        const result = await deps.sendViaBridge({ channel: channelKind, conversation_id: conversationId, text: message.text, client_msg_id: message.id })
        // 成功时把桥的确认层级与渠道消息 id 结构化返回：`sent` 只表示「桥确认了本次 OneBot 请求」，不是 QQ 落库/已读。
        if (result.status === 'sent') {
          // T05/D5: remember the bridge-confirmed bot message id so only a genuine reply to this bot counts as replyToBot.
          if (result.message_id !== undefined && result.message_id !== '') deps.botMessageIndex?.remember(result.message_id)
          return {
            status: 'sent' as const,
            confirmation: { level: 'transport-echo' as const, ...(result.message_id === undefined ? {} : { channel_message_id: result.message_id }) },
          }
        }
        if (result.status === 'unknown') return 'unknown' as const
        if (result.provably_not_submitted === true) {
          throw new NotSubmittedError(result.reason ?? result.code ?? 'bridge refused before submission',
            { retryable: result.retryable !== false, ...(result.code === undefined ? {} : { code: result.code }) })
        }
        return 'unknown' as const
      },
      // T04 (#98): controlled inline image/sticker branch of the one Outbox → SourceRegistry → bridge sendRouterImage.
      async sendImage(_host: unknown, message: { id: string; channel: { thread: string; address: Record<string, string> } },
        image: OutboundStickerPayload | OutboundImagePayload) {
        const conversationId = message.channel.thread
        const channelKind: ChannelV1 = message.channel.address.kind === 'private' ? 'private' : 'group'
        if (!policyAllowsTarget(deps.policy?.(), message.channel.address)) throw new NotSubmittedError('target revoked before submission')
        const bridgeImage = deps.sendViaBridgeImage
        if (typeof bridgeImage !== 'function') throw new NotSubmittedError('bridge has no image seam')
        const contentBase64 = image.contentBase64
        if (typeof contentBase64 !== 'string' || contentBase64 === '') throw new NotSubmittedError('image payload has no bytes')
        const subType = image.subType ?? (image.kind === 'sticker' ? 1 : 0)
        const summary = image.summary ?? (image.kind === 'sticker' ? '[动画表情]' : undefined)
        const result = await bridgeImage({
          channel: channelKind, conversation_id: conversationId, content_base64: contentBase64, mime: image.mime, sub_type: subType,
          ...(summary === undefined || summary === '' ? {} : { summary }), client_msg_id: message.id,
        })
        if (result.status === 'sent' || (result.status === undefined && result.ok === true)) {
          if (result.message_id !== undefined && result.message_id !== '') deps.botMessageIndex?.remember(result.message_id)
          return {
            status: 'sent' as const,
            confirmation: { level: 'transport-echo' as const, ...(result.message_id === undefined ? {} : { channel_message_id: result.message_id }) },
          }
        }
        if (result.status === 'unknown') return 'unknown' as const
        if (result.provably_not_submitted === true) {
          throw new NotSubmittedError(result.reason ?? result.code ?? 'bridge refused the image before submission',
            { retryable: result.retryable !== false, ...(result.code === undefined ? {} : { code: result.code }) })
        }
        return 'unknown' as const
      },
      link: (address: Record<string, string>) => ({ url: '', label: { zh: `QQ 会话 ${address.conversation_id ?? ''}`, en: `QQ conversation ${address.conversation_id ?? ''}` } }),
      // R3 §3.4: the evidence-backed file capability, re-read on every gate so a capability withdrawal stops new stages.
      capabilities: () => deps.fileCapabilities?.(),
      async sendArtifact(_host: unknown, message: { id: string; channel: { thread: string; address: Record<string, string> }; artifact: { filename: string; manifestId: string } },
        staged: { path: string; bytes: number; sha256: string; mode?: 'local_path' | 'inline_base64'; contentBase64?: string }) {
        const conversationId = message.channel.thread
        const channelKind: ChannelV1 = message.channel.address.kind === 'private' ? 'private' : 'group'
        // 第二道闸：即使调用方跳过了 channelAllowed，撤权后的目标也不交给桥（提交前拒绝，可证未提交）。
        if (!policyAllowsTarget(deps.policy?.(), message.channel.address)) throw new NotSubmittedError('target revoked before submission')
        const bridgeFile = deps.sendViaBridgeFile
        if (typeof bridgeFile !== 'function') throw new NotSubmittedError('bridge has no file seam')
        // D9 (#48): inline_base64 sends the sealed bytes (no path) so a containerised NapCat never needs a mounted state dir.
        const inline = staged.mode === 'inline_base64' && typeof staged.contentBase64 === 'string' && staged.contentBase64 !== ''
        const result = inline
          ? await bridgeFile({ channel: channelKind, conversation_id: conversationId, path: '', name: message.artifact.filename,
              client_msg_id: message.id, mode: 'inline_base64', contentBase64: staged.contentBase64 })
          : await bridgeFile({ channel: channelKind, conversation_id: conversationId, path: staged.path,
              name: message.artifact.filename, client_msg_id: message.id, ...(staged.mode === undefined ? {} : { mode: staged.mode }) })
        // 只有真实非空 file_id 才值得被映射成 file_action_ack；其余一切（临时路径、同名文件、null）都不补造。
        if (result.status === 'sent') {
          const fileId = typeof result.file_id === 'string' && result.file_id !== '' ? result.file_id : undefined
          return {
            status: 'sent' as const,
            confirmation: fileId === undefined
              ? { level: 'transport-echo' as const }
              : { level: 'file_action_ack' as const, ...(result.message_id === undefined ? {} : { channel_message_id: result.message_id }) },
            ...(fileId === undefined ? {} : { file_id: fileId }),
            ...(result.reason === undefined ? {} : { reason: result.reason }),
          }
        }
        if (result.status === 'unknown') return 'unknown' as const
        if (result.provably_not_submitted === true) {
          throw new NotSubmittedError(result.reason ?? result.code ?? 'bridge refused the file before submission',
            { retryable: result.retryable !== false, ...(result.code === undefined ? {} : { code: result.code }) })
        }
        return 'unknown' as const
      },
    },
  }
}

export { NotSubmittedError }
