/**
 * T05/T06: bounded DTOs for the unified MyFish console. Every builder copies only an explicit allowlist out of an
 * optional component snapshot. The redaction pass is defense in depth: even if an upstream snapshot regresses and
 * starts carrying credentials, no `apiKey` / `accessToken` / `routerAuthToken` / `hostCapability` / NapCat token
 * field or value can reach the browser.
 */
import type { OnboardingProfileRecord, OnboardingStatus } from 'dsh-my-fish'
import type { FiveLayerAuditItem } from '../channel-binding.ts'
import {
  STICKER_FALLBACK_TAG,
  STICKER_MAX_COUNT,
  STICKER_MAX_IMAGE_BYTES,
  STICKER_MAX_TOTAL_BYTES,
  STICKER_MIME_TYPES,
  STICKER_PRESET_TAGS,
  type StickerImage,
  type StickerIngestResult,
  type StickerRecord,
  type StickerTagSummary,
} from '../../stickers/index.ts'
import { PROFILE_REQUIRED_FIELDS } from './myfish.ts'

export type ConsoleComponentId = 'core' | 'super-agent' | 'qq-bridge' | 'memory-ov'
export type ConsoleComponentState = 'ok' | 'degraded' | 'down' | 'not_installed' | 'unknown'

export interface ConsoleComponentHealth {
  readonly id: ConsoleComponentId
  readonly title: { readonly zh: string; readonly en: string }
  readonly installed: boolean
  readonly state: ConsoleComponentState
  readonly detail: string
}

/** The unfilled core identity items drive the console's "finish onboarding" banner. */
export interface ConsoleOnboardingBanner {
  readonly status: OnboardingStatus
  readonly visible: boolean
  readonly completed: boolean
  readonly profileRevision: string
  readonly missingFields: readonly string[]
}

export interface ConsoleOverviewView {
  readonly components: readonly ConsoleComponentHealth[]
  readonly onboarding: ConsoleOnboardingBanner
  /** D4: effective owner binding after static-YAML precedence; never carries local bridge secrets. */
  readonly binding: ConsoleOwnerBindingView
  /** D6: five cold-start layers; an older host that cannot audit reports an empty list. */
  readonly fiveLayerAudit: readonly FiveLayerAuditItem[]
  readonly generatedAt: string
}

export interface ConsoleOverviewInput {
  readonly core: { readonly installed: boolean; readonly profile?: OnboardingProfileRecord; readonly detail?: string }
  readonly superAgent: { readonly paused: boolean; readonly activeTickets: number; readonly detail?: string }
  readonly qq: { readonly installed: boolean; readonly connected?: boolean; readonly detail?: string }
  readonly memory: { readonly installed: boolean; readonly connected?: boolean; readonly drainHealth?: string; readonly detail?: string }
  /** Raw effective binding snapshot (T04 `EffectiveOwnerBinding`); allowlisted by the builder. */
  readonly binding?: unknown
  /** Raw five-layer audit rows; normalized and sanitized by the builder. */
  readonly fiveLayerAudit?: unknown
  readonly now?: () => string
}

const titles = {
  core: { zh: '核心（MyFish Core）', en: 'Core (MyFish Core)' },
  'super-agent': { zh: '超级智能体', en: 'Super-Agent' },
  'qq-bridge': { zh: 'QQ 桥接', en: 'QQ Bridge' },
  'memory-ov': { zh: '记忆（OpenViking）', en: 'Memory (OpenViking)' },
} as const

function component(id: ConsoleComponentId, installed: boolean, state: ConsoleComponentState, detail: string): ConsoleComponentHealth {
  return { id, title: titles[id], installed, state, detail }
}

/** Build the 4-component health summary and the onboarding banner from normalized probes (never raw snapshots). */
export function consoleOverview(input: ConsoleOverviewInput): ConsoleOverviewView {
  const profile = input.core.profile
  const coreState: ConsoleComponentState = input.core.installed ? profile === undefined ? 'degraded' : 'ok' : 'not_installed'
  const qqState: ConsoleComponentState = input.qq.installed ? input.qq.connected === true ? 'ok' : 'degraded' : 'not_installed'
  const memoryState: ConsoleComponentState = !input.memory.installed ? 'not_installed'
    : input.memory.connected === true && input.memory.drainHealth !== 'down' ? 'ok'
      : input.memory.drainHealth === 'down' ? 'down' : 'degraded'
  const missingFields = profile === undefined
    ? [...PROFILE_REQUIRED_FIELDS]
    : PROFILE_REQUIRED_FIELDS.filter(key => (profile.fields[key] ?? '').trim() === '')
  return {
    components: [
      component('core', input.core.installed, coreState,
        input.core.detail ?? (profile === undefined ? 'Profile API unavailable' : `Profile ${profile.status}`)),
      component('super-agent', true, input.superAgent.paused ? 'degraded' : 'ok',
        input.superAgent.detail ?? (input.superAgent.paused ? 'Executor paused' : `${input.superAgent.activeTickets} open ticket(s)`)),
      component('qq-bridge', input.qq.installed, qqState, input.qq.detail ?? (input.qq.connected === true ? 'Connected' : 'Not connected')),
      component('memory-ov', input.memory.installed, memoryState,
        input.memory.detail ?? (input.memory.connected === true ? `Drain ${input.memory.drainHealth ?? 'unknown'}` : 'Not connected')),
    ],
    onboarding: {
      status: profile?.status ?? 'uninitialized',
      visible: profile === undefined || profile.status === 'uninitialized' || profile.status === 'in_progress',
      completed: profile?.status === 'completed',
      profileRevision: profile?.revision ?? '',
      missingFields,
    },
    binding: consoleBindingView(input.binding),
    fiveLayerAudit: fiveLayerAuditView(input.fiveLayerAudit),
    generatedAt: (input.now ?? (() => new Date().toISOString()))(),
  }
}

