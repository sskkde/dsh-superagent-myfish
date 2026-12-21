/** Loopback-only management HTTP routes with same-origin enforcement for the web panel. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-tools'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { THREAD_FILTERS, TICKET_FILTERS, type Api, type ApiResponse, type RouteParams } from './api.ts'
import { sourceSkills } from './context.ts'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-session-controller/types'
import { PromptConflict, SKILL_NAME, SKILL_PREFIX, TEAM_SECTIONS, builtInBase, builtInParts, defaultPrompts, savePrompts, type Prompts }
  from './prompts.ts'
import { policyVersion } from '../policy.ts'
import { isPermanentlyDeniedWorkerTool } from '../router/tool-bundle-policy.ts'
import { SettingsConflict, type Settings } from './settings.ts'
import { SetupError, type SetupProblem } from '../setup.ts'
import { UserError, type EngineForPeople, type Ticket } from '../core/index.ts'
import type { Deployment, Machine } from '../deployment.ts'
import type { DshExecutor } from '../executor/dsh.ts'
import type { Health } from '../sources/host.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import type { Sessions } from './sessions.ts'
import type { Store } from './store.ts'
import type { TextCache } from './cache.ts'
import type { LinkTarget, ViewHost } from './views/records.ts'
import type { Variable } from './execution-environment.ts'
import { policyHistory } from './settings-history.ts'
import { overview } from './views/overview.ts'
import { settingsView } from './views/settings.ts'
import { sourcesStatus, type SetupState } from './views/sources.ts'
import { decisionList, search, threadDetail, threadList } from './views/threads.ts'
import { executorLoad, ticketDetail, ticketList } from './views/tickets.ts'
import type { ManagementAuthContext, ManagementReceipt, MyFishCore } from 'dsh-my-fish'
import { diaryPage, environmentPage, forgetPage, personaPage, samplesPage, statusPage, type EnvironmentRuleView, type MyFishOwnerPort }
  from './views/myfish.ts'

export interface HttpHost {
  readonly store: Store
  /** Feishu message links resolved since startup, used by search to match AppLink URLs. */
  readonly sourceLinks: Pick<TextCache, 'entries'>
  readonly sources: SourceRegistry
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'history' | 'preview' | 'save' | 'defaultChanged'>
  readonly sessions: Pick<Sessions, 'status' | 'notify' | 'delivery'>
  readonly settings: Pick<Settings, 'view' | 'save' | 'pause' | 'sync' | 'refreshLabels'>
  readonly engine: EngineForPeople
  readonly executor: Pick<DshExecutor, 'activeCount'>
  readonly health: Record<string, Health>
  readonly machine: Machine
  readonly masterId: string
  /** Resolves once startup finishes or setup determines what is still missing. */
  readonly ready: Promise<void>
  /** Resolved deployment; throws if read while waiting for setup (`!configured()`). */
  readonly deployment: Deployment
  readonly setupProblem?: SetupProblem | undefined
  readonly feishuProblem?: SetupProblem | undefined
  configured(): boolean
  links(): LinkTarget
  ticketEnvironment(ticket: Ticket): Variable[]
  checkSetup(): void
  requestPass(): void
  models(): Promise<ModelCatalog>
  /** R5 §5: the single deployment management owner binding (`''` = unbound: MyFish pages/mutations fail closed). */
  managementOwnerId(): string
  /** Policy epoch bound into one management command (read fresh per request, never cached). */
  managementEpoch(scope: string): number
  /** The validated core admin/management surface; undefined while the core is absent (fail closed). */
  myFish(): (MyFishOwnerPort & Pick<MyFishCore, 'management'>) | undefined
  /** Test-directory environment source status; undefined when the kind is not installed. */
  environmentRule(): Omit<EnvironmentRuleView, 'kind'> | undefined
}
/**
 * Represents a client-facing 400 or 404 error raised during management route parsing or lookup.
 * Route handlers throw it when request bodies are malformed or target records are missing, and registerHttp serializes its status and message in the HTTP response.
 */
