import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createMyFishCore, type ManagementAuthContext } from 'dsh-my-fish'
import type { DialogueRoleDeliveryBinding, OutboundMessage } from '../src/core/index.ts'
import { Store } from '../src/app/store.ts'
import { Effects } from '../src/app/effects.ts'
import { Outbox } from '../src/app/outbox.ts'
import type { Commands } from '../src/infra/commands.ts'
import type { PromptSection } from '@deepseek-ai/dsh-system-prompt'
import { RoleSessions, type RoleOpenInput, type RoleSessionHost, type RoleSnapshot } from '../src/router/role-sessions.ts'
import type { ToolHost } from '../src/router/tool-profile.ts'

interface CreateOptions {
  sessionId: string
  setup: (ctx: unknown, agent: unknown) => Promise<unknown>
}

const auth: ManagementAuthContext = {
  actor: 'owner', audience: 'owner_private', sourceEventRef: 'synthetic-owner-event', policyEpoch: 1,
  at: '2026-11-29T00:00:00.000Z',
}

async function addDiary(core: ReturnType<typeof createMyFishCore>, id: string, sourceId: string, text: string, at: string): Promise<void> {
  const result = await core.stores.diary.append({
    schema_version: 1, candidate_id: id, base_revision: 'diary-empty-v1', event_start: at, event_end: at,
    text_first_person: text, uncertainty: 'qualified',
    source_refs: [{ id: sourceId, revision: `rev-${id}`, generation: 0, audience: 'owner_private', purpose: 'interaction' }],
    audience: 'owner_private', parent_entry_ids: [], layer: 'entry',
  })
  if (!result.ok) throw new Error(`synthetic diary append failed: ${result.code}`)
}

async function addExpression(core: ReturnType<typeof createMyFishCore>, id: string, sourceId: string, text: string): Promise<void> {
  const proposed = await core.stores.expression.propose({
    sample: { sample_id: id, quote_start: 0, quote_end: [...text].length, text, tags: ['synthetic'], audience: 'owner_private' },
    source_ref: { id: sourceId, revision: `rev-${id}`, generation: 0, audience: 'owner_private', purpose: 'interaction' },
    source_event_id: `event-${id}`, source_text: text,
  })
  if (!proposed.ok) throw new Error(`synthetic expression proposal failed: ${proposed.code}`)
  const sample = core.stores.expression.inspect(id).sample
  if (sample === null) throw new Error('synthetic expression sample missing')
  const approved = await core.stores.expression.approve(id, {
    quoteSha256: sample.quote_sha256, reviewRevision: sample.review_revision, audience: sample.audience,
    expiresAt: '2030-01-01T00:00:00.000Z',
  }, auth)
  if (approved.disposition !== 'accepted') throw new Error(`synthetic expression approval failed: ${approved.code}`)
}

function fixture() {
  const core = createMyFishCore()
  const promptBySession = new Map<string, Map<string, PromptSection['text']>>()
  const manifests = new Map<string, { schema_version: 1; fingerprints: readonly string[] }>()
  const generations = new Map<string, number>()
  let createCount = 0
  let sessions!: RoleSessions
  const agentCtx: ToolHost & { systemPrompt: { section(section: PromptSection): () => void } } = {
    systemPrompt: { section: section => {
      const current = promptBySession.get(activeSessionId)
      if (current === undefined) throw new Error('synthetic prompt context missing')
      current.set(section.name, section.text)
      return () => current.delete(section.name)
    } },
    tools: { restrict: () => () => {}, guard: () => () => {} },
  }
  let activeSessionId = ''
  const host: RoleSessionHost = {
    agents: { create: async raw => {
      createCount++
      const options = raw as CreateOptions
      activeSessionId = options.sessionId
      promptBySession.set(activeSessionId, new Map())
      await options.setup(agentCtx, { id: activeSessionId })
      return { agent: { id: activeSessionId } }
    } },
    snapshot: input => {
      if (input.role === 'worker') throw new Error('worker snapshot not supported')
      const value = core.snapshot({ role: input.role, audience: input.audience, at: input.at }) as unknown as RoleSnapshot & { moodAsOf: string | null }
      return {
        revision: value.revision, personaRevision: value.personaRevision, diaryRevision: value.diaryRevision,
        moodRevision: value.moodRevision, moodAsOf: value.moodAsOf, diary: value.diary,
        expressionSamples: value.expressionSamples, sections: value.sections, personaSources: value.personaSources,
      }
    },
    profile: () => undefined,
    bindPersonaSources: () => true,
    loadPromptMaterialManifest: sessionId => manifests.get(sessionId),
    savePromptMaterialManifest: (sessionId, manifest) => { manifests.set(sessionId, manifest) },
    onPromptMaterialWithdrawal: (logicalSessionId, _sessionId, reason) => {
      generations.set(logicalSessionId, (generations.get(logicalSessionId) ?? 1) + 1)
      sessions.fenceLogicalSession(logicalSessionId, reason)
    },
    admissionDenied: () => false,
    terminal: () => false,
    dispatchCount: () => 0,
    maxDispatches: () => 2,
    elapsedMs: () => 0,
    maxElapsedMs: () => 10_000,
    expectedArgsDigest: () => 'synthetic-args',
    policyEpoch: () => 1,
  }
  sessions = new RoleSessions(host)
  const privateInput: RoleOpenInput = {
    logicalSessionId: 'dialogue:private:synthetic-owner', role: 'dialogue', purpose: 'chat',
    generation: 1, audience: 'private', at: '2026-11-29T00:00:00.000Z',
  }
  const prompt = (sessionId: string): string => {
    const sections = promptBySession.get(sessionId)
    if (sections === undefined) throw new Error('synthetic role session missing')
    return [...sections.values()].map(value => typeof value === 'function' ? value({} as never) : value).join('\n')
  }
  return { core, host, sessions, privateInput, prompt, promptBySession, manifests, generations, get createCount() { return createCount } }
}

