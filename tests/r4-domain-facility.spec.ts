/**
 * R4 §6.1 (实现与隔离验证记录 v1.0 §6): the REAL DSH durable Domain/KV facility, not a fake table.
 *
 * Mounts the target runtime's own `@deepseek-ai/dsh-storage` hub, `dsh-storage-json` backend and
 * `dsh-storage-domain` form on a real cordis Context, then drives the built `dsh-my-fish` plugin through the same
 * `ctx.storageDomain` a profile provides. Covers open → durable write → close → restart → same head, the plugin's
 * provide-only-after-open contract, and the fail-closed path when a stored record cannot pass the domain schema.
 *
 * Runs only where the target runtime modules are staged (remote isolated batch); the local workstation does not run
 * product tests. Set MYFISH_RUNTIME_NODE_MODULES to the staged `<runtime>/node_modules`.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..')
const batchRoot = resolve(repoRoot, '../..')
const runtimeModules = process.env.MYFISH_RUNTIME_NODE_MODULES ?? join(batchRoot, 'runtime/node_modules')
const coreRoot = process.env.MYFISH_CORE_ROOT ?? join(dirname(repoRoot), 'dsh-my-fish')

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function moduleUrl(name: string, file: string): string {
  return pathToFileURL(join(runtimeModules, name, file)).href
}

async function waitFor<T>(read: () => T | undefined, label: string, timeoutMs = 3000): Promise<T> {
  const started = Date.now()
  for (;;) {
    const value = read()
    if (value !== undefined) return value
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

interface HostContext {
  get(name: string): unknown
  provide(name: string, value: unknown): unknown
  plugin(plugin: unknown, config?: unknown): unknown
  fiber: { dispose(): Promise<void> | void }
  storageDomain?: unknown
  logger?: { error?(format: string, ...args: unknown[]): void }
}

interface Mounted {
  readonly ctx: HostContext
  readonly storageDomain: unknown
}

/** Mounts the target runtime's real storage hub + JSON backend + domain form on a fresh Context. */
async function mountStorage(root: string): Promise<Mounted> {
  const { Context } = await import(moduleUrl('@deepseek-ai/cordis', 'lib/index.js')) as { Context: new () => HostContext }
  const storage = await import(moduleUrl('@deepseek-ai/dsh-storage', 'lib/index.js')) as { default: unknown }
  const json = await import(moduleUrl('@deepseek-ai/dsh-storage-json', 'lib/index.js')) as { apply: unknown }
  const domain = await import(moduleUrl('@deepseek-ai/dsh-storage-domain', 'lib/index.js')) as { apply: unknown }
  const ctx = new Context()
  ctx.plugin(storage.default)
  await waitFor(() => (ctx as unknown as { storage?: unknown }).storage, 'storage hub')
  ctx.plugin(json, { root })
  await new Promise(resolve => setTimeout(resolve, 10))
  ctx.plugin(domain, { backend: 'json', routes: { myfish: 'json' } })
  const storageDomain = await waitFor(() => (ctx as unknown as { storageDomain?: unknown }).storageDomain, 'storageDomain form')
  return { ctx, storageDomain }
}

interface CoreLike {
  storage: { mode: string }
  snapshot(input: { role: string; audience: string; at: string }): { revision: string }
  admin: { status(): Promise<{ diaryEntries: number; diaryRevision: string; storageMode: string }> }
  stores: { diary: { revision(): Promise<string>; append(input: unknown): Promise<unknown> } }
}

interface CoreModule {
  openMyFishDomain(facility: unknown): Promise<{ mode: 'domain'; store: unknown; close(): Promise<void> }>
  createMyFishCore(options: Record<string, unknown>): CoreLike
  apply(ctx: HostContext): void
}

async function coreModule(): Promise<CoreModule> {
  const built = join(coreRoot, 'lib/index.js')
  if (!existsSync(built)) throw new Error(`same-stage core build output missing: ${built}`)
  return await import(pathToFileURL(built).href) as unknown as CoreModule
}

const diaryEntry = {
  schema_version: 1,
  candidate_id: 'diary-facility-1',
  base_revision: 'diary-empty-v1',
  event_start: '2026-11-19T02:00:00.000Z',
  event_end: '2026-11-19T03:00:00.000Z',
  text_first_person: '我们在真实 DSH 域设施上验证了持久化。',
  uncertainty: 'qualified',
  source_refs: [{ id: 'src-facility', revision: 'rev-1', generation: 0, audience: 'owner_private', purpose: 'interaction' }],
  audience: 'owner_private',
  parent_entry_ids: [],
  layer: 'entry',
}

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'r4-domain-facility-'))
  dirs.push(dir)
  return dir
}

