import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { createScope, type Scope } from '@deepseek-ai/dsh-scope'
import { Sessions, WORKER_PRESET, WORK_DELEGATION_TOOLS, workerToolAllowlist } from '../src/app/sessions.ts'
import { executorTools } from '../src/app/tools/executor.ts'
import { tierRevision, tierToolRefusal } from '../src/app/local-tiers.ts'
import { ExecutorConfigSchema, SettingsSchema } from '../src/policy.ts'
import { ticketExecution } from '../src/executor/dsh.ts'
import { issueToolBundleApproval, createToolBundleManagementIntake } from '../src/router/tool-bundle-management.ts'
import { KV, type ToolApprovalRequestRecord } from '../src/kv.ts'
import type { Ticket } from '../src/core/model.ts'

const OWNER = 'qq-owner'
const CONVERSATION = 'qq-owner-private'
const TICKET_ID = 'a'.repeat(32)
const ASSIGNMENT_ID = 'b'.repeat(32)
const WORKER_ID = `worker-${TICKET_ID}-${ASSIGNMENT_ID}`
const WORKSPACE = '/srv/worker-bundles'
const contexts: Context[] = []
const scopes: Scope[] = []

afterEach(async () => {
  for (const scope of scopes.splice(0)) await scope.dispose()
  for (const context of contexts.splice(0)) await context.fiber.dispose()
  vi.restoreAllMocks()
})

function ticket(overrides: Partial<Ticket> = {}): Ticket {
  return {
    id: TICKET_ID, title: 'bundle test', decisionId: 'decision', mandate: {} as Ticket['mandate'], channels: [],
    assignments: [{ id: ASSIGNMENT_ID, state: 'running', createdAt: '2026-12-22T00:00:00.000Z' }], inputs: [], undelivered: [],
    createdAt: '2026-12-22T00:00:00.000Z', updatedAt: '2026-12-22T00:00:00.000Z',
    origin: { triggerId: 'trigger', triggerIds: ['trigger'] },
    execution: { name: 'bundle-test', directory: WORKSPACE, assignment: '', backend: 'repository', tier: 'workspace-write', baseTier: 'workspace-write' },
    ...overrides,
  }
}

