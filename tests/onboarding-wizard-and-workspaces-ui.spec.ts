// @vitest-environment jsdom
/**
 * T08 (#45): cold-start three-step wizard, the overview five-layer alignment card, and the
 * workspace ledger view. jsdom + react-dom exercise the real components with a stubbed management API.
 */
import { act, createElement, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { zh, type DshSuperagentKey } from '../src/client/locales.ts'
import { OnboardingWizard, auditStatusTone, pairingRemainingSeconds, wizardStepAfterBinding } from '../src/client/onboarding-wizard.tsx'
import { OrchestrationPage } from '../src/client/orchestration.tsx'
import { OverviewPage } from '../src/client/overview.tsx'
import { PanelProvider } from '../src/client/provider.tsx'
import { ORCHESTRATION_TABS, parseRoute } from '../src/client/route.ts'
import type { T } from '../src/client/text.ts'
import { WorkspacesPage, workspaceMutable, workspacePurgeable } from '../src/client/workspaces.tsx'

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean }
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const t = ((key: string, params?: Record<string, unknown>) => {
  const template = zh[key as DshSuperagentKey] ?? key
  return params ? template.replace(/\{(\w+)\}/g, (match, name: string) => name in params ? String(params[name]) : match) : template
}) as T

const OWNER = '20001'
const NOW = '2026-12-27T00:00:00.000Z'
const AUDIT_OK = [
  { layer: 'channel_whitelist', status: 'ok', autoFixable: false, detail: '' },
  { layer: 'host_acl', status: 'ok', autoFixable: false, detail: '' },
  { layer: 'source_allowed', status: 'ok', autoFixable: false, detail: '' },
  { layer: 'workspace_ready', status: 'ok', autoFixable: false, detail: '' },
  { layer: 'ov_subject_binding', status: 'not_applicable', autoFixable: false, detail: '' },
] as const
const AUDIT_MISSING = AUDIT_OK.map(item => item.layer === 'channel_whitelist'
  ? { layer: 'channel_whitelist', status: 'missing', autoFixable: true, detail: 'allowUsers does not include the owner' } : item)

const BINDING_UNBOUND = { source: 'unbound', locked: false, managementOwnerId: '', channels: [] } as const
const BINDING_RUNTIME = {
  source: 'runtime_binding', locked: false, managementOwnerId: OWNER,
  channels: [{ channel: 'qq', accountId: OWNER, boundAt: NOW, via: 'manual_web' }],
} as const
const BINDING_STATIC = { source: 'static_yaml', locked: true, managementOwnerId: OWNER, channels: [] } as const

const WORKSPACE_READY = {
  projectsRoot: '/srv/myfish/projects', general: '/srv/myfish/projects/general',
  generalWorkspace: '/srv/myfish/projects/general', defaultTier: 'workspace-write',
  webResearchEnabled: true, searchBackendAvailable: true, channelConfigured: false,
}
const QQ_INSTALLED = {
  installed: true, ok: true, version: 1, pluginVersion: '1', connection: {
    connected: false, botOnline: false, lastInboundAt: null, lastInboundAgoSeconds: null, uptimeSeconds: 0, topReason: null,
  }, account: { botQq: 10001, online: false }, napcat: {
    available: true, running: true, port: 3001, qr: { fresh: false, ageSeconds: -1, url: '' },
  }, access: {}, switches: {}, groups: [], patch: { exists: false, reason: '' },
}
const PROFILE_PAGE = {
  profile: {
    status: 'in_progress', revision: 'rev1', updatedAt: NOW, updatedBy: 'web_panel', ovSync: { state: 'never' },
    fields: { aiName: '小鱼', ownerAddress: '主人', aiPersona: '', ownerBackground: '', ownerPreferences: '', notes: '' },
  },
  fields: [
    { key: 'aiName', value: '小鱼', maxLength: 16 },
    { key: 'ownerAddress', value: '主人', maxLength: 32 },
    { key: 'aiPersona', value: '', maxLength: 500 },
    { key: 'ownerBackground', value: '', maxLength: 500 },
    { key: 'ownerPreferences', value: '', maxLength: 500 },
    { key: 'notes', value: '', maxLength: 500 },
  ],
  requiredFields: ['aiName', 'ownerAddress'],
}
const STATE_VIEW = { masterId: 'master', setup: undefined, load: { running: 0, queued: 0, maxWorkers: 1 }, paused: false }
const OPERATIONAL_OVERVIEW = {
  problems: [], person: [], executor: { running: 0, queued: 0, maxWorkers: 1, idle: 0 },
  flow: { received: 0, filtered: 0, triggers: 0, judged: 0, accepted: 0, evaluating: 0, dropped: 0 }, policyVersion: 'p1',
}
const JSON_HEADERS = { 'content-type': 'application/json' }
const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: JSON_HEADERS })
const overview = (binding: object, audit: readonly object[], unbound = false) => ({
  components: [],
  onboarding: unbound
    ? { status: 'uninitialized', visible: true, completed: false, profileRevision: '', missingFields: ['aiName', 'ownerAddress'] }
    : { status: 'in_progress', visible: true, completed: false, profileRevision: 'rev1', missingFields: ['aiName'] },
  binding, fiveLayerAudit: audit, generatedAt: NOW,
})
const bootstrap = (binding: object, audit: readonly object[], pairing: object) => ({
  binding, fiveLayerAudit: audit, pairing, workspace: WORKSPACE_READY, generatedAt: NOW,
})

