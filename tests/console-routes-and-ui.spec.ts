// @vitest-environment jsdom
/**
 * T07 (#30): seven-tab console shell, legacy route migration, orchestration sub-page mapping, the sticker library
 * page (#88) and the pure UI helpers that encode health, field-limit and degraded-state behavior. No new test dependency is introduced:
 * jsdom + react-dom cover the shell, and the rest is plain data.
 */
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { App } from '../src/client/app.tsx'
import { en, zh, type DshSuperagentKey } from '../src/client/locales.ts'
import { memoryConfigRows, memoryInstalled } from '../src/client/memory.tsx'
import { fieldBudget, profileDraft } from '../src/client/myfish.tsx'
import { consoleHealthTone } from '../src/client/overview.tsx'
import { isCredentialKey, publicEntries, qqDraft, qqEntriesFromDraft, qqInstalled, qqPatchFromDraft, qqSyncDraft } from '../src/client/qq.tsx'
import { HOME, TABS, initialLocation, parseRoute } from '../src/client/route.ts'
import { parseStickerTagsInput, stickerCapacityPercent, stickerReasonText, stickerUploadRejection } from '../src/client/stickers.tsx'
import type { T } from '../src/client/text.ts'
import type { ConsoleMemoryInstalledView, ConsoleMemoryView } from '../src/client/api.ts'

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean }
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const translator = (dictionary: Record<string, string>): T => ((key: string, params?: Record<string, unknown>) => {
  const template = dictionary[key] ?? key
  return params ? template.replace(/\{(\w+)\}/g, (match, name: string) => name in params ? String(params[name]) : match) : template
}) as T

afterEach(() => {
  sessionStorage.clear()
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})

it('defines exactly the seven primary tabs with bilingual labels and the MyFish Console brand', () => {
  expect(TABS).toEqual(['overview', 'profile', 'qq', 'memory', 'stickers', 'orchestration', 'settings'])
  for (const tab of TABS) {
    expect(zh[`tab.${tab}` as DshSuperagentKey]).toBeTruthy()
    expect(en[`tab.${tab}` as DshSuperagentKey]).toBeTruthy()
  }
  expect(zh['tab.profile']).toBe('档案与人格')
  expect(zh['tab.stickers']).toBe('表情包')
  expect(en['tab.stickers']).toBe('Stickers')
  expect(zh.title).toBe('MyFish 控制台')
  expect(en.title).toBe('MyFish Console')
  expect(zh.panel).toBe('MyFish')
})

it('states memory override provenance from the winning source and names the standalone QQ console', () => {
  expect(zh['memory.overridden']).toBe('覆盖了')
  expect(en['memory.overridden']).toBe('Overrides')
  expect(zh['qq.controlHint']).toContain('qq-control')
  expect(en['qq.controlHint']).toContain('qq-control')
})

it('keeps every locale key bilingual with matching placeholders', () => {
  const keys = Object.keys(zh) as DshSuperagentKey[]
  expect(keys.filter(key => !zh[key] || !en[key])).toEqual([])
  const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort()
  expect(keys.filter(key => placeholders(zh[key]).join() !== placeholders(en[key]).join())).toEqual([])
})

it('migrates every legacy route to the seven-tab shape and drops unknown filters', () => {
  expect(parseRoute({ page: 'stickers' })).toEqual({ page: 'stickers' })
  expect(parseRoute({ page: 'myfish' })).toEqual({ page: 'profile' })
  expect(parseRoute({ page: 'source' })).toEqual({ page: 'orchestration', query: { tab: 'source' } })
  expect(parseRoute({ page: 'trigger', query: { filter: 'recent' } }))
    .toEqual({ page: 'orchestration', query: { tab: 'trigger', filter: 'recent' } })
  expect(parseRoute({ page: 'trigger', id: 'github:1', query: { trigger: 'e1', filter: 'recent' } }))
    .toEqual({ page: 'orchestration', id: 'github:1', query: { tab: 'trigger', trigger: 'e1' } })
  expect(parseRoute({ page: 'eval', query: { filter: 'stop', window: '24h' } }))
    .toEqual({ page: 'orchestration', query: { tab: 'eval', filter: 'stop', window: '24h' } })
  expect(parseRoute({ page: 'execution', id: 't1', query: { filter: 'idle' } }))
    .toEqual({ page: 'orchestration', id: 't1', query: { tab: 'execution' } })
  expect(parseRoute({ page: 'execution', query: { filter: 'idle' } }))
    .toEqual({ page: 'orchestration', query: { tab: 'execution', filter: 'idle' } })
  expect(parseRoute('overview')).toBeUndefined()
  expect(parseRoute(null)).toBeUndefined()
})

