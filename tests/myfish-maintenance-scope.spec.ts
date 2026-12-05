/**
 * R4/R5 closeout (package B, strict mode): the SA-side `maintenanceScopeInputs` bridge.
 *
 * The memory plugin's permit relay asks the host authority for one (subject, scope, sources, epoch) tuple per DSH
 * Session and relays it to the OpenViking authority admission endpoint. This suite pins the fail-closed contract:
 *
 * - only the exact DSH agent-session id of a registered, currently permitted memory Session resolves;
 * - the subject is the trusted management owner (the OpenViking user namespace the protected memory belongs to);
 * - sources are the SAME audience's registered canonical sources with their live generations, never another scope's;
 * - a stale/revoked/missing candidate, a truncated selection, an empty source set or a locally withdrawn but not
 *   yet relayed source refuses the whole tuple (no source-filtered subset is ever admitted);
 * - no callback wiring means `null` (dormant: the OpenViking plugin only consults this behind its default-off
 *   `authorityAdmission` switch).
 *
 * The second half pins the long-term lifecycle: a SEPARATE strict-v2 durable provenance window (≤32, independent of
 * capture-binding retention; the legacy tuple above is untouched) and read-only `maintenanceWithdrawals` metadata
 * derived from preserved original-owner source facts / provable scope revocations.
 */
import { describe, expect, it } from 'vitest'
import {
  createMyFishMemoryAuthority,
  type AuthorityMaintenanceSessionScope,
  type AuthorityMaintenanceSource,
  type AuthorityProvenanceSource,
  type AuthoritySourceState,
  type MaintenanceWithdrawal,
  type MyFishMemoryAuthority,
  type MyFishMemoryAuthoritySource,
} from '../src/router/myfish-memory-authority.ts'
import { KV } from '../src/kv.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

const GROUP_A = 'qq:group:20001'
const GROUP_B = 'qq:group:20002'
const OWNER = '10001'

const GROUP_SOURCE_A: AuthorityMaintenanceSource = {
  id: 'myfish:inbound:qq:v1:90000:group:20001:evt-a',
  scopeId: GROUP_A,
  ownerId: OWNER,
  revision: 'rev-a',
  generation: 1,
}
const GROUP_SOURCE_B: AuthorityMaintenanceSource = {
  id: 'myfish:inbound:qq:v1:90000:group:20001:evt-b',
  scopeId: GROUP_A,
  ownerId: OWNER,
  revision: 'rev-b',
  generation: 3,
}
const PRIVATE_SOURCE: AuthorityMaintenanceSource = {
  id: 'myfish:inbound:qq:v1:90000:private:10001:evt-p',
  scopeId: 'qq:private:10001',
  ownerId: OWNER,
  revision: 'rev-p',
  generation: 1,
}

const groupScope = (): AuthorityMaintenanceSessionScope => ({ scopeId: GROUP_A, allow_self: false, peer_ids: ['qq-group-20001'] })
const privateScope = (): AuthorityMaintenanceSessionScope => ({ scopeId: 'qq:private:10001', allow_self: true, peer_ids: [] })

const baseSource = (overrides: Partial<MyFishMemoryAuthoritySource> = {}): MyFishMemoryAuthoritySource => ({
  ownerId: () => OWNER,
  policyEpoch: () => 0,
  audienceOf: () => null,
  sourceState: () => ({ denied: false, generation: 0, revision: null }),
  sentReceipt: () => null,
  inboundCapture: () => null,
  inboundReceipt: () => null,
  sentCapture: () => null,
  dialogueSession: () => false,
  ...overrides,
})

const liveState = (source: AuthorityMaintenanceSource): AuthoritySourceState => ({
  denied: false,
  generation: source.generation,
  revision: source.revision,
})

interface BridgeOptions {
  readonly scope?: AuthorityMaintenanceSessionScope | null
  readonly scopeOf?: (sessionId: string) => AuthorityMaintenanceSessionScope | null
  readonly ids?: readonly string[] | null
  readonly sources?: Readonly<Record<string, AuthorityMaintenanceSource | null>>
  readonly states?: Readonly<Record<string, AuthoritySourceState>>
  readonly epoch?: number
}

const bridge = (options: BridgeOptions = {}): MyFishMemoryAuthority => {
  const canonical: Record<string, AuthorityMaintenanceSource | null> = options.sources ?? {
    [GROUP_SOURCE_A.id]: GROUP_SOURCE_A,
    [GROUP_SOURCE_B.id]: GROUP_SOURCE_B,
  }
  const states = options.states ?? Object.fromEntries(
    Object.entries(canonical)
      .filter((entry): entry is [string, AuthorityMaintenanceSource] => entry[1] !== null)
      .map(([id, source]) => [id, liveState(source)] as const),
  )
  const ids = options.ids === undefined ? [GROUP_SOURCE_A.id, GROUP_SOURCE_B.id] : options.ids
  return createMyFishMemoryAuthority(baseSource({
    policyEpoch: () => options.epoch ?? 0,
    maintenanceScopeOfSession: options.scopeOf ?? (() => options.scope === undefined ? groupScope() : options.scope),
    maintenanceSourceIds: () => ids,
    maintenanceSource: id => canonical[id] ?? null,
    sourceState: id => states[id] ?? { denied: false, generation: 0, revision: null },
  }))
}

