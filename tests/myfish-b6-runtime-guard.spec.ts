/**
 * Round-2 B6 runtime guard: the approved single fixture event must travel the REAL intake path — claim before any
 * Trigger/Ticket, one deterministic direct Ticket, the queue acknowledgement and the exact Chinese metadata report on
 * the ONE Outbox, owner-private only — and every bound must refuse BEFORE an external send.
 *
 * This spec is deliberately narrow: it proves the runtime wiring around `src/app/myfish-b6-action-budget.ts` against a
 * synthetic durable qq Source. It does not exercise a real channel, a real model, or the artifact gate (that branch is
 * covered by the deployment/outbox suites); the file-forbidden guarantee asserted here is the environment-report path's
 * own refusal to turn a directory event into a file or the model's wording.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { OutboundMessage, Ticket } from '../src/core/index.ts'
import { key } from '../src/core/ids.ts'
import { ENVIRONMENT_QUEUE_TEXT, environmentReportText } from '../src/app/intent.ts'
import {
  B6_ACTION_AUTHORIZATION_REF,
  B6_ACTION_CASE_WINDOW_MS,
  B6_ACTION_EXPIRES_AT,
  B6_ACTION_FIXTURE,
  createB6ActionTextReservation,
  type B6ActionGrant,
} from '../src/app/myfish-b6-action-budget.ts'
import { MYFISH_TEST_DIRECTORY, myfishTestDirectoryKind, type EnvironmentEvent } from '../src/sources/myfish-test-directory.ts'
import type { SourceKind } from '../src/sources/kind.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

const OWNER = '200000001'
const OTHER_OWNER = '999999999'
const ROOT = '/synthetic/b6-root'
const SUB = 'sub-1'
const RULE = 'rule-1'
const CASE_START = '2026-11-30T11:10:00.000Z'
const OBSERVED_AT = '2026-11-30T11:11:00.000Z'
const NOW = Date.parse('2026-11-30T11:15:00.000Z')
const REPORT_AT = '2026-11-30T11:16:00.000Z'
const SHA = B6_ACTION_FIXTURE.sha256
const EVENT_ID = `myfish-dir:${SUB}:${B6_ACTION_FIXTURE.relativePath}:${SHA}`
const EVENT: EnvironmentEvent = {
  event_id: EVENT_ID, source_id: `${MYFISH_TEST_DIRECTORY}:${ROOT}`, root_id: ROOT,
  subscription_id: SUB, rule_id: RULE,
  relative_path: B6_ACTION_FIXTURE.relativePath, sha256: SHA, bytes: B6_ACTION_FIXTURE.bytes,
  observed_at: OBSERVED_AT,
}
const EXPECTED = environmentReportText({ relative_path: EVENT.relative_path, bytes: EVENT.bytes, sha256: SHA, observed_at: OBSERVED_AT })!

/** One synthetic durable qq adapter: the Outbox only accepts a durable Source for an isolated B6 send. */
const sent: { id: string; text: string }[] = []
let transport: 'sent' | 'unknown' = 'sent'
const qqKind: SourceKind<Record<string, never>> = {
  kind: 'qq', title: { zh: 'QQ（合成）', en: 'QQ (synthetic)' },
  description: { zh: 'B6 guard 合成渠道，不联网。', en: 'Synthetic B6 guard channel; no network.' },
  schema: z.object({}).strict(), fields: [], health: [], durableDelivery: true,
  channel: {
    link: () => ({ url: '', label: { zh: 'QQ', en: 'QQ' } }),
    send: async (_host, message: OutboundMessage) => {
      sent.push({ id: message.id, text: message.text })
      return transport === 'sent'
        ? { status: 'sent' as const, confirmation: { level: 'bridge-ack' as const, channel_message_id: `m-${sent.length}` } }
        : { status: 'unknown' as const }
    },
  },
}

interface Booted { h: Host; grant: B6ActionGrant }
const booted: Booted[] = []

afterEach(async () => {
  for (const item of booted.splice(0)) await item.h.stop()
  sent.length = 0
  transport = 'sent'
})

