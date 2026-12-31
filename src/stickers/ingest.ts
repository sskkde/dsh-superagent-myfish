/**
 * Sticker ingestion (T02): SSRF-safe HTTPS image download, whitelisted image validation, injectable multimodal
 * review/tagging, web quality gating, the background auto-fill governance ledger, and the reserved `agent_gen` entry.
 * All external effects (fetch, DNS, reviewer, clock) are injectable so tests stay offline.
 */
import { randomUUID } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { join } from 'node:path'
import {
  STICKER_FALLBACK_TAG,
  STICKER_MAX_IMAGE_BYTES,
  STICKER_MAX_TAGS,
  STICKER_PRESET_TAGS,
  normalizeStickerTags,
  validateStickerImage,
  type StickerImage,
  type StickerMime,
  type StickerRecord,
  type StickerRejectReason,
  type StickerSource,
  type StickerStore,
  type StickerTagSummary,
} from './store.ts'

export const STICKER_REVIEW_TIMEOUT_MS = 10_000
export const STICKER_DOWNLOAD_TIMEOUT_MS = 15_000
export const STICKER_MAX_REDIRECTS = 5
export const STICKER_AUTO_FILL_DAILY_LIMIT = 10
export const STICKER_AUTO_FILL_TAG_COOLDOWN_MS = 6 * 60 * 60 * 1000
export const STICKER_AUTO_FILL_MIN_TAG_COUNT = 2
export const STICKER_AUTO_FILL_MAX_PER_RUN = 3
export const STICKER_AUTO_FILL_LEDGER_FILE = 'auto-fill-ledger.json'

/* ── review seam ──────────────────────────────────────────────────────────────────────────────────────────── */

export type StickerReviewMode = 'tag' | 'quality'

/** What the injected multimodal reviewer receives. `mode: 'tag'` asks for 1–3 tags and never drops the image; `mode: 'quality'` asks whether a web candidate is a suitable chat sticker. */
export interface StickerVisionReviewRequest {
  readonly image: Buffer
  readonly mime: StickerMime
  readonly width: number
  readonly height: number
  readonly sha256: string
  readonly source: StickerSource
  readonly mode: StickerReviewMode
  /** Existing preset and in-use custom tags; the model should prefer reusing these. */
  readonly existingTags: readonly string[]
  /** Caller hints and, for web quality checks, the target tag. */
  readonly suggestedTags: readonly string[]
  /** Target label for quality mode, when the image was fetched for a tag. */
  readonly targetTag?: string
  /** Generation prompt summary for `agent_gen` images, when available. */
  readonly promptSummary?: string
  /** Aborted when the review deadline or the caller's signal fires. */
  readonly signal: AbortSignal
}

export interface StickerVisionReview {
  /** Required for quality mode: true only for a suitable chat sticker with no obvious ads or broken content that fits the target tag. */
  readonly approved?: boolean
  /** 1–3 concise Chinese tags; may reuse `existingTags`. */
  readonly tags?: readonly string[]
}

/** Injectable multimodal reviewer; production wires it to Dialogue's lightweight vision model. */
export interface StickerVisionReviewer {
  reviewImage(request: StickerVisionReviewRequest): Promise<StickerVisionReview>
}

/* ── injectable network seams ─────────────────────────────────────────────────────────────────────────────── */

export type StickerFetch = (url: string, init: { redirect: 'manual'; signal: AbortSignal }) => Promise<Response>
export type StickerHostResolver = (hostname: string) => Promise<readonly string[]>

const defaultFetch: StickerFetch = (url, init) => fetch(url, init)

async function defaultResolveHost(hostname: string): Promise<string[]> {
  const results = await lookup(hostname, { all: true, verbatim: true })
  return results.map(entry => entry.address)
}

export interface StickerIngestServiceOptions {
  store: StickerStore
  /** Omitted or null means tag-mode ingestion falls back to `待整理` and web quality checks fail closed. */
  reviewer?: StickerVisionReviewer | null
  fetch?: StickerFetch
  resolveHost?: StickerHostResolver
  now?: () => Date
  maxImageBytes?: number
  downloadTimeoutMs?: number
  reviewTimeoutMs?: number
  maxRedirects?: number
  dailyAutoFillLimit?: number
  autoFillCooldownMs?: number
  autoFillMinTagCount?: number
  autoFillMaxPerRun?: number
}

/* ── result types ─────────────────────────────────────────────────────────────────────────────────────────── */

export type StickerDownloadRejectReason = 'invalid_url' | 'https_required' | 'blocked_address' | 'dns_failed' | 'too_many_redirects' | 'download_failed' | 'download_timeout' | 'download_too_large'
export type StickerIngestRejectReason = StickerRejectReason | StickerDownloadRejectReason | 'invalid_tags' | 'reviewer_unavailable' | 'review_failed' | 'review_timeout' | 'review_rejected'