describe('maintenanceScopeInputs: closed tuple for one Session', () => {
  it('resolves a group Session to the owner subject, the exact peer scope and the same-audience generations', () => {
    const authority = bridge()
    expect(authority.maintenanceScopeInputs('role-group-a')).toEqual({
      subject: OWNER,
      allow_self: false,
      peer_ids: ['qq-group-20001'],
      sources: [
        { source_id: GROUP_SOURCE_A.id, generation: 1 },
        { source_id: GROUP_SOURCE_B.id, generation: 3 },
      ],
      policy_epoch: 0,
    })
  })

  it('resolves an owner-private Session to self and never mixes another audience source in', () => {
    const authority = bridge({
      scope: privateScope(),
      ids: [PRIVATE_SOURCE.id],
      sources: { [PRIVATE_SOURCE.id]: PRIVATE_SOURCE },
    })
    expect(authority.maintenanceScopeInputs('role-private')).toEqual({
      subject: OWNER,
      allow_self: true,
      peer_ids: [],
      sources: [{ source_id: PRIVATE_SOURCE.id, generation: 1 }],
      policy_epoch: 0,
    })
  })

  it('deduplicates repeated candidates and relays the exact policy epoch', () => {
    const authority = bridge({ ids: [GROUP_SOURCE_A.id, GROUP_SOURCE_A.id], epoch: 7 })
    const inputs = authority.maintenanceScopeInputs('role-group-a')
    expect(inputs?.sources).toEqual([{ source_id: GROUP_SOURCE_A.id, generation: 1 }])
    expect(inputs?.policy_epoch).toBe(7)
  })

  it('is dormant without the host callbacks: no maintenanceScopeInputs wiring means no tuple', () => {
    expect(createMyFishMemoryAuthority(baseSource()).maintenanceScopeInputs('role-group-a')).toBeNull()
    const partial = createMyFishMemoryAuthority(baseSource({
      maintenanceScopeOfSession: () => groupScope(),
      maintenanceSource: () => GROUP_SOURCE_A,
    }))
    expect(partial.maintenanceScopeInputs('role-group-a')).toBeNull()
  })

  it('refuses an unbound owner, an unknown epoch and malformed Session ids', () => {
    const unbound = createMyFishMemoryAuthority(baseSource({ ownerId: () => '  ' }))
    expect(unbound.maintenanceScopeInputs('role-group-a')).toBeNull()
    for (const epoch of [-1, 1.5, Number.NaN]) {
      expect(bridge({ epoch }).maintenanceScopeInputs('role-group-a')).toBeNull()
    }
    for (const sessionId of ['', ' ', 'role group', 'role\n', 'x'.repeat(257), 7 as unknown as string]) {
      expect(bridge().maintenanceScopeInputs(sessionId)).toBeNull()
    }
  })

  it('refuses an unregistered, task or revoked Session (null scope)', () => {
    expect(bridge({ scope: null }).maintenanceScopeInputs('role-unknown')).toBeNull()
    const task = { scopeId: 'qq:group:20001', allow_self: false, peer_ids: ['qq-group-20001'], extra: true } as unknown as AuthorityMaintenanceSessionScope
    expect(bridge({ scope: task }).maintenanceScopeInputs('role-group-a')).toBeNull()
  })

  it('refuses a scope that does not describe the exact audience (peer/owner mismatch, unknown kind)', () => {
    const cases: unknown[] = [
      { scopeId: GROUP_A, allow_self: false, peer_ids: ['qq-group-20002'] },
      { scopeId: GROUP_A, allow_self: false, peer_ids: ['qq-group-20001', 'qq-group-20002'] },
      { scopeId: GROUP_A, allow_self: true, peer_ids: [] },
      { scopeId: 'qq:private:10002', allow_self: true, peer_ids: [] },
      { scopeId: 'qq:private:10001', allow_self: true, peer_ids: ['qq-group-20001'] },
      { scopeId: 'task:t-1', allow_self: true, peer_ids: [] },
      { scopeId: GROUP_A, allow_self: 'yes', peer_ids: ['qq-group-20001'] },
      { scopeId: GROUP_A, allow_self: false, peer_ids: [7] },
      { scopeId: GROUP_A, allow_self: false, peer_ids: ['qq-group-20001', 'qq-group-20001'] },
    ]
    for (const scope of cases) {
      expect(bridge({ scope: scope as AuthorityMaintenanceSessionScope }).maintenanceScopeInputs('role-group-a')).toBeNull()
    }
  })

  it('refuses the whole tuple when any same-audience candidate is stale, revoked or missing', () => {
    // A missing canonical binding (revoked/unknown) is not silently dropped.
    expect(bridge({
      sources: { [GROUP_SOURCE_A.id]: GROUP_SOURCE_A, [GROUP_SOURCE_B.id]: null },
    }).maintenanceScopeInputs('role-group-a')).toBeNull()
    // A durable tombstone/generation deny.
    expect(bridge({ states: {
      [GROUP_SOURCE_A.id]: { denied: true, generation: 2, revision: 'rev-a' },
      [GROUP_SOURCE_B.id]: liveState(GROUP_SOURCE_B),
    } }).maintenanceScopeInputs('role-group-a')).toBeNull()
    // A stale generation and a mismatched revision.
    expect(bridge({ states: {
      [GROUP_SOURCE_A.id]: { denied: false, generation: 2, revision: 'rev-a' },
      [GROUP_SOURCE_B.id]: liveState(GROUP_SOURCE_B),
    } }).maintenanceScopeInputs('role-group-a')).toBeNull()
    expect(bridge({ states: {
      [GROUP_SOURCE_A.id]: { denied: false, generation: 1, revision: 'rev-old' },
      [GROUP_SOURCE_B.id]: liveState(GROUP_SOURCE_B),
    } }).maintenanceScopeInputs('role-group-a')).toBeNull()
    // Generation 0 / null revision is not a live source.
    expect(bridge({ states: {
      [GROUP_SOURCE_A.id]: { denied: false, generation: 0, revision: null },
      [GROUP_SOURCE_B.id]: liveState(GROUP_SOURCE_B),
    } }).maintenanceScopeInputs('role-group-a')).toBeNull()
    // A malformed host state is authority unavailability, not a revoke.
    expect(bridge({ states: { [GROUP_SOURCE_A.id]: { denied: false, generation: -1, revision: null } } })
      .maintenanceScopeInputs('role-group-a')).toBeNull()
  })

  it('refuses a candidate whose canonical facts name another owner or another audience', () => {
    expect(bridge({ sources: {
      [GROUP_SOURCE_A.id]: { ...GROUP_SOURCE_A, ownerId: '10002' },
      [GROUP_SOURCE_B.id]: GROUP_SOURCE_B,
    } }).maintenanceScopeInputs('role-group-a')).toBeNull()
    expect(bridge({ sources: {
      [GROUP_SOURCE_A.id]: { ...GROUP_SOURCE_A, scopeId: GROUP_B },
      [GROUP_SOURCE_B.id]: GROUP_SOURCE_B,
    } }).maintenanceScopeInputs('role-group-a')).toBeNull()
    expect(bridge({ sources: {
      [GROUP_SOURCE_A.id]: { ...GROUP_SOURCE_A, id: 'myfish:inbound:other' },
      [GROUP_SOURCE_B.id]: GROUP_SOURCE_B,
    } }).maintenanceScopeInputs('role-group-a')).toBeNull()
    expect(bridge({ sources: {
      [GROUP_SOURCE_A.id]: { ...GROUP_SOURCE_A, extra: true } as AuthorityMaintenanceSource,
      [GROUP_SOURCE_B.id]: GROUP_SOURCE_B,
    } }).maintenanceScopeInputs('role-group-a')).toBeNull()
  })

  it('never authorizes an empty or truncated source set', () => {
    expect(bridge({ ids: [] }).maintenanceScopeInputs('role-group-a')).toBeNull()
    expect(bridge({ ids: null }).maintenanceScopeInputs('role-group-a')).toBeNull()
    expect(bridge({ ids: [7 as unknown as string] }).maintenanceScopeInputs('role-group-a')).toBeNull()
    const many = Array.from({ length: 65 }, (_, index) => `myfish:inbound:qq:v1:90000:group:20001:evt-${index}`)
    expect(bridge({
      ids: many,
      sources: Object.fromEntries(many.map(id => [id, { ...GROUP_SOURCE_A, id }] as const)),
    }).maintenanceScopeInputs('role-group-a')).toBeNull()
  })

  it('refuses a tuple whose owner, epoch or scope changed during enumeration', () => {
    let ownerReads = 0
    const ownerRace = createMyFishMemoryAuthority(baseSource({
      ownerId: () => (++ownerReads === 1 ? OWNER : '10002'),
      maintenanceScopeOfSession: () => groupScope(),
      maintenanceSourceIds: () => [GROUP_SOURCE_A.id],
      maintenanceSource: () => GROUP_SOURCE_A,
      sourceState: () => liveState(GROUP_SOURCE_A),
    }))
    expect(ownerRace.maintenanceScopeInputs('role-group-a')).toBeNull()

    let epochReads = 0
    const epochRace = createMyFishMemoryAuthority(baseSource({
      policyEpoch: () => (++epochReads === 1 ? 0 : 1),
      maintenanceScopeOfSession: () => groupScope(),
      maintenanceSourceIds: () => [GROUP_SOURCE_A.id],
      maintenanceSource: () => GROUP_SOURCE_A,
      sourceState: () => liveState(GROUP_SOURCE_A),
    }))
    expect(epochRace.maintenanceScopeInputs('role-group-a')).toBeNull()

    let scopeReads = 0
    const scopeRace = createMyFishMemoryAuthority(baseSource({
      maintenanceScopeOfSession: () => (++scopeReads === 1 ? groupScope() : privateScope()),
      maintenanceSourceIds: () => [GROUP_SOURCE_A.id],
      maintenanceSource: () => GROUP_SOURCE_A,
      sourceState: () => liveState(GROUP_SOURCE_A),
    }))
    expect(scopeRace.maintenanceScopeInputs('role-group-a')).toBeNull()
  })

  it('turns a throwing host callback into null instead of a partial tuple', () => {
    const throwing = createMyFishMemoryAuthority(baseSource({
      maintenanceScopeOfSession: () => groupScope(),
      maintenanceSourceIds: () => { throw new Error('host detail') },
    }))
    expect(throwing.maintenanceScopeInputs('role-group-a')).toBeNull()
    const badSource = createMyFishMemoryAuthority(baseSource({
      maintenanceScopeOfSession: () => groupScope(),
      maintenanceSourceIds: () => [GROUP_SOURCE_A.id],
      maintenanceSource: () => { throw new Error('host detail') },
    }))
    expect(badSource.maintenanceScopeInputs('role-group-a')).toBeNull()
  })
})

