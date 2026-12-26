/**
 * T06 (#43): cold-start onboarding routing, one-click align/unbind and the workspace-ledger HTTP contracts.
 *
 * The unbound instance is the critical surface: only the strictly closed D2 whitelist may pass — and even it still
 * requires `sameOrigin` + `admitOwner` — while every other `/myfish/*` or `/console/*` route stays 403. The bound
 * instance adds static-lock unbind refusal, pairing/manual binding, one-click alignment and `.trash`-only cleanup.
 * Redaction assertions cover the T04/T05 snapshots that the route builders must never echo back verbatim.
 */
import { expect, it, vi } from 'vitest'
import { registerHttp, type HttpHost } from '../src/app/http.ts'

type Handler = (req: unknown, res: unknown) => Promise<void>
type Headers = Record<string, string | undefined>
type Mode = 'owner' | 'none' | 'reject' | 'api'

const NOW = '2026-12-26T00:00:00.000Z'
const EXPIRES = '2026-12-26T00:05:00.000Z'

const RUNTIME_BINDING = {
  source: 'runtime_binding' as const,
  locked: false,
  managementOwnerId: '10001',
  ownerIds: ['10001'],
  channels: [{ channel: 'qq' as const, accountId: '10001', boundAt: NOW, via: 'pairing_code' as const }],
}
const STATIC_BINDING = {
  source: 'static_yaml' as const,
  locked: true,
  managementOwnerId: '10002',
  ownerIds: ['10002'],
  channels: [],
}
const UNBOUND_BINDING = { source: 'unbound' as const, locked: false, managementOwnerId: '', ownerIds: [], channels: [] }

function auditRows() {
  return [
    { layer: 'channel_whitelist', status: 'ok', autoFixable: false, detail: '桥运行时白名单已包含当前管理员' },
    { layer: 'host_acl', status: 'ok', autoFixable: false, detail: '宿主 ACL 与当前管理员一致' },
    { layer: 'source_allowed', status: 'missing', autoFixable: true, detail: 'policy.sources.qq.allowed 缺少当前管理员（可一键补齐）' },
    { layer: 'workspace_ready', status: 'missing', autoFixable: true, detail: '默认工作区未就绪（可一键补齐）' },
    { layer: 'ov_subject_binding', status: 'not_applicable', autoFixable: false, detail: '未启用 OpenViking 严格主体绑定' },
  ]
}

function bootstrapSnapshot(binding: unknown = RUNTIME_BINDING) {
  return {
    binding,
    fiveLayerAudit: auditRows(),
    pairing: { active: false },
    workspace: {
      projectsRoot: '/srv/myfish/projects',
      generalWorkspace: '/srv/myfish/projects/general',
      defaultTier: 'workspace-write',
      webResearchEnabled: true,
      searchBackendAvailable: true,
      channelConfigured: true,
    },
    // Deliberate tripwires: the bootstrap builder must allowlist, never echo the snapshot.
    routerAuthToken: 'bootstrap-router-secret',
    hostCapability: 'bootstrap-host-secret',
    router_token: 'token=embedded-secret',
  }
}

function workspaceRecord(overrides: Record<string, unknown> = {}) {
  return {
    slug: 'alpha',
    kind: 'managed',
    owner: '10001',
    audience: 'owner_private',
    groupId: null,
    title: 'Alpha 事项',
    goal: '验证冷启动',
    stage: '进行中',
    summary: '最近进展',
    nextStep: '下一步',
    status: 'active',
    recentTicketIds: ['t1'],
    updatedAt: NOW,
    ...overrides,
  }
}

