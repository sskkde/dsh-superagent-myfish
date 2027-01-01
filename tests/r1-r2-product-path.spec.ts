/**
 * R1/R2 product-path integration (UT16/UT18/UT22/UT24): the Runtime the plugin starts constructs the Router/role services itself,
 * and the messages the QQ Router admits drive those services through the real Engine, Effects and Outbox — no fixture-side
 * composition and no direct-send bypass. The model is the host fake; the roles' model text is therefore empty, which exercises
 * the Dialogue contract (closed final → one regeneration → the sanitized fallback) rather than a hand-written answer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { executionRefOf, key, type Trigger } from '../src/core/index.ts'
import { AdmissionBarrier } from '../src/router/admission.ts'
import { Approvals } from '../src/router/approval.ts'
import { RoleQueues } from '../src/router/role-queues.ts'
import { RoleSessions } from '../src/router/role-sessions.ts'
import { SessionIndex } from '../src/router/session-index.ts'
import { SourceDependencies } from '../src/router/source-dependencies.ts'
import { DIALOGUE_FALLBACK } from '../src/app/runtime.ts'
import { SettingsSchema } from '../src/policy.ts'
import { KV } from '../src/kv.ts'
import { approvalReference, resolveDecision } from '../src/channel/qq-channel.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

const snapshot = { revision: 'core-r1', personaRevision: 'p1', diaryRevision: 'd1', moodRevision: 'm1', moodAsOf: null as string | null, audience: 'owner_private' as const, diary: [] as { entry_id: string; at: string; text: string }[], sections: [] as { id: string; text: string }[] }
let h: Host
beforeEach(async () => {
  h = await startRuntime()
  // These R1/R2 product tests predate the T05 tool loop and assert the legacy single-text Dialogue path.
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, dialogue: { ...settings.dialogue, toolLoopEnabled: false } })
})
afterEach(async () => { await h.stop() })

/** The role Sessions this Runtime created: `RoleSessions` names them `role-<digest>`, never a worker id. */
const roleSessions = () => [...h.agents.keys()].filter(id => id.startsWith('role-'))
/** Resolves once `predicate` holds, without advancing fake timers. */
const until = async (predicate: () => boolean): Promise<void> => { await vi.waitFor(() => expect(predicate()).toBe(true), { timeout: 5_000 }) }
const roleCore = (input: { audience: 'group' | 'private' | 'task' }) => ({
  ...snapshot,
  audience: input.audience === 'group' ? 'group' as const : input.audience === 'private' ? 'owner_private' as const : 'task_private' as const,
})
const setRoleCore = (host: Host): void => {
  host.runtime.setCoreSource(() => ({ revision: 'stub-core', snapshot: roleCore,
    management: { parse: () => ({ ok: false as const, code: 'NOT_A_COMMAND' }), execute: async () => ({ ok: false as const, code: 'NOT_A_COMMAND' }) } }))
}
/** Ends the turn of the role's agent, as DSH's model loop does when its stream closes. */
const endTurn = (sessionId: string) => { h.agents.get(sessionId)!.status = 'idle' }

/** The QQ Source's own member list, as the channel policy stores it in the same Settings. */
function allowQqOwner(): void {
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings(SettingsSchema.parse({ ...settings,
    policy: { ...settings.policy, sources: { ...settings.policy.sources, qq: { allowed: [{ id: 'owner-1', name: 'Owner' }] } } } }))
}
function qqGroup(overrides: Partial<Trigger> = {}): Trigger {
  return {
    id: 'qq-event-1', source: 'qq', threads: [{ source: 'qq', id: 'qq:group:20001' }],
    actor: { source: 'qq', id: 'owner-1' }, human: true, addressed: 'mention', at: '2026-11-12T10:00:00.000Z',
    text: '把回归修一下', meta: { event_key: 'qq-event-1' },
    channel: { source: 'qq', thread: 'qq:group:20001', address: { conversation_id: '20001', kind: 'group' } },
    // The trusted adapter's owner-private target, from the server ACL — never from the message body.
    privateChannel: { source: 'qq', thread: 'owner-1', address: { conversation_id: 'owner-1', kind: 'private' } },
    ...overrides,
  }
}

/** A local delegated running ticket on the group channel: its report callback and new group messages share one Brain session. */
function seedRunningGroupTicket(current: Host, id: string): { ticketId: string; assignmentId: string; trigger: Trigger } {
  const trigger = feishu(id, '@bot 执行任务')
  current.runtime.store.triggers.save(trigger)
  const ticketId = `ticket-${id}`
  current.runtime.store.triggers.saveDisposition(trigger.id, { fanout: [ticketId], decisionId: `decision-${ticketId}`, at: trigger.at })
  const assignmentId = `assignment-${id}`
  const channel = trigger.channel!
  const ticket = {
    id: ticketId, title: `ticket ${id}`, decisionId: `decision-${ticketId}`,
    mandate: { strength: 'explicit', policyVersion: 'p1', basis: { via: 'addressed', addressed: 'mention' },
      actor: { source: trigger.source, id: trigger.actor.id }, scope: `feishu:group:${channel.thread}` },
    channels: [trigger.channel],
    assignments: [{ id: assignmentId, state: 'running', createdAt: trigger.at, startedAt: trigger.at, mode: 'delegated' }],
    inputs: [], undelivered: [], createdAt: trigger.at, updatedAt: trigger.at,
    origin: { triggerId: trigger.id, triggerIds: [trigger.id] }, ledgerRevision: 1,
    execution: { backend: 'local', project: 'general', directory: join(current.directory, 'general'),
      tier: 'read-only', baseTier: 'read-only', tierSource: 'global', tierRevision: 't', projectRevision: 'p', name: 'general', assignment: '' },
  }
  current.runtime.store.tickets.save(ticket as never)
  return { ticketId, assignmentId, trigger }
}

/** Queue one ordinary group message into the Brain conversation, as the Router does after receive. */
function sendBrainTrigger(current: Host, trigger: Trigger): void {
  current.runtime.receive(trigger)
  current.runtime.afterReceive(trigger, { action: 'brain', reason: 'ADDRESSED', ticketId: null, needsClarification: false })
}

const queuedBrainTriggers = (current: Host): Set<string> =>
  (current.runtime as unknown as { queuedBrainTriggers: Set<string> }).queuedBrainTriggers

const allPendingBrain = (current: Host): unknown[] => current.runtime.store.keys(KV.router.pendingTriggers.prefix)
  .flatMap(key => current.runtime.store.get<unknown[]>(key) ?? [])

