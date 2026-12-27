// @vitest-environment jsdom
/**
 * T06 (#46 / #48): control-plane API and unified UI for the Models settings group (read-only DSH global default +
 * Brain/Dialogue/Worker/Eval/Jev cards) and the QQ private-file upload capability card (probe / enable / disable).
 *
 * The API half exercises the real `registerHttp` routes with a fake owner Peer: same-origin + `admitOwner` +
 * management-owner binding, redacted responses (never a key, env value, endpoint or host absolute path), and the
 * `GET settings` live status. The UI half renders the real settings and QQ pages against a minimal `fetch` stub.
 */
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { registerHttp, type HttpHost } from '../src/app/http.ts'
import { App } from '../src/client/app.tsx'
import { SETTINGS_GROUPS } from '../src/client/route.ts'
import { en, zh, type DshSuperagentKey } from '../src/client/locales.ts'
import { DshDefaultCard, JevStatusCard, effectiveModelText, jevDraft, jevValueFromDraft, roleDraft } from '../src/client/models.tsx'
import { QqFileCapabilityCard, formatBytes, qqFileCapabilityView, qqFileProbeUsable } from '../src/client/qq.tsx'
import { PanelProvider } from '../src/client/provider.tsx'
import type { T } from '../src/client/text.ts'
import type { SettingsView } from '../src/client/api.ts'
import { SettingsSchema } from '../src/policy.ts'

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean }
globalThis.IS_REACT_ACT_ENVIRONMENT = true

afterEach(() => {
  document.body.replaceChildren()
  sessionStorage.clear()
  vi.unstubAllGlobals()
})

/* ── API contract helpers ──────────────────────────────────────────────────────────────────────────────────── */

type Handler = (req: unknown, res: unknown) => Promise<void>
type Headers = Record<string, string | undefined>
type Mode = 'owner' | 'none' | 'reject' | 'api'