function onboardingRuntime(overrides: Record<string, unknown> = {}) {
  return {
    myFish: () => undefined,
    qqControl: () => undefined,
    memoryControl: () => undefined,
    onboardingBootstrap: vi.fn(async () => bootstrapSnapshot()),
    startPairing: vi.fn(async () => ({
      ok: true,
      window: { schemaVersion: 1, code: 'ABCD2345', channel: 'qq', createdAt: NOW, expiresAt: EXPIRES, attempts: 0 },
      code: 'ABCD2345',
    })),
    cancelPairing: vi.fn(async () => true),
    bindOwnerManual: vi.fn(async (input: { accountId: string }) => ({
      ok: true,
      record: {
        schemaVersion: 1,
        managementOwnerId: input.accountId,
        channels: [{ channel: 'qq', accountId: input.accountId, boundAt: NOW, via: 'manual_web' }],
        updatedAt: NOW,
      },
    })),
    alignOnboardingLayers: vi.fn(async () => ({
      audit: auditRows(),
      applied: ['source_allowed', 'workspace_ready'],
      skipped: ['host_acl', 'ov_subject_binding'],
    })),
    unbindOwner: vi.fn(async () => ({ ok: true, binding: UNBOUND_BINDING })),
    listWorkspaces: vi.fn(async () => [
      workspaceRecord(),
      workspaceRecord({ slug: 'beta', title: 'Beta 事项', status: 'archived', updatedAt: '2026-12-25T00:00:00.000Z' }),
      workspaceRecord({ slug: 'gamma', title: 'Gamma 事项', status: 'trashed', trashPath: 'gamma-1766707200000',
        updatedAt: '2026-12-24T00:00:00.000Z' }),
    ]),
    archiveWorkspace: vi.fn(async (slug: string) => workspaceRecord({ slug, status: 'archived' })),
    restoreWorkspace: vi.fn(async (slug: string) => workspaceRecord({ slug, status: 'active' })),
    purgeTrashedWorkspace: vi.fn(async (entryId: string) => ({ ok: true, entryId })),
    ...overrides,
  }
}