it('parses canonical orchestration sub-pages and detail routes without leaking filters across sub-pages', () => {
  expect(parseRoute({ page: 'orchestration', query: { tab: 'trigger', filter: 'recent', trigger: 'e1' } }))
    .toEqual({ page: 'orchestration', query: { tab: 'trigger', filter: 'recent' } })
  expect(parseRoute({ page: 'orchestration', id: 'github:1', query: { tab: 'trigger', trigger: 'e1' } }))
    .toEqual({ page: 'orchestration', id: 'github:1', query: { tab: 'trigger', trigger: 'e1' } })
  expect(parseRoute({ page: 'orchestration', id: 't1', query: { tab: 'execution', filter: 'idle' } }))
    .toEqual({ page: 'orchestration', id: 't1', query: { tab: 'execution' } })
  expect(parseRoute({ page: 'orchestration', query: { tab: 'nope' } }))
    .toEqual({ page: 'orchestration', query: { tab: 'source' } })
})

it('reopens a legacy sessionStorage location after migration and falls back to overview for unknown pages', () => {
  sessionStorage.setItem('dsh-superagent/route', JSON.stringify({
    route: { page: 'myfish' }, stack: [{ page: 'source' }, { page: 'policy' }],
  }))
  expect(initialLocation()).toEqual({
    route: { page: 'profile' },
    stack: [{ page: 'orchestration', query: { tab: 'source' } }],
  })
  sessionStorage.setItem('dsh-superagent/route', JSON.stringify({ route: { page: 'removed-tab' }, stack: [] }))
  expect(initialLocation()).toEqual({ route: HOME, stack: [] })
  sessionStorage.setItem('dsh-superagent/route', '{')
  expect(initialLocation()).toEqual({ route: HOME, stack: [] })
})

it('maps console health states to stable tag tones', () => {
  expect((['ok', 'degraded', 'down', 'not_installed', 'unknown'] as const).map(consoleHealthTone))
    .toEqual(['success', 'warning', 'danger', 'neutral', 'quiet'])
})

it('counts profile field budgets in code points and never returns a negative remainder', () => {
  expect(fieldBudget('小鱼', 32)).toEqual({ used: 2, max: 32, remaining: 30 })
  expect(fieldBudget('🐟🐟', 3)).toEqual({ used: 2, max: 3, remaining: 1 })
  expect(fieldBudget('abcdef', 4)).toEqual({ used: 6, max: 4, remaining: 0 })
})

it('builds an editable draft for all six onboarding profile fields', () => {
  const keys = ['aiName', 'ownerAddress', 'aiPersona', 'ownerBackground', 'ownerPreferences', 'notes']
  const page = { fields: keys.map(key => ({ key, value: key === 'aiName' ? '小鱼' : '', maxLength: 32 })) } as never
  expect(Object.keys(profileDraft(page))).toEqual(keys)
  expect(profileDraft(page).aiName).toBe('小鱼')
})

it('never exposes credential keys from QQ snapshots', () => {
  expect(isCredentialKey('accessToken')).toBe(true)
  expect(isCredentialKey('routerAuthToken')).toBe(true)
  expect(isCredentialKey('hostCapability')).toBe(true)
  expect(isCredentialKey('dedupEnabled')).toBe(false)
  expect(publicEntries({ accessToken: 'secret', dedupEnabled: true, hostCapability: 'cap', quietHours: '22:00-08:00' }))
    .toEqual([['dedupEnabled', true], ['quietHours', '22:00-08:00']])
})

