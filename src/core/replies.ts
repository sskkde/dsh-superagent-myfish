/** The Engine's messages to Channels, each by the rule that allows it. */
import { key } from './ids.ts'
import { UserError } from './errors.ts'
import { executionRefOf, latestAssignment, liveTicket, runningAssignment, ticketOutcome } from './model.ts'
import type { ChannelRef, ExecutionRef, Ticket, Trigger } from './model.ts'
import type { ReplyStatus } from './ports.ts'
import { EnginePart } from './part.ts'

/**
 * A message for a Channel, by purpose: an Executor's acknowledgement of a person's request it works on, the answer to a
 * person's question once the worker reported it, the result of a ticket that is `ready`, `completed`, `merged`, or `dropped`,
 * or the ticket's current `question` for a person (`attention`). When `ticketId` is omitted, the ticket that `triggerId` reached is used.
 */
export type ReplyRequest =
  | { purpose: 'acknowledgement'; ticketId: string; triggerId: string; text: string }
  | { purpose: 'answer' | 'result' | 'attention'; ticketId?: string; triggerId?: string; question?: string; text: string }
/**
 * The closed shape a Dialogue role may submit to the Router (R2 §8.2/UT18): either a chat turn, or a task notice that
 * may only name the task, its state, an approved neutral file locator and the next action a person must take. Task facts
 * (document bodies, conclusions, numbers, commands) are rejected by construction — the Router never has to trust a model
 * to leave them out.
 */
export type DialogueStatus = 'queued' | 'running' | 'waiting' | 'blocked' | 'ready' | 'done' | 'failed' | 'cancelled'
export type DialogueNextAction = 'wait' | 'reply' | 'approve' | 'none'
/**
 * R3 交接 A3 — the contract's full closed task-notice vocabulary (接口契约 §DialogueRequest kind=task_notice):
 * `noticeKind` follows the D15 mapping (ack=开始；needs_input/approval=需要用户决定；important_exception=失败/取消/
 * unknown/交付受阻；terminal=任务终态/文档就绪), `executionState` is the eight-state READ-ONLY projection of the one
 * ticket ledger (never a second state machine), and `publicationState`/`deliveryState` carry the Artifact publication
 * and Outbox six-state facts. None of them can hold a task fact.
 */
export type DialogueNoticeKind = 'ack' | 'needs_input' | 'approval' | 'important_exception' | 'terminal'
export type DialogueExecutionState = 'queued' | 'running' | 'waiting_input' | 'waiting_approval' | 'completed' | 'failed' | 'cancelled' | 'unknown'
export type DialoguePublicationState = 'pending' | 'ready' | 'failed' | 'revoked'
export type DialogueDeliveryState = 'queued' | 'sending' | 'sent' | 'unknown' | 'failed' | 'superseded' | 'none'
export type DialogueFinal =
  | { readonly kind: 'chat'; readonly text: string }
  | {
    readonly kind: 'task_notice'
    readonly ticketId: string
    readonly status: DialogueStatus
    /** The D15 notice kind (contract `notice_kind`). */
    readonly noticeKind: DialogueNoticeKind
    /** The read-only ledger projection (contract `execution_state`). */
    readonly executionState: DialogueExecutionState
    /** The Artifact publication state of the referenced document, when the notice names one (contract `publication_state`). */
    readonly publicationState?: DialoguePublicationState
    /** The one Outbox's six-state delivery fact for the referenced intent, or `none` (contract `delivery_state`). */
    readonly deliveryState?: DialogueDeliveryState
    /** Approved neutral file locator: a safe relative path, never prose. */
    readonly file?: string
    readonly nextAction?: DialogueNextAction
  }

