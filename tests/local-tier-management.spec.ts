import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { feishu, MEMBER, startRuntime, type Host } from './fixtures/host.ts'
import { createQqChannelHost } from '../src/channel/qq-channel.ts'
import { Store } from '../src/app/store.ts'
import { createTierManagementIntake } from '../src/router/tier-management.ts'
import { tierRevision as tierRevisionOf, tierToolRefusal } from '../src/app/local-tiers.ts'
import { WORK_WRITE_TOOLS, workerToolAllowlist } from '../src/app/sessions.ts'
import { workerSessionId } from '../src/executor/dsh.ts'

let project: string
let host: Host | undefined
let clock: string
beforeEach(() => { project = mkdtempSync(join(tmpdir(), 'myfish-tier-mgmt-')); clock = '2026-12-03T00:00:00.000Z' })
afterEach(async () => { await host?.stop(); host = undefined; rmSync(project, { recursive: true, force: true }) })

async function localHost(): Promise<Host> {
  host = await startRuntime(undefined, { local: true, localProjects: { demo: project } })
  host.runtime.setManagementOwnerIdSource(() => MEMBER)
  return host
}
async function allowBob(h: Host): Promise<void> {
  const settings = h.runtime.store.settings()
  await h.runtime.settings.save('policy', { ...settings.policy, sources: {
    ...settings.policy.sources, feishu: { ...settings.policy.sources.feishu, allowed: [{ id: MEMBER, name: 'Alice' }, { id: 'ou_bob', name: 'Bob' }] } } },
  h.runtime.store.blockRevision('policy'), 'panel')
}
function intakeOf(h: Host) {
  return createTierManagementIntake({
    store: h.runtime.store, outbox: h.runtime.outbox, managementOwnerId: () => MEMBER, now: () => clock,
    tierRevision: () => tierRevisionOf(h.runtime.store.settings().executor.defaultTier),
    deploymentMode: () => 'local',
    currentGlobalTier: () => h.runtime.store.settings().executor.defaultTier,
    applyGlobalTier: (tier, revision, approvalRef) => h.runtime.applyTierGlobal(tier, revision, approvalRef),
    applyTicketTier: (ticketId, tier, revision, approvalRef) => h.runtime.applyTierTicket(ticketId, tier, revision, approvalRef),
  })
}
const input = (text: string, overrides: Record<string, unknown> = {}) => ({ text, actorId: MEMBER, channel: 'private' as const,
  conversationId: MEMBER, ownerIds: [MEMBER], human: true, sourceEventRef: `evt-${Math.random()}`, at: clock, ...overrides })
async function codeFromOutbox(h: Host, id: string): Promise<string> {
  await h.runtime.outbox.sent()
  const receipt = h.runtime.store.receipts.list().find(item => item.id === id)
  if (receipt === undefined) throw new Error(`missing outbox receipt ${id}`)
  const match = /Tier approval code: (\S+)/.exec(receipt.text)
  if (match === null) throw new Error('code not found')
  return match[1]!
}
const lastCodeReceipt = (h: Host) => h.runtime.store.receipts.list().find(item => item.id.startsWith('tier-code-'))

describe('tier management authority', () => {
  it('never consumes non-owner, group, synthetic or ordinary messages', async () => {
    const h = await localHost()
    const intake = intakeOf(h)
    expect(await intake.handle(input('tier global workspace-write', { actorId: '99999' }))).toBeUndefined()
    expect(await intake.handle(input('tier global workspace-write', { channel: 'group' }))).toBeUndefined()
    expect(await intake.handle(input('tier global workspace-write', { human: false }))).toBeUndefined()
    expect(await intake.handle(input('hello'))).toBeUndefined()
  })
})

  it('is consumed by the QQ host before ordinary management and routing', async () => {
    const store = new Store(join(project, 'qq-tier.sqlite'), () => {})
    const tier = { handle: async () => ({ kind: 'receipt' as const, command_id: 'tier-1', result: { ok: true } }) }
    const ordinary = { handle: async () => ({ kind: 'receipt' as const, command_id: 'ordinary-1', result: {} }) } as never
    const received: string[] = []
    const channel = createQqChannelHost({ store, receive: trigger => { received.push(trigger.id); return 'stored' as const },
      policy: () => ({ owner_ids: [MEMBER], allowed_groups: [] }), transportToken: () => 'tier-token',
      sendViaBridge: async () => ({ status: 'sent' as const }), tierManagement: tier, myFishManagement: ordinary })
    const auth = channel.authenticateTransport('tier-token', 90000)
    if (!auth.ok) throw new Error('auth failed')
    const receipt = await channel.handler({ schema_version: 1, source: 'qq', bot_id: 90000, channel: 'private', conversation_id: MEMBER,
      source_event_id: 'evt-tier-host', event_key: `qq:v1:90000:private:${MEMBER}:evt-tier-host`, actor: { id: MEMBER, display_name: 'owner' },
      content: { text: 'tier global read-only' }, signals: { injected: false, replayed: false, mentioned_bot: false, reply_to: null },
      received_at_ms: 1_700_000_000_000 }, { session_id: auth.session_id })
    expect(receipt).toMatchObject({ status: 'accepted', management: { kind: 'receipt', command_id: 'tier-1' } })
    expect(received).toHaveLength(0)
    store.close()
  })

