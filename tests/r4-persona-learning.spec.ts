import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMyFishCore } from 'dsh-my-fish'
import type { Trigger } from '../src/core/index.ts'
import { RoleSessions, type RoleOpenInput, type RoleSessionHost, type RoleSnapshot } from '../src/router/role-sessions.ts'
import { SettingsSchema } from '../src/policy.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

const OWNER = 'owner-1'
const preference = '我偏好简洁的回答。'
let host: Host | undefined
afterEach(async () => { if (host !== undefined) { await host.stop(); host = undefined } })

function canonicalOwnerMessage(id: string, at: string, text: string, metaOverrides: Record<string, unknown> = {}): Trigger {
  const eventKey = `qq:v1:90000:private:${OWNER}:${id}`
  const meta = {
    event_key: eventKey, source_event_id: id, bot_id: 90000, audience: { kind: 'owner_private' },
    reply_to: null, injected: false, replayed: false, ...metaOverrides,
  }
  return {
    id: eventKey,
    source: 'qq',
    threads: [{ source: 'qq', id: OWNER }],
    actor: { source: 'qq', id: OWNER },
    human: meta.injected !== true && meta.replayed !== true,
    addressed: 'mention',
    at,
    text,
    meta,
    channel: { source: 'qq', thread: OWNER, address: { conversation_id: OWNER, kind: 'private' } },
  } as Trigger
}

function admitChannelReceive(current: Host, trigger: Trigger, overrides: { trigger_id?: string; audience?: unknown } = {}): void {
  current.runtime.store.channelReceive.put({
    event_key: String(trigger.meta?.event_key), payload_sha256: `payload-${trigger.id}`, args_digest: `args-${trigger.id}`,
    trigger_id: overrides.trigger_id ?? trigger.id, audience: overrides.audience ?? { kind: 'owner_private' }, received_at_ms: Date.parse(trigger.at),
  })
}

function traceOf(current: Host, kind: string): Array<{ kind: string } & Record<string, unknown>> {
  return current.runtime.store.keys('myfish:router:trace:')
    .map((key) => current.runtime.store.get(key) as { kind: string } & Record<string, unknown>)
    .filter((entry) => entry.kind === kind)
}

async function deliverOwnerMessage(
  current: Host, id: string, at: string, text: string,
  metaOverrides: Record<string, unknown> = {}, receiveOverrides: { trigger_id?: string; audience?: unknown } = {},
): Promise<void> {
  const trigger = canonicalOwnerMessage(id, at, text, metaOverrides)
  const settings = current.runtime.store.settings()
  current.runtime.store.saveSettings(SettingsSchema.parse({ ...settings,
    policy: { ...settings.policy, sources: { ...settings.policy.sources, qq: { allowed: [{ id: OWNER, name: 'Owner' }] } } } }))
  admitChannelReceive(current, trigger, receiveOverrides)
  const existingRole = [...current.agents.keys()].filter((sessionId) => sessionId.startsWith('role-')).at(-1)
  const prior = existingRole === undefined ? 0 : current.deliveries.mock.calls.filter(([call]) => call.sessionId === existingRole).length
  current.runtime.receive(trigger)
  current.runtime.afterReceive(trigger, { action: 'dialogue', reason: 'chat', ticketId: null, needsClarification: false })
  await vi.waitFor(() => expect([...current.agents.keys()].some((sessionId) => sessionId.startsWith('role-'))).toBe(true))
  const roleSessionId = existingRole ?? [...current.agents.keys()].filter((sessionId) => sessionId.startsWith('role-')).at(-1)!
  const role = current.agents.get(roleSessionId)!
  const count = () => current.deliveries.mock.calls.filter(([call]) => call.sessionId === roleSessionId).length
  await vi.waitFor(() => expect(count()).toBe(prior + 1))
  role.status = 'idle'
  await vi.waitFor(() => expect(count()).toBe(prior + 2))
  role.status = 'idle'
  const receiptId = `dialogue:${trigger.id}`
  await vi.waitFor(() => expect(current.runtime.store.receipts.get(receiptId)).toBeDefined())
  await vi.waitFor(() => expect(traceOf(current, 'dialogue-sent').some((entry) => entry.receiptId === receiptId)).toBe(true))
  if (trigger.human) await vi.waitFor(() => expect([...traceOf(current, 'diary-observed'), ...traceOf(current, 'diary-skipped')]
    .some((entry) => entry.triggerId === trigger.id)).toBe(true))
  expect(count() - prior).toBe(2)
}

