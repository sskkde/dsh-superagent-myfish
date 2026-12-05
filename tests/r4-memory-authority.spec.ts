/**
 * R4 §4.2/§5: the narrow memory authority the OV broker reads. Fixtures cover fail-closed owner binding, per-scope
 * audience mapping, durable deny/generation facts, the confirmed-sent receipt gate and source-ref refusal.
 */
import { describe, expect, it } from 'vitest'
import {
  createMyFishMemoryAuthority,
  type AuthorityMaintenanceSource,
  type AuthorizeMaintenanceSourcesInput,
  type MaintenanceSourceRef,
  type MaintenanceView,
  type MyFishMemoryAuthority,
  type MyFishMemoryAuthoritySource,
} from '../src/router/myfish-memory-authority.ts'
import { KV } from '../src/kv.ts'
import { startRuntime } from './fixtures/host.ts'

const source = (overrides: Partial<MyFishMemoryAuthoritySource> = {}): MyFishMemoryAuthoritySource => ({
  ownerId: () => '10001',
  policyEpoch: () => 4,
  audienceOf: () => null,
  sourceState: () => ({ denied: false, generation: 0, revision: null }),
  sentReceipt: () => null,
  inboundCapture: () => null,
  inboundReceipt: () => null,
  sentCapture: () => null,
  dialogueSession: () => false,
  ...overrides,
})

describe('R4 memory authority: owner, epoch and audience', () => {
  it('refuses an unbound owner or an invalid policy epoch instead of inventing one', () => {
    expect(createMyFishMemoryAuthority(source({ ownerId: () => '  ' })).currentOwner()).toEqual({ ok: false, code: 'OWNER_UNBOUND' })
    expect(createMyFishMemoryAuthority(source({ policyEpoch: () => -1 })).currentOwner()).toEqual({ ok: false, code: 'POLICY_EPOCH_UNKNOWN' })
    expect(createMyFishMemoryAuthority(source()).currentOwner()).toEqual({ ok: true, owner_id: '10001', policy_epoch: 4 })
  })

  it('maps only well-formed host scopes and returns null for anything unknown', () => {
    const authority = createMyFishMemoryAuthority(source())
    expect(authority.audienceOf('qq:private:10001')).toBe('owner_private')
    expect(authority.audienceOf('qq:group:20001')).toBe('group')
    expect(authority.audienceOf('task:t-1')).toBe('task_private')
    for (const scope of ['', 'qq:private:', 'qq:private:a:b', 'unknown:1', 'qq:group:']) expect(authority.audienceOf(scope)).toBeNull()
  })

  it('exposes only a closed self/peer memory scope and fails malformed scopes closed', () => {
    const scopes: Record<string, unknown> = {
      group: { kind: 'scoped', allow_self: false, peer_ids: ['qq-group-20001'] },
      private: { kind: 'scoped', allow_self: true, peer_ids: [] },
      disabled: { kind: 'none' },
      badPeer: { kind: 'scoped', allow_self: false, peer_ids: ['../self'] },
      emptyGroup: { kind: 'scoped', allow_self: false, peer_ids: [] },
    }
    const authority = createMyFishMemoryAuthority(source({
      memoryScopeOfSession: (sessionId: string) => (scopes[sessionId] ?? null) as never,
    }))
    expect(authority.memoryScopeOfSession('group')).toEqual({
      kind: 'scoped', allow_self: false, peer_ids: ['qq-group-20001'], allow_read: true, allow_capture: true,
    })
    expect(authority.memoryScopeOfSession('private')).toEqual({
      kind: 'scoped', allow_self: true, peer_ids: [], allow_read: true, allow_capture: true,
    })
    expect(authority.memoryScopeOfSession('disabled')).toEqual({ kind: 'none' })
    expect(authority.memoryScopeOfSession('badPeer')).toBeNull()
    expect(authority.memoryScopeOfSession('emptyGroup')).toBeNull()
    expect(authority.memoryScopeOfSession('unknown')).toBeNull()
    expect(authority.memoryScopeOfSession('')).toBeNull()
  })
})

