/**
 * T02 (#96): local sticker store, SSRF-safe ingestion, multimodal tagging/quality review, auto-fill governance and
 * the reserved agent_gen entry. All network, DNS, reviewer and clock effects are injected; no test touches the network.
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createStickerConsolePort,
  isPrivateOrReservedAddress,
  STICKER_AUTO_FILL_DAILY_LIMIT,
  STICKER_AUTO_FILL_TAG_COOLDOWN_MS,
  STICKER_FALLBACK_TAG,
  STICKER_MAX_COUNT,
  STICKER_MAX_IMAGE_BYTES,
  STICKER_MAX_TOTAL_BYTES,
  STICKER_PRESET_TAGS,
  StickerIngestService,
  StickerStore,
  type StickerFetch,
  type StickerHostResolver,
  type StickerIngestServiceOptions,
  type StickerVisionReview,
  type StickerVisionReviewRequest,
  type StickerVisionReviewer,
} from '../src/stickers/index.ts'

const PUBLIC_IP = '1.2.3.4'
const directories: string[] = []

function tempDir(): string {
  const directory = mkdtempSync(join(tmpdir(), 'sticker-t02-'))
  directories.push(directory)
  return directory
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

/* ── minimal valid image headers (magic bytes + dimensions) ───────────────────────────────────────────────── */

function png(width = 64, height = 64, padding = 0): Buffer {
  const header = Buffer.alloc(24 + padding)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0)
  header.writeUInt32BE(13, 8)
  header.write('IHDR', 12, 'ascii')
  header.writeUInt32BE(width, 16)
  header.writeUInt32BE(height, 20)
  return header
}

function jpeg(width = 64, height = 64): Buffer {
  const body = Buffer.alloc(17)
  body.writeUInt16BE(17, 0)
  body[2] = 8
  body.writeUInt16BE(height, 3)
  body.writeUInt16BE(width, 5)
  body[7] = 3
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xc0]), body, Buffer.from([0xff, 0xd9])])
}

function gif(width = 64, height = 64): Buffer {
  const header = Buffer.alloc(13)
  header.write('GIF89a', 0, 'ascii')
  header.writeUInt16LE(width, 6)
  header.writeUInt16LE(height, 8)
  return header
}

function webp(width = 64, height = 64): Buffer {
  const header = Buffer.alloc(30)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(22, 4)
  header.write('WEBP', 8, 'ascii')
  header.write('VP8X', 12, 'ascii')
  header.writeUInt32LE(10, 16)
  header.writeUIntLE(width - 1, 24, 3)
  header.writeUIntLE(height - 1, 27, 3)
  return header
}

let imageSeed = 0
function uniqueImage(format: 'png' | 'jpeg' | 'gif' | 'webp' = 'png', width = 64, height = 64): Buffer {
  imageSeed += 1
  const suffix = Buffer.from(String(imageSeed).padStart(6, '0'))
  const base = format === 'png' ? png(width, height) : format === 'jpeg' ? jpeg(width, height) : format === 'gif' ? gif(width, height) : webp(width, height)
  return Buffer.concat([base, suffix])
}

/* ── test seams ───────────────────────────────────────────────────────────────────────────────────────────── */

function fakeResponse(body: Uint8Array | null, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  if (body === null) return { status: init.status ?? 200, headers: new Headers(init.headers ?? {}), body: null } as unknown as Response
  const payload = body
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (payload.byteLength > 0) controller.enqueue(payload)
      controller.close()
    },
  })
  return { status: init.status ?? 200, headers: new Headers(init.headers ?? {}), body: stream } as unknown as Response
}

function makeReviewer(handler: (request: StickerVisionReviewRequest) => StickerVisionReview | Promise<StickerVisionReview>) {
  const calls: StickerVisionReviewRequest[] = []
  const reviewer: StickerVisionReviewer = {
    async reviewImage(request) {
      calls.push(request)
      return await handler(request)
    },
  }
  return { reviewer, calls }
}

function sequenceReviewer(handlers: Array<() => StickerVisionReview | Promise<StickerVisionReview>>) {
  return makeReviewer(async () => {
    const next = handlers.shift()
    if (!next) throw new Error('unexpected review')
    return await next()
  })
}

function createIngest(overrides: Omit<StickerIngestServiceOptions, 'store' | 'resolveHost'> & { stateDir?: string; resolveHost?: StickerHostResolver } = {}) {
  const { stateDir = tempDir(), resolveHost, ...rest } = overrides
  const store = new StickerStore({ stateDir })
  const service = new StickerIngestService({ store, resolveHost: resolveHost ?? (async () => [PUBLIC_IP]), ...rest })
  return { store, service, stateDir }
}

function autoFillService() {
  const reviewed = makeReviewer(request => ({ approved: true, tags: [request.targetTag ?? '摸鱼'] }))
  const fetchSpy = vi.fn(async () => fakeResponse(new Uint8Array(uniqueImage())))
  const env = createIngest({ reviewer: reviewed.reviewer, fetch: fetchSpy as unknown as StickerFetch })
  return { ...env, reviewed, fetchSpy }
}

/* ── StickerStore ─────────────────────────────────────────────────────────────────────────────────────────── */

