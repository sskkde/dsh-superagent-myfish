/** Owner-private one-time approvals for Worker capability bundles, isolated from every existing approval-code family. */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { KV, type ToolApprovalRequestRecord } from '../kv.ts'
import { executionMatches, type ExecutionTier } from '../core/index.ts'
import type { Outbox } from '../core/ports.ts'
import type { Store } from '../app/store.ts'
import { classifyBundleRequest, BUILT_IN_WORKER_BUNDLES, type WorkerBundlePolicyConfig } from './tool-bundle-policy.ts'

const TTL_MS = 5 * 60 * 1000
const TIER_RANK: Readonly<Record<ExecutionTier, number>> = { 'read-only': 0, 'workspace-write': 1, 'danger-full-access': 2 }
const hashOf = (code: string): string => createHash('sha256').update(code).digest('hex')
const partsOf = (text: string): string[] => text.trim().split(/\s+/).filter(Boolean)

export type ToolBundleApplyResult = { readonly ok: true; readonly rebuild?: 'partial' | 'complete' }
  | { readonly ok: false; readonly code: string }

export interface ToolBundleManagementDeps {
  readonly store: Pick<Store, 'get' | 'set' | 'keys' | 'atomic' | 'tickets' | 'settings'>
  readonly outbox: Pick<Outbox, 'send'>
  readonly managementOwnerId: () => string
  /** Authenticated QQ private conversation for the single management owner; absent means fail closed. */
  readonly managementConversation: () => string | undefined
  readonly deploymentMode: () => 'local' | 'repository'
  /** Applies the exact approved bundle set and performs the required stop/rebuild if requestedTier is wider. */
  readonly applyApproval?: (record: ToolApprovalRequestRecord, commandId: string, rebuild: boolean) => Promise<ToolBundleApplyResult> | ToolBundleApplyResult
  readonly now?: () => string
}

export interface IssueToolBundleApprovalInput {
  readonly ticketId: string
  readonly bundles: readonly string[]
  readonly reason: string
}
export type IssueToolBundleApprovalResult = { readonly ok: true; readonly record: ToolApprovalRequestRecord }
  | { readonly ok: false; readonly code: string }
export type ToolBundleManagementResult =
  | { readonly kind: 'receipt'; readonly command_id: string; readonly result: Record<string, unknown> }
  | { readonly kind: 'refused'; readonly code: string }
export interface ToolBundleManagementIntake {
  handle(input: { text: string; actorId: string; channel: 'private' | 'group'; conversationId: string; human: boolean; sourceEventRef: string }): Promise<ToolBundleManagementResult | undefined>
  /** Revokes all unused codes bound to one ticket, for ticket stop/reassignment/configuration withdrawal hooks. */
  revokeTicket(ticketId: string): number
}

function requiredTier(bundles: readonly string[], executor: WorkerBundlePolicyConfig, current: ExecutionTier): ExecutionTier {
  let result = current
  for (const id of bundles) {
    const builtin = id as keyof typeof BUILT_IN_WORKER_BUNDLES
    const custom = executor.customBundles.find(bundle => bundle.id === id)
    const minimum: ExecutionTier | undefined = Object.hasOwn(BUILT_IN_WORKER_BUNDLES, builtin)
      ? builtin === 'fs_write' || builtin === 'shell_exec' ? 'workspace-write' : 'read-only'
      : custom?.enabled ? custom.minTier : undefined
    if (minimum !== undefined && TIER_RANK[minimum] > TIER_RANK[result]) result = minimum
  }
  return result
}

function targetRefusal(deps: ToolBundleManagementDeps, record: ToolApprovalRequestRecord): string | undefined {
  const ticket = deps.store.tickets.get(record.ticketId)
  if (ticket === undefined || ticket.ended !== undefined || !executionMatches(ticket.execution, deps.deploymentMode())) return 'TOOL_TARGET_CHANGED'
  const assignment = ticket.assignments.at(-1)
  const epoch = assignment === undefined ? 0 : ticket.assignments.findIndex(item => item.id === assignment.id) + 1
  if (assignment === undefined || assignment.state === 'ended' || assignment.id !== record.assignmentId || epoch !== record.ownerEpoch) return 'TOOL_TARGET_CHANGED'
  if ((ticket.execution?.tier ?? 'read-only') !== record.currentTier || ticket.execution?.project !== record.project) return 'TOOL_TARGET_CHANGED'
  const settings = deps.store.settings().executor
  const classification = classifyBundleRequest({ bundles: record.bundles, executor: settings, project: ticket.execution?.project,
    currentTier: record.currentTier })
  if (classification.kind === 'refused') return classification.code
  if (requiredTier(record.bundles, settings, record.currentTier) !== (record.requestedTier ?? record.currentTier)) return 'TOOL_APPROVAL_POLICY_CHANGED'
  return undefined
}

