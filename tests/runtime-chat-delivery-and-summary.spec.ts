/**
 * T06 (docs #58 / #59): chat-first delivery, silent sealing, zero-Worker `deliver_artifact`, the per-audience recent
 * ticket-summary window and `read_ticket_report`, plus the reusable Brain auxiliary-tool guard.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { key, type ChannelRef, type OutboundMessage, type Ticket, type Trigger } from '../src/core/index.ts'
import { KV, type RecentTicketSummaryRecord } from '../src/kv.ts'
import { qqSourceKind, type QqBridgeFileResult, type QqBridgeSendResult } from '../src/channel/qq-channel.ts'
import type { ArtifactManifestV1 } from '../src/app/artifacts.ts'
import { SettingsSchema } from '../src/policy.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

let h: Host | undefined
afterEach(async () => {
  if (h !== undefined) {
    const host = h
    // Settle any still-open role turns so their idle watchdog timers are cleared before shutdown.
    for (let round = 0; round < 6; round += 1) {
      const running = [...host.agents.entries()].filter(([id, agent]) => id.startsWith('role-') && agent.status !== 'idle')
      if (running.length === 0) break
      for (const [, agent] of running) agent.status = 'idle'
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    await new Promise(resolve => setTimeout(resolve, 20))
    await host.stop()
    h = undefined
  }
  vi.restoreAllMocks()
})

const OWNER = '10001'
const OTHER = '10002'
const GROUP = '20001'
const T0 = '2026-12-28T00:00:00.000Z'
const LOGICAL_PRIVATE = `brain:private:${OWNER}`
const LOGICAL_GROUP = `brain:group:${GROUP}`

const privateChannel = (owner = OWNER): ChannelRef => ({ source: 'qq', thread: owner, address: { conversation_id: owner, kind: 'private' } })
const groupChannel = (): ChannelRef => ({ source: 'qq', thread: GROUP, address: { conversation_id: GROUP, kind: 'group' } })

const roleCore = (input: { role: 'brain' | 'dialogue'; audience: 'group' | 'private' | 'task'; at: string; basePromptOverride?: string }) => ({
  revision: `core-${input.role}-${input.audience}`,
  personaRevision: 'p1', diaryRevision: 'd1', moodRevision: 'm1', moodAsOf: null as string | null,
  audience: input.audience === 'group' ? 'group' as const : input.audience === 'private' ? 'owner_private' as const : 'task_private' as const,
  diary: [], sections: [{ id: 'identity', text: input.basePromptOverride ?? 'base role prompt' }],
})
const setRoleCore = (host: Host): void => {
  host.runtime.setCoreSource(() => ({ revision: 'stub-core', snapshot: roleCore,
    management: { parse: () => ({ ok: false as const, code: 'NOT_A_COMMAND' }), execute: async () => ({ ok: false as const, code: 'NOT_A_COMMAND' }) } }))
}
const until = async (predicate: () => boolean): Promise<void> => { await vi.waitFor(() => { expect(predicate()).toBe(true) }, { timeout: 5_000, interval: 20 }) }
const traces = (host: Host, kind: string) => host.runtime.store.keys('myfish:router:trace:')
  .map(keyName => host.runtime.store.get<Record<string, unknown>>(keyName))
  .filter((entry): entry is Record<string, unknown> => entry?.kind === kind)

async function makeHost(): Promise<Host> {
  const host = await startRuntime(undefined, { local: true })
  setRoleCore(host)
  host.runtime.setManagementOwnerIdSource(() => OWNER)
  host.runtime.setChannelPolicySource(() => ({ owner_ids: [OWNER], allowed_groups: [GROUP] }))
  const settings = host.runtime.store.settings()
  host.runtime.store.saveSettings(SettingsSchema.parse({ ...settings,
    policy: { ...settings.policy, sources: { ...settings.policy.sources, qq: { allowed: [{ id: OWNER, name: 'Owner' }, { id: OTHER, name: 'Other' }] } } } }))
  return host
}

function qqTrigger(id: string, text: string, channel: ChannelRef, actorId = OWNER, meta: Record<string, unknown> = {}): Trigger {
  return {
    id, source: 'qq', threads: [{ source: 'qq', id: channel.thread }], actor: { source: 'qq', id: actorId },
    human: true, addressed: channel.address.kind === 'private' ? 'direct' : 'mention', at: T0, text, channel,
    meta: { event_key: id, injected: false, replayed: false,
      audience: channel.address.kind === 'private' ? { kind: 'owner_private' } : { kind: 'group' }, ...meta },
  }
}

interface TicketSeed {
  id: string
  title?: string
  deliveryMode?: 'chat' | 'file'
  channel: ChannelRef
  taskChannel?: ChannelRef
  report?: { state?: 'ready' | 'blocked'; summary?: string; body?: string; artifacts?: { relative_name: string; mime: string }[]; kind?: 'result' | 'status_only' }
}

function seedTicket(host: Host, seed: TicketSeed): { ticket: Ticket; origin: Trigger } {
  const origin = qqTrigger(`origin-${seed.id}`, 'origin task', seed.channel)
  host.runtime.store.triggers.save(origin)
  const assignmentId = `assignment-${seed.id}`
  const report = seed.report === undefined ? undefined : {
    state: seed.report.state ?? 'ready', summary: seed.report.summary ?? 'done', at: T0, revision: 1,
    ...(seed.report.body !== undefined || seed.report.artifacts !== undefined || seed.report.kind !== undefined ? {
      document: { kind: seed.report.kind ?? 'result', body: seed.report.body ?? '', artifacts: seed.report.artifacts ?? [] },
    } : {}),
  }
  const ticket = {
    id: seed.id, title: seed.title ?? `Ticket ${seed.id}`, decisionId: `decision-${seed.id}`,
    mandate: { strength: 'explicit' as const, policyVersion: 'p1', basis: { via: 'addressed' as const, addressed: 'direct' as const },
      actor: { source: 'qq', id: OWNER }, scope: `qq:${seed.channel.address.kind}:${seed.channel.thread}` },
    channels: [seed.channel],
    assignments: [{ id: assignmentId, state: 'ended' as const, createdAt: T0, startedAt: T0, endedAt: T0, mode: 'delegated' as const,
      ...(report === undefined ? {} : { report }) }],
    inputs: [], undelivered: [], createdAt: T0, updatedAt: T0,
    origin: { triggerId: origin.id, triggerIds: [origin.id] }, ledgerRevision: 1,
    ...(seed.taskChannel === undefined ? {} : { taskChannel: seed.taskChannel }),
    ...(seed.deliveryMode === undefined ? {} : { deliveryMode: seed.deliveryMode }),
    ended: { at: T0, by: 'executor' as const, outcome: 'completed' as const },
    execution: { backend: 'local' as const, project: 'general', directory: '/opt/example/general', tier: 'read-only' as const,
      baseTier: 'read-only' as const, tierSource: 'global' as const, tierRevision: 't', projectRevision: 'p', name: 'general', assignment: '' },
  } as unknown as Ticket
  host.runtime.store.tickets.save(ticket)
  return { ticket, origin }
}

function seedSealedArtifact(host: Host, ticket: Ticket, body: string, options: { filename?: string } = {}): {
  manifestId: string; manifestRevision: number; filename: string; bytes: number; packageSha256: string
} {
  const assignment = ticket.assignments.at(-1)!
  const hash = createHash('sha256').update(body).digest('hex')
  const bytes = Buffer.byteLength(body)
  const manifestId = `manifest-${ticket.id}`
  const filename = options.filename ?? `task-${ticket.id}-r1.md`
  const manifest: ArtifactManifestV1 = {
    schema_version: 1, manifest_id: manifestId, manifest_revision: 1, ticket_id: ticket.id,
    origin: { kind: 'execution_report', execution: { ticketId: ticket.id, assignmentId: assignment.id, ownerEpoch: 1 },
      report_revision: assignment.report?.revision ?? 1 },
    subject_id: ticket.id, audience: 'owner_private',
    entries: [{ artifact_id: `entry-${ticket.id}`, artifact_revision: 1, relative_name: 'report.md', mime: 'text/markdown',
      bytes, sha256: hash, source_refs: [] }],
    manifest_sha256: 'a'.repeat(64), created_at: T0,
  }
  host.runtime.store.set(KV.artifacts.manifest(manifestId), manifest)
  host.runtime.store.set(KV.artifacts.publication(manifestId), { manifest_id: manifestId, state: 'ready', at: T0 })
  host.runtime.store.set(KV.artifacts.package(manifestId), {
    package_artifact_id: key('artifact-package', manifestId), sha256: hash, bytes, filename, mime: 'text/markdown',
  })
  mkdirSync(join(host.directory, 'artifacts', 'content'), { recursive: true })
  writeFileSync(join(host.directory, 'artifacts', 'content', hash), body)
  return { manifestId, manifestRevision: 1, filename, bytes, packageSha256: hash }
}

interface BrainPrompt { session: string; prompt: string }
function brainPrompt(host: Host, triggerId: string): BrainPrompt | undefined {
  const call = host.deliveries.mock.calls.map(([item]) => item)
    .filter(item => item.sessionId.startsWith('role-') && item.text.includes('Only decide listed trigger cards') && item.text.includes(triggerId))
    .at(-1)
  return call === undefined ? undefined : { session: call.sessionId, prompt: call.text }
}
async function startBrain(host: Host, trigger: Trigger): Promise<BrainPrompt> {
  host.runtime.receive(trigger)
  host.runtime.afterReceive(trigger, { action: 'brain', reason: 'ADDRESSED', ticketId: null, needsClarification: false })
  await until(() => brainPrompt(host, trigger.id) !== undefined)
  return brainPrompt(host, trigger.id)!
}
const endBrain = (host: Host, session: string): void => { host.agents.get(session)!.status = 'idle' }

const runtimeInternals = (host: Host) => host.runtime as unknown as {
  onArtifactPublished(info: { ticketId: string; manifestId: string; manifestRevision: number; filename: string; bytes: number; packageSha256: string }): void
  recordRecentTicketSummary(ticket: Ticket, channel: ChannelRef, state: RecentTicketSummaryRecord['deliveryState'],
    input: { summary: string; filename?: string; completedAt?: string }): void
  brainDispatchLimit(logicalSessionId: string): number
  reserveDispatch(logicalSessionId: string, toolName?: string): boolean | string
  budget(logicalSessionId: string): { dispatches: number; auxDispatches: number; auxEnabled: boolean; startedAt: number; argsDigest: string; epoch: number }
  brainJobs: Map<string, unknown>
  outbox: { send(message: OutboundMessage): void; sent(): Promise<void> }
}

/** Register a test QQ SourceKind so the Outbox can durably settle ticket-bound sends. */
function registerQqKind(host: Host, options: {
  text?: () => Promise<QqBridgeSendResult>
  file?: () => Promise<QqBridgeFileResult>
} = {}): void {
  host.runtime.sources.register(qqSourceKind({
    sendViaBridge: async () => options.text?.() ?? { status: 'sent' as const, message_id: 'TXT-1' },
    ...(options.file === undefined ? {} : { sendViaBridgeFile: async () => options.file!() }),
    fileCapabilities: () => host.runtime.store.get(KV.channel.capability('qq')),
    policy: () => ({ owner_ids: [OWNER], allowed_groups: [GROUP] }),
  }) as never)
}

