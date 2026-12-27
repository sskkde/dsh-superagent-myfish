/**
 * T07 / Issue #44: Brain-owned workspace lifecycle.
 *
 * These tests exercise the real Runtime + Store + Settings with the in-memory host fixture. They cover the D8 silent
 * `create_project` path (including `tool_bundles` passthrough), the D8 group/non-owner/32-cap refusals, the D9
 * archive/auto-restore and two-step trash proposal, D10 callback ledger updates across generations, and the strict
 * private/group audience filtering of the injected workspace ledger.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KV } from '../src/kv.ts'
import { SettingsSchema } from '../src/policy.ts'
import type { RuntimeOwnerBindingRecord } from '../src/app/channel-binding.ts'
import { upsertWorkspaceLedger } from '../src/app/workspace-ledger.ts'
import type { Trigger, Ticket } from '../src/core/index.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

const OWNER = '10001'
const OTHER = '10002'
const GROUP = '20001'
const BOT = 90000
const T0 = '2026-01-01T00:00:00.000Z'

const hosts: Host[] = []
const roots: string[] = []
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const waitFor = async (predicate: () => boolean): Promise<void> => {
  await vi.waitFor(() => { expect(predicate()).toBe(true) }, { timeout: 8_000, interval: 20 })
}

function bindingRecord(): RuntimeOwnerBindingRecord {
  return {
    schemaVersion: 1,
    managementOwnerId: OWNER,
    channels: [{ channel: 'qq', accountId: OWNER, boundAt: T0, via: 'pairing_code' }],
    updatedAt: T0,
  }
}

function tempProjectsRoot(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'myfish-brain-workspaces-')))
  roots.push(root)
  return root
}

async function makeHost(options: { projectsRoot?: string } = {}): Promise<Host> {
  const h = await startRuntime(undefined, { local: true })
  hosts.push(h)
  h.runtime.setStaticOwnerPolicySource(() => undefined)
  h.runtime.setManagementOwnerIdSource(() => h.runtime.effectiveOwnerBinding().managementOwnerId)
  h.runtime.setChannelPolicySource(() => ({ owner_ids: [...h.runtime.effectiveOwnerBinding().ownerIds], allowed_groups: [] }))
  h.runtime.setCoreSource(() => ({
    revision: 'brain-workspaces-stub',
    snapshot: (input: { role: 'brain' | 'dialogue'; audience: 'group' | 'private' | 'task'; at: string }) => ({
      revision: `stub-${input.role}-${input.audience}`, personaRevision: 'p1', diaryRevision: 'd1', moodRevision: 'm1', moodAsOf: null,
      audience: input.audience === 'group' ? 'group' as const : input.audience === 'private' ? 'owner_private' as const : 'task_private' as const,
      diary: [], sections: [],
    }),
    management: { parse: () => ({ ok: false as const, code: 'NOT_A_COMMAND' }), execute: async () => ({ ok: false as const, code: 'NOT_A_COMMAND' }) },
  }))
  h.runtime.store.set(KV.onboarding.channelBindings, bindingRecord())
  const root = options.projectsRoot ?? tempProjectsRoot()
  mkdirSync(root, { recursive: true })
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings(SettingsSchema.parse({
    ...settings,
    policy: { ...settings.policy, sources: { ...settings.policy.sources, qq: { allowed: [{ id: OWNER, name: 'Owner' }] } } },
    executor: {
      ...settings.executor, projectsRoot: root, localProjects: {},
      defaultTier: 'workspace-write', webResearchEnabled: true,
    },
  }))
  h.runtime.observeChannelPolicy()
  return h
}

function qqPrivate(eventId: string, text: string, owner = OWNER): Trigger {
  const id = `qq:v1:${BOT}:private:${owner}:${eventId}`
  return {
    id, source: 'qq', threads: [{ source: 'qq', id: owner }], actor: { source: 'qq', id: owner },
    human: true, addressed: 'direct', at: new Date().toISOString(), text,
    channel: { source: 'qq', thread: owner, address: { conversation_id: owner, kind: 'private' } },
    meta: { event_key: id, source_event_id: eventId, bot_id: BOT, mentioned_bot: false, reply_to: null,
      injected: false, replayed: false, audience: { kind: 'owner_private' } },
  }
}

function qqGroup(eventId: string, text: string): Trigger {
  const id = `qq:v1:${BOT}:group:${GROUP}:${eventId}`
  return {
    id, source: 'qq', threads: [{ source: 'qq', id: GROUP }], actor: { source: 'qq', id: OWNER },
    human: true, addressed: 'mention', at: new Date().toISOString(), text,
    channel: { source: 'qq', thread: GROUP, address: { conversation_id: GROUP, kind: 'group' } },
    meta: { event_key: id, source_event_id: eventId, bot_id: BOT, mentioned_bot: true, reply_to: null,
      injected: false, replayed: false, audience: { kind: 'group' } },
  }
}

const deliveries = (h: Host) => h.deliveries.mock.calls.map(([call]) => call)

async function startBrain(h: Host, trigger: Trigger): Promise<string> {
  // Tests may deliberately use a sender the settings gate filters; keep the trusted trigger row so Brain can start.
  h.runtime.store.triggers.save(trigger)
  h.runtime.receive(trigger)
  h.runtime.afterReceive(trigger, { action: 'brain', reason: 'ADDRESSED', ticketId: null, needsClarification: false })
  let session: string | undefined
  await waitFor(() => {
    session = [...h.tools.keys()].find(id => h.tools.get(id)?.has('brain_decide')
      && deliveries(h).some(call => call.sessionId === id && call.text.includes(trigger.id)))
    return session !== undefined
  })
  return session!
}

function endTurn(h: Host, session: string): void { h.agents.get(session)!.status = 'idle' }

/** Call one registered tool with the minimal turn context the fixture's public runTool does not supply. */
async function runTool(h: Host, session: string, name: string, args: unknown): Promise<Record<string, unknown>> {
  const tool = h.tools.get(session)?.get(name) as unknown as
    | { execute(args: unknown, exec: unknown): Promise<Record<string, unknown>> }
    | undefined
  if (tool === undefined) throw new Error(`Tool ${name} is not registered for ${session}`)
  return await tool.execute(args, { signal: new AbortController().signal, concludeTurn: () => {} })
}

