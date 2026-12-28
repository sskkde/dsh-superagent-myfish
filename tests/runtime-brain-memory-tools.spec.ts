/**
 * T07 (docs #60): Controlled OpenViking memory tools on the Brain role.
 * Owner-private gets memory_search/read/remember/forget; group gets only the read-only pair; the shared auxiliary
 * budget, argument-digest sentinel, runtime write/delete owner gate and fail-closed plugin degradation are covered.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { key, type ChannelRef, type Ticket, type Trigger } from '../src/core/index.ts'
import { KV } from '../src/kv.ts'
import type { ArtifactManifestV1 } from '../src/app/artifacts.ts'
import { SettingsSchema } from '../src/policy.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

const OWNER = '10001'
const OTHER = '10002'
const GROUP = '20001'
const T0 = '2026-12-28T00:00:00.000Z'
const LOGICAL_PRIVATE = `brain:private:${OWNER}`
const SELF_MEMORY = 'viking://user/owner/memories/preferences/note.md'
const PEER_MEMORY = 'viking://user/owner/peers/qq-group-20001/memories/preferences/note.md'

const hosts: Host[] = []
async function stopHost(host: Host): Promise<void> {
  // Settle any still-open role turns so their idle watchdog timers are cleared before shutdown.
  for (let round = 0; round < 6; round += 1) {
    const running = [...host.agents.entries()].filter(([id, agent]) => id.startsWith('role-') && agent.status !== 'idle')
    if (running.length === 0) break
    for (const [, agent] of running) agent.status = 'idle'
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  await new Promise(resolve => setTimeout(resolve, 20))
  await host.stop()
}
afterEach(async () => {
  for (const host of hosts.splice(0)) await stopHost(host)
  vi.restoreAllMocks()
})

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

async function makeHost(memory: object | null = memoryPort()): Promise<Host> {
  const host = await startRuntime(undefined, { local: true })
  hosts.push(host)
  setRoleCore(host)
  host.runtime.setManagementOwnerIdSource(() => OWNER)
  host.runtime.setChannelPolicySource(() => ({ owner_ids: [OWNER], allowed_groups: [GROUP] }))
  const settings = host.runtime.store.settings()
  host.runtime.store.saveSettings(SettingsSchema.parse({ ...settings,
    policy: { ...settings.policy, sources: { ...settings.policy.sources, qq: { allowed: [{ id: OWNER, name: 'Owner' }, { id: OTHER, name: 'Other' }] } } } }))
  if (memory !== null && memory !== undefined) host.ctx.reflect.provide('openvikingMemory', memory)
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

function seedTicket(host: Host, id: string, channel: ChannelRef): { ticket: Ticket; origin: Trigger } {
  const origin = qqTrigger(`origin-${id}`, 'origin task', channel)
  host.runtime.store.triggers.save(origin)
  const ticket = {
    id: `ticket-${id}`, title: `Ticket ${id}`, decisionId: `decision-${id}`,
    mandate: { strength: 'explicit' as const, policyVersion: 'p1', basis: { via: 'addressed' as const, addressed: 'direct' as const },
      actor: { source: 'qq', id: OWNER }, scope: `qq:${channel.address.kind}:${channel.thread}` },
    channels: [channel],
    assignments: [{ id: `assignment-${id}`, state: 'ended' as const, createdAt: T0, startedAt: T0, endedAt: T0, mode: 'delegated' as const,
      report: { state: 'ready' as const, summary: '结论', at: T0, revision: 1, document: { kind: 'result' as const, body: '报告正文', artifacts: [] } } }],
    inputs: [], undelivered: [], createdAt: T0, updatedAt: T0,
    origin: { triggerId: origin.id, triggerIds: [origin.id] }, ledgerRevision: 1, taskChannel: channel,
    ended: { at: T0, by: 'executor' as const, outcome: 'completed' as const },
    execution: { backend: 'local' as const, project: 'general', directory: '/opt/example/general', tier: 'read-only' as const,
      baseTier: 'read-only' as const, tierSource: 'global' as const, tierRevision: 't', projectRevision: 'p', name: 'general', assignment: '' },
  } as unknown as Ticket
  host.runtime.store.tickets.save(ticket)
  return { ticket, origin }
}

function seedSealedArtifact(host: Host, ticket: Ticket, body: string): void {
  const assignment = ticket.assignments.at(-1)!
  const hash = createHash('sha256').update(body).digest('hex')
  const bytes = Buffer.byteLength(body)
  const manifestId = `manifest-${ticket.id}`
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
    package_artifact_id: key('artifact-package', manifestId), sha256: hash, bytes, filename: `task-${ticket.id}-r1.md`, mime: 'text/markdown',
  })
  mkdirSync(join(host.directory, 'artifacts', 'content'), { recursive: true })
  writeFileSync(join(host.directory, 'artifacts', 'content', hash), body)
}

interface BrainPrompt { session: string; prompt: string }
function brainPrompt(host: Host, triggerId: string): BrainPrompt | undefined {
  const call = host.deliveries.mock.calls.map(([item]) => item)
    .filter(item => item.sessionId.startsWith('role-') && item.text.includes('Only decide listed trigger cards')
      && item.text.includes(`"trigger_id":"${triggerId}"`))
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

interface MemorySearchInput { query: string; dshSessionId: string; limit?: number }
interface MemorySearchItem { uri: string; abstract?: string; score?: number }
interface MemorySearchResponse { ok: boolean; items?: MemorySearchItem[]; code?: string }
interface MemoryReadInput { uri: string; dshSessionId: string; maxChars?: number }
interface MemoryReadResponse { ok: boolean; uri?: string; content?: string; truncated?: boolean; code?: string }
interface MemoryRememberInput { content: string; dshSessionId: string; categoryHint?: string }
interface MemoryRememberResponse { ok: boolean; status: 'queued' | 'local_only' | 'failed'; code?: string }
interface MemoryForgetInput { uri: string; dshSessionId: string }
interface MemoryForgetResponse { ok: boolean; uri?: string; code?: string }

function memoryPort() {
  return {
    getControlSnapshot: vi.fn(async () => ({ connected: true, drainHealth: 'ok', mode: 'myfish_standard', strictEnabled: false, endpoint: '',
      activeSessions: { total: 0, ready: 0, pendingWrites: 0, disabled: 0 }, pendingQueueCount: 0, heldCount: 0,
      lastCommitAt: null, effectiveConfig: {}, overrideConflicts: [] })),
    checkHealthNow: vi.fn(async () => ({ ok: true, status: 200, checkedAt: T0 })),
    triggerDrainNow: vi.fn(async () => ({ ok: true, health: 'ok', replayed: 0, failed: 0, skipped: 0, held: 0,
      pendingQueueCount: 0, heldCount: 0, drainedAt: T0 })),
    syncOwnerProfile: vi.fn(async () => ({ status: 'synced' as const })),
    searchMemories: vi.fn(async (_input: MemorySearchInput): Promise<MemorySearchResponse> => ({ ok: true, items: [] })),
    readMemory: vi.fn(async (input: MemoryReadInput): Promise<MemoryReadResponse> => ({ ok: true, uri: input.uri, content: '', truncated: false })),
    rememberFact: vi.fn(async (_input: MemoryRememberInput): Promise<MemoryRememberResponse> => ({ ok: true, status: 'queued' })),
    forgetMemory: vi.fn(async (input: MemoryForgetInput): Promise<MemoryForgetResponse> => ({ ok: true, uri: input.uri })),
  }
}

function memoryPortWithoutNewTools() {
  const full = memoryPort()
  return {
    getControlSnapshot: full.getControlSnapshot,
    checkHealthNow: full.checkHealthNow,
    triggerDrainNow: full.triggerDrainNow,
    syncOwnerProfile: full.syncOwnerProfile,
  }
}

const runtimeInternals = (host: Host) => host.runtime as unknown as {
  roleProfile(input: { role: 'brain' | 'dialogue' | 'worker'; purpose?: string; taskRef?: string; turn?: 'decision' | 'progress'; audience: 'group' | 'private' | 'task' }): { tools: readonly string[]; hash: string } | undefined
  scopeLocalTools(input: { role: 'brain' | 'dialogue' | 'worker'; purpose?: string; taskRef?: string; turn?: 'decision' | 'progress'; audience: 'group' | 'private' | 'task' }): readonly string[]
  brainJobs: Map<string, Record<string, unknown>>
}

describe('brain memory tools closed loop (#60)', () => {
  it('runs read_ticket_report, memory_search, memory_remember, memory_forget then brain_decide in one owner-private turn', async () => {
    const memory = memoryPort()
    const host = await makeHost(memory)
    const channel = privateChannel()
    const { ticket } = seedTicket(host, 'mem-loop', channel)
    seedSealedArtifact(host, ticket, '设备 `nas-2` 运行正常。')
    memory.searchMemories.mockImplementation(async () => ({ ok: true, items: [{ uri: SELF_MEMORY, abstract: '主人的偏好：夜间静音', score: 0.9 }] }))
    memory.readMemory.mockImplementation(async () => ({ ok: true, uri: SELF_MEMORY, content: '偏好：夜间静音。', truncated: false }))
    memory.rememberFact.mockImplementation(async () => ({ ok: true, status: 'queued' }))
    memory.forgetMemory.mockImplementation(async input => ({ ok: true, uri: input.uri }))

    const trigger = qqTrigger('brain-mem-loop', '先看看记忆再决定', channel)
    const brain = await startBrain(host, trigger)
    const guard = host.toolGuards.get(brain.session)?.at(-1)
    expect(guard).toBeDefined()

    // Every memory tool and read_ticket_report share the { brain_aux_op: true } sentinel; brain_decide keeps its own.
    for (const call of [
      { name: 'read_ticket_report', arguments: { ticket_id: ticket.id } },
      { name: 'memory_search', arguments: { query: '偏好', limit: 2 } },
      { name: 'memory_read', arguments: { uri: SELF_MEMORY, max_chars: 500 } },
      { name: 'memory_remember', arguments: { content: '主人喜欢安静', category_hint: 'preference' } },
      { name: 'memory_forget', arguments: { uri: SELF_MEMORY } },
    ]) expect(guard!(call)).toBeUndefined()
    const decide = { name: 'brain_decide', arguments: { trigger_id: trigger.id, kind: 'ignore', reason: 'no work' } }
    expect(guard!(decide)).toBeUndefined()
    expect(guard!(decide)).not.toBe('ARGS_MISMATCH')

    let concluded = 0
    const exec = { signal: new AbortController().signal, concludeTurn: () => { concluded += 1 } }
    const runDirect = async (name: string, args: unknown): Promise<Record<string, unknown>> =>
      await host.tools.get(brain.session)!.get(name)!.execute(args, exec) as Record<string, unknown>

    const report = await runDirect('read_ticket_report', { ticket_id: ticket.id })
    expect(report).toMatchObject({ ok: true, ticket_id: ticket.id })
    expect(String(report.text)).toContain('nas-2')
    expect(concluded).toBe(0)

    const search = await runDirect('memory_search', { query: '偏好', limit: 2 })
    expect(search).toMatchObject({ ok: true, items: [{ uri: SELF_MEMORY, abstract: '主人的偏好：夜间静音', score: 0.9 }] })
    expect(memory.searchMemories).toHaveBeenCalledWith({ query: '偏好', dshSessionId: brain.session, limit: 2 })
    expect(concluded).toBe(0)

    const remember = await runDirect('memory_remember', { content: '主人喜欢安静', category_hint: 'preference' })
    expect(remember).toEqual({ ok: true, status: 'queued' })
    expect(memory.rememberFact).toHaveBeenCalledWith({ content: '主人喜欢安静', dshSessionId: brain.session, categoryHint: 'preference' })
    expect(concluded).toBe(0)

    const forget = await runDirect('memory_forget', { uri: SELF_MEMORY })
    expect(forget).toEqual({ ok: true, uri: SELF_MEMORY })
    expect(memory.forgetMemory).toHaveBeenCalledWith({ uri: SELF_MEMORY, dshSessionId: brain.session })
    expect(concluded).toBe(0)

    expect(await host.runTool(brain.session, 'brain_decide', decide.arguments)).toMatchObject({ decision: 'ignore' })
    expect(host.runtime.store.get(KV.router.pendingTriggers(LOGICAL_PRIVATE))).toBeUndefined()
    endBrain(host, brain.session)
  })

  it('keeps memory_search/memory_read in the group profile, hides writes, and passes the group Brain session id', async () => {
    const memory = memoryPort()
    const host = await makeHost(memory)
    const internals = runtimeInternals(host)
    const groupTools = internals.roleProfile({ role: 'brain', purpose: 'decision', audience: 'group' })?.tools ?? []
    expect(groupTools).toEqual(expect.arrayContaining(['read_ticket_report', 'memory_search', 'memory_read']))
    expect(groupTools).not.toContain('memory_remember')
    expect(groupTools).not.toContain('memory_forget')
    const privateTools = internals.roleProfile({ role: 'brain', purpose: 'decision', audience: 'private' })?.tools ?? []
    expect(privateTools).toEqual(expect.arrayContaining(['read_ticket_report', 'memory_search', 'memory_read', 'memory_remember', 'memory_forget']))
    expect(internals.scopeLocalTools({ role: 'brain', purpose: 'decision', audience: 'group' })).not.toContain('memory_remember')
    expect(internals.scopeLocalTools({ role: 'brain', purpose: 'task-execution', audience: 'private' })).not.toContain('memory_search')
    expect(internals.scopeLocalTools({ role: 'brain', purpose: 'decision', turn: 'progress', audience: 'private' })).not.toContain('memory_search')

    memory.searchMemories.mockImplementation(async () => ({ ok: true, items: [{ uri: PEER_MEMORY, abstract: '群记忆：部署在 192.168.50.23', score: 0.5 }] }))
    memory.readMemory.mockImplementation(async () => ({ ok: true, uri: PEER_MEMORY, content: '群记忆：部署在 192.168.50.23', truncated: false }))
    const privateTrigger = qqTrigger('brain-mem-group-private', '私聊查询', privateChannel())
    const privateBrain = await startBrain(host, privateTrigger)
    expect(await host.runTool(privateBrain.session, 'memory_search', { query: '私聊' })).toMatchObject({ ok: true })
    expect(memory.searchMemories).toHaveBeenLastCalledWith({ query: '私聊', dshSessionId: privateBrain.session, limit: 8 })
    const trigger = qqTrigger('brain-mem-group', '群记忆查询', groupChannel(), OWNER)
    const brain = await startBrain(host, trigger)
    expect(brain.session).not.toBe(privateBrain.session)
    const guard = host.toolGuards.get(brain.session)?.at(-1)
    expect(guard).toBeDefined()
    expect(guard!({ name: 'read_ticket_report', arguments: { ticket_id: 'ticket-any' } })).toBeUndefined()
    expect(guard!({ name: 'memory_search', arguments: { query: '部署' } })).toBeUndefined()
    expect(guard!({ name: 'memory_read', arguments: { uri: PEER_MEMORY } })).toBeUndefined()
    expect(guard!({ name: 'memory_remember', arguments: { content: '群用户尝试写入' } })).toBe('TOOL_NOT_IN_PROFILE')
    expect(guard!({ name: 'memory_forget', arguments: { uri: PEER_MEMORY } })).toBe('TOOL_NOT_IN_PROFILE')

    expect(await host.runTool(brain.session, 'memory_remember', { content: '群用户尝试写入' }))
      .toEqual({ ok: false, status: 'failed', code: 'MEMORY_WRITE_NOT_ALLOWED' })
    expect(await host.runTool(brain.session, 'memory_forget', { uri: PEER_MEMORY }))
      .toEqual({ ok: false, code: 'MEMORY_WRITE_NOT_ALLOWED' })
    expect(memory.rememberFact).not.toHaveBeenCalled()
    expect(memory.forgetMemory).not.toHaveBeenCalled()

    const search = await host.runTool(brain.session, 'memory_search', { query: '部署' })
    expect(search.ok).toBe(true)
    expect(memory.searchMemories).toHaveBeenCalledWith({ query: '部署', dshSessionId: brain.session, limit: 8 })
    expect(JSON.stringify(search)).toContain('[redacted]')
    expect(JSON.stringify(search)).not.toContain('192.168.50.23')

    const read = await host.runTool(brain.session, 'memory_read', { uri: PEER_MEMORY })
    expect(read).toMatchObject({ ok: true, uri: PEER_MEMORY, truncated: false })
    expect(String(read.content)).toContain('[redacted]')
    expect(String(read.content)).not.toContain('192.168.50.23')
    expect(memory.readMemory).toHaveBeenCalledWith({ uri: PEER_MEMORY, dshSessionId: brain.session, maxChars: 4000 })

    expect(await host.runTool(brain.session, 'brain_decide', { trigger_id: trigger.id, kind: 'ignore', reason: 'no work' }))
      .toMatchObject({ decision: 'ignore' })
    endBrain(host, brain.session)
    expect(await host.runTool(privateBrain.session, 'brain_decide', { trigger_id: privateTrigger.id, kind: 'ignore', reason: 'no work' }))
      .toMatchObject({ decision: 'ignore' })
    endBrain(host, privateBrain.session)
  })

  it('does not expose memory tools in a progress/callback profile', async () => {
    const host = await makeHost()
    const handle = await host.runtime.roleSessions.open({ logicalSessionId: LOGICAL_PRIVATE, role: 'brain', purpose: 'decision',
      turn: 'progress', generation: 1, audience: 'private', at: T0 })
    const guard = host.toolGuards.get(handle.agentSessionId)?.at(-1)
    expect(guard).toBeDefined()
    for (const name of ['memory_search', 'memory_read', 'memory_remember', 'memory_forget', 'read_ticket_report']) {
      expect(guard!({ name, arguments: {} })).toBe('TOOL_NOT_IN_PROFILE')
    }
    expect(guard!({ name: 'brain_progress_notify', arguments: { event_id: 'event-1', action: 'silent' } }))
      .not.toBe('TOOL_NOT_IN_PROFILE')
  })

  it('caps memory_forget at three and all auxiliary tools at six while keeping brain_decide slots usable', async () => {
    const memory = memoryPort()
    const host = await makeHost(memory)
    const trigger = qqTrigger('brain-mem-limits', '限额', privateChannel())
    const brain = await startBrain(host, trigger)
    const guard = host.toolGuards.get(brain.session)?.at(-1)
    expect(guard).toBeDefined()
    const forget = { name: 'memory_forget', arguments: { uri: SELF_MEMORY } }
    for (let index = 0; index < 3; index += 1) expect(guard!(forget)).toBeUndefined()
    expect(guard!(forget)).toBe('BRAIN_AUX_TOOL_LIMIT')
    const search = { name: 'memory_search', arguments: { query: 'x' } }
    for (let index = 0; index < 3; index += 1) expect(guard!(search)).toBeUndefined()
    expect(guard!({ name: 'read_ticket_report', arguments: { ticket_id: 'ticket-any' } })).toBe('BRAIN_AUX_DISPATCH_LIMIT')
    const decide = { name: 'brain_decide', arguments: { trigger_id: trigger.id, kind: 'ignore', reason: 'no work' } }
    expect(guard!(decide)).toBeUndefined()
    expect(guard!(decide)).not.toBe('ARGS_MISMATCH')
    expect(await host.runTool(brain.session, 'brain_decide', decide.arguments)).toMatchObject({ decision: 'ignore' })
    endBrain(host, brain.session)
  })

  it('sanitizes remembered facts, keeps inline code, rejects empty/over-2000 content and bounds categoryHint', async () => {
    const memory = memoryPort()
    const host = await makeHost(memory)
    const apiKey = ['sk', 'demo0123456789'].join('-')
    const trigger = qqTrigger('brain-mem-remember', '记住这件事', privateChannel())
    const brain = await startBrain(host, trigger)
    const content = `记住：设备 \`nas-2\` 的令牌是 ${apiKey}，配置在 /opt/example/app.json。\n    at handler (/opt/example/app.js:10:5)`
    expect(await host.runTool(brain.session, 'memory_remember', { content, category_hint: 'preference' }))
      .toEqual({ ok: true, status: 'queued' })
    const call = memory.rememberFact.mock.calls[0]![0]
    expect(call.dshSessionId).toBe(brain.session)
    expect(call.categoryHint).toBe('preference')
    expect(call.content).toContain('[redacted]')
    expect(call.content).toContain('[path]')
    expect(call.content).toContain('[stack]')
    expect(call.content).toContain('`nas-2`')
    expect(call.content).not.toContain(apiKey)
    expect(call.content).not.toContain('/opt/example')
    expect(call.content.length).toBeLessThanOrEqual(2000)

    expect(await host.runTool(brain.session, 'memory_remember', { content: 'A'.repeat(2001) }))
      .toEqual({ ok: false, status: 'failed', code: 'CONTENT_TOO_LONG' })
    expect(await host.runTool(brain.session, 'memory_remember', { content: '   ' }))
      .toEqual({ ok: false, status: 'failed', code: 'INVALID_CONTENT' })
    expect(memory.rememberFact).toHaveBeenCalledTimes(1)
    await expect(host.runTool(brain.session, 'memory_remember', { content: '事实', category_hint: 'x'.repeat(65) })).rejects.toThrow()
    expect(memory.rememberFact).toHaveBeenCalledTimes(1)
    expect(await host.runTool(brain.session, 'brain_decide', { trigger_id: trigger.id, kind: 'ignore', reason: 'no work' }))
      .toMatchObject({ decision: 'ignore' })
    endBrain(host, brain.session)
  })

  it('refuses memory_remember for injected, replayed and control triggers', async () => {
    const scenarios: readonly [string, Record<string, unknown>][] = [
      ['injected', { injected: true }],
      ['replayed', { replayed: true }],
      ['control', { control: true }],
    ]
    for (const [label, meta] of scenarios) {
      const memory = memoryPort()
      const host = await makeHost(memory)
      const trigger = qqTrigger(`brain-mem-${label}`, '记住这件事', privateChannel(), OWNER, meta)
      const brain = await startBrain(host, trigger)
      expect(await host.runTool(brain.session, 'memory_remember', { content: '不该被记住' }))
        .toEqual({ ok: false, status: 'failed', code: 'NOT_OWNER_PRIVATE' })
      expect(memory.rememberFact).not.toHaveBeenCalled()
      expect(await host.runTool(brain.session, 'brain_decide', { trigger_id: trigger.id, kind: 'ignore', reason: 'no work' }))
        .toMatchObject({ decision: 'ignore' })
      endBrain(host, brain.session)
    }
  })

  it('refuses memory_remember and memory_forget for a non-owner private chat', async () => {
    const memory = memoryPort()
    const host = await makeHost(memory)
    const trigger = qqTrigger('brain-mem-other', '记住这件事', privateChannel(OTHER), OTHER)
    const brain = await startBrain(host, trigger)
    expect(await host.runTool(brain.session, 'memory_remember', { content: '不该被记住' }))
      .toEqual({ ok: false, status: 'failed', code: 'NOT_OWNER_PRIVATE' })
    expect(await host.runTool(brain.session, 'memory_forget', { uri: SELF_MEMORY }))
      .toEqual({ ok: false, code: 'NOT_OWNER_PRIVATE' })
    expect(memory.rememberFact).not.toHaveBeenCalled()
    expect(memory.forgetMemory).not.toHaveBeenCalled()
    expect(await host.runTool(brain.session, 'brain_decide', { trigger_id: trigger.id, kind: 'ignore', reason: 'no work' }))
      .toMatchObject({ decision: 'ignore' })
    endBrain(host, brain.session)
  })

  it('refuses every memory tool on a Worker callback turn', async () => {
    const memory = memoryPort()
    const host = await makeHost(memory)
    const trigger = qqTrigger('brain-mem-callback', '普通消息', privateChannel())
    const brain = await startBrain(host, trigger)
    const internals = runtimeInternals(host)
    const job = internals.brainJobs.get(LOGICAL_PRIVATE)!
    job.callback = { eventId: 'event-cb', ticketId: 'ticket-cb', state: 'blocked', summary: '等待处理', channel: privateChannel() }
    try {
      expect(await host.runTool(brain.session, 'memory_remember', { content: '回调中写入' }))
        .toEqual({ ok: false, status: 'failed', code: 'MEMORY_NOT_DECISION_TURN' })
      expect(await host.runTool(brain.session, 'memory_forget', { uri: SELF_MEMORY }))
        .toEqual({ ok: false, code: 'MEMORY_NOT_DECISION_TURN' })
      expect(await host.runTool(brain.session, 'memory_search', { query: 'x' }))
        .toEqual({ ok: false, code: 'MEMORY_NOT_DECISION_TURN' })
      expect(await host.runTool(brain.session, 'memory_read', { uri: SELF_MEMORY }))
        .toEqual({ ok: false, code: 'MEMORY_NOT_DECISION_TURN' })
    } finally {
      delete job.callback
    }
    expect(memory.rememberFact).not.toHaveBeenCalled()
    expect(memory.forgetMemory).not.toHaveBeenCalled()
    expect(memory.searchMemories).not.toHaveBeenCalled()
    expect(memory.readMemory).not.toHaveBeenCalled()
    expect(await host.runTool(brain.session, 'brain_decide', { trigger_id: trigger.id, kind: 'ignore', reason: 'no work' }))
      .toMatchObject({ decision: 'ignore' })
    endBrain(host, brain.session)
  })

  it('sanitizes and truncates memory_search/memory_read results, bounds limits and drops unsafe URIs', async () => {
    const memory = memoryPort()
    const host = await makeHost(memory)
    const apiKey = ['sk', 'demo0123456789'].join('-')
    const trigger = qqTrigger('brain-mem-search', '查询记忆', privateChannel())
    const brain = await startBrain(host, trigger)
    memory.searchMemories.mockImplementation(async () => ({
      ok: true,
      items: [
        { uri: SELF_MEMORY, abstract: `偏好：设备 \`nas-2\` 令牌 ${apiKey}，配置 /opt/example/app.json`, score: 0.9 },
        { uri: 'viking://user/owner/memories/preferences/*.md', abstract: '通配', score: 0.8 },
        { uri: 'viking://user/owner/memories/preferences/other.md', abstract: '第二条', score: 0.7 },
      ],
    }))
    const search = await host.runTool(brain.session, 'memory_search', { query: '偏好', limit: 2 })
    expect(search.ok).toBe(true)
    const items = search.items as { uri: string; abstract?: string; score?: number }[]
    expect(items.length).toBeLessThanOrEqual(2)
    expect(items[0]!.uri).toBe(SELF_MEMORY)
    expect(items[0]!.abstract).toContain('[redacted]')
    expect(items[0]!.abstract).toContain('[path]')
    expect(items[0]!.abstract).toContain('`nas-2`')
    expect(items[0]!.abstract).not.toContain(apiKey)
    expect(items.some(item => item.uri.includes('*'))).toBe(false)
    expect(memory.searchMemories).toHaveBeenCalledWith({ query: '偏好', dshSessionId: brain.session, limit: 2 })

    expect(await host.runTool(brain.session, 'memory_search', { query: 'x'.repeat(501) }))
      .toEqual({ ok: false, code: 'QUERY_TOO_LONG' })
    expect(await host.runTool(brain.session, 'memory_search', { query: '   ' }))
      .toEqual({ ok: false, code: 'INVALID_QUERY' })
    expect(memory.searchMemories).toHaveBeenCalledTimes(1)

    memory.readMemory.mockImplementation(async (input) => ({
      ok: true, uri: input.uri,
      content: `开头 ${apiKey} /opt/example/app.json \`nas-2\` ${'B'.repeat(300)}`,
      truncated: false,
    }))
    const read = await host.runTool(brain.session, 'memory_read', { uri: SELF_MEMORY, max_chars: 120 })
    expect(read).toMatchObject({ ok: true, uri: SELF_MEMORY, truncated: true, maxChars: 120 })
    expect(String(read.content).length).toBeLessThanOrEqual(120)
    expect(String(read.content)).toContain('[redacted]')
    expect(String(read.content)).not.toContain(apiKey)
    expect(String(read.content)).not.toContain('/opt/example')
    expect(String(read.content)).toContain('`nas-2`')
    expect(memory.readMemory).toHaveBeenCalledWith({ uri: SELF_MEMORY, dshSessionId: brain.session, maxChars: 120 })

    const defaultRead = await host.runTool(brain.session, 'memory_read', { uri: SELF_MEMORY })
    expect(defaultRead).toMatchObject({ ok: true, maxChars: 4000 })
    expect(String(defaultRead.content).length).toBeLessThanOrEqual(4000)
    expect(memory.readMemory).toHaveBeenLastCalledWith({ uri: SELF_MEMORY, dshSessionId: brain.session, maxChars: 4000 })

    for (const uri of [
      'viking://user/owner/memories/../secret.md',
      'viking://user/owner/memories/preferences/',
      'viking://user/owner/memories/preferences/*.md',
      'viking://user/owner/memories/preferences/a.md?x=1',
      '/opt/example/app.json',
    ]) expect(await host.runTool(brain.session, 'memory_read', { uri })).toEqual({ ok: false, code: 'INVALID_URI' })
    expect(memory.readMemory).toHaveBeenCalledTimes(2)
    expect(await host.runTool(brain.session, 'brain_decide', { trigger_id: trigger.id, kind: 'ignore', reason: 'no work' }))
      .toMatchObject({ decision: 'ignore' })
    endBrain(host, brain.session)
  })

  it('validates memory_forget leaf URIs and refuses directories, roots, traversal, wildcards and non-memory paths', async () => {
    const memory = memoryPort()
    const host = await makeHost(memory)
    const trigger = qqTrigger('brain-mem-forget', '忘掉这条', privateChannel())
    const brain = await startBrain(host, trigger)
    const bad = [
      'viking://user/owner/memories',
      'viking://user/owner/memories/',
      'viking://user/owner/memories/preferences',
      'viking://user/owner/memories/preferences/entities',
      'viking://user/owner/memories/preferences/*.md',
      'viking://user/owner/memories/preferences/../note.md',
      'viking://user/owner/memories/preferences/note.md?x=1',
      'viking://user/owner/memories/preferences/note',
      '/opt/example/note.md',
    ]
    for (const uri of bad) expect(await host.runTool(brain.session, 'memory_forget', { uri })).toEqual({ ok: false, code: 'INVALID_URI' })
    expect(memory.forgetMemory).not.toHaveBeenCalled()

    expect(await host.runTool(brain.session, 'memory_forget', { uri: SELF_MEMORY })).toEqual({ ok: true, uri: SELF_MEMORY })
    expect(memory.forgetMemory).toHaveBeenCalledWith({ uri: SELF_MEMORY, dshSessionId: brain.session })
    // A peer leaf under the allowed group root is structurally a single memory file too.
    expect(await host.runTool(brain.session, 'memory_forget', { uri: PEER_MEMORY })).toEqual({ ok: true, uri: PEER_MEMORY })
    expect(await host.runTool(brain.session, 'brain_decide', { trigger_id: trigger.id, kind: 'ignore', reason: 'no work' }))
      .toMatchObject({ decision: 'ignore' })
    endBrain(host, brain.session)
  })

  it('degrades to controlled codes when the memory service or its new methods are absent', async () => {
    const legacy = memoryPortWithoutNewTools()
    const host = await makeHost(legacy)
    const trigger = qqTrigger('brain-mem-legacy', '查询记忆', privateChannel())
    const brain = await startBrain(host, trigger)
    expect(await host.runTool(brain.session, 'memory_search', { query: '偏好' })).toEqual({ ok: false, code: 'MEMORY_TOOL_UNAVAILABLE' })
    expect(await host.runTool(brain.session, 'memory_read', { uri: SELF_MEMORY })).toEqual({ ok: false, code: 'MEMORY_TOOL_UNAVAILABLE' })
    expect(await host.runTool(brain.session, 'memory_remember', { content: '事实' })).toEqual({ ok: false, status: 'failed', code: 'MEMORY_TOOL_UNAVAILABLE' })
    expect(await host.runTool(brain.session, 'memory_forget', { uri: SELF_MEMORY })).toEqual({ ok: false, code: 'MEMORY_TOOL_UNAVAILABLE' })
    expect(await host.runTool(brain.session, 'brain_decide', { trigger_id: trigger.id, kind: 'ignore', reason: 'no work' }))
      .toMatchObject({ decision: 'ignore' })
    endBrain(host, brain.session)

    const noServiceHost = await makeHost(null)
    const noServiceTrigger = qqTrigger('brain-mem-absent', '查询记忆', privateChannel())
    const noServiceBrain = await startBrain(noServiceHost, noServiceTrigger)
    expect(await noServiceHost.runTool(noServiceBrain.session, 'memory_search', { query: '偏好' })).toEqual({ ok: false, code: 'MEMORY_UNAVAILABLE' })
    expect(await noServiceHost.runTool(noServiceBrain.session, 'memory_read', { uri: SELF_MEMORY })).toEqual({ ok: false, code: 'MEMORY_UNAVAILABLE' })
    expect(await noServiceHost.runTool(noServiceBrain.session, 'memory_remember', { content: '事实' })).toEqual({ ok: false, status: 'failed', code: 'MEMORY_UNAVAILABLE' })
    expect(await noServiceHost.runTool(noServiceBrain.session, 'memory_forget', { uri: SELF_MEMORY })).toEqual({ ok: false, code: 'MEMORY_UNAVAILABLE' })
    expect(await noServiceHost.runTool(noServiceBrain.session, 'brain_decide', { trigger_id: noServiceTrigger.id, kind: 'ignore', reason: 'no work' }))
      .toMatchObject({ decision: 'ignore' })
    endBrain(noServiceHost, noServiceBrain.session)
  })
})
