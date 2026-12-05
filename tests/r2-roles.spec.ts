import { expect, it } from 'vitest'
import type { PromptSection } from '@deepseek-ai/dsh-system-prompt'
import { decide, type DecideInput } from '../src/router/decide.ts'
import { RoleSessions, type RoleOpenInput, type RoleSessionHost } from '../src/router/role-sessions.ts'
import type { ToolHost } from '../src/router/tool-profile.ts'

interface CreateOptions {
  readonly sessionId: string
  readonly meta: { readonly cwd: string }
  readonly agentOptions: unknown
  readonly setup: (agentCtx: unknown, agent: unknown) => unknown
}

function parseCreateOptions(value: unknown): CreateOptions {
  if (typeof value !== 'object' || value === null || !('setup' in value) || typeof value.setup !== 'function'
    || !('sessionId' in value) || typeof value.sessionId !== 'string'
    || !('meta' in value) || typeof value.meta !== 'object' || value.meta === null) {
    throw new Error('Invalid fake agents.create options')
  }
  return value as CreateOptions
}

function fakeHost(options: { failPrompt?: boolean } = {}) {
  const events: string[] = []
  const promptSections: PromptSection[] = []
  const created: CreateOptions[] = []
  const disposed: string[] = []
  let createCount = 0
  const agentCtx: ToolHost & { systemPrompt: { section(section: PromptSection): () => void; suppressRuntimeContext(): () => void } } = {
    systemPrompt: {
      section: section => {
        events.push(`prompt:${section.name}`)
        promptSections.push(section)
        if (options.failPrompt) throw new Error('setup prompt failure')
        return () => events.push(`dispose-prompt:${section.name}`)
      },
      suppressRuntimeContext: () => { events.push('suppress-runtime-context'); return () => {} },
    },
    tools: {
      restrict: filter => { events.push(`restrict:${filter.allow?.join(',') ?? ''}`); return () => events.push('dispose-restrict') },
      guard: _guard => { events.push('guard'); return () => events.push('dispose-guard') },
    },
  }
  const host: RoleSessionHost = {
    agents: {
      create: async raw => {
        createCount += 1
        const input = parseCreateOptions(raw)
        created.push(input)
        events.push('create')
        await input.setup(agentCtx, { id: input.sessionId })
        events.push('publish')
        return { agent: { id: input.sessionId }, dispose: () => { disposed.push(input.sessionId); events.push('dispose-agent') } }
      },
    },
    snapshot: input => ({
      revision: `snapshot-${input.role}-${input.audience}`,
      personaRevision: 'persona-r1',
      diaryRevision: 'diary-r2',
      moodRevision: 'mood-r3',
      sections: [
        { id: 'identity', text: 'You are the private role identity.' },
        { id: 'audience', text: `Audience: ${input.audience}` },
      ],
    }),
    // R3 §3.1: the profile consumes the session's trusted purpose (the whole open input), not just the role.
    profile: input => ({ tools: [`${input.role}-read`, 'ticket-report'], hash: `profile-${input.role}-abc123` }),
    admissionDenied: () => false,
    terminal: () => false,
    dispatchCount: () => 0,
    maxDispatches: () => 2,
    elapsedMs: () => 0,
    maxElapsedMs: () => 10_000,
    expectedArgsDigest: () => 'approved-args-digest',
    policyEpoch: () => 1,
  }
  return {
    host,
    events,
    promptSections,
    created,
    disposed,
    get createCount() { return createCount },
  }
}

function openInput(overrides: Partial<RoleOpenInput> = {}): RoleOpenInput {
  return {
    logicalSessionId: 'logical-1',
    role: 'brain',
    purpose: 'request-triage',
    generation: 1,
    audience: 'group',
    at: '2026-11-11T09:00:00.000Z',
    ...overrides,
  }
}