// ---------------------------------------------------------------------------------------------
// Runtime composition: the real durable Session scope, canonical source ledger and withdrawals.
// ---------------------------------------------------------------------------------------------

interface SeededInbound {
  readonly messageId: string
  readonly sourceId: string
}

/** Seed one durable canonical inbound exactly as the Router does: Trigger + channel receive + capture binding. */
function seedCanonicalInbound(host: Host, input: {
  readonly id: string
  readonly kind: 'private' | 'group'
  readonly conversationId: string
  readonly actorId: string
  readonly eventSuffix: string
}): SeededInbound {
  const eventKey = `qq:v1:90000:${input.kind}:${input.conversationId}:${input.eventSuffix}`
  const audience = input.kind === 'group'
    ? { kind: 'group' as const, id: input.conversationId }
    : { kind: 'owner_private' as const }
  const trigger = {
    id: eventKey, source: 'qq', threads: [{ source: 'qq', id: input.conversationId }],
    actor: { source: 'qq', id: input.actorId }, human: true, at: '2026-11-29T00:00:00.000Z', text: 'synthetic source',
    channel: { source: 'qq', thread: input.conversationId, address: { conversation_id: input.conversationId, kind: input.kind } },
    meta: { event_key: eventKey, source_event_id: input.eventSuffix, bot_id: 90000,
      audience, injected: false, replayed: false, control: false },
  }
  host.runtime.store.triggers.save(trigger as never)
  host.runtime.store.channelReceive.put({ event_key: eventKey, payload_sha256: 'c'.repeat(64), args_digest: '',
    trigger_id: eventKey, audience, received_at_ms: 1_700_000_000_000 })
  const internals = host.runtime as unknown as {
    recordInboundCapture(messageId: string, trigger: unknown, audience: 'group' | 'private'): void
  }
  const messageId = `msg-${input.id}`
  internals.recordInboundCapture(messageId, trigger, input.kind)
  return { messageId, sourceId: `myfish:inbound:${eventKey}` }
}

