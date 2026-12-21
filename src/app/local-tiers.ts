/** Worker tier authorization: capture base tier, resolve per-ticket grants, and invalidate them on expiry/revocation/config change. */
import { key } from '../core/ids.ts'
import type { ExecutionTier, Ticket, TierGrant } from '../core/model.ts'
import { resolveEffectiveWorkerTools, type WorkerBundlePolicyConfig } from '../router/tool-bundle-policy.ts'

export const DEFAULT_TIER_TTL_MS = 30 * 60 * 1000
const RANK: Record<ExecutionTier, number> = { 'read-only': 0, 'workspace-write': 1, 'danger-full-access': 2 }
export const tierRank = (tier: ExecutionTier): number => RANK[tier]
/** The narrower of two tiers; global decreases can only narrow an accepted ticket. */
export const tierAtMost = (left: ExecutionTier, right: ExecutionTier): ExecutionTier => RANK[left] <= RANK[right] ? left : right
export const tierRevision = (defaultTier: ExecutionTier): string => key('executor-tier', JSON.stringify({ defaultTier }))

export interface TierBinding {
  readonly baseTier: ExecutionTier
  readonly tier: ExecutionTier
  readonly tierSource: 'global' | 'grant' | 'system'
  readonly tierRevision: string
}

const WRITE_TOOLS = new Set(['write', 'edit', 'bash', 'pwsh'])
export interface TierAuthorization {
  readonly tier: ExecutionTier
  readonly source: 'global' | 'grant' | 'system'
  readonly allowed: boolean
  readonly reason?: string
  readonly expiresAt?: string
}

/** Resolve the effective tier of one ticket against the current global default and its grant. */
export function resolveTier(ticket: Ticket, defaultTier: ExecutionTier, currentRevision = tierRevision(defaultTier), now = Date.now()): TierAuthorization {
  const execution = ticket.execution
  const base = execution?.baseTier ?? 'read-only'
  if (ticket.ended !== undefined) return { tier: base, source: 'global', allowed: false, reason: 'TICKET_ENDED' }
  if (execution?.system === true) return { tier: 'read-only', source: 'system', allowed: true }
  const grant: TierGrant | undefined = ticket.permissionGrant
  if (grant !== undefined) {
    if (grant.revokedAt !== undefined) return { tier: base, source: 'global', allowed: false, reason: 'TIER_GRANT_REVOKED' }
    const expires = Date.parse(grant.expiresAt)
    if (!Number.isFinite(expires) || expires <= now) return { tier: base, source: 'global', allowed: false, reason: 'TIER_GRANT_EXPIRED' }
    // A wider global default does not widen an existing ticket, and a per-ticket grant outranks it. A change that
    // lands below the granted tier withdraws the grant; an unchanged default keeps the explicit grant even when the
    // grant elevates above it.
    if (grant.revision !== currentRevision && tierRank(defaultTier) < tierRank(grant.tier)) return { tier: base, source: 'global', allowed: false, reason: 'TIER_CONFIGURATION_CHANGED' }
    const latest = ticket.assignments.at(-1)
    const epoch = latest === undefined ? 0 : ticket.assignments.length
    if (latest === undefined || grant.assignmentId !== latest.id || grant.ownerEpoch !== epoch) {
      return { tier: base, source: 'global', allowed: false, reason: 'TIER_GRANT_SUPERSEDED' }
    }
    return { tier: grant.tier, source: 'grant', allowed: true, expiresAt: grant.expiresAt }
  }
  return { tier: tierAtMost(base, defaultTier), source: 'global', allowed: true }
}

const LOCAL_EXECUTOR_TOOLS = new Set([
  'orchestrator_read', 'orchestrator_thread_unrelated', 'orchestrator_thread_follow', 'orchestrator_trigger_handback',
  'orchestrator_report', 'orchestrator_request_tools',
])

/** The same per-call refusal used by the Worker tool guards; kept pure for deterministic tests. */
export function tierToolRefusal(ticket: Ticket, defaultTier: ExecutionTier, currentRevision: string, tool: string,
  nowOrExecutor: number | WorkerBundlePolicyConfig = Date.now(), executorOverride?: WorkerBundlePolicyConfig): string | undefined {
  const now = typeof nowOrExecutor === 'number' ? nowOrExecutor : Date.now()
  const executor = typeof nowOrExecutor === 'number' ? executorOverride : nowOrExecutor
  const state = resolveTier(ticket, defaultTier, currentRevision, now)
  if (!state.allowed) return `TIER_AUTHORIZATION_INVALID: ${state.reason ?? 'UNKNOWN'}`
  if (state.tier !== (ticket.execution?.tier ?? 'read-only')) return `TIER_AUTHORIZATION_CHANGED: ${state.tier}`
  if (state.tier === 'read-only' && WRITE_TOOLS.has(tool)) return `TIER_TOOL_NOT_ALLOWED: ${tool}`
  if (executor !== undefined && ticket.execution?.allowedBundles !== undefined && !LOCAL_EXECUTOR_TOOLS.has(tool)) {
    const effective = resolveEffectiveWorkerTools({
      allowedBundles: ticket.execution?.allowedBundles,
      executor,
      project: ticket.execution?.project,
      tier: state.tier,
    })
    if (!effective.includes(tool)) return `WORKER_BUNDLE_TOOL_NOT_ALLOWED: ${tool}`
  }
  return undefined
}
