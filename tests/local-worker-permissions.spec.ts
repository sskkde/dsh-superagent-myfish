import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { NamedEntries, ScopedLayers, bindScopeParent, createScope, scopeOf, scopeTarget, type Scope } from '@deepseek-ai/dsh-scope'
import { Sessions, WORKER_PRESET, WORK_DELEGATION_TOOLS, WORK_JOB_TOOLS } from '../src/app/sessions.ts'
import { KV } from '../src/kv.ts'
import {
  MANAGED_PERMISSION_COMMAND_DENIED,
  bindManagedApproval,
  findToolCall,
  installManagedApprovalGate,
  prepareWorkerPermission,
  verifyWorkerPermission,
  type SandboxPolicyResolver,
  type WorkerPermissionTier,
} from '../src/app/worker-permissions.ts'

type SessionEventLike = { readonly type: string; readonly data: unknown }
type CommandDefinition = { readonly name: string; readonly description: string; readonly handler: (invocation: unknown) => { kind: 'success' | 'error'; text: string } }

const WORKSPACE = '/srv/myfish/project'
const WORKER = `worker-${'a'.repeat(32)}-${'b'.repeat(32)}`
const WORKER_TWO = `worker-${'c'.repeat(32)}-${'d'.repeat(32)}`
const scopes: Scope[] = []
const contexts: Context[] = []

afterEach(async () => {
  for (const scope of scopes.splice(0)) await scope.dispose()
  for (const context of contexts.splice(0)) await context.fiber.dispose()
  vi.restoreAllMocks()
})

function fakeSession(id: string, cwd: string, events: SessionEventLike[] = []) {
  const session = {
    id: SessionId(id),
    header: { cwd },
    append(type: string, data: unknown) {
      const event = { type, data }
      events.push(event)
      return event
    },
    snapshotEvents: () => events,
    requestHeader: () => undefined,
  } as unknown as Session
  return { session, events }
}

function lastSandboxMode(session: Session | undefined): string {
  const events = session?.snapshotEvents() ?? []
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type === 'sandbox/mode') return (event.data as { mode: string }).mode
  }
  return 'read-only'
}

function fakeSandboxPolicy() {
  return {
    resolve: vi.fn((request: { session?: Session }) => ({
      mode: lastSandboxMode(request.session),
      workspaceRoot: request.session?.header.cwd ?? WORKSPACE,
      ...(request.session === undefined ? {} : { sessionId: request.session.id }),
    })),
  } satisfies SandboxPolicyResolver
}

class FakeCommands extends Service {
  private readonly layers = new ScopedLayers((_scope) => {
    const commands = new NamedEntries<{ definition: CommandDefinition }>(name => new Error(`duplicate command ${name}`))
    return { commands, isEmpty: () => commands.isEmpty() }
  }, () => {})
  constructor(ctx: Context) { super(ctx, 'commands') }
  register(definition: CommandDefinition): () => void {
    return this.layers.effect(this.ctx, layer => layer.commands.insert(definition.name, { definition }), { label: 'commands.register()' })
  }
  find(agent: Agent, name: string): CommandDefinition | undefined {
    return this.layers.merge(agent, layer => layer.commands).get(name)?.definition
  }
}

function dispatchApproval(ctx: Context, agent: Agent, request: Record<string, unknown>, fallback: () => Promise<string>): Promise<string> {
  const waterfall = ctx.waterfall as unknown as (thisArg: object, name: string, request: Record<string, unknown>, next: () => Promise<string>) => Promise<string>
  return waterfall(scopeTarget(agent, agent), 'approval/request', request, fallback)
}

