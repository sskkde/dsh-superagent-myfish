import { record } from '../kv.ts'
import { key } from '../core/ids.ts'
import type { OutboundMessage, Ticket, Trigger } from '../core/index.ts'
import { ENVIRONMENT_QUEUE_TEXT, environmentReportText } from './intent.ts'
import type { Store } from './store.ts'
import { MYFISH_TEST_DIRECTORY, type EnvironmentEvent } from '../sources/myfish-test-directory.ts'

/** Exact synthetic fixture binding from the 2026-11-30 B6 action card. */
export const B6_ACTION_FIXTURE = Object.freeze({
  relativePath: 'mf-b6-20261130-luna-2.txt',
  bytes: 53,
  sha256: '4da832155f0fae0e4be2fadae72040989f7dc21b39c5ecd5e15c2bdb9f9063a8',
})
export const B6_ACTION_TEXT_LIMIT = 2
export const B6_ACTION_AUTHORIZATION_REF = '.verification/r4-r5/approved-ov-b6-20261130/preflight.md#L3'
export const B6_ACTION_APPROVED_AT = '2026-11-30T19:02:20+08:00'
export const B6_ACTION_EXPIRES_AT = '2026-12-02T18:00:00+08:00'
export const B6_ACTION_CASE_WINDOW_MS = 60 * 60 * 1000

const B6_ACTION_STATE = record<unknown>('myfish.b6-action-text-budget')
const RUN_ID_RE = /^r4r5-\d{8}T\d{6}Z-[0-9a-f]{8}$/u
const RFC3339_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u

type Verdict = { ok: true } | { ok: false; code: string }
export type B6ActionClaim = { ok: true; created: boolean; ticketId?: string } | { ok: false; code: string }

/** Run-only binding. Fixture identity and the two-text cap are constants, not caller-widenable fields. */
export interface B6ActionGrant {
  readonly runId: string
  readonly authorizationRef: string
  readonly ownerId: string
  readonly rootId: string
  readonly subscriptionId: string
  readonly ruleId: string
  readonly caseStartedAt: string
  readonly expiresAt: string
}

/** The runtime must implement this from its live management-owner, channel-policy, and durable-admission authorities. */
export interface B6ActionOwnerAuthority {
  currentOwnerId(): string
  isOwnerAdmitted(ownerId: string): boolean
}

type B6EventPin = Pick<EnvironmentEvent,
  'event_id' | 'source_id' | 'root_id' | 'subscription_id' | 'rule_id' | 'relative_path' | 'sha256' | 'bytes' | 'observed_at'>

interface B6ActionState {
  schema_version: 1
  grant: B6ActionGrant
  event: B6EventPin
  phase: 'claimed' | 'ticket-bound' | 'ack-reserved' | 'complete'
  ticketId?: string
  assignmentId?: string
  ownerEpoch?: number
  ackReceiptId?: string
  noticeReceiptId?: string
}

type StateStore = Pick<Store, 'atomic' | 'get' | 'set' | 'tickets' | 'triggers' | 'receipts'>
type ClaimStore = Pick<Store, 'atomic' | 'get' | 'set' | 'tickets'>

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\0\r\n]/u.test(value)
}

function validGrant(grant: B6ActionGrant): boolean {
  if (typeof grant !== 'object' || grant === null) return false
  const startedAt = Date.parse(grant.caseStartedAt)
  const expiresAt = Date.parse(grant.expiresAt)
  return RUN_ID_RE.test(grant.runId)
    && grant.authorizationRef === B6_ACTION_AUTHORIZATION_REF
    && /^\d+$/u.test(grant.ownerId)
    && typeof grant.rootId === 'string' && grant.rootId.startsWith('/') && validId(grant.rootId)
    && validId(grant.subscriptionId) && validId(grant.ruleId)
    && RFC3339_RE.test(grant.caseStartedAt) && startedAt >= Date.parse(B6_ACTION_APPROVED_AT)
    && RFC3339_RE.test(grant.expiresAt) && Number.isFinite(expiresAt)
    && expiresAt > startedAt && expiresAt <= Date.parse(B6_ACTION_EXPIRES_AT)
}

function sameGrant(left: B6ActionGrant, right: B6ActionGrant): boolean {
  return left.runId === right.runId && left.authorizationRef === right.authorizationRef
    && left.ownerId === right.ownerId && left.rootId === right.rootId
    && left.subscriptionId === right.subscriptionId && left.ruleId === right.ruleId
    && left.caseStartedAt === right.caseStartedAt && left.expiresAt === right.expiresAt
}