/** The closed status vocabulary a task notice may report; anything else is a task fact in disguise. */
export const DIALOGUE_STATUSES: readonly DialogueStatus[] = ['queued', 'running', 'waiting', 'blocked', 'ready', 'done', 'failed', 'cancelled']
export const DIALOGUE_NEXT_ACTIONS: readonly DialogueNextAction[] = ['wait', 'reply', 'approve', 'none']
export const DIALOGUE_NOTICE_KINDS: readonly DialogueNoticeKind[] = ['ack', 'needs_input', 'approval', 'important_exception', 'terminal']
export const DIALOGUE_EXECUTION_STATES: readonly DialogueExecutionState[] = ['queued', 'running', 'waiting_input', 'waiting_approval', 'completed', 'failed', 'cancelled', 'unknown']
export const DIALOGUE_PUBLICATION_STATES: readonly DialoguePublicationState[] = ['pending', 'ready', 'failed', 'revoked']
export const DIALOGUE_DELIVERY_STATES: readonly DialogueDeliveryState[] = ['queued', 'sending', 'sent', 'unknown', 'failed', 'superseded', 'none']
/** Safe relative locator: no spaces/colons/quotes, so a conclusion cannot be smuggled through the file field. */
export const DIALOGUE_FILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/
/** Size bound of a Dialogue chat turn: the closed schema's own teeth, beyond which the Router refuses instead of sending. */
export const DIALOGUE_TEXT_MAX = 2000

/**
 * A3 — the deterministic READ-ONLY projection of the one ticket ledger onto the contract's eight `execution_state`
 * values. This is a display mapping, not a second state machine: it reads the ticket's ended outcome and its latest
 * report, and never invents a state the ledger cannot prove (`unknown` stays in the vocabulary for upstream callers;
 * this projection never emits it). `attention` or a `blocked` report is a person's decision to make (`waiting_approval`),
 * a `waiting` report asks for input, a live ticket that runs runs, and everything else that has not started waits.
 */
export function executionStateProjection(ticket: Pick<Ticket, 'ended' | 'assignments' | 'attention'>): DialogueExecutionState {
  const outcome = ticket.ended?.outcome
  if (outcome !== undefined) return outcome === 'stopped' || outcome === 'dropped' ? 'cancelled' : outcome === 'failed' ? 'failed' : 'completed'
  const report = ticket.assignments.at(-1)?.report
  if (ticket.attention !== undefined || report?.state === 'blocked') return 'waiting_approval'
  if (report?.state === 'failed') return 'failed'
  if (report?.state === 'waiting') return 'waiting_input'
  return ticket.assignments.some(assignment => assignment.state === 'running') ? 'running' : 'queued'
}

/**
 * A3 — the D15 notice kind of a projected state: a start is an `ack`, a person-decision state is `needs_input`, and
 * every terminal or obstructed state is `terminal` or `important_exception` (失败/取消/unknown/交付受阻).
 */
export function noticeKindOfState(state: DialogueExecutionState, documentReady = false): DialogueNoticeKind {
  if (documentReady || state === 'completed' || state === 'cancelled') return 'terminal'
  if (state === 'failed') return 'important_exception'
  if (state === 'waiting_input' || state === 'waiting_approval') return 'needs_input'
  return 'ack'
}

/** Field names a task notice may carry, and the only keys a chat turn may carry. */
export const DIALOGUE_NOTICE_KEYS = ['kind', 'ticketId', 'status', 'noticeKind', 'executionState', 'publicationState', 'deliveryState', 'file', 'nextAction'] as const
export const DIALOGUE_CHAT_KEYS = ['kind', 'text'] as const

/**
 * Validate a candidate Dialogue output against the closed schema. Returns the frozen value, or a reason code — the
 * Router treats any reason as "do not send" and re-plans instead of forwarding a partially-trusted object.
 */
