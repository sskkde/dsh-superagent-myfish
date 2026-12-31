/** Lifecycle, prompt/tool/skill decoration, message delivery, and budget retry tracking for orchestrator and worker DSH sessions. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle, ModelSelection } from '@deepseek-ai/dsh-agent'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import { scopeParentOf } from '@deepseek-ai/dsh-scope'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { dirname } from 'node:path'
import { z } from 'zod'
import { key, liveTicket, type ExecutionRef, type Ticket } from '../core/index.ts'
import { assignmentOfSession, mandateInstructions, ticketOfSession } from '../executor/dsh.ts'
import { digestOf } from '../router/tool-profile.ts'
import type { HealthEntry } from '../infra/health.ts'
import { AgentDelivery, messageId } from './delivery.ts'
import type { Effects } from './effects.ts'
import type { Variable } from './execution-environment.ts'
import { RetryHealth } from './retry-health.ts'
import { initializeRoleModel, resolveRoleModel } from './role-models.ts'
import { bundledSkills } from './skill-files.ts'
import { SKILL_PREFIX, type PromptVersion, type Prompts } from './prompts.ts'
import type { Store } from './store.ts'
import { KV } from '../kv.ts'
import type { RegisterTool, Tool } from './tools/tool.ts'
import { DEFAULT_WORKER_PERMISSION_TIER, WORKER_PERMISSION_TIERS, installPermissionCommandDenial, installWorkerGuards, prepareWorkerPermission, verifyWorkerPermission, type SandboxPolicyResolver, type WorkerPermissionTier } from './worker-permissions.ts'
import { tierRank, type TierAuthorization } from './local-tiers.ts'
import type { ManagedApprovalChannel } from './worker-permissions.ts'
import { resolveEffectiveWorkerTools, type WorkerBundlePolicyConfig } from '../router/tool-bundle-policy.ts'

/** Host dependencies used by `Sessions`. */
export interface SessionsHost {
  /** DSH Cordis context: sessions, agents, persistence, and their events. */
  readonly context: Context
  readonly store: Pick<Store, 'tickets' | 'settings' | 'get' | 'set' | 'keys'>
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'compose' | 'skills'>
  readonly effects: Pick<Effects, 'enqueue' | 'handle' | 'idle' | 'pending'>
  /** The `models` health entry, which reports managed sessions waiting on a model-budget retry. */
  readonly health: HealthEntry
  readonly masterId: string
  readonly lifetime: AbortSignal
  /** Native DSH `ctx.sandboxPolicy`; a Worker session cannot be published without it. */
  readonly sandboxPolicy?: SandboxPolicyResolver
  /** Current effective tier for a ticket, used to assemble the Worker tool surface and guard every call. */
  tierFor?(ticketId: string): TierAuthorization
  /** Per-call authorization refusal for a worker tool name. */
  tierRefusal?(ticketId: string, tool: string): string | undefined
  /** Configured managed approval broker; absent keeps the stage-1 fail-closed answerer. */
  approvalChannel?: ManagedApprovalChannel
  closing(): boolean
  /** Execution environment variables for `ticket`, rendered into its worker's system prompt. */
  environment(ticket: Ticket): Variable[]
  /**
   * Tools to register on the main Session (`ticket === undefined`) or on `ticket`'s worker Session. `execution` is the
   * Assignment that Session was opened for, which the worker's tools cite on every report (R1 §7.2).
   */
  tools(agent: Agent, ticket?: Ticket, execution?: ExecutionRef): Tool[]
  /**
   * R3 §3.1: the delegated task budget guard of one real worker dispatch, evaluated on EVERY tool call against the
   * ticket's durable budget. A refusal string blocks the call; absent means the host has no budget ledger and the
   * call proceeds (tests and hosts without an executor budget).
   */
  budgetRefusal?(ticketId: string, tool: string, argsDigest?: string): string | undefined
  /**
   * A6: the provider ACTUALLY reported token usage for one model step of `agentSessionId` — the host settles it onto
   * the ticket's durable task budget. Usage the provider never reported never reaches this (and is never recorded as 0).
   */
  onTaskUsage?(agentSessionId: string, tokens: number, ticketId?: string): void
  /**
   * A7: whether `argsDigest` names an unresolved effect a PREVIOUS owner of `ticketId` recorded for `tool` — the host
   * refuses the call before any dispatch. Absent when the host has no binding ledger (tests, hosts without one).
   */
  bindingRefusal?(ticketId: string, tool: string, argsDigest: string): string | undefined
  /** Optional composition-root hook after a ticket's loaded parent and child Worker masks have been refreshed. */
  onWorkerToolsRefreshed?(ticketId: string): void
  /**
   * MyFish Router takeover: when this returns true, legacy relays and notices are not queued and any still-pending
   * ones are discarded without waking or injecting the old orchestrator main Session.
   */
  suppressLegacyMainSession?: () => boolean
}

/**
 * What Sessions registered for an agent it decorated: the releases of its prompt section, tools and skill scope, the scope
 * its skills are registered in, and the skills of one prompt revision; for a worker's subagent, only its tool limits.
 */
interface SessionBinding { disposers: (() => void)[]; scope?: Context; skills?: { revision: number; dispose: () => void }; subagent?: true; subagentTicketId?: string }