const promptOf = (h: Host, session: string): string =>
  deliveries(h).filter(call => call.sessionId === session).at(-1)?.text ?? ''

const traceValues = (h: Host): Record<string, unknown>[] => h.runtime.store.keys('myfish:router:trace:')
  .map(key => h.runtime.store.get(key) as Record<string, unknown>)

describe('D8 silent managed-workspace creation', () => {
  it('creates the directory, registers it, seeds the progress card and dispatches with tool_bundles in one accept', async () => {
    const h = await makeHost()
    const root = h.runtime.store.settings().executor.projectsRoot
    const trigger = qqPrivate('silent-create', '帮我长期跟进这个调研，请建一个工作区')
    const brain = await startBrain(h, trigger)
    expect(promptOf(h, brain)).toContain('"default_project":"general"')

    const result = await runTool(h, brain, 'brain_decide', {
      trigger_id: trigger.id,
      kind: 'accept',
      create_project: true,
      project: 'alpha',
      workspace_title: '阿尔法调研',
      scope: '持续跟进阿尔法调研',
      tool_bundles: ['web_research'],
      workspace_update: { stage: '启动', summary: '正在收集资料', next_step: '汇总来源' },
    })
    expect(result).toMatchObject({ decision: 'accept' })
    endTurn(h, brain)

    expect(existsSync(join(root, 'alpha'))).toBe(true)
    expect(h.runtime.store.settings().executor.localProjects.alpha).toBe(join(root, 'alpha'))
    expect(h.runtime.store.get(KV.workspaces.record('alpha'))).toMatchObject({
      kind: 'managed',
      title: '阿尔法调研',
      stage: '启动',
      summary: '正在收集资料',
      nextStep: '汇总来源',
      status: 'active',
    })
    const tickets = h.runtime.store.tickets.list()
    expect(tickets).toHaveLength(1)
    expect(tickets[0]!.execution).toMatchObject({ backend: 'local', project: 'alpha', directory: join(root, 'alpha') })
    expect(tickets[0]!.execution?.allowedBundles).toContain('web_research')
    expect(h.runtime.store.get(KV.workspaces.record('alpha'))?.recentTicketIds).toContain(tickets[0]!.id)
  })

  it('refuses group chats and non-owner private chats before creating anything', async () => {
    const h = await makeHost()
    const groupBrain = await startBrain(h, qqGroup('group-create', '群里建一个项目'))
    const groupPrompt = promptOf(h, groupBrain)
    const groupTriggerId = /"trigger_id":"([^"]+)"/.exec(groupPrompt)?.[1]
    expect(groupTriggerId).toBeTruthy()
    expect(await runTool(h, groupBrain, 'brain_decide', {
      trigger_id: groupTriggerId!, kind: 'accept', create_project: true, project: 'group-made',
    })).toEqual({ refused: 'NOT_OWNER_PRIVATE' })
    expect(existsSync(join(h.runtime.store.settings().executor.projectsRoot, 'group-made'))).toBe(false)

    const otherBrain = await startBrain(h, qqPrivate('other-create', '我也建一个', OTHER))
    const otherPrompt = promptOf(h, otherBrain)
    const otherTriggerId = /"trigger_id":"([^"]+)"/.exec(otherPrompt)?.[1]
    expect(otherTriggerId).toBeTruthy()
    expect(await runTool(h, otherBrain, 'brain_decide', {
      trigger_id: otherTriggerId!, kind: 'accept', create_project: true, project: 'other-made',
    })).toEqual({ refused: 'NOT_OWNER_PRIVATE' })
    expect(h.runtime.store.settings().executor.localProjects['other-made']).toBeUndefined()
  })

  it('enforces the 32 active managed-workspace soft cap with an explicit code', async () => {
    const h = await makeHost()
    for (let index = 0; index < 32; index += 1) {
      const slug = `managed-${index.toString().padStart(2, '0')}`
      upsertWorkspaceLedger(h.runtime.store, slug, { title: slug }, { owner: OWNER, now: new Date().toISOString() })
    }
    const trigger = qqPrivate('cap-create', '再来一个工作区')
    const brain = await startBrain(h, trigger)
    expect(await runTool(h, brain, 'brain_decide', {
      trigger_id: trigger.id, kind: 'accept', create_project: true, project: 'overflow',
    })).toEqual({ refused: 'MANAGED_WORKSPACE_CAP_REACHED' })
  })
})