export type StickerDownloadResult =
  | { ok: true; buffer: Buffer; finalUrl: string; contentType: string | null }
  | { ok: false; reason: StickerIngestRejectReason }

export type StickerIngestResult =
  | { ok: true; status: 'added' | 'duplicate'; record: StickerRecord; tagsApplied: string[]; fallbackUsed: boolean }
  | { ok: false; reason: StickerIngestRejectReason }

export interface StickerIngestAttempt {
  url: string
  status: 'added' | 'duplicate' | 'rejected'
  reason?: StickerIngestRejectReason
  record?: StickerRecord
  fallbackUsed?: boolean
}

export interface StickerWebSearchResult {
  added: StickerRecord[]
  attempts: StickerIngestAttempt[]
}

export interface StickerWebCandidate {
  url: string
  suggestedTags?: readonly string[]
}

export type StickerWebCandidateInput = string | StickerWebCandidate

export interface StickerWebSearchInput {
  candidates: readonly StickerWebCandidateInput[]
  /** Target tag the images were searched for; enforced in the stored tags. */
  tag?: string
  signal?: AbortSignal
}

export type StickerAutoFillRejectReason = 'invalid_tag' | 'not_owner_private' | 'tag_satisfied' | 'daily_limit' | 'cooldown'

export interface StickerAutoFillStatus {
  allowed: boolean
  reason?: StickerAutoFillRejectReason
  tag: string
  tagCount: number
  dailyUsed: number
  dailyLimit: number
  remainingToday: number
  cooldownUntil: string | null
}

export interface StickerAutoFillResult extends StickerAutoFillStatus {
  added: StickerRecord[]
  attempts: StickerIngestAttempt[]
}

export interface StickerAutoFillInput {
  /** Only `'owner_private'` may start a background auto-fill; every other audience is refused. */
  audience: string
  tag: string
  candidates: readonly StickerWebCandidateInput[]
  /** Optional desired batch size; clamped to 1..`autoFillMaxPerRun` and the remaining daily budget (2–3 normally). */
  count?: number
  now?: Date
  signal?: AbortSignal
}

export interface StickerDownloadOptions {
  signal?: AbortSignal
  timeoutMs?: number
}

/* ── SSRF-safe address and URL checks ─────────────────────────────────────────────────────────────────────── */

export function isPrivateOrReservedAddress(address: string): boolean {
  let literal = address.trim()
  if (literal.startsWith('[') && literal.endsWith(']')) literal = literal.slice(1, -1)
  const family = isIP(literal)
  if (family === 4) return isBlockedIPv4(literal)
  if (family === 6) return isBlockedIPv6(literal)
  return true
}

function isBlockedIPv4(address: string): boolean {
  const parts = address.split('.').map(part => Number(part))
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return true
  const [a = 0, b = 0, c = 0] = parts
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a === 198 && b === 51 && c === 100) return true
  if (a === 203 && b === 0 && c === 113) return true
  if (a >= 224) return true
  return false
}

function parseIPv6Hextets(address: string): number[] | null {
  let text = address.toLowerCase()
  const zone = text.indexOf('%')
  if (zone >= 0) text = text.slice(0, zone)
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1)
  const lastColon = text.lastIndexOf(':')
  if (lastColon >= 0 && text.includes('.', lastColon)) {
    const v4 = text.slice(lastColon + 1)
    if (isIP(v4) !== 4) return null
    const octets = v4.split('.').map(part => Number(part))
    const high = ((octets[0] ?? 0) << 8) | (octets[1] ?? 0)
    const low = ((octets[2] ?? 0) << 8) | (octets[3] ?? 0)
    text = `${text.slice(0, lastColon + 1)}${high.toString(16)}:${low.toString(16)}`
  }
  const doubleColon = text.indexOf('::')
  if (doubleColon >= 0 && doubleColon !== text.lastIndexOf('::')) return null
  const headText = doubleColon >= 0 ? text.slice(0, doubleColon) : text
  const tailText = doubleColon >= 0 ? text.slice(doubleColon + 2) : null
  const head = headText === '' ? [] : headText.split(':')
  const tail = tailText === null || tailText === '' ? [] : tailText.split(':')
  let groups: string[]
  if (tailText === null) {
    if (head.length !== 8) return null
    groups = head
  } else {
    const missing = 8 - head.length - tail.length
    if (missing < 1) return null
    groups = [...head, ...Array.from({ length: missing }, () => '0'), ...tail]
  }
  if (groups.length !== 8) return null
  const hextets: number[] = []
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null
    hextets.push(Number.parseInt(group, 16))
  }
  return hextets
}

