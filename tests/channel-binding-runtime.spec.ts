/**
 * T07 / Issue #44: runtime end-to-end wiring for cold-start channel binding.
 *
 * The tests drive the REAL Runtime/Store/Settings composition root with the in-memory host fixture: an 8-character
 * pairing-code bind must atomically empower all five layers and let the very next owner-private request dispatch into
 * the default `general` workspace; an old instance must align its writable gaps; a non-static unbind must fence the
 * owner through E03; and the QQ intake must consume a two-step natural-language trash confirmation before any Brain route.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KV } from '../src/kv.ts'
import { SettingsSchema } from '../src/policy.ts'
import type { RuntimeOwnerBindingRecord } from '../src/app/channel-binding.ts'
import { createManagedWorkspaceSilent, proposeTrashWorkspace, upsertWorkspaceLedger } from '../src/app/workspace-ledger.ts'
import { createQqChannelHost } from '../src/channel/qq-channel.ts'
import type { Trigger } from '../src/core/index.ts'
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

function bindingRecord(accountId = OWNER): RuntimeOwnerBindingRecord {
  return {
    schemaVersion: 1,
    managementOwnerId: accountId,
    channels: [{ channel: 'qq', accountId, boundAt: T0, via: 'pairing_code' }],
    updatedAt: T0,
  }
}

/** Boot a local Runtime whose owner/policy accessors derive from the runtime binding (the production index.ts shape). */
async function boot(options: { bound?: boolean } = {}): Promise<Host> {
  const h = await startRuntime(undefined, { local: true })
  hosts.push(h)
  h.runtime.setStaticOwnerPolicySource(() => undefined)
  h.runtime.setManagementOwnerIdSource(() => h.runtime.effectiveOwnerBinding().managementOwnerId)
  h.runtime.setChannelPolicySource(() => ({
    owner_ids: [...h.runtime.effectiveOwnerBinding().ownerIds],
    allowed_groups: [],
  }))
  h.runtime.setCoreSource(() => ({
    revision: 'channel-binding-runtime-stub',
    snapshot: (input: { role: 'brain' | 'dialogue'; audience: 'group' | 'private' | 'task'; at: string }) => ({
      revision: `stub-${input.role}-${input.audience}`, personaRevision: 'p1', diaryRevision: 'd1', moodRevision: 'm1', moodAsOf: null,
      audience: input.audience === 'group' ? 'group' as const : input.audience === 'private' ? 'owner_private' as const : 'task_private' as const,
      diary: [], sections: [],
    }),
    management: { parse: () => ({ ok: false as const, code: 'NOT_A_COMMAND' }), execute: async () => ({ ok: false as const, code: 'NOT_A_COMMAND' }) },
  }))
  // Presence of the DSH web service is the search-backend signal (no network probe is made).
  h.ctx.reflect.provide('web', { search: vi.fn(async () => ({ sources: [], truncated: false })) })
  if (options.bound === true) {
    h.runtime.store.set(KV.onboarding.channelBindings, bindingRecord())
    const s = h.runtime.store.settings()
    h.runtime.store.saveSettings(SettingsSchema.parse({ ...s,
      policy: { ...s.policy, sources: { ...s.policy.sources, qq: { allowed: [{ id: OWNER, name: 'Owner' }] } } } }))
    h.runtime.observeChannelPolicy()
  }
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

/** Minimal normalized QQ inbound for the real channel host. */
let sequence = 0
function inbound(text: string, options: { channel?: 'private' | 'group'; actorId?: string; atMs?: number } = {}) {
  const channel = options.channel ?? 'private'
  const actorId = options.actorId ?? OWNER
  const conversation = channel === 'private' ? actorId : GROUP
  const eventId = `evt-${++sequence}`
  return {
    schema_version: 1 as const,
    source: 'qq' as const,
    bot_id: BOT,
    channel,
    conversation_id: conversation,
    source_event_id: eventId,
    event_key: `qq:v1:${BOT}:${channel}:${conversation}:${eventId}`,
    actor: { id: actorId, display_name: 'Owner' },
    content: { text },
    signals: { mentioned_bot: channel === 'group', reply_to: null, injected: false, replayed: false },
    received_at_ms: options.atMs ?? Date.parse(T0) + (++sequence) * 1000,
  }
}

describe('8-character pairing → five-layer empowerment → immediate dispatch', () => {
  it('binds the first private sender atomically and dispatches the next research task into general without not_a_member/localProjectMissing', async () => {
    const h = await boot()
    const started = await h.runtime.startPairing('qq') as { ok: boolean; code?: string }
    expect(started.ok).toBe(true)
    const code = started.code!
    expect(code).toHaveLength(8)

    const bound = await h.runtime.handlePairingMessage({ userId: OWNER, nickname: 'Owner', text: code.toLowerCase(), botId: BOT })
    expect(bound).toMatchObject({ matched: true })
    expect(bound.replyText).toContain('唯一管理员')
    expect(bound.replyText).toContain('怎么称呼')

    const effective = h.runtime.effectiveOwnerBinding()
    expect(effective).toMatchObject({ source: 'runtime_binding', locked: false, managementOwnerId: OWNER })
    expect(effective.ownerIds).toEqual([OWNER])
    expect(h.runtime.store.get(KV.onboarding.channelBindings)).toMatchObject({ managementOwnerId: OWNER })

    const settings = h.runtime.store.settings()
    expect(settings.policy.sources.qq?.allowed.map(entry => entry.id)).toContain(OWNER)
    expect(settings.executor.defaultTier).toBe('workspace-write')
    expect(settings.executor.localProjects.general).toBeTruthy()
    expect(settings.executor.webResearchEnabled).toBe(true)
    expect(existsSync(join(h.directory, 'projects', 'general'))).toBe(true)
    expect(h.runtime.store.get(KV.onboarding.session(OWNER))).toMatchObject({ stage: 'collecting', turn: 0 })

    const bootstrap = await h.api('GET', 'console/onboarding/bootstrap')
    expect(bootstrap.status).toBe(200)
    expect(bootstrap.body).toMatchObject({
      binding: { source: 'runtime_binding', locked: false, managementOwnerId: OWNER },
      workspace: { defaultTier: 'workspace-write', webResearchEnabled: true, searchBackendAvailable: true },
    })

    const trigger = qqPrivate('immediate-research', '帮我联网调研一下最新的 DSH 版本')
    const brain = await startBrain(h, trigger)
    const cardText = deliveries(h).filter(call => call.sessionId === brain).at(-1)?.text ?? ''
    expect(cardText).toContain('"default_project":"general"')
    expect(cardText).not.toContain(realpathSync(h.directory))

    const decided = await runTool(h, brain, 'brain_decide', {
      trigger_id: trigger.id, kind: 'accept', title: '联网调研', project: 'general', tool_bundles: ['web_research'],
    })
    expect(decided).toMatchObject({ decision: 'accept' })
    endTurn(h, brain)

    const tickets = h.runtime.store.tickets.list()
    expect(tickets).toHaveLength(1)
    const ticket = tickets[0]!
    expect(ticket.execution).toMatchObject({ backend: 'local', project: 'general', directory: join(realpathSync(h.directory), 'projects', 'general') })
    expect(ticket.execution?.allowedBundles).toContain('web_research')
  })
})

describe('old instance one-click alignment', () => {
  it('fills only the writable SQLite/bridge gaps of a pre-existing runtime binding', async () => {
    const h = await boot()
    h.runtime.store.set(KV.onboarding.channelBindings, bindingRecord())
    const root = mkdtempSync(join(tmpdir(), 'myfish-align-root-'))
    roots.push(root)
    const current = h.runtime.store.settings()
    await h.runtime.settings.save('executor', { ...current.executor, projectsRoot: root, localProjects: {} },
      h.runtime.store.blockRevision('executor'), 'panel')

    const aligned = await h.runtime.alignOnboardingLayers() as {
      ok: boolean
      applied: string[]
      skipped: string[]
      audit: { layer: string; status: string }[]
    }
    expect(aligned.ok).toBe(true)
    expect(aligned.applied).toContain('source_allowed')
    expect(aligned.applied).toContain('workspace_ready')
    const status = Object.fromEntries(aligned.audit.map(item => [item.layer, item.status]))
    expect(status.host_acl).toBe('ok')
    expect(status.ov_subject_binding).toBe('not_applicable')

    const settings = h.runtime.store.settings()
    expect(settings.policy.sources.qq?.allowed.map(entry => entry.id)).toContain(OWNER)
    expect(settings.executor.defaultTier).toBe('workspace-write')
    expect(settings.executor.localProjects.general).toBe(join(realpathSync(root), 'general'))
    expect(settings.executor.webResearchEnabled).toBe(true)
    expect(existsSync(join(root, 'general'))).toBe(true)
  })
})

describe('runtime unbind and static lock', () => {
  it('clears the runtime binding, the bridge allow-list and fences owner scopes through E03', async () => {
    const h = await boot({ bound: true })
    const allowSyncs: string[][] = []
    h.runtime.setOnboardingBindingListener(ownerId => { allowSyncs.push(ownerId === '' ? [] : [ownerId]) })
    expect(allowSyncs.at(-1)).toEqual([OWNER])

    const trigger = qqPrivate('pre-unbind', '准备一个任务')
    const brain = await startBrain(h, trigger)
    endTurn(h, brain)
    h.runtime.observeChannelPolicy()
    const logical = `brain:private:${OWNER}`
    const generation = h.runtime.sessionGenerationOf(logical)

    const unbound = await h.runtime.unbindOwner() as { ok: boolean; binding: { source: string; managementOwnerId: string } }
    expect(unbound).toMatchObject({ ok: true, binding: { source: 'unbound', managementOwnerId: '' } })
    expect(h.runtime.store.get(KV.onboarding.channelBindings)).toBeUndefined()
    expect(allowSyncs.at(-1)).toEqual([])
    expect(h.runtime.admission.state(`qq:private:${OWNER}`).denied).toBe(true)
    expect(h.runtime.sessionGenerationOf(logical)).toBeGreaterThan(generation)
  })

  it('refuses to unbind a deployment-YAML static owner', async () => {
    const h = await boot()
    h.runtime.setStaticOwnerPolicySource(() => ({ managementOwnerId: OTHER, ownerIds: [OTHER] }))
    expect(await h.runtime.unbindOwner()).toEqual({ ok: false, code: 'STATIC_LOCKED' })
    expect(await h.runtime.startPairing('qq')).toEqual({ ok: false, code: 'STATIC_LOCKED' })
  })
})

describe('five-layer audit bridge acceptance', () => {
  it('reports channel_whitelist missing when the allow-list sync is refused and ok after an accepted sync', async () => {
    const h = await boot()
    h.ctx.reflect.provide('qqBridge', {})
    h.runtime.setOnboardingBindingListener(() => { throw new Error('HOST_CAPABILITY_REQUIRED') })
    expect(await h.runtime.bindOwnerManual({ channel: 'qq', accountId: OWNER })).toMatchObject({ ok: true })
    const refused = await h.runtime.onboardingBootstrap() as { fiveLayerAudit: { layer: string; status: string }[] }
    expect(refused.fiveLayerAudit.find(item => item.layer === 'channel_whitelist'))
      .toMatchObject({ status: 'missing', autoFixable: true })

    const accepted: string[][] = []
    const bridge = { setRuntimeAllowUsers: vi.fn((users: string[]) => ({ ok: true as const, count: users.length })) }
    h.runtime.setOnboardingBindingListener(ownerId => {
      const users = ownerId.trim() === '' ? [] : [ownerId.trim()]
      if (bridge.setRuntimeAllowUsers(users).ok === true) {
        accepted.push(users)
        h.runtime.noteRuntimeAllowUsers(users)
      }
    })
    const ok = await h.runtime.onboardingBootstrap() as { fiveLayerAudit: { layer: string; status: string }[] }
    expect(ok.fiveLayerAudit.find(item => item.layer === 'channel_whitelist')).toMatchObject({ status: 'ok', autoFixable: false })
    expect(accepted.at(-1)).toEqual([OWNER])
  })

  it('returns the post-alignment audit and keeps a refused channel layer out of applied', async () => {
    const h = await boot()
    h.runtime.store.set(KV.onboarding.channelBindings, bindingRecord())
    h.ctx.reflect.provide('qqBridge', {})
    h.runtime.setOnboardingBindingListener(() => { throw new Error('HOST_CAPABILITY_REQUIRED') })
    const root = mkdtempSync(join(tmpdir(), 'myfish-align-refuse-'))
    roots.push(root)
    const current = h.runtime.store.settings()
    await h.runtime.settings.save('executor', { ...current.executor, projectsRoot: root, localProjects: {} },
      h.runtime.store.blockRevision('executor'), 'panel')
    const aligned = await h.runtime.alignOnboardingLayers() as {
      ok: boolean
      applied: string[]
      skipped: string[]
      audit: { layer: string; status: string }[]
    }
    expect(aligned.ok).toBe(true)
    expect(aligned.applied).not.toContain('channel_whitelist')
    expect(aligned.skipped).toContain('channel_whitelist')
    expect(aligned.applied).toEqual(expect.arrayContaining(['source_allowed', 'workspace_ready']))
    expect(aligned.audit.find(item => item.layer === 'channel_whitelist')).toMatchObject({ status: 'missing' })
    expect(aligned.audit.find(item => item.layer === 'source_allowed')).toMatchObject({ status: 'ok' })
    expect(aligned.audit.find(item => item.layer === 'workspace_ready')).toMatchObject({ status: 'ok' })
  })
})

describe('two-step natural-language workspace trash', () => {
  function channelHarness(h: Host) {
    const sends: { conversation_id: string; text: string; client_msg_id: string }[] = []
    const received: Trigger[] = []
    const channel = createQqChannelHost({
      store: h.runtime.store,
      receive: trigger => { received.push(trigger); return 'stored' },
      policy: () => ({ owner_ids: [OWNER], allowed_groups: [GROUP] }),
      transportToken: () => 'transport-token',
      sendViaBridge: async payload => { sends.push(payload); return { status: 'sent' as const, message_id: `m-${sends.length}` } },
      workspaceTrashConfirmation: h.runtime.workspaceTrashConfirmation,
    })
    const auth = channel.authenticateTransport('transport-token', BOT)
    if (!auth.ok) throw new Error(auth.code)
    return { channel, sessionId: auth.session_id, sends, received }
  }

  it('moves a managed workspace into .trash only after the owner confirms, and never routes the confirmation to Brain', async () => {
    const h = await boot({ bound: true })
    const root = mkdtempSync(join(tmpdir(), 'myfish-trash-root-'))
    roots.push(root)
    const projectsRoot = join(root, 'projects')
    mkdirSync(projectsRoot, { recursive: true })
    const current = h.runtime.store.settings()
    await h.runtime.settings.save('executor', { ...current.executor, projectsRoot, localProjects: {} },
      h.runtime.store.blockRevision('executor'), 'panel')
    mkdirSync(join(projectsRoot, 'alpha'))
    h.runtime.settings.registerManagedProject('alpha', join(projectsRoot, 'alpha'), 'test')
    upsertWorkspaceLedger(h.runtime.store, 'alpha', { title: '阿尔法事项', summary: '最近进展' },
      { owner: OWNER, now: new Date().toISOString() })

    const now = new Date().toISOString()
    const proposal = proposeTrashWorkspace(h.runtime.store, 'alpha', { owner: OWNER, ownerPrivate: true }, now)
    expect(proposal.ok).toBe(true)

    const qq = channelHarness(h)
    const confirmed = await qq.channel.handler(inbound('确认删除'), { session_id: qq.sessionId })
    expect(confirmed.status).toBe('accepted')
    expect(qq.sends.at(-1)?.text).toContain('回收站')
    expect(qq.received).toHaveLength(0)
    expect(h.runtime.store.get(KV.workspaces.record('alpha'))).toMatchObject({ status: 'trashed' })
    expect(h.runtime.store.settings().executor.localProjects.alpha).toBeUndefined()
    expect(existsSync(join(projectsRoot, 'alpha'))).toBe(false)
    expect(existsSync(join(projectsRoot, '.trash'))).toBe(true)
    expect(h.runtime.store.get(KV.workspaces.pendingTrash(OWNER))).toBeUndefined()

    const trashed = h.runtime.store.get(KV.workspaces.record('alpha'))!
    expect(trashed.trashPath).toBeDefined()
    const purged = await h.runtime.purgeTrashedWorkspace(trashed.trashPath!) as { ok: boolean; entryId: string }
    expect(purged).toMatchObject({ ok: true, entryId: trashed.trashPath })
    expect(h.runtime.store.get(KV.workspaces.record('alpha'))).toBeUndefined()
    const listed = await h.runtime.listWorkspaces() as { workspaces: { slug: string }[] }
    expect(listed.workspaces.some(item => item.slug === 'alpha')).toBe(false)
    const rebuilt = createManagedWorkspaceSilent({
      store: h.runtime.store, settings: h.runtime.settings, managementOwnerId: () => OWNER,
    }, {
      project: 'alpha', title: '重建阿尔法', now: new Date().toISOString(),
      viewer: { owner: OWNER, audience: 'owner_private' },
    })
    expect(rebuilt.ok).toBe(true)
    if (rebuilt.ok) expect(existsSync(rebuilt.directory)).toBe(true)
  })

  it('never consumes a trash confirmation from a group message', async () => {
    const h = await boot({ bound: true })
    const root = mkdtempSync(join(tmpdir(), 'myfish-trash-group-root-'))
    roots.push(root)
    const projectsRoot = join(root, 'projects')
    mkdirSync(join(projectsRoot, 'beta'), { recursive: true })
    const current = h.runtime.store.settings()
    await h.runtime.settings.save('executor', { ...current.executor, projectsRoot, localProjects: {} },
      h.runtime.store.blockRevision('executor'), 'panel')
    h.runtime.settings.registerManagedProject('beta', join(projectsRoot, 'beta'), 'test')
    upsertWorkspaceLedger(h.runtime.store, 'beta', { title: '贝塔事项' }, { owner: OWNER, now: new Date().toISOString() })
    expect(proposeTrashWorkspace(h.runtime.store, 'beta', { owner: OWNER, ownerPrivate: true }, new Date().toISOString()).ok).toBe(true)

    const qq = channelHarness(h)
    const receipt = await qq.channel.handler(inbound('确认删除', { channel: 'group' }), { session_id: qq.sessionId })
    expect(receipt.status).toBe('accepted')
    expect(qq.sends).toHaveLength(0)
    expect(qq.received).toHaveLength(1)
    expect(h.runtime.store.get(KV.workspaces.record('beta'))).toMatchObject({ status: 'active' })
    expect(h.runtime.store.get(KV.workspaces.pendingTrash(OWNER))).toBeDefined()
  })
})