describe('StickerStore', () => {
  it('accepts png/jpeg/gif/webp magic, parses dimensions, and rejects forged extensions and broken headers', () => {
    const store = new StickerStore({ stateDir: tempDir() })
    const cases: { mime: string; ext: string; buffer: Buffer }[] = [
      { mime: 'image/png', ext: 'png', buffer: png(64, 48) },
      { mime: 'image/jpeg', ext: 'jpg', buffer: jpeg(80, 60) },
      { mime: 'image/gif', ext: 'gif', buffer: gif(96, 64) },
      { mime: 'image/webp', ext: 'webp', buffer: webp(120, 90) },
    ]
    for (const item of cases) {
      const result = store.addImage({ buffer: item.buffer, source: 'user_console', filename: `upload.${item.ext}`, tags: ['开心'] })
      expect(result.ok).toBe(true)
      if (!result.ok) continue
      expect(result.record.mime).toBe(item.mime)
      expect(result.record.filename).toBe(`upload.${item.ext}`)
      expect(result.record.bytes).toBe(item.buffer.byteLength)
      expect(result.record.sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(result.record.tags).toEqual(['开心'])
      expect(result.record.source).toBe('user_console')
      expect(result.record.lastSentAt).toBeNull()
      expect(Number.isNaN(Date.parse(result.record.createdAt))).toBe(false)
      const image = store.readImage(result.record.id)
      expect(image?.record.mime).toBe(item.mime)
      expect(image?.data.equals(item.buffer)).toBe(true)
    }
    expect(store.list()).toHaveLength(4)
    // Fake extensions: arbitrary bytes named .png/.jpg are rejected by magic bytes.
    expect(store.addImage({ buffer: Buffer.from('not really a png'), source: 'user_console', filename: 'fake.png', tags: ['开心'] }))
      .toEqual({ ok: false, reason: 'invalid_format' })
    expect(store.addImage({ buffer: Buffer.from('not really a jpg'), source: 'user_console', filename: 'fake.jpg' }))
      .toEqual({ ok: false, reason: 'invalid_format' })
    // A real png mislabeled as .jpg keeps its truthful mime and is renamed to .png.
    const mislabeled = store.addImage({ buffer: png(64, 64), source: 'user_console', filename: 'sneaky.jpg', tags: ['开心'] })
    expect(mislabeled.ok).toBe(true)
    if (mislabeled.ok) {
      expect(mislabeled.record.mime).toBe('image/png')
      expect(mislabeled.record.filename).toBe('sneaky.png')
    }
    expect(store.addImage({ buffer: png(16, 64), source: 'user_console', tags: ['开心'] })).toEqual({ ok: false, reason: 'invalid_dimensions' })
    expect(store.addImage({ buffer: png(64, 5000), source: 'user_console', tags: ['开心'] })).toEqual({ ok: false, reason: 'invalid_dimensions' })
    expect(store.addImage({ buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]), source: 'user_console' })).toEqual({ ok: false, reason: 'invalid_format' })
    expect(store.addImage({ buffer: Buffer.alloc(0), source: 'user_console' })).toEqual({ ok: false, reason: 'empty' })
  })

  it('deduplicates by sha256, merges supplementary tags, and persists an atomic index', () => {
    const stateDir = tempDir()
    const store = new StickerStore({ stateDir })
    const buffer = uniqueImage('png')
    const first = store.addImage({ buffer, source: 'qq_private', filename: 'cat.png', tags: ['开心'] })
    expect(first.ok).toBe(true)
    if (!first.ok) return
    const second = store.addImage({ buffer, source: 'user_console', filename: 'cat-again.png', tags: ['摸鱼', '开心'] })
    expect(second.ok).toBe(true)
    if (!second.ok) return
    expect(second.status).toBe('duplicate')
    expect(second.record.id).toBe(first.record.id)
    expect(second.record.tags).toEqual(['开心', '摸鱼'])
    expect(second.mergedTags).toBe(true)
    expect(second.record.source).toBe('qq_private')
    expect(store.list()).toHaveLength(1)

    const stickerDir = join(stateDir, 'stickers')
    expect(readdirSync(stickerDir).filter(name => name !== 'index.json' && !name.startsWith('.'))).toHaveLength(1)
    const index = JSON.parse(readFileSync(join(stickerDir, 'index.json'), 'utf8')) as { version: number; stickers: { id: string; tags: string[] }[] }
    expect(index.version).toBe(1)
    expect(index.stickers).toHaveLength(1)
    expect(index.stickers[0]?.tags).toEqual(['开心', '摸鱼'])

    const reopened = new StickerStore({ stateDir })
    expect(reopened.list()).toHaveLength(1)
    expect(reopened.listAvailableTags()).toEqual(expect.arrayContaining(['开心', '摸鱼']))
    const third = store.addImage({ buffer, source: 'user_console', tags: ['开心', '摸鱼'] })
    expect(third.ok).toBe(true)
    if (third.ok) expect(third.mergedTags).toBe(false)
  })

  it('enforces single-image, 500-image and 200 MiB library quotas', () => {
    expect(STICKER_MAX_COUNT).toBe(500)
    expect(STICKER_MAX_IMAGE_BYTES).toBe(5 * 1024 * 1024)
    expect(STICKER_MAX_TOTAL_BYTES).toBe(200 * 1024 * 1024)

    const single = new StickerStore({ stateDir: tempDir() })
    const oversized = Buffer.concat([png(64, 64), Buffer.alloc(STICKER_MAX_IMAGE_BYTES)])
    expect(single.addImage({ buffer: oversized, source: 'user_console', tags: ['开心'] })).toEqual({ ok: false, reason: 'too_large' })

    const counted = new StickerStore({ stateDir: tempDir(), maxCount: 2 })
    expect(counted.addImage({ buffer: uniqueImage(), source: 'user_console' }).ok).toBe(true)
    expect(counted.addImage({ buffer: uniqueImage(), source: 'user_console' }).ok).toBe(true)
    expect(counted.addImage({ buffer: uniqueImage(), source: 'user_console' })).toEqual({ ok: false, reason: 'quota_count' })

    const full = new StickerStore({ stateDir: tempDir() })
    for (let index = 0; index < STICKER_MAX_COUNT; index++) {
      const added = full.addImage({ buffer: uniqueImage(), source: 'user_console' })
      expect(added.ok).toBe(true)
    }
    expect(full.list()).toHaveLength(STICKER_MAX_COUNT)
    expect(full.addImage({ buffer: uniqueImage(), source: 'user_console' })).toEqual({ ok: false, reason: 'quota_count' })

    const one = uniqueImage('png')
    const limited = new StickerStore({ stateDir: tempDir(), maxTotalBytes: one.byteLength * 2 })
    expect(limited.addImage({ buffer: one, source: 'user_console' }).ok).toBe(true)
    const two = uniqueImage('png')
    expect(two.byteLength).toBe(one.byteLength)
    expect(limited.addImage({ buffer: two, source: 'user_console' }).ok).toBe(true)
    expect(limited.addImage({ buffer: uniqueImage('png'), source: 'user_console' })).toEqual({ ok: false, reason: 'quota_bytes' })
  })

  it('lists tag counts/available tags, edits tags, removes entries and folds empty tags into 待整理', () => {
    const stateDir = tempDir()
    const store = new StickerStore({ stateDir })
    const first = store.addImage({ buffer: uniqueImage(), source: 'user_console', tags: ['开心', '猫猫'] })
    const second = store.addImage({ buffer: uniqueImage(), source: 'user_console', tags: ['摸鱼'] })
    const untagged = store.addImage({ buffer: uniqueImage(), source: 'user_console' })
    expect(first.ok && second.ok && untagged.ok).toBe(true)
    if (!first.ok || !second.ok || !untagged.ok) return
    expect(untagged.record.tags).toEqual([STICKER_FALLBACK_TAG])

    expect(STICKER_PRESET_TAGS).toEqual(['开心', '大笑', '无语', '委屈', '震惊', '赞同', '收到', '摸鱼', '加油', '问号', '晚安', '感谢', '得意', '社恐', '贴贴'])
    expect(STICKER_PRESET_TAGS).toHaveLength(15)
    const counts = Object.fromEntries(store.listTagsWithCounts().map(item => [item.tag, item.count]))
    expect(counts['开心']).toBe(1)
    expect(counts['猫猫']).toBe(1)
    expect(counts['摸鱼']).toBe(1)
    expect(counts['大笑']).toBe(0)
    expect(counts[STICKER_FALLBACK_TAG]).toBe(1)
    expect(store.listTagsWithCounts().filter(item => item.preset)).toHaveLength(15)
    expect(store.listAvailableTags()).toEqual(expect.arrayContaining(['开心', '摸鱼', '猫猫', STICKER_FALLBACK_TAG]))
    expect(store.listAvailableTags()).not.toContain('大笑')
    expect(store.listAvailableTags()).not.toContain('震惊')
    expect(store.list({ tag: '开心' }).map(item => item.id)).toEqual([first.record.id])
    expect(store.list()).toHaveLength(3)

    const updated = store.updateTags(first.record.id, [' #大笑 ', '大笑', '', '猫猫'])
    expect(updated?.tags).toEqual(['大笑', '猫猫'])
    expect(store.updateTags('missing', ['开心'])).toBeNull()
    const fallback = store.updateTags(second.record.id, [])
    expect(fallback?.tags).toEqual([STICKER_FALLBACK_TAG])
    expect(store.list({ tag: '摸鱼' })).toHaveLength(0)
    expect(store.list({ tag: STICKER_FALLBACK_TAG })).toHaveLength(2)

    expect(store.remove(first.record.id)).toBe(true)
    expect(store.remove(first.record.id)).toBe(false)
    expect(store.list()).toHaveLength(2)
    expect(existsSync(join(stateDir, 'stickers', `${first.record.id}.png`))).toBe(false)
    const reopened = new StickerStore({ stateDir })
    expect(reopened.list()).toHaveLength(2)
    expect(reopened.listAvailableTags()).not.toContain('大笑')
    expect(reopened.listAvailableTags()).toContain(STICKER_FALLBACK_TAG)
  })

  it('picks a random sticker by tag, avoids recent ids when possible, repeats a single image, and stamps lastSentAt', () => {
    const stateDir = tempDir()
    let now = new Date('2026-01-02T03:04:05.000Z')
    const store = new StickerStore({ stateDir, now: () => now, random: () => 0 })
    expect(store.pickRandomByTag('摸鱼')).toBeNull()
    expect(store.pickRandomByTag('')).toBeNull()

    const single = store.addImage({ buffer: uniqueImage(), source: 'user_console', tags: ['摸鱼'] })
    if (!single.ok) throw new Error('expected single sticker')
    const firstPick = store.pickRandomByTag('摸鱼')
    expect(firstPick?.id).toBe(single.record.id)
    expect(firstPick?.lastSentAt).toBe(now.toISOString())
    now = new Date('2026-01-02T03:05:05.000Z')
    const repeat = store.pickRandomByTag('摸鱼', { recentIds: [single.record.id] })
    expect(repeat?.id).toBe(single.record.id)
    expect(repeat?.lastSentAt).toBe(now.toISOString())

    const second = store.addImage({ buffer: uniqueImage(), source: 'user_console', tags: ['摸鱼'] })
    if (!second.ok) throw new Error('expected second sticker')
    const avoidFirst = store.pickRandomByTag('摸鱼', { recentIds: [single.record.id] })
    expect(avoidFirst?.id).toBe(second.record.id)
    const avoidSecond = store.pickRandomByTag('摸鱼', { recentIds: [second.record.id] })
    expect(avoidSecond?.id).toBe(single.record.id)
    let previous = avoidSecond?.id ?? ''
    for (let index = 0; index < 6; index++) {
      const picked = store.pickRandomByTag('摸鱼', { recentIds: [previous] })
      expect(picked).not.toBeNull()
      if (!picked) break
      expect(picked.id).not.toBe(previous)
      previous = picked.id
    }
    expect(store.pickRandomByTag('摸鱼', { recentIds: [single.record.id, second.record.id] })).not.toBeNull()
    const reopened = new StickerStore({ stateDir })
    expect(reopened.list({ tag: '摸鱼' }).every(item => item.lastSentAt !== null)).toBe(true)
  })

  it('excludes the most recently sent candidate even when every candidate is recent', () => {
    const store = new StickerStore({ stateDir: tempDir(), random: () => 0.99 })
    const first = store.addImage({ buffer: uniqueImage(), source: 'user_console', tags: ['摸鱼'] })
    const second = store.addImage({ buffer: uniqueImage(), source: 'user_console', tags: ['摸鱼'] })
    if (!first.ok || !second.ok) throw new Error('expected two stickers')
    const firstId = first.record.id
    const secondId = second.record.id
    // recentIds is ordered oldest -> newest; with every candidate recent, the last one must still be excluded.
    expect(store.pickRandomByTag('摸鱼', { recentIds: [firstId, secondId] })?.id).toBe(firstId)
    expect(store.pickRandomByTag('摸鱼', { recentIds: [secondId, firstId] })?.id).toBe(secondId)
  })

  it('exposes a StickerConsolePort shared by the console and runtime', async () => {
    const store = new StickerStore({ stateDir: tempDir() })
    const reviewed = makeReviewer(() => ({ tags: ['摸鱼'] }))
    const ingest = new StickerIngestService({ store, reviewer: reviewed.reviewer, resolveHost: async () => [PUBLIC_IP] })
    const port = createStickerConsolePort(store, ingest)

    const uploaded = await port.upload({ buffer: uniqueImage(), filename: 'from-console.png' })
    expect(uploaded.ok).toBe(true)
    if (!uploaded.ok) return
    expect(uploaded.status).toBe('added')
    expect(uploaded.record.source).toBe('user_console')
    expect(uploaded.record.tags).toEqual(['摸鱼'])
    expect(reviewed.calls).toHaveLength(1)
    expect(await port.listAvailableTags()).toContain('摸鱼')
    expect((await port.list({ tag: '摸鱼' })).map(item => item.id)).toEqual([uploaded.record.id])
    const image = await port.readImage(uploaded.record.id)
    expect(image?.record.id).toBe(uploaded.record.id)
    expect(image?.data.byteLength).toBe(uploaded.record.bytes)
    const updated = await port.updateTags(uploaded.record.id, ['开心'])
    expect(updated?.tags).toEqual(['开心'])
    const picked = await port.pickRandomByTag('开心')
    expect(picked?.id).toBe(uploaded.record.id)
    expect(await port.remove(uploaded.record.id)).toBe(true)
    expect(await port.remove(uploaded.record.id)).toBe(false)
    expect(await port.listTagsWithCounts()).toEqual(expect.arrayContaining([expect.objectContaining({ tag: '开心', count: 0, preset: true })]))
    expect(await port.readImage(uploaded.record.id)).toBeNull()

    // Explicit tags skip the reviewer entirely.
    const explicit = await port.upload({ buffer: uniqueImage(), tags: ['开心'] })
    expect(explicit.ok).toBe(true)
    expect(reviewed.calls).toHaveLength(1)

    // A port built without an ingest service still validates, stores and deduplicates.
    const bareStore = new StickerStore({ stateDir: tempDir() })
    const barePort = createStickerConsolePort(bareStore)
    const buffer = uniqueImage()
    expect((await barePort.upload({ buffer, tags: ['加油'] })).ok).toBe(true)
    const duplicate = await barePort.upload({ buffer, tags: ['摸鱼'] })
    expect(duplicate.ok && duplicate.status === 'duplicate').toBe(true)
    expect(bareStore.list()[0]?.tags).toEqual(['加油', '摸鱼'])
  })
})

