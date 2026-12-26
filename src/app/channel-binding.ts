/**
 * T04 / Issue #39: controlled runtime owner binding, YAML static-lock precedence, local bridge secrets and
 * the five-layer cold-start audit/alignment policy.
 *
 * This module is host-side policy only: it never logs or HTTP-returns bridge secrets, never touches the
 * deployment YAML, and never writes QQ/OpenViking state directly. `alignMissingLayers` only invokes the
 * callbacks the Runtime (T07) injects for the writable SQLite / bridge-runtime gaps.
 */
import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Settings } from '../policy.ts'

/** Supported communication channels. Phase one ships `qq`; the union is the extension point for Feishu etc. */
export type SupportedChannelKind = 'qq'

/** One durable owner binding on one channel. */
export interface ChannelBindingEntry {
  readonly channel: SupportedChannelKind
  readonly accountId: string
  readonly boundAt: string
  readonly via: 'pairing_code' | 'manual_web'
}

/** The controlled runtime binding truth source stored under `KV.onboarding.channelBindings`. */
export interface RuntimeOwnerBindingRecord {
  readonly schemaVersion: 1
  readonly managementOwnerId: string
  readonly channels: readonly ChannelBindingEntry[]
  readonly updatedAt: string
}

/** The effective owner view after YAML static-lock precedence is applied. */
export interface EffectiveOwnerBinding {
  readonly source: 'static_yaml' | 'runtime_binding' | 'unbound'
  readonly locked: boolean
  readonly managementOwnerId: string
  readonly ownerIds: readonly string[]
  readonly channels: readonly ChannelBindingEntry[]
}

/** One result row of the five-layer cold-start audit. */
export interface FiveLayerAuditItem {
  readonly layer: 'channel_whitelist' | 'host_acl' | 'source_allowed' | 'workspace_ready' | 'ov_subject_binding'
  readonly status: 'ok' | 'missing' | 'conflict' | 'not_applicable'
  readonly autoFixable: boolean
  readonly detail: string
}

export type FiveLayerName = FiveLayerAuditItem['layer']

/** The deployment YAML owner view T07 reads from the volatile `channelPolicy` config (camelCase) or ACL policy (snake_case). */
export interface StaticOwnerPolicyView {
  readonly managementOwnerId?: string
  readonly ownerIds?: readonly string[]
  readonly owner_ids?: readonly string[]
  /** Accepted for structural compatibility with the host `ChannelPolicy`; not used by owner resolution. */
  readonly allowed_groups?: readonly string[]
  readonly allowedGroups?: readonly string[]
}

/** QQ account ids are positive decimal integers (no sign, no leading zero, bounded length). */
const QQ_ACCOUNT_RE = /^[1-9]\d{0,11}$/

/** True for a syntactically valid positive QQ account id; never accepts a non-string. */
export function isValidQqAccountId(value: unknown): value is string {
  return typeof value === 'string' && QQ_ACCOUNT_RE.test(value)
}

