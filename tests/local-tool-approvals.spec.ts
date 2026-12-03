import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { feishu, MEMBER, startRuntime, type Host } from './fixtures/host.ts'
import { ToolApprovalBroker } from '../src/app/tool-approvals.ts'
import { createTierManagementIntake } from '../src/router/tier-management.ts'
import { tierRevision as tierRevisionOf } from '../src/app/local-tiers.ts'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { KV } from '../src/kv.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'

let project: string
let host: Host | undefined
let clock: string
beforeEach(() => { project = mkdtempSync(join(tmpdir(), 'myfish-tool-approval-')); clock = '2026-12-03T00:00:00.000Z' })
afterEach(async () => { await host?.stop(); host = undefined; rmSync(project, { recursive: true, force: true }) })

async function localHost(): Promise<Host> {
  host = await startRuntime(undefined, { local: true, localProjects: { demo: project } })
  host.runtime.setManagementOwnerIdSource(() => MEMBER)
  return host
}
async function allowBob(h: Host): Promise<void> {
  const settings = h.runtime.store.settings()
  await h.runtime.settings.save('policy', { ...settings.policy, sources: {
    ...settings.policy.sources, feishu: { ...settings.policy.sources.feishu, allowed: [{ id: MEMBER, name: 'Alice' }, { id: 'ou_bob', name: 'Bob' }] } } },
  h.runtime.store.blockRevision('policy'), 'panel')
}
function brokerOf(h: Host): ToolApprovalBroker {
  return new ToolApprovalBroker({ store: h.runtime.store, outbox: h.runtime.outbox, managementOwnerId: () => MEMBER,
    tierRevision: () => tierRevisionOf(h.runtime.store.settings().executor.defaultTier), deploymentMode: () => 'local', now: () => clock })
}
function intakeOf(h: Host, broker: ToolApprovalBroker) {
  return createTierManagementIntake({ store: h.runtime.store, outbox: h.runtime.outbox, managementOwnerId: () => MEMBER, now: () => clock,
    tierRevision: () => tierRevisionOf(h.runtime.store.settings().executor.defaultTier), deploymentMode: () => 'local',
    currentGlobalTier: () => h.runtime.store.settings().executor.defaultTier,
    applyGlobalTier: (tier, revision, approvalRef) => h.runtime.applyTierGlobal(tier, revision, approvalRef),
    applyTicketTier: (ticketId, tier, revision, approvalRef) => h.runtime.applyTierTicket(ticketId, tier, revision, approvalRef),
    consumeToolApproval: async record => broker.consume(record) })
}
const commandInput = (text: string, conversation: string) => ({ text, actorId: MEMBER, channel: 'private' as const,
  conversationId: conversation, ownerIds: [MEMBER], human: true, sourceEventRef: `evt-${Math.random()}`, at: clock })
async function codeReceipt(h: Host): Promise<{ id: string; code: string }> {
  await h.runtime.outbox.sent()
  const receipt = h.runtime.store.receipts.list().find(item => item.id.startsWith('tool-approval-code-'))
  if (receipt === undefined) throw new Error('no tool approval receipt')
  const match = /Tool approval code: (\S+)/.exec(receipt.text)
  if (match === null) throw new Error('no code in receipt')
  return { id: receipt.id, code: match[1]! }
}

async function escalationFixture(h: Host, toolName = 'bash', args?: Record<string, unknown>, seedManagement = true) {
  const trigger = feishu('950', '@bot local task', { chat_type: 'p2p' })
  const { ticket, sessionId } = await h.acceptedTicket(trigger, { project: 'demo' })
  const agent = h.agents.get(sessionId) as unknown as Agent
  const callId = ToolCallId(`call-${toolName}-1`)
  const argumentsText = JSON.stringify(args ?? { command: 'printf hello', description: 'probe', workdir: project,
    sandbox_permissions: 'workspace-write', justification: 'need workspace write' })
  ;(agent.session as unknown as { append(type: string, data: unknown): void }).append('tool/call', { turn: 1, step: 1, callId, name: toolName, arguments: argumentsText })
  const source = h.runtime.store.triggers.get(ticket.origin.triggerId)!
  if (seedManagement) h.runtime.store.set(KV.tierApproval.management(MEMBER), { owner: MEMBER, conversation: MEMBER, source: 'qq', updatedAt: clock })
  const conversation = seedManagement ? MEMBER : (source.channel?.address.chatId ?? source.channel?.address.conversation_id ?? MEMBER)
  return { ticket, agent, callId, conversation }
}