const MAINTENANCE_SOURCE: AuthorityMaintenanceSource = {
  id: 'src-group-a',
  scopeId: 'qq:group:20001',
  ownerId: '10001',
  revision: 'rev-1',
  generation: 2,
}

const maintenanceInput = (overrides: Record<string, unknown> = {}): AuthorizeMaintenanceSourcesInput => ({
  ownerId: '10001',
  policyEpoch: 4,
  targetScopeId: 'qq:group:20001',
  purpose: 'memory_maintenance',
  phase: 'extract',
  sources: [{ id: 'src-group-a', revision: 'rev-1', generation: 2 }],
  ...overrides,
} as AuthorizeMaintenanceSourcesInput)

const maintenanceAuthority = (overrides: Partial<MyFishMemoryAuthoritySource> = {}) => createMyFishMemoryAuthority(source({
  sourceState: id => id === MAINTENANCE_SOURCE.id
    ? { denied: false, generation: MAINTENANCE_SOURCE.generation, revision: MAINTENANCE_SOURCE.revision }
    : { denied: false, generation: 0, revision: null },
  maintenanceSource: id => id === MAINTENANCE_SOURCE.id ? MAINTENANCE_SOURCE : null,
  maintenanceViewAllowed: () => true,
  ...overrides,
}))