function buildAgent(ctx: Context, sessionId: string, cwd: string, events?: SessionEventLike[]): Agent {
  const { session } = fakeSession(sessionId, cwd, events)
  const agent = {
    id: sessionId,
    session,
    status: 'idle',
    inbox: { nextTurn: [], nextStep: [], remove: () => false },
    cancel: vi.fn(),
    whenIdle: async () => {},
    inject: vi.fn(),
    followup: vi.fn(),
    steer: vi.fn(),
  } as unknown as Agent
  const scope = createScope(ctx, agent)
  scopes.push(scope)
  ;(agent as unknown as { ctx: Context }).ctx = scope.ctx
  return agent
}

function sessionHarness(options: {
  commands?: boolean
  sandboxPolicy?: ReturnType<typeof fakeSandboxPolicy>
  withoutSandboxPolicy?: boolean
  existing?: { readonly id: string; readonly cwd: string; readonly events: SessionEventLike[] }
} = {}) {
  const ctx = new Context()
  contexts.push(ctx)
  const commands = options.commands === true ? new FakeCommands(ctx) : undefined
  const sandboxPolicy = options.withoutSandboxPolicy === true ? undefined : options.sandboxPolicy ?? fakeSandboxPolicy()
  const agents = new Map<string, Agent>()
  const existingAgent = options.existing === undefined ? undefined : buildAgent(ctx, options.existing.id, options.existing.cwd, options.existing.events)
  if (existingAgent !== undefined && options.existing !== undefined) agents.set(options.existing.id, existingAgent)
  const agentsService = {
    get: (id: string) => agents.get(id),
    create: vi.fn(async ({ sessionId, meta, setup }: { sessionId: string; meta: { cwd: string }; setup: (agentCtx: Context, agent: Agent) => Promise<void> }) => {
      const agent = buildAgent(ctx, sessionId, meta.cwd)
      await setup(agent.ctx, agent)
      agents.set(sessionId, agent)
      return { agent, dispose: async () => {} }
    }),
  }
  ctx.reflect.provide('agents', agentsService)
  ctx.reflect.provide('sessionController', {
    resolveAgent: vi.fn(async (id: string) => agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } }),
    rename: vi.fn(async () => {}),
  })
  const values = new Map<string, unknown>()
  if (options.existing !== undefined) values.set(KV.sessions.verified(options.existing.id), { generation: 1, at: '2026-12-03T00:00:00.000Z' })
  const sessions = new Sessions({
    context: ctx,
    store: {
      tickets: { get: () => undefined },
      settings: (() => ({ eval: { model: null }, executor: { model: null } })) as never,
      get: (key: string) => values.get(key),
      set: (key: string, value: unknown) => { values.set(key, value) },
      keys: (prefix: string) => [...values.keys()].filter(key => key.startsWith(prefix)),
    } as never,
    prompts: {
      current: () => ({ revision: 1, config: { skills: {} } }),
      version: () => ({ revision: 1, config: { skills: {} } }),
      compose: () => '',
      skills: () => new Map(),
    } as never,
    effects: { handle: () => () => {}, enqueue: () => {}, idle: async () => {}, pending: () => false } as never,
    health: { set: () => {} } as never,
    masterId: 'master',
    lifetime: new AbortController().signal,
    ...(sandboxPolicy === undefined ? {} : { sandboxPolicy }),
    closing: () => false,
    environment: () => [],
    tools: () => [],
  })
  return { ctx, sessions, sandboxPolicy, commands, agents, existingAgent }
}

