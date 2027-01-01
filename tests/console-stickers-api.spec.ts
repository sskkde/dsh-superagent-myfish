/**
 * T06 (#100): chat sticker library console HTTP contract. Exercises the real `registerHttp` routes over the real
 * `StickerStore` / `createStickerConsolePort` in a temp state directory:
 * - every route requires same-origin + authenticated owner + a bound management owner (never the unbound whitelist);
 * - only the upload route widens the body cap (JSON base64 or raw binary for a ≤ 5 MiB image); other JSON routes
 *   keep the 128 KiB limit;
 * - uploads validate magic/size/quota and normalize tags; list/preview responses never carry an absolute path;
 * - tag edits, duplicate tag merging, tag filtering and entity deletion work through the port.
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { registerHttp, type HttpHost } from '../src/app/http.ts'
import {
  createStickerConsolePort,
  STICKER_FALLBACK_TAG,
  STICKER_MAX_COUNT,
  STICKER_MAX_IMAGE_BYTES,
  STICKER_MAX_TOTAL_BYTES,
  STICKER_PRESET_TAGS,
  StickerStore,
} from '../src/stickers/index.ts'
import type {
  ConsoleStickerMutationView,
  ConsoleStickerPreviewView,
  ConsoleStickersInstalledView,
  ConsoleStickerUploadView,
} from '../src/client/api.ts'

type Handler = (req: unknown, res: unknown) => Promise<void>
type Headers = Record<string, string | undefined>
type Mode = 'owner' | 'none' | 'reject' | 'api'

const directories: string[] = []
function tempDir(): string {
  const directory = mkdtempSync(join(tmpdir(), 'sticker-t06-'))
  directories.push(directory)
  return directory
}
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

/** Minimal valid PNG header with optional trailing bytes, enough for the magic/dimension validator. */
function png(width = 64, height = 64, padding = 0): Buffer {
  const header = Buffer.alloc(24 + padding)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0)
  header.writeUInt32BE(13, 8)
  header.write('IHDR', 12, 'ascii')
  header.writeUInt32BE(width, 16)
  header.writeUInt32BE(height, 20)
  return header
}

function serve(runtime: Partial<Record<keyof HttpHost, unknown>>,
  options: { mode?: Mode; managementOwnerId?: () => string } = {}) {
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
    managementOwnerId: options.managementOwnerId ?? (() => '10001'),
    managementEpoch: () => 7,
    store: { settings: () => ({ paused: false }), tickets: { open: () => [] } },
    settings: { pause: vi.fn(async (paused: boolean) => ({ paused })) },
    myFish: () => undefined,
    qqControl: () => undefined,
    memoryControl: () => undefined,
    ...runtime,
  } as unknown as HttpHost)
  return async (method: string, path: string, body?: unknown, headers: Headers = {}) => {
    let status = 0
    let text = ''
    let payload: Buffer | undefined
    if (body instanceof Uint8Array) payload = Buffer.from(body)
    else if (body !== undefined) payload = Buffer.from(JSON.stringify(body))
    const chunks = payload === undefined ? [] : [payload]
    const sent = Object.fromEntries(Object.entries({
      host: '127.0.0.1:3082',
      'x-orchestrator-request': '1',
      ...(payload !== undefined && !(body instanceof Uint8Array) ? { 'content-type': 'application/json' } : {}),
      ...headers,
    }).filter(([, value]) => value !== undefined))
    const req = { method, url: `/orchestrator/api/${path}`, headers: sent, async *[Symbol.asyncIterator]() { yield* chunks } }
    await handler(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
    return { status, body: JSON.parse(text) as Record<string, unknown> }
  }
}

function setup(options: { managementOwnerId?: () => string } = {}) {
  const directory = tempDir()
  const store = new StickerStore(directory)
  const port = createStickerConsolePort(store)
  const call = serve({ stickerConsole: () => port, store }, options)
  return { directory, store, port, call }
}

