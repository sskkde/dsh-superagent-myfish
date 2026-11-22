/**
 * R4 §4.2/§5: the narrow memory authority the OV broker reads. Fixtures cover fail-closed owner binding, per-scope
 * audience mapping, durable deny/generation facts, the confirmed-sent receipt gate and source-ref refusal.
 */
import { describe, expect, it } from 'vitest'
import { createMyFishMemoryAuthority, type MyFishMemoryAuthoritySource } from '../src/router/myfish-memory-authority.ts'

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
