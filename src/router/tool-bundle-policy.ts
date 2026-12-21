/** Pure policy for resolving optional Worker tool bundles and routing requests for additional capability. */
import { isPermanentlyDeniedWorkerTool } from '../policy.ts'
import type { CustomBundle } from '../policy.ts'
import type { ExecutionTier } from '../core/model.ts'

export { PERMANENTLY_DENIED_WORKER_TOOLS, isPermanentlyDeniedWorkerTool } from '../policy.ts'

/** Built-in optional bundles; `job_*` is expanded to the current DSH background-job tool names. */
export const BUILT_IN_WORKER_BUNDLES = Object.freeze({
  fs_write: Object.freeze(['write', 'edit'] as const),
  shell_exec: Object.freeze(['bash', 'pwsh', 'job_output', 'job_list', 'job_kill'] as const),
  web_research: Object.freeze(['web_search', 'web_fetch'] as const),
})
export type BuiltInWorkerBundleId = keyof typeof BUILT_IN_WORKER_BUNDLES

/** Default read surface, granted independently of optional ticket bundle authorization. */
export const DEFAULT_WORKER_BASE_TOOLS = Object.freeze(['read', 'read_image', 'glob', 'grep', 'skill', 'todo_write'] as const)
/** Controlled delegation is granted to a parent Worker only and is always stripped from subagents. */
export const PARENT_WORKER_DELEGATION_TOOLS = Object.freeze(['subagent', 'list_subagent_models', 'send_message', 'interrupt_agent'] as const)

export interface WorkerBundlePolicyConfig {
  readonly webResearchEnabled: boolean
  readonly networkDeniedProjects: readonly string[]
  readonly customBundles: readonly CustomBundle[]
}

export interface ResolveEffectiveWorkerToolsInput {
  /** Optional bundles durably authorized for this ticket. The base read and parent-delegation tools are implicit. */
  readonly allowedBundles?: readonly string[]
  readonly executor: WorkerBundlePolicyConfig
  readonly project?: string
  readonly tier: ExecutionTier
  /** True for a child Worker; removes delegation even if a custom bundle lists one of those tools. */
  readonly isSubagent?: boolean
  /** Host registration lookup; omitted when the caller needs the complete policy-level tool set. */
  readonly available?: (toolName: string) => boolean
}

const TIER_RANK: Readonly<Record<ExecutionTier, number>> = { 'read-only': 0, 'workspace-write': 1, 'danger-full-access': 2 }
const WORKSPACE_WRITE_TOOLS = new Set<string>([...BUILT_IN_WORKER_BUNDLES.fs_write, ...BUILT_IN_WORKER_BUNDLES.shell_exec])
const NETWORK_TOOLS = new Set<string>(BUILT_IN_WORKER_BUNDLES.web_research)
const DELEGATION_TOOLS = new Set<string>(PARENT_WORKER_DELEGATION_TOOLS)
const BUILT_IN_MIN_TIER: Readonly<Record<BuiltInWorkerBundleId, ExecutionTier>> = {
  fs_write: 'workspace-write',
  shell_exec: 'workspace-write',
  web_research: 'read-only',
}

/**
 * Resolve the effective tool names as `default base ∪ (ticket bundles ∩ deploy-enabled pool ∩ project/tier constraints)`.
 * The returned list is also filtered through the optional current host registry view and the permanent hard deny.
 */
export function resolveEffectiveWorkerTools(input: ResolveEffectiveWorkerToolsInput): string[] {
  const projectDenied = input.project !== undefined && input.executor.networkDeniedProjects.includes(input.project)
  const customById = new Map(input.executor.customBundles.map(bundle => [bundle.id, bundle]))
  const names = new Set<string>(DEFAULT_WORKER_BASE_TOOLS)
  if (input.isSubagent !== true) for (const name of PARENT_WORKER_DELEGATION_TOOLS) names.add(name)

  for (const id of input.allowedBundles ?? []) {
    const builtInId = id as BuiltInWorkerBundleId
    if (Object.hasOwn(BUILT_IN_WORKER_BUNDLES, builtInId)) {
      if (builtInId === 'web_research' && (!input.executor.webResearchEnabled || projectDenied)) continue
      if (TIER_RANK[input.tier] < TIER_RANK[BUILT_IN_MIN_TIER[builtInId]]) continue
      for (const name of BUILT_IN_WORKER_BUNDLES[builtInId]) names.add(name)
      continue
    }
    const custom = customById.get(id)
    if (custom === undefined || !custom.enabled || TIER_RANK[input.tier] < TIER_RANK[custom.minTier]) continue
    if (custom.requiresNetwork && (!input.executor.webResearchEnabled || projectDenied)) continue
    for (const name of custom.tools) names.add(name)
  }

  return [...names].filter(name => !isPermanentlyDeniedWorkerTool(name)
    && !(input.isSubagent === true && DELEGATION_TOOLS.has(name))
    && !(TIER_RANK[input.tier] < TIER_RANK['workspace-write'] && WORKSPACE_WRITE_TOOLS.has(name))
    && !(NETWORK_TOOLS.has(name) && (!input.executor.webResearchEnabled || projectDenied))
    && (input.available?.(name) ?? true))
}

