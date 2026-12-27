/**
 * T05 / Issue #42: controlled workspace lifecycle and the owner-scoped lightweight workspace ledger.
 *
 * This module is the single policy layer for the three workspace kinds from the channel-binding
 * onboarding spec (D7–D10): `general`, Brain-managed directories directly below `projectsRoot`, and
 * externally mounted projects. It never exposes an absolute directory to Brain, never deletes an
 * external directory, and keeps the two-step trash flow reversible until an explicit Web purge.
 *
 * The record shapes live in `src/kv.ts` (T04) so the controlled KV key authority owns every row name;
 * this module only imports those types and never redefines them.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, realpathSync, renameSync, rmSync, rmdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { UserError } from '../core/errors.ts'
import { KV, type Key } from '../kv.ts'
import type { PendingWorkspaceTrashRecord, WorkspaceKind, WorkspaceLedgerRecord, WorkspaceStatus } from '../kv.ts'
import { ProjectNameSchema } from '../policy.ts'
import { isAffirmativeReply, isNegativeReply } from '../router/onboarding.ts'
import { canonicalProjectsRoot, resolveManagedProjectTarget } from './local-projects.ts'

export type { PendingWorkspaceTrashRecord, WorkspaceKind, WorkspaceLedgerRecord, WorkspaceStatus }

/** Soft cap for active Brain-managed workspaces (D8). */
export const DEFAULT_MANAGED_WORKSPACE_CAP = 32
/** Brain ledger injection limit (D10). */
export const WORKSPACE_LEDGER_RENDER_LIMIT = 16
/** Maximum characters of one rendered ledger row (D10). */
export const WORKSPACE_LEDGER_ITEM_MAX_CHARS = 200
/** A trash proposal expires after five minutes, matching the #21 two-step confirmation experience (D9). */
export const TRASH_PROPOSAL_TTL_MS = 5 * 60 * 1000

/**
 * The only writable fields for one progress card. `trashed` is deliberately absent: moving a workspace
 * into the trash is the dedicated two-step flow, never a plain field update.
 */
export interface WorkspaceUpdateInput {
  readonly title?: string
  readonly goal?: string
  readonly stage?: string
  readonly summary?: string
  readonly next_step?: string
  /** Alias of `next_step` for callers that speak the record field name. */
  readonly nextStep?: string
  readonly status?: 'active' | 'paused' | 'done' | 'archived'
}

/** The audience a caller acts for; private and group ledgers are disjoint by construction. */
export interface WorkspaceViewer {
  readonly owner: string
  /** `private` is accepted as the runtime's shorthand for an owner-private viewer. */
  readonly audience?: 'owner_private' | 'private' | 'group'
  /** SessionIndex-style viewer kind, accepted when `audience` is omitted. */
  readonly kind?: 'group' | 'private'
  readonly groupId?: string | null
}

/** Minimal structural view of a Trigger the silent-create guard accepts in addition to an explicit viewer. */
export interface WorkspaceTriggerView {
  readonly actorId?: string
  readonly actor?: { readonly id?: string }
  readonly channel?: { readonly address?: { readonly kind?: 'private' | 'group' | string } }
  readonly meta?: Readonly<Record<string, unknown>>
}

/** The subset of `Store` this module needs; the production `Store` satisfies it directly. */
export interface WorkspaceLedgerStore {
  get<V>(key: Key<V>): V | undefined
  set<V>(key: Key<V>, value: V): void
  delete(key: string): void
  keys?(prefix: string): string[]
  atomic?<T>(operation: () => T): T
  readonly tickets?: { open(): readonly WorkspaceTicketLike[] }
}

/** One open ticket, used only to refuse trashing a workspace with live work. */
export interface WorkspaceTicketLike {
  readonly id: string
  readonly execution?: { readonly project?: string } | null
}

/** The settings operations the workspace lifecycle needs; `Settings` satisfies this structurally. */
export interface WorkspaceLedgerSettings {
  current(): { readonly executor: { readonly projectsRoot: string; readonly localProjects: Readonly<Record<string, string>> } }
  registerManagedProject(project: string, expectedDirectory: string, approvalRef: string): unknown
  unregisterManagedProject(project: string, trashRef: string): unknown
}

