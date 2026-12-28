/**
 * T05 (#54 / docs #46): runtime model routing and Jev hot reload.
 * - D1/D2: SQLite override > deployment YAML > DSH default for Brain/Dialogue, executor.model for Worker, eval.model for Eval.
 * - D3: a changed Brain/Dialogue model signature rotates the logical session generation before the next turn opens
 *   (a first observation only records the signature); Worker sessions pick the new model on creation.
 * - D3: Jev hot reloads from the merged runtime config and reads `process.env[apiKeyEnv]` per call, failing closed to Brain.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SettingsSchema } from '../src/policy.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined; vi.restoreAllMocks(); vi.unstubAllGlobals() })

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

describe('runtime model precedence (D1/D2)', () => {
  it('resolves SQLite override > deployment YAML > DSH default and surfaces source labels', async () => {
    h = await startRuntime(undefined, {
      brainModel: { provider: 'brain-yaml', model: 'brain-yaml-model', reasoningEffort: 'low' },
      dialogueModel: { provider: 'dialogue-yaml', model: 'dialogue-yaml-model' },
    })
    const settings = h.runtime.store.settings()
    h.runtime.store.saveSettings(SettingsSchema.parse({ ...settings,
      models: { brain: { provider: 'brain-sqlite', model: 'brain-sqlite-model', reasoningEffort: 'high' }, dialogue: null },
      executor: { ...settings.executor, model: { provider: 'worker-sqlite', model: 'worker-model', reasoningEffort: 'medium' } },
      eval: { ...settings.eval, model: { provider: 'eval-sqlite', model: 'eval-model' } },
    }))
    const live = h.runtime.settingsLiveStatus()
    expect(live.models.brain).toEqual({ source: 'sqlite', provider: 'brain-sqlite', model: 'brain-sqlite-model', reasoningEffort: 'high' })
    // dialogue: sqlite null -> YAML
    expect(live.models.dialogue).toEqual({ source: 'yaml', provider: 'dialogue-yaml', model: 'dialogue-yaml-model' })
    expect(live.models.worker).toEqual({ source: 'sqlite', provider: 'worker-sqlite', model: 'worker-model', reasoningEffort: 'medium' })
    expect(live.models.eval).toEqual({ source: 'sqlite', provider: 'eval-sqlite', model: 'eval-model' })
    expect(live.models.dshDefault).toEqual({ provider: 'host-provider', model: 'host-model' })
  })

  it('falls back to the DSH default for roles with no configured route', async () => {
    h = await startRuntime()
    const live = h.runtime.settingsLiveStatus()
    expect(live.models.brain).toEqual({ source: 'dsh-default', provider: 'host-provider', model: 'host-model' })
    expect(live.models.dialogue).toEqual({ source: 'dsh-default', provider: 'host-provider', model: 'host-model' })
    expect(live.models.worker).toEqual({ source: 'dsh-default', provider: 'host-provider', model: 'host-model' })
    expect(live.models.eval).toEqual({ source: 'dsh-default', provider: 'host-provider', model: 'host-model' })
  })

  it('routes new role sessions by role: Brain/Dialogue use models.*, Worker uses executor.model, never eval.model for Brain/Dialogue', async () => {
    h = await startRuntime()
    setRoleCore(h)
    const settings = h.runtime.store.settings()
    h.runtime.store.saveSettings(SettingsSchema.parse({ ...settings,
      models: { brain: { provider: 'brain-sqlite', model: 'bp', reasoningEffort: 'high' }, dialogue: { provider: 'dialogue-sqlite', model: 'dp' } },
      eval: { ...settings.eval, model: { provider: 'eval-provider', model: 'ep' } },
    }))
    const brain = await h.runtime.roleSessions.open({ logicalSessionId: 'brain:precedence', role: 'brain', purpose: 'decision',
      generation: 1, audience: 'group', at: '2026-12-27T12:00:00.000Z' })
    const dialogue = await h.runtime.roleSessions.open({ logicalSessionId: 'dialogue:precedence', role: 'dialogue', purpose: 'chat',
      generation: 1, audience: 'group', at: '2026-12-27T12:00:00.000Z' })
    expect(h.createdOptions.get(brain.agentSessionId)?.agentOptions).toEqual({ provider: 'brain-sqlite', model: 'bp', reasoningEffort: 'high' })
    expect(h.createdOptions.get(dialogue.agentSessionId)?.agentOptions).toEqual({ provider: 'dialogue-sqlite', model: 'dp' })
    // Worker uses executor.model (null -> host default), not eval.model.
    const id = 'worker-precedence'
    await h.runtime.sessions.ensure(id, h.directory, 'worker precedence', 'worker')
    expect(h.createdOptions.get(id)?.agentOptions).toEqual({ provider: 'host-provider', model: 'host-model' })
  })
})

describe('Brain/Dialogue hot model switch (D3)', () => {
  it('rotates the logical session generation when the Brain model signature changes before the next turn (first observation records only)', async () => {
    h = await startRuntime()
    setRoleCore(h)
    const first = await h.runtime.roleSessions.open({ logicalSessionId: 'brain:hot-switch', role: 'brain', purpose: 'decision',
      generation: 1, audience: 'group', at: '2026-12-27T12:00:00.000Z' })
    // First observation of the model signature records it; no rotation happens yet.
    const rotate = (h.runtime as unknown as { rotateRoleModelIfChanged(logical: string, role: 'brain' | 'dialogue', store: 'brain' | 'dialogue'): boolean })
      .rotateRoleModelIfChanged.bind(h.runtime)
    expect(rotate('brain:hot-switch', 'brain', 'brain')).toBe(false)
    const genBefore = h.runtime.sessionGenerationOf('brain:hot-switch')
    // Change the effective model (SQLite override).
    const settings = h.runtime.store.settings()
    h.runtime.store.saveSettings(SettingsSchema.parse({ ...settings,
      models: { ...settings.models, brain: { provider: 'new-provider', model: 'new-model', reasoningEffort: 'high' } } }))
    expect(rotate('brain:hot-switch', 'brain', 'brain')).toBe(true)
    expect(h.runtime.sessionGenerationOf('brain:hot-switch')).toBe(genBefore + 1)
    // Same signature again does not rotate.
    expect(rotate('brain:hot-switch', 'brain', 'brain')).toBe(false)
    expect(first.agentSessionId).toBeTruthy()
    // A new generation opens a fresh session with the new model.
    const second = await h.runtime.roleSessions.open({ logicalSessionId: 'brain:hot-switch', role: 'brain', purpose: 'decision',
      generation: genBefore + 1, audience: 'group', at: '2026-12-27T12:01:00.000Z' })
    expect(second.agentSessionId).not.toBe(first.agentSessionId)
    expect(h.createdOptions.get(second.agentSessionId)?.agentOptions).toEqual({ provider: 'new-provider', model: 'new-model', reasoningEffort: 'high' })
  })

  it('picks a new Worker model on the next Worker session creation without a restart', async () => {
    h = await startRuntime()
    const settings = h.runtime.store.settings()
    h.runtime.store.saveSettings(SettingsSchema.parse({ ...settings,
      executor: { ...settings.executor, model: { provider: 'worker-v1', model: 'm1' } } }))
    const id1 = 'worker-hot-1'
    await h.runtime.sessions.ensure(id1, h.directory, 'worker hot 1', 'worker')
    expect(h.createdOptions.get(id1)?.agentOptions).toEqual({ provider: 'worker-v1', model: 'm1' })
    const next = h.runtime.store.settings()
    h.runtime.store.saveSettings(SettingsSchema.parse({ ...next,
      executor: { ...next.executor, model: { provider: 'worker-v2', model: 'm2', reasoningEffort: 'high' } } }))
    const id2 = 'worker-hot-2'
    await h.runtime.sessions.ensure(id2, h.directory, 'worker hot 2', 'worker')
    expect(h.createdOptions.get(id2)?.agentOptions).toEqual({ provider: 'worker-v2', model: 'm2', reasoningEffort: 'high' })
  })
})

describe('Jev dynamic hot reload (D3)', () => {
  const ENV_KEY = 'MYFISH_JEV_TEST_KEY'
  afterEach(() => { delete process.env[ENV_KEY] })

  it('reads the merged runtime config and process.env[apiKeyEnv] per call; a missing env key or invalid endpoint stays OFF and degrades to Brain', async () => {
    h = await startRuntime()
    const settings = h.runtime.store.settings()
    h.runtime.store.saveSettings(SettingsSchema.parse({ ...settings,
      jev: { enabled: true, provider: 'openai-chat', mode: 'shadow', endpoint: 'https://example.invalid', model: 'small', apiKeyEnv: ENV_KEY } }))
    // Before the env value exists the status reports envConfigured false with a redacted warning (no value echoed).
    const status = h.runtime.jevModelStatus()
    expect(status.apiKeyEnv).toBe(ENV_KEY)
    expect(status.envConfigured).toBe(false)
    expect(status.warning).toContain(ENV_KEY)
    // A shadow observation with the key missing makes no Jev request at all (fail-closed).
    const fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchSpy)
    h.runtime.observeJev({ text: '今天天气不错', scope: 'qq:private:1' })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(fetchSpy).not.toHaveBeenCalled()

    // Saving a runtime Jev override changes the merged config without a restart: cleared endpoint disables the transport.
    const next = h.runtime.store.settings()
    h.runtime.store.saveSettings(SettingsSchema.parse({ ...next, jev: { ...next.jev, endpoint: '' } }))
    expect(h.runtime.effectiveJevConfig().endpoint).toBe('')
    process.env[ENV_KEY] = 'test-key-value'
    expect(h.runtime.jevModelStatus().envConfigured).toBe(true)
    // invalid endpoint (http non-loopback) is classified as a problem and keeps the transport OFF.
    const third = h.runtime.store.settings()
    h.runtime.store.saveSettings(SettingsSchema.parse({ ...third, jev: { ...third.jev, endpoint: 'http://example.invalid/v1/chat/completions' } }))
    expect(h.runtime.effectiveJevConfig().endpoint).toBe('http://example.invalid/v1/chat/completions')
    // The dynamic transport rejects instead of hitting the network.
    const dynamic = (h.runtime as unknown as { jevOptions: { transport: { send: (r: unknown, s: AbortSignal) => Promise<unknown> } } }).jevOptions.transport
    await expect(dynamic.send({}, new AbortController().signal)).rejects.toThrow()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('warns when a Jev route is requested but no apiKeyEnv is configured', async () => {
    h = await startRuntime()
    const settings = h.runtime.store.settings()
    h.runtime.store.saveSettings(SettingsSchema.parse({ ...settings,
      jev: { enabled: true, provider: 'openai-chat', mode: 'shadow', endpoint: 'https://example.invalid', model: 'small', apiKeyEnv: null } }))
    const status = h.runtime.jevModelStatus()
    expect(status.envConfigured).toBe(false)
    expect(status.configured).toBe(false)
    expect(status.warning).toBe('Jev 未配置 apiKeyEnv，旁路已停用并回退 Brain')
  })

  it('reads a saved deadlineMs on the next classify instead of freezing the startup value', async () => {
    h = await startRuntime()
    const options = (h.runtime as unknown as { jevOptions: { deadlineMs: number | (() => number) } }).jevOptions
    expect(typeof options.deadlineMs).toBe('function')
    expect((options.deadlineMs as () => number)()).toBe(1500)
    const settings = h.runtime.store.settings()
    h.runtime.store.saveSettings(SettingsSchema.parse({ ...settings, jev: { ...settings.jev, deadlineMs: 5000 } }))
    expect((options.deadlineMs as () => number)()).toBe(5000)
  })
})

describe('Runtime.httpHost() wiring for live settings and QQ file capability', () => {
  it('exposes effectiveModels, jevStatus, and QQ file capability probe/toggle through the live HTTP routes', async () => {
    h = await startRuntime(undefined, { brainModel: { provider: 'brain-yaml', model: 'brain-yaml-model' } })
    h.runtime.setManagementOwnerIdSource(() => '10001')
    h.runtime.setQqFileCapabilityTransport({
      probe: async () => ({
        ok: true, connected: true, routerOnly: true,
        modes: ['inline_base64', 'local_path'],
        maxInlineBytes: 5 * 1024 * 1024, maxFileBytes: 50 * 1024 * 1024,
        implementation: 'napcat',
      }),
      sendFile: async () => ({ status: 'sent', file_id: 'file-1' }),
    })

    const initial = await h.api('GET', 'settings')
    expect(initial.status).toBe(200)
    expect(initial.body.effectiveModels).toMatchObject({
      brain: { source: 'yaml', provider: 'brain-yaml', model: 'brain-yaml-model' },
    })
    expect(initial.body.jevStatus).toBeDefined()
    expect(initial.body.qqFileCapability).toEqual({ enabled: false, verifiedModes: [] })

    const probed = await h.api('POST', 'console/qq/file-capability/probe')
    expect(probed.status).toBe(200)
    expect(probed.body).toEqual({
      ok: true, enabled: true, connected: true, routerOnly: true,
      modes: ['inline_base64', 'local_path'],
      maxInlineBytes: 5 * 1024 * 1024, maxFileBytes: 50 * 1024 * 1024,
      implementation: 'napcat',
    })

    const disabled = await h.api('PUT', 'console/qq/file-capability', { enabled: false })
    expect(disabled.status).toBe(200)
    expect(disabled.body.enabled).toBe(false)

    const enabled = await h.api('PUT', 'console/qq/file-capability', { enabled: true })
    expect(enabled.status).toBe(200)
    expect(enabled.body).toMatchObject({
      enabled: true,
      verifiedModes: ['inline_base64', 'local_path'],
      maxInlineBytes: 5 * 1024 * 1024,
      maxFileBytes: 50 * 1024 * 1024,
    })
    expect(enabled.body.warning).toBeUndefined()

    const after = await h.api('GET', 'settings')
    expect(after.status).toBe(200)
    expect(after.body.qqFileCapability).toMatchObject({
      enabled: true,
      verifiedModes: ['inline_base64', 'local_path'],
      maxInlineBytes: 5 * 1024 * 1024,
      maxFileBytes: 50 * 1024 * 1024,
    })
  })
})