/* ── cold-start onboarding binding ─────────────────────────────────────────────────────────────────────────── */

export type ConsoleBindingSource = 'static_yaml' | 'runtime_binding' | 'unbound'

export interface ConsoleChannelBindingView {
  readonly channel: 'qq'
  readonly accountId: string
  readonly boundAt: string
  readonly via: 'pairing_code' | 'manual_web'
}

/** D4: the browser-safe precedence view; `ownerIds` and every local bridge secret stay host-side. */
export interface ConsoleOwnerBindingView {
  readonly source: ConsoleBindingSource
  readonly locked: boolean
  readonly managementOwnerId: string
  readonly channels: readonly ConsoleChannelBindingView[]
}

function bindingChannelView(value: unknown): ConsoleChannelBindingView | undefined {
  const row = recordOf(value)
  const accountId = textOf(row.accountId)
  if (accountId === '') return undefined
  return {
    channel: 'qq',
    accountId,
    boundAt: textOf(row.boundAt),
    via: row.via === 'pairing_code' ? 'pairing_code' : 'manual_web',
  }
}

/** Allowlist an effective binding snapshot; never echoes `ownerIds`, YAML text or local bridge secrets. */
export function consoleBindingView(value: unknown): ConsoleOwnerBindingView {
  const root = recordOf(value)
  const source: ConsoleBindingSource = root.source === 'static_yaml' ? 'static_yaml'
    : root.source === 'runtime_binding' ? 'runtime_binding' : 'unbound'
  const channels = Array.isArray(root.channels)
    ? root.channels.map(bindingChannelView).filter((entry): entry is ConsoleChannelBindingView => entry !== undefined)
    : []
  return redactSecrets<ConsoleOwnerBindingView>({
    source,
    locked: source === 'static_yaml' || (source === 'runtime_binding' && boolOf(root.locked)),
    managementOwnerId: textOf(root.managementOwnerId),
    channels,
  })
}

const FIVE_LAYER_NAMES = ['channel_whitelist', 'host_acl', 'source_allowed', 'workspace_ready', 'ov_subject_binding'] as const
const FIVE_LAYER_STATUSES = ['ok', 'missing', 'conflict', 'not_applicable'] as const

/** Normalize the T04 audit rows onto the exact contract and sanitize their free-text detail. */
export function fiveLayerAuditView(value: unknown): readonly FiveLayerAuditItem[] {
  if (!Array.isArray(value)) return []
  const rows: FiveLayerAuditItem[] = []
  for (const entry of value) {
    const row = recordOf(entry)
    const layer = FIVE_LAYER_NAMES.find(candidate => candidate === row.layer)
    const status = FIVE_LAYER_STATUSES.find(candidate => candidate === row.status)
    if (layer === undefined || status === undefined) continue
    rows.push({ layer, status, autoFixable: boolOf(row.autoFixable), detail: textOf(row.detail) })
  }
  return rows
}

const PAIRING_MAX_ATTEMPTS = 5

export interface ConsolePairingActiveView {
  readonly active: true
  readonly code: string
  readonly channel: 'qq'
  readonly createdAt: string
  readonly expiresAt: string
  readonly attemptsRemaining: number
  readonly remainingMs: number
}
export type ConsolePairingView = { readonly active: false } | ConsolePairingActiveView

/** Normalize the T04 `ActivePairingStatus` / `StartPairingResult` into one closed pairing view. */
export function consolePairingView(value: unknown): ConsolePairingView {
  const root = recordOf(value)
  const nested = recordOf(root.pairing)
  const window = recordOf(root.window)
  const candidate = Object.keys(nested).length > 0 ? nested : root.active === true ? root : Object.keys(window).length > 0 ? window : root
  const code = textOf(candidate.code) || textOf(root.code)
  if (code === '') return { active: false }
  const attempts = numOf(window.attempts, -1)
  const attemptsRemaining = typeof candidate.attemptsRemaining === 'number'
    ? Math.max(0, numOf(candidate.attemptsRemaining))
    : attempts >= 0 ? Math.max(0, PAIRING_MAX_ATTEMPTS - attempts) : 0
  const expiresAt = textOf(candidate.expiresAt)
  const expiresAtMs = expiresAt === '' ? Number.NaN : Date.parse(expiresAt)
  const remainingMs = typeof candidate.remainingMs === 'number'
    ? Math.max(0, numOf(candidate.remainingMs))
    : Number.isFinite(expiresAtMs) ? Math.max(0, expiresAtMs - Date.now()) : 0
  const view: ConsolePairingActiveView = {
    active: true,
    code,
    channel: 'qq',
    createdAt: textOf(candidate.createdAt),
    expiresAt,
    attemptsRemaining,
    remainingMs,
  }
  return redactSecrets<ConsolePairingActiveView>(view)
}

export type ConsolePairingStartView =
  | {
    readonly ok: true
    readonly pairing: ConsolePairingActiveView
    /** Top-level aliases keep the response usable without destructuring the nested pairing view. */
    readonly code: string
    readonly expiresAt: string
    readonly attemptsRemaining: number
    readonly remainingMs: number
  }
  | { readonly ok: false; readonly code: string }

/** Start-pairing response: a refused window is a closed machine code, never a provider error string. */
export function consolePairingStartView(value: unknown): ConsolePairingStartView {
  const root = recordOf(value)
  if (root.ok === false) return { ok: false, code: textOf(root.code, 'PAIRING_START_FAILED') }
  const pairing = consolePairingView(value)
  if (pairing.active) {
    return {
      ok: true,
      pairing,
      code: pairing.code,
      expiresAt: pairing.expiresAt,
      attemptsRemaining: pairing.attemptsRemaining,
      remainingMs: pairing.remainingMs,
    }
  }
  return { ok: false, code: textOf(root.code, 'PAIRING_START_FAILED') }
}

