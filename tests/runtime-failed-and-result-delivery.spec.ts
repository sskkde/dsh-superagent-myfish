/**
 * T05 (#54 / docs #47 #48): Worker failed notification closure, short-result natural relay, status_only zero-approval,
 * QQ file capability gate + redacted failure receipt.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SettingsSchema } from '../src/policy.ts'
import { KV } from '../src/kv.ts'
import { classifyWorkerFailure, resolveReportDeliveryText } from '../src/app/intent.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined; vi.restoreAllMocks() })

const OWNER = '10001'
const QQ_PRIVATE_CHANNEL = { source: 'qq', thread: OWNER, address: { conversation_id: OWNER, kind: 'private' as const } }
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
const until = async (predicate: () => boolean): Promise<void> => { await vi.waitFor(() => expect(predicate()).toBe(true), { timeout: 5_000, interval: 20 }) }
const traces = (host: Host, kind: string) => host.runtime.store.keys('myfish:router:trace:')
  .map(key => host.runtime.store.get<Record<string, unknown>>(key))
  .filter((entry): entry is Record<string, unknown> => entry?.kind === kind)

/** A delegated local ticket whose Worker reported `failed` (local backend auto-ends the ticket). */
function failedTicket(host: Host, id: string, summary: string, opts: { groupOrigin?: boolean; local?: boolean } = {}): string {
  const triggerId = `qq-event-failed-${id}`
  const trigger = {
    id: triggerId, source: 'qq', threads: [{ source: 'qq', id: OWNER }],
    actor: { source: 'qq', id: OWNER }, human: true, addressed: 'direct' as const, at: '2026-12-27T00:00:00.000Z', text: '执行任务',
    channel: opts.groupOrigin
      ? { source: 'qq', thread: '20001', address: { conversation_id: '20001', kind: 'group' as const } }
      : { source: 'qq', thread: OWNER, address: { conversation_id: OWNER, kind: 'private' as const } },
    meta: {},
  }
  host.runtime.store.triggers.save(trigger as never)
  const ticketId = `ticket-failed-${id}`
  const at = '2026-12-27T00:00:00.000Z'
  const assignmentId = `assignment-${id}`
  const ticket = {
    id: ticketId, title: `failed ${id}`, decisionId: `decision-${id}`,
    mandate: { strength: 'explicit' as const, policyVersion: 'p1', basis: { via: 'addressed' as const, addressed: 'direct' as const },
      actor: { source: 'qq', id: OWNER }, scope: `qq:${opts.groupOrigin ? 'group:20001' : `private:${OWNER}`}` },
    channels: [trigger.channel], assignments: [{ id: assignmentId, state: 'running' as const, createdAt: at, startedAt: at, mode: 'delegated' as const }],
    inputs: [], undelivered: [], createdAt: at, updatedAt: at, origin: { triggerId, triggerIds: [triggerId] }, ledgerRevision: 1,
    taskChannel: QQ_PRIVATE_CHANNEL,
    execution: { backend: 'local' as const, project: 'general', directory: '/tmp/general', tier: 'read-only' as const,
      baseTier: 'read-only' as const, tierSource: 'global' as const, tierRevision: 't', projectRevision: 'p', name: 'general', assignment: '' },
  }
  host.runtime.store.tickets.save(ticket as never)
  host.runtime.engine.report({ ticketId, assignmentId, ownerEpoch: 1 }, { state: 'failed', summary })
  return ticketId
}