function workerToolsHarness(options: {
  tier?: WorkerPermissionTier
  presetTools?: Iterable<string>
  resolve?: (id?: string) => Promise<{ id: string }>
} = {}) {
  const ctx = new Context()
  contexts.push(ctx)
  const ticketId = 'a'.repeat(32)
  const presetKey = {}
  const presetTools = new Set(options.presetTools ?? [])
  const restrictions: { allow: string[] }[] = []
  const mountCalls: { agentCtx: Context; id: string | undefined }[] = []
  const order: string[] = []
  const created: { sessionId: string; meta?: { agentPreset?: string; cwd?: string } }[] = []
  const agents = new Map<string, Agent>()
  const emit = (name: 'tools/change' | 'agent-preset/selected', ...args: unknown[]): void =>
    (ctx as unknown as { emit(name: string, ...args: unknown[]): void }).emit(name, ...args)
  const tools = {
    register: () => () => {},
    get: vi.fn((name: string, scope?: unknown) => scope === presetKey && presetTools.has(name) ? { name } : undefined),
    restrict: vi.fn((rule: { allow: string[] }) => {
      restrictions.push({ allow: [...rule.allow] })
      order.push('restrict')
      emit('tools/change')
      return () => { emit('tools/change') }
    }),
    guard: vi.fn(() => () => {}),
  }
  const presets = {
    resolve: vi.fn(options.resolve ?? (async (id?: string) => ({ id: id ?? WORKER_PRESET }))),
    mount: vi.fn(async (agentCtx: Context, id?: string) => {
      order.push('mount')
      mountCalls.push({ agentCtx, id })
      bindScopeParent(scopeOf(agentCtx)!, presetKey)
      return { id: id ?? WORKER_PRESET }
    }),
  }
  ctx.reflect.provide('tools', tools)
  ctx.reflect.provide('agentPresets', presets)
  ctx.reflect.provide('systemPrompt', { section: () => { order.push('decorate'); return () => {} } })
  ctx.reflect.provide('skills', { register: () => () => {} })
  const agentsService = {
    get: (id: string) => agents.get(id),
    create: vi.fn(async ({ sessionId, meta, setup }: {
      sessionId: string; meta: { cwd: string; agentPreset?: string }; setup: (agentCtx: Context, agent: Agent) => Promise<void>
    }) => {
      created.push({ sessionId, meta })
      const agent = buildAgent(ctx, sessionId, meta.cwd)
      await setup(agent.ctx, agent)
      agents.set(sessionId, agent)
      return { agent, dispose: async () => {} }
    }),
  }
  ctx.reflect.provide('agents', agentsService)
  ctx.reflect.provide('sessionController', {
    resolveAgent: vi.fn(async (id: string) => agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } }),
    rename: vi.fn(async () => {}),
  })
  const ticket = { id: ticketId, ended: undefined, assignments: [] }
  const values = new Map<string, unknown>()
  const sandboxPolicy = fakeSandboxPolicy()
  const sessions = new Sessions({
    context: ctx,
    store: {
      tickets: { get: (id: string) => id === ticketId ? ticket : undefined },
      settings: (() => ({ eval: { model: null }, executor: { model: null } })) as never,
      get: (key: string) => values.get(key),
      set: (key: string, value: unknown) => { values.set(key, value) },
      keys: (prefix: string) => [...values.keys()].filter(key => key.startsWith(prefix)),
    } as never,
    prompts: {
      current: () => ({ revision: 1, config: { skills: {} } }),
      version: () => ({ revision: 1, config: { skills: {} } }),
      compose: () => '',
      skills: () => new Map(),
    } as never,
    effects: { handle: () => () => {}, enqueue: () => {}, idle: async () => {}, pending: () => false } as never,
    health: { set: () => {} } as never,
    masterId: 'master',
    lifetime: new AbortController().signal,
    sandboxPolicy,
    tierFor: () => ({ tier: options.tier ?? 'read-only', source: 'global' as const, allowed: true }),
    closing: () => false,
    environment: () => [],
    tools: () => [],
  })
  return { ctx, sessions, emit, presetKey, presetTools, restrictions, mountCalls, order, created, sandboxPolicy }
}