it('requires same-origin, owner admission and a bound management owner for every sticker route', async () => {
  const directory = tempDir()
  const store = new StickerStore(directory)
  const port = createStickerConsolePort(store)
  const call = serve({ stickerConsole: () => port })
  const routes: { method: string; path: string; body?: unknown }[] = [
    { method: 'GET', path: 'console/stickers' },
    { method: 'POST', path: 'console/stickers', body: { dataBase64: png().toString('base64') } },
    { method: 'PUT', path: 'console/stickers/sticker-1/tags', body: { tags: ['摸鱼'] } },
    { method: 'DELETE', path: 'console/stickers/sticker-1' },
    { method: 'GET', path: 'console/stickers/sticker-1/preview' },
  ]
  for (const route of routes) {
    expect(await call(route.method, route.path, route.body, { 'x-orchestrator-request': undefined }),
      `${route.method} ${route.path} without the panel marker`).toEqual({ status: 403,
      body: { error: 'Same-origin management request required' } })
    expect(await call(route.method, route.path, route.body, { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }),
      `${route.method} ${route.path} cross-site`).toEqual({ status: 403,
      body: { error: 'Same-origin management request required' } })
  }
  for (const mode of ['none', 'reject', 'api'] as const) {
    const rejected = serve({ stickerConsole: () => port }, { mode })
    for (const route of routes) {
      const expected = mode === 'none' ? { status: 503, body: { error: 'Management authentication is unavailable' } }
        : mode === 'reject' ? { status: 401, body: { error: 'Authenticated owner Peer required' } }
          : { status: 403, body: { error: 'Authenticated owner Peer required' } }
      expect(await rejected(route.method, route.path, route.body), `${mode} ${route.method} ${route.path}`).toEqual(expected)
    }
  }
  const unbound = serve({ stickerConsole: () => port }, { managementOwnerId: () => '' })
  for (const route of routes) {
    expect(await unbound(route.method, route.path, route.body), `unbound ${route.method} ${route.path}`).toEqual({ status: 403,
      body: { error: 'Management owner binding is not configured' } })
  }
})

it('uploads JSON base64 images, lists redacted metadata with tag counts and capacity, and previews data URLs', async () => {
  const { directory, store, call } = setup()
  const image = png(64, 64, 8)
  const upload = await call('POST', 'console/stickers', { dataBase64: image.toString('base64'), filename: '摸鱼.png',
    tags: ['摸鱼', '#开心', '大笑', '无语'] })
  expect(upload.status).toBe(200)
  const created = upload.body as unknown as ConsoleStickerUploadView
  expect(created.ok).toBe(true)
  if (!created.ok) return
  expect(created.status).toBe('added')
  expect(created.sticker.filename).toBe('摸鱼.png')
  expect(created.sticker.tags).toEqual(['摸鱼', '开心', '大笑'])
  expect(created.sticker.source).toBe('user_console')
  expect(created.sticker.mime).toBe('image/png')
  expect(created.sticker.bytes).toBe(image.byteLength)
  const id = created.sticker.id
  expect(id).toMatch(/^[0-9a-f-]{36}$/u)

  const listed = await call('GET', 'console/stickers')
  expect(listed.status).toBe(200)
  const view = listed.body as unknown as ConsoleStickersInstalledView
  expect(view.installed).toBe(true)
  expect(view.stickers).toHaveLength(1)
  expect(view.stickers[0]?.id).toBe(id)
  expect(view.tags.find(item => item.tag === '摸鱼')).toEqual({ tag: '摸鱼', count: 1, preset: true, fallback: false })
  expect(view.tags.find(item => item.tag === STICKER_FALLBACK_TAG))
    .toEqual({ tag: STICKER_FALLBACK_TAG, count: 0, preset: false, fallback: true })
  expect(view.presetTags).toEqual([...STICKER_PRESET_TAGS])
  expect(view.fallbackTag).toBe(STICKER_FALLBACK_TAG)
  expect(view.capacity).toEqual({ count: 1, maxCount: STICKER_MAX_COUNT, totalBytes: image.byteLength,
    maxTotalBytes: STICKER_MAX_TOTAL_BYTES, maxImageBytes: STICKER_MAX_IMAGE_BYTES })

  const preview = await call('GET', `console/stickers/${id}/preview`)
  expect(preview.status).toBe(200)
  const seen = preview.body as unknown as ConsoleStickerPreviewView
  expect(seen.id).toBe(id)
  expect(seen.mime).toBe('image/png')
  expect(seen.bytes).toBe(image.byteLength)
  expect(seen.dataUrl.startsWith('data:image/png;base64,')).toBe(true)
  expect(Buffer.from(seen.dataUrl.slice(seen.dataUrl.indexOf(',') + 1), 'base64').equals(image)).toBe(true)

  // The body must never disclose the state directory or any absolute path.
  const serialized = JSON.stringify([upload.body, listed.body, preview.body])
  expect(serialized).not.toContain(directory)
  expect(serialized).not.toContain(store.stickersDir)
  expect(serialized).not.toContain('stateDir')
  expect(serialized).not.toContain('stickersDir')
})