interface Recorded { method: string; path: string; body: unknown }
function installFetch(handler: (request: Recorded) => Response | undefined): Recorded[] {
  const requests: Recorded[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://127.0.0.1')
    const request: Recorded = {
      method: (init?.method ?? 'GET').toUpperCase(),
      path: decodeURIComponent(url.pathname).replace('/orchestrator/api/', ''),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    }
    requests.push(request)
    return handler(request) ?? json({ error: 'unavailable' })
  }))
  return requests
}

const roots: Root[] = []
async function mount(element: ReactElement) {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  roots.push(root)
  await act(async () => { root.render(element) })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  return { container, root }
}
function wrap(node: ReactElement) {
  return createElement(PanelProvider, { t, children: node })
}
function buttonWithText(scope: ParentNode, text: string): HTMLButtonElement | undefined {
  return [...scope.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent?.trim() === text)
}
function requireButton(scope: ParentNode, text: string): HTMLButtonElement {
  const button = buttonWithText(scope, text)
  if (button === undefined) throw new Error(`button not found: ${text}`)
  return button
}
async function click(button: HTMLElement) {
  await act(async () => { button.click() })
}
async function setInput(input: HTMLInputElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    setter?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => { root.unmount() })
  sessionStorage.clear()
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})

it('registers the workspaces orchestration sub-page and keeps legacy route migration intact', () => {
  expect(ORCHESTRATION_TABS).toEqual(['source', 'trigger', 'eval', 'execution', 'workspaces'])
  expect(parseRoute({ page: 'orchestration', query: { tab: 'workspaces' } }))
    .toEqual({ page: 'orchestration', query: { tab: 'workspaces' } })
  expect(parseRoute({ page: 'orchestration', id: 'w1', query: { tab: 'workspaces' } }))
    .toEqual({ page: 'orchestration', query: { tab: 'workspaces' } })
  expect(parseRoute({ page: 'execution', query: { filter: 'idle' } }))
    .toEqual({ page: 'orchestration', query: { tab: 'execution', filter: 'idle' } })
  expect(parseRoute({ page: 'myfish' })).toEqual({ page: 'profile' })
  expect(zh['tab.workspaces']).toBe('事项与工作区')
})

