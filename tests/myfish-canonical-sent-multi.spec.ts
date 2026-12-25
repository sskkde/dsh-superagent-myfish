/**
 * T04 (docs #35, spec D8): multi-bubble canonicalSent aggregation over one assistant message bound to several Outbox
 * intents. Covers every sent/pending/dropped/missing combination plus the untouched single-intent legacy shape.
 */
import { describe, expect, it } from 'vitest'
import {
  createMyFishMemoryAuthority,
  type AuthorityReceiptStatus,
  type AuthoritySentBinding,
  type AuthoritySentReceipt,
  type MyFishMemoryAuthoritySource,
} from '../src/router/myfish-memory-authority.ts'

const EVENT = { type: 'assistant/message', data: { message: { id: 'msg-out', role: 'assistant' } } }

const receipt = (intentId: string, text?: string): AuthoritySentReceipt => ({
  intent_id: intentId,
  message_id: `msg-${intentId}`,
  channel: { source: 'qq', thread: '10001', kind: 'private' },
  at: '2026-12-24T00:00:00.000Z',
  ...(text === undefined ? {} : { text }),
})

function statusMap(sent: readonly string[], statuses: Record<string, AuthorityReceiptStatus> = {}): Record<string, AuthorityReceiptStatus> {
  const map: Record<string, AuthorityReceiptStatus> = { ...statuses }
  for (const id of sent) map[id] ??= 'sent'
  return map
}

function makeSource(options: {
  binding: AuthoritySentBinding | null
  sent?: readonly string[]
  statuses?: Record<string, AuthorityReceiptStatus>
  texts?: Record<string, string>
  withReceiptStatus?: boolean
  turnActive?: boolean
}): MyFishMemoryAuthoritySource {
  const sent = options.sent ?? []
  const statuses = statusMap(sent, options.statuses)
  return {
    ownerId: () => '10001',
    policyEpoch: () => 4,
    audienceOf: () => null,
    sourceState: () => ({ denied: false, generation: 0, revision: null }),
    sentReceipt: (intentId: string) => sent.includes(intentId) ? receipt(intentId, options.texts?.[intentId]) : null,
    ...(options.withReceiptStatus === false ? {} : { receiptStatus: (intentId: string) => statuses[intentId] ?? 'missing' }),
    inboundCapture: () => null,
    inboundReceipt: () => null,
    sentCapture: () => options.binding,
    dialogueSession: () => false,
    ...(options.turnActive === undefined ? {} : { dialogueTurnActive: () => options.turnActive === true }),
  }
}

const authorityFor = (source: MyFishMemoryAuthoritySource) => createMyFishMemoryAuthority(source)