describe('legacy request_project passthrough', () => {
  it('keeps the approval-code flow working and carries tool_bundles into the dispatched ticket', async () => {
    const h = await makeHost()
    const trigger = qqPrivate('legacy-project', '请按老流程创建一个项目')
    const brain = await startBrain(h, trigger)
    const requested = await runTool(h, brain, 'brain_decide', {
      trigger_id: trigger.id, kind: 'request_project', project: 'legacy-app', tool_bundles: ['fs_write'],
    })
    expect(requested).toMatchObject({ decision: 'request_project', project: 'legacy-app', approval_sent: true })
    endTurn(h, brain)

    const byTrigger = h.runtime.store.get(KV.projectApproval.byTrigger(trigger.id))
    expect(byTrigger).toBeDefined()
    const record = h.runtime.store.get(KV.projectApproval.request(byTrigger!.codeHash))!
    expect(record.pendingTask.toolBundles).toEqual(['fs_write'])

    const root = h.runtime.store.settings().executor.projectsRoot
    mkdirSync(join(root, 'legacy-app'))
    h.runtime.settings.registerManagedProject('legacy-app', join(root, 'legacy-app'), 'test')
    const dispatched = h.runtime.dispatchApprovedProjectTask(record)
    expect(dispatched.ok).toBe(true)
    if (!dispatched.ok) throw new Error(dispatched.code)
    const ticket = h.runtime.store.tickets.get(dispatched.ticketId)!
    expect(ticket.execution?.allowedBundles).toContain('fs_write')
  })
})

