/**
 * AcceptanceAdapter isolation (docs #119 / D7 Step 1).
 *
 * Proves that the historical acceptance families are reachable through one explicit boundary:
 * - the no-op default ignores persisted M34/B5/Round-2 records and the test-directory source;
 * - the legacy compatibility adapter keeps the existing contract behavior (M34 claim, B5 strict file mode, B6
 *   isolation, Round-2 text grant) when explicitly armed;
 * - an explicit `NOOP_ACCEPTANCE_ADAPTER` override turns the legacy M34/QQ and B5 file branches off even when their
 *   durable records exist.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { KV } from '../src/kv.ts'
import { Store } from '../src/app/store.ts'
import {
  NOOP_ACCEPTANCE_ADAPTER, createLegacyAcceptanceAdapter, resolveAcceptanceAdapter,
  type AcceptanceAdapter,
} from '../src/app/acceptance-adapter.ts'
import {
  B5_FILE_SUPPLEMENT_RUN_ID, createMyFishFileGate, hasB5FileSupplementMarker,
} from '../src/app/myfish-file-gate.ts'
import { parseM34RunPermit, sha256OfText, type M34RunPermitV1 } from '../src/app/m34-run-permit.ts'
import {
  B6_ACTION_AUTHORIZATION_REF, B6_ACTION_EXPIRES_AT, type B6ActionGrant,
} from '../src/app/myfish-b6-action-budget.ts'
import { MYFISH_TEST_DIRECTORY } from '../src/sources/myfish-test-directory.ts'
import { createQqChannelHost, type QqChannelHostDeps } from '../src/channel/qq-channel.ts'
import type { ChannelPolicy } from '../src/channel/acl.ts'
import { startRuntime } from './fixtures/host.ts'

const OWNER = '200000001'
const BOT = 3000000001
const INPUT_TEXT = 'synthetic acceptance adapter probe'
const INTENT_ID = 'a'.repeat(32)
const dirs: string[] = []
const stores: Store[] = []

afterEach(() => {
  for (const store of stores.splice(0)) {
    try { store.close() } catch { /* already closed by a failing test path */ }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function openStore(): Store {
  const dir = mkdtempSync(join(tmpdir(), 'acceptance-adapter-'))
  dirs.push(dir)
  const store = new Store(join(dir, 'orchestrator.sqlite'), () => {})
  stores.push(store)
  return store
}

function m34Permit(overrides: Partial<M34RunPermitV1> = {}): M34RunPermitV1 {
  const base: M34RunPermitV1 = {
    schema: 'm34-permit', version: 1, revision: 1,
    permit_id: 'synthetic-m34-permit', j0_authority_ref: 'synthetic-j0-reference',
    plan_hashes: ['a'.repeat(64)], candidate_hashes: { synthetic: 'b'.repeat(64) },
    config_revision: 'c'.repeat(64), bot: String(BOT), owner: OWNER, recipient: OWNER,
    expected_input_sha256: sha256OfText(INPUT_TEXT),
    execution_mode: 'direct', tool_profile_hash: 'd'.repeat(64), fake_model_binding: 'synthetic-fake-model',
    deadline_at: new Date(Date.now() + 3_600_000).toISOString(), armed_at: new Date().toISOString(),
    status: 'armed',
  }
  return { ...base, ...overrides }
}

function seedB5Marker(store: Store): void {
  store.set('myfish.file-attempt-supplement' as never, {
    schema_version: 1, run_id: B5_FILE_SUPPLEMENT_RUN_ID, prior_attempts: 4, mode: 'invalid',
  } as never)
}

const artifactReceipt = {
  channel: { source: 'qq' as const, thread: OWNER, address: { kind: 'private' as const, conversation_id: OWNER } },
  artifact: {
    manifestId: 'manifest-1', manifestRevision: 1, packageArtifactId: 'package-1', bytes: 10,
    packageSha256: 'e'.repeat(64), filename: 'x.txt', deliveryKey: INTENT_ID, noticeKind: 'terminal' as const,
  },
}