it('computes pairing countdowns, binding transitions, audit tones and workspace mutability', () => {
  const active = {
    active: true, code: 'ABCD2345', channel: 'qq', createdAt: NOW,
    expiresAt: new Date(60_000).toISOString(), attemptsRemaining: 4, remainingMs: 30_000,
  } as const
  expect(pairingRemainingSeconds(active, 0)).toBe(60)
  expect(pairingRemainingSeconds(active, 65_000)).toBe(0)
  expect(pairingRemainingSeconds({ ...active, expiresAt: '' }, 0)).toBe(30)
  expect(wizardStepAfterBinding('unbound', 'runtime_binding', 1)).toBe(2)
  expect(wizardStepAfterBinding('unbound', 'static_yaml', 1)).toBe(2)
  expect(wizardStepAfterBinding(undefined, 'runtime_binding', 1)).toBe(1)
  expect(wizardStepAfterBinding('runtime_binding', 'runtime_binding', 1)).toBe(1)
  expect(wizardStepAfterBinding('unbound', 'runtime_binding', 2)).toBe(2)
  expect((['ok', 'missing', 'conflict', 'not_applicable'] as const).map(auditStatusTone))
    .toEqual(['success', 'warning', 'danger', 'neutral'])
  expect(workspaceMutable({ kind: 'managed', slug: 'alpha' })).toBe(true)
  expect(workspaceMutable({ kind: 'managed', slug: 'general' })).toBe(false)
  expect(workspaceMutable({ kind: 'default_general', slug: 'general' })).toBe(false)
  expect(workspaceMutable({ kind: 'external', slug: 'legacy-app' })).toBe(false)
  expect(workspacePurgeable({ entryId: '.trash/x', slug: 'alpha', title: '', updatedAt: '' })).toBe(true)
  expect(workspacePurgeable({ entryId: '.trash/x', slug: 'general', title: '', updatedAt: '' })).toBe(false)
  expect(workspacePurgeable({ entryId: ' ', slug: 'alpha', title: '', updatedAt: '' })).toBe(false)
})

it('walks the unbound overview entry through the wizard to the shared profile editor and back', async () => {
  let bound = false
  let profileRequests = 0
  const requests = installFetch(request => {
    if (request.method === 'GET' && request.path === 'state') return json(STATE_VIEW)
    if (request.method === 'GET' && request.path === 'overview') return json(OPERATIONAL_OVERVIEW)
    if (request.method === 'GET' && request.path === 'console/overview') {
      return json(bound ? overview(BINDING_RUNTIME, AUDIT_OK) : overview(BINDING_UNBOUND, [], true))
    }
    if (request.method === 'GET' && request.path === 'console/onboarding/bootstrap') {
      return json(bootstrap(bound ? BINDING_RUNTIME : BINDING_UNBOUND, bound ? AUDIT_OK : [], { active: false }))
    }
    if (request.method === 'GET' && request.path === 'console/qq') return json(QQ_INSTALLED)
    if (request.method === 'GET' && request.path === 'console/qq/napcat/qr') {
      return json({ installed: true, ok: false, fresh: false, ageSeconds: -1, dataUrl: '', reason: 'No account' })
    }
    if (request.method === 'POST' && request.path === 'console/onboarding/bind-manual') {
      bound = true
      return json({ ok: true, binding: BINDING_RUNTIME })
    }
    if (request.method === 'GET' && request.path === 'myfish/profile') { profileRequests++; return json(PROFILE_PAGE) }
    return undefined
  })
  const view = await mount(wrap(createElement(OverviewPage)))
  await vi.waitFor(() => expect(view.container.textContent).toContain(zh['wizard.unboundTitle']))
  await click(requireButton(view.container, zh['wizard.open']))
  await vi.waitFor(() => expect(view.container.querySelector('[data-testid="onboarding-wizard"]')).not.toBeNull())
  const wizard = () => view.container.querySelector<HTMLElement>('[data-testid="onboarding-wizard"]')!
  expect(wizard().dataset.step).toBe('1')
  await vi.waitFor(() => expect(requests.some(item => item.path === 'console/qq')).toBe(true))
  await vi.waitFor(() => expect(requests.some(item => item.path === 'console/qq/napcat/qr')).toBe(true))
  const manual = wizard().querySelector<HTMLInputElement>(`input[aria-label="${zh['wizard.manualPlaceholder']}"]`)
  expect(manual).not.toBeNull()
  await setInput(manual!, OWNER)
  await click(requireButton(wizard(), zh['wizard.manualBind']))
  await vi.waitFor(() => expect(wizard().dataset.step).toBe('2'))
  expect(wizard().textContent).toContain('/srv/myfish/projects')
  expect(wizard().textContent).toContain('workspace-write')
  expect(wizard().textContent).toContain(zh['wizard.webResearchOn'])
  await click(requireButton(wizard(), zh['wizard.next']))
  await vi.waitFor(() => expect(wizard().dataset.step).toBe('3'))
  await vi.waitFor(() => expect(profileRequests).toBeGreaterThan(0))
  await vi.waitFor(() => expect(wizard().querySelector<HTMLInputElement>('#profile-field-aiName')?.value).toBe('小鱼'))
  expect(wizard().textContent).toContain(zh['profile.editor'])
  await click(requireButton(wizard(), zh['wizard.finish']))
  await vi.waitFor(() => expect(view.container.querySelector('[data-testid="onboarding-wizard"]')).toBeNull())
  expect(view.container.textContent).toContain(zh['overview.auditTitle'])
})