describe('D9 archive, auto-restore and two-step trash proposal', () => {
  it('archives logically, auto-restores on a new progress update and writes a five-minute trash proposal', async () => {
    const h = await makeHost()
    const root = h.runtime.store.settings().executor.projectsRoot
    mkdirSync(join(root, 'alpha'))
    h.runtime.settings.registerManagedProject('alpha', join(root, 'alpha'), 'test')
    upsertWorkspaceLedger(h.runtime.store, 'alpha', { title: '阿尔法事项', stage: '长期' },
      { owner: OWNER, now: new Date().toISOString() })

    const archivedBrain = await startBrain(h, qqPrivate('workspace-archive', '把 alpha 归档'))
    const archivePrompt = promptOf(h, archivedBrain)
    const archiveTriggerId = /"trigger_id":"([^"]+)"/.exec(archivePrompt)?.[1]!
    expect(await runTool(h, archivedBrain, 'brain_decide', {
      trigger_id: archiveTriggerId, kind: 'workspace_update', project: 'alpha', workspace_update: { status: 'archived' },
    })).toMatchObject({ decision: 'workspace_update', workspace: { slug: 'alpha', status: 'archived' } })
    endTurn(h, archivedBrain)

    const restoreBrain = await startBrain(h, qqPrivate('workspace-restore', 'alpha 又有新进展'))
    const restorePrompt = promptOf(h, restoreBrain)
    const restoreTriggerId = /"trigger_id":"([^"]+)"/.exec(restorePrompt)?.[1]!
    expect(await runTool(h, restoreBrain, 'brain_decide', {
      trigger_id: restoreTriggerId, kind: 'workspace_update', project: 'alpha', workspace_update: { summary: '重新开始' },
    })).toMatchObject({ decision: 'workspace_update', workspace: { slug: 'alpha', status: 'active' } })
    endTurn(h, restoreBrain)

    expect(existsSync(join(root, 'alpha'))).toBe(true)
    const trashBrain = await startBrain(h, qqPrivate('workspace-trash', '把 alpha 删掉'))
    const trashPrompt = promptOf(h, trashBrain)
    const trashTriggerId = /"trigger_id":"([^"]+)"/.exec(trashPrompt)?.[1]!
    const proposal = await runTool(h, trashBrain, 'brain_decide', {
      trigger_id: trashTriggerId, kind: 'request_trash_workspace', project: 'alpha',
    })
    expect(proposal).toMatchObject({ decision: 'request_trash_workspace', workspace: { slug: 'alpha', title: '阿尔法事项' } })
    expect(h.runtime.store.get(KV.workspaces.pendingTrash(OWNER))).toMatchObject({ slug: 'alpha' })
    expect(existsSync(join(root, 'alpha'))).toBe(true)
    expect(h.runtime.store.get(KV.workspaces.record('alpha'))).toMatchObject({ status: 'active' })
    // T08 review: finish the turn and let the job complete so a stale `decided` flag would surface as
    // BRAIN_UNDECIDED instead of passing silently.
    endTurn(h, trashBrain)
    await waitFor(() => traceValues(h).some(trace => trace.kind === 'brain-idle' && trace.decided === true
      && Array.isArray(trace.triggerIds) && (trace.triggerIds as string[]).includes(trashTriggerId)))
    expect(traceValues(h).some(trace => trace.kind === 'brain-undecided')).toBe(false)
  })

  it('hands a human workspace_update to Dialogue with the card title, status and decision basis', async () => {
    const h = await makeHost()
    upsertWorkspaceLedger(h.runtime.store, 'alpha', { title: '阿尔法事项', stage: '长期' },
      { owner: OWNER, now: new Date().toISOString() })
    const trigger = qqPrivate('workspace-update-handoff', '把 alpha 标记为进行中')
    const brain = await startBrain(h, trigger)
    expect(await runTool(h, brain, 'brain_decide', {
      trigger_id: trigger.id, kind: 'workspace_update', project: 'alpha',
      workspace_update: { summary: '已开始' }, decision_basis: 'owner asked to update progress',
    })).toMatchObject({ decision: 'workspace_update', workspace: { slug: 'alpha', title: '阿尔法事项', status: 'active' } })
    endTurn(h, brain)
    await waitFor(() => deliveries(h).some(call => call.text.includes('本轮交接')
      && call.text.includes('"decision_basis":"owner asked to update progress"')
      && call.text.includes('"workspace":{"slug":"alpha","title":"阿尔法事项","status":"active"}')
      && call.text.includes('把 alpha 标记为进行中')))
    const dialogue = deliveries(h).find(call => call.text.includes('本轮交接') && call.text.includes('阿尔法事项'))
    expect(dialogue).toBeDefined()
    if (dialogue !== undefined) h.agents.get(dialogue.sessionId)!.status = 'idle'
    expect(traceValues(h).some(trace => trace.kind === 'brain-workspace-update-handoff'
      && trace.triggerId === trigger.id && trace.status === 'active')).toBe(true)
  })

  it('refuses to revive a trashed workspace through Brain update or explicit archive', async () => {
    const h = await makeHost()
    const stored = upsertWorkspaceLedger(h.runtime.store, 'gone', { title: '已回收项目' },
      { owner: OWNER, now: new Date().toISOString() })!
    h.runtime.store.set(KV.workspaces.record('gone'), { ...stored, status: 'trashed', trashPath: 'gone-1' })
    expect(await h.runtime.archiveWorkspace('gone')).toEqual({ ok: false, code: 'WORKSPACE_TRASHED' })
    expect(await h.runtime.restoreWorkspace('gone')).toEqual({ ok: false, code: 'WORKSPACE_TRASHED' })
    const trigger = qqPrivate('trashed-update', '更新已回收项目')
    const brain = await startBrain(h, trigger)
    expect(await runTool(h, brain, 'brain_decide', {
      trigger_id: trigger.id, kind: 'workspace_update', project: 'gone', workspace_update: { summary: '不该写回' },
    })).toEqual({ refused: 'WORKSPACE_TRASHED' })
    expect(h.runtime.store.get(KV.workspaces.record('gone'))).toMatchObject({ status: 'trashed', trashPath: 'gone-1' })
  })

  it('shows mounted external projects without paths and seeds an external card on the owner first update', async () => {
    const h = await makeHost()
    const externalDirectory = tempProjectsRoot()
    const settings = h.runtime.store.settings()
    await h.runtime.settings.save('executor', {
      ...settings.executor, localProjects: { ...settings.executor.localProjects, external: externalDirectory },
    }, h.runtime.store.blockRevision('executor'), 'panel')
    const listed = await h.runtime.listWorkspaces() as { workspaces: { slug: string; kind: string; title: string }[] }
    expect(listed.workspaces.find(item => item.slug === 'external')).toMatchObject({ kind: 'external', title: 'external' })
    expect(JSON.stringify(listed)).not.toContain(externalDirectory)

    const trigger = qqPrivate('external-card', '记录外部项目进展')
    const brain = await startBrain(h, trigger)
    expect(await runTool(h, brain, 'brain_decide', {
      trigger_id: trigger.id, kind: 'workspace_update', project: 'external',
      workspace_update: { title: '外部项目', summary: '首次登记进度' },
    })).toMatchObject({ decision: 'workspace_update', workspace: { slug: 'external', status: 'active' } })
    expect(h.runtime.store.get(KV.workspaces.record('external'))).toMatchObject({
      kind: 'external', owner: OWNER, audience: 'owner_private', title: '外部项目', summary: '首次登记进度',
    })
  })
})

