/** Authenticated owner-private tier management and one-time approval codes; never model traffic or a second ledger. */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { sep } from 'node:path'
import { KV } from '../kv.ts'
import { executionMatches } from '../core/index.ts'
import type { ChannelRef, ExecutionBackend, ExecutionTier, Ticket } from '../core/index.ts'
import type { Store } from '../app/store.ts'
import type { Outbox } from '../core/ports.ts'

export interface TierApprovalRecord {
  id: string
  codeHash: string
  owner: string
  conversation: string
  scope: 'global' | 'ticket' | 'tool'
  tier: ExecutionTier
  tierRevision: string
  createdAt: string
  expiresAt: string
  consumedAt: string | null
  revokedAt: string | null
  burnedAt?: string
  failure?: string
  ticketId?: string
  assignmentId?: string
  ownerEpoch?: number
  project?: string
  directory?: string
  toolName?: string
  callId?: string
  argsDigest?: string
  requestedTier?: ExecutionTier
  currentTier?: ExecutionTier
}

export type TierManagementResult = { kind: 'receipt'; command_id: string; result: Record<string, unknown> } | { kind: 'refused'; code: string }
export interface TierManagementIntake {
  handle(input: { text: string; actorId: string; channel: 'private' | 'group'; conversationId: string; ownerIds: readonly string[]; human: boolean; sourceEventRef: string; at: string }): Promise<TierManagementResult | undefined>
}
export type TierToolConsumeResult = { ok: true; ticketId: string; assignmentId: string; callId: string } | { ok: false; code: string }
export type TierApplyResult = { ok: true; rebuild?: 'partial' | 'complete' } | { ok: false; code: string }
export interface TierManagementDeps {
  store: Pick<Store, 'get' | 'set' | 'keys' | 'atomic' | 'tickets' | 'triggers'>
  outbox: Pick<Outbox, 'send'>
  managementOwnerId: () => string
  tierRevision: () => string
  deploymentMode: () => ExecutionBackend
  currentGlobalTier: () => ExecutionTier
  applyGlobalTier: (tier: ExecutionTier, revision: string, approvalRef: string) => Promise<TierApplyResult>
  applyTicketTier: (ticketId: string, tier: ExecutionTier, revision: string, approvalRef: string) => Promise<TierApplyResult>
  consumeToolApproval?: (record: TierApprovalRecord, commandId: string) => Promise<TierToolConsumeResult>
  now?: () => string
}

const TTL_MS = 5 * 60 * 1000
const TIERS = new Set<ExecutionTier>(['read-only', 'workspace-write', 'danger-full-access'])
const hashOf = (code: string): string => createHash('sha256').update(code).digest('hex')
const partsOf = (text: string): string[] => text.trim().split(/\s+/).filter(Boolean)

