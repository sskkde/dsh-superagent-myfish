import { mkdtempSync, realpathSync, readdirSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'
import { workerSessionId } from '../src/executor/dsh.ts'
import { executionMatches, threadKey, type Ticket } from '../src/core/index.ts'

let project: string
let host: Host | undefined
beforeEach(() => { project = mkdtempSync(join(tmpdir(), 'myfish-local-project-')) })
afterEach(async () => { await host?.stop(); host = undefined; rmSync(project, { recursive: true, force: true }) })

const localHost = async () => {
  host = await startRuntime(undefined, { local: true, localProjects: { demo: project } })
  return host
}

const legacyTicket = (ticket: Ticket, id: string, assignmentId: string, assignment: Partial<Ticket['assignments'][number]> = {}): Ticket => ({
  ...ticket, id, execution: { name: ticket.execution!.name, directory: ticket.execution!.directory, assignment: ticket.execution!.assignment },
  assignments: [{ ...ticket.assignments[0]!, id: assignmentId, state: 'pending' as const, report: undefined, ...assignment }],
})

describe('local execution backend', () => {
  it('binds a registered project, starts the Worker in its canonical directory, and skips prepare and git checks', async () => {
    const h = await localHost()
    const settings = h.runtime.store.settings()
    h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor,
      prepare: `touch '${join(project, 'prepare-ran')}'` } })
    h.subprocess.spawn.mockClear()
    const { ticket, sessionId } = await h.acceptedTicket(feishu('701', '@bot 修改本地文件'), { project: 'demo' })
    const canonical = realpathSync(project)
    expect(ticket.execution).toMatchObject({ backend: 'local', project: 'demo', directory: canonical, tier: 'read-only' })
    expect(ticket.execution?.projectRevision).toMatch(/^[0-9a-f]{32}$/)
    expect((h.agents.get(sessionId) as unknown as { session: { header: { cwd?: string } } }).session.header.cwd).toBe(canonical)
    expect(h.subprocess.spawn.mock.calls.some(([spec]) => spec.argv[0] === 'sh' && spec.argv[1] === '-c')).toBe(false)
    expect(h.subprocess.spawn.mock.calls.some(([spec]) => spec.argv[0] === 'git')).toBe(false)
    expect(readdirSync(project)).not.toContain('prepare-ran')
    expect(readdirSync(project)).not.toContain('.git')
  })

  it('canonicalizes a registered project directory when executor settings are saved', async () => {
    const h = await localHost()
    const link = join(project, 'alias')
    symlinkSync(project, link, 'dir')
    const settings = h.runtime.store.settings()
    const saved = await h.runtime.settings.save('executor', { ...settings.executor, localProjects: { demo: link } },
      h.runtime.store.blockRevision('executor'), 'panel')
    expect(saved.saved).toBe(true)
    expect(h.runtime.store.settings().executor.localProjects.demo).toBe(realpathSync(project))
  })

  it('refuses an accept without a project and with an unregistered project without creating a ticket', async () => {
    const h = await localHost()
    const missing = feishu('702', '@bot 修改本地文件')
    h.runtime.receive(missing)
    await h.runtime.idle()
    await expect(h.route({ kind: 'accept', trigger_id: missing.id, title: 'Missing project', worktree_name: 'fix' }))
      .rejects.toThrow('This local task needs a registered project name.')
    expect(h.runtime.store.tickets.list()).toHaveLength(0)

    const unknown = feishu('703', '@bot 修改本地文件')
    h.runtime.receive(unknown)
    await h.runtime.idle()
    await expect(h.route({ kind: 'accept', trigger_id: unknown.id, title: 'Unknown project', worktree_name: 'fix', project: 'nope' }))
      .rejects.toThrow('not registered')
    expect(h.runtime.store.tickets.list()).toHaveLength(0)
  })

  it('fails closed when the project registration changes before launch', async () => {
    const h = await localHost()
    const { ticket } = await h.acceptedTicket(feishu('707', '@bot 修改本地文件'), { project: 'demo' })
    const other = mkdtempSync(join(tmpdir(), 'myfish-local-other-'))
    try {
      const settings = h.runtime.store.settings()
      await h.runtime.settings.save('executor', { ...settings.executor, localProjects: { demo: other } },
        h.runtime.store.blockRevision('executor'), 'panel')
      const id = 'c'.repeat(32), assignmentId = 'd'.repeat(32)
      const changed = { ...ticket, id, assignments: [{ ...ticket.assignments[0]!, id: assignmentId, state: 'pending' as const, report: undefined }],
        execution: { ...ticket.execution! } }
      h.runtime.store.tickets.save(changed)
      h.runtime.executor.start(changed, changed.assignments[0]!)
      await h.runtime.idle()
      expect(h.runtime.store.tickets.get(id)!.assignments[0]!.report).toMatchObject({ state: 'failed',
        summary: expect.stringContaining('registration of project demo changed') })
      expect(h.agents.has(workerSessionId(id, assignmentId))).toBe(false)
    } finally { rmSync(other, { recursive: true, force: true }) }
  })

  it('keeps a direct system accept on the repository backend without starting a Worker', async () => {
    const h = await localHost()
    const trigger = feishu('708', '@bot direct environment event')
    h.runtime.receive(trigger)
    await h.runtime.idle()
    const decision = h.runtime.engine.decide(trigger.id, { kind: 'accept', title: 'Test-directory change', name: 'env-report',
      scope: 'myfish-test-directory:rule', reason: 'test-directory event', executionMode: 'direct' })
    expect(decision.ticketId).toBeDefined()
    const ticket = h.runtime.store.tickets.get(decision.ticketId!)!
    expect(ticket.execution).toMatchObject({ backend: 'repository', system: true })
    expect(executionMatches(ticket.execution, 'local')).toBe(true)
    expect(executionMatches(ticket.execution, 'repository')).toBe(true)
    expect(ticket.assignments[0]?.mode).toBe('direct')
    expect(h.agents.has(workerSessionId(ticket.id, ticket.assignments[0]!.id))).toBe(false)
  })

  it('does not launch a legacy repository execution in local mode', async () => {
    const h = await localHost()
    const { ticket } = await h.acceptedTicket(feishu('704', '@bot 修改本地文件'), { project: 'demo' })
    const oldId = 'a'.repeat(32)
    const assignmentId = 'b'.repeat(32)
    const legacyExecution = { name: ticket.execution!.name, directory: ticket.execution!.directory, assignment: ticket.execution!.assignment }
    const old = { ...ticket, id: oldId, assignments: [{ ...ticket.assignments[0]!, id: assignmentId, state: 'pending' as const, report: undefined }],
      execution: legacyExecution }
    h.runtime.store.tickets.save(old)
    h.runtime.executor.start(old, old.assignments[0]!)
    await h.runtime.idle()
    expect(h.runtime.store.tickets.get(oldId)!.assignments[0]).toMatchObject({ state: 'pending' })
    expect(h.runtime.store.tickets.get(oldId)!.assignments[0]!.report).toBeUndefined()
    expect(h.agents.has(workerSessionId(oldId, assignmentId))).toBe(false)
  })

  it('lets a local ready report complete without a PR number', async () => {
    const h = await localHost()
    const { ticket, sessionId } = await h.acceptedTicket(feishu('705', '@bot 修改本地文件'), { project: 'demo' })
    await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'changed files and checks passed' })
    expect(h.runtime.store.tickets.get(ticket.id)?.ended?.outcome).toBe('completed')
    expect(h.runtime.store.tickets.get(ticket.id)!.assignments[0]!.report).toMatchObject({ state: 'ready' })
  })

  it('keeps repository-mode accept and worktree metadata unchanged', async () => {
    host = await startRuntime()
    const { ticket } = await host.acceptedTicket(feishu('706', '@bot 修改仓库文件'))
    expect(ticket.execution).toMatchObject({ backend: 'repository' })
    expect(ticket.execution?.directory).toBe(join(host.directory, 'work', ticket.execution!.name))
  })

  it('skips a legacy repository ticket on resume without changing it or creating a Worker', async () => {
    const h = await localHost()
    const { ticket: template } = await h.acceptedTicket(feishu('710', '@bot 修改本地文件'), { project: 'demo' })
    const id = 'a'.repeat(32), assignmentId = 'b'.repeat(32)
    const old = legacyTicket(template, id, assignmentId, { state: 'running' })
    h.runtime.store.tickets.save(old)
    h.runtime.executor.resume()
    const stored = h.runtime.store.tickets.get(id)!
    expect(stored.assignments[0]).toMatchObject({ id: assignmentId, state: 'running' })
    expect(stored.assignments[0]!.report).toBeUndefined()
    expect(h.agents.has(workerSessionId(id, assignmentId))).toBe(false)
  })

  it('rejects retry of a legacy repository ticket without adding an Assignment', async () => {
    const h = await localHost()
    const { ticket: template } = await h.acceptedTicket(feishu('711', '@bot 修改本地文件'), { project: 'demo' })
    const id = 'a'.repeat(32), assignmentId = 'b'.repeat(32)
    const old = legacyTicket(template, id, assignmentId, { state: 'ended',
      report: { state: 'failed', summary: 'old failure', at: new Date().toISOString(), revision: 1 } })
    h.runtime.store.tickets.save(old)
    expect(() => h.runtime.engine.retryTicket(id)).toThrow('view-only')
    expect(h.runtime.store.tickets.get(id)!.assignments).toHaveLength(1)
  })

  it('does not fan a person\'s message out to a legacy repository ticket or resume it', async () => {
    const h = await localHost()
    const { ticket: template } = await h.acceptedTicket(feishu('712', '@bot 修改本地文件'), { project: 'demo' })
    const origin = h.runtime.store.triggers.get(template.origin.triggerId)!
    const thread = h.runtime.store.threads.get(threadKey(origin.threads[0]!))!
    const id = 'a'.repeat(32), assignmentId = 'b'.repeat(32)
    const old = legacyTicket(template, id, assignmentId, { state: 'ended',
      report: { state: 'ready', summary: 'old done', at: new Date().toISOString(), revision: 1 } })
    old.ended = { at: new Date().toISOString(), by: 'executor', outcome: 'completed' }
    old.inputs = [{ id: 'old-input', kind: 'trigger', triggerId: origin.id, at: origin.at, human: true }]
    old.undelivered = ['old-input']
    thread.subscriptions = [...new Set([...thread.subscriptions, id])]
    h.runtime.store.threads.save(thread)
    h.runtime.store.tickets.save(old)
    const incoming = feishu('713', '@bot follow up')
    h.runtime.engine.receive(incoming)
    expect(h.runtime.store.tickets.get(id)!.ended).toMatchObject({ outcome: 'completed' })
    expect(h.runtime.store.tickets.get(id)!.assignments).toHaveLength(1)
    expect(h.runtime.store.triggers.disposition(incoming.id)?.fanout).not.toContain(id)
  })

  it('rejects attaching new work to a legacy repository ticket', async () => {
    const h = await localHost()
    const { ticket: template } = await h.acceptedTicket(feishu('716', '@bot 修改本地文件'), { project: 'demo' })
    const id = 'a'.repeat(32), assignmentId = 'b'.repeat(32)
    const old = legacyTicket(template, id, assignmentId)
    h.runtime.store.tickets.save(old)
    const trigger = feishu('717', '@bot attach this')
    h.runtime.engine.receive(trigger)
    expect(() => h.runtime.engine.attach(id, trigger.id)).toThrow('view-only')
    expect(h.runtime.store.tickets.get(id)!.inputs).toHaveLength(0)
  })

  it('queues an exact route to a legacy ticket for Eval without waking it', async () => {
    const h = await localHost()
    const { ticket: template } = await h.acceptedTicket(feishu('718', '@bot 修改本地文件'), { project: 'demo' })
    const origin = h.runtime.store.triggers.get(template.origin.triggerId)!
    const thread = h.runtime.store.threads.get(threadKey(origin.threads[0]!))!
    const id = 'a'.repeat(32), assignmentId = 'b'.repeat(32)
    const old = legacyTicket(template, id, assignmentId)
    thread.subscriptions = [...new Set([...thread.subscriptions, id])]
    h.runtime.store.threads.save(thread)
    h.runtime.store.tickets.save(old)
    const trigger = feishu('719', '@bot exact old', { meta: { route: { mode: 'exact', ticketId: id } } })
    h.runtime.engine.receive(trigger)
    const key = threadKey(trigger.threads[0]!)
    expect(h.runtime.store.tickets.get(id)!.inputs).toHaveLength(0)
    expect(h.runtime.store.threads.get(key)?.pending).toContain(trigger.id)
    expect(h.runtime.store.triggers.disposition(trigger.id)?.fanout).toEqual([])
  })

  it('settles a pending Outbox intent for a legacy ticket as superseded and keeps a sent receipt', async () => {
    const h = await localHost()
    const { ticket: template } = await h.acceptedTicket(feishu('714', '@bot 修改本地文件'), { project: 'demo' })
    const id = 'a'.repeat(32), assignmentId = 'b'.repeat(32)
    const old = legacyTicket(template, id, assignmentId)
    h.runtime.store.tickets.save(old)
    const channel = template.channels[0]!
    const intent = { id: 'old-intent', channel, text: 'old reply', kind: 'reply' as const, ticketId: id,
      execution: { ticketId: id, assignmentId, ownerEpoch: 1 } }
    h.runtime.outbox.send(intent)
    await h.runtime.outbox.sent()
    expect(h.runtime.store.receipts.get('old-intent')?.status).toBe('dropped')
    expect(h.runtime.store.deliveries.get('old-intent')?.state).toBe('superseded')
    const sent = { ...intent, id: 'old-sent', execution: { ...intent.execution } }
    h.runtime.store.receipts.add(sent)
    h.runtime.store.receipts.settle(sent, 'sent')
    await h.runtime.outbox.sent()
    expect(h.runtime.store.receipts.get('old-sent')?.status).toBe('sent')
  })

  it('resumes a new local ticket after a restart while skipping an old direct ticket', async () => {
    const h = await localHost()
    const { ticket: template } = await h.acceptedTicket(feishu('715', '@bot 修改本地文件'), { project: 'demo' })
    const localId = 'c'.repeat(32), localAssignment = 'd'.repeat(32)
    const local = { ...template, id: localId, assignments: [{ ...template.assignments[0]!, id: localAssignment, state: 'pending' as const, report: undefined }],
      inputs: [], undelivered: [] }
    const directId = 'e'.repeat(32), directAssignment = 'f'.repeat(32)
    const direct = legacyTicket(template, directId, directAssignment, { state: 'running', mode: 'direct' })
    h.runtime.store.tickets.save(local)
    h.runtime.store.tickets.save(direct)
    h.runtime.executor.resume()
    await h.runtime.idle()
    expect(h.runtime.store.tickets.get(localId)!.assignments[0]!.state).toBe('running')
    expect(h.agents.has(workerSessionId(localId, localAssignment))).toBe(true)
    expect(h.runtime.store.tickets.get(directId)!.assignments[0]!.state).toBe('running')
    expect(h.agents.has(workerSessionId(directId, directAssignment))).toBe(false)
  })
})
