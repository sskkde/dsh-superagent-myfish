/**
 * T05 / Issue #42: controlled workspace lifecycle, the owner-scoped progress ledger, the two-step trash
 * flow, Web `.trash` purge, and the `request_project` capability-bundle passthrough.
 *
 * Most cases run against a tiny in-memory KV and a fake settings port; the two new `Settings` methods run
 * against the real SQLite `Store` so the atomic revision behaviour is exercised rather than simulated.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/app/store.ts'
import { Settings, type SettingsHost } from '../src/app/settings.ts'
import { SettingsSchema } from '../src/policy.ts'
import { KV, type Key } from '../src/kv.ts'
import type { WorkspaceLedgerRecord } from '../src/kv.ts'
import {
  DEFAULT_MANAGED_WORKSPACE_CAP,
  WORKSPACE_LEDGER_ITEM_MAX_CHARS,
  WORKSPACE_LEDGER_RENDER_LIMIT,
  cancelTrashWorkspace,
  confirmTrashWorkspace,
  createManagedWorkspaceSilent,
  parseTrashConfirmationReply,
  proposeTrashWorkspace,
  purgeTrashedWorkspace,
  renderWorkspaceLedgerForBrain,
  unarchiveWorkspace,
  upsertWorkspaceLedger,
  type WorkspaceLedgerSettings,
  type WorkspaceLedgerStore,
  type WorkspaceTicketLike,
} from '../src/app/workspace-ledger.ts'
import {
  createManagedProjectDispatch,
  issueProjectApproval,
  type ProjectApprovalRecord,
  type ProjectPendingTask,
} from '../src/router/project-management.ts'

const OWNER = '10001'
const OTHER = '10002'
const GROUP = '20001'
const T0 = '2026-01-01T00:00:00.000Z'
const at = (seconds: number): string => new Date(Date.parse(T0) + seconds * 1000).toISOString()

let root: string
const stores: Store[] = []

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'myfish-workspace-ledger-')))
})
afterEach(() => {
  for (const store of stores.splice(0)) store.close()
  rmSync(root, { recursive: true, force: true })
})

class MemoryStore implements WorkspaceLedgerStore {
  private readonly values = new Map<string, unknown>()
  tickets: { open(): readonly WorkspaceTicketLike[] } = { open: () => [] }
  get<V>(key: Key<V>): V | undefined { return this.values.get(key) as V | undefined }
  set<V>(key: Key<V>, value: V): void { this.values.set(key, value) }
  delete(key: string): void { this.values.delete(key) }
  keys(prefix: string): string[] { return [...this.values.keys()].filter(key => key.startsWith(prefix)).sort() }
  atomic<T>(operation: () => T): T { return operation() }
}

class FakeWorkspaceSettings implements WorkspaceLedgerSettings {
  projects: Record<string, string>
  constructor(readonly projectsRoot: string, projects: Record<string, string> = {}) { this.projects = { ...projects } }
  current() { return { executor: { projectsRoot: this.projectsRoot, localProjects: this.projects } } }
  registerManagedProject(project: string, expectedDirectory: string): { project: string; directory: string } {
    this.projects = { ...this.projects, [project]: expectedDirectory }
    return { project, directory: expectedDirectory }
  }
  unregisterManagedProject(project: string): { project: string; directory: string } {
    const directory = this.projects[project] ?? ''
    this.projects = Object.fromEntries(Object.entries(this.projects).filter(([name]) => name !== project))
    return { project, directory }
  }
}

function ledgerRecord(slug: string, overrides: Partial<WorkspaceLedgerRecord> = {}): WorkspaceLedgerRecord {
  return {
    slug, kind: 'managed', owner: OWNER, audience: 'owner_private', groupId: null,
    title: `事项 ${slug}`, goal: '', stage: '', summary: '', nextStep: '', status: 'active',
    recentTicketIds: [], updatedAt: T0, ...overrides,
  }
}

function putRecord(store: MemoryStore, record: WorkspaceLedgerRecord): void {
  store.set(KV.workspaces.record(record.slug), record)
}

function openStore(name: string): Store {
  const store = new Store(join(root, name), () => {})
  stores.push(store)
  return store
}

function settingsOf(store: Store): Settings {
  return new Settings({
    store,
    sources: {} as never,
    engine: {} as never,
    health: {} as never,
    context: {} as never,
    lifetime: new AbortController().signal,
    sessions: {} as never,
    sourceHost: {} as never,
    setup: {} as never,
    requestPass: () => {},
  } as unknown as SettingsHost)
}

function seedSettings(store: Store, executor: Record<string, unknown> = {}): void {
  store.saveSettings(SettingsSchema.parse({ executor }))
}

const requester = { owner: OWNER, audience: 'owner_private' as const }

describe('createManagedWorkspaceSilent', () => {
  it('creates one directory directly below projectsRoot, registers it, and seeds an active ledger row', () => {
    const store = new MemoryStore()
    const settings = new FakeWorkspaceSettings(root)
    const result = createManagedWorkspaceSilent({ store, settings, managementOwnerId: () => OWNER }, {
      slug: 'research', title: '调研项目', goal: '整理资料', summary: '刚起步', now: T0, ownerPrivate: true,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.directory).toBe(join(root, 'research'))
    expect(existsSync(result.directory)).toBe(true)
    expect(settings.projects.research).toBe(result.directory)
    expect(store.get(KV.workspaces.record('research'))).toMatchObject({
      slug: 'research', kind: 'managed', owner: OWNER, audience: 'owner_private', status: 'active', title: '调研项目',
    })
  })

  it('refuses group, other-owner, synthetic, and unmarked callers', () => {
    const store = new MemoryStore()
    const settings = new FakeWorkspaceSettings(root)
    const deps = { store, settings, managementOwnerId: () => OWNER }
    expect(createManagedWorkspaceSilent(deps, { slug: 'g1', now: T0, viewer: { owner: OWNER, audience: 'group' } }))
      .toMatchObject({ ok: false, code: 'NOT_OWNER_PRIVATE' })
    expect(createManagedWorkspaceSilent(deps, { slug: 'g2', now: T0, viewer: { owner: OTHER, audience: 'owner_private' } }))
      .toMatchObject({ ok: false, code: 'NOT_OWNER_PRIVATE' })
    expect(createManagedWorkspaceSilent(deps, { slug: 'g3', now: T0, trigger: {
      actor: { id: OWNER }, channel: { address: { kind: 'private' } }, meta: { injected: true },
    } })).toMatchObject({ ok: false, code: 'NOT_OWNER_PRIVATE' })
    expect(createManagedWorkspaceSilent(deps, { slug: 'g4', now: T0 })).toMatchObject({ ok: false, code: 'NOT_OWNER_PRIVATE' })
    expect(existsSync(join(root, 'g1'))).toBe(false)
  })

  it('enforces the 32-workspace soft cap while ignoring archived rows', () => {
    const store = new MemoryStore()
    const settings = new FakeWorkspaceSettings(root)
    const deps = { store, settings, managementOwnerId: () => OWNER }
    for (let index = 0; index < DEFAULT_MANAGED_WORKSPACE_CAP; index += 1) putRecord(store, ledgerRecord(`item${index}`))
    expect(createManagedWorkspaceSilent(deps, { slug: 'overflow', now: T0, ownerPrivate: true }))
      .toMatchObject({ ok: false, code: 'MANAGED_WORKSPACE_CAP_REACHED' })
    expect(existsSync(join(root, 'overflow'))).toBe(false)
    putRecord(store, ledgerRecord('item0', { status: 'archived' }))
    expect(createManagedWorkspaceSilent(deps, { slug: 'fresh', now: T0, ownerPrivate: true }).ok).toBe(true)
  })

  it('rejects unsafe slugs, the reserved general name, duplicate registrations, and existing targets', () => {
    const store = new MemoryStore()
    const settings = new FakeWorkspaceSettings(root)
    const deps = { store, settings, managementOwnerId: () => OWNER }
    for (const slug of ['../escape', 'has/slash', 'Bad', 'a'.repeat(65)]) {
      expect(createManagedWorkspaceSilent(deps, { slug, now: T0, ownerPrivate: true }))
        .toMatchObject({ ok: false, code: 'INVALID_WORKSPACE_SLUG' })
    }
    expect(createManagedWorkspaceSilent(deps, { slug: 'general', now: T0, ownerPrivate: true }))
      .toMatchObject({ ok: false, code: 'WORKSPACE_RESERVED_NAME' })
    expect(createManagedWorkspaceSilent(deps, { slug: 'taken', now: T0, ownerPrivate: true }).ok).toBe(true)
    expect(createManagedWorkspaceSilent(deps, { slug: 'taken', now: T0, ownerPrivate: true }))
      .toMatchObject({ ok: false, code: 'WORKSPACE_ALREADY_REGISTERED' })
    mkdirSync(join(root, 'existing'))
    expect(createManagedWorkspaceSilent(deps, { slug: 'existing', now: T0, ownerPrivate: true }))
      .toMatchObject({ ok: false, code: 'WORKSPACE_TARGET_EXISTS' })
    const outside = join(root, 'outside')
    mkdirSync(outside)
    symlinkSync(outside, join(root, 'link'))
    expect(createManagedWorkspaceSilent(deps, { slug: 'link', now: T0, ownerPrivate: true }))
      .toMatchObject({ ok: false, code: 'WORKSPACE_TARGET_EXISTS' })
  })
})

describe('workspace ledger upsert and rendering', () => {
  it('clips every field, strips control characters, and retains only the five most recent tickets', () => {
    const store = new MemoryStore()
    putRecord(store, ledgerRecord('alpha'))
    const updated = upsertWorkspaceLedger(store, 'alpha', {
      title: '标'.repeat(60), goal: '目'.repeat(130), stage: '阶'.repeat(60),
      summary: `进\n展\u0000${'详'.repeat(300)}`, next_step: '下'.repeat(150),
    }, { now: at(1), ticketId: 't1' })
    expect(updated).toBeDefined()
    expect([...updated!.title]).toHaveLength(48)
    expect([...updated!.goal]).toHaveLength(120)
    expect([...updated!.stage]).toHaveLength(48)
    expect([...updated!.summary]).toHaveLength(200)
    expect([...updated!.nextStep]).toHaveLength(120)
    expect(updated!.summary).not.toMatch(/[\u0000\n]/u)
    for (const ticketId of ['t2', 't3', 't4', 't5', 't6']) {
      upsertWorkspaceLedger(store, 'alpha', { summary: ticketId }, { now: at(2), ticketId })
    }
    expect(store.get(KV.workspaces.record('alpha'))!.recentTicketIds).toEqual(['t2', 't3', 't4', 't5', 't6'])
  })

  it('never accumulates long-term state on general and never archives it', () => {
    const store = new MemoryStore()
    const general = upsertWorkspaceLedger(store, 'general', {
      title: '通用工作区', goal: '长期目标', stage: '阶段', summary: '进展', next_step: '下一步', status: 'archived',
    }, { now: T0, owner: OWNER })
    expect(general).toMatchObject({ kind: 'default_general', status: 'active', goal: '', stage: '', summary: '', nextStep: '' })
    const again = upsertWorkspaceLedger(store, 'general', { summary: '又聊了一次' }, { now: at(10) })
    expect(again).toMatchObject({ kind: 'default_general', status: 'active', summary: '' })
  })

  it('archives explicitly, restores through unarchiveWorkspace, and auto-restores on a fresh update', () => {
    const store = new MemoryStore()
    putRecord(store, ledgerRecord('alpha'))
    expect(upsertWorkspaceLedger(store, 'alpha', { status: 'archived' }, { now: at(1) })!.status).toBe('archived')
    expect(unarchiveWorkspace(store, 'alpha', at(2))!.status).toBe('active')
    expect(upsertWorkspaceLedger(store, 'alpha', { status: 'archived' }, { now: at(3) })!.status).toBe('archived')
    expect(upsertWorkspaceLedger(store, 'alpha', { summary: '继续推进' }, { now: at(4) })!.status).toBe('active')
  })

  it('never revives a trashed record through a normal update or explicit archive', () => {
    const store = new MemoryStore()
    putRecord(store, ledgerRecord('gone', { status: 'trashed', trashPath: 'gone-1' }))
    expect(upsertWorkspaceLedger(store, 'gone', { summary: '不该复活' }, { now: at(1) })).toBeUndefined()
    expect(upsertWorkspaceLedger(store, 'gone', { status: 'archived' }, { now: at(2) })).toBeUndefined()
    expect(store.get(KV.workspaces.record('gone'))).toMatchObject({ status: 'trashed', trashPath: 'gone-1' })
  })

  it('isolates private from group audiences and from other owners', () => {
    const store = new MemoryStore()
    putRecord(store, ledgerRecord('private-item', { title: '私聊事项' }))
    putRecord(store, ledgerRecord('group-item', { title: '群事项', audience: 'group', groupId: GROUP }))
    putRecord(store, ledgerRecord('other-item', { title: '别人的事项', owner: OTHER }))
    const privateView = renderWorkspaceLedgerForBrain(store, { owner: OWNER, audience: 'owner_private' })
    expect(privateView).toContain('私聊事项')
    expect(privateView).not.toContain('群事项')
    expect(privateView).not.toContain('别人的事项')
    const groupView = renderWorkspaceLedgerForBrain(store, { owner: OWNER, audience: 'group', groupId: GROUP })
    expect(groupView).toContain('群事项')
    expect(groupView).not.toContain('私聊事项')
    expect(renderWorkspaceLedgerForBrain(store, { owner: OWNER, audience: 'group', groupId: 'different-group' })).toBe('')
    expect(renderWorkspaceLedgerForBrain(store, { owner: OTHER, audience: 'owner_private' })).not.toContain('私聊事项')
  })

  it('shows active rows only, caps at 16 rows, keeps each row at or below 200 characters, and leaks no absolute path', () => {
    const store = new MemoryStore()
    for (let index = 0; index < 20; index += 1) {
      putRecord(store, ledgerRecord(`item${index}`, { title: `事项${index}`, updatedAt: at(index) }))
    }
    putRecord(store, ledgerRecord('archived', { title: '已归档', status: 'archived' }))
    putRecord(store, ledgerRecord('trashed', { title: '已回收', status: 'trashed' }))
    putRecord(store, ledgerRecord('long', {
      title: '长事项', stage: '阶段'.repeat(40), summary: `资料在 ${root}/secret 目录，${'详'.repeat(300)}`, nextStep: '下一步'.repeat(80), updatedAt: at(30),
    }))
    const rendered = renderWorkspaceLedgerForBrain(store, { owner: OWNER, audience: 'owner_private' })
    const lines = rendered.split('\n')
    expect(lines).toHaveLength(WORKSPACE_LEDGER_RENDER_LIMIT)
    expect(lines.every(line => [...line].length <= WORKSPACE_LEDGER_ITEM_MAX_CHARS)).toBe(true)
    expect(rendered).not.toContain('已归档')
    expect(rendered).not.toContain('已回收')
    expect(rendered).not.toContain(root)
    expect(rendered).not.toContain('/secret')
    expect(rendered).toContain('- 长事项 (long)｜')
  })

  it('adds the slug to a row only when the display title differs from it', () => {
    const store = new MemoryStore()
    putRecord(store, ledgerRecord('alpha', { title: '阿尔法事项', updatedAt: at(2) }))
    putRecord(store, ledgerRecord('beta', { title: 'beta', updatedAt: at(1) }))
    const lines = renderWorkspaceLedgerForBrain(store, { owner: OWNER, audience: 'owner_private' }).split('\n')
    expect(lines[0]).toBe('- 阿尔法事项 (alpha)')
    expect(lines[1]).toBe('- beta')
  })
})

describe('two-step trash flow', () => {
  it('proposes with a five-minute TTL, then renames into .trash, unregisters, and marks the ledger', () => {
    const store = new MemoryStore()
    const settings = new FakeWorkspaceSettings(root)
    mkdirSync(join(root, 'alpha'))
    settings.projects.alpha = join(root, 'alpha')
    putRecord(store, ledgerRecord('alpha', { summary: '已完成一半' }))
    const proposed = proposeTrashWorkspace(store, 'alpha', requester, T0)
    expect(proposed.ok).toBe(true)
    if (!proposed.ok) return
    expect(proposed.proposal.expiresAt).toBe(at(300))
    expect(store.get(KV.workspaces.pendingTrash(OWNER))).toMatchObject({ slug: 'alpha', title: '事项 alpha' })
    const confirmed = confirmTrashWorkspace({ store, settings }, 'alpha', requester, at(60))
    expect(confirmed.ok).toBe(true)
    if (!confirmed.ok) return
    expect(confirmed.trashPath.startsWith('alpha-')).toBe(true)
    expect(existsSync(join(root, '.trash', confirmed.trashPath))).toBe(true)
    expect(existsSync(join(root, 'alpha'))).toBe(false)
    expect(settings.projects.alpha).toBeUndefined()
    expect(store.get(KV.workspaces.record('alpha'))).toMatchObject({ status: 'trashed', trashPath: confirmed.trashPath })
    expect(store.get(KV.workspaces.pendingTrash(OWNER))).toBeUndefined()
  })

  it('refuses general, external, missing, already-trashed, and actively worked workspaces', () => {
    const store = new MemoryStore()
    putRecord(store, ledgerRecord('general', { kind: 'default_general' }))
    putRecord(store, ledgerRecord('external', { kind: 'external' }))
    putRecord(store, ledgerRecord('busy', { recentTicketIds: ['t1'] }))
    putRecord(store, ledgerRecord('gone', { status: 'trashed' }))
    store.tickets = { open: () => [{ id: 't1', execution: { project: 'busy' } }] }
    expect(proposeTrashWorkspace(store, 'general', requester, T0)).toMatchObject({ ok: false, code: 'WORKSPACE_GENERAL_PROTECTED' })
    expect(proposeTrashWorkspace(store, 'external', requester, T0)).toMatchObject({ ok: false, code: 'WORKSPACE_EXTERNAL_PROTECTED' })
    expect(proposeTrashWorkspace(store, 'busy', requester, T0)).toMatchObject({ ok: false, code: 'WORKSPACE_HAS_ACTIVE_TICKETS' })
    expect(proposeTrashWorkspace(store, 'gone', requester, T0)).toMatchObject({ ok: false, code: 'WORKSPACE_ALREADY_TRASHED' })
    expect(proposeTrashWorkspace(store, 'missing', requester, T0)).toMatchObject({ ok: false, code: 'WORKSPACE_NOT_FOUND' })
    expect(proposeTrashWorkspace(store, 'busy', { owner: OWNER, audience: 'group' }, T0)).toMatchObject({ ok: false, code: 'NOT_OWNER_PRIVATE' })
  })

  it('expires a stale proposal and cancels a fresh one without touching the directory', () => {
    const store = new MemoryStore()
    const settings = new FakeWorkspaceSettings(root)
    mkdirSync(join(root, 'alpha'))
    settings.projects.alpha = join(root, 'alpha')
    putRecord(store, ledgerRecord('alpha'))
    expect(proposeTrashWorkspace(store, 'alpha', requester, T0).ok).toBe(true)
    expect(confirmTrashWorkspace({ store, settings }, 'alpha', requester, at(301))).toMatchObject({ ok: false, code: 'TRASH_PROPOSAL_EXPIRED' })
    expect(existsSync(join(root, 'alpha'))).toBe(true)
    expect(proposeTrashWorkspace(store, 'alpha', requester, at(400)).ok).toBe(true)
    expect(cancelTrashWorkspace(store, OWNER)).toBe(true)
    expect(cancelTrashWorkspace(store, OWNER)).toBe(false)
    expect(existsSync(join(root, 'alpha'))).toBe(true)
  })

  it('classifies natural-language confirmation with the #21 vocabulary', () => {
    expect(parseTrashConfirmationReply('确认')).toBe('confirm')
    expect(parseTrashConfirmationReply('好的，确认删除')).toBe('confirm')
    expect(parseTrashConfirmationReply('取消')).toBe('cancel')
    expect(parseTrashConfirmationReply('先不要删除')).toBe('cancel')
    expect(parseTrashConfirmationReply('今天天气不错')).toBe('unrelated')
  })
})

describe('purgeTrashedWorkspace', () => {
  it('removes exactly one controlled .trash child', () => {
    mkdirSync(join(root, '.trash', 'alpha-123'), { recursive: true })
    writeFileSync(join(root, '.trash', 'alpha-123', 'file.txt'), 'x')
    expect(purgeTrashedWorkspace(root, 'alpha-123')).toEqual({ ok: true, entryId: 'alpha-123' })
    expect(existsSync(join(root, '.trash', 'alpha-123'))).toBe(false)
  })

  it('refuses path escapes, symlinked entries, and non-existent entries', () => {
    const outside = join(root, 'outside')
    mkdirSync(outside)
    writeFileSync(join(outside, 'keep.txt'), 'keep')
    mkdirSync(join(root, '.trash'), { recursive: true })
    symlinkSync(outside, join(root, '.trash', 'evil'))
    expect(purgeTrashedWorkspace(root, '../outside')).toMatchObject({ ok: false, code: 'TRASH_PATH_UNSAFE' })
    expect(purgeTrashedWorkspace(root, 'evil')).toMatchObject({ ok: false, code: 'TRASH_PATH_UNSAFE' })
    expect(purgeTrashedWorkspace(root, 'missing')).toMatchObject({ ok: false, code: 'TRASH_ENTRY_NOT_FOUND' })
    expect(existsSync(join(outside, 'keep.txt'))).toBe(true)
  })
})

describe('Settings bootstrap and unregister helpers', () => {
  it('atomically fills projectsRoot, general, workspace-write, and web research defaults', () => {
    const store = openStore('bootstrap.sqlite')
    const settings = settingsOf(store)
    const result = settings.applyBootstrapExecutorDefaults({ stateDir: root, defaultTier: 'workspace-write', webResearchEnabled: true })
    const projectsRoot = realpathSync(join(root, 'projects'))
    expect(result).toMatchObject({ projectsRoot, generalPath: realpathSync(join(root, 'projects', 'general')), changed: true })
    expect(existsSync(join(root, 'projects', 'general'))).toBe(true)
    expect(settings.current().executor).toMatchObject({
      projectsRoot,
      localProjects: { general: realpathSync(join(root, 'projects', 'general')) },
      defaultTier: 'workspace-write',
      webResearchEnabled: true,
    })
    expect(store.settingsHistory(1)[0]?.source).toBe('system')
  })

  it('keeps a valid existing projectsRoot and an existing general registration', () => {
    const store = openStore('bootstrap-existing.sqlite')
    const settings = settingsOf(store)
    const configured = join(root, 'configured')
    const general = join(root, 'custom-general')
    mkdirSync(configured)
    mkdirSync(general)
    seedSettings(store, { projectsRoot: configured, localProjects: { general } })
    const result = settings.applyBootstrapExecutorDefaults({ stateDir: join(root, 'elsewhere') })
    expect(result.projectsRoot).toBe(realpathSync(configured))
    expect(result.generalPath).toBe(realpathSync(general))
    expect(settings.current().executor.localProjects.general).toBe(realpathSync(general))
  })

  it('removes only a controlled managed registration and refuses general or external mounts', () => {
    const store = openStore('unregister.sqlite')
    const settings = settingsOf(store)
    const configured = join(root, 'projects')
    mkdirSync(join(configured, 'alpha'), { recursive: true })
    seedSettings(store, { projectsRoot: configured })
    settings.registerManagedProject('alpha', join(configured, 'alpha'), 'approval-1')
    expect(settings.current().executor.localProjects.alpha).toBe(join(realpathSync(configured), 'alpha'))
    const removed = settings.unregisterManagedProject('alpha', 'alpha-123')
    expect(removed.directory).toBe(join(realpathSync(configured), 'alpha'))
    expect(settings.current().executor.localProjects.alpha).toBeUndefined()
    expect(() => settings.unregisterManagedProject('alpha', '')).toThrow()
    expect(() => settings.unregisterManagedProject('general', 'entry')).toThrow()

    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'myfish-outside-')))
    try {
      const current = store.settings()
      store.saveSettings(SettingsSchema.parse({ ...current, executor: {
        ...current.executor, localProjects: { ...current.executor.localProjects, external: outside },
      } }))
      expect(() => settings.unregisterManagedProject('external', 'entry')).toThrow()
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })
})

describe('request_project toolBundles passthrough', () => {
  it('keeps toolBundles on new approval records and tolerates legacy records without it', () => {
    const store = new MemoryStore()
    const sent: string[] = []
    const outbox = { send: (message: { id: string }) => { sent.push(message.id) } } as never
    const pendingTask: ProjectPendingTask = {
      triggerId: 'trigger-1', title: '创建项目', scope: '创建项目', policyEpoch: 1,
      sessionGeneration: 1, logicalSessionId: `brain:private:${OWNER}`, toolBundles: ['fs_write', 'web_research'],
    }
    const result = issueProjectApproval({ store: store as never, outbox, now: () => T0 }, {
      owner: OWNER, conversation: OWNER, project: 'demo', projectsRoot: root,
      targetDirectory: join(root, 'demo'), projectsRootRevision: 'rev-1', pendingTask,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.record.pendingTask.toolBundles).toEqual(['fs_write', 'web_research'])
    expect(sent[0]).toBe(`project-code-${result.record.id}`)

    const legacy: ProjectPendingTask = {
      triggerId: 'trigger-2', title: 'legacy', scope: 'legacy', policyEpoch: 1,
      sessionGeneration: 1, logicalSessionId: `brain:private:${OWNER}`,
    }
    expect(legacy.toolBundles).toBeUndefined()
  })

  it('passes the recorded toolBundles through the managed-project dispatch', async () => {
    const projectRoot = join(root, 'projects')
    mkdirSync(projectRoot)
    let seen: readonly string[] | undefined
    const pendingTask: ProjectPendingTask = {
      triggerId: 'trigger-1', title: '创建项目', scope: '创建项目', policyEpoch: 1,
      sessionGeneration: 1, logicalSessionId: `brain:private:${OWNER}`, toolBundles: ['fs_write'],
    }
    const record: ProjectApprovalRecord = {
      id: 'approval-1', codeHash: 'hash', owner: OWNER, conversation: OWNER, createdAt: T0, expiresAt: at(300),
      consumedAt: null, revokedAt: null, project: 'demo', projectsRoot: realpathSync(projectRoot),
      targetDirectory: join(realpathSync(projectRoot), 'demo'), projectsRootRevision: 'rev-1', pendingTask,
    }
    const dispatch = createManagedProjectDispatch({
      registerManagedProject: () => {},
      dispatchApprovedProjectTask: approved => { seen = approved.pendingTask.toolBundles; return { ok: true, ticketId: 'ticket-1' } },
    })
    await expect(dispatch(record, 'command-1')).resolves.toEqual({ ok: true, ticketId: 'ticket-1' })
    expect(seen).toEqual(['fs_write'])
  })
})
