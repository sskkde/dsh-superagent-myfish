/**
 * R4/R5 §11: the joint product path without real services.
 *
 * 覆盖：真实 core + 真实 QQ channel host + 单一 managementOwnerId（ownerIds 中的其他 owner 不是管理者）、
 * 管理命令不建 Ticket/不触发普通路由、快照受众映射、MemoryAuthority 的 deny/epoch/receipt 组合。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createMyFishCore, mapAudience, type ManagementAuthContext } from 'dsh-my-fish'
import { createQqChannelHost } from '../src/index.ts'
import { createMyFishManagementIntake, validateManagementSurface } from '../src/router/myfish-management.ts'
import { createMyFishMemoryAuthority } from '../src/router/myfish-memory-authority.ts'
import { Store } from '../src/app/store.ts'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

async function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'r4-r5-product-'))
  dirs.push(dir)
  const store = new Store(join(dir, 'orchestrator.sqlite'), () => {})
  const core = createMyFishCore()
  const received: string[] = []
  const receivedTriggers: unknown[] = []
  const epochs: Record<string, number> = {}
  const channel = createQqChannelHost({
    store,
    receive: (trigger) => { received.push(trigger.id); receivedTriggers.push(trigger); return 'stored' as const },
    policy: () => ({ owner_ids: ['10001', '10002'], allowed_groups: ['20001'] }),
    transportToken: () => 'r4-r5-token',
    sendViaBridge: async () => ({ status: 'sent' as const, message_id: 'MOCK-1' }),
    myFishManagement: createMyFishManagementIntake({
      surface: () => validateManagementSurface(core),
      policyEpoch: scope => epochs[scope] ?? 0,
      managementOwnerId: () => '10001',
    }),
  })
  const session = channel.authenticateTransport('r4-r5-token', 90000)
  if (!session.ok) throw new Error('transport auth failed')
  await core.stores.expression.propose({
    sample: { sample_id: 'sample-product-1', quote_start: 0, quote_end: 3, text: '你好呀', tags: ['greeting'], audience: 'owner_private' },
    source_ref: { id: 'src-product', revision: 'rev-1', generation: 0, audience: 'owner_private', purpose: 'interaction' },
    source_event_id: 'evt-product-1',
    source_text: '你好呀，今天想聊点什么？',
  })
  const inbound = (eventId: string, actorId: string, text: string, channel: 'private' | 'group' = 'private', conversationId = actorId) => ({
    schema_version: 1, source: 'qq', bot_id: 90000, channel, conversation_id: conversationId,
    source_event_id: eventId, event_key: `qq:v1:90000:${channel}:${conversationId}:${eventId}`,
    actor: { id: actorId, display_name: 'owner' }, content: { text },
    signals: { mentioned_bot: false, reply_to: null, injected: false, replayed: false }, received_at_ms: 1_700_000_000_000,
  })
  return { core, store, channel, received, receivedTriggers, session: session.session_id, inbound }
}

describe('R4/R5 product path: single management owner', () => {
  it('does not treat every ownerIds entry as a MyFish manager', async () => {
    const h = await harness()
    const pending = (await h.core.admin.samplesView()).items[0]!
    const command = `myfish approve-sample ${pending.sample_id} ${pending.quote_sha256} ${pending.review_revision} 2030-01-01T00:00:00.000Z`
    // owner #10002 is an allowed task participant but not the configured manager: the message routes normally.
    const other = await h.channel.handler(h.inbound('evt-owner-2', '10002', command), { session_id: h.session })
    expect(other).toMatchObject({ status: 'accepted' })
    expect(other.status === 'accepted' ? other.management : 'not-accepted').toBeUndefined()
    expect(h.received).toContain('qq:v1:90000:private:10002:evt-owner-2')
    expect((await h.core.admin.samplesView()).summary).toEqual({ pending: 1, approved: 0, revoked: 0 })
    // The configured manager's same command is consumed as control traffic and changes the review exactly once.
    const manager = await h.channel.handler(h.inbound('evt-owner-1', '10001', command), { session_id: h.session })
    expect(manager.status).toBe('accepted')
    if (manager.status !== 'accepted') throw new Error('manager message was not accepted')
    expect(manager.management).toMatchObject({ kind: 'receipt' })
    expect((await h.core.admin.samplesView()).summary).toEqual({ pending: 0, approved: 1, revoked: 0 })
    expect(h.received).not.toContain('qq:v1:90000:private:10001:evt-owner-1')
  })

  it('never derives authority from a group message or a replayed frame', async () => {
    const h = await harness()
    const pending = (await h.core.admin.samplesView()).items[0]!
    const command = `myfish inspect-sample ${pending.sample_id}`
    const group = h.inbound('evt-group-1', '10001', command, 'group', '20001')
    const result = await h.channel.handler(group, { session_id: h.session })
    expect(result.status).toBe('accepted')
    expect(result.status === 'accepted' ? result.management : 'not-accepted').toBeUndefined()
    const replayed = { ...h.inbound('evt-replayed-1', '10001', command), signals: { mentioned_bot: false, reply_to: null, injected: false, replayed: true } }
    const refused = await h.channel.handler(replayed, { session_id: h.session })
    expect(refused.status).toBe('accepted')
    expect(refused.status === 'accepted' ? refused.management : 'not-accepted').toBeUndefined()
  })
  it('an owner private message is never swallowed by a non-QQ-origin ticket that only delivers to owner private (R4 real-run fix)', async () => {
    const h = await harness()
    const at = '2026-11-21T08:00:00.000Z'
    const privateChannel = { source: 'qq', thread: '10001', address: { conversation_id: '10001', kind: 'private' } }
    // An environment-report ticket: opened by the test-directory source, merely DELIVERING its report to owner private.
    const envTrigger = { id: 'myfish-dir:myfish-r4r5-env-sub:event-x:deadbeef', source: 'myfish-test-directory',
      threads: [{ source: 'myfish-test-directory', id: '/env-source' }],
      actor: { source: 'myfish-test-directory', id: 'test-directory' }, human: false, at,
      text: 'Test-directory file changed: event-x.md (9 bytes, sha256 deadbeef, observed ' + at + ')',
      addressed: 'direct', channel: privateChannel, meta: { route: { mode: 'evaluate' } } } as never
    h.store.triggers.save(envTrigger)
    const envTriggerId = 'myfish-dir:myfish-r4r5-env-sub:event-x:deadbeef'
    const envTicket = { id: 'env-ticket-1', title: 'Test-directory change: event-x.md', decisionId: 'd-env-1',
      mandate: { strength: 'inferred', policyVersion: 'p1', basis: { source: 'myfish-test-directory', scope: 'myfish-test-directory:myfish-r4r5-env-rule' },
        actor: { source: 'myfish-test-directory', id: 'test-directory' }, scope: 'myfish-test-directory:myfish-r4r5-env-rule' },
      channels: [privateChannel], assignments: [], inputs: [], undelivered: [], createdAt: at, updatedAt: at,
      origin: { triggerId: envTriggerId, triggerIds: [envTriggerId] } } as never
    h.store.tickets.save(envTicket)
    // A genuine QQ task on the same private conversation still resolves exactly.
    const qqTrigger = { id: 'qq:v1:90000:private:10001:evt-task-1', source: 'qq', threads: [{ source: 'qq', id: '10001' }],
      actor: { source: 'qq', id: '10001' }, human: true, addressed: 'direct', at, text: '帮我修个东西',
      channel: privateChannel, meta: { route: { mode: 'evaluate' } } } as never
    h.store.triggers.save(qqTrigger)
    const qqTriggerId = 'qq:v1:90000:private:10001:evt-task-1'
    const qqTicket = { id: 'qq-ticket-1', title: '修复回归', decisionId: 'd-qq-1',
      mandate: { strength: 'explicit', policyVersion: 'p1', basis: { source: 'qq', scope: 'qq:private:10001' },
        actor: { source: 'qq', id: '10001' }, scope: 'qq:private:10001' },
      channels: [privateChannel], assignments: [], inputs: [], undelivered: [], createdAt: at, updatedAt: at,
      origin: { triggerId: qqTriggerId, triggerIds: [qqTriggerId] } } as never
    h.store.tickets.save(qqTicket)
    // The owner's ordinary private chat reaches the Router as a new conversation: it must NOT become an input of
    // the environment ticket (the real run saw route exact → env ticket, ticket count and outbox frozen).
    const hello = await h.channel.handler(h.inbound('evt-hello-1', '10001', '你好'), { session_id: h.session })
    expect(hello).toMatchObject({ status: 'accepted' })
    expect(h.received).toContain('qq:v1:90000:private:10001:evt-hello-1')
    expect(h.store.tickets.get('env-ticket-1')!.inputs).toHaveLength(0)
    // The Router's own route fact: not exact to the environment ticket — it evaluates as a new conversation.
    const helloRoute = (h.receivedTriggers.at(-1) as { meta?: { route?: unknown } })?.meta?.route
    expect(helloRoute).not.toMatchObject({ mode: 'exact', ticketId: 'env-ticket-1' })
    // The QQ-origin ticket is still the conversation's live ticket and still resolves exactly.
    const followup = await h.channel.handler(h.inbound('evt-hello-2', '10001', '继续'), { session_id: h.session })
    expect(followup).toMatchObject({ status: 'accepted' })
    expect(h.receivedTriggers.at(-1)).toMatchObject({ meta: { route: { mode: 'exact', ticketId: 'qq-ticket-1' } } })
    expect(h.store.tickets.get('env-ticket-1')!.inputs).toHaveLength(0)
  })
})
  it('maps only the three trusted local audiences and fails closed otherwise', () => {
    expect(mapAudience('private')).toEqual({ ok: true, audience: 'owner_private' })
    expect(mapAudience('group')).toEqual({ ok: true, audience: 'group' })
    expect(mapAudience('task')).toEqual({ ok: true, audience: 'task_private' })
    expect(mapAudience('owner_private')).toEqual({ ok: false, code: 'AUDIENCE_UNKNOWN' })
  })

describe('R4/R5 product path: audience mapping and memory authority', () => {
  it('binds owner/epoch/audience/deny/receipt facts for the OV broker', () => {
    const authorities = createMyFishMemoryAuthority({
      ownerId: () => '10001',
      policyEpoch: () => 0,
      audienceOf: scope => scope === 'qq:private:10001' ? 'owner_private' : null,
      sourceState: sourceId => sourceId === 'src-product' ? { denied: true, generation: 2, revision: 'rev-2' } : { denied: false, generation: 0, revision: null },
      sentReceipt: intentId => intentId === 'intent-sent' ? { intent_id: intentId, message_id: 'M-9', channel: { source: 'qq', thread: '10001', kind: 'private' }, at: null } : null,
      inboundCapture: () => null,
      inboundReceipt: () => null,
      sentCapture: () => null,
      dialogueSession: () => false,
    })
    expect(authorities.currentOwner()).toEqual({ ok: true, owner_id: '10001', policy_epoch: 0 })
    expect(authorities.audienceOf('qq:private:10001')).toBe('owner_private')
    expect(authorities.sourceState('src-product')).toMatchObject({ denied: true, generation: 2 })
    expect(authorities.sourceRef({ id: 'src-product', revision: 'rev-2', audience: 'owner_private', purpose: 'interaction' })).toBeNull()
    expect(authorities.sentReceipt('intent-sent')).toMatchObject({ ok: true, message_id: 'M-9' })
    expect(authorities.sentReceipt('intent-draft')).toEqual({ ok: false, code: 'RECEIPT_NOT_SENT' })
  })
})