describe('worker preset mount and dynamic tool surface', () => {
  it('mounts the worker preset before decorating and keeps read-only work tools without web search', async () => {
    const host = workerToolsHarness({ presetTools: ['read', 'glob', 'grep', 'write', 'edit', 'bash', 'job_output', 'subagent', 'web_search'] })
    const agent = await host.sessions.ensure(WORKER, WORKSPACE, 'worker', 'worker')
    expect(host.mountCalls).toHaveLength(1)
    expect(host.mountCalls[0]!.agentCtx).toBe(agent.ctx)
    expect(host.mountCalls[0]!.id).toBe(WORKER_PRESET)
    expect(host.order[0]).toBe('mount')
    expect(host.order.indexOf('decorate')).toBeGreaterThan(host.order.indexOf('mount'))
    expect(host.order.indexOf('restrict')).toBeGreaterThan(host.order.indexOf('mount'))
    const allow = host.restrictions[0]!.allow
    expect(allow).toEqual(expect.arrayContaining(['read', 'glob', 'grep', 'subagent']))
    for (const name of ['write', 'edit', 'bash', 'job_output', 'web_search']) expect(allow).not.toContain(name)
  })

  it('exposes writable and job tools for workspace-write but still excludes web search', async () => {
    const host = workerToolsHarness({ tier: 'workspace-write', presetTools: ['read', 'glob', 'grep', 'write', 'edit', 'bash', 'job_output', 'web_search'] })
    await host.sessions.ensure(WORKER, WORKSPACE, 'worker', 'worker', 'workspace-write')
    const allow = host.restrictions[0]!.allow
    expect(allow).toEqual(expect.arrayContaining(['read', 'glob', 'grep', 'write', 'edit', 'bash', 'job_output']))
    expect(allow).not.toContain('web_search')
  })

  it('fails closed before creating a Session when the preset cannot be resolved', async () => {
    const host = workerToolsHarness({ resolve: async () => { throw new Error('agent-preset/not-found') } })
    await expect(host.sessions.ensure(WORKER, WORKSPACE, 'worker', 'worker')).rejects.toThrow('agent-preset/not-found')
    expect(host.created).toHaveLength(0)
  })

  it('installs an empty fail-closed restriction immediately when no preset tool is known yet', async () => {
    const host = workerToolsHarness({ presetTools: [] })
    await host.sessions.ensure(WORKER, WORKSPACE, 'worker', 'worker')
    expect(host.restrictions).toHaveLength(1)
    expect(host.restrictions[0]!.allow).toEqual([])
    host.presetTools.add('read')
    host.emit('tools/change')
    expect(host.restrictions).toHaveLength(2)
    expect(host.restrictions[1]!.allow).toEqual(['read'])
  })

  it('re-converges when preset tools arrive later through tools/change and agent-preset/selected, without a recursion loop', async () => {
    const host = workerToolsHarness({ tier: 'workspace-write', presetTools: ['read', 'glob', 'grep', 'write', 'edit', 'bash'] })
    const agent = await host.sessions.ensure(WORKER, WORKSPACE, 'worker', 'worker', 'workspace-write')
    expect(host.restrictions).toHaveLength(1)
    expect(host.restrictions[0]!.allow).toEqual(expect.arrayContaining(['read', 'glob', 'grep', 'write', 'edit', 'bash']))
    expect(host.restrictions[0]!.allow).not.toContain('job_output')
    for (const name of [...WORK_JOB_TOOLS, ...WORK_DELEGATION_TOOLS, 'web_search']) host.presetTools.add(name)
    host.emit('tools/change')
    expect(host.restrictions).toHaveLength(2)
    expect(host.restrictions[1]!.allow).toEqual(expect.arrayContaining([...WORK_JOB_TOOLS, ...WORK_DELEGATION_TOOLS]))
    expect(host.restrictions[1]!.allow).not.toContain('web_search')
    host.presetTools.add('read_image')
    host.emit('agent-preset/selected', agent.id, WORKER_PRESET)
    expect(host.restrictions).toHaveLength(3)
    expect(host.restrictions[2]!.allow).toContain('read_image')
  })
})

