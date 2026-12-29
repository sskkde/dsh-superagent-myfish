/**
 * #78 T03 (D3): local-mode startup self-heal for historical failed zombies and attachTarget filtering.
 *
 * Before #47 D5, a local delegated Worker reporting `failed` left its ticket open in the old person/failed waiting
 * state. On startup a local deployment now ends exactly those tickets as `executor/failed`, traces the reconcile
 * without user text, wakes no Brain and sends no stale notice; a repository ticket or direct owner keeps its old
 * failure/retry semantics, and attachTarget never offers a latest-failed ticket as a follow-up candidate.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Assignment, AssignmentState, ChannelRef, Ticket, Trigger } from '../src/core/index.ts'
import type { Store } from '../src/app/store.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

const OWNER = '10001'
const QQ_PRIVATE_CHANNEL: ChannelRef = { source: 'qq', thread: OWNER, address: { conversation_id: OWNER, kind: 'private' } }
const REPORT_SUMMARY = 'upstream auth failed: secret-marker'

const hosts: Host[] = []
const roots: string[] = []

afterEach(async () => {
  for (const host of hosts.splice(0).reverse()) await host.stop()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  vi.restoreAllMocks()
})

const traces = (host: Host, kind: string) => host.runtime.store.keys('myfish:router:trace:')
  .map(key => host.runtime.store.get<Record<string, unknown>>(key))
  .filter((entry): entry is Record<string, unknown> => entry?.kind === kind)

type SeedOptions = {
  channel: ChannelRef
  /** `legacy` omits the Assignment's mode, as older tickets stored it (read as `delegated`). */
  mode?: 'direct' | 'delegated' | 'legacy'
  assignmentState?: AssignmentState
  report?: 'failed' | 'blocked'
  execution?: 'local'
}

/** Seed one open ticket (plus its origin trigger) as an earlier version would have left it in SQLite. */
function seedOpenTicket(store: Store, id: string, options: SeedOptions): { ticketId: string; assignmentId: string } {
  const at = new Date().toISOString()
  const triggerId = `qq-event-${id}`
  const trigger: Trigger = {
    id: triggerId, source: 'qq', threads: [{ source: 'qq', id: options.channel.thread }],
    actor: { source: 'qq', id: OWNER }, human: true, addressed: 'direct', at, text: 'run the task',
    channel: options.channel, meta: {},
  }
  store.triggers.save(trigger)
  const assignmentId = `assignment-${id}`
  const assignment: Assignment = {
    id: assignmentId, state: options.assignmentState ?? 'running', createdAt: at, startedAt: at,
  }
  if (options.mode !== 'legacy') assignment.mode = options.mode ?? 'delegated'
  if (options.report !== undefined) assignment.report = { state: options.report, summary: REPORT_SUMMARY, at, revision: 1 }
  const ticket: Ticket = {
    id, title: `ticket ${id}`, decisionId: `decision-${id}`,
    mandate: { strength: 'explicit', policyVersion: 'p1', basis: { via: 'addressed', addressed: 'direct' },
      actor: { source: 'qq', id: OWNER }, scope: `qq:private:${OWNER}` },
    channels: [options.channel], assignments: [assignment],
    inputs: [], undelivered: [], createdAt: at, updatedAt: at,
    origin: { triggerId, triggerIds: [triggerId] }, ledgerRevision: 1,
    ...(options.execution === 'local'
      ? { execution: { name: 'demo', directory: 'demo', assignment: '', backend: 'local' as const,
          project: 'demo', projectRevision: 'p', tier: 'read-only' as const, baseTier: 'read-only' as const,
          tierSource: 'global' as const, tierRevision: 't' } }
      : {}),
  }
  store.tickets.save(ticket)
  return { ticketId: id, assignmentId }
}