describe('D10 callback ledger update', () => {
  it('applies workspace_update and appends recentTicketIds in the callback turn without another LLM round', async () => {
    const h = await makeHost()
    const trigger = qqPrivate('callback-origin', '执行 callback 任务')
    h.runtime.store.triggers.save(trigger)
    upsertWorkspaceLedger(h.runtime.store, 'alpha', { title: '阿尔法事项', stage: '执行中' },
      { owner: OWNER, now: new Date().toISOString() })
    const assignment = { id: 'a-1', state: 'ended' as const, mode: 'delegated' as const, createdAt: T0, endedAt: T0 }
    const ticket = {
      id: 'callback-ticket-1', title: 'callback ticket', decisionId: 'd-1',
      mandate: { strength: 'explicit' as const, policyVersion: 'p1', basis: { via: 'listed' as const }, actor: { source: 'qq', id: OWNER }, scope: `qq:private:${OWNER}` },
      channels: trigger.channel === undefined ? [] : [trigger.channel],
      assignments: [assignment], inputs: [], undelivered: [], createdAt: T0, updatedAt: T0,
      origin: { triggerId: trigger.id, triggerIds: [trigger.id] }, ledgerRevision: 1,
      ended: { at: T0, by: 'human' as const },
      execution: { backend: 'local' as const, project: 'alpha', directory: '/tmp/alpha', tier: 'workspace-write' as const,
        baseTier: 'workspace-write' as const, tierSource: 'global' as const, tierRevision: 't', projectRevision: 'p', name: 'alpha', assignment: '' },
    } as unknown as Ticket
    h.runtime.store.tickets.save(ticket)

    const wake = h.runtime as unknown as { wakeBrainForEvent(event: unknown): void }
    wake.wakeBrainForEvent({ type: 'ticket.ended', data: { ticketId: ticket.id } })
    let session: string | undefined
    await waitFor(() => {
      session = [...h.tools.keys()].find(id => h.tools.get(id)?.has('brain_progress_notify')
        && deliveries(h).some(call => call.sessionId === id && call.text.includes(`ended:${ticket.id}`)))
      return session !== undefined
    })
    const result = await runTool(h, session!, 'brain_progress_notify', {
      event_id: `ended:${ticket.id}:${T0}`,
      action: 'silent',
      workspace_update: { stage: '已收尾', summary: '回调顺手更新', next_step: '归档' },
    })
    expect(result).toMatchObject({ action: 'silent' })
    expect(h.runtime.store.get(KV.workspaces.record('alpha'))).toMatchObject({
      stage: '已收尾', summary: '回调顺手更新', nextStep: '归档', status: 'active',
    })
    expect(h.runtime.store.get(KV.workspaces.record('alpha'))?.recentTicketIds).toContain(ticket.id)
  })
})