const startScopedHost = async (): Promise<Host> => {
  const host = await startRuntime()
  host.runtime.setManagementOwnerIdSource(() => OWNER)
  host.runtime.setChannelPolicySource(() => ({ owner_ids: [OWNER], allowed_groups: ['20001', '20002'] }))
  host.runtime.observeChannelPolicy()
  return host
}

const authorityOf = (host: Host): MyFishMemoryAuthority =>
  (host.ctx as unknown as { get(name: string): unknown }).get('myFishMemoryAuthority') as MyFishMemoryAuthority

const recordScope = (host: Host, sessionId: string, input: {
  readonly logicalSessionId: string
  readonly audience: 'group' | 'private'
  readonly groupId?: string
  /** The admitted generation (`RoleOpenInput.generation`); a fresh Session is generation 1. */
  readonly generation?: number
}): void => {
  (host.runtime as unknown as { recordMemoryScope(sessionId: string, input: unknown): void })
    .recordMemoryScope(sessionId, { generation: 1, ...input })
}

describe('Runtime maintenanceScopeInputs: durable same-audience tuple', () => {
  it('returns only the exact DSH Session scope and the same-audience canonical generations', async () => {
    const host = await startScopedHost()
    try {
      const groupA = seedCanonicalInbound(host, { id: 'g-a', kind: 'group', conversationId: '20001', actorId: '123456', eventSuffix: 'evt-a' })
      const groupB = seedCanonicalInbound(host, { id: 'g-b', kind: 'group', conversationId: '20002', actorId: '123456', eventSuffix: 'evt-b' })
      const privateSource = seedCanonicalInbound(host, { id: 'p-a', kind: 'private', conversationId: OWNER, actorId: OWNER, eventSuffix: 'evt-p' })
      recordScope(host, 'role-group-a', { logicalSessionId: 'brain:group:20001', audience: 'group', groupId: '20001' })
      recordScope(host, 'role-private', { logicalSessionId: 'dialogue:private:10001', audience: 'private' })
      const authority = authorityOf(host)

      const groupInputs = authority.maintenanceScopeInputs('role-group-a')
      expect(groupInputs).toMatchObject({ subject: OWNER, allow_self: false, peer_ids: ['qq-group-20001'] })
      expect(groupInputs?.sources).toEqual([{ source_id: groupA.sourceId, generation: 1 }])
      expect(groupInputs?.sources).not.toContainEqual({ source_id: groupB.sourceId, generation: 1 })
      expect(groupInputs?.sources).not.toContainEqual({ source_id: privateSource.sourceId, generation: 1 })
      expect(groupInputs?.policy_epoch).toBe(0)

      expect(authority.maintenanceScopeInputs('role-private')).toEqual({
        subject: OWNER,
        allow_self: true,
        peer_ids: [],
        sources: [{ source_id: privateSource.sourceId, generation: 1 }],
        policy_epoch: 0,
      })

      // The exact DSH agent-session id is the only key: the OpenViking-derived id is not a registration.
      expect(authority.maintenanceScopeInputs('dsh-role-group-a')).toBeNull()
      expect(authority.maintenanceScopeInputs('role-unknown')).toBeNull()
    } finally {
      await host.stop()
    }
  })

  it('refuses a scope with no canonical source and a scope whose policy/owner no longer covers it', async () => {
    const host = await startScopedHost()
    try {
      seedCanonicalInbound(host, { id: 'g-a2', kind: 'group', conversationId: '20001', actorId: '123456', eventSuffix: 'evt-a2' })
      recordScope(host, 'role-empty', { logicalSessionId: 'brain:group:20002', audience: 'group', groupId: '20002' })
      const authority = authorityOf(host)
      expect(authority.maintenanceScopeInputs('role-empty')).toBeNull()

      // Owner withdrawal closes the scope before any permit tuple exists.
      recordScope(host, 'role-group-a2', { logicalSessionId: 'brain:group:20001', audience: 'group', groupId: '20001' })
      expect(authority.maintenanceScopeInputs('role-group-a2')).not.toBeNull()
      host.runtime.setManagementOwnerIdSource(() => '99999')
      host.runtime.setChannelPolicySource(() => ({ owner_ids: ['99999'], allowed_groups: ['20001'] }))
      host.runtime.observeChannelPolicy()
      expect(authority.maintenanceScopeInputs('role-group-a2')).toBeNull()
    } finally {
      await host.stop()
    }
  })

  it('refuses the affected scope for a local tombstone that was never relayed, even after a policy regrant', async () => {
    const host = await startScopedHost()
    try {
      const withdrawn = seedCanonicalInbound(host, { id: 'g-w', kind: 'group', conversationId: '20001', actorId: '123456', eventSuffix: 'evt-w' })
      const survivor = seedCanonicalInbound(host, { id: 'g-w2', kind: 'group', conversationId: '20001', actorId: '123456', eventSuffix: 'evt-w2' })
      const other = seedCanonicalInbound(host, { id: 'g-w3', kind: 'group', conversationId: '20002', actorId: '123456', eventSuffix: 'evt-w3' })
      recordScope(host, 'role-withdrawn', { logicalSessionId: 'brain:group:20001', audience: 'group', groupId: '20001' })
      recordScope(host, 'role-other', { logicalSessionId: 'brain:group:20002', audience: 'group', groupId: '20002' })
      const authority = authorityOf(host)
      expect(authority.maintenanceScopeInputs('role-withdrawn')?.sources).toHaveLength(2)
      expect(authority.maintenanceScopeInputs('role-other')).not.toBeNull()

      // A durable canonical tombstone whose source-meta ledger row was released by the durable revoke, leaving
      // another live source in the SAME scope. Without the unrelayed-withdrawal fence the tuple would silently fall
      // back to a one-source subset; with it the whole scope refuses until the provider record catches up.
      host.runtime.store.set(KV.router.sourceTombstone(withdrawn.sourceId), {
        generation: 1, revision: 'c'.repeat(64), reason: 'fixture unrelayed withdrawal', at: '2026-11-29T00:00:00.000Z',
      })
      host.runtime.store.delete(KV.router.sourceMeta(withdrawn.sourceId))
      expect(authority.maintenanceScopeInputs('role-withdrawn')).toBeNull()
      // A same-audience sibling group is not affected by another scope's withdrawal.
      expect(authority.maintenanceScopeInputs('role-other')).not.toBeNull()

      // A regrant/policy re-read does not reopen the withdrawn scope.
      host.runtime.observeChannelPolicy()
      expect(authority.maintenanceScopeInputs('role-withdrawn')).toBeNull()

      // A non-canonical (ticket) tombstone is unrelated to memory provenance and must not block.
      host.runtime.store.set(KV.router.sourceTombstone('ticket:fixture'), {
        generation: 1, revision: 'r1', reason: 'ticket ended', at: '2026-11-29T00:00:00.000Z',
      })
      expect(authority.maintenanceScopeInputs('role-other')).not.toBeNull()
      // The sibling group keeps its own exact source (and never sees the withdrawn group's live survivor).
      expect(authority.maintenanceScopeInputs('role-other')?.sources)
        .toEqual([{ source_id: other.sourceId, generation: 1 }])
      expect(authority.maintenanceScopeInputs('role-other')?.sources)
        .not.toContainEqual({ source_id: survivor.sourceId, generation: 1 })
    } finally {
      await host.stop()
    }
  })

  it('blocks every scope when a canonical tombstone cannot be attributed to one audience', async () => {
    const host = await startScopedHost()
    try {
      seedCanonicalInbound(host, { id: 'g-u', kind: 'group', conversationId: '20001', actorId: '123456', eventSuffix: 'evt-u' })
      recordScope(host, 'role-unattributed', { logicalSessionId: 'brain:group:20001', audience: 'group', groupId: '20001' })
      const authority = authorityOf(host)
      expect(authority.maintenanceScopeInputs('role-unattributed')).not.toBeNull()
      // A sent-source tombstone whose Outbox receipt is gone cannot be mapped to one audience: fail closed everywhere.
      host.runtime.store.set(KV.router.sourceTombstone('myfish:sent:intent-without-receipt'), {
        generation: 1, revision: 'r1', reason: 'fixture unattributable', at: '2026-11-29T00:00:00.000Z',
      })
      expect(authority.maintenanceScopeInputs('role-unattributed')).toBeNull()
    } finally {
      await host.stop()
    }
  })

  it('fails closed on a fenced Session generation and on a scope row without the strict link', async () => {
    const host = await startScopedHost()
    try {
      seedCanonicalInbound(host, { id: 'g-gen', kind: 'group', conversationId: '20001', actorId: '123456', eventSuffix: 'evt-gen' })
      recordScope(host, 'role-gen', { logicalSessionId: 'brain:group:20001', audience: 'group', groupId: '20001', generation: 1 })
      const authority = authorityOf(host)
      expect(authority.maintenanceScopeInputs('role-gen')).not.toBeNull()
      expect(authority.maintenanceScopeInputsV2('role-gen')).not.toBeNull()

      // A Session-generation fence (prompt-material/policy path) bumps the logical generation with NO canonical
      // source tombstone. The now-stale Agent-Session row must stop admitting.
      const fencer = host.runtime as unknown as { fencePolicyConsumers(reason: string): void }
      fencer.fencePolicyConsumers('fixture generation fence')
      expect(host.runtime.store.keys(KV.router.sourceTombstone.prefix)).toHaveLength(0)
      expect(host.runtime.sessionGenerationOf('brain:group:20001')).toBe(2)
      expect(authority.maintenanceScopeInputs('role-gen')).toBeNull()
      expect(authority.maintenanceScopeInputsV2('role-gen')).toBeNull()

      // A row whose logical scope disagrees with its recorded audience scope is refused.
      recordScope(host, 'role-mismatch', {
        logicalSessionId: 'brain:group:20002', audience: 'group', groupId: '20001', generation: 1,
      })
      expect(authority.maintenanceScopeInputs('role-mismatch')).toBeNull()
      expect(authority.maintenanceScopeInputsV2('role-mismatch')).toBeNull()

      // A row written before the strict link existed (no generation) fails closed in strict mode only; the upstream
      // scope reader still accepts it, so dormant deployments are unchanged.
      const scopes = host.runtime as unknown as { recordMemoryScope(sessionId: string, input: unknown): void }
      scopes.recordMemoryScope('role-old-row', { logicalSessionId: 'brain:group:20001', audience: 'group', groupId: '20001' })
      expect(authority.maintenanceScopeInputs('role-old-row')).toBeNull()
      expect(authority.maintenanceScopeInputsV2('role-old-row')).toBeNull()
      expect(authority.memoryScopeOfSession('role-old-row'))
        .toEqual({ kind: 'scoped', allow_self: false, peer_ids: ['qq-group-20001'], allow_read: true, allow_capture: false })
    } finally {
      await host.stop()
    }
  })

  it('keeps the registered scope and source generation across a Runtime restart', async () => {
    const host = await startRuntime(undefined, { keep: true })
    try {
      host.runtime.setManagementOwnerIdSource(() => OWNER)
      host.runtime.setChannelPolicySource(() => ({ owner_ids: [OWNER], allowed_groups: ['20001'] }))
      host.runtime.observeChannelPolicy()
      const group = seedCanonicalInbound(host, { id: 'g-r', kind: 'group', conversationId: '20001', actorId: '123456', eventSuffix: 'evt-r' })
      recordScope(host, 'role-restart', { logicalSessionId: 'brain:group:20001', audience: 'group', groupId: '20001' })
    } finally {
      await host.stop()
    }
    const next = await startRuntime(undefined, { directory: host.directory })
    try {
      next.runtime.setManagementOwnerIdSource(() => OWNER)
      next.runtime.setChannelPolicySource(() => ({ owner_ids: [OWNER], allowed_groups: ['20001'] }))
      next.runtime.observeChannelPolicy()
      const inputs = authorityOf(next).maintenanceScopeInputs('role-restart')
      expect(inputs).toMatchObject({ subject: OWNER, allow_self: false, peer_ids: ['qq-group-20001'] })
      expect(inputs?.sources).toHaveLength(1)
      expect(inputs?.sources[0]?.generation).toBe(1)
    } finally {
      await next.stop()
    }
  })
})

