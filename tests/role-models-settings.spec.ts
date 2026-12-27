/** #46 (T03): runtime models / jev settings blocks, schema validation, optimistic saves, Jev endpoint helpers and audit history. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { JevSettingsSchema, RoleModelsConfigSchema, SettingsSchema, JEV_API_KEY_ENV_PATTERN, policyVersion } from '../src/policy.ts'
import { SettingsConflict } from '../src/app/settings.ts'
import { policyHistory } from '../src/app/settings-history.ts'
import { UserError } from '../src/core/index.ts'
import { startRuntime, type Host } from './fixtures/host.ts'
import {
  createConfiguredJevTransport,
  createDynamicJevTransport,
  createJevTransportFromRuntimeConfig,
  jevChatCompletionsEndpoint,
  jevConfigProblem,
} from '../src/router/jev-openai-chat.ts'
import { jevNeoHorseEndpoint, jevNeoHorseConfigProblem, NEOHORSE_JEV_MODEL } from '../src/router/jev-neohorse.ts'
import type { JevDeploymentConfig } from '../src/deployment.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined; vi.restoreAllMocks() })

describe('models/jev settings schema (#46 D1)', () => {
  it('defaults models to null overrides and jev to inherit-everything with no secret field', () => {
    const settings = SettingsSchema.parse({})
    expect(settings.models).toEqual({ brain: null, dialogue: null })
    expect(settings.jev).toEqual({ enabled: null, provider: null, mode: null, endpoint: null, model: null, apiKeyEnv: null, deadlineMs: null, bypassMinConfidence: null })
    expect(RoleModelsConfigSchema.parse({ brain: { provider: 'p', model: 'm' }, dialogue: { provider: 'p', model: 'm2', reasoningEffort: 'high' } }))
      .toEqual({ brain: { provider: 'p', model: 'm' }, dialogue: { provider: 'p', model: 'm2', reasoningEffort: 'high' } })
  })

  it('rejects an apiKey value placeholder and an invalid apiKeyEnv, accepting an uppercase env variable name or empty', () => {
    expect(JEV_API_KEY_ENV_PATTERN.test('OPENAI_JEV_KEY')).toBe(true)
    expect(JEV_API_KEY_ENV_PATTERN.test('a')).toBe(false)
    expect(() => JevSettingsSchema.parse({ apiKey: 'sk-not-allowed' })).toThrow()
    for (const apiKeyEnv of ['lowercase_key', '1ABC', 'A-B', 'with space', 'X']) {
      expect(() => JevSettingsSchema.parse({ apiKeyEnv })).toThrow('apiKeyEnv must be an environment variable name')
    }
    expect(JevSettingsSchema.parse({ apiKeyEnv: '' }).apiKeyEnv).toBe('')
    expect(JevSettingsSchema.parse({ apiKeyEnv: 'OPENAI_JEV_KEY' }).apiKeyEnv).toBe('OPENAI_JEV_KEY')
  })

  it('rejects an apiKey-like field inside the models role route (strict schema)', () => {
    expect(() => JevSettingsSchema.parse({ endpoint: 'https://example.invalid', apiKey: 'x' })).toThrow()
    expect(() => SettingsSchema.parse({ models: { brain: { provider: 'p', model: 'm', apiKey: 'x' } } })).toThrow()
  })

  it('validates Jev endpoints: https anywhere, http only for loopback, and per-provider path conventions', () => {
    // NeoHorse: /v1/decision or /v1/systemone; bare root defaults to /v1/decision.
    expect(jevNeoHorseEndpoint('https://example.invalid')).toBe('https://example.invalid/v1/decision')
    expect(jevNeoHorseEndpoint('https://example.invalid/v1/systemone')).toBe('https://example.invalid/v1/systemone')
    expect(jevNeoHorseEndpoint('http://127.0.0.1:3000/v1/decision')).toBe('http://127.0.0.1:3000/v1/decision')
    expect(jevNeoHorseEndpoint('http://localhost:3000/')).toBe('http://localhost:3000/v1/decision')
    for (const endpoint of ['http://example.invalid/v1/decision', 'https://example.invalid/v1/chat/completions',
      'https://user:pass@example.invalid/v1/decision', 'https://example.invalid/v1/decision?x=1', 'ftp://example.invalid/v1/decision']) {
      expect(() => jevNeoHorseEndpoint(endpoint)).toThrow()
    }
    // OpenAI chat: /v1/chat/completions; bare root defaults there.
    expect(jevChatCompletionsEndpoint('https://example.invalid')).toBe('https://example.invalid/v1/chat/completions')
    expect(jevChatCompletionsEndpoint('http://127.0.0.1:3000')).toBe('http://127.0.0.1:3000/v1/chat/completions')
    for (const endpoint of ['http://example.invalid/v1/chat/completions', 'https://example.invalid/v1/decision',
      'https://example.invalid/v1/chat/completions?x=1', 'https://example.invalid/#fragment']) {
      expect(() => jevChatCompletionsEndpoint(endpoint)).toThrow()
    }
  })

  it('reports generic, secret-free Jev config problems without echoing the endpoint or env values', () => {
    expect(jevConfigProblem({ provider: 'openai-chat', endpoint: 'https://example.invalid', apiKeyEnv: 'OPENAI_JEV_KEY' })).toBeUndefined()
    expect(jevConfigProblem({ provider: 'neohorse', endpoint: 'http://example.invalid/v1/decision', apiKeyEnv: 'NEOHORSE_KEY' })).toContain('https://')
    expect(jevConfigProblem({ endpoint: 'https://example.invalid', apiKeyEnv: 'bad name' })).toBe('apiKeyEnv must be an environment variable name')
    expect(jevNeoHorseConfigProblem({ endpoint: 'https://example.invalid/v1/chat/completions' })).toContain('/v1/decision')
    expect(jevConfigProblem({ provider: 'neohorse', endpoint: 'https://example.invalid/v1/decision?token=secret', apiKeyEnv: 'TOKENRHYTHM_KEY' })).toBe('Invalid Jev decision endpoint')
  })
})

describe('models settings block save (#46 D2)', () => {
  it('saves brain/dialogue overrides after resolving each changed role through the live provider and records a change', async () => {
    h = await startRuntime()
    const { settings, store } = h.runtime
    const llm = (h.ctx as unknown as { llm: { resolveCallConfig: ReturnType<typeof vi.fn> } }).llm
    const revision = store.blockRevision('models')
    const version = policyVersion(store.settings())
    const value = { brain: { provider: 'brain-provider', model: 'brain-model', reasoningEffort: 'high' }, dialogue: { provider: 'dialogue-provider', model: 'dialogue-model' } }
    const before = llm.resolveCallConfig.mock.calls.length
    const saved = await settings.save('models', value, revision, 'panel')
    expect(saved).toMatchObject({ saved: true, policy_changed: false })
    expect(llm.resolveCallConfig).toHaveBeenCalledWith({ provider: 'brain-provider', model: 'brain-model', reasoningEffort: 'high' })
    expect(llm.resolveCallConfig).toHaveBeenCalledWith({ provider: 'dialogue-provider', model: 'dialogue-model' })
    expect(llm.resolveCallConfig.mock.calls.length).toBeGreaterThanOrEqual(before + 2)
    expect(store.settings().models).toEqual(value)
    expect(settings.block('models').value).toEqual(value)
    expect(settings.view().models.value).toEqual(value)
    expect(policyVersion(store.settings())).toBe(version)
    expect(store.settingsHistory(1)[0]!.block).toBe('models')
    const history = policyHistory(store, h.runtime.sources, version)
    expect(history.items[0]!.changes).toEqual(expect.arrayContaining([{ code: 'brainModel' }, { code: 'dialogueModel' }]))
  })

  it('inherits with null without resolving and refuses an unavailable role model', async () => {
    h = await startRuntime()
    const { settings, store } = h.runtime
    const llm = (h.ctx as unknown as { llm: { resolveCallConfig: ReturnType<typeof vi.fn> } }).llm
    await settings.save('models', { brain: { provider: 'p', model: 'm' }, dialogue: null }, store.blockRevision('models'), 'panel')
    llm.resolveCallConfig.mockRejectedValueOnce(new Error('unknown provider'))
    await expect(settings.save('models', { brain: { provider: 'unknown', model: 'x' }, dialogue: null }, store.blockRevision('models'), 'panel'))
      .rejects.toThrow(UserError)
    expect(store.settings().models.brain).toEqual({ provider: 'p', model: 'm' })
    // Saving null clears the override without resolving.
    const calls = llm.resolveCallConfig.mock.calls.length
    await settings.save('models', { brain: null, dialogue: null }, store.blockRevision('models'), 'panel')
    expect(llm.resolveCallConfig.mock.calls.length).toBe(calls)
    expect(store.settings().models).toEqual({ brain: null, dialogue: null })
  })

  it('refuses a models save against a stale revision with SettingsConflict', async () => {
    h = await startRuntime()
    const { settings, store } = h.runtime
    const revision = store.blockRevision('models')
    await settings.save('models', { brain: { provider: 'p', model: 'm1' }, dialogue: null }, revision, 'panel')
    await expect(settings.save('models', { brain: { provider: 'p', model: 'm2' }, dialogue: null }, revision, 'panel')).rejects.toThrow(SettingsConflict)
  })
})

describe('jev settings block save (#46 D2/D3)', () => {
  it('saves a valid jev override and records jevConfig in the audit history without any secret', async () => {
    h = await startRuntime()
    const { settings, store } = h.runtime
    const value = { enabled: true, provider: 'openai-chat' as const, mode: 'bypass' as const, endpoint: 'https://example.invalid',
      model: 'small-chat-model', apiKeyEnv: 'OPENAI_JEV_KEY', deadlineMs: 1500, bypassMinConfidence: 0.85 }
    const saved = await settings.save('jev', value, store.blockRevision('jev'), 'panel')
    expect(saved).toMatchObject({ saved: true, policy_changed: false })
    expect(store.settings().jev).toEqual(value)
    expect(settings.block('jev').value).toEqual(value)
    expect(settings.view().jev.value).toEqual(value)
    const history = policyHistory(store, h.runtime.sources, policyVersion(store.settings()))
    expect(history.items[0]!.changes).toEqual(expect.arrayContaining([{ code: 'jevConfig' }]))
    expect(JSON.stringify(store.settingsHistory(1)[0])).not.toMatch(/apiKey"\s*:/)
    expect(JSON.stringify(store.settingsHistory(1)[0])).not.toContain('Bearer')
  })

  it('rejects a malformed endpoint or apiKeyEnv and leaves the stored block unchanged', async () => {
    h = await startRuntime()
    const { settings, store } = h.runtime
    const valid = { enabled: true, provider: 'neohorse' as const, mode: 'shadow' as const, endpoint: 'https://example.invalid/v1/decision',
      model: NEOHORSE_JEV_MODEL, apiKeyEnv: 'TOKENRHYTHM_KEY', deadlineMs: 1500, bypassMinConfidence: 0.85 }
    await settings.save('jev', valid, store.blockRevision('jev'), 'panel')
    const revision = store.blockRevision('jev')
    for (const bad of [
      { ...valid, endpoint: 'http://example.invalid/v1/decision' },
      { ...valid, provider: 'openai-chat' as const, endpoint: 'https://example.invalid/v1/decision' },
      { ...valid, apiKeyEnv: 'bad name' },
    ]) {
      await expect(settings.save('jev', bad, revision, 'panel')).rejects.toThrow()
    }
    expect(store.settings().jev).toEqual(valid)
    expect(store.blockRevision('jev')).toBe(revision)
  })

  it('validates a partial override (provider inherited from deployment YAML) against either provider path', async () => {
    h = await startRuntime()
    const { settings, store } = h.runtime
    const value = { enabled: true, provider: null, mode: 'shadow' as const, endpoint: 'https://example.invalid/v1/decision',
      model: NEOHORSE_JEV_MODEL, apiKeyEnv: 'TOKENRHYTHM_KEY', deadlineMs: 1500, bypassMinConfidence: 0.85 }
    await expect(settings.save('jev', value, store.blockRevision('jev'), 'panel')).resolves.toMatchObject({ saved: true })
    expect(store.settings().jev.endpoint).toBe('https://example.invalid/v1/decision')
  })
})

describe('Jev transport helpers (#46 D2/D3)', () => {
  const config: JevDeploymentConfig = { enabled: true, provider: 'openai-chat', mode: 'bypass',
    endpoint: 'http://127.0.0.1:9', model: 'small-chat-model', apiKeyEnv: 'OPENAI_JEV_KEY' }

  it('fails closed when the api key env value is missing or its name is invalid', () => {
    expect(createConfiguredJevTransport(config, {})).toBeUndefined()
    expect(createConfiguredJevTransport({ ...config, apiKeyEnv: 'bad name' }, { 'bad name': 'x' })).toBeUndefined()
    expect(createConfiguredJevTransport(config, { OPENAI_JEV_KEY: 'test-only' })).toBeDefined()
  })

  it('rejects a non-loopback http endpoint through the runtime-config factory', () => {
    const env = { OPENAI_JEV_KEY: 'test-only' }
    expect(createJevTransportFromRuntimeConfig({ ...config, endpoint: 'http://example.invalid' }, env)).toBeUndefined()
    expect(createJevTransportFromRuntimeConfig({ ...config, endpoint: 'https://example.invalid' }, env)).toBeDefined()
  })

  it('hot-rebuilds a dynamic transport when the merged config changes and reads the env key per call', async () => {
    let current: JevDeploymentConfig = { ...config }
    const env: NodeJS.ProcessEnv = { OPENAI_JEV_KEY: 'test-only' }
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: '{"intent":"chat","confidence":0.9}' } }] }), { status: 200 }))
    const transport = createDynamicJevTransport(() => current, env)
    const request = { schema_version: 1 as const, request_id: 'r1', kind: 'route' as const, question_revision: 'jev-q-v1',
      safe_input: 'hello', input_sha256: '0'.repeat(64), deadline_at: new Date().toISOString(), policy_epoch: 1 }
    vi.stubGlobal('fetch', fetchImpl)
    try {
      // A missing key degrades to an unavailable transport (fail-closed) whose send rejects.
      delete env.OPENAI_JEV_KEY
      await expect(transport.send(request, new AbortController().signal)).rejects.toThrow('unavailable')
      env.OPENAI_JEV_KEY = 'test-only'
      const result = await transport.send(request, new AbortController().signal) as { signal: { intent: string } }
      expect(result.signal).toEqual({ kind: 'route', intent: 'chat', confidence: 0.9 })
      // Changing the configuration rebuilds the transport on the next call (new endpoint is used).
      current = { ...config, endpoint: 'https://example.invalid' }
      await transport.send(request, new AbortController().signal)
      expect(fetchImpl).toHaveBeenLastCalledWith('https://example.invalid/v1/chat/completions', expect.objectContaining({ method: 'POST' }))
    } finally { vi.unstubAllGlobals() }
  })
})
