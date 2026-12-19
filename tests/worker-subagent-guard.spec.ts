import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'
import { SessionId } from '@deepseek-ai/dsh-session'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Sessions, SUBAGENT_PRESET, WORK_DELEGATION_TOOLS } from '../src/app/sessions.ts'
import { MANAGED_PERMISSION_COMMAND_DENIED, type SandboxPolicyResolver, type WorkerPermissionTier } from '../src/app/worker-permissions.ts'

const TICKET = 'a'.repeat(32)
const ASSIGNMENT = 'b'.repeat(32)
const WORKER = `worker-${TICKET}-${ASSIGNMENT}`
const WORKSPACE = '/srv/myfish/project'

type CommandDefinition = { readonly name: string; readonly description: string; readonly handler: () => { kind: 'success' | 'error'; text: string } }

function fakeCommands() {
  const definitions = new Map<string, CommandDefinition>()
  return {
    register(definition: CommandDefinition) {
      definitions.set(definition.name, definition)
      return () => definitions.delete(definition.name)
    },
    find(name: string) { return definitions.get(name) },
  }
}

function fakeAgent(id: string, cwd: string, parent?: string) {
  const events: { type: string; data: unknown }[] = []
  const session = {
    id: SessionId(id),
    header: { cwd, ...(parent === undefined ? {} : { parentSession: SessionId(parent) }) },
    append(type: string, data: unknown) { events.push({ type, data }); return { type, data } },
    snapshotEvents: () => events,
    requestHeader: () => undefined,
  } as unknown as Session
  const agent = {
    id, session, status: 'idle', inbox: { nextTurn: [], nextStep: [], remove: () => false },
    cancel: vi.fn(), whenIdle: async () => {}, inject: vi.fn(), followup: vi.fn(), steer: vi.fn(),
  } as unknown as Agent
  return { agent, session, events }
}

function harness(options: { childMode: WorkerPermissionTier; childCwd?: string; parentTier?: WorkerPermissionTier } = { childMode: 'read-only' }) {
  const ctx = new Context()
  const commands = fakeCommands()
  const parent = fakeAgent(WORKER, WORKSPACE)
  const child = fakeAgent('subagent-1', options.childCwd ?? WORKSPACE, WORKER)
  const agents = new Map<string, Agent>([[WORKER, parent.agent], [child.agent.id, child.agent]])
  ctx.reflect.provide('agents', { get: (id: string) => agents.get(id) })
  const toolGuards: unknown[] = []
  const restrictions: { allow: string[] }[] = []
  const visibleTools = new Set(['read', 'read_image', 'glob', 'grep', 'write', 'edit', 'bash',
    'job_output', 'job_list', 'job_kill', ...WORK_DELEGATION_TOOLS])
  const agentCtx = {
    get: (name: string) => name === 'commands' ? commands : undefined,
    inject: async (_names: readonly string[], callback: (scope: { commands: ReturnType<typeof fakeCommands> }) => void) => { callback({ commands }) },
    tools: {
      get: (name: string) => visibleTools.has(name) ? { name } : undefined,
      restrict: (rule: { allow: string[] }) => { restrictions.push({ allow: [...rule.allow] }); return () => {} },
      guard: (guard: unknown) => { toolGuards.push(guard); return () => {} },
    },
    logger: { warn: vi.fn() },
  } as unknown as Context
  const policy: SandboxPolicyResolver = {
    resolve: vi.fn(() => ({ mode: options.childMode, workspaceRoot: WORKSPACE })),
  }
  const usage = vi.fn()
  const sessions = new Sessions({
    context: ctx,
    store: {
      tickets: { get: (id: string) => id === TICKET ? { id: TICKET, ended: undefined, assignments: [] } : undefined },
      settings: (() => ({ eval: { model: null }, executor: { model: null } })) as never,
      get: () => undefined, set: () => {}, keys: () => [],
    } as never,
    prompts: { current: () => ({ revision: 1, config: { skills: {} } }), version: () => ({ revision: 1, config: { skills: {} } }), compose: () => '', skills: () => new Map() } as never,
    effects: { handle: () => () => {}, enqueue: () => {}, idle: async () => {}, pending: () => false } as never,
    health: { set: () => {} } as never,
    masterId: 'master',
    lifetime: new AbortController().signal,
    sandboxPolicy: policy,
    tierFor: (_ticketId: string) => ({ tier: options.parentTier ?? 'read-only', source: 'global' as const, allowed: true }),
    closing: () => false,
    environment: () => [],
    tools: () => [],
    onTaskUsage: usage,
  })
  const limit = (agent: Agent) => (sessions as unknown as { limitSubagent(agent: Agent, agentCtx: Context): Promise<void> })
    .limitSubagent(agent, agentCtx)
  const bindings = (sessions as unknown as { bindings: Map<Agent, { subagent?: true; subagentTicketId?: string }> }).bindings
  return { ctx, sessions, commands, parent, child, agentCtx, policy, usage, limit, bindings, restrictions, toolGuards }
}