// ---------------------------------------------------------------------------------------------
// Strict v2: the durable long-term provenance window (a SEPARATE interface from the legacy tuple).
// ---------------------------------------------------------------------------------------------

const windowEntry = (overrides: Partial<AuthorityProvenanceSource> = {}): AuthorityProvenanceSource => ({
  id: GROUP_SOURCE_A.id,
  ownerId: OWNER,
  scopeId: GROUP_A,
  revision: GROUP_SOURCE_A.revision,
  generation: 1,
  ...overrides,
})

interface V2Options {
  readonly owner?: string
  readonly epoch?: number | (() => number)
  readonly scopeOf?: () => AuthorityMaintenanceSessionScope | null
  readonly window?: () => readonly AuthorityProvenanceSource[] | null
  readonly omitScopeOf?: boolean
  readonly omitWindow?: boolean
}

const v2Bridge = (options: V2Options = {}): MyFishMemoryAuthority => {
  const epoch = options.epoch ?? 0
  return createMyFishMemoryAuthority(baseSource({
    ownerId: () => options.owner ?? OWNER,
    policyEpoch: typeof epoch === 'function' ? epoch : () => epoch,
    ...(options.omitScopeOf ? {} : {
      maintenanceScopeOfSession: () => (options.scopeOf === undefined ? groupScope() : options.scopeOf()),
    }),
    ...(options.omitWindow ? {} : {
      maintenanceProvenanceWindow: () => (options.window === undefined ? [windowEntry()] : options.window()),
    }),
  }))
}