function sessionHarness() {
  const ctx = new Context()
  contexts.push(ctx)
  let current = ticket({ execution: { ...ticket().execution!, allowedBundles: [] } })
  const presetTools = new Set(['read', 'write', 'edit', 'bash', 'subagent', 'list_subagent_models', 'send_message', 'interrupt_agent'])
  const events: Array<{ kind: 'install' | 'lift'; id: number; allow?: string[] }> = []
  const active = new Map<number, string[]>()
  let nextId = 0
  const tools = {
    register: () => () => {},
    get: (name: string) => presetTools.has(name) ? { name } : undefined,
    restrict: (rule: { allow: string[] }) => {
      const id = ++nextId
      active.set(id, [...rule.allow])
      events.push({ kind: 'install', id, allow: [...rule.allow] })
      return () => { active.delete(id); events.push({ kind: 'lift', id }) }
    },
    guard: () => () => {},
  }
  ctx.reflect.provide('tools', tools)
  ctx.reflect.provide('systemPrompt', { section: () => () => {} })
  ctx.reflect.provide('skills', { register: () => () => {} })
  ctx.reflect.provide('agentPresets', {
    resolve: async (id?: string) => ({ id: id ?? WORKER_PRESET }),
    mount: async (_agentCtx: Context, id?: string) => ({ id: id ?? WORKER_PRESET }),
  })
  const agents = new Map<string, Agent>()
  const buildAgent = (id: string, parentSession?: string): Agent => {
    const sessionEvents: Array<{ type: string; data: unknown }> = []
    const session = {
      id: SessionId(id), header: { cwd: WORKSPACE, ...(parentSession === undefined ? {} : { parentSession }) },
      append: (type: string, data: unknown) => { const event = { type, data }; sessionEvents.push(event); return event },
      snapshotEvents: () => sessionEvents, requestHeader: () => undefined,
    } as unknown as Session
    const agent = {
      id, session, status: 'idle', inbox: { nextTurn: [], nextStep: [], remove: () => false },
      cancel: () => {}, whenIdle: async () => {}, inject: () => {}, followup: () => {}, steer: () => {},
    } as unknown as Agent
    const scope = createScope(ctx, agent)
    scopes.push(scope)
    ;(agent as unknown as { ctx: Context }).ctx = scope.ctx
    return agent
  }
  const settings = { executor: ExecutorConfigSchema.parse({ defaultTier: 'workspace-write' }), eval: { model: null } }
  ctx.reflect.provide('agents', {
    get: (id: string) => agents.get(id),
    create: async ({ sessionId, meta, setup }: { sessionId: string; meta: { cwd: string }; setup: (agentCtx: Context, agent: Agent) => Promise<void> }) => {
      const agent = buildAgent(sessionId)
      await setup(agent.ctx, agent)
      agents.set(sessionId, agent)
      return { agent, dispose: async () => {} }
    },
  })
  ctx.reflect.provide('sessionController', {
    resolveAgent: async (id: string) => agents.has(id) ? { agent: agents.get(id)! } : { error: { code: 'session/not-found' } },
    rename: async () => {},
  })
  const values = new Map<string, unknown>()
  const sandboxPolicy = { resolve: ({ session }: { session?: Session }) => ({
    mode: session?.snapshotEvents().findLast(event => (event as { type?: string }).type === 'sandbox/mode')
      ? ((session.snapshotEvents().findLast(event => (event as { type?: string }).type === 'sandbox/mode') as { data: { mode: string } }).data.mode)
      : 'read-only',
    workspaceRoot: session?.header.cwd ?? WORKSPACE,
  }) }
  const sessions = new Sessions({
    context: ctx,
    store: {
      tickets: { get: (id: string) => id === TICKET_ID ? current : undefined, save: (value: Ticket) => { current = value } },
      settings: () => settings as never,
      get: (key: string) => values.get(key), set: (key: string, value: unknown) => { values.set(key, value) }, keys: () => [],
    } as never,
    prompts: { current: () => ({ revision: 1, config: { skills: {} } }), version: () => ({ revision: 1, config: { skills: {} } }),
      compose: () => '', skills: () => new Map() } as never,
    effects: { handle: () => () => {}, enqueue: () => {}, idle: async () => {}, pending: () => false } as never,
    health: { set: () => {} } as never,
    masterId: 'master', lifetime: new AbortController().signal, sandboxPolicy,
    tierFor: () => ({ tier: 'workspace-write', source: 'global', allowed: true }),
    closing: () => false, environment: () => [], tools: () => [],
  })
  return { ctx, sessions, events, active, buildAgent, agents, ticket: () => current, setTicket: (value: Ticket) => { current = value } }
}