class RouteError extends Error { constructor(readonly status: 400 | 403 | 404 | 409 | 503, message: string) { super(message) } }
async function readBody(req: IncomingMessage, maxBytes = 128 * 1024): Promise<unknown> {
  let size = 0; const chunks: Buffer[] = []
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk); size += bytes.length
    if (size > maxBytes) throw new RouteError(400, `Request exceeds ${maxBytes} bytes`)
    chunks.push(bytes)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown }
  catch { throw new RouteError(400, 'The request body is not JSON') }
}
function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); res.end(JSON.stringify(value))
}
export function sameOrigin(req: Pick<IncomingMessage, 'headers'>): boolean {
  if (req.headers['x-orchestrator-request'] !== '1') return false
  const origin = req.headers.origin
  if (origin === undefined) return true
  const host = req.headers.host
  if (host === undefined) return false
  try {
    const originUrl = new URL(origin)
    if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') return false
    if (originUrl.username !== '' || originUrl.password !== '' || originUrl.pathname !== '/' || originUrl.search !== '' || originUrl.hash !== '') return false
    const hostUrl = new URL(`${originUrl.protocol}//${host}`)
    if (hostUrl.username !== '' || hostUrl.password !== '' || hostUrl.pathname !== '/' || hostUrl.search !== '' || hostUrl.hash !== '') return false
    return hostUrl.host === originUrl.host
  } catch { return false }
}
/** Structural view of `@deepseek-ai/dsh-client-connection`'s authenticated Peer admission (host-owned service). */
interface ConnectionPeer { readonly id: string; readonly principal: { readonly kind: string } }
interface ConnectionHost { admit(request: { headers: IncomingMessage['headers'] }): { readonly peer: ConnectionPeer } | { readonly rejection: 401 | 403 } }

export type OwnerAdmission = { readonly ok: true; readonly peerId: string } | { readonly ok: false; readonly status: 401 | 403 | 503 }

/**
 * R5 §5: the only identity for management routes. Host/Origin (`sameOrigin`) stays as CSRF defense, never as identity:
 * the request must carry a live authenticated browser Peer whose principal is this machine's owner. A missing
 * connection service, missing/expired credential, unknown principal or a non-owner API Peer all fail closed, before any
 * body parse or record lookup. A payload field can never set identity.
 */
export function admitOwner(ctx: { get(name: string): unknown }, req: Pick<IncomingMessage, 'headers'>): OwnerAdmission {
  const connection = ctx.get('connection') as ConnectionHost | undefined
  if (connection === undefined || typeof connection.admit !== 'function') return { ok: false, status: 503 }
  const admitted = connection.admit({ headers: req.headers })
  if ('rejection' in admitted) return { ok: false, status: admitted.rejection }
  if (admitted.peer?.principal?.kind !== 'owner') return { ok: false, status: 403 }
  return { ok: true, peerId: String(admitted.peer.id) }
}

/** Maps errors to HTTP status codes and structured payloads that the panel localizes in the interface language. */
function failure(error: unknown): [number, Record<string, unknown>] {
  if (error instanceof z.ZodError) {
    const issues = error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message }))
    return [400, { error: `Invalid settings: ${issues.map(issue => issue.path).join(', ')}`, issues }]
  }
  if (error instanceof SetupError) return [400, { error: error.message, setup: error.problem }]
  if (error instanceof RouteError) return [error.status, { error: error.message }]
  if (error instanceof UserError) return [error.missing ? 404 : 400, { error: error.message, code: error.code, values: error.values }]
  if (error instanceof SettingsConflict || error instanceof PromptConflict) return [409, { error: error.message }]
  return [500, { error: error instanceof Error ? error.message : String(error) }]
}

