/**
 * T05: bounded DTOs for the unified MyFish console. Every builder copies only an explicit allowlist out of an
 * optional component snapshot. The redaction pass is defense in depth: even if an upstream snapshot regresses and
 * starts carrying credentials, no `apiKey` / `accessToken` / `routerAuthToken` / `hostCapability` / NapCat token
 * field or value can reach the browser.
 */
import type { OnboardingProfileRecord, OnboardingStatus } from 'dsh-my-fish'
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
  readonly generatedAt: string
}

export interface ConsoleOverviewInput {
  readonly core: { readonly installed: boolean; readonly profile?: OnboardingProfileRecord; readonly detail?: string }
  readonly superAgent: { readonly paused: boolean; readonly activeTickets: number; readonly detail?: string }
  readonly qq: { readonly installed: boolean; readonly connected?: boolean; readonly detail?: string }
  readonly memory: { readonly installed: boolean; readonly connected?: boolean; readonly drainHealth?: string; readonly detail?: string }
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
    generatedAt: (input.now ?? (() => new Date().toISOString()))(),
  }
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