afterEach(() => { vi.restoreAllMocks() })

describe('worker native subagent guard', () => {
  it('selects a spawned-subagent preset whose own tool layer omits all delegation tools', () => {
    const patch = readFileSync(join(import.meta.dirname, '..', 'cordis.patch.yml'), 'utf8')
    const entry = (id: string): string => {
      const start = patch.indexOf(`    - id: ${id}\n`)
      if (start < 0) return ''
      const next = patch.indexOf('\n    - id: ', start + 1)
      return patch.slice(start, next < 0 ? undefined : next)
    }
    const workerPreset = entry('dsh-superagent-worker-preset')
    const subagentPreset = entry(`${SUBAGENT_PRESET}-preset`)
    expect(workerPreset).toContain(`agentPreset: ${SUBAGENT_PRESET}`)
    expect(subagentPreset).toContain(`id: ${SUBAGENT_PRESET}`)
    expect(subagentPreset).not.toMatch(/^\s*- id: delegation$/m)
    for (const name of WORK_DELEGATION_TOOLS) {
      const plugin = name === 'subagent' ? '@deepseek-ai/dsh-tool-subagent' : '@deepseek-ai/dsh-tool-subagent-control'
      expect(workerPreset).toContain(`name: '${plugin}'`)
      expect(subagentPreset).not.toContain(`name: '${plugin}'`)
    }
  })

  it('records subagentTicketId and denies the /permission command', async () => {
    const host = harness()
    await host.limit(host.child.agent)
    expect(host.bindings.get(host.child.agent)).toMatchObject({ subagent: true, subagentTicketId: TICKET })
    expect(host.commands.find('permission')?.handler()).toEqual({ kind: 'error', text: MANAGED_PERMISSION_COMMAND_DENIED })
    expect(host.child.agent.cancel).not.toHaveBeenCalled()
  })

  it('keeps read tools and never exposes delegation tools to a subagent', async () => {
    const host = harness()
    await host.limit(host.child.agent)
    const allow = host.restrictions.at(-1)?.allow ?? []
    expect(allow).toEqual(expect.arrayContaining(['read', 'glob', 'grep']))
    for (const name of WORK_DELEGATION_TOOLS) expect(allow).not.toContain(name)
  })

  it('charges subagent assistant usage to the parent ticket through the explicit ticket id', async () => {
    const host = harness()
    await host.limit(host.child.agent)
    host.sessions.install()
    ;(host.ctx as unknown as { emit(...args: unknown[]): void }).emit('session/event', host.child.session,
      { type: 'assistant/message', data: { usage: { totalTokens: 7 } } })
    expect(host.usage).toHaveBeenCalledWith(host.child.agent.id, 7, TICKET)
  })

  it('rejects a child whose sandbox is wider than the parent Worker tier and does not bind it', async () => {
    const host = harness({ childMode: 'workspace-write', parentTier: 'read-only' })
    await host.limit(host.child.agent)
    expect(host.child.agent.cancel).toHaveBeenCalled()
    expect(host.bindings.get(host.child.agent)).toBeUndefined()
    expect(host.commands.find('permission')).toBeDefined()
  })

  it('refuses every delegation tool on a bound subagent through the execution guard', async () => {
    const host = harness()
    await host.limit(host.child.agent)
    const guard = host.toolGuards.at(-1) as (execution: { readonly name: string }) => string | undefined
    for (const name of WORK_DELEGATION_TOOLS) expect(guard({ name })).toBe('SUBAGENT_DELEGATION_NOT_ALLOWED')
    expect(guard({ name: 'read' })).not.toBe('SUBAGENT_DELEGATION_NOT_ALLOWED')
  })

  it('rejects a child whose cwd differs from the parent Worker and leaves a normal same-tier child bound', async () => {
    const mismatch = harness({ childMode: 'read-only', childCwd: '/srv/other' })
    await mismatch.limit(mismatch.child.agent)
    expect(mismatch.child.agent.cancel).toHaveBeenCalled()
    expect(mismatch.bindings.get(mismatch.child.agent)).toBeUndefined()

    const normal = harness({ childMode: 'workspace-write', parentTier: 'workspace-write' })
    await normal.limit(normal.child.agent)
    expect(normal.child.agent.cancel).not.toHaveBeenCalled()
    expect(normal.bindings.get(normal.child.agent)).toMatchObject({ subagent: true, subagentTicketId: TICKET })
  })
})