function qqInbound(eventKey: string) {
  return {
    schema_version: 1, source: 'qq', bot_id: BOT, channel: 'private' as const, conversation_id: OWNER,
    source_event_id: eventKey, event_key: `qq:v1:${BOT}:private:${OWNER}:${eventKey}`,
    actor: { id: OWNER, display_name: 'Owner' },
    content: { text: INPUT_TEXT },
    signals: { mentioned_bot: false, reply_to: null, injected: false, replayed: false },
    received_at_ms: Date.now(),
  }
}

function channelHost(store: Store, acceptance?: AcceptanceAdapter) {
  const policy = (): ChannelPolicy => ({ owner_ids: [OWNER], allowed_groups: [] })
  const deps: QqChannelHostDeps = {
    store,
    ...(acceptance === undefined ? {} : { acceptance }),
    receive: () => 'stored' as const,
    policy,
    transportToken: () => 'synthetic-transport-token',
    sendViaBridge: async () => ({ status: 'sent' as const }),
    paused: () => true,
  }
  return createQqChannelHost(deps)
}

describe('AcceptanceAdapter default isolation', () => {
  it('exports an explicitly disabled no-op adapter and honors an explicit override', () => {
    const store = openStore()
    expect(NOOP_ACCEPTANCE_ADAPTER.enabled).toBe(false)
    expect(NOOP_ACCEPTANCE_ADAPTER.m34.active()).toBe(false)
    expect(NOOP_ACCEPTANCE_ADAPTER.m34.claimInbound('event-off')).toEqual({ ok: false, code: 'M34_NO_PERMIT' })
    expect(NOOP_ACCEPTANCE_ADAPTER.text.active()).toBe(false)
    expect(NOOP_ACCEPTANCE_ADAPTER.files.gateMode()).toEqual({ strict: false })
    expect(NOOP_ACCEPTANCE_ADAPTER.b6.enabled()).toBe(false)
    expect(NOOP_ACCEPTANCE_ADAPTER.testDirectory.available()).toBe(false)
    expect(NOOP_ACCEPTANCE_ADAPTER.testDirectory.matchesSource(MYFISH_TEST_DIRECTORY)).toBe(false)
    expect(resolveAcceptanceAdapter({ store, override: NOOP_ACCEPTANCE_ADAPTER })).toBe(NOOP_ACCEPTANCE_ADAPTER)
  })

  it('keeps the default runtime adapter inert on a host without legacy switches', async () => {
    const h = await startRuntime()
    try {
      const adapter = (h.runtime as unknown as { acceptance: AcceptanceAdapter }).acceptance
      expect(adapter.m34.active()).toBe(false)
      expect(adapter.text.active()).toBe(false)
      expect(adapter.files.strict()).toBe(false)
      expect(adapter.b6.enabled()).toBe(false)
    } finally {
      await h.stop()
    }
  })

  it('still arms the legacy adapter from an explicit persisted M34 permit', async () => {
    const h = await startRuntime(store => { store.set(KV.m34.permit, m34Permit()) })
    try {
      const adapter = (h.runtime as unknown as { acceptance: AcceptanceAdapter }).acceptance
      expect(adapter.m34.active()).toBe(true)
      expect(adapter.testDirectory.matchesSource(MYFISH_TEST_DIRECTORY)).toBe(true)
    } finally {
      await h.stop()
    }
  })
})