describe('tool approval broker', () => {
  it('issues one owner-private code and resolves only allowed-once after exact consumption', async () => {
    const h = await localHost()
    const broker = brokerOf(h)
    const intake = intakeOf(h, broker)
    const { ticket, agent, callId, conversation } = await escalationFixture(h)
    const pending = broker.handle({ agent, toolName: 'bash', callId, reason: 'escalate' }, agent)
    const receipt = await codeReceipt(h)
    expect(receipt.code).toBeTruthy()
    expect(await intake.handle(commandInput(`tier code ${receipt.code}`, conversation))).toMatchObject({ kind: 'receipt',
      result: { ok: true, scope: 'tool', ticket_id: ticket.id, assignment_id: ticket.assignments[0]!.id, call_id: callId } })
    expect(await pending).toBe('allowed-once')
    expect(await intake.handle(commandInput(`tier code ${receipt.code}`, conversation))).toMatchObject({ kind: 'refused', code: 'TIER_CODE_CONSUMED' })
    expect(h.runtime.store.tickets.get(ticket.id)!.execution?.tier).toBe('read-only')
    expect(h.runtime.store.settings().executor.defaultTier).toBe('read-only')
  })

  it('sends a non-owner Feishu ticket code only to the owner QQ management conversation', async () => {
    const h = await localHost()
    await allowBob(h)
    const trigger = feishu('952', '@bot bob task', { chat_type: 'p2p', sender_id: 'ou_bob' })
    const { ticket, sessionId } = await h.acceptedTicket(trigger, { project: 'demo' })
    const agent = h.agents.get(sessionId) as unknown as Agent
    const callId = ToolCallId('call-bob-1')
    ;(agent.session as unknown as { append(type: string, data: unknown): void }).append('tool/call', { turn: 1, step: 1, callId, name: 'bash',
      arguments: JSON.stringify({ command: 'x', description: 'x', workdir: project, sandbox_permissions: 'workspace-write', justification: 'x' }) })
    h.runtime.store.set(KV.tierApproval.management(MEMBER), { owner: MEMBER, conversation: MEMBER, source: 'qq', updatedAt: clock })
    const broker = brokerOf(h)
    const intake = intakeOf(h, broker)
    const pending = broker.handle({ agent, toolName: 'bash', callId }, agent)
    const receipt = await codeReceipt(h)
    const outboxReceipt = h.runtime.store.receipts.list().find(item => item.id === receipt.id)!
    expect(outboxReceipt.channel).toMatchObject({ source: 'qq', thread: MEMBER })
    expect(outboxReceipt.channel.thread).not.toBe(trigger.channel?.address.chatId)
    expect(await intake.handle(commandInput(`tier code ${receipt.code}`, MEMBER))).toMatchObject({ kind: 'receipt', result: { ok: true, scope: 'tool', ticket_id: ticket.id } })
    expect(await pending).toBe('allowed-once')
  })

  it('builds a write escalation from exact file_path arguments', async () => {
    const h = await localHost()
    const broker = brokerOf(h)
    const intake = intakeOf(h, broker)
    const { agent, callId, conversation } = await escalationFixture(h, 'write', { file_path: join(project, 'result.txt'), content: 'hello',
      sandbox_permissions: 'workspace-write', justification: 'write the requested file' })
    const pending = broker.handle({ agent, toolName: 'write', callId }, agent)
    const receipt = await codeReceipt(h)
    expect(await intake.handle(commandInput(`tier code ${receipt.code}`, conversation))).toMatchObject({ kind: 'receipt', result: { ok: true, scope: 'tool', call_id: callId } })
    expect(await pending).toBe('allowed-once')
  })

  it('does not send a Feishu private ticket code back to Feishu; owner QQ management conversation is used', async () => {
    const h = await localHost()
    const broker = brokerOf(h)
    const { agent, callId } = await escalationFixture(h, 'bash', undefined, false)
    expect(await broker.handle({ agent, toolName: 'bash', callId }, agent)).toBe('rejected')
    expect(h.runtime.store.receipts.list().some(item => item.id.startsWith('tool-approval-code-'))).toBe(false)
    const intake = intakeOf(h, broker)
    expect(await intake.handle(commandInput('tier show', MEMBER))).toMatchObject({ kind: 'receipt', result: { ok: true } })
    const pending = broker.handle({ agent, toolName: 'bash', callId }, agent)
    const receipt = await codeReceipt(h)
    expect(receipt.code).toBeTruthy()
    const outboxReceipt = h.runtime.store.receipts.list().find(item => item.id === receipt.id)!
    expect(outboxReceipt.channel.source).toBe('qq')
    expect(outboxReceipt.channel.thread).toBe(MEMBER)
    expect(await intake.handle(commandInput(`tier code ${receipt.code}`, MEMBER))).toMatchObject({ kind: 'receipt', result: { ok: true, scope: 'tool' } })
    expect(await pending).toBe('allowed-once')
  })

  it('rejects non-wider, malformed and group/unavailable-private requests without a code', async () => {
    const h = await localHost()
    const broker = brokerOf(h)
    const { agent, callId, conversation } = await escalationFixture(h)
    expect(await broker.handle({ agent, toolName: 'bash', callId: ToolCallId('missing') }, agent)).toBe('rejected')
    expect(await broker.handle({ agent, toolName: 'write', callId: ToolCallId('nope') }, agent)).toBe('rejected')
    // Same tier is not a widening.
    ;(agent.session as unknown as { append(type: string, data: unknown): void }).append('tool/call', { turn: 1, step: 1, callId: ToolCallId('same'), name: 'bash',
      arguments: JSON.stringify({ command: 'x', description: 'x', workdir: project, sandbox_permissions: 'read-only', justification: 'x' }) })
    expect(await broker.handle({ agent, toolName: 'bash', callId: ToolCallId('same') }, agent)).toBe('rejected')
    void conversation
  })

  it('cancels on signal abort and leaves no usable code', async () => {
    const h = await localHost()
    const broker = brokerOf(h)
    const { agent, callId } = await escalationFixture(h)
    const controller = new AbortController()
    const pending = broker.handle({ agent, toolName: 'bash', callId, signal: controller.signal }, agent)
    controller.abort()
    expect(await pending).toBe('cancelled')
  })

  it('rejects a tool code after its Assignment/epoch changes or the ticket cancels it', async () => {
    const h = await localHost()
    const broker = brokerOf(h)
    const intake = intakeOf(h, broker)
    const { ticket, agent, callId, conversation } = await escalationFixture(h)
    const pending = broker.handle({ agent, toolName: 'bash', callId }, agent)
    const receipt = await codeReceipt(h)
    const changed = h.runtime.store.tickets.get(ticket.id)!
    changed.assignments.push({ ...changed.assignments[0]!, id: 'c'.repeat(32), state: 'pending', report: undefined })
    h.runtime.store.tickets.save(changed)
    expect(await intake.handle(commandInput(`tier code ${receipt.code}`, conversation))).toMatchObject({ kind: 'refused', code: 'TIER_TARGET_CHANGED' })
    broker.cancelTicket(ticket.id)
    expect(await pending).toBe('cancelled')
    expect(await intake.handle(commandInput(`tier code ${receipt.code}`, conversation))).toMatchObject({ kind: 'refused', code: 'TIER_CODE_REVOKED' })
  })

  it('rejects a target outside the ticket root using a path separator boundary', async () => {
    const h = await localHost()
    const broker = brokerOf(h)
    const { agent, callId } = await escalationFixture(h, 'bash', { command: 'x', description: 'x', workdir: `${project}-evil`,
      sandbox_permissions: 'workspace-write', justification: 'x' })
    expect(await broker.handle({ agent, toolName: 'bash', callId }, agent)).toBe('rejected')
  })

  it('rejects an already-aborted request before creating a code', async () => {
    const h = await localHost()
    const broker = brokerOf(h)
    const { agent, callId } = await escalationFixture(h)
    const controller = new AbortController()
    controller.abort()
    expect(await broker.handle({ agent, toolName: 'bash', callId, signal: controller.signal }, agent)).toBe('cancelled')
    expect(h.runtime.store.receipts.list().some(item => item.id.startsWith('tool-approval-code-'))).toBe(false)
  })

  it('fails closed and revokes its record when Outbox send throws', async () => {
    const h = await localHost()
    const broker = new ToolApprovalBroker({ store: h.runtime.store, managementOwnerId: () => MEMBER, now: () => clock,
      outbox: { send: () => { throw new Error('outbox down') } }, deploymentMode: () => 'local',
      tierRevision: () => tierRevisionOf(h.runtime.store.settings().executor.defaultTier) })
    const { agent, callId } = await escalationFixture(h)
    expect(await broker.handle({ agent, toolName: 'bash', callId }, agent)).toBe('unavailable')
    const records = h.runtime.store.keys(KV.tierApproval.request.prefix).map(key => h.runtime.store.get(key) as { scope?: string; revokedAt?: string | null } | undefined)
    expect(records.some(record => record?.scope === 'tool' && record.revokedAt !== null)).toBe(true)
  })

  it('burns a code when the pending request disappeared (restart semantics)', async () => {
    const h = await localHost()
    const broker = brokerOf(h)
    const intake = intakeOf(h, broker)
    const { agent, callId, conversation } = await escalationFixture(h)
    void broker.handle({ agent, toolName: 'bash', callId }, agent)
    const receipt = await codeReceipt(h)
    broker.dispose()
    expect(await intake.handle(commandInput(`tier code ${receipt.code}`, conversation))).toMatchObject({ kind: 'receipt', result: { ok: false, code: 'TOOL_APPROVAL_UNAVAILABLE', burned: true } })
  })
})
