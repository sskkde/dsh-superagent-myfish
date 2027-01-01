/** Reliable outbound message delivery backed by persistent receipts and retried reply effects. */
import { createHash } from 'node:crypto'
import { latestAssignment, runningAssignment, type DialogueRoleDeliveryBinding, type OutboundImagePayload, type OutboundMessage,
  type OutboundStickerPayload, type Outbox as OutboxPort, type ReplyStatus, type Ticket } from '../core/index.ts'
import type { Commands } from '../infra/commands.ts'
import { checkedImText } from '../infra/text.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import { NotSubmittedError } from '../sources/kind.ts'
import { FAILURES_BEFORE_ERROR, Later, type Effects } from './effects.ts'
import { FILE_ACTION_ACK, INLINE_BASE64_MAX_BYTES, inlineBase64WireBytes, type SealedDeliveryRefV1 } from './artifacts.ts'
import type { M34OutboxGate } from './m34-run-permit.ts'
import type { Store } from './store.ts'
import type { OutboxAcceptancePort } from './acceptance-adapter.ts'

const addressKey = (channel: OutboundMessage['channel']): string => `${channel.source}:${channel.address.kind}:${channel.address.conversation_id}`
const toTaskChannel = (channel: OutboundMessage['channel'], task: OutboundMessage['channel']): boolean => addressKey(channel) === addressKey(task)

/** T04 (#98): single-image hard cap shared with the bridge and the sticker library. */
export const OUTBOUND_IMAGE_MAX_BYTES = 5 * 1024 * 1024
const OUTBOUND_IMAGE_MIMES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/