it('widens only the upload route: accepts a 5 MiB image and raw binary, rejects > 5 MiB, invalid magic and bad base64', async () => {
  const { store, port } = setup()
  const call = serve({ stickerConsole: () => port, store })

  // Binary upload path (content-type image/png, optional filename/tag query).
  const binaryImage = png(64, 64, 4)
  const binary = await call('POST', `console/stickers?filename=raw.png&tag=${encodeURIComponent('摸鱼')}`, binaryImage,
    { 'content-type': 'image/png' })
  expect(binary.status).toBe(200)
  const binaryView = binary.body as unknown as ConsoleStickerUploadView
  expect(binaryView.ok).toBe(true)
  if (!binaryView.ok) return
  expect(binaryView.sticker.filename).toBe('raw.png')
  expect(binaryView.sticker.tags).toEqual(['摸鱼'])

  // A base64-encoded 5 MiB image passes the widened JSON body cap and the store's size cap.
  const exact = png(64, 64, STICKER_MAX_IMAGE_BYTES - 24)
  expect(exact.byteLength).toBe(STICKER_MAX_IMAGE_BYTES)
  const accepted = await call('POST', 'console/stickers', { dataBase64: exact.toString('base64'), filename: 'exact.png',
    tags: ['摸鱼'] })
  expect(accepted.status).toBe(200)
  expect((accepted.body as unknown as ConsoleStickerUploadView).ok).toBe(true)

  // One byte over the image cap is rejected by the store (the raw reader still buffers it so the reason is structured).
  const huge = png(64, 64, STICKER_MAX_IMAGE_BYTES - 23)
  expect(huge.byteLength).toBe(STICKER_MAX_IMAGE_BYTES + 1)
  expect(await call('POST', 'console/stickers', huge, { 'content-type': 'image/png' }))
    .toEqual({ status: 200, body: { ok: false, reason: 'too_large' } })

  // Invalid magic bytes are rejected even when the base64 envelope is valid.
  const bogus = Buffer.from('definitely not an image')
  expect(await call('POST', 'console/stickers', { dataBase64: bogus.toString('base64'), filename: 'bad.png' }))
    .toEqual({ status: 200, body: { ok: false, reason: 'invalid_format' } })

  // Malformed base64 and unsupported content types are refused before reaching the port.
  expect(await call('POST', 'console/stickers', { dataBase64: '***' }))
    .toEqual({ status: 400, body: { error: 'Invalid sticker image payload' } })
  expect(await call('POST', 'console/stickers', 'plain text', { 'content-type': 'text/plain' }))
    .toEqual({ status: 400, body: { error: 'Unsupported sticker upload content type' } })

  // Only the two accepted images were stored.
  expect(store.list()).toHaveLength(2)
})

it('keeps the 128 KiB JSON body limit on every route except the sticker upload', async () => {
  const directory = tempDir()
  const store = new StickerStore(directory)
  const port = createStickerConsolePort(store)
  const pause = vi.fn(async (paused: boolean) => ({ paused }))
  const call = serve({ stickerConsole: () => port, store, settings: { pause } })

  expect(await call('POST', 'executor/pause', { paused: false, padding: 'x'.repeat(140 * 1024) }))
    .toEqual({ status: 400, body: { error: 'Request exceeds 131072 bytes' } })
  expect(pause).not.toHaveBeenCalled()

  // The sticker tag route is an ordinary JSON route and keeps the same 128 KiB cap.
  expect(await call('PUT', 'console/stickers/sticker-1/tags', { tags: ['摸鱼'], padding: 'x'.repeat(140 * 1024) }))
    .toEqual({ status: 400, body: { error: 'Request exceeds 131072 bytes' } })
})