function serve(runtime: Partial<Record<keyof HttpHost, unknown>>, options: { mode?: Mode; owner?: string } = {}) {
  let handler: Handler = async () => {}
  const mode = options.mode ?? 'owner'
  const ctx = {
    webServer: { host: '127.0.0.1', port: 3082, register: (route: { handler: Handler }) => { handler = route.handler; return () => {} } },
    get: (name: string) => name === 'connection' && mode !== 'none' ? {
      admit() {
        if (mode === 'reject') return { rejection: 401 as const }
        if (mode === 'api') return { peer: { id: 'api-peer', principal: { kind: 'api' } } }
        return { peer: { id: 'owner-peer', principal: { kind: 'owner' } } }
      },
    } : undefined,
  }
  registerHttp(ctx as never, {
    ready: Promise.resolve(),
    managementOwnerId: options.owner === undefined ? (() => '10001') : () => options.owner!,
    managementEpoch: () => 7,
    ...runtime,
  } as unknown as HttpHost)
  return async (method: string, path: string, body?: unknown, headers: Headers = {}) => {
    let status = 0, text = ''
    const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
    const sent = Object.fromEntries(Object.entries({ host: '127.0.0.1:3082', 'x-orchestrator-request': '1', ...headers })
      .filter(([, value]) => value !== undefined))
    const req = { method, url: `/orchestrator/api/${path}`, headers: sent, async *[Symbol.asyncIterator]() { yield* chunks } }
    await handler(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
    return { status, body: JSON.parse(text) as Record<string, unknown> }
  }
}

const LIVE_STATUS = {
  models: {
    brain: { source: 'sqlite' as const, provider: 'brain-provider', model: 'brain-model' },
    dialogue: { source: 'yaml' as const, provider: 'dialogue-provider', model: 'dialogue-model' },
    worker: { source: 'dsh-default' as const, provider: 'host', model: 'default' },
    eval: { source: 'sqlite' as const, provider: 'eval-provider', model: 'eval-model', reasoningEffort: 'high' },
    dshDefault: { provider: 'host', model: 'default' },
  },
  jev: { configured: true, mode: 'shadow', provider: 'neohorse', apiKeyEnv: 'JEV_API_KEY', envConfigured: true },
  qqFile: { enabled: false, verifiedModes: [] as string[] },
}

function rpcRuntime() {
  const saves: unknown[] = []
  const store = {
    settings: () => SettingsSchema.parse({}),
    blockRevision: () => 3,
    tickets: { get: () => undefined, open: () => [] },
  }
  const probeQqFileCapability = vi.fn(async () => ({ ok: true, enabled: true, connected: true, routerOnly: true,
    modes: ['inline_base64', 'local_path'], maxInlineBytes: 5 * 1024 * 1024, maxFileBytes: 10 * 1024 * 1024,
    implementation: 'qq-bridge', secretKey: 'must-not-leak', endpoint: 'https://evil.example/hook', hostPath: '/root/secret' }))
  const setQqFileCapabilityEnabled = vi.fn(async (enabled: boolean) => ({ ok: true, enabled }))
  return {
    saves,
    probeQqFileCapability,
    setQqFileCapabilityEnabled,
    runtime: {
      store,
      settings: { save: async (...args: unknown[]) => { saves.push(args); return { revision: 4, restarting: false } } },
      sources: { instances: () => [], environments: () => [], declarations: () => [] },
      health: {},
      configured: () => false,
      machine: { stateDir: '/tmp/state' },
      settingsLiveStatus: () => LIVE_STATUS,
      probeQqFileCapability,
      setQqFileCapabilityEnabled,
    },
  }
}

const NEW_ROUTES = [
  { method: 'PUT', path: 'settings/models', body: { value: { brain: null, dialogue: null }, revision: 1 } },
  { method: 'PUT', path: 'settings/jev', body: { value: {}, revision: 1 } },
  { method: 'POST', path: 'console/qq/file-capability/probe' },
  { method: 'PUT', path: 'console/qq/file-capability', body: { enabled: true } },
]

it('registers the models settings group with bilingual labels', () => {
  expect(SETTINGS_GROUPS).toEqual(['source', 'models', 'eval', 'execution', 'prompts', 'deployment'])
  expect(zh['settingsGroup.models']).toBe('模型')
  expect(en['settingsGroup.models']).toBe('Models')
  for (const role of ['brain', 'dialogue', 'worker', 'eval', 'jev']) {
    expect(zh[`models.role.${role}` as DshSuperagentKey]).toBeTruthy()
    expect(en[`models.role.${role}` as DshSuperagentKey]).toBeTruthy()
  }
  for (const source of ['sqlite', 'yaml', 'dsh-default']) {
    expect(zh[`models.source.${source}` as DshSuperagentKey]).toBeTruthy()
    expect(en[`models.source.${source}` as DshSuperagentKey]).toBeTruthy()
  }
  expect(zh['change.brainModel' as DshSuperagentKey]).toBeTruthy()
  expect(zh['change.dialogueModel' as DshSuperagentKey]).toBeTruthy()
  expect(zh['change.jevConfig' as DshSuperagentKey]).toBeTruthy()
  expect(zh['outcome.failed' as DshSuperagentKey]).toBeTruthy()
  expect(en['outcome.failed' as DshSuperagentKey]).toBeTruthy()
  expect(zh['qq.fileCapability']).toContain('主人私聊')
  expect(en['qq.fileCapability']).toContain('owner private')
})

it('saves models/jev blocks through PUT settings/:block and returns redacted QQ file capability responses', async () => {
  const { saves, probeQqFileCapability, setQqFileCapabilityEnabled, runtime } = rpcRuntime()
  const call = serve(runtime)

  expect(await call('PUT', 'settings/models', { value: { brain: { provider: 'p', model: 'm' }, dialogue: null }, revision: 1 }))
    .toEqual({ status: 200, body: { revision: 4, restarting: false } })
  expect(await call('PUT', 'settings/jev', { value: { apiKeyEnv: 'JEV_API_KEY' }, revision: 1 }))
    .toEqual({ status: 200, body: { revision: 4, restarting: false } })
  expect(saves).toEqual([
    ['models', { brain: { provider: 'p', model: 'm' }, dialogue: null }, 1, 'panel'],
    ['jev', { apiKeyEnv: 'JEV_API_KEY' }, 1, 'panel'],
  ])

  const probe = await call('POST', 'console/qq/file-capability/probe')
  expect(probe.status).toBe(200)
  expect(probe.body).toEqual({ ok: true, enabled: true, connected: true, routerOnly: true, modes: ['inline_base64', 'local_path'],
    maxInlineBytes: 5 * 1024 * 1024, maxFileBytes: 10 * 1024 * 1024, implementation: 'qq-bridge' })
  expect(probeQqFileCapability).toHaveBeenCalledTimes(1)

  // Every response stays redacted: no secret value, endpoint or host absolute path.
  const serialized = JSON.stringify(probe.body)
  expect(serialized).not.toContain('must-not-leak')
  expect(serialized).not.toContain('evil.example')
  expect(serialized).not.toContain('/root/secret')

  const enable = await call('PUT', 'console/qq/file-capability', { enabled: true })
  expect(setQqFileCapabilityEnabled).toHaveBeenCalledWith(true)
  expect(enable.status).toBe(200)
  expect(enable.body).toEqual({ enabled: false, verifiedModes: [] })
  // Invalid toggle bodies fail closed with 400 and never reach the runtime.
  expect((await call('PUT', 'console/qq/file-capability', { enabled: 'yes' })).status).toBe(400)
  expect((await call('PUT', 'console/qq/file-capability', { enabled: true, force: true })).status).toBe(400)
  expect(setQqFileCapabilityEnabled).toHaveBeenCalledTimes(1)
})

it('returns a redacted warning when the QQ file capability toggle fails and never echoes the requested flag', async () => {
  const base = {
    store: { settings: () => SettingsSchema.parse({}), blockRevision: () => 3, tickets: { get: () => undefined, open: () => [] } },
    settings: { save: async () => ({ revision: 4, restarting: false }) },
    sources: { instances: () => [], environments: () => [], declarations: () => [] },
    health: {}, configured: () => false, machine: { stateDir: '/tmp/state' },
    settingsLiveStatus: () => LIVE_STATUS,
  }
  const failingCall = serve({ ...base, setQqFileCapabilityEnabled: vi.fn(async () => ({ ok: false, enabled: false, code: 'BRIDGE_OFFLINE' })) })
  const failed = await failingCall('PUT', 'console/qq/file-capability', { enabled: true })
  expect(failed.status).toBe(200)
  expect(failed.body).toEqual({ enabled: false, verifiedModes: [], warning: 'BRIDGE_OFFLINE' })

  // A failed enable with only a generic code still surfaces a warning; no error text, path or credential.
  const genericCall = serve({ ...base, setQqFileCapabilityEnabled: vi.fn(async () => ({ ok: false, enabled: false })) })
  const generic = await genericCall('PUT', 'console/qq/file-capability', { enabled: true })
  expect(generic.body).toEqual({ enabled: false, verifiedModes: [], warning: 'FILE_CAPABILITY_UNAVAILABLE' })

  // A disable that did not take effect is a failure too, not a silent success.
  const disableCall = serve({ ...base, setQqFileCapabilityEnabled: vi.fn(async () => ({ ok: true, enabled: true })) })
  const disableFailed = await disableCall('PUT', 'console/qq/file-capability', { enabled: false })
  expect(disableFailed.body).toEqual({ enabled: false, verifiedModes: [], warning: 'FILE_CAPABILITY_UNAVAILABLE' })

  // Without a live status the response never echoes `request.enabled` as state, even when the runtime reports success.
  const noLiveCall = serve({ ...base, settingsLiveStatus: undefined,
    setQqFileCapabilityEnabled: vi.fn(async () => ({ ok: true, enabled: true })) })
  const noLive = await noLiveCall('PUT', 'console/qq/file-capability', { enabled: true })
  expect(noLive.body).toEqual({ enabled: false, verifiedModes: [] })
})

it('gates the new routes on same-origin, admitOwner and the management owner binding', async () => {
  const { runtime, probeQqFileCapability, setQqFileCapabilityEnabled } = rpcRuntime()
  for (const route of NEW_ROUTES) {
    // Cross-site (missing panel marker / mismatched origin) is refused before identity.
    expect(await serve(runtime)('X', route.path), route.path).toMatchObject({ status: 404 })
    expect(await serve(runtime)(route.method, route.path, route.body, { 'x-orchestrator-request': undefined }))
      .toEqual({ status: 403, body: { error: 'Same-origin management request required' } })
    expect(await serve(runtime)(route.method, route.path, route.body, { host: 'panel.example:8443', origin: 'https://evil.example' }))
      .toEqual({ status: 403, body: { error: 'Same-origin management request required' } })
    // Connection absent / rejected / non-owner API Peer all fail closed.
    expect(await serve(runtime, { mode: 'none' })(route.method, route.path, route.body))
      .toEqual({ status: 503, body: { error: 'Management authentication is unavailable' } })
    expect(await serve(runtime, { mode: 'reject' })(route.method, route.path, route.body))
      .toEqual({ status: 401, body: { error: 'Authenticated owner Peer required' } })
    expect(await serve(runtime, { mode: 'api' })(route.method, route.path, route.body))
      .toEqual({ status: 403, body: { error: 'Authenticated owner Peer required' } })
    // A console-family route is never part of the pre-binding onboarding whitelist; legacy settings routes only
    // require the authenticated owner peer (no management-owner binding gate).
    if (route.path.startsWith('console/')) {
      expect(await serve(runtime, { owner: '' })(route.method, route.path, route.body))
        .toEqual({ status: 403, body: { error: 'Management owner binding is not configured' } })
    }
  }
  expect(probeQqFileCapability).not.toHaveBeenCalled()
  expect(setQqFileCapabilityEnabled).not.toHaveBeenCalled()
})

it('carries the redacted live status on GET settings and degrades cleanly when the host lacks the new ports', async () => {
  const { runtime } = rpcRuntime()
  const viewCall = serve(runtime)
  const response = await viewCall('GET', 'settings')
  expect(response.status).toBe(200)
  expect(response.body.effectiveModels).toEqual(LIVE_STATUS.models)
  expect(response.body.jevStatus).toEqual(LIVE_STATUS.jev)
  expect(response.body.qqFileCapability).toEqual(LIVE_STATUS.qqFile)
  expect(response.body.runtimeBlocks).toMatchObject({
    models: { value: { brain: null, dialogue: null }, revision: 3 },
    jev: { value: { enabled: null, provider: null, mode: null, endpoint: null, model: null, apiKeyEnv: null, deadlineMs: null,
      bypassMinConfidence: null }, revision: 3 },
  })
  // The legacy `blocks` fixture type stays policy/eval/executor only.
  expect(Object.keys(response.body.blocks as object)).toEqual(['policy', 'eval', 'executor'])

  // An older host without the live/runtime ports answers GET settings without the live fields and 503s the new routes.
  const legacy = await serve({ store: { settings: () => SettingsSchema.parse({}), blockRevision: () => 0,
    tickets: { get: () => undefined } }, sources: { instances: () => [], environments: () => [], declarations: () => [] }, health: {},
    configured: () => false, machine: { stateDir: '/tmp/state' } })('GET', 'settings')
  expect(legacy.status).toBe(200)
  expect(legacy.body.effectiveModels).toBeUndefined()
  expect(legacy.body.qqFileCapability).toBeUndefined()
  expect(await serve({})('POST', 'console/qq/file-capability/probe'))
    .toEqual({ status: 503, body: { error: 'The QQ file capability API is unavailable' } })
  expect(await serve({})('PUT', 'console/qq/file-capability', { enabled: true }))
    .toEqual({ status: 503, body: { error: 'The QQ file capability API is unavailable' } })
})

/* ── Pure UI helpers ───────────────────────────────────────────────────────────────────────────────────────── */

it('normalizes role and Jev drafts without ever producing blank role objects', () => {
  expect(roleDraft(null)).toBeNull()
  expect(roleDraft({ provider: ' p ', model: ' m ', reasoningEffort: ' high ' }))
    .toEqual({ provider: 'p', model: 'm', reasoningEffort: 'high' })
  expect(roleDraft({ provider: ' ', model: '', reasoningEffort: 'high' })).toBeNull()

  const saved = { enabled: true, provider: 'openai-chat' as const, mode: 'bypass' as const, endpoint: 'https://api.example/v1/chat',
    model: 'jev-model', apiKeyEnv: 'JEV_API_KEY', deadlineMs: 5000, bypassMinConfidence: 0.8 }
  const draft = jevDraft(saved)
  expect(draft).toMatchObject({ deadlineMs: '5000', bypassMinConfidence: '0.8' })
  expect(jevValueFromDraft(draft)).toEqual(saved)
  // Clearing every text field sends null so the YAML value is inherited again; blank numbers inherit too.
  expect(jevValueFromDraft({ ...draft, endpoint: '', model: ' ', apiKeyEnv: '', deadlineMs: '', bypassMinConfidence: '' }))
    .toEqual({ enabled: true, provider: 'openai-chat', mode: 'bypass', endpoint: null, model: null, apiKeyEnv: null,
      deadlineMs: null, bypassMinConfidence: null })
})

it('formats effective model and capability summaries without secrets or paths', () => {
  expect(effectiveModelText({ source: 'sqlite', provider: 'p', model: 'm' })).toBe('p / m')
  expect(effectiveModelText({ source: 'yaml', provider: 'p', model: 'm', reasoningEffort: 'high' })).toBe('p / m · high')
  expect(effectiveModelText(undefined)).toBe('')

  expect(formatBytes(5 * 1024 * 1024)).toBe('5 MiB')
  expect(formatBytes(10 * 1024 * 1024)).toBe('10 MiB')
  expect(formatBytes(2 * 1024 * 1024)).toBe('2 MiB')
  expect(formatBytes(1536)).toBe('2 KiB')
  expect(formatBytes(512)).toBe('512 B')
  expect(formatBytes(undefined)).toBe('')

  // Unknown transfer modes and credential-looking fields are dropped from the capability view.
  expect(qqFileCapabilityView({ enabled: true, verifiedModes: ['inline_base64', 'ftp', 'local_path'], maxInlineBytes: 100,
    maxFileBytes: 200, verifiedAt: '2026-12-27T00:00:00.000Z', secret: 'x' } as never))
    .toEqual({ enabled: true, verifiedModes: ['inline_base64', 'local_path'], maxInlineBytes: 100, maxFileBytes: 200,
      verifiedAt: '2026-12-27T00:00:00.000Z' })
  expect(qqFileCapabilityView(undefined)).toEqual({ enabled: false, verifiedModes: [] })
  expect(qqFileProbeUsable({ ok: true, enabled: true, connected: true, routerOnly: true, modes: ['inline_base64'] })).toBe(true)
  expect(qqFileProbeUsable({ ok: true, enabled: true, connected: true, routerOnly: true, modes: ['ftp'] })).toBe(false)
  expect(qqFileProbeUsable(undefined)).toBe(false)
})

/* ── UI rendering ──────────────────────────────────────────────────────────────────────────────────────────── */

const translator = (dictionary: Record<string, string>): T => ((key: string, params?: Record<string, unknown>) => {
  const template = dictionary[key] ?? key
  return params ? template.replace(/\{(\w+)\}/g, (match, name: string) => name in params ? String(params[name]) : match) : template
}) as T

function settingsFixture(): SettingsView {
  const executor = { maxWorkers: 3, defaultTier: 'read-only', directory: '', projectsRoot: '', localProjects: {},
    webResearchEnabled: false, networkDeniedProjects: [], customBundles: [], prepare: '', blockedCommands: [],
    taskBudget: { maxDispatches: 64, wallTimeMs: 1_800_000, maxTokens: 65_536 }, model: null }
  const evalConfig = { mode: 'observe', timeoutSeconds: 120, model: null }
  const policy = { rules: [], sources: {} }
  return {
    policyVersion: 'p1',
    blocks: { policy: { value: policy, revision: 1 }, eval: { value: evalConfig, revision: 1 },
      executor: { value: executor, revision: 1 } },
    runtimeBlocks: {
      dialogue: { value: { toolLoopEnabled: true }, revision: 1 },
      models: { value: { brain: { provider: 'brain-provider', model: 'brain-model' }, dialogue: null }, revision: 2 },
      jev: { value: { enabled: null, provider: null, mode: null, endpoint: null, model: null, apiKeyEnv: 'JEV_API_KEY',
        deadlineMs: null, bypassMinConfidence: null }, revision: 1 },
    },
    effectiveModels: LIVE_STATUS.models,
    jevStatus: LIVE_STATUS.jev,
    qqFileCapability: LIVE_STATUS.qqFile,
    sources: [],
    environment: { root: '/srv/work', variables: [] },
  } as unknown as SettingsView
}

function qqFixture() {
  return {
    installed: true, ok: true, version: 1, pluginVersion: '1.0.0',
    connection: { connected: true, botOnline: true, lastInboundAt: 1, lastInboundAgoSeconds: 5, uptimeSeconds: 99, topReason: null },
    account: { botQq: 10001, online: true },
    napcat: { available: true, running: true, port: 6099, qr: { fresh: false, ageSeconds: 3, url: '' } },
    access: { accessToken: 'qq-access-secret' }, switches: { dedupEnabled: true }, groups: [],
    patch: { exists: false, reason: '' },
  }
}

function jsonResponse(value: unknown, status = 200) {
  return Response.json(value, { status })
}

function installFetch(handler: (path: string, method: string, body: unknown) => Response) {
  const requests: { path: string; method: string; body: unknown }[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), 'http://127.0.0.1').pathname.replace('/orchestrator/api/', '')
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    requests.push({ path, method, body })
    return handler(path, method, body)
  }))
  return requests
}