it('[MYFISH-SCOPE] registers trusted session facts before the role Agent is created', async () => {
  const fake = fakeHost()
  const seen: { id: string; audience: string; groupId?: string | null }[] = []
  ;(fake.host as unknown as { beforeOpen?: (id: string, input: RoleOpenInput) => void }).beforeOpen = (id, input) => {
    seen.push({ id, audience: input.audience, ...(input.groupId === undefined ? {} : { groupId: input.groupId ?? null }) })
    fake.events.push('before-open')
  }
  const sessions = new RoleSessions(fake.host, { now: () => '2026-11-11T09:00:00.000Z' })
  await sessions.open(openInput({ logicalSessionId: 'brain:group:20001', groupId: '20001' }))
  expect(seen).toHaveLength(1)
  expect(seen[0]?.audience).toBe('group')
  expect(seen[0]?.groupId).toBe('20001')
  expect(fake.events.indexOf('before-open')).toBeLessThan(fake.events.indexOf('create'))
})

it('[UT07-POS-02] creates and configures a role before publication without elevated permissions', async () => {
  const fake = fakeHost()
  const sessions = new RoleSessions(fake.host, { now: () => '2026-11-11T09:00:00.000Z' })
  const handle = await sessions.open(openInput())
  const options = fake.created[0]
  if (!options) throw new Error('agents.create was not called')
  const firstPrompt = fake.events.findIndex(event => event.startsWith('prompt:'))
  const restrict = fake.events.indexOf('restrict:brain-read,ticket-report')
  const guard = fake.events.indexOf('guard')
  const published = fake.events.indexOf('publish')
  expect(fake.createCount).toBe(1)
  expect(firstPrompt).toBeGreaterThan(fake.events.indexOf('create'))
  expect(restrict).toBeGreaterThan(firstPrompt)
  expect(guard).toBeGreaterThan(restrict)
  expect(published).toBeGreaterThan(guard)
  expect(fake.promptSections).toHaveLength(1)
  expect(fake.promptSections[0]).toMatchObject({
    name: 'dsh-role-brain-complete', order: 0, complete: true, interpolate: false, text: expect.any(Function),
  })
  const assembled = fake.promptSections[0]?.text
  if (typeof assembled !== 'function') throw new Error('Role prompt must be a dynamic section')
  expect(assembled({})).toBe('You are the private role identity.')
  expect(fake.events).toContain('suppress-runtime-context')
  expect(handle).toMatchObject({
    snapshotRevision: 'snapshot-brain-group',
    profileHash: 'profile-brain-abc123',
    agentSessionId: options.sessionId,
  })
  expect(options.meta.cwd.length).toBeGreaterThan(0)
  expect(options.agentOptions).toEqual({})
  expect(JSON.stringify(options)).not.toMatch(/permission|danger-full-access/i)
})

it('[UT24-POS-03] gives two tasks of one logical role their own DSH Session id and transcript', async () => {
  const fake = fakeHost()
  const sessions = new RoleSessions(fake.host)
  const a = await sessions.open(openInput({ taskRef: 'ticket-a' }))
  const b = await sessions.open(openInput({ taskRef: 'ticket-b' }))
  expect(a.agentSessionId).not.toBe(b.agentSessionId)
  expect(fake.createCount).toBe(2)
  // The same task ref still reuses its own session (no unbounded growth).
  const again = await sessions.open(openInput({ taskRef: 'ticket-a' }))
  expect(again.agentSessionId).toBe(a.agentSessionId)
  expect(fake.createCount).toBe(2)
})

it('[UT07-NEG-02] rejects failed setup without registering a handle and deduplicates successful opens', async () => {
  const broken = fakeHost({ failPrompt: true })
  const failedSessions = new RoleSessions(broken.host)
  await expect(failedSessions.open(openInput())).rejects.toThrow('setup prompt failure')
  expect(failedSessions.keys()).toEqual([])
  expect(broken.events).not.toContain('publish')

  const fake = fakeHost()
  const sessions = new RoleSessions(fake.host)
  const first = await sessions.open(openInput())
  const second = await sessions.open(openInput())
  expect(first).toBe(second)
  expect(fake.createCount).toBe(1)
})