/** Compact, de-identified canonical summary: tag text is stripped of control/bracket characters and bounded. */
function compactImageSummary(payload: OutboundStickerPayload | OutboundImagePayload): string {
  if (payload.kind !== 'sticker') return '[图片]'
  const tag = payload.tag.replace(/[\u0000-\u001f\u007f\[\]<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 32)
  return `[表情包: ${tag === '' ? '表情包' : tag}]`
}

/** Validate the controlled in-memory image payload before anything is queued or persisted. */
function validateOutboundImagePayload(payload: OutboundStickerPayload | OutboundImagePayload): void {
  if (!OUTBOUND_IMAGE_MIMES.has(payload.mime)) throw new Error('IMAGE_INTENT_INVALID: unsupported mime')
  if (typeof payload.contentBase64 !== 'string' || payload.contentBase64 === '') {
    throw new Error('IMAGE_INTENT_INVALID: contentBase64 is required')
  }
  if (!BASE64_PATTERN.test(payload.contentBase64)) throw new Error('IMAGE_INTENT_INVALID: contentBase64 is not base64')
  if (Buffer.from(payload.contentBase64, 'base64').byteLength > OUTBOUND_IMAGE_MAX_BYTES) {
    throw new Error('IMAGE_INTENT_INVALID: image exceeds 5 MiB')
  }
  if (payload.subType !== undefined && (!Number.isSafeInteger(payload.subType) || payload.subType < 0)) {
    throw new Error('IMAGE_INTENT_INVALID: subType')
  }
  if (payload.kind === 'sticker') {
    if (typeof payload.stickerId !== 'string' || payload.stickerId.trim() === '') throw new Error('IMAGE_INTENT_INVALID: stickerId')
    if (typeof payload.tag !== 'string' || payload.tag.trim() === '') throw new Error('IMAGE_INTENT_INVALID: sticker tag')
  }
}

function isDialogueRoleBinding(value: unknown): value is DialogueRoleDeliveryBinding {
  if (typeof value !== 'object' || value === null) return false
  const binding = value as Partial<DialogueRoleDeliveryBinding>
  return binding.role === 'dialogue' && typeof binding.logicalSessionId === 'string' && binding.logicalSessionId !== ''
    && typeof binding.purpose === 'string' && binding.purpose !== '' && Number.isSafeInteger(binding.generation) && binding.generation! >= 1
    && (binding.audience === 'group' || binding.audience === 'private' || binding.audience === 'task')
    && typeof binding.agentSessionId === 'string' && binding.agentSessionId !== ''
    && (binding.taskRef === undefined || (typeof binding.taskRef === 'string' && binding.taskRef !== ''))
}
/** The initial bounded retry total for one artifact intent (R3 §3.4): only provably-not-submitted attempts consume it. */
export const MAX_ARTIFACT_ATTEMPTS = 2

/**
 * R3 交接 A2 — the trusted evidence a verification exit may act on. `file_action_ack` is a MATCHING trusted
 * confirmation (a verified file action with a real non-empty file_id, obtained by a text `get_msg` or a file_id
 * recheck); `stop_verification` is a human's decision to stop verifying, which never washes the unknown state.
 */
export type DeliveryEvidence =
  | { kind: 'file_action_ack'; fileId: string; messageId?: string; verifiedVia: 'get_msg' | 'file_id_recheck'; attemptId?: string }
  | { kind: 'stop_verification'; reason: string }

/** A reconcile outcome: the unknown became a confirmed send, the verification stopped, or the evidence refused. */
export type ReconcileResult = { ok: true; outcome: 'sent' | 'verification_stopped' } | { ok: false; code: string }

export interface OutboxHost {
  readonly store: Pick<Store, 'atomic' | 'receipts' | 'deliveries' | 'tickets' | 'triggers'>
  readonly effects: Pick<Effects, 'enqueue' | 'cancel' | 'handle' | 'idle'>
  readonly sources: Pick<SourceRegistry, 'instance' | 'channelAllowed' | 'send' | 'durable' | 'artifactCapability'>
  /**
   * The R3 ArtifactPort: staging of sealed packages for one attempt, and its release. Optional so a host without the
   * ArtifactPort keeps working for text — the first artifact intent without it is refused before staging or submit.
   */
  readonly artifacts?: Pick<import('./artifacts.ts').Artifacts, 'prepareDelivery' | 'releaseStage'>
  /** Unified historical acceptance view; when present it supersedes the raw legacy fields below. */
  readonly acceptance?: OutboxAcceptancePort
  /** M34 单任务批次许可的 deliver 入口核验（详案 §5.3）；undefined 时行为与原来完全一致。 */
  readonly m34Gate?: M34OutboxGate
  /** R4/R5 文件门：本批 owner-private 文件预算（≤4 次 attempt、单个 ≤64 KiB Markdown、单 intent 单次）。 */
  readonly artifactGate?: M34OutboxGate
  /** Live gate for newly bound Dialogue receipts, re-read immediately before transport; unflagged legacy intents bypass it. */
  readonly validateDialogueDelivery?: (binding: DialogueRoleDeliveryBinding, message: OutboundMessage) => boolean
  /**
   * Run-only one-shot text budget (round-2 B4/B6). Called synchronously immediately before the external text submit, with
   * the same durable attempt already begun; a refusal is provably not submitted, settles the receipt and is never retried.
   */
  readonly reserveTextAttempt?: (receipt: OutboundMessage) => { ok: true } | { ok: false; code: string }
  /** A closed-scope run must never fall through to the legacy transport. */
  readonly requireDurableDelivery?: boolean
  /**
   * D10 (#48): called synchronously once an artifact intent settles as `failed` or `unknown`, or was dropped/refused before
   * submit — the host sends the owner a redacted failure receipt so an approved file never ends silently. `reason` is a
   * redacted reason code (for example `CAPABILITY_NOT_VERIFIED`), never a raw error message or path.
   */
  readonly onArtifactDeliveryFailed?: (info: { intentId: string; ticketId?: string; reason: string; mayHaveSubmitted: boolean }) => void
  /**
   * D4 (#103): called once for every terminal text/artifact/image delivery settlement, so the host's recent-summary state
   * is derived from the durable Outbox receipt (never from a submit-time assumption). `reason` is a redacted code.
   */
  readonly onDeliverySettled?: (info: { intentId: string; ticketId?: string; kind: 'text' | 'artifact' | 'image';
    state: 'sent' | 'unknown' | 'failed'; reason?: string }) => void
  readonly commands: Commands
  /** Current deployment backend gate for ticket-bound intents; absent in minimal hosts. */
  readonly executionAllowed?: (ticket: Ticket) => boolean
  paused(): boolean
}

/**
 * Persists outbound channel messages as receipts and delivers them sequentially through `Effects` and `SourceRegistry`.
 * Implements the core `Outbox` port for `Engine` and source contexts, ensuring per-conversation ordering for each ticket until an earlier message fails repeatedly.
 * Messages wait while processing is paused or their source is unavailable, and settle as dropped when the target conversation is ignored or gone.
 */
export class Outbox implements OutboxPort {
  /** In-memory image bytes keyed by intent id; never persisted (a receipt carries only the compact marker/summary). */
  private readonly imagePayloads = new Map<string, OutboundStickerPayload | OutboundImagePayload>()
  private readonly acceptance: OutboxAcceptancePort
  constructor(private readonly host: OutboxHost) {
    this.acceptance = host.acceptance ?? {
      ...(host.m34Gate === undefined ? {} : { m34Gate: host.m34Gate }),
      ...(host.artifactGate === undefined ? {} : { artifactGate: host.artifactGate }),
      ...(host.reserveTextAttempt === undefined ? {} : { reserveTextAttempt: host.reserveTextAttempt }),
      requireDurableDelivery: host.requireDurableDelivery === true,
      verifyStagedBinding: host.artifactGate !== undefined,
    }
    host.effects.handle('reply', (_payload, id) => this.deliver(id), { limit: () => host.paused() ? 0 : 1, retry: [5000, 300_000] })
    // R1 §7.3 recovery: residual `sending` attempts converge to `unknown` (may have submitted)
    // and are never re-sent by a plain retry.
    const reconciled: string[] = []
    host.store.atomic(() => {
      for (const receipt of host.store.receipts.waiting()) {
        if (receipt.delivery?.state === 'sending') reconciled.push(receipt.id)
      }
      host.store.deliveries.reconcileSending()
    })
    for (const id of reconciled) {
      const receipt = host.store.receipts.get(id)
      if (receipt !== undefined) this.deliverySettled(receipt, 'unknown', 'RECONCILED_SENDING')
    }
  }
  /** Record a message receipt and enqueue its delivery effect atomically; duplicate message IDs are ignored. */
  send(message: OutboundMessage): void {
    if (message.sticker !== undefined && message.image !== undefined) {
      throw new Error('IMAGE_INTENT_AMBIGUOUS: a message carries one sticker or image payload')
    }
    const imagePayload = message.sticker ?? message.image
    if (imagePayload !== undefined) validateOutboundImagePayload(imagePayload)
    // Validate IM reply length here; acknowledgements are already validated when decided.
    if (message.kind === 'reply' && message.channel.source === 'feishu') checkedImText(message.text)
    // R1 §7.2: every ticket-bound intent names its exact owner; a ticketId-only path (or a ref for another ticket) is refused
    // at the submit entry instead of being treated as never stale.
    if (message.ticketId !== undefined) {
      if (message.execution === undefined) throw new Error('EXECUTION_REF_REQUIRED: a ticket-bound message needs a trusted Assignment ref')
      if (message.execution.ticketId !== message.ticketId) throw new Error('EXECUTION_REF_MISMATCH: the ref names another ticket')
    }
    // R3 §3.4: a file is an artifact payload with its manifest, package hash and delivery key — never a path in the
    // legacy text string. An artifact intent is always ticket-bound (its obligation lives with the task).
    if (message.artifact !== undefined) {
      const payload = message.artifact
      if (message.ticketId === undefined || message.execution === undefined) throw new Error('ARTIFACT_INTENT_UNBOUND: a file delivery names its ticket and owner')
      if (!Number.isSafeInteger(payload.manifestRevision) || payload.manifestRevision < 1) throw new Error('ARTIFACT_INTENT_INVALID: manifest revision')
      if (!(payload.bytes > 0) || !/^[0-9a-f]{64}$/.test(payload.packageSha256) || payload.deliveryKey === '' || payload.filename === '') {
        throw new Error('ARTIFACT_INTENT_INVALID: package payload')
      }
    }
    const { store, effects } = this.host
    if (imagePayload === undefined) {
      store.atomic(() => { if (store.receipts.add(message)) effects.enqueue('reply', message.id, {}) })
      return
    }
    // T04 (#98): only the compact de-identified summary and byte-less metadata reach SQLite. The bytes ride the
    // in-memory map until this Outbox dispatches the one intent; they are never written to the durable receipt, an
    // attempt row or memory capture.
    const summary = compactImageSummary(imagePayload)
    let persisted: OutboundMessage
    if (imagePayload.kind === 'sticker') {
      const stripped: OutboundStickerPayload = {
        kind: 'sticker', stickerId: imagePayload.stickerId, tag: imagePayload.tag, mime: imagePayload.mime,
        ...(imagePayload.subType === undefined ? {} : { subType: imagePayload.subType }),
        ...(imagePayload.summary === undefined ? {} : { summary: imagePayload.summary }),
      }
      persisted = { ...message, text: summary, sticker: stripped }
    } else {
      const stripped: OutboundImagePayload = {
        kind: 'image', mime: imagePayload.mime,
        ...(imagePayload.imageId === undefined ? {} : { imageId: imagePayload.imageId }),
        ...(imagePayload.subType === undefined ? {} : { subType: imagePayload.subType }),
        ...(imagePayload.summary === undefined ? {} : { summary: imagePayload.summary }),
      }
      persisted = { ...message, text: summary, image: stripped }
    }
    let added = false
    store.atomic(() => {
      added = store.receipts.add(persisted)
      if (added) effects.enqueue('reply', message.id, {})
    })
    if (added) this.imagePayloads.set(message.id, imagePayload)
  }
  status(id: string): ReplyStatus | undefined { return this.host.store.receipts.get(id)?.status }
  /**
   * A8 — the contract's six-state delivery view of ONE intent (`OutboxState`), with its attempt facts: the query face
   * over the same durable ledger the submit path writes. Read-only; an unknown intent is `undefined`.
   */
  deliveryStatus(intentId: string): { state: 'queued' | 'sending' | 'sent' | 'unknown' | 'failed' | 'superseded' | 'none'; attempts: number; may_have_submitted: boolean;
    updated_at?: string; channel_confirmation?: { level: string; channel_message_id?: string }; verification_stopped?: { at: string; reason: string };
    attempts_detail?: import('./store.ts').SendAttemptDetail[] } | undefined {
    const receipt = this.host.store.receipts.get(intentId)
    if (receipt === undefined) return undefined
    const delivery = receipt.delivery
    return {
      state: delivery?.state ?? 'none', attempts: delivery?.attempts ?? 0, may_have_submitted: delivery?.may_have_submitted === true,
      ...(delivery?.updated_at !== undefined ? { updated_at: delivery.updated_at } : {}),
      ...(delivery?.channel_confirmation !== undefined ? { channel_confirmation: delivery.channel_confirmation } : {}),
      ...(delivery?.verification_stopped !== undefined ? { verification_stopped: delivery.verification_stopped } : {}),
      ...(delivery?.attempts_detail !== undefined ? { attempts_detail: delivery.attempts_detail } : {}),
    }
  }
  /** A8 — the six-state delivery views of one ticket's intents (or every intent), newest first. */
  deliveryStatuses(ticketId?: string): { intent_id: string; kind: OutboundMessage['kind']; artifact?: { filename: string; bytes: number; packageSha256: string; manifestId: string }; delivery: NonNullable<ReturnType<Outbox['deliveryStatus']>> }[] {
    return this.host.store.receipts.list(ticketId).map(receipt => ({
      intent_id: receipt.id, kind: receipt.kind,
      ...(receipt.artifact !== undefined ? { artifact: { filename: receipt.artifact.filename, bytes: receipt.artifact.bytes,
        packageSha256: receipt.artifact.packageSha256, manifestId: receipt.artifact.manifestId } } : {}),
      delivery: this.deliveryStatus(receipt.id)!,
    }))
  }
  /**
   * R3 交接 A2 — the read-only verification view of one intent's durable attempt ledger: the six-state aggregate, the
   * bounded submit attempts with their three phases, and the evidence each carries. Mutates nothing; a missing intent is
   * `undefined`, so an operator cannot invent facts about an id that never queued.
   */
  inspectAttempt(intentId: string, attemptId?: string): { state: 'queued' | 'sending' | 'sent' | 'unknown' | 'failed' | 'superseded'; attempts: number; may_have_submitted: boolean; updated_at: string; verification_stopped?: { at: string; reason: string };
    attempts_detail?: import('./store.ts').SendAttemptDetail[]; attempt?: import('./store.ts').SendAttemptDetail } | undefined {
    const delivery = this.host.store.deliveries.get(intentId)
    if (delivery === undefined) return undefined
    const detail = delivery.attempts_detail ?? []
    // The named attempt, else the LATEST one — the one an operator reconciling an unknown delivery cares about.
    const attempt = attemptId !== undefined ? detail.find(item => item.attempt_id === attemptId) : detail.at(-1)
    return { ...delivery, ...(attempt === undefined ? {} : { attempt }) }
  }
  /**
   * R3 交接 A2 — the verification exit for an intent whose last submit is `unknown` (persistently pending, never
   * auto-retried). Only a MATCHING trusted `file_action_ack` moves unknown→sent: the evidence names the attempt (or the
   * latest admissible one), carries a real non-empty file_id, and the attempt must not already be provably
   * not-submitted or confirmed. `stop_verification` records the human decision as a disposition marker and keeps the
   * state unknown. Anything else refuses, so an outbox can never be washed to sent by an unmatching proof.
   */
  reconcile(intentId: string, evidence: DeliveryEvidence): ReconcileResult {
    const delivery = this.host.store.deliveries.get(intentId)
    if (delivery === undefined) return { ok: false, code: 'DELIVERY_INTENT_UNKNOWN' }
    if (evidence.kind === 'stop_verification') {
      if (delivery.state !== 'unknown') return { ok: false, code: 'DELIVERY_NOT_UNKNOWN' }
      return this.host.store.atomic(() => this.host.store.deliveries.stopVerification(intentId, evidence.reason)
        ? { ok: true, outcome: 'verification_stopped' as const } : { ok: false, code: 'DELIVERY_NOT_UNKNOWN' as const })
    }
    if (typeof evidence.fileId !== 'string' || evidence.fileId.trim() === '') return { ok: false, code: 'EVIDENCE_FILE_ID_REQUIRED' }
    // The state gate comes first: evidence for an unknown delivery is meaningless on any other state.
    if (delivery.state !== 'unknown') return { ok: false, code: 'DELIVERY_NOT_UNKNOWN' }
    const detail = delivery.attempts_detail ?? []
    const admissible = detail.filter(item => item.outcome !== 'not_submitted' && item.outcome !== 'confirmed')
    const attempt = evidence.attemptId !== undefined
      ? detail.find(item => item.attempt_id === evidence.attemptId && item.outcome !== 'not_submitted' && item.outcome !== 'confirmed')
      : admissible.at(-1)
    if (attempt === undefined) return { ok: false, code: 'EVIDENCE_ATTEMPT_NOT_ADMISSIBLE' }
    const outcome = this.host.store.atomic(() => {
      const receipt = this.host.store.receipts.get(intentId)
      if (receipt === undefined) return { ok: false, code: 'DELIVERY_INTENT_UNKNOWN' } as const
      const confirmed = this.host.store.deliveries.confirmByEvidence(intentId, attempt.attempt_id,
        { level: FILE_ACTION_ACK, file_id: evidence.fileId, ...(evidence.messageId !== undefined ? { message_id: evidence.messageId } : {}) },
        evidence.verifiedVia)
      if (!confirmed) return { ok: false, code: 'DELIVERY_NOT_UNKNOWN' } as const
      this.host.store.receipts.settle(receipt, 'sent')
      return { ok: true, outcome: 'sent' } as const
    })
    if (outcome.ok && outcome.outcome === 'sent') {
      const receipt = this.host.store.receipts.get(intentId)
      if (receipt !== undefined) this.deliverySettled(receipt, 'sent', 'RECONCILED_VIA_EVIDENCE')
    }
    return outcome
  }
  withdraw(id: string): void {
    const { store, effects } = this.host
    this.imagePayloads.delete(id)
    store.atomic(() => { if (store.receipts.withdraw(id)) effects.cancel('reply', id) })
  }
  sent(): Promise<void> { return this.host.effects.idle('reply') }
  /** Whether the receipt's cited execution no longer owns its ticket (or the intent is not legal in its terminal state). */
  private stale(receipt: { kind: OutboundMessage['kind']; ticketId?: string; channel: OutboundMessage['channel']; execution?: OutboundMessage['execution']; artifact?: OutboundMessage['artifact'] }): boolean {
    // Persisted pre-ref receipts (ticketId only) have no trusted owner: never dispatch them, settle as superseded.
    if (receipt.ticketId !== undefined && receipt.execution === undefined) return true
    const execution = receipt.execution
    if (execution === undefined) return false
    const ticket = this.host.store.tickets.get(execution.ticketId)
    if (ticket !== undefined) {
      // R1-1: a group-origin ticket's result belongs to its verified private task channel; legacy group tickets without one,
      // and any intent addressed elsewhere (including the original group), are dropped instead of leaking to the group.
      // A private-origin ticket may address any of its own subscribed channels (no group mapping existed to verify).
      const origin = this.host.store.triggers.get(ticket.origin.triggerId)?.channel
      const groupOrigin = origin?.address?.kind === 'group'
      if (groupOrigin && (ticket.taskChannel === undefined || !toTaskChannel(receipt.channel, ticket.taskChannel))) return true
      // R3 §3.4: a file delivery always goes to the ticket's private task target (its own private conversation when the
      // task started private) — a group target, or any other conversation, is stale even for a private-origin ticket.
      if (receipt.artifact !== undefined) {
        const target = ticket.taskChannel ?? (origin?.address?.kind === 'private' ? origin : undefined)
        if (target === undefined || !toTaskChannel(receipt.channel, target)) return true
      }
    }
    if (ticket === undefined) return true
    if (this.host.executionAllowed !== undefined && !this.host.executionAllowed(ticket)) return true
    const cited = ticket.assignments[execution.ownerEpoch - 1]
    if (cited === undefined || cited.id !== execution.assignmentId) return true
    const current = runningAssignment(ticket) ?? latestAssignment(ticket)
    if (current?.id !== cited.id) return true
    // A final result and a fixed terminal PR notice may still go out after the ticket ends; a late acknowledgement or
    // attention message may not.
    return ticket.ended !== undefined && receipt.kind !== 'reply' && receipt.kind !== 'notice'
  }
  private dialogueDeliveryAllowed(receipt: OutboundMessage): boolean {
    if (receipt.roleSession === undefined) return true
    if (!isDialogueRoleBinding(receipt.roleSession)) return false
    try { return this.host.validateDialogueDelivery?.(receipt.roleSession, receipt) === true } catch { return false }
  }
  private dropDialogueReceipt(receipt: import('./store.ts').Receipt, attemptId?: string, staged?: SealedDeliveryRefV1): void {
    if (staged !== undefined) this.host.artifacts?.releaseStage(staged.stagingId)
    this.host.store.atomic(() => {
      if (attemptId !== undefined) {
        this.host.store.deliveries.resolveAttempt(receipt.id, attemptId, 'not_submitted', undefined, 'DIALOGUE_MATERIAL_WITHDRAWN')
        this.host.store.deliveries.settle(receipt.id, 'failed', false)
      }
      this.host.store.receipts.settle(receipt, 'channelIgnored')
    })
    this.deliverySettled(receipt, 'failed', 'DIALOGUE_MATERIAL_WITHDRAWN')
  }
  /** D4 (#103): report one terminal delivery settlement with its durable intent facts (never a raw error or path). */
  private deliverySettled(receipt: Pick<OutboundMessage, 'id' | 'ticketId' | 'artifact' | 'sticker' | 'image'>,
    state: 'sent' | 'unknown' | 'failed', reason?: string): void {
    const kind = receipt.artifact !== undefined ? 'artifact' as const
      : receipt.sticker !== undefined || receipt.image !== undefined ? 'image' as const : 'text' as const
    this.host.onDeliverySettled?.({
      intentId: receipt.id,
      ...(receipt.ticketId === undefined ? {} : { ticketId: receipt.ticketId }),
      kind, state,
      ...(reason === undefined ? {} : { reason }),
    })
  }
  private async deliver(id: string): Promise<void> {
    const { store, sources, commands } = this.host
    const receipt = store.receipts.get(id)
    if (receipt?.status !== 'pending') return
    const imageIntent = receipt.sticker ?? receipt.image
    const imagePayload = imageIntent === undefined ? undefined : this.imagePayloads.get(id)
    const forgetImage = (): void => { if (imageIntent !== undefined) this.imagePayloads.delete(id) }
    /** D10: tell the host a file delivery did not go out, with a redacted reason code only. */
    const artifactFailed = (reason: string, mayHaveSubmitted = false): void => {
      this.host.onArtifactDeliveryFailed?.({ intentId: receipt.id, ticketId: receipt.ticketId, reason, mayHaveSubmitted })
    }
    // R1 §7.2: an intent composed under a superseded Assignment, or one that asks to acknowledge a terminal ticket, is never
    // dispatched. The check runs at the submit entry against the live ledger, not at composition time.
    if (this.stale(receipt)) {
      forgetImage()
      store.atomic(() => {
        store.deliveries.settle(receipt.id, 'superseded', receipt.delivery?.may_have_submitted === true)
        store.receipts.settle(receipt, 'channelIgnored')
      })
      if (receipt.artifact !== undefined) artifactFailed('ARTIFACT_INTENT_SUPERSEDED', receipt.delivery?.may_have_submitted === true)
      this.deliverySettled(receipt, 'failed', receipt.artifact !== undefined ? 'ARTIFACT_INTENT_SUPERSEDED' : 'SUPERSEDED')
      return
    }
    if (!sources.instance(receipt.channel.source)?.enabled) throw new Later('The Source is off or not installed')
    // Hold later messages for the same ticket and conversation behind an earlier pending message until it exceeds the failure threshold.
    if (store.receipts.behind(id, FAILURES_BEFORE_ERROR)) throw new Later('An earlier message of this ticket to this conversation waits')
    if (!sources.channelAllowed(receipt.channel)) {
      forgetImage()
      store.receipts.settle(receipt, 'channelIgnored')
      if (receipt.artifact !== undefined) artifactFailed('CHANNEL_NOT_ALLOWED')
      this.deliverySettled(receipt, 'failed', 'CHANNEL_NOT_ALLOWED')
      return
    }
    const durable = sources.instance(receipt.channel.source) !== undefined && sources.durable(receipt.channel.source)
    if (!durable && this.acceptance.requireDurableDelivery) {
      forgetImage()
      store.atomic(() => {
        store.deliveries.settle(id, 'failed', false)
        store.receipts.settle(receipt, 'channelIgnored')
      })
      if (receipt.artifact !== undefined) artifactFailed('DURABLE_DELIVERY_REQUIRED')
      this.deliverySettled(receipt, 'failed', 'DURABLE_DELIVERY_REQUIRED')
      return
    }
    if (imageIntent !== undefined && imagePayload === undefined) {
      // The image bytes existed only in memory. After a restart (or a dropped payload) the promise can never be
      // fulfilled: fail closed, provably not submitted, instead of sending the text summary in its place.
      forgetImage()
      store.atomic(() => {
        if (durable) store.deliveries.settle(id, 'failed', false)
        store.receipts.settle(receipt, 'channelIgnored')
      })
      this.deliverySettled(receipt, 'failed', 'IMAGE_PAYLOAD_UNAVAILABLE')
      return
    }
    const dispatch: OutboundMessage = imagePayload === undefined
      ? receipt
      : imagePayload.kind === 'sticker'
        ? { ...receipt, sticker: imagePayload }
        : { ...receipt, image: imagePayload }
    if (durable) {
      // R1 §7.3: durable attempt ledger. unknown/sent are terminal (never re-sent); the attempt is committed BEFORE
      // dispatch and `may_have_submitted` immediately before the external submit (R3 §3.4). Only a provably-not-submitted
      // failure (NotSubmittedError) downgrades to failed and re-enters the bounded retry.
      const ledger = receipt.delivery
      if (ledger?.state === 'unknown' || ledger?.state === 'sent') return
      // M34 单任务分支（R3 SnowLuma 详案 §5.3）：先验证许可/绑定/账本 attempt 计数，再进入任何
      // begin/submit；一次 attempt 结束后无论结果都关闭许可；本分支内任何失败都不抛可重试 Later。
      // The R4/R5 file gate takes precedence; a run assembled with only the M34 permit keeps the old behavior.
      const m34 = receipt.artifact !== undefined ? (this.acceptance.artifactGate ?? this.acceptance.m34Gate) : undefined
      if (m34 !== undefined) {
        const verdict = m34.verifyIntent(id, receipt)
        if (!verdict.ok) {
          // 提交前拒绝（绑定/目标/账本不符）：可证未提交——首例留痕 not_submitted 后按 failed 结案并停本批。
          const priorAttempts = ledger?.attempts ?? 0
          const mayHave = ledger?.may_have_submitted === true
          store.atomic(() => {
            const attemptId = priorAttempts === 0
              ? store.deliveries.begin(id, { payloadSha256: receipt.artifact?.packageSha256, targetDigest: targetDigestOf(receipt.channel) })
              : undefined
            if (attemptId !== undefined) store.deliveries.resolveAttempt(id, attemptId, 'not_submitted', undefined, verdict.code)
            store.deliveries.settle(id, 'failed', mayHave)
          })
          m34.close('gate_refused', verdict.code)
          artifactFailed(verdict.code, mayHave)
          this.deliverySettled(receipt, 'failed', verdict.code)
          return
        }
      }
      if (receipt.artifact !== undefined && (ledger?.attempts ?? 0) >= MAX_ARTIFACT_ATTEMPTS) {
        // R3 §3.4: the same intent accumulates at most two submit attempts; unknown spends none of them and is never auto-retried.
        store.atomic(() => store.deliveries.settle(id, 'failed', ledger?.may_have_submitted === true))
        artifactFailed('MAX_ATTEMPTS_EXCEEDED', ledger?.may_have_submitted === true)
        this.deliverySettled(receipt, 'failed', 'MAX_ATTEMPTS_EXCEEDED')
        return
      }
      // R3 §3.4: capability gate BEFORE staging or submit. Missing, unverified, oversized or wrong-mode file capability
      // refuses the attempt as provably not submitted (the intent pauses, the artifact stays sealed).
      const capability = receipt.artifact === undefined ? undefined : sources.artifactCapability(receipt.channel.source)
      const payload = receipt.artifact
      // D9 (#48): prefer `inline_base64` when the channel's verified modes offer it, else fall back to `local_path`.
      const deliveryMode: 'local_path' | 'inline_base64' | undefined = capability === undefined ? undefined
        : capability.staging_modes.includes('inline_base64') ? 'inline_base64'
        : capability.staging_modes.includes('local_path') ? 'local_path' : undefined
      if (payload !== undefined) {
        const usable = capability !== undefined && capability.file_enabled === true
          && deliveryMode !== undefined
          && (capability.verified_max_file_bytes === undefined || payload.bytes <= capability.verified_max_file_bytes)
          && (capability.verified_max_wire_bytes === undefined
            || (deliveryMode === 'inline_base64' ? inlineBase64WireBytes(payload.bytes) : payload.bytes) <= capability.verified_max_wire_bytes)
          && (deliveryMode !== 'inline_base64' || payload.bytes <= INLINE_BASE64_MAX_BYTES)
          && (capability.allowed_mime.length === 0 || capability.allowed_mime.some(mime => payload.filename.toLowerCase().endsWith(mime)))
        if (!usable) {
          store.atomic(() => {
            const attemptId = store.deliveries.begin(id, { payloadSha256: payload.packageSha256, targetDigest: targetDigestOf(receipt.channel) })
            if (attemptId !== undefined) store.deliveries.resolveAttempt(id, attemptId, 'not_submitted', undefined, 'CAPABILITY_NOT_VERIFIED')
            store.deliveries.settle(id, 'failed', false)
          })
          if (m34 !== undefined) m34.close('gate_refused', 'CAPABILITY_NOT_VERIFIED')
          artifactFailed('CAPABILITY_NOT_VERIFIED')
          this.deliverySettled(receipt, 'failed', 'CAPABILITY_NOT_VERIFIED')
          return
        }
      }
      let attemptId: string | undefined
      let staged: SealedDeliveryRefV1 | undefined
      store.atomic(() => {
        attemptId = store.deliveries.begin(id, { payloadSha256: payload?.packageSha256, targetDigest: targetDigestOf(receipt.channel) })
      })
      if (attemptId === undefined) return
      if (payload !== undefined) {
        const artifacts = this.host.artifacts
        if (artifacts === undefined) {
          store.atomic(() => store.deliveries.resolveAttempt(id, attemptId!, 'not_submitted', undefined, 'ARTIFACT_PORT_UNAVAILABLE'))
          store.atomic(() => store.deliveries.settle(id, 'failed', false))
          if (m34 !== undefined) m34.close('gate_refused', 'ARTIFACT_PORT_UNAVAILABLE')
          artifactFailed('ARTIFACT_PORT_UNAVAILABLE')
          this.deliverySettled(receipt, 'failed', 'ARTIFACT_PORT_UNAVAILABLE')
          return
        }
        try {
          staged = artifacts.prepareDelivery(payload.manifestId, attemptId, id, deliveryMode ?? 'local_path')
        } catch (error) {
          const stageCode = String(error).includes('INLINE_BASE64_TOO_LARGE') ? 'INLINE_BASE64_TOO_LARGE' : 'STAGE_FAILED'
          store.atomic(() => store.deliveries.resolveAttempt(id, attemptId!, 'not_submitted', undefined, stageCode))
          store.atomic(() => store.deliveries.settle(id, 'failed', false))
          artifactFailed(stageCode)
          if (m34 !== undefined) {
            m34.close('attempt_consumed', `${stageCode}: ${String(error).slice(0, 150)}`)
            this.deliverySettled(receipt, 'failed', stageCode)
            return
          }
          throw new Later(`Staging failed; retrying: ${String(error).slice(0, 200)}`)
        }
        // Do not let an ArtifactPort substitution or stale stage cross the approval boundary. The concrete ArtifactPort
        // re-hashes sealed bytes; this equality check also binds its returned ref to the already-approved Outbox receipt.
        if (this.acceptance.verifyStagedBinding && (staged.manifestId !== payload.manifestId
          || staged.packageArtifactId !== payload.packageArtifactId || staged.bytes !== payload.bytes
          || staged.packageSha256 !== payload.packageSha256 || staged.filename !== payload.filename || payload.deliveryKey !== id)) {
          const reason = 'STAGED_FILE_BINDING_MISMATCH'
          store.atomic(() => {
            store.deliveries.resolveAttempt(id, attemptId!, 'not_submitted', undefined, reason)
            store.deliveries.settle(id, 'failed', false)
          })
          artifacts.releaseStage(staged.stagingId)
          if (m34 !== undefined) m34.close('gate_refused', reason)
          artifactFailed(reason)
          this.deliverySettled(receipt, 'failed', reason)
          return
        }
        // D9: an inline delivery must carry the sealed bytes and nothing path-shaped; a local_path delivery carries a path.
        if (staged.deliveryMode === 'inline_base64' && (typeof staged.contentBase64 !== 'string' || staged.contentBase64 === '')) {
          const reason = 'INLINE_BASE64_MISSING'
          store.atomic(() => {
            store.deliveries.resolveAttempt(id, attemptId!, 'not_submitted', undefined, reason)
            store.deliveries.settle(id, 'failed', false)
          })
          artifacts.releaseStage(staged.stagingId)
          if (m34 !== undefined) m34.close('gate_refused', reason)
          artifactFailed(reason)
          this.deliverySettled(receipt, 'failed', reason)
          return
        }
      }
      let sent: 'waiting' | 'sent' | 'gone' | 'unknown' | { status: 'sent' | 'gone' | 'unknown'; confirmation?: { level: string; channel_message_id?: string }; file_id?: string }
      try {
        // R3 §3.4: the durable `may_have_submitted` write happens immediately before the external submit — from here on
        // a crash or timeout conservatively means unknown, whatever the local code believes it "had time to do".
        if (receipt.roleSession !== undefined && (!this.dialogueDeliveryAllowed(receipt)
          || store.receipts.get(id)?.status !== 'pending')) {
          forgetImage()
          this.dropDialogueReceipt(receipt, attemptId, staged)
          return
        }
        if (receipt.artifact === undefined && imageIntent === undefined) {
          const reservation = this.acceptance.reserveTextAttempt?.(receipt)
          if (reservation !== undefined && !reservation.ok) {
            store.atomic(() => {
              store.deliveries.resolveAttempt(id, attemptId!, 'not_submitted', undefined, reservation.code)
              store.deliveries.settle(id, 'failed', false)
            })
            store.receipts.settle(receipt, 'channelIgnored')
            this.deliverySettled(receipt, 'failed', reservation.code)
            return
          }
        }
        store.atomic(() => store.deliveries.maySubmit(id, attemptId!))
        const sendStaged: { path: string; bytes: number; sha256: string; mode?: 'local_path' | 'inline_base64'; contentBase64?: string } | undefined = staged === undefined
          ? undefined
          : staged.deliveryMode === 'inline_base64'
            ? { path: '', bytes: staged.bytes, sha256: staged.packageSha256, mode: 'inline_base64', contentBase64: staged.contentBase64 }
            : { path: staged.stagingPath, bytes: staged.bytes, sha256: staged.packageSha256, mode: 'local_path' }
        sent = await sources.send(dispatch, commands, sendStaged)
      } catch (error) {
        if (error instanceof NotSubmittedError) {
          const reasonCode = error.code ?? 'NOT_SUBMITTED'
          // D3/D4 (#109/#103): a deterministic pre-submit refusal settles failed immediately — never a Later retry.
          const terminal = error.retryable === false || m34 !== undefined
          store.atomic(() => {
            store.deliveries.resolveAttempt(id, attemptId!, 'not_submitted', undefined, reasonCode)
            store.deliveries.settle(id, 'failed', false)
            // A terminal refusal must also close the pending receipt; otherwise `receipts.behind` keeps blocking every
            // later message of the same ticket and conversation behind this row forever.
            if (terminal) store.receipts.settle(receipt, 'channelIgnored')
          })
          if (staged !== undefined) this.host.artifacts?.releaseStage(staged.stagingId)
          artifactFailed(reasonCode)
          if (terminal) {
            forgetImage()
            if (m34 !== undefined) m34.close('attempt_consumed', `NOT_SUBMITTED: ${String(error.message).slice(0, 150)}`)
            this.deliverySettled(receipt, 'failed', reasonCode)
            return
          }
          throw new Later(`Not submitted; retrying: ${String(error.message).slice(0, 200)}`)
        }
        // Unexplained failure: converge to unknown (may have submitted); plain retries never re-send.
        forgetImage()
        store.atomic(() => store.deliveries.resolveAttempt(id, attemptId!, 'unknown', undefined, 'SUBMIT_OUTCOME_UNCLEAR'))
        store.atomic(() => store.deliveries.settle(id, 'unknown', true))
        artifactFailed('SUBMIT_OUTCOME_UNCLEAR', true)
        this.deliverySettled(receipt, 'unknown', 'SUBMIT_OUTCOME_UNCLEAR')
        if (m34 !== undefined) m34.close('attempt_consumed', 'SUBMIT_OUTCOME_UNCLEAR')
        return
      }
      if (sent === 'waiting') {
        if (m34 !== undefined) {
          // M34：Source 未安装＝可证未提交——按 not_submitted/failed 结案并停本批，不重排。
          store.atomic(() => store.deliveries.resolveAttempt(id, attemptId!, 'not_submitted', undefined, 'SOURCE_WAITING'))
          store.atomic(() => store.deliveries.settle(id, 'failed', false))
          if (staged !== undefined) this.host.artifacts?.releaseStage(staged.stagingId)
          m34.close('attempt_consumed', 'SOURCE_WAITING')
          artifactFailed('SOURCE_WAITING')
          this.deliverySettled(receipt, 'failed', 'SOURCE_WAITING')
          return
        }
        throw new Later('The Source is not installed')
      }
      const result = typeof sent === 'string' ? { status: sent } : sent
      if (result.status === 'unknown') {
        forgetImage()
        store.atomic(() => store.deliveries.resolveAttempt(id, attemptId!, 'unknown', undefined, 'OUTCOME_UNKNOWN'))
        store.atomic(() => store.deliveries.settle(id, 'unknown', true))
        artifactFailed('OUTCOME_UNKNOWN', true)
        this.deliverySettled(receipt, 'unknown', 'OUTCOME_UNKNOWN')
        if (m34 !== undefined) m34.close('attempt_consumed', 'OUTCOME_UNKNOWN')
        return
      }
      if (receipt.artifact !== undefined) {
        // R3 §3.4: only a trusted file action with a REAL non-empty file_id confirms; a wrapper ok, a temporary path or a
        // missing/null file_id is unknown (never re-sent, never repaired).
        const fileId = typeof (result as { file_id?: unknown }).file_id === 'string' ? (result as { file_id: string }).file_id : ''
        if (result.status === 'sent' && fileId !== '') {
          store.atomic(() => {
            store.deliveries.resolveAttempt(id, attemptId!, 'confirmed', { level: FILE_ACTION_ACK, file_id: fileId,
              ...(result.confirmation?.channel_message_id !== undefined ? { message_id: result.confirmation.channel_message_id } : {}) })
            store.deliveries.settle(id, 'sent', true, { level: FILE_ACTION_ACK, ...(result.confirmation?.channel_message_id !== undefined ? { channel_message_id: result.confirmation.channel_message_id } : {}) })
          })
          store.receipts.settle(receipt, 'sent')
          if (staged !== undefined) this.host.artifacts?.releaseStage(staged.stagingId)
          if (m34 !== undefined) m34.close('attempt_consumed', 'sent')
          this.deliverySettled(receipt, 'sent')
          return
        }
        store.atomic(() => store.deliveries.resolveAttempt(id, attemptId!, 'unknown', undefined, 'FILE_ACK_INCOMPLETE'))
        store.atomic(() => store.deliveries.settle(id, 'unknown', true))
        artifactFailed('FILE_ACK_INCOMPLETE', true)
        this.deliverySettled(receipt, 'unknown', 'FILE_ACK_INCOMPLETE')
        if (m34 !== undefined) m34.close('attempt_consumed', 'FILE_ACK_INCOMPLETE')
        return
      }
      // 成功发送时把渠道确认层级与渠道消息 id 一并落到 attempt 上（§7.3：回执要绑定确认层级）。
      forgetImage()
      store.atomic(() => store.deliveries.settle(id, 'sent', true, result.confirmation))
      store.receipts.settle(receipt, result.status === 'gone' ? 'channelGone' : 'sent')
      if (staged !== undefined) this.host.artifacts?.releaseStage(staged.stagingId)
      if (result.status === 'gone') this.deliverySettled(receipt, 'failed', 'CHANNEL_GONE')
      else this.deliverySettled(receipt, 'sent')
      return
    }
    // A permanently unreachable target (such as a recalled message or deleted Issue) settles as `channelGone` so its receipt prevents retries.
    if (receipt.artifact !== undefined) {
      // R3 §3.4: a file never rides a legacy fire-and-forget path — without the durable attempt ledger it is refused
      // before any submit, and the artifact stays sealed.
      store.atomic(() => store.deliveries.settle(id, 'failed', false))
      artifactFailed('DURABLE_DELIVERY_REQUIRED')
      this.deliverySettled(receipt, 'failed', 'DURABLE_DELIVERY_REQUIRED')
      return
    }
    if (imageIntent !== undefined && imagePayload === undefined) {
      forgetImage()
      store.atomic(() => store.receipts.settle(receipt, 'channelIgnored'))
      this.deliverySettled(receipt, 'failed', 'IMAGE_PAYLOAD_UNAVAILABLE')
      return
    }
    if (receipt.roleSession !== undefined && (!this.dialogueDeliveryAllowed(receipt)
      || store.receipts.get(id)?.status !== 'pending')) {
      forgetImage()
      this.dropDialogueReceipt(receipt)
      return
    }
    const sent = await sources.send(dispatch, commands)
    if (sent === 'waiting') throw new Later('The Source is not installed')
    const result = typeof sent === 'string' ? { status: sent } : sent
    forgetImage()
    store.receipts.settle(receipt, result.status === 'gone' ? 'channelGone' : 'sent')
    if (result.status === 'unknown') this.deliverySettled(receipt, 'unknown', 'OUTCOME_UNKNOWN')
    else if (result.status === 'gone') this.deliverySettled(receipt, 'failed', 'CHANNEL_GONE')
    else this.deliverySettled(receipt, 'sent')
  }
}

/** The delivery target's digest, bound into every attempt record (contract §8.1). */
function targetDigestOf(channel: OutboundMessage['channel']): string {
  return createHash('sha256').update(`${channel.source}:${channel.address.kind}:${channel.address.conversation_id}:${channel.thread}`, 'utf8').digest('hex')
}