function deadline(grant: B6ActionGrant): number {
  return Math.min(Date.parse(grant.expiresAt), Date.parse(grant.caseStartedAt) + B6_ACTION_CASE_WINDOW_MS)
}

function withinWindow(grant: B6ActionGrant, at: number): boolean {
  const startedAt = Date.parse(grant.caseStartedAt)
  return Number.isSafeInteger(at) && Number.isFinite(startedAt) && at >= startedAt && at < deadline(grant)
}

function authorized(authority: B6ActionOwnerAuthority, ownerId: string): boolean {
  try { return authority.currentOwnerId() === ownerId && authority.isOwnerAdmitted(ownerId) === true }
  catch { return false }
}

function validEvent(grant: B6ActionGrant, event: EnvironmentEvent, now: number): boolean {
  if (typeof event !== 'object' || event === null) return false
  const observedAt = Date.parse(event.observed_at)
  return event.event_id === `myfish-dir:${grant.subscriptionId}:${B6_ACTION_FIXTURE.relativePath}:${B6_ACTION_FIXTURE.sha256}`
    && event.source_id === `${MYFISH_TEST_DIRECTORY}:${grant.rootId}`
    && event.root_id === grant.rootId
    && event.subscription_id === grant.subscriptionId
    && event.rule_id === grant.ruleId
    && event.relative_path === B6_ACTION_FIXTURE.relativePath
    && event.bytes === B6_ACTION_FIXTURE.bytes
    && event.sha256 === B6_ACTION_FIXTURE.sha256
    && RFC3339_RE.test(event.observed_at) && Number.isFinite(observedAt)
    && observedAt >= Date.parse(grant.caseStartedAt) && observedAt <= now
    && withinWindow(grant, now)
}

function eventPin(event: EnvironmentEvent): B6EventPin {
  return {
    event_id: event.event_id, source_id: event.source_id, root_id: event.root_id,
    subscription_id: event.subscription_id, rule_id: event.rule_id,
    relative_path: event.relative_path, sha256: event.sha256, bytes: event.bytes, observed_at: event.observed_at,
  }
}

function sameEvent(left: B6EventPin, right: B6EventPin): boolean {
  return left.event_id === right.event_id && left.source_id === right.source_id && left.root_id === right.root_id
    && left.subscription_id === right.subscription_id && left.rule_id === right.rule_id
    && left.relative_path === right.relative_path && left.sha256 === right.sha256
    && left.bytes === right.bytes && left.observed_at === right.observed_at
}

function isState(value: unknown): value is B6ActionState {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const row = value as Partial<B6ActionState>
  if (row.schema_version !== 1 || typeof row.grant !== 'object' || row.grant === null || !validGrant(row.grant)
    || typeof row.event !== 'object' || row.event === null
    || !['claimed', 'ticket-bound', 'ack-reserved', 'complete'].includes(String(row.phase))) return false
  const event = row.event as Partial<B6EventPin>
  if (!['event_id', 'source_id', 'root_id', 'subscription_id', 'rule_id', 'relative_path', 'sha256', 'observed_at']
    .every(field => typeof event[field as keyof B6EventPin] === 'string')) return false
  if (!Number.isSafeInteger(event.bytes) || (event.bytes as number) !== B6_ACTION_FIXTURE.bytes
    || !validEvent(row.grant, event as B6EventPin, Date.parse(event.observed_at!))) return false
  if (row.ticketId !== undefined && !validId(row.ticketId)) return false
  if (row.assignmentId !== undefined && !validId(row.assignmentId)) return false
  if (row.ownerEpoch !== undefined && (!Number.isSafeInteger(row.ownerEpoch) || row.ownerEpoch < 1)) return false
  if (row.ackReceiptId !== undefined && !validId(row.ackReceiptId)) return false
  if (row.noticeReceiptId !== undefined && !validId(row.noticeReceiptId)) return false
  if (row.phase === 'claimed' && (row.ticketId !== undefined || row.assignmentId !== undefined || row.ownerEpoch !== undefined)) return false
  if (row.phase !== 'claimed' && (row.ticketId === undefined || row.assignmentId === undefined || row.ownerEpoch === undefined)) return false
  if ((row.phase === 'ack-reserved' || row.phase === 'complete')
    && row.ackReceiptId !== `ack:${row.event.event_id}`) return false
  if ((row.phase === 'claimed' || row.phase === 'ticket-bound') && row.ackReceiptId !== undefined) return false
  if (row.phase === 'complete' && (row.noticeReceiptId === undefined || row.noticeReceiptId === row.ackReceiptId)) return false
  if (row.phase !== 'complete' && row.noticeReceiptId !== undefined) return false
  if (Number(row.ackReceiptId !== undefined) + Number(row.noticeReceiptId !== undefined) > B6_ACTION_TEXT_LIMIT) return false
  return true
}

