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
import type { B5FileSupplement } from './app/myfish-file-gate.ts'
import { B5_FILE_SUPPLEMENT_EXPIRES_AT } from './app/myfish-file-gate.ts'
import type { B5BudgetGrant, Round2TextGrant } from './app/myfish-round2-text-budget.ts'
import { isValidRound2Limits } from './app/myfish-round2-text-budget.ts'
import type { B6ActionGrant } from './app/myfish-b6-action-budget.ts'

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
const B6_AUTHORIZATION_REF = '.verification/r4-r5/approved-ov-b6-20261130/preflight.md#L3'
const B6_RUN_ID = /^r4r5-\d{8}T\d{6}Z-[0-9a-f]{8}$/u
const B6_APPROVED_AT = Date.parse('2026-11-30T19:02:20+08:00')
const B6_EXPIRES_AT = Date.parse('2026-12-02T18:00:00+08:00')
/** Plugin configuration of the dsh-superagent entry. Volatile fields apply without a restart because dsh-superagent reads them on each use; changing `stateDir` remounts the plugin. */
export const Config = s.object({
  stateDir: absolute('Directory for the database, locks, worker shims, the agent\'s git configuration and, by default, the ticket directories.').required(),
  // Static deployment override: an absent/empty object means no Brain-only route; changes take effect after remount.
  // Fields remain optional here so machineOf can distinguish an empty object from an invalid populated partial route.
  brainModel: s.object({ provider: s.string(), model: s.string(), reasoningEffort: s.string() })
    .description('Optional nonvolatile Brain-only model route; provider and model are required when populated, reasoningEffort is optional.'),
  dialogueModel: s.object({ provider: s.string(), model: s.string(), reasoningEffort: s.string() })
    .description('Optional nonvolatile Dialogue-only model route; provider and model are required when populated, reasoningEffort is optional.'),
  // Test-run-only safe mode: files remain closed until this run's exact sealed approval binding is configured.
  requireB5FileSupplement: s.boolean().default(false),
  // Run-only round-2 grants. Every inner key is optional in the schema so an absent grant resolves as an empty object;
  // `machineOf` refuses a partially filled one and normalizes a fully absent one to `undefined`.
  // `limits` binds the action card's concrete numbers; the model guard records them in the durable ledger so a restart
  // can neither reset nor widen the allowance. Values above the module ceiling are refused at load time.
  round2TextGrant: s.object({
    runId: s.string(), scenario: s.union(['B4', 'B6'] as const),
    ownerId: s.string(), caseStartedAt: s.string(),
    limits: s.object({
      maxRequests: s.number(), maxInputTokens: s.number(), maxOutputTokens: s.number(), maxSpendUsd: s.number(),
      inputUsdPerMillion: s.number(), outputUsdPerMillion: s.number(),
    }),
  }),
  // Run-only B6 case grant. The exact action-card fixture and model caps are constants in the runtime budget module;
  // this grant only binds the approved case window, owner, directory root, subscription and rule.
  b6CaseGrant: s.object({
    runId: s.string(), authorizationRef: s.string(), ownerId: s.string(), rootId: s.string(),
    subscriptionId: s.string(), ruleId: s.string(), caseStartedAt: s.string(), expiresAt: s.string(),
  }),
  // Run-only B5 text/model grant. It is explicit and independent of B4/B6, and the deployment refuses a sealed-file
  // B5 run without it, so no file-only configuration can start real work unmetered. The grant must match the sealed
  // file supplement's run, owner, group and case window (enforced in `machineOf`).
  b5BudgetGrant: s.object({
    runId: s.string(), authorizationRef: s.string(),
    ownerId: s.string(), groupId: s.string(),
    caseStartedAt: s.string(), expiresAt: s.string(),
    provider: s.string(), model: s.string(),
    maxTextAttempts: s.number().min(1).max(8).step(1),
    maxGenerationRequests: s.number().min(1).max(24).step(1),
    maxInputTokens: s.number().min(1).max(64_000).step(1),
    maxOutputTokens: s.number().min(1).max(6_400).step(1),
    maxSpendUsd: s.number().min(0.000001).max(1),
    inputUsdPerMillion: s.number().min(0.000001),
    outputUsdPerMillion: s.number().min(0.000001),
  }),
  b5FileSupplement: s.object({
    runId: s.string(), authorizationRef: s.string(), priorAttempts: s.number().min(4).max(4),
    ownerId: s.string(), groupId: s.string(),
    expiresAt: s.string(), caseStartedAt: s.string(),
    ticketId: s.string(), assignmentId: s.string(), ownerEpoch: s.number().min(1).step(1),
    intentId: s.string(), approvalId: s.string(),
    manifestId: s.string(), manifestRevision: s.number().min(1).step(1), manifestDigest: s.string(),
    packageArtifactId: s.string(), packageSha256: s.string(), bytes: s.number().min(1).max(65_536).step(1),
    filename: s.string(), deliveryKey: s.string(),
  }),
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
export interface Machine {
  stateDir: string
  brainModel?: RoleModel
  dialogueModel?: RoleModel
  promptMaxChars: Volatile<number>
  admissionContextMaxPages: Volatile<number>
  admissionContextTimeoutMs: Volatile<number>
  jev?: Volatile<JevDeploymentConfig>
  requireB5FileSupplement?: boolean
  b5FileSupplement?: B5FileSupplement
  b5BudgetGrant?: B5BudgetGrant
  round2TextGrant?: Round2TextGrant
  b6CaseGrant?: B6ActionGrant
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
  const { stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs, jev, requireB5FileSupplement } = config
  const nonEmpty = <T extends object>(value: T | undefined): T | undefined =>
    value === undefined || Object.keys(value).length === 0 ? undefined : value
  const brainModel = configuredRoleModel(config.brainModel, 'brainModel')
  const dialogueModel = configuredRoleModel(config.dialogueModel, 'dialogueModel')
  const textGrantRaw = config.round2TextGrant === undefined ? undefined : (() => {
    const { limits, ...rest } = config.round2TextGrant
    return limits === undefined || Object.keys(limits).length === 0 ? rest : config.round2TextGrant
  })()
  const textGrantInput = nonEmpty(textGrantRaw as typeof config.round2TextGrant)
  const textGrant = textGrantInput === undefined ? undefined : (() => {
    const { runId, scenario, ownerId, caseStartedAt, limits } = textGrantInput
    if (runId === undefined || scenario === undefined || ownerId === undefined || caseStartedAt === undefined) {
      throw new Error('round2TextGrant is incomplete: runId, scenario, ownerId and caseStartedAt are all required')
    }
    const bound = limits === undefined || Object.keys(limits).length === 0 ? undefined : limits
    if (bound !== undefined && !isValidRound2Limits(bound)) {
      throw new Error('round2TextGrant limits are invalid or exceed the authorized ceiling')
    }
    return { runId, scenario, ownerId, caseStartedAt, ...(bound === undefined ? {} : { limits: bound }) } satisfies Round2TextGrant
  })()
  const fileSupplementInput = nonEmpty(config.b5FileSupplement)
  const fileSupplement = fileSupplementInput === undefined ? undefined : (() => {
    const keys = ['runId', 'authorizationRef', 'priorAttempts', 'ownerId', 'groupId', 'expiresAt', 'caseStartedAt', 'ticketId',
      'assignmentId', 'ownerEpoch', 'intentId', 'approvalId', 'manifestId', 'manifestRevision', 'manifestDigest',
      'packageArtifactId', 'packageSha256', 'bytes', 'filename', 'deliveryKey'] as const
    const missing = keys.filter(key => (fileSupplementInput as Record<string, unknown>)[key] === undefined)
    if (missing.length) throw new Error(`b5FileSupplement is incomplete: ${missing.join(', ')}`)
    return { ...(fileSupplementInput as unknown as B5FileSupplement), priorAttempts: 4 as const }
  })()
  if (textGrant !== undefined && (requireB5FileSupplement !== true || fileSupplement !== undefined)) {
    throw new Error('B4/B6 text grant requires run-only file mode without a B5 file grant')
  }
  const b6CaseInput = nonEmpty(config.b6CaseGrant)
  const b6CaseGrant = b6CaseInput === undefined ? undefined : (() => {
    const keys = ['runId', 'authorizationRef', 'ownerId', 'rootId', 'subscriptionId', 'ruleId', 'caseStartedAt', 'expiresAt'] as const
    const missing = keys.filter(key => (b6CaseInput as Record<string, unknown>)[key] === undefined)
    if (missing.length) throw new Error(`b6CaseGrant is incomplete: ${missing.join(', ')}`)
    const input = b6CaseInput as unknown as Record<(typeof keys)[number], string>
    const started = Date.parse(input.caseStartedAt)
    const expires = Date.parse(input.expiresAt)
    if (!B6_RUN_ID.test(input.runId)) throw new Error('b6CaseGrant runId must match the run id format')
    if (input.authorizationRef !== B6_AUTHORIZATION_REF) throw new Error('b6CaseGrant authorizationRef does not match the approved B6 action card')
    if (!/^\d+$/u.test(input.ownerId)) throw new Error('b6CaseGrant ownerId must be numeric')
    if (!/^\/[^\0\r\n]*$/u.test(input.rootId)) throw new Error('b6CaseGrant rootId must be an absolute path')
    if (input.subscriptionId === '' || input.ruleId === '') throw new Error('b6CaseGrant subscriptionId and ruleId are required')
    if (!Number.isFinite(started) || started < B6_APPROVED_AT) throw new Error('b6CaseGrant caseStartedAt precedes approval')
    if (!Number.isFinite(expires) || expires <= started || expires > B6_EXPIRES_AT) throw new Error('b6CaseGrant expiresAt is outside the approved window')
    return {
      runId: input.runId, authorizationRef: input.authorizationRef, ownerId: input.ownerId, rootId: input.rootId,
      subscriptionId: input.subscriptionId, ruleId: input.ruleId, caseStartedAt: input.caseStartedAt, expiresAt: input.expiresAt,
    } satisfies B6ActionGrant
  })()
  const b5BudgetInput = nonEmpty(config.b5BudgetGrant)
  const b5Budget = b5BudgetInput === undefined ? undefined : (() => {
    const keys = ['runId', 'authorizationRef', 'ownerId', 'groupId', 'caseStartedAt', 'expiresAt', 'provider', 'model',
      'maxTextAttempts', 'maxGenerationRequests', 'maxInputTokens', 'maxOutputTokens', 'maxSpendUsd',
      'inputUsdPerMillion', 'outputUsdPerMillion'] as const
    const missing = keys.filter(key => (b5BudgetInput as Record<string, unknown>)[key] === undefined)
    if (missing.length) throw new Error(`b5BudgetGrant is incomplete: ${missing.join(', ')}`)
    return { ...(b5BudgetInput as unknown as B5BudgetGrant), scenario: 'B5' as const }
  })()
  if (b5Budget !== undefined && textGrant !== undefined) throw new Error('b5BudgetGrant cannot be combined with a B4/B6 text grant')
  // A B4 run must bind its own numbers: inheriting the legacy pair envelope would run past the action card's caps.
  if (textGrant?.scenario === 'B4' && textGrant.limits === undefined) {
    throw new Error('round2TextGrant for B4 must bind limits (requests, input/output tokens, spend and prices)')
  }
  if (b6CaseGrant !== undefined && (textGrant !== undefined || b5Budget !== undefined || fileSupplement !== undefined)) {
    throw new Error('b6CaseGrant cannot be combined with round2TextGrant, b5BudgetGrant or b5FileSupplement')
  }
  if (b5Budget !== undefined && requireB5FileSupplement !== true) throw new Error('b5BudgetGrant requires explicit run-only file mode')
  if (b5Budget !== undefined && b5Budget.authorizationRef.trim() === '') throw new Error('b5BudgetGrant requires a non-empty authorizationRef')
  if (b5Budget !== undefined && (b5Budget.provider.trim() === '' || b5Budget.model.trim() === '')) {
    throw new Error('b5BudgetGrant requires an exact provider and model')
  }
  if (fileSupplement !== undefined && requireB5FileSupplement !== true) throw new Error('B5 file supplement requires explicit run-only file mode')
  if (fileSupplement !== undefined && b5Budget === undefined) throw new Error('b5FileSupplement requires the matching b5BudgetGrant for its text and model spend')
  if (b5Budget !== undefined && fileSupplement !== undefined
    && (b5Budget.runId !== fileSupplement.runId || b5Budget.ownerId !== fileSupplement.ownerId
      || b5Budget.groupId !== fileSupplement.groupId || b5Budget.caseStartedAt !== fileSupplement.caseStartedAt
      || b5Budget.expiresAt !== fileSupplement.expiresAt)) {
    throw new Error('b5BudgetGrant must match the file supplement run, owner, group and case window')
  }
  if (b5Budget !== undefined && Date.parse(b5Budget.expiresAt) !== Date.parse(B5_FILE_SUPPLEMENT_EXPIRES_AT)) {
    throw new Error('b5BudgetGrant expiresAt must equal the run expiry')
  }
  if (fileSupplement !== undefined && fileSupplement.priorAttempts !== 4) throw new Error('B5 file supplement requires the historical four-attempt boundary')
  return {
    stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs, jev,
    ...(brainModel === undefined ? {} : { brainModel }),
    ...(dialogueModel === undefined ? {} : { dialogueModel }),
    ...(requireB5FileSupplement ? { requireB5FileSupplement: true } : {}),
    ...(fileSupplement === undefined ? {} : { b5FileSupplement: fileSupplement }),
    ...(b5Budget === undefined ? {} : { b5BudgetGrant: b5Budget }),
    ...(textGrant === undefined ? {} : { round2TextGrant: textGrant }),
    ...(b6CaseGrant === undefined ? {} : { b6CaseGrant }),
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