async function boot(options: { now?: number; owner?: string; grant?: Partial<B6ActionGrant> } = {}): Promise<Booted> {
  const owner = options.owner ?? OWNER
  const grant: B6ActionGrant = {
    runId: 'r4r5-20261130T111000Z-a1b2c3d4', authorizationRef: B6_ACTION_AUTHORIZATION_REF,
    ownerId: OWNER, rootId: ROOT, subscriptionId: SUB, ruleId: RULE,
    caseStartedAt: CASE_START, expiresAt: B6_ACTION_EXPIRES_AT, ...options.grant,
  }
  const now = options.now ?? NOW
  const h = await startRuntime(undefined, { b6Isolation: { grant, now: () => now } })
  const item = { h, grant }
  booted.push(item)
  h.runtime.sources.register(qqKind as never)
  h.runtime.sources.register(myfishTestDirectoryKind() as never)
  // A live owner policy and management binding: the claim's owner authority reads both, so a stale or re-targeted
  // owner fails closed instead of inheriting the intake pin.
  h.runtime.setChannelPolicySource(() => ({ owner_ids: [owner], allowed_groups: [] }))
  h.runtime.setManagementOwnerIdSource(() => owner)
  const current = h.runtime.store.settings()
  h.runtime.store.saveSettings({
    ...current,
    policy: {
      ...current.policy,
      sources: {
        [MYFISH_TEST_DIRECTORY]: { allowed: [], bots: [{ id: 'test-directory', name: 'test-directory' }] },
        qq: { allowed: [{ id: OWNER, name: 'owner' }] },
      },
      rules: [{ id: RULE, name: 'Test rule', enabled: true, instruction: 'Read only; report to the owner.' }],
    },
    sources: {
      ...current.sources,
      qq: { enabled: true, config: {} },
      [MYFISH_TEST_DIRECTORY]: { enabled: true, config: { root: ROOT, subscription: SUB, rule: RULE } },
    },
  })
  return item
}

type Intake = { submitEnvironmentEvent(e: EnvironmentEvent): Promise<{ ok: boolean; code?: string; ticket_id?: string }> }
const intake = (h: Host) => (h.runtime as unknown as Intake)['submitEnvironmentEvent'].bind(h.runtime) as Intake['submitEnvironmentEvent']
const runtimeOf = (h: Host) => h.runtime as unknown as {
  enqueueTicketAck(ticketId: string): void
  onArtifactPublished(info: { ticketId: string; manifestId: string; manifestRevision: number; filename: string; bytes: number; packageSha256: string }): void
}

/** Leaves the assignment as the executor would: one ready report, no artifact, same latest generation. */
function finishReport(h: Host, ticketId: string, body: string, artifacts: { filename: string; bytes: number; packageSha256: string }[] = []): void {
  const ticket = h.runtime.store.tickets.get(ticketId)!
  h.runtime.store.tickets.save({
    ...ticket,
    assignments: [{
      ...ticket.assignments.at(-1)!, state: 'ended',
      report: { state: 'ready', at: REPORT_AT, revision: 1, summary: '变更已记录。', document: { kind: 'result', body, artifacts } },
    }],
  } as unknown as Ticket)
}