it('shows an 8-character pairing code with countdown and cancel before binding', async () => {
  let pairingActive = false
  const expiresAt = new Date(Date.now() + 60_000).toISOString()
  const active = {
    active: true, code: 'ABCD2345', channel: 'qq', createdAt: NOW, expiresAt,
    attemptsRemaining: 4, remainingMs: 60_000,
  } as const
  const requests = installFetch(request => {
    if (request.method === 'GET' && request.path === 'state') return json(STATE_VIEW)
    if (request.method === 'GET' && request.path === 'console/onboarding/bootstrap') {
      return json(bootstrap(BINDING_UNBOUND, [], pairingActive ? active : { active: false }))
    }
    if (request.method === 'GET' && request.path === 'console/qq') return json({ installed: false })
    if (request.method === 'POST' && request.path === 'console/onboarding/pairing/start') {
      pairingActive = true
      return json({ ok: true, pairing: active, code: active.code, expiresAt, attemptsRemaining: 4, remainingMs: 60_000 })
    }
    if (request.method === 'POST' && request.path === 'console/onboarding/pairing/cancel') {
      pairingActive = false
      return json({ cancelled: true })
    }
    return undefined
  })
  const view = await mount(wrap(createElement(OnboardingWizard)))
  await vi.waitFor(() => expect(buttonWithText(view.container, zh['wizard.startPairing'])).toBeDefined())
  await click(requireButton(view.container, zh['wizard.startPairing']))
  await vi.waitFor(() => expect(view.container.querySelector('[data-testid="pairing-code"]')).not.toBeNull())
  const code = view.container.querySelector<HTMLElement>('[data-testid="pairing-code"]')!
  expect(code.textContent).toContain('ABCD2345')
  expect(code.textContent).toMatch(/剩余时间 \d+ 秒/)
  expect(code.textContent).toContain('剩余尝试次数 4')
  expect(requests.some(item => item.method === 'POST' && item.path === 'console/onboarding/pairing/start')).toBe(true)
  await click(requireButton(code, zh['wizard.cancelPairing']))
  await vi.waitFor(() => expect(view.container.querySelector('[data-testid="pairing-code"]')).toBeNull())
  await vi.waitFor(() => expect(requests.some(item => item.path === 'console/onboarding/pairing/cancel')).toBe(true))
  expect(buttonWithText(view.container, zh['wizard.startPairing'])).toBeDefined()
})

it('shows five-layer rows, one-click align, and the static-lock read-only state on the overview', async () => {
  let aligned = false
  const requests = installFetch(request => {
    if (request.method === 'GET' && request.path === 'state') return json(STATE_VIEW)
    if (request.method === 'GET' && request.path === 'overview') return json(OPERATIONAL_OVERVIEW)
    if (request.method === 'GET' && request.path === 'console/overview') {
      return json(overview(BINDING_STATIC, aligned ? AUDIT_OK : AUDIT_MISSING))
    }
    if (request.method === 'POST' && request.path === 'console/onboarding/align') {
      aligned = true
      return json({ ok: true, audit: AUDIT_OK, applied: ['channel_whitelist'], skipped: [] })
    }
    return undefined
  })
  const view = await mount(wrap(createElement(OverviewPage)))
  await vi.waitFor(() => expect(view.container.textContent).toContain(zh['overview.auditTitle']))
  expect(view.container.querySelector('[data-layer="channel_whitelist"]')?.getAttribute('data-status')).toBe('missing')
  expect(view.container.textContent).toContain(zh['overview.auditLocked'])
  expect(buttonWithText(view.container, zh['overview.auditUnbind'])).toBeUndefined()
  await click(requireButton(view.container, zh['overview.auditAlign']))
  await vi.waitFor(() => expect(requests.some(item => item.method === 'POST' && item.path === 'console/onboarding/align')).toBe(true))
  await vi.waitFor(() => expect(view.container.querySelector('[data-layer="channel_whitelist"]')?.getAttribute('data-status')).toBe('ok'))
  expect(buttonWithText(view.container, zh['overview.auditAlign'])).toBeUndefined()
})