export type ConsoleManualBindView =
  | { readonly ok: true; readonly binding: ConsoleOwnerBindingView }
  | { readonly ok: false; readonly code: string }

/** Manual owner bind response; the record is re-projected so a raw KV row cannot leak extra fields. */
export function consoleManualBindView(value: unknown): ConsoleManualBindView {
  const root = recordOf(value)
  if (root.ok === false) return { ok: false, code: textOf(root.code, 'MANUAL_BIND_FAILED') }
  const record = root.binding !== undefined ? root.binding : root.record !== undefined ? root.record : value
  const recordRoot = recordOf(record)
  const binding = consoleBindingView({
    ...recordRoot,
    source: recordRoot.source === 'static_yaml' ? 'static_yaml' : 'runtime_binding',
    locked: false,
  })
  if (binding.managementOwnerId === '' && binding.channels.length === 0) {
    return { ok: false, code: textOf(root.code, 'MANUAL_BIND_FAILED') }
  }
  return { ok: true, binding }
}

export type ConsoleUnbindView =
  | { readonly ok: true; readonly binding: ConsoleOwnerBindingView }
  | { readonly ok: false; readonly code: string }

/** Unbind response; a successful unbind always reports the unbound view. */
export function consoleUnbindView(value: unknown): ConsoleUnbindView {
  const root = recordOf(value)
  if (root.ok === false) return { ok: false, code: textOf(root.code, 'UNBIND_FAILED') }
  const candidate = root.binding ?? root.bindingView
  if (value === true || root.ok === true || candidate !== undefined || root.source !== undefined) {
    return { ok: true, binding: consoleBindingView(candidate ?? (root.source === undefined ? { source: 'unbound' } : root)) }
  }
  return { ok: false, code: textOf(root.code, 'UNBIND_FAILED') }
}

export interface ConsoleOnboardingAlignView {
  readonly ok: boolean
  readonly audit: readonly FiveLayerAuditItem[]
  readonly applied: readonly string[]
  readonly skipped: readonly string[]
  readonly code?: string
}

function layerNames(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string').map(entry => textOf(entry))
    : []
}

/** One-click alignment response for an old instance; static-YAML layers stay in `skipped`. */
export function consoleOnboardingAlignView(value: unknown): ConsoleOnboardingAlignView {
  const root = recordOf(value)
  const audit = fiveLayerAuditView(root.audit)
  const applied = layerNames(root.applied)
  const skipped = layerNames(root.skipped)
  if (root.ok === false) return { ok: false, audit, applied, skipped, code: textOf(root.code, 'ALIGN_FAILED') }
  return { ok: true, audit, applied, skipped }
}

export interface ConsoleOnboardingWorkspaceView {
  readonly projectsRoot: string
  /** The default `general` workspace path (`<projectsRoot>/general`). */
  readonly general: string
  /** Alias kept for callers that name the workspace instead of the path. */
  readonly generalWorkspace: string
  readonly defaultTier: string
  readonly webResearchEnabled: boolean
  readonly searchBackendAvailable: boolean
  readonly channelConfigured: boolean
}

export interface ConsoleOnboardingBootstrapView {
  readonly binding: ConsoleOwnerBindingView
  readonly fiveLayerAudit: readonly FiveLayerAuditItem[]
  readonly pairing: ConsolePairingView
  readonly workspace: ConsoleOnboardingWorkspaceView
  readonly generatedAt: string
}

/**
 * D2 step-1/2 bootstrap. The snapshot may be the T04/T05 domain shapes; every field is re-projected onto a
 * closed allowlist, so a runtime that also carries bridge secrets cannot leak them here. `projectsRoot` and the
 * default `general` workspace are the explicit step-2 display values required by the wizard; no other host
 * directory is echoed.
 */
export function consoleOnboardingBootstrapView(snapshot: unknown): ConsoleOnboardingBootstrapView {
  const root = recordOf(snapshot)
  const nestedWorkspace = recordOf(root.workspace)
  const workspace = Object.keys(nestedWorkspace).length > 0 ? nestedWorkspace : root
  const general = textOf(workspace.generalWorkspace ?? workspace.generalPath ?? workspace.general)
  return redactSecrets<ConsoleOnboardingBootstrapView>({
    binding: consoleBindingView(root.binding),
    fiveLayerAudit: fiveLayerAuditView(root.fiveLayerAudit ?? root.audit),
    pairing: consolePairingView(root.pairing ?? root.pairingWindow),
    workspace: {
      projectsRoot: textOf(workspace.projectsRoot),
      general,
      generalWorkspace: general,
      defaultTier: textOf(workspace.defaultTier),
      webResearchEnabled: boolOf(workspace.webResearchEnabled),
      searchBackendAvailable: boolOf(workspace.searchBackendAvailable),
      channelConfigured: boolOf(workspace.channelConfigured),
    },
    generatedAt: textOf(root.generatedAt) || new Date().toISOString(),
  })
}

/* ── workspace ledger ─────────────────────────────────────────────────────────────────────────────────────── */

export type ConsoleWorkspaceKind = 'default_general' | 'managed' | 'external'
export type ConsoleWorkspaceStatus = 'active' | 'paused' | 'done' | 'archived' | 'trashed'

