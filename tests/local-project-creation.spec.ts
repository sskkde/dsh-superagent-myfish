import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startRuntime, feishu, type Host } from './fixtures/host.ts'
import { KV } from '../src/kv.ts'
import { SettingsSchema } from '../src/policy.ts'
import { localProjectRevision, localProjectsRevision } from '../src/app/local-projects.ts'
import { createManagedProjectDispatch, createProjectManagementIntake, type ProjectApprovalRecord } from '../src/router/project-management.ts'
import { createTierManagementIntake } from '../src/router/tier-management.ts'
import { tierRevision as tierRevisionOf } from '../src/app/local-tiers.ts'
import { createQqChannelHost, qqSourceKind } from '../src/channel/qq-channel.ts'
import { workerSessionId } from '../src/executor/dsh.ts'
import { UserError, type Trigger } from '../src/core/index.ts'

const OWNER = '10001'
const BOT = 90000
const GROUP = '20001'

let root: string
let host: Host | undefined
let sent: { conversation_id: string; text: string; client_msg_id: string }[]
let clock: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'myfish-project-create-'))
  sent = []
  clock = '2026-12-06T00:00:00.000Z'
})
afterEach(async () => { await host?.stop(); host = undefined; rmSync(root, { recursive: true, force: true }) })

const waitFor = async (predicate: () => boolean): Promise<void> => {
  await vi.waitFor(() => { expect(predicate()).toBe(true) }, { timeout: 8_000, interval: 20 })
}

async function makeHost(options: { projectsRoot?: string; localProjects?: Record<string, string> } = {}): Promise<Host> {
  host = await startRuntime(undefined, { local: true, ...(options.localProjects === undefined ? {} : { localProjects: options.localProjects }) })
  host.runtime.setCoreSource(() => ({
    revision: 'project-creation-stub',
    snapshot: (input: { role: 'brain' | 'dialogue'; audience: 'group' | 'private' | 'task'; at: string }) => ({
      revision: `stub-${input.role}-${input.audience}`, personaRevision: 'p1', diaryRevision: 'd1', moodRevision: 'm1', moodAsOf: null,
      audience: input.audience === 'group' ? 'group' as const : input.audience === 'private' ? 'owner_private' as const : 'task_private' as const,
      diary: [], sections: [],
    }),
    management: { parse: () => ({ ok: false as const, code: 'NOT_A_COMMAND' }), execute: async () => ({ ok: false as const, code: 'NOT_A_COMMAND' }) },
  }))
  host.runtime.setManagementOwnerIdSource(() => OWNER)
  host.runtime.setChannelPolicySource(() => ({ owner_ids: [OWNER], allowed_groups: [] }))
  const settings = host.runtime.store.settings()
  host.runtime.store.saveSettings(SettingsSchema.parse({ ...settings,
    policy: { ...settings.policy, sources: { ...settings.policy.sources, qq: { allowed: [{ id: OWNER, name: 'Owner' }] } } } }))
  if (options.projectsRoot !== undefined) {
    const current = host.runtime.store.settings()
    await host.runtime.settings.save('executor', { ...current.executor, projectsRoot: options.projectsRoot },
      host.runtime.store.blockRevision('executor'), 'panel')
  }
  const policy = () => ({ owner_ids: [OWNER], allowed_groups: [] as string[] })
  host.runtime.sources.register(qqSourceKind({
    sendViaBridge: async payload => { sent.push({ conversation_id: payload.conversation_id, text: payload.text, client_msg_id: payload.client_msg_id })
      return { status: 'sent' as const, message_id: `bridge-${sent.length}` } },
    policy,
  }) as never)
  return host
}