function getState(store: Pick<Store, 'get'>): B6ActionState | undefined | null {
  try {
    const value = store.get(B6_ACTION_STATE)
    if (value === undefined) return undefined
    return isState(value) ? value : null
  } catch { return null }
}

function privateOwnerChannel(channel: OutboundMessage['channel'] | undefined, ownerId: string): boolean {
  return channel !== undefined && channel.source === 'qq' && channel.thread === ownerId
    && channel.address.kind === 'private' && channel.address.conversation_id === ownerId
}

function assignmentFor(state: B6ActionState, ticket: Ticket) {
  if (ticket.origin.triggerId !== state.event.event_id || ticket.ended?.by === 'human') return undefined
  const assignment = ticket.assignments.find(item => item.id === state.assignmentId)
  if (assignment === undefined || ticket.assignments.at(-1)?.id !== assignment.id) return undefined
  if (ticket.taskChannel !== undefined && !privateOwnerChannel(ticket.taskChannel, state.grant.ownerId)) return undefined
  return assignment
}

function triggerMatches(state: B6ActionState, trigger: Trigger): boolean {
  return trigger.id === state.event.event_id && trigger.source === MYFISH_TEST_DIRECTORY && trigger.human === false
    && trigger.at === state.event.observed_at
    && trigger.meta?.relative_path === B6_ACTION_FIXTURE.relativePath
    && trigger.meta?.bytes === B6_ACTION_FIXTURE.bytes
    && trigger.meta?.sha256 === B6_ACTION_FIXTURE.sha256
    && trigger.meta?.root_id === state.event.root_id
    && trigger.meta?.subscription_id === state.event.subscription_id
    && trigger.meta?.rule_id === state.event.rule_id
    && trigger.channel !== undefined && privateOwnerChannel(trigger.channel, state.grant.ownerId)
    && trigger.text === environmentReportText({
      relative_path: state.event.relative_path, bytes: state.event.bytes,
      sha256: state.event.sha256, observed_at: state.event.observed_at,
    })
}

function executionMatches(state: B6ActionState, receipt: OutboundMessage): boolean {
  const execution = receipt.execution
  return execution !== undefined && execution.ticketId === state.ticketId
    && execution.assignmentId === state.assignmentId && execution.ownerEpoch === state.ownerEpoch
}

function ackReceiptConfirmed(store: Pick<Store, 'receipts'>, state: B6ActionState): boolean {
  if (state.ackReceiptId === undefined || state.ackReceiptId !== `ack:${state.event.event_id}`) return false
  const receipt = store.receipts.get(state.ackReceiptId)
  return receipt !== undefined && receipt.id === state.ackReceiptId && receipt.status === 'sent'
    && receipt.kind === 'acknowledgement' && receipt.ticketId === state.ticketId
    && receipt.text === ENVIRONMENT_QUEUE_TEXT && receipt.artifact === undefined
    && privateOwnerChannel(receipt.channel, state.grant.ownerId) && executionMatches(state, receipt)
}

function reportNoticeFor(state: B6ActionState, ticket: Ticket): { id: string; text: string } | undefined {
  const assignment = ticket.assignments.find(item => item.id === state.assignmentId)
  const report = assignment?.report
  if (assignment === undefined || ticket.assignments.at(-1)?.id !== assignment.id
    || report?.state !== 'ready' || report.document === undefined || report.document.artifacts.length !== 0) return undefined
  const text = environmentReportText({
    relative_path: state.event.relative_path, bytes: state.event.bytes,
    sha256: state.event.sha256, observed_at: state.event.observed_at,
  })
  if (text === undefined) return undefined
  return { id: key('text-delivery', ticket.id, report.at, String(report.revision ?? '')), text }
}