/** A `ready`-reporting delegated ticket with no document and no attachments; its short text goes through result_delivery. */
function readyShortTicket(host: Host, id: string, text: string, opts: { groupOrigin?: boolean; summaryOnly?: boolean } = {}): string {
  const triggerId = `qq-event-short-${id}`
  const trigger = {
    id: triggerId, source: 'qq', threads: [{ source: 'qq', id: OWNER }],
    actor: { source: 'qq', id: OWNER }, human: true, addressed: 'direct' as const, at: '2026-12-27T00:00:00.000Z', text: '执行任务',
    channel: opts.groupOrigin
      ? { source: 'qq', thread: '20001', address: { conversation_id: '20001', kind: 'group' as const } }
      : { source: 'qq', thread: OWNER, address: { conversation_id: OWNER, kind: 'private' as const } },
    meta: {},
  }
  host.runtime.store.triggers.save(trigger as never)
  const ticketId = `ticket-short-${id}`
  const at = '2026-12-27T00:00:00.000Z'
  const assignmentId = `assignment-${id}`
  const ticket = {
    id: ticketId, title: `short ${id}`, decisionId: `decision-${id}`,
    mandate: { strength: 'explicit' as const, policyVersion: 'p1', basis: { via: 'addressed' as const, addressed: 'direct' as const },
      actor: { source: 'qq', id: OWNER }, scope: `qq:${opts.groupOrigin ? 'group:20001' : `private:${OWNER}`}` },
    channels: [trigger.channel], assignments: [{ id: assignmentId, state: 'running' as const, createdAt: at, startedAt: at, mode: 'delegated' as const }],
    inputs: [], undelivered: [], createdAt: at, updatedAt: at, origin: { triggerId, triggerIds: [triggerId] }, ledgerRevision: 1,
    taskChannel: QQ_PRIVATE_CHANNEL,
    execution: { backend: 'local' as const, project: 'general', directory: '/tmp/general', tier: 'read-only' as const,
      baseTier: 'read-only' as const, tierSource: 'global' as const, tierRevision: 't', projectRevision: 'p', name: 'general', assignment: '' },
  }
  host.runtime.store.tickets.save(ticket as never)
  // Seed the ready report directly (no engine wake), then invoke the publication seam as the artifact publisher would.
  const at2 = '2026-12-27T00:00:05.000Z'
  const withReport = {
    ...ticket,
    assignments: [{ id: assignmentId, state: 'ended' as const, createdAt: at, startedAt: at, endedAt: at2, mode: 'delegated' as const,
      report: opts.summaryOnly === true
        ? { state: 'ready' as const, summary: text, at: at2, revision: 1 }
        : { state: 'ready' as const, summary: 'done', at: at2, revision: 1, document: { kind: 'result' as const, body: text, artifacts: [] } } }],
    ended: { at: at2, by: 'executor' as const, outcome: 'completed' as const },
  } as never
  host.runtime.store.tickets.save(withReport)
  const runtime = host.runtime as unknown as {
    onArtifactPublished(info: { ticketId: string; manifestId: string; manifestRevision: number; filename: string; bytes: number; packageSha256: string }): void
  }
  runtime.onArtifactPublished({ ticketId, manifestId: `manifest-short-${id}`, manifestRevision: 1,
    filename: 'report.md', bytes: 128, packageSha256: 'a'.repeat(64) })
  return ticketId
}

function qqPrivateKind(host: Host, sent: { channel: string; conversation_id: string; text: string; name?: string; mode?: string }[]) {
  return (async () => {
    const { qqSourceKind } = await import('../src/channel/qq-channel.ts')
    host.runtime.sources.register(qqSourceKind({
      sendViaBridge: async (payload: { conversation_id: string; text: string }) => {
        sent.push({ channel: 'private', conversation_id: payload.conversation_id, text: payload.text })
        return { status: 'sent' as const, message_id: `m-${sent.length}` }
      },
      sendViaBridgeFile: async (payload: { conversation_id: string; name: string; mode?: 'inline_base64' | 'local_path'; contentBase64?: string }) => {
        sent.push({ channel: 'private', conversation_id: payload.conversation_id, text: '', name: payload.name, mode: payload.mode })
        return { status: 'sent' as const, file_id: `f-${sent.length}` }
      },
      fileCapabilities: () => host.runtime.store.get(KV.channel.capability('qq')),
      policy: () => ({ owner_ids: [OWNER], allowed_groups: ['20001'] }),
    }) as never)
  })()
}