describe('R4 memory authority: extraction/merge maintenance authorization', () => {
  it('allows an exact same-group source and an owner-private target with a controller-approved group source', () => {
    const views: MaintenanceView[] = []
    const authority = maintenanceAuthority({ maintenanceViewAllowed: view => { views.push(view); return true } })
    const group = authority.authorizeMaintenanceSources(maintenanceInput({ phase: 'merge' }))
    expect(group).toMatchObject({
      ok: true,
      permit: {
        ownerId: '10001', policyEpoch: 4, targetScopeId: 'qq:group:20001',
        purpose: 'memory_maintenance', phase: 'merge',
        sources: [{ id: 'src-group-a', revision: 'rev-1', generation: 2 }],
      },
    })
    expect(views.map(view => [view.scopeId, view.sourceId])).toEqual([
      ['qq:group:20001', null], ['qq:group:20001', 'src-group-a'],
    ])

    const privateViews: MaintenanceView[] = []
    const ownerPrivate = maintenanceAuthority({
      maintenanceViewAllowed: view => { privateViews.push(view); return true },
    }).authorizeMaintenanceSources(maintenanceInput({ targetScopeId: 'qq:private:10001' }))
    expect(ownerPrivate.ok).toBe(true)
    expect(privateViews.map(view => view.scopeId)).toEqual(['qq:private:10001', 'qq:group:20001'])
    const groupNotApproved = maintenanceAuthority({
      maintenanceViewAllowed: view => view.sourceId === null || view.scopeId !== 'qq:group:20001',
    }).authorizeMaintenanceSources(maintenanceInput({ targetScopeId: 'qq:private:10001' }))
    expect(groupNotApproved).toEqual({ ok: false, code: 'MAINTENANCE_SCOPE_DENIED' })
  })

  it('fences group targets to the identical group and private targets to the trusted owner scope', () => {
    const authority = maintenanceAuthority()
    expect(authority.authorizeMaintenanceSources(maintenanceInput({
      sources: [{ id: 'src-group-a', revision: 'rev-1', generation: 2 }],
      targetScopeId: 'qq:group:20002',
    }))).toEqual({ ok: false, code: 'MAINTENANCE_SCOPE_DENIED' })
    expect(authority.authorizeMaintenanceSources(maintenanceInput({
      targetScopeId: 'qq:private:99999',
    }))).toEqual({ ok: false, code: 'MAINTENANCE_SCOPE_DENIED' })
    const privateSource = maintenanceAuthority({
      maintenanceSource: () => ({ ...MAINTENANCE_SOURCE, scopeId: 'qq:private:10002' }),
    })
    expect(privateSource.authorizeMaintenanceSources(maintenanceInput({
      targetScopeId: 'qq:private:10001',
    }))).toEqual({ ok: false, code: 'MAINTENANCE_SCOPE_DENIED' })
    const privateToGroup = maintenanceAuthority({
      maintenanceSource: () => ({ ...MAINTENANCE_SOURCE, scopeId: 'qq:private:10001' }),
    })
    expect(privateToGroup.authorizeMaintenanceSources(maintenanceInput()))
      .toEqual({ ok: false, code: 'MAINTENANCE_SCOPE_DENIED' })
  })

  it('requires the current policy epoch, source revision and positive generation to match exactly', () => {
    const authority = maintenanceAuthority()
    expect(authority.authorizeMaintenanceSources(maintenanceInput({ policyEpoch: 3 })))
      .toEqual({ ok: false, code: 'MAINTENANCE_POLICY_EPOCH_STALE' })
    expect(authority.authorizeMaintenanceSources(maintenanceInput({
      sources: [{ id: 'src-group-a', revision: 'rev-1', generation: 1 }],
    }))).toEqual({ ok: false, code: 'MAINTENANCE_SOURCE_STALE' })
    expect(authority.authorizeMaintenanceSources(maintenanceInput({
      sources: [{ id: 'src-group-a', revision: 'rev-old', generation: 2 }],
    }))).toEqual({ ok: false, code: 'MAINTENANCE_SOURCE_STALE' })
    const generationZero = maintenanceAuthority({
      sourceState: () => ({ denied: false, generation: 0, revision: null }),
    })
    expect(generationZero.authorizeMaintenanceSources(maintenanceInput()))
      .toEqual({ ok: false, code: 'MAINTENANCE_SOURCE_UNKNOWN' })

    let epochReads = 0
    const epochRace = maintenanceAuthority({ policyEpoch: () => ++epochReads === 1 ? 4 : 5 })
    expect(epochRace.authorizeMaintenanceSources(maintenanceInput()))
      .toEqual({ ok: false, code: 'MAINTENANCE_POLICY_EPOCH_STALE' })
    let sourceReads = 0
    const sourceRace = maintenanceAuthority({
      sourceState: () => ++sourceReads === 1
        ? { denied: false, generation: 2, revision: 'rev-1' }
        : { denied: true, generation: 3, revision: 'rev-3' },
    })
    expect(sourceRace.authorizeMaintenanceSources(maintenanceInput()))
      .toEqual({ ok: false, code: 'MAINTENANCE_SOURCE_REVOKED' })
  })

  it('refuses unknown, tombstoned and callback-unavailable sources without returning source identifiers', () => {
    expect(maintenanceAuthority({ maintenanceSource: () => null })
      .authorizeMaintenanceSources(maintenanceInput()))
      .toEqual({ ok: false, code: 'MAINTENANCE_SOURCE_UNKNOWN' })
    expect(maintenanceAuthority({
      sourceState: () => ({ denied: true, generation: 3, revision: 'rev-3' }),
    }).authorizeMaintenanceSources(maintenanceInput()))
      .toEqual({ ok: false, code: 'MAINTENANCE_SOURCE_REVOKED' })
    expect(maintenanceAuthority().authorizeMaintenanceSources(maintenanceInput({ ownerId: '10002' })))
      .toEqual({ ok: false, code: 'MAINTENANCE_OWNER_MISMATCH' })
    expect(maintenanceAuthority({ maintenanceViewAllowed: () => false })
      .authorizeMaintenanceSources(maintenanceInput()))
      .toEqual({ ok: false, code: 'MAINTENANCE_SCOPE_DENIED' })
    const noCallbacks = createMyFishMemoryAuthority(source())
    expect(noCallbacks.authorizeMaintenanceSources(maintenanceInput()))
      .toEqual({ ok: false, code: 'MAINTENANCE_AUTHORITY_UNAVAILABLE' })
    expect(maintenanceAuthority({ maintenanceViewAllowed: () => { throw new Error('private callback detail') } })
      .authorizeMaintenanceSources(maintenanceInput()))
      .toEqual({ ok: false, code: 'MAINTENANCE_AUTHORITY_UNAVAILABLE' })
  })

  it('rejects caller-supplied scope/policy fields, duplicates, task scopes and malformed trusted facts', () => {
    const authority = maintenanceAuthority()
    expect(authority.authorizeMaintenanceSources(maintenanceInput({ audience: 'owner_private' })))
      .toEqual({ ok: false, code: 'MAINTENANCE_INPUT_INVALID' })
    expect(authority.authorizeMaintenanceSources(maintenanceInput({
      sources: [
        { id: 'src-group-a', revision: 'rev-1', generation: 2 },
        { id: 'src-group-a', revision: 'rev-1', generation: 2 },
      ],
    }))).toEqual({ ok: false, code: 'MAINTENANCE_INPUT_INVALID' })
    expect(authority.authorizeMaintenanceSources(maintenanceInput({ targetScopeId: 'task:ticket-1' })))
      .toEqual({ ok: false, code: 'MAINTENANCE_INPUT_INVALID' })
    expect(maintenanceAuthority({ maintenanceSource: () => ({ ...MAINTENANCE_SOURCE, audience: 'owner_private' } as AuthorityMaintenanceSource) })
      .authorizeMaintenanceSources(maintenanceInput()))
      .toEqual({ ok: false, code: 'MAINTENANCE_SOURCE_UNKNOWN' })
  })
})