/** Persist and send one hashed owner-private approval code for an explicitly owner-class bundle request. */
export function issueToolBundleApproval(deps: ToolBundleManagementDeps, input: IssueToolBundleApprovalInput): IssueToolBundleApprovalResult {
  const owner = deps.managementOwnerId().trim()
  const conversation = deps.managementConversation()?.trim()
  if (owner === '' || conversation === undefined || conversation === '') return { ok: false, code: 'TOOL_APPROVAL_CHANNEL_UNAVAILABLE' }
  if (input.bundles.length === 0 || new Set(input.bundles).size !== input.bundles.length || input.reason.trim() === '') {
    return { ok: false, code: 'TOOL_REQUEST_INVALID' }
  }
  const ticket = deps.store.tickets.get(input.ticketId)
  if (ticket === undefined || ticket.ended !== undefined || !executionMatches(ticket.execution, deps.deploymentMode())) {
    return { ok: false, code: 'TOOL_TARGET_CHANGED' }
  }
  const assignment = ticket.assignments.at(-1)
  if (assignment === undefined || assignment.state === 'ended') return { ok: false, code: 'TOOL_TARGET_CHANGED' }
  const settings = deps.store.settings().executor
  const currentTier = ticket.execution?.tier ?? 'read-only'
  const classification = classifyBundleRequest({ bundles: input.bundles, executor: settings, project: ticket.execution?.project, currentTier })
  if (classification.kind === 'refused') return { ok: false, code: classification.code }
  if (classification.kind !== 'owner') return { ok: false, code: 'TOOL_APPROVAL_NOT_REQUIRED' }
  const at = deps.now?.() ?? new Date().toISOString()
  let code = ''
  let codeHash = ''
  do {
    code = randomBytes(18).toString('base64url')
    codeHash = hashOf(code)
  } while (deps.store.get(KV.toolApproval.request(codeHash)) !== undefined)
  const requestedTier = requiredTier(input.bundles, settings, currentTier)
  const record: ToolApprovalRequestRecord = {
    id: randomUUID(), codeHash, owner, conversation, createdAt: at,
    expiresAt: new Date(Date.parse(at) + TTL_MS).toISOString(), consumedAt: null, revokedAt: null,
    ticketId: ticket.id, assignmentId: assignment.id,
    ownerEpoch: ticket.assignments.findIndex(item => item.id === assignment.id) + 1,
    bundles: [...input.bundles], reason: input.reason.trim(), currentTier,
    ...(requestedTier === currentTier ? {} : { requestedTier }),
    ...(ticket.execution?.project === undefined ? {} : { project: ticket.execution.project }),
  }
  deps.store.atomic(() => deps.store.set(KV.toolApproval.request(codeHash), record))
  try {
    deps.outbox.send({
      id: `tool-bundle-code-${record.id}`,
      channel: { source: 'qq', thread: conversation, address: { conversation_id: conversation, kind: 'private' } },
      kind: 'notice',
      text: `Worker tool approval code: ${code}\nTicket: ${record.ticketId} assignment ${record.assignmentId} owner epoch ${record.ownerEpoch}\nBundles: ${record.bundles.join(', ')}\nReason: ${record.reason}\nTier: ${record.currentTier}${record.requestedTier ? ` -> ${record.requestedTier}` : ''}\nExpires: ${record.expiresAt}\nConfirm: tool code ${code}\nCancel: tool cancel ${code}`,
    })
  } catch {
    deps.store.set(KV.toolApproval.request(codeHash), { ...record, revokedAt: deps.now?.() ?? new Date().toISOString() })
    return { ok: false, code: 'TOOL_APPROVAL_CHANNEL_UNAVAILABLE' }
  }
  return { ok: true, record }
}

