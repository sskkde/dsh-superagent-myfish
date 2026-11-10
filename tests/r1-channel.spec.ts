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
import { createQqChannelPort } from '../src/channel/qq-channel.ts'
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

function makePort(): { dir: string; port: ReturnType<typeof createQqChannelPort> } {
  const dir = mkdtempSync(join(tmpdir(), 'r1-channel-'))
  dirs.push(dir)
  return { dir, port: createQqChannelPort(dir) }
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
})