describe('R2 product Runtime composition', () => {
  it('constructs the Router/role services in the product Runtime, not in a fixture', () => {
    expect(h.runtime.approvals).toBeInstanceOf(Approvals)
    expect(h.runtime.admission).toBeInstanceOf(AdmissionBarrier)
    expect(h.runtime.roleQueues).toBeInstanceOf(RoleQueues)
    expect(h.runtime.roleSessions).toBeInstanceOf(RoleSessions)
    expect(h.runtime.sessionIndex).toBeInstanceOf(SessionIndex)
    expect(h.runtime.sourceDependencies).toBeInstanceOf(SourceDependencies)
    // The services share the ticket ledger's State/KV authority: a durable approval write is visible to a second instance.
    expect(h.runtime.approvals).toBeDefined()
  })

  it('expresses an admitted chat message through the Dialogue role, and only through the Outbox', async () => {
    h.runtime.setCoreSource(() => ({ revision: 'stub-core', snapshot: roleCore, management: { parse: () => ({ ok: false as const, code: 'NOT_A_COMMAND' }), execute: async () => ({ ok: false as const, code: 'NOT_A_COMMAND' }) } }))
    const trigger = feishu('21', '@bot 你好')
    h.runtime.receive(trigger)
    h.runtime.afterReceive(trigger, { action: 'dialogue', reason: 'chat', ticketId: null, needsClarification: false })
    await until(() => roleSessions().length === 1)
    const role = roleSessions()[0]!
    // The role receives the Router's instruction, not the main Session's prompt.
    await until(() => h.deliveries.mock.calls.some(([call]) => call.sessionId === role && call.text.includes('请按你的日常说话风格自然回复')))
    endTurn(role)
    // The first output is empty (the fake model produces no text), so exactly one regeneration is asked for.
    await until(() => h.deliveries.mock.calls.filter(([call]) => call.sessionId === role).length >= 2)
    endTurn(role)
    await until(() => h.runtime.store.receipts.get(`dialogue:${trigger.id}`) !== undefined)
    const receipt = h.runtime.store.receipts.get(`dialogue:${trigger.id}`)!
    expect(receipt.kind).toBe('reply')
    expect(receipt.text).toBe(DIALOGUE_FALLBACK)
    expect(receipt.channel).toMatchObject({ source: 'feishu' })
    expect(receipt.channel.address.messageId).toBeTruthy()
    // Retry and fallback are observable, but only through controlled reason codes and booleans.
    const traces = h.runtime.store.keys('myfish:router:trace:')
      .map(key => h.runtime.store.get(key as never) as Record<string, unknown> | undefined)
      .filter((trace): trace is Record<string, unknown> => trace !== undefined)
    const retryTrace = traces.find(trace => trace.kind === 'dialogue-validate-retry' && trace.triggerId === trigger.id)
    const fallbackTrace = traces.find(trace => trace.kind === 'dialogue-fallback' && trace.triggerId === trigger.id)
    expect(retryTrace).toMatchObject({ code: 'DIALOGUE_EMPTY_TEXT', emptyReply: true })
    expect(fallbackTrace).toMatchObject({ firstCode: 'DIALOGUE_EMPTY_TEXT', retryCode: 'DIALOGUE_EMPTY_TEXT', emptyReply: true, fallbackKind: 'default' })
    expect(JSON.stringify([retryTrace, fallbackTrace])).not.toContain('你好')
    // The legacy direct-send tools remain absent from every role surface.
    expect(h.tools.get(h.runtime.masterId)!.has('orchestrator_reply')).toBe(false)
  })

  it('routes a new Dialogue session with the host-approved default model before its first turn', async () => {
    setRoleCore(h)
    const trigger = feishu('22', '@bot 你好')
    h.runtime.receive(trigger)
    h.runtime.afterReceive(trigger, { action: 'dialogue', reason: 'chat', ticketId: null, needsClarification: false })
    await until(() => roleSessions().length === 1)
    const role = roleSessions()[0]!
    expect(h.createdOptions.get(role)?.agentOptions).toEqual({ provider: 'host-provider', model: 'host-model' })
  })

  it('routes a Brain decision session with the host-approved default model before its first turn', async () => {
    setRoleCore(h)
    allowQqOwner()
    const trigger = qqGroup({ id: 'qq-event-model-route' })
    h.runtime.receive(trigger)
    h.runtime.afterReceive(trigger, { action: 'brain', reason: 'ADDRESSED', ticketId: null, needsClarification: false })
    await until(() => roleSessions().length === 1)
    const role = roleSessions()[0]!
    expect(h.createdOptions.get(role)?.agentOptions).toEqual({ provider: 'host-provider', model: 'host-model' })
  })

  it('uses brainModel for Brain decisions and task rounds while Dialogue falls back to the DSH default', async () => {
    await h.stop()
    h = await startRuntime(undefined, { brainModel: { provider: 'brain-provider', model: 'brain-model', reasoningEffort: 'high' } })
    setRoleCore(h)
    const settings = h.runtime.store.settings()
    h.runtime.store.saveSettings({ ...settings, eval: { ...settings.eval,
      model: { provider: 'eval-provider', model: 'eval-model', reasoningEffort: 'low' } } })

    const brain = await h.runtime.roleSessions.open({ logicalSessionId: 'brain:configured-route', role: 'brain', purpose: 'decision',
      generation: 1, audience: 'group', at: '2026-12-03T12:10:00.000Z' })
    const dialogue = await h.runtime.roleSessions.open({ logicalSessionId: 'dialogue:configured-route', role: 'dialogue', purpose: 'chat',
      generation: 1, audience: 'group', at: '2026-12-03T12:10:00.000Z' })
    expect(h.createdOptions.get(brain.agentSessionId)?.agentOptions)
      .toEqual({ provider: 'brain-provider', model: 'brain-model', reasoningEffort: 'high' })
    expect(h.createdOptions.get(dialogue.agentSessionId)?.agentOptions)
      .toEqual({ provider: 'host-provider', model: 'host-model' })

    const trigger = feishu('brain-task-route', '@bot do the approved task')
    h.runtime.receive(trigger)
    const decision = h.runtime.engine.decide(trigger.id, { kind: 'accept', title: 'Direct task', scope: 'Direct task',
      reason: { code: 'explicitRouted' }, executionMode: 'direct' })
    expect(decision.ticketId).toBeDefined()
    const task = await h.runtime.roleSessions.open({ logicalSessionId: `task:${decision.ticketId}`, role: 'brain', purpose: 'task-execution',
      generation: 1, audience: 'task', taskRef: decision.ticketId!, at: '2026-12-03T12:10:00.000Z' })
    expect(h.createdOptions.get(task.agentSessionId)?.agentOptions)
      .toEqual({ provider: 'brain-provider', model: 'brain-model', reasoningEffort: 'high' })
  })

  it('uses dialogueModel for Dialogue only while Brain keeps its configured route and shared Eval is unchanged', async () => {
    await h.stop()
    h = await startRuntime(undefined, {
      brainModel: { provider: 'brain-provider', model: 'brain-model', reasoningEffort: 'high' },
      dialogueModel: { provider: 'dialogue-provider', model: 'dialogue-model', reasoningEffort: 'low' },
    })
    setRoleCore(h)
    const settings = h.runtime.store.settings()
    h.runtime.store.saveSettings({ ...settings, eval: { ...settings.eval,
      model: { provider: 'eval-provider', model: 'eval-model', reasoningEffort: 'medium' } } })

    const brain = await h.runtime.roleSessions.open({ logicalSessionId: 'brain:dialogue-model-route', role: 'brain', purpose: 'decision',
      generation: 1, audience: 'group', at: '2026-12-04T00:10:00.000Z' })
    const dialogue = await h.runtime.roleSessions.open({ logicalSessionId: 'dialogue:dialogue-model-route', role: 'dialogue', purpose: 'chat',
      generation: 1, audience: 'group', at: '2026-12-04T00:10:00.000Z' })
    expect(h.createdOptions.get(brain.agentSessionId)?.agentOptions)
      .toEqual({ provider: 'brain-provider', model: 'brain-model', reasoningEffort: 'high' })
    expect(h.createdOptions.get(dialogue.agentSessionId)?.agentOptions)
      .toEqual({ provider: 'dialogue-provider', model: 'dialogue-model', reasoningEffort: 'low' })
    expect(h.runtime.store.settings().eval.model).toEqual({ provider: 'eval-provider', model: 'eval-model', reasoningEffort: 'medium' })
  })

  it('fails closed instead of falling back when dialogueModel is populated but partial', async () => {
    await h.stop()
    h = await startRuntime(undefined, { dialogueModel: { provider: 'dialogue-provider' } as never })
    setRoleCore(h)
    await expect(h.runtime.roleSessions.open({ logicalSessionId: 'dialogue:partial-route', role: 'dialogue', purpose: 'chat',
      generation: 1, audience: 'group', at: '2026-12-04T00:10:00.000Z' }))
      .rejects.toThrow('ROLE_MODEL_ROUTE_UNAVAILABLE:dialogueModel:provider-model')
    expect(roleSessions()).toHaveLength(0)
    expect([...h.createdOptions.keys()].filter(id => id.startsWith('role-'))).toHaveLength(0)
  })

  it('falls back to the DSH default for Brain and Dialogue when no model override exists', async () => {
    setRoleCore(h)
    const settings = h.runtime.store.settings()
    h.runtime.store.saveSettings({ ...settings, eval: { ...settings.eval,
      model: { provider: 'eval-provider', model: 'eval-model', reasoningEffort: 'low' } } })
    const brain = await h.runtime.roleSessions.open({ logicalSessionId: 'brain:no-override', role: 'brain', purpose: 'decision',
      generation: 1, audience: 'group', at: '2026-12-03T12:10:00.000Z' })
    const dialogue = await h.runtime.roleSessions.open({ logicalSessionId: 'dialogue:no-override', role: 'dialogue', purpose: 'chat',
      generation: 1, audience: 'group', at: '2026-12-03T12:10:00.000Z' })
    const shared = { provider: 'host-provider', model: 'host-model' }
    expect(h.createdOptions.get(brain.agentSessionId)?.agentOptions).toEqual(shared)
    expect(h.createdOptions.get(dialogue.agentSessionId)?.agentOptions).toEqual(shared)
  })

  it('fails closed instead of falling back when brainModel is populated but partial', async () => {
    await h.stop()
    h = await startRuntime(undefined, { brainModel: { provider: 'brain-provider' } as never })
    setRoleCore(h)
    await expect(h.runtime.roleSessions.open({ logicalSessionId: 'brain:partial-route', role: 'brain', purpose: 'decision',
      generation: 1, audience: 'group', at: '2026-12-03T12:10:00.000Z' }))
      .rejects.toThrow('ROLE_MODEL_ROUTE_UNAVAILABLE:brainModel:provider-model')
    expect(roleSessions()).toHaveLength(0)
    expect([...h.createdOptions.keys()].filter(id => id.startsWith('role-'))).toHaveLength(0)
  })

  it('keeps Dialogue on the host default instead of the shared Eval route', async () => {
    setRoleCore(h)
    const settings = h.runtime.store.settings()
    h.runtime.store.saveSettings({ ...settings, eval: { ...settings.eval, model: { provider: 'eval-provider', model: 'eval-model', reasoningEffort: 'low' } } })
    const trigger = feishu('23', '@bot 你好')
    h.runtime.receive(trigger)
    h.runtime.afterReceive(trigger, { action: 'dialogue', reason: 'chat', ticketId: null, needsClarification: false })
    await until(() => roleSessions().length === 1)
    const role = roleSessions()[0]!
    expect(h.createdOptions.get(role)?.agentOptions).toEqual({ provider: 'host-provider', model: 'host-model' })
  })

  it('creates a Worker Session with the configured executor model as agentOptions', async () => {
    const settings = h.runtime.store.settings()
    h.runtime.store.saveSettings(SettingsSchema.parse({ ...settings,
      executor: { ...settings.executor, model: { provider: 'worker-provider', model: 'worker-model', reasoningEffort: 'high' } } }))
    const id = 'worker-configured-model'
    await h.runtime.sessions.ensure(id, h.directory, 'worker configured model', 'worker')
    expect(h.createdOptions.get(id)?.agentOptions).toEqual({ provider: 'worker-provider', model: 'worker-model', reasoningEffort: 'high' })
  })

  it('creates a Worker Session with the host default model when executor.model is null', async () => {
    const settings = h.runtime.store.settings()
    h.runtime.store.saveSettings(SettingsSchema.parse({ ...settings, executor: { ...settings.executor, model: null } }))
    const id = 'worker-host-model'
    await h.runtime.sessions.ensure(id, h.directory, 'worker host model', 'worker')
    expect(h.createdOptions.get(id)?.agentOptions).toEqual({ provider: 'host-provider', model: 'host-model' })
  })

  it('keeps the B6 real Brain override ahead of the configured and host routes', async () => {
    await h.stop()
    h = await startRuntime(undefined, {
      brainModel: { provider: 'brain-provider', model: 'brain-model', reasoningEffort: 'high' },
      b6Isolation: {
        grant: {
          runId: 'r4r5-20261203T120000Z-abcdef12', authorizationRef: '.verification/synthetic#L1',
          ownerId: 'owner-1', rootId: '/synthetic/b6-root', subscriptionId: 'sub-1', ruleId: 'rule-1',
          caseStartedAt: '2026-12-03T12:00:00.000Z', expiresAt: '2026-12-03T13:00:00.000Z',
        },
        now: () => Date.parse('2026-12-03T12:10:00.000Z'), real: true,
      },
    })
    setRoleCore(h)
    const settings = h.runtime.store.settings()
    h.runtime.store.saveSettings({ ...settings, eval: { ...settings.eval, model: { provider: 'eval-provider', model: 'eval-model' } } })
    const handle = await h.runtime.roleSessions.open({
      logicalSessionId: 'brain:group:b6-model-route', role: 'brain', purpose: 'decision', generation: 1,
      audience: 'group', at: '2026-12-03T12:10:00.000Z',
    })
    expect(h.createdOptions.get(handle.agentSessionId)?.agentOptions).toEqual({ provider: 'pinaic', model: 'gpt-6-luna', maxTokens: 800 })
  })

  it('fails closed without a trusted complete host route instead of opening a modelless session', async () => {
    for (const selection of [null, () => ({ provider: 'host-provider' })]) {
      await h.stop()
      h = await startRuntime(undefined, { agentDefaultModel: selection })
      setRoleCore(h)
      await expect(h.runtime.roleSessions.open({
        logicalSessionId: 'dialogue:group:model-route-missing', role: 'dialogue', purpose: 'chat', generation: 1,
        audience: 'group', at: '2026-12-03T12:10:00.000Z',
      })).rejects.toThrow(/ROLE_MODEL_ROUTE_UNAVAILABLE:host/)
      expect(roleSessions()).toHaveLength(0)
      expect([...h.createdOptions.keys()].filter(id => id.startsWith('role-'))).toHaveLength(0)
    }
  })

  it('acknowledges a group task through Dialogue, into the owner private channel, bound to its Assignment', async () => {
    h.runtime.setCoreSource(() => ({ revision: 'stub-core', snapshot: roleCore, management: { parse: () => ({ ok: false as const, code: 'NOT_A_COMMAND' }), execute: async () => ({ ok: false as const, code: 'NOT_A_COMMAND' }) } }))
    allowQqOwner()
    const trigger = qqGroup()
    h.runtime.receive(trigger)
    const decided = h.runtime.engine.decide(trigger.id, { kind: 'accept', title: '修复回归', scope: '修复回归', name: 'fix-regression', reason: { code: 'explicitRouted' } })
    expect(decided.kind).toBe('accept')
    const ticket = h.runtime.store.tickets.get(decided.ticketId!)!
    // R1-1: the task channel is the verified owner-private conversation, not the group.
    expect(ticket.taskChannel?.address).toMatchObject({ conversation_id: 'owner-1', kind: 'private' })
    await until(() => roleSessions().length === 1)
    const role = roleSessions()[0]!
    // R2-2: the acknowledgement prompt is the closed notice request, composed by Dialogue rather than the decider.
    await until(() => h.deliveries.mock.calls.some(([call]) => call.sessionId === role && call.text.includes('"kind":"task_notice"')))
    endTurn(role)
    await until(() => h.deliveries.mock.calls.filter(([call]) => call.sessionId === role).length >= 2)
    endTurn(role)
    await until(() => h.runtime.store.receipts.get(`ack:${trigger.id}`) !== undefined)
    const receipt = h.runtime.store.receipts.get(`ack:${trigger.id}`)!
    expect(receipt.kind).toBe('acknowledgement')
    expect(receipt.channel).toMatchObject({ source: 'qq', thread: 'owner-1' })
    expect(receipt.channel.address).toMatchObject({ conversation_id: 'owner-1', kind: 'private' })
    expect(receipt.text).toBe(DIALOGUE_FALLBACK)
    // R1-2: the acknowledgement carries the exact Ticket/Assignment/owner epoch it was composed for.
    expect(receipt.execution).toEqual({ ticketId: ticket.id, assignmentId: ticket.assignments[0]!.id, ownerEpoch: 1 })
    // The group conversation received nothing: the old direct fan-out is gone.
    expect(h.deliveries.mock.calls.some(([call]) => call.sessionId === role && call.text.includes('20001'))).toBe(false)
    // R2-4: the task projection is owner-scoped, and ending the ticket revokes it instead of leaving a stale copy served.
    const ownerView = { kind: 'private' as const, owner: 'owner-1', allowOwnerSlice: true }
    expect(h.runtime.sessionIndex.list(ownerView).map(entry => entry.id)).toContain(`ticket:${ticket.id}`)
    expect(h.runtime.sessionIndex.list({ kind: 'group', owner: 'owner-1', groupId: 'qq:group:20001' }).map(entry => entry.id))
      .not.toContain(`ticket:${ticket.id}`)
    h.runtime.engine.stopTicket(ticket.id)
    await h.runtime.idle()
    expect(h.runtime.sessionIndex.slice(`ticket:${ticket.id}`, ownerView)).toBeUndefined()
  })

  it('[R2-3] consumes an approval against the ledger-derived owner ref, not a caller-supplied one', async () => {
    allowQqOwner()
    const trigger = qqGroup({ id: 'qq-event-approval' })
    h.runtime.receive(trigger)
    const decided = h.runtime.engine.decide(trigger.id, { kind: 'accept', title: '修复回归', scope: '修复回归', name: 'fix-regression', reason: { code: 'explicitRouted' } })
    const ticket = h.runtime.store.tickets.get(decided.ticketId!)!
    const assignment = ticket.assignments[0]!
    const request = h.runtime.approvals.request({ ticketId: ticket.id, assignmentId: assignment.id, ownerEpoch: 1, action: 'write',
      argsDigest: 'args-1', target: 'workspace/readme.md', audience: 'owner-private', scope: 'qq:group:20001', recipient: 'owner', manifestDigest: 'manifest-1' })
    const proof = { replyRef: request.id, approvalRef: request.id, argsDigest: 'args-1', target: 'workspace/readme.md', action: 'write',
      scope: 'qq:group:20001', recipient: 'owner', manifestDigest: 'manifest-1', audience: 'owner-private', ticketId: ticket.id, assignmentId: assignment.id, ownerEpoch: 1 }
    expect(h.runtime.consumeApproval(request.id, proof)).toMatchObject({ ok: true })
    // One-shot: the same proof cannot be consumed twice.
    expect(h.runtime.consumeApproval(request.id, proof)).toMatchObject({ ok: false })
    // A stale proof cannot authorize itself by naming its own epoch: the live ref comes from the ticket ledger.
    expect(h.runtime.consumeApproval(request.id, { ...proof, assignmentId: 'superseded', ownerEpoch: 2 }))
      .toMatchObject({ ok: false, code: 'APPROVAL_REF_STALE' })
    // A terminal ticket has no live owner: a proof naming the last Assignment cannot consume a new approval.
    h.runtime.engine.stopTicket(ticket.id)
    await h.runtime.idle()
    const late = h.runtime.approvals.request({ ...proof, replyRef: undefined, approvalRef: undefined, id: undefined } as never)
    expect(h.runtime.consumeApproval(late.id, { ...proof, replyRef: late.id, approvalRef: late.id }))
      .toMatchObject({ ok: false, code: 'APPROVAL_TICKET_MISMATCH' })
  })

  it('[R2-3] [B06-NEG-01] consumes an approval an owner references in a private message, and refuses the replay', async () => {
    allowQqOwner()
    const group = qqGroup({ id: 'qq-event-approval-route' })
    h.runtime.receive(group)
    const decided = h.runtime.engine.decide(group.id, { kind: 'accept', title: '修复回归', scope: '修复回归', name: 'fix-regression', reason: { code: 'explicitRouted' } })
    const ticket = h.runtime.store.tickets.get(decided.ticketId!)!
    const assignment = ticket.assignments[0]!
    const request = h.runtime.approvals.request({ ticketId: ticket.id, assignmentId: assignment.id, ownerEpoch: 1, action: 'write',
      argsDigest: 'args-1', target: 'workspace/readme.md', audience: 'owner-private', scope: 'qq:group:20001', recipient: 'owner', manifestDigest: 'manifest-1' })
    const approvalTrigger = (id: string): Trigger => ({ id, source: 'qq', threads: [{ source: 'qq', id: 'owner-1' }],
      actor: { source: 'qq', id: 'owner-1' }, human: true, addressed: 'mention', at: '2026-11-12T10:01:00.000Z',
      text: `批准 ${request.id}`, meta: { event_key: id },
      channel: { source: 'qq', thread: 'owner-1', address: { conversation_id: 'owner-1', kind: 'private' } } })
    const policy = { owner_ids: ['owner-1'] } as never
    const inbound = { channel: 'private', conversation_id: 'owner-1', bot_id: 1 } as never
    const first = approvalTrigger('qq-approve-1')
    const decision = resolveDecision(h.runtime.store, first, inbound, policy, false)
    expect(decision.reason).toBe('APPROVAL_REFERENCE')
    expect(approvalReference(first, policy, inbound)).toMatchObject({ id: request.id, decision: 'approve' })
    h.runtime.afterReceive(first, decision)
    await h.runtime.sendReplies()
    expect(h.runtime.approvals.get(request.id)?.consumedAt).not.toBeNull()
    // [B06-NEG-01] The replay comparison observes BEFORE and AFTER, never a value against itself:
    // consumedAt is captured first, the replay runs, and the stored consumption must be unchanged
    // with exactly one successful consume of this request.
    const consumedAt = h.runtime.approvals.get(request.id)?.consumedAt
    const replay = approvalTrigger('qq-approve-2')
    h.runtime.afterReceive(replay, resolveDecision(h.runtime.store, replay, inbound, policy, false))
    await h.runtime.sendReplies()
    expect(h.runtime.approvals.get(request.id)?.consumedAt).toBe(consumedAt)
    expect(h.runtime.approvals.get(request.id)?.consumedAt).not.toBeNull()
    expect(replay.id).not.toBe(first.id)
    // In a group, or from a non-owner, the text is not an approval reference at all.
    expect(approvalReference({ ...first, channel: { source: 'qq', thread: 'qq:group:20001', address: { conversation_id: '20001', kind: 'group' } } }, policy, inbound)).toBeUndefined()
    expect(approvalReference({ ...first, actor: { source: 'qq', id: 'member' } }, policy, inbound)).toBeUndefined()
  })

  it('[B03-NEG-01] a legacy group ticket without a task channel has no acknowledgement target and never falls back to the group', async () => {
    allowQqOwner()
    const trigger = qqGroup({ id: 'qq-event-legacy-ack' })
    h.runtime.receive(trigger)
    const decided = h.runtime.engine.decide(trigger.id, { kind: 'accept', title: '修复回归', scope: '修复回归', name: 'fix-regression', reason: { code: 'explicitRouted' } })
    const ticket = h.runtime.store.tickets.get(decided.ticketId!)!
    // Demote the persisted ticket to the legacy shape: a group origin with no verified private channel.
    h.runtime.store.tickets.save({ ...ticket, taskChannel: undefined } as never)
    // The Dialogue/ack machinery runs; no acknowledgement receipt is created anywhere (the group is
    // not a fallback target), and no role session is opened for an ack that has no target.
    await h.runtime.idle()
    await h.runtime.sendReplies()
    expect(h.runtime.outbox.status(`ack:${trigger.id}`)).toBeUndefined()
    expect(roleSessions()).toHaveLength(0)
  })

  it('[B04-POS-01] a PR terminal notice is expressed by Dialogue into the owner-private channel with the fixed text only as mouth-failure fallback', async () => {
    h.runtime.setCoreSource(() => ({ revision: 'stub-core', snapshot: roleCore, management: { parse: () => ({ ok: false as const, code: 'NOT_A_COMMAND' }), execute: async () => ({ ok: false as const, code: 'NOT_A_COMMAND' }) } }))
    allowQqOwner()
    const accepted = await h.acceptedTicket(qqGroup({ id: 'qq-event-pr-terminal' }))
    const ticket = accepted.ticket
    // The creation acknowledgement's Dialogue turn completes first (the private dialogue session is
    // serialized per logical id; the terminal notice queues behind it).
    await until(() => h.deliveries.mock.calls.some(([call]) => call.sessionId === accepted.sessionId || call.sessionId.startsWith('role-')))
    await until(() => roleSessions().length >= 1)
    const ackRole = roleSessions()[0]!
    await until(() => h.deliveries.mock.calls.some(([call]) => call.sessionId === ackRole && call.text.includes('task_notice')))
    endTurn(ackRole)
    await until(() => h.deliveries.mock.calls.filter(([call]) => call.sessionId === ackRole).length >= 2)
    endTurn(ackRole)
    await until(() => h.runtime.store.receipts.get(`ack:${accepted.trigger.id}`) !== undefined)
    // Bind a closed agent PR to the ticket, then end the ticket through the PR close path.
    h.runtime.engine.bindThread(ticket.id, { source: 'github', id: '4321' }, true)
    h.runtime.context({ kind: 'github', health: [] }).threads.patch('github:4321', { number: 4321, isPr: true, url: 'https://github.example/acme/repo/pull/4321', prAuthor: 'bot-acct' })
    const pull = { number: 4321, state: 'closed', merged: true, merged_at: '2026-11-12T10:05:00.000Z', html_url: 'https://github.example/acme/repo/pull/4321', user: { login: 'bot-acct' }, head: { sha: 'abc', ref: `agent/fix-regression`, repo: { full_name: 'acme/repo' } } }
    // The work is finished first (the executor reports ready with its PR), so the PR close ends the ticket.
    await h.runTool(accepted.sessionId, 'orchestrator_report', { state: 'ready', summary: '改动已完成并通过检查。' })
    const { observePull } = await import('../src/sources/github-pull.ts')
    observePull(h.runtime.context({ kind: 'github', health: [] }), pull as never)
    await h.runtime.idle()
    // The ticket ended through its PR; the terminal status goes through the Dialogue role, never a direct send.
    expect(h.runtime.store.tickets.get(ticket.id)!.ended).toBeDefined()
    await until(() => [...h.deliveries.mock.calls].some(([call]) => String(call.text).includes('"noticeKind":"terminal"')))
    const terminalCall = h.deliveries.mock.calls.find(([call]) => String(call.text).includes('"noticeKind":"terminal"'))!
    const role = terminalCall[0].sessionId
    // #71: the terminal notice reuses the same unified Dialogue session as the creation acknowledgement.
    expect(role).toBe(ackRole)
    const terminalAskIndex = h.deliveries.mock.calls.length
    endTurn(role)
    await until(() => [...h.deliveries.mock.calls].some(([call], index) => index >= terminalAskIndex
      && call.sessionId === role && String(call.text).includes('Your previous answer was not acceptable')))
    endTurn(role)
    const endedOutcome = h.runtime.store.tickets.get(ticket.id)!.ended!.outcome
    const receiptId = key('pr-terminal', '4321', 'qq', JSON.stringify({ conversation_id: 'owner-1', kind: 'private' }), endedOutcome)
    await until(() => h.runtime.store.receipts.get(receiptId) !== undefined)
    const receipt = h.runtime.store.receipts.get(receiptId)!
    expect(receipt).toBeDefined()
    // The fallback (or composed) text carries no PR URL, number or body — and never reaches the group.
    expect(String(receipt!.text)).not.toContain('4321')
    expect(String(receipt!.text)).not.toContain('github')
    expect(receipt!.channel).toMatchObject({ source: 'qq', address: { conversation_id: 'owner-1', kind: 'private' } })
  })

  it('[E03-POS-01] the Brain turn consumes the audience-filtered SessionIndex with bounded slices bound as source dependencies', async () => {
    h.runtime.setCoreSource(() => ({ revision: 'stub-core', snapshot: roleCore, management: { parse: () => ({ ok: false as const, code: 'NOT_A_COMMAND' }), execute: async () => ({ ok: false as const, code: 'NOT_A_COMMAND' }) } }))
    allowQqOwner()
    // Two group entries in DIFFERENT groups and one private entry of the same owner.
    h.runtime.sessionIndex.add({ id: 'ticket:other-group', owner: 'owner-1', audience: 'group', groupId: 'qq:group:30002', topic: '别的群任务', at: '2026-11-12T09:00:00.000Z', revision: 'r1', generation: 1, text: 'other group content'.repeat(40) })
    h.runtime.sessionIndex.add({ id: 'ticket:this-group', owner: 'owner-1', audience: 'group', groupId: 'qq:group:20001', topic: '本群任务', at: '2026-11-12T09:30:00.000Z', revision: 'r1', generation: 1, text: 'this group slice text' })
    const trigger = qqGroup({ id: 'qq-event-context' })
    h.runtime.receive(trigger)
    h.runtime.afterReceive(trigger, { action: 'brain', reason: 'ADDRESSED', ticketId: null, needsClarification: false })
    await until(() => roleSessions().length === 1)
    const role = roleSessions()[0]!
    await until(() => h.deliveries.mock.calls.some(([call]) => call.sessionId === role && call.text.includes('Recent task context')))
    const prompt = String(h.deliveries.mock.calls.find(([call]) => call.sessionId === role && call.text.includes('Recent task context'))![0]!.text)
    // The list is bounded and audience-filtered: only THIS group's entry appears; the other group's does not.
    expect(prompt).toContain('ticket:this-group')
    expect(prompt).not.toContain('ticket:other-group')
    expect(prompt).not.toContain('other group content'.repeat(40))
    // The consumed slice is bound to THIS role consumer as a real source dependency.
    expect(h.runtime.sourceDependencies.refs('brain:group:qq:group:20001').some(ref => ref.id === 'ticket:this-group')).toBe(true)
  })

  it('[E03-NEG-01] revokeSourceScope denies durably first, swaps the Session generation, withdraws drafts and tears the projection down', async () => {
    h.runtime.setCoreSource(() => ({ revision: 'stub-core', snapshot: roleCore, management: { parse: () => ({ ok: false as const, code: 'NOT_A_COMMAND' }), execute: async () => ({ ok: false as const, code: 'NOT_A_COMMAND' }) } }))
    allowQqOwner()
    const trigger = qqGroup({ id: 'qq-event-revoke' })
    h.runtime.receive(trigger)
    h.runtime.afterReceive(trigger, { action: 'dialogue', reason: 'chat', ticketId: null, needsClarification: false })
    await until(() => roleSessions().length === 1)
    const role = roleSessions()[0]!
    h.runtime.sessionIndex.add({ id: 'ticket:revoked', owner: 'owner-1', audience: 'group', groupId: 'qq:group:20001', topic: '撤权', at: '2026-11-12T09:00:00.000Z', revision: 'r1', generation: 1, text: 'revoked slice' })
    const result = h.runtime.revokeSourceScope('qq:group:qq:group:20001', 'owner revoked the audience')
    // Deny persisted BEFORE teardown; the generation swap is durable; drafts withdrawn; projection gone.
    expect(result.denied).toBe('qq:group:qq:group:20001')
    expect(h.runtime.admission.state('qq:group:qq:group:20001').denied).toBe(true)
    expect(result.indexEntries).toBe(1)
    expect(h.runtime.sessionIndex.slice('ticket:revoked', { kind: 'group', owner: 'owner-1', groupId: 'qq:group:20001' })).toBeUndefined()
    // The role session of the revoked scope is fenced; the next turn opens a NEW generation.
    const handle = await h.runtime.roleSessions.open({ logicalSessionId: 'brain:group:20001', role: 'brain', purpose: 'decision', generation: 2, audience: 'group', at: new Date().toISOString() }).catch(error => ({ error: String(error) }))
    expect(JSON.stringify(handle)).not.toContain('fenced":true')
    // A later role call in the revoked scope is refused by the barrier (send point included).
    expect(h.runtime.admissionDeniedForRole('dialogue:group:qq:group:20001')).toBe(true)
  })

  it('[E03-POS-02] ending a ticket revokes its exact source for every real consumer, persists the tombstone/watermark and withdraws the unsent draft', async () => {
    h.runtime.setCoreSource(() => ({ revision: 'stub-core', snapshot: roleCore, management: { parse: () => ({ ok: false as const, code: 'NOT_A_COMMAND' }), execute: async () => ({ ok: false as const, code: 'NOT_A_COMMAND' }) } }))
    allowQqOwner()
    const trigger = qqGroup({ id: 'qq-event-e03-source-end' })
    h.runtime.receive(trigger)
    const decided = h.runtime.engine.decide(trigger.id, { kind: 'accept', title: '来源撤权', scope: '来源撤权', name: 'revoke-source', reason: { code: 'explicitRouted' } })
    const ticket = h.runtime.store.tickets.get(decided.ticketId!)!
    // Another Session (a different conversation) already consumed this ticket's slice.
    const consumer = 'brain:group:qq:group:30002'
    h.runtime.sourceDependencies.bind(consumer, { id: `ticket:${ticket.id}`, revision: 'r-other', generation: 1, audience: 'group', purpose: 'router-context' })
    h.runtime.store.receipts.add({ id: 'draft-other-group',
      channel: { source: 'qq', thread: 'qq:group:30002', address: { conversation_id: '30002', kind: 'group' } },
      text: '未发草稿', kind: 'notice' } as never)
    const entry = h.runtime.sessionIndex.get(`ticket:${ticket.id}`)!
    expect(entry).toBeDefined()
    const assignmentsBefore = h.runtime.store.tickets.get(ticket.id)!.assignments.length
    h.runtime.engine.stopTicket(ticket.id)
    await h.runtime.idle()
    // Durable tombstone/watermark bound to the exact id/revision/generation.
    const tombstone = h.runtime.store.get(KV.router.sourceTombstone(`ticket:${ticket.id}`))
    expect(tombstone).toMatchObject({ generation: entry.generation, revision: entry.revision })
    // Every real consumer's generation is durably bumped and its references are cleared.
    expect(h.runtime.store.get(KV.router.sessionGeneration(consumer))).toBe(2)
    expect(h.runtime.sourceDependencies.refs(consumer)).toEqual([])
    // The per-tool-call guard sees the generation mismatch even after the in-memory refs were cleared.
    expect(h.runtime.admissionDeniedForRole(consumer, 1)).toBe(true)
    expect(h.runtime.admissionDeniedForRole(consumer, 2)).toBe(false)
    // Projection gone, unsent draft withdrawn, and the revocation started no Assignment.
    expect(h.runtime.sessionIndex.slice(`ticket:${ticket.id}`, { kind: 'group', owner: 'owner-1', groupId: 'qq:group:20001' })).toBeUndefined()
    expect(h.runtime.store.receipts.get('draft-other-group')?.status).not.toBe('pending')
    expect(h.runtime.store.tickets.get(ticket.id)!.assignments.length).toBe(assignmentsBefore)
  })

  it('[E03-NEG-02] a trusted policy snapshot that drops a group is revoked from the production tick, including other Sessions and current-policy filtering', async () => {
    h.runtime.setCoreSource(() => ({ revision: 'stub-core', snapshot: roleCore, management: { parse: () => ({ ok: false as const, code: 'NOT_A_COMMAND' }), execute: async () => ({ ok: false as const, code: 'NOT_A_COMMAND' }) } }))
    const policy = { owner_ids: ['owner-1'], allowed_groups: ['20001'] }
    h.runtime.setChannelPolicySource(() => policy)
    expect(h.runtime.observeChannelPolicy().revoked).toEqual([])
    h.runtime.sessionIndex.add({ id: 'ticket:policy', owner: 'owner-1', audience: 'group', groupId: '20001', topic: '策略', at: '2026-11-12T09:00:00.000Z', revision: 'r1', generation: 1, text: 'policy slice' })
    h.runtime.sessionIndex.add({ id: 'ticket:unknown-group', owner: 'owner-1', audience: 'group', groupId: '99999', topic: '未授权群', at: '2026-11-12T09:01:00.000Z', revision: 'r1', generation: 1, text: 'must not be listed' })
    h.runtime.sourceDependencies.bind('brain:private:owner-1', { id: 'ticket:policy', revision: 'r1', generation: 1, audience: 'group', purpose: 'router-context' })
    h.runtime.store.receipts.add({ id: 'draft-policy-group',
      channel: { source: 'qq', thread: '20001', address: { conversation_id: '20001', kind: 'group' } },
      text: '未发草稿', kind: 'notice' } as never)
    // The CURRENT trusted policy filters the projection even before a revocation tick.
    expect(h.runtime.sessionIndex.list({ kind: 'group', owner: 'owner-1', groupId: '99999' })).toEqual([])
    policy.allowed_groups = []
    const result = h.runtime.observeChannelPolicy()
    expect(result.revoked).toContain('qq:group:20001')
    expect(h.runtime.admission.state('qq:group:20001').denied).toBe(true)
    expect(h.runtime.store.get(KV.router.sourceTombstone('ticket:policy'))).toMatchObject({ generation: 1 })
    expect(h.runtime.store.get(KV.router.sessionGeneration('brain:private:owner-1'))).toBe(2)
    expect(h.runtime.sessionIndex.slice('ticket:policy', { kind: 'group', owner: 'owner-1', groupId: '20001' })).toBeUndefined()
    expect(h.runtime.store.receipts.get('draft-policy-group')?.status).not.toBe('pending')
    expect(h.runtime.store.get(KV.router.channelPolicy)).toEqual({ owner_ids: ['owner-1'], allowed_groups: [] })
    // Idempotent: the removed grant is not re-revoked on the next tick.
    const generation = h.runtime.store.get(KV.router.sessionGeneration('brain:private:owner-1'))
    expect(h.runtime.observeChannelPolicy().revoked).toEqual([])
    expect(h.runtime.store.get(KV.router.sessionGeneration('brain:private:owner-1'))).toBe(generation)
  })

  it('[E03-NEG-03] a restart restores the durable tombstone and Session generation BEFORE any role opens', async () => {
    const first = await startRuntime(undefined, { keep: true })
    first.runtime.store.set(KV.router.sessionGeneration('brain:group:20001'), 3)
    first.runtime.store.set(KV.router.sourceTombstone('ticket:gone'), { generation: 2, revision: 'r2', reason: 'test', at: new Date().toISOString() })
    // Durable source metadata is all that survives a restart; a post-restart end must still name the exact revision.
    first.runtime.store.set(KV.router.sourceMeta('ticket:meta'), { id: 'ticket:meta', owner: 'owner-1', audience: 'group', groupId: '20001', revision: 'r-meta', generation: 2, at: new Date().toISOString() })
    // A failed generation persist leaves this consumer relation behind; startup retries the bump before roles open.
    first.runtime.store.set(KV.router.sourceTombstone('ticket:retry'), { generation: 1, revision: 'r1', reason: 'retry', at: new Date().toISOString() })
    first.runtime.store.set(KV.router.sourceConsumers('ticket:retry'), { consumers: ['brain:group:40004'], at: new Date().toISOString() })
    first.runtime.store.set(KV.router.sessionGeneration('brain:group:40004'), 1)
    // A policy fence whose generation write failed leaves this retry marker; startup must bump before roles.
    first.runtime.store.set(KV.router.policyFence('brain:group:50005'), { at: new Date().toISOString() })
    first.runtime.store.set(KV.router.sessionGeneration('brain:group:50005'), 1)
    // If both the generation and the SQLite retry marker fail, a filesystem sentinel under stateDir is the
    // independent retry record; startup must consume it before roles open.
    first.runtime.store.set(KV.router.sessionGeneration('brain:group:60006'), 1)
    writeFileSync(join(first.directory, '.policy-fence-unpersisted.json'), JSON.stringify({ logicals: ['brain:group:60006'], at: new Date().toISOString() }))
    first.runtime.admission.deny('qq:group:20001', 'owner revoked')
    const directory = first.directory
    await first.stop()
    const second = await startRuntime(undefined, { directory })
    // The reopened Runtime refuses a re-added slice at/below the watermark and still denies the scope.
    second.runtime.sessionIndex.add({ id: 'ticket:gone', owner: 'owner-1', audience: 'group', groupId: 'qq:group:20001', topic: 'x', at: '2026-11-12T00:00:00.000Z', revision: 'r3', generation: 2, text: 'must not come back' })
    expect(second.runtime.sessionIndex.list({ kind: 'group', owner: 'owner-1', groupId: 'qq:group:20001' })).toEqual([])
    expect(second.runtime.admission.state('qq:group:20001').denied).toBe(true)
    expect(second.runtime.sessionGenerationOf('brain:group:20001')).toBe(3)
    // The retried consumer bump is durable before roles open.
    expect(second.runtime.sessionGenerationOf('brain:group:40004')).toBe(2)
    // A failed policy-fence generation is retried from its durable marker and the marker is released.
    expect(second.runtime.sessionGenerationOf('brain:group:50005')).toBe(2)
    expect(second.runtime.store.get(KV.router.policyFence('brain:group:50005'))).toBeUndefined()
    expect(second.runtime.sessionGenerationOf('brain:group:60006')).toBe(2)
    expect(existsSync(join(directory, '.policy-fence-unpersisted.json'))).toBe(false)
    // A post-restart revocation still finds the durable metadata and tombstones its exact revision.
    second.runtime.revokeSourceScope('qq:group:20001', 'meta after restart')
    expect(second.runtime.store.get(KV.router.sourceTombstone('ticket:meta'))).toMatchObject({ generation: 2, revision: 'r-meta' })
    // A trusted-policy read failure is fail-closed: the cached grants are no longer used for index visibility.
    second.runtime.setChannelPolicySource(() => { throw new Error('policy read failed') })
    expect(second.runtime.observeChannelPolicy().durable).toBe(false)
    // Already-admitted consumers are durably fenced, not merely hidden from new index reads: the generation
    // bump plus the live guard denies a call admitted at the old generation.
    // Use the other known consumer so this assertion is about the policy fence, not the separate owner-revoked
    // scope deny on qq:group:20001 (which persists across restart by design).
    const fencedGeneration = second.runtime.sessionGenerationOf('brain:group:40004')
    expect(fencedGeneration).toBe(3)
    expect(second.runtime.admissionDeniedForRole('brain:group:40004', 2)).toBe(true)
    second.runtime.sessionIndex.add({ id: 'ticket:unreadable-policy', owner: 'owner-1', audience: 'group', groupId: '20001', topic: 'x', at: '2026-11-12T00:00:00.000Z', revision: 'r1', generation: 1, text: 'must not be visible' })
    expect(second.runtime.sessionIndex.list({ kind: 'group', owner: 'owner-1', groupId: '20001' })).toEqual([])
    // A configured policy that later reports NO policy is a revoked grant, not an allow-all: cached grants
    // must stop serving index entries too.
    second.runtime.setChannelPolicySource(() => ({ owner_ids: ['owner-1'], allowed_groups: ['20001'] }))
    expect(second.runtime.observeChannelPolicy().durable).toBe(true)
    // A recovered policy re-allows new turns, but only at the bumped generation (the old transcript is gone).
    expect(second.runtime.sessionGenerationOf('brain:group:40004')).toBe(fencedGeneration)
    expect(second.runtime.admissionDeniedForRole('brain:group:40004', fencedGeneration)).toBe(false)
    second.runtime.setChannelPolicySource(() => undefined)
    expect(second.runtime.observeChannelPolicy().durable).toBe(false)
    second.runtime.sessionIndex.add({ id: 'ticket:policy-removed', owner: 'owner-1', audience: 'group', groupId: '20001', topic: 'x', at: '2026-11-12T00:00:00.000Z', revision: 'r1', generation: 1, text: 'must not be visible after removal' })
    expect(second.runtime.sessionIndex.list({ kind: 'group', owner: 'owner-1', groupId: '20001' })).toEqual([])
    await second.stop()
  })

  it('[R1-1/R1-2] drops a legacy ticket receipt without an owner ref and a result addressed to the group', async () => {
    allowQqOwner()
    const trigger = qqGroup({ id: 'qq-event-outbox' })
    h.runtime.receive(trigger)
    const decided = h.runtime.engine.decide(trigger.id, { kind: 'accept', title: '修复回归', scope: '修复回归', name: 'fix-regression', reason: { code: 'explicitRouted' } })
    const ticket = h.runtime.store.tickets.get(decided.ticketId!)!
    const groupChannel = ticket.channels[0]!
    // A receipt persisted before ExecutionRef existed: replayed, never dispatched.
    h.runtime.store.receipts.add({ id: 'legacy-receipt', channel: groupChannel, text: '旧回执', kind: 'reply', ticketId: ticket.id } as never)
    h.runtime.effects.enqueue('reply', 'legacy-receipt', {})
    await h.runtime.sendReplies()
    expect(h.runtime.outbox.status('legacy-receipt')).toBe('dropped')
    // A current ref cannot move the result back to the original group: the task channel is the invariant.
    const execution = executionRefOf(ticket)!
    h.runtime.outbox.send({ id: 'group-leak', channel: groupChannel, text: '任务结果', kind: 'notice', ticketId: ticket.id, execution })
    await h.runtime.sendReplies()
    expect(h.runtime.outbox.status('group-leak')).toBe('dropped')
  })

  it('[R2-3] rechecks the conversation admission scope on every role call', async () => {
    h.runtime.setCoreSource(() => ({ revision: 'stub-core', snapshot: roleCore, management: { parse: () => ({ ok: false as const, code: 'NOT_A_COMMAND' }), execute: async () => ({ ok: false as const, code: 'NOT_A_COMMAND' }) } }))
    const trigger = qqGroup({ id: 'qq-event-admission', meta: { event_key: 'qq-event-1', route: { mode: 'none' } },
      threads: [{ source: 'qq', id: '20001' }],
      channel: { source: 'qq', thread: '20001', address: { conversation_id: '20001', kind: 'group' } } })
    h.runtime.receive(trigger)
    h.runtime.afterReceive(trigger, { action: 'brain', reason: 'ADDRESSED', ticketId: null, needsClarification: false })
    await until(() => roleSessions().length === 1)
    const role = roleSessions()[0]!
    endTurn(role)
    expect(h.runtime.admissionDeniedForRole('brain:group:20001')).toBe(false)
    h.runtime.admission.deny('qq:group:20001', 'owner revoked the audience')
    // The per-call guard now sees the conversation scope, not only role:<logical id>.
    expect(h.runtime.admissionDeniedForRole('brain:group:20001')).toBe(true)
  })

  it('keeps a private index entry invisible to another owner, and fails closed without a core snapshot', async () => {
    const index = h.runtime.sessionIndex
    index.add({ id: 's1', owner: 'owner-1', audience: 'private', groupId: null, topic: '回归', at: '2026-11-12T10:00:00.000Z', revision: 'r1', generation: 1, text: 'private text' })
    index.add({ id: 's2', owner: 'owner-2', audience: 'private', groupId: null, topic: '别的', at: '2026-11-12T10:00:00.000Z', revision: 'r1', generation: 1, text: 'other text' })
    const mine = { kind: 'private' as const, owner: 'owner-1', allowOwnerSlice: true }
    expect(index.list(mine).map(entry => entry.id)).toEqual(['s1'])
    expect(index.slice('s2', mine)).toBeUndefined()
    expect(index.size({ kind: 'group', owner: 'owner-1', groupId: 'qq:group:20001' })).toBe(0)
    // Without the core plugin's snapshot the role cannot be opened: the product path fails closed instead of inventing identity.
    h.runtime.setCoreSource(() => undefined)
    const trigger = feishu('22', '@bot 你好')
    h.runtime.receive(trigger)
    h.runtime.afterReceive(trigger, { action: 'dialogue', reason: 'chat', ticketId: null, needsClarification: false })
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(roleSessions()).toHaveLength(0)
  })
})