describe('Worker failed notification closure (D5/D6)', () => {
  it('classifies raw failure text to a fixed de-identified category and never echoes it', async () => {
    expect(classifyWorkerFailure('401 Unauthorized: invalid api_key sk-secret')).toBe('模型鉴权未配置')
    expect(classifyWorkerFailure('request timed out after 30s')).toBe('模型请求超时')
    expect(classifyWorkerFailure('429 too many requests / 503 service unavailable')).toBe('上游限流或服务不可用')
    expect(classifyWorkerFailure('Error: something exploded at /home/user/secret/path')).toBe('执行异常')
  })

  it('wakes Brain once for a failed report, sends the de-identified category in a private DM and never a status_only seal or a second wake', async () => {
    const host = await startRuntime(undefined, { local: true })
    h = host
    setRoleCore(host)
    const sent: { channel: string; conversation_id: string; text: string }[] = []
    await qqPrivateKind(host, sent)
    // The local Worker failure ends the ticket automatically (`automatic: true`).
    failedTicket(host, 'private-auth', '401 Unauthorized: invalid api_key sk-SECRET-value at /home/runner/secret')
    // Brain callback turn.
    await until(() => host.deliveries.mock.calls.some(([c]) => c.sessionId.startsWith('role-') && c.text.includes('failure_category')))
    const brainCall = host.deliveries.mock.calls.map(([c]) => c).find(c => c.sessionId.startsWith('role-') && c.text.includes('failure_category'))!
    const brain = brainCall.sessionId
    const callbackPrompt = brainCall.text
    expect(callbackPrompt).toContain('failure_category')
    expect(callbackPrompt).toContain('模型鉴权未配置')
    // The raw failure text and secret never reach the model.
    expect(callbackPrompt).not.toContain('sk-SECRET-value')
    expect(callbackPrompt).not.toContain('/home/runner/secret')
    const eventId = (() => { const t = host.runtime.store.tickets.get('ticket-failed-private-auth')!; return `report:ticket-failed-private-auth:${t.assignments[0]!.id}:${t.assignments[0]!.report!.revision}` })()
    await host.runTool(brain, 'brain_progress_notify', { event_id: eventId, action: 'notify' })
    host.agents.get(brain)!.status = 'idle'
    // Dialogue turn expresses the failure notice.
    await until(() => host.deliveries.mock.calls.some(([c]) => c.sessionId.startsWith('role-') && c.text.includes('本轮是任务通知')))
    const dialogueCall = host.deliveries.mock.calls.map(([c]) => c).find(c => c.sessionId.startsWith('role-') && c.text.includes('本轮是任务通知'))!
    const dialogue = dialogueCall.sessionId
    const dialoguePrompt = dialogueCall.text
    expect(dialoguePrompt).toContain('模型鉴权未配置')
    expect(dialoguePrompt).not.toContain('sk-SECRET-value')
    await host.runTool(dialogue, 'send_bubble', { text: '任务没有完成：模型鉴权未配置。', pause_ms: 0 })
    await host.runTool(dialogue, 'finish_turn', { mode: 'done' })
    host.agents.get(dialogue)!.status = 'idle'
    await until(() => host.runtime.store.receipts.list().some(r => r.id.startsWith(`brain-progress:${eventId}`)))
    // No status_only placeholder was enqueued for the auto-failed ticket.
    expect(traces(host, 'brain-callback-enqueued').filter(t => t.ticketId === 'ticket-failed-private-auth')).toHaveLength(1)
    expect(host.runtime.store.keys('myfish:brain:wake:').map(k => host.runtime.store.get<Record<string, unknown>>(k)).filter(e => e?.kind === 'ended')).toHaveLength(0)
  })

  it('a group-origin failure is routed to the owner private task channel (never the group) with the category', async () => {
    const host = await startRuntime(undefined, { local: true })
    h = host
    setRoleCore(host)
    const sent: { channel: string; conversation_id: string; text: string }[] = []
    await qqPrivateKind(host, sent)
    // A group-origin ticket still delivers to the owner's verified private task channel (taskChannel), never the group.
    failedTicket(host, 'group-fail', '502 bad gateway', { groupOrigin: true })
    await until(() => host.deliveries.mock.calls.some(([c]) => c.sessionId.startsWith('role-') && c.text.includes('failure_category')))
    const brainCall = host.deliveries.mock.calls.map(([c]) => c).find(c => c.sessionId.startsWith('role-') && c.text.includes('failure_category'))!
    const brain = brainCall.sessionId
    const prompt = brainCall.text
    // The task channel is the verified owner-private DM: it carries the de-identified category and never the group.
    expect(prompt).toContain('failure_category')
    expect(prompt).toContain('上游限流或服务不可用')
    host.agents.get(brain)!.status = 'idle'
    // No dialogue turn targets the group conversation.
    expect([...host.tools.keys()].filter(id => host.tools.get(id)?.has('send_bubble')).length).toBeLessThanOrEqual(1)
  })
})