describe('tier global one-time code', () => {
  it('sends a code through Outbox, applies it once, and rejects replay and wrong codes', async () => {
    const h = await localHost()
    const intake = intakeOf(h)
    const issued = await intake.handle(input('tier global workspace-write'))
    expect(issued).toMatchObject({ kind: 'receipt', result: { ok: true, scope: 'global', tier: 'workspace-write', code_sent: true } })
    expect(JSON.stringify(issued)).not.toContain('Tier approval code')
    const receipt = lastCodeReceipt(h)
    expect(receipt?.text).toContain('Tier approval code:')
    const code = await codeFromOutbox(h, receipt!.id)
    expect(await intake.handle(input(`tier code ${code}`))).toMatchObject({ kind: 'receipt', result: { ok: true, scope: 'global', tier: 'workspace-write' } })
    expect(h.runtime.store.settings().executor.defaultTier).toBe('workspace-write')
    expect(await intake.handle(input(`tier code ${code}`))).toMatchObject({ kind: 'refused', code: 'TIER_CODE_CONSUMED' })
    const wrong = await intake.handle(input('tier code definitely-wrong'))
    expect(wrong).toMatchObject({ kind: 'refused', code: 'TIER_CODE_UNKNOWN' })
  })

  it('rejects expired and forwarded codes without changing settings', async () => {
    const h = await localHost()
    const intake = intakeOf(h)
    await intake.handle(input('tier global workspace-write'))
    const code = await codeFromOutbox(h, lastCodeReceipt(h)!.id)
    const before = h.runtime.store.settings().executor.defaultTier
    clock = '2026-12-03T00:06:00.000Z'
    expect(await intake.handle(input(`tier code ${code}`))).toMatchObject({ kind: 'refused', code: 'TIER_CODE_EXPIRED' })
    expect(h.runtime.store.settings().executor.defaultTier).toBe(before)
    clock = '2026-12-03T00:00:00.000Z'
    await intake.handle(input('tier global danger-full-access'))
    const forwarded = await codeFromOutbox(h, lastCodeReceipt(h)!.id)
    expect(await intake.handle(input(`tier code ${forwarded}`, { actorId: '99999' }))).toBeUndefined()
    expect(h.runtime.store.settings().executor.defaultTier).toBe(before)
  })
})

describe('tier global downgrade', () => {
  it('stops a running Worker when the global default narrows', async () => {
    const h = await localHost()
    const settings = h.runtime.store.settings()
    await h.runtime.settings.save('executor', { ...settings.executor, defaultTier: 'workspace-write' }, h.runtime.store.blockRevision('executor'), 'panel')
    const { ticket } = await h.acceptedTicket(feishu('900', '@bot local task', { chat_type: 'p2p' }), { project: 'demo' })
    expect(ticket.execution?.tier).toBe('workspace-write')
    const intake = intakeOf(h)
    await intake.handle(input('tier global read-only'))
    const code = await codeFromOutbox(h, lastCodeReceipt(h)!.id)
    expect(await intake.handle(input(`tier code ${code}`))).toMatchObject({ kind: 'receipt', result: { ok: true, scope: 'global', tier: 'read-only' } })
    const stored = h.runtime.store.tickets.get(ticket.id)!
    expect(stored.execution?.tier).toBe('workspace-write')
    expect(stored.assignments[0]!.report).toMatchObject({ state: 'blocked' })
    expect(tierToolRefusal(stored, 'read-only', tierRevisionOf('read-only'), 'bash')).toContain('TIER_AUTHORIZATION_CHANGED')
  })
})