/** Drive the Brain result_delivery callback and its Dialogue relay so a real Outbox text receipt settles. */
async function driveShortResult(host: Host, ticketId: string, text: string): Promise<void> {
  await until(() => host.deliveries.mock.calls.some(([call]) => call.sessionId.startsWith('role-')
    && call.text.includes('result_text') && call.text.includes(text)))
  const brainCall = host.deliveries.mock.calls.map(([call]) => call)
    .find(call => call.sessionId.startsWith('role-') && call.text.includes('result_text') && call.text.includes(text))!
  await host.runTool(brainCall.sessionId, 'brain_progress_notify', { event_id: `result:${ticketId}:1`, action: 'notify' })
  host.agents.get(brainCall.sessionId)!.status = 'idle'
  await until(() => host.deliveries.mock.calls.some(([call]) => call.sessionId.startsWith('role-')
    && call.text.includes('本轮是任务结果交付') && call.text.includes(text)))
  const dialogueCall = host.deliveries.mock.calls.map(([call]) => call)
    .find(call => call.sessionId.startsWith('role-') && call.text.includes('本轮是任务结果交付') && call.text.includes(text))!
  expect(await host.runTool(dialogueCall.sessionId, 'send_bubble', { text })).toMatchObject({ ok: true })
  expect(await host.runTool(dialogueCall.sessionId, 'finish_turn', { mode: 'done' })).toMatchObject({ ok: true })
  host.agents.get(dialogueCall.sessionId)!.status = 'idle'
}

function approvalTrigger(id: string): Trigger {
  const channel = privateChannel(OWNER)
  return qqTrigger(`approve-${id}`, `批准 ${id}`, channel, OWNER, {
    audience: { kind: 'owner_private' }, approval: { id, decision: 'approve' },
  })
}
function storeApprovalIngress(host: Host, trigger: Trigger): void {
  host.runtime.store.triggers.save(trigger)
  host.runtime.store.channelReceive.put({ event_key: trigger.id, payload_sha256: 'd'.repeat(64), args_digest: '',
    trigger_id: trigger.id, audience: { kind: 'owner_private' }, received_at_ms: Date.parse(T0) })
}