async function settle() {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
}
function mountApp(t: T) {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  return { container, root, render: async () => {
    await act(async () => { root.render(createElement(App, { t, openSession: async () => {}, deploymentForm: undefined })) })
    await settle(); await settle()
  } }
}

it('renders the Models page with read-only DSH default, five cards, source badges, and non-secret Jev status', async () => {
  sessionStorage.setItem('dsh-superagent/route', JSON.stringify({ route: { page: 'settings', query: { group: 'models' } }, stack: [] }))
  const settings = settingsFixture()
  const requests = installFetch((path) => {
    if (path === 'settings') return jsonResponse(settings)
    if (path === 'state') return jsonResponse({ masterId: 'master', setup: undefined, load: { running: 0, queued: 0, maxWorkers: 1 },
      paused: false })
    if (path === 'overview') return jsonResponse({ problems: [], person: [], executor: { running: 0, queued: 0, maxWorkers: 1, idle: 0 },
      flow: { received: 0, filtered: 0, triggers: 0, judged: 0, accepted: 0, evaluating: 0, dropped: 0 }, policyVersion: 'p1' })
    if (path === 'console/overview') return jsonResponse({ components: [], onboarding: { status: 'completed', visible: false,
      completed: true, profileRevision: 'r1', missingFields: [] }, generatedAt: '2026-12-27T00:00:00.000Z' })
    if (path === 'policy/history') return jsonResponse({ current: 1, policyVersion: 'p1', items: [] })
    if (path === 'models') return jsonResponse({ default: { provider: 'host', model: 'default' }, groups: [
      { id: 'brain-provider', name: 'Brain Provider', models: [{ id: 'brain-model', name: 'Brain Model',
        reasoning: { efforts: [{ id: 'high', name: 'High' }] } }] },
    ] })
    return jsonResponse({ error: 'unexpected' }, 404)
  })
  const { container, root, render } = mountApp(translator(zh))
  await render()
  await vi.waitFor(() => expect(container.textContent).toContain(zh['models.role.brain']))

  const text = container.textContent ?? ''
  // The five role cards and the read-only DSH default card.
  for (const title of [zh['models.dshDefault'], zh['models.role.brain'], zh['models.role.dialogue'], zh['models.role.worker'],
    zh['models.role.eval'], zh['models.role.jev']]) {
    expect(text).toContain(title)
  }
  // Read-only DSH default value plus per-role effective source badges.
  expect(text).toContain('host / default')
  expect(text).toContain(zh['models.source.sqlite'])
  expect(text).toContain(zh['models.source.yaml'])
  expect(text).toContain(zh['models.source.dsh-default'])
  // Jev shows the variable NAME and configured state — never a secret value.
  expect(text).toContain('JEV_API_KEY')
  expect(text).toContain(zh['models.jevEnvConfigured'].replace('{name}', 'JEV_API_KEY'))
  // The Brain role card offers catalog-backed datalist suggestions for provider, model and reasoning effort.
  const brainSection = [...container.querySelectorAll<HTMLElement>('.dt-section')]
    .find(item => item.textContent?.includes(zh['models.role.brain']))!
  const lists = [...brainSection.querySelectorAll('datalist')]
  expect(lists.map(list => [...list.querySelectorAll('option')].map(option => option.value)))
    .toEqual([['brain-provider'], ['brain-model'], ['high']])
  expect([...brainSection.querySelectorAll<HTMLInputElement>('input')].map(input => input.getAttribute('list')))
    .toEqual(lists.map(list => list.id))
  // Inherited Jev enablement reflects the live configured state (the fixture inherits: enabled === null).
  const jevSwitch = container.querySelector<HTMLButtonElement>(`button[role="switch"][aria-label="${zh['models.jevEnabled']}"]`)!
  expect(jevSwitch.getAttribute('aria-checked')).toBe('true')
  // The settings tab shell lists the models group in the navigation.
  expect([...container.querySelectorAll<HTMLElement>('.dt-settings-link')].map(link => link.textContent))
    .toEqual(SETTINGS_GROUPS.map(group => zh[`settingsGroup.${group}` as DshSuperagentKey]))
  expect(requests.some(request => request.path === 'settings')).toBe(true)
  await act(async () => { root.unmount() })
})

