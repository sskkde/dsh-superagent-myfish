/** Owner-private one-time approvals for native sandbox_permissions escalations of managed Workers. */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { dirname, isAbsolute, resolve, sep } from 'node:path'
import { KV } from '../kv.ts'
import { executionMatches, type ExecutionTier, type Ticket } from '../core/index.ts'
import type { Store } from './store.ts'
import type { Outbox } from '../core/ports.ts'
import { bindManagedApproval, type ManagedApprovalOutcome, type ManagedApprovalRequest } from './worker-permissions.ts'
import type { TierApprovalRecord } from '../router/tier-management.ts'
import { tierRank } from './local-tiers.ts'

const TTL_MS = 5 * 60 * 1000
const TIER_NAMES = new Set<ExecutionTier>(['workspace-write', 'danger-full-access'])
const TOOLS = new Set(['bash', 'write', 'edit', 'pwsh'])
const hashOf = (value: string): string => createHash('sha256').update(value).digest('hex')
const ticketOfSession = (sessionId: string): string | undefined => /^worker-([0-9a-f]{32})(?:-[0-9a-f]{32})?$/.exec(sessionId)?.[1]
const assignmentOfSession = (sessionId: string): string | undefined => /^worker-[0-9a-f]{32}-([0-9a-f]{32})$/.exec(sessionId)?.[1]

export interface ToolApprovalBrokerDeps {
  store: Pick<Store, 'get' | 'set' | 'keys' | 'atomic' | 'tickets' | 'triggers'>
  outbox: Pick<Outbox, 'send'>
  managementOwnerId: () => string
  tierRevision: () => string
  deploymentMode: () => 'local' | 'repository'
  now?: () => string
}
interface Pending { readonly record: TierApprovalRecord; resolve: (outcome: ManagedApprovalOutcome) => void }

/** Broker that turns one exact escalation request into one owner-private code and waits for its tier-code consumption. */
export class ToolApprovalBroker {
  private readonly pending = new Map<string, Pending>()
  private readonly now: () => string
  constructor(private readonly deps: ToolApprovalBrokerDeps) { this.now = deps.now ?? (() => new Date().toISOString()) }

  /** Handles one agent-scoped approval request. Never calls next: a managed Worker either gets its code path or is rejected. */
  async handle(request: ManagedApprovalRequest, agent: unknown): Promise<ManagedApprovalOutcome> {
    if (request.signal?.aborted) return 'cancelled'
    void agent
    const binding = bindManagedApproval(request)
    if (binding.callId === undefined || binding.toolCall === undefined || !TOOLS.has(request.toolName)) return 'rejected'
    const ticketId = ticketOfSession(request.agent.id)
    const assignmentId = assignmentOfSession(request.agent.id)
    if (ticketId === undefined || assignmentId === undefined) return 'rejected'
    const ticket = this.deps.store.tickets.get(ticketId)
    if (ticket === undefined || ticket.ended !== undefined || !executionMatches(ticket.execution, this.deps.deploymentMode())) return 'rejected'
    const assignment = ticket.assignments.at(-1)
    if (assignment === undefined || assignment.id !== assignmentId || assignment.state === 'ended') return 'rejected'
    let args: Record<string, unknown>
    try { const parsed = JSON.parse(binding.toolCall.arguments) as unknown; if (parsed === null || typeof parsed !== 'object') return 'rejected'; args = parsed as Record<string, unknown> } catch { return 'rejected' }
    const requested = args.sandbox_permissions
    if (typeof requested !== 'string' || !TIER_NAMES.has(requested as ExecutionTier)) return 'rejected'
    const current = (ticket.execution?.tier ?? 'read-only') as ExecutionTier
    if (tierRank(requested as ExecutionTier) <= tierRank(current)) return 'rejected'
    const justification = args.justification
    if (typeof justification !== 'string' || justification.trim() === '') return 'rejected'
    const cwd = request.agent.session.header.cwd ?? ticket.execution?.directory ?? process.cwd()
    const workdir = typeof args.workdir === 'string' && args.workdir.trim() !== '' ? args.workdir : undefined
    const filePath = typeof args.file_path === 'string' ? args.file_path : typeof args.path === 'string' ? args.path : undefined
    const target = resolve(cwd, workdir ?? (filePath === undefined ? '.' : dirname(filePath)))
    const executionRoot = ticket.execution?.directory === undefined ? undefined : resolve(ticket.execution.directory)
    if (!isAbsolute(target) || (executionRoot !== undefined && target !== executionRoot && !target.startsWith(`${executionRoot}${sep}`))) return 'rejected'
    const conversation = this.privateConversation(ticket, this.deps.managementOwnerId())
    if (conversation === undefined) return 'rejected'
    const recordId = randomUUID()
    let code = ''
    let codeHash = ''
    do { code = randomBytes(18).toString('base64url'); codeHash = hashOf(code) } while (this.deps.store.get(KV.tierApproval.request(codeHash)) !== undefined)
    const record: TierApprovalRecord = {
      id: recordId, codeHash, owner: this.deps.managementOwnerId(), conversation, scope: 'tool', tier: requested as ExecutionTier,
      tierRevision: this.deps.tierRevision(), createdAt: this.now(), expiresAt: new Date(Date.parse(this.now()) + TTL_MS).toISOString(),
      consumedAt: null, revokedAt: null, ticketId, assignmentId, ownerEpoch: ticket.assignments.findIndex(item => item.id === assignment.id) + 1,
      ...(ticket.execution?.project === undefined ? {} : { project: ticket.execution.project }), directory: target,
      toolName: request.toolName, callId: binding.callId, argsDigest: hashOf(binding.toolCall.arguments), requestedTier: requested as ExecutionTier, currentTier: current,
    }
    this.deps.store.set(KV.tierApproval.request(codeHash), record)
    const preview = request.toolName === 'bash' ? `command: ${String(args.command ?? '').slice(0, 200)}` : `path: ${filePath ?? target}`
    try { this.deps.outbox.send({ id: `tool-approval-code-${recordId}`,
      channel: { source: 'qq', thread: conversation, address: { conversation_id: conversation, kind: 'private' } }, kind: 'notice',
      text: `Tool approval code: ${code}\nScope: tool ${request.toolName} ${binding.callId}\nTicket: ${ticketId} assignment ${assignmentId} owner epoch ${record.ownerEpoch}\nCurrent tier: ${current}\nRequested tier: ${requested}\nTarget: ${target}\n${preview}\nArgs SHA-256: ${record.argsDigest}\nConfig revision: ${record.tierRevision}\nExpires: ${record.expiresAt}` })
    } catch { this.revoke(record); return 'unavailable' }
    return await this.wait(record, request.signal)
  }