function qqPrivate(eventId: string, text: string, overrides: Partial<Trigger> = {}, owner = OWNER): Trigger {
  const id = `qq:v1:${BOT}:private:${owner}:${eventId}`
  const base: Trigger = {
    id, source: 'qq', threads: [{ source: 'qq', id: owner }], actor: { source: 'qq', id: owner },
    human: true, addressed: 'direct', at: new Date().toISOString(), text,
    channel: { source: 'qq', thread: owner, address: { conversation_id: owner, kind: 'private' } },
    meta: { event_key: id, source_event_id: eventId, bot_id: BOT, mentioned_bot: false, reply_to: null,
      injected: false, replayed: false, audience: { kind: 'owner_private' } },
  }
  return { ...base, ...overrides, meta: { ...base.meta, ...(overrides.meta ?? {}) } }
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

const deliveries = () => host!.deliveries.mock.calls.map(([call]) => call)
const promptOf = (sessionId: string) => deliveries().filter(call => call.sessionId === sessionId
  && (call.text.includes('Only decide listed trigger cards') || call.text.includes('A message reached the Router'))).at(-1)?.text ?? ''

function debugRoleOpen(h: Host, label: string, triggerId: string): void {
  const traces = h.runtime.store.keys('myfish:router:trace:').map(keyName => h.runtime.store.get<Record<string, unknown>>(keyName))
    .filter((value): value is Record<string, unknown> => value !== undefined)
    .sort((a, b) => String(a.at).localeCompare(String(b.at)))
  console.error(`DEBUG ${label}`, JSON.stringify({
    traces: traces.slice(-40), agents: [...h.agents.keys()],
    trigger: h.runtime.store.triggers.get(triggerId), disposition: h.runtime.store.triggers.disposition(triggerId),
    pending: h.runtime.store.keys('router-pending-triggers:').map(keyName => [keyName, h.runtime.store.get(keyName)]),
    admissions: h.runtime.store.keys('router-admission:').map(keyName => [keyName, h.runtime.store.get(keyName)]),
  }))
}

async function startBrain(h: Host, trigger: Trigger): Promise<string> {
  h.runtime.receive(trigger)
  h.runtime.afterReceive(trigger, { action: 'brain', reason: 'ADDRESSED', ticketId: null, needsClarification: false })
  try {
    await waitFor(() => [...h.tools.keys()].some(id => h.tools.get(id)?.has('brain_decide') && promptOf(id).includes(trigger.id)))
  } catch (error) {
    debugRoleOpen(h, `startBrain ${trigger.id}`, trigger.id)
    throw error
  }
  return [...h.tools.keys()].find(id => h.tools.get(id)?.has('brain_decide') && promptOf(id).includes(trigger.id))!
}

const endTurn = (session: string): void => { host!.agents.get(session)!.status = 'idle' }

function projectIntakeOf(h: Host, now?: () => string) {
  return createProjectManagementIntake({
    store: h.runtime.store, outbox: h.runtime.outbox, managementOwnerId: () => OWNER,
    deploymentMode: () => h.runtime.configured() ? h.runtime.deployment.mode : 'repository',
    processingPaused: () => h.runtime.processingPaused,
    policyEpoch: scope => h.runtime.admission.epoch(scope),
    sessionGeneration: logical => h.runtime.sessionGenerationOf(logical),
    createAndDispatch: createManagedProjectDispatch({
      registerManagedProject: (project, directory, approvalRef) => { h.runtime.settings.registerManagedProject(project, directory, approvalRef) },
      dispatchApprovedProjectTask: record => h.runtime.dispatchApprovedProjectTask(record),
    }),
    ...(now === undefined ? {} : { now }),
  })
}

const input = (text: string, overrides: Record<string, unknown> = {}) => ({ text, actorId: OWNER, channel: 'private' as const,
  conversationId: OWNER, ownerIds: [OWNER], human: true, sourceEventRef: `evt-${Math.random()}`, at: clock, ...overrides })

const latestCodeReceipt = (h: Host) => h.runtime.store.receipts.list().find(receipt => receipt.id.startsWith('project-code-'))
const codeOf = (text: string): string => { const match = /Project approval code: (\S+)/.exec(text); if (match === null) throw new Error('project code not found'); return match[1]! }
const hashOf = (code: string): string => createHash('sha256').update(code).digest('hex')
const recordOf = (h: Host, code: string): ProjectApprovalRecord | undefined => h.runtime.store.get(KV.projectApproval.request(hashOf(code)))

async function requestProject(h: Host, trigger: Trigger, project: string, extra: Record<string, unknown> = {}): Promise<{ brain: string; code: string; receiptText: string }> {
  const brain = await startBrain(h, trigger)
  const result = await h.runTool(brain, 'brain_decide', { trigger_id: trigger.id, kind: 'request_project', project,
    title: `Create ${project}`, scope: `Create ${project}`, ...extra })
  expect(result).toMatchObject({ decision: 'request_project', project, approval_sent: true })
  endTurn(brain)
  await h.runtime.idle()
  await h.runtime.outbox.sent()
  const receipt = latestCodeReceipt(h)
  if (receipt === undefined) throw new Error('project approval receipt missing')
  expect(receipt.text).toContain(`Project: ${project}`)
  return { brain, code: codeOf(receipt.text), receiptText: receipt.text }
}

describe('managed project creation: positive loop', () => {
  it('shows only names to Brain, sends a private one-time code, then creates, registers and dispatches the Worker', async () => {
    const h = await makeHost({ projectsRoot: root })
    const trigger = qqPrivate('create-1', '请新建一个应用项目')
    const brain = await startBrain(h, trigger)
    const prompt = promptOf(brain)
    expect(prompt).toContain('registered_projects: []')
    expect(prompt).toContain('"can_create_project":true')
    expect(prompt).not.toContain(root)
    const decided = await h.runTool(brain, 'brain_decide', { trigger_id: trigger.id, kind: 'request_project',
      project: 'new-app', title: '创建新应用', scope: '创建应用骨架' })
    expect(decided).toMatchObject({ decision: 'request_project', project: 'new-app', approval_sent: true })
    expect(existsSync(join(root, 'new-app'))).toBe(false)
    expect(h.runtime.store.tickets.list()).toHaveLength(0)
    endTurn(brain)
    await h.runtime.idle()
    await h.runtime.outbox.sent()
    const receipt = latestCodeReceipt(h)!
    expect(receipt.text).toContain('Project approval code:')
    expect(receipt.text).toContain(join(realpathRoot(), 'new-app'))
    expect(sent.some(item => item.conversation_id === OWNER && item.text.includes('Project approval code:'))).toBe(true)
    const code = codeOf(receipt.text)
    const intake = projectIntakeOf(h)
    expect(await intake.handle(input(`project code ${code}`))).toMatchObject({ kind: 'receipt', result: { ok: true, project: 'new-app' } })
    await h.runtime.idle()
    await h.runtime.outbox.sent()
    const target = join(realpathRoot(), 'new-app')
    expect(existsSync(target)).toBe(true)
    expect(h.runtime.store.settings().executor.localProjects['new-app']).toBe(target)
    const tickets = h.runtime.store.tickets.list()
    expect(tickets).toHaveLength(1)
    const ticket = tickets[0]!
    expect(ticket.execution).toMatchObject({ backend: 'local', project: 'new-app', directory: target })
    expect(ticket.assignments[0]?.mode).toBe('delegated')
    await waitFor(() => h.agents.has(workerSessionId(ticket.id, ticket.assignments[0]!.id)))
    expect(h.runtime.store.receipts.list().some(item => item.id.startsWith('project-done-'))).toBe(true)
    expect(h.runtime.store.settingsHistory(1)[0]?.source).toBe('system')
  })

  function realpathRoot(): string { return realpathSync(root) }
})

describe('managed project creation: existing projects stay valid', () => {
  it('keeps running new-format and legacy full-registry tickets working when another project is added, while a real mapping change still fails closed', async () => {
    const dirA = join(root, 'registered-a'), dirB = join(root, 'registered-b'), dirC = join(root, 'registered-c')
    mkdirSync(dirA); mkdirSync(dirB); mkdirSync(dirC)
    const h = await makeHost({ projectsRoot: root, localProjects: { demo: dirA } })
    const { ticket } = await h.acceptedTicket(feishu('801', '@bot local task'), { project: 'demo' })
    expect(ticket.execution?.projectRevision).toBe(localProjectRevision('demo', realpathSync(dirA)))
    const settings = h.runtime.store.settings()
    await h.runtime.settings.save('executor', { ...settings.executor, maxWorkers: 10, localProjects: { ...settings.executor.localProjects, other: dirB } },
      h.runtime.store.blockRevision('executor'), 'panel')

    const newer = { ...ticket, id: 'a'.repeat(32), inputs: [], undelivered: [],
      assignments: [{ ...ticket.assignments[0]!, id: 'b'.repeat(32), state: 'pending' as const, report: undefined }] }
    h.runtime.store.tickets.save(newer)
    h.runtime.executor.start(newer, newer.assignments[0]!)
    await h.runtime.idle()
    expect(h.runtime.store.tickets.get(newer.id)!.assignments[0]!.state).toBe('running')

    const legacy = { ...newer, id: 'c'.repeat(32), execution: { ...newer.execution!,
      projectRevision: localProjectsRevision({ demo: realpathSync(dirA) }) },
      assignments: [{ ...newer.assignments[0]!, id: 'd'.repeat(32) }] }
    h.runtime.store.tickets.save(legacy)
    h.runtime.executor.start(legacy, legacy.assignments[0]!)
    await h.runtime.idle()
    expect(h.runtime.store.tickets.get(legacy.id)!.assignments[0]!.state).toBe('running')

    const changed = h.runtime.store.settings()
    await h.runtime.settings.save('executor', { ...changed.executor, localProjects: { demo: dirC, other: dirB } },
      h.runtime.store.blockRevision('executor'), 'panel')
    const mapped = { ...newer, id: 'e'.repeat(32), assignments: [{ ...newer.assignments[0]!, id: 'f'.repeat(32) }] }
    h.runtime.store.tickets.save(mapped)
    h.runtime.executor.start(mapped, mapped.assignments[0]!)
    await h.runtime.idle()
    expect(h.runtime.store.tickets.get(mapped.id)!.assignments[0]!.report).toMatchObject({ state: 'failed',
      summary: expect.stringContaining('registration of project demo changed') })
  })
})

describe('managed project creation: cancel and one-time code negatives', () => {
  it('cancels a pending request and refuses its code afterwards without creating anything', async () => {
    const h = await makeHost({ projectsRoot: root })
    const { code } = await requestProject(h, qqPrivate('cancel-1', '新建项目'), 'cancel-me')
    const intake = projectIntakeOf(h)
    expect(await intake.handle(input(`project cancel ${code}`))).toMatchObject({ kind: 'receipt', result: { ok: true, cancelled: true } })
    expect(recordOf(h, code)?.revokedAt).not.toBeNull()
    expect(await intake.handle(input(`project code ${code}`))).toMatchObject({ kind: 'refused', code: 'PROJECT_CODE_REVOKED' })
    expect(existsSync(join(root, 'cancel-me'))).toBe(false)
    expect(h.runtime.store.tickets.list()).toHaveLength(0)
  })

  it('consumes a code exactly once and rejects replay and unknown codes', async () => {
    const h = await makeHost({ projectsRoot: root })
    const { code } = await requestProject(h, qqPrivate('replay-1', '新建项目'), 'replay-me')
    const intake = projectIntakeOf(h)
    expect(await intake.handle(input(`project code ${code}`))).toMatchObject({ kind: 'receipt', result: { ok: true } })
    await h.runtime.idle()
    expect(await intake.handle(input(`project code ${code}`))).toMatchObject({ kind: 'refused', code: 'PROJECT_CODE_CONSUMED' })
    expect(await intake.handle(input('project code not-a-code'))).toMatchObject({ kind: 'refused', code: 'PROJECT_CODE_UNKNOWN' })
    expect(h.runtime.store.tickets.list()).toHaveLength(1)
  })

  it('rejects an expired code after five minutes', async () => {
    const h = await makeHost({ projectsRoot: root })
    const { code } = await requestProject(h, qqPrivate('expired-1', '新建项目'), 'expired-me')
    const intake = projectIntakeOf(h, () => new Date(Date.now() + 6 * 60 * 1000).toISOString())
    expect(await intake.handle(input(`project code ${code}`))).toMatchObject({ kind: 'refused', code: 'PROJECT_CODE_EXPIRED' })
    expect(existsSync(join(root, 'expired-me'))).toBe(false)
    expect(h.runtime.store.tickets.list()).toHaveLength(0)
  })

  it('never consumes a code from another person, a group, a non-human event, or a tier command', async () => {
    const h = await makeHost({ projectsRoot: root })
    const { code } = await requestProject(h, qqPrivate('forward-1', '新建项目'), 'forward-me')
    const intake = projectIntakeOf(h)
    expect(await intake.handle(input(`project code ${code}`, { actorId: 'someone-else' }))).toBeUndefined()
    expect(await intake.handle(input(`project code ${code}`, { channel: 'group' }))).toBeUndefined()
    expect(await intake.handle(input(`project code ${code}`, { human: false }))).toBeUndefined()
    const tier = createTierManagementIntake({
      store: h.runtime.store, outbox: h.runtime.outbox, managementOwnerId: () => OWNER,
      tierRevision: () => tierRevisionOf(h.runtime.store.settings().executor.defaultTier),
      deploymentMode: () => 'local', currentGlobalTier: () => h.runtime.store.settings().executor.defaultTier,
      applyGlobalTier: async () => ({ ok: true }), applyTicketTier: async () => ({ ok: true }),
    })
    expect(await tier.handle(input(`tier code ${code}`))).toMatchObject({ kind: 'refused', code: 'TIER_CODE_UNKNOWN' })
    expect(recordOf(h, code)?.consumedAt).toBeNull()
    expect(await intake.handle(input(`project code ${code}`))).toMatchObject({ kind: 'receipt', result: { ok: true } })
  })

  it('rejects invalid project subcommands and hands non-project text to ordinary routing', async () => {
    const h = await makeHost({ projectsRoot: root })
    const intake = projectIntakeOf(h)
    expect(await intake.handle(input('project'))).toMatchObject({ kind: 'refused', code: 'PROJECT_INVALID_COMMAND' })
    expect(await intake.handle(input('project wat'))).toMatchObject({ kind: 'refused', code: 'PROJECT_INVALID_COMMAND' })
    expect(await intake.handle(input('project code'))).toMatchObject({ kind: 'refused', code: 'PROJECT_INVALID_COMMAND' })
    expect(await intake.handle(input('hello'))).toBeUndefined()
  })
})

describe('managed project creation: Brain-side safety', () => {
  it('is disabled when projectsRoot is empty and for group or non-owner private messages', async () => {
    const disabled = await makeHost()
    const privateTrigger = qqPrivate('disabled-private', '新建项目')
    const disabledBrain = await startBrain(disabled, privateTrigger)
    expect(promptOf(disabledBrain)).toContain('"can_create_project":false')
    expect(await disabled.runTool(disabledBrain, 'brain_decide', { trigger_id: privateTrigger.id, kind: 'request_project', project: 'nope' }))
      .toMatchObject({ refused: 'Project creation is not available for this message' })
    endTurn(disabledBrain)
    await disabled.runtime.idle()
    expect(disabled.runtime.store.receipts.list().some(item => item.id.startsWith('project-code-'))).toBe(false)
    await disabled.stop()
    host = undefined

    const h = await makeHost({ projectsRoot: root })
    const groupTrigger = qqGroup('group-1', '新建项目')
    const groupBrain = await startBrain(h, groupTrigger)
    expect(promptOf(groupBrain)).toContain('"can_create_project":false')
    expect(await h.runTool(groupBrain, 'brain_decide', { trigger_id: groupTrigger.id, kind: 'request_project', project: 'group-app' }))
      .toMatchObject({ refused: 'Project creation is not available for this message' })
    endTurn(groupBrain)
    const other = qqPrivate('other-1', '新建项目', { actor: { source: 'qq', id: 'someone-else' } })
    const otherBrain = await startBrain(h, other)
    expect(promptOf(otherBrain)).toContain('"can_create_project":false')
    expect(await h.runTool(otherBrain, 'brain_decide', { trigger_id: other.id, kind: 'request_project', project: 'other-app' }))
      .toMatchObject({ refused: 'Project creation is not available for this message' })
    endTurn(otherBrain)
    await h.runtime.idle()
    expect(h.runtime.store.receipts.list().some(item => item.id.startsWith('project-code-'))).toBe(false)
  }, 20_000)

  it('refuses invalid names through the tool schema', async () => {
    const h = await makeHost({ projectsRoot: root })
    const trigger = qqPrivate('invalid-name-1', '新建项目')
    const brain = await startBrain(h, trigger)
    for (const project of ['Bad', 'has/slash', '../escape', 'a'.repeat(65), '']) {
      await expect(h.runTool(brain, 'brain_decide', { trigger_id: trigger.id, kind: 'request_project', project })).rejects.toThrow()
    }
    endTurn(brain)
    await h.runtime.idle()
    expect(h.runtime.store.receipts.list().some(item => item.id.startsWith('project-code-'))).toBe(false)
  })

  it('refuses already registered names and existing disk targets (directory, file, symlink)', async () => {
    const demo = join(root, 'registered-demo')
    mkdirSync(demo)
    const h = await makeHost({ projectsRoot: root, localProjects: { demo } })
    mkdirSync(join(root, 'taken'))
    writeFileSync(join(root, 'afile'), 'x')
    symlinkSync(join(root, 'taken'), join(root, 'alink'), 'dir')
    for (const project of ['demo', 'taken', 'afile', 'alink']) {
      const trigger = qqPrivate(`existing-${project}`, '新建项目')
      const brain = await startBrain(h, trigger)
      const result = await h.runTool(brain, 'brain_decide', { trigger_id: trigger.id, kind: 'request_project', project })
      expect(result.refused).toBe(project === 'demo' ? 'Project is already registered' : 'Project target is unavailable')
      endTurn(brain)
    }
    await h.runtime.idle()
    expect(h.runtime.store.receipts.list().some(item => item.id.startsWith('project-code-'))).toBe(false)
  })
})

describe('managed project creation: stale wait and directory races', () => {
  it('refuses the code when projectsRoot changes while waiting', async () => {
    const h = await makeHost({ projectsRoot: root })
    const { code } = await requestProject(h, qqPrivate('root-change-1', '新建项目'), 'root-change')
    const other = join(root, 'other-root'); mkdirSync(other)
    const settings = h.runtime.store.settings()
    await h.runtime.settings.save('executor', { ...settings.executor, projectsRoot: other }, h.runtime.store.blockRevision('executor'), 'panel')
    const intake = projectIntakeOf(h)
    expect(await intake.handle(input(`project code ${code}`))).toMatchObject({ kind: 'refused', code: 'PROJECT_PROJECTS_ROOT_CHANGED' })
    expect(existsSync(join(root, 'root-change'))).toBe(false)
    expect(existsSync(join(other, 'root-change'))).toBe(false)
    expect(h.runtime.store.tickets.list()).toHaveLength(0)
  })

  it('refuses a target created externally while waiting', async () => {
    const h = await makeHost({ projectsRoot: root })
    const { code } = await requestProject(h, qqPrivate('race-1', '新建项目'), 'race-me')
    mkdirSync(join(root, 'race-me'))
    const intake = projectIntakeOf(h)
    expect(await intake.handle(input(`project code ${code}`))).toMatchObject({ kind: 'refused', code: 'PROJECT_TARGET_EXISTS' })
    expect(h.runtime.store.settings().executor.localProjects['race-me']).toBeUndefined()
    expect(h.runtime.store.tickets.list()).toHaveLength(0)
  })

  it('revokes a pending code when the deployer conversation is revoked', async () => {
    const h = await makeHost({ projectsRoot: root })
    const { code } = await requestProject(h, qqPrivate('revoke-1', '新建项目'), 'revoke-me')
    h.runtime.revokeSourceScope(`qq:private:${OWNER}`, 'test owner revocation')
    expect(recordOf(h, code)?.revokedAt).not.toBeNull()
    const intake = projectIntakeOf(h)
    expect(await intake.handle(input(`project code ${code}`))).toMatchObject({ kind: 'refused', code: 'PROJECT_CODE_REVOKED' })
    expect(existsSync(join(root, 'revoke-me'))).toBe(false)
    expect(h.runtime.store.tickets.list()).toHaveLength(0)
  })

  it('marks the approval burned when the directory is created but automatic dispatch fails', async () => {
    const h = await makeHost({ projectsRoot: root })
    const { code } = await requestProject(h, qqPrivate('burn-1', '新建项目'), 'burn-me')
    const spy = vi.spyOn(h.runtime.engine, 'decide').mockImplementationOnce(() => { throw new UserError('localProjectUnknown', { project: 'burn-me' }) })
    try {
      const intake = projectIntakeOf(h)
      expect(await intake.handle(input(`project code ${code}`))).toMatchObject({ kind: 'receipt', result: { ok: false, code: 'localProjectUnknown', stage: 'dispatch', burned: true } })
      expect(existsSync(join(root, 'burn-me'))).toBe(true)
      expect(h.runtime.store.settings().executor.localProjects['burn-me']).toBe(join(root, 'burn-me'))
      const record = recordOf(h, code)
      expect(record?.burnedAt).toBeTruthy()
      expect(record?.failure).toBe('dispatch:localProjectUnknown')
      expect(await intake.handle(input(`project code ${code}`))).toMatchObject({ kind: 'refused', code: 'PROJECT_CODE_CONSUMED' })
      expect(h.runtime.store.tickets.list()).toHaveLength(0)
    } finally { spy.mockRestore() }
  })
})

describe('managed project creation: QQ management interception', () => {
  it('consumes project commands at the trusted intake before ordinary management and routing', async () => {
    const { Store } = await import('../src/app/store.ts')
    const store = new Store(join(root, 'qq-project.sqlite'), () => {})
    const project = { handle: async () => ({ kind: 'receipt' as const, command_id: 'project-1', result: { ok: true } }) }
    const ordinary = { handle: async () => ({ kind: 'receipt' as const, command_id: 'ordinary-1', result: {} }) } as never
    const received: string[] = []
    const channel = createQqChannelHost({ store, receive: trigger => { received.push(trigger.id); return 'stored' as const },
      policy: () => ({ owner_ids: [OWNER], allowed_groups: [] }), transportToken: () => 'project-token',
      sendViaBridge: async () => ({ status: 'sent' as const }), projectManagement: project, myFishManagement: ordinary })
    const auth = channel.authenticateTransport('project-token', BOT)
    if (!auth.ok) throw new Error('auth failed')
    const receipt = await channel.handler({ schema_version: 1, source: 'qq', bot_id: BOT, channel: 'private', conversation_id: OWNER,
      source_event_id: 'evt-project-host', event_key: `qq:v1:${BOT}:private:${OWNER}:evt-project-host`, actor: { id: OWNER, display_name: 'owner' },
      content: { text: 'project code abc' }, signals: { injected: false, replayed: false, mentioned_bot: false, reply_to: null },
      received_at_ms: 1_700_000_000_000 }, { session_id: auth.session_id })
    expect(receipt).toMatchObject({ status: 'accepted', management: { kind: 'receipt', command_id: 'project-1' } })
    expect(received).toHaveLength(0)
    store.close()
  })
})