it('edits tags, merges tags on duplicate uploads, filters by tag and deletes the stored entity', async () => {
  const { store, call } = setup()
  const first = png(64, 64, 8)
  const second = png(64, 64, 12)
  const created = await call('POST', 'console/stickers', { dataBase64: first.toString('base64'), filename: 'a.png',
    tags: ['摸鱼'] })
  const createdView = created.body as unknown as ConsoleStickerUploadView
  expect(createdView.ok).toBe(true)
  if (!createdView.ok) return
  const id = createdView.sticker.id

  const secondUpload = await call('POST', 'console/stickers', { dataBase64: second.toString('base64'), filename: 'b.png' })
  const secondView = secondUpload.body as unknown as ConsoleStickerUploadView
  expect(secondView.ok).toBe(true)
  if (!secondView.ok) return
  expect(secondView.sticker.tags).toEqual([STICKER_FALLBACK_TAG])
  const secondId = secondView.sticker.id

  // Same sha256 content is never stored twice; supplementary tags merge into the existing record.
  const duplicate = await call('POST', 'console/stickers', { dataBase64: first.toString('base64'), filename: 'a-again.png',
    tags: ['开心'] })
  const duplicateView = duplicate.body as unknown as ConsoleStickerUploadView
  expect(duplicateView.ok).toBe(true)
  if (!duplicateView.ok) return
  expect(duplicateView.status).toBe('duplicate')
  expect(duplicateView.sticker.id).toBe(id)
  expect(duplicateView.sticker.tags).toEqual(['摸鱼', '开心'])
  expect(store.list()).toHaveLength(2)

  // Filtering by tag still reports the whole-library capacity.
  const filtered = await call('GET', 'console/stickers?tag=' + encodeURIComponent('开心'))
  const filteredView = filtered.body as unknown as ConsoleStickersInstalledView
  expect(filteredView.stickers.map(item => item.id)).toEqual([id])
  expect(filteredView.capacity.count).toBe(2)
  const unsorted = await call('GET', 'console/stickers?tag=' + encodeURIComponent(STICKER_FALLBACK_TAG))
  expect((unsorted.body as unknown as ConsoleStickersInstalledView).stickers.map(item => item.id)).toEqual([secondId])

  // Inline tag edit: normalize, de-duplicate and cap at three tags.
  const edited = await call('PUT', `console/stickers/${id}/tags`, { tags: ['#无语', '无语', '震惊', '大笑', '多余'] })
  expect(edited.status).toBe(200)
  const editedBody = edited.body as unknown as ConsoleStickerMutationView
  expect(editedBody.sticker.tags).toEqual(['无语', '震惊', '大笑'])
  expect(store.list({ tag: '摸鱼' })).toHaveLength(0)

  // Delete removes both the record and its image entity.
  const removed = await call('DELETE', `console/stickers/${id}`)
  expect(removed).toEqual({ status: 200, body: { ok: true, id } })
  expect(existsSync(join(store.stickersDir, `${id}.png`))).toBe(false)
  expect(store.readImage(id)).toBeNull()
  const after = (await call('GET', 'console/stickers')).body as unknown as ConsoleStickersInstalledView
  expect(after.capacity.count).toBe(1)
  expect(after.stickers.map(item => item.id)).toEqual([secondId])
})

it('rejects invalid and unknown sticker ids and fails closed when the host port is absent', async () => {
  const { call } = setup()
  expect(await call('GET', 'console/stickers/..%2Fescape/preview'))
    .toEqual({ status: 400, body: { error: 'Invalid sticker id' } })
  expect(await call('DELETE', 'console/stickers/..%2Fescape'))
    .toEqual({ status: 400, body: { error: 'Invalid sticker id' } })
  expect(await call('PUT', 'console/stickers/..%2Fescape/tags', { tags: ['摸鱼'] }))
    .toEqual({ status: 400, body: { error: 'Invalid sticker id' } })
  expect(await call('GET', 'console/stickers/missing-id/preview'))
    .toEqual({ status: 404, body: { error: 'Sticker not found' } })
  expect(await call('PUT', 'console/stickers/missing-id/tags', { tags: ['摸鱼'] }))
    .toEqual({ status: 404, body: { error: 'Sticker not found' } })
  expect(await call('DELETE', 'console/stickers/missing-id'))
    .toEqual({ status: 404, body: { error: 'Sticker not found' } })

  const absent = serve({ stickerConsole: () => undefined })
  expect(await absent('GET', 'console/stickers')).toEqual({ status: 200, body: { installed: false } })
  const unavailable = { status: 503, body: { error: 'The sticker library host API is unavailable' } }
  expect(await absent('POST', 'console/stickers', { dataBase64: png().toString('base64') })).toEqual(unavailable)
  expect(await absent('PUT', 'console/stickers/missing-id/tags', { tags: ['摸鱼'] })).toEqual(unavailable)
  expect(await absent('DELETE', 'console/stickers/missing-id')).toEqual(unavailable)
  expect(await absent('GET', 'console/stickers/missing-id/preview')).toEqual(unavailable)

  // An omitted port behaves the same as an explicit undefined getter.
  const omitted = serve({})
  expect(await omitted('GET', 'console/stickers')).toEqual({ status: 200, body: { installed: false } })
})