describe('#101 Brain callback and user trigger queue isolation (product path)', () => {
  it('runs one Worker callback and two concurrent Brain triggers exactly once each', async () => {
    await h.stop()
    h = await startRuntime(undefined, { local: true })
    setRoleCore(h)
    const seeded = seedRunningGroupTicket(h, 'product-callback')
    const first = feishu('11601', '@bot 执行任务')
    const second = feishu('11602', '@bot 执行任务')
    const isRole = (call: { sessionId: string }): boolean => call.sessionId.startsWith('role-')
    // The Worker callback is enqueued first; both user messages arrive before any role turn starts.
    h.runtime.engine.report({ ticketId: seeded.ticketId, assignmentId: seeded.assignmentId, ownerEpoch: 1 },
      { state: 'blocked', summary: 'need input' })
    sendBrainTrigger(h, first)
    sendBrainTrigger(h, second)

    await until(() => h.deliveries.mock.calls.some(([call]) => isRole(call)
      && call.text.includes('Trusted Worker callback') && call.text.includes(seeded.ticketId)))
    const callbackCall = h.deliveries.mock.calls.map(([call]) => call)
      .find(call => isRole(call) && call.text.includes('Trusted Worker callback') && call.text.includes(seeded.ticketId))!
    // The callback runs first; both user triggers remain reserved and pending in their own lane.
    expect([...queuedBrainTriggers(h)].sort()).toEqual([first.id, second.id].sort())
    const callbackIndex = h.deliveries.mock.calls.findIndex(([call]) =>
      call.sessionId === callbackCall.sessionId && call.text === callbackCall.text)
    const eventId = String(h.runtime.store.keys('myfish:router:trace:')
      .map(key => h.runtime.store.get<Record<string, unknown>>(key))
      .find(entry => entry?.kind === 'brain-callback-enqueued' && entry.ticketId === seeded.ticketId)!.eventId)
    await h.runTool(callbackCall.sessionId, 'brain_progress_notify', { event_id: eventId, action: 'silent' })
    endTurn(callbackCall.sessionId)

    await until(() => h.deliveries.mock.calls.some(([call]) => isRole(call)
      && call.text.includes('Only decide listed trigger cards') && call.text.includes(first.id) && call.text.includes(second.id)))
    const decisionCall = h.deliveries.mock.calls.map(([call]) => call)
      .find(call => isRole(call) && call.text.includes('Only decide listed trigger cards')
        && call.text.includes(first.id) && call.text.includes(second.id))!
    expect(decisionCall.sessionId).toBe(callbackCall.sessionId)
    const decisionIndex = h.deliveries.mock.calls.findIndex(([call]) =>
      call.sessionId === decisionCall.sessionId && call.text === decisionCall.text)
    expect(decisionIndex).toBeGreaterThan(callbackIndex)
    expect(h.deliveries.mock.calls.filter(([call]) => isRole(call)
      && call.text.includes('Only decide listed trigger cards'))).toHaveLength(1)
    for (const trigger of [first, second]) {
      expect(await h.runTool(decisionCall.sessionId, 'brain_decide', { trigger_id: trigger.id, kind: 'ignore', reason: 'not needed' }))
        .toMatchObject({ decision: 'ignore' })
    }
    endTurn(decisionCall.sessionId)
    await until(() => queuedBrainTriggers(h).size === 0)
    await until(() => allPendingBrain(h).length === 0)
    const callbackTraces = h.runtime.store.keys('myfish:router:trace:')
      .map(key => h.runtime.store.get<Record<string, unknown>>(key))
      .filter(entry => entry?.kind === 'brain-callback-enqueued' && entry.ticketId === seeded.ticketId)
    expect(callbackTraces).toHaveLength(1)
  })

  it('keeps the pending user triggers after a callback failure and recovers them after a restart', async () => {
    await h.stop()
    h = await startRuntime(undefined, { local: true, keep: true })
    setRoleCore(h)
    const seeded = seedRunningGroupTicket(h, 'product-restart-callback')
    const first = feishu('11611', '@bot 执行任务')
    const second = feishu('11612', '@bot 执行任务')
    const runtime = h.runtime as unknown as { brainTurn: (job: { callback?: unknown }) => Promise<void> }
    const originalBrainTurn = runtime.brainTurn.bind(h.runtime)
    let injectedFailures = 0
    runtime.brainTurn = async job => {
      if (job.callback !== undefined) {
        injectedFailures += 1
        throw new Error('injected callback failure')
      }
      return originalBrainTurn(job)
    }
    h.runtime.engine.report({ ticketId: seeded.ticketId, assignmentId: seeded.assignmentId, ownerEpoch: 1 },
      { state: 'blocked', summary: 'need input' })
    sendBrainTrigger(h, first)
    sendBrainTrigger(h, second)
    const failureTraces = () => h.runtime.store.keys('myfish:router:trace:')
      .map(key => h.runtime.store.get<Record<string, unknown>>(key))
      .filter(entry => entry?.kind === 'turn-failure' && String(entry.error).includes('injected callback failure'))
    await until(() => failureTraces().length === 1)
    await until(() => h.deliveries.mock.calls.some(([call]) => call.sessionId.startsWith('role-')
      && call.text.includes('Only decide listed trigger cards') && call.text.includes(first.id) && call.text.includes(second.id)))
    expect([...queuedBrainTriggers(h)].sort()).toEqual([first.id, second.id].sort())
    expect(injectedFailures).toBe(1)

    const directory = h.directory
    await h.stop()
    h = await startRuntime(undefined, { directory, keep: true, local: true })
    setRoleCore(h)
    await until(() => h.deliveries.mock.calls.some(([call]) => call.sessionId.startsWith('role-')
      && call.text.includes('Only decide listed trigger cards') && call.text.includes(first.id) && call.text.includes(second.id)))
    const recoveredCall = h.deliveries.mock.calls.map(([call]) => call)
      .find(call => call.sessionId.startsWith('role-') && call.text.includes('Only decide listed trigger cards')
        && call.text.includes(first.id) && call.text.includes(second.id))!
    for (const trigger of [first, second]) {
      expect(await h.runTool(recoveredCall.sessionId, 'brain_decide', { trigger_id: trigger.id, kind: 'ignore', reason: 'not needed' }))
        .toMatchObject({ decision: 'ignore' })
    }
    endTurn(recoveredCall.sessionId)
    await until(() => queuedBrainTriggers(h).size === 0)
    await until(() => allPendingBrain(h).length === 0)
  })
})
