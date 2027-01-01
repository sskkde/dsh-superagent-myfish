/** Plugin configuration and startup verification for repository access and agent CLI identities. */
import { LIMITS } from './limits.ts'
import type { RoleModel } from './policy.ts'
import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import type { Volatile } from '@deepseek-ai/cordis'
import s from '@deepseek-ai/schemastery'
import { z } from 'zod'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { runAsWorker, sameDirectory, withoutDirectory, workerBin } from './infra/environment.ts'
import { SetupError } from './setup.ts'
import {
  acceptanceConfigFields, parseAcceptanceMachineConfig, type AcceptanceMachineConfig,
} from './app/acceptance-adapter.ts'

const reason = (error: unknown): string => error instanceof Error ? error.message : String(error)
const boundedRouteIdentity = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 256
  && value === value.trim() && !/[\s\p{Cc}]/u.test(value)
function configuredRoleModel(value: unknown, field: 'brainModel' | 'dialogueModel'): RoleModel | undefined {
  if (value === undefined) return undefined
  const invalid = () => new Error(`${field} is incomplete or malformed: provider and model are required; reasoningEffort is optional`)
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalid()
  const route = value as Record<string, unknown>
  if (Object.keys(route).some(key => key !== 'provider' && key !== 'model' && key !== 'reasoningEffort')) throw invalid()
  const { provider, model, reasoningEffort } = route
  if (provider === undefined && model === undefined && reasoningEffort === undefined) return undefined
  if (!boundedRouteIdentity(provider) || !boundedRouteIdentity(model)
    || (reasoningEffort !== undefined && !boundedRouteIdentity(reasoningEffort))) throw invalid()
  return { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }
}
const absolute = (description: string) => s.string().pattern(/^\//).description(`${description} Absolute path.`)
/** Plugin configuration of the dsh-superagent entry. Volatile fields apply without a restart because dsh-superagent reads them on each use; changing `stateDir` remounts the plugin. */
export const Config = s.object({
  stateDir: absolute('Directory for the database, locks, worker shims, the agent\'s git configuration and, by default, the ticket directories.').required(),
  // Static deployment override: an absent/empty object means no Brain-only route; changes take effect after remount.
  // Fields remain optional here so machineOf can distinguish an empty object from an invalid populated partial route.
  brainModel: s.object({ provider: s.string(), model: s.string(), reasoningEffort: s.string() })
    .description('Optional nonvolatile Brain-only model route; provider and model are required when populated, reasoningEffort is optional.'),
  dialogueModel: s.object({ provider: s.string(), model: s.string(), reasoningEffort: s.string() })
    .description('Optional nonvolatile Dialogue-only model route; provider and model are required when populated, reasoningEffort is optional.'),
  // Historical acceptance switches (M34 / B4 / B5 / B6 / Round-2). They live behind the acceptance-adapter boundary;
  // absent/empty switches resolve to no acceptance path and leave the QQ/Worker product path unchanged.
  ...acceptanceConfigFields,
  promptMaxChars: s.number().min(LIMITS.promptMaxChars.min).max(LIMITS.promptMaxChars.max).step(1).default(100000)
    .description('Largest saved prompt configuration, in characters.').volatile(),
  admissionContextMaxPages: s.number().min(LIMITS.admissionContextMaxPages.min).max(LIMITS.admissionContextMaxPages.max).step(1).default(10)
    .description('Pages of thread context one assessment may read.').volatile(),
  admissionContextTimeoutMs: s.number().min(LIMITS.admissionContextTimeoutMs.min).max(LIMITS.admissionContextTimeoutMs.max).step(1)
    .default(15000).description('Time limit of one context read during an assessment, in milliseconds.').volatile(),
  jev: s.object({
    enabled: s.boolean().default(false),
    provider: s.union(['neohorse', 'openai-chat'] as const).default('neohorse'),
    // Leave mode absent in parsed legacy configs so enabled=true can be interpreted as the historical shadow mode.
    // Every schemastery field is optional unless `.required()` is applied; do not use `.optional()` here.
    mode: s.union(['off', 'shadow', 'bypass'] as const),
    endpoint: s.string().default(''),
    model: s.string().default(''),
    apiKeyEnv: s.string().default(''),
    deadlineMs: s.number().min(1).max(60000).step(1).default(1500),
    bypassMinConfidence: s.number().min(0).max(1).default(0.85),
  }).default({}).description('Volatile Jev transport configuration; disabled by default and installed only when its endpoint, model, env-variable name and non-empty env value are present.').volatile(),

  channelPolicy: s.object({
    ownerIds: s.array(s.string()).default([]).description('R1: private-chat actors the channel accepts; empty (with allowedGroups) means the policy is not configured and every event is rejected.'),
    allowedGroups: s.array(s.string()).default([]).description('R1: group ids the channel accepts; empty (with ownerIds) means the policy is not configured and every event is rejected.'),
    transportToken: s.string().default('').description('R1 §7.1: shared secret the QQ bridge authenticates with before any event is accepted; empty means the transport refuses authentication.'),
    hostCapability: s.string().default('').description('R1 §7.1: separate secret that authorizes THIS host to register the router handler and use the bridge send seam; it is not the transport token, and empty leaves the bridge host API fail-closed.'),
    personaLearningEnabled: s.boolean().default(false).description('R4 P0: explicit deployment opt-in for the fixed, deterministic low-risk owner behavior learner; requires the bound managementOwnerId and never changes from a message/model answer. Default false.'),
    managementOwnerId: s.string().default('').description('R4/R5 §5: the ONE deployment QQ owner allowed to use MyFish management (Web panel and owner DM). It must be set explicitly; an empty binding closes the MyFish family and the owner DM management intake. Other ownerIds stay task participants, never managers.'),
  }).description('R1 host-side ACL and transport authentication for the QQ channel; unset/empty means default-deny.').volatile(),
})
export type DeploymentConfig = ReturnType<typeof Config>
export type JevProvider = 'neohorse' | 'openai-chat'
export type JevMode = 'off' | 'shadow' | 'bypass'
export interface JevDeploymentConfig {
  enabled?: boolean
  provider?: JevProvider
  mode?: JevMode
  endpoint?: string
  model?: string
  apiKeyEnv?: string
  deadlineMs?: number
  bypassMinConfidence?: number
}
export interface Machine extends AcceptanceMachineConfig {
  stateDir: string
  brainModel?: RoleModel
  dialogueModel?: RoleModel
  promptMaxChars: Volatile<number>
  admissionContextMaxPages: Volatile<number>
  admissionContextTimeoutMs: Volatile<number>
  jev?: Volatile<JevDeploymentConfig>
}
const MOVED: Record<string, string> = {
  repository: 'on the GitHub Source', branchPrefix: 'in the prepare command of the Execution settings', github: 'on the GitHub Source',
  feishu: 'on the Feishu Source', author: 'prompt text', repositoryPath: 'in the prepare command of the Execution settings',
  worktreeRoot: 'the ticket directory of the Execution settings', blockedCommands: 'in the Execution settings',
}

/** Read machine settings and reject unknown configuration keys (naming where deprecated keys moved). */
export function machineOf(config: DeploymentConfig): Machine {
  const unknown = Object.keys(config).filter(key => !(key in (Config.dict ?? {})))
  if (unknown.length) throw new Error(`dsh-superagent configuration has keys it does not use: ${unknown.map(key => MOVED[key] ? `${key} (now ${MOVED[key]})` : key).join(', ')}; docs/006-deployment.md lists the keys`)
  const { stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs, jev } = config
  const brainModel = configuredRoleModel(config.brainModel, 'brainModel')
  const dialogueModel = configuredRoleModel(config.dialogueModel, 'dialogueModel')
  const acceptance = parseAcceptanceMachineConfig(config)
  return {
    stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs, jev,
    ...(brainModel === undefined ? {} : { brainModel }),
    ...(dialogueModel === undefined ? {} : { dialogueModel }),
    ...acceptance,
  }
}

export const GithubAccountsSchema = z.object({
  repository: z.string().trim().regex(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?$/, 'owner/name').default(''),
  cli: z.string().trim().default(''),
})
export const FeishuBotSchema = z.object({ cli: z.string().trim().default('') })
/** Source configuration keys that affect deployment setup and trigger a restart when changed. */
export const SETUP_FIELDS: Readonly<Record<string, readonly string[]>> = { github: Object.keys(GithubAccountsSchema.shape), feishu: Object.keys(FeishuBotSchema.shape) }
/** True when the GitHub Source names no repository, which selects local mode. */
export const localMode = (github: unknown): boolean => GithubAccountsSchema.parse(github ?? {}).repository === ''

export type DeploymentMode = 'local' | 'repository'
export interface GithubAccount { cli: string; login: string; noreply: string }
export interface Deployment extends Machine {
  mode: DeploymentMode
  repository?: string
  github?: GithubAccount
  feishu?: FeishuBot
}
export interface RepositoryDeployment extends Deployment {
  mode: 'repository'
  repository: string
  github: GithubAccount
}
export interface FeishuBot { cli: string; appId: string; brand: 'feishu' | 'lark'; botId: string; name: string }

/** Resolve a command name or absolute path to an executable file, ignoring the worker shim directory. */
export function executable(name: string, path: string, exclude?: string): string {
  if (name.includes('/') && !isAbsolute(name)) throw new Error(`${name} must be a command name or an absolute path`)
  const candidates = isAbsolute(name) ? [name] : path.split(delimiter).filter(dir => isAbsolute(dir) && !(exclude && sameDirectory(dir, exclude))).map(dir => join(dir, name))
  for (const candidate of candidates) {
    try { if (statSync(candidate).isFile()) { accessSync(candidate, constants.X_OK); return candidate } }
    catch { /* Not an executable file here; try the next PATH directory. */ }
  }
  throw new Error(`${name} is not an executable file${isAbsolute(name) ? '' : ' on PATH'}`)
}

export type Probe = (argv: string[]) => Promise<string>
/** Run startup checks through DSH's worker subprocess service with worker shims removed from PATH so a `gh` wrapper script reaches the real binary. */
export function workerProbe(subprocess: SubprocessRuntime, stateDir: string, cwd: string, signal: AbortSignal): Probe {
  const path = withoutDirectory(process.env.PATH ?? '', workerBin(stateDir))
  return argv => runAsWorker(subprocess, ['env', `PATH=${path}`, ...argv], cwd, AbortSignal.any([signal, AbortSignal.timeout(60_000)]))
}

const GithubUser = z.object({ login: z.string().regex(/^[A-Za-z0-9-]+$/), id: z.number().int().positive() })
const RepositoryAccess = z.object({ name: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/), push: z.boolean().nullable() })
function parsed<T>(schema: z.ZodType<T>, text: string): T | undefined {
  let value: unknown
  try { value = JSON.parse(text) } catch { return undefined /* Non-JSON output; the caller surfaces the setup failure. */ }
  const result = schema.safeParse(value)
  return result.success ? result.data : undefined
}
/** Verify the agent's GitHub CLI identity and push access to the configured repository. */
export async function resolveDeployment(machine: Machine, github: unknown, probe: Probe, path = process.env.PATH ?? ''): Promise<RepositoryDeployment> {
  const { stateDir } = machine
  const accounts = GithubAccountsSchema.parse(github ?? {})
  const remote = accounts.repository
  if (!remote) throw new SetupError('repositoryUnset')
  if (!accounts.cli) throw new SetupError('agentCliUnset')
  let cli: string
  try { cli = executable(accounts.cli, path, workerBin(stateDir)) } catch (error) { throw new SetupError('agentCliMissing', { output: reason(error) }) }
  const text = await probe([cli, 'api', 'user']).catch((error: unknown) => { throw new SetupError('agentCliSignedOut', { output: reason(error) }) })
  const agent = parsed(GithubUser, text)
  if (!agent) throw new SetupError('agentCliNoAccount')
  // Use the canonical repository name returned by GitHub so renamed repositories match incoming notifications.
  const access = parsed(RepositoryAccess, await probe([cli, 'api', `repos/${remote}`, '--jq', '{name: .full_name, push: .permissions.push}']).catch((error: unknown) => {
    throw new SetupError('repositoryUnreadable', { account: agent.login, repository: remote, output: reason(error) })
  }))
  if (!access) throw new SetupError('repositoryUnreported', { repository: remote })
  const repository = access.name
  if (access.push !== true) throw new SetupError('repositoryReadOnly', { account: agent.login, repository })
  return { ...machine, mode: 'repository', repository, github: { cli, login: agent.login, noreply: `${agent.id}+${agent.login}@users.noreply.github.com` } }
}