it('[UT08-POS-02] reuses one snapshot per generation and separates new generations', async () => {
  const fake = fakeHost()
  const sessions = new RoleSessions(fake.host)
  const firstInput = openInput()
  const first = await sessions.open(firstInput)
  const repeated = await sessions.open(firstInput)
  expect(repeated.snapshotRevision).toBe(first.snapshotRevision)
  expect(repeated).toBe(first)
  sessions.fence(first.key, 'policy changed')
  expect(sessions.current(first.key)).toBeUndefined()

  const next = await sessions.open(openInput({ generation: 2 }))
  expect(next.key).not.toBe(first.key)
  expect(next.agentSessionId).not.toBe(first.agentSessionId)
  expect(fake.createCount).toBe(2)
})

it('[UT08-NEG-02] fences old generations and disposes the host agent exactly once', async () => {
  const fake = fakeHost()
  const sessions = new RoleSessions(fake.host)
  const old = await sessions.open(openInput())
  sessions.fence(old.key, 'superseded generation')
  expect(sessions.current(old.key)).toBeUndefined()
  const next = await sessions.open(openInput({ generation: 2 }))
  expect(sessions.current(old.key)).toBeUndefined()
  expect(sessions.current(next.key)).toBe(next)

  await sessions.dispose(old.key)
  await sessions.dispose(old.key)
  expect(fake.disposed).toEqual([old.agentSessionId])
  expect(sessions.keys()).not.toContain(old.key)
})

it('[UT02-POS-04] follows deterministic decision precedence from denial through silent routing', () => {
  const base: DecideInput = {
    knownActor: true,
    subscribed: true,
    addressed: true,
    fromOwner: true,
    policyPaused: false,
    scopeDenied: false,
    hasTaskIntent: true,
    activeTicketId: 'ticket-1',
    ambiguousTicket: false,
    hasApprovalRef: false,
    hasControlCommand: false,
  }
  const route = (overrides: Partial<DecideInput>) => decide({ ...base, ...overrides })
  expect(route({ knownActor: false, subscribed: false, scopeDenied: true, hasControlCommand: true })).toEqual({ action: 'deny', reason: 'UNKNOWN_ACTOR', ticketId: null, needsClarification: false })
  expect(route({ subscribed: false, scopeDenied: true })).toEqual({ action: 'deny', reason: 'NOT_SUBSCRIBED', ticketId: null, needsClarification: false })
  expect(route({ scopeDenied: true, policyPaused: true })).toEqual({ action: 'deny', reason: 'SCOPE_DENIED', ticketId: null, needsClarification: false })
  expect(route({ policyPaused: true, hasControlCommand: true })).toEqual({ action: 'deny', reason: 'POLICY_PAUSED', ticketId: null, needsClarification: false })
  expect(route({ hasControlCommand: true, hasApprovalRef: true })).toEqual({ action: 'brain', reason: 'CONTROL_COMMAND', ticketId: null, needsClarification: false })
  expect(route({ hasApprovalRef: true, ambiguousTicket: true })).toEqual({ action: 'ticket', reason: 'APPROVAL_REFERENCE', ticketId: 'ticket-1', needsClarification: false })
  expect(route({ ambiguousTicket: true })).toEqual({ action: 'dialogue', reason: 'AMBIGUOUS_TICKET', ticketId: null, needsClarification: true })
  expect(route({ hasTaskIntent: true })).toEqual({ action: 'ticket', reason: 'ACTIVE_TICKET', ticketId: 'ticket-1', needsClarification: false })
  // An addressed message without an exact ticket goes to the Brain, which decides; a task intent that did not address
  // the agent is a clarification, never a worker fan-out (R1 §7.1).
  expect(route({ activeTicketId: null })).toEqual({ action: 'brain', reason: 'ADDRESSED', ticketId: null, needsClarification: false })
  expect(route({ activeTicketId: null, addressed: false })).toEqual({ action: 'dialogue', reason: 'TASK_INTENT_NOT_ADDRESSED', ticketId: null, needsClarification: true })
  expect(route({ activeTicketId: null, fromOwner: false, hasTaskIntent: false })).toEqual({ action: 'brain', reason: 'ADDRESSED', ticketId: null, needsClarification: false })
  expect(route({ addressed: false, hasTaskIntent: false })).toEqual({ action: 'silent', reason: 'UNADDRESSED', ticketId: null, needsClarification: false })
})
