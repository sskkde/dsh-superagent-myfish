/**
 * T05 (#27): unified aggregation HTTP API. Covers every new route's owner gate (same-origin + admitOwner +
 * managementOwnerId), the optional-component `{ installed: false }` degradation, profile save / OV retry /
 * onboarding restart, credential redaction, HTTPS reverse-proxy and `dsh-*://` desktop origins, and the
 * per-request peer isolation that replaced the old shared `peerHolder`.
 */
import { expect, it, vi } from 'vitest'
import { normalizeDesktopAdmissionHeaders, registerHttp, sameOrigin, type HttpHost } from '../src/app/http.ts'
import type { OnboardingProfileRecord, ProfileWriteAuthContext, ProfileWriteInput, BaseProfileFields } from 'dsh-my-fish'

type Handler = (req: unknown, res: unknown) => Promise<void>
type Headers = Record<string, string | undefined>

const PROFILE: OnboardingProfileRecord = {
  revision: 'profile-r1',
  status: 'in_progress',
  fields: { aiName: '小鱼', ownerAddress: '主人', aiPersona: '温和简洁' },
  updatedAt: '2026-12-23T00:00:00.000Z',
  updatedBy: 'web_panel',
  ovSync: { state: 'never' },
}

/** A structurally complete MyFish owner port; each test overrides only the surface it exercises. */
function myfishPort(options: { save?: (input: BaseProfileFields | ProfileWriteInput, expectedRevision: string | undefined,
  auth: ProfileWriteAuthContext, extra?: { status?: OnboardingProfileRecord['status']; updatedBy?: string }) => Promise<unknown> } = {}) {
  let current = PROFILE
  const save = vi.fn(options.save ?? (async (input, expectedRevision, auth, extra) => {
    const fields = 'fields' in (input as ProfileWriteInput) ? (input as ProfileWriteInput).fields ?? {} : input as BaseProfileFields
    const next: OnboardingProfileRecord = { ...current, revision: 'profile-r2', status: extra?.status ?? current.status,
      fields: { ...current.fields, ...fields }, updatedAt: '2026-12-23T00:01:00.000Z' }
    current = next
    return { ok: true, revision: next.revision, record: next }
  }))
  const updateOvSync = vi.fn(async (sync: OnboardingProfileRecord['ovSync'], expectedRevision: string | undefined) => {
    const next: OnboardingProfileRecord = { ...current, revision: 'profile-r3', ovSync: sync }
    current = next
    return { ok: true, revision: next.revision, record: next }
  })
  const port = {
    storage: { mode: 'domain' },
    admin: {
      status: async () => ({ revision: 'r', identityRevision: 'r', storageMode: 'domain', timeZone: 'Asia/Shanghai',
        personaRevision: 'p', personaRuleCount: 0, diaryRevision: 'd', diaryEntries: 0, diaryRemoved: 0,
        diaryQuota: { day_key: '', appended: 0 }, samples: { pending: 0, approved: 0, revoked: 0 }, mood: 'disabled',
        generatedAt: '2026-12-23T00:00:00.000Z' }),
      profile: async () => current,
      persona: async () => ({ revision: 'p', rules: [] }),
      personaHistory: async () => [],
      diaryView: async () => ({ revision: 'd', entries: [], quota: { day_key: '', appended: 0 }, limits: { daily: 3, entry_code_points: 300, injection_tokens: 1200 } }),
      samplesView: async () => ({ summary: { pending: 0, approved: 0, revoked: 0 }, items: [] }),
      forgetProgress: async () => ({ persona_revoked_sources: 0, diary_removed_entries: 0, expression_revoked_samples: 0 }),
    },
    management: {
      execute: async (_command: unknown, auth: { sourceEventRef: string }) => ({ command_id: auth.sourceEventRef,
        source_event_ref: auth.sourceEventRef, verified_actor_ref: 'owner', operation: 'expression_review', object_id: 's1',
        before_revision: 'rev-0', after_revision: 'rev-1', policy_epoch: 7, disposition: 'accepted' }),
    },
    profileWrite: { save, setStatus: vi.fn(async (status: OnboardingProfileRecord['status'], expectedRevision: string | undefined) => {
      const next: OnboardingProfileRecord = { ...current, revision: 'profile-r5', status }
      current = next
      return { ok: true, revision: next.revision, record: next }
    }), updateOvSync },
  }
  return port
}