export function validateDialogueFinal(value: unknown): { ok: true; value: DialogueFinal } | { ok: false; code: string } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { ok: false, code: 'DIALOGUE_NOT_AN_OBJECT' }
  const record = value as Record<string, unknown>
  const kind = record.kind
  if (kind === 'chat') {
    const extra = Object.keys(record).filter(key => !(DIALOGUE_CHAT_KEYS as readonly string[]).includes(key))
    if (extra.length > 0) return { ok: false, code: `DIALOGUE_UNKNOWN_FIELD:${extra[0]}` }
    if (typeof record.text !== 'string' || record.text.trim() === '') return { ok: false, code: 'DIALOGUE_EMPTY_TEXT' }
    if (record.text.length > DIALOGUE_TEXT_MAX) return { ok: false, code: 'DIALOGUE_TEXT_TOO_LONG' }
    return { ok: true, value: Object.freeze({ kind: 'chat', text: record.text }) }
  }
  if (kind === 'task_notice') {
    const extra = Object.keys(record).filter(key => !(DIALOGUE_NOTICE_KEYS as readonly string[]).includes(key))
    if (extra.length > 0) return { ok: false, code: `DIALOGUE_UNKNOWN_FIELD:${extra[0]}` }
    if (typeof record.ticketId !== 'string' || record.ticketId === '') return { ok: false, code: 'DIALOGUE_NOTICE_WITHOUT_TICKET' }
    if (typeof record.status !== 'string' || !(DIALOGUE_STATUSES as readonly string[]).includes(record.status)) {
      return { ok: false, code: 'DIALOGUE_NOTICE_WITHOUT_STATUS' }
    }
    // A3: the contract's own fields. notice_kind and execution_state are required — a notice that cannot name the D15
    // kind or the ledger projection is not a notice the Router can safely render.
    if (typeof record.noticeKind !== 'string' || !(DIALOGUE_NOTICE_KINDS as readonly string[]).includes(record.noticeKind)) {
      return { ok: false, code: 'DIALOGUE_NOTICE_WITHOUT_KIND' }
    }
    if (typeof record.executionState !== 'string' || !(DIALOGUE_EXECUTION_STATES as readonly string[]).includes(record.executionState)) {
      return { ok: false, code: 'DIALOGUE_NOTICE_WITHOUT_EXECUTION_STATE' }
    }
    if (record.publicationState !== undefined
      && (typeof record.publicationState !== 'string' || !(DIALOGUE_PUBLICATION_STATES as readonly string[]).includes(record.publicationState))) {
      return { ok: false, code: 'DIALOGUE_NOTICE_BAD_PUBLICATION_STATE' }
    }
    if (record.deliveryState !== undefined
      && (typeof record.deliveryState !== 'string' || !(DIALOGUE_DELIVERY_STATES as readonly string[]).includes(record.deliveryState))) {
      return { ok: false, code: 'DIALOGUE_NOTICE_BAD_DELIVERY_STATE' }
    }
    if (record.file !== undefined) {
      if (typeof record.file !== 'string' || !DIALOGUE_FILE_PATTERN.test(record.file) || record.file.includes('..')) {
        return { ok: false, code: 'DIALOGUE_NOTICE_BAD_FILE' }
      }
    }
    if (record.nextAction !== undefined) {
      if (typeof record.nextAction !== 'string' || !(DIALOGUE_NEXT_ACTIONS as readonly string[]).includes(record.nextAction)) {
        return { ok: false, code: 'DIALOGUE_NOTICE_BAD_NEXTACTION' }
      }
    }
    return {
      ok: true,
      value: Object.freeze({
        kind: 'task_notice', ticketId: record.ticketId, status: record.status as DialogueStatus,
        noticeKind: record.noticeKind as DialogueNoticeKind, executionState: record.executionState as DialogueExecutionState,
        ...(record.publicationState === undefined ? {} : { publicationState: record.publicationState as DialoguePublicationState }),
        ...(record.deliveryState === undefined ? {} : { deliveryState: record.deliveryState as DialogueDeliveryState }),
        ...(record.file === undefined ? {} : { file: record.file as string }),
        ...(record.nextAction === undefined ? {} : { nextAction: record.nextAction as DialogueNextAction }),
      }),
    }
  }
  return { ok: false, code: 'DIALOGUE_UNKNOWN_KIND' }
}

/** A queued message: its id, whether it went out, and whether an earlier request had queued it already. */
export interface Reply { id: string; status: ReplyStatus; reused: boolean }

/**
 * Replies writes the Engine's messages to Channels through the Outbox port: an acknowledgement, the answer to a person's
 * question, a ticket's result, and its question for a person, each only when its rule allows it, under a deterministic id
 * that keeps it from going out twice (idempotent). The Engine routes `reply` here; Tickets asks it for the acknowledgement
 * an accept carries, and Assignments asks it to withdraw a question a report replaced.
 */