describe('short-result natural delivery and status_only zero approval (D7/D8)', () => {
  it('resolves report text with document_body preferred and summary fallback', () => {
    expect(resolveReportDeliveryText({ summary: 's', document: { kind: 'result', body: ' body ' } })).toBe('body')
    expect(resolveReportDeliveryText({ summary: '  summary ', document: { kind: 'status_only', body: ' ' } })).toBe('summary')
    expect(resolveReportDeliveryText(null)).toBe('')
  })

  it('relays a short ready result through result_delivery (Brain → Dialogue) and never mints a file approval', async () => {
    const host = await startRuntime(undefined, { local: true })
    h = host
    setRoleCore(host)
    const sent: { channel: string; conversation_id: string; text: string }[] = []
    await qqPrivateKind(host, sent)
    const ticketId = readyShortTicket(host, 'short-body', '结论：测试通过。')
    // The result_delivery path recorded its text-delivery trace immediately on the publication seam.
    await until(() => traces(host, 'task-text-delivery').length >= 1)
    // No file intent / approval was queued.
    expect(host.runtime.store.receipts.list(ticketId).filter(r => r.artifact !== undefined)).toHaveLength(0)
    expect(traces(host, 'file-approval-gated').length).toBe(0)
    // Brain result-delivery callback then Dialogue relay.
    await until(() => host.deliveries.mock.calls.some(([c]) => c.sessionId.startsWith('role-') && c.text.includes('result_text')))
    const brainCall = host.deliveries.mock.calls.map(([c]) => c).find(c => c.sessionId.startsWith('role-') && c.text.includes('result_text'))!
    const brain = brainCall.sessionId
    const prompt = brainCall.text
    expect(prompt).toContain('result_text')
    expect(prompt).toContain('结论：测试通过。')
    const eventId = `result:${ticketId}:${host.runtime.store.tickets.get(ticketId)!.assignments[0]!.report!.revision}`
    await host.runTool(brain, 'brain_progress_notify', { event_id: eventId, action: 'notify' })
    host.agents.get(brain)!.status = 'idle'
    await until(() => host.deliveries.mock.calls.some(([c]) => c.sessionId.startsWith('role-') && c.text.includes('本轮是任务结果交付')))
    const dialogueCall = host.deliveries.mock.calls.map(([c]) => c).find(c => c.sessionId.startsWith('role-') && c.text.includes('本轮是任务结果交付'))!
    const dialogue = dialogueCall.sessionId
    const dprompt = dialogueCall.text
    expect(dprompt).toContain('result_text')
    expect(dprompt).toContain('结论：测试通过。')
    // A result_delivery turn may split into 1–3 private bubbles (not capped at 1 like a notice).
    expect(await host.runTool(dialogue, 'send_bubble', { text: '结论：测试通过。', pause_ms: 0 })).toMatchObject({ ok: true })
    expect(await host.runTool(dialogue, 'send_bubble', { text: '数据见上。', pause_ms: 0 })).toMatchObject({ ok: true })
    expect(await host.runTool(dialogue, 'finish_turn', { mode: 'done' })).toMatchObject({ ok: true, bubbles: 2 })
    host.agents.get(dialogue)!.status = 'idle'
  })

  it('falls back to summary-only short text and still uses result_delivery (no file approval)', async () => {
    const host = await startRuntime(undefined, { local: true })
    h = host
    setRoleCore(host)
    readyShortTicket(host, 'short-summary', '仅摘要短结果', { summaryOnly: true })
    await until(() => traces(host, 'task-text-delivery').length >= 1)
    expect(traces(host, 'file-approval-not-issued').length).toBe(0)
    expect(host.runtime.store.receipts.list('ticket-short-short-summary').filter(r => r.artifact !== undefined)).toHaveLength(0)
  })
})