const QQ_SNAPSHOT = {
  ok: true, version: 1, pluginVersion: '1.2.3',
  connection: { connected: true, present: true, botOnline: true, lastInboundAt: 123, lastInboundAgoSeconds: 5, uptimeSeconds: 99, topReason: null },
  account: { botQq: 10001, online: true },
  napcat: { available: true, running: true, port: 6099, qr: { fresh: true, ageSeconds: 2, url: '/qqai/napcat/qr' } },
  access: { allowAllChats: true, accessToken: 'qq-access-secret', adminUsers: ['10001'] },
  switches: { memoryEnabled: true, routerAuthToken: 'qq-router-secret', dedupWindowSeconds: 30 },
  groups: [{ key: 'accessToken', value: 'qq-group-secret', label: 'Token', type: 'text' }, { key: 'dedupEnabled', value: true }],
  patch: { profile: 'x', exists: true, reason: '' },
}

const MEMORY_SNAPSHOT = {
  connected: true, drainHealth: 'ok', mode: 'myfish_standard', strictEnabled: false,
  endpoint: 'https://ov-user:ov-pass@ov.example:1933?api_key=mem-secret&model=test-model',
  activeSessions: { total: 2, ready: 1, pendingWrites: 1, disabled: 0 },
  pendingQueueCount: 3, heldCount: 1, lastCommitAt: '2026-12-23T00:00:00.000Z',
  effectiveConfig: {
    recallLimit: { value: 5, source: 'env', overridden: ['ov.conf'], conflict: false },
    apiKey: { value: 'mem-config-secret', source: 'cordis.patch.yml' },
  },
  overrideConflicts: [{ knob: 'recallLimit', winner: 'env', reason: 'higher priority' }],
}

function qqControl() {
  return {
    panelSnapshot: vi.fn(async (): Promise<unknown> => QQ_SNAPSHOT),
    applyPanelPatch: vi.fn(async (entries: readonly { key: string; value: unknown }[]) => ({ ok: true, changed: true, count: entries.length,
      keys: entries.map(entry => entry.key) })),
    napcatStatus: vi.fn(async () => ({ ok: true, running: true, port: 6099 })),
    napcatQr: vi.fn(async () => ({ ok: true, fresh: true, ageSeconds: 1, dataUrl: 'data:image/png;base64,AAAA', reason: '' })),
    napcatRelogin: vi.fn(async () => ({ ok: true, action: 'relogin', started: true, elevated: false, shimRan: true, pid: 321,
      logFile: 'napcat.log', command: 'napcat.exe' })),
  }
}
function memoryControl() {
  return {
    getControlSnapshot: vi.fn(async () => MEMORY_SNAPSHOT),
    checkHealthNow: vi.fn(async () => ({ ok: true, status: 200, checkedAt: '2026-12-23T00:00:00.000Z' })),
    triggerDrainNow: vi.fn(async () => ({ ok: true, health: 'ok', replayed: 2, failed: 0, skipped: 0, held: 0,
      pendingQueueCount: 0, heldCount: 0, drainedAt: '2026-12-23T00:00:01.000Z' })),
  }
}