function uniqueOwnerIds(values: readonly string[] | undefined): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const value of values ?? []) {
    const trimmed = value.trim()
    if (trimmed === '' || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

/** Validate a record read back from KV: one bound primary owner, only qq channels, and a matching channel entry. */
export function isValidRuntimeOwnerBindingRecord(value: unknown): value is RuntimeOwnerBindingRecord {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Partial<RuntimeOwnerBindingRecord>
  if (record.schemaVersion !== 1) return false
  if (!isValidQqAccountId(record.managementOwnerId)) return false
  if (typeof record.updatedAt !== 'string' || !Number.isFinite(Date.parse(record.updatedAt))) return false
  if (!Array.isArray(record.channels) || record.channels.length === 0) return false
  let hasPrimary = false
  for (const entry of record.channels) {
    if (typeof entry !== 'object' || entry === null) return false
    const candidate = entry as Partial<ChannelBindingEntry>
    if (candidate.channel !== 'qq' || !isValidQqAccountId(candidate.accountId)) return false
    if (candidate.via !== 'pairing_code' && candidate.via !== 'manual_web') return false
    if (typeof candidate.boundAt !== 'string' || !Number.isFinite(Date.parse(candidate.boundAt))) return false
    if (candidate.accountId === record.managementOwnerId) hasPrimary = true
  }
  return hasPrimary
}

const UNBOUND_BINDING: EffectiveOwnerBinding = Object.freeze({
  source: 'unbound',
  locked: false,
  managementOwnerId: '',
  ownerIds: Object.freeze([]) as readonly string[],
  channels: Object.freeze([]) as readonly ChannelBindingEntry[],
})

/**
 * Resolve the effective owner binding under D4 priority: a non-empty YAML `managementOwnerId` or any
 * non-empty YAML `ownerIds` is an operations static lock (read-only, cannot be rebound from the Web);
 * only when both are empty does a valid runtime record take over. A malformed runtime record is unbound.
 */
export function resolveEffectiveOwnerBinding(
  staticPolicy: StaticOwnerPolicyView | undefined,
  staticManagementOwnerId: string | undefined,
  runtimeRecord: RuntimeOwnerBindingRecord | undefined,
): EffectiveOwnerBinding {
  const configuredManager = (staticPolicy?.managementOwnerId ?? '').trim()
  const configuredOwnerIds = uniqueOwnerIds([...(staticPolicy?.ownerIds ?? []), ...(staticPolicy?.owner_ids ?? [])])
  const managerFromArgument = (staticManagementOwnerId ?? '').trim()
  if (managerFromArgument !== '' || configuredManager !== '' || configuredOwnerIds.length > 0) {
    const managementOwnerId = managerFromArgument || configuredManager || configuredOwnerIds[0]!
    const ownerIds = uniqueOwnerIds([managementOwnerId, configuredManager, ...configuredOwnerIds])
    const binding: EffectiveOwnerBinding = {
      source: 'static_yaml',
      locked: true,
      managementOwnerId,
      ownerIds: Object.freeze(ownerIds),
      channels: Object.freeze([]) as readonly ChannelBindingEntry[],
    }
    return Object.freeze(binding)
  }
  if (isValidRuntimeOwnerBindingRecord(runtimeRecord)) {
    const binding: EffectiveOwnerBinding = {
      source: 'runtime_binding',
      locked: false,
      managementOwnerId: runtimeRecord.managementOwnerId,
      ownerIds: Object.freeze([runtimeRecord.managementOwnerId]),
      channels: Object.freeze([...runtimeRecord.channels]),
    }
    return Object.freeze(binding)
  }
  return UNBOUND_BINDING
}

/* --------------------------------------------------------------------------------------------------------
 * Local bridge secrets: <stateDir>/host-bridge-secrets.json (0600)
 * ------------------------------------------------------------------------------------------------------ */

export const LOCAL_BRIDGE_SECRETS_FILE = 'host-bridge-secrets.json'
const SECRET_HEX_RE = /^[0-9a-f]{64}$/

/** The bridge secret pair handed to the same-host QQ bridge exactly once. Never log or return it over HTTP. */
export interface LocalBridgeSecrets {
  readonly hostCapability: string
  readonly routerAuthToken: string
}

/** Deployment YAML values; when either is set, YAML wins and the local file is never created or overwritten. */
export interface ExistingBridgeSecrets {
  readonly transportToken?: string
  /** Alias accepted by callers that already use the bridge-facing name. */
  readonly routerAuthToken?: string
  readonly hostCapability?: string
}

function readLocalBridgeSecrets(path: string): LocalBridgeSecrets | undefined {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('BRIDGE_SECRETS_INVALID')
  }
  if (typeof parsed !== 'object' || parsed === null) throw new Error('BRIDGE_SECRETS_INVALID')
  const candidate = parsed as { hostCapability?: unknown; routerAuthToken?: unknown }
  const hostCapability = candidate.hostCapability
  const routerAuthToken = candidate.routerAuthToken
  if (typeof hostCapability !== 'string' || typeof routerAuthToken !== 'string'
    || !SECRET_HEX_RE.test(hostCapability) || !SECRET_HEX_RE.test(routerAuthToken)) {
    throw new Error('BRIDGE_SECRETS_INVALID')
  }
  chmodSync(path, 0o600)
  return Object.freeze({ hostCapability, routerAuthToken })
}

/**
 * Return the local host-capability/router-auth secret pair for a same-host bridge. When YAML already
 * configured `hostCapability` / `transportToken`, its values are returned unchanged and no file is
 * touched. Otherwise the pair is read from `<stateDir>/host-bridge-secrets.json` or generated as two
 * independent 32-byte random hex values, persisted atomically with mode `0600`.
 */
export function ensureLocalBridgeSecrets(stateDir: string, existing: ExistingBridgeSecrets = {}): LocalBridgeSecrets {
  const configuredHostCapability = (existing.hostCapability ?? '').trim()
  const configuredTransportToken = (existing.transportToken ?? '').trim() || (existing.routerAuthToken ?? '').trim()
  if (configuredHostCapability !== '' || configuredTransportToken !== '') {
    return Object.freeze({ hostCapability: configuredHostCapability, routerAuthToken: configuredTransportToken })
  }
  const directory = stateDir.trim()
  if (directory === '') throw new Error('BRIDGE_SECRETS_STATE_DIR_REQUIRED')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const path = join(directory, LOCAL_BRIDGE_SECRETS_FILE)
  const current = readLocalBridgeSecrets(path)
  if (current !== undefined) return current

  const generated: LocalBridgeSecrets = Object.freeze({
    hostCapability: randomBytes(32).toString('hex'),
    routerAuthToken: randomBytes(32).toString('hex'),
  })
  const temporary = `${path}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
  try {
    writeFileSync(temporary, `${JSON.stringify(generated)}\n`, { mode: 0o600, flag: 'wx' })
    renameSync(temporary, path)
  } catch (error) {
    try { unlinkSync(temporary) } catch { /* the temporary file may never have been created */ }
    throw error
  }
  chmodSync(path, 0o600)
  // Read back so a concurrent creator's complete pair wins instead of two processes holding different secrets.
  const stored = readLocalBridgeSecrets(path)
  if (stored === undefined) throw new Error('BRIDGE_SECRETS_WRITE_FAILED')
  return stored
}

/* --------------------------------------------------------------------------------------------------------
 * Five-layer audit and alignment
 * ------------------------------------------------------------------------------------------------------ */

/** Optional OpenViking strict-authority view read from the memory plugin's effective config. */
export interface MemoryAuthorityView {
  readonly authorityAdmission?: boolean
  readonly subject?: string
  readonly ownerId?: string
}

/** Optional actual host ACL view; when omitted the effective runtime binding is treated as already applied. */
export interface HostAclView {
  readonly managementOwnerId?: string
  readonly ownerIds?: readonly string[]
  readonly owner_ids?: readonly string[]
}

/** One read-only snapshot the audit needs; absolute paths and account ids never appear in the returned detail. */
export interface FiveLayerAuditInput {
  readonly binding: EffectiveOwnerBinding
  readonly settings: Settings
  readonly stateDir?: string
  /** False when no QQ bridge is installed (layer is not applicable); defaults to true. */
  readonly channelConfigured?: boolean
  readonly channelAllowUsers?: readonly string[]
  readonly hostAcl?: HostAclView
  readonly memory?: MemoryAuthorityView
  /** True when a usable search backend exists; then `executor.webResearchEnabled` is part of workspace readiness. */
  readonly searchBackendAvailable?: boolean
  readonly pathExists?: (path: string) => boolean
}

/** The injected write seams of `alignMissingLayers`; each one is server-side and never touches deployment YAML. */
export interface FiveLayerAlignmentCallbacks {
  readonly extendChannelAllowUsers?: (ownerId: string) => void
  readonly addSourceAllowed?: (ownerId: string) => void
  readonly ensureDefaultWorkspace?: (plan: { readonly projectsRoot: string; readonly generalPath: string }) => void
  readonly setDefaultTier?: (tier: 'workspace-write') => void
  readonly enableWebResearch?: () => void
}

export interface FiveLayerAlignInput extends FiveLayerAuditInput {
  readonly apply?: FiveLayerAlignmentCallbacks
}

export interface FiveLayerAlignResult {
  readonly audit: readonly FiveLayerAuditItem[]
  readonly applied: readonly FiveLayerName[]
  readonly skipped: readonly FiveLayerName[]
}

interface WorkspaceReadiness {
  readonly projectsRoot: string
  readonly generalPath: string
  readonly rootReady: boolean
  readonly generalRegistered: boolean
  readonly generalReady: boolean
  readonly tierReady: boolean
  readonly webReady: boolean
}

const defaultPathExists = (path: string): boolean => {
  try { return statSync(path).isDirectory() } catch { return false }
}

function workspaceReadiness(input: FiveLayerAuditInput): WorkspaceReadiness {
  const executor = input.settings.executor
  const projectsRoot = executor.projectsRoot !== ''
    ? executor.projectsRoot
    : input.stateDir === undefined ? '' : join(input.stateDir, 'projects')
  const generalPath = projectsRoot === '' ? '' : join(projectsRoot, 'general')
  const registeredGeneral = executor.localProjects.general ?? ''
  const exists = input.pathExists ?? defaultPathExists
  return {
    projectsRoot,
    generalPath,
    rootReady: projectsRoot !== '' && exists(projectsRoot),
    generalRegistered: registeredGeneral !== '' && (generalPath === '' || registeredGeneral === generalPath),
    generalReady: generalPath !== '' ? exists(generalPath) : registeredGeneral !== '' && exists(registeredGeneral),
    tierReady: executor.defaultTier === 'workspace-write',
    webReady: input.searchBackendAvailable !== true || executor.webResearchEnabled,
  }
}

function item(layer: FiveLayerName, status: FiveLayerAuditItem['status'], autoFixable: boolean, detail: string): FiveLayerAuditItem {
  return Object.freeze({ layer, status, autoFixable, detail })
}

function auditChannelWhitelist(input: FiveLayerAuditInput): FiveLayerAuditItem {
  if (input.channelConfigured === false) return item('channel_whitelist', 'not_applicable', false, '未安装 QQ 桥，无需通道白名单')
  if (input.binding.source === 'unbound') return item('channel_whitelist', 'missing', false, '尚未认主，无法写入通道白名单')
  if ((input.channelAllowUsers ?? []).includes(input.binding.managementOwnerId)) {
    return item('channel_whitelist', 'ok', false, '桥运行时白名单已包含当前管理员')
  }
  return item('channel_whitelist', 'missing', true, '桥运行时白名单尚未包含当前管理员（可一键追加）')
}

function auditHostAcl(input: FiveLayerAuditInput): FiveLayerAuditItem {
  if (input.binding.source === 'unbound') return item('host_acl', 'missing', false, '尚未认主，宿主 ACL 无管理员')
  const acl = input.hostAcl
  if (acl === undefined) {
    return item('host_acl', 'ok', false, input.binding.source === 'static_yaml' ? '宿主 ACL 由静态 YAML 锁定' : '宿主 ACL 已由运行时绑定提供')
  }
  const managerMatches = (acl.managementOwnerId ?? '') === input.binding.managementOwnerId
  const ownerListed = [...(acl.ownerIds ?? []), ...(acl.owner_ids ?? [])].includes(input.binding.managementOwnerId)
  if (managerMatches && ownerListed) return item('host_acl', 'ok', false, '宿主 ACL 与当前管理员一致')
  return item('host_acl', 'missing', false, '宿主 ACL 与当前管理员绑定不一致（需宿主重载）')
}

function auditSourceAllowed(input: FiveLayerAuditInput): FiveLayerAuditItem {
  if (input.binding.source === 'unbound') return item('source_allowed', 'missing', false, '尚未认主，无法写入派工准入')
  const allowed = input.settings.policy.sources['qq']?.allowed ?? []
  if (allowed.some(entry => entry.id === input.binding.managementOwnerId)) {
    return item('source_allowed', 'ok', false, 'policy.sources.qq.allowed 已包含当前管理员')
  }
  return item('source_allowed', 'missing', true, 'policy.sources.qq.allowed 缺少当前管理员（可一键补齐）')
}

function auditWorkspaceReady(input: FiveLayerAuditInput): FiveLayerAuditItem {
  if (input.binding.source === 'unbound') return item('workspace_ready', 'missing', false, '尚未认主，默认工作区未创建')
  const readiness = workspaceReadiness(input)
  const missing: string[] = []
  if (!readiness.rootReady) missing.push('projectsRoot')
  if (!readiness.generalRegistered || !readiness.generalReady) missing.push('general 工作区')
  if (!readiness.tierReady) missing.push('workspace-write')
  if (!readiness.webReady) missing.push('联网开关')
  if (missing.length === 0) return item('workspace_ready', 'ok', false, '默认工作区、workspace-write 与联网开关均已就绪')
  return item('workspace_ready', 'missing', true, `默认工作区未就绪：缺少 ${missing.join('、')}（可一键补齐）`)
}

function auditOvSubjectBinding(input: FiveLayerAuditInput): FiveLayerAuditItem {
  const memory = input.memory
  if (memory === undefined || memory.authorityAdmission !== true) {
    return item('ov_subject_binding', 'not_applicable', false, '未启用 OpenViking 严格主体绑定')
  }
  const subject = (memory.subject ?? '').trim()
  if (subject === '') return item('ov_subject_binding', 'missing', false, 'OpenViking 严格主体绑定缺少非数字 subject')
  if (/^\d+$/u.test(subject)) return item('ov_subject_binding', 'conflict', false, 'OpenViking subject 不能是纯数字账号（保持 fail-closed）')
  const staticOwner = (memory.ownerId ?? '').trim()
  if (staticOwner !== '') {
    if (input.binding.source === 'unbound') return item('ov_subject_binding', 'missing', false, 'OpenViking 静态主体已配置但实例尚未认主（fail-closed）')
    return staticOwner === input.binding.managementOwnerId
      ? item('ov_subject_binding', 'ok', false, 'OpenViking 静态 ownerId 与当前管理员一致')
      : item('ov_subject_binding', 'conflict', false, 'OpenViking 静态 ownerId 与当前管理员不一致（保持 fail-closed）')
  }
  if (input.binding.source === 'unbound') return item('ov_subject_binding', 'missing', false, 'OpenViking 动态主体等待管理员绑定')
  return item('ov_subject_binding', 'ok', false, 'OpenViking 动态主体将解析当前管理员')
}

/** Audit the five cold-start layers in their contractual order, with only desensitized detail text. */
export function auditFiveLayers(input: FiveLayerAuditInput): readonly FiveLayerAuditItem[] {
  return Object.freeze([
    auditChannelWhitelist(input),
    auditHostAcl(input),
    auditSourceAllowed(input),
    auditWorkspaceReady(input),
    auditOvSubjectBinding(input),
  ])
}

/**
 * Align only the writable SQLite / bridge-runtime gaps found by the audit. Static YAML (`host_acl`,
 * `ov_subject_binding`) is never modified; a missing callback leaves the layer reported as skipped.
 */
export function alignMissingLayers(input: FiveLayerAlignInput): FiveLayerAlignResult {
  const audit = auditFiveLayers(input)
  const applied: FiveLayerName[] = []
  const skipped: FiveLayerName[] = []
  for (const layer of audit) {
    if (layer.status !== 'missing' && layer.status !== 'conflict') continue
    if (!layer.autoFixable) { skipped.push(layer.layer); continue }
    const callbacks = input.apply
    if (layer.layer === 'channel_whitelist') {
      const extendChannelAllowUsers = callbacks?.extendChannelAllowUsers
      if (extendChannelAllowUsers === undefined) { skipped.push(layer.layer); continue }
      extendChannelAllowUsers(input.binding.managementOwnerId)
      applied.push(layer.layer)
      continue
    }
    if (layer.layer === 'source_allowed') {
      const addSourceAllowed = callbacks?.addSourceAllowed
      if (addSourceAllowed === undefined) { skipped.push(layer.layer); continue }
      addSourceAllowed(input.binding.managementOwnerId)
      applied.push(layer.layer)
      continue
    }
    if (layer.layer === 'workspace_ready') {
      const readiness = workspaceReadiness(input)
      let acted = false
      const ensureDefaultWorkspace = callbacks?.ensureDefaultWorkspace
      if ((!readiness.rootReady || !readiness.generalRegistered || !readiness.generalReady) && ensureDefaultWorkspace !== undefined) {
        ensureDefaultWorkspace({ projectsRoot: readiness.projectsRoot, generalPath: readiness.generalPath })
        acted = true
      }
      const setDefaultTier = callbacks?.setDefaultTier
      if (!readiness.tierReady && setDefaultTier !== undefined) {
        setDefaultTier('workspace-write')
        acted = true
      }
      const enableWebResearch = callbacks?.enableWebResearch
      if (!readiness.webReady && enableWebResearch !== undefined) {
        enableWebResearch()
        acted = true
      }
      if (acted) applied.push(layer.layer)
      else skipped.push(layer.layer)
      continue
    }
    skipped.push(layer.layer)
  }
  return Object.freeze({ audit, applied: Object.freeze(applied), skipped: Object.freeze(skipped) })
}