describe('QQ file capability gate and failure receipt (D9/D10)', () => {
  it('is default-off, probes and records a verified capability, and revokes it on disable', async () => {
    h = await startRuntime()
    // No transport installed yet: the probe is unavailable and the capability stays OFF.
    expect(h.runtime.qqFileCapabilityStatus().enabled).toBe(false)
    const off = await h.runtime.probeQqFileCapability()
    expect(off.ok).toBe(false)
    // Install the controlled transport seam and enable via a successful probe.
    h.runtime.setQqFileCapabilityTransport({
      probe: async () => ({ ok: true, connected: true, routerOnly: true, modes: ['inline_base64'], maxInlineBytes: 5_242_880, maxFileBytes: 65_536, implementation: 'bridge-test' }),
      sendFile: async () => ({ status: 'sent' as const, file_id: 'f1' }),
    })
    const probed = await h.runtime.setQqFileCapabilityEnabled(true)
    expect(probed).toMatchObject({ ok: true, enabled: true, modes: ['inline_base64'] })
    expect(h.runtime.qqFileCapabilityStatus()).toMatchObject({ enabled: true, verifiedModes: ['inline_base64'], maxInlineBytes: 5_242_880 })
    const record = h.runtime.store.get(KV.channel.capability('qq'))!
    expect(record.file_enabled).toBe(true)
    expect(record.staging_modes).toContain('inline_base64')
    // Disabling revokes file_enabled without deleting the evidence record.
    const disabled = await h.runtime.setQqFileCapabilityEnabled(false)
    expect(disabled).toEqual({ ok: true, enabled: false })
    expect(h.runtime.store.get(KV.channel.capability('qq'))!.file_enabled).toBe(false)
    expect(h.runtime.qqFileCapabilityStatus().enabled).toBe(false)
  })

  it('gates a long document before file approval when the QQ file capability is off and degrades to a summary notice', async () => {
    const host = await startRuntime(undefined, { local: true })
    h = host
    setRoleCore(host)
    const ticketId = readyShortTicket(host, 'long-gated', '结'.repeat(1500))
    await until(() => traces(host, 'file-approval-gated').length >= 1)
    // No artifact intent or approval card was created for the long document.
    expect(host.runtime.store.receipts.list(ticketId).filter(r => r.artifact !== undefined)).toHaveLength(0)
    expect(host.runtime.store.get(`myfish:file-gated:${ticketId}`)).toBeDefined()
    await until(() => host.deliveries.mock.calls.some(([c]) => c.sessionId.startsWith('role-') && c.text.includes('gated_file')))
    const brainCall = host.deliveries.mock.calls.map(([c]) => c).find(c => c.sessionId.startsWith('role-') && c.text.includes('gated_file'))!
    const brain = brainCall.sessionId
    const brainPrompt = brainCall.text
    expect(brainPrompt).toContain('gated_file')
    const eventId = `file-gated:${ticketId}:${host.runtime.store.tickets.get(ticketId)!.assignments[0]!.report!.revision}`
    await host.runTool(brain, 'brain_progress_notify', { event_id: eventId, action: 'notify' })
    host.agents.get(brain)!.status = 'idle'
    await until(() => host.deliveries.mock.calls.some(([c]) => c.text.includes('完整文档/附件已封存在控制台')))
    expect(traces(host, 'dialogue-turn-start').some(t => String(t.logicalSessionId).startsWith('dialogue:group:'))).toBe(false)
  })

  it('sends a redacted owner-private receipt when an approved file delivery fails', async () => {
    const host = await startRuntime(undefined, { local: true })
    h = host
    setRoleCore(host)
    failedTicket(host, 'receipt', '502 bad gateway')
    const runtime = host.runtime as unknown as { onArtifactDeliveryFailed(info: { intentId: string; ticketId?: string; reason: string; mayHaveSubmitted: boolean }): void }
    runtime.onArtifactDeliveryFailed({ intentId: 'intent-failed-1', ticketId: 'ticket-failed-receipt', reason: 'CAPABILITY_NOT_VERIFIED', mayHaveSubmitted: false })
    await until(() => traces(host, 'artifact-delivery-failed-notice').length >= 1)
    await until(() => host.deliveries.mock.calls.some(([c]) => c.text.includes('CAPABILITY_NOT_VERIFIED')))
    const prompt = host.deliveries.mock.calls.map(([c]) => c).find(c => c.text.includes('CAPABILITY_NOT_VERIFIED'))!.text
    expect(prompt).toContain('文件没有发出去')
    expect(traces(host, 'dialogue-turn-start').some(t => String(t.logicalSessionId).startsWith('dialogue:group:'))).toBe(false)
  })
})