  /** Called by tier `code` consumption before the code record is burned. */
  consume(record: TierApprovalRecord): { ok: true; ticketId: string; assignmentId: string; callId: string } | { ok: false; code: string } {
    const pending = this.pending.get(record.id)
    if (pending === undefined || record.ticketId === undefined || record.assignmentId === undefined || record.callId === undefined) return { ok: false, code: 'TOOL_APPROVAL_UNAVAILABLE' }
    this.pending.delete(record.id)
    pending.resolve('allowed-once')
    return { ok: true, ticketId: record.ticketId, assignmentId: record.assignmentId, callId: record.callId }
  }

  /** Cancel every waiting request of one ticket on revoke/stop/tier change; they resolve cancelled and are revoked. */
  cancelTicket(ticketId: string): void {
    for (const [id, pending] of this.pending) {
      if (pending.record.ticketId !== ticketId) continue
      this.pending.delete(id)
      this.revoke(pending.record)
      pending.resolve('cancelled')
    }
  }

  dispose(): void {
    // Lost process-memory waiters cannot be resumed; the durable code stays for the `code` command to burn as unavailable.
    for (const [id, pending] of this.pending) { this.pending.delete(id); pending.resolve('cancelled') }
  }

  private async wait(record: TierApprovalRecord, signal?: AbortSignal): Promise<ManagedApprovalOutcome> {
    return await new Promise<ManagedApprovalOutcome>(resolve => {
      let done = false
      const finish = (outcome: ManagedApprovalOutcome): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        if (this.pending.get(record.id)?.resolve === pending.resolve) this.pending.delete(record.id)
        resolve(outcome)
      }
      const abort = (): void => { this.revoke(record); finish('cancelled') }
      const pending: Pending = { record, resolve: finish }
      this.pending.set(record.id, pending)
      const timer = setTimeout(() => { this.revoke(record); finish('cancelled') }, TTL_MS)
      timer.unref?.()
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) abort()
    })
  }

  private revoke(record: TierApprovalRecord): void {
    const current = this.deps.store.get(KV.tierApproval.request(record.codeHash)) as TierApprovalRecord | undefined
    if (current === undefined || current.consumedAt !== null || current.revokedAt !== null) return
    this.deps.store.set(KV.tierApproval.request(record.codeHash), { ...current, revokedAt: this.now() })
  }

  private privateConversation(ticket: Ticket, owner: string): string | undefined {
    const trigger = this.deps.store.triggers.get(ticket.origin.triggerId)
    const channel = trigger?.channel
    if (channel?.source === 'qq' && (channel.address.kind === 'private' || channel.address.direct === 'true')
      && trigger?.actor.id === owner) {
      const conversation = channel.address.conversation_id ?? channel.address.chatId ?? channel.thread
      if (conversation !== undefined) return conversation
    }
    const privateChannel = trigger?.privateChannel
    if (privateChannel?.source === 'qq' && trigger?.actor.id === owner
      && (privateChannel.address.kind === 'private' || privateChannel.address.direct === 'true')) {
      const conversation = privateChannel.address.conversation_id ?? privateChannel.address.chatId ?? privateChannel.thread
      if (conversation !== undefined) return conversation
    }
    const managed = this.deps.store.get(KV.tierApproval.management(owner))
    if (managed !== undefined && typeof managed === 'object' && (managed as { source?: unknown }).source === 'qq') {
      const conversation = (managed as { conversation?: unknown }).conversation
      if (typeof conversation === 'string' && conversation !== '') return conversation
    }
    const records = this.deps.store.keys(KV.tierApproval.request.prefix).map(key => this.deps.store.get(key) as TierApprovalRecord | undefined)
      .filter((record): record is TierApprovalRecord => record !== undefined && record.owner === owner && record.scope !== 'tool' && record.conversation !== '')
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
    return records.at(-1)?.conversation
  }
}