describe('multi-bubble canonicalSent aggregation (D8)', () => {
  it('joins only the sent bubbles in binding order and reports the first sent intent id', () => {
    const authority = authorityFor(makeSource({
      binding: ['b:i1', 'b:i2', 'b:i3'],
      sent: ['b:i1', 'b:i2', 'b:i3'],
      texts: { 'b:i1': '你好，', 'b:i2': '今天', 'b:i3': '怎么样？' },
    }))
    expect(authority.canonicalSent(EVENT)).toEqual({ ok: true, intent_id: 'b:i1', text: '你好，今天怎么样？' })
    expect(authority.isConfirmedSent(EVENT)).toBe(true)
  })

  it('never mixes a dropped middle bubble into the canonical text', () => {
    const authority = authorityFor(makeSource({
      binding: ['b:i1', 'b:i2', 'b:i3'],
      sent: ['b:i1', 'b:i3'],
      statuses: { 'b:i2': 'dropped' },
      texts: { 'b:i1': '第一句。', 'b:i2': '被取消的草稿', 'b:i3': '第三句。' },
    }))
    expect(authority.canonicalSent(EVENT)).toEqual({ ok: true, intent_id: 'b:i1', text: '第一句。第三句。' })
  })

  it('waits with RECEIPT_NOT_SENT while any bound bubble is still pending', () => {
    const authority = authorityFor(makeSource({
      binding: ['b:i1', 'b:i2'],
      sent: ['b:i1'],
      statuses: { 'b:i2': 'pending' },
      texts: { 'b:i1': '已发出' },
    }))
    expect(authority.canonicalSent(EVENT)).toEqual({ ok: false, code: 'RECEIPT_NOT_SENT' })
    expect(authority.isConfirmedSent(EVENT)).toBe(false)
  })

  it('reports SENT_DROPPED when every bound bubble is terminally dropped', () => {
    const authority = authorityFor(makeSource({
      binding: ['b:i1', 'b:i2'],
      statuses: { 'b:i1': 'dropped', 'b:i2': 'dropped' },
    }))
    expect(authority.canonicalSent(EVENT)).toEqual({ ok: false, code: 'SENT_DROPPED' })
  })

  it('treats decided missing receipts as terminal too: all missing means SENT_DROPPED', () => {
    const authority = authorityFor(makeSource({ binding: ['b:i1', 'b:i2'], withReceiptStatus: true }))
    expect(authority.canonicalSent(EVENT)).toEqual({ ok: false, code: 'SENT_DROPPED' })
  })

  it('keeps a missing receipt waitable when the source cannot distinguish pending from dropped', () => {
    const authority = authorityFor(makeSource({ binding: ['b:i1', 'b:i2'], withReceiptStatus: false }))
    expect(authority.canonicalSent(EVENT)).toEqual({ ok: false, code: 'RECEIPT_NOT_SENT' })
  })

  it('admits the sent subset when the remaining bubbles are terminally missing/dropped', () => {
    const authority = authorityFor(makeSource({
      binding: ['b:i1', 'b:i2', 'b:i3'],
      sent: ['b:i2'],
      statuses: { 'b:i1': 'dropped', 'b:i3': 'missing' },
      texts: { 'b:i2': '只发送这一条' },
    }))
    expect(authority.canonicalSent(EVENT)).toEqual({ ok: true, intent_id: 'b:i2', text: '只发送这一条' })
  })

  it('skips empty sent bodies and can read the authoritative text through sentReceiptText', () => {
    const source = makeSource({ binding: ['b:i1', 'b:i2'], sent: ['b:i1', 'b:i2'] })
    source.sentReceiptText = (intentId: string) => intentId === 'b:i1' ? '  ' : '正文'
    expect(authorityFor(source).canonicalSent(EVENT)).toEqual({ ok: true, intent_id: 'b:i1', text: '正文' })
  })

  it('prefers the optional sentCaptureIntents port for new multi-bubble rows', () => {
    const source = makeSource({ binding: null, sent: ['n:i1', 'n:i2'], texts: { 'n:i1': '甲', 'n:i2': '乙' } })
    source.sentCaptureIntents = () => ['n:i1', 'n:i2']
    expect(authorityFor(source).canonicalSent(EVENT)).toEqual({ ok: true, intent_id: 'n:i1', text: '甲乙' })
  })

  it('accepts an explicit { intent_ids } row object as a compatible binding shape', () => {
    const source = makeSource({ binding: { intent_ids: ['o:i1', 'o:i2'] }, sent: ['o:i1', 'o:i2'], texts: { 'o:i1': '一', 'o:i2': '二' } })
    expect(authorityFor(source).canonicalSent(EVENT)).toEqual({ ok: true, intent_id: 'o:i1', text: '一二' })
  })
})

describe('unbound capture during a live multi-bubble turn (D8 replay race)', () => {
  it('keeps an unbound replay waitable while the dialogue turn is still active', () => {
    const authority = authorityFor(makeSource({ binding: null, turnActive: true }))
    expect(authority.canonicalSent(EVENT, { sessionId: 'session-live', replay: true }))
      .toEqual({ ok: false, code: 'RECEIPT_NOT_SENT' })
  })

  it('drops an unbound replay once no dialogue turn is active', () => {
    const authority = authorityFor(makeSource({ binding: null, turnActive: false }))
    expect(authority.canonicalSent(EVENT, { sessionId: 'session-idle', replay: true }))
      .toEqual({ ok: false, code: 'SENT_UNBOUND' })
  })
})

describe('single-intent canonicalSent compatibility', () => {
  it('keeps the legacy string binding and exact return shape (no text field)', () => {
    const authority = authorityFor(makeSource({ binding: 'legacy:i1', sent: ['legacy:i1'], texts: { 'legacy:i1': '旧路径正文' } }))
    expect(authority.canonicalSent(EVENT)).toEqual({ ok: true, intent_id: 'legacy:i1' })
  })

  it('still reports SENT_DROPPED for one dropped legacy intent and waits for one pending intent', () => {
    const dropped = authorityFor(makeSource({ binding: 'legacy:i1', statuses: { 'legacy:i1': 'dropped' } }))
    expect(dropped.canonicalSent(EVENT)).toEqual({ ok: false, code: 'SENT_DROPPED' })
    const pending = authorityFor(makeSource({ binding: 'legacy:i1', statuses: { 'legacy:i1': 'pending' } }))
    expect(pending.canonicalSent(EVENT)).toEqual({ ok: false, code: 'RECEIPT_NOT_SENT' })
  })
})