type Mode = 'owner' | 'none' | 'reject' | 'api'
function serve(runtime: Partial<Record<keyof HttpHost, unknown>>,
  options: { mode?: Mode; ready?: Promise<void>; capture?: Record<string, unknown>[]; managementOwnerId?: () => string } = {}) {
  let handler: Handler = async () => {}
  const mode = options.mode ?? 'owner'
  const ctx = {
    webServer: { host: '127.0.0.1', port: 3082, register: (route: { handler: Handler }) => { handler = route.handler; return () => {} } },
    get: (name: string) => name === 'connection' && mode !== 'none' ? {
      admit({ headers }: { headers: Record<string, unknown> }) {
        options.capture?.push(headers)
        if (mode === 'reject') return { rejection: 401 as const }
        if (mode === 'api') return { peer: { id: 'api-peer', principal: { kind: 'api' } } }
        const selected = typeof headers['x-test-peer'] === 'string' ? headers['x-test-peer'] : 'owner-peer'
        return { peer: { id: selected, principal: { kind: 'owner' } } }
      },
    } : undefined,
  }
  registerHttp(ctx as never, {
    ready: options.ready ?? Promise.resolve(),
    managementOwnerId: options.managementOwnerId ?? (() => '10001'),
    managementEpoch: () => 7,
    store: { settings: () => ({ paused: false }), tickets: { open: () => [] } },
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

const ROUTES: { method: string; path: string; body?: unknown }[] = [
  { method: 'GET', path: 'console/overview' },
  { method: 'GET', path: 'myfish/profile' },
  { method: 'PUT', path: 'myfish/profile', body: { fields: { aiName: '小鱼' }, expectedRevision: 'profile-r1' } },
  { method: 'POST', path: 'myfish/profile/retry-ov-sync' },
  { method: 'POST', path: 'myfish/profile/restart-onboarding' },
  { method: 'GET', path: 'console/qq' },
  { method: 'PUT', path: 'console/qq/settings', body: { entries: [{ key: 'dedupEnabled', value: true }] } },
  { method: 'GET', path: 'console/qq/napcat/qr' },
  { method: 'POST', path: 'console/qq/napcat/relogin' },
  { method: 'GET', path: 'console/memory' },
  { method: 'POST', path: 'console/memory/health-check' },
  { method: 'POST', path: 'console/memory/drain' },
]

function fullRuntime() {
  return { myFish: () => myfishPort() as never, qqControl: () => qqControl(), memoryControl: () => memoryControl(),
    syncOwnerProfile: vi.fn(async () => ({ status: 'synced' as const })) }
}

it('serves all twelve aggregation routes for the bound owner', async () => {
  const call = serve(fullRuntime())
  for (const route of ROUTES) {
    const response = await call(route.method, route.path, route.body)
    expect(response.status, `${route.method} ${route.path}`).toBe(200)
  }
})

it('fails closed on every aggregation route without a live authenticated owner Peer', async () => {
  for (const route of ROUTES) {
    const none = await serve(fullRuntime(), { mode: 'none' })(route.method, route.path, route.body)
    expect(none, `none ${route.path}`).toEqual({ status: 503, body: { error: 'Management authentication is unavailable' } })
    const rejected = await serve(fullRuntime(), { mode: 'reject' })(route.method, route.path, route.body)
    expect(rejected, `reject ${route.path}`).toEqual({ status: 401, body: { error: 'Authenticated owner Peer required' } })
    const api = await serve(fullRuntime(), { mode: 'api' })(route.method, route.path, route.body)
    expect(api, `api ${route.path}`).toEqual({ status: 403, body: { error: 'Authenticated owner Peer required' } })
  }
})

it('closes every aggregation route when no management owner is bound', async () => {
  for (const route of ROUTES) {
    const response = await serve(fullRuntime(), { managementOwnerId: () => '' })(route.method, route.path, route.body)
    expect(response, route.path).toEqual({ status: 403, body: { error: 'Management owner binding is not configured' } })
  }
})

it('accepts HTTPS reverse proxies and dsh-* desktop origins, and refuses cross-site requests', async () => {
  // Pure fence behavior: Origin/Host authority equality normalizes default ports.
  expect(sameOrigin({ headers: { host: 'panel.example', origin: 'https://panel.example:443', 'x-orchestrator-request': '1' } })).toBe(true)
  expect(sameOrigin({ headers: { host: 'panel.example:8443', origin: 'https://panel.example:8443', 'x-orchestrator-request': '1' } })).toBe(true)
  expect(sameOrigin({ headers: { host: '127.0.0.1:3082', origin: 'dsh-app://app', 'sec-fetch-site': 'cross-site', 'x-orchestrator-request': '1' } })).toBe(true)
  expect(sameOrigin({ headers: { host: '127.0.0.1:3082', origin: 'https://evil.example', 'x-orchestrator-request': '1' } })).toBe(false)
  expect(sameOrigin({ headers: { host: '127.0.0.1:3082', 'sec-fetch-site': 'cross-site', 'x-orchestrator-request': '1' } })).toBe(false)
  expect(sameOrigin({ headers: { host: '127.0.0.1:3082', origin: 'https://evil.example', 'sec-fetch-site': 'same-origin', 'x-orchestrator-request': '1' } })).toBe(false)

  // Desktop transport headers are normalized only for the host's Origin fence.
  const normalized = normalizeDesktopAdmissionHeaders({ host: '127.0.0.1:3082', origin: 'dsh-app://app',
    'sec-fetch-site': 'cross-site', cookie: 'dsh-auth=owner' } as never)
  expect(normalized).toMatchObject({ host: '127.0.0.1:3082', origin: 'http://127.0.0.1:3082', cookie: 'dsh-auth=owner' })
  expect(normalized?.['sec-fetch-site']).toBeUndefined()

  // End-to-end: a dsh-* request reaches the handler with owner admission, and still fails with a non-owner Peer.
  const seen: Record<string, unknown>[] = []
  const ownerCall = serve(fullRuntime(), { capture: seen })
  expect(await ownerCall('GET', 'console/overview', undefined,
    { origin: 'dsh-app://app', 'sec-fetch-site': 'cross-site' })).toMatchObject({ status: 200 })
  expect(seen[0]).toMatchObject({ origin: 'http://127.0.0.1:3082' })
  expect(seen[0]?.['sec-fetch-site']).toBeUndefined()
  expect(await serve(fullRuntime(), { mode: 'api' })('GET', 'console/overview', undefined,
    { origin: 'dsh-app://app', 'sec-fetch-site': 'cross-site' })).toEqual({ status: 403,
    body: { error: 'Authenticated owner Peer required' } })
  // A real cross-site browser request never reaches admission.
  expect(await ownerCall('GET', 'console/overview', undefined, { origin: 'https://evil.example' }))
    .toEqual({ status: 403, body: { error: 'Same-origin management request required' } })
})

it('keeps the admitted peer id request-local under concurrent MyFish commands', async () => {
  let release = () => {}
  const ready = new Promise<void>(resolve => { release = resolve })
  const calls: { peer: string; command: string }[] = []
  const port = myfishPort()
  port.management.execute = vi.fn(async (_command: unknown, auth: { sourceEventRef: string }) => {
    const [, peer = '', ...command] = auth.sourceEventRef.split(':')
    calls.push({ peer, command: command.join(':') })
    return { command_id: auth.sourceEventRef, source_event_ref: auth.sourceEventRef, verified_actor_ref: 'owner',
      operation: 'expression_review', object_id: 's1', before_revision: 'rev-0', after_revision: 'rev-1',
      policy_epoch: 7, disposition: 'accepted' }
  }) as never
  const call = serve({ myFish: () => port as never }, { ready })
  const bodyA = { command_id: 'cmd-aaaa1111', quote_sha256: 'a'.repeat(64), review_revision: 'rev-0' }
  const bodyB = { command_id: 'cmd-bbbb2222', quote_sha256: 'b'.repeat(64), review_revision: 'rev-0' }
  const first = call('POST', 'myfish/samples/s1/approve', bodyA, { 'x-test-peer': 'peer-A' })
  const second = call('POST', 'myfish/samples/s1/approve', bodyB, { 'x-test-peer': 'peer-B' })
  release()
  const [a, b] = await Promise.all([first, second])
  expect(a.status).toBe(200)
  expect(b.status).toBe(200)
  expect(calls.map(item => item.peer).sort()).toEqual(['peer-A', 'peer-B'])
  expect(calls.map(item => item.command).sort()).toEqual(['cmd-aaaa1111', 'cmd-bbbb2222'])
})

it('degrades every optional component route to { installed: false }', async () => {
  const call = serve({ myFish: () => myfishPort() as never, qqControl: () => undefined, memoryControl: () => undefined })
  for (const route of [
    { method: 'GET', path: 'console/qq' },
    { method: 'PUT', path: 'console/qq/settings', body: { entries: [{ key: 'dedupEnabled', value: true }] } },
    { method: 'GET', path: 'console/qq/napcat/qr' },
    { method: 'POST', path: 'console/qq/napcat/relogin' },
    { method: 'GET', path: 'console/memory' },
    { method: 'POST', path: 'console/memory/health-check' },
    { method: 'POST', path: 'console/memory/drain' },
  ]) {
    const response = await call(route.method, route.path, route.body)
    expect(response, `${route.method} ${route.path}`).toEqual({ status: 200, body: { installed: false } })
  }
  const overview = await call('GET', 'console/overview')
  expect(overview).toMatchObject({ status: 200 })
  const components = (overview.body as { components: { id: string; state: string }[] }).components
  expect(components.find(component => component.id === 'qq-bridge')).toMatchObject({ state: 'not_installed' })
  expect(components.find(component => component.id === 'memory-ov')).toMatchObject({ state: 'not_installed' })
})

it('saves the profile with CAS, retries OV sync, and restarts onboarding through the optional port', async () => {
  const port = myfishPort()
  const sync = vi.fn(async () => ({ status: 'synced' as const }))
  const restart = vi.fn(async () => ({ ok: true, status: 'in_progress' as const,
    profile: { ...PROFILE, revision: 'profile-r9', status: 'in_progress' as const } }))
  const call = serve({ myFish: () => port as never, syncOwnerProfile: sync, restartOnboarding: restart })
  const saved = await call('PUT', 'myfish/profile', { fields: { aiName: '新名字' }, status: 'completed', expectedRevision: 'profile-r1' })
  expect(saved.status).toBe(200)
  expect(saved.body).toMatchObject({ ok: true, profile: { revision: 'profile-r3', status: 'completed', ovSync: { state: 'synced' } } })
  expect(port.profileWrite.save).toHaveBeenCalledWith({ aiName: '新名字' }, 'profile-r1',
    { actor: 'owner', audience: 'owner_private', updatedBy: 'web_panel' }, { updatedBy: 'web_panel', status: 'completed' })
  expect(sync).toHaveBeenCalledWith(expect.objectContaining({ aiName: '新名字' }))

  const retried = await call('POST', 'myfish/profile/retry-ov-sync')
  expect(retried.status).toBe(200)
  expect(retried.body).toMatchObject({ ok: true, profile: { ovSync: { state: 'synced' } } })

  const restarted = await call('POST', 'myfish/profile/restart-onboarding')
  expect(restarted.status).toBe(200)
  expect(restarted.body).toMatchObject({ ok: true, status: 'in_progress', profile: { revision: 'profile-r9' } })
  expect(restart).toHaveBeenCalledTimes(1)
})

it('reports CAS refusal without inventing a profile update', async () => {
  const port = myfishPort({ save: async () => ({ ok: false, code: 'STALE_REVISION' }) })
  const call = serve({ myFish: () => port as never })
  const response = await call('PUT', 'myfish/profile', { fields: { aiName: '旧' }, expectedRevision: 'profile-stale' })
  expect(response).toEqual({ status: 200, body: { ok: false, code: 'STALE_REVISION', profile: PROFILE } })
})

it('redacts credentials from every console response and refuses credential writes', async () => {
  const qq = qqControl()
  const memory = memoryControl()
  const call = serve({ myFish: () => myfishPort() as never, qqControl: () => qq, memoryControl: () => memory })
  const responses = [
    await call('GET', 'console/qq'),
    await call('GET', 'console/memory'),
    await call('GET', 'console/qq/napcat/qr'),
    await call('POST', 'console/qq/napcat/relogin'),
  ]
  for (const response of responses) {
    expect(response.status).toBe(200)
    const text = JSON.stringify(response.body)
    for (const secret of ['qq-access-secret', 'qq-router-secret', 'qq-group-secret', 'mem-secret', 'mem-config-secret',
      'ov-pass', 'napcat.log', 'napcat.exe']) expect(text).not.toContain(secret)
    for (const key of ['"apiKey"', '"accessToken"', '"routerAuthToken"', '"hostCapability"', '"napcatToken"', '"webuiToken"']) {
      expect(text).not.toContain(key)
    }
  }
  // The memory endpoint keeps its routable part but loses userinfo and credential query parameters.
  const memoryBody = responses[1]!.body as { endpoint: string }
  expect(memoryBody.endpoint).toContain('ov.example:1933')
  expect(memoryBody.endpoint).toContain('model=test-model')
  expect(memoryBody.endpoint).not.toContain('ov-user')
  // The panel snapshot's effectiveConfig keeps the source labels for non-secret knobs.
  expect((responses[1]!.body as { effectiveConfig: Record<string, unknown> }).effectiveConfig.recallLimit)
    .toMatchObject({ value: 5, source: 'env' })

  // Credential-keyed writes are refused before the QQ port sees them.
  expect(await call('PUT', 'console/qq/settings', { entries: [{ key: 'accessToken', value: 'nope' }] })).toEqual({ status: 403,
    body: { error: 'Credential settings cannot be changed from the console' } })
  expect(qq.applyPanelPatch).toHaveBeenCalledTimes(0)
  expect(await call('PUT', 'console/qq/settings', { entries: [{ key: 'dedupEnabled', value: false }] })).toMatchObject({ status: 200,
    body: { installed: true, ok: true, count: 1, keys: ['dedupEnabled'] } })
})

it('carries QQ bridge topReason counts and normalizes an absent inbound timestamp', async () => {
  const qq = qqControl()
  qq.panelSnapshot.mockResolvedValueOnce({
    ...QQ_SNAPSHOT,
    connection: { ...QQ_SNAPSHOT.connection, topReason: { reason: 'rate limited', count: 4 }, lastInboundAt: 0 },
  })
  const response = await serve({ qqControl: () => qq })('GET', 'console/qq')
  expect(response.status).toBe(200)
  expect(response.body).toMatchObject({
    connection: { lastInboundAt: null, topReason: { reason: 'rate limited', count: 4 } },
  })
  const legacy = qqControl()
  legacy.panelSnapshot.mockResolvedValueOnce({
    ...QQ_SNAPSHOT,
    connection: { ...QQ_SNAPSHOT.connection, topReason: 'legacy reason' },
  })
  expect((await serve({ qqControl: () => legacy })('GET', 'console/qq')).body).toMatchObject({
    connection: { topReason: { reason: 'legacy reason', count: 0 } },
  })
})