describe('worker capability bundle execution', () => {
  it('hot-refreshes parent and child masks with no unrestricted gap and keeps child delegation stripped', async () => {
    const host = sessionHarness()
    const agent = await host.sessions.ensure(WORKER_ID, WORKSPACE, 'worker', 'worker', 'workspace-write')
    host.sessions.install()
    const child = host.buildAgent('subagent-one', WORKER_ID)
    host.agents.set(child.id, child)
    ;(host.ctx as unknown as { emit(name: string, value: unknown): void }).emit('agent/created', { agent: child })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(host.events).toHaveLength(2)
    expect(host.events[0]?.allow).not.toContain('write')
    expect(host.events[1]?.allow).not.toContain('subagent')
    host.setTicket({ ...host.ticket(), execution: { ...host.ticket().execution!, allowedBundles: ['fs_write'] } })
    const before = host.events.length
    host.sessions.refreshWorkerTools(TICKET_ID)
    const changed = host.events.slice(before)
    expect(changed.map(event => event.kind)).toEqual(['install', 'lift', 'install', 'lift'])
    expect(changed[0]?.allow).toEqual(expect.arrayContaining(['write', 'edit', ...WORK_DELEGATION_TOOLS]))
    expect(changed[2]?.allow).toEqual(expect.arrayContaining(['write', 'edit']))
    for (const name of WORK_DELEGATION_TOOLS) expect(changed[2]?.allow).not.toContain(name)
    expect(changed[0]!.id).not.toBe(changed[1]!.id)
    expect(changed[2]!.id).not.toBe(changed[3]!.id)
    expect(host.active.size).toBe(2)
    host.sessions.dispose()
    expect(agent.id).toBe(WORKER_ID)
  })

  it('refreshes subagents to the same bundle intersection while always stripping delegation', () => {
    const executor = ExecutorConfigSchema.parse({})
    const parent = workerToolAllowlist('workspace-write', () => true, {
      allowedBundles: ['fs_write'], executor, delegation: true, isSubagent: false,
    })
    const child = workerToolAllowlist('workspace-write', () => true, {
      allowedBundles: ['fs_write'], executor, delegation: false, isSubagent: true,
    })
    expect(parent).toEqual(expect.arrayContaining(['write', 'edit', ...WORK_DELEGATION_TOOLS]))
    expect(child).toEqual(expect.arrayContaining(['write', 'edit']))
    for (const name of WORK_DELEGATION_TOOLS) expect(child).not.toContain(name)
  })

  it('persists only Brain-class initial bundles and leaves owner-class requests empty', () => {
    const mandate = { strength: 'explicit', basis: { rules: [] } } as unknown as Ticket['mandate']
    const baseTicket = ticket({ mandate })
    const settings = SettingsSchema.parse({ executor: { customBundles: [
      { id: 'brain_docs', name: 'Brain docs', description: 'Read documentation', tools: ['docs_tool'], approvalMode: 'brain' },
      { id: 'human_docs', name: 'Human docs', description: 'Read restricted docs', tools: ['secret_docs'], approvalMode: 'human' },
    ] } })
    const execution = (tool_bundles: string[]) => ticketExecution(baseTicket, {
      kind: 'accept', title: 'test', scope: 'test scope', reason: 'requested', tool_bundles,
    } as never, settings, '/state')
    expect(execution(['brain_docs']).allowedBundles).toEqual(['brain_docs'])
    expect(execution(['human_docs']).allowedBundles).toEqual([])
  })

  it('persists and enforces the three-request-per-ticket cap', async () => {
    let stored = ticket({ execution: { ...ticket().execution!, toolRequestCount: 0 } })
    const callbacks: unknown[] = []
    const host = {
      engine: { assertCurrent: vi.fn() },
      store: { tickets: { get: () => stored, save: (next: Ticket) => { stored = next } }, atomic: <T>(work: () => T) => work() },
      sessions: {}, resources: {}, github: { deployment: { mode: 'repository' } },
      onToolBundleRequest: (request: unknown) => { callbacks.push(request); return { queued: true } },
    } as never
    const request = executorTools(host, stored, { ticketId: TICKET_ID, assignmentId: ASSIGNMENT_ID, ownerEpoch: 1 })
      .find(item => item.name === 'orchestrator_request_tools')!
    const invoke = () => request.execute({ bundles: ['docs'], reason: 'Need the configured documentation tools.' }, new AbortController().signal)
    await invoke(); await invoke(); await invoke()
    expect(stored.execution?.toolRequestCount).toBe(3)
    expect(callbacks).toHaveLength(3)
    await expect(invoke()).rejects.toThrow('WORKER_TOOL_REQUEST_LIMIT')
    expect(callbacks).toHaveLength(3)
  })

  it('fails closed without a trusted Router callback', async () => {
    let stored = ticket({ execution: { ...ticket().execution!, toolRequestCount: 0 } })
    const host = {
      engine: { assertCurrent: vi.fn() },
      store: { tickets: { get: () => stored, save: (next: Ticket) => { stored = next } }, atomic: <T>(work: () => T) => work() },
      sessions: {}, resources: {}, github: { deployment: { mode: 'repository' } },
    } as never
    const request = executorTools(host, stored, { ticketId: TICKET_ID, assignmentId: ASSIGNMENT_ID, ownerEpoch: 1 })
      .find(item => item.name === 'orchestrator_request_tools')!
    await expect(request.execute({ bundles: ['docs'], reason: 'Need documentation tools.' }, new AbortController().signal))
      .rejects.toThrow('WORKER_TOOL_REQUEST_UNAVAILABLE')
    expect(stored.execution?.toolRequestCount).toBe(0)
  })

  it('keeps legacy tier-only worker tickets compatible when allowedBundles is absent', () => {
    const worker = ticket({ execution: { ...ticket().execution!, tier: 'workspace-write', baseTier: 'workspace-write' } })
    const executor = ExecutorConfigSchema.parse({})
    expect(workerToolAllowlist('workspace-write', () => true, { delegation: true })).toContain('write')
    expect(tierToolRefusal(worker, 'workspace-write', tierRevision('workspace-write'), 'bash', executor)).toBeUndefined()
  })

  it('refuses a just-disabled slot, higher minTier, or project-denied network on the next call', () => {
    const worker = ticket({ execution: { ...ticket().execution!, tier: 'workspace-write', baseTier: 'workspace-write', allowedBundles: ['docs'] } })
    const enabled = ExecutorConfigSchema.parse({ customBundles: [
      { id: 'docs', name: 'Docs', description: 'Read docs', tools: ['docs_tool'], enabled: true, minTier: 'read-only', requiresNetwork: false, approvalMode: 'brain' },
    ] })
    const disabled = ExecutorConfigSchema.parse({ customBundles: [
      { id: 'docs', name: 'Docs', description: 'Read docs', tools: ['docs_tool'], enabled: false, minTier: 'read-only', requiresNetwork: false, approvalMode: 'brain' },
    ] })
    const higherTier = ExecutorConfigSchema.parse({ customBundles: [
      { id: 'docs', name: 'Docs', description: 'Read docs', tools: ['docs_tool'], enabled: true, minTier: 'danger-full-access', requiresNetwork: false, approvalMode: 'brain' },
    ] })
    expect(tierToolRefusal(worker, 'workspace-write', tierRevision('workspace-write'), 'docs_tool', enabled)).toBeUndefined()
    expect(tierToolRefusal(worker, 'workspace-write', tierRevision('workspace-write'), 'docs_tool', disabled))
      .toBe('WORKER_BUNDLE_TOOL_NOT_ALLOWED: docs_tool')
    expect(tierToolRefusal(worker, 'workspace-write', tierRevision('workspace-write'), 'docs_tool', higherTier))
      .toBe('WORKER_BUNDLE_TOOL_NOT_ALLOWED: docs_tool')
    const networkWorker = ticket({ execution: { ...ticket().execution!, project: 'offline', allowedBundles: ['web_research'] } })
    const projectDenied = ExecutorConfigSchema.parse({ webResearchEnabled: true, networkDeniedProjects: ['offline'] })
    expect(tierToolRefusal(networkWorker, 'workspace-write', tierRevision('workspace-write'), 'web_search', projectDenied))
      .toBe('WORKER_BUNDLE_TOOL_NOT_ALLOWED: web_search')
  })
})