describe('R4 memory authority: deny state and Outbox receipts', () => {
  it('exposes the latest durable generation and refuses a source ref for a denied source', () => {
    const authority = createMyFishMemoryAuthority(source({
      sourceState: (id) => id === 'src-gone' ? { denied: true, generation: 3, revision: 'r3' } : { denied: false, generation: 0, revision: null },
    }))
    expect(authority.sourceState('src-gone')).toEqual({ denied: true, generation: 3, revision: 'r3' })
    expect(authority.sourceRef({ id: 'src-gone', revision: 'r3', audience: 'owner_private', purpose: 'interaction' })).toBeNull()
    expect(authority.sourceRef({ id: 'src-ok', revision: 'r1', audience: 'owner_private', purpose: 'interaction' }))
      .toEqual({ id: 'src-ok', revision: 'r1', generation: 0, audience: 'owner_private', purpose: 'interaction' })
  })

  it('only a durable sent receipt authorizes assistant capture', () => {
    const pending = createMyFishMemoryAuthority(source())
    expect(pending.sentReceipt('intent-1')).toEqual({ ok: false, code: 'RECEIPT_NOT_SENT' })
    const sent = createMyFishMemoryAuthority(source({
      sentReceipt: (id) => id === 'intent-1'
        ? { intent_id: id, message_id: 'm-1', channel: { source: 'qq', thread: '10001', kind: 'private' }, at: '2026-11-19T00:00:00.000Z' }
        : null,
    }))
    expect(sent.sentReceipt('intent-1')).toMatchObject({ ok: true, message_id: 'm-1', channel: { source: 'qq', kind: 'private' } })
    expect(sent.sentReceipt('intent-2')).toEqual({ ok: false, code: 'RECEIPT_NOT_SENT' })
  })
})