export class Replies extends EnginePart {
  /**
   * Queue a message for the Channel its purpose names: an acknowledgement or an answer goes where that person's message was
   * written, attention where the message that raised the question was (or to the ticket's starting conversation), and a
   * result to the conversation where the ticket started (`result` is allowed only for a ticket in `ready`, `completed`,
   * `merged`, or `dropped`). Each message is queued at most once (idempotent). An acknowledgement, even one already queued,
   * records that the ticket's worker took the message up.
   * @throws UserError when the ticket or trigger is unknown or the purpose's rule refuses it, such as a result of a ticket
   * that is not ready, completed, merged, or dropped.
   */
  reply(request: ReplyRequest): Reply {
    return request.purpose === 'acknowledgement' ? this.acknowledge(request) : this.answer(request)
  }
  /** The trusted execution owner of `ticket`, cited by every outbound intent it composes (R1 §7.2). */
  private refOf(ticket: Ticket): ExecutionRef | undefined { return executionRefOf(ticket) }
  /** Withdraw a ticket's question for a person from the outbox, unless it went out already. */
  withdrawAttention(attentionId: string): void { this.options.outbox.withdraw(key('attention-reply', attentionId)) }
  private acknowledge(request: Extract<ReplyRequest, { purpose: 'acknowledgement' }>): Reply {
    const ticket = this.require(request.ticketId)
    if (!liveTicket(ticket)) throw new UserError('ackEnded')
    const trigger = this.repo.triggers.get(request.triggerId)
    if (!trigger) throw new UserError('unknownTrigger')
    // Context-only threads are read-only and cannot receive acknowledgements.
    if (!this.reaches(ticket, trigger, false)) throw new UserError('notReached')
    if (!trigger.channel) throw new UserError('ackNoChannel')
    const id = key('ack', trigger.id)
    const existing = this.options.outbox.status(id)
    if (!existing && !trigger.human) throw new UserError('ackNotPerson')
    // Preserve the automatic or first queued acknowledgement.
    if (!existing) this.options.outbox.send({ id, channel: ticket.taskChannel ?? trigger.channel, text: request.text, kind: 'acknowledgement',
      ticketId: ticket.id, execution: this.refOf(ticket) })
    this.takeUp(ticket.id, trigger.id)
    return { id, status: this.options.outbox.status(id) ?? 'pending', reused: existing !== undefined }
  }
  private answer(request: Exclude<ReplyRequest, { purpose: 'acknowledgement' }>): Reply {
    const trigger = request.triggerId ? this.repo.triggers.get(request.triggerId) : undefined
    if (request.triggerId && !trigger) throw new UserError('unknownTrigger')
    const ticket = request.ticketId ? this.require(request.ticketId)
      : trigger ? this.repo.tickets.list().find(item => this.reaches(item, trigger)) : undefined
    if (request.purpose === 'result') {
      const outcome = ticket && ticketOutcome(ticket)
      const reported = !!ticket && liveTicket(ticket) && latestAssignment(ticket)?.report?.state === 'ready'
      const ready = outcome === 'merged' || outcome === 'completed' || outcome === 'dropped' || reported
      if (!ticket || !ready) throw new UserError('notReady')
    }
    const attention = request.purpose === 'attention' ? ticket?.attention : undefined
    // Attention replies must match the ticket's currently open question text.
    if (request.purpose === 'attention' && (!attention || attention.question !== request.question)) throw new UserError('notAttention')
    if (request.purpose === 'answer' && !trigger?.human) throw new UserError('notQuestion')
    const id = attention ? key('attention-reply', attention.id) : key('reply', trigger?.id ?? ticket?.id ?? '', request.text)
    const existing = this.options.outbox.status(id)
    const ready = !ticket || !trigger || ticket.answers?.includes(trigger.id)
    if (request.purpose === 'answer' && !ready && !existing) throw new UserError('noAnswer')
    const asker = attention?.triggerId ? this.repo.triggers.get(attention.triggerId) : undefined
    const channel = request.purpose === 'answer' ? (ticket?.taskChannel ?? trigger!.channel) : (ticket?.taskChannel ?? asker?.channel ?? (ticket ? this.sourceChannel(ticket) : undefined))
    if (!channel) throw new UserError('noChannel')
    this.options.outbox.send({ id, channel, text: request.text, kind: 'reply', ...ticket ? { ticketId: ticket.id, execution: this.refOf(ticket) } : {} })
    if (request.purpose === 'answer' && ticket && trigger && ticket.answers?.includes(trigger.id)) {
      ticket.answers = ticket.answers.filter(item => item !== trigger.id)
      this.repo.tickets.save(ticket)
    }
    return { id, status: this.options.outbox.status(id) ?? 'pending', reused: existing !== undefined }
  }
  /** The conversation a ticket's results go to: its private task channel, else the one it started in. */
  private sourceChannel(ticket: Ticket): ChannelRef | undefined { return ticket.taskChannel ?? this.source(ticket)?.channel ?? ticket.channels[0] }
}