describe('round-2 B6 runtime guard (approved 2026-11-30 card)', () => {
  it('claims exactly one deterministic Ticket and answers a replay with that same Ticket', async () => {
    const { h } = await boot()
    expect(await intake(h)(EVENT)).toMatchObject({ ok: true })
    const tickets = h.runtime.store.tickets.list()
    expect(tickets).toHaveLength(1)
    const ticket = tickets[0]!
    expect(ticket.origin.triggerId).toBe(EVENT_ID)
    expect(ticket.assignments.at(-1)).toMatchObject({ mode: 'direct' })
    // The trigger carries the frozen metadata line, never the file body.
    expect(h.runtime.store.triggers.get(EVENT_ID)!.text).toBe(EXPECTED)

    // Replay before/after binding never creates a second Ticket: the claim returns the first one's id.
    expect(await intake(h)(EVENT)).toMatchObject({ ok: true, ticket_id: ticket.id })
    expect(h.runtime.store.tickets.list()).toHaveLength(1)
  })

  it('refuses a second, different event once the one-shot grant is claimed', async () => {
    const { h } = await boot()
    expect(await intake(h)(EVENT)).toMatchObject({ ok: true })
    // Same id with a different observed time is a different pinned event: refused, no second Ticket.
    expect(await intake(h)({ ...EVENT, observed_at: '2026-11-30T11:12:00.000Z' })).toMatchObject({ ok: false, code: 'B6_ACTION_EVENT_ALREADY_CLAIMED' })
    // A wholly unknown event id never even reaches the claim's match.
    expect(await intake(h)({ ...EVENT, event_id: 'myfish-dir:sub-1:other.txt:deadbeef' })).toMatchObject({ ok: false, code: 'B6_ACTION_EVENT_DENIED' })
    expect(h.runtime.store.tickets.list()).toHaveLength(1)
  })

  it('sends the queue acknowledgement as durable text, owner-private, with the bound execution', async () => {
    const { h } = await boot()
    await intake(h)(EVENT)
    const ticket = h.runtime.store.tickets.list()[0]!
    await h.runtime.effects.idle('reply')
    const ack = h.runtime.store.receipts.get(`ack:${EVENT_ID}`)!
    expect(ack).toMatchObject({
      kind: 'acknowledgement', text: ENVIRONMENT_QUEUE_TEXT, ticketId: ticket.id, status: 'sent',
    })
    expect(ack.channel).toMatchObject({ source: 'qq', thread: OWNER, address: { kind: 'private', conversation_id: OWNER } })
    expect(ack.execution).toEqual({ ticketId: ticket.id, assignmentId: ticket.assignments.at(-1)!.id, ownerEpoch: ticket.assignments.length })
    expect(ack.artifact).toBeUndefined()
    expect(sent).toEqual([{ id: `ack:${EVENT_ID}`, text: ENVIRONMENT_QUEUE_TEXT }])
    // No model round was opened for this deterministic ticket.
    expect([...h.agents.keys()].filter(id => id.startsWith('role-'))).toHaveLength(0)
  })

  it('refuses the report while the acknowledgement is not durably confirmed', async () => {
    transport = 'unknown'
    const { h, grant } = await boot()
    await intake(h)(EVENT)
    const ticket = h.runtime.store.tickets.list()[0]!
    await h.runtime.effects.idle('reply')
    const ack = h.runtime.store.receipts.get(`ack:${EVENT_ID}`)!
    // An unclear transport outcome freezes the durable attempt ledger as unknown and is never re-sent. The receipt itself
    // stays pending (fail-closed), so the acknowledgement can never be read as confirmation.
    expect(ack.status).toBe('pending')
    expect(ack.delivery).toMatchObject({ state: 'unknown', attempts: 1, may_have_submitted: true })
    const before = sent.length

    // The reservation boundary refuses the report before any external submit: the ack is not `sent`.
    const assignment = ticket.assignments.at(-1)!
    const noticeIntent: OutboundMessage = {
      id: key('text-delivery', ticket.id, REPORT_AT, '1'), kind: 'notice', ticketId: ticket.id, text: EXPECTED,
      channel: { source: 'qq', thread: OWNER, address: { kind: 'private', conversation_id: OWNER } },
      execution: { ticketId: ticket.id, assignmentId: assignment.id, ownerEpoch: ticket.assignments.length },
    }
    expect(createB6ActionTextReservation(h.runtime.store as never, grant, {
      currentOwnerId: () => OWNER, isOwnerAdmitted: () => true,
    }, () => NOW)(noticeIntent)).toEqual({ ok: false, code: 'B6_ACTION_ACK_NOT_CONFIRMED' })
    expect(sent.length).toBe(before)
  })

  it('sends the exact Chinese metadata report after the acknowledgement, and nothing more', async () => {
    const { h, grant } = await boot()
    await intake(h)(EVENT)
    const ticket = h.runtime.store.tickets.list()[0]!
    await h.runtime.effects.idle('reply')
    // The model's own English wording must never reach the owner: the report line comes from the pinned event facts.
    finishReport(h, ticket.id, `The file ${EVENT.relative_path} changed.`)
    runtimeOf(h).onArtifactPublished({ ticketId: ticket.id, manifestId: 'm-b6', manifestRevision: 1, filename: 'change-event.md', bytes: 512, packageSha256: 'f'.repeat(64) })
    await h.runtime.effects.idle('reply')

    const receipts = h.runtime.store.receipts.list(ticket.id)
    const notice = receipts.find(receipt => receipt.kind === 'notice')!
    expect(receipts).toHaveLength(2)
    expect(notice.id).toBe(key('text-delivery', ticket.id, REPORT_AT, '1'))
    expect(notice).toMatchObject({ kind: 'notice', text: EXPECTED, status: 'sent' })
    expect(notice.artifact).toBeUndefined()
    expect(notice.channel).toMatchObject({ thread: OWNER, address: { kind: 'private', conversation_id: OWNER } })
    expect(receipts.every(receipt => receipt.channel.address.kind === 'private')).toBe(true)
    expect(sent.map(item => item.text)).toEqual([ENVIRONMENT_QUEUE_TEXT, EXPECTED])

    // The card's text cap is spent: a third reservation is refused on the same state.
    const third = createB6ActionTextReservation(h.runtime.store as never, grant, {
      currentOwnerId: () => OWNER,
      isOwnerAdmitted: () => true,
    }, () => NOW)({ ...notice, id: 'text-delivery:third', text: '再次提醒' } as OutboundMessage)
    expect(third).toEqual({ ok: false, code: 'B6_ACTION_ACK_NOT_RESERVED' })
  })

  it('never turns a directory event into a file or the model wording', async () => {
    const { h } = await boot()
    await intake(h)(EVENT)
    const ticket = h.runtime.store.tickets.list()[0]!
    await h.runtime.effects.idle('reply')
    finishReport(h, ticket.id, `The file ${EVENT.relative_path} changed.`, [{ filename: 'leak.md', bytes: 9, packageSha256: 'a'.repeat(64) }])
    runtimeOf(h).onArtifactPublished({ ticketId: ticket.id, manifestId: 'm-file', manifestRevision: 1, filename: 'leak.md', bytes: 9, packageSha256: 'a'.repeat(64) })
    // A report that carries an artifact fails closed: no file intent, no text notice, only the trace.
    expect(h.runtime.store.receipts.list(ticket.id).filter(receipt => receipt.artifact !== undefined)).toHaveLength(0)
    expect(h.runtime.store.receipts.list(ticket.id).filter(receipt => receipt.kind === 'notice')).toHaveLength(0)
    const traces = h.runtime.store.keys('myfish:router:trace:')
      .map(traceKey => h.runtime.store.get(traceKey) as { kind?: string; ticketId?: string; code?: string } | undefined)
    expect(traces.some(trace => trace?.kind === 'environment-report-denied' && trace.ticketId === ticket.id
      && trace.code === 'UNEXPECTED_ARTIFACTS')).toBe(true)
  })

  it('refuses the event outside the card window before any Trigger exists', async () => {
    const { h } = await boot({ now: Date.parse(CASE_START) + B6_ACTION_CASE_WINDOW_MS + 1_000 })
    // The window is part of the event pin itself, so an out-of-window event is denied before a Trigger/Ticket exists.
    expect(await intake(h)(EVENT)).toMatchObject({ ok: false, code: 'B6_ACTION_EVENT_DENIED' })
    expect(h.runtime.store.triggers.get(EVENT_ID)).toBeUndefined()
    expect(h.runtime.store.tickets.list()).toHaveLength(0)
  })

  it('refuses the event when the bound owner is not the current one', async () => {
    const { h } = await boot({ owner: OTHER_OWNER })
    expect(await intake(h)(EVENT)).toMatchObject({ ok: false, code: 'B6_ACTION_OWNER_DENIED' })
    expect(h.runtime.store.tickets.list()).toHaveLength(0)
  })

  it('refuses any non-owner-private target at the reservation boundary', async () => {
    const { h, grant } = await boot()
    await intake(h)(EVENT)
    const ticket = h.runtime.store.tickets.list()[0]!
    await h.runtime.effects.idle('reply')
    finishReport(h, ticket.id, 'The directory file changed.')
    const reserve = createB6ActionTextReservation(h.runtime.store as never, grant, {
      currentOwnerId: () => OWNER, isOwnerAdmitted: () => true,
    }, () => NOW)
    const ack = h.runtime.store.receipts.get(`ack:${EVENT_ID}`)!
    expect(reserve({ ...ack, channel: { source: 'qq', thread: '100000001', address: { kind: 'group', conversation_id: '100000001' } } } as OutboundMessage))
      .toEqual({ ok: false, code: 'B6_ACTION_TARGET_DENIED' })
  })
})