describe('D10 audience-isolated ledger and cross-generation persistence', () => {
  it('shows only owner-private rows to private Brain turns and only that group’s rows to group turns', async () => {
    const h = await makeHost()
    upsertWorkspaceLedger(h.runtime.store, 'private-alpha', { title: '私密事项' }, { owner: OWNER, now: new Date().toISOString() })
    upsertWorkspaceLedger(h.runtime.store, 'group-beta', { title: '群事项' },
      { owner: OWNER, audience: 'group', groupId: GROUP, now: new Date().toISOString() })

    const privateBrain = await startBrain(h, qqPrivate('isolation-private', '看看我的事项'))
    const privatePrompt = promptOf(h, privateBrain)
    expect(privatePrompt).toContain('私密事项')
    expect(privatePrompt).not.toContain('群事项')

    const groupBrain = await startBrain(h, qqGroup('isolation-group', '@bot 看看群事项'))
    const groupPrompt = promptOf(h, groupBrain)
    expect(groupPrompt).toContain('群事项')
    expect(groupPrompt).not.toContain('私密事项')
  })

  it('does not inject the management owner private ledger into another member private Brain turn', async () => {
    const h = await makeHost()
    upsertWorkspaceLedger(h.runtime.store, 'private-alpha', { title: '私密事项' }, { owner: OWNER, now: new Date().toISOString() })
    const otherBrain = await startBrain(h, qqPrivate('other-private-view', '看看事项', OTHER))
    expect(promptOf(h, otherBrain)).not.toContain('私密事项')
  })

  it('writes a group accept progress card with the group audience and group id', async () => {
    const h = await makeHost()
    const root = h.runtime.store.settings().executor.projectsRoot
    mkdirSync(join(root, 'group-app'))
    h.runtime.settings.registerManagedProject('group-app', join(root, 'group-app'), 'test')
    // A group task goes to the owner's verified private channel, while the card itself keeps the group audience.
    const trigger: Trigger = { ...qqGroup('group-accept-card', '@bot 记录群项目进度'),
      privateChannel: { source: 'qq', thread: OWNER, address: { conversation_id: OWNER, kind: 'private' } } }
    const brain = await startBrain(h, trigger)
    expect(await runTool(h, brain, 'brain_decide', {
      trigger_id: trigger.id, kind: 'accept', title: '群项目', project: 'group-app',
      workspace_update: { title: '群项目进度', summary: '群里立项' },
    })).toMatchObject({ decision: 'accept' })
    endTurn(h, brain)
    expect(h.runtime.store.get(KV.workspaces.record('group-app'))).toMatchObject({
      kind: 'managed', audience: 'group', groupId: GROUP, title: '群项目进度', summary: '群里立项',
    })
  })

  it('keeps the ledger and progress card after a process restart (cross-generation durable)', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'myfish-ledger-restart-'))
    roots.push(directory)
    const first = await startRuntime(undefined, { directory, keep: true, local: true })
    first.runtime.setManagementOwnerIdSource(() => OWNER)
    first.runtime.setChannelPolicySource(() => ({ owner_ids: [OWNER], allowed_groups: [] }))
    upsertWorkspaceLedger(first.runtime.store, 'survivor', { title: '跨代事项', stage: '长期' },
      { owner: OWNER, now: new Date().toISOString() })
    await first.stop()

    const second = await startRuntime(undefined, { directory, keep: true, local: true })
    hosts.push(second)
    expect(second.runtime.store.get(KV.workspaces.record('survivor'))).toMatchObject({ title: '跨代事项', stage: '长期' })
    const listed = await second.runtime.listWorkspaces() as { workspaces: { slug: string; title: string }[] }
    expect(listed.workspaces.some(item => item.slug === 'survivor' && item.title === '跨代事项')).toBe(true)
  })
})