function machineView({ stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs }: Machine) {
  return { stateDir, promptMaxChars: promptMaxChars.get(), admissionContextMaxPages: admissionContextMaxPages.get(),
    admissionContextTimeoutMs: admissionContextTimeoutMs.get() }
}
function setupView(runtime: HttpHost) {
  const resolved = runtime.configured() ? runtime.deployment : undefined
  const configuredRepository = runtime.store.settings().sources.github?.config?.repository
  const mode = typeof configuredRepository === 'string' && configuredRepository.trim() !== '' ? 'repository' : 'local'
  return {
    mode,
    machine: machineView(runtime.machine), problem: runtime.setupProblem ?? null, feishuProblem: runtime.feishuProblem ?? null,
    accounts: resolved?.mode === 'repository' && resolved.repository !== undefined && resolved.github !== undefined
      ? { repository: resolved.repository, agent: resolved.github.login, feishu: resolved.feishu ? { appId: resolved.feishu.appId, brand: resolved.feishu.brand, botId: resolved.feishu.botId, name: resolved.feishu.name } : null }
      : null,
  }
}
/** Build the `/orchestrator/api/state` response consumed by the management panel and `scripts/dsh-superagent status` (`docs/006-deployment.md`). */
export function stateView(runtime: HttpHost) {
  const settings = runtime.store.settings()
  return { setup: setupView(runtime), load: { ...executorLoad(runtime.store, runtime.executor.activeCount()),
    maxWorkers: settings.executor.maxWorkers },
    masterId: runtime.masterId, paused: settings.paused, health: runtime.health }
}
const views = (runtime: HttpHost): ViewHost => ({ store: runtime.store, sources: runtime.sources, links: runtime.links() })
const setupState = (runtime: HttpHost): SetupState => ({ deployment: runtime.configured() ? runtime.deployment : undefined,
  problem: runtime.setupProblem, feishuProblem: runtime.feishuProblem })
export type StateView = ReturnType<typeof stateView>
/** Builds a ticket's detail view; `environment` is empty while waiting for setup because it requires the resolved deployment. */
function ticketPage(runtime: HttpHost, id: string) {
  const detail = ticketDetail(views(runtime), id), ticket = runtime.store.tickets.get(id)
  if (!detail || !ticket) throw new RouteError(404, 'Ticket not found')
  return { ...detail, environment: runtime.configured() ? runtime.ticketEnvironment(ticket) : [] }
}
export type TicketPageView = ReturnType<typeof ticketPage>
function promptsView(runtime: HttpHost, revision: number | undefined, offset: number) {
  const current = runtime.prompts.current()
  const shown = revision === undefined || revision === current.revision ? current : runtime.prompts.version(revision)
  // Each built-in part with the key of its text, which an override records as its base, and for the overrides shown whose
  // built-in text changed since, the text they were edited from when known.
  const parts = Object.entries(builtInParts()).map(([key, part]) => ({ key, ...part, base: builtInBase(part.text) }))
  return { masterId: runtime.masterId, current: shown, defaults: defaultPrompts(), sections: TEAM_SECTIONS, skillName: SKILL_NAME.source,
    builtin: Object.keys(sourceSkills), skillPrefix: SKILL_PREFIX, parts, defaultChanged: runtime.prompts.defaultChanged(shown.config),
    ...runtime.sessions.status(), ...runtime.prompts.history(offset) }
}
export type PromptsView = ReturnType<typeof promptsView>

const MYFISH_COMMAND_TTL_MS = 5 * 60_000
const MYFISH_UNAVAILABLE = 'The MyFish core is unavailable'

function ownerPort(runtime: HttpHost): MyFishOwnerPort & Pick<MyFishCore, 'management'> {
  const port = runtime.myFish()
  if (port === undefined) throw new RouteError(503, MYFISH_UNAVAILABLE)
  return port
}
/** Commands are short-lived and bind the current server-side owner; the page cannot extend the expiry. */
function commandAuth(runtime: HttpHost, peerId: string, commandId: string): ManagementAuthContext {
  return {
    actor: 'owner',
    audience: 'owner_private',
    sourceEventRef: `web:${peerId}:${commandId}`,
    policyEpoch: runtime.managementEpoch('web:owner'),
    at: new Date().toISOString(),
  }
}
/** A review route only ever yields a receipt or a refusal; an inspect preview here would be a contract bug. */
function reviewResult(result: ManagementReceipt | { ok: false; code: string } | { readonly verb: string }): ManagementReceipt | { ok: false; code: string } {
  return 'verb' in result ? { ok: false, code: 'UNEXPECTED_PREVIEW_RESULT' } : result
}
const ApproveSample = z.object({
  command_id: z.string().min(8).max(128),
  quote_sha256: z.string().regex(/^[0-9a-f]{64}$/u),
  review_revision: z.string().min(1).max(128),
})
const RevokeSample = z.object({
  command_id: z.string().min(8).max(128),
  expected_revision: z.string().min(1).max(128),
})
const pageSize = z.coerce.number().int().positive().catch(50).transform(value => Math.min(100, value))
const pageOffset = z.coerce.number().int().nonnegative().catch(0)
const MyFishDiaryQuery = z.object({
  audience: z.enum(['group', 'owner_private', 'task_private']).catch('owner_private'),
  limit: pageSize,
  offset: pageOffset,
})
const MyFishSampleQuery = z.object({ limit: pageSize, offset: pageOffset })