describe('R4 trusted Persona product path', () => {
  it('keeps default-off intake on the original canonical reply path', async () => {
    host = await startRuntime()
    const core = createMyFishCore()
    host.runtime.setCoreSource(() => core as never)
    host.runtime.setMyFishCoreSource(() => core)
    host.runtime.setManagementOwnerIdSource(() => OWNER)
    // No opt-in setter: Runtime must treat the trusted deployment flag as false.
    await deliverOwnerMessage(host, 'off-1', '2026-11-20T07:00:00.000Z', preference)
    expect((await core.stores.persona.activeRulesRecord()).rules).toEqual([])
    expect(traceOf(host, 'diary-observed')).toMatchObject([{ triggerId: 'qq:v1:90000:private:owner-1:off-1', personaCode: 'PERSONA_POLICY_DISABLED' }])
    expect(host.runtime.store.receipts.get('dialogue:qq:v1:90000:private:owner-1:off-1')).toBeDefined()
  })

  it('uses trusted owner opt-in and canonical input, then binds only the new revision on a later role turn', async () => {
    host = await startRuntime()
    const core = createMyFishCore()
    host.runtime.setCoreSource(() => core as never)
    host.runtime.setMyFishCoreSource(() => core)
    host.runtime.setManagementOwnerIdSource(() => OWNER)
    host.runtime.setPersonaLearningEnabledSource(() => true)

    await deliverOwnerMessage(host, 'quoted-1', '2026-11-20T06:00:00.000Z', preference, { reply_to: 'quoted-origin' })
    await deliverOwnerMessage(host, 'injected-1', '2026-11-20T06:15:00.000Z', preference, { injected: true })
    await deliverOwnerMessage(host, 'replayed-1', '2026-11-20T06:30:00.000Z', preference, { replayed: true })
    await deliverOwnerMessage(host, 'receive-id-1', '2026-11-20T06:45:00.000Z', preference, {}, { trigger_id: 'wrong-event' })
    await deliverOwnerMessage(host, 'receive-audience-1', '2026-11-20T06:50:00.000Z', preference, {}, { audience: { kind: 'group', id: OWNER } })
    expect((await core.stores.persona.activeRulesRecord()).rules).toEqual([])
    expect(traceOf(host, 'diary-observed').find((entry) => entry.triggerId === 'qq:v1:90000:private:owner-1:quoted-1')?.personaCode).toBeUndefined()
    expect(traceOf(host, 'diary-observed').find((entry) => entry.triggerId === 'qq:v1:90000:private:owner-1:receive-id-1')?.personaCode).toBeUndefined()
    expect(traceOf(host, 'diary-observed').find((entry) => entry.triggerId === 'qq:v1:90000:private:owner-1:receive-audience-1')?.personaCode).toBeUndefined()

    await deliverOwnerMessage(host, 'normal-1', '2026-11-20T07:00:00.000Z', preference)
    await deliverOwnerMessage(host, 'normal-2', '2026-11-20T08:00:00.000Z', '我喜欢简洁的回答。')
    expect((await core.stores.persona.activeRulesRecord()).rules).toEqual([])

    const roleKey = host.runtime.roleSessions.keys()[0]!
    const beforePublish = host.runtime.roleSessions.current(roleKey)!
    await deliverOwnerMessage(host, 'normal-3', '2026-11-20T16:30:00.000Z', '我更喜欢简短的回答。')
    const published = await core.stores.persona.activeRulesRecord()
    expect(published.rules.map((rule) => rule.instruction)).toEqual(['回答尽量简洁。'])
    // The turn that was already assembled kept its old pin; learning added no model/JeV call or extra reply.
    expect(host.runtime.roleSessions.current(roleKey)?.personaRevision).toBe(beforePublish.personaRevision)
    const observations = [...traceOf(host, 'diary-observed'), ...traceOf(host, 'diary-skipped')]
    expect(observations.find((entry) => entry.triggerId === 'qq:v1:90000:private:owner-1:normal-3')?.personaCode).toBe('PERSONA_PUBLISHED')
    expect(traceOf(host, 'dialogue-sent')).toHaveLength(8)

    await deliverOwnerMessage(host, 'normal-4', '2026-11-21T02:00:00.000Z', '你好，今天怎么样？')
    const nextHandle = host.runtime.roleSessions.current(roleKey)!
    expect(nextHandle.personaRevision).toBe(published.revision)
    expect(nextHandle.agentSessionId).toBe(beforePublish.agentSessionId)
    expect([...host.agents.keys()].filter((sessionId) => sessionId.startsWith('role-'))).toEqual([beforePublish.agentSessionId])
    expect(traceOf(host, 'dialogue-sent')).toHaveLength(9)
  })
})