/* ── StickerIngestService: download safety ────────────────────────────────────────────────────────────────── */

describe('StickerIngestService download safety', () => {
  it('blocks non-https URLs and private, loopback, link-local, unspecified and local hostnames before any request', async () => {
    expect(isPrivateOrReservedAddress('127.0.0.1')).toBe(true)
    expect(isPrivateOrReservedAddress('10.0.0.8')).toBe(true)
    expect(isPrivateOrReservedAddress('172.16.0.1')).toBe(true)
    expect(isPrivateOrReservedAddress('172.31.255.255')).toBe(true)
    expect(isPrivateOrReservedAddress('192.168.1.1')).toBe(true)
    expect(isPrivateOrReservedAddress('169.254.169.254')).toBe(true)
    expect(isPrivateOrReservedAddress('0.0.0.0')).toBe(true)
    expect(isPrivateOrReservedAddress('::1')).toBe(true)
    expect(isPrivateOrReservedAddress('fc00::1')).toBe(true)
    expect(isPrivateOrReservedAddress('fe80::1')).toBe(true)
    expect(isPrivateOrReservedAddress('::ffff:127.0.0.1')).toBe(true)
    expect(isPrivateOrReservedAddress('1.2.3.4')).toBe(false)
    expect(isPrivateOrReservedAddress('2606:2800:220:1:248:1893:25c8:1946')).toBe(false)

    const fetchSpy = vi.fn(async () => fakeResponse(new Uint8Array(uniqueImage())))
    const reviewed = makeReviewer(() => ({ approved: true, tags: ['摸鱼'] }))
    const { service, store } = createIngest({ fetch: fetchSpy as unknown as StickerFetch, reviewer: reviewed.reviewer })
    const blockedUrls = [
      'http://example.com/a.png',
      'https://127.0.0.1/a.png',
      'https://10.1.2.3/a.png',
      'https://172.16.0.5/a.png',
      'https://172.31.255.1/a.png',
      'https://192.168.1.10/a.png',
      'https://169.254.169.254/a.png',
      'https://0.0.0.0/a.png',
      'https://[::1]/a.png',
      'https://[fc00::1]/a.png',
      'https://[fe80::1]/a.png',
      'https://localhost/a.png',
      'https://metadata.google.internal/a.png',
    ]
    for (const url of blockedUrls) {
      const result = await service.ingestWebSearch({ candidates: [{ url }], tag: '摸鱼' })
      expect(result.added).toHaveLength(0)
      expect(result.attempts).toHaveLength(1)
      expect(result.attempts[0]?.status).toBe('rejected')
      expect(result.attempts[0]?.reason).toBe(url.startsWith('http://') ? 'https_required' : 'blocked_address')
    }
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(reviewed.calls).toHaveLength(0)
    expect(store.list()).toHaveLength(0)
  })

  it('checks every DNS answer and refuses mixed or private resolutions before downloading', async () => {
    const fetchSpy = vi.fn(async () => fakeResponse(new Uint8Array(uniqueImage())))
    const resolveHost: StickerHostResolver = async hostname => {
      if (hostname === 'private.example') return ['10.0.0.5']
      if (hostname === 'mixed.example') return ['1.2.3.4', '127.0.0.1']
      if (hostname === 'public.example') return ['1.2.3.4']
      return []
    }
    const reviewed = makeReviewer(() => ({ approved: true, tags: ['摸鱼'] }))
    const { service, store } = createIngest({ fetch: fetchSpy as unknown as StickerFetch, resolveHost, reviewer: reviewed.reviewer })

    const privateAnswer = await service.ingestWebSearch({ candidates: ['https://private.example/a.png'] })
    expect(privateAnswer.attempts[0]?.reason).toBe('blocked_address')
    const mixedAnswer = await service.ingestWebSearch({ candidates: ['https://mixed.example/a.png'] })
    expect(mixedAnswer.attempts[0]?.reason).toBe('blocked_address')
    expect(fetchSpy).not.toHaveBeenCalled()
    const missing = await service.ingestWebSearch({ candidates: ['https://missing.example/a.png'] })
    expect(missing.attempts[0]?.reason).toBe('dns_failed')
    expect(fetchSpy).not.toHaveBeenCalled()

    const publicAnswer = await service.ingestWebSearch({ candidates: ['https://public.example/a.png'], tag: '摸鱼' })
    expect(publicAnswer.added).toHaveLength(1)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(reviewed.calls[0]?.mode).toBe('quality')
    expect(reviewed.calls[0]?.targetTag).toBe('摸鱼')
    expect(reviewed.calls[0]?.existingTags).toEqual(expect.arrayContaining(['开心', '摸鱼']))
    expect(store.list()).toHaveLength(1)
  })

  it('revalidates every redirect hop and enforces redirect, size, timeout and image validation limits', async () => {
    const reviewed = makeReviewer(() => ({ approved: true, tags: ['摸鱼'] }))
    const routes = new Map<string, () => Response | Promise<Response>>()
    const fetched: string[] = []
    const fetchImpl: StickerFetch = async url => {
      fetched.push(url)
      const route = routes.get(url)
      if (!route) return fakeResponse(null, { status: 404 })
      return await route()
    }
    let privateLookups = 0
    const resolveHost: StickerHostResolver = async hostname => {
      if (hostname === 'private.example') {
        privateLookups += 1
        return ['192.168.20.10']
      }
      return [PUBLIC_IP]
    }
    const { service, store } = createIngest({ fetch: fetchImpl, reviewer: reviewed.reviewer, resolveHost, maxImageBytes: 1024, downloadTimeoutMs: 50, maxRedirects: 2 })

    routes.set('https://public.example/start.png', () => fakeResponse(null, { status: 302, headers: { location: 'https://private.example/next.png' } }))
    const blocked = await service.ingestWebSearch({ candidates: ['https://public.example/start.png'] })
    expect(blocked.attempts[0]?.reason).toBe('blocked_address')
    expect(fetched).toEqual(['https://public.example/start.png'])
    expect(privateLookups).toBe(1)
    expect(reviewed.calls).toHaveLength(0)

    routes.set('https://public.example/to-http.png', () => fakeResponse(null, { status: 302, headers: { location: 'http://public2.example/a.png' } }))
    const plain = await service.ingestWebSearch({ candidates: ['https://public.example/to-http.png'] })
    expect(plain.attempts[0]?.reason).toBe('https_required')
    expect(fetched).not.toContain('http://public2.example/a.png')

    routes.set('https://public.example/rel.png', () => fakeResponse(null, { status: 302, headers: { location: '/final.png' } }))
    routes.set('https://public.example/final.png', () => fakeResponse(new Uint8Array(uniqueImage())))
    const followed = await service.ingestWebSearch({ candidates: ['https://public.example/rel.png'], tag: '摸鱼' })
    expect(followed.added).toHaveLength(1)
    expect(followed.added[0]?.source).toBe('agent_web')
    expect(followed.added[0]?.tags).toContain('摸鱼')
    expect(followed.attempts[0]?.status).toBe('added')

    routes.set('https://public.example/loop1.png', () => fakeResponse(null, { status: 302, headers: { location: '/loop2.png' } }))
    routes.set('https://public.example/loop2.png', () => fakeResponse(null, { status: 302, headers: { location: '/loop3.png' } }))
    routes.set('https://public.example/loop3.png', () => fakeResponse(null, { status: 302, headers: { location: '/loop4.png' } }))
    const tooMany = await service.ingestWebSearch({ candidates: ['https://public.example/loop1.png'] })
    expect(tooMany.attempts[0]?.reason).toBe('too_many_redirects')

    routes.set('https://public.example/huge.png', () => fakeResponse(null, { status: 200, headers: { 'content-length': '9999' } }))
    const huge = await service.ingestWebSearch({ candidates: ['https://public.example/huge.png'] })
    expect(huge.attempts[0]?.reason).toBe('download_too_large')

    routes.set('https://public.example/stream.png', () => fakeResponse(new Uint8Array(Buffer.concat([png(64, 64), Buffer.alloc(2048)]))))
    const stream = await service.ingestWebSearch({ candidates: ['https://public.example/stream.png'] })
    expect(stream.attempts[0]?.reason).toBe('download_too_large')

    routes.set('https://public.example/hang.png', () => new Promise<Response>(() => {}))
    const hung = await service.ingestWebSearch({ candidates: ['https://public.example/hang.png'] })
    expect(hung.attempts[0]?.reason).toBe('download_timeout')

    const reviewCount = reviewed.calls.length
    routes.set('https://public.example/text.png', () => fakeResponse(new Uint8Array(Buffer.from('not an image'))))
    routes.set('https://public.example/tiny.png', () => fakeResponse(new Uint8Array(png(16, 16))))
    const text = await service.ingestWebSearch({ candidates: ['https://public.example/text.png'] })
    expect(text.attempts[0]?.reason).toBe('invalid_format')
    const tiny = await service.ingestWebSearch({ candidates: ['https://public.example/tiny.png'] })
    expect(tiny.attempts[0]?.reason).toBe('invalid_dimensions')
    expect(reviewed.calls).toHaveLength(reviewCount)
    expect(store.list()).toHaveLength(1)
  })

  it('supports relative redirects and the public downloadImage helper', async () => {
    const fetchImpl: StickerFetch = async url => {
      if (url === 'https://public.example/one.png') return fakeResponse(null, { status: 301, headers: { location: '/two.png' } })
      if (url === 'https://public.example/two.png') return fakeResponse(new Uint8Array(uniqueImage()), { headers: { 'content-type': 'image/png' } })
      return fakeResponse(null, { status: 404 })
    }
    const { service } = createIngest({ fetch: fetchImpl })
    const downloaded = await service.downloadImage('https://public.example/one.png')
    expect(downloaded.ok).toBe(true)
    if (!downloaded.ok) return
    expect(downloaded.finalUrl).toBe('https://public.example/two.png')
    expect(downloaded.contentType).toBe('image/png')
    expect(downloaded.buffer.byteLength).toBeGreaterThan(0)
  })
})