/** Creates an authenticated owner-private code intake; other actors and group/synthetic messages are never consumed. */
export function createToolBundleManagementIntake(deps: ToolBundleManagementDeps): ToolBundleManagementIntake {
  const now = deps.now ?? (() => new Date().toISOString())
  const refused = (code: string): ToolBundleManagementResult => ({ kind: 'refused', code })
  const receipt = (commandId: string, result: Record<string, unknown>): ToolBundleManagementResult => ({ kind: 'receipt', command_id: commandId, result })

  function lookup(code: string, owner: string, conversation: string): ToolApprovalRequestRecord | string {
    const record = deps.store.get(KV.toolApproval.request(hashOf(code)))
    if (record === undefined || record.owner !== owner || record.conversation !== conversation) return 'TOOL_CODE_UNKNOWN'
    if (record.consumedAt !== null) return 'TOOL_CODE_CONSUMED'
    if (record.revokedAt !== null) return 'TOOL_CODE_REVOKED'
    if (Date.parse(record.expiresAt) <= Date.parse(now())) return 'TOOL_CODE_EXPIRED'
    return record
  }

  async function consume(code: string, owner: string, conversation: string, commandId: string): Promise<ToolBundleManagementResult> {
    const found = lookup(code, owner, conversation)
    if (typeof found === 'string') return refused(found)
    const record = found
    const targetError = targetRefusal(deps, record)
    if (targetError !== undefined) return refused(targetError)
    const consumedAt = now()
    const consumed = deps.store.atomic(() => {
      const current = deps.store.get(KV.toolApproval.request(record.codeHash))
      if (current === undefined || current.consumedAt !== null || current.revokedAt !== null) return false
      deps.store.set(KV.toolApproval.request(record.codeHash), { ...current, consumedAt })
      return true
    })
    if (!consumed) return refused('TOOL_CODE_CONSUMED')
    const rebuild = (record.requestedTier ?? record.currentTier) !== record.currentTier
    const applied = await deps.applyApproval?.(record, commandId, rebuild) ?? { ok: false as const, code: 'TOOL_APPROVAL_UNAVAILABLE' }
    if (!applied.ok) {
      deps.store.set(KV.toolApproval.request(record.codeHash), { ...record, consumedAt })
      return receipt(commandId, { ok: false, code: applied.code, burned: true })
    }
    return receipt(commandId, { ok: true, ticket_id: record.ticketId, assignment_id: record.assignmentId,
      bundles: record.bundles, ...(applied.rebuild === undefined ? {} : { rebuild: applied.rebuild }) })
  }

  function revoke(code: string, owner: string, conversation: string, commandId: string): ToolBundleManagementResult {
    const found = lookup(code, owner, conversation)
    if (typeof found === 'string') return refused(found)
    const record = found
    const revokedAt = now()
    const changed = deps.store.atomic(() => {
      const current = deps.store.get(KV.toolApproval.request(record.codeHash))
      if (current === undefined || current.consumedAt !== null || current.revokedAt !== null) return false
      deps.store.set(KV.toolApproval.request(record.codeHash), { ...current, revokedAt })
      return true
    })
    return changed ? receipt(commandId, { ok: true, ticket_id: record.ticketId, revoked: true }) : refused('TOOL_CODE_CONSUMED')
  }

  return {
    async handle(input) {
      const owner = deps.managementOwnerId().trim()
      if (input.channel !== 'private' || input.human !== true || owner === '' || input.actorId !== owner) return undefined
      const parts = partsOf(input.text)
      if ((parts[0] !== 'tool' && parts[0] !== 'tools') || parts.length !== 3) return undefined
      if (parts[1] === 'code') return consume(parts[2]!, owner, input.conversationId, input.sourceEventRef)
      if (parts[1] === 'cancel' || parts[1] === 'revoke') return revoke(parts[2]!, owner, input.conversationId, input.sourceEventRef)
      return undefined
    },
    revokeTicket(ticketId) {
      let revoked = 0
      const revokedAt = now()
      for (const key of deps.store.keys(KV.toolApproval.request.prefix)) {
        const record = deps.store.get(key as never) as ToolApprovalRequestRecord | undefined
        if (record === undefined || record.ticketId !== ticketId || record.consumedAt !== null || record.revokedAt !== null) continue
        deps.store.set(KV.toolApproval.request(record.codeHash), { ...record, revokedAt })
        revoked += 1
      }
      return revoked
    },
  }
}