describe('R4 memory authority: canonical capture bindings (R4 §6.2)', () => {
  const INBOUND = 'qq:v1:90000:private:10001:evt-1'
  const bound = (overrides: Partial<MyFishMemoryAuthoritySource> = {}): MyFishMemoryAuthoritySource => source({
    inboundCapture: (id) => id === 'msg-in'
      ? { inbound_id: INBOUND, text: '你好，今天怎么样？', audience: 'owner_private', source_event_id: 'evt-1', delivered_at: '2026-11-19T02:00:00.000Z' }
      : null,
    inboundReceipt: (id) => id === INBOUND ? { trigger_id: INBOUND, audience: 'private' } : null,
    sentCapture: (id) => id === 'msg-out' ? 'dialogue:' + INBOUND : null,
    sentReceipt: (id) => id === 'dialogue:' + INBOUND
      ? { intent_id: id, message_id: 'm-1', channel: { source: 'qq', thread: '10001', kind: 'private' }, at: '2026-11-19T02:00:01.000Z' }
      : null,
    ...overrides,
  })

  it('admits exactly the delivered message and can hand the provider the verbatim inbound text', () => {
    const authority = createMyFishMemoryAuthority(bound())
    const event = { type: 'user/message', data: { id: 'msg-in', role: 'user' } }
    expect(authority.canonicalInbound(event)).toMatchObject({ ok: true, inbound_id: INBOUND, text: '你好，今天怎么样？', audience: 'owner_private' })
    expect(authority.isTrustedInbound(event)).toBe(true)
    expect(authority.capturePayload(event)).toEqual({ role: 'user', text: '你好，今天怎么样？', inbound_id: INBOUND, audience: 'owner_private' })
  })

  it('passes only the trusted member id alongside the canonical inbound payload', () => {
    const withMember = createMyFishMemoryAuthority(bound({
      inboundCapture: (id) => id === 'msg-in'
        ? { inbound_id: INBOUND, text: '群消息', audience: 'group', source_event_id: 'evt-1', delivered_at: '2026-11-19T02:00:00.000Z', member_id: '123456789' }
        : null,
      inboundReceipt: () => ({ trigger_id: INBOUND, audience: 'group' }),
    }))
    const event = { type: 'user/message', data: { id: 'msg-in', role: 'user' } }
    expect(withMember.canonicalInbound(event)).toMatchObject({ ok: true, member_id: '123456789', audience: 'group' })
    expect(withMember.capturePayload(event)).toMatchObject({ role: 'user', text: '群消息', member_id: '123456789' })
  })

  it('refuses unbound messages, a deleted channel receive, an audience mismatch and blank text', () => {
    const unbound = createMyFishMemoryAuthority(bound({ inboundCapture: () => null }))
    expect(unbound.canonicalInbound({ data: { id: 'msg-in' } })).toEqual({ ok: false, code: 'INBOUND_UNBOUND' })
    const missing = createMyFishMemoryAuthority(bound({ inboundReceipt: () => null }))
    expect(missing.canonicalInbound({ data: { id: 'msg-in' } })).toEqual({ ok: false, code: 'INBOUND_RECEIPT_MISSING' })
    const mismatch = createMyFishMemoryAuthority(bound({ inboundReceipt: () => ({ trigger_id: INBOUND, audience: 'group' }) }))
    expect(mismatch.canonicalInbound({ data: { id: 'msg-in' } })).toEqual({ ok: false, code: 'INBOUND_AUDIENCE_MISMATCH' })
    const blank = createMyFishMemoryAuthority(bound({
      inboundCapture: () => ({ inbound_id: INBOUND, text: '  ', audience: 'owner_private', source_event_id: null, delivered_at: '2026-11-19T02:00:00.000Z' }),
    }))
    expect(blank.canonicalInbound({ data: { id: 'msg-in' } })).toEqual({ ok: false, code: 'INBOUND_EMPTY' })
    expect(createMyFishMemoryAuthority(bound()).canonicalInbound({})).toEqual({ ok: false, code: 'MESSAGE_ID_UNKNOWN' })
  })

  it('only a bound assistant final whose intent really reached sent is canonical', () => {
    const authority = createMyFishMemoryAuthority(bound())
    const sent = { type: 'assistant/message', data: { id: 'msg-out', role: 'assistant' } }
    expect(authority.canonicalSent(sent)).toEqual({ ok: true, intent_id: 'dialogue:' + INBOUND })
    // DSH assistant events nest the message under `data.message`; the binding must still match its id.
    expect(authority.canonicalSent({ type: 'assistant/message', data: { message: { id: 'msg-out', role: 'assistant' } } }))
      .toEqual({ ok: true, intent_id: 'dialogue:' + INBOUND })
    expect(authority.isConfirmedSent(sent)).toBe(true)
    const draft = { type: 'assistant/message', data: { id: 'msg-draft', role: 'assistant' } }
    expect(authority.canonicalSent(draft)).toEqual({ ok: false, code: 'SENT_UNBOUND' })
    const pending = createMyFishMemoryAuthority(bound({ sentReceipt: () => null }))
    expect(pending.canonicalSent(sent)).toEqual({ ok: false, code: 'RECEIPT_NOT_SENT' })
  })

  it('waits for an unbound Dialogue final, but drops it on replay and never admits a non-Dialogue session', () => {
    const authority = createMyFishMemoryAuthority(bound({ dialogueSession: (id) => id === 'dialogue-session' }))
    const unbound = { type: 'assistant/message', data: { message: { id: 'msg-unbound', role: 'assistant' } } }
    // The model's message event arrives before the Router records the binding: candidate, so the runtime may defer it.
    expect(authority.canonicalSent(unbound, { sessionId: 'dialogue-session' })).toEqual({ ok: false, code: 'RECEIPT_NOT_SENT' })
    // On replay the draft/regeneration is still unbound: it must drop rather than queue forever.
    expect(authority.canonicalSent(unbound, { sessionId: 'dialogue-session', replay: true })).toEqual({ ok: false, code: 'SENT_UNBOUND' })
    // Brain/Worker/task sessions are not capture candidates at all.
    expect(authority.canonicalSent(unbound, { sessionId: 'brain-session' })).toEqual({ ok: false, code: 'SENT_UNBOUND' })
    expect(authority.canonicalSent(unbound)).toEqual({ ok: false, code: 'SENT_UNBOUND' })
  })
})

