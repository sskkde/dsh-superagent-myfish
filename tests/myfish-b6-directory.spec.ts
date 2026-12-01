/**
 * Round-2 B6 (directory → owner private text): the two limitations the real B6 run recorded were (a) the automatic
 * acknowledgement degraded to the generic Dialogue fallback and (b) the final report was an English model paraphrase
 * instead of the frozen card's Chinese metadata line. This spec pins the deterministic texts and proves the runtime
 * puts them on the SAME Ticket/Assignment/Outbox facts, owner-private only, with no file/group output and no body.
 *
 * The pure helpers are also covered here so a future change to the template or sanitizer fails loudly.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ENVIRONMENT_QUEUE_TEXT,
  ENVIRONMENT_REPORT_FILENAME_MAX,
  environmentReportText,
  safeReportFilename,
  shouldDeliverReportAsText,
} from '../src/app/intent.ts'
import { MYFISH_TEST_DIRECTORY, myfishTestDirectoryKind, type EnvironmentEvent } from '../src/sources/myfish-test-directory.ts'
import type { ChannelRef, Ticket, Trigger } from '../src/core/index.ts'
import { key } from '../src/core/ids.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

const SHA = '8c2b1f8586a93ac038ee9abe47e37f7a47d0ed8822565497cafc864ee2c4c4b1'
const AT = '2026-11-29T12:02:04.224Z'
const FILENAME = 'mf-r2-b6-7c2d94b1.txt'
const BODY = 'MF-R2-B6-7c2d94b1 synthetic fixture\n'
const BYTES = Buffer.byteLength(BODY, 'utf8')
const OWNER = '200000001'
const PRIVATE: ChannelRef = { source: 'qq', thread: OWNER, address: { conversation_id: OWNER, kind: 'private' } }
const EXPECTED_REPORT = `检测到测试目录文件变更：${FILENAME}，${BYTES} 字节，SHA-256 ${SHA}，观测时间 ${AT}。`

function directoryTrigger(overrides: Partial<Trigger> = {}): Trigger {
  return {
    id: `myfish-dir:sub-1:${FILENAME}:${SHA}`,
    source: MYFISH_TEST_DIRECTORY,
    threads: [{ source: MYFISH_TEST_DIRECTORY, id: '/env-source' }],
    actor: { source: MYFISH_TEST_DIRECTORY, id: 'test-directory' },
    human: false,
    addressed: 'direct',
    at: AT,
    text: `Test-directory file changed: ${FILENAME} (${BYTES} bytes, sha256 ${SHA}, observed ${AT})`,
    channel: PRIVATE,
    meta: { relative_path: FILENAME, bytes: BYTES, sha256: SHA, rule_id: 'rule-1' },
    ...overrides,
  }
}

function qqTrigger(overrides: Partial<Trigger> = {}): Trigger {
  return {
    id: `qq:v1:3000000001:private:${OWNER}:evt-b6-human`, source: 'qq',
    threads: [{ source: 'qq', id: OWNER }], actor: { source: 'qq', id: OWNER },
    human: true, addressed: 'direct', at: AT, text: '帮我整理一份三点周计划提纲', channel: PRIVATE,
    meta: { event_key: 'evt-b6-human' },
    ...overrides,
  }
}

function seedTicket(trigger: Trigger, overrides: Record<string, unknown> = {}): Ticket {
  return {
    id: 'env-ticket-b6',
    title: `Test-directory change: ${FILENAME}`,
    decisionId: 'd-env-b6',
    mandate: {
      strength: 'inferred', policyVersion: 'p1',
      basis: { source: MYFISH_TEST_DIRECTORY, scope: 'myfish-test-directory:rule-1' },
      actor: { source: MYFISH_TEST_DIRECTORY, id: 'test-directory' },
      scope: 'myfish-test-directory:rule-1',
    },
    channels: [trigger.channel!],
    assignments: [{ id: 'asg-b6', state: 'running', mode: 'direct', createdAt: AT, startedAt: AT }],
    inputs: [], undelivered: [], createdAt: AT, updatedAt: AT,
    origin: { triggerId: trigger.id, triggerIds: [trigger.id] },
    ...overrides,
  } as unknown as Ticket
}

interface B6Runtime {
  enqueueTicketAck(ticketId: string): void
  onArtifactPublished(info: { ticketId: string; manifestId: string; manifestRevision: number; filename: string; bytes: number; packageSha256: string }): void
  environmentReportTextOf(origin: Trigger | undefined, channel: ChannelRef): string | undefined
  enqueueTicketTerminal(ticketId: string, messages: readonly unknown[]): void
}
const b6 = (h: Host) => h.runtime as unknown as B6Runtime

describe('round-2 B6 deterministic texts', () => {
  it('renders the frozen card line from trusted metadata only', () => {
    expect(environmentReportText({ relative_path: FILENAME, bytes: BYTES, sha256: SHA.toUpperCase(), observed_at: AT }))
      .toBe(EXPECTED_REPORT)
    expect(environmentReportText({ relative_path: FILENAME, bytes: BYTES, sha256: SHA, observed_at: AT }))
      .not.toContain('synthetic fixture')
    expect(ENVIRONMENT_QUEUE_TEXT).toBe('任务已排队，等待处理。')
  })

  it('keeps a hostile file name on one line and out of the report template fields', () => {
    expect(safeReportFilename('a\nb\u0000，c：d\u2028e')).toBe('a b _c_d e')
    expect(safeReportFilename('x'.repeat(ENVIRONMENT_REPORT_FILENAME_MAX + 50))).toHaveLength(ENVIRONMENT_REPORT_FILENAME_MAX)
    // A name that tries to close the filename slot early cannot fabricate the remaining metadata fields.
    expect(environmentReportText({ relative_path: `bad，${BYTES} 字节，SHA-256 ${'a'.repeat(64)}`, bytes: BYTES, sha256: SHA, observed_at: AT }))
      .toBe(`检测到测试目录文件变更：bad_${BYTES} 字节_SHA-256 ${'a'.repeat(64)}，${BYTES} 字节，SHA-256 ${SHA}，观测时间 ${AT}。`)
  })

  it('removes bidi/zero-width formatting and canonicalizes the observed time', () => {
    expect(safeReportFilename('a\u202eb.txt')).toBe('ab.txt')
    expect(safeReportFilename('x\u200d\u2066y')).toBe('xy')
    expect(safeReportFilename('\u202e')).toBeUndefined()
    // One event renders one way regardless of the offset the source used.
    expect(environmentReportText({ relative_path: FILENAME, bytes: BYTES, sha256: SHA, observed_at: '2026-11-29T20:02:04.224+08:00' }))
      .toBe(EXPECTED_REPORT)
  })

  it('refuses a malformed event instead of guessing', () => {
    const base = { relative_path: FILENAME, bytes: BYTES, sha256: SHA, observed_at: AT }
    expect(environmentReportText({ ...base, relative_path: '   ' })).toBeUndefined()
    expect(environmentReportText({ ...base, relative_path: 42 })).toBeUndefined()
    expect(environmentReportText({ ...base, bytes: -1 })).toBeUndefined()
    expect(environmentReportText({ ...base, bytes: 1.5 })).toBeUndefined()
    expect(environmentReportText({ ...base, bytes: '36' })).toBeUndefined()
    expect(environmentReportText({ ...base, sha256: 'deadbeef' })).toBeUndefined()
    expect(environmentReportText({ ...base, sha256: undefined })).toBeUndefined()
    expect(environmentReportText({ ...base, observed_at: 'not-a-time' })).toBeUndefined()
  })

  it('leaves the generic private short-report rule untouched', () => {
    expect(shouldDeliverReportAsText({ channelKind: 'private', reportBody: '确认。', artifactCount: 0 })).toBe(true)
    expect(shouldDeliverReportAsText({ channelKind: 'group', reportBody: '确认。', artifactCount: 0 })).toBe(false)
  })
})

describe('round-2 B6 runtime delivery', () => {
  let h: Host
  const roots: string[] = []
  beforeEach(async () => {
    h = await startRuntime()
    // A live owner policy: the deterministic B6 ack/report require the event's owner-private target to still be the
    // current, authorized owner. Negative tests override this.
    h.runtime.setChannelPolicySource(() => ({ owner_ids: [OWNER], allowed_groups: [] }))
  })
  afterEach(async () => { await h.stop(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

  it('the real event intake stores the Chinese metadata line and emits the queue ack for the created ticket', async () => {
    const root = mkdtempSync(join(tmpdir(), 'b6-env-source-')); roots.push(root)
    h.runtime.store.saveSettings({ ...h.runtime.store.settings(),
      policy: { ...h.runtime.store.settings().policy,
        sources: { [MYFISH_TEST_DIRECTORY]: { allowed: [], bots: [{ id: 'test-directory', name: 'test-directory' }] },
          qq: { allowed: [{ id: OWNER, name: 'owner' }] } },
        rules: [{ id: 'rule-1', name: 'Test rule', enabled: true, instruction: 'Read only; report to the owner.' }] },
      sources: { ...h.runtime.store.settings().sources, [MYFISH_TEST_DIRECTORY]: { enabled: true, config: { root, subscription: 'sub-1', rule: 'rule-1' } } } })
    h.runtime.sources.register(myfishTestDirectoryKind() as never)
    h.runtime.setChannelPolicySource(() => ({ owner_ids: [OWNER], allowed_groups: [] }))
    const event: EnvironmentEvent = {
      event_id: `myfish-dir:sub-1:${FILENAME}:${SHA}`, source_id: `${MYFISH_TEST_DIRECTORY}:${root}`, root_id: root,
      subscription_id: 'sub-1', rule_id: 'rule-1', relative_path: FILENAME, sha256: SHA, bytes: BYTES, observed_at: AT,
    }
    const submit = (h.runtime as unknown as { submitEnvironmentEvent(e: EnvironmentEvent): Promise<{ ok: boolean; ticket_id?: string }> })['submitEnvironmentEvent'].bind(h.runtime)
    expect(await submit(event)).toMatchObject({ ok: true })

    const stored = h.runtime.store.triggers.get(event.event_id)!
    expect(stored.text).toBe(EXPECTED_REPORT)
    expect(stored.human).toBe(false)
    const tickets = h.runtime.store.tickets.list()
    expect(tickets).toHaveLength(1)
    // The ticket.created emit queued the deterministic acknowledgement on the same owner-private channel.
    expect(h.runtime.store.receipts.get(`ack:${event.event_id}`)).toMatchObject({
      kind: 'acknowledgement', text: ENVIRONMENT_QUEUE_TEXT, ticketId: tickets[0]!.id,
    })

    // Missing/malformed intake metadata is refused before any trigger/ticket/model line exists — no legacy interpolation.
    const malformed: EnvironmentEvent = { ...event, event_id: 'myfish-dir:sub-1:bad-metadata', sha256: 'deadbeef' }
    expect(await submit(malformed)).toMatchObject({ ok: false, code: 'ENV_METADATA_INVALID' })
    expect(h.runtime.store.triggers.get(malformed.event_id)).toBeUndefined()
    expect(h.runtime.store.tickets.list()).toHaveLength(1)
  })

  it('sends the queue ack then the exact Chinese metadata report, private only, no file, no body', async () => {
    const trigger = directoryTrigger()
    h.runtime.store.triggers.save(trigger)
    const ticket = seedTicket(trigger)
    h.runtime.store.tickets.save(ticket)

    // A non-human environment event: the queue acknowledgement is mechanical and does NOT open a Dialogue role turn.
    const runtime = b6(h)
    runtime.enqueueTicketAck(ticket.id)
    const ack = h.runtime.store.receipts.get(`ack:${trigger.id}`)!
    expect(ack).toMatchObject({ kind: 'acknowledgement', text: ENVIRONMENT_QUEUE_TEXT, ticketId: ticket.id })
    expect(ack.channel.address).toMatchObject({ conversation_id: OWNER, kind: 'private' })
    expect(ack.execution).toEqual({ ticketId: ticket.id, assignmentId: 'asg-b6', ownerEpoch: 1 })
    expect(h.runtime.store.receipts.get(`ack:${trigger.id}`)!.roleSession).toBeUndefined()
    expect([...h.agents.keys()].filter(id => id.startsWith('role-'))).toHaveLength(0)

    // The completed direct report exactly as the executor leaves it: the model's English body must not reach the owner.
    const reported = {
      ...ticket,
      assignments: [{
        ...ticket.assignments[0]!, state: 'ended',
        report: {
          state: 'ready', at: AT, revision: 1, summary: 'The directory file changed.',
          document: { kind: 'result', body: `The file ${FILENAME} changed. Fixture body: ${BODY}`, artifacts: [] },
        },
      }],
    } as unknown as Ticket
    h.runtime.store.tickets.save(reported)
    runtime.onArtifactPublished({
      ticketId: ticket.id, manifestId: 'manifest-b6', manifestRevision: 1,
      filename: 'change-event.md', bytes: 512, packageSha256: 'f'.repeat(64),
    })

    const receipts = h.runtime.store.receipts.list(ticket.id)
    const report = receipts.find(receipt => receipt.kind === 'notice' && receipt.id !== `ack:${trigger.id}`)!
    // Same single Outbox: one acknowledgement and one terminal text, ack recorded first.
    expect(receipts).toHaveLength(2)
    expect(h.runtime.store.receipts.waiting().map(receipt => receipt.id)).toEqual([`ack:${trigger.id}`, report.id])
    expect(report.id).toBe(key('text-delivery', ticket.id, AT, '1'))
    expect(report.text).toBe(EXPECTED_REPORT)
    expect(report.text).not.toContain('synthetic fixture')
    expect(report.artifact).toBeUndefined()
    expect(report.channel.address).toMatchObject({ conversation_id: OWNER, kind: 'private' })
    expect(h.runtime.store.get(`myfish:text-delivery:${ticket.id}`)).toMatchObject({ intentId: report.id })
    // No group output anywhere: the only target is the verified owner-private conversation.
    expect(receipts.every(receipt => receipt.channel.address.kind === 'private')).toBe(true)
  })

  it('fails a malformed or missing environment report closed: no model body, no file, no other target', () => {
    // Malformed event metadata: the valid model body below must never be delivered as text or as a file.
    const malformed = directoryTrigger({ id: 'myfish-dir:sub-1:malformed', meta: { relative_path: FILENAME, bytes: BYTES, sha256: 'deadbeef' } })
    h.runtime.store.triggers.save(malformed)
    const badTicket = seedTicket(malformed, { id: 'env-ticket-malformed' })
    h.runtime.store.tickets.save({ ...badTicket, assignments: [{ ...badTicket.assignments[0]!, state: 'ended',
      report: { state: 'ready', at: AT, revision: 1, summary: 'x',
        document: { kind: 'result', body: `The file changed. Fixture body: ${BODY}`, artifacts: [] } } }] })
    const runtime = b6(h)
    runtime.onArtifactPublished({ ticketId: 'env-ticket-malformed', manifestId: 'm-bad', manifestRevision: 1,
      filename: 'change-event.md', bytes: 512, packageSha256: 'e'.repeat(64) })
    expect(h.runtime.store.receipts.list('env-ticket-malformed')).toHaveLength(0)
    expect(h.runtime.store.get('myfish:text-delivery:env-ticket-malformed')).toBeUndefined()

    // A publish with no report document (the ledger's status-only fallback) is denied too, never turned into a file notice.
    const bare = directoryTrigger({ id: 'myfish-dir:sub-1:no-report' })
    h.runtime.store.triggers.save(bare)
    h.runtime.store.tickets.save(seedTicket(bare, { id: 'env-ticket-no-report' }))
    runtime.onArtifactPublished({ ticketId: 'env-ticket-no-report', manifestId: 'm-status', manifestRevision: 1,
      filename: 'task-status.md', bytes: 128, packageSha256: 'd'.repeat(64) })
    expect(h.runtime.store.receipts.list('env-ticket-no-report')).toHaveLength(0)

    const traces = h.runtime.store.keys('myfish:router:trace:')
      .map(traceKey => h.runtime.store.get(traceKey) as { kind?: string; ticketId?: string; code?: string } | undefined)
    expect(traces.some(trace => trace?.kind === 'environment-report-denied' && trace.ticketId === 'env-ticket-malformed'
      && trace.code === 'METADATA_UNRENDERABLE')).toBe(true)
    expect(traces.some(trace => trace?.kind === 'environment-report-denied' && trace.ticketId === 'env-ticket-no-report'
      && trace.code === 'NO_REPORT_DOCUMENT')).toBe(true)
  })

  it('leaves an ordinary owner-private short report on the generic text path', () => {
    const human = qqTrigger()
    h.runtime.store.triggers.save(human)
    const ticket = seedTicket(human, { id: 'qq-ticket-generic', origin: { triggerId: human.id, triggerIds: [human.id] },
      assignments: [{ id: 'asg-generic', state: 'ended', mode: 'delegated', createdAt: AT, startedAt: AT,
        report: { state: 'ready', at: AT, revision: 1, summary: '确认。', document: { kind: 'result', body: '确认。', artifacts: [] } } }] })
    h.runtime.store.tickets.save(ticket)
    b6(h).onArtifactPublished({ ticketId: ticket.id, manifestId: 'm-generic', manifestRevision: 1,
      filename: 'change-event.md', bytes: 128, packageSha256: 'c'.repeat(64) })
    const receipts = h.runtime.store.receipts.list(ticket.id)
    expect(receipts).toHaveLength(1)
    expect(receipts[0]).toMatchObject({ kind: 'notice', text: '确认。', ticketId: ticket.id })
    expect(h.runtime.store.get(`myfish:text-delivery:${ticket.id}`)).toMatchObject({ intentId: receipts[0]!.id })
  })

  it('fails the environment ack closed when the owner target changed or the Assignment is not live', () => {
    const runtime = b6(h)
    const trigger = directoryTrigger({ id: 'myfish-dir:sub-1:ack-target' })
    h.runtime.store.triggers.save(trigger)
    const ticket = seedTicket(trigger, { id: 'env-ticket-ack-target' })
    h.runtime.store.tickets.save(ticket)
    // The live policy no longer points at the trigger's event target: no send, no retarget, no Dialogue fallback.
    h.runtime.setChannelPolicySource(() => ({ owner_ids: ['777777'], allowed_groups: [] }))
    runtime.enqueueTicketAck(ticket.id)
    expect(h.runtime.store.receipts.list(ticket.id)).toHaveLength(0)
    expect([...h.agents.keys()].filter(id => id.startsWith('role-'))).toHaveLength(0)

    // Same owner id, but the event address does not agree with its own thread: invalid target, fail closed.
    const broken = directoryTrigger({ id: 'myfish-dir:sub-1:ack-address',
      channel: { source: 'qq', thread: OWNER, address: { conversation_id: 'other', kind: 'private' } } })
    h.runtime.setChannelPolicySource(() => ({ owner_ids: [OWNER], allowed_groups: [] }))
    h.runtime.store.triggers.save(broken)
    h.runtime.store.tickets.save(seedTicket(broken, { id: 'env-ticket-ack-address' }))
    runtime.enqueueTicketAck('env-ticket-ack-address')
    expect(h.runtime.store.receipts.list('env-ticket-ack-address')).toHaveLength(0)

    // A stale (ended) Assignment generation is not acknowledged either.
    const stale = directoryTrigger({ id: 'myfish-dir:sub-1:ack-stale' })
    h.runtime.store.triggers.save(stale)
    h.runtime.store.tickets.save(seedTicket(stale, { id: 'env-ticket-ack-stale',
      assignments: [{ id: 'asg-ended', state: 'ended', mode: 'direct', createdAt: AT, startedAt: AT }] }))
    runtime.enqueueTicketAck('env-ticket-ack-stale')
    expect(h.runtime.store.receipts.list('env-ticket-ack-stale')).toHaveLength(0)

    // A substituted ticket target never redirects the event, even when the live policy moved to that same new owner.
    h.runtime.setChannelPolicySource(() => ({ owner_ids: ['888888'], allowed_groups: [] }))
    const redirectTrigger = directoryTrigger({ id: 'myfish-dir:sub-1:ack-redirect' })
    h.runtime.store.triggers.save(redirectTrigger)
    h.runtime.store.tickets.save(seedTicket(redirectTrigger, { id: 'env-ticket-ack-redirect', taskChannel: {
      source: 'qq', thread: '888888', address: { conversation_id: '888888', kind: 'private' } } }))
    runtime.enqueueTicketAck('env-ticket-ack-redirect')
    expect(h.runtime.store.receipts.list('env-ticket-ack-redirect')).toHaveLength(0)

    // A durable admission denial for the owner scope blocks the event even while the policy still lists that owner.
    h.runtime.setChannelPolicySource(() => ({ owner_ids: [OWNER], allowed_groups: [] }))
    h.runtime.admission.deny(`qq:private:${OWNER}`, 'owner removed from the trusted channel policy')
    const deniedTrigger = directoryTrigger({ id: 'myfish-dir:sub-1:ack-admission' })
    h.runtime.store.triggers.save(deniedTrigger)
    h.runtime.store.tickets.save(seedTicket(deniedTrigger, { id: 'env-ticket-ack-admission' }))
    runtime.enqueueTicketAck('env-ticket-ack-admission')
    expect(h.runtime.store.receipts.list('env-ticket-ack-admission')).toHaveLength(0)

    const traces = h.runtime.store.keys('myfish:router:trace:')
      .map(traceKey => h.runtime.store.get(traceKey) as { kind?: string; ticketId?: string; code?: string } | undefined)
    expect(traces.some(trace => trace?.kind === 'environment-ack-denied' && trace.ticketId === 'env-ticket-ack-target'
      && trace.code === 'TARGET_UNAUTHORIZED')).toBe(true)
    expect(traces.some(trace => trace?.kind === 'environment-ack-denied' && trace.ticketId === 'env-ticket-ack-stale'
      && trace.code === 'ASSIGNMENT_NOT_LIVE')).toBe(true)
    expect(traces.some(trace => trace?.kind === 'environment-ack-denied' && trace.ticketId === 'env-ticket-ack-redirect'
      && trace.code === 'TARGET_UNAUTHORIZED')).toBe(true)
    expect(traces.some(trace => trace?.kind === 'environment-ack-denied' && trace.ticketId === 'env-ticket-ack-admission'
      && trace.code === 'TARGET_UNAUTHORIZED')).toBe(true)
  })

  it('fails the environment report closed on a changed target or a superseded report generation, and never adds a terminal duplicate', () => {
    const runtime = b6(h)
    // Changed owner target: the exact metadata text is never sent to a different/new target.
    const trigger = directoryTrigger({ id: 'myfish-dir:sub-1:report-target' })
    h.runtime.store.triggers.save(trigger)
    const ticket = seedTicket(trigger, { id: 'env-ticket-report-target', assignments: [{ id: 'asg-report-target',
      state: 'ended', mode: 'direct', createdAt: AT, startedAt: AT,
      report: { state: 'ready', at: AT, revision: 1, summary: 'x', document: { kind: 'result', body: 'model wording', artifacts: [] } } }] })
    h.runtime.store.tickets.save(ticket)
    h.runtime.setChannelPolicySource(() => ({ owner_ids: ['777777'], allowed_groups: [] }))
    runtime.onArtifactPublished({ ticketId: 'env-ticket-report-target', manifestId: 'm-target', manifestRevision: 1,
      filename: 'change-event.md', bytes: 256, packageSha256: 'b'.repeat(64) })
    expect(h.runtime.store.receipts.list('env-ticket-report-target')).toHaveLength(0)

    // Superseded generation: the report belongs to an older Assignment while a newer one owns the ticket.
    h.runtime.setChannelPolicySource(() => ({ owner_ids: [OWNER], allowed_groups: [] }))
    const superseded = directoryTrigger({ id: 'myfish-dir:sub-1:report-stale' })
    h.runtime.store.triggers.save(superseded)
    h.runtime.store.tickets.save(seedTicket(superseded, { id: 'env-ticket-report-stale', assignments: [
      { id: 'asg-old', state: 'ended', mode: 'direct', createdAt: AT, startedAt: AT,
        report: { state: 'ready', at: AT, revision: 1, summary: 'x', document: { kind: 'result', body: 'model wording', artifacts: [] } } },
      { id: 'asg-new', state: 'running', mode: 'direct', createdAt: AT, startedAt: AT },
    ] }))
    runtime.onArtifactPublished({ ticketId: 'env-ticket-report-stale', manifestId: 'm-stale', manifestRevision: 1,
      filename: 'change-event.md', bytes: 256, packageSha256: 'a'.repeat(64) })
    expect(h.runtime.store.receipts.list('env-ticket-report-stale')).toHaveLength(0)

    // A substituted ticket target + a policy moved to that same new owner: still denied, never redirected.
    const redirectTrigger = directoryTrigger({ id: 'myfish-dir:sub-1:report-redirect' })
    h.runtime.store.triggers.save(redirectTrigger)
    h.runtime.store.tickets.save(seedTicket(redirectTrigger, { id: 'env-ticket-report-redirect',
      taskChannel: { source: 'qq', thread: '888888', address: { conversation_id: '888888', kind: 'private' } },
      assignments: [{ id: 'asg-redirect', state: 'ended', mode: 'direct', createdAt: AT, startedAt: AT,
        report: { state: 'ready', at: AT, revision: 1, summary: 'x', document: { kind: 'result', body: 'model wording', artifacts: [] } } }] }))
    h.runtime.setChannelPolicySource(() => ({ owner_ids: ['888888'], allowed_groups: [] }))
    runtime.onArtifactPublished({ ticketId: 'env-ticket-report-redirect', manifestId: 'm-redirect', manifestRevision: 1,
      filename: 'change-event.md', bytes: 256, packageSha256: '9'.repeat(64) })
    expect(h.runtime.store.receipts.list('env-ticket-report-redirect')).toHaveLength(0)

    // A durable admission denial blocks the report even while the policy still lists the owner.
    h.runtime.setChannelPolicySource(() => ({ owner_ids: [OWNER], allowed_groups: [] }))
    h.runtime.admission.deny(`qq:private:${OWNER}`, 'owner removed from the trusted channel policy')
    const deniedTrigger = directoryTrigger({ id: 'myfish-dir:sub-1:report-admission' })
    h.runtime.store.triggers.save(deniedTrigger)
    h.runtime.store.tickets.save(seedTicket(deniedTrigger, { id: 'env-ticket-report-admission',
      assignments: [{ id: 'asg-denied', state: 'ended', mode: 'direct', createdAt: AT, startedAt: AT,
        report: { state: 'ready', at: AT, revision: 1, summary: 'x', document: { kind: 'result', body: 'model wording', artifacts: [] } } }] }))
    runtime.onArtifactPublished({ ticketId: 'env-ticket-report-admission', manifestId: 'm-admission', manifestRevision: 1,
      filename: 'change-event.md', bytes: 256, packageSha256: '8'.repeat(64) })
    expect(h.runtime.store.receipts.list('env-ticket-report-admission')).toHaveLength(0)

    // The terminal path never adds a second Dialogue text for a directory ticket.
    runtime.enqueueTicketTerminal('env-ticket-report-stale', [{ id: 'pr-terminal:b6', channel: PRIVATE,
      text: '任务状态已更新。', kind: 'notice', ticketId: 'env-ticket-report-stale' }])
    expect(h.runtime.store.receipts.list('env-ticket-report-stale')).toHaveLength(0)
    expect([...h.agents.keys()].filter(id => id.startsWith('role-'))).toHaveLength(0)

    const traces = h.runtime.store.keys('myfish:router:trace:')
      .map(traceKey => h.runtime.store.get(traceKey) as { kind?: string; ticketId?: string; code?: string } | undefined)
    expect(traces.some(trace => trace?.kind === 'environment-report-denied' && trace.ticketId === 'env-ticket-report-target'
      && trace.code === 'TARGET_UNAUTHORIZED')).toBe(true)
    expect(traces.some(trace => trace?.kind === 'environment-report-denied' && trace.ticketId === 'env-ticket-report-stale'
      && trace.code === 'STALE_REPORT_GENERATION')).toBe(true)
    expect(traces.some(trace => trace?.kind === 'environment-report-denied' && trace.ticketId === 'env-ticket-report-redirect'
      && trace.code === 'TARGET_UNAUTHORIZED')).toBe(true)
    expect(traces.some(trace => trace?.kind === 'environment-report-denied' && trace.ticketId === 'env-ticket-report-admission'
      && trace.code === 'TARGET_UNAUTHORIZED')).toBe(true)
  })

  it('keeps a human task on the Dialogue path (no mechanical ack, no metadata template)', async () => {
    const human = qqTrigger()
    h.runtime.store.triggers.save(human)
    // The ticket is only the ack-routing carrier: its origin is a person, so the generic path must stay in charge.
    const ticket = seedTicket(human, { id: 'qq-ticket-b6', origin: { triggerId: human.id, triggerIds: [human.id] } })
    h.runtime.store.tickets.save(ticket)

    // The directory helpers refuse a human origin, so the generic paths stay in charge.
    expect(b6(h).environmentReportTextOf(human, PRIVATE)).toBeUndefined()
    const runtime = b6(h)
    runtime.enqueueTicketAck(ticket.id)
    // Dialogue composes it asynchronously (already covered by r1-r2-product-path); the mechanical text never appears.
    expect(h.runtime.store.receipts.get(`ack:${human.id}`)).toBeUndefined()
  })
})
