/** Typed panel routes for the unified seven-tab console, legacy route migration, and sessionStorage location history. */
import { THREAD_FILTERS, TICKET_FILTERS, type ThreadFilter, type TicketFilter } from '../app/api.ts'
import type { SetupPlace } from '../setup.ts'
import { DECISION_FILTERS, type DecisionFilter } from './api.ts'
import type { T } from './text.ts'

/** The seven first-level tabs of the MyFish console. */
export const TABS = ['overview', 'profile', 'qq', 'memory', 'stickers', 'orchestration', 'settings'] as const
export type Tab = typeof TABS[number]
/** Secondary tabs hosted inside the orchestration tab. */
export const ORCHESTRATION_TABS = ['source', 'trigger', 'eval', 'execution', 'workspaces'] as const
export type OrchestrationTab = typeof ORCHESTRATION_TABS[number]
export const SETTINGS_GROUPS = ['source', 'models', 'eval', 'execution', 'prompts', 'deployment'] as const
export type SettingsGroup = typeof SETTINGS_GROUPS[number]

export interface OrchestrationQuery {
  tab: OrchestrationTab
  filter?: ThreadFilter | DecisionFilter | TicketFilter
  window?: '24h'
  trigger?: string
}

export type SimplePage = 'overview' | 'profile' | 'qq' | 'memory' | 'stickers'
export type SimpleRoute =
  | { page: 'overview'; id?: undefined; query?: undefined }
  | { page: 'profile'; id?: undefined; query?: undefined }
  | { page: 'qq'; id?: undefined; query?: undefined }
  | { page: 'memory'; id?: undefined; query?: undefined }
  | { page: 'stickers'; id?: undefined; query?: undefined }
export type SettingsRoute = { page: 'settings'; id?: undefined; query: { group: SettingsGroup; source?: string; version?: string } }
export type OrchestrationRoute = { page: 'orchestration'; id?: string; query: OrchestrationQuery }
/** Canonical routes persisted by this release. */
export type CanonicalRoute = SimpleRoute | OrchestrationRoute | SettingsRoute
/**
 * Routes written by older releases. They stay accepted so existing child views keep compiling and navigating;
 * `parseRoute` and `navigate` migrate them to the canonical seven-tab shape before they reach the page shell.
 */
export type LegacyRoute =
  | { page: 'source'; id?: undefined; query?: undefined }
  | { page: 'trigger'; id?: undefined; query?: { filter?: ThreadFilter } }
  | { page: 'trigger'; id: string; query?: { trigger?: string } }
  | { page: 'eval'; id?: undefined; query?: { filter?: DecisionFilter; window?: '24h' } }
  | { page: 'execution'; id?: undefined; query?: { filter?: TicketFilter } }
  | { page: 'execution'; id: string; query?: undefined }
  | { page: 'myfish'; id?: undefined; query?: undefined }
export type Route = CanonicalRoute | LegacyRoute

export const HOME: CanonicalRoute = { page: 'overview' }
export const settingsRoute = (group: SettingsGroup, query: { source?: string; version?: string } = {}): SettingsRoute =>
  ({ page: 'settings', query: { group, ...query } })
export const setupPage = (place: SetupPlace): Route =>
  place === 'deployment' ? settingsRoute('deployment') : settingsRoute('source', { source: place })

/** The first-level tab that owns a route, including routes saved by an older release. */
export function tabOf(route: Route): Tab {
  switch (route.page) {
    case 'source': case 'trigger': case 'eval': case 'execution': case 'orchestration': return 'orchestration'
    case 'myfish': return 'profile'
    case 'overview': return 'overview'
    case 'profile': return 'profile'
    case 'qq': return 'qq'
    case 'memory': return 'memory'
    case 'stickers': return 'stickers'
    case 'settings': return 'settings'
  }
  return 'overview'
}

function orchestrationRoute(tab: OrchestrationTab, values: Omit<OrchestrationQuery, 'tab'> = {}, id?: string): OrchestrationRoute {
  const query = Object.fromEntries(Object.entries({ tab, ...values }).filter(([, value]) => value !== undefined)) as unknown as OrchestrationQuery
  return id === undefined ? { page: 'orchestration', query } : { page: 'orchestration', id, query }
}

/** Migrate a legacy route to the canonical seven-tab shape; canonical routes pass through unchanged. */
export function canonicalRoute(route: Route): CanonicalRoute {
  switch (route.page) {
    case 'overview': return { page: 'overview' }
    case 'profile': return { page: 'profile' }
    case 'qq': return { page: 'qq' }
    case 'memory': return { page: 'memory' }
    case 'stickers': return { page: 'stickers' }
    case 'settings': case 'orchestration': return route
    case 'source': return orchestrationRoute('source')
    case 'myfish': return { page: 'profile' }
    case 'trigger': return route.id !== undefined
      ? orchestrationRoute('trigger', { trigger: route.query?.trigger }, route.id)
      : orchestrationRoute('trigger', { filter: route.query?.filter })
    case 'eval': return orchestrationRoute('eval', { filter: route.query?.filter, window: route.query?.window })
    case 'execution': return route.id !== undefined
      ? orchestrationRoute('execution', {}, route.id)
      : orchestrationRoute('execution', { filter: route.query?.filter })
  }
  return { page: 'overview' }
}