describe('rev5 D1: receipt status distinction and the dropped head blocker', () => {
  const sentEvent = { type: 'assistant/message', data: { message: { id: 'msg-out', role: 'assistant' } } }
  const receipt = (id: string) => ({ intent_id: id, message_id: 'm-1', channel: { source: 'qq', thread: '10001', kind: 'private' as const }, at: '2026-11-22T00:00:00.000Z' })
  const bound = (overrides: Partial<MyFishMemoryAuthoritySource> = {}): MyFishMemoryAuthoritySource => ({
    ownerId: () => '10001',
    policyEpoch: () => 4,
    audienceOf: () => null,
    sourceState: () => ({ denied: false, generation: 0, revision: null }),
    sentReceipt: () => null,
    inboundCapture: () => null,
    inboundReceipt: () => null,
    sentCapture: (id) => id === 'msg-out' ? 'intent-1' : null,
    dialogueSession: () => false,
    ...overrides,
  })

  it('receiptStatus distinguishes sent / pending / dropped / missing, and falls back to the sentReceipt-only view', () => {
    const authority = createMyFishMemoryAuthority(bound({
      receiptStatus: (id) => id === 'i-sent' ? 'sent' : id === 'i-pending' ? 'pending' : id === 'i-dropped' ? 'dropped' : 'missing',
    }))
    expect(authority.receiptStatus('i-sent')).toBe('sent')
    expect(authority.receiptStatus('i-pending')).toBe('pending')
    expect(authority.receiptStatus('i-dropped')).toBe('dropped')
    expect(authority.receiptStatus('i-none')).toBe('missing')
    // A source without the new method keeps working: sent → sent, everything else degrades to missing (never invented).
    const legacy = createMyFishMemoryAuthority(bound({ sentReceipt: (id) => id === 'i-sent' ? receipt(id) : null }))
    expect(legacy.receiptStatus('i-sent')).toBe('sent')
    expect(legacy.receiptStatus('i-none')).toBe('missing')
  })

  it('a bound final whose Outbox intent was durably dropped is refused non-retryably as SENT_DROPPED, not pending', () => {
    // The rev4 real-run defect: the dropped intent answered RECEIPT_NOT_SENT, the OV replay mapped it to pending and
    // `replayPending` broke behind the stale head item forever.
    const authority = createMyFishMemoryAuthority(bound({ receiptStatus: (id) => id === 'intent-1' ? 'dropped' : 'missing' }))
    expect(authority.canonicalSent(sentEvent)).toEqual({ ok: false, code: 'SENT_DROPPED' })
    expect(authority.isConfirmedSent(sentEvent)).toBe(false)
    // `sentReceipt` keeps its old contract: only a durable sent receipt admits.
    expect(authority.sentReceipt('intent-1')).toEqual({ ok: false, code: 'RECEIPT_NOT_SENT' })
  })

  it('keeps the sent and waitable-pending paths unchanged', () => {
    const sent = createMyFishMemoryAuthority(bound({
      sentReceipt: (id) => id === 'intent-1' ? receipt(id) : null,
      receiptStatus: (id) => id === 'intent-1' ? 'sent' : 'pending',
    }))
    expect(sent.canonicalSent(sentEvent)).toEqual({ ok: true, intent_id: 'intent-1' })
    const inflight = createMyFishMemoryAuthority(bound({ receiptStatus: () => 'pending' }))
    expect(inflight.canonicalSent(sentEvent)).toEqual({ ok: false, code: 'RECEIPT_NOT_SENT' })
    // Without the new method the binding+sentReceipt path stays exactly as before.
    const legacySent = createMyFishMemoryAuthority(bound({ sentReceipt: (id) => id === 'intent-1' ? receipt(id) : null }))
    expect(legacySent.canonicalSent(sentEvent)).toEqual({ ok: true, intent_id: 'intent-1' })
  })
})

