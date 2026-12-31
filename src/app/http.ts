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
import { ProjectNameSchema, policyVersion } from '../policy.ts'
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
import type {
  BaseProfileFields,
  ManagementAuthContext,
  ManagementReceipt,
  MyFishCore,
  OnboardingProfileRecord,
  OvSyncStatus,
  ProfileWriteAuthContext,
} from 'dsh-my-fish'
import { diaryPage, environmentPage, forgetPage, personaPage, profilePage, samplesPage, statusPage,
  type EnvironmentRuleView, type MyFishOwnerPort, type ProfileSaveView, type ProfileSyncResult, type RestartOnboardingView }
  from './views/myfish.ts'
import {
  consoleMemoryDrain,
  consoleMemoryHealth,
  consoleMemoryPage,
  consoleNapcatQr,
  consoleNapcatRelogin,
  consoleOnboardingAlignView,
  consoleOnboardingBootstrapView,
  consoleManualBindView,
  consoleOverview,
  consolePairingStartView,
  consoleQqFileCapability,
  consoleQqFileCapabilityProbe,
  consoleQqPage,
  consoleQqSettings,
  consoleStickerItemView,
  consoleStickerPreviewView,
  consoleStickersView,
  consoleStickerUploadView,
  consoleTrashPurgeView,
  consoleUnbindView,
  consoleWorkspaceMutationView,
  consoleWorkspacesView,
  isSecretKey,
  type MemoryControlPort,
  type QqControlPort,
} from './views/console.ts'
import type { SettingsLiveStatus } from './views/settings.ts'
import {
  STICKER_MAX_IMAGE_BYTES,
  STICKER_MAX_TAGS,
  normalizeStickerTags,
  type StickerConsolePort,
} from '../stickers/index.ts'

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
  /**
   * T05 optional aggregation ports. T06 binds the real runtime services; when a getter returns undefined the console
   * reports that component as `{ installed: false }` instead of failing the rest of the API.
   */
  qqControl?(): QqControlPort | undefined
  memoryControl?(): MemoryControlPort | undefined
  /** T06: memory-plugin `syncOwnerProfile()`; absent means OV sync is not installed (local-only degradation). */
  syncOwnerProfile?(fields: BaseProfileFields): Promise<ProfileSyncResult | undefined>
  /** T06: reset the onboarding state machine; absent falls back to a controlled `in_progress` status write. */
  restartOnboarding?(): Promise<RestartOnboardingView | undefined>
  /**
   * T06 cold-start onboarding / workspace-ledger ports (T07 binds them to the Runtime). Each optional operation
   * returns the T04/T05 domain snapshot or a closed `{ ok, code }` result; the route builders in views/console.ts
   * allowlist and redact it. A missing operation fails the route closed with 503.
   */
  onboardingBootstrap?(): Promise<unknown>
  startPairing?(channel: 'qq'): Promise<unknown>
  cancelPairing?(): Promise<unknown>
  bindOwnerManual?(input: { readonly channel: 'qq'; readonly accountId: string }): Promise<unknown>
  alignOnboardingLayers?(): Promise<unknown>
  unbindOwner?(): Promise<unknown>
  listWorkspaces?(): Promise<unknown>
  archiveWorkspace?(slug: string): Promise<unknown>
  restoreWorkspace?(slug: string): Promise<unknown>
  purgeTrashedWorkspace?(entryId: string): Promise<unknown>
  /**
   * #46 D4 / #48 D9: live, de-identified settings status (effective models with source labels, Jev env/key status,
   * QQ private file capability). Absent on older/partial hosts, in which case GET settings omits the live fields.
   */
  settingsLiveStatus?(): SettingsLiveStatus
  /** #48 D9: host-only QQ private file capability probe (writes the verified evidence record on success). */
  probeQqFileCapability?(): Promise<unknown>
  /** #48 D9: enable (via probe) or disable (revoke) the QQ private file upload capability. */
  setQqFileCapabilityEnabled?(enabled: boolean): Promise<unknown>
  /**
   * T06 #88: chat sticker library console port (T05 binds it to the Runtime). When absent, `GET console/stickers`
   * answers `{ installed: false }` and mutations/preview fail closed with 503; the routes stay owner-bound.
   */
  stickerConsole?(): StickerConsolePort | undefined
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
/** Read a request body as raw bytes; only the sticker upload route opts into a cap above 128 KiB. */
async function readRawBody(req: IncomingMessage, maxBytes = 128 * 1024): Promise<Buffer> {
  let size = 0; const chunks: Buffer[] = []
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk); size += bytes.length
    if (size > maxBytes) throw new RouteError(400, `Request exceeds ${maxBytes} bytes`)
    chunks.push(bytes)
  }
  return Buffer.concat(chunks)
}
function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); res.end(JSON.stringify(value))
}
function isDshOrigin(origin: string): boolean {
  try { return new URL(origin).protocol.startsWith('dsh-') } catch { return false }
}
/**
 * T05 desktop compatibility: Electron's `dsh-*://` renderer reports its cross-scheme navigation as
 * `Sec-Fetch-Site: cross-site` and an Origin the host's own `connection.admit()` Origin fence rejects. Rewrite only
 * the transport headers to the listener authority before admission; the browser cookie still decides identity and a
 * missing/invalid cookie remains a 401. This is header normalization, never an authentication bypass.
 */