function isBlockedIPv6(address: string): boolean {
  const hextets = parseIPv6Hextets(address)
  if (!hextets) return true
  const [h0 = 0, h1 = 0, h2 = 0, h3 = 0, h4 = 0, h5 = 0, h6 = 0, h7 = 0] = hextets
  // IPv4-mapped (::ffff:0:0/96) and IPv4-compatible (::/96) addresses follow the embedded IPv4 policy.
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && (h5 === 0 || h5 === 0xffff)) {
    return isBlockedIPv4(`${h6 >> 8}.${h6 & 0xff}.${h7 >> 8}.${h7 & 0xff}`)
  }
  // NAT64 (64:ff9b::/96) likewise.
  if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    return isBlockedIPv4(`${h6 >> 8}.${h6 & 0xff}.${h7 >> 8}.${h7 & 0xff}`)
  }
  if (h0 === 0) return true
  if ((h0 & 0xfe00) === 0xfc00) return true
  if ((h0 & 0xffc0) === 0xfe80) return true
  if ((h0 & 0xff00) === 0xff00) return true
  if ((h0 & 0xe000) !== 0x2000) return true
  if (h0 === 0x2001 && h1 === 0x0db8) return true
  return false
}

function normalizeHostname(raw: string): string {
  let hostname = raw.trim().toLowerCase()
  if (hostname.startsWith('[') && hostname.endsWith(']')) hostname = hostname.slice(1, -1)
  if (hostname.endsWith('.')) hostname = hostname.slice(0, -1)
  return hostname
}

function isBlockedHostname(hostname: string): boolean {
  return hostname === 'localhost'
    || hostname.endsWith('.localhost')
    || hostname === 'metadata.google.internal'
    || hostname === 'metadata'
    || hostname.endsWith('.local')
}

/* ── bounded body and deadline helpers ────────────────────────────────────────────────────────────────────── */

const DEADLINE_TIMEOUT = Symbol('sticker-deadline-timeout')
const DEADLINE_ABORTED = Symbol('sticker-deadline-aborted')

async function withDeadline<T>(
  timeoutMs: number,
  external: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; timedOut: boolean }> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  let rejectStop: (reason: unknown) => void = () => {}
  const stop = new Promise<never>((_, reject) => { rejectStop = reject })
  const trigger = (timedOut: boolean) => {
    controller.abort()
    rejectStop(timedOut ? DEADLINE_TIMEOUT : DEADLINE_ABORTED)
  }
  timer = setTimeout(() => trigger(true), Math.max(0, timeoutMs))
  if (external) {
    if (external.aborted) trigger(false)
    else {
      onAbort = () => trigger(false)
      external.addEventListener('abort', onAbort, { once: true })
    }
  }
  try {
    const value = await Promise.race([run(controller.signal), stop])
    return { ok: true, value }
  } catch (error) {
    if (error === DEADLINE_TIMEOUT) return { ok: false, timedOut: true }
    if (error === DEADLINE_ABORTED) return { ok: false, timedOut: false }
    throw error
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (external && onAbort) external.removeEventListener('abort', onAbort)
  }
}

async function readLimitedBody(response: Response, maxBytes: number): Promise<{ ok: true; buffer: Buffer } | { ok: false; reason: 'download_too_large' | 'download_failed' }> {
  const declared = response.headers.get('content-length')
  if (declared !== null && declared.trim() !== '') {
    const length = Number(declared)
    if (Number.isFinite(length) && length > maxBytes) {
      if (response.body) {
        try { await response.body.cancel() } catch { /* already closed */ }
      }
      return { ok: false, reason: 'download_too_large' }
    }
  }
  const body = response.body
  if (!body) {
    let array: ArrayBuffer
    try {
      array = await response.arrayBuffer()
    } catch {
      return { ok: false, reason: 'download_failed' }
    }
    if (array.byteLength > maxBytes) return { ok: false, reason: 'download_too_large' }
    return { ok: true, buffer: Buffer.from(new Uint8Array(array)) }
  }
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const step = await reader.read()
      if (step.done) break
      const value = step.value
      if (value && value.byteLength > 0) {
        total += value.byteLength
        if (total > maxBytes) {
          try { await reader.cancel() } catch { /* already closed */ }
          return { ok: false, reason: 'download_too_large' }
        }
        chunks.push(value)
      }
    }
  } catch {
    try { await reader.cancel() } catch { /* already closed */ }
    return { ok: false, reason: 'download_failed' }
  }
  return { ok: true, buffer: Buffer.concat(chunks, total) }
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308
}

function cancelResponseBody(response: Response): void {
  if (!response.body) return
  try {
    void response.body.cancel().catch(() => {})
  } catch {
    // The body was already consumed or closed.
  }
}

function filenameFromUrl(raw: string): string | undefined {
  try {
    const leaf = new URL(raw).pathname.split('/').pop() ?? ''
    if (leaf === '') return undefined
    try { return decodeURIComponent(leaf) } catch { return leaf }
  } catch {
    return undefined
  }
}

function normalizeCandidates(candidates: readonly StickerWebCandidateInput[]): StickerWebCandidate[] {
  return candidates.map(candidate => (typeof candidate === 'string' ? { url: candidate } : candidate))
}

/* ── auto-fill ledger ─────────────────────────────────────────────────────────────────────────────────────── */