it('requires a second confirmation before unbinding a runtime owner and returns to the wizard', async () => {
  let bound = true
  const requests = installFetch(request => {
    if (request.method === 'GET' && request.path === 'state') return json(STATE_VIEW)
    if (request.method === 'GET' && request.path === 'overview') return json(OPERATIONAL_OVERVIEW)
    if (request.method === 'GET' && request.path === 'console/overview') {
      return json(bound ? overview(BINDING_RUNTIME, AUDIT_OK) : overview(BINDING_UNBOUND, [], true))
    }
    if (request.method === 'GET' && request.path === 'console/onboarding/bootstrap') {
      return json(bootstrap(bound ? BINDING_RUNTIME : BINDING_UNBOUND, bound ? AUDIT_OK : [], { active: false }))
    }
    if (request.method === 'GET' && request.path === 'console/qq') return json({ installed: false })
    if (request.method === 'POST' && request.path === 'console/onboarding/unbind') {
      bound = false
      return json({ ok: true, binding: BINDING_UNBOUND })
    }
    return undefined
  })
  const view = await mount(wrap(createElement(OverviewPage)))
  await vi.waitFor(() => expect(buttonWithText(view.container, zh['overview.auditUnbind'])).toBeDefined())
  await click(requireButton(view.container, zh['overview.auditUnbind']))
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')
  expect(dialog).not.toBeNull()
  expect(dialog!.textContent).toContain(zh['overview.auditUnbindConfirm'])
  expect(requests.some(item => item.path === 'console/onboarding/unbind')).toBe(false)
  await click(requireButton(dialog!, zh.confirm))
  await vi.waitFor(() => expect(requests.some(item => item.method === 'POST' && item.path === 'console/onboarding/unbind')).toBe(true))
  await vi.waitFor(() => expect(view.container.querySelector('[data-testid="onboarding-wizard"]')).not.toBeNull())
})