export function normalizeDesktopAdmissionHeaders(headers: IncomingMessage['headers']): IncomingMessage['headers'] | undefined {
  const origin = headers.origin
  if (typeof origin !== 'string' || !isDshOrigin(origin)) return undefined
  const host = typeof headers.host === 'string' ? headers.host.trim() : ''
  if (host === '') return undefined
  const forwardedRaw = headers['x-forwarded-proto']
  const forwarded = Array.isArray(forwardedRaw) ? forwardedRaw[0] : String(forwardedRaw ?? '').split(',')[0]
  const scheme = String(forwarded ?? '').trim().toLowerCase() === 'https' ? 'https:' : 'http:'
  const normalized: IncomingMessage['headers'] = { ...headers, origin: `${scheme}//${host}` }
  delete normalized['sec-fetch-site']
  return normalized
}
/**
 * CSRF fence for every management route. Accepts:
 * - the mandatory panel marker header;
 * - no Origin for non-browser callers (`sec-fetch-site` absent/none/same-origin);
 * - HTTPS reverse proxied requests where Origin and Host authorities agree (default ports normalized by WHATWG);
 * - `dsh-*://` desktop origins (only the DSH shell can emit them; identity still needs admitOwner);
 * and refuses `sec-fetch-site: cross-site` outside the desktop scheme plus every mismatched http(s) authority.
 */