interface Input<K extends keyof Api> {
  params: RouteParams<K>; query: Record<string, string>; body: (maxBytes?: number) => Promise<unknown>
}
type Routes = { [K in keyof Api]: (input: Input<K>) => ApiResponse<K> | Promise<ApiResponse<K>> }
const offset = z.coerce.number().int().nonnegative().catch(0)
const limit = (fallback: number, max: number) => z.coerce.number().int().positive().catch(fallback).transform(value => Math.min(max, value))
const TicketsQuery = z.object({ state: z.enum(TICKET_FILTERS).catch('open'), offset, limit: limit(20, 1000) })
const ThreadsQuery = z.object({ filter: z.enum(THREAD_FILTERS).catch('subscribed'), offset, limit: limit(20, 1000) })
const ThreadQuery = z.object({ limit: limit(50, 100), before: z.string().optional(), around: z.string().optional() })
const DecisionsQuery = z.object({ kind: z.string().default(''), window: z.literal('24h').optional().catch(undefined), offset,
  limit: limit(30, 200) })
const count = z.coerce.number().int().nonnegative()
const PromptsQuery = z.object({ revision: count.optional(), offset: count.default(0) })
const SourceBlock = z.templateLiteral(['source:', z.string().regex(/^[a-z][a-z0-9-]*$/)])
const SettingsBlockSchema = z.union([z.enum(['policy', 'eval', 'executor']), SourceBlock])
const SaveRequest = z.object({ value: z.unknown(), revision: z.number().int().nonnegative() })

