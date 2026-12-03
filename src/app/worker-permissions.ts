/** Native DSH permission seam for managed Worker sessions: tier write/verify, /permission denial, and a fail-closed approval answerer. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'

export const WORKER_PERMISSION_TIERS = ['read-only', 'workspace-write', 'danger-full-access'] as const
export type WorkerPermissionTier = (typeof WORKER_PERMISSION_TIERS)[number]
export const DEFAULT_WORKER_PERMISSION_TIER: WorkerPermissionTier = 'read-only'
export const MANAGED_PERMISSION_COMMAND_DENIED = 'Managed Worker permission is fixed for this Session and cannot be changed by /permission; use the authorized MyFish management flow.'

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    'sandbox/mode': { mode: WorkerPermissionTier; source?: 'delegation' }
    'approval/policy': { policy: 'ask' | 'never'; source?: 'delegation' }
  }
}

export interface SandboxPolicyResolver {
  resolve(request: { session?: Session }): { mode: string; workspaceRoot: string; sessionId?: string }
}

export interface ResolvedWorkerPermission {
  readonly mode: WorkerPermissionTier
  readonly workspaceRoot: string
}

export interface BoundToolCall {
  readonly callId: ToolCallId
  readonly name: string
  readonly arguments: string
}

export interface ManagedApprovalRequest {
  readonly agent: Agent
  readonly toolName: string
  readonly callId?: ToolCallId
  readonly reason?: string
  readonly signal?: AbortSignal
}

export interface BoundManagedApproval {
  readonly toolName: string
  readonly reason?: string
  readonly callId?: ToolCallId
  readonly toolCall?: BoundToolCall
}

export type ManagedApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'
export interface ManagedApprovalChannel {
  handle(request: ManagedApprovalRequest, agent: Agent): Promise<ManagedApprovalOutcome>
}

export function approvalPolicyFor(tier: WorkerPermissionTier): 'ask' | 'never' {
  return tier === 'danger-full-access' ? 'never' : 'ask'
}

export function setSandboxMode(session: Session, mode: WorkerPermissionTier): void {
  if (!WORKER_PERMISSION_TIERS.includes(mode)) throw new TypeError(`sandbox mode must be one of ${WORKER_PERMISSION_TIERS.join(', ')}`)
  session.append('sandbox/mode', { mode })
}

export function setApprovalPolicy(session: Session, policy: 'ask' | 'never'): void {
  if (policy !== 'ask' && policy !== 'never') throw new TypeError('approval policy must be one of "ask" or "never"')
  session.append('approval/policy', { policy })
}

export function verifyWorkerPermission(session: Session, cwd: string, tier: WorkerPermissionTier, sandboxPolicy: SandboxPolicyResolver): ResolvedWorkerPermission {
  if (session.header.cwd !== cwd) throw new Error(`WORKER_PERMISSION_WORKSPACE_MISMATCH: session cwd ${JSON.stringify(session.header.cwd)} is not the worker workspace ${JSON.stringify(cwd)}`)
  const resolved = sandboxPolicy.resolve({ session })
  if (resolved.mode !== tier) throw new Error(`WORKER_PERMISSION_MODE_MISMATCH: requested ${tier}, resolved ${resolved.mode}`)
  if (resolved.workspaceRoot !== cwd) throw new Error(`WORKER_PERMISSION_ROOT_MISMATCH: resolved workspace root ${JSON.stringify(resolved.workspaceRoot)} is not ${JSON.stringify(cwd)}`)
  const policy = lastApprovalPolicy(session)
  if (policy !== approvalPolicyFor(tier)) throw new Error(`WORKER_PERMISSION_APPROVAL_MISMATCH: expected ${approvalPolicyFor(tier)}, resolved ${policy ?? 'none'}`)
  return { mode: resolved.mode as WorkerPermissionTier, workspaceRoot: resolved.workspaceRoot }
}

export function prepareWorkerPermission(session: Session, cwd: string, tier: WorkerPermissionTier, sandboxPolicy: SandboxPolicyResolver): ResolvedWorkerPermission {
  setSandboxMode(session, tier)
  setApprovalPolicy(session, approvalPolicyFor(tier))
  return verifyWorkerPermission(session, cwd, tier, sandboxPolicy)
}

export function findToolCall(session: Pick<Session, 'snapshotEvents'>, callId: ToolCallId, toolName: string): BoundToolCall | undefined {
  const events = session.snapshotEvents()
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'tool/call') continue
    if (event.data.callId !== callId) continue
    if (event.data.name !== toolName) return undefined
    return { callId, name: event.data.name, arguments: event.data.arguments }
  }
  return undefined
}

export function bindManagedApproval(request: ManagedApprovalRequest): BoundManagedApproval {
  return {
    toolName: request.toolName,
    ...(request.reason === undefined ? {} : { reason: request.reason }),
    ...(request.callId === undefined ? {} : { callId: request.callId }),
    ...(request.callId === undefined ? {} : { toolCall: findToolCall(request.agent.session, request.callId, request.toolName) })
  }
}

export function installManagedApprovalGate(agentCtx: Context, agent: Agent, channel?: ManagedApprovalChannel): () => boolean {
  const answer = (request: ManagedApprovalRequest, next: () => Promise<ManagedApprovalOutcome>): ManagedApprovalOutcome | Promise<ManagedApprovalOutcome> => {
    if (request.agent !== agent) return next()
    if (channel !== undefined) return channel.handle(request, agent)
    const binding = bindManagedApproval(request)
    if (binding.callId === undefined || binding.toolCall === undefined) {
      agentCtx.logger.warn('dsh-superagent: managed worker approval for %s has no exact tool/call binding; denying', request.toolName)
      return 'rejected'
    }
    agentCtx.logger.warn('dsh-superagent: managed worker approval for %s call %s (reason: %s) denied: no managed decision channel is configured',
      request.toolName, binding.callId, request.reason ?? 'none')
    return 'rejected'
  }
  return agentCtx.on('approval/request' as never, answer as never, { prepend: true })
}

export async function installPermissionCommandDenial(agentCtx: Context): Promise<void> {
  if (agentCtx.get('commands' as never) === undefined) return
  await agentCtx.inject(['commands'], scope => {
    const commands = (scope as unknown as { commands: { register(definition: { name: string; description: string; handler: () => { kind: 'error'; text: string } }): () => void } }).commands
    commands.register({
      name: 'permission',
      description: 'Managed Worker permission is fixed for this Session',
      handler: () => ({ kind: 'error', text: MANAGED_PERMISSION_COMMAND_DENIED })
    })
  })
}

export async function installWorkerGuards(agentCtx: Context, agent: Agent, channel?: ManagedApprovalChannel): Promise<void> {
  installManagedApprovalGate(agentCtx, agent, channel)
  await installPermissionCommandDenial(agentCtx)
}

function lastApprovalPolicy(session: Pick<Session, 'snapshotEvents'>): 'ask' | 'never' | undefined {
  const events = session.snapshotEvents()
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type === 'approval/policy') return event.data.policy
  }
  return undefined
}
