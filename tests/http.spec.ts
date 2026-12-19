import { expect, it, vi } from 'vitest'
import { z } from 'zod'
import { Engine, MemoryRepositories } from '../src/core/index.ts'
import type { Ticket } from '../src/core/index.ts'
import { registerHttp } from '../src/app/http.ts'
import { PromptConflict } from '../src/app/prompts.ts'
import { SettingsConflict } from '../src/app/settings.ts'
import type { HttpHost } from '../src/app/http.ts'
import { SettingsSchema } from '../src/policy.ts'
import { SetupError } from '../src/setup.ts'

type Handler = (req: unknown, res: unknown) => Promise<void>
type Headers = Record<string, string | undefined>
/** Mount management HTTP routes on a fake web server and return a request helper that includes default panel headers. */
/**
 * R5 §5: the fake host's authenticated-peer carrier. `x-test-peer` selects the admission outcome; the default is the
 * real local owner so the legacy route assertions keep their meaning. Identity never comes from a header in production —
 * this is only the fixture's stand-in for `ctx.connection.admit`.
 */
function connectionFor(mode: string | undefined) {
  if (mode === 'none') return undefined
  return {
    admit() {
      if (mode === 'reject') return { rejection: 401 as const }
      if (mode === 'api') return { peer: { id: 'api-peer', principal: { kind: 'api' } } }
      return { peer: { id: 'owner-peer', principal: { kind: 'owner' } } }
    },
  }
}
function serve(runtime: Partial<Record<keyof HttpHost, unknown>>, host = '127.0.0.1', peerMode: string | undefined = undefined) {
  let handler: Handler = async () => {}
  const ctx = { webServer: { host, port: 3082, register: (route: { handler: Handler }) => { handler = route.handler; return () => {} } },
    get: (name: string) => name === 'connection' ? connectionFor(peerMode) : undefined }
  registerHttp(ctx as never, { ready: Promise.resolve(), ...runtime } as unknown as HttpHost)
  return async (method: string, path: string, body?: unknown, headers: Headers = {}) => {
    let status = 0, text = ''
    const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
    const sent = Object.fromEntries(Object.entries({ host: '127.0.0.1:3082', 'x-orchestrator-request': '1', ...headers }).filter(([,
      value]) => value !== undefined))
    const req = { method, url: `/orchestrator/api/${path}`, headers: sent, async *[Symbol.asyncIterator]() { yield* chunks } }
    await handler(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
    return { status, body: JSON.parse(text) as Record<string, unknown> }
  }
}

it('answers each kind of failure with its own status', async () => {
  const saves: unknown[] = []
  const call = serve({
    store: { tickets: { get: () => undefined }, blockRevision: () => 0 },
    sources: { instances: () => [{ id: 'github' }] },
    settings: { save: async (...args: unknown[]) => {
      saves.push(args)
      if (args[1] === 'stale') throw new SettingsConflict('Settings changed. Reload before saving.')
      if (args[1] === 'invalid') z.object({ maxWorkers: z.number() }).parse({})
      if (args[1] === 'refused') throw new SetupError('agentCliUnset')
      if (args[1] === 'broken') throw new Error('disk full')
      return { saved: true, revision: 1, restarting: false }
    } },
  })
  expect(await call('PUT', 'settings/executor', { value: 'stale', revision: 0 })).toMatchObject({ status: 409 })
  expect(await call('PUT', 'settings/executor', { value: 'invalid', revision: 0 })).toMatchObject({ status: 400, body: { issues: [{ path: 'maxWorkers' }] } })
  expect(await call('PUT', 'settings/source:github', { value: 'refused', revision: 0 })).toMatchObject({ status: 400, body: { setup: { code: 'agentCliUnset', place: 'github' } } })
  expect(await call('PUT', 'settings/executor', { value: 'broken', revision: 0 })).toEqual({ status: 500, body: { error: 'disk full' } })
  // Block names are validated before calling settings.save: reject unknown blocks or non-existent Sources.
  expect(await call('PUT', 'settings/pause', { value: {}, revision: 0 })).toMatchObject({ status: 400 })
  expect(await call('PUT', 'settings/source:feishu', { value: {}, revision: 0 })).toEqual({ status: 404, body: { error: 'Source not found' } })
  expect(saves).toHaveLength(4)
  expect(await call('POST', 'tickets/t9/retry')).toEqual({ status: 404, body: { error: 'Ticket not found' } })
  expect(await call('GET', 'nothing/here')).toEqual({ status: 404, body: { error: 'Unknown operation' } })
  expect(await call('POST', 'executor/pause', 'not json')).toEqual({ status: 400, body: { error: 'The request body is not JSON' } })
})

it('decodes path parameters and parses each route\'s query', async () => {
  const seen: unknown[] = []
  const call = serve({
    store: { settings: () => SettingsSchema.parse({}),
      read: { decisions: (filter: unknown, offset: number, limit: number) => { seen.push({ filter, offset, limit }); return { items: [], more: false } } } },
    links: () => () => ({ url: '', label: { zh: '', en: '' } }),
    engine: { unsubscribe: (key: string) => { seen.push(key); return true } },
    sessions: { delivery: async () => 'injected' },
  })
  expect(await call('POST', `threads/${encodeURIComponent('feishu:oc_1:om/root')}/unsubscribe`)).toMatchObject({ status: 200, body: { context_delivery: 'injected' } })
  // Invalid offsets default to 0, and limits above the route maximum are clamped.
  expect(await call('GET', 'decisions?kind=accept%2Creopen&limit=500&offset=x&window=24h')).toEqual({ status: 200, body: { items: [], next_offset: null } })
  expect(seen).toEqual(['feishu:oc_1:om/root', { filter: { kinds: ['accept', 'reopen'], since: expect.any(String) }, offset: 0, limit: 200 }])
})

it('accepts loopback and trusted reverse-proxy same-origin requests, and refuses cross-site ones', async () => {
  const call = serve({ sessions: { delivery: async () => 'injected' }, engine: { unsubscribe: () => true } })
  const post = (headers: Headers) => call('POST', 'threads/github%3A1/unsubscribe', undefined, headers)
  // A loopback request without an Origin (the common GET shape) passes with the panel header.
  expect(await post({})).toMatchObject({ status: 200 })
  expect(await post({ host: 'localhost:3082', origin: 'http://localhost:3082' })).toMatchObject({ status: 200 })
  // HTTPS reverse proxies forward their own Host and Origin; default ports stay equivalent to the bare authority.
  expect(await post({ host: 'panel.example:8443', origin: 'https://panel.example:8443' })).toMatchObject({ status: 200 })
  expect(await post({ host: 'panel.example', origin: 'https://panel.example:443' })).toMatchObject({ status: 200 })
  expect(await post({ host: 'panel.example:443', origin: 'https://panel.example' })).toMatchObject({ status: 200 })
  // The panel header stays mandatory; a present Origin must be a valid same-origin http(s) URL.
  for (const headers of [{ 'x-orchestrator-request': undefined }, { origin: 'https://evil.example' },
    { host: 'panel.example:8443', origin: 'https://panel.example:9443' }, { host: undefined, origin: 'https://panel.example:8443' },
    { host: 'panel.example:8443', origin: 'not a URL' }, { host: 'panel.example:8443', origin: 'null' },
    { host: 'panel.example:8443', origin: 'https://panel.example:8443/path' },
    { host: 'panel.example:8443', origin: 'ftp://panel.example:8443' }]) {
    expect(await post(headers), JSON.stringify(headers)).toEqual({ status: 403,
      body: { error: 'Same-origin management request required' } })
  }
  // Management routes require a loopback Web server.
  expect(() => serve({}, '0.0.0.0')).toThrow('Orchestrator management requires a loopback Web server')
})

it('answers a prompt save that lost a race with 409, and a settings body over 128 KiB with 400', async () => {
  const saves: unknown[] = []
  const call = serve({
    machine: { promptMaxChars: { get: () => 100_000 } },
    store: { atomic: (work: () => unknown) => work(), blockRevision: () => 0 },
    prompts: { save: () => { throw new PromptConflict('Prompt version changed to 3; compare the latest version before saving') } },
    sessions: { notify: () => {}, delivery: async () => 'injected' },
    settings: { save: async (...args: unknown[]) => { saves.push(args); return { saved: true, revision: 1, restarting: false } } },
  })
  expect(await call('PUT', 'prompts', { config: {}, baseRevision: 2 }))
    .toEqual({ status: 409, body: { error: 'Prompt version changed to 3; compare the latest version before saving' } })
  const value = { prepare: 'x'.repeat(128 * 1024) }
  expect(await call('PUT', 'settings/executor', { value, revision: 0 })).toEqual({ status: 400,
    body: { error: `Request exceeds ${128 * 1024} bytes` } })
  expect(saves).toEqual([])
})

it('requires the authenticated owner Peer for every route, before record lookup', async () => {
  const runtime = { sessions: { delivery: async () => 'injected' }, engine: { unsubscribe: () => true } }
  const owner = serve(runtime)
  expect(await owner('POST', 'threads/github%3A1/unsubscribe')).toMatchObject({ status: 200 })
  // No connection service (fail closed), a rejected credential, and a non-owner API Peer are indistinguishable refusals.
  const none = serve(runtime, '127.0.0.1', 'none')
  expect(await none('POST', 'threads/github%3A1/unsubscribe')).toEqual({ status: 503, body: { error: 'Management authentication is unavailable' } })
  const rejected = serve(runtime, '127.0.0.1', 'reject')
  expect(await rejected('POST', 'threads/github%3A1/unsubscribe')).toEqual({ status: 401, body: { error: 'Authenticated owner Peer required' } })
  const api = serve(runtime, '127.0.0.1', 'api')
  expect(await api('POST', 'threads/github%3A1/unsubscribe')).toEqual({ status: 403, body: { error: 'Authenticated owner Peer required' } })
  // An unknown record behind a valid owner still reports 404 (the fixture store has no tickets).
  expect(await serve({ store: { tickets: { get: () => undefined } } }, '127.0.0.1')('POST', 'tickets/t9/retry'))
    .toMatchObject({ status: 404 })
})

it('closes the MyFish family when no management owner is bound, even for the owner Peer', async () => {
  const call = serve({ managementOwnerId: () => '', myFish: () => undefined })
  expect(await call('GET', 'myfish/status')).toEqual({ status: 403, body: { error: 'Management owner binding is not configured' } })
  const bound = serve({ managementOwnerId: () => '10001', myFish: () => undefined })
  expect(await bound('GET', 'myfish/status')).toEqual({ status: 503, body: { error: 'The MyFish core is unavailable' } })
})

it('stops a timed-out ticket through the owner API without deleting ledger history and is idempotent', async () => {
  const at = '2026-12-19T12:00:00.000Z'
  const ticket: Ticket = {
    id: 'timed-out-local', title: 'Timed-out task', decisionId: 'decision-1',
    mandate: { strength: 'explicit', policyVersion: 'v1', basis: { via: 'listed' }, actor: { source: 'test', id: 'owner' }, scope: 'local' },
    channels: [], assignments: [{ id: 'assignment-1', state: 'running', createdAt: at, startedAt: at,
      report: { state: 'blocked', summary: 'Worker stopped responding', at } }],
    inputs: [{ id: 'input-1', kind: 'text', text: 'Original task input', at }], undelivered: [], createdAt: at, updatedAt: at,
    origin: { triggerId: 'trigger-1', triggerIds: ['trigger-1'] }, ledgerRevision: 4,
  }
  const repo = new MemoryRepositories()
  repo.tickets.save(ticket)
  const stopAssignment = vi.fn()
  const engine = new Engine({ repo, policy: () => ({} as never), scope: {} as never, assessor: {} as never,
    executor: { start: () => {}, deliver: () => {}, stop: stopAssignment },
    outbox: { send: () => {}, status: () => undefined, withdraw: () => {} }, now: () => at })
  const call = serve({ store: { tickets: { get: (id: string) => repo.tickets.get(id) } }, engine })

  expect(await call('POST', `tickets/${ticket.id}/stop`)).toEqual({ status: 200, body: { stopped: true } })
  const ended = repo.tickets.get(ticket.id)!
  expect(ended).toMatchObject({ ended: { at, by: 'human', outcome: 'stopped' }, ledgerRevision: 5 })
  expect(ended.assignments).toHaveLength(1)
  expect(ended.assignments[0]).toMatchObject({ id: 'assignment-1', state: 'ended', endedAt: at,
    report: ticket.assignments[0]!.report })
  expect(ended.inputs).toEqual(ticket.inputs)
  expect(repo.tickets.list()).toHaveLength(1)
  expect(stopAssignment).toHaveBeenCalledTimes(1)

  expect(await call('POST', `tickets/${ticket.id}/stop`)).toEqual({ status: 200, body: { stopped: true } })
  expect(repo.tickets.get(ticket.id)).toEqual(ended)
  expect(stopAssignment).toHaveBeenCalledTimes(1)
  expect(await call('POST', 'tickets/missing/stop')).toEqual({ status: 404, body: { error: 'Ticket not found' } })
  expect(repo.tickets.get(ticket.id)).toEqual(ended)
  expect(stopAssignment).toHaveBeenCalledTimes(1)
})