it('renders the workspaces sub-page with grouped cards, archive/restore and confirmed trash purge', async () => {
  const general = {
    slug: 'general', kind: 'default_general', title: '通用工作区', goal: '日常对话与通用任务', stage: '进行中',
    summary: '随时可聊', nextStep: '', status: 'active', recentTicketIds: [], updatedAt: NOW,
  }
  const alpha = {
    slug: 'alpha', kind: 'managed', title: '阿尔法项目', goal: '上线', stage: '开发',
    summary: '完成登录页', nextStep: '编写测试', status: 'active', recentTicketIds: ['T-1'], updatedAt: NOW,
  }
  const legacy = {
    slug: 'legacy-app', kind: 'external', title: '旧应用', goal: '维护', stage: '维护',
    summary: '', nextStep: '', status: 'active', recentTicketIds: [], updatedAt: NOW,
  }
  const beta = {
    slug: 'beta', kind: 'managed', title: '贝塔项目', goal: '调研', stage: '收尾',
    summary: '资料已归档', nextStep: '', status: 'archived', recentTicketIds: [], updatedAt: NOW,
  }
  const trashEntry = { entryId: '.trash/2026-01-01-beta', slug: 'beta', title: '贝塔项目', updatedAt: NOW }
  let archivedAlpha = false
  let restoredBeta = false
  let purged = false
  const workspaces = () => ({
    active: [general, ...(archivedAlpha ? [] : [alpha]), legacy, ...(restoredBeta ? [{ ...beta, status: 'active' }] : [])],
    archived: [...(archivedAlpha ? [{ ...alpha, status: 'archived' }] : []), ...(restoredBeta ? [] : [beta])],
    trash: purged ? [] : [trashEntry],
    generatedAt: NOW,
  })
  const requests = installFetch(request => {
    if (request.method === 'GET' && request.path === 'state') return json(STATE_VIEW)
    if (request.method === 'GET' && request.path === 'console/workspaces') return json(workspaces())
    if (request.method === 'POST' && request.path === 'console/workspaces/alpha/archive') {
      archivedAlpha = true
      return json({ ok: true, workspace: { ...alpha, status: 'archived' } })
    }
    if (request.method === 'POST' && request.path === 'console/workspaces/beta/restore') {
      restoredBeta = true
      return json({ ok: true, workspace: { ...beta, status: 'active' } })
    }
    if (request.method === 'DELETE' && request.path.startsWith('console/workspaces/trash/')) {
      purged = true
      return json({ ok: true, entryId: trashEntry.entryId })
    }
    return undefined
  })
  const view = await mount(wrap(createElement(OrchestrationPage, {
    route: { page: 'orchestration', query: { tab: 'workspaces' } },
  })))
  await vi.waitFor(() => expect(view.container.querySelector('[data-slug="alpha"]')).not.toBeNull())
  const tabs = [...view.container.querySelectorAll<HTMLElement>('[role="tab"]')].map(tab => tab.textContent)
  expect(tabs).toContain(zh['tab.workspaces'])
  const card = (slug: string) => view.container.querySelector<HTMLElement>(`[data-slug="${slug}"]`)!
  expect(card('alpha').textContent).toContain('阿尔法项目')
  expect(card('alpha').textContent).toContain(zh['workspaces.kind.managed'])
  expect(card('alpha').textContent).toContain('完成登录页')
  expect(card('alpha').textContent).toContain('编写测试')
  expect(card('alpha').textContent).toContain('T-1')
  expect(card('general').textContent).toContain(zh['workspaces.kind.default_general'])
  expect(card('legacy-app').textContent).toContain(zh['workspaces.kind.external'])
  expect(buttonWithText(card('general'), zh['workspaces.archive'])).toBeUndefined()
  expect(buttonWithText(card('general'), zh['workspaces.restore'])).toBeUndefined()
  expect(buttonWithText(card('legacy-app'), zh['workspaces.archive'])).toBeUndefined()
  expect(buttonWithText(card('general'), zh['workspaces.purge'])).toBeUndefined()
  expect(buttonWithText(card('beta'), zh['workspaces.restore'])).toBeDefined()

  await click(requireButton(card('alpha'), zh['workspaces.archive']))
  await vi.waitFor(() => expect(requests.some(item => item.method === 'POST' && item.path === 'console/workspaces/alpha/archive')).toBe(true))
  await vi.waitFor(() => expect(buttonWithText(card('alpha'), zh['workspaces.restore'])).toBeDefined())
  await click(requireButton(card('beta'), zh['workspaces.restore']))
  await vi.waitFor(() => expect(requests.some(item => item.method === 'POST' && item.path === 'console/workspaces/beta/restore')).toBe(true))

  const trash = view.container.querySelector<HTMLElement>(`[data-trash-entry="${trashEntry.entryId}"]`)!
  expect(trash).not.toBeNull()
  await click(requireButton(trash, zh['workspaces.purge']))
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')
  expect(dialog).not.toBeNull()
  expect(dialog!.textContent).toContain('贝塔项目')
  expect(requests.some(item => item.method === 'DELETE')).toBe(false)
  await click(requireButton(dialog!, zh.confirm))
  await vi.waitFor(() => {
    const removed = requests.find(item => item.method === 'DELETE')
    expect(removed?.path).toBe(`console/workspaces/trash/${trashEntry.entryId}`)
    expect(removed?.body).toEqual({ confirm: true })
  })
  await vi.waitFor(() => expect(view.container.textContent).toContain(zh['workspaces.trashEmpty']))
})

it('exposes the workspaces page directly with the shared helper components', async () => {
  installFetch(request => {
    if (request.method === 'GET' && request.path === 'state') return json(STATE_VIEW)
    if (request.method === 'GET' && request.path === 'console/workspaces') {
      return json({ active: [], archived: [], trash: [], generatedAt: NOW })
    }
    return undefined
  })
  const view = await mount(wrap(createElement(WorkspacesPage)))
  await vi.waitFor(() => expect(view.container.textContent).toContain(zh['workspaces.intro']))
  expect(view.container.textContent).toContain(zh['workspaces.empty'])
  expect(view.container.textContent).toContain(zh['workspaces.trashEmpty'])
})