/** Seed a file-mode ticket, enable the QQ file capability and issue its approval card. */
async function prepareFileApproval(host: Host, id: string,
  sendFile: () => Promise<QqBridgeFileResult>): Promise<{ ticket: Ticket; approvalId: string }> {
  host.runtime.setQqFileCapabilityTransport({
    probe: async () => ({ ok: true, connected: true, routerOnly: true, modes: ['inline_base64', 'local_path'],
      maxInlineBytes: 5 * 1024 * 1024, maxFileBytes: 50 * 1024 * 1024, implementation: 'test-bridge' }),
    sendFile,
  })
  expect(await host.runtime.setQqFileCapabilityEnabled(true)).toMatchObject({ ok: true, enabled: true })
  registerQqKind(host, { file: sendFile })
  const channel = privateChannel()
  const longBody = '结论：周报已生成。' + '详细内容。'.repeat(300)
  const { ticket } = seedTicket(host, { id, title: 'Weekly report', deliveryMode: 'file', channel,
    report: { summary: '结论：周报已生成，详见文件。', body: longBody } })
  const sealed = seedSealedArtifact(host, ticket, longBody)
  runtimeInternals(host).onArtifactPublished({ ticketId: ticket.id, ...sealed })
  await until(() => host.deliveries.mock.calls.some(([call]) => call.sessionId.startsWith('role-')
    && call.text.includes('result_text') && call.text.includes('周报已生成')))
  const approvalId = host.runtime.store.keys(KV.approvals.request.prefix)[0]!.slice(KV.approvals.request.prefix.length)
  return { ticket, approvalId }
}