describe('local failed zombie startup reconcile (#78 T03)', () => {
  it('ends historical local delegated failed zombies on startup, traces without user text, and is idempotent on restart without Brain wakes or notices', async () => {
    const root = mkdtempSync(join(tmpdir(), 'failed-ticket-reconcile-'))
    roots.push(root)
    const first = await startRuntime(store => {
      seedOpenTicket(store, 'ticket-zombie-delegated', { channel: QQ_PRIVATE_CHANNEL, mode: 'delegated', report: 'failed', execution: 'local' })
      seedOpenTicket(store, 'ticket-zombie-legacy', { channel: QQ_PRIVATE_CHANNEL, mode: 'legacy', report: 'failed', execution: 'local' })
    }, { directory: root, keep: true, local: true })
    hosts.push(first)

    for (const id of ['ticket-zombie-delegated', 'ticket-zombie-legacy']) {
      const ticket = first.runtime.store.tickets.get(id)!
      expect(ticket.ended).toMatchObject({ by: 'executor', outcome: 'failed', reason: 'staleLocalWorkerFailure' })
      expect(ticket.assignments.every(assignment => assignment.state === 'ended')).toBe(true)
      expect(ticket.ledgerRevision).toBeGreaterThan(1)
    }
    expect(first.runtime.store.tickets.open()).toEqual([])
    expect(first.runtime.store.tickets.active()).toEqual([])

    const reconciled = traces(first, 'stale-failed-ticket-reconciled')
    expect(reconciled).toHaveLength(2)
    expect(reconciled.map(entry => String(entry.ticketId)).sort()).toEqual(['ticket-zombie-delegated', 'ticket-zombie-legacy'])
    expect(reconciled.every(entry => entry.backend === 'local' && entry.outcome === 'failed')).toBe(true)
    // The trace carries only ids and fixed codes, never the failure summary or the user's message text.
    expect(JSON.stringify(reconciled)).not.toContain('secret-marker')
    expect(JSON.stringify(reconciled)).not.toContain('run the task')

    await first.runtime.idle()
    expect(traces(first, 'brain-callback-enqueued')).toEqual([])
    expect(first.runtime.store.keys('myfish:brain:wake:').filter(key => key.includes('ticket-zombie'))).toEqual([])
    expect(first.deliveries.mock.calls.filter(([call]) => call.text.includes('ticket-zombie'))).toEqual([])
    expect(first.runtime.store.receipts.list('ticket-zombie-delegated')).toEqual([])
    expect(first.runtime.store.receipts.list('ticket-zombie-legacy')).toEqual([])
    expect(first.runtime.store.db.prepare("SELECT kind, key FROM effect WHERE key LIKE '%ticket-zombie%'").all()).toEqual([])
    expect(first.runtime.store.db.prepare("SELECT kind, key FROM effect WHERE kind IN ('relay', 'notice')").all()).toEqual([])

    const endedAt = first.runtime.store.tickets.get('ticket-zombie-delegated')!.ended!.at
    const updatedAt = first.runtime.store.tickets.get('ticket-zombie-delegated')!.updatedAt
    await first.stop()

    const second = await startRuntime(undefined, { directory: root, keep: true, local: true })
    hosts.push(second)
    await second.runtime.idle()
    const again = second.runtime.store.tickets.get('ticket-zombie-delegated')!
    expect(again.ended?.at).toBe(endedAt)
    expect(again.ended).toMatchObject({ by: 'executor', outcome: 'failed' })
    expect(again.updatedAt).toBe(updatedAt)
    expect(second.runtime.store.tickets.open()).toEqual([])
    expect(traces(second, 'stale-failed-ticket-reconciled')).toHaveLength(2)
    expect(traces(second, 'brain-callback-enqueued')).toEqual([])
    expect(second.runtime.store.keys('myfish:brain:wake:').filter(key => key.includes('ticket-zombie'))).toEqual([])
    expect(second.deliveries.mock.calls.filter(([call]) => call.text.includes('ticket-zombie'))).toEqual([])
    expect(second.runtime.store.db.prepare("SELECT kind, key FROM effect WHERE kind IN ('relay', 'notice')").all()).toEqual([])
  })

  it('excludes a ticket whose latest assignment reported failed from attach candidates, while a healthy ticket still attaches', async () => {
    const failedChannel: ChannelRef = { source: 'qq', thread: '10001', address: { conversation_id: '10001', kind: 'private' } }
    const healthyChannel: ChannelRef = { source: 'qq', thread: '10002', address: { conversation_id: '10002', kind: 'private' } }
    const host = await startRuntime(store => {
      seedOpenTicket(store, 'ticket-failed-attach', { channel: failedChannel, mode: 'delegated', report: 'failed' })
      seedOpenTicket(store, 'ticket-healthy-attach', { channel: healthyChannel, mode: 'delegated', report: 'blocked' })
    })
    hosts.push(host)
    const runtime = host.runtime as unknown as { attachTargetFor(trigger: Trigger): string | undefined }
    const followup = (id: string, channel: ChannelRef): Trigger => ({
      id, source: 'qq', threads: [{ source: 'qq', id: channel.thread }], actor: { source: 'qq', id: OWNER },
      human: true, addressed: 'direct', at: new Date().toISOString(), text: 'follow up', channel, meta: { reply_to: 'bot-message' },
    })
    // The failed ticket stays open in repository mode (see the next test) but is filtered out at the candidate stage.
    expect(host.runtime.store.tickets.get('ticket-failed-attach')!.ended).toBeUndefined()
    expect(runtime.attachTargetFor(followup('followup-failed', failedChannel))).toBeUndefined()
    expect(runtime.attachTargetFor(followup('followup-healthy', healthyChannel))).toBe('ticket-healthy-attach')
  })

  it('leaves repository-mode failed tickets open with their old semantics', async () => {
    const host = await startRuntime(store => {
      seedOpenTicket(store, 'ticket-repository-failed', { channel: QQ_PRIVATE_CHANNEL, mode: 'delegated', report: 'failed' })
    })
    hosts.push(host)
    const ticket = host.runtime.store.tickets.get('ticket-repository-failed')!
    expect(ticket.ended).toBeUndefined()
    expect(host.runtime.store.tickets.open().map(item => item.id)).toContain('ticket-repository-failed')
    expect(traces(host, 'stale-failed-ticket-reconciled')).toEqual([])
  })

  it('leaves a local direct-owner failed ticket open', async () => {
    const host = await startRuntime(store => {
      seedOpenTicket(store, 'ticket-direct-failed', {
        channel: QQ_PRIVATE_CHANNEL, mode: 'direct', assignmentState: 'ended', report: 'failed', execution: 'local',
      })
    }, { local: true })
    hosts.push(host)
    const ticket = host.runtime.store.tickets.get('ticket-direct-failed')!
    expect(ticket.ended).toBeUndefined()
    expect(host.runtime.store.tickets.open().map(item => item.id)).toContain('ticket-direct-failed')
    expect(traces(host, 'stale-failed-ticket-reconciled')).toEqual([])
  })
})