describe('tier ticket explicit id vs latest', () => {
  it('authorizes a non-owner Feishu private ticket by explicit id, while latest does not guess it', async () => {
    const h = await localHost()
    await allowBob(h)
    const { ticket } = await h.acceptedTicket(feishu('906', '@bot bob task', { chat_type: 'p2p', sender_id: 'ou_bob' }), { project: 'demo' })
    const intake = intakeOf(h)
    const issued = await intake.handle(input(`tier ticket ${ticket.id} workspace-write`))
    expect(issued).toMatchObject({ kind: 'receipt', result: { ok: true, scope: 'ticket', ticket_id: ticket.id } })
    const code = await codeFromOutbox(h, lastCodeReceipt(h)!.id)
    expect(await intake.handle(input(`tier code ${code}`))).toMatchObject({ kind: 'receipt', result: { ok: true, scope: 'ticket' } })
    await h.runtime.idle()
    const stored = h.runtime.store.tickets.get(ticket.id)!
    expect(stored.permissionGrant).toMatchObject({ tier: 'workspace-write' })
    expect(stored.execution?.tier).toBe('workspace-write')
    expect(await intake.handle(input('tier ticket latest workspace-write'))).toMatchObject({ kind: 'refused', code: 'TIER_TICKET_NOT_FOUND' })
  })

  it('authorizes a non-owner group ticket by explicit id', async () => {
    const h = await localHost()
    await allowBob(h)
    const { ticket } = await h.acceptedTicket(feishu('907', '@bot bob group task', { sender_id: 'ou_bob' }), { project: 'demo' })
    const intake = intakeOf(h)
    expect(await intake.handle(input(`tier ticket ${ticket.id} workspace-write`))).toMatchObject({ kind: 'receipt', result: { ok: true, scope: 'ticket', ticket_id: ticket.id } })
  })
})

