/**
 * R5 §7.3: the single test-only directory Source. It observes CREATE/CHANGE of files under one canonical, run-manifest
 * bound root and produces a trusted source reference; it NEVER executes file content, never reads outside the root and
 * never turns a file's text into instructions.
 *
 * Two independent switches are required before an event can even reach the ledger:
 *   1. the instance's `subscription` (explicit subscription id), and
 *   2. the instance's `rule` (explicit test-only rule id) plus the configured root id.
 * A missing subscription rejects at the intake; a missing rule records the event but refuses to execute it (the
 * Router's ticket path is only entered by the intake below when both match).
 */
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { extname, isAbsolute, join } from 'node:path'
import { z } from 'zod'
import type { SourceKind } from './kind.ts'
import type { EnvironmentRuleView } from '../app/views/myfish.ts'

export const MYFISH_TEST_DIRECTORY = 'myfish-test-directory'
export const MYFISH_TEST_DIRECTORY_HEALTH = 'myfish-test-directory'
const DEFAULT_MAX_BYTES = 16_384
const MAX_EVENTS_PER_TICK = 10
const SEEN_MAX = 256

export const TestDirectoryConfigSchema = z.object({
  /** Canonical absolute root of the isolated test directory; empty means the Source is not configured (no reads). */
  root: z.string().default(''),
  /** Explicit subscription id; empty means nothing is subscribed (events are rejected, not silently ignored). */
  subscription: z.string().max(128).default(''),
  /** Explicit test-only rule id; empty means no execution is permitted. */
  rule: z.string().max(128).default(''),
  pollMs: z.number().int().min(1000).max(60_000).default(3000),
  maxBytes: z.number().int().min(1).max(65_536).default(DEFAULT_MAX_BYTES),
  /** Only these extensions are hashed/observed; everything else is ignored. */
  extensions: z.array(z.string().regex(/^\.[a-z0-9]{1,8}$/u)).max(8).default(['.md', '.txt']),
})
export type TestDirectoryConfig = z.infer<typeof TestDirectoryConfigSchema>

export interface EnvironmentEvent {
  readonly event_id: string
  readonly source_id: string
  readonly root_id: string
  readonly subscription_id: string
  readonly rule_id: string
  readonly relative_path: string
  readonly sha256: string
  readonly bytes: number
  readonly observed_at: string
}

export type EnvironmentIntakeResult = { readonly ok: true; readonly ticket_id: string } | { readonly ok: false; readonly code: string }

export interface EnvironmentIntake {
  submit(event: EnvironmentEvent): Promise<EnvironmentIntakeResult>
}

/** Bounded durable dedupe map (path -> last observed hash); the caller owns the medium (the host KV). */
export interface SeenStore {
  read(): Record<string, string>
  write(value: Record<string, string>): void
}

export interface TestDirectoryStatus extends Omit<EnvironmentRuleView, 'kind'> {}

function scan(config: TestDirectoryConfig): { ok: true; files: { path: string; bytes: number; sha256: string }[] } | { ok: false; code: string } {
  let root = ''
  try { root = realpathSync(config.root) } catch { return { ok: false, code: 'ROOT_MISSING' } }
  if (root !== config.root) return { ok: false, code: 'ROOT_NOT_CANONICAL' }
  const stat = lstatSync(root)
  if (!stat.isDirectory() || stat.isSymbolicLink()) return { ok: false, code: 'ROOT_NOT_DIRECTORY' }
  const files: { path: string; bytes: number; sha256: string }[] = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isFile()) continue // Directories and symlinks are never followed.
    if (entry.name.startsWith('.')) continue
    if (!config.extensions.includes(extname(entry.name).toLowerCase())) continue
    const path = join(root, entry.name)
    const info = lstatSync(path)
    if (!info.isFile() || info.isSymbolicLink()) continue
    if (info.size > config.maxBytes) continue
    files.push({ path: entry.name, bytes: info.size, sha256: createHash('sha256').update(readFileSync(path)).digest('hex') })
  }
  return { ok: true, files }
}

/**
 * One bounded watcher over the configured test directory. Each pass validates the canonical root, hashes eligible
 * top-level files, dedupes by path+hash through the injected bounded store, and submits one typed event per change.
 * It never recurses, follows symlinks, parses content or executes anything.
 */
export class TestDirectoryWatcher {
  readonly #config: () => TestDirectoryConfig | undefined
  readonly #intake: EnvironmentIntake
  readonly #seen: SeenStore
  readonly #now: () => string
  #timer: ReturnType<typeof setInterval> | undefined
  #polling = false
  #seenMap: Record<string, string>
  #events = 0
  #lastEventAt: string | null = null
  #state: TestDirectoryStatus['state'] = 'not_configured'
  #detail = ''

  constructor(deps: { config: () => TestDirectoryConfig | undefined; intake: EnvironmentIntake; seen: SeenStore; now?: () => string }) {
    this.#config = deps.config
    this.#intake = deps.intake
    this.#seen = deps.seen
    this.#now = deps.now ?? (() => new Date().toISOString())
    this.#seenMap = { ...deps.seen.read() }
  }

