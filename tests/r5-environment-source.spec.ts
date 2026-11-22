/**
 * R5 §7.3: the test-only directory Source.
 *
 * 覆盖：未订阅/未配置规则时完全不读目录；显式订阅 + 独立规则才产生事件；稳定事件绑定（root/relative path/
 * sha256/subscription/rule）；重复事件去重；拒绝的事件不标记为已见；超大/隐藏/子目录/符号链接/非白名单扩展
 * 跳过；非规范 root 封锁；SourceKind 的 ledger 级订阅/规则闸门。
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  MYFISH_TEST_DIRECTORY,
  TestDirectoryConfigSchema,
  TestDirectoryWatcher,
  myfishTestDirectoryKind,
  type EnvironmentEvent,
  type TestDirectoryConfig,
} from '../src/sources/myfish-test-directory.ts'

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'myfish-dir-'))
  const seen: Record<string, string> = {}
  const events: EnvironmentEvent[] = []
  const config = (overrides: Partial<TestDirectoryConfig> = {}): TestDirectoryConfig => TestDirectoryConfigSchema.parse({
    root, subscription: 'sub-1', rule: 'rule-1', ...overrides,
  })
  const watcher = (overrides: Partial<TestDirectoryConfig> = {}, accept: (event: EnvironmentEvent) => { ok: true; ticket_id: string } | { ok: false; code: string } = () => ({ ok: true, ticket_id: 't-1' })) =>
    new TestDirectoryWatcher({
      config: () => config(overrides),
      intake: { submit: async (event) => { events.push(event); return accept(event) } },
      seen: { read: () => seen, write: value => { Object.assign(seen, value) } },
      now: () => '2026-11-19T00:00:00.000Z',
    })
  return { root, seen, events, config, watcher, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

describe('R5 environment source: explicit subscription and rule', () => {
  it('does not read the directory at all without a subscription', async () => {
    const w = workspace()
    writeFileSync(join(w.root, 'change.md'), 'hello')
    const watcher = w.watcher({ subscription: '' })
    await watcher.tick()
    expect(watcher.status()).toMatchObject({ state: 'not_configured', subscription_id: null })
    expect(w.events).toEqual([])
    w.cleanup()
  })

  it('records nothing and executes nothing without its own rule', async () => {
    const w = workspace()
    writeFileSync(join(w.root, 'change.md'), 'hello')
    const watcher = w.watcher({ rule: '' })
    await watcher.tick()
    expect(watcher.status()).toMatchObject({ state: 'not_configured', rule_id: null })
    expect(w.events).toEqual([])
    w.cleanup()
  })

  it('emits one stable event per new/changed file and dedupes the next identical scan', async () => {
    const w = workspace()
    writeFileSync(join(w.root, 'change.md'), 'hello')
    const watcher = w.watcher()
    const first = await watcher.tick()
    void first
    expect(w.events).toHaveLength(1)
    expect(w.events[0]).toMatchObject({
      source_id: `myfish-test-directory:${w.root}`, root_id: w.root, subscription_id: 'sub-1', rule_id: 'rule-1', relative_path: 'change.md', bytes: 5,
    })
    expect(w.events[0]!.sha256).toMatch(/^[0-9a-f]{64}$/u)
    await watcher.tick()
    expect(w.events).toHaveLength(1)
    writeFileSync(join(w.root, 'change.md'), 'hello again')
    await watcher.tick()
    expect(w.events).toHaveLength(2)
    expect(w.events[1]!.sha256).not.toBe(w.events[0]!.sha256)
    expect(watcher.status()).toMatchObject({ state: 'enabled', events_seen: 2, last_event_at: '2026-11-19T00:00:00.000Z' })
    w.cleanup()
  })

  it('never marks a refused event as seen, so a later valid configuration can still process the same change', async () => {
    const w = workspace()
    writeFileSync(join(w.root, 'retry.md'), 'retry')
    let accept = false
    const watcher = w.watcher({}, () => accept ? { ok: true, ticket_id: 't-2' } : { ok: false, code: 'EVENT_NOT_SUBSCRIBED' })
    await watcher.tick()
    expect(watcher.status().detail).toContain('refused')
    accept = true
    await watcher.tick()
    expect(watcher.status()).toMatchObject({ events_seen: 1 })
    expect(w.events).toHaveLength(2)
    w.cleanup()
  })
})

describe('R5 environment source: strict path and type checks', () => {
  it('skips hidden files, subdirectories, symlinks, other extensions and oversize files', async () => {
    const w = workspace()
    writeFileSync(join(w.root, 'ok.md'), 'ok')
    writeFileSync(join(w.root, '.hidden.md'), 'hidden')
    writeFileSync(join(w.root, 'script.sh'), 'not allowed')
    writeFileSync(join(w.root, 'big.md'), 'x'.repeat(64))
    const sub = join(w.root, 'sub'); mkdirSync(sub); writeFileSync(join(sub, 'nested.md'), 'nested')
    const watcher = w.watcher({ maxBytes: 16 })
    await watcher.tick()
    expect(w.events.map(event => event.relative_path)).toEqual(['ok.md'])
    // A symlink pointing outside the root is never followed, even with an allowed extension.
    const outside = mkdtempSync(join(tmpdir(), 'myfish-outside-'))
    writeFileSync(join(outside, 'secret.md'), 'secret')
    try { symlinkSync(join(outside, 'secret.md'), join(w.root, 'link.md')) } catch { /* platform without symlink permission */ }
    await watcher.tick()
    expect(w.events.map(event => event.relative_path)).toEqual(['ok.md'])
    rmSync(outside, { recursive: true, force: true })
    rmSync(sub, { recursive: true, force: true })
    w.cleanup()
  })

  it('blocks a missing or non-canonical root instead of scanning something else', async () => {
    const w = workspace()
    const missing = w.watcher({ root: join(w.root, 'nope') })
    await missing.tick()
    expect(missing.status()).toMatchObject({ state: 'blocked' })
    expect(missing.status().detail).toContain('ROOT_MISSING')
    expect(w.events).toEqual([])
    const notAbsolute = w.watcher({ root: 'relative/path' })
    await notAbsolute.tick()
    expect(notAbsolute.status().state).toBe('blocked')
    w.cleanup()
  })

  it('reports disabled without touching the directory when the instance is off', async () => {
    const w = workspace()
    writeFileSync(join(w.root, 'change.md'), 'hello')
    const watcher = new TestDirectoryWatcher({
      config: () => undefined,
      intake: { submit: async () => ({ ok: true, ticket_id: 't' }) },
      seen: { read: () => ({}), write: () => {} },
    })
    await watcher.tick()
    expect(watcher.status()).toMatchObject({ state: 'disabled', events_seen: 0 })
    w.cleanup()
  })
})

describe('R5 environment source: ledger-level subscription/rule gate', () => {
  const kind = myfishTestDirectoryKind()
  const config = TestDirectoryConfigSchema.parse({ root: '/tmp/x', subscription: 'sub-1', rule: 'rule-1' })
  const scope = (meta: Record<string, unknown>) => kind.scope!({ meta }, config)

  it('listens only to events bound to its own subscription and rule', () => {
    expect(kind.kind).toBe(MYFISH_TEST_DIRECTORY)
    expect(scope({ subscription_id: 'sub-1', rule_id: 'rule-1' })).toEqual({ listened: true, observed: false })
    expect(scope({ subscription_id: 'other', rule_id: 'rule-1' })).toEqual({ listened: false, reason: 'myfish_directory_not_subscribed' })
    expect(scope({ rule_id: 'rule-1' })).toEqual({ listened: false, reason: 'myfish_directory_not_subscribed' })
  })

  it('declares the single health entry and the explicit configuration fields', () => {
    expect(kind.health).toEqual(['myfish-test-directory'])
    expect(kind.fields.map(field => field.key)).toEqual(['root', 'subscription', 'rule', 'pollMs', 'maxBytes'])
  })
})
