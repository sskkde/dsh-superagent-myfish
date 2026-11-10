/**
 * R1-W2-1/W2-2 MOCK：schema v1 运行时校验 + Router accept 幂等/受众绑定（QR02/QR03 正负例）。
 * 不证明真实 transport/Store/Channel；这些属于 ISOLATED/REAL 层。
 */
import { describe, expect, it } from 'vitest'
import { RouterAccept, type AcceptHooks } from '../src/router/accept.ts'
import {
  NORMALIZED_INBOUND_MAX_BYTES,
  validateNormalizedInbound,
  validateAuthContext,
} from '../src/contract/schema-v1.ts'

const inbound = {
  schema_version: 1,
  source: 'qq',
  bot_id: 99999,
  channel: 'private',
  conversation_id: '10001',
  source_event_id: 'msg-1',
  event_key: 'qq:v1:99999:private:10001:msg-1',
  actor: { id: '10001', display_name: 'Alice' },
  content: { text: '你好' },
  signals: { mentioned_bot: false, reply_to: null, injected: false, replayed: false },
  received_at_ms: 1_700_000_000_000,
}

const auth = {
  schema_version: 1,
  issued_by: 'transport',
  actor_id: '10001',
  bot_id: 99999,
  channel: 'private',
  conversation_id: '10001',
  owner_private: true,
  group: false,
}

const groupInbound = {
  ...inbound,
  channel: 'group',
  conversation_id: '55501',
  source_event_id: 'msg-2',
  event_key: 'qq:v1:99999:group:55501:msg-2',
  signals: { mentioned_bot: true, reply_to: null, injected: false, replayed: false },
}

const groupAuth = { ...auth, channel: 'group', conversation_id: '55501', owner_private: false, group: true }

function harness(hooks: AcceptHooks = {}): RouterAccept {
  let counter = 0
  return new RouterAccept({
    now: () => 1_700_000_000_123,
    idGenerator: () => `rcv-${++counter}`,
    ...hooks,
  })
}

describe('schema v1 validation', () => {
  it('accepts a valid NormalizedInbound', () => {
    const result = validateNormalizedInbound(inbound)
    expect(result.ok).toBe(true)
  })

  it('rejects unknown top-level fields', () => {
    const result = validateNormalizedInbound({ ...inbound, owner: true })
    expect(result).toMatchObject({ ok: false, error: { code: 'UNKNOWN_FIELD', field: 'owner' } })
  })

  it('rejects an unknown major version', () => {
    const result = validateNormalizedInbound({ ...inbound, schema_version: 2 })
    expect(result).toMatchObject({ ok: false, error: { code: 'UNSUPPORTED_SCHEMA_VERSION' } })
  })

  it('rejects a forged event key', () => {
    const result = validateNormalizedInbound({ ...inbound, event_key: 'qq:v1:99999:private:10001:other' })
    expect(result).toMatchObject({ ok: false, error: { code: 'EVENT_KEY_MISMATCH' } })
  })

  it('rejects text over 32 KiB instead of truncating', () => {
    const result = validateNormalizedInbound({ ...inbound, content: { text: 'x'.repeat(NORMALIZED_INBOUND_MAX_BYTES + 1) } })
    expect(result).toMatchObject({ ok: false, error: { code: 'INPUT_TOO_LARGE' } })
  })

  it('rejects unknown fields nested in actor/content/signals', () => {
    const actor = validateNormalizedInbound({ ...inbound, actor: { id: '10001', display_name: 'Alice', owner: true } })
    expect(actor).toMatchObject({ ok: false, error: { code: 'UNKNOWN_FIELD', field: 'actor.owner' } })
    const content = validateNormalizedInbound({ ...inbound, content: { text: 'hi', html: '<b>hi</b>' } })
    expect(content).toMatchObject({ ok: false, error: { code: 'UNKNOWN_FIELD', field: 'content.html' } })
    const signals = validateNormalizedInbound({ ...inbound, signals: { ...inbound.signals, trusted: true } })
    expect(signals).toMatchObject({ ok: false, error: { code: 'UNKNOWN_FIELD', field: 'signals.trusted' } })
  })

  it('accepts auth context only from transport', () => {
    expect(validateAuthContext(auth).ok).toBe(true)
    expect(validateAuthContext({ ...auth, issued_by: 'model' }))
      .toMatchObject({ ok: false, error: { code: 'AUTH_NOT_FROM_TRANSPORT' } })
  })
})