export interface ClassifyBundleRequestInput {
  /** Capability package ids the Worker requested. */
  readonly bundles: readonly string[]
  readonly executor: WorkerBundlePolicyConfig
  readonly project?: string
  readonly currentTier: ExecutionTier
  /** A requested tier change is never Brain-approved, even when it is a downgrade. */
  readonly requestedTier?: ExecutionTier
}

export type BundleRequestClassification =
  | { readonly kind: 'brain'; readonly bundles: readonly string[] }
  | { readonly kind: 'owner'; readonly bundles: readonly string[]; readonly reason: 'OUTSIDE_DEPLOYMENT_POOL' | 'CROSS_TIER' | 'HUMAN_APPROVAL_REQUIRED' }
  | { readonly kind: 'refused'; readonly bundles: readonly string[]; readonly code: 'EMPTY_BUNDLE_REQUEST' | 'PERMANENTLY_DENIED_WORKER_TOOL' | 'PROJECT_NETWORK_DENIED' }

/**
 * Classify a request without granting it: same-tier enabled pool entries with `approvalMode: 'brain'` may go to Brain;
 * human-mode, out-of-pool, or tier-changing requests go to the owner; permanent and project-network denials refuse hard.
 */
export function classifyBundleRequest(input: ClassifyBundleRequestInput): BundleRequestClassification {
  const bundles = [...input.bundles]
  if (bundles.length === 0) return { kind: 'refused', bundles, code: 'EMPTY_BUNDLE_REQUEST' }
  const customById = new Map(input.executor.customBundles.map(bundle => [bundle.id, bundle]))
  const projectDenied = input.project !== undefined && input.executor.networkDeniedProjects.includes(input.project)

  let outsidePool = false
  let crossTier = input.requestedTier !== undefined && input.requestedTier !== input.currentTier
  let humanApproval = false
  for (const id of bundles) {
    const builtInId = id as BuiltInWorkerBundleId
    if (Object.hasOwn(BUILT_IN_WORKER_BUNDLES, builtInId)) {
      const packageTools: readonly string[] = BUILT_IN_WORKER_BUNDLES[builtInId]
      if (packageTools.some(isPermanentlyDeniedWorkerTool)) return { kind: 'refused', bundles, code: 'PERMANENTLY_DENIED_WORKER_TOOL' }
      if (builtInId === 'web_research' && projectDenied) return { kind: 'refused', bundles, code: 'PROJECT_NETWORK_DENIED' }
      if (builtInId === 'web_research' && !input.executor.webResearchEnabled) outsidePool = true
      if (TIER_RANK[input.currentTier] < TIER_RANK[BUILT_IN_MIN_TIER[builtInId]]) crossTier = true
      continue
    }
    const custom = customById.get(id)
    if (custom === undefined || !custom.enabled) { outsidePool = true; continue }
    if (custom.tools.some(isPermanentlyDeniedWorkerTool)) return { kind: 'refused', bundles, code: 'PERMANENTLY_DENIED_WORKER_TOOL' }
    const networkRequired = custom.requiresNetwork || custom.tools.some(tool => NETWORK_TOOLS.has(tool))
    if (networkRequired && projectDenied) return { kind: 'refused', bundles, code: 'PROJECT_NETWORK_DENIED' }
    if (networkRequired && !input.executor.webResearchEnabled) outsidePool = true
    if (TIER_RANK[input.currentTier] < TIER_RANK[custom.minTier]) crossTier = true
    if (custom.approvalMode !== 'brain') humanApproval = true
  }

  if (outsidePool) return { kind: 'owner', bundles, reason: 'OUTSIDE_DEPLOYMENT_POOL' }
  if (crossTier) return { kind: 'owner', bundles, reason: 'CROSS_TIER' }
  if (humanApproval) return { kind: 'owner', bundles, reason: 'HUMAN_APPROVAL_REQUIRED' }
  return { kind: 'brain', bundles }
}