/**
 * Claim the one exact watcher event before Runtime creates a Trigger/Ticket. A replay returns the already-bound ticket id;
 * a replay while the first intake has not bound a ticket is refused, so it cannot create a second Ticket.
 */
export function claimB6ActionEvent(store: ClaimStore, grant: B6ActionGrant | undefined, event: EnvironmentEvent,
  authority: B6ActionOwnerAuthority, now: () => number = Date.now): B6ActionClaim {
  if (grant === undefined) return { ok: false, code: 'B6_ACTION_GRANT_REQUIRED' }
  if (!validGrant(grant)) return { ok: false, code: 'B6_ACTION_GRANT_INVALID' }
  let instant: number
  try { instant = now() } catch { return { ok: false, code: 'B6_ACTION_CLOCK_INVALID' } }
  if (!validEvent(grant, event, instant)) return { ok: false, code: 'B6_ACTION_EVENT_DENIED' }
  if (!authorized(authority, grant.ownerId)) return { ok: false, code: 'B6_ACTION_OWNER_DENIED' }
  try {
    return store.atomic(() => {
      const current = getState(store)
      if (current === null) return { ok: false, code: 'B6_ACTION_STATE_INVALID' } as const
      if (current === undefined) {
        store.set(B6_ACTION_STATE, {
          schema_version: 1, grant: { ...grant }, event: eventPin(event), phase: 'claimed',
        } satisfies B6ActionState)
        return { ok: true, created: true } as const
      }
      if (!sameGrant(current.grant, grant)) return { ok: false, code: 'B6_ACTION_GRANT_CONFLICT' } as const
      if (!sameEvent(current.event, eventPin(event))) return { ok: false, code: 'B6_ACTION_EVENT_ALREADY_CLAIMED' } as const
      if (current.ticketId === undefined) return { ok: false, code: 'B6_ACTION_EVENT_IN_PROGRESS' } as const
      const existing = store.tickets.get(current.ticketId)
      if (existing === undefined || existing.origin.triggerId !== current.event.event_id) {
        return { ok: false, code: 'B6_ACTION_TICKET_MISSING' } as const
      }
      return { ok: true, created: false, ticketId: current.ticketId } as const
    })
  } catch { return { ok: false, code: 'B6_ACTION_STATE_UNAVAILABLE' } }
}

/** Bind the claimed event to its one direct Ticket after Engine.decide has committed it. */
export function bindB6ActionTicket(store: StateStore, grant: B6ActionGrant | undefined, eventId: string, ticketId: string,
  authority: B6ActionOwnerAuthority, now: () => number = Date.now): Verdict {
  if (grant === undefined) return { ok: false, code: 'B6_ACTION_GRANT_REQUIRED' }
  if (!validGrant(grant)) return { ok: false, code: 'B6_ACTION_GRANT_INVALID' }
  let instant: number
  try { instant = now() } catch { return { ok: false, code: 'B6_ACTION_CLOCK_INVALID' } }
  if (!withinWindow(grant, instant)) return { ok: false, code: 'B6_ACTION_WINDOW_CLOSED' }
  if (!authorized(authority, grant.ownerId)) return { ok: false, code: 'B6_ACTION_OWNER_DENIED' }
  try {
    return store.atomic(() => {
      const state = getState(store)
      if (state === null) return { ok: false, code: 'B6_ACTION_STATE_INVALID' } as const
      if (state === undefined || !sameGrant(state.grant, grant) || state.event.event_id !== eventId) {
        return { ok: false, code: 'B6_ACTION_EVENT_NOT_CLAIMED' } as const
      }
      if (state.ticketId !== undefined) {
        const existing = store.tickets.get(state.ticketId)
        return state.ticketId === ticketId && existing?.origin.triggerId === eventId
          ? { ok: true } as const : { ok: false, code: 'B6_ACTION_TICKET_CONFLICT' } as const
      }
      const ticket = store.tickets.get(ticketId)
      const trigger = store.triggers.get(eventId)
      const assignment = ticket?.assignments.at(-1)
      if (ticket === undefined || trigger === undefined || ticket.origin.triggerId !== eventId || !triggerMatches(state, trigger)
        || ticket.ended !== undefined || assignment === undefined || assignment.mode !== 'direct'
        || assignment.state === 'ended' || (ticket.taskChannel !== undefined && !privateOwnerChannel(ticket.taskChannel, grant.ownerId))) {
        return { ok: false, code: 'B6_ACTION_TICKET_DENIED' } as const
      }
      store.set(B6_ACTION_STATE, {
        ...state, phase: 'ticket-bound', ticketId, assignmentId: assignment.id, ownerEpoch: ticket.assignments.length,
      } satisfies B6ActionState)
      return { ok: true } as const
    })
  } catch { return { ok: false, code: 'B6_ACTION_STATE_UNAVAILABLE' } }
}