describe('chat-first delivery and silent sealing (#58)', () => {
  it('default chat short result goes through result_delivery and marks chat_delivered only after the Outbox settles sent', async () => {
    const host = await makeHost(); h = host
    registerQqKind(host)
    const channel = privateChannel()
    const { ticket } = seedTicket(host, { id: 'chat-short', channel, report: { summary: '结论：设备运行正常。', body: '结论：设备运行正常。' } })
    const sealed = seedSealedArtifact(host, ticket, '结论：设备运行正常。')
    runtimeInternals(host).onArtifactPublished({ ticketId: ticket.id, ...sealed })
    // Submission records only `queued`: no durable receipt has settled yet.
    expect(host.runtime.store.get<RecentTicketSummaryRecord[]>(KV.router.recentTicketSummaries(LOGICAL_PRIVATE))?.[0])
      .toMatchObject({ ticketId: ticket.id, deliveryState: 'queued' })
    expect(host.runtime.store.receipts.list(ticket.id).filter(receipt => receipt.artifact !== undefined)).toHaveLength(0)
    expect(host.runtime.store.receipts.list(ticket.id).some(receipt => receipt.text.includes('封存文件待一次性发送批准'))).toBe(false)
    expect(traces(host, 'file-approval-gated')).toHaveLength(0)
    // Only the Outbox durable `sent` receipt advances the summary.
    await driveShortResult(host, ticket.id, '结论：设备运行正常。')
    await until(() => host.runtime.store.get<RecentTicketSummaryRecord[]>(KV.router.recentTicketSummaries(LOGICAL_PRIVATE))?.[0]
      ?.deliveryState === 'chat_delivered')
  })

  it('default chat long result speaks a <=1000 sanitized summary, silently seals the artifact and never issues an approval', async () => {
    const host = await makeHost(); h = host
    const channel = privateChannel()
    const apiKey = ['sk', 'demo0123456789'].join('-')
    const summary = `结论：设备运行正常，令牌 ${apiKey}，配置 /opt/example/app.json。`
    const longBody = '结论：设备运行正常。' + '详细分析内容。'.repeat(240)
    const { ticket } = seedTicket(host, { id: 'chat-long', title: 'Long report', channel,
      report: { summary, body: longBody } })
    const sealed = seedSealedArtifact(host, ticket, longBody)
    runtimeInternals(host).onArtifactPublished({ ticketId: ticket.id, ...sealed })
    await until(() => host.deliveries.mock.calls.some(([call]) => call.sessionId.startsWith('role-') && call.text.includes('result_text')
      && call.text.includes('设备运行正常')))
    const prompt = host.deliveries.mock.calls.map(([call]) => call.text)
      .find(text => text.includes('"result_delivery":true') && text.includes('设备运行正常'))!
    expect(prompt).toContain('[redacted]')
    expect(prompt).toContain('[path]')
    expect(prompt).not.toContain(apiKey)
    expect(prompt).not.toContain('/opt/example')
    expect(prompt.length).toBeLessThan(4_000)
    expect(host.runtime.store.receipts.list(ticket.id).filter(receipt => receipt.artifact !== undefined)).toHaveLength(0)
    expect(host.runtime.store.receipts.list(ticket.id).some(receipt => receipt.text.includes('封存文件待一次性发送批准'))).toBe(false)
    expect(host.runtime.store.get(`myfish:file-gated:${ticket.id}`)).toBeUndefined()
    expect(traces(host, 'file-approval-gated').filter(entry => entry.ticketId === ticket.id)).toHaveLength(0)
    expect(traces(host, 'chat-silent-seal').some(entry => entry.ticketId === ticket.id)).toBe(true)
    // The text marker suppresses any status_only placeholder and terminal file notice for this ticket.
    expect(host.runtime.store.get(`myfish:text-delivery:${ticket.id}`)).toBeDefined()
    const recent = host.runtime.store.get<RecentTicketSummaryRecord[]>(KV.router.recentTicketSummaries(LOGICAL_PRIVATE))?.[0]
    expect(recent).toMatchObject({ ticketId: ticket.id, deliveryState: 'sealed_silent', filename: sealed.filename })
    expect(recent!.summary).toContain('[redacted]')
    expect(recent!.summary).not.toContain(apiKey)
  })

  it('default chat workspace attachment still uses result_delivery and never mints a file approval', async () => {
    const host = await makeHost(); h = host
    const channel = privateChannel()
    const { ticket } = seedTicket(host, { id: 'chat-attach', title: 'Attachment result', channel,
      report: { summary: '结论：周报附件已生成。', body: '结论：周报附件已生成。',
        artifacts: [{ relative_name: 'weekly.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }] } })
    const sealed = seedSealedArtifact(host, ticket, '结论：周报附件已生成。')
    runtimeInternals(host).onArtifactPublished({ ticketId: ticket.id, ...sealed })
    await until(() => host.deliveries.mock.calls.some(([call]) => call.sessionId.startsWith('role-') && call.text.includes('result_text')
      && call.text.includes('周报附件已生成')))
    expect(host.runtime.store.receipts.list(ticket.id).filter(receipt => receipt.artifact !== undefined)).toHaveLength(0)
    expect(host.runtime.store.receipts.list(ticket.id).some(receipt => receipt.text.includes('封存文件待一次性发送批准'))).toBe(false)
    expect(host.runtime.store.get(`myfish:file-gated:${ticket.id}`)).toBeUndefined()
    expect(traces(host, 'chat-silent-seal').some(entry => entry.ticketId === ticket.id && entry.attachments === 1)).toBe(true)
    expect(host.runtime.store.get<RecentTicketSummaryRecord[]>(KV.router.recentTicketSummaries(LOGICAL_PRIVATE))?.[0])
      .toMatchObject({ ticketId: ticket.id, deliveryState: 'sealed_silent' })
  })

  it('file mode issues one approval and only the Outbox sent receipt advances the summary to file_sent', async () => {
    const host = await makeHost(); h = host
    host.runtime.setQqFileCapabilityTransport({
      probe: async () => ({ ok: true, connected: true, routerOnly: true, modes: ['inline_base64', 'local_path'],
        maxInlineBytes: 5 * 1024 * 1024, maxFileBytes: 50 * 1024 * 1024, implementation: 'test-bridge' }),
      sendFile: async () => ({ status: 'sent' as const, file_id: 'file-1' }),
    })
    expect(await host.runtime.setQqFileCapabilityEnabled(true)).toMatchObject({ ok: true, enabled: true })
    registerQqKind(host, { file: async () => ({ status: 'sent' as const, file_id: 'file-1' }) })
    const channel = privateChannel()
    const summary = '结论：周报已生成，详见文件。'
    const longBody = '结论：周报已生成。' + '详细内容。'.repeat(300)
    const { ticket } = seedTicket(host, { id: 'file-on', title: 'Weekly report', deliveryMode: 'file', channel,
      report: { summary, body: longBody } })
    const sealed = seedSealedArtifact(host, ticket, longBody)
    runtimeInternals(host).onArtifactPublished({ ticketId: ticket.id, ...sealed })
    expect(host.runtime.store.receipts.list(ticket.id).some(receipt => receipt.text.includes('封存文件待一次性发送批准'))).toBe(true)
    expect(host.runtime.store.get<RecentTicketSummaryRecord[]>(KV.router.recentTicketSummaries(LOGICAL_PRIVATE))?.[0])
      .toMatchObject({ ticketId: ticket.id, deliveryState: 'file_approval_sent', filename: sealed.filename })
    await until(() => host.deliveries.mock.calls.some(([call]) => call.sessionId.startsWith('role-') && call.text.includes('result_text')
      && call.text.includes('周报已生成')))
    const approvalId = host.runtime.store.keys(KV.approvals.request.prefix)[0]!.slice(KV.approvals.request.prefix.length)
    const approval = approvalTrigger(approvalId)
    storeApprovalIngress(host, approval)
    host.runtime.afterReceive(approval, { action: 'dialogue', reason: 'chat', ticketId: null, needsClarification: false })
    // Consuming the approval only queues the one durable file intent.
    expect(host.runtime.store.get<RecentTicketSummaryRecord[]>(KV.router.recentTicketSummaries(LOGICAL_PRIVATE))?.[0])
      .toMatchObject({ ticketId: ticket.id, deliveryState: 'queued', filename: sealed.filename })
    expect(host.runtime.store.receipts.get(approvalId)?.artifact).toBeDefined()
    // The trusted file receipt (real file_id) advances it to file_sent.
    await until(() => host.runtime.store.get<RecentTicketSummaryRecord[]>(KV.router.recentTicketSummaries(LOGICAL_PRIVATE))?.[0]
      ?.deliveryState === 'file_sent')
    expect(host.runtime.store.receipts.get(approvalId)?.status).toBe('sent')
  })

  it('maps a file-mode Outbox unknown receipt to delivery_unknown without resending', async () => {
    const host = await makeHost(); h = host
    let sends = 0
    const { ticket, approvalId } = await prepareFileApproval(host, 'file-unknown', async () => {
      sends += 1
      return { status: 'unknown' as const, reason: 'upload timeout' }
    })
    const approval = approvalTrigger(approvalId)
    storeApprovalIngress(host, approval)
    host.runtime.afterReceive(approval, { action: 'dialogue', reason: 'chat', ticketId: null, needsClarification: false })
    expect(host.runtime.store.get<RecentTicketSummaryRecord[]>(KV.router.recentTicketSummaries(LOGICAL_PRIVATE))?.[0])
      .toMatchObject({ ticketId: ticket.id, deliveryState: 'queued' })
    await until(() => host.runtime.store.get<RecentTicketSummaryRecord[]>(KV.router.recentTicketSummaries(LOGICAL_PRIVATE))?.[0]
      ?.deliveryState === 'delivery_unknown')
    await runtimeInternals(host).outbox.sent()
    expect(sends).toBe(1)
    expect(host.runtime.store.deliveries.get(approvalId)?.state).toBe('unknown')
  })

  it('reconciles a file-mode unknown receipt via trusted evidence and advances the summary to file_sent', async () => {
    const host = await makeHost(); h = host
    let sends = 0
    const { ticket, approvalId } = await prepareFileApproval(host, 'file-reconciled', async () => {
      sends += 1
      return { status: 'unknown' as const, reason: 'upload timeout' }
    })
    const approval = approvalTrigger(approvalId)
    storeApprovalIngress(host, approval)
    host.runtime.afterReceive(approval, { action: 'dialogue', reason: 'chat', ticketId: null, needsClarification: false })
    await until(() => host.runtime.store.get<RecentTicketSummaryRecord[]>(KV.router.recentTicketSummaries(LOGICAL_PRIVATE))?.[0]
      ?.deliveryState === 'delivery_unknown')
    await runtimeInternals(host).outbox.sent()
    expect(sends).toBe(1)
    // A trusted file action confirmation reconciles the unknown submit without resending.
    expect(host.runtime.outbox.reconcile(approvalId, {
      kind: 'file_action_ack', fileId: 'FILE-RECONCILED-1', verifiedVia: 'file_id_recheck',
    })).toEqual({ ok: true, outcome: 'sent' })
    expect(host.runtime.store.get<RecentTicketSummaryRecord[]>(KV.router.recentTicketSummaries(LOGICAL_PRIVATE))?.[0])
      .toMatchObject({ ticketId: ticket.id, deliveryState: 'file_sent' })
    expect(host.runtime.store.receipts.get(approvalId)?.status).toBe('sent')
    expect(sends).toBe(1)
  })

  it('maps a file-mode non-retryable pre-submit refusal to delivery_failed without burning retries', async () => {
    const host = await makeHost(); h = host
    let sends = 0
    const { ticket, approvalId } = await prepareFileApproval(host, 'file-refused', async () => {
      sends += 1
      return { status: 'failed' as const, provably_not_submitted: true, retryable: false,
        code: 'HOST_CAPABILITY_REQUIRED', reason: 'host capability required' }
    })
    const approval = approvalTrigger(approvalId)
    storeApprovalIngress(host, approval)
    host.runtime.afterReceive(approval, { action: 'dialogue', reason: 'chat', ticketId: null, needsClarification: false })
    expect(host.runtime.store.get<RecentTicketSummaryRecord[]>(KV.router.recentTicketSummaries(LOGICAL_PRIVATE))?.[0])
      .toMatchObject({ ticketId: ticket.id, deliveryState: 'queued' })
    await until(() => host.runtime.store.get<RecentTicketSummaryRecord[]>(KV.router.recentTicketSummaries(LOGICAL_PRIVATE))?.[0]
      ?.deliveryState === 'delivery_failed')
    await runtimeInternals(host).outbox.sent()
    expect(sends).toBe(1)
    expect(host.runtime.store.deliveries.get(approvalId)?.state).toBe('failed')
  })

  it('file mode without QQ file capability uses the gated guidance and never issues an approval', async () => {
    const host = await makeHost(); h = host
    const channel = privateChannel()
    const summary = '结论：长报告已封存在控制台。'
    const longBody = '结论：长报告已封存在控制台。' + '正文内容。'.repeat(300)
    const { ticket } = seedTicket(host, { id: 'file-off', deliveryMode: 'file', channel, report: { summary, body: longBody } })
    const sealed = seedSealedArtifact(host, ticket, longBody)
    runtimeInternals(host).onArtifactPublished({ ticketId: ticket.id, ...sealed })
    expect(host.runtime.store.get(`myfish:file-gated:${ticket.id}`)).toBeDefined()
    expect(host.runtime.store.receipts.list(ticket.id).some(receipt => receipt.text.includes('封存文件待一次性发送批准'))).toBe(false)
    expect(host.runtime.store.keys(KV.approvals.request.prefix)).toHaveLength(0)
    expect(host.runtime.store.get<RecentTicketSummaryRecord[]>(KV.router.recentTicketSummaries(LOGICAL_PRIVATE))?.[0])
      .toMatchObject({ ticketId: ticket.id, deliveryState: 'gated' })
    await until(() => host.deliveries.mock.calls.some(([call]) => call.sessionId.startsWith('role-') && call.text.includes('"gated_file":true')
      && call.text.includes(ticket.id)))
    const prompt = host.deliveries.mock.calls.map(([call]) => call.text)
      .find(text => text.includes('"gated_file":true') && text.includes(ticket.id))!
    expect(prompt).toContain('长报告已封存在控制台')
  })

  it('file mode never issues a file approval to a group target (text summary only)', async () => {
    const host = await makeHost(); h = host
    const channel = groupChannel()
    const summary = '群聊结论：任务已完成。'
    const longBody = '群聊结论：任务已完成。' + '正文。'.repeat(400)
    const { ticket } = seedTicket(host, { id: 'file-group', deliveryMode: 'file', channel, report: { summary, body: longBody } })
    const sealed = seedSealedArtifact(host, ticket, longBody)
    runtimeInternals(host).onArtifactPublished({ ticketId: ticket.id, ...sealed })
    expect(host.runtime.store.receipts.list(ticket.id).filter(receipt => receipt.artifact !== undefined)).toHaveLength(0)
    expect(host.runtime.store.receipts.list(ticket.id).some(receipt => receipt.text.includes('封存文件待一次性发送批准'))).toBe(false)
    expect(host.runtime.store.keys(KV.approvals.request.prefix)).toHaveLength(0)
    expect(traces(host, 'file-approval-group-suppressed').some(entry => entry.ticketId === ticket.id)).toBe(true)
    await until(() => host.deliveries.mock.calls.some(([call]) => call.sessionId.startsWith('role-') && call.text.includes('result_text')
      && call.text.includes('群聊结论：任务已完成。')))
    // The short result is only queued at submit; it becomes `chat_delivered` via the Outbox receipt, never here.
    expect(host.runtime.store.get<RecentTicketSummaryRecord[]>(KV.router.recentTicketSummaries(LOGICAL_GROUP))?.[0])
      .toMatchObject({ ticketId: ticket.id, deliveryState: 'queued' })
  })
})

describe('Outbox durable receipt drives the recent summary (#103)', () => {
  it('advances only on sent and maps unknown or non-retryable failed receipts without washing failure to success', async () => {
    const host = await makeHost(); h = host
    let mode: 'sent' | 'unknown' | 'failed' = 'sent'
    registerQqKind(host, { text: async () => mode === 'sent'
      ? { status: 'sent' as const, message_id: 'TXT-1' }
      : mode === 'unknown'
        ? { status: 'unknown' as const, reason: 'echo timeout' }
        : { status: 'failed' as const, provably_not_submitted: true, retryable: false,
            code: 'HOST_CAPABILITY_REQUIRED', reason: 'host capability required' } })
    const internals = runtimeInternals(host)
    const summaryOf = (ticketId: string) => host.runtime.store
      .get<RecentTicketSummaryRecord[]>(KV.router.recentTicketSummaries(LOGICAL_PRIVATE))
      ?.find(record => record.ticketId === ticketId)
    const queuedTicket = (id: string): Ticket => {
      const { ticket } = seedTicket(host, { id, channel: privateChannel(), report: { summary: `summary ${id}` } })
      internals.recordRecentTicketSummary(ticket, privateChannel(), 'queued', { summary: `summary ${id}` })
      return ticket
    }
    const sendFor = async (intentId: string, ticket: Ticket, outcome: 'sent' | 'unknown' | 'failed'): Promise<void> => {
      mode = outcome
      internals.outbox.send({ id: intentId, channel: privateChannel(), text: '结果正文', kind: 'notice', ticketId: ticket.id,
        execution: { ticketId: ticket.id, assignmentId: ticket.assignments[0]!.id, ownerEpoch: 1 } })
      await internals.outbox.sent()
    }

    const sent = queuedTicket('settle-sent')
    await sendFor('intent-settle-sent', sent, 'sent')
    expect(summaryOf(sent.id)?.deliveryState).toBe('chat_delivered')

    const unknown = queuedTicket('settle-unknown')
    await sendFor('intent-settle-unknown', unknown, 'unknown')
    expect(summaryOf(unknown.id)?.deliveryState).toBe('delivery_unknown')

    const failed = queuedTicket('settle-failed')
    await sendFor('intent-settle-failed', failed, 'failed')
    expect(summaryOf(failed.id)?.deliveryState).toBe('delivery_failed')
    // A successful text receipt never washes an already-failed summary into success.
    const locked = queuedTicket('settle-failed-locked')
    internals.recordRecentTicketSummary(locked, privateChannel(), 'delivery_failed', { summary: 'summary settle-failed-locked' })
    await sendFor('intent-settle-locked', locked, 'sent')
    expect(summaryOf(locked.id)?.deliveryState).toBe('delivery_failed')
  })
})

describe('zero-Worker deliver_artifact (#58)', () => {
  it('requests one approval for an already sealed owner-private ticket without creating a Worker assignment or session', async () => {
    const host = await makeHost(); h = host
    host.runtime.setQqFileCapabilityTransport({
      probe: async () => ({ ok: true, connected: true, routerOnly: true, modes: ['inline_base64', 'local_path'],
        maxInlineBytes: 5 * 1024 * 1024, maxFileBytes: 50 * 1024 * 1024, implementation: 'test-bridge' }),
      sendFile: async () => ({ status: 'sent' as const, file_id: 'file-1' }),
    })
    expect(await host.runtime.setQqFileCapabilityEnabled(true)).toMatchObject({ ok: true, enabled: true })
    const channel = privateChannel()
    const { ticket } = seedTicket(host, { id: 'deliver-approval', title: 'Sealed report', taskChannel: channel, channel,
      report: { summary: '结论：报告已在控制台封存。', body: '结论：报告已在控制台封存。' } })
    const sealed = seedSealedArtifact(host, ticket, '完整报告正文。')
    const trigger = qqTrigger('brain-deliver-approval', '把之前的报告发给我', channel)
    const brain = await startBrain(host, trigger)
    const assignmentsBefore = host.runtime.store.tickets.get(ticket.id)!.assignments.length
    const workersBefore = [...host.agents.keys()].filter(id => id.startsWith('worker-')).length
    const result = await host.runTool(brain.session, 'brain_decide', { trigger_id: trigger.id, kind: 'deliver_artifact', ticket_id: ticket.id })
    expect(result).toMatchObject({ decision: 'deliver_artifact', ticket: ticket.id, approval: 'requested' })
    expect(host.runtime.store.tickets.get(ticket.id)!.assignments).toHaveLength(assignmentsBefore)
    expect([...host.agents.keys()].filter(id => id.startsWith('worker-')).length).toBe(workersBefore)
    expect(host.runtime.store.receipts.list(ticket.id).some(receipt => receipt.text.includes('封存文件待一次性发送批准'))).toBe(true)
    expect(host.runtime.store.get(KV.router.pendingTriggers(LOGICAL_PRIVATE))).toBeUndefined()
    expect(host.runtime.store.get<RecentTicketSummaryRecord[]>(KV.router.recentTicketSummaries(LOGICAL_PRIVATE))?.[0])
      .toMatchObject({ ticketId: ticket.id, deliveryState: 'file_approval_sent', filename: sealed.filename })
    await until(() => host.deliveries.mock.calls.some(([call]) => call.sessionId.startsWith('role-')
      && call.text.includes('file-delivery confirmation') && call.text.includes(ticket.id)))
    endBrain(host, brain.session)
  })

  it('falls back to gated guidance when QQ file capability is off', async () => {
    const host = await makeHost(); h = host
    const channel = privateChannel()
    const { ticket } = seedTicket(host, { id: 'deliver-gated', title: 'Sealed report', taskChannel: channel, channel,
      report: { summary: '结论：报告已封存。', body: '结论：报告已封存。' } })
    const sealed = seedSealedArtifact(host, ticket, '完整报告正文。')
    const trigger = qqTrigger('brain-deliver-gated', '把报告发给我', channel)
    const brain = await startBrain(host, trigger)
    const result = await host.runTool(brain.session, 'brain_decide', { trigger_id: trigger.id, kind: 'deliver_artifact', ticket_id: ticket.id })
    expect(result).toMatchObject({ decision: 'deliver_artifact', ticket: ticket.id, approval: 'gated' })
    expect(host.runtime.store.get(`myfish:file-gated:${ticket.id}`)).toBeDefined()
    expect(host.runtime.store.keys(KV.approvals.request.prefix)).toHaveLength(0)
    expect(host.runtime.store.get<RecentTicketSummaryRecord[]>(KV.router.recentTicketSummaries(LOGICAL_PRIVATE))?.[0])
      .toMatchObject({ ticketId: ticket.id, deliveryState: 'gated' })
    expect(host.runtime.store.get(KV.router.pendingTriggers(LOGICAL_PRIVATE))).toBeUndefined()
    endBrain(host, brain.session)
    await until(() => host.deliveries.mock.calls.some(([call]) => call.sessionId.startsWith('role-') && call.text.includes('"gated_file":true')
      && call.text.includes(ticket.id)))
  })

  it('refuses a group chat and a non-owner private message without leaking or issuing anything', async () => {
    const host = await makeHost(); h = host
    const ownerChannel = privateChannel()
    const { ticket } = seedTicket(host, { id: 'deliver-refuse-group', taskChannel: ownerChannel, channel: ownerChannel,
      report: { summary: '私聊结论：不可泄露。', body: '私聊结论：不可泄露。' } })
    const sealed = seedSealedArtifact(host, ticket, '私聊内容。')
    const groupTrigger = qqTrigger('brain-deliver-group', '把私聊报告发到群里', groupChannel(), OWNER)
    const groupBrain = await startBrain(host, groupTrigger)
    expect(groupBrain.prompt).not.toContain('私聊结论：不可泄露。')
    expect(await host.runTool(groupBrain.session, 'brain_decide', { trigger_id: groupTrigger.id, kind: 'deliver_artifact', ticket_id: ticket.id }))
      .toEqual({ refused: 'NOT_OWNER_PRIVATE' })
    expect(host.runtime.store.keys(KV.approvals.request.prefix)).toHaveLength(0)
    expect(host.runtime.store.receipts.list(ticket.id).filter(receipt => receipt.artifact !== undefined)).toHaveLength(0)
    expect(await host.runTool(groupBrain.session, 'brain_decide', { trigger_id: groupTrigger.id, kind: 'ignore', reason: 'no work' }))
      .toMatchObject({ decision: 'ignore' })
    endBrain(host, groupBrain.session)

    const otherChannel = privateChannel(OTHER)
    const otherTrigger = qqTrigger('brain-deliver-other', '把报告发给我', otherChannel, OTHER)
    const otherBrain = await startBrain(host, otherTrigger)
    expect(await host.runTool(otherBrain.session, 'brain_decide', { trigger_id: otherTrigger.id, kind: 'deliver_artifact', ticket_id: ticket.id }))
      .toEqual({ refused: 'NOT_OWNER_PRIVATE' })
    expect(host.runtime.store.keys(KV.approvals.request.prefix)).toHaveLength(0)
    expect(sealed.manifestId).toBeTruthy()
    expect(await host.runTool(otherBrain.session, 'brain_decide', { trigger_id: otherTrigger.id, kind: 'ignore', reason: 'no work' }))
      .toMatchObject({ decision: 'ignore' })
    endBrain(host, otherBrain.session)
  })

  it('refuses an owner-private ticket outside the current audience and a ticket without a sealed artifact', async () => {
    const host = await makeHost(); h = host
    const ownerChannel = privateChannel(OWNER)
    const otherChannel = privateChannel(OTHER)
    const { ticket: otherTicket } = seedTicket(host, { id: 'deliver-cross-audience', channel: otherChannel, taskChannel: otherChannel,
      report: { summary: '另一位主人的结论', body: '另一位主人的结论' } })
    seedSealedArtifact(host, otherTicket, '另一位主人的报告。')
    const crossTrigger = qqTrigger('brain-deliver-cross', '把另一个人的报告发给我', ownerChannel)
    const crossBrain = await startBrain(host, crossTrigger)
    expect(await host.runTool(crossBrain.session, 'brain_decide', { trigger_id: crossTrigger.id, kind: 'deliver_artifact', ticket_id: otherTicket.id }))
      .toEqual({ refused: 'TICKET_NOT_IN_AUDIENCE' })
    expect(await host.runTool(crossBrain.session, 'brain_decide', { trigger_id: crossTrigger.id, kind: 'ignore', reason: 'no work' }))
      .toMatchObject({ decision: 'ignore' })
    endBrain(host, crossBrain.session)

    // A fresh Brain turn on the same owner-private audience sees a same-audience ticket that has no sealed package yet.
    const { ticket: bare } = seedTicket(host, { id: 'deliver-no-sealed', channel: ownerChannel, taskChannel: ownerChannel,
      report: { summary: '还没有发布封存包。', body: '还没有发布封存包。' } })
    const bareTrigger = qqTrigger('brain-deliver-bare', '把还没封存的报告发给我', ownerChannel)
    const bareBrain = await startBrain(host, bareTrigger)
    expect(await host.runTool(bareBrain.session, 'brain_decide', { trigger_id: bareTrigger.id, kind: 'deliver_artifact', ticket_id: bare.id }))
      .toEqual({ refused: 'NO_SEALED_ARTIFACT' })
    expect(host.runtime.store.keys(KV.approvals.request.prefix)).toHaveLength(0)
    expect(await host.runTool(bareBrain.session, 'brain_decide', { trigger_id: bareTrigger.id, kind: 'ignore', reason: 'no work' }))
      .toMatchObject({ decision: 'ignore' })
    endBrain(host, bareBrain.session)
  })
})

describe('recent ticket summaries and read_ticket_report (#59)', () => {
  it('keeps the five newest sanitized summaries per audience, deduping by ticketId and moving updates to the front', async () => {
    const host = await makeHost(); h = host
    const channel = privateChannel()
    const internals = runtimeInternals(host)
    const apiKey = ['sk', 'demo0123456789'].join('-')
    const ticketOf = (id: string): Ticket => seedTicket(host, { id, channel, report: { summary: `summary ${id}` } }).ticket
    for (let index = 0; index < 6; index += 1) {
      const ticket = ticketOf(`window-${index}`)
      internals.recordRecentTicketSummary(ticket, channel, index === 5 ? 'sealed_silent' : 'chat_delivered', {
        summary: index === 5 ? `令牌 ${apiKey} 路径 /opt/example/a.json` : `summary ${index}`,
        ...(index === 5 ? { filename: 'report.md' } : {}),
      })
    }
    let list = host.runtime.store.get<RecentTicketSummaryRecord[]>(KV.router.recentTicketSummaries(LOGICAL_PRIVATE))!
    expect(list).toHaveLength(5)
    expect(list.map(record => record.ticketId)).toEqual(['window-5', 'window-4', 'window-3', 'window-2', 'window-1'])
    expect(list[0]!.summary).toContain('[redacted]')
    expect(list[0]!.summary).not.toContain(apiKey)
    expect(list[0]!.summary).not.toContain('/opt/example')
    expect(list[0]!.filename).toBe('report.md')

    internals.recordRecentTicketSummary(ticketOf('window-2'), channel, 'gated', { summary: 'updated summary' })
    list = host.runtime.store.get<RecentTicketSummaryRecord[]>(KV.router.recentTicketSummaries(LOGICAL_PRIVATE))!
    expect(list).toHaveLength(5)
    expect(list[0]).toMatchObject({ ticketId: 'window-2', deliveryState: 'gated', summary: 'updated summary' })
    expect(list.filter(record => record.ticketId === 'window-2')).toHaveLength(1)
    expect(host.runtime.store.get(KV.router.recentTicketSummaries(LOGICAL_GROUP))).toBeUndefined()
  })

  it('injects only the current audience window into a Brain decision prompt', async () => {
    const host = await makeHost(); h = host
    const internals = runtimeInternals(host)
    const { ticket: privateTicket } = seedTicket(host, { id: 'inject-private', channel: privateChannel(), report: { summary: '私聊结论' } })
    const { ticket: groupTicket } = seedTicket(host, { id: 'inject-group', channel: groupChannel(), report: { summary: '群聊结论' } })
    internals.recordRecentTicketSummary(privateTicket, privateChannel(), 'sealed_silent', {
      summary: '私聊结论：设备运行正常。', filename: 'private.md',
    })
    internals.recordRecentTicketSummary(groupTicket, groupChannel(), 'chat_delivered', { summary: '群聊结论：部署完成。' })

    const privateTrigger = qqTrigger('brain-inject-private', '查一下最近的私聊工单', privateChannel())
    const privateBrain = await startBrain(host, privateTrigger)
    expect(privateBrain.prompt).toContain('recent_ticket_summaries')
    expect(privateBrain.prompt).toContain('私聊结论：设备运行正常。')
    expect(privateBrain.prompt).not.toContain('群聊结论：部署完成。')
    expect(await host.runTool(privateBrain.session, 'brain_decide', { trigger_id: privateTrigger.id, kind: 'ignore', reason: 'no work' }))
      .toMatchObject({ decision: 'ignore' })
    endBrain(host, privateBrain.session)

    const groupTrigger = qqTrigger('brain-inject-group', '查一下群里的工单', groupChannel())
    const groupBrain = await startBrain(host, groupTrigger)
    expect(groupBrain.prompt).toContain('recent_ticket_summaries')
    expect(groupBrain.prompt).toContain('群聊结论：部署完成。')
    expect(groupBrain.prompt).not.toContain('私聊结论：设备运行正常。')
    expect(await host.runTool(groupBrain.session, 'brain_decide', { trigger_id: groupTrigger.id, kind: 'ignore', reason: 'no work' }))
      .toMatchObject({ decision: 'ignore' })
    endBrain(host, groupBrain.session)
  })

  it('reads same-audience sealed report text with sanitization, paging, a 4000 cap and structured missing-package errors', async () => {
    const host = await makeHost(); h = host
    const channel = privateChannel()
    const apiKey = ['sk', 'demo0123456789'].join('-')
    const body = [
      '# 报告', '设备 `nas-2` 型号 `DS920+` 服务 `nginx` 内网 `192.168.50.23`。',
      `令牌 ${apiKey}，配置 /opt/example/app.json。`,
      '    at handler (/opt/example/app.js:10:5)',
      '结论：一切正常。',
    ].join('\n')
    const { ticket } = seedTicket(host, { id: 'read-main', title: 'Sealed report', deliveryMode: 'chat', channel, taskChannel: channel,
      report: { summary: '结论', body: '结论：一切正常。' } })
    const sealed = seedSealedArtifact(host, ticket, body)
    const trigger = qqTrigger('brain-read-main', '帮我核对之前的报告', channel)
    const brain = await startBrain(host, trigger)
    const tool = host.tools.get(brain.session)?.get('read_ticket_report')
    expect(tool).toBeDefined()
    let concluded = 0
    const result = await tool!.execute({ ticket_id: ticket.id }, { signal: new AbortController().signal,
      concludeTurn: () => { concluded += 1 } }) as Record<string, unknown>
    expect(concluded).toBe(0)
    expect(result).toMatchObject({ ok: true, ticket_id: ticket.id, totalChars: Array.from(body).length, truncated: false,
      filename: sealed.filename, maxChars: 4000 })
    const text = String(result.text)
    expect(text).toContain('`nas-2`')
    expect(text).toContain('`DS920+`')
    expect(text).toContain('`nginx`')
    expect(text).toContain('`192.168.50.23`')
    expect(text).toContain('[redacted]')
    expect(text).toContain('[path]')
    expect(text).toContain('[stack]')
    expect(text).not.toContain(apiKey)
    expect(text).not.toContain('/opt/example')
    expect(JSON.stringify(result)).not.toContain(host.directory)

    // Paging / the hard cap on a long safe report.
    const longBody = `${'A'.repeat(4_200)}TAIL`
    const { ticket: longTicket } = seedTicket(host, { id: 'read-long', channel, taskChannel: channel,
      report: { summary: 'long', body: 'long' } })
    seedSealedArtifact(host, longTicket, longBody)
    const page = await tool!.execute({ ticket_id: longTicket.id, max_chars: 100 }, { signal: new AbortController().signal }) as Record<string, unknown>
    expect(page).toMatchObject({ ok: true, totalChars: 4_204, truncated: true, maxChars: 100 })
    expect(String(page.text)).toHaveLength(100)
    const tail = await tool!.execute({ ticket_id: longTicket.id, offset: 4_195, max_chars: 60 }, { signal: new AbortController().signal }) as Record<string, unknown>
    expect(tail).toMatchObject({ ok: true, totalChars: 4_204, truncated: false })
    expect(tail.text).toBe('AAAAATAIL')
    const capped = await tool!.execute({ ticket_id: longTicket.id, max_chars: 4_000 }, { signal: new AbortController().signal }) as Record<string, unknown>
    expect(String(capped.text)).toHaveLength(4_000)
    expect(capped.truncated).toBe(true)

    // Missing sealed package: a structured code, never a throw or a host path.
    const { ticket: bare } = seedTicket(host, { id: 'read-missing', channel, taskChannel: channel, report: { summary: 'none', body: 'none' } })
    expect(await tool!.execute({ ticket_id: bare.id }, { signal: new AbortController().signal }))
      .toEqual({ ok: false, code: 'NO_SEALED_REPORT', ticket_id: bare.id })

    // The same Brain turn can still decide normally after the auxiliary read.
    expect(await host.runTool(brain.session, 'brain_decide', { trigger_id: trigger.id, kind: 'ignore', reason: 'no work' }))
      .toMatchObject({ decision: 'ignore' })
    endBrain(host, brain.session)
  })

  it('blocks a group Brain turn from reading a private ticket while private Brain turns keep ownership', async () => {
    const host = await makeHost(); h = host
    const ownerChannel = privateChannel(OWNER)
    const { ticket } = seedTicket(host, { id: 'read-private', channel: ownerChannel, taskChannel: ownerChannel,
      report: { summary: '私聊报告', body: '私聊报告正文。' } })
    seedSealedArtifact(host, ticket, '私聊报告正文：不可跨受众读取。')
    const groupTrigger = qqTrigger('brain-read-group', '读一下别人的私聊报告', groupChannel(), OWNER)
    const groupBrain = await startBrain(host, groupTrigger)
    const tool = host.tools.get(groupBrain.session)?.get('read_ticket_report')
    expect(tool).toBeDefined()
    const refused = await tool!.execute({ ticket_id: ticket.id }, { signal: new AbortController().signal }) as Record<string, unknown>
    expect(refused).toMatchObject({ ok: false, refused: 'TICKET_NOT_IN_AUDIENCE', code: 'TICKET_NOT_IN_AUDIENCE' })
    expect(refused.text).toBeUndefined()
    expect(JSON.stringify(refused)).not.toContain('不可跨受众读取')
    expect(await host.runTool(groupBrain.session, 'brain_decide', { trigger_id: groupTrigger.id, kind: 'ignore', reason: 'no work' }))
      .toMatchObject({ decision: 'ignore' })
    endBrain(host, groupBrain.session)
  })
})

describe('Brain auxiliary tool guard (#59 / #60 foundation)', () => {
  it('shares a turn between read_ticket_report and brain_decide, caps auxiliary calls at six and reserves brain_decide slots', async () => {
    const host = await makeHost(); h = host
    const channel = privateChannel()
    const trigger = qqTrigger('brain-aux-guard', '先看报告再决定', channel)
    const brain = await startBrain(host, trigger)
    expect(host.tools.get(brain.session)?.has('read_ticket_report')).toBe(true)
    const guard = host.toolGuards.get(brain.session)?.at(-1)
    expect(guard).toBeDefined()
    const aux = { name: 'read_ticket_report', arguments: { ticket_id: 'ticket-any', max_chars: 100 } }
    const decide = { name: 'brain_decide', arguments: { trigger_id: trigger.id, kind: 'ignore', reason: 'no work' } }
    for (let index = 0; index < 6; index += 1) expect(guard!(aux)).toBeUndefined()
    expect(guard!(aux)).toBe('BRAIN_AUX_DISPATCH_LIMIT')
    // Six auxiliary calls never exhaust the slot the still-undecided trigger needs for brain_decide.
    expect(guard!(decide)).toBeUndefined()
    expect(guard!(decide)).not.toBe('ARGS_MISMATCH')
    expect(guard!(decide)).not.toBe('TRIGGER_NOT_IN_ACTIVE_BATCH')
    expect(await host.runTool(brain.session, 'brain_decide', decide.arguments)).toMatchObject({ decision: 'ignore' })
    endBrain(host, brain.session)
  })

  it('reserves all pending-trigger brain_decide slots when auxiliary reservations would exceed the relaxed ceiling', async () => {
    const host = await makeHost(); h = host
    const internals = runtimeInternals(host)
    const logical = 'brain:private:reserve-proof'
    const first = qqTrigger('reserve-t1', 'a', privateChannel())
    const second = qqTrigger('reserve-t2', 'b', privateChannel())
    internals.brainJobs.set(logical, {
      trigger: first, triggers: [first, second], logicalSessionId: logical, decided: false, decisionResults: new Map(),
      generation: 1, control: false, terminal: false, scope: `qq:private:${OWNER}`,
    })
    const budget = internals.budget(logical)
    budget.auxEnabled = true
    budget.dispatches = 0
    budget.auxDispatches = 0
    // base (4 + one extra trigger = 5) plus the six-call auxiliary allowance.
    expect(internals.brainDispatchLimit(logical)).toBe(11)
    budget.dispatches = 10
    expect(internals.reserveDispatch(logical, 'read_ticket_report')).toBe('BRAIN_DECIDE_SLOT_RESERVED')
    budget.dispatches = 4
    budget.auxDispatches = 0
    expect(internals.reserveDispatch(logical, 'read_ticket_report')).toBe(true)
    expect(budget.auxDispatches).toBe(1)
    budget.auxDispatches = 6
    expect(internals.reserveDispatch(logical, 'read_ticket_report')).toBe('BRAIN_AUX_DISPATCH_LIMIT')
  })

  it('keeps read_ticket_report out of a progress/callback profile while registering it for decision turns', async () => {
    const host = await makeHost(); h = host
    const handle = await host.runtime.roleSessions.open({ logicalSessionId: LOGICAL_PRIVATE, role: 'brain', purpose: 'decision',
      turn: 'progress', generation: 1, audience: 'private', at: T0 })
    const guard = host.toolGuards.get(handle.agentSessionId)?.at(-1)
    expect(guard).toBeDefined()
    expect(guard!({ name: 'read_ticket_report', arguments: { ticket_id: 'ticket-any' } })).toBe('TOOL_NOT_IN_PROFILE')
    expect(guard!({ name: 'brain_progress_notify', arguments: { event_id: 'event-1', action: 'silent' } }))
      .not.toBe('TOOL_NOT_IN_PROFILE')
  })
})