/* ── StickerIngestService: tagging and review ─────────────────────────────────────────────────────────────── */

describe('StickerIngestService review and ingestion', () => {
  it('auto-tags private chat images reusing existing tags, trims to 1–3 tags, and falls back to 待整理', async () => {
    const responses: Array<() => StickerVisionReview | Promise<StickerVisionReview>> = [
      () => ({ tags: ['猫猫', '新标签', '多余一', '多余二'] }),
      () => { throw new Error('vision down') },
      () => new Promise<StickerVisionReview>(() => {}),
    ]
    const reviewed = sequenceReviewer(responses)
    const { store, service } = createIngest({ reviewer: reviewed.reviewer, reviewTimeoutMs: 20 })
    store.addImage({ buffer: uniqueImage(), source: 'user_console', tags: ['猫猫'] })

    const first = await service.ingestFromPrivateChat({ buffer: uniqueImage(), filename: 'cat.png' })
    expect(first.ok).toBe(true)
    if (!first.ok) return
    expect(first.status).toBe('added')
    expect(first.record.source).toBe('qq_private')
    expect(first.record.tags).toEqual(['猫猫', '新标签', '多余一'])
    expect(first.tagsApplied).toEqual(['猫猫', '新标签', '多余一'])
    expect(first.fallbackUsed).toBe(false)
    expect(reviewed.calls[0]?.mode).toBe('tag')
    expect(reviewed.calls[0]?.existingTags).toEqual(expect.arrayContaining(['开心', '猫猫']))
    expect(reviewed.calls[0]?.existingTags).not.toContain(STICKER_FALLBACK_TAG)
    expect(reviewed.calls[0]?.mime).toBe('image/png')
    expect(reviewed.calls[0]?.width).toBe(64)
    expect(reviewed.calls[0]?.height).toBe(64)
    expect(reviewed.calls[0]?.sha256).toMatch(/^[0-9a-f]{64}$/)

    const failed = await service.ingestFromPrivateChat({ buffer: uniqueImage() })
    expect(failed.ok).toBe(true)
    if (failed.ok) {
      expect(failed.record.tags).toEqual([STICKER_FALLBACK_TAG])
      expect(failed.fallbackUsed).toBe(true)
    }
    const timedOut = await service.ingestFromPrivateChat({ buffer: uniqueImage() })
    expect(timedOut.ok).toBe(true)
    if (timedOut.ok) {
      expect(timedOut.record.tags).toEqual([STICKER_FALLBACK_TAG])
      expect(timedOut.fallbackUsed).toBe(true)
    }
    expect(store.list()).toHaveLength(4)

    const noReviewer = createIngest()
    const unreviewed = await noReviewer.service.ingestFromPrivateChat({ buffer: uniqueImage() })
    expect(unreviewed.ok).toBe(true)
    if (unreviewed.ok) {
      expect(unreviewed.record.source).toBe('qq_private')
      expect(unreviewed.record.tags).toEqual([STICKER_FALLBACK_TAG])
      expect(unreviewed.fallbackUsed).toBe(true)
    }
    expect(store.list()).toHaveLength(4)
  })

  it('keeps explicit private-chat tags on the qq_private source without calling the reviewer', async () => {
    const reviewed = makeReviewer(() => ({ tags: ['大笑'] }))
    const { store, service } = createIngest({ reviewer: reviewed.reviewer })
    const result = await service.ingestFromPrivateChat({ buffer: uniqueImage(), tags: [' #摸鱼 ', '摸鱼'] })
    expect(result).toMatchObject({ ok: true, status: 'added', tagsApplied: ['摸鱼'], fallbackUsed: false })
    if (result.ok) {
      expect(result.record.source).toBe('qq_private')
      expect(result.record.tags).toEqual(['摸鱼'])
    }
    expect(reviewed.calls).toHaveLength(0)
    expect(store.list({ tag: '摸鱼' })).toHaveLength(1)
  })

  it('ingests generated stickers through the agent_gen source with validation, dedup and quotas', async () => {
    const reviewed = makeReviewer(() => ({ tags: [' #摸鱼 ', '摸鱼', ''] }))
    const { service, store } = createIngest({ reviewer: reviewed.reviewer })
    const buffer = uniqueImage()
    const generated = await service.ingestGeneratedSticker({ buffer, suggestedTags: ['摸鱼'], promptSummary: '一只摸鱼的猫' })
    expect(generated.ok).toBe(true)
    if (!generated.ok) return
    expect(generated.record.source).toBe('agent_gen')
    expect(generated.record.tags).toEqual(['摸鱼'])
    expect(generated.status).toBe('added')
    expect(reviewed.calls[0]?.mode).toBe('tag')
    expect(reviewed.calls[0]?.source).toBe('agent_gen')
    expect(reviewed.calls[0]?.suggestedTags).toEqual(['摸鱼'])
    expect(reviewed.calls[0]?.promptSummary).toBe('一只摸鱼的猫')

    const duplicate = await service.ingestGeneratedSticker({ buffer, suggestedTags: ['摸鱼'], promptSummary: 'same' })
    expect(duplicate.ok).toBe(true)
    if (duplicate.ok) {
      expect(duplicate.status).toBe('duplicate')
      expect(duplicate.record.id).toBe(generated.record.id)
    }
    expect(reviewed.calls).toHaveLength(1)
    expect(store.list()).toHaveLength(1)

    const forged = await service.ingestGeneratedSticker({ buffer: Buffer.from('fake image') })
    expect(forged).toEqual({ ok: false, reason: 'invalid_format' })
    expect(reviewed.calls).toHaveLength(1)

    // D2: when the reviewer fails, caller hints stay review hints only and the image lands in the fallback tag.
    const failingReviewer = makeReviewer(() => { throw new Error('vision down') })
    const suggested = createIngest({ reviewer: failingReviewer.reviewer })
    const hinted = await suggested.service.ingestGeneratedSticker({ buffer: uniqueImage(), suggestedTags: [' #贴贴 ', '贴贴'] })
    expect(hinted.ok).toBe(true)
    if (hinted.ok) {
      expect(hinted.record.source).toBe('agent_gen')
      expect(hinted.record.tags).toEqual(['待整理'])
      expect(hinted.fallbackUsed).toBe(true)
    }
    expect(failingReviewer.calls[0]?.suggestedTags).toEqual(['贴贴'])

    const countedStore = new StickerStore({ stateDir: tempDir(), maxCount: 1 })
    const counted = new StickerIngestService({ store: countedStore, reviewer: reviewed.reviewer, resolveHost: async () => [PUBLIC_IP] })
    expect((await counted.ingestFromConsole({ buffer: uniqueImage(), tags: ['开心'] })).ok).toBe(true)
    expect(await counted.ingestFromConsole({ buffer: uniqueImage(), tags: ['开心'] })).toEqual({ ok: false, reason: 'quota_count' })
  })

  it('drops web candidates that quality review rejects, fails or times out on, and enforces the target tag', async () => {
    const responses: Array<() => StickerVisionReview | Promise<StickerVisionReview>> = [
      () => ({ approved: false, tags: ['摸鱼'] }),
      () => { throw new Error('vision down') },
      () => new Promise<StickerVisionReview>(() => {}),
      () => ({ approved: true, tags: ['猫猫'] }),
      () => ({ approved: true, tags: [] }),
      () => ({ approved: true, tags: [] }),
    ]
    const reviewed = sequenceReviewer(responses)
    const fetchImpl: StickerFetch = async () => fakeResponse(new Uint8Array(uniqueImage()))
    const { service, store } = createIngest({ reviewer: reviewed.reviewer, fetch: fetchImpl, reviewTimeoutMs: 20 })

    const rejected = await service.ingestWebSearch({ candidates: ['https://public.example/rejected.png'], tag: '摸鱼' })
    expect(rejected.added).toHaveLength(0)
    expect(rejected.attempts[0]?.status).toBe('rejected')
    expect(rejected.attempts[0]?.reason).toBe('review_rejected')
    const failed = await service.ingestWebSearch({ candidates: ['https://public.example/failed.png'], tag: '摸鱼' })
    expect(failed.attempts[0]?.reason).toBe('review_failed')
    const timedOut = await service.ingestWebSearch({ candidates: ['https://public.example/timeout.png'], tag: '摸鱼' })
    expect(timedOut.attempts[0]?.reason).toBe('review_timeout')
    expect(store.list()).toHaveLength(0)

    const approved = await service.ingestWebSearch({ candidates: ['https://public.example/approved.png'], tag: '摸鱼' })
    expect(approved.added).toHaveLength(1)
    expect(approved.added[0]?.source).toBe('agent_web')
    expect(approved.added[0]?.tags).toEqual(['摸鱼', '猫猫'])
    const noTags = await service.ingestWebSearch({ candidates: ['https://public.example/notags.png'], tag: '加油' })
    expect(noTags.added).toHaveLength(1)
    expect(noTags.added[0]?.tags).toEqual(['加油'])
    const invalidTags = await service.ingestWebSearch({ candidates: ['https://public.example/invalid.png'] })
    expect(invalidTags.added).toHaveLength(0)
    expect(invalidTags.attempts[0]?.reason).toBe('invalid_tags')
    expect(store.list()).toHaveLength(2)

    const noReviewer = createIngest({ fetch: async () => fakeResponse(new Uint8Array(uniqueImage())) })
    const unreviewed = await noReviewer.service.ingestWebSearch({ candidates: ['https://public.example/no-reviewer.png'], tag: '摸鱼' })
    expect(unreviewed.added).toHaveLength(0)
    expect(unreviewed.attempts[0]?.reason).toBe('reviewer_unavailable')
    expect(noReviewer.store.list()).toHaveLength(0)
  })

  it('deduplicates web candidates before review', async () => {
    const buffer = uniqueImage()
    const reviewed = makeReviewer(() => ({ approved: true, tags: ['摸鱼'] }))
    const fetchImpl: StickerFetch = async () => fakeResponse(new Uint8Array(buffer))
    const { service, store } = createIngest({ reviewer: reviewed.reviewer, fetch: fetchImpl })
    const first = await service.ingestWebSearch({ candidates: ['https://public.example/one.png'], tag: '摸鱼' })
    expect(first.added).toHaveLength(1)
    expect(first.added[0]?.source).toBe('agent_web')
    const second = await service.ingestWebSearch({ candidates: ['https://public.example/two.png'], tag: '摸鱼' })
    expect(second.added).toHaveLength(0)
    expect(second.attempts[0]?.status).toBe('duplicate')
    expect(reviewed.calls).toHaveLength(1)
    expect(store.list()).toHaveLength(1)
  })
})