export const routeLabel = (t: T, route: Route): string => {
  const canonical = canonicalRoute(route)
  if (canonical.page === 'orchestration' && canonical.id !== undefined) {
    return t(canonical.query.tab === 'trigger' ? 'term.thread' : 'term.ticket')
  }
  return t(`tab.${tabOf(canonical)}`)
}

const pick = <V extends string>(values: readonly V[], value: unknown): V | undefined => values.find(item => item === value)
function compact<Q extends object>(query: Q): Q | undefined {
  const set = Object.entries(query).filter(([, value]) => value !== undefined)
  return set.length ? Object.fromEntries(set) as Q : undefined
}
function parseOrchestration(record: string | undefined, query: Record<string, unknown> | undefined): OrchestrationRoute {
  const text = (name: string) => typeof query?.[name] === 'string' ? query[name] as string : undefined
  const tab = pick(ORCHESTRATION_TABS, query?.tab) ?? 'source'
  switch (tab) {
    case 'trigger': return record
      ? orchestrationRoute('trigger', { trigger: text('trigger') }, record)
      : orchestrationRoute('trigger', { filter: pick(THREAD_FILTERS, query?.filter) })
    case 'eval': return orchestrationRoute('eval', { filter: pick(DECISION_FILTERS, query?.filter),
      window: query?.window === '24h' ? '24h' as const : undefined })
    case 'execution': return record
      ? orchestrationRoute('execution', {}, record)
      : orchestrationRoute('execution', { filter: pick(TICKET_FILTERS, query?.filter) })
    case 'workspaces': return orchestrationRoute('workspaces')
    case 'source': return orchestrationRoute('source')
  }
}
/** Validate and normalize a stored route, migrating old tab names and dropping unrecognized filters or pages. */
export function parseRoute(value: unknown): CanonicalRoute | undefined {
  const { page, id, query } = (value ?? {}) as { page?: unknown; id?: unknown; query?: Record<string, unknown> }
  const text = (name: string) => typeof query?.[name] === 'string' ? query[name] as string : undefined
  const record = typeof id === 'string' && id ? id : undefined
  switch (page) {
    case 'overview': return { page: 'overview' }
    case 'profile': return { page: 'profile' }
    case 'qq': return { page: 'qq' }
    case 'memory': return { page: 'memory' }
    case 'stickers': return { page: 'stickers' }
    case 'orchestration': return parseOrchestration(record, query)
    case 'source': return { page: 'orchestration', query: { tab: 'source' } }
    case 'trigger': return record ? { page: 'orchestration', id: record, query: { tab: 'trigger', ...compact({ trigger: text('trigger') }) } }
      : { page: 'orchestration', query: { tab: 'trigger', ...compact({ filter: pick(THREAD_FILTERS, query?.filter) }) } }
    case 'eval': return { page: 'orchestration', query: { tab: 'eval', ...compact({ filter: pick(DECISION_FILTERS, query?.filter),
      window: query?.window === '24h' ? '24h' as const : undefined }) } }
    case 'execution': return record ? { page: 'orchestration', id: record, query: { tab: 'execution' } }
      : { page: 'orchestration', query: { tab: 'execution', ...compact({ filter: pick(TICKET_FILTERS, query?.filter) }) } }
    case 'myfish': return { page: 'profile' }
    case 'settings': return { page: 'settings', query: { group: pick(SETTINGS_GROUPS, query?.group) ?? 'source',
      ...compact({ source: text('source'), version: text('version') }) } }
    default: return undefined
  }
}

const ROUTE_KEY = 'dsh-superagent/route'
export interface Location { route: Route; stack: Route[]; group?: SettingsGroup | undefined }
export const lastSettingsGroup = ({ route, group }: Location): SettingsGroup => route.page === 'settings' ? route.query.group
  : group ?? 'source'
export function initialLocation(): Location {
  try {
    const stored = JSON.parse(sessionStorage.getItem(ROUTE_KEY) ?? 'null') as { route?: unknown; stack?: unknown; group?: unknown } | null
    const route = parseRoute(stored?.route)
    const stack = Array.isArray(stored?.stack) ? stored.stack as unknown[] : []
    if (route) return { route, stack: stack.flatMap(item => parseRoute(item) ?? []), group: pick(SETTINGS_GROUPS, stored?.group) }
  } catch (error) {
    // Route memory is a convenience; an unreadable value falls back to HOME.
    void error
  }
  return { route: HOME, stack: [] }
}
export function remember(location: Location): void {
  try { sessionStorage.setItem(ROUTE_KEY, JSON.stringify(location)) } catch (failure) { void failure /* Route memory is a convenience. */ }
}