interface AutoFillLedger {
  version: 1
  days: Record<string, number>
  tagCooldowns: Record<string, string>
}

function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10)
}

interface StickerReviewInput {
  image: Buffer
  mime: StickerMime
  width: number
  height: number
  sha256: string
  source: StickerSource
  mode: StickerReviewMode
  suggestedTags: readonly string[]
  targetTag?: string
  promptSummary?: string
  signal?: AbortSignal
}

type StickerReviewOutcome =
  | { ok: true; value: StickerVisionReview }
  | { ok: false; reason: 'reviewer_unavailable' | 'review_failed' | 'review_timeout' }

/** Sticker ingestion service shared by the runtime, console, and background auto-fill. */
export class StickerIngestService {
  readonly store: StickerStore
  readonly #reviewer: StickerVisionReviewer | undefined
  readonly #fetch: StickerFetch
  readonly #resolveHost: StickerHostResolver
  readonly #now: () => Date
  readonly #maxImageBytes: number
  readonly #downloadTimeoutMs: number
  readonly #reviewTimeoutMs: number
  readonly #maxRedirects: number
  readonly #dailyAutoFillLimit: number
  readonly #autoFillCooldownMs: number
  readonly #autoFillMinTagCount: number
  readonly #autoFillMaxPerRun: number
  readonly #ledgerPath: string
  #autoFillTail: Promise<void> = Promise.resolve()

  constructor(options: StickerIngestServiceOptions) {
    this.store = options.store
    this.#ledgerPath = join(options.store.stickersDir, STICKER_AUTO_FILL_LEDGER_FILE)
    this.#reviewer = options.reviewer ?? undefined
    this.#fetch = options.fetch ?? defaultFetch
    this.#resolveHost = options.resolveHost ?? defaultResolveHost
    this.#now = options.now ?? (() => new Date())
    this.#maxImageBytes = options.maxImageBytes ?? STICKER_MAX_IMAGE_BYTES
    this.#downloadTimeoutMs = options.downloadTimeoutMs ?? STICKER_DOWNLOAD_TIMEOUT_MS
    this.#reviewTimeoutMs = options.reviewTimeoutMs ?? STICKER_REVIEW_TIMEOUT_MS
    this.#maxRedirects = options.maxRedirects ?? STICKER_MAX_REDIRECTS
    this.#dailyAutoFillLimit = options.dailyAutoFillLimit ?? STICKER_AUTO_FILL_DAILY_LIMIT
    this.#autoFillCooldownMs = options.autoFillCooldownMs ?? STICKER_AUTO_FILL_TAG_COOLDOWN_MS
    this.#autoFillMinTagCount = options.autoFillMinTagCount ?? STICKER_AUTO_FILL_MIN_TAG_COUNT
    this.#autoFillMaxPerRun = options.autoFillMaxPerRun ?? STICKER_AUTO_FILL_MAX_PER_RUN
  }

  /* ── public ingestion entry points ─────────────────────────────────────────────────────────────────────── */