const withdrawalsOf = (raw: unknown): readonly MaintenanceWithdrawal[] | null =>
  createMyFishMemoryAuthority(baseSource({ maintenanceWithdrawals: () => raw as never })).maintenanceWithdrawals()

describe('maintenanceScopeInputsV2: durable long-term window', () => {
  it('resolves the separate v2 tuple from the verified window without needing the live source list', () => {
    const authority = v2Bridge({
      window: () => [windowEntry(), windowEntry({
        id: GROUP_SOURCE_B.id, revision: GROUP_SOURCE_B.revision, generation: 3,
      })],
    })
    // No `maintenanceSourceIds` wiring: v2 must stand on the durable window alone.
    expect(authority.maintenanceScopeInputsV2('role-group-a')).toEqual({
      subject: OWNER,
      allow_self: false,
      peer_ids: ['qq-group-20001'],
      sources: [
        { source_id: GROUP_SOURCE_A.id, generation: 1 },
        { source_id: GROUP_SOURCE_B.id, generation: 3 },
      ],
      policy_epoch: 0,
    })
  })

  it('refuses an empty, oversized, duplicated or malformed window and dormant/missing wiring', () => {
    expect(v2Bridge({ window: () => [] }).maintenanceScopeInputsV2('role-x')).toBeNull()
    const many = Array.from({ length: 33 }, (_, index) => windowEntry({
      id: `myfish:inbound:qq:v1:90000:group:20001:evt-many-${index}`,
    }))
    expect(v2Bridge({ window: () => many }).maintenanceScopeInputsV2('role-x')).toBeNull()
    expect(v2Bridge({ window: () => [windowEntry(), windowEntry()] }).maintenanceScopeInputsV2('role-x')).toBeNull()
    expect(v2Bridge({ window: () => [windowEntry({ ownerId: '99999' })] }).maintenanceScopeInputsV2('role-x')).toBeNull()
    expect(v2Bridge({ window: () => [windowEntry({ scopeId: GROUP_B })] }).maintenanceScopeInputsV2('role-x')).toBeNull()
    expect(v2Bridge({ window: () => [windowEntry({ generation: 0 })] }).maintenanceScopeInputsV2('role-x')).toBeNull()
    expect(v2Bridge({ window: () => [windowEntry({ revision: '' })] }).maintenanceScopeInputsV2('role-x')).toBeNull()
    expect(v2Bridge({ window: () => [windowEntry({ generation: 1, extra: true } as never)] })
      .maintenanceScopeInputsV2('role-x')).toBeNull()
    expect(v2Bridge({ omitWindow: true }).maintenanceScopeInputsV2('role-x')).toBeNull()
    expect(v2Bridge({ omitScopeOf: true }).maintenanceScopeInputsV2('role-x')).toBeNull()
    expect(v2Bridge({ scopeOf: () => null }).maintenanceScopeInputsV2('role-x')).toBeNull()
    expect(v2Bridge().maintenanceScopeInputsV2('')).toBeNull()
  })

  it('fails closed when the owner, epoch or Session scope changes during the window read', () => {
    let scopeCalls = 0
    const scopeRace = createMyFishMemoryAuthority(baseSource({
      maintenanceScopeOfSession: () => (scopeCalls++ === 0 ? groupScope() : privateScope()),
      maintenanceProvenanceWindow: () => [windowEntry()],
    }))
    expect(scopeRace.maintenanceScopeInputsV2('role-race')).toBeNull()

    let epochCalls = 0
    const epochRace = createMyFishMemoryAuthority(baseSource({
      policyEpoch: () => (epochCalls++ === 0 ? 0 : 1),
      maintenanceScopeOfSession: () => groupScope(),
      maintenanceProvenanceWindow: () => [windowEntry()],
    }))
    expect(epochRace.maintenanceScopeInputsV2('role-race')).toBeNull()

    let ownerCalls = 0
    const ownerRace = createMyFishMemoryAuthority(baseSource({
      ownerId: () => (ownerCalls++ === 0 ? OWNER : '99999'),
      maintenanceScopeOfSession: () => groupScope(),
      maintenanceProvenanceWindow: () => [windowEntry()],
    }))
    expect(ownerRace.maintenanceScopeInputsV2('role-race')).toBeNull()
  })
})