/** The agent presets Executor Sessions and the main Session are created with, which the bundle's patch defines. */
export const WORKER_PRESET = 'dsh-superagent-worker'
export const SUBAGENT_PRESET = 'dsh-superagent-worker-subagent'
export const ROUTER_PRESET = 'dsh-superagent-router'
declare module '@deepseek-ai/cordis' {
  interface Events {
    /** DSH's agent preset registry selected `agentPreset` for a Session. */
    'agent-preset/selected'(sessionId: string, agentPreset: string): void
  }
}
/**
 * The DSH tools an Executor Session works with: read-only local file access, skills and its todo list. It gets no other
 * tool the profile has, whenever it was registered: none that reaches the network (`web_search`/`web_fetch`), asks or
 * shows a person something, changes the profile, schedules work or starts goals outside the worker slots, or starts or
 * messages other Sessions. The preset's native `subagent` tool is open only through the controlled delegation profile;
 * each child is limited to the parent worker's ticket/work tools, `/permission` is denied, and a child sandbox may never
 * be wider than the parent worker's current tier. 未验证能力默认关闭（§8.3/UT19）。
 */
export const WORK_TOOLS = ['read', 'read_image', 'glob', 'grep', 'skill', 'todo_write']
export const WORK_WRITE_TOOLS = ['write', 'edit', 'bash', 'pwsh']
/** Background job tools, exposed only beside the writable tiers. */
export const WORK_JOB_TOOLS = ['job_output', 'job_list', 'job_kill']
/** Controlled delegation tools, exposed only to a parent Worker, never to its subagents. */
export const WORK_DELEGATION_TOOLS = ['subagent', 'list_subagent_models', 'send_message', 'interrupt_agent']
export interface WorkerToolAllowlistOptions {
  readonly delegation?: boolean
  readonly allowedBundles?: readonly string[]
  readonly executor?: WorkerBundlePolicyConfig
  readonly project?: string
  readonly isSubagent?: boolean
}
/** The visible work tools for one effective tier; without bundle context this keeps its historical 2/3-argument behavior. */
export const workerToolAllowlist = (tier: WorkerPermissionTier, available: (name: string) => boolean,
  options?: WorkerToolAllowlistOptions): string[] => {
  if (options?.executor !== undefined) {
    return resolveEffectiveWorkerTools({
      allowedBundles: options.allowedBundles,
      executor: options.executor,
      project: options.project,
      tier,
      isSubagent: options.isSubagent,
      available,
    })
  }
  const base = tier === 'read-only' ? WORK_TOOLS : [...WORK_TOOLS, ...WORK_WRITE_TOOLS, ...WORK_JOB_TOOLS]
  const candidates = options?.delegation === true ? [...base, ...WORK_DELEGATION_TOOLS] : base
  return candidates.filter(available)
}

/** Explicit local tool surface for role sessions; unknown tools fail closed rather than bypassing inherited-scope restrictions. */
export const ALLOWED_LOCAL_TOOLS = Object.freeze([
  'orchestrator_read', 'orchestrator_route', 'orchestrator_ticket_retry', 'orchestrator_ticket_request_status',
  'orchestrator_ticket_note', 'orchestrator_trigger_requeue', 'orchestrator_eval', 'orchestrator_eval_read', 'orchestrator_eval_decide',
  'orchestrator_thread_unsubscribe', 'orchestrator_settings_save', 'orchestrator_policy_sync', 'orchestrator_prompts_save',
  'orchestrator_thread_unrelated', 'orchestrator_thread_follow', 'orchestrator_trigger_handback', 'orchestrator_report',
  'orchestrator_request_tools', 'sticker_ingest_url',
] as const)
const LOCAL_TOOL_NAME_SET = new Set<string>(ALLOWED_LOCAL_TOOLS)

/** Rejects a role-local tool surface that is unknown, duplicated, or named like a direct-send tool. */
export function assertLocalToolSurface(names: readonly string[]): void {
  const allowed = new Set<string>(ALLOWED_LOCAL_TOOLS)
  const invalid = names.filter((name, index) => !allowed.has(name) || name.startsWith('send') || names.indexOf(name) !== index)
  if (invalid.length) throw new Error(`Unexpected local tool surface: ${[...new Set(invalid)].join(', ')}`)
}

/**
 * Creates and decorates orchestrator and worker DSH `Agent` sessions with role models, system prompt sections from `Prompts`, runtime skills, and restricted tool sets.
 * `Runtime`, `DshExecutor`, `MasterAssessor`, `Settings`, and management routes/tools use it to ensure sessions, deliver deduplicated messages via `AgentDelivery`, and process ordered `relay` and `notice` effects.
 * Feeds session events into `RetryHealth` to report model budget waits on the `models` `HealthEntry`, and durably records which prompt revisions each session has worked under in `Store` (`KV.sessions.prompts`) to authorize prompt version reads.
 */