it('renders the QQ file capability card with default-off state, probe, byte limits and toggle calls', async () => {
  sessionStorage.setItem('dsh-superagent/route', JSON.stringify({ route: { page: 'qq' }, stack: [] }))
  const calls: { path: string; method: string; body: unknown }[] = []
  let capability = { enabled: false, verifiedModes: [] as string[], maxInlineBytes: undefined as number | undefined,
    maxFileBytes: undefined as number | undefined, verifiedAt: undefined as string | undefined }
  const requests = installFetch((path, method, body) => {
    calls.push({ path, method, body })
    if (path === 'settings') return jsonResponse({ ...settingsFixture(), qqFileCapability: capability })
    if (path === 'console/qq') return jsonResponse(qqFixture())
    if (path === 'console/qq/napcat/qr') return jsonResponse({ installed: false })
    if (path === 'state') return jsonResponse({ masterId: 'master', setup: undefined, load: { running: 0, queued: 0, maxWorkers: 1 },
      paused: false })
    if (path === 'overview') return jsonResponse({ problems: [], person: [], executor: { running: 0, queued: 0, maxWorkers: 1, idle: 0 },
      flow: { received: 0, filtered: 0, triggers: 0, judged: 0, accepted: 0, evaluating: 0, dropped: 0 }, policyVersion: 'p1' })
    if (path === 'console/overview') return jsonResponse({ components: [], onboarding: { status: 'completed', visible: false,
      completed: true, profileRevision: 'r1', missingFields: [] }, generatedAt: '2026-12-27T00:00:00.000Z' })
    if (path === 'console/qq/file-capability/probe') {
      capability = { enabled: true, verifiedModes: ['inline_base64', 'local_path'], maxInlineBytes: 5 * 1024 * 1024,
        maxFileBytes: 10 * 1024 * 1024, verifiedAt: '2026-12-27T00:00:00.000Z' }
      return jsonResponse({ ok: true, enabled: true, connected: true, routerOnly: true, modes: ['inline_base64', 'local_path'],
        maxInlineBytes: 5 * 1024 * 1024, maxFileBytes: 10 * 1024 * 1024, implementation: 'qq-bridge' })
    }
    if (path === 'console/qq/file-capability') {
      return jsonResponse(qqFileCapabilityView(capability))
    }
    return jsonResponse({ error: 'unexpected' }, 404)
  })
  const { container, root, render } = mountApp(translator(zh))
  await render()
  await vi.waitFor(() => expect(container.textContent).toContain(zh['qq.fileCapability']))

  const section = [...container.querySelectorAll<HTMLElement>('.dt-section')]
    .find(item => item.textContent?.includes(zh['qq.fileCapability']))!
  expect(section).toBeTruthy()
  expect(section.textContent).toContain(zh['qq.fileDisabled'])
  expect(section.textContent).toContain(zh['qq.fileNoModes'])
  expect(section.textContent).not.toContain('qq-access-secret')

  // Probe: POSTs the probe route, shows the verified modes + byte limits and refreshes the status.
  const probeButton = [...section.querySelectorAll('button')].find(button => button.textContent === zh['qq.fileProbe'])!
  await act(async () => { probeButton.click() })
  await settle(); await settle()
  await vi.waitFor(() => expect(container.textContent).toContain(zh['qq.fileMode.inline_base64']))
  expect(calls.some(call => call.path === 'console/qq/file-capability/probe' && call.method === 'POST')).toBe(true)
  expect(container.textContent).toContain(zh['qq.fileMaxInline'].replace('{bytes}', '5 MiB'))
  expect(container.textContent).toContain(zh['qq.fileMaxFile'].replace('{bytes}', '10 MiB'))

  // The successful probe enabled the owner-private file capability, so the card now offers Disable; clicking it
  // PUTs `{ enabled: false }`.
  const toggleButton = [...container.querySelectorAll('button')].find(button => button.textContent === zh['qq.fileDisable'])!
  expect(toggleButton).toBeTruthy()
  await act(async () => { toggleButton.click() })
  await settle(); await settle()
  await vi.waitFor(() => expect(calls.some(call => call.path === 'console/qq/file-capability' && call.method === 'PUT')).toBe(true))
  expect(calls.find(call => call.path === 'console/qq/file-capability' && call.method === 'PUT')?.body).toEqual({ enabled: false })
  expect(requests.length).toBeGreaterThan(0)
  await act(async () => { root.unmount() })
})