describe('AcceptanceAdapter boundary isolation', () => {
  it('ignores a persisted B5 supplement marker when the file port is off and keeps the strict B5 gate when legacy is on', () => {
    const offStore = openStore()
    seedB5Marker(offStore)
    expect(hasB5FileSupplementMarker(offStore)).toBe(true)
    const offGate = createMyFishFileGate(offStore, {
      ownerId: () => OWNER, acceptance: NOOP_ACCEPTANCE_ADAPTER.files.gateMode(),
    })
    expect(offGate.verifyIntent(INTENT_ID, artifactReceipt)).toEqual({ ok: false, code: 'FILE_NOT_MARKDOWN' })

    const onStore = openStore()
    seedB5Marker(onStore)
    const legacy = createLegacyAcceptanceAdapter({ store: onStore })
    expect(legacy.files.strict()).toBe(true)
    const onGate = createMyFishFileGate(onStore, {
      ownerId: () => OWNER, acceptance: legacy.files.gateMode(),
    })
    expect(onGate.verifyIntent(INTENT_ID, artifactReceipt)).toEqual({ ok: false, code: 'FILE_SUPPLEMENT_STATE_INVALID' })
  })

  it('leaves an armed M34 permit unclaimed when the QQ channel adapter is off and claims it with legacy compatibility', async () => {
    const offStore = openStore()
    offStore.set(KV.m34.permit, m34Permit())
    const offHost = channelHost(offStore, NOOP_ACCEPTANCE_ADAPTER)
    const offAuth = offHost.authenticateTransport('synthetic-transport-token', BOT)
    expect(offAuth.ok).toBe(true)
    const offReceipt = await offHost.handler(qqInbound('adapter-off'), { session_id: offAuth.ok ? offAuth.session_id : '' })
    expect(offReceipt.status).toBe('accepted')
    expect(parseM34RunPermit(offStore.get(KV.m34.permit))?.status).toBe('armed')

    const onStore = openStore()
    onStore.set(KV.m34.permit, m34Permit())
    const onHost = channelHost(onStore)
    const onAuth = onHost.authenticateTransport('synthetic-transport-token', BOT)
    expect(onAuth.ok).toBe(true)
    const onReceipt = await onHost.handler(qqInbound('adapter-on'), { session_id: onAuth.ok ? onAuth.session_id : '' })
    expect(onReceipt.status).toBe('accepted')
    const claimed = parseM34RunPermit(onStore.get(KV.m34.permit))
    expect(claimed?.status).toBe('claimed')
    expect(claimed?.trigger_ref).toBe(`qq:v1:${BOT}:private:${OWNER}:adapter-on`)
  })
})

describe('AcceptanceAdapter legacy contract parity', () => {
  it('maps the legacy B5 and test-directory switches onto the file/intake ports', () => {
    const store = openStore()
    const adapter = createLegacyAcceptanceAdapter({ store, config: { requireB5FileSupplement: true } })
    expect(adapter.files.gateMode()).toEqual({ strict: true, requireSupplement: true })
    expect(adapter.files.profile()).toMatchObject({ strict: true, allowsZip: false, b5Strict: true })
    expect(adapter.text.active()).toBe(false)
    expect(adapter.testDirectory.available()).toBe(true)
    expect(adapter.testDirectory.matchesSource(MYFISH_TEST_DIRECTORY)).toBe(true)
    expect(adapter.testDirectory.isEnvironmentOrigin({ source: MYFISH_TEST_DIRECTORY, human: false })).toBe(true)
    expect(adapter.testDirectory.isEnvironmentOrigin({ source: 'qq', human: false })).toBe(false)
  })

  it('keeps B6 isolation, durable delivery and the real Brain route unchanged when legacy B6 is armed', () => {
    const store = openStore()
    const grant: B6ActionGrant = {
      runId: 'r4r5-20261130T111000Z-a1b2c3d4', authorizationRef: B6_ACTION_AUTHORIZATION_REF,
      ownerId: OWNER, rootId: '/synthetic/b6-root', subscriptionId: 'sub-1', ruleId: 'rule-1',
      caseStartedAt: '2026-11-30T11:10:00.000Z', expiresAt: B6_ACTION_EXPIRES_AT,
    }
    const now = Date.parse('2026-11-30T11:15:00.000Z')
    const adapter = createLegacyAcceptanceAdapter({ store, b6Isolation: { grant, now: () => now } })
    expect(adapter.b6.enabled()).toBe(true)
    expect(adapter.b6.allowModelRound()).toBe(false)
    expect(adapter.b6.brainModelRoute('brain')).toBeUndefined()
    const fileGate = createMyFishFileGate(store, { ownerId: () => OWNER, acceptance: adapter.files.gateMode() })
    const outbox = adapter.outbox({ fileGate })
    expect(outbox.requireDurableDelivery).toBe(true)
    expect(outbox.artifactGate?.verifyIntent(INTENT_ID, artifactReceipt)).toEqual({ ok: false, code: 'B6_ISOLATION_FILES_DENIED' })

    const real = createLegacyAcceptanceAdapter({
      store, b6Isolation: { grant, now: () => now, real: true, openModelRound: true },
    })
    expect(real.b6.allowModelRound()).toBe(true)
    expect(real.b6.brainModelRoute('brain')).toEqual({ provider: 'pinaic', model: 'gpt-6-luna', maxTokens: 800 })
  })
})
