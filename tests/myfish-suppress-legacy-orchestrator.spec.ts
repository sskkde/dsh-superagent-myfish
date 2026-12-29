/**
 * #82 T02: MyFish Router takeover (local deployment) must not wake or inject the legacy orchestrator main Session.
 * Worker reports, ticket endings, settings changes and residual relay/notice effects are dropped in local mode, while
 * native SuperAgent mode keeps relay/notice delivery and Brain callbacks still run.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let host: Host | undefined
const projects: string[] = []

afterEach(async () => {
  await host?.stop()
  host = undefined
  for (const project of projects.splice(0)) rmSync(project, { recursive: true, force: true })
  vi.restoreAllMocks()
})

const legacyEffects = (h: Host) =>
  h.runtime.store.db.prepare("SELECT kind, key FROM effect WHERE kind IN ('relay', 'notice') ORDER BY seq").all()

const masterOf = (h: Host) => h.agents.get(h.runtime.masterId)!

const startLocal = async (seed?: Parameters<typeof startRuntime>[0]): Promise<Host> => {
  const project = mkdtempSync(join(tmpdir(), 'myfish-suppress-project-'))
  projects.push(project)
  host = await startRuntime(seed, { local: true, localProjects: { demo: project } })
  return host
}

const roleCore = (input: { role: 'brain' | 'dialogue'; audience: 'group' | 'private' | 'task'; at: string; basePromptOverride?: string }) => ({
  revision: `core-${input.role}-${input.audience}`,
  personaRevision: 'p1', diaryRevision: 'd1', moodRevision: 'm1', moodAsOf: null as string | null,
  audience: input.audience === 'group' ? 'group' as const : input.audience === 'private' ? 'owner_private' as const : 'task_private' as const,
  diary: [], sections: [{ id: 'identity', text: input.basePromptOverride ?? 'base role prompt' }],
})
const setRoleCore = (h: Host): void => {
  h.runtime.setCoreSource(() => ({ revision: 'stub-core', snapshot: roleCore,
    management: { parse: () => ({ ok: false as const, code: 'NOT_A_COMMAND' }), execute: async () => ({ ok: false as const, code: 'NOT_A_COMMAND' }) } }))
}
const until = async (predicate: () => boolean): Promise<void> => {
  await vi.waitFor(() => { expect(predicate()).toBe(true) }, { timeout: 5_000, interval: 20 })
}

describe('MyFish Router takeover (local mode) suppresses legacy orchestrator wakes', () => {
  it('drops legacy relay/notice effects for worker ready, blocked and failed reports', async () => {
    const h = await startLocal()
    const master = masterOf(h)
    for (const [index, state] of (['ready', 'blocked', 'failed'] as const).entries()) {
      const { ticket, sessionId } = await h.acceptedTicket(feishu(`90${index}`, '@bot 修改本地文件'), { project: 'demo' })
      master.steer.mockClear()
      master.followup.mockClear()
      master.inject.mockClear()
      h.deliveries.mockClear()
      await h.runTool(sessionId, 'orchestrator_report', { state, summary: `state ${state}` })
      await h.runtime.idle()
      expect(legacyEffects(h)).toEqual([])
      expect(master.steer).not.toHaveBeenCalled()
      expect(master.followup).not.toHaveBeenCalled()
      expect(master.inject).not.toHaveBeenCalled()
      expect(h.deliveries.mock.calls.filter(([call]) => call.sessionId === h.runtime.masterId)).toEqual([])
      if (state === 'ready') expect(h.runtime.store.tickets.get(ticket.id)?.ended?.outcome).toBe('completed')
      if (state === 'failed') expect(h.runtime.store.tickets.get(ticket.id)?.ended?.outcome).toBe('failed')
    }
  })

  it('drops the ticket-ended notice when an open ticket ends', async () => {
    const h = await startLocal()
    const { ticket } = await h.acceptedTicket(feishu('91', '@bot 修改本地文件'), { project: 'demo' })
    const master = masterOf(h)
    master.steer.mockClear()
    master.followup.mockClear()
    master.inject.mockClear()
    h.deliveries.mockClear()
    h.runtime.engine.stopTicket(ticket.id)
    await h.runtime.idle()
    expect(h.runtime.store.tickets.get(ticket.id)?.ended).toBeDefined()
    expect(legacyEffects(h)).toEqual([])
    expect(master.steer).not.toHaveBeenCalled()
    expect(master.followup).not.toHaveBeenCalled()
    expect(master.inject).not.toHaveBeenCalled()
    expect(h.deliveries.mock.calls.filter(([call]) => call.sessionId === h.runtime.masterId)).toEqual([])
  })

  it('drops the settings notice queued by a panel save', async () => {
    const h = await startLocal()
    const master = masterOf(h)
    master.steer.mockClear()
    master.followup.mockClear()
    master.inject.mockClear()
    const settings = h.runtime.store.settings()
    const saved = await h.runtime.settings.save('executor', { ...settings.executor, maxWorkers: 5 },
      h.runtime.store.blockRevision('executor'), 'panel')
    await h.runtime.idle()
    expect(saved).toMatchObject({ saved: true, context_delivery: 'injected' })
    expect(legacyEffects(h)).toEqual([])
    expect(master.steer).not.toHaveBeenCalled()
    expect(master.followup).not.toHaveBeenCalled()
    expect(master.inject).not.toHaveBeenCalled()
  })

  it('discards relay and notice effects left in the queue before the takeover starts', async () => {
    const h = await startLocal(store => {
      const insert = store.db.prepare('INSERT INTO effect (kind, key, value, seq, due, since) VALUES (?, ?, ?, ?, ?, ?)')
      const now = new Date().toISOString()
      insert.run('relay', 'report:old', JSON.stringify({ text: JSON.stringify({ kind: 'worker_report', state: 'ready' }) }), 1, 0, now)
      insert.run('notice', 'prompts', JSON.stringify({ value: { prompt_config_saved: 1 }, summary: 'Prompt configuration saved' }), 2, 0, now)
    })
    await h.runtime.idle()
    expect(legacyEffects(h)).toEqual([])
    const master = masterOf(h)
    expect(master.steer).not.toHaveBeenCalled()
    expect(master.followup).not.toHaveBeenCalled()
    expect(master.inject).not.toHaveBeenCalled()
    expect(h.deliveries.mock.calls.filter(([call]) => call.sessionId === h.runtime.masterId)).toEqual([])
  })
})

describe('native SuperAgent mode keeps legacy relays and notices', () => {
  it('enqueues and delivers worker report relays, settings notices and ticket-ended notices to the main Session', async () => {
    const h = await startRuntime()
    host = h
    const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
    const master = masterOf(h)
    master.steer.mockClear()
    master.followup.mockClear()
    master.inject.mockClear()
    h.deliveries.mockClear()
    expect(await h.runTool(sessionId, 'orchestrator_report', { state: 'blocked', summary: '需要确认' }))
      .toMatchObject({ reported: true, notification: 'orchestrator' })
    await h.runtime.idle()
    expect(h.relays(h.runtime.masterId).some(item => item.kind === 'worker_report' && item.state === 'blocked')).toBe(true)
    expect(master.steer.mock.calls.length).toBeGreaterThan(0)

    master.inject.mockClear()
    const settings = h.runtime.store.settings()
    const saved = await h.runtime.settings.save('executor', { ...settings.executor, maxWorkers: 5 },
      h.runtime.store.blockRevision('executor'), 'panel')
    await h.runtime.idle()
    expect(saved).toMatchObject({ saved: true, context_delivery: 'injected' })
    expect(master.inject.mock.calls.map(([message]) => JSON.stringify(message)).some(text => text.includes('settings_saved'))).toBe(true)

    master.inject.mockClear()
    h.runtime.engine.stopTicket(ticket.id)
    await h.runtime.idle()
    expect(master.inject.mock.calls.map(([message]) => JSON.stringify(message)).some(text => text.includes('ticket_ended'))).toBe(true)
  })
})

describe('Brain callbacks stay active under MyFish takeover', () => {
  it('wakes Brain for a worker failure without waking the legacy orchestrator main Session', async () => {
    const h = await startLocal()
    setRoleCore(h)
    const { ticket, sessionId } = await h.acceptedTicket(feishu('92', '@bot 修改本地文件'), { project: 'demo' })
    const master = masterOf(h)
    master.steer.mockClear()
    master.followup.mockClear()
    master.inject.mockClear()
    h.deliveries.mockClear()
    await h.runTool(sessionId, 'orchestrator_report', { state: 'failed', summary: 'boom timeout' })
    await until(() => h.deliveries.mock.calls.some(([call]) => call.sessionId.startsWith('role-') && call.text.includes('failure_category')))
    const callback = h.deliveries.mock.calls.map(([call]) => call)
      .find(call => call.sessionId.startsWith('role-') && call.text.includes('failure_category'))!
    expect(callback.sessionId).not.toBe(h.runtime.masterId)
    expect(callback.text).toContain('failure_category')
    expect(callback.text).toContain('模型请求超时')
    expect(callback.text).toContain(ticket.id)
    expect(legacyEffects(h)).toEqual([])
    expect(master.steer).not.toHaveBeenCalled()
    expect(master.followup).not.toHaveBeenCalled()
    expect(master.inject).not.toHaveBeenCalled()
    expect(h.deliveries.mock.calls.filter(([call]) => call.sessionId === h.runtime.masterId)).toEqual([])
    const current = h.runtime.store.tickets.get(ticket.id)!
    const eventId = `report:${ticket.id}:${current.assignments[0]!.id}:${current.assignments[0]!.report!.revision}`
    await h.runTool(callback.sessionId, 'brain_progress_notify', { event_id: eventId, action: 'silent' })
    h.agents.get(callback.sessionId)!.status = 'idle'
    await h.runtime.idle()
  })
})
