import { beforeEach, afterEach, describe, expect, it } from 'vitest'
import { createMyFishCore, DEFAULT_BRAIN_PROMPT, DEFAULT_DIALOGUE_PROMPT } from 'dsh-my-fish'
import { startRuntime, type Host } from './fixtures/host.ts'
import type { RoleOpenInput } from '../src/router/role-sessions.ts'

let h: Host
let core: ReturnType<typeof createMyFishCore>

beforeEach(async () => {
  h = await startRuntime()
  core = createMyFishCore()
  h.runtime.setCoreSource(() => core)
})
afterEach(async () => { await h.stop() })

const input = (role: 'brain' | 'dialogue', overrides: Partial<RoleOpenInput> = {}): RoleOpenInput => ({
  logicalSessionId: role === 'brain' ? 'brain:group:myfish-prompts' : 'dialogue:private:owner-1',
  role,
  purpose: role === 'brain' ? 'decision' : 'chat',
  generation: 1,
  audience: role === 'brain' ? 'group' : 'private',
  at: '2026-12-05T12:00:00.000Z',
  ...overrides,
})

const sectionText = (spec: { text: string | ((context: unknown) => string) }): string =>
  typeof spec.text === 'function' ? spec.text({}) : spec.text

const completeSections = (sessionId: string) =>
  (h.promptSectionCalls.get(sessionId) ?? []).filter(spec => spec.complete === true)

describe('MyFish Brain/Dialogue role prompt assembly', () => {
  it('registers exactly one complete section for each role and suppresses runtime context', async () => {
    const brain = await h.runtime.roleSessions.open(input('brain'))
    const brainSections = h.promptSectionCalls.get(brain.agentSessionId) ?? []
    expect(completeSections(brain.agentSessionId)).toHaveLength(1)
    expect(brainSections).toHaveLength(1)
    expect(brainSections[0]).toMatchObject({
      name: 'dsh-role-brain-complete', order: 0, complete: true, interpolate: false,
    })
    expect(sectionText(brainSections[0]!)).toBe(DEFAULT_BRAIN_PROMPT)
    expect(sectionText(brainSections[0]!)).not.toContain('{{model}}')
    expect(h.suppressRuntimeContextCalls.get(brain.agentSessionId)).toBe(1)

    const dialogue = await h.runtime.roleSessions.open(input('dialogue'))
    const dialogueSections = h.promptSectionCalls.get(dialogue.agentSessionId) ?? []
    expect(completeSections(dialogue.agentSessionId)).toHaveLength(1)
    expect(dialogueSections).toHaveLength(1)
    expect(dialogueSections[0]).toMatchObject({
      name: 'dsh-role-dialogue-complete', order: 0, complete: true, interpolate: false,
    })
    expect(sectionText(dialogueSections[0]!)).toBe(DEFAULT_DIALOGUE_PROMPT)
    expect(sectionText(dialogueSections[0]!)).not.toContain('{{model}}')
    expect(h.suppressRuntimeContextCalls.get(dialogue.agentSessionId)).toBe(1)
  })

  it('applies a panel override on the next open of the same role session and falls back after reset', async () => {
    const brainInput = input('brain')
    const brain = await h.runtime.roleSessions.open(brainInput)
    const brainSpec = h.promptSectionCalls.get(brain.agentSessionId)![0]!
    expect(sectionText(brainSpec)).toBe(DEFAULT_BRAIN_PROMPT)

    const revision = h.runtime.prompts.current().revision
    const saved = h.runtime.prompts.save({
      ...h.runtime.prompts.current().config,
      overrides: { 'myfish/brain': { text: '面板大脑覆写' } },
    }, revision, 'panel')
    const brainAgain = await h.runtime.roleSessions.open({ ...brainInput, at: '2026-12-05T12:01:00.000Z' })
    expect(brainAgain.agentSessionId).toBe(brain.agentSessionId)
    expect(sectionText(brainSpec)).toBe('面板大脑覆写')

    h.runtime.prompts.save({
      ...h.runtime.prompts.current().config,
      overrides: undefined,
    }, saved.revision, 'panel')
    await h.runtime.roleSessions.open({ ...brainInput, at: '2026-12-05T12:02:00.000Z' })
    expect(sectionText(brainSpec)).toBe(DEFAULT_BRAIN_PROMPT)

    const dialogueInput = input('dialogue')
    const dialogue = await h.runtime.roleSessions.open(dialogueInput)
    const dialogueSpec = h.promptSectionCalls.get(dialogue.agentSessionId)![0]!
    h.runtime.prompts.save({
      ...h.runtime.prompts.current().config,
      overrides: { 'myfish/dialogue': { text: '面板对话覆写' } },
    }, h.runtime.prompts.current().revision, 'panel')
    const dialogueAgain = await h.runtime.roleSessions.open({ ...dialogueInput, at: '2026-12-05T12:03:00.000Z' })
    expect(dialogueAgain.agentSessionId).toBe(dialogue.agentSessionId)
    expect(sectionText(dialogueSpec)).toBe('面板对话覆写')
  })

  it('keeps the single section fence when a Diary item exposed at open is withdrawn', async () => {
    const appended = await core.stores.diary.append({
      schema_version: 1,
      candidate_id: 'diary-role-prompt',
      base_revision: 'diary-empty-v1',
      event_start: '2026-12-04T10:00:00.000Z',
      event_end: '2026-12-04T11:00:00.000Z',
      text_first_person: '这条日记来自真实互动。',
      uncertainty: 'qualified',
      source_refs: [{ id: 'diary-role-prompt-src', revision: 'rev-1', generation: 0, audience: 'owner_private', purpose: 'interaction' }],
      audience: 'owner_private',
      parent_entry_ids: [],
      layer: 'entry',
    })
    expect(appended.ok).toBe(true)

    const dialogueInput = input('dialogue')
    const handle = await h.runtime.roleSessions.open(dialogueInput)
    const spec = h.promptSectionCalls.get(handle.agentSessionId)![0]!
    expect(sectionText(spec)).toContain('这条日记来自真实互动。')

    expect(await core.stores.diary.invalidateSources(['diary-role-prompt-src'], 1)).toBe('done')
    expect(() => sectionText(spec)).toThrow('ROLE_PROMPT_MATERIAL_WITHDRAWN')
    await expect(h.runtime.roleSessions.open({ ...dialogueInput, at: '2026-12-05T12:04:00.000Z' }))
      .rejects.toThrow('ROLE_SESSION_FENCED')
  })
})