it('diffs a 43-key QQ snapshot and restores list/time array element types', () => {
  const access = {
    allowAllChats: true, replyOnlyWhenMentioned: false, allowUsersPrivateOnly: false, acceptPrivate: true,
    allowUsers: [2000000001, 2000000002], allowGroups: [], adminUsers: [2000000001],
    quietHoursEnabled: true, quietWeekendExempt: false, quietHours: ['22:00-08:00'],
  }
  const switches = {
    memoryEnabled: true, sessionResumeEnabled: true, quoteReplyEnabled: false, dedupEnabled: true, dedupWindowSeconds: 300,
    longReplySplitOnPunctuation: false, chatTurnLimitEnabled: false, chatTurnsPerMinute: 5, rateLimitEnabled: true,
    rateLimitMaxReplies: 3, rateLimitWindowSeconds: 60, groupOpsEnabled: true, ttsEnabled: false, sttEnabled: false,
    voiceReadingEnabled: false, imageGenEnabled: false, ocrEnabled: false, fileTransferEnabled: true, verifyEnabled: true,
    filterEnabled: true, outboundRedactEnabled: true, outboundRedactBlock: false, floodEnabled: true, traceEnabled: false,
    recordInbound: true, historyArchiveEnabled: true, exportEnabled: false, dailyReportEnabled: false, broadcastEnabled: false,
    notifyEnabled: false, extensionToolsEnabled: true, taintDryRunEnabled: false, taintWindowMinutes: 10,
  }
  const groups = [{ rows: [
    { key: 'allowUsers', type: 'list', value: access.allowUsers },
    { key: 'allowGroups', type: 'list', value: access.allowGroups },
    { key: 'adminUsers', type: 'list', value: access.adminUsers },
    { key: 'quietHours', type: 'times', value: access.quietHours },
    { key: 'dedupWindowSeconds', type: 'number', value: switches.dedupWindowSeconds },
  ] }]
  const draft = { ...qqDraft(access), ...qqDraft(switches) }
  expect(Object.keys(draft)).toHaveLength(43)
  expect(qqEntriesFromDraft(access, switches, draft, groups)).toEqual([])
  draft.allowUsers = '2000000001, 2000000003'
  draft.quietHours = '22:00-08:00\n09:00-10:00'
  expect(qqEntriesFromDraft(access, switches, draft, groups)).toEqual([
    { key: 'allowUsers', value: [2000000001, 2000000003] },
    { key: 'quietHours', value: ['22:00-08:00', '09:00-10:00'] },
  ])
})

it('rejects invalid QQ list numbers and allows emptying a list', () => {
  const groups = [{ rows: [{ key: 'allowUsers', type: 'list' }] }]
  expect(qqPatchFromDraft({ allowUsers: [2000000001] }, {}, { allowUsers: '2000000001, 0, abc' }, groups))
    .toEqual({ entries: [], errors: [{ key: 'allowUsers', code: 'qq.invalidPositiveInteger' }] })
  expect(qqEntriesFromDraft({ allowUsers: [2000000001] }, {}, { allowUsers: '' }, groups))
    .toEqual([{ key: 'allowUsers', value: [] }])
})

it('keeps a dirty QQ draft when polling brings a new server snapshot', () => {
  expect(qqSyncDraft({ allowUsers: '9999' }, { allowUsers: '1001' }, true)).toEqual({ allowUsers: '9999' })
  expect(qqSyncDraft({ allowUsers: '1001' }, { allowUsers: '1001' }, false)).toEqual({ allowUsers: '1001' })
})

it('renders the not-installed state for QQ and memory responses', () => {
  const missingQq = { installed: false } as const
  const missingMemory: ConsoleMemoryView = { installed: false }
  expect(qqInstalled(missingQq)).toBe(false)
  expect(memoryInstalled(missingMemory)).toBe(false)
  expect(qqInstalled({ installed: true } as never)).toBe(true)
})

it('flattens the redacted memory config with provenance and drops credential-named knobs', () => {
  const view: ConsoleMemoryInstalledView = {
    installed: true, connected: true, drainHealth: 'ok', mode: 'upstream', strictEnabled: true, endpoint: 'http://127.0.0.1:1234',
    activeSessions: { total: 2, ready: 1, pendingWrites: 3, disabled: 0 }, pendingQueueCount: 4, heldCount: 1, lastCommitAt: null,
    effectiveConfig: {
      mode: { value: 'upstream', source: 'env' },
      retries: { value: 2, source: 'ovcli.conf', overridden: ['ov.conf'], conflict: true },
      apiKey: 'must-not-render',
    },
    configSources: [
      { knob: 'mode', source: 'env', overridden: [], conflict: false },
      { knob: 'retries', source: 'ovcli.conf', overridden: ['ov.conf'], conflict: true },
    ],
    overrideConflicts: [],
  }
  expect(memoryConfigRows(view)).toEqual([
    { knob: 'mode', value: 'upstream', source: 'env', overridden: [], conflict: false },
    { knob: 'retries', value: '2', source: 'ovcli.conf', overridden: ['ov.conf'], conflict: true },
  ])
})

it('pre-checks sticker uploads and parses tag drafts for the sticker library page', () => {
  expect(parseStickerTagsInput('摸鱼, 开心 #摸鱼  大笑，无语 震惊')).toEqual(['摸鱼', '开心', '大笑'])
  expect(parseStickerTagsInput('')).toEqual([])
  expect(stickerUploadRejection({ name: 'good.png', size: 1024, type: 'image/png' })).toBeNull()
  expect(stickerUploadRejection({ name: 'good.webp', size: 1024, type: '' })).toBeNull()
  expect(stickerUploadRejection({ name: 'notes.txt', size: 1024, type: 'text/plain' })).toBe('invalid_format')
  expect(stickerUploadRejection({ name: 'huge.png', size: 5 * 1024 * 1024 + 1, type: 'image/png' })).toBe('too_large')
  expect(stickerCapacityPercent(1, 4)).toBe(25)
  expect(stickerCapacityPercent(9, 0)).toBe(0)
  expect(stickerReasonText(translator(zh), 'too_large')).toBe(zh['stickerReject.too_large'])
  expect(stickerReasonText(translator(zh), 'some_new_code')).toBe('some_new_code')
})