/* ── StickerIngestService: auto-fill governance ───────────────────────────────────────────────────────────── */

describe('StickerIngestService auto-fill governance', () => {
  it('auto-fills only for owner_private and missing tags, with a per-run cap and per-tag cooldown', async () => {
    const { service, store, fetchSpy } = autoFillService()
    const start = new Date('2026-02-01T00:00:00.000Z')
    const candidates = ['https://public.example/1.png', 'https://public.example/2.png', 'https://public.example/3.png', 'https://public.example/4.png', 'https://public.example/5.png']

    const group = await service.autoFill({ audience: 'group', tag: '摸鱼', candidates, now: start })
    expect(group.allowed).toBe(false)
    expect(group.reason).toBe('not_owner_private')
    expect(group.added).toHaveLength(0)
    expect(fetchSpy).not.toHaveBeenCalled()

    store.addImage({ buffer: uniqueImage(), source: 'user_console', tags: ['开心'] })
    store.addImage({ buffer: uniqueImage(), source: 'user_console', tags: ['开心'] })
    const satisfied = await service.autoFill({ audience: 'owner_private', tag: '开心', candidates, now: start })
    expect(satisfied.allowed).toBe(false)
    expect(satisfied.reason).toBe('tag_satisfied')
    expect(fetchSpy).not.toHaveBeenCalled()

    const t0 = new Date('2026-02-01T01:00:00.000Z')
    const first = await service.autoFill({ audience: 'owner_private', tag: '缺图', candidates: ['https://public.example/c1.png'], now: t0 })
    expect(first.allowed).toBe(true)
    expect(first.added).toHaveLength(1)
    expect(first.added[0]?.source).toBe('agent_auto_fill')
    expect(first.added[0]?.tags).toContain('缺图')
    expect(first.dailyUsed).toBe(1)
    expect(first.cooldownUntil).toBe(new Date(t0.getTime() + STICKER_AUTO_FILL_TAG_COOLDOWN_MS).toISOString())

    const callsAfterFirst = fetchSpy.mock.calls.length
    const cooling = await service.autoFill({
      audience: 'owner_private',
      tag: '缺图',
      candidates: ['https://public.example/c2.png', 'https://public.example/c3.png'],
      now: new Date(t0.getTime() + 60 * 60 * 1000),
    })
    expect(cooling.allowed).toBe(false)
    expect(cooling.reason).toBe('cooldown')
    expect(cooling.added).toHaveLength(0)
    expect(cooling.cooldownUntil).toBe(new Date(t0.getTime() + STICKER_AUTO_FILL_TAG_COOLDOWN_MS).toISOString())
    expect(fetchSpy.mock.calls.length).toBe(callsAfterFirst)

    const afterCooldown = await service.autoFill({
      audience: 'owner_private',
      tag: '缺图',
      candidates: ['https://public.example/c2.png', 'https://public.example/c3.png'],
      count: 2,
      now: new Date(t0.getTime() + STICKER_AUTO_FILL_TAG_COOLDOWN_MS + 1),
    })
    expect(afterCooldown.allowed).toBe(true)
    expect(afterCooldown.added).toHaveLength(2)
    expect(store.list({ tag: '缺图' })).toHaveLength(3)

    const batch = await service.autoFill({
      audience: 'owner_private',
      tag: '摸鱼',
      candidates: ['https://public.example/m1.png', 'https://public.example/m2.png', 'https://public.example/m3.png', 'https://public.example/m4.png', 'https://public.example/m5.png'],
      now: new Date(t0.getTime() + 10 * 60 * 1000),
    })
    expect(batch.allowed).toBe(true)
    expect(batch.added).toHaveLength(3)
    expect(batch.attempts).toHaveLength(3)
    expect(batch.added.every(record => record.source === 'agent_auto_fill' && record.tags.includes('摸鱼'))).toBe(true)
    expect(store.list({ tag: '摸鱼' })).toHaveLength(3)
    expect(store.list({ tag: '开心' })).toHaveLength(2)
  })

  it('caps background auto-fill at 10 stickers per UTC day across tags and resets the next day', async () => {
    const { service, store, fetchSpy } = autoFillService()
    const start = new Date('2026-02-02T00:00:00.000Z')
    for (let index = 0; index < 5; index++) {
      const result = await service.autoFill({
        audience: 'owner_private',
        tag: `缺图${index}`,
        count: 2,
        candidates: [`https://public.example/${index}-a.png`, `https://public.example/${index}-b.png`],
        now: new Date(start.getTime() + index * 60_000),
      })
      expect(result.allowed).toBe(true)
      expect(result.added).toHaveLength(2)
      expect(result.dailyUsed).toBe((index + 1) * 2)
    }
    const blockedAt = new Date(start.getTime() + 10 * 60_000)
    const status = service.autoFillStatus('缺图5', { audience: 'owner_private', now: blockedAt })
    expect(status.allowed).toBe(false)
    expect(status.reason).toBe('daily_limit')
    expect(status.dailyUsed).toBe(STICKER_AUTO_FILL_DAILY_LIMIT)
    expect(status.remainingToday).toBe(0)
    const blocked = await service.autoFill({
      audience: 'owner_private',
      tag: '缺图5',
      count: 2,
      candidates: ['https://public.example/f-a.png', 'https://public.example/f-b.png'],
      now: blockedAt,
    })
    expect(blocked.allowed).toBe(false)
    expect(blocked.reason).toBe('daily_limit')
    expect(blocked.added).toHaveLength(0)
    expect(fetchSpy).toHaveBeenCalledTimes(10)
    expect(store.list()).toHaveLength(10)

    const nextDay = new Date(start.getTime() + 24 * 60 * 60 * 1000)
    const nextStatus = service.autoFillStatus('缺图5', { audience: 'owner_private', now: nextDay })
    expect(nextStatus.allowed).toBe(true)
    expect(nextStatus.dailyUsed).toBe(0)
    expect(nextStatus.cooldownUntil).toBeNull()
  })

  it('does not let background daily limits or cooldowns restrict user-requested agent_web searches', async () => {
    const reviewed = makeReviewer(() => ({ approved: true, tags: ['摸鱼'] }))
    const fetchSpy = vi.fn(async () => fakeResponse(new Uint8Array(uniqueImage())))
    const { service, store } = createIngest({ reviewer: reviewed.reviewer, fetch: fetchSpy as unknown as StickerFetch })
    const candidates = Array.from({ length: 12 }, (_, index) => `https://public.example/web-${index}.png`)
    const result = await service.ingestWebSearch({ candidates, tag: '摸鱼' })
    expect(result.added).toHaveLength(12)
    expect(result.added.every(record => record.source === 'agent_web')).toBe(true)
    expect(store.list({ tag: '摸鱼' })).toHaveLength(12)
    expect(fetchSpy).toHaveBeenCalledTimes(12)

    const status = service.autoFillStatus('新标签', { audience: 'owner_private', now: new Date('2026-02-03T00:00:00.000Z') })
    expect(status.dailyUsed).toBe(0)
    expect(status.allowed).toBe(true)
    expect(status.cooldownUntil).toBeNull()
  })
})
