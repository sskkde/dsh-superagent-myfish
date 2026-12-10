import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { feishu, MEMBER, startRuntime, type Host } from './fixtures/host.ts'
import { WORK_DELEGATION_TOOLS, WORK_JOB_TOOLS, WORK_TOOLS, WORK_WRITE_TOOLS, workerToolAllowlist } from '../src/app/sessions.ts'
import { resolveTier, tierRevision, tierToolRefusal } from '../src/app/local-tiers.ts'
import { workerSessionId } from '../src/executor/dsh.ts'

let project: string
let host: Host | undefined
beforeEach(() => { project = mkdtempSync(join(tmpdir(), 'myfish-tiers-')) })
afterEach(async () => { await host?.stop(); host = undefined; rmSync(project, { recursive: true, force: true }) })

async function localHost(): Promise<Host> {
  host = await startRuntime(undefined, { local: true, localProjects: { demo: project } })
  host.runtime.setManagementOwnerIdSource(() => MEMBER)
  return host
}
async function setDefaultTier(h: Host, tier: 'read-only' | 'workspace-write' | 'danger-full-access'): Promise<void> {
  const settings = h.runtime.store.settings()
  await h.runtime.settings.save('executor', { ...settings.executor, defaultTier: tier }, h.runtime.store.blockRevision('executor'), 'panel')
}
const privateTrigger = (id: string) => feishu(id, '@bot private local task', { chat_type: 'p2p' })
const groupTrigger = (id: string) => feishu(id, '@bot group local task')

describe('local worker tier inheritance', () => {
  it('inherits the global default only for the bound deployer in a private chat', async () => {
    const h = await localHost()
    await setDefaultTier(h, 'workspace-write')
    const ensure = vi.spyOn(h.runtime.sessions, 'ensure')
    const { ticket, sessionId } = await h.acceptedTicket(privateTrigger('801'), { project: 'demo' })
    expect(ticket.execution).toMatchObject({ baseTier: 'workspace-write', tier: 'workspace-write', tierSource: 'global' })
    expect(ensure.mock.calls.some(call => call[0] === sessionId && call[4] === 'workspace-write')).toBe(true)

    const group = await h.acceptedTicket(groupTrigger('802'), { project: 'demo' })
    expect(group.ticket.execution).toMatchObject({ baseTier: 'read-only', tier: 'read-only' })

    const settings = h.runtime.store.settings()
    h.runtime.store.saveSettings({ ...settings, policy: { ...settings.policy, sources: {
      ...settings.policy.sources, feishu: { ...settings.policy.sources.feishu, allowed: [{ id: MEMBER, name: 'Alice' }, { id: 'ou_bob', name: 'Bob' }] } } } })
    const other = await h.acceptedTicket(feishu('803', '@bot other private', { chat_type: 'p2p', sender_id: 'ou_bob' }), { project: 'demo' })
    expect(other.ticket.execution).toMatchObject({ baseTier: 'read-only', tier: 'read-only' })
  })

  it('keeps direct system tickets read-only', async () => {
    const h = await localHost()
    const trigger = feishu('804', '@bot direct system')
    h.runtime.receive(trigger)
    await h.runtime.idle()
    const decision = h.runtime.engine.decide(trigger.id, { kind: 'accept', title: 'Test-directory change', name: 'env-report',
      scope: 'myfish-test-directory:rule', reason: 'test-directory event', executionMode: 'direct' })
    const ticket = h.runtime.store.tickets.get(decision.ticketId!)!
    expect(ticket.execution).toMatchObject({ system: true, baseTier: 'read-only', tier: 'read-only', tierSource: 'system' })
  })
})

describe('local worker tier tool surface', () => {
  it('exposes write/edit/bash only for writable tiers', () => {
    const available = () => true
    expect(workerToolAllowlist('read-only', available)).toEqual([...WORK_TOOLS])
    expect(workerToolAllowlist('read-only', available)).not.toContain('write')
    expect(workerToolAllowlist('read-only', available)).not.toContain('bash')
    expect(workerToolAllowlist('workspace-write', available)).toEqual(expect.arrayContaining(['write', 'edit', 'bash']))
    expect(workerToolAllowlist('danger-full-access', available)).toEqual(expect.arrayContaining(WORK_WRITE_TOOLS))
  })

  it('keeps job tools writable-tier-only and delegation tools parent-only', () => {
    const available = () => true
    expect(workerToolAllowlist('read-only', available)).toEqual([...WORK_TOOLS])
    expect(workerToolAllowlist('read-only', available, { delegation: false })).toEqual([...WORK_TOOLS])
    expect(workerToolAllowlist('read-only', available, { delegation: true }))
      .toEqual([...WORK_TOOLS, ...WORK_DELEGATION_TOOLS])
    expect(workerToolAllowlist('workspace-write', available))
      .toEqual([...WORK_TOOLS, ...WORK_WRITE_TOOLS, ...WORK_JOB_TOOLS])
    expect(workerToolAllowlist('workspace-write', available, { delegation: true }))
      .toEqual([...WORK_TOOLS, ...WORK_WRITE_TOOLS, ...WORK_JOB_TOOLS, ...WORK_DELEGATION_TOOLS])
    expect(workerToolAllowlist('danger-full-access', available, { delegation: true }))
      .toEqual([...WORK_TOOLS, ...WORK_WRITE_TOOLS, ...WORK_JOB_TOOLS, ...WORK_DELEGATION_TOOLS])
    for (const tier of ['read-only', 'workspace-write', 'danger-full-access'] as const) {
      for (const name of WORK_JOB_TOOLS) {
        expect(workerToolAllowlist(tier, available, { delegation: true }).includes(name)).toBe(tier !== 'read-only')
      }
      for (const name of WORK_DELEGATION_TOOLS) {
        expect(workerToolAllowlist(tier, available, { delegation: false })).not.toContain(name)
      }
    }
    expect(workerToolAllowlist('read-only', () => false, { delegation: true })).toEqual([])
  })
})

