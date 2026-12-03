/** Trigger ingestion, thread correlation, precise continuation, subscription fan-out, and evaluation queuing. */
import { key } from './ids.ts'
import { isoTime, liveTicket, threadKey } from './model.ts'
import type { Ticket, Trigger } from './model.ts'
import { EnginePart, type EngineOptions } from './part.ts'
import type { Tickets } from './tickets.ts'

export type ReceiveResult = 'stored' | 'duplicate' | 'filtered'

/**
 * How the trusted Router placed a message before it reached the Engine (R1 §7.1/§7.2, §8.2). Its presence means the
 * message was already associated with a Ticket, an approval or a control decision, and the legacy thread fan-out must not
 * run: `exact` delivers to the one resolved Ticket, `none` records the message only (silent/dialogue already handled by the
 * Router), and `evaluate` queues it for assessment without fanning it out to any worker.
 */
export type RoutePlan =
  | { readonly mode: 'exact'; readonly ticketId: string }
  | { readonly mode: 'none' }
  | { readonly mode: 'evaluate' }

/** Reads the Router's route plan from the trigger's trusted `meta.route`; absent means the legacy source fan-out applies. */
export function routePlanOf(trigger: Pick<Trigger, 'meta'>): RoutePlan | undefined {
  const raw = trigger.meta?.route
  if (raw === undefined) return undefined
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { mode: 'none' }
  const record = raw as Record<string, unknown>
  const mode = record.mode
  if (mode === 'exact') return typeof record.ticketId === 'string' && record.ticketId !== '' ? { mode: 'exact', ticketId: record.ticketId } : { mode: 'none' }
  if (mode === 'none') return { mode: 'none' }
  if (mode === 'evaluate') return { mode: 'evaluate' }
  return { mode: 'none' }
}

/**
 * Ingests incoming triggers from Sources, deduplicating and filtering them against SourceScope before recording thread correlations.
 * A trigger the Router already placed (`meta.route`) is never fanned out by thread subscription: an exact reference reaches
 * only its one live Ticket, `none` reaches none, and `evaluate` is assessed without touching a worker. Only a trigger with no
 * route plan keeps the legacy subscription fan-out and Eval queuing (see `followupOwners`).
 * Engine delegates trigger reception to this part.
 */
export class Intake extends EnginePart {
  constructor(options: EngineOptions, private readonly tickets: Tickets) { super(options) }