describe('maintenanceWithdrawals: defensive relay metadata', () => {
  it('validates the exact item shape and never invents a scope or a source', () => {
    const valid: MaintenanceWithdrawal[] = [
      {
        ownerId: OWNER,
        scope: { allow_self: false, peer_ids: ['qq-group-20001'] },
        sources: [{ source_id: GROUP_SOURCE_A.id, generation: 1 }],
      },
      { ownerId: OWNER, scope: { allow_self: true, peer_ids: [] }, sources: [] },
    ]
    expect(withdrawalsOf(valid)).toEqual(valid)
    expect(withdrawalsOf([])).toEqual([])
    expect(withdrawalsOf(null)).toBeNull()
    expect(withdrawalsOf('not-an-array')).toBeNull()
    expect(withdrawalsOf([{ ownerId: '', scope: null, sources: [] }])).toBeNull()
    expect(withdrawalsOf([{ ownerId: OWNER, scope: { allow_self: false, peer_ids: [] }, sources: [] }])).toBeNull()
    expect(withdrawalsOf([{ ownerId: OWNER, scope: { allow_self: true, peer_ids: ['qq-group-20001'] }, sources: [] }]))
      .toBeNull()
    expect(withdrawalsOf([{
      ownerId: OWNER, scope: { allow_self: false, peer_ids: ['qq-group-20001'] },
      sources: [{ source_id: GROUP_SOURCE_A.id, generation: 0 }],
    }])).toBeNull()
    expect(withdrawalsOf([{
      ownerId: OWNER, scope: null,
      sources: [{ source_id: GROUP_SOURCE_A.id, generation: 1 }],
      extra: true,
    }])).toBeNull()
    expect(withdrawalsOf([
      { ownerId: OWNER, scope: null, sources: [{ source_id: GROUP_SOURCE_A.id, generation: 1 }] },
      { ownerId: OWNER, scope: null, sources: [{ source_id: GROUP_SOURCE_A.id, generation: 1 }] },
    ])).toBeNull()
    // No callback wiring means the relay state is unverifiable, not "nothing to relay".
    expect(createMyFishMemoryAuthority(baseSource()).maintenanceWithdrawals()).toBeNull()
  })
})

// ---------------------------------------------------------------------------------------------
// Runtime strict v2: verified windows survive retention, restarts and owner changes.
// ---------------------------------------------------------------------------------------------

