/**
 * R1-W2-3/W2-4/W2-5 MOCK：唯一 owner 围栏 + Outbox 六状态（QR03/QR04 正负例）。
 * 不证明真实 Store 持久化（ISOLATED 另行）；Map 仅充当测试内状态。
 */
import { describe, expect, it } from 'vitest'
import { OutboxMachine, OwnerLedger } from '../src/router/accept.ts'

describe('OwnerLedger fencing', () => {
  it('accepts the current owner and rejects a stale assignment', () => {
    const ledger = new OwnerLedger()
    ledger.register({ ticket_id: 't1', assignment_id: 'a1', owner_epoch: 1 })
    expect(ledger.submit({ ticket_id: 't1', assignment_id: 'a1', owner_epoch: 1 }, false)).toBe('accepted')
    expect(ledger.submit({ ticket_id: 't1', assignment_id: 'a0', owner_epoch: 1 }, false)).toBe('stale_owner')
    expect(ledger.submit({ ticket_id: 't1', assignment_id: 'a1', owner_epoch: 2 }, false)).toBe('stale_owner')
    expect(ledger.submit({ ticket_id: 'tx', assignment_id: 'a1', owner_epoch: 1 }, false)).toBe('unknown_ref')
  })

  it('rejects the old owner after a handoff', () => {
    const ledger = new OwnerLedger()
    ledger.register({ ticket_id: 't1', assignment_id: 'a1', owner_epoch: 1 })
    const next = ledger.handoff('t1', 'a2')
    expect(next).toEqual({ ticket_id: 't1', assignment_id: 'a2', owner_epoch: 2 })
    expect(ledger.submit({ ticket_id: 't1', assignment_id: 'a1', owner_epoch: 1 }, false)).toBe('stale_owner')
    expect(ledger.submit({ ticket_id: 't1', assignment_id: 'a2', owner_epoch: 2 }, false)).toBe('accepted')
  })

  it('does not revive a terminal ticket', () => {
    const ledger = new OwnerLedger()
    ledger.register({ ticket_id: 't1', assignment_id: 'a1', owner_epoch: 1 })
    expect(ledger.submit({ ticket_id: 't1', assignment_id: 'a1', owner_epoch: 1 }, true)).toBe('accepted')
    expect(ledger.isTerminal('t1')).toBe(true)
    expect(ledger.submit({ ticket_id: 't1', assignment_id: 'a1', owner_epoch: 1 }, false)).toBe('terminal')
    expect(ledger.handoff('t1', 'a2')).toBeNull()
  })

  it('does not revive a terminal ticket through register', () => {
    const ledger = new OwnerLedger()
    expect(ledger.register({ ticket_id: 't1', assignment_id: 'a1', owner_epoch: 1 })).toBe(true)
    expect(ledger.submit({ ticket_id: 't1', assignment_id: 'a1', owner_epoch: 1 }, true)).toBe('accepted')
    expect(ledger.register({ ticket_id: 't1', assignment_id: 'a1', owner_epoch: 1 })).toBe(false)
    expect(ledger.register({ ticket_id: 't1', assignment_id: 'a9', owner_epoch: 9 })).toBe(false)
    expect(ledger.isTerminal('t1')).toBe(true)
  })

  it('treats a repeated identical register as idempotent and refuses a different one', () => {
    const ledger = new OwnerLedger()
    expect(ledger.register({ ticket_id: 't1', assignment_id: 'a1', owner_epoch: 1 })).toBe(true)
    expect(ledger.register({ ticket_id: 't1', assignment_id: 'a1', owner_epoch: 1 })).toBe(true)
    expect(ledger.register({ ticket_id: 't1', assignment_id: 'a2', owner_epoch: 2 })).toBe(false)
    expect(ledger.submit({ ticket_id: 't1', assignment_id: 'a2', owner_epoch: 2 }, false)).toBe('stale_owner')
  })

  it('rejects malformed execution refs', () => {
    const ledger = new OwnerLedger()
    ledger.register({ ticket_id: 't1', assignment_id: 'a1', owner_epoch: 1 })
    expect(ledger.submit({ ticket_id: 't1', assignment_id: 'a1', owner_epoch: 0 }, false)).toBe('unknown_ref')
    expect(ledger.submit({ ticket_id: 't1', assignment_id: 'a1' }, false)).toBe('unknown_ref')
  })
})