  /** Download one remote image through the SSRF-safe pipeline (no magic/size validation beyond the byte cap). */
  async downloadImage(url: string, options: StickerDownloadOptions = {}): Promise<StickerDownloadResult> {
    const timeoutMs = options.timeoutMs ?? this.#downloadTimeoutMs
    try {
      const outcome = await withDeadline(timeoutMs, options.signal, async signal => await this.#download(url, signal))
      if (!outcome.ok) return { ok: false, reason: outcome.timedOut ? 'download_timeout' : 'download_failed' }
      return outcome.value
    } catch {
      return { ok: false, reason: 'download_failed' }
    }
  }

  /** Master-private chat image: validate, auto-tag (existing tags first, 1–3, fallback `待整理`), deduplicate and store. */
  async ingestFromPrivateChat(input: { buffer: Uint8Array; filename?: string; signal?: AbortSignal }): Promise<StickerIngestResult> {
    return await this.#ingestTagged({ buffer: input.buffer, source: 'qq_private', filename: input.filename, suggestedTags: [], signal: input.signal })
  }

  /** Console upload: explicit tags bypass the model; without tags the same auto-tagging/fallback path applies. */
  async ingestFromConsole(input: { buffer: Uint8Array; filename?: string; tags?: readonly string[]; signal?: AbortSignal }): Promise<StickerIngestResult> {
    return await this.#ingestTagged({
      buffer: input.buffer,
      source: 'user_console',
      filename: input.filename,
      explicitTags: input.tags,
      suggestedTags: [],
      signal: input.signal,
    })
  }

  /** Reserved generation entry (D1): always writes `source: 'agent_gen'` through the full validation/dedup/quota path. */
  async ingestGeneratedSticker(input: { buffer: Uint8Array; suggestedTags?: readonly string[]; promptSummary?: string; filename?: string; signal?: AbortSignal }): Promise<StickerIngestResult> {
    return await this.#ingestTagged({
      buffer: input.buffer,
      source: 'agent_gen',
      filename: input.filename,
      suggestedTags: input.suggestedTags ?? [],
      promptSummary: input.promptSummary,
      signal: input.signal,
    })
  }

  /**
   * User-requested web search ingestion (`source: 'agent_web'`). Bypasses the background auto-fill daily cap and tag
   * cooldown; every candidate still goes through SSRF checks, magic/resolution/size validation, dedup, vision quality
   * review, and the store's 500-image / 200 MiB quotas.
   */
  async ingestWebSearch(input: StickerWebSearchInput): Promise<StickerWebSearchResult> {
    const candidates = normalizeCandidates(input.candidates)
    const targetTag = input.tag ? normalizeStickerTags([input.tag])[0] : undefined
    const added: StickerRecord[] = []
    const attempts: StickerIngestAttempt[] = []
    for (const candidate of candidates) {
      const attempt = await this.#ingestRemote({
        url: candidate.url,
        source: 'agent_web',
        targetTag,
        suggestedTags: candidate.suggestedTags ?? [],
        signal: input.signal,
      })
      attempts.push(attempt)
      if (attempt.status === 'added' && attempt.record) added.push(attempt.record)
    }
    return { added, attempts }
  }

  /** Inspect the auto-fill gate for a tag without mutating the ledger. Defaults to the owner-private path. */
  autoFillStatus(tag: string, options: { audience?: string; now?: Date } = {}): StickerAutoFillStatus {
    const at = options.now ?? this.#now()
    const normalized = normalizeStickerTags([tag])[0] ?? ''
    const ledger = this.#loadLedger()
    return this.#statusFor(normalized, options.audience ?? 'owner_private', at, ledger)
  }

  /**
   * Background auto-fill governance (D6): only `owner_private`, only while the target tag has fewer than 2 images,
   * at most 3 additions per run, at most 10 per UTC day, and one attempt per tag per 6-hour cooldown. Runs are
   * serialized so concurrent triggers cannot exceed the daily hard cap. Only successfully added images count toward
   * the daily budget; a run that actually attempted candidates starts the tag cooldown even if none passed review.
   */
  async autoFill(input: StickerAutoFillInput): Promise<StickerAutoFillResult> {
    return await this.#serializeAutoFill(async () => {
      const at = input.now ?? this.#now()
      const tag = normalizeStickerTags([input.tag])[0] ?? ''
      const ledger = this.#loadLedger()
      const status = this.#statusFor(tag, input.audience, at, ledger)
      if (!status.allowed) return { ...status, added: [], attempts: [] }
      const candidates = normalizeCandidates(input.candidates)
      if (candidates.length === 0) return { ...status, added: [], attempts: [] }
      const requested = input.count === undefined ? this.#autoFillMaxPerRun : Math.floor(input.count)
      const runLimit = Math.min(this.#autoFillMaxPerRun, Math.max(1, requested), status.remainingToday)
      const added: StickerRecord[] = []
      const attempts: StickerIngestAttempt[] = []
      for (const candidate of candidates) {
        if (added.length >= runLimit) break
        const attempt = await this.#ingestRemote({
          url: candidate.url,
          source: 'agent_auto_fill',
          targetTag: tag,
          suggestedTags: candidate.suggestedTags ?? [],
          signal: input.signal,
        })
        attempts.push(attempt)
        if (attempt.status === 'added' && attempt.record) added.push(attempt.record)
      }
      if (added.length > 0) {
        const day = utcDay(at)
        ledger.days[day] = (ledger.days[day] ?? 0) + added.length
      }
      if (attempts.length > 0) ledger.tagCooldowns[tag] = at.toISOString()
      if (added.length > 0 || attempts.length > 0) this.#saveLedger(ledger)
      const dailyUsed = ledger.days[utcDay(at)] ?? 0
      return {
        allowed: true,
        tag,
        tagCount: this.store.list({ tag }).length,
        dailyUsed,
        dailyLimit: this.#dailyAutoFillLimit,
        remainingToday: Math.max(0, this.#dailyAutoFillLimit - dailyUsed),
        cooldownUntil: attempts.length > 0 ? new Date(at.getTime() + this.#autoFillCooldownMs).toISOString() : null,
        added,
        attempts,
      }
    })
  }

  /* ── local buffer ingestion ─────────────────────────────────────────────────────────────────────────────── */

  async #ingestTagged(input: {
    buffer: Uint8Array
    source: StickerSource
    filename?: string
    explicitTags?: readonly string[]
    suggestedTags: readonly string[]
    promptSummary?: string
    signal?: AbortSignal
  }): Promise<StickerIngestResult> {
    const validation = validateStickerImage(input.buffer, { maxBytes: this.#maxImageBytes })
    if (!validation.ok) return { ok: false, reason: validation.reason }
    const explicit = normalizeStickerTags(input.explicitTags)
    const existing = this.store.findBySha256(validation.sha256)
    if (existing) {
      if (explicit.length > 0) {
        const merged = this.store.addImage({ buffer: input.buffer, source: input.source, filename: input.filename, tags: explicit })
        if (merged.ok) return { ok: true, status: 'duplicate', record: merged.record, tagsApplied: merged.record.tags, fallbackUsed: false }
        return { ok: false, reason: merged.reason }
      }
      return { ok: true, status: 'duplicate', record: existing, tagsApplied: existing.tags, fallbackUsed: false }
    }
    let tags: string[]
    let fallbackUsed = false
    if (explicit.length > 0) {
      tags = explicit
    } else {
      const reviewed = await this.#review({
        image: Buffer.from(input.buffer),
        mime: validation.info.mime,
        width: validation.info.width,
        height: validation.info.height,
        sha256: validation.sha256,
        source: input.source,
        mode: 'tag',
        suggestedTags: input.suggestedTags,
        promptSummary: input.promptSummary,
        signal: input.signal,
      })
      const reviewedTags = reviewed.ok ? normalizeStickerTags(reviewed.value.tags).slice(0, STICKER_MAX_TAGS) : []
      if (reviewedTags.length > 0) {
        tags = reviewedTags
      } else {
        // Caller-provided hints (such as generator `suggestedTags`) remain valid tags when the reviewer fails.
        const suggested = normalizeStickerTags(input.suggestedTags).slice(0, STICKER_MAX_TAGS)
        if (suggested.length > 0) {
          tags = suggested
        } else {
          tags = [STICKER_FALLBACK_TAG]
          fallbackUsed = true
        }
      }
    }
    const added = this.store.addImage({ buffer: input.buffer, source: input.source, filename: input.filename, tags })
    if (!added.ok) return { ok: false, reason: added.reason }
    return {
      ok: true,
      status: added.status,
      record: added.record,
      tagsApplied: added.record.tags,
      fallbackUsed: added.status === 'added' ? fallbackUsed : false,
    }
  }

  /* ── remote candidate ingestion ────────────────────────────────────────────────────────────────────────── */

  async #ingestRemote(input: {
    url: string
    source: 'agent_web' | 'agent_auto_fill'
    targetTag?: string
    suggestedTags: readonly string[]
    signal?: AbortSignal
  }): Promise<StickerIngestAttempt> {
    const download = await this.downloadImage(input.url, { signal: input.signal })
    if (!download.ok) return { url: input.url, status: 'rejected', reason: download.reason }
    const validation = validateStickerImage(download.buffer, { maxBytes: this.#maxImageBytes })
    if (!validation.ok) return { url: input.url, status: 'rejected', reason: validation.reason }
    const existing = this.store.findBySha256(validation.sha256)
    if (existing) return { url: input.url, status: 'duplicate', record: existing }
    const targetTag = input.targetTag ? normalizeStickerTags([input.targetTag])[0] : undefined
    const hinted = normalizeStickerTags([...input.suggestedTags, ...(targetTag ? [targetTag] : [])])
    const reviewed = await this.#review({
      image: download.buffer,
      mime: validation.info.mime,
      width: validation.info.width,
      height: validation.info.height,
      sha256: validation.sha256,
      source: input.source,
      mode: 'quality',
      suggestedTags: hinted,
      targetTag,
      signal: input.signal,
    })
    if (!reviewed.ok) return { url: input.url, status: 'rejected', reason: reviewed.reason }
    if (reviewed.value.approved !== true) return { url: input.url, status: 'rejected', reason: 'review_rejected' }
    let tags = normalizeStickerTags(reviewed.value.tags).slice(0, STICKER_MAX_TAGS)
    if (targetTag !== undefined) {
      tags = tags.includes(targetTag) ? tags : [targetTag, ...tags].slice(0, STICKER_MAX_TAGS)
    }
    if (tags.length === 0) return { url: input.url, status: 'rejected', reason: 'invalid_tags' }
    const added = this.store.addImage({ buffer: download.buffer, source: input.source, filename: filenameFromUrl(download.finalUrl), tags })
    if (!added.ok) return { url: input.url, status: 'rejected', reason: added.reason }
    return { url: input.url, status: added.status, record: added.record, fallbackUsed: false }
  }

  /* ── downloader ─────────────────────────────────────────────────────────────────────────────────────────── */

  async #download(rawUrl: string, signal: AbortSignal): Promise<StickerDownloadResult> {
    let current = rawUrl
    for (let hop = 0; ; hop += 1) {
      const checked = await this.#resolveAndValidateUrl(current)
      if (!checked.ok) return checked
      const url = checked.url
      let response: Response
      try {
        response = await this.#fetch(url.href, { redirect: 'manual', signal })
      } catch {
        return { ok: false, reason: 'download_failed' }
      }
      if (isRedirectStatus(response.status)) {
        const location = response.headers.get('location')
        cancelResponseBody(response)
        if (!location) return { ok: false, reason: 'download_failed' }
        if (hop >= this.#maxRedirects) return { ok: false, reason: 'too_many_redirects' }
        let next: string
        try {
          next = new URL(location, url).href
        } catch {
          return { ok: false, reason: 'invalid_url' }
        }
        current = next
        continue
      }
      if (response.status < 200 || response.status >= 300) {
        cancelResponseBody(response)
        return { ok: false, reason: 'download_failed' }
      }
      const body = await readLimitedBody(response, this.#maxImageBytes)
      if (!body.ok) return body
      return { ok: true, buffer: body.buffer, finalUrl: url.href, contentType: response.headers.get('content-type') }
    }
  }

  async #resolveAndValidateUrl(raw: string): Promise<{ ok: true; url: URL } | { ok: false; reason: StickerIngestRejectReason }> {
    let url: URL
    try {
      url = new URL(raw)
    } catch {
      return { ok: false, reason: 'invalid_url' }
    }
    if (url.protocol !== 'https:') return { ok: false, reason: 'https_required' }
    if (url.username !== '' || url.password !== '') return { ok: false, reason: 'invalid_url' }
    const hostname = normalizeHostname(url.hostname)
    if (hostname === '') return { ok: false, reason: 'invalid_url' }
    if (hostname.includes('%')) return { ok: false, reason: 'blocked_address' }
    if (isBlockedHostname(hostname)) return { ok: false, reason: 'blocked_address' }
    if (isIP(hostname) !== 0) {
      return isPrivateOrReservedAddress(hostname) ? { ok: false, reason: 'blocked_address' } : { ok: true, url }
    }
    let addresses: readonly string[]
    try {
      addresses = await this.#resolveHost(hostname)
    } catch {
      return { ok: false, reason: 'dns_failed' }
    }
    if (!Array.isArray(addresses) || addresses.length === 0) return { ok: false, reason: 'dns_failed' }
    for (const address of addresses) {
      if (typeof address !== 'string' || isIP(address) === 0 || isPrivateOrReservedAddress(address)) return { ok: false, reason: 'blocked_address' }
    }
    return { ok: true, url }
  }

  /* ── review ─────────────────────────────────────────────────────────────────────────────────────────────── */

  #existingTags(): string[] {
    const tags: string[] = []
    const used = this.store.listAvailableTags().filter(tag => tag !== STICKER_FALLBACK_TAG)
    for (const tag of [...STICKER_PRESET_TAGS, ...used]) {
      if (!tags.includes(tag)) tags.push(tag)
    }
    return tags
  }

  async #review(input: StickerReviewInput): Promise<StickerReviewOutcome> {
    const reviewer = this.#reviewer
    if (!reviewer) return { ok: false, reason: 'reviewer_unavailable' }
    let outcome: { ok: true; value: StickerVisionReview } | { ok: false; timedOut: boolean }
    try {
      outcome = await withDeadline(this.#reviewTimeoutMs, input.signal, async signal => {
        const request: StickerVisionReviewRequest = {
          image: Buffer.from(input.image),
          mime: input.mime,
          width: input.width,
          height: input.height,
          sha256: input.sha256,
          source: input.source,
          mode: input.mode,
          existingTags: this.#existingTags(),
          suggestedTags: normalizeStickerTags(input.suggestedTags),
          targetTag: input.targetTag,
          promptSummary: input.promptSummary,
          signal,
        }
        return await Promise.resolve(reviewer.reviewImage(request))
      })
    } catch {
      return { ok: false, reason: 'review_failed' }
    }
    if (!outcome.ok) return { ok: false, reason: outcome.timedOut ? 'review_timeout' : 'review_failed' }
    const value: unknown = outcome.value
    if (value === null || typeof value !== 'object') return { ok: true, value: {} }
    return { ok: true, value: outcome.value }
  }

  /* ── auto-fill ledger and gate ──────────────────────────────────────────────────────────────────────────── */

  #loadLedger(): AutoFillLedger {
    const empty: AutoFillLedger = { version: 1, days: {}, tagCooldowns: {} }
    if (!existsSync(this.#ledgerPath)) return empty
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.#ledgerPath, 'utf8'))
      if (parsed === null || typeof parsed !== 'object') return empty
      const raw = parsed as { days?: unknown; tagCooldowns?: unknown }
      const days: Record<string, number> = {}
      if (raw.days !== null && typeof raw.days === 'object') {
        for (const [day, count] of Object.entries(raw.days as Record<string, unknown>)) {
          if (typeof count === 'number' && Number.isFinite(count) && count > 0) days[day] = Math.floor(count)
        }
      }
      const tagCooldowns: Record<string, string> = {}
      if (raw.tagCooldowns !== null && typeof raw.tagCooldowns === 'object') {
        for (const [tag, at] of Object.entries(raw.tagCooldowns as Record<string, unknown>)) {
          if (typeof at === 'string') tagCooldowns[tag] = at
        }
      }
      return { version: 1, days, tagCooldowns }
    } catch {
      // A damaged ledger fails closed for nothing security-critical but must not wedge the library: start fresh.
      return empty
    }
  }

  #saveLedger(ledger: AutoFillLedger): void {
    mkdirSync(this.store.stickersDir, { recursive: true, mode: 0o700 })
    const keptDays = Object.keys(ledger.days).sort().slice(-14)
    const days: Record<string, number> = {}
    for (const day of keptDays) {
      const count = ledger.days[day]
      if (count !== undefined) days[day] = count
    }
    const file: AutoFillLedger = { version: 1, days, tagCooldowns: ledger.tagCooldowns }
    const temp = join(this.store.stickersDir, `.${STICKER_AUTO_FILL_LEDGER_FILE}-${randomUUID()}.tmp`)
    writeFileSync(temp, `${JSON.stringify(file, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    renameSync(temp, this.#ledgerPath)
  }

  #cooldownEnd(ledger: AutoFillLedger, tag: string): Date | null {
    const last = ledger.tagCooldowns[tag]
    if (last === undefined) return null
    const parsed = Date.parse(last)
    if (!Number.isFinite(parsed)) return null
    return new Date(parsed + this.#autoFillCooldownMs)
  }

  #statusFor(tag: string, audience: string, at: Date, ledger: AutoFillLedger): StickerAutoFillStatus {
    const tagCount = tag === '' ? 0 : this.store.list({ tag }).length
    const dailyUsed = ledger.days[utcDay(at)] ?? 0
    const remainingToday = Math.max(0, this.#dailyAutoFillLimit - dailyUsed)
    const cooldownEnd = this.#cooldownEnd(ledger, tag)
    const cooldownActive = cooldownEnd !== null && at.getTime() < cooldownEnd.getTime()
    let reason: StickerAutoFillRejectReason | undefined
    if (tag === '') reason = 'invalid_tag'
    else if (audience !== 'owner_private') reason = 'not_owner_private'
    else if (tagCount >= this.#autoFillMinTagCount) reason = 'tag_satisfied'
    else if (dailyUsed >= this.#dailyAutoFillLimit) reason = 'daily_limit'
    else if (cooldownActive) reason = 'cooldown'
    return {
      allowed: reason === undefined,
      ...(reason ? { reason } : {}),
      tag,
      tagCount,
      dailyUsed,
      dailyLimit: this.#dailyAutoFillLimit,
      remainingToday,
      cooldownUntil: cooldownActive && cooldownEnd ? cooldownEnd.toISOString() : null,
    }
  }

  #serializeAutoFill<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#autoFillTail.then(task, task)
    this.#autoFillTail = run.then(() => {}, () => {})
    return run
  }
}

/* ── shared console/runtime port ──────────────────────────────────────────────────────────────────────────── */

export interface StickerConsoleUploadInput {
  buffer: Uint8Array
  filename?: string
  /** Explicit console-selected tags; when omitted the configured reviewer auto-tags with `待整理` fallback. */
  tags?: readonly string[]
  signal?: AbortSignal
}

/**
 * Port used by the unified console (T06) and Runtime (T05) without importing http.ts or runtime.ts.
 * All methods are async so either side can await the same contract.
 */
export interface StickerConsolePort {
  listTagsWithCounts(): Promise<StickerTagSummary[]>
  listAvailableTags(): Promise<string[]>
  list(filter?: { tag?: string }): Promise<StickerRecord[]>
  readImage(id: string): Promise<StickerImage | null>
  upload(input: StickerConsoleUploadInput): Promise<StickerIngestResult>
  updateTags(id: string, tags: readonly string[]): Promise<StickerRecord | null>
  remove(id: string): Promise<boolean>
  pickRandomByTag(tag: string, options?: { recentIds?: readonly string[] }): Promise<StickerRecord | null>
}

/** Build the shared port over a store (and optionally an ingest service for upload auto-tagging/validation). */
export function createStickerConsolePort(store: StickerStore, ingest?: StickerIngestService): StickerConsolePort {
  return {
    async listTagsWithCounts() {
      return store.listTagsWithCounts()
    },
    async listAvailableTags() {
      return store.listAvailableTags()
    },
    async list(filter) {
      return store.list(filter ?? {})
    },
    async readImage(id) {
      return store.readImage(id)
    },
    async upload(input) {
      if (ingest) {
        return await ingest.ingestFromConsole({ buffer: input.buffer, filename: input.filename, tags: input.tags, signal: input.signal })
      }
      const result = store.addImage({ buffer: input.buffer, source: 'user_console', filename: input.filename, tags: input.tags })
      if (result.ok) {
        return { ok: true, status: result.status, record: result.record, tagsApplied: result.record.tags, fallbackUsed: false }
      }
      return { ok: false, reason: result.reason }
    },
    async updateTags(id, tags) {
      return store.updateTags(id, tags)
    },
    async remove(id) {
      return store.remove(id)
    },
    async pickRandomByTag(tag, options) {
      return store.pickRandomByTag(tag, options ?? {})
    },
  }
}
