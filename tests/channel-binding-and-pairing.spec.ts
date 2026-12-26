/**
 * T04 / Issue #39: controlled runtime owner binding, YAML static-lock precedence, local bridge secrets,
 * the five-layer cold-start audit/alignment and the 8-character pairing-code state machine.
 *
 * Everything is exercised against a small in-memory KV and a temporary state directory; no QQ bridge,
 * network or production state is touched. The Runtime wiring (T07) is intentionally out of scope here.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KV, type Key } from '../src/kv.ts'
import { SettingsSchema, type Settings } from '../src/policy.ts'
import {
  alignMissingLayers,
  auditFiveLayers,
  ensureLocalBridgeSecrets,
  isValidRuntimeOwnerBindingRecord,
  resolveEffectiveOwnerBinding,
  type EffectiveOwnerBinding,
  type RuntimeOwnerBindingRecord,
} from '../src/app/channel-binding.ts'
import {
  PAIRING_CODE_ALPHABET,
  PAIRING_CODE_LENGTH,
  PAIRING_MAX_ATTEMPTS,
  PAIRING_TTL_MS,
  activePairingStatus,
  bindOwnerManual,
  cancelPairing,
  consumePairingAttempt,
  startPairing,
  type PairingStore,
  type PairingWindowRecord,
  type StartPairingResult,
} from '../src/app/pairing.ts'
import {
  advanceOnboarding,
  advanceToCollectingOnBind,
  postBindOpeningMessage,
  type OnboardingSessionRecord,
} from '../src/router/onboarding.ts'

const OWNER = '10001'
const OTHER = '10002'
const T0 = '2026-01-01T00:00:00.000Z'
const at = (seconds: number): string => new Date(Date.parse(T0) + seconds * 1000).toISOString()

const tempDirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'myfish-channel-binding-'))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

class MemoryStore implements PairingStore {
  private readonly values = new Map<string, unknown>()
  get<V>(key: Key<V>): V | undefined { return this.values.get(key) as V | undefined }
  set<V>(key: Key<V>, value: V): void { this.values.set(key, value) }
  delete(key: string): void { this.values.delete(key) }
  atomic<T>(operation: () => T): T { return operation() }
}

function bindingRecord(accountId: string = OWNER, via: 'pairing_code' | 'manual_web' = 'pairing_code'): RuntimeOwnerBindingRecord {
  return {
    schemaVersion: 1,
    managementOwnerId: accountId,
    channels: [{ channel: 'qq', accountId, boundAt: T0, via }],
    updatedAt: T0,
  }
}

function runtimeBinding(accountId: string = OWNER): EffectiveOwnerBinding {
  return resolveEffectiveOwnerBinding(undefined, '', bindingRecord(accountId))
}

function settingsOf(options: {
  readonly owner?: string
  readonly sourceAllowed?: boolean
  readonly projectsRoot?: string
  readonly generalRegistered?: boolean
  readonly defaultTier?: 'read-only' | 'workspace-write' | 'danger-full-access'
  readonly webResearchEnabled?: boolean
} = {}): Settings {
  const owner = options.owner ?? OWNER
  const projectsRoot = options.projectsRoot ?? '/tmp/myfish/projects'
  return SettingsSchema.parse({
    policy: { sources: { qq: { allowed: options.sourceAllowed === false ? [] : [{ id: owner }] } } },
    executor: {
      projectsRoot,
      localProjects: options.generalRegistered === false ? {} : { general: `${projectsRoot}/general` },
      defaultTier: options.defaultTier ?? 'workspace-write',
      webResearchEnabled: options.webResearchEnabled ?? true,
    },
  })
}

function startedWindow(result: StartPairingResult): PairingWindowRecord {
  if (!result.ok) throw new Error(`expected a pairing window, got ${result.code}`)
  return result.window
}

function wrongCode(code: string): string {
  const replacement = code.charAt(0) === '2' ? '3' : '2'
  return replacement + code.slice(1)
}

describe('KV onboarding and workspace key families', () => {
  it('exposes the controlled channel-binding and pairing-window keys exactly once', () => {
    expect(KV.onboarding.channelBindings).toBe('myfish:onboarding:channel-bindings')
    expect(KV.onboarding.pairingWindow).toBe('myfish:onboarding:pairing-window')
    expect(KV.workspaces.record('general')).toBe('myfish:workspaces:record:general')
    expect(KV.workspaces.record.prefix).toBe('myfish:workspaces:record:')
    expect(KV.workspaces.pendingTrash(OWNER)).toBe(`myfish:workspaces:pending-trash:${OWNER}`)
    expect(KV.workspaces.pendingTrash.prefix).toBe('myfish:workspaces:pending-trash:')
  })
})

describe('resolveEffectiveOwnerBinding: YAML static lock precedence', () => {
  it('locks on a non-empty YAML managementOwnerId even when a runtime record exists', () => {
    const effective = resolveEffectiveOwnerBinding(
      { managementOwnerId: OTHER, ownerIds: [OTHER] },
      OTHER,
      bindingRecord(OWNER),
    )
    expect(effective).toEqual({
      source: 'static_yaml',
      locked: true,
      managementOwnerId: OTHER,
      ownerIds: [OTHER],
      channels: [],
    })
  })

  it('treats a non-empty YAML ownerIds list as a static lock even when managementOwnerId is empty', () => {
    const effective = resolveEffectiveOwnerBinding({ ownerIds: ['', OWNER] }, '', undefined)
    expect(effective.source).toBe('static_yaml')
    expect(effective.locked).toBe(true)
    expect(effective.managementOwnerId).toBe(OWNER)
    expect(effective.ownerIds).toEqual([OWNER])
  })

  it('lets a valid runtime record take over only when YAML is empty', () => {
    const effective = resolveEffectiveOwnerBinding({ ownerIds: [] }, '', bindingRecord(OWNER))
    expect(effective).toEqual({
      source: 'runtime_binding',
      locked: false,
      managementOwnerId: OWNER,
      ownerIds: [OWNER],
      channels: bindingRecord(OWNER).channels,
    })
  })

  it('returns unbound when both YAML and the runtime record are absent or malformed', () => {
    expect(resolveEffectiveOwnerBinding(undefined, '', undefined)).toEqual({
      source: 'unbound',
      locked: false,
      managementOwnerId: '',
      ownerIds: [],
      channels: [],
    })
    const malformed = { ...bindingRecord(OTHER), channels: [] } as RuntimeOwnerBindingRecord
    expect(resolveEffectiveOwnerBinding(undefined, '', malformed).source).toBe('unbound')
    expect(isValidRuntimeOwnerBindingRecord(malformed)).toBe(false)
    expect(isValidRuntimeOwnerBindingRecord({ ...bindingRecord(), managementOwnerId: 'not-a-qq' })).toBe(false)
    expect(isValidRuntimeOwnerBindingRecord(bindingRecord())).toBe(true)
  })
})

describe('ensureLocalBridgeSecrets: 0600 atomic local persistence', () => {
  it('creates two independent 32-byte hex secrets with 0600 and reuses the same pair', () => {
    const dir = tempDir()
    const first = ensureLocalBridgeSecrets(dir)
    expect(first.hostCapability).toMatch(/^[0-9a-f]{64}$/)
    expect(first.routerAuthToken).toMatch(/^[0-9a-f]{64}$/)
    expect(first.hostCapability).not.toBe(first.routerAuthToken)
    const path = join(dir, 'host-bridge-secrets.json')
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ hostCapability: first.hostCapability, routerAuthToken: first.routerAuthToken })
    expect(ensureLocalBridgeSecrets(dir)).toEqual(first)
  })

  it('never writes a local file when YAML already configured the secrets', () => {
    const dir = tempDir()
    const hostCapability = 'a'.repeat(64)
    const transportToken = 'b'.repeat(64)
    expect(ensureLocalBridgeSecrets(dir, { hostCapability, transportToken })).toEqual({ hostCapability, routerAuthToken: transportToken })
    expect(existsSync(join(dir, 'host-bridge-secrets.json'))).toBe(false)
  })

  it('fails closed on a corrupt local secrets file instead of silently rotating it', () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'host-bridge-secrets.json'), '{"hostCapability":"short","routerAuthToken":"short"}')
    expect(() => ensureLocalBridgeSecrets(dir)).toThrow('BRIDGE_SECRETS_INVALID')
  })
})

describe('auditFiveLayers / alignMissingLayers', () => {
  it('reports the five layers in order and never leaks the bound account id in detail text', () => {
    const audit = auditFiveLayers({
      binding: runtimeBinding(),
      settings: settingsOf({ sourceAllowed: false, generalRegistered: false, defaultTier: 'read-only', webResearchEnabled: false }),
      channelAllowUsers: [],
      searchBackendAvailable: true,
      pathExists: () => true,
    })
    expect(audit.map(item => [item.layer, item.status, item.autoFixable])).toEqual([
      ['channel_whitelist', 'missing', true],
      ['host_acl', 'ok', false],
      ['source_allowed', 'missing', true],
      ['workspace_ready', 'missing', true],
      ['ov_subject_binding', 'not_applicable', false],
    ])
    expect(JSON.stringify(audit)).not.toContain(OWNER)
  })

  it('aligns only the writable SQLite / bridge gaps through the injected callbacks', () => {
    const calls: string[] = []
    const result = alignMissingLayers({
      binding: runtimeBinding(),
      settings: settingsOf({ sourceAllowed: false, generalRegistered: false, defaultTier: 'read-only', webResearchEnabled: false }),
      channelAllowUsers: [],
      searchBackendAvailable: true,
      pathExists: () => true,
      apply: {
        extendChannelAllowUsers: ownerId => calls.push(`channel:${ownerId}`),
        addSourceAllowed: ownerId => calls.push(`source:${ownerId}`),
        ensureDefaultWorkspace: plan => calls.push(`workspace:${plan.generalPath}`),
        setDefaultTier: tier => calls.push(`tier:${tier}`),
        enableWebResearch: () => calls.push('web'),
      },
    })
    expect(result.applied).toEqual(['channel_whitelist', 'source_allowed', 'workspace_ready'])
    expect(result.skipped).toEqual([])
    expect(calls).toEqual([`channel:${OWNER}`, `source:${OWNER}`, 'workspace:/tmp/myfish/projects/general', 'tier:workspace-write', 'web'])
  })

  it('keeps static YAML and OpenViking conflicts read-only while still fixing writable layers', () => {
    const calls: string[] = []
    const binding = resolveEffectiveOwnerBinding({ managementOwnerId: OTHER, ownerIds: [OTHER] }, OTHER, bindingRecord(OWNER))
    const result = alignMissingLayers({
      binding,
      settings: settingsOf({ owner: OTHER, sourceAllowed: false }),
      channelAllowUsers: [OTHER],
      hostAcl: { managementOwnerId: OTHER, ownerIds: [OTHER] },
      memory: { authorityAdmission: true, subject: 'opaque-subject', ownerId: OWNER },
      pathExists: () => true,
      apply: { addSourceAllowed: ownerId => calls.push(`source:${ownerId}`) },
    })
    expect(result.audit.find(item => item.layer === 'ov_subject_binding')).toMatchObject({ status: 'conflict', autoFixable: false })
    expect(result.audit.find(item => item.layer === 'host_acl')).toMatchObject({ status: 'ok', autoFixable: false })
    expect(result.applied).toEqual(['source_allowed'])
    expect(result.skipped).toEqual(['ov_subject_binding'])
    expect(calls).toEqual([`source:${OTHER}`])
  })

  it('accepts a dynamic OpenViking subject only after the owner is bound', () => {
    const bound = auditFiveLayers({
      binding: runtimeBinding(),
      settings: settingsOf(),
      channelAllowUsers: [OWNER],
      memory: { authorityAdmission: true, subject: 'ov-subject-1' },
      pathExists: () => true,
    })
    expect(bound.find(item => item.layer === 'ov_subject_binding')).toMatchObject({ status: 'ok', autoFixable: false })

    const unbound = auditFiveLayers({
      binding: resolveEffectiveOwnerBinding(undefined, '', undefined),
      settings: settingsOf(),
      channelAllowUsers: [],
      memory: { authorityAdmission: true, subject: 'ov-subject-1' },
      pathExists: () => true,
    })
    expect(unbound.find(item => item.layer === 'ov_subject_binding')).toMatchObject({ status: 'missing', autoFixable: false })
    expect(unbound.find(item => item.layer === 'channel_whitelist')).toMatchObject({ status: 'missing', autoFixable: false })
  })
})

describe('8-character pairing-code state machine', () => {
  it('generates an 8-character unambiguous code and a five-minute TTL', () => {
    const store = new MemoryStore()
    const window = startedWindow(startPairing(store, 'qq', T0))
    expect(window.code).toHaveLength(PAIRING_CODE_LENGTH)
    expect([...window.code].every(character => PAIRING_CODE_ALPHABET.includes(character))).toBe(true)
    expect(Date.parse(window.expiresAt) - Date.parse(window.createdAt)).toBe(PAIRING_TTL_MS)
    expect(PAIRING_MAX_ATTEMPTS).toBe(5)
    expect(store.get(KV.onboarding.pairingWindow)).toEqual(window)
    expect(activePairingStatus(store, at(60))).toMatchObject({ active: true, code: window.code, attemptsRemaining: 5, remainingMs: 4 * 60 * 1000 })
  })

  it('is single-active until cancelled', () => {
    const store = new MemoryStore()
    startedWindow(startPairing(store, 'qq', T0))
    expect(startPairing(store, 'qq', at(10))).toEqual({ ok: false, code: 'PAIRING_ALREADY_ACTIVE' })
    expect(cancelPairing(store)).toBe(true)
    expect(cancelPairing(store)).toBe(false)
    expect(activePairingStatus(store, at(20))).toEqual({ active: false })
    expect(startPairing(store, 'qq', at(30)).ok).toBe(true)
  })

  it('expires the window at the five-minute boundary and clears it', () => {
    const store = new MemoryStore()
    const window = startedWindow(startPairing(store, 'qq', T0))
    expect(activePairingStatus(store, at(299)).active).toBe(true)
    expect(activePairingStatus(store, at(300))).toEqual({ active: false })
    expect(store.get(KV.onboarding.pairingWindow)).toBeUndefined()
    expect(consumePairingAttempt(store, { channel: 'qq', accountId: OWNER, text: window.code, audience: 'private', now: at(300) }))
      .toEqual({ ok: false, code: 'NO_ACTIVE_WINDOW' })
  })

  it('burns one attempt per wrong 8-character code and invalidates the window on the fifth', () => {
    const store = new MemoryStore()
    const window = startedWindow(startPairing(store, 'qq', T0))
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const result = consumePairingAttempt(store, { channel: 'qq', accountId: OWNER, text: wrongCode(window.code), audience: 'private', now: at(attempt) })
      expect(result).toEqual({ ok: false, code: 'CODE_MISMATCH', attemptsRemaining: 5 - attempt })
    }
    expect(consumePairingAttempt(store, { channel: 'qq', accountId: OWNER, text: wrongCode(window.code), audience: 'private', now: at(5) }))
      .toEqual({ ok: false, code: 'TOO_MANY_ATTEMPTS', attemptsRemaining: 0 })
    expect(store.get(KV.onboarding.pairingWindow)).toBeUndefined()
    expect(activePairingStatus(store, at(6))).toEqual({ active: false })
    expect(consumePairingAttempt(store, { channel: 'qq', accountId: OWNER, text: window.code, audience: 'private', now: at(7) }))
      .toEqual({ ok: false, code: 'NO_ACTIVE_WINDOW' })
  })

  it('refuses injected, replayed and group messages without burning an attempt', () => {
    const store = new MemoryStore()
    const window = startedWindow(startPairing(store, 'qq', T0))
    const candidates = [
      { channel: 'qq' as const, accountId: OWNER, text: window.code, audience: 'private' as const, injected: true, now: at(1) },
      { channel: 'qq' as const, accountId: OWNER, text: window.code, audience: 'private' as const, replayed: true, now: at(2) },
      { channel: 'qq' as const, accountId: OWNER, text: window.code, audience: 'group' as const, now: at(3) },
    ]
    for (const candidate of candidates) expect(consumePairingAttempt(store, candidate)).toEqual({ ok: false, code: 'NOT_REAL_PRIVATE' })
    expect(activePairingStatus(store, at(4))).toMatchObject({ active: true, attemptsRemaining: 5 })
  })

  it('binds the sending account on the correct code, atomically writing the record and clearing the window', () => {
    const store = new MemoryStore()
    const window = startedWindow(startPairing(store, 'qq', T0))
    const result = consumePairingAttempt(store, { channel: 'qq', accountId: OWNER, text: ` ${window.code.toLowerCase()} `, audience: 'private', now: at(1) })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('expected a successful bind')
    expect(result.record.managementOwnerId).toBe(OWNER)
    expect(result.record.channels).toEqual([{ channel: 'qq', accountId: OWNER, boundAt: at(1), via: 'pairing_code' }])
    expect(store.get(KV.onboarding.channelBindings)).toEqual(result.record)
    expect(store.get(KV.onboarding.pairingWindow)).toBeUndefined()
    expect(startPairing(store, 'qq', at(2))).toEqual({ ok: false, code: 'ALREADY_BOUND' })
  })

  it('refuses to open a window while a static YAML owner is configured', () => {
    expect(startPairing(new MemoryStore(), 'qq', T0, { managementOwnerId: OWNER })).toEqual({ ok: false, code: 'STATIC_LOCKED' })
    expect(startPairing(new MemoryStore(), 'qq', T0, { ownerIds: [OWNER] })).toEqual({ ok: false, code: 'STATIC_LOCKED' })
    const observed = new MemoryStore()
    observed.set(KV.router.channelPolicy, { owner_ids: [OWNER], allowed_groups: [] })
    expect(startPairing(observed, 'qq', T0)).toEqual({ ok: false, code: 'STATIC_LOCKED' })
  })

  it('manual fallback validates a positive QQ id, refuses an existing bind and static lock, and closes any window', () => {
    const store = new MemoryStore()
    startedWindow(startPairing(store, 'qq', T0))
    const manual = bindOwnerManual(store, { channel: 'qq', accountId: OTHER }, at(1))
    expect(manual.ok).toBe(true)
    if (!manual.ok) throw new Error('expected a manual bind')
    expect(manual.record.channels).toEqual([{ channel: 'qq', accountId: OTHER, boundAt: at(1), via: 'manual_web' }])
    expect(store.get(KV.onboarding.pairingWindow)).toBeUndefined()
    expect(bindOwnerManual(store, { channel: 'qq', accountId: OWNER }, at(2))).toEqual({ ok: false, code: 'ALREADY_BOUND' })
    expect(bindOwnerManual(new MemoryStore(), { channel: 'qq', accountId: 'abc' }, T0)).toEqual({ ok: false, code: 'INVALID_ACCOUNT' })
    expect(bindOwnerManual(new MemoryStore(), { channel: 'qq', accountId: '01234' }, T0)).toEqual({ ok: false, code: 'INVALID_ACCOUNT' })
    expect(bindOwnerManual(new MemoryStore(), { channel: 'qq', accountId: OWNER }, T0, { ownerIds: [OWNER] }))
      .toEqual({ ok: false, code: 'STATIC_LOCKED' })
  })
})

describe('postBindOpeningMessage / advanceToCollectingOnBind handoff', () => {
  it('confirms the exclusive administrator grant and asks for the AI name and owner address', () => {
    const message = postBindOpeningMessage({})
    for (const keyword of ['唯一管理员', '对话', '派工', '联网', '称呼', '名字']) expect(message).toContain(keyword)
    expect(postBindOpeningMessage({ aiName: '小鱼', ownerAddress: '小明' })).toContain('小明')
  })

  it('starts the #21 flow at collecting turn 0 and feeds straight into advanceOnboarding', () => {
    const record = advanceToCollectingOnBind(null, OWNER, T0)
    expect(record).toEqual({ turn: 0, stage: 'collecting', draft: {}, updatedAt: T0 })
    const step = advanceOnboarding({
      context: { ownerId: OWNER, actorId: OWNER, audience: 'owner_private' },
      session: record,
      text: '叫我小明，你叫小鱼',
      at: at(1),
    })
    expect(step.kind).toBe('reply')
    if (step.kind !== 'reply') throw new Error('expected a reply step')
    expect(step.session.stage).toBe('awaiting_confirm')
    expect(step.session.draft).toEqual({ aiName: '小鱼', ownerAddress: '小明' })
  })

  it('reads an existing draft from a store reader and resets only the stage and turn', () => {
    const store = new MemoryStore()
    const existing: OnboardingSessionRecord = {
      turn: 2,
      stage: 'paused_for_task',
      draft: { aiName: '小鱼' },
      updatedAt: '2025-12-31T00:00:00.000Z',
    }
    store.set(KV.onboarding.session(OWNER), existing)
    expect(advanceToCollectingOnBind(store, OWNER, T0)).toEqual({ turn: 0, stage: 'collecting', draft: { aiName: '小鱼' }, updatedAt: T0 })
  })
})