/** Dependencies for silent managed-workspace creation. */
export interface WorkspaceLedgerDeps {
  readonly store: WorkspaceLedgerStore
  readonly settings: WorkspaceLedgerSettings
  readonly managementOwnerId: (() => string) | string
  /** Optional live-ticket view; accepted here for callers that share one dependency bundle with the trash flow. */
  readonly tickets?: { open(): readonly WorkspaceTicketLike[] }
  /** Test/deployment override for the D8 soft cap; defaults to 32. */
  readonly maxActiveManaged?: number
}

/** Dependencies for the two-step trash flow. */
export interface WorkspaceTrashDeps {
  readonly store: WorkspaceLedgerStore
  readonly settings: WorkspaceLedgerSettings
  readonly tickets?: { open(): readonly WorkspaceTicketLike[] }
}

/** The caller of a trash operation; only a real owner-private control command may reach these functions. */
export interface WorkspaceRequester {
  readonly owner: string
  readonly audience?: 'owner_private' | 'private' | 'group'
  /** Explicit trusted marker for callers that already validated the owner-private channel. */
  readonly ownerPrivate?: boolean
}

/** Input for `createManagedWorkspaceSilent`. */
export interface CreateManagedWorkspaceInput {
  readonly slug?: string
  /** Alias of `slug` for the `brain_decide(create_project=true)` argument name. */
  readonly project?: string
  readonly title?: string
  /** Alias of `title` for the `workspace_title` argument name. */
  readonly workspaceTitle?: string
  readonly workspace_title?: string
  readonly goal?: string
  readonly stage?: string
  readonly summary?: string
  readonly nextStep?: string
  /** The optional `workspace_update` object carried by the same Brain decision. */
  readonly workspaceUpdate?: WorkspaceUpdateInput
  readonly workspace_update?: WorkspaceUpdateInput
  /** Event time; defaults to the current clock for callers that do not own a trusted timestamp. */
  readonly now?: string
  readonly viewer?: WorkspaceViewer
  readonly trigger?: WorkspaceTriggerView
  /** Explicit trusted marker for callers that already validated the owner-private channel. */
  readonly ownerPrivate?: boolean
}

export type CreateManagedWorkspaceErrorCode =
  | 'NOT_OWNER_PRIVATE'
  | 'INVALID_WORKSPACE_SLUG'
  | 'INVALID_TIME'
  | 'WORKSPACE_ROOT_UNAVAILABLE'
  | 'MANAGED_WORKSPACE_CAP_REACHED'
  | 'WORKSPACE_ALREADY_REGISTERED'
  | 'WORKSPACE_TARGET_EXISTS'
  | 'WORKSPACE_TARGET_ESCAPED'
  | 'WORKSPACE_CREATE_FAILED'
  | 'WORKSPACE_REGISTER_FAILED'
  | 'WORKSPACE_RESERVED_NAME'

export type CreateManagedWorkspaceResult =
  | { readonly ok: true; readonly record: WorkspaceLedgerRecord; readonly directory: string }
  | { readonly ok: false; readonly code: CreateManagedWorkspaceErrorCode }

export type ProposeTrashErrorCode =
  | 'NOT_OWNER_PRIVATE'
  | 'INVALID_TIME'
  | 'WORKSPACE_NOT_FOUND'
  | 'WORKSPACE_GENERAL_PROTECTED'
  | 'WORKSPACE_EXTERNAL_PROTECTED'
  | 'WORKSPACE_ALREADY_TRASHED'
  | 'WORKSPACE_HAS_ACTIVE_TICKETS'

export type ProposeTrashResult =
  | { readonly ok: true; readonly proposal: PendingWorkspaceTrashRecord }
  | { readonly ok: false; readonly code: ProposeTrashErrorCode }

export type ConfirmTrashErrorCode =
  | 'NOT_OWNER_PRIVATE'
  | 'INVALID_TIME'
  | 'NO_PENDING_TRASH'
  | 'TRASH_PROPOSAL_EXPIRED'
  | 'WORKSPACE_NOT_FOUND'
  | 'WORKSPACE_NOT_REGISTERED'
  | 'WORKSPACE_GENERAL_PROTECTED'
  | 'WORKSPACE_EXTERNAL_PROTECTED'
  | 'WORKSPACE_HAS_ACTIVE_TICKETS'
  | 'PROJECTS_ROOT_UNAVAILABLE'
  | 'TRASH_PATH_UNSAFE'
  | 'TRASH_MOVE_FAILED'

export type ConfirmTrashResult =
  | { readonly ok: true; readonly record: WorkspaceLedgerRecord; readonly trashPath: string }
  | { readonly ok: false; readonly code: ConfirmTrashErrorCode }