describe('Runtime R4 canonical maintenance source composition', () => {
  it.each(['group withdrawal', 'owner transfer'] as const)('persists %s before a policy regrant', async (change: string) => {
    const host = await startRuntime()
    try {
      let owner = '10001'
      let groups = ['20001']
      host.runtime.setManagementOwnerIdSource(() => owner)
      host.runtime.setChannelPolicySource(() => ({ owner_ids: ['10001', '10002'], allowed_groups: groups }))
      host.runtime.observeChannelPolicy()
      const refs = (host.ctx as unknown as { get(name: string): unknown }).get('myFishMemorySourceReferences') as {
        inbound(messageId: string): MaintenanceSourceRef | null
      }
      const eventKey = 'qq:v1:90000:group:20001:evt-maintenance'
      const audience = { kind: 'group' as const, id: '20001' }
      const trigger = {
        id: eventKey, source: 'qq', threads: [{ source: 'qq', id: '20001' }],
        actor: { source: 'qq', id: '10001' }, human: true, at: '2026-11-25T00:00:00.000Z', text: 'synthetic source',
        channel: { source: 'qq', thread: '20001', address: { conversation_id: '20001', kind: 'group' } },
        meta: { event_key: eventKey, source_event_id: 'evt-maintenance', bot_id: 90000,
          audience, injected: false, replayed: false, control: false },
      }
      const revision = 'b'.repeat(64)
      host.runtime.store.triggers.save(trigger as never)
      host.runtime.store.channelReceive.put({ event_key: eventKey, payload_sha256: revision, args_digest: '',
        trigger_id: eventKey, audience, received_at_ms: 1_700_000_000_000 })
      const runtime = host.runtime as unknown as { recordInboundCapture(id: string, trigger: unknown, audience: 'group'): void }
      const messageId = 'msg-maintenance'
      runtime.recordInboundCapture(messageId, trigger, 'group')
      const id = `myfish:inbound:${eventKey}`
      expect(refs.inbound(messageId)).toEqual({ id, revision, generation: 1 })
      expect(host.runtime.store.get(KV.router.sourceTombstone(id))).toBeUndefined()

      if (change === 'group withdrawal') groups = []
      else owner = '10002'
      // No security tick or manual observer runs between withdrawal and this source lookup.
      expect(refs.inbound(messageId)).toBeNull()
      expect(host.runtime.store.get(KV.router.sourceTombstone(id))).toMatchObject({ generation: 1, revision })

      owner = '10001'
      groups = ['20001']
      host.runtime.observeChannelPolicy()
      expect(refs.inbound(messageId)).toBeNull()
      expect(host.runtime.store.get(KV.router.sourceTombstone(id))).toMatchObject({ generation: 1, revision })
    } finally {
      await host.stop()
    }
  })

  it('issues refs only for the durable exact inbound and confirmed unique Outbox reply, then fences them on scope revoke', async () => {
    const host = await startRuntime()
    try {
      host.runtime.setManagementOwnerIdSource(() => '10001')
      host.runtime.setChannelPolicySource(() => ({ owner_ids: ['10001'], allowed_groups: ['20001'] }))
      host.runtime.observeChannelPolicy()
      const authority = (host.ctx as unknown as { get(name: string): unknown }).get('myFishMemoryAuthority') as MyFishMemoryAuthority
      const references = (host.ctx as unknown as { get(name: string): unknown }).get('myFishMemorySourceReferences') as {
        inbound(messageId: string): MaintenanceSourceRef | null
        sent(messageId: string): MaintenanceSourceRef | null
      }
      const eventKey = 'qq:v1:90000:private:10001:evt-source-1'
      const inboundTrigger = {
        id: eventKey, source: 'qq', threads: [{ source: 'qq', id: '10001' }],
        actor: { source: 'qq', id: '10001' }, human: true, at: '2026-11-25T00:00:00.000Z', text: 'hello',
        channel: { source: 'qq', thread: '10001', address: { conversation_id: '10001', kind: 'private' } },
        meta: { event_key: eventKey, source_event_id: 'evt-source-1', bot_id: 90000,
          audience: { kind: 'owner_private' }, injected: false, replayed: false, control: false },
      }
      host.runtime.store.triggers.save(inboundTrigger as never)
      host.runtime.store.channelReceive.put({ event_key: eventKey, payload_sha256: 'a'.repeat(64), args_digest: '',
        trigger_id: eventKey, audience: { kind: 'owner_private' }, received_at_ms: 1_700_000_000_000 })
      const runtimeInternals = host.runtime as unknown as {
        recordInboundCapture(messageId: string, trigger: unknown, audience: 'private'): void
        recordSentCapture(messageId: string, intentId: string, channel: { source: string; thread: string; address: Record<string, string> }, kind: 'reply'): void
      }
      runtimeInternals.recordInboundCapture('msg-in-source-1', inboundTrigger, 'private')
      const inboundRef = references.inbound('msg-in-source-1')
      expect(inboundRef).toMatchObject({ id: `myfish:inbound:${eventKey}`, revision: 'a'.repeat(64), generation: 1 })

      const intentId = 'intent-source-1'
      const privateChannel = { source: 'qq', thread: '10001', address: { conversation_id: '10001', kind: 'private' } }
      runtimeInternals.recordSentCapture('msg-out-source-1', intentId, privateChannel, 'reply')
      expect(references.sent('msg-out-source-1')).toBeNull()
      const outbound = { id: intentId, channel: privateChannel, text: 'reply text', kind: 'reply' as const }
      host.runtime.store.receipts.add(outbound)
      const attemptId = host.runtime.store.deliveries.begin(intentId)
      if (attemptId === undefined) throw new Error('OUTBOX_ATTEMPT_NOT_CREATED')
      host.runtime.store.deliveries.maySubmit(intentId, attemptId)
      host.runtime.store.deliveries.resolveAttempt(intentId, attemptId, 'confirmed', { level: 'transport-echo' })
      host.runtime.store.deliveries.settle(intentId, 'sent', true, { level: 'transport-echo' })
      host.runtime.store.receipts.settle(outbound, 'sent')
      const sentRef = references.sent('msg-out-source-1')
      expect(sentRef).toMatchObject({ id: `myfish:sent:${intentId}`, revision: intentId, generation: 1 })

      const owner = authority.currentOwner()
      if (owner.ok !== true || inboundRef === null || sentRef === null) throw new Error('CANONICAL_SOURCE_REF_MISSING')
      expect(authority.authorizeMaintenanceSources({
        ownerId: owner.owner_id, policyEpoch: owner.policy_epoch, targetScopeId: 'qq:private:10001',
        purpose: 'memory_maintenance', phase: 'merge', sources: [inboundRef, sentRef],
      })).toMatchObject({ ok: true })
      host.runtime.revokeSourceScope('qq:private:10001', 'fixture source revoke')
      expect(references.inbound('msg-in-source-1')).toBeNull()
      expect(references.sent('msg-out-source-1')).toBeNull()
      expect(authority.authorizeMaintenanceSources({
        ownerId: owner.owner_id, policyEpoch: owner.policy_epoch, targetScopeId: 'qq:private:10001',
        purpose: 'memory_maintenance', phase: 'merge', sources: [inboundRef],
      })).toMatchObject({ ok: false })
    } finally {
      await host.stop()
    }
  })
})