/**
 * Outbox submit-boundary reservation. It permits only the event's deterministic owner-private ack followed by its exact
 * metadata-only notice. Reserved receipt IDs are never removed, including after a failed or unknown transport outcome.
 */
export function createB6ActionTextReservation(store: StateStore, grant: B6ActionGrant | undefined,
  authority: B6ActionOwnerAuthority, now: () => number = Date.now): (receipt: OutboundMessage) => Verdict {
  const denied = (code: string): Verdict => ({ ok: false, code })
  if (grant === undefined) return () => denied('B6_ACTION_GRANT_REQUIRED')
  if (!validGrant(grant)) return () => denied('B6_ACTION_GRANT_INVALID')
  return receipt => {
    let instant: number
    try { instant = now() } catch { return denied('B6_ACTION_CLOCK_INVALID') }
    if (!withinWindow(grant, instant)) return denied('B6_ACTION_WINDOW_CLOSED')
    if (!authorized(authority, grant.ownerId)) return denied('B6_ACTION_OWNER_DENIED')
    if (!privateOwnerChannel(receipt.channel, grant.ownerId) || receipt.artifact !== undefined) {
      return denied('B6_ACTION_TARGET_DENIED')
    }
    try {
      return store.atomic(() => {
        const state = getState(store)
        if (state === null) return denied('B6_ACTION_STATE_INVALID')
        if (state === undefined || !sameGrant(state.grant, grant) || state.ticketId === undefined
          || state.assignmentId === undefined || state.ownerEpoch === undefined) return denied('B6_ACTION_TICKET_NOT_BOUND')
        if (Date.parse(state.event.observed_at) > instant) return denied('B6_ACTION_EVENT_TIME_INVALID')
        if (receipt.ticketId !== state.ticketId) return denied('B6_ACTION_TICKET_MISMATCH')
        const ticket = store.tickets.get(state.ticketId)
        const trigger = store.triggers.get(state.event.event_id)
        if (ticket === undefined || trigger === undefined || !triggerMatches(state, trigger)) return denied('B6_ACTION_EVENT_BINDING_MISMATCH')
        const assignment = assignmentFor(state, ticket)
        if (assignment === undefined || !executionMatches(state, receipt)
          || state.ownerEpoch !== ticket.assignments.indexOf(assignment) + 1) return denied('B6_ACTION_EXECUTION_MISMATCH')

        if (receipt.kind === 'acknowledgement') {
          if (state.phase !== 'ticket-bound' || state.ackReceiptId !== undefined
            || receipt.id !== `ack:${state.event.event_id}` || receipt.text !== ENVIRONMENT_QUEUE_TEXT) {
            return denied('B6_ACTION_ACK_NOT_ALLOWED')
          }
          store.set(B6_ACTION_STATE, { ...state, phase: 'ack-reserved', ackReceiptId: receipt.id } satisfies B6ActionState)
          return { ok: true }
        }

        if (receipt.kind !== 'notice') return denied('B6_ACTION_TEXT_KIND_DENIED')
        if (state.phase !== 'ack-reserved' || state.ackReceiptId !== `ack:${state.event.event_id}`
          || state.noticeReceiptId !== undefined) return denied('B6_ACTION_ACK_NOT_RESERVED')
        if (!ackReceiptConfirmed(store, state)) return denied('B6_ACTION_ACK_NOT_CONFIRMED')
        const notice = reportNoticeFor(state, ticket)
        if (notice === undefined || receipt.id !== notice.id || receipt.text !== notice.text) {
          return denied('B6_ACTION_REPORT_BINDING_MISMATCH')
        }
        store.set(B6_ACTION_STATE, { ...state, phase: 'complete', noticeReceiptId: receipt.id } satisfies B6ActionState)
        return { ok: true }
      })
    } catch { return denied('B6_ACTION_STATE_UNAVAILABLE') }
  }
}