describe('R4 pinned Persona prompt section', () => {
  it('refreshes the native per-assembly section only at the next role open, without forking its Session', async () => {
    const core = createMyFishCore()
    const sections = new Map<string, string | ((context: never) => string)>()
    let createCount = 0
    const agentContext = {
      systemPrompt: {
        section: (section: { name: string; text: string | ((context: never) => string) }) => {
          sections.set(section.name, section.text)
          return () => { sections.delete(section.name) }
        },
        suppressRuntimeContext: () => () => {},
      },
      tools: { restrict: () => () => {}, guard: () => () => {} },
    }
    const hostPort: RoleSessionHost = {
      agents: { create: async (raw) => {
        createCount++
        const options = raw as { sessionId: string; setup: (ctx: unknown, agent: unknown) => Promise<unknown> }
        await options.setup(agentContext, { id: options.sessionId })
        return { agent: { id: options.sessionId }, dispose: () => {} }
      } },
      snapshot: (input) => core.snapshot({
        role: input.role as 'brain' | 'dialogue', audience: input.audience, at: input.at,
      }) as unknown as RoleSnapshot,
      bindPersonaSources: () => true,
      profile: () => undefined,
      admissionDenied: () => false,
      terminal: () => false,
      dispatchCount: () => 0,
      maxDispatches: () => 2,
      elapsedMs: () => 0,
      maxElapsedMs: () => 120_000,
      expectedArgsDigest: () => 'args',
      policyEpoch: () => 4,
    }
    const roles = new RoleSessions(hostPort)
    const input: RoleOpenInput = {
      logicalSessionId: 'dialogue:private:owner-1', role: 'dialogue', purpose: 'chat',
      generation: 1, audience: 'private', at: '2026-11-20T06:00:00.000Z',
    }
    const first = await roles.open(input)
    const sectionName = 'dsh-role-dialogue-complete'
    const promptProvider = () => {
      const text = sections.get(sectionName)
      return typeof text === 'function' ? text({} as never) : text ?? ''
    }
    const personaProvider = () => {
      const text = promptProvider()
      const marker = '我在与你的交流中会遵循这些已发布的表达偏好'
      const diaryMarker = '这些是我们共同经历中我记得的片段'
      const at = text.indexOf(marker)
      if (at < 0) return ''
      const diaryAt = text.indexOf(diaryMarker, at)
      return text.slice(at, diaryAt < 0 ? undefined : diaryAt).trimEnd()
    }
    expect(personaProvider()).toBe('')
    const firstTurnPrompt = promptProvider()

    await core.stores.diary.append({
      schema_version: 1, candidate_id: 'diary-only-change', base_revision: 'diary-empty-v1',
      event_start: '2026-11-19T06:00:00.000Z', event_end: '2026-11-19T06:00:00.000Z',
      text_first_person: '不影响 Persona revision 的日记变化。', uncertainty: 'qualified',
      source_refs: [{ id: 'diary-only-source', revision: 'evt-diary-only-source', generation: 0, audience: 'owner_private', purpose: 'interaction' }],
      audience: 'owner_private', parent_entry_ids: [], layer: 'entry',
    })
    const diaryOnlyRefresh = await roles.open({ ...input, at: '2026-11-20T07:00:00.000Z' })
    expect(diaryOnlyRefresh.agentSessionId).toBe(first.agentSessionId)
    expect(diaryOnlyRefresh.generation).toBe(first.generation)
    expect(createCount).toBe(1)
    expect(promptProvider()).not.toBe(firstTurnPrompt)
    expect(promptProvider()).toContain('不影响 Persona revision 的日记变化。')
    expect(personaProvider()).toBe('')

    const learn = async (id: string, at: string, text: string): Promise<void> => {
      await core.observeInteraction({
        inbound_id: `qq:v1:90000:private:owner-1:${id}`, source_event_id: id, text, audience: 'owner_private', at,
        source_revision: `qq:v1:90000:private:owner-1:${id}`, source_generation: 0,
        persona_learning: { enabled: true, owner_id: 'owner-1', policy_epoch: 4 },
      } as unknown as Parameters<typeof core.observeInteraction>[0])
    }
    await learn('prompt-1', '2026-11-20T07:00:00.000Z', '我偏好简洁的回答。')
    await learn('prompt-2', '2026-11-20T08:00:00.000Z', '我喜欢简洁的回答。')
    await learn('prompt-3', '2026-11-20T16:30:00.000Z', '我更喜欢简短的回答。')
    expect(personaProvider()).toBe('')

    const next = await roles.open({ ...input, at: '2026-11-21T02:00:00.000Z' })
    expect(next.personaRevision).toBe((await core.stores.persona.activeRulesRecord()).revision)
    expect(next.agentSessionId).toBe(first.agentSessionId)
    expect(createCount).toBe(1)
    expect(personaProvider()).toContain('我在与你的交流中会遵循这些已发布的表达偏好（共 1 条）：\n· 回答尽量简洁。')
    expect(personaProvider()).not.toContain('我偏好简洁的回答。')
    expect(personaProvider()).not.toContain('prompt-1')

    expect(roles.fenceLogicalSession(input.logicalSessionId, 'source revoked')).toBe(1)
    expect(personaProvider).toThrow('ROLE_SESSION_FENCED')
    await expect(roles.open(input)).rejects.toThrow('ROLE_SESSION_FENCED')
  })
})