export interface ConsoleWorkspaceItemView {
  readonly slug: string
  readonly kind: ConsoleWorkspaceKind
  readonly title: string
  readonly goal: string
  readonly stage: string
  readonly summary: string
  readonly nextStep: string
  readonly status: ConsoleWorkspaceStatus
  readonly recentTicketIds: readonly string[]
  readonly updatedAt: string
  /** Relative entry name below `<projectsRoot>/.trash`, never an absolute path. */
  readonly trashPath?: string
}

export interface ConsoleWorkspaceTrashItemView {
  readonly entryId: string
  readonly slug: string
  readonly title: string
  readonly updatedAt: string
}

export interface ConsoleWorkspacesView {
  readonly active: readonly ConsoleWorkspaceItemView[]
  readonly archived: readonly ConsoleWorkspaceItemView[]
  readonly trash: readonly ConsoleWorkspaceTrashItemView[]
  readonly generatedAt: string
}

const WORKSPACE_KINDS = ['default_general', 'managed', 'external'] as const
const WORKSPACE_STATUSES = ['active', 'paused', 'done', 'archived', 'trashed'] as const
const TRASH_ENTRY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u

function workspaceItem(value: unknown): ConsoleWorkspaceItemView | undefined {
  const row = recordOf(value)
  const slug = textOf(row.slug)
  if (slug === '') return undefined
  const kind = WORKSPACE_KINDS.find(candidate => candidate === row.kind) ?? (slug === 'general' ? 'default_general' : 'managed')
  const status = WORKSPACE_STATUSES.find(candidate => candidate === row.status) ?? 'active'
  const trashPath = textOf(row.trashPath)
  return {
    slug,
    kind,
    title: textOf(row.title) || slug,
    goal: textOf(row.goal),
    stage: textOf(row.stage),
    summary: textOf(row.summary),
    nextStep: textOf(row.nextStep) || textOf(row.next_step),
    status,
    recentTicketIds: Array.isArray(row.recentTicketIds)
      ? row.recentTicketIds.filter((entry): entry is string => typeof entry === 'string').map(entry => textOf(entry)).slice(-5)
      : [],
    updatedAt: textOf(row.updatedAt),
    ...(status === 'trashed' && TRASH_ENTRY_ID_RE.test(trashPath) ? { trashPath } : {}),
  }
}

function workspaceTrashItem(value: unknown): ConsoleWorkspaceTrashItemView | undefined {
  if (typeof value === 'string') {
    return TRASH_ENTRY_ID_RE.test(value) ? { entryId: value, slug: '', title: value, updatedAt: '' } : undefined
  }
  const row = recordOf(value)
  const entryId = textOf(row.entryId) || textOf(row.trashPath)
  if (!TRASH_ENTRY_ID_RE.test(entryId)) return undefined
  return { entryId, slug: textOf(row.slug), title: textOf(row.title) || textOf(row.slug) || entryId, updatedAt: textOf(row.updatedAt) }
}

function compareWorkspaceItems(left: ConsoleWorkspaceItemView, right: ConsoleWorkspaceItemView): number {
  return right.updatedAt.localeCompare(left.updatedAt) || left.slug.localeCompare(right.slug)
}

/** D10 console ledger view: active / archived / `.trash` groups with no absolute directory or secret fields. */
export function consoleWorkspacesView(snapshot: unknown): ConsoleWorkspacesView {
  const root = recordOf(snapshot)
  const listed = Array.isArray(snapshot) ? snapshot
    : Array.isArray(root.workspaces) ? root.workspaces
      : Array.isArray(root.records) ? root.records
        : Array.isArray(root.active) ? root.active
          : []
  const archivedExtra = Array.isArray(root.archived) ? root.archived : []
  const items = [...listed, ...archivedExtra].map(workspaceItem)
    .filter((item): item is ConsoleWorkspaceItemView => item !== undefined)
  const trash = new Map<string, ConsoleWorkspaceTrashItemView>()
  for (const item of items) {
    if (item.status !== 'trashed' || item.trashPath === undefined) continue
    trash.set(item.trashPath, { entryId: item.trashPath, slug: item.slug, title: item.title, updatedAt: item.updatedAt })
  }
  for (const entry of Array.isArray(root.trash) ? root.trash : []) {
    const item = workspaceTrashItem(entry)
    if (item !== undefined) trash.set(item.entryId, item)
  }
  return redactSecrets<ConsoleWorkspacesView>({
    active: items.filter(item => item.status !== 'archived' && item.status !== 'trashed').sort(compareWorkspaceItems),
    archived: items.filter(item => item.status === 'archived').sort(compareWorkspaceItems),
    trash: [...trash.values()].sort((left, right) =>
      right.updatedAt.localeCompare(left.updatedAt) || left.entryId.localeCompare(right.entryId)),
    generatedAt: textOf(root.generatedAt) || new Date().toISOString(),
  })
}

export type ConsoleWorkspaceMutationView =
  | { readonly ok: true; readonly workspace: ConsoleWorkspaceItemView | null }
  | { readonly ok: false; readonly code: string }

/** Archive/restore response; a host boolean is accepted but never invented into a fake record. */
export function consoleWorkspaceMutationView(value: unknown): ConsoleWorkspaceMutationView {
  if (value === true) return { ok: true, workspace: null }
  const root = recordOf(value)
  if (root.ok === false) return { ok: false, code: textOf(root.code, 'WORKSPACE_MUTATION_FAILED') }
  const workspace = workspaceItem(root.workspace ?? root.record ?? value)
  if (workspace !== undefined) return { ok: true, workspace }
  return { ok: false, code: textOf(root.code, 'WORKSPACE_MUTATION_FAILED') }
}

export type ConsoleTrashPurgeView =
  | { readonly ok: true; readonly entryId: string }
  | { readonly ok: false; readonly code: string }