describe('R4 real domain facility: durable write/restart over dsh-storage-json + dsh-storage-domain', () => {
  it('persists a diary record through the real facility and reads the same head after a restart', async () => {
    const root = tempRoot()
    const core = await coreModule()
    const first = await mountStorage(root)
    const opened = await core.openMyFishDomain(first.storageDomain)
    expect(opened.mode).toBe('domain')
    const firstCore = core.createMyFishCore({ storage: opened.store, storageMode: 'domain', now: () => '2026-11-19T04:00:00.000Z' })
    await firstCore.stores.diary.append(diaryEntry)
    const before = await firstCore.admin.status()
    expect(before.diaryEntries).toBe(1)
    expect(before.storageMode).toBe('domain')
    await opened.close()

    // A new Context over the same JSON root is the restart: no in-memory carry-over, the medium is the only source.
    const second = await mountStorage(root)
    const reopened = await core.openMyFishDomain(second.storageDomain)
    const secondCore = core.createMyFishCore({ storage: reopened.store, storageMode: 'domain', now: () => '2026-11-19T05:00:00.000Z' })
    const after = await secondCore.admin.status()
    expect(after.diaryEntries).toBe(1)
    expect(after.diaryRevision).toBe(before.diaryRevision)
    expect(secondCore.storage.mode).toBe('domain')
    await reopened.close()

    // The record is on disk in the host's own single-unit JSON document, not in a second database.
    const file = join(root, 'myfish.json')
    expect(existsSync(file)).toBe(true)
    expect(readFileSync(file, 'utf8')).toContain('diary-facility-1')
  })

  it('provides myFishCore only after the real open succeeds and keeps the snapshot head across restarts', async () => {
    const root = tempRoot()
    const core = await coreModule()

    const first = await mountStorage(root)
    first.ctx.plugin({ name: 'dsh-my-fish', apply: core.apply })
    const provided = await waitFor(() => first.ctx.get('myFishCore') as CoreLike | undefined, 'myFishCore')
    expect(provided.storage.mode).toBe('domain')
    await provided.stores.diary.append(diaryEntry)
    const before = provided.snapshot({ role: 'dialogue', audience: 'private', at: '2026-11-19T06:00:00.000Z' })
    await first.ctx.fiber.dispose()

    const second = await mountStorage(root)
    second.ctx.plugin({ name: 'dsh-my-fish', apply: core.apply })
    const again = await waitFor(() => second.ctx.get('myFishCore') as CoreLike | undefined, 'myFishCore after restart')
    expect(again.storage.mode).toBe('domain')
    expect((await again.admin.status()).diaryEntries).toBe(1)
    expect(again.snapshot({ role: 'dialogue', audience: 'private', at: '2026-11-19T07:00:00.000Z' }).revision).toBe(before.revision)
    await second.ctx.fiber.dispose()
  })

  it('fails closed when a stored record cannot pass the domain schema', async () => {
    const root = tempRoot()
    const core = await coreModule()
    const first = await mountStorage(root)
    const opened = await core.openMyFishDomain(first.storageDomain)
    const seeded = core.createMyFishCore({ storage: opened.store, storageMode: 'domain' })
    await seeded.stores.diary.append(diaryEntry)
    await opened.close()

    // Corrupt the persisted record at the medium: a revision that is not a string must be rejected at open.
    const file = join(root, 'myfish.json')
    const document = JSON.parse(readFileSync(file, 'utf8')) as { tables: { records: Record<string, { revision: unknown; value: unknown }> } }
    for (const record of Object.values(document.tables.records)) record.revision = 42
    writeFileSync(file, JSON.stringify(document, null, 2))

    const broken = await mountStorage(root)
    const errors: string[] = []
    broken.ctx.logger = { error: (format: string) => { errors.push(format) } }
    broken.ctx.plugin({ name: 'dsh-my-fish', apply: core.apply })
    await new Promise(resolve => setTimeout(resolve, 200))
    // No service is provided: snapshots and the owner management surface stay unavailable rather than falling back.
    expect(broken.ctx.get('myFishCore')).toBeUndefined()
    expect(errors.some(line => String(line).includes('durable domain open failed'))).toBe(true)
    await broken.ctx.fiber.dispose()
  })
})