describe('Runtime strict v2 provenance and withdrawal relay', () => {
  it('keeps a bounded v2 window on a >64-source scope while the legacy v1 tuple still refuses', async () => {
    const host = await startScopedHost()
    try {
      const seeded: SeededInbound[] = []
      for (let index = 0; index < 70; index += 1) {
        seeded.push(seedCanonicalInbound(host, {
          id: `v2-${index}`, kind: 'group', conversationId: '20001', actorId: '123456', eventSuffix: `evt-v2-${index}`,
        }))
      }
      recordScope(host, 'role-v2-many', {
        logicalSessionId: 'brain:group:20001', audience: 'group', groupId: '20001',
      })
      const authority = authorityOf(host)
      // The legacy strict tuple still refuses an over-bound scope: the v2 truncation is not reused for it.
      expect(authority.maintenanceScopeInputs('role-v2-many')).toBeNull()
      const v2 = authority.maintenanceScopeInputsV2('role-v2-many')
      expect(v2?.sources).toHaveLength(32)
      expect(v2?.sources).toEqual(seeded.slice(-32).map(source => ({ source_id: source.sourceId, generation: 1 })))
      // Recycling old entries into the bounded window is not a revocation and produces no relay noise.
      expect(authority.maintenanceWithdrawals()).toEqual([])
      // The older verified source ledger rows are preserved, so the bounded window is not a deletion policy.
      expect(host.runtime.store.keys(KV.router.sourceMeta.prefix)).toHaveLength(70)
    } finally {
      await host.stop()
    }
  })

  it('carries a verified source through capture-binding retention without guessing a replacement', async () => {
    const host = await startScopedHost()
    try {
      const seeded = seedCanonicalInbound(host, {
        id: 'v2-prune', kind: 'group', conversationId: '20001', actorId: '123456', eventSuffix: 'evt-v2-prune',
      })
      recordScope(host, 'role-v2-prune', {
        logicalSessionId: 'brain:group:20001', audience: 'group', groupId: '20001',
      })
      const authority = authorityOf(host)
      expect(authority.maintenanceScopeInputs('role-v2-prune')).not.toBeNull()
      expect(authority.maintenanceScopeInputsV2('role-v2-prune')?.sources)
        .toEqual([{ source_id: seeded.sourceId, generation: 1 }])

      // Background retention releases only the capture binding (the event content is gone; the verified record is not).
      host.runtime.store.delete(`myfish:capture:inbound:${seeded.messageId}`)
      expect(authority.maintenanceScopeInputs('role-v2-prune')).toBeNull()
      expect(authority.maintenanceScopeInputsV2('role-v2-prune')?.sources)
        .toEqual([{ source_id: seeded.sourceId, generation: 1 }])
      expect(authority.maintenanceWithdrawals()).toEqual([])

      // Without the durable provenance row there is no fallback to sourceMeta or a live binding: fail closed.
      host.runtime.store.delete('myfish:memory:provenance:qq:group:20001')
      expect(authority.maintenanceScopeInputsV2('role-v2-prune')).toBeNull()
    } finally {
      await host.stop()
    }
  })

  it('keeps the v2 window and the withdrawal relay facts across a Runtime restart', async () => {
    const host = await startRuntime(undefined, { keep: true })
    try {
      host.runtime.setManagementOwnerIdSource(() => OWNER)
      host.runtime.setChannelPolicySource(() => ({ owner_ids: [OWNER], allowed_groups: ['20001', '20002'] }))
      host.runtime.observeChannelPolicy()
      const revokedA = seedCanonicalInbound(host, {
        id: 'v2-r-a', kind: 'group', conversationId: '20001', actorId: '123456', eventSuffix: 'evt-v2-r-a',
      })
      const revokedB = seedCanonicalInbound(host, {
        id: 'v2-r-b', kind: 'group', conversationId: '20001', actorId: '123456', eventSuffix: 'evt-v2-r-b',
      })
      const live = seedCanonicalInbound(host, {
        id: 'v2-r-c', kind: 'group', conversationId: '20002', actorId: '123456', eventSuffix: 'evt-v2-r-c',
      })
      recordScope(host, 'role-v2-live', {
        logicalSessionId: 'brain:group:20002', audience: 'group', groupId: '20002',
      })
      recordScope(host, 'role-v2-revoked', {
        logicalSessionId: 'brain:group:20001', audience: 'group', groupId: '20001',
      })
      expect(authorityOf(host).maintenanceScopeInputsV2('role-v2-live')?.sources)
        .toEqual([{ source_id: live.sourceId, generation: 1 }])
      host.runtime.revokeSourceScope(GROUP_A, 'fixture revocation before restart')
      expect(authorityOf(host).maintenanceScopeInputsV2('role-v2-revoked')).toBeNull()
      // The tombstoned sources keep their preserved meta so the relay can name the original owner/scope.
      expect(host.runtime.store.get(KV.router.sourceMeta(revokedA.sourceId))).toBeDefined()
      expect(host.runtime.store.get(KV.router.sourceMeta(revokedB.sourceId))).toBeDefined()
    } finally {
      await host.stop()
    }

    const next = await startRuntime(undefined, { directory: host.directory })
    try {
      next.runtime.setManagementOwnerIdSource(() => OWNER)
      next.runtime.setChannelPolicySource(() => ({ owner_ids: [OWNER], allowed_groups: ['20001', '20002'] }))
      next.runtime.observeChannelPolicy()
      const authority = authorityOf(next)
      expect(authority.maintenanceScopeInputsV2('role-v2-live')?.sources).toHaveLength(1)
      expect(authority.maintenanceScopeInputsV2('role-v2-live')?.sources[0]?.generation).toBe(1)
      expect(authority.maintenanceScopeInputsV2('role-v2-revoked')).toBeNull()

      const withdrawals = authority.maintenanceWithdrawals()
      expect(withdrawals).not.toBeNull()
      const revokedItems = (withdrawals ?? []).filter(item =>
        item.scope !== null && item.scope.allow_self === false
        && item.scope.peer_ids[0] === 'qq-group-20001' && item.sources.length === 1)
      expect(revokedItems).toHaveLength(2)
      for (const item of revokedItems) expect(item.ownerId).toBe(OWNER)
    } finally {
      await next.stop()
    }
  })

  it('records a withdrawal against the original owner after an owner transfer, never the current owner', async () => {
    const host = await startScopedHost()
    try {
      const source = seedCanonicalInbound(host, {
        id: 'v2-owner', kind: 'group', conversationId: '20001', actorId: '123456', eventSuffix: 'evt-v2-owner',
      })
      host.runtime.setManagementOwnerIdSource(() => '10002')
      host.runtime.setChannelPolicySource(() => ({ owner_ids: ['10002'], allowed_groups: ['20001'] }))
      host.runtime.observeChannelPolicy()
      const authority = authorityOf(host)
      const withdrawals = authority.maintenanceWithdrawals()
      expect(withdrawals).not.toBeNull()
      // The same policy tick also removes group 20002 (allowed before, not after). It has no source, so it is a
      // legitimate third withdrawal: an empty-source item for the owner that held the group BEFORE the transfer
      // (10001), never the post-transfer owner (10002).
      expect(withdrawals).toEqual([
        {
          ownerId: OWNER,
          scope: { allow_self: false, peer_ids: ['qq-group-20001'] },
          sources: [{ source_id: source.sourceId, generation: 1 }],
        },
        { ownerId: OWNER, scope: { allow_self: false, peer_ids: ['qq-group-20002'] }, sources: [] },
        { ownerId: OWNER, scope: { allow_self: true, peer_ids: [] }, sources: [] },
      ])
      expect(withdrawals).toHaveLength(3)
      expect(withdrawals?.every(item => item.ownerId === OWNER)).toBe(true)
      // The original source meta is preserved instead of being deleted with the durable tombstone.
      expect(host.runtime.store.get(KV.router.sourceMeta(source.sourceId))).toBeDefined()
      // A second security tick neither duplicates nor clears the original-owner record.
      host.runtime.observeChannelPolicy()
      expect(authorityOf(host).maintenanceWithdrawals()).toEqual(withdrawals)
    } finally {
      await host.stop()
    }
  })

  it('emits an empty-source item for a provably revoked group that never had a trusted source', async () => {
    const host = await startScopedHost()
    try {
      host.runtime.revokeSourceScope('qq:group:20003', 'fixture group removed without a source')
      expect(authorityOf(host).maintenanceWithdrawals()).toEqual([
        {
          ownerId: OWNER,
          scope: { allow_self: false, peer_ids: ['qq-group-20003'] },
          sources: [],
        },
      ])
    } finally {
      await host.stop()
    }
  })

  it('fails the relay state closed on an unattributable old tombstone and on an unknown owner/scope', async () => {
    const host = await startScopedHost()
    try {
      const authority = authorityOf(host)
      expect(authority.maintenanceWithdrawals()).toEqual([])
      // Pre-lifecycle revocation: the old code released sourceMeta, so owner/scope cannot be proven from the tombstone.
      host.runtime.store.set(KV.router.sourceTombstone('myfish:inbound:qq:v1:90000:group:20001:evt-old'), {
        generation: 1, revision: 'c'.repeat(64), reason: 'old revocation', at: '2026-11-29T00:00:00.000Z',
      })
      expect(authority.maintenanceWithdrawals()).toBeNull()
    } finally {
      await host.stop()
    }

    const noOwner = await startScopedHost()
    try {
      // A group name alone does not prove which owner was revoked: fail closed rather than guess.
      noOwner.runtime.admission.deny('qq:group:20004', 'fixture deny without a scope record')
      expect(authorityOf(noOwner).maintenanceWithdrawals()).toBeNull()
    } finally {
      await noOwner.stop()
    }

    const unknown = await startScopedHost()
    try {
      unknown.runtime.admission.deny('weird:scope' as never, 'fixture unknown scope')
      expect(authorityOf(unknown).maintenanceWithdrawals()).toBeNull()
    } finally {
      await unknown.stop()
    }
  })
})
