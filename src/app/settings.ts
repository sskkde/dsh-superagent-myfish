/** Block-scoped settings validation, optimistic concurrency saves, processing pause control, and source policy synchronization. */
import type { Context } from '@deepseek-ai/cordis'
import { mkdirSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { UserError, type EngineForSettings } from '../core/index.ts'
import { DialogueConfigSchema, EvalConfigSchema, ExecutorConfigSchema, JevSettingsSchema, PolicyConfigSchema, ProjectNameSchema, RoleModelsConfigSchema, SettingsSchema, policyEffects, policyVersion } from '../policy.ts'
import type { Settings as SettingsValue, SettingsBlock, SettingsOrigin, SettingsSave } from '../policy.ts'
import type { SourceHost } from '../sources/host.ts'
import type { HealthBoard, HealthEntry } from '../infra/health.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import { resolveRoleModel } from './role-models.ts'
import { jevConfigProblem } from '../router/jev-openai-chat.ts'
import type { JevDeploymentConfig } from '../deployment.ts'
import { canonicalLocalProjects, canonicalProjectsRoot } from './local-projects.ts'
import { changedPaths, settingsNotice } from './notices.ts'
import type { Sessions } from './sessions.ts'
import { setupChanged, type Setup } from './setup.ts'
import type { Store } from './store.ts'
import { KV } from '../kv.ts'

/**
 * Indicates an optimistic concurrency conflict when saving or syncing a settings block against a stale revision.
 * Thrown by `Settings.save` and `Settings.sync` and translated into an HTTP 409 response by the management routes.
 */
export class SettingsConflict extends Error {}
const now = (): string => new Date().toISOString()
/**
 * #46 D2: validate the runtime Jev override block beyond the field schema — endpoint scheme/path for the provider and
 * the `apiKeyEnv` variable name. Raised as a ZodError (HTTP 400 `Invalid settings: jev`) and never echoing a secret.
 */
const jevSettingsSchema = JevSettingsSchema.superRefine((value, context) => {
  if (value.endpoint === null || value.endpoint === '' || value.endpoint === undefined) return
  // A block without its own provider inherits the deployment YAML provider, which is not readable here; accept either
  // provider's path convention so a partial override never fails on the other provider's path.
  const providers = value.provider === null ? (['neohorse', 'openai-chat'] as const) : [value.provider]
  let problem: string | undefined
  for (const provider of providers) {
    problem = jevConfigProblem(runtimeConfigFromSettings({ ...value, provider }))
    if (problem === undefined) break
  }
  if (problem !== undefined) context.addIssue({ code: 'custom', path: ['endpoint'], message: problem })
})
/** Map the runtime `jev` settings block onto the transport-facing deployment config shape. */
function runtimeConfigFromSettings(jev: SettingsValue['jev']): JevDeploymentConfig {
  return {
    enabled: jev.enabled ?? undefined,
    provider: jev.provider ?? undefined,
    mode: jev.mode ?? undefined,
    endpoint: jev.endpoint ?? undefined,
    model: jev.model ?? undefined,
    apiKeyEnv: jev.apiKeyEnv ?? undefined,
    deadlineMs: jev.deadlineMs ?? undefined,
    bypassMinConfidence: jev.bypassMinConfidence ?? undefined,
  }
}
/** Executor settings that control shell execution paths, prepare commands, and command shims. */
const environment = ({ executor }: SettingsValue) => JSON.stringify([executor.directory, executor.projectsRoot, executor.prepare, executor.blockedCommands, executor.localProjects, executor.defaultTier,
  executor.webResearchEnabled, executor.networkDeniedProjects, executor.customBundles])

/** Schema parser, settings merger, and non-panel origin guard for one settings block kind. */
interface Block {
  parse(value: unknown, sources: SourceRegistry, id: string): unknown
  merge(settings: SettingsValue, value: unknown, id: string): SettingsValue
  guard?(current: SettingsValue, candidate: SettingsValue, origin: SettingsOrigin): void
}
const BLOCKS: Record<'policy' | 'eval' | 'executor' | 'dialogue' | 'models' | 'jev' | 'source', Block> = {
  policy: {
    parse: (value, sources) => {
      const policy = PolicyConfigSchema.parse(value)
      return { ...policy, sources: sources.validatePolicy(policy.sources) }
    },
    merge: (settings, value) => ({ ...settings, policy: value as SettingsValue['policy'] }),
  },
  eval: { parse: value => EvalConfigSchema.parse(value), merge: (settings, value) => ({ ...settings, eval: value as SettingsValue['eval'] }) },
  executor: {
    parse: value => ExecutorConfigSchema.parse(value),
    merge: (settings, value) => ({ ...settings, executor: value as SettingsValue['executor'] }),
    // Only the management panel may modify shell execution paths or commands.
    guard: (current, candidate, origin) => { if (origin !== 'panel' && environment(current) !== environment(candidate)) throw new UserError('panelOnlyEnvironment') },
  },
  // D9: hot-updatable runtime rhythm config; no panel-only fields, so tools and the panel may both save it.
  dialogue: {
    parse: value => DialogueConfigSchema.parse(value),
    merge: (settings, value) => ({ ...settings, dialogue: value as SettingsValue['dialogue'] }),
  },
  // #46 D1: runtime Brain/Dialogue model overrides; `null` inherits deployment YAML then the DSH default.
  models: {
    parse: value => RoleModelsConfigSchema.parse(value),
    merge: (settings, value) => ({ ...settings, models: value as SettingsValue['models'] }),
  },
  // #46 D1/D2: runtime Jev override block; carries only the `apiKeyEnv` variable name, never a secret value.
  jev: {
    parse: value => jevSettingsSchema.parse(value),
    merge: (settings, value) => ({ ...settings, jev: value as SettingsValue['jev'] }),
  },
  source: {
    parse: (value, sources, id) => sources.validate(id, z.object({ enabled: z.boolean(), config: z.unknown() }).parse(value)),
    merge: (settings, value, id) => ({ ...settings, sources: { ...settings.sources, [id]: value as SettingsValue['sources'][string] } }),
    // Only the management panel may switch source accounts.
    guard: (current, candidate, origin) => { if (origin !== 'panel' && setupChanged(current, candidate)) throw new UserError('panelOnlyAccounts') },
  },
}

/** Host dependencies used by `Settings`. */
export interface SettingsHost {
  readonly store: Pick<Store, 'settings' | 'saveSettings' | 'blockRevision' | 'atomic' | 'tickets' | 'get'>
  readonly sources: SourceRegistry
  /** Notified when a settings save changes the policy version. */
  readonly engine: EngineForSettings
  /** Health board where each source's policy sync reports under `sync:<id>`. */
  readonly health: Pick<HealthBoard, 'claim'>
  /** DSH Cordis context used to validate and resolve role models. */
  readonly context: Context
  readonly lifetime: AbortSignal
  /** Session manager through which the main Session is notified of saved settings. */
  readonly sessions: Pick<Sessions, 'notify' | 'delivery'> & {
    /** Optional hot-refresh hook for live Worker tool masks after the executor capability pool changes. */
    refreshWorkerTools?(ticketId: string): void
  }
  /** Source host passed to source kinds' policy syncs and label refreshes. */
  readonly sourceHost: SourceHost
  /** Setup state, account/command checks, and restart trigger when setup-read fields change. */
  readonly setup: Pick<Setup, 'configured' | 'checkAccounts' | 'blockCommands' | 'restart'>
  /** Triggers an immediate pass so work newly allowed by a settings save runs right away. */
  requestPass(): void
}

/** Cold-start defaults applied atomically by `applyBootstrapExecutorDefaults` (D5). */
export interface BootstrapExecutorDefaults {
  /** Preferred projects root when no valid root is configured yet. */
  readonly projectsRoot?: string
  /** Preferred `general` directory; defaults to `<projectsRoot>/general`. */
  readonly generalPath?: string
  /** Request the deployment-wide `workspace-write` default tier. */
  readonly defaultTier?: 'workspace-write'
  /** Enable network research when the caller has verified a search backend is available. */
  readonly webResearchEnabled?: boolean
  /** Used to derive `<stateDir>/projects` when no projects root is configured. */
  readonly stateDir?: string
}

/** Outcome of `applyBootstrapExecutorDefaults`; `changed` says whether a settings revision was written. */
export interface BootstrapExecutorDefaultsResult {
  readonly projectsRoot: string
  readonly generalPath: string
  readonly changed: boolean
}

/**
 * Validates and persists block-scoped settings in `Store`, enforces origin guards, and manages source policy synchronization and label refreshes.
 * `Runtime`, management HTTP routes, and main-Session tools read and save settings through it.
 * Notifies `Engine` when the policy version changes, notifies the main Session via `Sessions`, and triggers `Setup` restarts or `Passes` runs when saved settings take effect.
 * Tracks per-source synchronization status in `HealthBoard` and retries failed syncs with exponential backoff.
 */
export class Settings {
  /** Per-source `sync:<id>` health entries, claimed lazily on each source's first policy sync. */
  private readonly syncs = new Map<string, HealthEntry>()
  /** Pending exponential-backoff retry timer and last wait duration (ms) per source after a failed sync. */
  private readonly retries = new Map<string, { timer: ReturnType<typeof setTimeout>; wait: number }>()
  constructor(private readonly host: SettingsHost) {
    host.lifetime.addEventListener('abort', () => { for (const { timer } of this.retries.values()) clearTimeout(timer) }, { once: true })
  }
  /** Schedule exponential backoff retries (1 minute up to 1 hour) after a failed source sync, or clear pending retries on success. */
  private retrySync(id: string, failed: boolean): void {
    const previous = this.retries.get(id)
    if (previous) clearTimeout(previous.timer)
    this.retries.delete(id)
    if (!failed || this.host.lifetime.aborted) return
    const wait = previous ? Math.min(previous.wait * 2, 3_600_000) : 60_000
    const timer = setTimeout(() => { this.sync(id).catch(() => { /* sync() records its failure in health. */ }) }, wait)
    timer.unref?.()
    this.retries.set(id, { timer, wait })
  }
  private syncHealth(id: string): HealthEntry {
    let entry = this.syncs.get(id)
    if (!entry) this.syncs.set(id, entry = this.host.health.claim(`sync:${id}`))
    return entry
  }
  /** Returns the current validated settings from `Store`. */
  current(): SettingsValue { return this.host.store.settings() }
  /**
   * Returns an overview of all settings blocks with their current block revisions: full values for `pause`, `eval`,
   * `executor`, `dialogue`, `models`, and `jev`; rule summaries and allowed-sender counts for `policy`; and instance status switches for `sources` (with `read: 'settings/<block>'` paths for full block reads).
   */
  view() {
    const { store, sources } = this.host
    const settings = store.settings(), revision = (block: SettingsSave) => store.blockRevision(block)
    const { rules, sources: parts } = settings.policy
    return { revision: store.get(KV.settings.revision) ?? 0,
      pause: { revision: revision('pause'), value: { paused: settings.paused } },
      eval: { revision: revision('eval'), value: settings.eval },
      executor: { revision: revision('executor'), value: settings.executor },
      dialogue: { revision: revision('dialogue'), value: settings.dialogue },
      models: { revision: revision('models'), value: settings.models },
      jev: { revision: revision('jev'), value: settings.jev },
      policy: { revision: revision('policy'), rules: rules.map(rule => ({ id: rule.id, name: rule.name, enabled: rule.enabled })),
        allowed: Object.fromEntries(Object.entries(parts).map(([id, part]) => [id, part.allowed.length])), read: 'settings/policy' },
      sources: sources.instances(settings).map(({ id, kind, enabled, installed }) =>
        ({ id, kind, enabled, installed, revision: revision(`source:${id}`), read: `settings/source:${id}` })) }
  }
  /**
   * Returns one settings block as accepted by `save` (`policy`, `eval`, `executor`, `dialogue`, `models`, `jev`, `pause` holding `{ paused }`, or
   * `source:<id>` holding `{ enabled, config }`) along with its current block revision.
   * @throws UserError (`unknownBlock`) when no such settings block exists.
   */
  block(block: string): { block: string; revision: number; value: unknown } {
    const { store, sources } = this.host
    const settings = store.settings(), id = block.startsWith('source:') ? block.slice('source:'.length) : undefined
    const instance = id === undefined ? undefined : sources.instances(settings).find(item => item.id === id)
    const value = block === 'pause' ? { paused: settings.paused } : block === 'policy' || block === 'eval' || block === 'executor' || block === 'dialogue' || block === 'models' || block === 'jev' ? settings[block]
      : instance ? { enabled: instance.enabled, config: instance.config } : undefined
    if (value === undefined) throw new UserError('unknownBlock', { block })
    return { block, revision: store.blockRevision(block as SettingsSave), value }
  }
  /**
   * Validates and saves one settings block against its `revision`; a no-op save records no new revision, a changed policy
   * version notifies affected open tickets, and changing a setup-read field (`SETUP_FIELDS`, such as an account CLI) or any
   * change saved while waiting for setup (`!this.host.setup.configured()`) restarts `dsh-superagent` so setup runs again.
   * @param origin - Caller origin; restricts execution-environment and account-CLI changes to `'panel'` (a guardrail against prompt-injected tool calls, not an OS security boundary, since agents run shell commands; `origin` has no default so no caller receives panel privileges implicitly).
   * @returns Save outcome with the block's current `revision`, whether `policy_changed`, whether `restarting`, and `context_delivery` status (`'injected'` or `'pending'`).
   * @throws SettingsConflict when `block`'s revision changed before or during validation checks.
   * @throws UserError | z.ZodError when `block` is unknown, the source is not installed, `value` is invalid (such as an `executor` block carrying `paused`, which only `pause` sets), a non-panel `origin` changes panel-only fields, or a role-model or account check fails.
   */
  async save(block: SettingsBlock, value: unknown, revision: number, origin: SettingsOrigin) {
    const { store, sources, engine, sessions } = this.host
    const stale = () => revision !== store.blockRevision(block)
    if (stale()) throw new SettingsConflict('Settings changed. Reload before saving.')
    const id = block.startsWith('source:') ? block.slice(7) : block
    const kind = block.startsWith('source:') ? 'source' : block
    if (!(kind in BLOCKS)) throw new UserError('unknownBlock', { block })
    const rules = BLOCKS[kind as keyof typeof BLOCKS]
    if (kind === 'source' && !sources.kind(id)) throw new UserError('sourceNotInstalled', { source: id })
    const parsed = rules.parse(value, sources, id)
    const normalized = block === 'executor'
      ? { ...(parsed as SettingsValue['executor']),
          projectsRoot: (parsed as SettingsValue['executor']).projectsRoot === '' ? '' : canonicalProjectsRoot((parsed as SettingsValue['executor']).projectsRoot),
          localProjects: canonicalLocalProjects((parsed as SettingsValue['executor']).localProjects) }
      : parsed
    const current = store.settings()
    const candidate = rules.merge(current, normalized, id)
    if (block === 'models') {
      // #46 D2: each changed Brain/Dialogue override is resolved through the live provider; `null` inherits.
      for (const role of ['brain', 'dialogue'] as const) {
        const model = candidate.models[role], previous = current.models[role]
        if (model && JSON.stringify(model) !== JSON.stringify(previous)) {
          try { await resolveRoleModel(this.host.context, model) }
          catch (error) { throw new UserError('modelUnavailable', { block, error: error instanceof Error ? error.message : String(error) }) }
        }
      }
    } else if (block !== 'jev') {
      const model = block === 'eval' ? candidate.eval.model : block === 'executor' ? candidate.executor.model : null
      const previous = block === 'eval' ? current.eval.model : block === 'executor' ? current.executor.model : null
      if (model && JSON.stringify(model) !== JSON.stringify(previous)) {
        try { await resolveRoleModel(this.host.context, model) }
        catch (error) { throw new UserError('modelUnavailable', { block, error: error instanceof Error ? error.message : String(error) }) }
      }
    }
    rules.guard?.(current, candidate, origin)
    if (setupChanged(current, candidate)) await this.host.setup.checkAccounts(block, candidate)
    if (stale()) throw new SettingsConflict('Settings changed during the checks. Reload before saving.')
    // Re-read current settings after async checks in case unrelated blocks were saved concurrently.
    const old = store.settings()
    const settings = rules.merge(old, normalized, id)
    if (JSON.stringify(SettingsSchema.parse(settings)) === JSON.stringify(old)) {
      const delivery = await sessions.delivery(`settings:${block}`)
      return { saved: true, revision: store.blockRevision(block), policy_changed: false, restarting: false, context_delivery: delivery }
    }
    const restarting = setupChanged(old, settings) || !this.host.setup.configured()
    const before = policyVersion(old), after = policyVersion(settings)
    const scope = (version: SettingsValue) => ({
      scope: (input: { source: string; meta: Record<string, unknown> }) => this.host.sources.scope(input, version) })
    const effects = before === after ? new Map() : policyEffects(store.tickets.open(), old, SettingsSchema.parse(settings), scope)
    const notified = [...effects.keys()]
    store.atomic(() => {
      store.saveSettings(SettingsSchema.parse(settings), { source: origin, block, policyVersion: after, policyChanged: before !== after, notified })
      if (origin !== 'tool') sessions.notify(...settingsNotice(block, changedPaths(old, settings)))
      if (before !== after) engine.policyChanged(before, after, effects)
    })
    // Rewrite worker command shims immediately when `blockedCommands` changes.
    const blocked = settings.executor.blockedCommands
    const changed = blocked.join(' ') !== old.executor.blockedCommands.join(' ')
    if (changed) await this.host.setup.blockCommands(blocked)
    // The capability pool is read live by every Worker guard; refresh the loaded masks immediately after a pool save.
    if (block === 'executor') for (const ticket of store.tickets.open()) sessions.refreshWorkerTools?.(ticket.id)
    // When restarting, the notice stays pending until after the restart; `setup.restart()` defers until this call returns.
    const delivery = restarting ? 'pending' : await sessions.delivery(`settings:${block}`)
    if (restarting) this.host.setup.restart()
    else this.host.requestPass()
    return { saved: true, revision: store.blockRevision(block), policy_changed: before !== after, restarting, context_delivery: delivery }
  }
  /**
   * Adds one managed project to `executor.localProjects` inside a single store transaction. This dedicated
   * append-only path never relaxes the general `save('executor')` panel guard and changes no other setting.
   */
  registerManagedProject(project: string, expectedDirectory: string, approvalRef: string): { project: string; directory: string } {
    if (approvalRef.trim() === '') throw new UserError('projectApprovalRequired')
    ProjectNameSchema.parse(project)
    return this.host.store.atomic(() => {
      const settings = this.host.store.settings()
      if (settings.executor.projectsRoot === '') throw new UserError('localProjectsDisabled')
      const root = canonicalProjectsRoot(settings.executor.projectsRoot)
      if (settings.executor.localProjects[project] !== undefined) throw new UserError('localProjectAlreadyRegistered', { project })
      let directory: string
      try {
        if (!statSync(expectedDirectory).isDirectory()) throw new Error('not a directory')
        directory = realpathSync(expectedDirectory)
      } catch {
        throw new UserError('localProjectUnavailable', { project, directory: expectedDirectory })
      }
      if (dirname(directory) !== root) throw new UserError('localProjectUnavailable', { project, directory })
      this.host.store.saveSettings({ ...settings, executor: { ...settings.executor,
        localProjects: { ...settings.executor.localProjects, [project]: directory } } },
      { source: 'system', block: 'executor', policyVersion: policyVersion(settings), policyChanged: false, notified: [] })
      return { project, directory }
    })
  }
  /**
   * Removes one managed project registration inside a single store transaction. The non-empty `trashRef`
   * proves this call came from the trash flow; `general` and directories that are not exactly
   * `<projectsRoot>/<project>` (such as external mounts) are refused. The directory itself is untouched.
   */
  unregisterManagedProject(project: string, trashRef: string): { project: string; directory: string } {
    if (trashRef.trim() === '') throw new UserError('projectApprovalRequired')
    ProjectNameSchema.parse(project)
    if (project === 'general') throw new UserError('localProjectUnavailable', { project, directory: trashRef })
    return this.host.store.atomic(() => {
      const settings = this.host.store.settings()
      if (settings.executor.projectsRoot === '') throw new UserError('localProjectsDisabled')
      const root = canonicalProjectsRoot(settings.executor.projectsRoot)
      const directory = settings.executor.localProjects[project]
      if (directory === undefined) throw new UserError('localProjectUnknown', { project })
      if (dirname(directory) !== root || directory !== join(root, project)) {
        throw new UserError('localProjectUnavailable', { project, directory })
      }
      const localProjects = Object.fromEntries(Object.entries(settings.executor.localProjects).filter(([name]) => name !== project))
      this.host.store.saveSettings({ ...settings, executor: { ...settings.executor, localProjects } },
        { source: 'system', block: 'executor', policyVersion: policyVersion(settings), policyChanged: false, notified: [] })
      return { project, directory }
    })
  }
  /** Resolve and create the bootstrap projects root, then canonicalize it. */
  private bootstrapProjectsRoot(defaults: BootstrapExecutorDefaults): string {
    const explicit = defaults.projectsRoot?.trim() ?? ''
    const stateDir = defaults.stateDir?.trim() ?? ''
    const candidate = explicit !== '' ? explicit : stateDir !== '' ? join(stateDir, 'projects') : ''
    if (candidate === '' || !isAbsolute(candidate)) throw new UserError('localProjectsRootUnavailable', { directory: candidate })
    mkdirSync(candidate, { recursive: true, mode: 0o700 })
    return canonicalProjectsRoot(candidate)
  }
  /**
   * Atomically fills the cold-start executor defaults (D5): keep a valid projects root or create
   * `<stateDir>/projects`, append `general` without overwriting an existing mapping, and opt into
   * `workspace-write` plus web research when the caller asks. One transaction, at most one revision.
   */
  applyBootstrapExecutorDefaults(defaults: BootstrapExecutorDefaults = {}): BootstrapExecutorDefaultsResult {
    return this.host.store.atomic(() => {
      const current = this.host.store.settings()
      let root: string
      const existing = current.executor.projectsRoot.trim()
      if (existing !== '') {
        try { root = canonicalProjectsRoot(existing) } catch { root = this.bootstrapProjectsRoot(defaults) }
      } else root = this.bootstrapProjectsRoot(defaults)
      const localProjects = { ...current.executor.localProjects }
      let generalPath: string
      if (localProjects.general === undefined) {
        const candidate = defaults.generalPath?.trim() || join(root, 'general')
        if (!isAbsolute(candidate)) throw new UserError('localProjectsRootUnavailable', { directory: candidate })
        mkdirSync(candidate, { recursive: true, mode: 0o700 })
        generalPath = realpathSync(candidate)
        if (dirname(generalPath) !== root) throw new UserError('localProjectUnavailable', { project: 'general', directory: generalPath })
        localProjects.general = generalPath
      } else generalPath = localProjects.general
      const defaultTier = defaults.defaultTier === 'workspace-write' ? 'workspace-write' as const : current.executor.defaultTier
      const webResearchEnabled = current.executor.webResearchEnabled || defaults.webResearchEnabled === true
      const next = { ...current, executor: { ...current.executor, projectsRoot: root, localProjects, defaultTier, webResearchEnabled } }
      const changed = JSON.stringify(next) !== JSON.stringify(current)
      if (changed) {
        this.host.store.saveSettings(next, { source: 'system', block: 'executor', policyVersion: policyVersion(current), policyChanged: false, notified: [] })
      }
      return { projectsRoot: root, generalPath, changed }
    })
  }
  /**
   * Pauses or resumes processing (new evaluations, worker dispatch, and channel delivery, while Sources continue recording
   * Triggers); saved in its own `'pause'` block so concurrent `executor` edits remain valid across it.
   * @returns Whether processing is now paused (`{ paused }`).
   */
  async pause(paused: boolean, origin: SettingsOrigin): Promise<{ paused: boolean }> {
    const { store, sessions } = this.host
    const old = store.settings()
    if (old.paused === paused) return { paused }
    store.atomic(() => {
      const record = { source: origin, block: 'pause' as const, policyVersion: policyVersion(old), policyChanged: false, notified: [] }
      store.saveSettings({ ...old, paused }, record)
      if (origin !== 'tool') sessions.notify(...settingsNotice('pause', ['paused']))
    })
    await sessions.delivery('settings:pause')
    this.host.requestPass()
    return { paused }
  }
  /** Returns the IDs of installed, enabled Sources whose policy section can synchronize now (empty while setup is not configured). */
  syncable(): string[] {
    const { sources } = this.host
    if (!this.host.setup.configured()) return []
    return sources.instances().filter(instance => instance.installed && instance.enabled).flatMap(instance => {
      const sync = sources.kind(instance.id)?.policy?.sync
      const part = sources.policyPart(instance.id)
      return sync && part && sync.ready(part) ? [instance.id] : []
    })
  }
  /**
   * Synchronizes source `id`'s policy section from its external source of truth, saves it as a `'policy'` revision when
   * changed, and records the outcome in the `sync:<id>` health entry (scheduling exponential-backoff retries via `retrySync` on failure).
   * @returns The synchronized policy section for `id`.
   * @throws UserError (`nothingToSync`) when `id` cannot sync now, `SettingsConflict` if the `'policy'` block changed during synchronization, or the underlying sync error on failure.
   */
  async sync(id: string) {
    const { store, sources } = this.host
    if (!this.syncable().includes(id)) throw new UserError('nothingToSync', { source: id })
    const health = this.syncHealth(id)
    try {
      const revision = store.blockRevision('policy')
      const part = await sources.kind(id)!.policy!.sync!.run(this.host.sourceHost, sources.policyPart(id)!, this.host.lifetime)
      if (revision !== store.blockRevision('policy')) throw new SettingsConflict('Policy changed during synchronization. Retry with the current settings.')
      const policy = store.settings().policy
      // Skip saving a new revision when the synced list is unchanged.
      if (JSON.stringify(part) !== JSON.stringify(policy.sources[id])) {
        await this.save('policy', { ...policy, sources: { ...policy.sources, [id]: part } }, revision, 'sync')
      }
      health.set({ state: 'ready', detail: `${part.allowed.length} allowed`, at: now() })
      this.retrySync(id, false)
      return part
    } catch (error) {
      health.set({ state: 'error', detail: String(error), at: now() })
      this.retrySync(id, true)
      throw error
    }
  }
  /**
   * Rereads a Source's display names (such as Feishu chat names) immediately.
   * @returns Sorted display names (`{ added }`) that were not present in the stored label map before this read.
   * @throws UserError (`noLabels`) when the Source has no label refresh; rethrows a failed read, keeping the stored list.
   */
  async refreshLabels(id: string): Promise<{ added: string[] }> {
    const { store, sources } = this.host
    const instance = sources.instance(id)
    const kind = instance && sources.kind(instance.kind)
    if (!kind?.refreshLabels) throw new UserError('noLabels')
    const before = store.get(KV.sources.labels(id)) ?? {}
    const after = await kind.refreshLabels(this.host.sourceHost)
    return { added: Object.entries(after).filter(([key]) => !(key in before)).map(([, name]) => name).sort((a, b) => a.localeCompare(b)) }
  }
}