it('renders the seven-tab shell around the unified overview route', async () => {
  const requests: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const path = new URL(String(input), 'http://127.0.0.1').pathname.replace('/orchestrator/api/', '')
    requests.push(path)
    if (path === 'state') return Response.json({ masterId: 'master', setup: undefined,
      load: { running: 0, queued: 0, maxWorkers: 1 }, paused: false })
    if (path === 'console/overview') return Response.json({ components: [], onboarding: { status: 'completed', visible: false,
      completed: true, profileRevision: 'r1', missingFields: [] }, generatedAt: '2026-12-23T00:00:00.000Z' })
    if (path === 'overview') return Response.json({ problems: [], person: [],
      executor: { running: 0, queued: 0, maxWorkers: 1, idle: 0 },
      flow: { received: 0, filtered: 0, triggers: 0, judged: 0, accepted: 0, evaluating: 0, dropped: 0 }, policyVersion: 'p1' })
    return Response.json({ error: 'unavailable' }, { status: 503 })
  }))
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  try {
    await act(async () => { root.render(createElement(App, { t: translator(zh), openSession: async () => {}, deploymentForm: undefined })) })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    await vi.waitFor(() => expect(requests).toContain('console/overview'))
    expect([...container.querySelectorAll<HTMLElement>('[role="tab"]')].map(tab => tab.textContent))
      .toEqual(TABS.map(tab => zh[`tab.${tab}` as DshSuperagentKey]))
    expect(container.querySelector('h1')?.textContent).toBe(zh.title)
    expect(requests).toContain('console/overview')
    expect(requests).toContain('overview')
  } finally {
    await act(async () => { root.unmount() })
    container.remove()
  }
})

it('parses the stickers route, renders the sticker library and loads previews from the controlled route', async () => {
  sessionStorage.setItem('dsh-superagent/route', JSON.stringify({ route: { page: 'stickers' }, stack: [] }))
  const requests: string[] = []
  const list = {
    installed: true,
    stickers: [{
      id: 'sticker-1', filename: '摸鱼.png', mime: 'image/png', bytes: 1024, sha256: 'a'.repeat(64), tags: ['摸鱼'],
      source: 'user_console', createdAt: '2026-12-30T00:00:00.000Z', lastSentAt: null,
    }],
    tags: [
      { tag: '摸鱼', count: 1, preset: true, fallback: false },
      { tag: '待整理', count: 0, preset: false, fallback: true },
    ],
    presetTags: ['摸鱼'],
    fallbackTag: '待整理',
    capacity: { count: 1, maxCount: 500, totalBytes: 1024, maxTotalBytes: 200 * 1024 * 1024, maxImageBytes: 5 * 1024 * 1024 },
    generatedAt: '2026-12-30T00:00:00.000Z',
  }
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const path = new URL(String(input), 'http://127.0.0.1').pathname.replace('/orchestrator/api/', '')
    requests.push(path)
    if (path === 'state') return Response.json({ masterId: 'master', setup: undefined,
      load: { running: 0, queued: 0, maxWorkers: 1 }, paused: false })
    if (path === 'console/stickers') return Response.json(list)
    if (path === 'console/stickers/sticker-1/preview') return Response.json({ id: 'sticker-1', mime: 'image/png', bytes: 1024,
      dataUrl: 'data:image/png;base64,AAAA' })
    return Response.json({ error: 'unavailable' }, { status: 503 })
  }))
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  try {
    await act(async () => { root.render(createElement(App, { t: translator(zh), openSession: async () => {}, deploymentForm: undefined })) })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    await vi.waitFor(() => expect(container.textContent).toContain(zh['stickers.capacity']))
    await vi.waitFor(() => expect(container.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,AAAA'))
    expect([...container.querySelectorAll<HTMLElement>('[role="tab"]')].map(tab => tab.textContent))
      .toEqual(TABS.map(tab => zh[`tab.${tab}` as DshSuperagentKey]))
    const text = container.textContent ?? ''
    expect(text).toContain(zh['stickers.upload'])
    expect(text).toContain(zh['stickers.all'])
    expect(text).toContain('待整理')
    expect(text).toContain('摸鱼.png')
    expect(requests).toContain('console/stickers')
    expect(requests).toContain('console/stickers/sticker-1/preview')
  } finally {
    await act(async () => { root.unmount() })
    container.remove()
  }
})
