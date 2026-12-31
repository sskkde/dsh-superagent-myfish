/**
 * Local sticker library (T02): validated image entities and an atomically written metadata index under
 * `<stateDir>/stickers/`. This module depends only on Node built-ins so console HTTP routes and the runtime can share it.
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const STICKER_MIME_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const
export type StickerMime = (typeof STICKER_MIME_TYPES)[number]
export const STICKER_IMAGE_FORMATS = ['png', 'jpg', 'gif', 'webp'] as const
export type StickerImageFormat = (typeof STICKER_IMAGE_FORMATS)[number]
export const STICKER_SOURCES = ['user_console', 'qq_private', 'agent_web', 'agent_auto_fill', 'agent_gen'] as const
export type StickerSource = (typeof STICKER_SOURCES)[number]

/** Preset shorthand tags (D2) shown in the console and offered to the tagging model for reuse. */
export const STICKER_PRESET_TAGS = ['开心', '大笑', '无语', '委屈', '震惊', '赞同', '收到', '摸鱼', '加油', '问号', '晚安', '感谢', '得意', '社恐', '贴贴'] as const
export type StickerPresetTag = (typeof STICKER_PRESET_TAGS)[number]
/** Fallback label for images whose multimodal tagging failed or timed out (never drop an image for a tagging failure). */
export const STICKER_FALLBACK_TAG = '待整理'

export const STICKER_MAX_COUNT = 500
export const STICKER_MAX_IMAGE_BYTES = 5 * 1024 * 1024
export const STICKER_MAX_TOTAL_BYTES = 200 * 1024 * 1024
export const STICKER_MIN_DIMENSION = 32
export const STICKER_MAX_DIMENSION = 4096
export const STICKER_MAX_TAGS = 3
export const STICKER_MAX_TAG_LENGTH = 12
export const STICKER_INDEX_FILE = 'index.json'

/** One stored sticker metadata row; the image bytes live in `<stateDir>/stickers/<id>.<ext>`. */
export interface StickerRecord {
  id: string
  filename: string
  mime: StickerMime
  bytes: number
  sha256: string
  tags: string[]
  source: StickerSource
  createdAt: string
  lastSentAt: string | null
}

/** An image entity together with its metadata record. */
export interface StickerImage {
  record: StickerRecord
  data: Buffer
}

/** Tag aggregation row for console filters and runtime tag lists. */
export interface StickerTagSummary {
  tag: string
  count: number
  preset: boolean
  fallback: boolean
}

export type StickerRejectReason = 'empty' | 'too_large' | 'invalid_format' | 'invalid_dimensions' | 'quota_count' | 'quota_bytes'

export type StickerAddResult =
  | { ok: true; status: 'added'; record: StickerRecord; mergedTags: false }
  | { ok: true; status: 'duplicate'; record: StickerRecord; mergedTags: boolean }
  | { ok: false; reason: StickerRejectReason }

export interface StickerAddInput {
  buffer: Uint8Array
  source: StickerSource
  /** Original upload name; stored sanitized with the detected extension (defaults to a stable stub). */
  filename?: string
  /** Tags to apply on insert, or supplementary tags to merge into an existing record with the same sha256. */
  tags?: readonly string[]
}

export interface StickerStoreOptions {
  /** Controlled DSH state directory; the library lives in `<stateDir>/stickers/`. */
  stateDir: string
  maxCount?: number
  maxImageBytes?: number
  maxTotalBytes?: number
  minDimension?: number
  maxDimension?: number
  now?: () => Date
  /** Injectable RNG in [0, 1) for deterministic tests. */
  random?: () => number
}

export interface StickerPickOptions {
  /** Recently sent sticker ids to avoid while another candidate exists. */
  recentIds?: readonly string[]
  now?: Date
}

export interface StickerImageInfo {
  mime: StickerMime
  extension: StickerImageFormat
  width: number
  height: number
}

export interface StickerValidationOptions {
  maxBytes?: number
  minDimension?: number
  maxDimension?: number
}

export type StickerValidationResult =
  | { ok: true; info: StickerImageInfo; sha256: string }
  | { ok: false; reason: 'empty' | 'too_large' | 'invalid_format' | 'invalid_dimensions' }

interface StickerIndexFile {
  version: 1
  stickers: StickerRecord[]
}

const MIME_EXTENSION: Readonly<Record<StickerMime, StickerImageFormat>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
}

export function stickerExtensionForMime(mime: StickerMime): StickerImageFormat {
  return MIME_EXTENSION[mime]
}