export type PurgeTrashedWorkspaceResult =
  | { readonly ok: true; readonly entryId: string }
  | { readonly ok: false; readonly code: 'TRASH_ENTRY_NOT_FOUND' | 'TRASH_PATH_UNSAFE' | 'TRASH_PURGE_FAILED' }

const REMOVED_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/gu
const SPACED_CONTROL_RE = /[\t\n\r\u2028\u2029]/gu
const WHITESPACE_RE = /\s+/gu
const ABSOLUTE_PATH_RE = /(^|[\s(（:：=,，;；、\u4e00-\u9fff])(?:[A-Za-z]:[\\/]|\/)[^\s"'`，。；;）)】\]]*/gu
const TRASH_ENTRY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const TRASH_CONFIRM_RE = /^(?:确认|确定|好的?|可以|没问题|是的?|对|嗯|行)(?:删除|删掉|移除|移入回收站|清理|处理)?$/u
const TRASH_CANCEL_RE = /^(?:取消|不用|不要|不了|不必|算了|停止|先不)(?:删除|删掉|移除|清理)?$/u
const REPLY_TRIM_RE = /[\s。．.!！?？,，、;；:：~～…"'“”‘’（）()【】\[\]]+/gu

function timeOf(value: string): number | undefined {
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function clipText(value: string, maxCodePoints: number): string {
  const points = [...value]
  if (points.length <= maxCodePoints) return value
  return `${points.slice(0, Math.max(0, maxCodePoints - 1)).join('')}…`
}

/** Remove Windows and POSIX absolute-path tokens so no ledger row can leak a host directory. */
function stripAbsolutePaths(value: string): string {
  return value.replace(ABSOLUTE_PATH_RE, (_match, prefix: string) => `${prefix}[路径]`)
}

/** D10 field sanitizer: strip control characters, collapse whitespace, strip absolute paths, then clip. */
function sanitizeLedgerText(value: string, maxCodePoints: number): string {
  const cleaned = value
    .normalize('NFKC')
    .replace(REMOVED_CONTROL_RE, '')
    .replace(SPACED_CONTROL_RE, ' ')
    .replace(WHITESPACE_RE, ' ')
    .trim()
  return clipText(stripAbsolutePaths(cleaned), maxCodePoints)
}

function atomically<T>(store: WorkspaceLedgerStore, operation: () => T): T {
  return store.atomic === undefined ? operation() : store.atomic(operation)
}

function allLedgerRecords(store: WorkspaceLedgerStore): WorkspaceLedgerRecord[] {
  return (store.keys?.(KV.workspaces.record.prefix) ?? []).flatMap(fullKey => {
    const record = store.get(fullKey as Key<WorkspaceLedgerRecord>)
    return record === undefined ? [] : [record]
  })
}

function ledgerRecordOf(store: WorkspaceLedgerStore, slug: string): WorkspaceLedgerRecord | undefined {
  return store.get(KV.workspaces.record(slug))
}

function openTicketsOf(store: WorkspaceLedgerStore, override?: { open(): readonly WorkspaceTicketLike[] }): readonly WorkspaceTicketLike[] {
  return override?.open() ?? store.tickets?.open() ?? []
}

function hasActiveTicket(store: WorkspaceLedgerStore, slug: string, record: WorkspaceLedgerRecord | undefined, override?: { open(): readonly WorkspaceTicketLike[] }): boolean {
  const recent = new Set(record?.recentTicketIds ?? [])
  return openTicketsOf(store, override).some(ticket => ticket.execution?.project === slug || recent.has(ticket.id))
}

function isPrivateAudience(audience: 'owner_private' | 'private' | 'group' | undefined, kind: 'group' | 'private' | undefined): boolean {
  if (audience !== undefined) return audience === 'owner_private' || audience === 'private'
  return kind === 'private'
}

function isOwnerPrivateRequester(requester: WorkspaceRequester): boolean {
  if (requester.owner.trim() === '') return false
  return requester.ownerPrivate === true || isPrivateAudience(requester.audience, undefined)
}

function isOwnerPrivateTrigger(input: CreateManagedWorkspaceInput, managementOwnerId: string): boolean {
  if (input.ownerPrivate === false) return false
  if (input.viewer !== undefined) {
    if (!isPrivateAudience(input.viewer.audience, input.viewer.kind) || input.viewer.owner !== managementOwnerId) return false
  }
  if (input.trigger !== undefined) {
    const actorId = input.trigger.actorId ?? input.trigger.actor?.id ?? ''
    if (actorId !== managementOwnerId) return false
    if (input.trigger.channel?.address?.kind !== 'private') return false
    if (input.trigger.meta?.injected === true || input.trigger.meta?.replayed === true) return false
  }
  return input.viewer !== undefined || input.trigger !== undefined || input.ownerPrivate === true
}

function activeManagedCount(store: WorkspaceLedgerStore): number {
  return allLedgerRecords(store).filter(record => record.kind === 'managed'
    && (record.status === 'active' || record.status === 'paused' || record.status === 'done')).length
}

function makeLedgerRecord(input: CreateManagedWorkspaceInput & { slug: string; owner: string }, at: string): WorkspaceLedgerRecord {
  const update: WorkspaceUpdateInput = input.workspaceUpdate ?? input.workspace_update ?? {}
  return {
    slug: input.slug,
    kind: 'managed',
    owner: input.owner,
    audience: 'owner_private',
    groupId: null,
    title: sanitizeLedgerText(input.title ?? input.workspaceTitle ?? input.workspace_title ?? update.title ?? input.slug, 48) || input.slug,
    goal: sanitizeLedgerText(input.goal ?? update.goal ?? '', 120),
    stage: sanitizeLedgerText(input.stage ?? update.stage ?? '', 48),
    summary: sanitizeLedgerText(input.summary ?? update.summary ?? '', 200),
    nextStep: sanitizeLedgerText(input.nextStep ?? update.next_step ?? update.nextStep ?? '', 120),
    status: 'active',
    recentTicketIds: [],
    updatedAt: at,
  }
}

/**
 * Create one Brain-managed workspace without an approval code. Only a real owner-private message (or an
 * explicit trusted `ownerPrivate` assertion) may reach it; the directory is exclusively created one
 * level below the canonical `projectsRoot`, then registered in `localProjects` and the ledger in one
 * Store transaction. The soft cap counts managed workspaces that are not archived/trashed.
 */
export function createManagedWorkspaceSilent(deps: WorkspaceLedgerDeps, input: CreateManagedWorkspaceInput): CreateManagedWorkspaceResult {
  const managementOwnerId = (typeof deps.managementOwnerId === 'function' ? deps.managementOwnerId() : deps.managementOwnerId).trim()
  if (managementOwnerId === '' || !isOwnerPrivateTrigger(input, managementOwnerId)) return { ok: false, code: 'NOT_OWNER_PRIVATE' }
  const nowValue = input.now ?? new Date().toISOString()
  const at = timeOf(nowValue)
  if (at === undefined) return { ok: false, code: 'INVALID_TIME' }
  let slug: string
  try {
    slug = ProjectNameSchema.parse(input.slug ?? input.project)
  } catch {
    return { ok: false, code: 'INVALID_WORKSPACE_SLUG' }
  }
  if (slug === 'general') return { ok: false, code: 'WORKSPACE_RESERVED_NAME' }
  const settings = deps.settings.current()
  if (settings.executor.projectsRoot === '') return { ok: false, code: 'WORKSPACE_ROOT_UNAVAILABLE' }
  let root: string
  try {
    root = canonicalProjectsRoot(settings.executor.projectsRoot)
  } catch {
    return { ok: false, code: 'WORKSPACE_ROOT_UNAVAILABLE' }
  }
  if (activeManagedCount(deps.store) >= (deps.maxActiveManaged ?? DEFAULT_MANAGED_WORKSPACE_CAP)) {
    return { ok: false, code: 'MANAGED_WORKSPACE_CAP_REACHED' }
  }
  if (settings.executor.localProjects[slug] !== undefined || ledgerRecordOf(deps.store, slug) !== undefined) {
    return { ok: false, code: 'WORKSPACE_ALREADY_REGISTERED' }
  }
  let target: { root: string; directory: string }
  try {
    target = resolveManagedProjectTarget(root, slug)
  } catch (error) {
    if (error instanceof UserError && error.code === 'localProjectExists') return { ok: false, code: 'WORKSPACE_TARGET_EXISTS' }
    return { ok: false, code: 'WORKSPACE_TARGET_ESCAPED' }
  }
  try {
    mkdirSync(target.directory, { recursive: false })
  } catch (error) {
    return { ok: false, code: (error as NodeJS.ErrnoException).code === 'EEXIST' ? 'WORKSPACE_TARGET_EXISTS' : 'WORKSPACE_CREATE_FAILED' }
  }
  let directory: string
  try {
    directory = realpathSync(target.directory)
    if (dirname(directory) !== target.root) throw new Error('escaped projectsRoot')
  } catch {
    try { rmdirSync(target.directory) } catch { /* best-effort cleanup of the empty directory we just made */ }
    return { ok: false, code: 'WORKSPACE_TARGET_ESCAPED' }
  }
  const record = makeLedgerRecord({ ...input, slug, owner: managementOwnerId }, new Date(at).toISOString())
  try {
    atomically(deps.store, () => {
      deps.settings.registerManagedProject(slug, directory, `workspace:silent:${nowValue}`)
      deps.store.set(KV.workspaces.record(slug), record)
    })
  } catch {
    try { rmdirSync(target.directory) } catch { /* best-effort cleanup of the empty directory we just made */ }
    return { ok: false, code: 'WORKSPACE_REGISTER_FAILED' }
  }
  return { ok: true, record, directory }
}

/**
 * Upsert one workspace progress card. `general` never accumulates long-term progress state and can
 * never be archived; every other workspace accepts bounded patches. A fresh update on an archived
 * workspace automatically restores it to `active` (D9), and `unarchiveWorkspace` is the explicit path
 * used by the console.
 */
export function upsertWorkspaceLedger(
  store: WorkspaceLedgerStore,
  slug: string,
  patch: WorkspaceUpdateInput,
  meta: {
    /** Event time; defaults to the current clock when omitted. */
    readonly now?: string
    readonly owner?: string
    readonly audience?: 'owner_private' | 'private' | 'group'
    readonly groupId?: string | null
    readonly kind?: WorkspaceKind
    readonly ticketId?: string
  },
): WorkspaceLedgerRecord | undefined {
  try { ProjectNameSchema.parse(slug) } catch { return undefined }
  const at = timeOf(meta.now ?? new Date().toISOString())
  if (at === undefined) return undefined
  const updatedAt = new Date(at).toISOString()
  const existing = ledgerRecordOf(store, slug)
  // T08 review: a trashed workspace was unregistered and lives only under `.trash`; a regular progress update
  // must never revive it as active/archived (only the dedicated trash/purge flows may touch that state).
  if (existing?.status === 'trashed') return undefined
  if (existing === undefined) {
    // `general` is seeded on demand; other kinds require an explicit owner from their registration path.
    if (slug !== 'general' && meta.owner === undefined) return undefined
    const kind: WorkspaceKind = slug === 'general' ? 'default_general' : (meta.kind ?? 'managed')
    const general = kind === 'default_general'
    const record: WorkspaceLedgerRecord = {
      slug,
      kind,
      owner: meta.owner ?? '',
      audience: (meta.audience === 'group' || (meta.audience === undefined && meta.groupId !== undefined && meta.groupId !== null)) ? 'group' : 'owner_private',
      groupId: meta.groupId ?? null,
      title: sanitizeLedgerText(patch.title ?? (general ? '通用工作区' : slug), 48) || (general ? '通用工作区' : slug),
      goal: general ? '' : sanitizeLedgerText(patch.goal ?? '', 120),
      stage: general ? '' : sanitizeLedgerText(patch.stage ?? '', 48),
      summary: general ? '' : sanitizeLedgerText(patch.summary ?? '', 200),
      nextStep: general ? '' : sanitizeLedgerText(patch.next_step ?? patch.nextStep ?? '', 120),
      status: 'active',
      recentTicketIds: meta.ticketId === undefined ? [] : [meta.ticketId],
      updatedAt,
    }
    store.set(KV.workspaces.record(slug), record)
    return record
  }
  if (existing.kind === 'default_general' || slug === 'general') {
    const title = patch.title === undefined ? existing.title : (sanitizeLedgerText(patch.title, 48) || existing.title)
    const record: WorkspaceLedgerRecord = { ...existing, kind: 'default_general', title, goal: '', stage: '', summary: '', nextStep: '',
      status: 'active', recentTicketIds: [], updatedAt }
    store.set(KV.workspaces.record(slug), record)
    return record
  }
  const hasContentPatch = patch.title !== undefined || patch.goal !== undefined || patch.stage !== undefined
    || patch.summary !== undefined || patch.next_step !== undefined || patch.nextStep !== undefined
  let status: WorkspaceStatus = patch.status ?? existing.status
  if (existing.status === 'archived' && patch.status === undefined && hasContentPatch) status = 'active'
  const recentTicketIds = meta.ticketId === undefined ? existing.recentTicketIds
    : [...existing.recentTicketIds.filter(id => id !== meta.ticketId), meta.ticketId].slice(-5)
  const record: WorkspaceLedgerRecord = {
    ...existing,
    ...(patch.title === undefined ? {} : { title: sanitizeLedgerText(patch.title, 48) || existing.title }),
    ...(patch.goal === undefined ? {} : { goal: sanitizeLedgerText(patch.goal, 120) }),
    ...(patch.stage === undefined ? {} : { stage: sanitizeLedgerText(patch.stage, 48) }),
    ...(patch.summary === undefined ? {} : { summary: sanitizeLedgerText(patch.summary, 200) }),
    ...(patch.next_step === undefined && patch.nextStep === undefined ? {}
      : { nextStep: sanitizeLedgerText(patch.next_step ?? patch.nextStep ?? '', 120) }),
    status,
    recentTicketIds,
    updatedAt,
  }
  store.set(KV.workspaces.record(slug), record)
  return record
}

/** Explicit archived → active restoration for the console/“owner mentions it again” path (D9). */
export function unarchiveWorkspace(store: WorkspaceLedgerStore, slug: string, now?: string): WorkspaceLedgerRecord | undefined {
  const record = ledgerRecordOf(store, slug)
  if (record === undefined) return undefined
  const at = timeOf(now ?? new Date().toISOString())
  if (at === undefined) return record
  if (record.status !== 'archived') return record
  const next: WorkspaceLedgerRecord = { ...record, status: 'active', updatedAt: new Date(at).toISOString() }
  store.set(KV.workspaces.record(slug), next)
  return next
}

/**
 * Render the audience-filtered Brain ledger block. Private workspaces never appear in a group view,
 * group workspaces appear only in their exact group, archived/trashed workspaces are absent, at most
 * 16 rows are returned, each row is at most 200 characters, and every absolute path is redacted.
 */
export function renderWorkspaceLedgerForBrain(store: WorkspaceLedgerStore, viewer?: WorkspaceViewer): string {
  if (viewer === undefined || viewer.owner.trim() === '') return ''
  const privateViewer = isPrivateAudience(viewer.audience, viewer.kind)
  const rows = allLedgerRecords(store)
    .filter(record => record.owner === viewer.owner
      && record.status === 'active'
      && (privateViewer
        ? record.audience === 'owner_private'
        : record.audience === 'group' && record.groupId === (viewer.groupId ?? null)))
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.slug.localeCompare(right.slug))
    .slice(0, WORKSPACE_LEDGER_RENDER_LIMIT)
  return rows.map(record => {
    const title = sanitizeLedgerText(record.title || record.slug, 48)
    const parts = [title === record.slug ? `- ${title}` : `- ${title} (${record.slug})`]
    if (record.stage !== '') parts.push(`阶段: ${sanitizeLedgerText(record.stage, 48)}`)
    if (record.summary !== '') parts.push(`进展: ${sanitizeLedgerText(record.summary, 200)}`)
    if (record.nextStep !== '') parts.push(`下一步: ${sanitizeLedgerText(record.nextStep, 120)}`)
    if (record.recentTicketIds.length > 0) parts.push(`工单: ${record.recentTicketIds.slice(-5).join(',')}`)
    return clipText(stripAbsolutePaths(parts.join('｜')), WORKSPACE_LEDGER_ITEM_MAX_CHARS)
  }).join('\n')
}

function proposalKey(owner: string): Key<PendingWorkspaceTrashRecord> {
  return KV.workspaces.pendingTrash(owner)
}

/**
 * Step one of the two-step trash flow: validate the workspace, refuse `general`/external/has-live-work
 * cases, and write one five-minute owner-scoped proposal. No directory is touched here.
 */
export function proposeTrashWorkspace(store: WorkspaceLedgerStore, slug: string, requester: WorkspaceRequester, now: string): ProposeTrashResult {
  if (!isOwnerPrivateRequester(requester)) return { ok: false, code: 'NOT_OWNER_PRIVATE' }
  const at = timeOf(now)
  if (at === undefined) return { ok: false, code: 'INVALID_TIME' }
  const record = ledgerRecordOf(store, slug)
  if (record === undefined) return { ok: false, code: 'WORKSPACE_NOT_FOUND' }
  if (record.owner !== requester.owner) return { ok: false, code: 'NOT_OWNER_PRIVATE' }
  if (record.kind === 'default_general' || slug === 'general') return { ok: false, code: 'WORKSPACE_GENERAL_PROTECTED' }
  if (record.kind === 'external') return { ok: false, code: 'WORKSPACE_EXTERNAL_PROTECTED' }
  if (record.status === 'trashed') return { ok: false, code: 'WORKSPACE_ALREADY_TRASHED' }
  if (hasActiveTicket(store, slug, record)) return { ok: false, code: 'WORKSPACE_HAS_ACTIVE_TICKETS' }
  const createdAt = new Date(at).toISOString()
  const proposal: PendingWorkspaceTrashRecord = {
    proposalId: randomUUID(),
    slug,
    title: record.title,
    summary: record.summary,
    createdAt,
    expiresAt: new Date(at + TRASH_PROPOSAL_TTL_MS).toISOString(),
  }
  store.set(proposalKey(requester.owner), proposal)
  return { ok: true, proposal }
}

/**
 * Step two of the two-step trash flow: re-validate the proposal and live tickets, atomically rename the
 * managed directory into `<projectsRoot>/.trash/<slug>-<timestamp>`, unregister it, and mark the ledger
 * `trashed` with the relative trash entry name. Any failure after the rename attempts to move it back.
 */
export function confirmTrashWorkspace(deps: WorkspaceTrashDeps, slug: string, requester: WorkspaceRequester, now: string): ConfirmTrashResult {
  if (!isOwnerPrivateRequester(requester)) return { ok: false, code: 'NOT_OWNER_PRIVATE' }
  const at = timeOf(now)
  if (at === undefined) return { ok: false, code: 'INVALID_TIME' }
  const proposal = deps.store.get(proposalKey(requester.owner))
  if (proposal === undefined || proposal.slug !== slug) return { ok: false, code: 'NO_PENDING_TRASH' }
  if (at >= Date.parse(proposal.expiresAt)) {
    deps.store.delete(proposalKey(requester.owner))
    return { ok: false, code: 'TRASH_PROPOSAL_EXPIRED' }
  }
  const record = ledgerRecordOf(deps.store, slug)
  if (record === undefined) return { ok: false, code: 'WORKSPACE_NOT_FOUND' }
  if (record.owner !== requester.owner) return { ok: false, code: 'NOT_OWNER_PRIVATE' }
  if (record.kind === 'default_general' || slug === 'general') return { ok: false, code: 'WORKSPACE_GENERAL_PROTECTED' }
  if (record.kind === 'external') return { ok: false, code: 'WORKSPACE_EXTERNAL_PROTECTED' }
  if (hasActiveTicket(deps.store, slug, record, deps.tickets)) return { ok: false, code: 'WORKSPACE_HAS_ACTIVE_TICKETS' }
  const settings = deps.settings.current()
  if (settings.executor.projectsRoot === '') return { ok: false, code: 'PROJECTS_ROOT_UNAVAILABLE' }
  let root: string
  try {
    root = canonicalProjectsRoot(settings.executor.projectsRoot)
  } catch {
    return { ok: false, code: 'PROJECTS_ROOT_UNAVAILABLE' }
  }
  const configured = settings.executor.localProjects[slug]
  if (configured === undefined) return { ok: false, code: 'WORKSPACE_NOT_REGISTERED' }
  if (configured !== join(root, slug) || dirname(configured) !== root) return { ok: false, code: 'TRASH_PATH_UNSAFE' }
  let source: string
  try {
    if (!statSync(configured).isDirectory()) throw new Error('not a directory')
    source = realpathSync(configured)
  } catch {
    return { ok: false, code: 'TRASH_PATH_UNSAFE' }
  }
  if (source !== join(root, slug)) return { ok: false, code: 'TRASH_PATH_UNSAFE' }
  const trashRoot = join(root, '.trash')
  try {
    mkdirSync(trashRoot, { recursive: true })
    if (!statSync(trashRoot).isDirectory()) throw new Error('not a directory')
  } catch {
    return { ok: false, code: 'TRASH_PATH_UNSAFE' }
  }
  let trashDirectory: string
  try {
    trashDirectory = realpathSync(trashRoot)
  } catch {
    return { ok: false, code: 'TRASH_PATH_UNSAFE' }
  }
  if (trashDirectory !== join(root, '.trash')) return { ok: false, code: 'TRASH_PATH_UNSAFE' }
  let entry = `${slug}-${at}`
  if (existsSync(join(trashDirectory, entry))) entry = `${entry}-${randomUUID().slice(0, 8)}`
  const target = join(trashDirectory, entry)
  try {
    renameSync(source, target)
  } catch {
    return { ok: false, code: 'TRASH_MOVE_FAILED' }
  }
  const updatedAt = new Date(at).toISOString()
  const trashed: WorkspaceLedgerRecord = { ...record, status: 'trashed', trashPath: entry, updatedAt }
  try {
    atomically(deps.store, () => {
      deps.settings.unregisterManagedProject(slug, entry)
      deps.store.set(KV.workspaces.record(slug), trashed)
      deps.store.delete(proposalKey(requester.owner))
    })
  } catch {
    try { renameSync(target, source) } catch { /* the record below still says active, so recovery is explicit */ }
    return { ok: false, code: 'TRASH_MOVE_FAILED' }
  }
  return { ok: true, record: trashed, trashPath: entry }
}

/** Discard a pending trash proposal by owner (or proposal id); true when one existed. */
export function cancelTrashWorkspace(store: WorkspaceLedgerStore, ownerOrProposalId: string): boolean {
  if (store.get(proposalKey(ownerOrProposalId)) !== undefined) {
    store.delete(proposalKey(ownerOrProposalId))
    return true
  }
  for (const fullKey of store.keys?.(KV.workspaces.pendingTrash.prefix) ?? []) {
    const proposal = store.get(fullKey as Key<PendingWorkspaceTrashRecord>)
    if (proposal?.proposalId === ownerOrProposalId) {
      store.delete(fullKey)
      return true
    }
  }
  return false
}

export type TrashConfirmationReply = 'confirm' | 'cancel' | 'unrelated'

/** Classify a natural-language trash confirmation using the same #21 affirmative/negative vocabulary. */
export function parseTrashConfirmationReply(text: string): TrashConfirmationReply {
  const value = text.trim()
  if (value === '') return 'unrelated'
  const normalized = value.normalize('NFKC').replace(REPLY_TRIM_RE, '').toLowerCase()
  if (/(?:删除|删掉|移除|移入回收站|清理)/u.test(normalized)) {
    if (/(?:不要|不用|不想|别|取消|算了|先不)/u.test(normalized)) return 'cancel'
    if (/(?:确认|确定|好的?|可以|没问题|是的?|对|嗯|行)/u.test(normalized)) return 'confirm'
  }
  if (isAffirmativeReply(value) || TRASH_CONFIRM_RE.test(normalized)) return 'confirm'
  if (isNegativeReply(value) || TRASH_CANCEL_RE.test(normalized)) return 'cancel'
  return 'unrelated'
}

/**
 * Web Owner second-confirmation purge: remove exactly one directory entry directly below
 * `<projectsRoot>/.trash`. Every component is canonicalized and checked; symlinks, path escapes,
 * non-.trash targets and files are refused, so this can never touch an external directory.
 */
export function purgeTrashedWorkspace(projectsRoot: string, entryId: string): PurgeTrashedWorkspaceResult {
  if (!TRASH_ENTRY_RE.test(entryId) || entryId === '.' || entryId === '..') return { ok: false, code: 'TRASH_PATH_UNSAFE' }
  let root: string
  try {
    root = canonicalProjectsRoot(projectsRoot)
  } catch {
    return { ok: false, code: 'TRASH_PATH_UNSAFE' }
  }
  const trashRoot = join(root, '.trash')
  let trashDirectory: string
  try {
    if (!statSync(trashRoot).isDirectory()) throw new Error('not a directory')
    trashDirectory = realpathSync(trashRoot)
  } catch {
    return { ok: false, code: 'TRASH_ENTRY_NOT_FOUND' }
  }
  if (trashDirectory !== join(root, '.trash')) return { ok: false, code: 'TRASH_PATH_UNSAFE' }
  const entry = join(trashDirectory, entryId)
  let entryReal: string
  try {
    if (lstatSync(entry).isSymbolicLink() || !lstatSync(entry).isDirectory()) return { ok: false, code: 'TRASH_PATH_UNSAFE' }
    entryReal = realpathSync(entry)
  } catch {
    return { ok: false, code: 'TRASH_ENTRY_NOT_FOUND' }
  }
  if (entryReal !== join(trashDirectory, entryId) || dirname(entryReal) !== trashDirectory) return { ok: false, code: 'TRASH_PATH_UNSAFE' }
  try {
    rmSync(entryReal, { recursive: true, force: false })
  } catch {
    return { ok: false, code: 'TRASH_PURGE_FAILED' }
  }
  return { ok: true, entryId }
}