describe('tier ticket one-time code', () => {
  it('rebuilds a running read-only Worker into workspace-write and blocks old-session calls', async () => {
    const h = await localHost()
    const { ticket, sessionId } = await h.acceptedTicket(feishu('901', '@bot local task'), { project: 'demo' })
    const ensure = vi.spyOn(h.runtime.sessions, 'ensure')
    const intake = intakeOf(h)
    const issued = await intake.handle(input(`tier ticket ${ticket.id} workspace-write`))
    expect(issued).toMatchObject({ kind: 'receipt', result: { ok: true, scope: 'ticket', ticket_id: ticket.id } })
    const code = await codeFromOutbox(h, lastCodeReceipt(h)!.id)
    const applied = await intake.handle(input(`tier code ${code}`))
    expect(applied).toMatchObject({ kind: 'receipt', result: { ok: true, scope: 'ticket', tier: 'workspace-write', rebuild: 'complete' } })
    await h.runtime.idle()
    const updated = h.runtime.store.tickets.get(ticket.id)!
    expect(updated.execution?.tier).toBe('workspace-write')
    expect(updated.permissionGrant?.tier).toBe('workspace-write')
    expect(updated.assignments).toHaveLength(2)
    expect(updated.assignments[0]!.state).toBe('ended')
    const fresh = updated.assignments.at(-1)!
    expect(updated.permissionGrant?.assignmentId).toBe(fresh.id)
    expect(ensure.mock.calls.some(call => call[0] === workerSessionId(ticket.id, fresh.id) && call[4] === 'workspace-write')).toBe(true)
    expect(workerToolAllowlist('workspace-write', () => true)).toEqual(expect.arrayContaining(['write', 'bash']))
    expect(tierToolRefusal(updated, 'read-only', tierRevisionOf(h.runtime.store.settings().executor.defaultTier), 'bash')).toBeUndefined()
    expect(await intake.handle(input(`tier code ${code}`))).toMatchObject({ kind: 'refused', code: 'TIER_CODE_CONSUMED' })
  })

  it('rebuilds a running workspace-write Worker into read-only without write tools', async () => {
    const h = await localHost()
    await h.runtime.settings.save('executor', { ...h.runtime.store.settings().executor, defaultTier: 'workspace-write' }, h.runtime.store.blockRevision('executor'), 'panel')
    const { ticket } = await h.acceptedTicket(feishu('903', '@bot local task', { chat_type: 'p2p' }), { project: 'demo' })
    expect(ticket.execution?.tier).toBe('workspace-write')
    const intake = intakeOf(h)
    await intake.handle(input(`tier ticket ${ticket.id} read-only`))
    const code = await codeFromOutbox(h, lastCodeReceipt(h)!.id)
    expect(await intake.handle(input(`tier code ${code}`))).toMatchObject({ kind: 'receipt', result: { ok: true, rebuild: 'complete' } })
    await h.runtime.idle()
    const updated = h.runtime.store.tickets.get(ticket.id)!
    expect(updated.execution?.tier).toBe('read-only')
    expect(updated.assignments).toHaveLength(2)
    expect(workerToolAllowlist('read-only', () => true)).toEqual(expect.not.arrayContaining(WORK_WRITE_TOOLS))
    expect(tierToolRefusal(updated, 'read-only', tierRevisionOf(h.runtime.store.settings().executor.defaultTier), 'write')).toContain('TIER_TOOL_NOT_ALLOWED')
  })

  it('does not create a second Assignment if the old Worker cannot confirm exit', async () => {
    const h = await localHost()
    const { ticket, sessionId } = await h.acceptedTicket(feishu('904', '@bot local task'), { project: 'demo' })
    const agent = h.agents.get(sessionId)!
    const originalWhenIdle = (agent as unknown as { whenIdle: () => Promise<void> }).whenIdle
    ;(agent as unknown as { status: string }).status = 'running'
    ;(agent as unknown as { whenIdle: () => Promise<void> }).whenIdle = () => new Promise(() => {})
    try {
      const intake = intakeOf(h)
      await intake.handle(input(`tier ticket ${ticket.id} workspace-write`))
      const code = await codeFromOutbox(h, lastCodeReceipt(h)!.id)
      const applied = await intake.handle(input(`tier code ${code}`))
      expect(applied).toMatchObject({ kind: 'receipt', result: { ok: false, code: 'TIER_STOP_UNCONFIRMED', burned: true } })
      const stored = h.runtime.store.tickets.get(ticket.id)!
      expect(stored.assignments).toHaveLength(1)
      expect(stored.assignments[0]!.report).toMatchObject({ state: 'blocked' })
    } finally { (agent as unknown as { whenIdle: () => Promise<void> }).whenIdle = originalWhenIdle }
  })

  it('binds a grant to a pending ticket without rebuilding', async () => {
    const h = await localHost()
    const { ticket: template } = await h.acceptedTicket(feishu('905', '@bot local task'), { project: 'demo' })
    const id = 'a'.repeat(32), assignmentId = 'b'.repeat(32)
    const pending = { ...template, id, assignments: [{ ...template.assignments[0]!, id: assignmentId, state: 'pending' as const, report: undefined }], inputs: [], undelivered: [] }
    h.runtime.store.tickets.save(pending)
    const intake = intakeOf(h)
    await intake.handle(input(`tier ticket ${id} workspace-write`))
    const code = await codeFromOutbox(h, lastCodeReceipt(h)!.id)
    expect(await intake.handle(input(`tier code ${code}`))).toMatchObject({ kind: 'receipt', result: { ok: true } })
    const stored = h.runtime.store.tickets.get(id)!
    expect(stored.assignments).toHaveLength(1)
    expect(stored.permissionGrant?.assignmentId).toBe(assignmentId)
    expect(stored.execution?.tier).toBe('read-only')
  })

  it('rejects a ticket code when the target assignment changed', async () => {
    const h = await localHost()
    const { ticket } = await h.acceptedTicket(feishu('902', '@bot local task'), { project: 'demo' })
    const intake = intakeOf(h)
    await intake.handle(input(`tier ticket ${ticket.id} workspace-write`))
    const code = await codeFromOutbox(h, lastCodeReceipt(h)!.id)
    const changed = h.runtime.store.tickets.get(ticket.id)!
    changed.assignments.push({ ...changed.assignments[0]!, id: 'c'.repeat(32), state: 'pending', report: undefined })
    h.runtime.store.tickets.save(changed)
    expect(await intake.handle(input(`tier code ${code}`))).toMatchObject({ kind: 'refused', code: 'TIER_TARGET_CHANGED' })
  })
})