describe('managed worker permissions', () => {
  it('defaults a worker to read-only and verifies the native resolved mode and workspace root', async () => {
    const host = sessionHarness()
    const agent = await host.sessions.ensure(WORKER, WORKSPACE, 'worker', 'worker')
    const events = agent.session.snapshotEvents()
    expect(events.filter(event => event.type === 'sandbox/mode').map(event => event.data)).toEqual([{ mode: 'read-only' }])
    expect(events.filter(event => event.type === 'approval/policy').map(event => event.data)).toEqual([{ policy: 'ask' }])
    expect(host.sandboxPolicy!.resolve).toHaveBeenCalledWith({ session: agent.session })
  })

  it('allows a caller to select workspace-write explicitly through the minimal internal tier input', async () => {
    const host = sessionHarness()
    const agent = await host.sessions.ensure(WORKER_TWO, WORKSPACE, 'worker', 'worker', 'workspace-write')
    const events = agent.session.snapshotEvents()
    expect(events.filter(event => event.type === 'sandbox/mode').map(event => event.data)).toEqual([{ mode: 'workspace-write' }])
    expect(events.filter(event => event.type === 'approval/policy').map(event => event.data)).toEqual([{ policy: 'ask' }])
  })

  it('refuses to publish a worker when the native sandbox policy service is absent', async () => {
    const host = sessionHarness({ withoutSandboxPolicy: true })
    await expect(host.sessions.ensure(WORKER, WORKSPACE, 'worker', 'worker')).rejects.toThrow('WORKER_SANDBOX_POLICY_MISSING')
  })

  it('fails closed when the native resolution does not match the requested mode or root', async () => {
    const policy = fakeSandboxPolicy()
    const host = sessionHarness({ sandboxPolicy: policy })
    policy.resolve.mockReturnValueOnce({ mode: 'workspace-write', workspaceRoot: WORKSPACE })
    await expect(host.sessions.ensure(WORKER, WORKSPACE, 'worker', 'worker')).rejects.toThrow('WORKER_PERMISSION_MODE_MISMATCH')
    policy.resolve.mockReturnValueOnce({ mode: 'read-only', workspaceRoot: '/srv/other' })
    await expect(host.sessions.ensure(WORKER_TWO, WORKSPACE, 'worker', 'worker')).rejects.toThrow('WORKER_PERMISSION_ROOT_MISMATCH')
  })

  it('reuses an existing verified worker without rewriting permission facts and installs the managed guards', async () => {
    const callId = ToolCallId('reuse-call')
    const events: SessionEventLike[] = [
      { type: 'sandbox/mode', data: { mode: 'read-only' } },
      { type: 'approval/policy', data: { policy: 'ask' } },
      { type: 'tool/call', data: { turn: 1, step: 1, callId, name: 'bash', arguments: JSON.stringify({ command: 'cat /etc/shadow', description: 'inspect host file' }) } },
    ]
    const host = sessionHarness({ commands: true, existing: { id: WORKER, cwd: WORKSPACE, events } })
    let fallback = 0
    host.ctx.on('approval/request', (() => { fallback += 1; return Promise.resolve('allowed-once') }) as never)
    const agent = await host.sessions.ensure(WORKER, WORKSPACE, 'worker', 'worker')
    expect(agent).toBe(host.existingAgent)
    expect(events.filter(event => event.type === 'sandbox/mode')).toHaveLength(1)
    expect(events.filter(event => event.type === 'approval/policy')).toHaveLength(1)
    const outcome = await dispatchApproval(host.ctx, agent, { agent, toolName: 'bash', callId, reason: 'escalate' }, () => Promise.resolve('unavailable'))
    expect(outcome).toBe('rejected')
    expect(fallback).toBe(0)
    expect(host.commands!.find(agent, 'permission')?.handler({})).toEqual({ kind: 'error', text: MANAGED_PERMISSION_COMMAND_DENIED })
  })

  it('rejects an agent-scoped /permission override for a managed worker while leaving ordinary agents on the global command', async () => {
    const host = sessionHarness({ commands: true })
    const global = { name: 'permission', description: 'switch permission preset', handler: () => ({ kind: 'success' as const, text: 'global' }) }
    host.commands!.register(global)
    const agent = await host.sessions.ensure(WORKER, WORKSPACE, 'worker', 'worker')
    const ordinary = buildAgent(host.ctx, `ordinary-${'e'.repeat(32)}`, WORKSPACE)
    expect(host.commands!.find(agent, 'permission')).toMatchObject({ description: 'Managed Worker permission is fixed for this Session' })
    expect(host.commands!.find(agent, 'permission')!.handler({})).toEqual({ kind: 'error', text: MANAGED_PERMISSION_COMMAND_DENIED })
    expect(host.commands!.find(ordinary, 'permission')).toBe(global)
  })

  it('binds the exact tool/call arguments by callId and fails the managed answerer closed without reaching a global allowed-once fallback', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    const events: SessionEventLike[] = []
    const agent = buildAgent(ctx, WORKER, WORKSPACE, events)
    const callId = ToolCallId('call-1')
    const argumentsText = JSON.stringify({ command: 'cat /etc/shadow', description: 'inspect host file' })
    events.push({ type: 'tool/call', data: { turn: 1, step: 1, callId, name: 'bash', arguments: argumentsText } })
    const binding = bindManagedApproval({ agent, toolName: 'bash', callId, reason: 'escalate sandbox to danger-full-access: need host file' })
    expect(binding).toMatchObject({ toolName: 'bash', callId, toolCall: { name: 'bash', callId, arguments: argumentsText } })
    let fallback = 0
    ctx.on('approval/request', (() => { fallback += 1; return Promise.resolve('allowed-once') }) as never)
    installManagedApprovalGate(agent.ctx, agent)
    const outcome = await dispatchApproval(ctx, agent, { agent, toolName: 'bash', callId, reason: 'escalate' }, () => Promise.resolve('unavailable'))
    expect(outcome).toBe('rejected')
    expect(fallback).toBe(0)
    const other = buildAgent(ctx, `ordinary-${'f'.repeat(32)}`, WORKSPACE)
    const otherOutcome = await dispatchApproval(ctx, other, { agent: other, toolName: 'bash', callId }, () => Promise.resolve('unavailable'))
    expect(otherOutcome).toBe('allowed-once')
    expect(fallback).toBe(1)
  })

  it('resolves unavailable when no answerer exists, as the native approval waterfall fails closed', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    const agent = buildAgent(ctx, WORKER, WORKSPACE)
    const outcome = await dispatchApproval(ctx, agent, { agent, toolName: 'bash', callId: ToolCallId('call-none') }, () => Promise.resolve('unavailable'))
    expect(outcome).toBe('unavailable')
  })
})

describe('worker permission primitives', () => {
  it('finds the exact tool/call raw arguments by callId in a real DSH session log', () => {
    const id = SessionId(WORKER)
    const session = Session.create(id, undefined, { version: 4, id, createdAt: 0, cwd: WORKSPACE, isSeeded: false })
    const callId = ToolCallId('call-real')
    const raw = JSON.stringify({ command: 'printf hello', description: 'write outside workspace' })
    session.append('tool/call', { turn: 1, step: 1, callId, name: 'bash', arguments: raw })
    expect(findToolCall(session, callId, 'bash')).toEqual({ callId, name: 'bash', arguments: raw })
  })

  it('verifies mode, root and approval policy without mutating the session', () => {
    const { session, events } = fakeSession(WORKER, WORKSPACE)
    const policy = fakeSandboxPolicy()
    prepareWorkerPermission(session, WORKSPACE, 'workspace-write' satisfies WorkerPermissionTier, policy)
    const before = events.length
    expect(verifyWorkerPermission(session, WORKSPACE, 'workspace-write', policy)).toEqual({ mode: 'workspace-write', workspaceRoot: WORKSPACE })
    expect(events.length).toBe(before)
  })
})