function serve(runtime: Partial<Record<keyof HttpHost, unknown>>,
  options: { mode?: Mode; managementOwnerId?: () => string; capture?: Record<string, unknown>[] } = {}) {
  let handler: Handler = async () => {}
  const mode = options.mode ?? 'owner'
  const ctx = {
    webServer: { host: '127.0.0.1', port: 3082, register: (route: { handler: Handler }) => { handler = route.handler; return () => {} } },
    get: (name: string) => name === 'connection' && mode !== 'none' ? {
      admit({ headers }: { headers: Record<string, unknown> }) {
        options.capture?.push(headers)
        if (mode === 'reject') return { rejection: 401 as const }
        if (mode === 'api') return { peer: { id: 'api-peer', principal: { kind: 'api' } } }
        return { peer: { id: 'owner-peer', principal: { kind: 'owner' } } }
      },
    } : undefined,
  }
  registerHttp(ctx as never, {
    ready: Promise.resolve(),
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

const WHITELIST: { method: string; path: string; body?: unknown }[] = [
  { method: 'GET', path: 'console/overview' },
  { method: 'GET', path: 'console/onboarding/bootstrap' },
  { method: 'POST', path: 'console/onboarding/pairing/start' },
  { method: 'POST', path: 'console/onboarding/pairing/cancel' },
  { method: 'POST', path: 'console/onboarding/bind-manual', body: { accountId: '10001' } },
  { method: 'GET', path: 'console/qq' },
  { method: 'GET', path: 'console/qq/napcat/qr' },
  { method: 'POST', path: 'console/qq/napcat/relogin' },
]
const NON_WHITELIST: { method: string; path: string; body?: unknown }[] = [
  { method: 'GET', path: 'myfish/profile' },
  { method: 'GET', path: 'console/memory' },
  { method: 'PUT', path: 'console/qq/settings', body: { entries: [{ key: 'dedupEnabled', value: true }] } },
  { method: 'GET', path: 'console/workspaces' },
  { method: 'POST', path: 'console/onboarding/align' },
  { method: 'POST', path: 'console/onboarding/unbind' },
  { method: 'POST', path: 'console/workspaces/general/archive' },
  { method: 'DELETE', path: 'console/workspaces/trash/gamma-123', body: { confirm: true } },
  { method: 'GET', path: 'console/onboarding/unknown' },
]

it('allows only the closed onboarding whitelist before an owner is bound', async () => {
  const runtime = onboardingRuntime()
  const call = serve(runtime, { managementOwnerId: () => '' })
  for (const route of WHITELIST) {
    const response = await call(route.method, route.path, route.body)
    expect(response.status, `${route.method} ${route.path}`).toBe(200)
  }
  for (const route of NON_WHITELIST) {
    expect(await call(route.method, route.path, route.body), `${route.method} ${route.path}`)
      .toEqual({ status: 403, body: { error: 'Management owner binding is not configured' } })
  }
})

it('keeps sameOrigin and admitOwner mandatory even for the onboarding whitelist', async () => {
  const call = serve(onboardingRuntime())
  const representative: { method: string; path: string; body?: unknown }[] = [
    { method: 'GET', path: 'console/onboarding/bootstrap' },
    { method: 'POST', path: 'console/onboarding/pairing/start' },
    { method: 'POST', path: 'console/onboarding/bind-manual', body: { accountId: '10001' } },
  ]
  for (const route of representative) {
    expect(await call(route.method, route.path, route.body, { 'x-orchestrator-request': undefined }))
      .toEqual({ status: 403, body: { error: 'Same-origin management request required' } })
    expect(await serve(onboardingRuntime(), { mode: 'none' })(route.method, route.path, route.body))
      .toEqual({ status: 503, body: { error: 'Management authentication is unavailable' } })
    expect(await serve(onboardingRuntime(), { mode: 'reject' })(route.method, route.path, route.body))
      .toEqual({ status: 401, body: { error: 'Authenticated owner Peer required' } })
    expect(await serve(onboardingRuntime(), { mode: 'api' })(route.method, route.path, route.body))
      .toEqual({ status: 403, body: { error: 'Authenticated owner Peer required' } })
  }
})

it('refuses unbind under a static YAML lock and still allows one-click alignment', async () => {
  const runtime = onboardingRuntime({ onboardingBootstrap: vi.fn(async () => bootstrapSnapshot(STATIC_BINDING)) })
  const call = serve(runtime)
  expect(await call('POST', 'console/onboarding/unbind')).toEqual({ status: 403,
    body: { error: 'The management owner is statically locked by deployment configuration' } })
  expect(runtime.unbindOwner).not.toHaveBeenCalled()

  const aligned = await call('POST', 'console/onboarding/align')
  expect(aligned.status).toBe(200)
  expect(aligned.body).toMatchObject({
    ok: true,
    applied: ['source_allowed', 'workspace_ready'],
    skipped: ['host_acl', 'ov_subject_binding'],
  })
  expect((aligned.body as { audit: { layer: string; status: string }[] }).audit.map(row => row.layer))
    .toEqual(['channel_whitelist', 'host_acl', 'source_allowed', 'workspace_ready', 'ov_subject_binding'])
  expect(runtime.alignOnboardingLayers).toHaveBeenCalledTimes(1)

  const unbound = onboardingRuntime()
  const cleared = await serve(unbound)('POST', 'console/onboarding/unbind')
  expect(cleared).toMatchObject({ status: 200,
    body: { ok: true, binding: { source: 'unbound', locked: false, managementOwnerId: '' } } })
  expect(unbound.unbindOwner).toHaveBeenCalledTimes(1)
})

it('serves pairing start/cancel and manual bind contracts without echoing the pairing record raw', async () => {
  const runtime = onboardingRuntime()
  const call = serve(runtime)
  const started = await call('POST', 'console/onboarding/pairing/start')
  expect(started).toMatchObject({ status: 200, body: { ok: true, pairing: { active: true, code: 'ABCD2345', channel: 'qq' } } })
  expect(runtime.startPairing).toHaveBeenCalledWith('qq')

  expect(await call('POST', 'console/onboarding/pairing/cancel')).toEqual({ status: 200, body: { cancelled: true } })

  const bound = await call('POST', 'console/onboarding/bind-manual', { accountId: '10009' })
  expect(bound).toMatchObject({ status: 200,
    body: { ok: true, binding: { source: 'runtime_binding', managementOwnerId: '10009',
      channels: [{ channel: 'qq', accountId: '10009', via: 'manual_web' }] } } })
  expect(runtime.bindOwnerManual).toHaveBeenCalledWith({ channel: 'qq', accountId: '10009' })

  const refused = onboardingRuntime({ bindOwnerManual: vi.fn(async () => ({ ok: false, code: 'ALREADY_BOUND' })) })
  expect(await serve(refused)('POST', 'console/onboarding/bind-manual', { accountId: '10009' }))
    .toEqual({ status: 200, body: { ok: false, code: 'ALREADY_BOUND' } })
})

it('groups the workspace ledger and archives/restores without leaking absolute paths', async () => {
  const runtime = onboardingRuntime()
  const call = serve(runtime)
  const listed = await call('GET', 'console/workspaces')
  expect(listed.status).toBe(200)
  const view = listed.body as { active: { slug: string }[]; archived: { slug: string }[]; trash: { entryId: string }[] }
  expect(view.active.map(item => item.slug)).toEqual(['alpha'])
  expect(view.archived.map(item => item.slug)).toEqual(['beta'])
  expect(view.trash.map(item => item.entryId)).toEqual(['gamma-1766707200000'])

  const archived = await call('POST', 'console/workspaces/alpha/archive')
  expect(archived).toMatchObject({ status: 200, body: { ok: true, workspace: { slug: 'alpha', status: 'archived' } } })
  expect(runtime.archiveWorkspace).toHaveBeenCalledWith('alpha')
  const restored = await call('POST', 'console/workspaces/beta/restore')
  expect(restored).toMatchObject({ status: 200, body: { ok: true, workspace: { slug: 'beta', status: 'active' } } })
  expect(runtime.restoreWorkspace).toHaveBeenCalledWith('beta')

  expect(await call('POST', 'console/workspaces/general/archive')).toEqual({ status: 403,
    body: { error: 'The general workspace cannot be archived' } })
  expect(await call('POST', 'console/workspaces/Bad%20Slug/archive')).toEqual({ status: 400,
    body: { error: 'Invalid workspace slug' } })
})

it('purges only a confirmed .trash entry id and refuses traversal or a mismatched confirmation', async () => {
  const runtime = onboardingRuntime()
  const call = serve(runtime)
  expect(await call('DELETE', 'console/workspaces/trash/gamma-1766707200000', { confirm: true }))
    .toEqual({ status: 200, body: { ok: true, entryId: 'gamma-1766707200000' } })
  expect(runtime.purgeTrashedWorkspace).toHaveBeenCalledWith('gamma-1766707200000')
  expect(await call('DELETE', 'console/workspaces/trash/gamma-1766707200000', { confirm: 'gamma-1766707200000' }))
    .toMatchObject({ status: 200, body: { ok: true } })

  expect(await call('DELETE', 'console/workspaces/trash/gamma-1766707200000', {})).toMatchObject({ status: 400 })
  expect(await call('DELETE', 'console/workspaces/trash/gamma-1766707200000', { confirm: 'other-entry' }))
    .toEqual({ status: 400, body: { error: 'Confirmation does not match the trash entry' } })
  expect(await call('DELETE', 'console/workspaces/trash/..%2Fescape', { confirm: true }))
    .toEqual({ status: 400, body: { error: 'Invalid trash entry id' } })
  expect(runtime.purgeTrashedWorkspace).toHaveBeenCalledTimes(2)
})

it('carries the effective binding and five-layer audit on the overview and redacts every secret', async () => {
  const call = serve(onboardingRuntime())
  const bootstrap = await call('GET', 'console/onboarding/bootstrap')
  expect(bootstrap.status).toBe(200)
  expect(bootstrap.body).toMatchObject({
    binding: { source: 'runtime_binding', locked: false, managementOwnerId: '10001',
      channels: [{ channel: 'qq', accountId: '10001', via: 'pairing_code' }] },
    workspace: { defaultTier: 'workspace-write', webResearchEnabled: true },
  })
  const overview = await call('GET', 'console/overview')
  expect(overview.status).toBe(200)
  expect(overview.body).toMatchObject({
    binding: { source: 'runtime_binding', locked: false, managementOwnerId: '10001' },
  })
  expect((overview.body as { fiveLayerAudit: unknown[] }).fiveLayerAudit).toHaveLength(5)

  const text = JSON.stringify([bootstrap.body, overview.body])
  for (const secret of ['bootstrap-router-secret', 'bootstrap-host-secret', 'embedded-secret']) {
    expect(text).not.toContain(secret)
  }
  for (const key of ['"routerAuthToken"', '"hostCapability"', '"ownerIds"']) expect(text).not.toContain(key)

  // A stale host snapshot without the onboarding port still yields the closed unbound defaults.
  const legacy = await serve({ myFish: () => undefined })('GET', 'console/overview')
  expect(legacy.body).toMatchObject({ binding: { source: 'unbound', locked: false, managementOwnerId: '' } })
  expect((legacy.body as { fiveLayerAudit: unknown[] }).fiveLayerAudit).toEqual([])
})

it('fails closed with 503 when an onboarding or workspace host operation is missing', async () => {
  const call = serve({ myFish: () => undefined })
  expect(await call('GET', 'console/onboarding/bootstrap')).toEqual({ status: 503,
    body: { error: 'The onboarding host API is unavailable' } })
  expect(await call('POST', 'console/onboarding/pairing/start')).toEqual({ status: 503,
    body: { error: 'The onboarding host API is unavailable' } })
  expect(await call('POST', 'console/onboarding/align')).toEqual({ status: 503,
    body: { error: 'The onboarding host API is unavailable' } })
  expect(await call('GET', 'console/workspaces')).toEqual({ status: 503,
    body: { error: 'The workspace ledger host API is unavailable' } })
  expect(await call('POST', 'console/workspaces/alpha/archive')).toEqual({ status: 503,
    body: { error: 'The workspace ledger host API is unavailable' } })
  expect(await call('DELETE', 'console/workspaces/trash/gamma-123', { confirm: true })).toEqual({ status: 503,
    body: { error: 'The workspace ledger host API is unavailable' } })
})
