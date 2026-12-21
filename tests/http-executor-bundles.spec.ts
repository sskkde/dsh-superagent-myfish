import { afterEach, describe, expect, it } from 'vitest'
import { registerHttp, type HttpHost } from '../src/app/http.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

type Handler = (req: unknown, res: unknown) => Promise<void>
function serveWithTools(names: string[]) {
  let handler: Handler = async () => {}
  const ctx = {
    webServer: { host: '127.0.0.1', port: 3082, register: (route: { handler: Handler }) => { handler = route.handler; return () => {} } },
    get: (name: string) => name === 'connection' ? { admit: () => ({ peer: { id: 'owner-peer', principal: { kind: 'owner' } } }) } : undefined,
    tools: { schemas: () => names.map(name => ({ name })) },
  }
  registerHttp(ctx as never, { ready: Promise.resolve(), managementOwnerId: () => '' } as unknown as HttpHost)
  return async (method: string, path: string, body?: unknown) => {
    let status = 0, text = ''
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
    const req = { method, url: `/orchestrator/api/${path}`, headers: { host: '127.0.0.1:3082', 'x-orchestrator-request': '1' },
      async *[Symbol.asyncIterator]() { yield* chunks } }
    await handler(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
    return { status, body: JSON.parse(text) as Record<string, unknown> }
  }
}

let host: Host | undefined
afterEach(async () => {
  await host?.stop()
  host = undefined
})

describe('executor capability bundle management', () => {
  it('returns only host-registered tools that are not permanently denied', async () => {
    const call = serveWithTools(['read', 'ask_user', 'present', 'schedule_create', 'dev_plugin_status', 'write'])
    const response = await call('GET', 'executor/tools')
    expect(response.status).toBe(200)
    expect(response.body).toEqual({ tools: [{ name: 'read' }, { name: 'write' }] })
  })

  it('rejects non-panel changes to the deployment capability pool', async () => {
    host = await startRuntime()
    const current = host.runtime.store.settings()
    const revision = host.runtime.store.blockRevision('executor')
    await expect(host.runtime.settings.save('executor', { ...current.executor, webResearchEnabled: true }, revision, 'tool'))
      .rejects.toMatchObject({ code: 'panelOnlyEnvironment' })
    await expect(host.runtime.settings.save('executor', { ...current.executor, networkDeniedProjects: ['demo'] }, revision, 'tool'))
      .rejects.toMatchObject({ code: 'panelOnlyEnvironment' })
  })

  it('validates custom bundle slots and rejects duplicates', async () => {
    host = await startRuntime()
    const current = host.runtime.store.settings()
    const revision = host.runtime.store.blockRevision('executor')
    const bundle = { id: 'docs', name: 'Docs', description: 'Documentation tools', tools: ['read'], enabled: true,
      minTier: 'read-only' as const, requiresNetwork: false, approvalMode: 'brain' as const }
    await host.runtime.settings.save('executor', { ...current.executor, customBundles: [bundle] }, revision, 'panel')
    const saved = host.runtime.store.settings().executor
    expect(saved.customBundles).toEqual([bundle])
    await expect(host.runtime.settings.save('executor',
      { ...saved, customBundles: [bundle, { ...bundle, id: 'docs' }] }, host.runtime.store.blockRevision('executor'), 'panel'))
      .rejects.toThrow()
    await expect(host.runtime.settings.save('executor',
      { ...saved, customBundles: [{ ...bundle, minTier: 'superuser' as never }] }, host.runtime.store.blockRevision('executor'), 'panel'))
      .rejects.toThrow()
  })
})