/** Second-confirmation `.trash` purge response; only a relative trash entry id is ever echoed. */
export function consoleTrashPurgeView(value: unknown, entryId: string): ConsoleTrashPurgeView {
  if (value === true) return { ok: true, entryId }
  const root = recordOf(value)
  if (root.ok === false) return { ok: false, code: textOf(root.code, 'TRASH_PURGE_FAILED') }
  if (root.ok === true) return { ok: true, entryId: textOf(root.entryId) || entryId }
  return { ok: false, code: textOf(root.code, 'TRASH_PURGE_FAILED') }
}

/* ── redaction ─────────────────────────────────────────────────────────────────────────────────────────────── */

const SECRET_KEY_WORDS = ['apikey', 'accesstoken', 'routerauthtoken', 'hostcapability', 'transporttoken', 'napcattoken',
  'webuitoken', 'secret', 'password', 'passwd', 'authorization', 'cookie', 'credential'] as const
const SECRET_ASSIGNMENT = /((?:api[_-]?key|access[_-]?token|router[_-]?auth[_-]?token|host[_-]?capability|napcat[_-]?token|webui[_-]?token|token|secret|password|passwd)\s*[:=]\s*)([^\s,;]+)/giu

/** Whether one object key names a credential. CamelCase and snake_case both normalize to the same word. */
export function isSecretKey(key: string): boolean {
  const normalized = key.replace(/[^a-z0-9]/giu, '').toLowerCase()
  return normalized === 'token' || normalized.endsWith('token') || SECRET_KEY_WORDS.some(word => normalized === word || normalized.endsWith(word))
}

function sanitizeString(value: string): string {
  let text = value
  // Endpoint URLs may carry basic-auth userinfo or credential query parameters; keep only the routing part.
  if (/^https?:\/\//iu.test(text)) {
    try {
      const url = new URL(text)
      url.username = ''
      url.password = ''
      for (const key of [...url.searchParams.keys()]) if (isSecretKey(key)) url.searchParams.delete(key)
      text = url.toString()
    } catch { /* not a URL after all: fall through to the assignment pass */ }
  }
  return text.replace(SECRET_ASSIGNMENT, '$1<redacted>')
}

function redactValue(value: unknown): unknown {
  if (typeof value === 'string') return sanitizeString(value)
  if (Array.isArray(value)) return value.map(item => redactValue(item))
  if (typeof value !== 'object' || value === null) return value
  const record = value as Record<string, unknown>
  // Panel rows are `{ key: '<config key>', value: ... }`: a secret key must mask the row's value even though the
  // outer property is literally called `value`.
  const rowKey = typeof record.key === 'string' ? record.key : undefined
  // A panel row for a secret config key is dropped wholesale: keeping even the key name would let a future UI
  // rehydrate it, and the visible row is meaningless without its value.
  if (rowKey !== undefined && isSecretKey(rowKey)) return { key: '<redacted>', value: '<redacted>' }
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(record)) {
    if (isSecretKey(key)) continue
    out[key] = redactValue(item)
  }
  return out
}

/** Deep-copy a value while dropping credential-named fields and masking credential assignments inside strings. */
export function redactSecrets<T>(value: T): T {
  return redactValue(value) as T
}

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
function textOf(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? sanitizeString(value) : fallback
}
function numOf(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}
function boolOf(value: unknown): boolean {
  return value === true
}

/* ── QQ bridge ────────────────────────────────────────────────────────────────────────────────────────────── */

/** The host-only port shape T03 exposes on `ctx.qqBridge`; T06 binds it to the runtime. */
export interface QqControlPort {
  panelSnapshot(): Promise<unknown>
  applyPanelPatch(entries: readonly { readonly key: string; readonly value: unknown }[]): Promise<unknown>
  napcatStatus(): Promise<unknown>
  napcatQr(): Promise<unknown>
  napcatRelogin(): Promise<unknown>
}

export interface ConsoleQqConnectionView {
  readonly connected: boolean
  readonly botOnline: boolean
  readonly lastInboundAt: number | null
  readonly lastInboundAgoSeconds: number | null
  readonly uptimeSeconds: number
  readonly topReason: { readonly reason: string; readonly count: number } | null
}
export interface ConsoleQqNapcatView {
  readonly available: boolean
  readonly running: boolean
  readonly port: number | null
  readonly qr: { readonly fresh: boolean; readonly ageSeconds: number; readonly url: string }
}
export interface ConsoleQqInstalledView {
  readonly installed: true
  readonly ok: boolean
  readonly version: number
  readonly pluginVersion: string
  readonly connection: ConsoleQqConnectionView
  readonly account: { readonly botQq: number; readonly online: boolean }
  readonly napcat: ConsoleQqNapcatView
  readonly access: Readonly<Record<string, unknown>>
  readonly switches: Readonly<Record<string, unknown>>
  readonly groups: readonly unknown[]
  readonly patch: { readonly exists: boolean; readonly reason: string }
  readonly reason?: string
}
export type ConsoleQqView = ConsoleQqInstalledView | { readonly installed: false }