  receive(received: Trigger): ReceiveResult {
    // Normalize source timestamps (such as GitHub whole seconds) to canonical ISO form.
    const trigger = { ...received, at: isoTime(received.at) }
    if (!trigger.threads.length) throw new Error('A trigger must belong to at least one thread')
    if (this.repo.triggers.get(trigger.id)) return 'duplicate'
    const at = this.now()
    const filter = this.options.scope.scope(trigger)
    if (!filter.listened) {
      this.repo.triggers.save(trigger); this.repo.triggers.saveDisposition(trigger.id, { filtered: { code: filter.reason }, fanout: [], at })
      return 'filtered'
    }
    this.repo.triggers.save(trigger)
    const keys = trigger.threads.map(threadKey)
    // Correlation bookkeeping is the same for every mode; subscriptions are read only in the legacy fan-out.
    const threads = trigger.threads.map(ref => {
      const thread = this.thread(ref)
      if (!thread.lastAt || trigger.at > thread.lastAt) thread.lastAt = trigger.at
      thread.correlated = [...new Set([...thread.correlated, ...keys.filter(other => other !== thread.key)])]
      return thread
    })
    const route = routePlanOf(trigger)
    if (route !== undefined) {
      for (const thread of threads) this.repo.threads.save(thread)
      return this.routed(trigger, route, at)
    }
    // Track reached tickets and whether they were reached only via context threads (a ticket's own thread makes `context` false).
    const reached = new Map<string, { ticket: Ticket; context: boolean }>()
    for (const thread of threads) {
      for (const ticketId of thread.subscriptions) {
        const ticket = this.repo.tickets.get(ticketId)
        // Only a person's message on a non-context thread resumes an ended ticket; bots and CI do not (the Executor re-reads
        // threads when it resumes), and a human-stopped ticket receives nothing because its Mandate was withdrawn.
        const followed = !!thread.context?.includes(ticketId)
        const resumes = trigger.human && ticket?.ended?.by !== 'human' && !followed
        if (!ticket || (!liveTicket(ticket) && !resumes) || !this.executionAllowed(ticket)) continue
        reached.set(ticketId, { ticket, context: followed && (reached.get(ticketId)?.context ?? true) })
      }
    }
    for (const thread of threads) this.repo.threads.save(thread)
    for (const [ticketId, { ticket, context: followed }] of reached) {
      this.tickets.addInput(ticket, { id: key('input', ticketId, 'trigger', trigger.id), kind: 'trigger', triggerId: trigger.id, at,
        ...trigger.human ? { human: true } : {}, ...followed ? { context: true } : {} })
    }
    const fanout = [...reached.keys()], context = fanout.filter(id => reached.get(id)!.context)
    const disposition = { fanout, ...context.length ? { context } : {}, at }
    this.repo.triggers.saveDisposition(trigger.id, disposition)
    // A person's message that no ticket decides, such as one that reached only tickets a person stopped or that follow the
    // Thread for context, and every bot's, goes to Eval.
    if (!this.owners(trigger).length) this.queueForEval(trigger)
    for (const ticketId of fanout) this.tickets.wake(ticketId)
    this.emit('trigger.received', { triggerId: trigger.id, threads: trigger.threads.map(threadKey) })
    return 'stored'
  }

  /**
   * A message the Router already placed: `exact` reaches only the one live Ticket the reference resolved to (an ended,
   * revoked or unknown ticket wakes nothing), `evaluate` is queued for assessment, and `none` is recorded without dispatch.
   * The disposition records the single reached ticket so `followupOwners` and later hand-backs see the precise owner.
   */
  private routed(trigger: Trigger, route: RoutePlan, at: string): ReceiveResult {
    if (route.mode === 'exact') {
      const ticket = this.repo.tickets.get(route.ticketId)
      if (ticket !== undefined && !this.executionAllowed(ticket)) {
        this.repo.triggers.saveDisposition(trigger.id, { fanout: [], at })
        this.queueForEval(trigger)
        this.emit('trigger.received', { triggerId: trigger.id, threads: trigger.threads.map(threadKey) })
        return 'stored'
      }
      // An exact route may resume an ended ticket only when a person's message continues it under its mandate; a
      // human-stopped ticket never resumes.
      const resumes = ticket !== undefined && trigger.human && ticket.ended?.by !== 'human'
      if (ticket !== undefined && (liveTicket(ticket) || resumes)) {
        // A message the worker already decides is not re-routed to its ticket by the main Session (R1 §7.1).
        this.leftToWorkers(trigger)
        this.tickets.addInput(ticket, { id: key('input', ticket.id, 'trigger', trigger.id), kind: 'trigger', triggerId: trigger.id, at,
          ...trigger.human ? { human: true } : {} })
        this.repo.triggers.saveDisposition(trigger.id, { fanout: [ticket.id], at })
        this.tickets.wake(ticket.id)
        this.emit('trigger.received', { triggerId: trigger.id, threads: trigger.threads.map(threadKey) })
        return 'stored'
      }
      // A stale/terminal/revoked reference is recorded, never resurrected and never fanned out elsewhere.
      this.repo.triggers.saveDisposition(trigger.id, { fanout: [], at })
      return 'stored'
    }
    if (route.mode === 'evaluate') {
      this.repo.triggers.saveDisposition(trigger.id, { fanout: [], at })
      this.queueForEval(trigger)
    } else {
      this.repo.triggers.saveDisposition(trigger.id, { fanout: [], at })
    }
    this.emit('trigger.received', { triggerId: trigger.id, threads: trigger.threads.map(threadKey) })
    return 'stored'
  }
}