it('shows the redacted failure code when the QQ file capability toggle is refused', async () => {
  const t = translator(zh)
  installFetch((path) => {
    if (path === 'state') return jsonResponse({ masterId: 'master', setup: undefined, load: { running: 0, queued: 0, maxWorkers: 1 },
      paused: false })
    if (path === 'console/qq/file-capability') return jsonResponse({ enabled: false, verifiedModes: [], warning: 'BRIDGE_OFFLINE' })
    return jsonResponse({ error: 'unexpected' }, 404)
  })
  const onChanged = vi.fn(async () => {})
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(createElement(PanelProvider, { t, children: createElement(QqFileCapabilityCard,
      { capability: { enabled: false, verifiedModes: [] }, onChanged }) }))
  })
  await settle(); await settle()
  const enable = [...container.querySelectorAll('button')].find(button => button.textContent === zh['qq.fileEnable'])!
  expect(enable).toBeTruthy()
  await act(async () => { enable.click() })
  await settle(); await settle()
  await vi.waitFor(() => expect(document.body.textContent)
    .toContain(zh['qq.fileProbeFailed'].replace('{code}', 'BRIDGE_OFFLINE')))
  expect(onChanged).toHaveBeenCalled()
  await act(async () => { root.unmount() })
})

it('exposes standalone cards that render the non-secret Jev status and the default-off QQ capability', async () => {
  const t = translator(zh)
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(createElement(PanelProvider, { t, children: [
      createElement(DshDefaultCard, { key: 'dsh', dshDefault: { provider: 'host', model: 'default', reasoningEffort: 'medium' } }),
      createElement(DshDefaultCard, { key: 'dsh-missing', dshDefault: undefined }),
      createElement(JevStatusCard, { key: 'jev', status: { configured: false, mode: 'off', provider: 'neohorse', apiKeyEnv: 'JEV_API_KEY', envConfigured: false,
        warning: '缺少环境变量 JEV_API_KEY：Jev 旁路已停用并回退 Brain' } }),
      createElement(QqFileCapabilityCard, { key: 'qq', capability: { enabled: false, verifiedModes: [] }, onChanged: async () => {} }),
    ] }))
  })
  await settle()
  const text = container.textContent ?? ''
  expect(text).toContain('host / default · medium')
  expect(text).toContain(zh['models.dshDefaultUnavailable'])
  expect(text).toContain(zh['models.jevEnvMissing'].replace('{name}', 'JEV_API_KEY'))
  expect(text).toContain(zh['models.jevWarning'].replace('{warning}', '缺少环境变量 JEV_API_KEY：Jev 旁路已停用并回退 Brain'))
  expect(text).toContain(zh['qq.fileDisabled'])
  await act(async () => { root.unmount() })
})