describe('C2 Diary/Expression role prompt safety (synthetic only)', () => {
  it('keeps audience partitions and refreshes additions on the same long-lived Dialogue generation', async () => {
    const h = fixture()
    await addDiary(h.core, 'diary-private-1', 'src-diary-private-1', 'SYNTH_PRIVATE_DIARY_ONE', '2026-11-19T10:00:00.000Z')
    await addExpression(h.core, 'sample-private-1', 'src-sample-private-1', 'SYNTH_PRIVATE_EXPRESSION_ONE')

    const privateHandle = await h.sessions.open(h.privateInput)
    const groupHandle = await h.sessions.open({ ...h.privateInput, logicalSessionId: 'dialogue:group:synthetic-20001', audience: 'group' })
    expect(h.prompt(privateHandle.agentSessionId)).toContain('SYNTH_PRIVATE_DIARY_ONE')
    expect(h.prompt(privateHandle.agentSessionId)).toContain('SYNTH_PRIVATE_EXPRESSION_ONE')
    expect(h.prompt(groupHandle.agentSessionId)).not.toContain('SYNTH_PRIVATE_DIARY_ONE')
    expect(h.prompt(groupHandle.agentSessionId)).not.toContain('SYNTH_PRIVATE_EXPRESSION_ONE')

    await addDiary(h.core, 'diary-private-2', 'src-diary-private-2', 'SYNTH_PRIVATE_DIARY_TWO', '2026-11-20T10:00:00.000Z')
    await addExpression(h.core, 'sample-private-2', 'src-sample-private-2', 'SYNTH_PRIVATE_EXPRESSION_TWO')
    const refreshed = await h.sessions.open({ ...h.privateInput, at: '2026-11-29T00:01:00.000Z' })
    expect(refreshed.agentSessionId).toBe(privateHandle.agentSessionId)
    expect(refreshed.generation).toBe(privateHandle.generation)
    expect(h.prompt(refreshed.agentSessionId)).toContain('SYNTH_PRIVATE_DIARY_TWO')
    expect(h.prompt(refreshed.agentSessionId)).toContain('SYNTH_PRIVATE_EXPRESSION_TWO')
    expect(h.createCount).toBe(2)
  })

  it('keeps one turn pinned, then fences additions withdrawn after open for both reused and restored transcripts', async () => {
    const h = fixture()
    await addDiary(h.core, 'diary-private-1', 'src-diary-private-1', 'SYNTH_PRIVATE_DIARY_ONE', '2026-11-19T10:00:00.000Z')
    await addExpression(h.core, 'sample-private-1', 'src-sample-private-1', 'SYNTH_PRIVATE_EXPRESSION_ONE')
    const first = await h.sessions.open(h.privateInput)
    expect(h.manifests.has(first.agentSessionId)).toBe(true)

    await addDiary(h.core, 'diary-private-2', 'src-diary-private-2', 'SYNTH_PRIVATE_DIARY_TWO', '2026-11-20T10:00:00.000Z')
    await addExpression(h.core, 'sample-private-2', 'src-sample-private-2', 'SYNTH_PRIVATE_EXPRESSION_TWO')
    const second = await h.sessions.open({ ...h.privateInput, at: '2026-11-29T00:01:00.000Z' })
    expect(second.agentSessionId).toBe(first.agentSessionId)
    expect(second.generation).toBe(first.generation)
    expect(h.prompt(second.agentSessionId)).toContain('SYNTH_PRIVATE_DIARY_TWO')
    expect(h.prompt(second.agentSessionId)).toContain('SYNTH_PRIVATE_EXPRESSION_TWO')

    // Additional material after open is not injected halfway through this turn.
    await addDiary(h.core, 'diary-private-3', 'src-diary-private-3', 'SYNTH_PRIVATE_DIARY_THREE', '2026-11-21T10:00:00.000Z')
    await addExpression(h.core, 'sample-private-3', 'src-sample-private-3', 'SYNTH_PRIVATE_EXPRESSION_THREE')
    expect(h.prompt(second.agentSessionId)).not.toContain('SYNTH_PRIVATE_DIARY_THREE')
    expect(h.prompt(second.agentSessionId)).not.toContain('SYNTH_PRIVATE_EXPRESSION_THREE')

    // But withdrawing one of the items pinned at open aborts prompt assembly before the model receives stale material.
    expect(await h.core.stores.diary.invalidateSources(['src-diary-private-2'], 1)).toBe('done')
    expect(await h.core.stores.expression.invalidateSources(['src-sample-private-2'], 1)).toBe('done')
    expect(() => h.prompt(second.agentSessionId)).toThrow('ROLE_PROMPT_MATERIAL_WITHDRAWN')
    await expect(h.sessions.open({ ...h.privateInput, at: '2026-11-29T00:02:00.000Z' }))
      .rejects.toThrow('ROLE_SESSION_FENCED')
    expect(h.sessions.current(first.key)).toBeUndefined()
    expect(h.generations.get(h.privateInput.logicalSessionId)).toBe(2)

    // A fresh RoleSessions instance models process recovery: the durable manifest refuses this stale transcript before resume.
    const restored = new RoleSessions(h.host)
    await expect(restored.open(h.privateInput)).rejects.toThrow('ROLE_PROMPT_MATERIAL_WITHDRAWN')
    expect(h.createCount).toBe(1)
  })
})