/** Build the QQ console view from T03's redacted panel snapshot; unknown/probing failure becomes a degraded view. */
export function consoleQqPage(snapshot: unknown): ConsoleQqView {
  const root = recordOf(snapshot)
  const connection = recordOf(root.connection)
  const account = recordOf(root.account)
  const napcat = recordOf(root.napcat)
  const qr = recordOf(napcat.qr)
  const patch = recordOf(root.patch)
  return {
    installed: true,
    ok: boolOf(root.ok),
    version: numOf(root.version, 1),
    pluginVersion: textOf(root.pluginVersion),
    connection: {
      connected: boolOf(connection.connected),
      botOnline: boolOf(connection.botOnline),
      lastInboundAt: typeof connection.lastInboundAt === 'number' && connection.lastInboundAt > 0 ? connection.lastInboundAt : null,
      lastInboundAgoSeconds: typeof connection.lastInboundAgoSeconds === 'number' ? connection.lastInboundAgoSeconds : null,
      uptimeSeconds: numOf(connection.uptimeSeconds),
      topReason: (() => {
        // The real bridge runtime snapshot carries `{reason,count}|null`; older string snapshots stay readable.
        if (typeof connection.topReason === 'string') {
          return connection.topReason === '' ? null : { reason: textOf(connection.topReason), count: 0 }
        }
        const top = recordOf(connection.topReason)
        return typeof top.reason === 'string' ? { reason: textOf(top.reason), count: numOf(top.count) } : null
      })(),
    },
    account: { botQq: numOf(account.botQq), online: boolOf(account.online) },
    napcat: {
      available: boolOf(napcat.available),
      running: boolOf(napcat.running),
      port: typeof napcat.port === 'number' ? napcat.port : null,
      qr: { fresh: boolOf(qr.fresh), ageSeconds: numOf(qr.ageSeconds, -1), url: textOf(qr.url) },
    },
    access: redactSecrets(recordOf(root.access)) as Record<string, unknown>,
    switches: redactSecrets(recordOf(root.switches)) as Record<string, unknown>,
    groups: Array.isArray(root.groups) ? redactSecrets(root.groups) as unknown[] : [],
    patch: { exists: boolOf(patch.exists), reason: textOf(patch.reason) },
    ...(typeof root.reason === 'string' ? { reason: textOf(root.reason) } : {}),
  }
}

export interface ConsoleQqSettingsView {
  readonly installed: true
  readonly ok: boolean
  readonly changed: boolean
  readonly count: number
  readonly keys: readonly string[]
  readonly reason?: string
}
/** Normalize T03 `applyPanelPatch()`'s result; never echo raw config values back. */
export function consoleQqSettings(result: unknown): ConsoleQqSettingsView {
  const root = recordOf(result)
  return {
    installed: true,
    ok: boolOf(root.ok),
    changed: boolOf(root.changed),
    count: numOf(root.count),
    keys: Array.isArray(root.keys) ? root.keys.filter((key): key is string => typeof key === 'string').map(key => textOf(key)) : [],
    ...(typeof root.reason === 'string' ? { reason: textOf(root.reason) } : {}),
  }
}

export interface ConsoleNapcatStatusView {
  readonly installed: true
  readonly ok: boolean
  readonly running: boolean
  readonly port: number | null
  readonly reason?: string
}
export function consoleNapcatStatus(result: unknown): ConsoleNapcatStatusView {
  const root = recordOf(result)
  return { installed: true, ok: boolOf(root.ok), running: boolOf(root.running),
    port: typeof root.port === 'number' ? root.port : null, ...(typeof root.reason === 'string' ? { reason: textOf(root.reason) } : {}) }
}

export interface ConsoleNapcatQrView {
  readonly installed: true
  readonly ok: boolean
  readonly fresh: boolean
  readonly ageSeconds: number
  readonly dataUrl: string
  readonly reason?: string
}
export function consoleNapcatQr(result: unknown): ConsoleNapcatQrView {
  const root = recordOf(result)
  return { installed: true, ok: boolOf(root.ok), fresh: boolOf(root.fresh), ageSeconds: numOf(root.ageSeconds, -1),
    dataUrl: textOf(root.dataUrl), ...(typeof root.reason === 'string' ? { reason: textOf(root.reason) } : {}) }
}

export interface ConsoleNapcatReloginView {
  readonly installed: true
  readonly ok: boolean
  readonly action: string
  readonly started: boolean
  readonly elevated: boolean
  readonly shimRan: boolean
  readonly pid: number
  readonly reason?: string
}
/** Allowlist the relogin result so NapCat log paths/launch commands never travel with it. */
export function consoleNapcatRelogin(result: unknown): ConsoleNapcatReloginView {
  const root = recordOf(result)
  return { installed: true, ok: boolOf(root.ok), action: textOf(root.action), started: boolOf(root.started),
    elevated: boolOf(root.elevated), shimRan: boolOf(root.shimRan), pid: numOf(root.pid),
    ...(typeof root.reason === 'string' ? { reason: textOf(root.reason) } : {}) }
}

/* ── QQ private file capability (D9 / #48) ─────────────────────────────────────────────────────────────── */

export interface ConsoleQqFileCapabilityView {
  readonly enabled: boolean
  readonly verifiedModes: readonly string[]
  readonly maxInlineBytes?: number
  readonly maxFileBytes?: number
  readonly verifiedAt?: string
  readonly warning?: string
}
/** Normalize the redacted QQ private file capability status; never echoes a secret or absolute path. */
export function consoleQqFileCapability(value: unknown): ConsoleQqFileCapabilityView {
  const root = recordOf(value)
  return {
    enabled: boolOf(root.enabled),
    verifiedModes: Array.isArray(root.verifiedModes) ? root.verifiedModes.filter((mode): mode is string => typeof mode === 'string') : [],
    ...(typeof root.maxInlineBytes === 'number' ? { maxInlineBytes: root.maxInlineBytes } : {}),
    ...(typeof root.maxFileBytes === 'number' ? { maxFileBytes: root.maxFileBytes } : {}),
    ...(typeof root.verifiedAt === 'string' ? { verifiedAt: root.verifiedAt } : {}),
    ...(typeof root.warning === 'string' ? { warning: textOf(root.warning) } : {}),
  }
}

