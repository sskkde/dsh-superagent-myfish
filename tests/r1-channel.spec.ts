/**
 * R1-W1-4/W3-4（ISOLATED）：宿主侧 ChannelPort + 合成 SQLite Store。
 *
 * 证明：事件 key 幂等接收、至多一张 Ticket、重启后去重与 owner 仍在、
 * 未知字段/超限/伪造 auth 被拒。不证明真实 QQ/产品 Store/Outbox。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { createQqChannelPort } from '../src/channel/qq-channel.ts'
import { authorize } from '../src/channel/acl.ts'
import { RouterAccept } from '../src/router/accept.ts'

const dirs: string[] = []

function inbound(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: 1,
    source: 'qq',
    bot_id: 90000,
    channel: 'group',
    conversation_id: '20001',
    source_event_id: 'evt-1',
    event_key: 'qq:v1:90000:group:20001:evt-1',
    actor: { id: '10001', display_name: 'tester' },
    content: { text: 'hello' },
    signals: { mentioned_bot: true, reply_to: null, injected: true, replayed: false },
    received_at_ms: Date.now(),
    ...overrides,
  }
}

function makePort(options: { policy?: { owner_ids: string[]; allowed_groups: string[] } | (() => { owner_ids: string[]; allowed_groups: string[] }) } = {}): { dir: string; port: ReturnType<typeof createQqChannelPort> } {
  const dir = mkdtempSync(join(tmpdir(), 'r1-channel-'))
  dirs.push(dir)
  return { dir, port: createQqChannelPort(dir, options) }
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('QQ channel port', () => {
  it('accepts a group event once and creates one ticket', async () => {
    const { port } = makePort()
    const first = await port.handler(inbound())
    expect(first.status).toBe('accepted')
    expect(first.status === 'accepted' ? first.ticket_id : '').toMatch(/^tkt-/)
    const second = await port.handler(inbound())
    expect(second.status).toBe('duplicate')
    expect(port.tickets()).toHaveLength(1)
    port.close()
  })

  it('keeps dedup and owner across a store restart', async () => {
    const { dir } = makePort()
    const one = createQqChannelPort(dir)
    const accepted = await one.handler(inbound())
    expect(accepted.status).toBe('accepted')
    const ticket = one.tickets()[0]
    one.close()

    const two = createQqChannelPort(dir)
    const replay = await two.handler(inbound())
    expect(replay.status).toBe('duplicate')
    expect(replay.status === 'duplicate' ? replay.ticket_id : '').toBe(ticket?.ticket_id ?? '')
    expect(two.tickets()).toHaveLength(1)
    expect(two.tickets()[0]?.owner_epoch).toBe(1)
    two.close()
  })

  it('rejects unknown fields before touching the ledger', async () => {
    const { port } = makePort()
    const outcome = await port.handler(inbound({ extra: true }))
    expect(outcome.status).toBe('rejected')
    expect(outcome.status === 'rejected' ? outcome.code : '').toBe('UNKNOWN_FIELD')
    expect(port.tickets()).toHaveLength(0)
    port.close()
  })

  it('rejects oversized text with the schema error', async () => {
    const { port } = makePort()
    const outcome = await port.handler(inbound({ content: { text: 'x'.repeat(32 * 1024 + 1) } }))
    expect(outcome.status).toBe('rejected')
    expect(outcome.status === 'rejected' ? outcome.code : '').toBe('INPUT_TOO_LARGE')
    port.close()
  })

  it('rejects a forged auth context that does not match the inbound', () => {
    const accept = new RouterAccept()
    const outcome = accept.accept(inbound(), {
      schema_version: 1,
      issued_by: 'transport',
      actor_id: '99999',
      bot_id: 90000,
      channel: 'group',
      conversation_id: '20001',
      owner_private: false,
      group: true,
    })
    expect(outcome.status).toBe('rejected')
    expect(outcome.status === 'rejected' ? outcome.code : '').toBe('AUTH_CONTEXT_MISMATCH')
    expect(accept.size).toBe(0)
  })

  it('derives owner_private only for private channels', async () => {
    const { port } = makePort()
    const privateInbound = inbound({
      channel: 'private',
      conversation_id: '10001',
      source_event_id: 'evt-p',
      event_key: 'qq:v1:90000:private:10001:evt-p',
    })
    const outcome = await port.handler(privateInbound)
    expect(outcome.status).toBe('accepted')
    expect(port.tickets()[0]?.audience).toEqual({ kind: 'owner_private' })
    port.close()
  })

  it('applies the owner/group policy before touching the ledger', async () => {
    const policy = { owner_ids: ['10001'], allowed_groups: ['20001'] }
    const { port } = makePort({ policy })
    const privateDenied = await port.handler(inbound({
      channel: 'private',
      conversation_id: '10002',
      actor: { id: '10002', display_name: 'tester' },
      source_event_id: 'evt-p2',
      event_key: 'qq:v1:90000:private:10002:evt-p2',
    }))
    expect(privateDenied.status).toBe('rejected')
    expect(privateDenied.status === 'rejected' ? privateDenied.code : '').toBe('OWNER_NOT_ALLOWED')
    const groupDenied = await port.handler(inbound({
      conversation_id: '20002',
      source_event_id: 'evt-g2',
      event_key: 'qq:v1:90000:group:20002:evt-g2',
    }))
    expect(groupDenied.status).toBe('rejected')
    expect(groupDenied.status === 'rejected' ? groupDenied.code : '').toBe('GROUP_NOT_ALLOWED')
    expect(port.tickets()).toHaveLength(0)
    const allowed = await port.handler(inbound())
    expect(allowed.status).toBe('accepted')
    expect(port.tickets()).toHaveLength(1)
    port.close()
  })

  it('rejects an audience that disagrees with the auth context', () => {
    const auth = {
      schema_version: 1 as const,
      issued_by: 'transport' as const,
      actor_id: '10001',
      bot_id: 90000,
      channel: 'group' as const,
      conversation_id: '20001',
      owner_private: false,
      group: true,
    }
    const result = authorize(auth, { kind: 'owner_private' }, { owner_ids: ['10001'], allowed_groups: ['20001'] })
    expect(result).toEqual({ ok: false, code: 'AUDIENCE_MISMATCH' })
  })

  it('fences stale reports and persists a terminal ticket across restart', async () => {
    const { dir } = makePort()
    const one = createQqChannelPort(dir)
    const accepted = await one.handler(inbound())
    expect(accepted.status).toBe('accepted')
    const ticket = one.tickets()[0]!
    const ref = { ticket_id: ticket.ticket_id, assignment_id: ticket.assignment_id, owner_epoch: 1 }
    expect(one.report({ ...ref, assignment_id: 'asg-stale' }, false)).toBe('stale_owner')
    expect(one.report(ref, true)).toBe('accepted')
    one.close()

    const two = createQqChannelPort(dir)
    expect(two.report(ref, false)).toBe('terminal')
    expect(two.tickets()).toHaveLength(1)
    two.close()
  })

  it('recovers a crashed outbox send as unknown and never retries it', async () => {
    const { dir } = makePort()
    const one = createQqChannelPort(dir)
    expect(one.outboxStart('i1').state).toBe('sending')
    expect(one.outboxCrash('i1')).toMatchObject({ ok: true, state: 'unknown', may_have_submitted: true })
    one.close()

    const two = createQqChannelPort(dir)
    expect(two.outboxStart('i1')).toMatchObject({ ok: false, code: 'ILLEGAL_TRANSITION' })
    expect(two.outboxSettle('i1', 'sent')).toMatchObject({ ok: false, code: 'ILLEGAL_TRANSITION' })

    expect(two.outboxStart('i2').state).toBe('sending')
    expect(two.outboxSettle('i2', 'failed')).toMatchObject({ ok: true, state: 'failed', may_have_submitted: true })
    expect(two.outboxStart('i2')).toMatchObject({ ok: false, code: 'MAY_HAVE_SUBMITTED' })

    expect(two.outboxStart('i3').state).toBe('sending')
    expect(two.outboxSettle('i3', 'failed', true)).toMatchObject({ ok: true, state: 'failed', may_have_submitted: false })
    expect(two.outboxStart('i3')).toMatchObject({ ok: true, state: 'sending', attempts: 2 })
    two.close()
  })

  it('backfills owners for tickets written before r1_owner existed', async () => {
    const { dir } = makePort()
    const one = createQqChannelPort(dir)
    const accepted = await one.handler(inbound())
    expect(accepted.status).toBe('accepted')
    const ticket = one.tickets()[0]!
    one.close()

    const db = new DatabaseSync(join(dir, 'channel.sqlite'))
    db.exec('DROP TABLE r1_owner')
    db.close()

    const two = createQqChannelPort(dir)
    const ref = { ticket_id: ticket.ticket_id, assignment_id: ticket.assignment_id, owner_epoch: 1 }
    expect(two.report(ref, false)).toBe('accepted')
    expect(two.report({ ...ref, assignment_id: 'asg-stale' }, false)).toBe('stale_owner')
    two.close()
  })

  it('reads the policy on every event so revocation is immediate', async () => {
    const current = { owner_ids: ['10001'], allowed_groups: ['20001'] }
    const { port } = makePort({ policy: () => current })
    expect((await port.handler(inbound())).status).toBe('accepted')
    current.allowed_groups = []
    const denied = await port.handler(inbound({
      source_event_id: 'evt-g3',
      event_key: 'qq:v1:90000:group:20001:evt-g3',
    }))
    expect(denied.status).toBe('rejected')
    expect(denied.status === 'rejected' ? denied.code : '').toBe('GROUP_NOT_ALLOWED')
    port.close()
  })

  it('turns a stale sending row into unknown on startup', async () => {
    const { dir } = makePort()
    const one = createQqChannelPort(dir)
    expect(one.outboxStart('i9').state).toBe('sending')
    one.close()

    const two = createQqChannelPort(dir)
    expect(two.outboxState('i9')).toMatchObject({ ok: true, state: 'unknown', may_have_submitted: true })
    expect(two.outboxStart('i9')).toMatchObject({ ok: false, code: 'ILLEGAL_TRANSITION' })
    two.close()
  })
})