/** Creates the owner-private intake; non-owner/group/synthetic/ordinary messages return undefined. */
export function createTierManagementIntake(deps: TierManagementDeps): TierManagementIntake {
  const now = deps.now ?? (() => new Date().toISOString())
  const refused = (code: string): TierManagementResult => ({ kind: 'refused', code })
  const receipt = (commandId: string, result: Record<string, unknown>): TierManagementResult => ({ kind: 'receipt', command_id: commandId, result })

  function ticketFor(target: string, owner: string, conversation: string): Ticket | undefined {
    if (target === 'latest') {
      return deps.store.tickets.open().sort((a, b) => a.createdAt.localeCompare(b.createdAt)).reverse().find(ticket => {
        const trigger = deps.store.triggers.get(ticket.origin.triggerId)
        const channel = trigger?.channel
        return trigger?.actor.id === owner && channel?.address?.kind === 'private' && channel.address.conversation_id === conversation
      })
    }
    return deps.store.tickets.get(target)
  }

  function issue(input: { owner: string; conversation: string; scope: 'global' | 'ticket'; tier: ExecutionTier; ticket?: Ticket; commandId: string; command: string }): TierManagementResult {
    const at = now()
    const expiresAt = new Date(Date.parse(at) + TTL_MS).toISOString()
    let code = ''
    let codeHash = ''
    do {
      code = randomBytes(18).toString('base64url')
      codeHash = hashOf(code)
    } while (deps.store.get(KV.tierApproval.request(codeHash)) !== undefined)
    const assignment = input.ticket === undefined ? undefined : (input.ticket.assignments.at(-1))
    const epoch = input.ticket === undefined || assignment === undefined ? undefined : input.ticket.assignments.findIndex(item => item.id === assignment.id) + 1
    const record: TierApprovalRecord = {
      id: randomUUID(), codeHash, owner: input.owner, conversation: input.conversation, scope: input.scope,
      tier: input.tier, tierRevision: deps.tierRevision(), createdAt: at, expiresAt, consumedAt: null, revokedAt: null,
      ...(input.ticket === undefined ? {} : { ticketId: input.ticket.id,
        ...(assignment === undefined ? {} : { assignmentId: assignment.id, ownerEpoch: epoch }),
        ...(input.ticket.execution?.project === undefined ? {} : { project: input.ticket.execution.project }),
        ...(input.ticket.execution?.directory === undefined ? {} : { directory: input.ticket.execution.directory }) }),
    }
    deps.store.set(KV.tierApproval.request(codeHash), record)
    const channel: ChannelRef = { source: 'qq', thread: input.conversation, address: { conversation_id: input.conversation, kind: 'private' } }
    const target = input.scope === 'global' ? 'global' : `ticket ${input.ticket!.id} assignment ${assignment?.id ?? 'none'} owner epoch ${epoch ?? 'none'} project ${record.project ?? '—'}`
    deps.outbox.send({
      id: `tier-code-${record.id}`,
      channel,
      kind: 'notice',
      text: `Tier approval code: ${code}\nScope: ${target}\nTier: ${input.tier}\nConfig revision: ${record.tierRevision}\nExpires: ${expiresAt}`,
    })
    return receipt(input.commandId, { ok: true, scope: input.scope, tier: input.tier, tier_revision: record.tierRevision,
      ...(input.ticket === undefined ? {} : { ticket_id: input.ticket.id, assignment_id: assignment?.id, owner_epoch: epoch,
        project: record.project, directory: record.directory }), code_sent: true })
  }

  async function consume(input: { code: string; owner: string; conversation: string; commandId: string }): Promise<TierManagementResult> {
    const codeHash = hashOf(input.code)
    const key = KV.tierApproval.request(codeHash)
    const record = deps.store.get(key) as TierApprovalRecord | undefined
    if (record === undefined || record.owner !== input.owner || record.conversation !== input.conversation) return refused('TIER_CODE_UNKNOWN')
    if (record.consumedAt !== null) return refused('TIER_CODE_CONSUMED')
    if (record.revokedAt !== null) return refused('TIER_CODE_REVOKED')
    if (Date.parse(record.expiresAt) <= Date.parse(now())) return refused('TIER_CODE_EXPIRED')
    if (record.tierRevision !== deps.tierRevision()) return refused('TIER_CONFIGURATION_CHANGED')
    if (record.scope === 'ticket' || record.scope === 'tool') {
      const ticket = record.ticketId === undefined ? undefined : deps.store.tickets.get(record.ticketId)
      if (ticket === undefined || ticket.ended !== undefined || !executionMatches(ticket.execution, deps.deploymentMode())) return refused('TIER_TARGET_CHANGED')
      const assignment = ticket.assignments.at(-1)
      const epoch = assignment === undefined ? 0 : ticket.assignments.findIndex(item => item.id === assignment.id) + 1
      if (record.assignmentId !== assignment?.id || record.ownerEpoch !== epoch) return refused('TIER_TARGET_CHANGED')
      if (record.scope === 'ticket' && (record.project !== ticket.execution?.project || record.directory !== ticket.execution?.directory)) return refused('TIER_TARGET_CHANGED')
      const executionRoot = ticket.execution?.directory === undefined ? undefined : ticket.execution.directory.endsWith(sep) ? ticket.execution.directory.slice(0, -1) : ticket.execution.directory
      if (record.scope === 'tool' && (record.directory === undefined || executionRoot === undefined || !(record.directory === executionRoot || record.directory.startsWith(`${executionRoot}${sep}`)))) return refused('TIER_TARGET_CHANGED')
    }
    const consumedAt = now()
    const consumed = deps.store.atomic(() => {
      const current = deps.store.get(key) as TierApprovalRecord | undefined
      if (current === undefined || current.consumedAt !== null || current.revokedAt !== null) return false
      deps.store.set(key, { ...current, consumedAt })
      return true
    })
    if (!consumed) return refused('TIER_CODE_CONSUMED')
    if (record.scope === 'tool') {
      const applied = await deps.consumeToolApproval?.(record, input.commandId) ?? { ok: false as const, code: 'TOOL_APPROVAL_UNAVAILABLE' }
      if (!applied.ok) {
        deps.store.set(key, { ...record, consumedAt, burnedAt: now(), failure: applied.code })
        return receipt(input.commandId, { ok: false, code: applied.code, burned: true })
      }
      return receipt(input.commandId, { ok: true, scope: 'tool', ticket_id: applied.ticketId, assignment_id: applied.assignmentId, call_id: applied.callId })
    }
    const applied = record.scope === 'global'
      ? await deps.applyGlobalTier(record.tier, record.tierRevision, record.id)
      : await deps.applyTicketTier(record.ticketId!, record.tier, record.tierRevision, record.id)
    if (!applied.ok) {
      deps.store.set(key, { ...record, consumedAt, burnedAt: now(), failure: applied.code })
      return receipt(input.commandId, { ok: false, code: applied.code, burned: true })
    }
    return receipt(input.commandId, { ok: true, scope: record.scope, tier: record.tier, ...(applied.rebuild === undefined ? {} : { rebuild: applied.rebuild }) })
  }

  return {
    async handle(input) {
      const manager = deps.managementOwnerId().trim()
      if (input.channel !== 'private' || input.human !== true || manager === '' || input.actorId !== manager) return undefined
      const parts = partsOf(input.text)
      if (parts[0] !== 'tier') return undefined
      deps.store.set(KV.tierApproval.management(manager), { owner: manager, conversation: input.conversationId, source: 'qq', updatedAt: now() })
      if (parts.length === 2 && parts[1] === 'show') {
        return receipt(input.sourceEventRef, { ok: true, global_tier: deps.currentGlobalTier(), tier_revision: deps.tierRevision() })
      }
      if (parts[1] === 'global') {
        if (parts.length !== 3 || !TIERS.has(parts[2] as ExecutionTier)) return refused('TIER_INVALID_COMMAND')
        return issue({ owner: manager, conversation: input.conversationId, scope: 'global', tier: parts[2] as ExecutionTier, commandId: input.sourceEventRef, command: 'global' })
      }
      if (parts[1] === 'ticket') {
        if (parts.length !== 4 || !TIERS.has(parts[3] as ExecutionTier)) return refused('TIER_INVALID_COMMAND')
        const ticket = ticketFor(parts[2]!, manager, input.conversationId)
        if (ticket === undefined || ticket.ended !== undefined) return refused('TIER_TICKET_NOT_FOUND')
        if (!executionMatches(ticket.execution, deps.deploymentMode())) return refused('TIER_TARGET_CHANGED')
        if (ticket.assignments.at(-1)?.state === 'ended') return refused('TIER_NO_ASSIGNMENT')
        return issue({ owner: manager, conversation: input.conversationId, scope: 'ticket', tier: parts[3] as ExecutionTier, ticket, commandId: input.sourceEventRef, command: 'ticket' })
      }
      if (parts[1] === 'code') {
        if (parts.length !== 3) return refused('TIER_INVALID_COMMAND')
        return consume({ code: parts[2]!, owner: manager, conversation: input.conversationId, commandId: input.sourceEventRef })
      }
      return refused('TIER_INVALID_COMMAND')
    },
  }
}