export interface ConsoleQqFileCapabilityProbeView {
  readonly ok: boolean
  readonly enabled: boolean
  readonly connected: boolean
  readonly routerOnly: boolean
  readonly modes: readonly string[]
  readonly maxInlineBytes?: number
  readonly maxFileBytes?: number
  readonly implementation?: string
  readonly code?: string
}
/** Normalize the controlled QQ file-capability probe result; never echoes a secret, endpoint or path. */
export function consoleQqFileCapabilityProbe(value: unknown): ConsoleQqFileCapabilityProbeView {
  const root = recordOf(value)
  return {
    ok: boolOf(root.ok), enabled: boolOf(root.enabled), connected: boolOf(root.connected), routerOnly: boolOf(root.routerOnly),
    modes: Array.isArray(root.modes) ? root.modes.filter((mode): mode is string => typeof mode === 'string') : [],
    ...(typeof root.maxInlineBytes === 'number' ? { maxInlineBytes: root.maxInlineBytes } : {}),
    ...(typeof root.maxFileBytes === 'number' ? { maxFileBytes: root.maxFileBytes } : {}),
    ...(typeof root.implementation === 'string' ? { implementation: textOf(root.implementation) } : {}),
    ...(typeof root.code === 'string' ? { code: textOf(root.code) } : {}),
  }
}

/* ── Memory / OpenViking ──────────────────────────────────────────────────────────────────────────────────── */

/** The host-only port shape T02 exposes on the OpenViking runtime; T06 binds it to the runtime. */
export interface MemoryControlPort {
  getControlSnapshot(): Promise<unknown>
  checkHealthNow(): Promise<unknown>
  triggerDrainNow(): Promise<unknown>
}

export interface ConsoleMemoryInstalledView {
  readonly installed: true
  readonly connected: boolean
  readonly drainHealth: 'ok' | 'down' | 'unknown'
  readonly mode: string
  readonly strictEnabled: boolean
  readonly endpoint: string
  readonly activeSessions: { readonly total: number; readonly ready: number; readonly pendingWrites: number; readonly disabled: number }
  readonly pendingQueueCount: number
  readonly heldCount: number
  readonly lastCommitAt: string | null
  readonly effectiveConfig: Readonly<Record<string, unknown>>
  /** One redacted provenance row per effective knob (`source` + lower-priority overrides), never a credential value. */
  readonly configSources: readonly { readonly knob: string; readonly source: string; readonly overridden: readonly string[]; readonly conflict: boolean }[]
  readonly overrideConflicts: readonly unknown[]
}
export type ConsoleMemoryView = ConsoleMemoryInstalledView | { readonly installed: false }

/** Build the memory console view from T02's diagnostics snapshot; `effectiveConfig` keeps its per-knob source labels. */
export function consoleMemoryPage(snapshot: unknown): ConsoleMemoryView {
  const root = recordOf(snapshot)
  const sessions = recordOf(root.activeSessions)
  const drain = root.drainHealth
  const effectiveConfig = redactSecrets(recordOf(root.effectiveConfig)) as Record<string, unknown>
  const configSources = Object.entries(effectiveConfig).map(([knob, value]) => {
    const entry = recordOf(value)
    return { knob, source: textOf(entry.source, 'unknown'),
      overridden: Array.isArray(entry.overridden) ? entry.overridden.filter((item): item is string => typeof item === 'string') : [],
      conflict: boolOf(entry.conflict) }
  })
  return {
    installed: true,
    connected: boolOf(root.connected),
    drainHealth: drain === 'ok' || drain === 'down' ? drain : 'unknown',
    mode: textOf(root.mode, 'unknown'),
    strictEnabled: boolOf(root.strictEnabled),
    endpoint: textOf(root.endpoint),
    activeSessions: { total: numOf(sessions.total), ready: numOf(sessions.ready), pendingWrites: numOf(sessions.pendingWrites),
      disabled: numOf(sessions.disabled) },
    pendingQueueCount: numOf(root.pendingQueueCount),
    heldCount: numOf(root.heldCount),
    lastCommitAt: typeof root.lastCommitAt === 'string' ? textOf(root.lastCommitAt) : null,
    effectiveConfig,
    configSources,
    overrideConflicts: Array.isArray(root.overrideConflicts) ? redactSecrets(root.overrideConflicts) as unknown[] : [],
  }
}

export interface ConsoleMemoryHealthView {
  readonly installed: true
  readonly ok: boolean
  readonly status: number
  readonly checkedAt: string
  readonly reason?: string
}
export function consoleMemoryHealth(result: unknown): ConsoleMemoryHealthView {
  const root = recordOf(result)
  return { installed: true, ok: boolOf(root.ok), status: numOf(root.status), checkedAt: textOf(root.checkedAt),
    ...(typeof root.reason === 'string' ? { reason: textOf(root.reason) } : {}) }
}

export interface ConsoleMemoryDrainView {
  readonly installed: true
  readonly ok: boolean
  readonly health: string
  readonly replayed: number
  readonly failed: number
  readonly skipped: number
  readonly held: number
  readonly pendingQueueCount: number
  readonly heldCount: number
  readonly drainedAt: string
  readonly reason?: string
}
export function consoleMemoryDrain(result: unknown): ConsoleMemoryDrainView {
  const root = recordOf(result)
  return { installed: true, ok: boolOf(root.ok), health: textOf(root.health, 'unknown'), replayed: numOf(root.replayed),
    failed: numOf(root.failed), skipped: numOf(root.skipped), held: numOf(root.held), pendingQueueCount: numOf(root.pendingQueueCount),
    heldCount: numOf(root.heldCount), drainedAt: textOf(root.drainedAt),
    ...(typeof root.reason === 'string' ? { reason: textOf(root.reason) } : {}) }
}