const AuthStatus = z.object({ appId: z.string().regex(/^cli_[A-Za-z0-9]+$/), brand: z.enum(['feishu', 'lark']).default('feishu'), identities: z.object({ bot: z.object({ status: z.string() }) }) })
const BotInfo = z.object({ bot: z.object({ open_id: z.string().regex(/^ou_[A-Za-z0-9]+$/), app_name: z.string().default('') }) })
/**
 * Verify that the configured Feishu CLI is authenticated as a bot and restricted to strict mode `bot`.
 * Workers invoke this CLI as `lark-cli`, so a CLI that also permits a user identity would let workers act as that user.
 */
export async function resolveFeishuBot(machine: Machine, feishu: unknown, probe: Probe, path = process.env.PATH ?? ''): Promise<FeishuBot | undefined> {
  const { cli: name } = FeishuBotSchema.parse(feishu ?? {})
  if (!name) return undefined
  const fail = (error: unknown): never => { throw error instanceof SetupError ? error : new SetupError('feishuCliFailed', { output: reason(error) }) }
  let cli = ''
  try { cli = executable(name, path, workerBin(machine.stateDir)) } catch (error) { fail(error) }
  const run = (...args: string[]): Promise<string> => probe(['env', 'LARKSUITE_CLI_NO_UPDATE_NOTIFIER=1', 'LARKSUITE_CLI_NO_SKILLS_NOTIFIER=1', cli, ...args]).catch(fail)
  const text = await run('auth', 'status')
  const status = parsed(AuthStatus, text.slice(text.indexOf('{')))
  if (!status) return fail(new SetupError('feishuNoApp'))
  if (status.identities.bot.status !== 'ready') fail(new SetupError('feishuBotNotReady', { app: status.appId, status: status.identities.bot.status }))
  const mode = /strict-mode:\s*(\w+)/.exec(await run('config', 'strict-mode'))?.[1]
  if (mode !== 'bot') fail(new SetupError('feishuUserIdentity', { mode: mode ?? 'unknown' }))
  // `--format json` unwraps only `data`, whereas this endpoint returns the payload under `bot`.
  const info = parsed(BotInfo, (await run('api', 'GET', '/open-apis/bot/v3/info', '--as', 'bot', '--format', 'ndjson')).split('\n')[0] ?? '')
  if (!info) return fail(new SetupError('feishuNoBot'))
  return { cli, appId: status.appId, brand: status.brand, botId: info.bot.open_id, name: info.bot.app_name }
}
