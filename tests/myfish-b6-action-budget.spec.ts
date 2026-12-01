/** Synthetic tests for the B6-only event claim and two owner-private Outbox reservations. No live Source is installed. */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Effects, Outbox, Store } from '../src/index.ts'
import type { OutboundMessage, Ticket, Trigger } from '../src/core/index.ts'
import { key } from '../src/core/ids.ts'
import { ENVIRONMENT_QUEUE_TEXT, environmentReportText } from '../src/app/intent.ts'
import {
  B6_ACTION_AUTHORIZATION_REF,
  B6_ACTION_CASE_WINDOW_MS,
  B6_ACTION_EXPIRES_AT,
  B6_ACTION_FIXTURE,
  bindB6ActionTicket,
  claimB6ActionEvent,
  createB6ActionTextReservation,
  type B6ActionGrant,
  type B6ActionOwnerAuthority,
} from '../src/app/myfish-b6-action-budget.ts'
import { MYFISH_TEST_DIRECTORY, type EnvironmentEvent } from '../src/sources/myfish-test-directory.ts'
import type { Commands } from '../src/infra/commands.ts'

const OWNER = '10001'
const GROUP = '20001'
const ROOT = '/synthetic/b6-root'
const SUBSCRIPTION = 'synthetic-b6-sub'
const RULE = 'synthetic-b6-rule'
const TICKET = 'a'.repeat(32)
const ASSIGNMENT = 'b'.repeat(32)
const CASE_START = '2026-11-30T11:10:00.000Z'
const EVENT_AT = '2026-11-30T11:11:00.000Z'
const REPORT_AT = '2026-11-30T11:12:00.000Z'
const NOW = Date.parse('2026-11-30T11:15:00.000Z')
const PRIVATE = { source: 'qq', thread: OWNER, address: { kind: 'private', conversation_id: OWNER } } as const
const GROUP_CHANNEL = { source: 'qq', thread: GROUP, address: { kind: 'group', conversation_id: GROUP } } as const
const dirs: string[] = []
const stores: Store[] = []
afterEach(() => {
  for (const store of stores.splice(0)) store.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const grantOf = (overrides: Partial<B6ActionGrant> = {}): B6ActionGrant => ({
  runId: 'r4r5-20261130T111000Z-a1b2c3d4', authorizationRef: B6_ACTION_AUTHORIZATION_REF,
  ownerId: OWNER, rootId: ROOT, subscriptionId: SUBSCRIPTION, ruleId: RULE,
  caseStartedAt: CASE_START, expiresAt: B6_ACTION_EXPIRES_AT, ...overrides,
})

const authorityOf = (read: { owner?: string; admitted?: boolean } = {}): B6ActionOwnerAuthority => ({
  currentOwnerId: () => read.owner ?? OWNER,
  isOwnerAdmitted: ownerId => ownerId === OWNER && read.admitted !== false,
})

function eventOf(overrides: Partial<EnvironmentEvent> = {}): EnvironmentEvent {
  return {
    event_id: `myfish-dir:${SUBSCRIPTION}:${B6_ACTION_FIXTURE.relativePath}:${B6_ACTION_FIXTURE.sha256}`,
    source_id: `${MYFISH_TEST_DIRECTORY}:${ROOT}`, root_id: ROOT,
    subscription_id: SUBSCRIPTION, rule_id: RULE,
    relative_path: B6_ACTION_FIXTURE.relativePath, sha256: B6_ACTION_FIXTURE.sha256,
    bytes: B6_ACTION_FIXTURE.bytes, observed_at: EVENT_AT,
    ...overrides,
  }
}

function triggerOf(event: EnvironmentEvent): Trigger {
  const text = environmentReportText({ relative_path: event.relative_path, bytes: event.bytes,
    sha256: event.sha256, observed_at: event.observed_at })!
  return {
    id: event.event_id, source: MYFISH_TEST_DIRECTORY,
    threads: [{ source: MYFISH_TEST_DIRECTORY, id: event.root_id }],
    actor: { source: MYFISH_TEST_DIRECTORY, id: 'test-directory' }, human: false, addressed: 'direct',
    at: event.observed_at, text, channel: PRIVATE,
    meta: { relative_path: event.relative_path, bytes: event.bytes, sha256: event.sha256,
      root_id: event.root_id, subscription_id: event.subscription_id, rule_id: event.rule_id },
  }
}

function ticketOf(event: EnvironmentEvent): Ticket {
  return {
    id: TICKET, title: 'B6 synthetic directory task', decisionId: 'decision-b6',
    mandate: { strength: 'inferred', policyVersion: 'synthetic',
      basis: { source: MYFISH_TEST_DIRECTORY, scope: `myfish-test-directory:${RULE}` },
      actor: { source: MYFISH_TEST_DIRECTORY, id: 'test-directory' }, scope: `myfish-test-directory:${RULE}` },
    channels: [PRIVATE], assignments: [{ id: ASSIGNMENT, state: 'pending', mode: 'direct', createdAt: EVENT_AT }],
    inputs: [], undelivered: [], createdAt: EVENT_AT, updatedAt: EVENT_AT,
    origin: { triggerId: event.event_id, triggerIds: [event.event_id] },
  } as unknown as Ticket
}

function rig(options: { grant?: B6ActionGrant; event?: EnvironmentEvent; authority?: B6ActionOwnerAuthority } = {}) {
  const grant = options.grant ?? grantOf()
  const event = options.event ?? eventOf()
  const dir = mkdtempSync(join(tmpdir(), 'b6-action-budget-'))
  dirs.push(dir)
  const store = new Store(join(dir, 'state.sqlite'), () => {})
  stores.push(store)
  const authority = options.authority ?? authorityOf()
  const claim = claimB6ActionEvent(store, grant, event, authority, () => NOW)
  if (claim.ok && claim.created) {
    store.triggers.save(triggerOf(event))
    store.tickets.save(ticketOf(event))
  }
  const bound = claim.ok ? bindB6ActionTicket(store, grant, event.event_id, TICKET, authority, () => NOW)
    : { ok: false as const, code: claim.code }
  const reserve = createB6ActionTextReservation(store, grant, authority, () => NOW)
  return { store, grant, event, authority, claim, bound, reserve }
}

function ackOf(event: EnvironmentEvent, overrides: Partial<OutboundMessage> = {}): OutboundMessage {
  return {
    id: `ack:${event.event_id}`, kind: 'acknowledgement', text: ENVIRONMENT_QUEUE_TEXT,
    ticketId: TICKET, channel: PRIVATE,
    execution: { ticketId: TICKET, assignmentId: ASSIGNMENT, ownerEpoch: 1 },
    ...overrides,
  }
}

function readyTicket(store: Store): { id: string; text: string } {
  const ticket = store.tickets.get(TICKET)!
  const report = { state: 'ready' as const, summary: 'Synthetic metadata report', at: REPORT_AT, revision: 1,
    document: { kind: 'result' as const, body: 'synthetic report body is not the delivered message', artifacts: [] } }
  store.tickets.save({ ...ticket, assignments: [{ ...ticket.assignments[0]!, state: 'ended', endedAt: REPORT_AT, report }] })
  const text = environmentReportText({ relative_path: B6_ACTION_FIXTURE.relativePath,
    bytes: B6_ACTION_FIXTURE.bytes, sha256: B6_ACTION_FIXTURE.sha256, observed_at: EVENT_AT })!
  return { id: key('text-delivery', TICKET, REPORT_AT, '1'), text }
}

function noticeOf(id: string, text: string, overrides: Partial<OutboundMessage> = {}): OutboundMessage {
  return {
    id, kind: 'notice', text, ticketId: TICKET, channel: PRIVATE,
    execution: { ticketId: TICKET, assignmentId: ASSIGNMENT, ownerEpoch: 1 }, ...overrides,
  }
}

describe('B6 action text budget: prepare-only exact event binding', () => {
  it('is off without an explicit grant and does not claim an event', () => {
    const storeDir = mkdtempSync(join(tmpdir(), 'b6-action-off-'))
    dirs.push(storeDir)
    const store = new Store(join(storeDir, 'state.sqlite'), () => {})
    stores.push(store)
    expect(claimB6ActionEvent(store, undefined, eventOf(), authorityOf(), () => NOW))
      .toEqual({ ok: false, code: 'B6_ACTION_GRANT_REQUIRED' })
    expect(createB6ActionTextReservation(store, undefined, authorityOf(), () => NOW)(ackOf(eventOf())))
      .toEqual({ ok: false, code: 'B6_ACTION_GRANT_REQUIRED' })
    expect(claimB6ActionEvent(store, grantOf(), eventOf(), authorityOf(), () => NOW)).toMatchObject({ ok: true, created: true })
  })

  it('claims only the approved filename, bytes, hash, source, subscription, rule and watcher event id', () => {
    const invalidEvents = [
      eventOf({ relative_path: 'other.txt' }),
      eventOf({ bytes: B6_ACTION_FIXTURE.bytes + 1 }),
      eventOf({ sha256: 'd'.repeat(64) }),
      eventOf({ source_id: `${MYFISH_TEST_DIRECTORY}:/elsewhere` }),
      eventOf({ root_id: '/elsewhere' }),
      eventOf({ subscription_id: 'other-sub' }),
      eventOf({ rule_id: 'other-rule' }),
      eventOf({ event_id: 'forged-event-id' }),
    ]
    for (const event of invalidEvents) {
      const { store, claim } = rig({ event })
      expect(claim).toEqual({ ok: false, code: 'B6_ACTION_EVENT_DENIED' })
      expect(claimB6ActionEvent(store, grantOf(), eventOf(), authorityOf(), () => NOW))
        .toMatchObject({ ok: true, created: true })
    }
  })

  it('fails closed on missing or changed owner admission before claim and ticket binding', () => {
    const dir = mkdtempSync(join(tmpdir(), 'b6-action-owner-'))
    dirs.push(dir)
    const store = new Store(join(dir, 'state.sqlite'), () => {})
    stores.push(store)
    const denied = authorityOf({ admitted: false })
    expect(claimB6ActionEvent(store, grantOf(), eventOf(), denied, () => NOW))
      .toEqual({ ok: false, code: 'B6_ACTION_OWNER_DENIED' })
    expect(claimB6ActionEvent(store, grantOf(), eventOf(), authorityOf(), () => NOW))
      .toEqual({ ok: true, created: true })

    const normal = rig()
    const revoke = authorityOf({ admitted: false })
    expect(bindB6ActionTicket(normal.store, normal.grant, normal.event.event_id, TICKET, revoke, () => NOW))
      .toEqual({ ok: false, code: 'B6_ACTION_OWNER_DENIED' })
    expect(createB6ActionTextReservation(normal.store, normal.grant, revoke, () => NOW)(ackOf(normal.event)))
      .toEqual({ ok: false, code: 'B6_ACTION_OWNER_DENIED' })
  })

  it('returns a duplicate event idempotently after binding and never binds a second ticket', () => {
    const { store, grant, event, authority } = rig()
    expect(claimB6ActionEvent(store, grant, event, authority, () => NOW))
      .toEqual({ ok: true, created: false, ticketId: TICKET })
    expect(bindB6ActionTicket(store, grant, event.event_id, TICKET, authority, () => NOW)).toEqual({ ok: true })
    expect(bindB6ActionTicket(store, grant, event.event_id, 'c'.repeat(32), authority, () => NOW))
      .toEqual({ ok: false, code: 'B6_ACTION_TICKET_CONFLICT' })
  })

  it('will not turn a duplicate in-progress claim into a second ticket', () => {
    const grant = grantOf()
    const event = eventOf()
    const dir = mkdtempSync(join(tmpdir(), 'b6-action-in-progress-'))
    dirs.push(dir)
    const store = new Store(join(dir, 'state.sqlite'), () => {})
    stores.push(store)
    expect(claimB6ActionEvent(store, grant, event, authorityOf(), () => NOW)).toEqual({ ok: true, created: true })
    expect(claimB6ActionEvent(store, grant, event, authorityOf(), () => NOW))
      .toEqual({ ok: false, code: 'B6_ACTION_EVENT_IN_PROGRESS' })
  })

  it('allows only ack then the exact metadata-only notice for the same ticket and assignment', () => {
    const { store, grant, event, authority, reserve, bound } = rig()
    expect(bound).toEqual({ ok: true })
    const notice = readyTicket(store)
    expect(reserve(noticeOf(notice.id, notice.text)))
      .toEqual({ ok: false, code: 'B6_ACTION_ACK_NOT_RESERVED' })
    const ack = ackOf(event)
    expect(reserve(ack)).toEqual({ ok: true })
    expect(reserve(ack)).toEqual({ ok: false, code: 'B6_ACTION_ACK_NOT_ALLOWED' })
    expect(store.receipts.add(ack)).toBe(true)
    store.receipts.settle(ack, 'sent')
    expect(store.receipts.get(ack.id)?.status).toBe('sent')
    expect(reserve(noticeOf('forged-notice', notice.text)))
      .toEqual({ ok: false, code: 'B6_ACTION_REPORT_BINDING_MISMATCH' })
    expect(reserve(noticeOf(notice.id, `${notice.text} fixture body`)))
      .toEqual({ ok: false, code: 'B6_ACTION_REPORT_BINDING_MISMATCH' })
    expect(reserve(noticeOf(notice.id, notice.text))).toEqual({ ok: true })
    expect(reserve(noticeOf(notice.id, notice.text)))
      .toEqual({ ok: false, code: 'B6_ACTION_ACK_NOT_RESERVED' })
    expect(createB6ActionTextReservation(store, grant, authority, () => NOW)({
      ...noticeOf('third-text', notice.text), kind: 'reply',
    })).toEqual({ ok: false, code: 'B6_ACTION_TEXT_KIND_DENIED' })
  })

  it('refuses wrong target, group, file and mismatched Ticket/Execution references', () => {
    const { event, reserve } = rig()
    const wrongOwner = { source: 'qq', thread: '19999', address: { kind: 'private', conversation_id: '19999' } } as const
    const artifact = { manifestId: 'm', manifestRevision: 1, packageArtifactId: 'p', bytes: 1,
      packageSha256: 'e'.repeat(64), filename: 'x.md', deliveryKey: 'f'.repeat(32), noticeKind: 'terminal' as const }
    expect(reserve(ackOf(event, { channel: GROUP_CHANNEL })))
      .toEqual({ ok: false, code: 'B6_ACTION_TARGET_DENIED' })
    expect(reserve(ackOf(event, { channel: wrongOwner })))
      .toEqual({ ok: false, code: 'B6_ACTION_TARGET_DENIED' })
    expect(reserve(ackOf(event, { artifact })))
      .toEqual({ ok: false, code: 'B6_ACTION_TARGET_DENIED' })
    expect(reserve(ackOf(event, { ticketId: 'c'.repeat(32) })))
      .toEqual({ ok: false, code: 'B6_ACTION_TICKET_MISMATCH' })
    expect(reserve(ackOf(event, { execution: { ticketId: TICKET, assignmentId: 'c'.repeat(32), ownerEpoch: 1 } })))
      .toEqual({ ok: false, code: 'B6_ACTION_EXECUTION_MISMATCH' })
  })

  it('refuses the report while the authoritative ack receipt is pending or failed', () => {
    const pending = rig()
    const pendingAck = ackOf(pending.event)
    expect(pending.reserve(pendingAck)).toEqual({ ok: true })
    expect(pending.store.receipts.add(pendingAck)).toBe(true)
    const pendingNotice = readyTicket(pending.store)
    expect(pending.reserve(noticeOf(pendingNotice.id, pendingNotice.text)))
      .toEqual({ ok: false, code: 'B6_ACTION_ACK_NOT_CONFIRMED' })

    const failed = rig()
    const failedAck = ackOf(failed.event)
    expect(failed.reserve(failedAck)).toEqual({ ok: true })
    expect(failed.store.receipts.add(failedAck)).toBe(true)
    failed.store.receipts.settle(failedAck, 'channelIgnored')
    expect(failed.store.receipts.get(failedAck.id)?.status).toBe('dropped')
    const failedNotice = readyTicket(failed.store)
    expect(failed.reserve(noticeOf(failedNotice.id, failedNotice.text)))
      .toEqual({ ok: false, code: 'B6_ACTION_ACK_NOT_CONFIRMED' })
  })

  it('requires the authoritative sent ACK receipt to retain the same ticket, target, text and execution', () => {
    const variants: Partial<OutboundMessage>[] = [
      { ticketId: 'c'.repeat(32) },
      { channel: GROUP_CHANNEL },
      { text: 'not the B6 queue acknowledgement' },
      { execution: { ticketId: TICKET, assignmentId: 'c'.repeat(32), ownerEpoch: 1 } },
    ]
    for (const variant of variants) {
      const { store, event, reserve } = rig()
      const ack = ackOf(event)
      expect(reserve(ack)).toEqual({ ok: true })
      const altered = ackOf(event, variant)
      expect(store.receipts.add(altered)).toBe(true)
      store.receipts.settle(altered, 'sent')
      const notice = readyTicket(store)
      expect(reserve(noticeOf(notice.id, notice.text)))
        .toEqual({ ok: false, code: 'B6_ACTION_ACK_NOT_CONFIRMED' })
    }
  })

  it('rechecks durable owner admission before the terminal notice after the ack was reserved', () => {
    const { store, grant, event, reserve } = rig()
    expect(reserve(ackOf(event))).toEqual({ ok: true })
    const notice = readyTicket(store)
    const revoked = createB6ActionTextReservation(store, grant, authorityOf({ admitted: false }), () => NOW)
    expect(revoked(noticeOf(notice.id, notice.text)))
      .toEqual({ ok: false, code: 'B6_ACTION_OWNER_DENIED' })
  })

  it('refuses an Outbox text before the fake transport can submit it', async () => {
    const { store, event, reserve } = rig()
    let fakeSubmits = 0
    const effects = new Effects(store, { claim: () => ({ set() {}, release() {}, get: () => ({ state: 'ready' as const, detail: '' }) }) }, () => NOW)
    const sources = {
      instance: () => ({ id: 'qq', kind: 'qq', enabled: true, config: {} }),
      channelAllowed: () => true,
      durable: () => true,
      artifactCapability: () => undefined,
      send: async () => { fakeSubmits += 1; return { status: 'sent' as const } },
    }
    const outbox = new Outbox({ store, effects, sources: sources as never, commands: {} as Commands,
      paused: () => false, validateDialogueDelivery: () => true, reserveTextAttempt: reserve })
    effects.start()
    outbox.send(ackOf(event, { channel: GROUP_CHANNEL }))
    await outbox.sent()
    expect(fakeSubmits).toBe(0)
    expect(store.deliveries.get(`ack:${event.event_id}`)).toMatchObject({ state: 'failed', may_have_submitted: false })
    expect(store.deliveries.get(`ack:${event.event_id}`)?.attempts_detail?.at(-1)).toMatchObject({
      outcome: 'not_submitted', reason_code: 'B6_ACTION_TARGET_DENIED',
    })
  })

  it('does not reopen a reserved text intent after an unknown fake transport result', async () => {
    const { store, event, reserve } = rig()
    let fakeSubmits = 0
    const effects = new Effects(store, { claim: () => ({ set() {}, release() {}, get: () => ({ state: 'ready' as const, detail: '' }) }) }, () => NOW)
    const sources = {
      instance: () => ({ id: 'qq', kind: 'qq', enabled: true, config: {} }),
      channelAllowed: () => true,
      durable: () => true,
      artifactCapability: () => undefined,
      send: async () => { fakeSubmits += 1; return { status: 'unknown' as const } },
    }
    const outbox = new Outbox({ store, effects, sources: sources as never, commands: {} as Commands,
      paused: () => false, validateDialogueDelivery: () => true, reserveTextAttempt: reserve })
    effects.start()
    const ack = ackOf(event)
    outbox.send(ack)
    await outbox.sent()
    expect(fakeSubmits).toBe(1)
    expect(store.deliveries.get(ack.id)).toMatchObject({ state: 'unknown', may_have_submitted: true })
    expect(store.receipts.get(ack.id)?.status).toBe('pending')
    expect(reserve(ack)).toEqual({ ok: false, code: 'B6_ACTION_ACK_NOT_ALLOWED' })
    const notice = readyTicket(store)
    expect(reserve(noticeOf(notice.id, notice.text)))
      .toEqual({ ok: false, code: 'B6_ACTION_ACK_NOT_CONFIRMED' })
  })

  it('rejects pre-start and expired event/text attempts without reopening a consumed intent', () => {
    const grant = grantOf({ caseStartedAt: '2026-11-30T11:30:00.000Z' })
    const timeDir = mkdtempSync(join(tmpdir(), 'b6-action-time-'))
    dirs.push(timeDir)
    const timeStore = new Store(join(timeDir, 'state.sqlite'), () => {})
    stores.push(timeStore)
    expect(claimB6ActionEvent(timeStore, grant, eventOf(), authorityOf(), () => NOW))
      .toEqual({ ok: false, code: 'B6_ACTION_EVENT_DENIED' })
    for (const unapproved of [grantOf({ caseStartedAt: '2026-11-30T11:02:19.999Z' }),
      grantOf({ authorizationRef: 'old-round2-grant' })]) {
      expect(claimB6ActionEvent(timeStore, unapproved, eventOf(), authorityOf(), () => NOW))
        .toEqual({ ok: false, code: 'B6_ACTION_GRANT_INVALID' })
    }

    const rigged = rig()
    expect(rigged.reserve(ackOf(rigged.event))).toEqual({ ok: true })
    const expired = createB6ActionTextReservation(rigged.store, rigged.grant, rigged.authority,
      () => Date.parse(CASE_START) + B6_ACTION_CASE_WINDOW_MS)
    expect(expired(ackOf(rigged.event))).toEqual({ ok: false, code: 'B6_ACTION_WINDOW_CLOSED' })
    // The earlier reservation is durable: a failed/unknown send cannot reset it or authorize another ack.
    expect(rigged.reserve(ackOf(rigged.event))).toEqual({ ok: false, code: 'B6_ACTION_ACK_NOT_ALLOWED' })
  })
})