/* ── T06 #88: chat sticker library ───────────────────────────────────────────────────────────────────────── */

/** One browser-safe sticker row: id, sanitized leaf filename and metadata only — never a directory or absolute path. */
export interface ConsoleStickerItemView {
  readonly id: string
  readonly filename: string
  readonly mime: string
  readonly bytes: number
  readonly sha256: string
  readonly tags: readonly string[]
  readonly source: string
  readonly createdAt: string
  readonly lastSentAt: string | null
}

export interface ConsoleStickerTagView {
  readonly tag: string
  readonly count: number
  readonly preset: boolean
  readonly fallback: boolean
}

export interface ConsoleStickerCapacityView {
  readonly count: number
  readonly maxCount: number
  readonly totalBytes: number
  readonly maxTotalBytes: number
  readonly maxImageBytes: number
}

export interface ConsoleStickersInstalledView {
  readonly installed: true
  readonly stickers: readonly ConsoleStickerItemView[]
  readonly tags: readonly ConsoleStickerTagView[]
  readonly presetTags: readonly string[]
  readonly fallbackTag: string
  readonly capacity: ConsoleStickerCapacityView
  readonly generatedAt: string
}
export type ConsoleStickersView = ConsoleStickersInstalledView | { readonly installed: false }

export interface ConsoleStickerUploadViewAdded {
  readonly ok: true
  readonly status: 'added' | 'duplicate'
  readonly sticker: ConsoleStickerItemView
  readonly tagsApplied: readonly string[]
  readonly fallbackUsed: boolean
}
export type ConsoleStickerUploadView = ConsoleStickerUploadViewAdded | { readonly ok: false; readonly reason: string }
export interface ConsoleStickerMutationView {
  readonly ok: true
  readonly sticker: ConsoleStickerItemView
}
export interface ConsoleStickerDeleteView {
  readonly ok: true
  readonly id: string
}
export interface ConsoleStickerPreviewView {
  readonly id: string
  readonly mime: string
  readonly bytes: number
  readonly dataUrl: string
}

/** Allowlist one stored record; unknown or unexpected fields (paths, raw buffers) can never leak through. */
export function consoleStickerItemView(record: StickerRecord): ConsoleStickerItemView {
  return redactSecrets<ConsoleStickerItemView>({
    id: textOf(record.id),
    // Defense in depth: even a legacy/corrupt index row may only contribute a leaf name, never a directory.
    filename: (textOf(record.filename).replace(/\\/gu, '/').split('/').pop() ?? ''),
    mime: textOf(record.mime),
    bytes: numOf(record.bytes),
    sha256: textOf(record.sha256),
    tags: Array.isArray(record.tags) ? record.tags.filter((tag): tag is string => typeof tag === 'string').map(tag => textOf(tag)) : [],
    source: textOf(record.source),
    createdAt: textOf(record.createdAt),
    lastSentAt: record.lastSentAt === null ? null : textOf(record.lastSentAt),
  })
}

export function consoleStickerTagView(summary: StickerTagSummary): ConsoleStickerTagView {
  return { tag: textOf(summary.tag), count: numOf(summary.count), preset: summary.preset === true, fallback: summary.fallback === true }
}

/**
 * Build the sticker console view: optional tag filter over the full record list, tag counts, preset/fallback labels and
 * capacity statistics (the capacity always describes the whole library, not only the filtered page).
 */
export function consoleStickersView(input: {
  stickers: readonly StickerRecord[]
  tags: readonly StickerTagSummary[]
  tag?: string
  now?: () => string
}): ConsoleStickersInstalledView {
  const all = input.stickers.map(consoleStickerItemView)
  const tag = input.tag?.trim()
  const stickers = tag === undefined || tag === '' ? all : all.filter(item => item.tags.includes(tag))
  const totalBytes = all.reduce((sum, item) => sum + item.bytes, 0)
  return {
    installed: true,
    stickers,
    tags: input.tags.map(consoleStickerTagView),
    presetTags: [...STICKER_PRESET_TAGS],
    fallbackTag: STICKER_FALLBACK_TAG,
    capacity: {
      count: all.length,
      maxCount: STICKER_MAX_COUNT,
      totalBytes,
      maxTotalBytes: STICKER_MAX_TOTAL_BYTES,
      maxImageBytes: STICKER_MAX_IMAGE_BYTES,
    },
    generatedAt: (input.now ?? (() => new Date().toISOString()))(),
  }
}

export function consoleStickerUploadView(result: StickerIngestResult): ConsoleStickerUploadView {
  if (!result.ok) return { ok: false, reason: textOf(result.reason) }
  return {
    ok: true,
    status: result.status === 'duplicate' ? 'duplicate' : 'added',
    sticker: consoleStickerItemView(result.record),
    tagsApplied: Array.isArray(result.tagsApplied) ? result.tagsApplied.filter((tag): tag is string => typeof tag === 'string').map(tag => textOf(tag)) : [],
    fallbackUsed: result.fallbackUsed === true,
  }
}

/** Safe preview: a data URL JSON body with a whitelisted image MIME type; no path or raw filesystem handle is exposed. */
export function consoleStickerPreviewView(image: StickerImage): ConsoleStickerPreviewView {
  // Only the four whitelisted image MIME types may become a data URL; anything else degrades to opaque bytes.
  const mime = (STICKER_MIME_TYPES as readonly string[]).includes(image.record.mime) ? image.record.mime : 'application/octet-stream'
  return {
    id: textOf(image.record.id),
    mime,
    bytes: numOf(image.record.bytes, image.data.byteLength),
    dataUrl: `data:${mime};base64,${image.data.toString('base64')}`,
  }
}