function managementHarness(customBundles: unknown[] = []) {
  let clock = '2026-12-22T00:00:00.000Z'
  let current = ticket({ execution: { ...ticket().execution!, tier: 'read-only', baseTier: 'read-only' } })
  const values = new Map<string, unknown>()
  const sent: Array<{ text: string; id: string }> = []
  const store = {
    get: (key: string) => values.get(key), set: (key: string, value: unknown) => { values.set(key, value) },
    keys: (prefix: string) => [...values.keys()].filter(key => key.startsWith(prefix)),
    atomic: <T>(work: () => T) => work(),
    tickets: { get: (id: string) => id === TICKET_ID ? current : undefined, save: (value: Ticket) => { current = value } },
    settings: () => ({ executor: ExecutorConfigSchema.parse({ customBundles }) }),
  }
  const deps = {
    store: store as never,
    outbox: { send: (message: { id: string; text: string }) => { sent.push({ id: message.id, text: message.text }) } },
    managementOwnerId: () => OWNER, managementConversation: () => CONVERSATION, deploymentMode: () => 'repository' as const,
    now: () => clock,
  }
  return { deps, store, sent, current: () => current, setClock: (value: string) => { clock = value } }
}
const codeOf = (message: string): string => /Worker tool approval code: (\S+)/.exec(message)?.[1] ?? ''
const codeHash = (code: string): string => createHash('sha256').update(code).digest('hex')
const ownerInput = (text: string, overrides: Record<string, unknown> = {}) => ({ text, actorId: OWNER, channel: 'private' as const,
  conversationId: CONVERSATION, human: true, sourceEventRef: 'owner-event', ...overrides })