function routes(runtime: HttpHost, ctx: Context, peer: { id: string }, commandReplay: { run<T>(key: string, digest: string, work: () => Promise<T>): Promise<T> }): Routes {
  const { store } = runtime
  const ticket = (id: string) => { if (!store.tickets.get(id)) throw new RouteError(404, 'Ticket not found'); return id }
  const promptBody = (input: { body: (maxBytes?: number) => Promise<unknown> }) => input.body(4 * runtime.machine.promptMaxChars.get() + 4096)
  return {
    'GET state': () => stateView(runtime),
    'GET overview': () => overview(views(runtime), runtime.health, policyVersion(store.settings()),
      executorLoad(store, runtime.executor.activeCount()), runtime.setupProblem ?? runtime.feishuProblem),
    'GET search': ({ query }) => search(views(runtime), query.q ?? '', runtime.sourceLinks),
    'GET sources': () => sourcesStatus(views(runtime), runtime.health, setupState(runtime)),
    'GET settings': () => settingsView(store, runtime.sources, runtime.health, setupState(runtime), runtime.machine.stateDir),
    'POST sources/:id/labels': ({ params }) => runtime.settings.refreshLabels(params.id),
    'GET threads': ({ query }) => {
      const { filter, offset, limit } = ThreadsQuery.parse(query)
      return threadList(views(runtime), filter, offset, limit)
    },
    'GET threads/:key': ({ params, query }) => {
      const { limit, before, around } = ThreadQuery.parse(query)
      const detail = threadDetail(views(runtime), params.key, before, limit, around)
      if (!detail) throw new RouteError(404, 'Thread not found')
      return detail
    },
    'POST threads/:key/unsubscribe': async ({ params }) => {
      const removed = runtime.engine.unsubscribe(params.key)
      return { removed, thread: params.key, context_delivery: await runtime.sessions.delivery(`subscription:${params.key}`) }
    },
    'POST triggers/:id/requeue': ({ params }) => {
      const queued = runtime.engine.reevaluate(params.id)
      runtime.requestPass()
      return { queued }
    },
    'GET decisions': ({ query }) => {
      const { kind, window, offset, limit } = DecisionsQuery.parse(query)
      const since = window ? new Date(Date.now() - 86_400_000).toISOString() : ''
      return decisionList(views(runtime), kind.split(',').filter(Boolean), offset, limit, since)
    },
    'POST decisions/:id/dismiss': ({ params }) => { runtime.engine.dismiss(params.id); return { dismissed: true } },
    'GET tickets': ({ query }) => {
      const { state, offset, limit } = TicketsQuery.parse(query)
      return ticketList(views(runtime), state, offset, limit)
    },
    'GET tickets/:id': ({ params }) => ticketPage(runtime, params.id),
    'POST tickets/:id/retry': ({ params }) => { const id = ticket(params.id); runtime.engine.retryTicket(id); return { retried: true } },
    'POST tickets/:id/stop': ({ params }) => { const id = ticket(params.id); runtime.engine.stopTicket(id); return { stopped: true } },
    'POST executor/pause': async ({ body }) => runtime.settings.pause(z.object({ paused: z.boolean() }).parse(await body()).paused, 'panel'),
    'GET executor/tools': () => ({
      tools: (ctx.tools.schemas() ?? []).map(tool => tool.name)
        .filter(name => !isPermanentlyDeniedWorkerTool(name)).sort().map(name => ({ name })),
    }),
    'PUT settings/:block': async ({ params, body }) => {
      const block = SettingsBlockSchema.parse(params.block)
      const known = !block.startsWith('source:') || runtime.sources.instances().some(instance => `source:${instance.id}` === block)
      if (!known) throw new RouteError(404, 'Source not found')
      const request = SaveRequest.parse(await body())
      return runtime.settings.save(block, request.value, request.revision, 'panel')
    },
    'GET policy/history': () => policyHistory(store, runtime.sources, policyVersion(store.settings())),
    'POST policy-sync/:id': async ({ params }) => ({ policy: await runtime.settings.sync(params.id) }),
    'POST setup/check': () => { runtime.checkSetup(); return { restarting: true } },
    'GET models': () => runtime.models(),
    'GET prompts': ({ query }) => { const { revision, offset } = PromptsQuery.parse(query); return promptsView(runtime, revision, offset) },
    'PUT prompts': async input => {
      const request = z.object({ config: z.unknown(), baseRevision: z.number().int().nonnegative() }).parse(await promptBody(input))
      return savePrompts(runtime, request.config, request.baseRevision, 'panel')
    },
    'POST prompts/preview': async input => runtime.prompts.preview(await promptBody(input)),
    'GET myfish/status': () => statusPage(ownerPort(runtime)),
    'GET myfish/persona': () => personaPage(ownerPort(runtime)),
    'GET myfish/diary': ({ query }) => {
      const parsed = MyFishDiaryQuery.parse(query)
      return diaryPage(ownerPort(runtime), parsed.audience, parsed.limit, parsed.offset)
    },
    'GET myfish/samples': ({ query }) => {
      const parsed = MyFishSampleQuery.parse(query)
      return samplesPage(ownerPort(runtime), parsed.limit, parsed.offset)
    },
    'GET myfish/forget-progress': () => forgetPage(ownerPort(runtime)),
    'GET myfish/environment-rule': () => environmentPage(runtime.environmentRule()),
    'POST myfish/samples/:id/approve': async ({ params, body }): Promise<ManagementReceipt | { ok: false; code: string }> => {
      const request = ApproveSample.parse(await body())
      const port = ownerPort(runtime)
      return commandReplay.run<ManagementReceipt | { ok: false; code: string }>(`${peer.id}:${request.command_id}`, JSON.stringify([params.id, request]), async () =>
        reviewResult(await port.management.execute({
          verb: 'approve-sample',
          sample_id: params.id,
          quote_sha256: request.quote_sha256,
          review_revision: request.review_revision,
          expires_at: new Date(Date.now() + MYFISH_COMMAND_TTL_MS).toISOString(),
        }, commandAuth(runtime, peer.id, request.command_id))))
    },
    'POST myfish/samples/:id/revoke': async ({ params, body }): Promise<ManagementReceipt | { ok: false; code: string }> => {
      const request = RevokeSample.parse(await body())
      const port = ownerPort(runtime)
      return commandReplay.run<ManagementReceipt | { ok: false; code: string }>(`${peer.id}:${request.command_id}`, JSON.stringify([params.id, request]), async () =>
        reviewResult(await port.management.execute({
          verb: 'revoke-sample',
          sample_id: params.id,
          expected_revision: request.expected_revision,
          expires_at: new Date(Date.now() + MYFISH_COMMAND_TTL_MS).toISOString(),
        }, commandAuth(runtime, peer.id, request.command_id))))
    },
  }
}
function decoded(segment: string): string {
  try { return decodeURIComponent(segment) } catch { throw new RouteError(400, 'A path segment has a malformed escape') }
}
function match(table: Routes, method: string, segments: string[]) {
  for (const [route, run] of Object.entries(table)) {
    const [verb, path] = route.split(' ') as [string, string]
    const pattern = path.split('/')
    const fits = pattern.length === segments.length && pattern.every((part, index) => part.startsWith(':') || part === segments[index])
    if (verb !== method || !fits) continue
    const params: Record<string, string> = {}
    pattern.forEach((part, index) => { if (part.startsWith(':')) params[part.slice(1)] = decoded(segments[index]!) })
    return { run: run as (input: Input<keyof Api>) => unknown, params }
  }
  return undefined
}
export function registerHttp(ctx: Context, runtime: HttpHost): () => void {
  if (ctx.webServer.host !== '127.0.0.1') throw new Error('Orchestrator management requires a loopback Web server')
  // Bounded replay cache: the same command id re-sent with the same parameters returns the first result; a different
  // parameter set with a used id is a conflict. Restart drops the cache, but every command is also CAS-bound, so a
  // replay after restart can never double-apply a review.
  const commands = new Map<string, { digest: string; result: unknown }>()
  const commandReplay = {
    async run<T>(key: string, digest: string, work: () => Promise<T>): Promise<T> {
      const hit = commands.get(key)
      if (hit !== undefined) {
        if (hit.digest !== digest) throw new RouteError(409, 'This command id was already used with different parameters')
        return hit.result as T
      }
      const result = await work()
      commands.set(key, { digest, result })
      if (commands.size > 100) commands.delete(commands.keys().next().value!)
      return result as T
    },
  }
  // The table is immutable; the admitted peer id is threaded through a per-request holder so a MyFish mutation binds it.
  const peerHolder = { id: '' }
  const table = routes(runtime, ctx, peerHolder, commandReplay)
  // RC2: `webServer.port` 可能为 undefined（alpha 时代是 number）；管理 API 必须显式拒绝。
  if (ctx.webServer.port === undefined) throw new Error('Orchestrator management requires a Web server port')
  const disposers = [
    ctx.webServer.register({ kind: 'prefix', path: '/orchestrator', handler: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (!url.pathname.startsWith('/orchestrator/api/')) { res.writeHead(404); res.end(); return }
      if (!sameOrigin(req)) { json(res, 403, { error: 'Same-origin management request required' }); return }
      // R5 §5.2/§5.4: EVERY management route (legacy tasks/approvals/artifacts/settings/prompts and the new MyFish
      // family) requires the authenticated owner Peer; the MyFish family additionally requires the explicit binding.
      const admission = admitOwner(ctx, req)
      if (!admission.ok) {
        // No existence leak: the refusal is the same for an unknown ticket and an unauthenticated caller.
        json(res, admission.status, { error: admission.status === 503 ? 'Management authentication is unavailable' : 'Authenticated owner Peer required' })
        return
      }
      peerHolder.id = admission.peerId
      // The MyFish family additionally requires the single deployment binding; an unbound deployment has no manager.
      if (url.pathname.startsWith('/orchestrator/api/myfish/') && runtime.managementOwnerId().trim() === '') {
        json(res, 403, { error: 'Management owner binding is not configured' })
        return
      }
      try {
        await runtime.ready
        const route = match(table, req.method ?? 'GET', url.pathname.slice('/orchestrator/api/'.length).split('/'))
        if (!route) throw new RouteError(404, 'Unknown operation')
        const query = Object.fromEntries(url.searchParams)
        json(res, 200, await route.run({ params: route.params as never, query, body: maxBytes => readBody(req, maxBytes) }))
      } catch (error) { json(res, ...failure(error)) }
    } })]
  return () => { for (const dispose of disposers) dispose() }
}