describe('RouterAccept', () => {
  it('accepts a valid event once and returns the same record on replay', () => {
    const router = harness()
    const first = router.accept(inbound, auth)
    expect(first.status).toBe('accepted')
    const replay = router.accept(inbound, auth)
    expect(replay.status).toBe('duplicate')
    if (replay.status !== 'duplicate' || first.status !== 'accepted') throw new Error('unreachable')
    expect(replay.receive.receive_id).toBe(first.receive.receive_id)
    expect(router.size).toBe(1)
  })

  it('rejects a different payload under the same event key', () => {
    const router = harness()
    router.accept(inbound, auth)
    const tampered = { ...inbound, content: { text: '别的正文' } }
    const result = router.accept(tampered, auth)
    expect(result).toEqual({ status: 'conflict', code: 'IDEMPOTENCY_CONFLICT' })
  })

  it('binds transport auth to the event and rejects mismatches', () => {
    const router = harness()
    const wrongActor = router.accept(inbound, { ...auth, actor_id: '20002' })
    expect(wrongActor).toMatchObject({ status: 'rejected', code: 'AUTH_CONTEXT_MISMATCH' })
    const wrongConversation = router.accept(inbound, { ...auth, conversation_id: '77777' })
    expect(wrongConversation).toMatchObject({ status: 'rejected', code: 'AUTH_CONTEXT_MISMATCH' })
    expect(router.size).toBe(0)
  })

  it('derives owner_private for private chats only with the permission', () => {
    const router = harness()
    const denied = router.accept(inbound, { ...auth, owner_private: false })
    expect(denied).toMatchObject({ status: 'rejected', code: 'AUDIENCE_DENIED' })
    const allowed = router.accept(inbound, auth)
    if (allowed.status !== 'accepted') throw new Error('unreachable')
    expect(allowed.receive.audience).toEqual({ kind: 'owner_private' })
  })

  it('derives group audience from the group permission', () => {
    const router = harness()
    const allowed = router.accept(groupInbound, groupAuth)
    if (allowed.status !== 'accepted') throw new Error('unreachable')
    expect(allowed.receive.audience).toEqual({ kind: 'group', id: '55501' })
  })

  it('creates at most one ticket per event key', () => {
    let calls = 0
    const router = harness({
      createTicket: () => {
        calls += 1
        return { execution: { ticket_id: 't1', assignment_id: 'a1', owner_epoch: 1 } }
      },
    })
    router.accept(inbound, auth)
    router.accept(inbound, auth)
    expect(calls).toBe(1)
  })

  it('refuses the event when ticket creation is refused', () => {
    const router = harness({ createTicket: () => null })
    const result = router.accept(inbound, auth)
    expect(result).toMatchObject({ status: 'rejected', code: 'TICKET_CREATION_REFUSED' })
    expect(router.size).toBe(0)
  })

  it('rejects a malformed execution ref from the ledger adapter', () => {
    const router = harness({ createTicket: () => ({ execution: { ticket_id: '', assignment_id: 'a1', owner_epoch: 1 } as never }) })
    const result = router.accept(inbound, auth)
    expect(result).toMatchObject({ status: 'rejected', code: 'INVALID_TICKET_ID' })
  })

  it('does not let model-provided content masquerade as auth', () => {
    const router = harness()
    const fakeAuth = { ...inbound, issued_by: 'transport', owner_private: true }
    const result = router.accept(inbound, fakeAuth)
    expect(result).toMatchObject({ status: 'rejected' })
  })
})