describe('isolated tool-bundle approval codes', () => {
  it('binds a cross-tier request to tool-approval, rebuilds once, and rejects replay', async () => {
    const humanBundle = { id: 'docs', name: 'Docs', description: 'Documentation tools', tools: ['docs_tool'], approvalMode: 'human' }
    const host = managementHarness([humanBundle])
    const apply = vi.fn(async (_record: ToolApprovalRequestRecord, _commandId: string, rebuild: boolean) => ({
      ok: true as const, ...(rebuild ? { rebuild: 'complete' as const } : {}),
    }))
    const manager = createToolBundleManagementIntake({ ...host.deps, applyApproval: apply })
    const issued = issueToolBundleApproval({ ...host.deps, applyApproval: apply }, { ticketId: TICKET_ID, bundles: ['fs_write'], reason: 'Need to edit the assigned files.' })
    expect(issued.ok).toBe(true)
    const code = codeOf(host.sent[0]!.text)
    expect(code).not.toBe('')
    const stored = host.store.get(KV.toolApproval.request(codeHash(code))) as { requestedTier?: string; ticketId: string } | undefined
    expect(stored).toMatchObject({ requestedTier: 'workspace-write', ticketId: TICKET_ID })
    expect(host.store.get(KV.tierApproval.request(codeHash(code)) as never)).toBeUndefined()
    expect(await manager.handle(ownerInput(`tool code ${code}`))).toMatchObject({ kind: 'receipt', result: { ok: true, rebuild: 'complete' } })
    expect(apply).toHaveBeenCalledWith(expect.any(Object), 'owner-event', true)
    expect(await manager.handle(ownerInput(`tool code ${code}`, { sourceEventRef: 'replay-event' })))
      .toEqual({ kind: 'refused', code: 'TOOL_CODE_CONSUMED' })
  })

  it('expires and owner-revokes codes, and never accepts non-owner or group confirmation', async () => {
    const host = managementHarness([{ id: 'docs', name: 'Docs', description: 'Documentation tools', tools: ['docs_tool'], approvalMode: 'human' }])
    const issued = issueToolBundleApproval(host.deps, { ticketId: TICKET_ID, bundles: ['docs'], reason: 'Need docs.' })
    expect(issued.ok).toBe(true)
    const code = codeOf(host.sent[0]!.text)
    const manager = createToolBundleManagementIntake(host.deps)
    expect(await manager.handle(ownerInput(`tool code ${code}`, { actorId: 'other' }))).toBeUndefined()
    expect(await manager.handle(ownerInput(`tool code ${code}`, { channel: 'group' }))).toBeUndefined()
    host.setClock('2026-12-22T00:06:00.000Z')
    expect(await manager.handle(ownerInput(`tool code ${code}`))).toEqual({ kind: 'refused', code: 'TOOL_CODE_EXPIRED' })
    host.setClock('2026-12-22T00:00:00.000Z')
    const second = issueToolBundleApproval(host.deps, { ticketId: TICKET_ID, bundles: ['docs'], reason: 'Need docs again.' })
    expect(second.ok).toBe(true)
    const secondCode = codeOf(host.sent[1]!.text)
    expect(await manager.handle(ownerInput(`tool cancel ${secondCode}`))).toMatchObject({ kind: 'receipt', result: { revoked: true } })
    expect(await manager.handle(ownerInput(`tool code ${secondCode}`))).toEqual({ kind: 'refused', code: 'TOOL_CODE_REVOKED' })
  })
})