export function sameOrigin(req: Pick<IncomingMessage, 'headers'>): boolean {
  const headers = req.headers
  if (headers['x-orchestrator-request'] !== '1') return false
  const origin = headers.origin
  const site = String(headers['sec-fetch-site'] ?? '').toLowerCase()
  const desktop = origin !== undefined && isDshOrigin(origin)
  // The DSH desktop shell moves from dsh-app:// to the loopback HTTP listener, which browsers classify as cross-site;
  // a web page can never forge its Origin, so only that scheme is exempt from the cross-site refusal.
  if (site === 'cross-site' && !desktop) return false
  if (origin === undefined) return site === '' || site === 'none' || site === 'same-origin'
  if (desktop) return true
  const host = headers.host
  if (host === undefined) return false
  let originUrl: URL
  try { originUrl = new URL(origin) } catch { return false }
  if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') return false
  if (originUrl.username !== '' || originUrl.password !== '' || originUrl.pathname !== '/' || originUrl.search !== '' || originUrl.hash !== '') return false
  try {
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
  let admitted: ReturnType<ConnectionHost['admit']>
  try {
    // Desktop dsh-* requests are normalized to the listener authority for the host's Origin fence only; the cookie
    // (still passed verbatim) remains the sole identity proof.
    admitted = connection.admit({ headers: normalizeDesktopAdmissionHeaders(req.headers) ?? req.headers })
  } catch { return { ok: false, status: 503 } }
  if (admitted === null || typeof admitted !== 'object') return { ok: false, status: 503 }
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
function profilePort(runtime: HttpHost): MyFishOwnerPort & Pick<MyFishCore, 'management'> {
  const port = ownerPort(runtime)
  if (typeof port.admin.profile !== 'function') throw new RouteError(503, 'The MyFish profile API is unavailable')
  return port
}
function profileWriter(port: MyFishOwnerPort): NonNullable<MyFishOwnerPort['profileWrite']> {
  if (port.profileWrite === undefined) throw new RouteError(503, 'The MyFish profile write API is unavailable')
  return port.profileWrite
}
function profileAuth(): ProfileWriteAuthContext {
  return { actor: 'owner', audience: 'owner_private', updatedBy: 'web_panel' }
}
async function currentProfile(port: MyFishOwnerPort): Promise<OnboardingProfileRecord | null> {
  try { return await port.admin.profile() } catch { return null }
}
/** Map the memory plugin's closed sync result onto the durable OV status. Raw errors never cross this boundary. */
function ovSyncStatus(result: ProfileSyncResult | undefined, now: string): OvSyncStatus {
  if (result === undefined) return { state: 'local_only', detail: 'ov_sync_unavailable' }
  if (result.status === 'synced') return { state: 'synced', syncedAt: now }
  // Sync reasons are closed machine codes; anything else (a raw error string could embed a credential) collapses to
  // the status name before it is persisted into the durable profile record.
  const code = typeof result.reason === 'string' && /^[a-z0-9_:-]{1,64}$/u.test(result.reason) ? result.reason : result.status
  return { state: result.status, detail: code }
}
/** Run one owner profile sync and persist its redacted status on the record; a missing write surface keeps the record. */
async function syncProfileRecord(runtime: HttpHost, port: MyFishOwnerPort, record: OnboardingProfileRecord): Promise<OnboardingProfileRecord> {
  let result: ProfileSyncResult | undefined
  try { result = await runtime.syncOwnerProfile?.(record.fields) } catch { result = { status: 'failed', reason: 'ov_sync_failed' } }
  const sync = ovSyncStatus(result, new Date().toISOString())
  if (port.profileWrite === undefined) return record
  const updated = await port.profileWrite.updateOvSync(sync, record.revision)
  return updated.ok ? updated.record : record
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
const OnboardingStatusSchema = z.enum(['uninitialized', 'in_progress', 'completed', 'skipped', 'legacy_exempt'])
const ProfileSaveRequest = z.object({
  fields: z.record(z.string(), z.unknown()).optional(),
  status: OnboardingStatusSchema.optional(),
  expectedRevision: z.string().min(1).max(256).optional(),
}).strict()
const ConsolePanelEntry = z.object({ key: z.string().min(1).max(128), value: z.unknown() }).strict()
const ConsolePanelPatch = z.object({ entries: z.array(ConsolePanelEntry).min(1).max(40) }).strict()
const ManualBindRequest = z.object({
  accountId: z.string().min(1).max(32),
  channel: z.literal('qq').optional(),
}).strict()
/** The second confirmation for a `.trash` purge: `true` or the exact entry id shown by the console. */
const TrashPurgeRequest = z.object({ confirm: z.union([z.literal(true), z.string().min(1).max(128)]) }).strict()
const TRASH_ENTRY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u

function workspaceSlug(value: string): string {
  try { return ProjectNameSchema.parse(value) } catch { throw new RouteError(400, 'Invalid workspace slug') }
}
function trashEntryId(value: string): string {
  if (!TRASH_ENTRY_ID.test(value)) throw new RouteError(400, 'Invalid trash entry id')
  return value
}

interface Input<K extends keyof Api> {
  params: RouteParams<K>; query: Record<string, string>; body: (maxBytes?: number) => Promise<unknown>
  /** Raw request bytes (sticker upload only; still bounded by the caller-supplied cap). */
  raw: (maxBytes?: number) => Promise<Buffer>
  /** Request headers, used by the upload route to tell JSON base64 from a raw image body. */
  headers: IncomingMessage['headers']
  /** The admitted Peer for THIS request; never shared across concurrent handlers. */
  peer: { readonly id: string }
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
const SettingsBlockSchema = z.union([z.enum(['policy', 'eval', 'executor', 'models', 'jev']), SourceBlock])
const SaveRequest = z.object({ value: z.unknown(), revision: z.number().int().nonnegative() })
/** #48 D9: the QQ private file capability toggle accepts only a boolean `enabled`. */
const QqFileCapabilityRequest = z.object({ enabled: z.boolean() }).strict()
/**
 * T06 #88: sticker upload limits. The JSON cap fits a base64-encoded 5 MiB image plus its envelope; the raw cap lets
 * slightly oversized binaries reach the store so it can report `too_large` while still bounding buffered memory.
 */
const STICKER_UPLOAD_JSON_MAX_BYTES = Math.ceil(STICKER_MAX_IMAGE_BYTES / 3) * 4 + 128 * 1024
const STICKER_UPLOAD_RAW_MAX_BYTES = STICKER_MAX_IMAGE_BYTES + 64 * 1024
/** Stored sticker ids are random UUIDs; only path-free `[A-Za-z0-9_-]` ids are addressable (no traversal). */
const STICKER_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u
const StickersQuery = z.object({ tag: z.string().max(64).optional() })
const StickerUploadRequest = z.object({
  dataBase64: z.string().min(1).max(STICKER_UPLOAD_JSON_MAX_BYTES),
  filename: z.string().max(255).optional(),
  tags: z.array(z.string().max(64)).max(24).optional(),
}).strict()
const StickerTagsRequest = z.object({ tags: z.array(z.string().max(64)).max(24) }).strict()

function stickerId(value: string): string {
  if (!STICKER_ID.test(value)) throw new RouteError(400, 'Invalid sticker id')
  return value
}
function stickerPort(runtime: HttpHost): StickerConsolePort {
  const port = runtime.stickerConsole?.()
  if (port === undefined) throw new RouteError(503, 'The sticker library host API is unavailable')
  return port
}
/** Decode the JSON upload payload (raw base64 or a `data:<mime>;base64,` URL); reject malformed base64 up front. */
function decodeStickerBase64(value: string): Buffer {
  const trimmed = value.trim()
  const comma = trimmed.startsWith('data:') ? trimmed.indexOf(',') : -1
  const payload = comma >= 0 ? trimmed.slice(comma + 1) : trimmed
  const compact = payload.replace(/\s+/gu, '')
  if (compact.length === 0 || compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(compact)) {
    throw new RouteError(400, 'Invalid sticker image payload')
  }
  return Buffer.from(compact, 'base64')
}

function routes(runtime: HttpHost, ctx: Context, commandReplay: { run<T>(key: string, digest: string, work: () => Promise<T>): Promise<T> }): Routes {
  const { store } = runtime
  const ticket = (id: string) => { if (!store.tickets.get(id)) throw new RouteError(404, 'Ticket not found'); return id }
  const promptBody = (input: { body: (maxBytes?: number) => Promise<unknown> }) => input.body(4 * runtime.machine.promptMaxChars.get() + 4096)
  return {
    'GET state': () => stateView(runtime),
    'GET overview': () => overview(views(runtime), runtime.health, policyVersion(store.settings()),
      executorLoad(store, runtime.executor.activeCount()), runtime.setupProblem ?? runtime.feishuProblem),
    'GET search': ({ query }) => search(views(runtime), query.q ?? '', runtime.sourceLinks),
    'GET sources': () => sourcesStatus(views(runtime), runtime.health, setupState(runtime)),
    'GET settings': () => settingsView(store, runtime.sources, runtime.health, setupState(runtime), runtime.machine.stateDir,
      runtime.settingsLiveStatus?.()),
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
    'PUT settings/models': async ({ body }) => {
      const request = SaveRequest.parse(await body())
      return runtime.settings.save('models', request.value, request.revision, 'panel')
    },
    'PUT settings/jev': async ({ body }) => {
      const request = SaveRequest.parse(await body())
      return runtime.settings.save('jev', request.value, request.revision, 'panel')
    },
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
    'POST myfish/samples/:id/approve': async ({ params, body, peer }): Promise<ManagementReceipt | { ok: false; code: string }> => {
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
    'POST myfish/samples/:id/revoke': async ({ params, body, peer }): Promise<ManagementReceipt | { ok: false; code: string }> => {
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

    /* ── T05 unified aggregation routes ─────────────────────────────────────────────────────────────────────── */
    'GET console/overview': async () => {
      const core = runtime.myFish?.()
      let profile: OnboardingProfileRecord | undefined
      let coreDetail: string | undefined
      if (core !== undefined) {
        if (typeof core.admin.profile === 'function') {
          try { profile = await core.admin.profile() } catch { coreDetail = 'Profile read failed' }
        } else coreDetail = 'Profile API unavailable'
      }
      const qq = runtime.qqControl?.()
      let qqHealth: { installed: boolean; connected?: boolean; detail?: string } = { installed: qq !== undefined }
      if (qq !== undefined) {
        try {
          const view = consoleQqPage(await qq.panelSnapshot())
          if (view.installed) qqHealth = { installed: true, connected: view.connection.connected,
            ...(view.ok ? {} : { detail: view.reason ?? 'Panel snapshot unavailable' }) }
        } catch { qqHealth = { installed: true, connected: false, detail: 'Panel snapshot unavailable' } }
      }
      const memory = runtime.memoryControl?.()
      let memoryHealth: { installed: boolean; connected?: boolean; drainHealth?: string; detail?: string } = { installed: memory !== undefined }
      if (memory !== undefined) {
        try {
          const view = consoleMemoryPage(await memory.getControlSnapshot())
          if (view.installed) memoryHealth = { installed: true, connected: view.connected, drainHealth: view.drainHealth }
        } catch { memoryHealth = { installed: true, connected: false, detail: 'Memory snapshot unavailable' } }
      }
      const settings = runtime.store?.settings?.()
      const openTickets = runtime.store?.tickets?.open?.().length ?? 0
      // D6: the overview also carries the effective binding and five-layer audit when the runtime exposes the
      // onboarding port. A missing/failing port must never take the rest of the overview down (older hosts).
      let onboarding: { binding?: unknown; fiveLayerAudit?: unknown } = {}
      const bootstrapOperation = runtime.onboardingBootstrap
      if (bootstrapOperation !== undefined) {
        try {
          const bootstrap = consoleOnboardingBootstrapView(await bootstrapOperation.call(runtime))
          onboarding = { binding: bootstrap.binding, fiveLayerAudit: bootstrap.fiveLayerAudit }
        } catch { /* the overview remains available without onboarding detail */ }
      }
      return consoleOverview({
        core: { installed: core !== undefined, ...(profile === undefined ? {} : { profile }), ...(coreDetail === undefined ? {} : { detail: coreDetail }) },
        superAgent: { paused: settings?.paused === true, activeTickets: openTickets },
        qq: qqHealth,
        memory: memoryHealth,
        ...onboarding,
      })
    },
    /* ── T06 cold-start onboarding and workspace-ledger routes ─────────────────────────────────────────────── */
    'GET console/onboarding/bootstrap': async () => {
      const operation = runtime.onboardingBootstrap
      if (operation === undefined) throw new RouteError(503, 'The onboarding host API is unavailable')
      const snapshot = await operation.call(runtime)
      if (snapshot === undefined) throw new RouteError(503, 'The onboarding host API is unavailable')
      return consoleOnboardingBootstrapView(snapshot)
    },
    'POST console/onboarding/pairing/start': async () => {
      const operation = runtime.startPairing
      if (operation === undefined) throw new RouteError(503, 'The onboarding host API is unavailable')
      return consolePairingStartView(await operation.call(runtime, 'qq'))
    },
    'POST console/onboarding/pairing/cancel': async () => {
      const operation = runtime.cancelPairing
      if (operation === undefined) throw new RouteError(503, 'The onboarding host API is unavailable')
      const result = await operation.call(runtime)
      // The T04 state machine returns a boolean; accepting `{ cancelled }` keeps the port tolerant of a wrapper.
      const cancelled = result === true
        || (typeof result === 'object' && result !== null && (result as { cancelled?: unknown }).cancelled === true)
      return { cancelled }
    },
    'POST console/onboarding/bind-manual': async ({ body }) => {
      const request = ManualBindRequest.parse(await body())
      const operation = runtime.bindOwnerManual
      if (operation === undefined) throw new RouteError(503, 'The onboarding host API is unavailable')
      return consoleManualBindView(await operation.call(runtime, { channel: 'qq', accountId: request.accountId }))
    },
    'POST console/onboarding/align': async () => {
      const operation = runtime.alignOnboardingLayers
      if (operation === undefined) throw new RouteError(503, 'The onboarding host API is unavailable')
      return consoleOnboardingAlignView(await operation.call(runtime))
    },
    'POST console/onboarding/unbind': async () => {
      const unbindOperation = runtime.unbindOwner
      if (unbindOperation === undefined) throw new RouteError(503, 'The onboarding host API is unavailable')
      const bootstrapOperation = runtime.onboardingBootstrap
      if (bootstrapOperation !== undefined) {
        const snapshot = await bootstrapOperation.call(runtime)
        if (snapshot !== undefined) {
          const bootstrap = consoleOnboardingBootstrapView(snapshot)
          // D4: a deployment YAML owner is an operations static lock; the Web console can never override it.
          if (bootstrap.binding.locked || bootstrap.binding.source === 'static_yaml') {
            throw new RouteError(403, 'The management owner is statically locked by deployment configuration')
          }
        }
      }
      const result = await unbindOperation.call(runtime)
      // Defense in depth: a host that reports the lock itself (instead of exposing the bootstrap snapshot) is
      // still mapped onto the same 403, never a successful-looking body.
      if (typeof result === 'object' && result !== null && (result as { code?: unknown }).code === 'STATIC_LOCKED') {
        throw new RouteError(403, 'The management owner is statically locked by deployment configuration')
      }
      return consoleUnbindView(result)
    },
    'GET console/workspaces': async () => {
      const operation = runtime.listWorkspaces
      if (operation === undefined) throw new RouteError(503, 'The workspace ledger host API is unavailable')
      return consoleWorkspacesView(await operation.call(runtime))
    },
    'POST console/workspaces/:slug/archive': async ({ params }) => {
      const slug = workspaceSlug(params.slug)
      if (slug === 'general') throw new RouteError(403, 'The general workspace cannot be archived')
      const operation = runtime.archiveWorkspace
      if (operation === undefined) throw new RouteError(503, 'The workspace ledger host API is unavailable')
      return consoleWorkspaceMutationView(await operation.call(runtime, slug))
    },
    'POST console/workspaces/:slug/restore': async ({ params }) => {
      const slug = workspaceSlug(params.slug)
      const operation = runtime.restoreWorkspace
      if (operation === undefined) throw new RouteError(503, 'The workspace ledger host API is unavailable')
      return consoleWorkspaceMutationView(await operation.call(runtime, slug))
    },
    'DELETE console/workspaces/trash/:entryId': async ({ params, body }) => {
      const entryId = trashEntryId(params.entryId)
      const request = TrashPurgeRequest.parse(await body())
      if (request.confirm !== true && request.confirm !== entryId) {
        throw new RouteError(400, 'Confirmation does not match the trash entry')
      }
      const operation = runtime.purgeTrashedWorkspace
      if (operation === undefined) throw new RouteError(503, 'The workspace ledger host API is unavailable')
      return consoleTrashPurgeView(await operation.call(runtime, entryId), entryId)
    },
    'GET myfish/profile': async () => profilePage(await profilePort(runtime).admin.profile()),
    'PUT myfish/profile': async ({ body }): Promise<ProfileSaveView> => {
      const request = ProfileSaveRequest.parse(await body())
      const port = profilePort(runtime)
      const write = profileWriter(port)
      const result = await write.save((request.fields as BaseProfileFields | undefined) ?? {}, request.expectedRevision, profileAuth(),
        { updatedBy: 'web_panel', ...(request.status === undefined ? {} : { status: request.status }) })
      if (!result.ok) return { ok: false, code: result.code, profile: await currentProfile(port) }
      return { ok: true, profile: await syncProfileRecord(runtime, port, result.record) }
    },
    'POST myfish/profile/retry-ov-sync': async (): Promise<ProfileSaveView> => {
      const port = profilePort(runtime)
      const record = await currentProfile(port)
      if (record === null) return { ok: false, code: 'PROFILE_UNAVAILABLE', profile: null }
      return { ok: true, profile: await syncProfileRecord(runtime, port, record) }
    },
    'POST myfish/profile/restart-onboarding': async (): Promise<RestartOnboardingView> => {
      const port = profilePort(runtime)
      if (runtime.restartOnboarding !== undefined) {
        const result = await runtime.restartOnboarding()
        if (result !== undefined) {
          return { ...result, status: result.status ?? (result.ok ? 'in_progress' : undefined),
            profile: result.profile ?? await currentProfile(port) }
        }
      }
      const record = await currentProfile(port)
      if (record === null) return { ok: false, code: 'PROFILE_UNAVAILABLE', profile: null }
      const result = await profileWriter(port).setStatus('in_progress', record.revision, profileAuth())
      return result.ok ? { ok: true, status: 'in_progress', profile: result.record }
        : { ok: false, code: result.code, profile: record }
    },
    'GET console/qq': async () => {
      const port = runtime.qqControl?.()
      return port === undefined ? { installed: false } as const : consoleQqPage(await port.panelSnapshot())
    },
    'PUT console/qq/settings': async ({ body }) => {
      const port = runtime.qqControl?.()
      if (port === undefined) return { installed: false } as const
      const request = ConsolePanelPatch.parse(await body())
      for (const entry of request.entries) {
        if (isSecretKey(entry.key)) throw new RouteError(403, 'Credential settings cannot be changed from the console')
      }
      return consoleQqSettings(await port.applyPanelPatch(request.entries))
    },
    'GET console/qq/napcat/qr': async () => {
      const port = runtime.qqControl?.()
      return port === undefined ? { installed: false } as const : consoleNapcatQr(await port.napcatQr())
    },
    'POST console/qq/napcat/relogin': async () => {
      const port = runtime.qqControl?.()
      return port === undefined ? { installed: false } as const : consoleNapcatRelogin(await port.napcatRelogin())
    },
    /* ── #48 D9: QQ private file upload capability probe / enable / disable (owner-bound, redacted) ─────────── */
    'POST console/qq/file-capability/probe': async () => {
      if (runtime.probeQqFileCapability === undefined) throw new RouteError(503, 'The QQ file capability API is unavailable')
      return consoleQqFileCapabilityProbe(await runtime.probeQqFileCapability())
    },
    'PUT console/qq/file-capability': async ({ body }) => {
      const request = QqFileCapabilityRequest.parse(await body())
      if (runtime.setQqFileCapabilityEnabled === undefined) throw new RouteError(503, 'The QQ file capability API is unavailable')
      const result = (await runtime.setQqFileCapabilityEnabled(request.enabled)) as
        { ok?: unknown; enabled?: unknown; code?: unknown } | undefined
      const live = runtime.settingsLiveStatus?.()
      // Never echo the requested flag as state: only the live capability record proves what is enabled.
      const status = live?.qqFile ?? { enabled: false, verifiedModes: [] }
      // A refused enable/disable returns a redacted reason code only (never an error text, path or credential).
      const ok = result?.ok === true
      const enabled = result?.enabled === true
      const failed = !ok || (request.enabled ? !enabled : enabled)
      if (!failed) return consoleQqFileCapability(status)
      const rawCode = result?.code
      const code = typeof rawCode === 'string' ? rawCode.replace(/[^A-Za-z0-9_]/g, '').slice(0, 48) : ''
      return consoleQqFileCapability({ ...status, warning: code || 'FILE_CAPABILITY_UNAVAILABLE' })
    },
    'GET console/memory': async () => {
      const port = runtime.memoryControl?.()
      return port === undefined ? { installed: false } as const : consoleMemoryPage(await port.getControlSnapshot())
    },
    'POST console/memory/health-check': async () => {
      const port = runtime.memoryControl?.()
      return port === undefined ? { installed: false } as const : consoleMemoryHealth(await port.checkHealthNow())
    },
    'POST console/memory/drain': async () => {
      const port = runtime.memoryControl?.()
      return port === undefined ? { installed: false } as const : consoleMemoryDrain(await port.triggerDrainNow())
    },

    /* ── T06 #88: chat sticker library (owner-bound; only the upload route widens the body cap) ────────────── */
    'GET console/stickers': async ({ query }) => {
      const port = runtime.stickerConsole?.()
      if (port === undefined) return { installed: false } as const
      const parsed = StickersQuery.parse(query)
      const [stickers, tags] = await Promise.all([port.list(), port.listTagsWithCounts()])
      return consoleStickersView({ stickers, tags, ...(parsed.tag === undefined ? {} : { tag: parsed.tag }) })
    },
    'POST console/stickers': async ({ body, raw, headers, query }) => {
      const port = stickerPort(runtime)
      const contentType = String(headers['content-type'] ?? '').toLowerCase()
      let buffer: Uint8Array
      let filename: string | undefined
      let tags: string[]
      if (contentType.startsWith('application/json')) {
        const request = StickerUploadRequest.parse(await body(STICKER_UPLOAD_JSON_MAX_BYTES))
        buffer = decodeStickerBase64(request.dataBase64)
        filename = request.filename
        tags = normalizeStickerTags(request.tags).slice(0, STICKER_MAX_TAGS)
      } else if (contentType === '' || contentType.startsWith('image/') || contentType.startsWith('application/octet-stream')) {
        buffer = await raw(STICKER_UPLOAD_RAW_MAX_BYTES)
        filename = typeof query.filename === 'string' ? query.filename : undefined
        tags = normalizeStickerTags(query.tag === undefined ? [] : [query.tag]).slice(0, STICKER_MAX_TAGS)
      } else {
        throw new RouteError(400, 'Unsupported sticker upload content type')
      }
      const result = await port.upload({
        buffer,
        ...(filename === undefined ? {} : { filename }),
        ...(tags.length > 0 ? { tags } : {}),
      })
      return consoleStickerUploadView(result)
    },
    'PUT console/stickers/:id/tags': async ({ params, body }) => {
      const id = stickerId(params.id)
      const port = stickerPort(runtime)
      const request = StickerTagsRequest.parse(await body())
      const tags = normalizeStickerTags(request.tags).slice(0, STICKER_MAX_TAGS)
      const record = await port.updateTags(id, tags)
      if (record === null) throw new RouteError(404, 'Sticker not found')
      return { ok: true as const, sticker: consoleStickerItemView(record) }
    },
    'DELETE console/stickers/:id': async ({ params }) => {
      const id = stickerId(params.id)
      const port = stickerPort(runtime)
      const removed = await port.remove(id)
      if (!removed) throw new RouteError(404, 'Sticker not found')
      return { ok: true as const, id }
    },
    'GET console/stickers/:id/preview': async ({ params }) => {
      const id = stickerId(params.id)
      const port = stickerPort(runtime)
      const image = await port.readImage(id)
      if (image === null) throw new RouteError(404, 'Sticker not found')
      return consoleStickerPreviewView(image)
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
/**
 * D2: the only `/orchestrator/api/{myfish,console}` routes reachable before an owner is bound. The list is a
 * strict closed set — every other route in those families fails closed with 403 — and even these routes still
 * pass `sameOrigin` + `admitOwner` above. Adding a route here is a deliberate security review point.
 */
const UNBOUND_ONBOARDING_ROUTES: ReadonlySet<string> = new Set([
  'GET console/overview',
  'GET console/onboarding/bootstrap',
  'POST console/onboarding/pairing/start',
  'POST console/onboarding/pairing/cancel',
  'POST console/onboarding/bind-manual',
  'GET console/qq',
  'GET console/qq/napcat/qr',
  'POST console/qq/napcat/relogin',
])
function isUnboundOnboardingRoute(method: string, path: string): boolean {
  return UNBOUND_ONBOARDING_ROUTES.has(`${method.toUpperCase()} ${path}`)
}
/**
 * #46 / #48: the owner-bound management routes added for the Models settings group and the QQ private file
 * capability card — kept here as the security review manifest. Every route passes `sameOrigin` + `admitOwner` in
 * the prefix handler; the `/orchestrator/api/console/` family additionally requires a bound management owner (never
 * part of the pre-binding onboarding whitelist above). All responses stay redacted: no key, env value, endpoint or
 * host absolute path. `PUT settings/models` / `PUT settings/jev` share the `PUT settings/:block` handler with the
 * extended `SettingsBlockSchema`; the two QQ routes call the host-only runtime port normalized by views/console.ts.
 */
export const MODELS_AND_QQ_FILE_ROUTES: ReadonlySet<string> = new Set([
  'PUT settings/models',
  'PUT settings/jev',
  'POST console/qq/file-capability/probe',
  'PUT console/qq/file-capability',
])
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
  // The table is immutable; each request passes its own admitted peer into `run`, so concurrent handlers can never
  // overwrite each other's identity (the old shared holder mixed up MyFish command provenance under load).
  const table = routes(runtime, ctx, commandReplay)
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
      // The MyFish and console families additionally require the single deployment binding; unbound has no
      // manager EXCEPT for the strictly closed cold-start onboarding whitelist (D2), which still requires the
      // same-origin marker and authenticated owner Peer enforced above. A legacy host without the T06 onboarding
      // port keeps the previous fail-closed behavior for every route in these families.
      if ((url.pathname.startsWith('/orchestrator/api/myfish/') || url.pathname.startsWith('/orchestrator/api/console/'))
        && runtime.managementOwnerId().trim() === '') {
        const relative = url.pathname.slice('/orchestrator/api/'.length)
        const onboardingHostAvailable = runtime.onboardingBootstrap !== undefined || runtime.startPairing !== undefined
          || runtime.bindOwnerManual !== undefined
        if (!onboardingHostAvailable || !isUnboundOnboardingRoute(req.method ?? 'GET', relative)) {
          json(res, 403, { error: 'Management owner binding is not configured' })
          return
        }
      }
      try {
        await runtime.ready
        const route = match(table, req.method ?? 'GET', url.pathname.slice('/orchestrator/api/'.length).split('/'))
        if (!route) throw new RouteError(404, 'Unknown operation')
        const query = Object.fromEntries(url.searchParams)
        json(res, 200, await route.run({ params: route.params as never, query, body: maxBytes => readBody(req, maxBytes),
          raw: maxBytes => readRawBody(req, maxBytes), headers: req.headers, peer: { id: admission.peerId } }))
      } catch (error) { json(res, ...failure(error)) }
    } })]
  return () => { for (const dispose of disposers) dispose() }
}