/** Lowercase hex SHA-256 of raw image bytes. */
export function stickerSha256(buffer: Uint8Array): string {
  return createHash('sha256').update(buffer).digest('hex')
}

/** Trim, strip leading `#`, collapse whitespace, bound length and de-duplicate while preserving order. */
export function normalizeStickerTags(input: readonly unknown[] | undefined): string[] {
  const tags: string[] = []
  for (const raw of input ?? []) {
    if (typeof raw !== 'string') continue
    const tag = raw.trim().replace(/^#+/, '').trim().replace(/\s+/g, ' ').slice(0, STICKER_MAX_TAG_LENGTH)
    if (tag.length === 0 || tags.includes(tag)) continue
    tags.push(tag)
  }
  return tags
}

function ascii(buffer: Uint8Array, start: number, length: number): string {
  let text = ''
  for (let index = 0; index < length; index++) text += String.fromCharCode(buffer[start + index] ?? 0)
  return text
}

function u16be(buffer: Uint8Array, offset: number): number {
  return ((buffer[offset] ?? 0) << 8) | (buffer[offset + 1] ?? 0)
}

function u16le(buffer: Uint8Array, offset: number): number {
  return (buffer[offset] ?? 0) | ((buffer[offset + 1] ?? 0) << 8)
}

function u24le(buffer: Uint8Array, offset: number): number {
  return (buffer[offset] ?? 0) | ((buffer[offset + 1] ?? 0) << 8) | ((buffer[offset + 2] ?? 0) << 16)
}

function u32be(buffer: Uint8Array, offset: number): number {
  return (((buffer[offset] ?? 0) << 24) | ((buffer[offset + 1] ?? 0) << 16) | ((buffer[offset + 2] ?? 0) << 8) | (buffer[offset + 3] ?? 0)) >>> 0
}

function u32le(buffer: Uint8Array, offset: number): number {
  return ((buffer[offset] ?? 0) | ((buffer[offset + 1] ?? 0) << 8) | ((buffer[offset + 2] ?? 0) << 16) | ((buffer[offset + 3] ?? 0) << 24)) >>> 0
}

function isJpegSofMarker(marker: number): boolean {
  return (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)
}

function inspectJpeg(buffer: Uint8Array): StickerImageInfo | null {
  let offset = 2
  const length = buffer.length
  while (offset < length) {
    if (buffer[offset] !== 0xff) {
      offset += 1
      continue
    }
    while (offset < length && buffer[offset] === 0xff) offset += 1
    if (offset >= length) return null
    const marker = buffer[offset] ?? 0
    offset += 1
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue
    if (marker === 0xd9 || marker === 0xda) return null
    if (offset + 2 > length) return null
    const segmentLength = u16be(buffer, offset)
    if (segmentLength < 2) return null
    if (isJpegSofMarker(marker)) {
      if (offset + 7 > length) return null
      const height = u16be(buffer, offset + 3)
      const width = u16be(buffer, offset + 5)
      return { mime: 'image/jpeg', extension: 'jpg', width, height }
    }
    offset += segmentLength
  }
  return null
}

function inspectWebp(buffer: Uint8Array): StickerImageInfo | null {
  if (buffer.length < 16) return null
  const chunk = ascii(buffer, 12, 4)
  if (chunk === 'VP8 ') {
    if (buffer.length < 30) return null
    return { mime: 'image/webp', extension: 'webp', width: u16le(buffer, 26) & 0x3fff, height: u16le(buffer, 28) & 0x3fff }
  }
  if (chunk === 'VP8L') {
    if (buffer.length < 25 || buffer[20] !== 0x2f) return null
    const bits = u32le(buffer, 21)
    return { mime: 'image/webp', extension: 'webp', width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
  }
  if (chunk === 'VP8X') {
    if (buffer.length < 30) return null
    return { mime: 'image/webp', extension: 'webp', width: u24le(buffer, 24) + 1, height: u24le(buffer, 27) + 1 }
  }
  return null
}

/** Detect the whitelisted image format and parse its dimensions from magic bytes; null for unsupported or corrupt headers. */
export function inspectStickerImage(buffer: Uint8Array): StickerImageInfo | null {
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
    && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a) {
    if (buffer.length < 24 || ascii(buffer, 12, 4) !== 'IHDR') return null
    return { mime: 'image/png', extension: 'png', width: u32be(buffer, 16), height: u32be(buffer, 20) }
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return inspectJpeg(buffer)
  if (buffer.length >= 6) {
    const header = ascii(buffer, 0, 6)
    if (header === 'GIF87a' || header === 'GIF89a') {
      if (buffer.length < 10) return null
      return { mime: 'image/gif', extension: 'gif', width: u16le(buffer, 6), height: u16le(buffer, 8) }
    }
  }
  if (buffer.length >= 12 && ascii(buffer, 0, 4) === 'RIFF' && ascii(buffer, 8, 4) === 'WEBP') return inspectWebp(buffer)
  return null
}

/** Enforce the single-image size cap, whitelisted magic bytes, parseable dimensions and resolution bounds. */
export function validateStickerImage(buffer: Uint8Array, options: StickerValidationOptions = {}): StickerValidationResult {
  const maxBytes = options.maxBytes ?? STICKER_MAX_IMAGE_BYTES
  const minDimension = options.minDimension ?? STICKER_MIN_DIMENSION
  const maxDimension = options.maxDimension ?? STICKER_MAX_DIMENSION
  if (buffer.byteLength === 0) return { ok: false, reason: 'empty' }
  if (buffer.byteLength > maxBytes) return { ok: false, reason: 'too_large' }
  const info = inspectStickerImage(buffer)
  if (!info) return { ok: false, reason: 'invalid_format' }
  if (!Number.isFinite(info.width) || !Number.isFinite(info.height)
    || info.width < minDimension || info.height < minDimension
    || info.width > maxDimension || info.height > maxDimension) {
    return { ok: false, reason: 'invalid_dimensions' }
  }
  return { ok: true, info, sha256: stickerSha256(buffer) }
}

function sanitizeStickerFilename(raw: string | undefined, id: string, extension: StickerImageFormat): string {
  const leaf = (raw ?? '').replace(/\\/g, '/').split('/').pop() ?? ''
  const stem = leaf.replace(/\.[A-Za-z0-9]{1,8}$/, '')
  const cleaned = stem.replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, '').replace(/\s+/g, ' ').replace(/^\.+|\.+$/g, '').trim().slice(0, 80)
  const base = cleaned.length > 0 ? cleaned : `sticker-${id.slice(0, 8)}`
  return `${base}.${extension}`
}

function cloneRecord(record: StickerRecord): StickerRecord {
  return { ...record, tags: [...record.tags] }
}

function isStickerRecord(value: unknown): value is StickerRecord {
  if (value === null || typeof value !== 'object') return false
  const raw = value as Record<string, unknown>
  return typeof raw.id === 'string'
    && typeof raw.filename === 'string'
    && typeof raw.mime === 'string' && (STICKER_MIME_TYPES as readonly string[]).includes(raw.mime)
    && typeof raw.bytes === 'number' && Number.isFinite(raw.bytes)
    && typeof raw.sha256 === 'string'
    && Array.isArray(raw.tags) && raw.tags.every(tag => typeof tag === 'string')
    && typeof raw.source === 'string' && (STICKER_SOURCES as readonly string[]).includes(raw.source)
    && typeof raw.createdAt === 'string'
    && (raw.lastSentAt === null || typeof raw.lastSentAt === 'string')
}

/** Local sticker library rooted at `<stateDir>/stickers/` with a single atomically written `index.json`. */
export class StickerStore {
  readonly stateDir: string
  readonly stickersDir: string
  readonly indexPath: string
  readonly #maxCount: number
  readonly #maxImageBytes: number
  readonly #maxTotalBytes: number
  readonly #minDimension: number
  readonly #maxDimension: number
  readonly #now: () => Date
  readonly #random: () => number
  #records: StickerRecord[] | undefined

  constructor(options: StickerStoreOptions | string) {
    const opts: StickerStoreOptions = typeof options === 'string' ? { stateDir: options } : options
    this.stateDir = opts.stateDir
    this.stickersDir = join(this.stateDir, 'stickers')
    this.indexPath = join(this.stickersDir, STICKER_INDEX_FILE)
    this.#maxCount = opts.maxCount ?? STICKER_MAX_COUNT
    this.#maxImageBytes = opts.maxImageBytes ?? STICKER_MAX_IMAGE_BYTES
    this.#maxTotalBytes = opts.maxTotalBytes ?? STICKER_MAX_TOTAL_BYTES
    this.#minDimension = opts.minDimension ?? STICKER_MIN_DIMENSION
    this.#maxDimension = opts.maxDimension ?? STICKER_MAX_DIMENSION
    this.#now = opts.now ?? (() => new Date())
    this.#random = opts.random ?? Math.random
    this.#records = undefined
  }

  #load(): StickerRecord[] {
    if (this.#records) return this.#records
    let records: StickerRecord[] = []
    if (existsSync(this.indexPath)) {
      let parsed: unknown
      try {
        parsed = JSON.parse(readFileSync(this.indexPath, 'utf8'))
      } catch {
        throw new Error('Invalid sticker index')
      }
      if (parsed === null || typeof parsed !== 'object' || !Array.isArray((parsed as { stickers?: unknown }).stickers)
        || !(parsed as { stickers: unknown[] }).stickers.every(isStickerRecord)) {
        throw new Error('Invalid sticker index')
      }
      records = (parsed as StickerIndexFile).stickers.map(cloneRecord)
    }
    this.#records = records
    return records
  }

  #save(records: StickerRecord[]): void {
    mkdirSync(this.stickersDir, { recursive: true, mode: 0o700 })
    const file: StickerIndexFile = { version: 1, stickers: records }
    const temp = join(this.stickersDir, `.${STICKER_INDEX_FILE}-${randomUUID()}.tmp`)
    writeFileSync(temp, `${JSON.stringify(file, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    renameSync(temp, this.indexPath)
  }

  #imagePath(record: StickerRecord): string {
    return join(this.stickersDir, `${record.id}.${stickerExtensionForMime(record.mime)}`)
  }

  /** Validate and store one image; identical sha256 content is never written twice and merges supplementary tags. */
  addImage(input: StickerAddInput): StickerAddResult {
    const validation = validateStickerImage(input.buffer, {
      maxBytes: this.#maxImageBytes,
      minDimension: this.#minDimension,
      maxDimension: this.#maxDimension,
    })
    if (!validation.ok) return { ok: false, reason: validation.reason }
    const records = this.#load()
    const tags = normalizeStickerTags(input.tags)
    const duplicate = records.find(record => record.sha256 === validation.sha256)
    if (duplicate) {
      let mergedTags = false
      for (const tag of tags) {
        if (!duplicate.tags.includes(tag)) {
          duplicate.tags.push(tag)
          mergedTags = true
        }
      }
      if (mergedTags) this.#save(records)
      return { ok: true, status: 'duplicate', record: cloneRecord(duplicate), mergedTags }
    }
    if (records.length >= this.#maxCount) return { ok: false, reason: 'quota_count' }
    const totalBytes = records.reduce((sum, record) => sum + record.bytes, 0)
    if (totalBytes + input.buffer.byteLength > this.#maxTotalBytes) return { ok: false, reason: 'quota_bytes' }

    const info = validation.info
    const id = randomUUID()
    const record: StickerRecord = {
      id,
      filename: sanitizeStickerFilename(input.filename, id, info.extension),
      mime: info.mime,
      bytes: input.buffer.byteLength,
      sha256: validation.sha256,
      tags: tags.length > 0 ? tags : [STICKER_FALLBACK_TAG],
      source: input.source,
      createdAt: this.#now().toISOString(),
      lastSentAt: null,
    }
    mkdirSync(this.stickersDir, { recursive: true, mode: 0o700 })
    const imagePath = join(this.stickersDir, `${id}.${info.extension}`)
    const tempImage = join(this.stickersDir, `.image-${id}.tmp`)
    writeFileSync(tempImage, Buffer.from(input.buffer), { mode: 0o600 })
    renameSync(tempImage, imagePath)
    records.unshift(record)
    try {
      this.#save(records)
    } catch (error) {
      records.shift()
      rmSync(imagePath, { force: true })
      throw error
    }
    return { ok: true, status: 'added', record: cloneRecord(record), mergedTags: false }
  }

  /** Find an existing record by content sha256 (used to skip duplicate downloads before calling the model). */
  findBySha256(sha256: string): StickerRecord | null {
    const found = this.#load().find(record => record.sha256 === sha256)
    return found ? cloneRecord(found) : null
  }

  /** List records newest first, optionally filtered by tag. Returns copies; callers cannot mutate the index. */
  list(filter: { tag?: string } = {}): StickerRecord[] {
    const tag = filter.tag?.trim()
    return this.#load()
      .filter(record => tag === undefined || tag === '' || record.tags.includes(tag))
      .map(cloneRecord)
  }

  /** All preset tags (zero counts included), the fallback tag, and any custom tags currently in use. */
  listTagsWithCounts(): StickerTagSummary[] {
    const counts = new Map<string, number>()
    for (const record of this.#load()) {
      for (const tag of record.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1)
    }
    const summaries: StickerTagSummary[] = []
    const known = new Set<string>()
    for (const tag of STICKER_PRESET_TAGS) {
      known.add(tag)
      summaries.push({ tag, count: counts.get(tag) ?? 0, preset: true, fallback: false })
    }
    known.add(STICKER_FALLBACK_TAG)
    summaries.push({ tag: STICKER_FALLBACK_TAG, count: counts.get(STICKER_FALLBACK_TAG) ?? 0, preset: false, fallback: true })
    const custom = [...counts.entries()].filter(([tag]) => !known.has(tag)).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    for (const [tag, count] of custom) summaries.push({ tag, count, preset: false, fallback: false })
    return summaries
  }

  /** Tag names with at least one sticker, in canonical preset-first order. */
  listAvailableTags(): string[] {
    return this.listTagsWithCounts().filter(summary => summary.count > 0).map(summary => summary.tag)
  }

  /** Read one image entity and its record; null when the id is unknown or the image file is missing. */
  readImage(id: string): StickerImage | null {
    const record = this.#load().find(item => item.id === id)
    if (!record) return null
    const imagePath = this.#imagePath(record)
    if (!existsSync(imagePath)) return null
    return { record: cloneRecord(record), data: readFileSync(imagePath) }
  }

  /** Replace all tags on a record (normalized; empty becomes the fallback tag). Returns null for an unknown id. */
  updateTags(id: string, tags: readonly string[]): StickerRecord | null {
    const records = this.#load()
    const record = records.find(item => item.id === id)
    if (!record) return null
    const normalized = normalizeStickerTags(tags)
    record.tags = normalized.length > 0 ? normalized : [STICKER_FALLBACK_TAG]
    this.#save(records)
    return cloneRecord(record)
  }

  /** Delete a record and its image file; false when the id is unknown. */
  remove(id: string): boolean {
    const records = this.#load()
    const index = records.findIndex(item => item.id === id)
    if (index < 0) return false
    const [removed] = records.splice(index, 1)
    if (!removed) return false
    try {
      this.#save(records)
    } catch (error) {
      records.splice(index, 0, removed)
      throw error
    }
    try {
      unlinkSync(this.#imagePath(removed))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    return true
  }

  /**
   * Pick a random sticker carrying `tag` and stamp its `lastSentAt`.
   * When at least two candidates exist, recently sent ids are excluded as long as another candidate remains; if every
   * candidate was sent recently, the most recently sent one is still excluded so two images never repeat back-to-back.
   * A lone candidate may repeat. Returns null for an unknown or empty tag.
   */
  pickRandomByTag(tag: string, options: StickerPickOptions = {}): StickerRecord | null {
    const key = tag.trim()
    if (key === '') return null
    const records = this.#load()
    let candidates = records.filter(record => record.tags.includes(key))
    if (candidates.length === 0) return null
    if (candidates.length >= 2 && options.recentIds && options.recentIds.length > 0) {
      const recent = new Set(options.recentIds)
      const fresh = candidates.filter(record => !recent.has(record.id))
      if (fresh.length > 0) {
        candidates = fresh
      } else {
        // Every candidate is recent: never immediately repeat the last one sent. `recentIds` is ordered oldest -> newest
        // (MRU at the end), so scan backwards for the newest candidate in it; fall back to the newest `lastSentAt`.
        let latestId: string | undefined
        for (let index = options.recentIds.length - 1; index >= 0; index -= 1) {
          const id = options.recentIds[index]
          if (id !== undefined && candidates.some(record => record.id === id)) {
            latestId = id
            break
          }
        }
        if (latestId === undefined) {
          let latest: StickerRecord | undefined
          for (const record of candidates) {
            if (record.lastSentAt === null) continue
            if (latest === undefined || record.lastSentAt > (latest.lastSentAt ?? '')) latest = record
          }
          latestId = latest?.id
        }
        if (latestId !== undefined) {
          const withoutLatest = candidates.filter(record => record.id !== latestId)
          if (withoutLatest.length > 0) candidates = withoutLatest
        }
      }
    }
    const roll = this.#random()
    const bounded = Number.isFinite(roll) ? Math.min(Math.max(roll, 0), 0.999999999) : 0
    const chosen = candidates[Math.floor(bounded * candidates.length)] ?? candidates[0]
    if (!chosen) return null
    chosen.lastSentAt = (options.now ?? this.#now()).toISOString()
    this.#save(records)
    return cloneRecord(chosen)
  }
}