describe('local worker tier grants', () => {
  it('binds a grant to the current assignment and expires it by default within 30 minutes', async () => {
    const h = await localHost()
    const { ticket } = await h.acceptedTicket(privateTrigger('805'), { project: 'demo' })
    const updated = h.runtime.engine.setTicketTierGrant(ticket.id, { tier: 'workspace-write', approvalRef: 'approval-1' })
    expect(updated.execution?.tier).toBe('read-only')
    expect(updated.execution?.tierGrantId).toBeUndefined()
    expect(updated.permissionGrant).toMatchObject({ tier: 'workspace-write' })
    expect(updated.permissionGrant?.expiresAt).toBeTruthy()
    const ttl = Date.parse(updated.permissionGrant!.expiresAt) - Date.now()
    expect(ttl).toBeGreaterThan(0)
    expect(ttl).toBeLessThanOrEqual(30 * 60 * 1000)
    const revision = tierRevision(h.runtime.store.settings().executor.defaultTier)
    expect(resolveTier(updated, 'read-only', revision)).toMatchObject({ tier: 'workspace-write', source: 'grant', allowed: true })
    expect(resolveTier(updated, 'read-only', revision, Date.parse(updated.permissionGrant!.expiresAt) + 1)).toMatchObject({ allowed: false, reason: 'TIER_GRANT_EXPIRED' })
    expect(tierToolRefusal(updated, 'read-only', revision, 'write')).toContain('TIER_AUTHORIZATION_CHANGED')
  })

  it('revokes a grant and invalidates it when the ticket ends', async () => {
    const h = await localHost()
    const { ticket } = await h.acceptedTicket(privateTrigger('806'), { project: 'demo' })
    const granted = h.runtime.engine.setTicketTierGrant(ticket.id, { tier: 'danger-full-access', approvalRef: 'approval-2' })
    const revision = tierRevision(h.runtime.store.settings().executor.defaultTier)
    expect(resolveTier(granted, 'read-only', revision)).toMatchObject({ tier: 'danger-full-access', allowed: true })
    const revoked = h.runtime.engine.revokeTicketTierGrant(ticket.id, 'test revoke')
    expect(revoked.permissionGrant?.revokedAt).toBeTruthy()
    expect(resolveTier(revoked, 'read-only', revision)).toMatchObject({ allowed: false, reason: 'TIER_GRANT_REVOKED' })
    const ended = { ...granted, ended: { at: new Date().toISOString(), by: 'executor' as const, outcome: 'completed' as const } }
    expect(resolveTier(ended, 'read-only', revision)).toMatchObject({ allowed: false, reason: 'TICKET_ENDED' })
  })

  it('keeps a per-ticket grant across a wider global default and withdraws it on a downgrade below the grant', async () => {
    const h = await localHost()
    await setDefaultTier(h, 'workspace-write')
    const { ticket } = await h.acceptedTicket(privateTrigger('812'), { project: 'demo' })
    const granted = h.runtime.engine.setTicketTierGrant(ticket.id, { tier: 'workspace-write', approvalRef: 'approval-upgrade' })
    const applied = { ...granted, execution: { ...granted.execution!, tier: 'workspace-write' as const } }
    // A wider global default does not widen an accepted ticket and does not withdraw its grant.
    expect(resolveTier(granted, 'danger-full-access', tierRevision('danger-full-access'))).toMatchObject({ tier: 'workspace-write', source: 'grant', allowed: true })
    expect(tierToolRefusal(applied, 'danger-full-access', tierRevision('danger-full-access'), 'bash')).toBeUndefined()
    // The unchanged default keeps the explicit grant.
    expect(resolveTier(granted, 'workspace-write', tierRevision('workspace-write'))).toMatchObject({ tier: 'workspace-write', allowed: true })
    // A downgrade below the granted tier withdraws it.
    expect(resolveTier(granted, 'read-only', tierRevision('read-only'))).toMatchObject({ allowed: false, reason: 'TIER_CONFIGURATION_CHANGED' })
    expect(tierToolRefusal(applied, 'read-only', tierRevision('read-only'), 'bash')).toContain('TIER_AUTHORIZATION_INVALID')
  })

  it('stops and reports blocked when a grant expires without starting another run', async () => {
    const h = await localHost()
    const { ticket } = await h.acceptedTicket(privateTrigger('809'), { project: 'demo' })
    h.runtime.engine.setTicketTierGrant(ticket.id, { tier: 'workspace-write', approvalRef: 'approval-expiry', ttlMs: 1 })
    await new Promise(resolve => setTimeout(resolve, 25))
    await h.runtime.idle()
    const stored = h.runtime.store.tickets.get(ticket.id)!
    expect(stored.assignments).toHaveLength(1)
    expect(stored.assignments[0]!.report).toMatchObject({ state: 'blocked', summary: expect.stringContaining('TIER_GRANT_EXPIRED') })
  })

  it('stops a running Worker on revoke without rewriting execution.tier', async () => {
    const h = await localHost()
    await setDefaultTier(h, 'workspace-write')
    const { ticket } = await h.acceptedTicket(privateTrigger('810'), { project: 'demo' })
    expect(ticket.execution?.tier).toBe('workspace-write')
    h.runtime.engine.setTicketTierGrant(ticket.id, { tier: 'danger-full-access', approvalRef: 'approval-revoke' })
    const granted = h.runtime.store.tickets.get(ticket.id)!
    expect(granted.execution?.tier).toBe('workspace-write')
    expect(tierToolRefusal(granted, 'workspace-write', tierRevision('workspace-write'), 'write')).toContain('TIER_AUTHORIZATION_CHANGED')
    h.runtime.engine.revokeTicketTierGrant(ticket.id, 'test revoke')
    const revoked = h.runtime.store.tickets.get(ticket.id)!
    expect(revoked.execution?.tier).toBe('workspace-write')
    expect(tierToolRefusal(revoked, 'workspace-write', tierRevision('workspace-write'), 'write')).toContain('TIER_AUTHORIZATION_INVALID')
    expect(revoked.assignments[0]!.report).toMatchObject({ state: 'blocked', summary: expect.stringContaining('TIER_GRANT_REVOKED') })
  })

  it('adopts a grant when a pending Assignment creates its first Worker Session', async () => {
    const h = await localHost()
    const { ticket: template } = await h.acceptedTicket(privateTrigger('811'), { project: 'demo' })
    const id = 'a'.repeat(32), assignmentId = 'b'.repeat(32)
    const pending = { ...template, id, assignments: [{ ...template.assignments[0]!, id: assignmentId, state: 'pending' as const, report: undefined }], inputs: [], undelivered: [] }
    h.runtime.store.tickets.save(pending)
    h.runtime.engine.setTicketTierGrant(id, { tier: 'workspace-write', approvalRef: 'approval-prelaunch' })
    expect(h.runtime.store.tickets.get(id)!.execution?.tier).toBe('read-only')
    const ensure = vi.spyOn(h.runtime.sessions, 'ensure')
    h.runtime.executor.resume()
    await h.runtime.idle()
    expect(h.runtime.store.tickets.get(id)!.execution?.tier).toBe('workspace-write')
    expect(ensure.mock.calls.some(call => call[0] === workerSessionId(id, assignmentId) && call[4] === 'workspace-write')).toBe(true)
  })

  it('narrows old tickets on a global downgrade and never upgrades an old ticket', async () => {
    const h = await localHost()
    await setDefaultTier(h, 'workspace-write')
    const { ticket } = await h.acceptedTicket(privateTrigger('807'), { project: 'demo' })
    expect(ticket.execution?.tier).toBe('workspace-write')
    expect(resolveTier(ticket, 'workspace-write', tierRevision('workspace-write'))).toMatchObject({ tier: 'workspace-write' })
    expect(resolveTier(ticket, 'read-only', tierRevision('read-only'))).toMatchObject({ tier: 'read-only' })
    expect(tierToolRefusal(ticket, 'read-only', tierRevision('read-only'), 'write')).toContain('TIER_AUTHORIZATION_CHANGED')

    const readOnly = await h.acceptedTicket(groupTrigger('808'), { project: 'demo' })
    expect(readOnly.ticket.execution?.tier).toBe('read-only')
    expect(resolveTier(readOnly.ticket, 'danger-full-access', tierRevision('danger-full-access'))).toMatchObject({ tier: 'read-only' })
  })
})
