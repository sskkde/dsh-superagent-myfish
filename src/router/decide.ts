import { validateDialogueFinal, type DialogueFinal } from '../core/replies.ts'
import type { Approvals } from './approval.ts'

export type RouteAction = 'deny' | 'silent' | 'dialogue' | 'brain' | 'ticket'

export interface DecideInput {
  readonly knownActor: boolean
  readonly subscribed: boolean
  readonly addressed: boolean
  readonly fromOwner: boolean
  readonly policyPaused: boolean
  readonly scopeDenied: boolean
  readonly hasTaskIntent: boolean
  readonly activeTicketId: string | null
  readonly ambiguousTicket: boolean
  readonly hasApprovalRef: boolean
  readonly hasControlCommand: boolean
}

/**
 * The Router side of the approval path: the authority that decides whether a referenced approval really covers the
 * action about to run. Passing an `Approvals` instance here is what makes the approval store a production path rather
 * than a library — an approval that cannot be verified is a denial, never a tentative "go ahead".
 * `current` is the Router's own authoritative ExecutionRef for the ticket the action targets (read from the ledger, not
 * from the model): a proof that references another ticket, or an owner epoch a handoff has already superseded, is stale
 * and refused before the one-time approval is consumed.
 */
export interface ApprovalPort {
  readonly approvals: Approvals
  readonly approvalId: string
  readonly proof: Parameters<Approvals['consume']>[1]
  readonly current: { readonly ticketId: string; readonly assignmentId: string; readonly ownerEpoch: number }
}

/**
 * The Router side of the Dialogue path (§8.2): the candidate output is validated against the closed schema BEFORE the
 * Router accepts it. An invalid candidate is a re-plan, not a partially-trusted send.
 */
export interface DialoguePort {
  readonly final: unknown
}

export interface Decision {
  readonly action: RouteAction
  readonly reason: string
  readonly ticketId: string | null
  readonly needsClarification: boolean
}

function result(action: RouteAction, reason: string, ticketId: string | null = null, needsClarification = false): Decision {
  return Object.freeze({ action, reason, ticketId, needsClarification })
}

/** Validate a Dialogue candidate the way the Router must: closed schema, no task facts, no unknown fields. */
export function acceptDialogue(port: DialoguePort): { ok: true; final: DialogueFinal } | { ok: false; code: string } {
  const validated = validateDialogueFinal(port.final)
  return validated.ok ? { ok: true, final: validated.value } : { ok: false, code: validated.code }
}

/** Consume a referenced approval through the authoritative store; anything short of one exact match is a refusal. */
export function acceptApproval(port: ApprovalPort): { ok: true; request: unknown } | { ok: false; code: string } {
  // 先对当前权威 ExecutionRef 核 proof：换票/换代（handoff、重试）后的重放都在消费前被拒。
  if (port.proof.ticketId !== port.current.ticketId) return { ok: false, code: 'APPROVAL_TICKET_MISMATCH' }
  if (port.proof.assignmentId !== port.current.assignmentId || port.proof.ownerEpoch !== port.current.ownerEpoch) {
    return { ok: false, code: 'APPROVAL_REF_STALE' }
  }
  const consumed = port.approvals.consume(port.approvalId, port.proof)
  return consumed.ok ? { ok: true, request: consumed.request } : { ok: false, code: consumed.code }
}

/** Deterministic Router precedence; control and approval paths outrank ordinary role routing. */
export function decide(input: DecideInput): Decision {
  if (!input.knownActor) return result('deny', 'UNKNOWN_ACTOR')
  if (!input.subscribed) return result('deny', 'NOT_SUBSCRIBED')
  if (input.scopeDenied) return result('deny', 'SCOPE_DENIED')
  if (input.policyPaused) return result('deny', 'POLICY_PAUSED')
  if (input.hasControlCommand) return result('brain', 'CONTROL_COMMAND')
  if (input.hasApprovalRef) return result('ticket', 'APPROVAL_REFERENCE', input.activeTicketId)
  if (input.ambiguousTicket) return result('dialogue', 'AMBIGUOUS_TICKET', null, true)
  // A resolved, exactly-one live ticket takes the message; a new task intent goes to the Brain to decide, never straight to
  // a worker and never to every ticket on the thread (R1 §7.1 precise continuation).
  if (input.activeTicketId !== null && input.addressed) return result('ticket', 'ACTIVE_TICKET', input.activeTicketId)
  if (input.addressed) return result('brain', 'ADDRESSED')
  if (input.hasTaskIntent && input.fromOwner) return result('dialogue', 'TASK_INTENT_NOT_ADDRESSED', null, true)
  return result('silent', 'UNADDRESSED')
}
