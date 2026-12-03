import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { NamedEntries, ScopedLayers, createScope, scopeTarget, type Scope } from '@deepseek-ai/dsh-scope'
import { Sessions } from '../src/app/sessions.ts'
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