describe('C2 queued Dialogue Outbox guard (synthetic only)', () => {
  it('drops a queued receipt when the live Diary/Expression guard fails before transport, while still sending an allowed one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'c2-dialogue-outbox-'))
    const store = new Store(join(dir, 'state.sqlite'), () => {})
    const effects = new Effects(store, { claim: () => ({ set() {}, release() {}, get: () => ({ state: 'ready' as const, detail: '' }) }) })
    let allowed = true
    const sent: string[] = []
    const binding: DialogueRoleDeliveryBinding = {
      role: 'dialogue', logicalSessionId: 'dialogue:private:synthetic-owner', purpose: 'chat', generation: 1,
      audience: 'private', agentSessionId: 'role-synthetic-dialogue',
    }
    const outbox = new Outbox({
      store, effects,
      sources: {
        instance: () => ({ enabled: true }), channelAllowed: () => true, durable: () => true,
        artifactCapability: () => undefined, send: async (receipt: OutboundMessage) => { sent.push(receipt.id); return 'sent' as const },
      } as never,
      commands: {} as Commands, paused: () => false,
      validateDialogueDelivery: current => allowed && current.agentSessionId === binding.agentSessionId && current.generation === binding.generation,
    })
    const channel = { source: 'qq', thread: 'synthetic-owner', address: { conversation_id: 'synthetic-owner', kind: 'private' } }
    try {
      outbox.send({ id: 'dialogue-allowed', channel, text: 'synthetic reply', kind: 'reply', roleSession: binding })
      effects.start()
      await effects.idle('reply')
      expect([outbox.status('dialogue-allowed'), sent]).toEqual(['sent', ['dialogue-allowed']])

      outbox.send({ id: 'dialogue-revoked-before-dispatch', channel, text: 'synthetic stale reply', kind: 'reply', roleSession: binding })
      allowed = false
      await effects.idle('reply')
      expect([outbox.status('dialogue-revoked-before-dispatch'), sent]).toEqual(['dropped', ['dialogue-allowed']])
    } finally {
      await effects.drain()
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