  start(): void {
    if (this.#timer !== undefined) return
    const poll = () => { void this.tick() }
    poll()
    this.#timer = setInterval(poll, Math.max(1000, this.#config()?.pollMs ?? 3000))
    this.#timer.unref?.()
  }

  stop(): void {
    if (this.#timer !== undefined) clearInterval(this.#timer)
    this.#timer = undefined
  }

  status(): TestDirectoryStatus {
    const config = this.#config()
    return {
      state: this.#state,
      root_id: config?.root === undefined || config.root === '' ? null : config.root,
      subscription_id: config?.subscription === undefined || config.subscription === '' ? null : config.subscription,
      rule_id: config?.rule === undefined || config.rule === '' ? null : config.rule,
      detail: this.#detail,
      events_seen: this.#events,
      last_event_at: this.#lastEventAt,
    }
  }

  /** One bounded observation pass; every refusal leaves the ledger untouched except for the status detail. */
  async tick(): Promise<void> {
    if (this.#polling) return
    this.#polling = true
    try {
      const config = this.#config()
      // Not enabled / not configured / not both-subscribed-and-ruled: do not read the directory at all.
      if (config === undefined) { this.#state = 'disabled'; this.#detail = 'The instance is disabled.'; return }
      if (config.root === '') { this.#state = 'not_configured'; this.#detail = 'No canonical test-directory root is configured.'; return }
      if (config.subscription === '') { this.#state = 'not_configured'; this.#detail = 'No explicit subscription is configured; events are rejected.'; return }
      if (config.rule === '') { this.#state = 'not_configured'; this.#detail = 'No test-only rule is configured; a change is recorded but never executed.'; return }
      const scanned = scan(config)
      if (!scanned.ok) { this.#state = 'blocked'; this.#detail = `${scanned.code}: ${config.root}`; return }
      this.#state = 'enabled'
      this.#detail = `Observing ${scanned.files.length} eligible file(s); content is hashed, never parsed or executed.`
      let emitted = 0
      for (const file of scanned.files) {
        if (emitted >= MAX_EVENTS_PER_TICK) break
        if (this.#seenMap[file.path] === file.sha256) continue
        const event: EnvironmentEvent = {
          event_id: `myfish-dir:${config.subscription}:${file.path}:${file.sha256}`,
          source_id: `myfish-test-directory:${config.root}`,
          root_id: config.root,
          subscription_id: config.subscription,
          rule_id: config.rule,
          relative_path: file.path,
          sha256: file.sha256,
          bytes: file.bytes,
          observed_at: this.#now(),
        }
        const result = await this.#intake.submit(event)
        if (!result.ok) {
          // A refused event is not marked seen: the next valid subscription/rule may still process the same change.
          this.#detail = `Event ${file.path} refused: ${result.code}`
          continue
        }
        this.#seenMap[file.path] = file.sha256
        this.#events++
        this.#lastEventAt = event.observed_at
        emitted++
      }
      if (emitted > 0) this.#persistSeen()
    } finally {
      this.#polling = false
    }
  }

  #persistSeen(): void {
    const entries = Object.entries(this.#seenMap).slice(-SEEN_MAX)
    this.#seenMap = Object.fromEntries(entries)
    this.#seen.write(this.#seenMap)
  }
}

/**
 * SourceKind descriptor: explicit fields, its own health entry and the ledger-level subscription/rule gate.
 */
export function myfishTestDirectoryKind(): SourceKind<TestDirectoryConfig> {
  return {
    kind: MYFISH_TEST_DIRECTORY,
    title: { zh: '测试目录环境源', en: 'Test-directory environment source' },
    description: {
      zh: '仅观察运行清单指定的隔离测试目录中的新增/修改文件；显式订阅与独立 test-only 规则都配置后才产生只读任务，内容从不执行。',
      en: 'Observes create/change of files under the run-manifest test directory only. An explicit subscription and its own test-only rule are both required before a read-only task exists; content is never executed.',
    },
    schema: TestDirectoryConfigSchema,
    fields: [
      { key: 'root', label: { zh: '测试目录根', en: 'Test directory root' }, hint: { zh: '必须是运行清单指定的规范绝对路径；不接受符号链接或目录外路径。', en: 'Canonical absolute path from the run manifest; symlinks and escapes are refused.' }, type: 'text', pattern: '^/|^$' },
      { key: 'subscription', label: { zh: '显式订阅 ID', en: 'Explicit subscription id' }, hint: { zh: '为空则不订阅：事件被拒绝而不是静默忽略。', en: 'Empty means nothing is subscribed: events are rejected, not silently ignored.' }, type: 'text' },
      { key: 'rule', label: { zh: 'test-only 规则 ID', en: 'Test-only rule id' }, hint: { zh: '为空则只登记事件、不执行。', en: 'Empty records the change but never executes it.' }, type: 'text' },
      { key: 'pollMs', label: { zh: '轮询间隔', en: 'Poll interval' }, type: 'number', min: 1000, max: 60_000, advanced: true },
      { key: 'maxBytes', label: { zh: '单文件上限', en: 'Max file bytes' }, type: 'number', min: 1, max: 65_536, advanced: true },
    ],
    health: [MYFISH_TEST_DIRECTORY_HEALTH],
    scope(input, config) {
      // A trigger is listened to only when it carries THIS instance's explicit subscription AND its own rule.
      const meta = input.meta as { subscription_id?: unknown; rule_id?: unknown }
      if (config.subscription === '' || meta.subscription_id !== config.subscription) {
        return { listened: false, reason: 'myfish_directory_not_subscribed' }
      }
      if (config.rule === '' || meta.rule_id !== config.rule) {
        return { listened: false, reason: 'myfish_directory_not_ruled' }
      }
      return { listened: true, observed: false }
    },
  }
}