export class Sessions {
  private readonly agentDelivery: AgentDelivery
  /** Decorated agents mapped to their registered disposers and skill scope until the agent is disposed or `Sessions.dispose()` runs. */
  private readonly bindings = new Map<Agent, SessionBinding>()
  /** Worker Agents whose managed approval and `/permission` guards are already installed. */
  private readonly workerGuards = new WeakSet<Agent>()
  /** Live Worker and subagent restriction refreshers, grouped by their shared ticket. */
  private readonly workerToolRefreshers = new Map<string, Set<() => void>>()
  /** Session IDs whose prompt, skill, tool, and model setup is composed inside `ctx.agents.create`. */
  private readonly setupSessions = new Set<string>()
  private readonly retryHealth = new RetryHealth()
  private readonly ctx: Context
  /** Registers ordered `relay` and `notice` effect handlers that deliver to the main Session. */
  constructor(private readonly host: SessionsHost) {
    this.ctx = host.context
    this.agentDelivery = new AgentDelivery(host.context)
    // Deliver relays and notices to the main Session in the order they were queued.
    host.effects.handle('relay', async ({ text }, requestId) => {
      if (this.suppressLegacyMainSession()) return
      await this.prompt(host.masterId, requestId, text, 'steer')
    }, { ordered: true })
    host.effects.handle('notice', async ({ value, summary }, name) => {
      if (this.suppressLegacyMainSession()) return
      await this.inject(name, value, summary)
    }, { ordered: true })
  }
  /** Subscribes to host agent and session events so newly created sessions are decorated and model-budget retries are reflected in health. Call once at startup. */
  install(): void {
    const ctx = this.ctx
    ctx.on('agent/disposed', ({ agent }) => {
      this.release(agent)
      this.retryHealth.clear(agent.id); this.updateModelHealth()
    })
    ctx.on('session/event', (session, event) => {
      const agent = ctx.agents.get(session.id)
      const binding = agent && agent.session === session ? this.bindings.get(agent) : undefined
      if (!agent || !binding) return
      // Subagents do not participate in retry/model health; their reported token usage is charged to the parent worker ticket.
      if (!binding.subagent) {
        this.retryHealth.observe(agent.id, event)
        this.updateModelHealth()
      }
      // A6: the provider's own token accounting for this step settles onto the ticket's durable task budget. The
      // extraction is mechanical: `totalTokens` when the adapter preserved it, else the aggregate input+output pair;
      // a step without usable accounting never settles anything (unknown usage is absent, never 0).
      if (event.type === 'assistant/message' && event.data?.usage !== undefined) {
        const usage = event.data.usage as { totalTokens?: unknown; inputTokens?: unknown; outputTokens?: unknown }
        const total = typeof usage.totalTokens === 'number' ? usage.totalTokens
          : typeof usage.inputTokens === 'number' && typeof usage.outputTokens === 'number' ? usage.inputTokens + usage.outputTokens : undefined
        if (Number.isSafeInteger(total) && total! > 0) this.host.onTaskUsage?.(agent.id, total!, binding.subagentTicketId)
      }
    })
    ctx.on('agent/created', async ({ agent }) => {
      // The registry announces our create() only after setup; avoid decorating its unpublished scope a second time.
      if (this.setupSessions.has(agent.id)) return undefined
      await this.decorate(agent, agent.ctx)
      return undefined
    })
    // Opening a Session in DSH's Web UI before its first turn may select the default preset for it: select ours again. After
    // its first turn DSH refuses any selection, which leaves it as it is.
    ctx.inject(['agentPresets'], child => {
      child.on('agent-preset/selected', (sessionId, preset) => {
        const ticketId = ticketOfSession(sessionId), agent = ctx.agents.get(sessionId as SessionId)
        const ours = sessionId === this.host.masterId ? ROUTER_PRESET : ticketId && this.host.store.tickets.get(ticketId) ? WORKER_PRESET : undefined
        if (!ours || preset === ours || !agent) return
        const presets = child.get('agentPresets') as { select(agent: Agent, preset: string): Promise<string> }
        presets.select(agent, ours).catch(() => {})
      })
    })
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle' && !this.host.closing()) { this.retryHealth.clear(agent.id); this.updateModelHealth() }
    })
  }
  /** Recompute every loaded Worker and subagent mask for `ticketId` without lifting the old mask first. */
  refreshWorkerTools(ticketId: string): void {
    const refreshers = this.workerToolRefreshers.get(ticketId)
    if (refreshers === undefined) return
    for (const refresh of [...refreshers]) refresh()
    this.host.onWorkerToolsRefreshed?.(ticketId)
  }
  /**
   * Resolves or creates session `id` in workspace `cwd`, initializes its role model and decorates it with
   * prompts/skills/tools. A Worker session gets its native sandbox tier and approval policy before publication; the role's visible tools and call guards supply its limits.
   * R2 fail closed（§8.2）：创建只走 `ctx.agents.create({setup})`（setup 在发布前完成），缺该 API 直接抛错，
   * 不再退回旧 controller 创建路径；复用既有会话必须带有我们 setup 路径写入的已验证代次记录，
   * 否则 fence（不装饰、不投递），由部署侧移除 stale 会话后换代重建。
   */
  async ensure(id: string, cwd: string, title: string, role: 'orchestrator' | 'worker', tier: WorkerPermissionTier = DEFAULT_WORKER_PERMISSION_TIER): Promise<Agent> {
    const ctx = this.ctx
    const permission = role === 'worker' ? tier : undefined
    if (permission !== undefined) this.requireSandboxPolicy()
    let result = await ctx.sessionController.resolveAgent(id as SessionId)
    let agent: Agent
    let createdHandle: AgentHandle | undefined
    if ('error' in result && result.error.code === 'session/not-found') {
      const settings = this.host.store.settings()
      const model = role === 'orchestrator' ? settings.eval.model : settings.executor.model
      const create = (ctx.agents as unknown as { create?: unknown }).create
      if (typeof create !== 'function') {
        // 生产 fail closed：单测需要旧接缝时显式实现 agents.create({setup})（见 tests/runtime.spec.ts 的 fake）。
        throw new Error(`SESSION_SETUP_API_MISSING: cannot create ${id} without ctx.agents.create({setup}); the legacy creation fallback is closed`)
      }
      createdHandle = await this.createViaAgentsSetup(id, cwd, role, model, permission)
      agent = createdHandle.agent
      // 换代登记：setup 路径创建并验证过的会话记入 KV（同一权威 Store），复用与重启只认这一记录。
      const previous = this.host.store.get(KV.sessions.verified(id))
      this.host.store.set(KV.sessions.verified(id), { generation: (previous?.generation ?? 0) + 1, at: new Date().toISOString() })
    } else if ('error' in result) {
      throw result.error
    } else {
      // 代次 fence：没有已验证记录的既有会话（旧版本/外部创建）不得复用——不装饰、不投递、不接管。
      if (this.host.store.get(KV.sessions.verified(id)) === undefined) {
        throw new Error(`SESSION_UNVERIFIED_GENERATION: ${id} has no verified role-session record; refusing to reuse an unverified session (remove the stale session so the next ensure creates a verified generation)`)
      }
      const settings = this.host.store.settings()
      agent = result.agent
      if (permission !== undefined) {
        this.verifyReusedWorkerPermission(id, agent, cwd, permission)
        await this.installWorkerGuardsOnce(agent.ctx, agent)
      }
      await initializeRoleModel(ctx, agent, role === 'orchestrator' ? settings.eval.model : settings.executor.model)
      await this.decorate(agent, agent.ctx)
    }
    try {
      await ctx.sessionController.rename({ sessionId: id as SessionId, title })
    } catch (error) {
      await createdHandle?.dispose().catch(() => { /* Preserve the rename failure. */ })
      throw error
    }
    return agent
  }
  /**
   * Creates a role Agent with all plugin contributions installed before the host publishes its session or agent.
   * This is the only creation path (R2 §8.2): the setup API must exist, and the record written after it is what a later
   * reuse checks. The R2 isolated-host `role_setup_order` check in `tests/fixtures/myfish-isolated-host.mjs --stage r2`
   * demonstrates the create → setup → commit → created order on the production RC2 0.2.1-rc.2 host.
   */
  private async createViaAgentsSetup(id: string, cwd: string, role: 'orchestrator' | 'worker', model: Parameters<typeof initializeRoleModel>[2],
    permission?: WorkerPermissionTier): Promise<AgentHandle> {
    const ctx = this.ctx
    const presets = ctx.get('agentPresets' as never) as {
      resolve?: (id?: string) => Promise<{ id: string }>
      mount?: (agentCtx: Context, id?: string) => Promise<{ id: string }>
    } | undefined
    const wantedPreset = role === 'worker' ? WORKER_PRESET : ROUTER_PRESET
    // Fail closed before a Session exists when the registry cannot resolve the role's preset.
    const resolvedPreset = typeof presets?.resolve === 'function' ? (await presets.resolve(wantedPreset)).id : wantedPreset
    let selected: ModelSelection | undefined
    let agentOptions: ModelSelection | undefined
    if (model !== null) {
      // Resolve once here: the same selection seeds agentOptions and initializeRoleModel; setup must not resolve again.
      selected = await resolveRoleModel(ctx, model)
      agentOptions = selected
    } else {
      agentOptions = this.hostDefaultAgentOptions()
    }
    const setup = async (agentCtx: Context, agent: Agent): Promise<void> => {
      // Mount the role preset first, as sessionController.composeAgent does: decorate/workOnly/restrictMaster must see the
      // preset's scope and tools. A minimal host without a preset registry keeps the historical bare setup.
      if (typeof presets?.mount === 'function') await presets.mount(agentCtx, resolvedPreset)
      // The setup callback receives the agent's own context, which carries no service injections: flush persistence through
      // the plugin context that owns the injection instead of throwing on `agentCtx.sessionPersistence` (R3 §12.1).
      await initializeRoleModel(agentCtx, agent, model, this.ctx, selected)
      await this.decorate(agent, agentCtx)
      if (permission !== undefined) {
        try {
          prepareWorkerPermission(agent.session, cwd, permission, this.requireSandboxPolicy())
          await this.installWorkerGuardsOnce(agentCtx, agent)
        } catch (error) { this.release(agent); throw error }
      }
    }
    this.setupSessions.add(id)
    try {
      return await ctx.agents.create({ sessionId: id as SessionId, ...(agentOptions === undefined ? {} : { agentOptions }), meta: { cwd,
        agentPreset: resolvedPreset }, setup })
    } finally {
      this.setupSessions.delete(id)
    }
  }
  /** The host's current default model, when the service is mounted and returns a non-empty provider/model pair. */
  private hostDefaultAgentOptions(): ModelSelection | undefined {
    try {
      const service = this.ctx.get('agentDefaultModel' as never) as { currentSelection?: () => unknown } | undefined
      if (typeof service !== 'object' || service === null || typeof service.currentSelection !== 'function') return undefined
      const selection = service.currentSelection()
      if (typeof selection !== 'object' || selection === null) return undefined
      const { provider, model } = selection as { provider?: unknown; model?: unknown }
      if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') return undefined
      return { provider, model }
    } catch { return undefined }
  }
  private async installWorkerGuardsOnce(agentCtx: Context, agent: Agent): Promise<void> {
    if (this.workerGuards.has(agent)) return
    this.workerGuards.add(agent)
    try { await installWorkerGuards(agentCtx, agent, this.host.approvalChannel) }
    catch (error) { this.workerGuards.delete(agent); throw error }
  }
  private requireSandboxPolicy(): SandboxPolicyResolver {
    const policy = this.host.sandboxPolicy ?? (this.ctx.get('sandboxPolicy' as never) as SandboxPolicyResolver | undefined)
    if (policy === undefined) throw new Error('WORKER_SANDBOX_POLICY_MISSING: ctx.sandboxPolicy is not composed; refusing to publish a Worker Session without verifiable native sandbox policy')
    return policy
  }
  private verifyReusedWorkerPermission(id: string, agent: Agent, cwd: string, tier: WorkerPermissionTier): void {
    try {
      verifyWorkerPermission(agent.session, cwd, tier, this.requireSandboxPolicy())
    } catch (error) {
      this.ctx.logger.warn('dsh-superagent: refusing to reuse Worker session %s: %s', id, String(error))
      throw error
    }
  }
  /** Returns whether `sessionId` already holds the message delivered under `requestId`, or `false` if the session does not exist. */
  async holds(sessionId: string, requestId: string): Promise<boolean> {
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    return !('error' in result) && await this.agentDelivery.holds(result.agent, key(requestId))
  }
  /** Deliver a message once per request id: to the next turn, the current one, or `inject`ed with its label without waking the agent. */
  async prompt(sessionId: string, requestId: string, text: string, mode: 'queue' | 'steer' | { inject: string }, authorize?: () => void,
    accepted?: () => void): Promise<void> {
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    if ('error' in result) throw result.error
    await this.agentDelivery.send(result.agent, key(requestId), text, mode, this.host.lifetime, authorize, accepted)
  }
  /** The id of the message `prompt` delivers under `requestId`, which DSH's inbox events name it by. */
  promptedId(requestId: string): MessageId { return messageId(key(requestId)) }
  /** Whether the MyFish Router owns the main Session, so legacy relay/notice delivery through it is suppressed. */
  private suppressLegacyMainSession(): boolean { return this.host.suppressLegacyMainSession?.() === true }
  /** Enqueues a steering relay to the main Session; relays are durable and retried by `Effects` until delivered, at most once per `requestId`. */
  relay(requestId: string, text: string): void {
    if (this.suppressLegacyMainSession()) return
    this.host.effects.enqueue('relay', requestId, { text })
  }
  /** Enqueues a durable background notice for injection into the main Session; a new notice with the same `name` replaces a still-waiting notice of that `name`. */
  notify(name: string, value: Record<string, unknown>, summary: string): void {
    if (this.suppressLegacyMainSession()) return
    this.host.effects.enqueue('notice', name, { value, summary })
  }
  /** Waits for currently runnable `notice` effects to settle and returns `'injected'` if notice `name` has reached the main Session or `'pending'` if it is still queued. */
  async delivery(name: string): Promise<'injected' | 'pending'> {
    await this.host.effects.idle('notice')
    return this.host.effects.pending('notice', name) ? 'pending' : 'injected'
  }
  /** Injects a notice into the main Session without waking it; no-op if the main Session does not exist yet. */
  private async inject(name: string, value: Record<string, unknown>, summary: string): Promise<void> {
    const resolved = await this.ctx.sessionController.resolveAgent(this.host.masterId as SessionId)
    if ('error' in resolved) return
    // Deduplicate by notice name and payload hash so retries are idempotent while updated payloads still deliver.
    const text = JSON.stringify(value)
    await this.agentDelivery.send(resolved.agent, `notice:${name}:${key(text)}`, text, { inject: summary }, this.host.lifetime)
  }
  /** Returns the current prompt revision, the active prompt revision of each loaded Session, and whether the main Session still has a pending `'prompts'` notice. */
  status() {
    const { store, prompts, effects } = this.host
    const sessions = store.keys(KV.sessions.prompts).flatMap(name => {
      const sessionId = name.slice(KV.sessions.prompts.prefix.length), revision = store.get(name)?.at(-1)
      return this.ctx.agents.get(sessionId as SessionId) && revision !== undefined ? [{ sessionId, revision }] : []
    })
    return { revision: prompts.current().revision, sessions, notificationPending: effects.pending('notice', 'prompts') }
  }
  /** Returns the prompt version a Session runs under (the one bound on its latest model request, or the current version). */
  promptVersion(sessionId: string): PromptVersion {
    const revision = this.host.store.get(KV.sessions.prompts(sessionId))?.at(-1)
    return revision === undefined ? this.host.prompts.current() : this.host.prompts.version(revision)
  }
  /** Whether a Session is authorized to read `revision` (its active revision or any revision it previously ran under). */
  mayRead(sessionId: string, revision: number): boolean {
    return revision === this.promptVersion(sessionId).revision || (this.host.store.get(KV.sessions.prompts(sessionId)) ?? []).includes(revision)
  }
  /** Returns a tool registrar for `agent` that renders tool output as JSON text and attaches `output.image` as an image when present. */
  private registerTool(agentCtx: Context, binding: SessionBinding, ticketId?: string): RegisterTool {
    return (name, description, schema, execute) => {
      binding.disposers.push(agentCtx.tools.register({ name, description, parameters: z.toJSONSchema(schema),
        output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => {
          const text = { type: 'text' as const, text: JSON.stringify(value) }
          const image = value && typeof value === 'object' && 'image' in value ? (value as { image: never }).image : undefined
          return image ? [text, { type: 'image' as const, attachment: image }] : [text]
        } },
        execute: (args, execution) => {
          const parsed = schema.parse(args)
          // A7: a delegated owner's registered tool call cannot redo an effect a PREVIOUS owner bound as unresolved —
          // the guard here has no args, so the registered wrapper is where the digest check lives.
          if (ticketId !== undefined) {
            const tierRefusal = this.host.tierRefusal?.(ticketId, name)
            if (tierRefusal !== undefined) throw new Error(tierRefusal)
            const refusal = this.host.bindingRefusal?.(ticketId, name, digestOf(parsed))
            if (refusal !== undefined) throw new Error(refusal)
          }
          // Pass the DSH execution context through so a tool can conclude the turn itself; older hosts may lack concludeTurn.
          return execute(parsed, execution.signal, execution)
        } }))
    }
  }
  /** Returns `sessionId`'s active model-budget retry state (`{ model_retry }`) for status listings, or `{}` when not waiting on one. */
  modelRetry(sessionId: string | undefined) {
    const retry = sessionId ? this.retryHealth.get(sessionId) : undefined
    return retry ? { model_retry: retry } : {}
  }
  private updateModelHealth(): void {
    const retries = this.retryHealth.list()
    this.host.health.set(retries.length
      ? { state: 'error', detail: retries.slice(0, 5).map(item => `${item.sessionId}: ${item.provider} is over its model budget; retried ${item.attempts} times, waiting since ${item.since}; the model and retry policy are unchanged`).join('; ') + (retries.length > 5 ? `; ${retries.length - 5} more Sessions` : ''), at: retries.at(-1)!.lastAt }
      : { state: 'ready', detail: 'No managed Session is waiting on a model budget retry' })
  }
  private ticketOf(agent: Agent): Ticket | undefined {
    const ticketId = ticketOfSession(agent.id)
    return ticketId === undefined ? undefined : this.host.store.tickets.get(ticketId)
  }
  private async decorate(agent: Agent, agentCtx: Context = agent.ctx): Promise<void> {
    if (this.bindings.has(agent)) return
    const host = this.host
    const master = agent.id === host.masterId
    const ticket = master ? undefined : this.ticketOf(agent)
    if (!master && !ticket) { await this.limitSubagent(agent, agentCtx); return }
    const binding: SessionBinding = { disposers: [] }
    this.bindings.set(agent, binding)
    try {
      this.retryHealth.restore(agent.id, agent.session.snapshotEvents())
      if (agent.status === 'idle') this.retryHealth.clear(agent.id)
      this.updateModelHealth()
      // Disable variable interpolation so literal ${{ ... }} expressions in team prompts are preserved.
      binding.disposers.push(agentCtx.systemPrompt.section({ name: 'dsh-superagent-policy', order: 9999, interpolate: false, text: context => {
        const version = this.promptFor(agent, context.signal !== undefined)
        const current = ticket && host.store.tickets.get(ticket.id)
        const composed = host.prompts.compose(version.config, master ? 'orchestrator' : 'worker', current ? host.environment(current) : undefined,
          !master && current?.execution?.backend !== undefined ? { local: current.execution.backend === 'local' } : undefined)
        return `[dsh-superagent prompt revision ${version.revision}]\n${composed}\n${current ? mandateInstructions(current.mandate) : ''}`
      }, ...(master ? { complete: true } : {}) }))
      // A recreated skill scope (e.g. after the skills service restarts) starts empty, so reset `binding.skills` before rebinding.
      const skillScope = agentCtx.inject(['skills'], scope => {
        binding.scope = scope
        binding.skills = undefined
        this.bindSkills(binding, host.prompts.current())
      })
      binding.disposers.push(() => { skillScope.dispose().catch((error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release a skill scope: %s', String(error)) }) })
      await skillScope
      // Bail out if the agent was disposed while awaiting the skill scope.
      if (this.bindings.get(agent) !== binding) return
      const assignment = master ? undefined : assignmentOfSession(agent.id)
      const ownerEpoch = ticket === undefined || assignment === undefined ? 0 : ticket.assignments.findIndex(item => item.id === assignment) + 1
      const execution = ticket !== undefined && assignment !== undefined && ownerEpoch > 0
        ? { ticketId: ticket.id, assignmentId: assignment, ownerEpoch } : undefined
      const localTools = host.tools(agent, ticket, execution)
      const register = this.registerTool(agentCtx, binding, master ? undefined : ticket?.id)
      for (const tool of localTools) register(tool.name, tool.description, tool.schema, tool.execute)
      if (master) {
        binding.disposers.push(this.restrictMaster(agent, agentCtx))
      } else {
        // An Executor Session keeps the profile's work tools it has, which DSH requires to be known; its own tools are not masked.
        binding.disposers.push(...this.workOnly(agent, ticket!.id, agentCtx, { delegation: true }))
        await this.installWorkerGuardsOnce(agentCtx, agent)
      }
      // Check the complete scope-local registration once: restrict() does not mask tools registered in this scope.
      assertLocalToolSurface(localTools.map(tool => tool.name))
    } catch (error) {
      this.release(agent)
      this.retryHealth.clear(agent.id)
      this.updateModelHealth()
      throw error
    }
  }
  /**
   * The main Session keeps only the read tools its router preset contributes (`skill`/`read`/`read_image`) beside its own
   * registered control tools. The preset's tools reach it through the agent plane, which DSH mounts around
   * `create({ setup })` and rebinds when a preset revision changes, so `restrict()` can run after setup: unlike the worker
   * path, a name that is not readable yet cannot be named at all (R3 §12.1). The mask is installed as soon as the tools
   * are known — never by throwing out of `decorate()`, which would leave the whole plugin inactive on a restart.
   */
  private restrictMaster(agent: Agent, agentCtx: Context): () => void {
    const allow = ['skill', 'read', 'read_image']
    const disposers: (() => void)[] = []
    const removers: (() => void)[] = []
    let applied = false
    const stopWatching = (): void => { for (const remove of removers.splice(0)) remove() }
    const restrictTo = (names: string[]): boolean => {
      disposers.push(agentCtx.tools.restrict({ allow: names }))
      applied = true
      stopWatching()
      return true
    }
    const attempt = (): boolean => {
      if (applied) return true
      // A minimal host (tests, hosts with a register-only tools stub) has no scoped read-back: keep the historical list.
      let known: string[]
      try { known = typeof agentCtx.tools.get === 'function' ? allow.filter(name => agentCtx.tools.get(name) !== undefined) : allow }
      catch { known = allow }
      if (known.length === 0) return false
      try { return restrictTo(known) } catch (error) {
        this.ctx.logger.warn('dsh-superagent waits for the main Session tools before restricting them: %s', String(error))
        return false
      }
    }
    if (!attempt()) {
      const watch = (): void => { try { attempt() } catch (error) { this.ctx.logger.warn('dsh-superagent could not restrict the main Session tools: %s', String(error)) } }
      removers.push(
        this.ctx.on('tools/change', watch),
        this.ctx.on('agent-preset/selected', (sessionId: string) => { if (sessionId === agent.id) watch() }),
      )
      disposers.push(stopWatching)
    }
    return () => { stopWatching(); for (const dispose of disposers.splice(0)) dispose() }
  }
  /**
   * An Executor Session's tools: only the profile's work tools, which DSH requires to be known, and none once its ticket
   * ended. A failed or blocked worker keeps its tools, so a person may continue it in its Session; only automated input waits
   * (see the executor). Read inherited tools through the parent scope, which includes the preset's tools. The global view
   * misses preset tools; the agent's own view also includes local tools such as subagent, which restrict refuses to name.
   */
  private workOnly(agent: Agent, ticketId: string, agentCtx: Context = agent.ctx,
    options?: { readonly delegation?: boolean }): (() => void)[] {
    const store = this.host.store
    const delegation = options?.delegation === true
    let restrictDisposer: (() => void) | undefined
    let guardDisposer: (() => void) | undefined
    let lastKey: string | undefined
    let reconciling = false
    let disposed = false
    const removers: (() => void)[] = []
    const currentAllow = (): string[] => {
      const current = store.tickets.get(ticketId)
      if (!current || !liveTicket(current)) return []
      const authority = this.host.tierFor?.(ticketId)
      if (authority !== undefined && !authority.allowed) return []
      const tier = authority?.tier ?? current.execution?.tier ?? 'read-only'
      const parent = scopeParentOf(agent)
      const available = (name: string): boolean => agentCtx.tools.get(name, parent) !== undefined
      const raw = store.settings().executor as Partial<WorkerBundlePolicyConfig>
      const hasBundleConfig = typeof raw.webResearchEnabled === 'boolean'
        && Array.isArray(raw.networkDeniedProjects) && Array.isArray(raw.customBundles)
      // Legacy tickets have no bundle field and retain their pre-D6 tier-based worker surface. An explicit [] is new
      // authorization state; missing policy data for it is fail-closed rather than a fallback to legacy permissions.
      if (current.execution?.allowedBundles === undefined) return workerToolAllowlist(tier, available, { delegation })
      if (!hasBundleConfig) return []
      return workerToolAllowlist(tier, available, {
        delegation,
        allowedBundles: current.execution.allowedBundles,
        executor: raw as WorkerBundlePolicyConfig,
        project: current.execution.project,
        isSubagent: !delegation,
      })
    }
    const applyRestrict = (): void => {
      if (disposed) return
      const nextAllow = currentAllow()
      const nextKey = nextAllow.join('\0')
      // `restrict()` announces `tools/change`; an identical mask must not loop back into another restrict.
      if (nextKey === lastKey) return
      reconciling = true
      const previous = restrictDisposer
      try {
        // Install the replacement before lifting the previous one: failing here must never leave an unrestricted window.
        restrictDisposer = agentCtx.tools.restrict({ allow: nextAllow })
        lastKey = nextKey
        if (previous !== undefined) {
          try { previous() } catch (error) {
            this.ctx.logger.warn('dsh-superagent could not lift the previous Worker tool restriction: %s', String(error))
          }
        }
      } catch (error) {
        this.ctx.logger.warn('dsh-superagent could not update the Worker tool restriction for %s: %s', agent.id, String(error))
        if (previous === undefined) {
          try { restrictDisposer = agentCtx.tools.restrict({ allow: [] }); lastKey = '' } catch (fallbackError) {
            this.ctx.logger.warn('dsh-superagent could not install the fail-closed Worker tool restriction for %s: %s', agent.id, String(fallbackError))
          }
        }
      } finally { reconciling = false }
    }
    const refreshers = this.workerToolRefreshers.get(ticketId) ?? new Set<() => void>()
    refreshers.add(applyRestrict)
    this.workerToolRefreshers.set(ticketId, refreshers)
    // 0ms fail-closed: an empty mask is installed before any asynchronous preset tool can arrive.
    applyRestrict()
    guardDisposer = agentCtx.tools.guard(execution => {
      if (!delegation && execution !== undefined && WORK_DELEGATION_TOOLS.includes(execution.name)) {
        return 'SUBAGENT_DELEGATION_NOT_ALLOWED'
      }
      const current = store.tickets.get(ticketId)
      if (!current || !liveTicket(current)) return 'Ticket ended; new work needs a new authorized ticket'
      const authority = this.host.tierFor?.(ticketId)
      if (authority !== undefined && !authority.allowed) return `TIER_AUTHORIZATION_INVALID: ${authority.reason ?? 'UNKNOWN'}`
      if (execution !== undefined && !LOCAL_TOOL_NAME_SET.has(execution.name) && !currentAllow().includes(execution.name)) {
        return `WORKER_BUNDLE_TOOL_NOT_ALLOWED: ${execution.name}`
      }
      const tierRefusal = execution === undefined ? undefined : this.host.tierRefusal?.(ticketId, execution.name)
      if (tierRefusal !== undefined) return tierRefusal
      // R3 §3.1: the durable delegated task budget is charged (or refused) on every real dispatch of this Session —
      // built-in work tools included, not only the registered control tools.
      return this.host.budgetRefusal?.(ticketId, 'work') ?? undefined
    })
    if (typeof this.ctx.on === 'function') {
      const reconcile = (): void => {
        if (reconciling || disposed) return
        try { applyRestrict() } catch (error) {
          this.ctx.logger.warn('dsh-superagent could not reconcile the Worker tools for %s: %s', agent.id, String(error))
        }
      }
      removers.push(this.ctx.on('tools/change', reconcile))
      removers.push(this.ctx.on('agent-preset/selected', (sessionId: string) => { if (sessionId === agent.id) reconcile() }))
    }
    return [() => {
      disposed = true
      refreshers.delete(applyRestrict)
      if (refreshers.size === 0) this.workerToolRefreshers.delete(ticketId)
      for (const remove of removers.splice(0)) {
        try { remove() } catch (error) { this.ctx.logger.warn('dsh-superagent could not remove a Worker tool listener: %s', String(error)) }
      }
      const restrict = restrictDisposer; restrictDisposer = undefined
      try { restrict?.() } catch (error) { this.ctx.logger.warn('dsh-superagent could not release the Worker tool restriction: %s', String(error)) }
      const guard = guardDisposer; guardDisposer = undefined
      try { guard?.() } catch (error) { this.ctx.logger.warn('dsh-superagent could not release the Worker tool guard: %s', String(error)) }
    }]
  }
  /**
   * A subagent of an Executor Session, or of one of its subagents, runs under `SUBAGENT_PRESET`, which has the worker's work
   * tools but no delegation tools of its own. It gets the same scoped tools as the worker, and none once the ticket ended.
   * Any other agent is left as it is.
   */
  private async limitSubagent(agent: Agent, agentCtx: Context = agent.ctx): Promise<void> {
    let parent = agent.session.header.parentSession
    // Up the subagents' parents to the worker, which are loaded while their subagents run.
    for (let depth = 0; parent !== undefined && ticketOfSession(parent) === undefined && depth < 8; depth++) {
      parent = this.ctx.agents.get(parent)?.session.header.parentSession
    }
    const ticketId = parent === undefined ? undefined : ticketOfSession(parent)
    if (ticketId === undefined || !this.host.store.tickets.get(ticketId)) return
    await installPermissionCommandDenial(agentCtx)
    const parentAgent = parent === undefined ? undefined : this.ctx.agents.get(parent as SessionId)
    const sandboxPolicy = this.host.sandboxPolicy ?? (this.ctx.get('sandboxPolicy' as never) as SandboxPolicyResolver | undefined)
    const parentTier = this.host.tierFor?.(ticketId)?.tier
    if (sandboxPolicy !== undefined && parentTier !== undefined) {
      try {
        const child = sandboxPolicy.resolve({ session: agent.session })
        const childTier = WORKER_PERMISSION_TIERS.find(tier => tier === child.mode)
        if (parentAgent?.session.header.cwd === undefined || agent.session.header.cwd !== parentAgent.session.header.cwd
          || childTier === undefined || tierRank(childTier) > tierRank(parentTier)) {
          throw new Error(`WORKER_SUBAGENT_PERMISSION_INVALID: cwd=${String(agent.session.header.cwd)}, child=${String(child.mode)}, parent=${parentTier}`)
        }
      } catch (error) {
        this.ctx.logger.warn('dsh-superagent: rejecting subagent %s: %s', agent.id, String(error))
        ;(agent as unknown as { cancel?: (cause: unknown) => void }).cancel?.({ kind: 'hook', reason: 'worker-subagent-permission-invalid' })
        return
      }
    }
    this.bindings.set(agent, { disposers: this.workOnly(agent, ticketId, agentCtx, { delegation: false }), subagent: true, subagentTicketId: ticketId })
  }
  /** Register the skills of a prompt version in the agent's skill scope, in place of an earlier version's. */
  private bindSkills(binding: SessionBinding, version: PromptVersion): void {
    const { scope, skills: previous } = binding
    if (!scope || previous?.revision === version.revision) return
    previous?.dispose()
    const disposers: (() => void)[] = []
    for (const [name, content] of this.host.prompts.skills(version.config)) {
      const bundled = name === 'feishu' || name === 'github' ? bundledSkills[name] : undefined
      const body = version.config.skills[name] ?? ''
      const description = bundled?.description ?? (body.replace(/\s+/g, ' ').slice(0, 120) || 'Custom dsh-superagent operational skill.')
      disposers.push(scope.skills.register({ name: `${SKILL_PREFIX}${name}`, description, content, source: 'runtime',
        ...(bundled ? { resourceBase: { kind: 'directory' as const, path: dirname(bundled.path) } } : {}) }))
    }
    binding.skills = { revision: version.revision, dispose: () => { disposers.forEach(dispose => dispose()) } }
  }
  /** Return the current prompt version, updating the agent's skills and recording the revision in Store when bound to a model request. */
  private promptFor(agent: Agent, bind: boolean): PromptVersion {
    const version = this.host.prompts.current()
    if (!bind) return version
    const binding = this.bindings.get(agent)
    if (binding) this.bindSkills(binding, version)
    const { store } = this.host
    const revisions = store.get(KV.sessions.prompts(agent.id)) ?? []
    const bound = [...revisions.filter(revision => revision !== version.revision), version.revision]
    if (revisions.at(-1) !== version.revision) store.set(KV.sessions.prompts(agent.id), bound)
    return version
  }
  /** Releases registrations for `agent` in reverse order (LIFO); disposing its skill scope releases its skills as well. */
  private release(agent: Agent): void {
    const binding = this.bindings.get(agent)
    if (!binding) return
    this.bindings.delete(agent)
    binding.skills?.dispose()
    for (const dispose of binding.disposers.splice(0).reverse()) {
      try { dispose() } catch (error) { this.ctx.logger.warn('dsh-superagent could not release what it registered for a Session: %s', String(error)) }
    }
  }
  /** Releases prompt sections, skills, and tools registered by `Sessions` across all decorated agents. */
  dispose(): void { for (const agent of [...this.bindings.keys()]) this.release(agent) }
}