describe('Outbox six states', () => {
  it('runs queued → sending → sent and never retries sent', () => {
    const outbox = new OutboxMachine()
    expect(outbox.enqueue('i1').ok).toBe(true)
    const sending = outbox.beginAttempt('i1')
    if (!sending.ok) throw new Error('unreachable')
    expect(sending.record).toMatchObject({ state: 'sending', attempts: 1 })
    const sent = outbox.settle('i1', 'sent')
    if (!sent.ok) throw new Error('unreachable')
    expect(sent.record.state).toBe('sent')
    expect(outbox.beginAttempt('i1')).toEqual({ ok: false, code: 'ILLEGAL_TRANSITION' })
  })

  it('turns a crash during sending into unknown and freezes it', () => {
    const outbox = new OutboxMachine()
    outbox.enqueue('i2')
    outbox.beginAttempt('i2')
    const converged = outbox.crash()
    expect(converged).toHaveLength(1)
    expect(converged[0]).toMatchObject({ state: 'unknown', may_have_submitted: true })
    expect(outbox.beginAttempt('i2')).toEqual({ ok: false, code: 'ILLEGAL_TRANSITION' })
    expect(outbox.settle('i2', 'sent')).toEqual({ ok: false, code: 'ILLEGAL_TRANSITION' })
  })

  it('allows a retry only when the failure provably did not submit', () => {
    const outbox = new OutboxMachine()
    outbox.enqueue('i3')
    outbox.beginAttempt('i3')
    const failed = outbox.settle('i3', 'failed', { provably_not_submitted: true })
    if (!failed.ok) throw new Error('unreachable')
    expect(failed.record).toMatchObject({ state: 'failed', may_have_submitted: false })
    expect(outbox.beginAttempt('i3').ok).toBe(true)
  })

  it('treats an unexplained failure as possibly submitted and blocks retry', () => {
    const outbox = new OutboxMachine()
    outbox.enqueue('i3b')
    outbox.beginAttempt('i3b')
    const failed = outbox.settle('i3b', 'failed')
    if (!failed.ok) throw new Error('unreachable')
    expect(failed.record).toMatchObject({ state: 'failed', may_have_submitted: true })
    expect(outbox.beginAttempt('i3b')).toEqual({ ok: false, code: 'MAY_HAVE_SUBMITTED' })
  })

  it('marks unknown results as possibly submitted and blocks retry', () => {
    const outbox = new OutboxMachine()
    outbox.enqueue('i4')
    outbox.beginAttempt('i4')
    const unknown = outbox.settle('i4', 'unknown')
    if (!unknown.ok) throw new Error('unreachable')
    expect(unknown.record).toMatchObject({ state: 'unknown', may_have_submitted: true })
    expect(outbox.beginAttempt('i4')).toEqual({ ok: false, code: 'ILLEGAL_TRANSITION' })
  })

  it('supersedes only queued or failed intents', () => {
    const outbox = new OutboxMachine()
    outbox.enqueue('i5')
    expect(outbox.supersede('i5').ok).toBe(true)
    const rec = outbox.get('i5')
    expect(rec?.state).toBe('superseded')
    outbox.enqueue('i6')
    outbox.beginAttempt('i6')
    expect(outbox.supersede('i6')).toEqual({ ok: false, code: 'ILLEGAL_TRANSITION' })
  })

  it('refuses duplicate intents and unknown ids', () => {
    const outbox = new OutboxMachine()
    outbox.enqueue('i7')
    expect(outbox.enqueue('i7')).toEqual({ ok: false, code: 'DUPLICATE_INTENT' })
    expect(outbox.beginAttempt('nope')).toEqual({ ok: false, code: 'UNKNOWN_INTENT' })
    expect(outbox.settle('nope', 'sent')).toEqual({ ok: false, code: 'UNKNOWN_INTENT' })
  })

  it('does not resume a non-sending record on crash recovery', () => {
    const outbox = new OutboxMachine()
    outbox.enqueue('i8')
    expect(outbox.crash()).toHaveLength(0)
    expect(outbox.get('i8')?.state).toBe('queued')
  })
})
