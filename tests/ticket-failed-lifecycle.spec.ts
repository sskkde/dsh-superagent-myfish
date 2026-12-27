/**
 * D5 (#47): a local-mode Worker reporting `failed` ends its ticket automatically as `failed`
 * (`ended: { outcome: 'failed', by: 'executor' }`, event flagged `automatic: true` so the
 * runtime does not wake Brain a second time and does not mint a `status_only` placeholder);
 * legacy repository tickets (no local execution backend) keep the old `person/failed` waiting state.
 */
import { describe, expect, it, vi } from 'vitest'
import { Engine, MemoryRepositories } from '../src/core/index.ts'
import type { Assignment, Candidate, DomainEvent, EngineOptions, Executor, OutboundMessage, Policy, Ticket, Trigger } from '../src/core/index.ts'

const member = { source: 'chat', id: 'alice' }

function trigger(id: string): Trigger {
  return { id, source: 'chat', threads: [{ source: 'chat', id: 't1' }], actor: member, human: true,
    at: `2026-12-27T00:00:${id.padStart(2, '0')}Z`, text: `message ${id}`,
    channel: { source: 'chat', thread: 't1', address: { message: id } }, meta: {} }
}

/** A harness whose tickets can opt into the local backend (`execution.backend === 'local'`). */
function harness({ localTicket = true }: { localTicket?: boolean } = {}) {
  const repo = new MemoryRepositories()
  const events: DomainEvent[] = []
  const outbox: OutboundMessage[] = []
  const launches: [Ticket, Assignment][] = []
  const executor: Executor = {
    start: vi.fn((ticket, assignment) => { launches.push([ticket, assignment]) }),
    deliver: vi.fn(),
    stop: vi.fn(),
  }
  const policy: Policy = {
    version: 'v1', paused: false, evalTimeoutMs: 60_000,
    gate: (t, thread) => t.actor.id === 'alice' ? { admissible: true, strength: 'explicit', basis: { via: 'listed' } }
      : thread.subscriptions.length ? { admissible: true, strength: 'inferred', basis: { via: 'followup' } }
      : { admissible: false, reason: 'not a member' },
    revalidate: () => true,
    admitsInferred: rules => rules.length > 0,
  }
  const scope: EngineOptions['scope'] = { scope: () => ({ listened: true, observed: false }) }
  const queued = {
    send: (message: OutboundMessage) => { if (!outbox.some(item => item.id === message.id)) outbox.push(message) },
    status: (id: string) => outbox.some(item => item.id === id) ? 'pending' as const : undefined,
    withdraw: vi.fn(),
  }
  let clock = 0
  const engine = new Engine({
    repo, scope, policy: () => policy,
    assessor: { request: () => {}, release: () => {} },
    executor, outbox: queued,
    prepareTicket: (ticket) => localTicket ? { ...ticket, execution: { name: 'demo', directory: 'demo', assignment: 'local task', backend: 'local' } } : ticket,
    emit: event => { events.push(event) },
    now: () => new Date(Date.UTC(2026, 11, 27, 0, 0, clock)).toISOString(),
  })
  /** Accept one trigger into a ticket and start its first Assignment. */
  function accepted(): string {
    engine.receive(trigger('1'))
    engine.evaluateDue()
    const candidate = engine.candidate('1') as Candidate
    const decision = engine.decide('1', { kind: 'accept', title: 'Local work', scope: 'small', reason: 'requested', evalId: candidate.evalId })
    const [ticket, assignment] = launches.shift()!
    engine.assignmentStarted(ticket.id, assignment.id)
    return decision.ticketId!
  }
  /** Report as the worker of the ticket's current Assignment, citing its trusted execution ref. */
  function report(ticketId: string, value: Parameters<Engine['report']>[1]) {
    const ticket = repo.tickets.get(ticketId)
    const assignment = ticket === undefined ? undefined : ticket.assignments.at(-1)
    if (!ticket || !assignment) throw new Error(`no assignment for ${ticketId}`)
    return engine.report({ ticketId, assignmentId: assignment.id, ownerEpoch: ticket.assignments.findIndex(item => item.id === assignment.id) + 1 }, value)
  }
  return { engine, repo, events, report, accepted, tick: (seconds: number) => { clock += seconds } }
}

describe('ticket failed lifecycle (D5 / #47)', () => {
  it('ends a local ticket automatically when its local Worker reports failed, with the automatic flag on the event', () => {
    const h = harness()
    const ticketId = h.accepted()
    h.tick(1)
    const ended = h.report(ticketId, { state: 'failed', summary: 'upstream model auth failed' })
    expect(ended.ended).toMatchObject({ by: 'executor', outcome: 'failed' })
    // The end closes the running assignment too, so nothing stays `running`.
    expect(ended.assignments[0]!.state).toBe('ended')
    expect(ended.assignments[0]!.endedAt).toBeDefined()
    expect(ended.attention).toBeUndefined()
    // `assignment.reported` woken Brain once; `ticket.ended` is flagged automatic so it does not wake it again.
    const reported = h.events.filter(event => event.type === 'assignment.reported')
    const ticketEnded = h.events.filter(event => event.type === 'ticket.ended')
    expect(reported).toHaveLength(1)
    expect(ticketEnded).toHaveLength(1)
    expect(ticketEnded[0]!.data).toMatchObject({ ticketId, by: 'executor', outcome: 'failed', automatic: true })
    expect(h.repo.tickets.get(ticketId)!.ended).toMatchObject({ outcome: 'failed' })
  })

  it('keeps the old person/failed waiting state for legacy non-local tickets', () => {
    const h = harness({ localTicket: false })
    const ticketId = h.accepted()
    const after = h.report(ticketId, { state: 'failed', summary: 'broke' })
    expect(after.ended).toBeUndefined()
    expect(after.assignments[0]!.report?.state).toBe('failed')
    expect(h.events.filter(event => event.type === 'ticket.ended')).toHaveLength(0)
  })

  it('ends a local failed ticket only once: a repeated failed report is refused after the automatic end', () => {
    const h = harness()
    const ticketId = h.accepted()
    h.report(ticketId, { state: 'failed', summary: 'first failure' })
    const assignment = h.repo.tickets.get(ticketId)!.assignments[0]!
    expect(() => h.engine.report({ ticketId, assignmentId: assignment.id, ownerEpoch: 1 }, { state: 'failed', summary: 'second' }))
      .toThrow('Ticket has ended')
    expect(h.events.filter(event => event.type === 'ticket.ended')).toHaveLength(1)
  })

  it('leaves the failed ticket out of the active/open list so it no longer occupies a live slot', () => {
    const h = harness()
    const ticketId = h.accepted()
    expect(h.repo.tickets.open().map(ticket => ticket.id)).toContain(ticketId)
    h.report(ticketId, { state: 'failed', summary: 'upstream auth failed' })
    expect(h.repo.tickets.open().map(ticket => ticket.id)).not.toContain(ticketId)
    expect(h.repo.tickets.active().map(ticket => ticket.id)).not.toContain(ticketId)
    // No assignment of the ticket stays non-ended, so a later retry/start path cannot reuse a running owner.
    expect(h.repo.tickets.get(ticketId)!.assignments.every(assignment => assignment.state === 'ended')).toBe(true)
  })
})
