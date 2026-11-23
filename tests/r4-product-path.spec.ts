/**
 * R4D-03/07: 产品路径集成（隔离宿主、真实 core、真实 Store；无真实 QQ/OV/Jev/模型）。
 *
 * 覆盖：index.ts 的真实接线（core surface 校验 + intake 进 createQqChannelHost）；快照/profile hash 随
 * persona/diary 状态变化；Jev 在产品路径默认 off（无 endpoint、无调用、Router decide 不依赖 Jev 字段）；
 * 撤源后派生注入即时失效（persona/diary/expression 经 invalidateDerivedSources）。
 */
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createMyFishCore, invalidateDerivedSources, type DiaryCandidate, type ManagementAuthContext } from 'dsh-my-fish'
import { createQqChannelHost, decide } from '../src/index.ts'
import { createJevAdapter } from '../src/router/jev-adapter.ts'
import { createMyFishManagementIntake, validateManagementSurface } from '../src/router/myfish-management.ts'
import { Store } from '../src/app/store.ts'

const dirs: string[] = []
const personaPolicy = { enabled: true, ownerId: 'owner-1', policyEpoch: 0 }
const policyRevision = createHash('sha256').update(JSON.stringify(['persona-policy-v1', 'owner-1', 0]), 'utf8').digest('hex').slice(0, 24)
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function productHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'r4-product-'))
  dirs.push(dir)
  const store = new Store(join(dir, 'orchestrator.sqlite'), () => {})
  const core = createMyFishCore()
  const epochs: Record<string, number> = {}
  const received: string[] = []
  const channel = createQqChannelHost({
    store,
    receive: trigger => { received.push(trigger.id); return 'stored' as const },
    policy: () => ({ owner_ids: ['10001'], allowed_groups: ['20001'] }),
    transportToken: () => 'r4-token',
    sendViaBridge: async () => ({ status: 'sent' as const, message_id: 'MOCK-1' }),
    myFishManagement: createMyFishManagementIntake({
      surface: () => validateManagementSurface(core),
      policyEpoch: scope => epochs[scope] ?? 0,
      managementOwnerId: () => '10001',
    }),
  })
  const auth = channel.authenticateTransport('r4-token', 90000)
  if (!auth.ok) throw new Error('auth failed')
  const inbound = (eventId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    schema_version: 1, source: 'qq', bot_id: 90000, channel: 'private', conversation_id: '10001',
    source_event_id: eventId, event_key: `qq:v1:90000:private:10001:${eventId}`,
    actor: { id: '10001', display_name: 'owner' }, content: { text: '你好' },
    signals: { mentioned_bot: false, reply_to: null, injected: false, replayed: false }, received_at_ms: 1_700_000_000_000,
    ...overrides,
  })
  return { dir, store, core, channel, received, session: auth.session_id, inbound, epochs }
}

describe('R4 product path: snapshot/profile hash binding', () => {
  it('changes the snapshot revision as persona rules and diary entries change (fixed-turn binding)', async () => {
    const { core } = productHarness()
    const before = core.snapshot({ role: 'dialogue', audience: 'private', at: '2026-11-18T00:00:00.000Z' }).revision
    await core.stores.diary.append({
      schema_version: 1, candidate_id: 'pd-1', base_revision: 'diary-empty-v1',
      event_start: '2026-11-16T10:00:00.000Z', event_end: '2026-11-16T11:00:00.000Z',
      text_first_person: '我们完成了一次隔离环境的联合验证。', uncertainty: 'qualified',
      source_refs: [{ id: 'src-pd', revision: 'rev-1', generation: 0, audience: 'owner_private', purpose: 'interaction' }],
      audience: 'owner_private', parent_entry_ids: [], layer: 'entry',
    } satisfies DiaryCandidate)
    const after = core.snapshot({ role: 'dialogue', audience: 'private', at: '2026-11-18T00:00:00.000Z' }).revision
    expect(after).not.toBe(before)
  })
})

describe('R4 product path: Jev default-off', () => {
  it('keeps the Router deterministic: DecideInput has no Jev field and decide() never sees a signal', () => {
    // The P0 Jev adapter is shadow-only by construction; the Router's decide() takes no Jev parameter.
    const decision = decide({
      knownActor: true, subscribed: true, addressed: true, fromOwner: true, policyPaused: false, scopeDenied: false,
      hasTaskIntent: false, activeTicketId: null, ambiguousTicket: false, hasApprovalRef: false, hasControlCommand: false,
    })
    expect(decision.action).toBe('brain')
  })

  it('runs the adapter off by default with no endpoint configured (zero wire exposure)', async () => {
    // The product path constructs the adapter without a transport: classify is a deterministic local fallback.
    const adapter = createJevAdapter({ enabled: () => false, questionRevision: 'jev-q-v1', policyEpoch: () => 0 })
    const result = await adapter.classify({ request_id: 'r', kind: 'route', safe_input: '普通输入', input_sha256: '0'.repeat(64), question_revision: 'jev-q-v1' } as never, new AbortController().signal)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.audit.attempts).toBe(0)
    expect(adapter.auditTrail()[0]!.outcome).toBe('JEV_OFF')
  })
})

describe('R4 product path: revocation drops injections immediately', () => {
  it('removes persona rules, diary entries and expression samples from the snapshot in one invalidation', async () => {
    const { core } = productHarness()
    const persona = core.stores.persona as unknown as {
      recordEvidence(evidence: unknown, policy: typeof personaPolicy): Promise<{ ok: boolean }>
      publish(candidate: unknown, expectedRevision: string, policy: typeof personaPolicy): Promise<{ ok: boolean }>
    }
    const auth: ManagementAuthContext = { actor: 'owner', audience: 'owner_private', sourceEventRef: 'evt-seed', policyEpoch: 0, at: '2026-11-18T00:00:00.000Z' }
    // Seed all three derived stores from one source family.
    for (const [index, at] of [['i1', '2026-11-17T07:00:00.000Z'], ['i2', '2026-11-17T09:00:00.000Z'], ['i3', '2026-11-17T16:30:00.000Z']] as const) {
      expect((await persona.recordEvidence({ ref: { id: `src-${index}`, revision: 'rev-1', generation: 0, audience: 'owner_private', purpose: 'interaction' }, kind: 'interaction', at, day: at === '2026-11-17T16:30:00.000Z' ? '2026-11-18' : '2026-11-17', independent_key: index, owner: 'owner-1', policy_epoch: 0, policy_revision: policyRevision }, personaPolicy)).ok).toBe(true)
    }
    const head = await core.stores.persona.activeRulesRecord()
    expect((await persona.publish({
      schema_version: 1, candidate_id: 'c-inv', base_revision: head.revision, policy_revision: policyRevision,
      changes: [{ op: 'add', rule: { rule_id: 'rule-inv', category: 'verbosity', instruction: '回复保持简短。', evidence_refs: [
        { id: 'src-i1', revision: 'rev-1', generation: 0, audience: 'owner_private', purpose: 'interaction' },
        { id: 'src-i2', revision: 'rev-1', generation: 0, audience: 'owner_private', purpose: 'interaction' },
        { id: 'src-i3', revision: 'rev-1', generation: 0, audience: 'owner_private', purpose: 'interaction' },
      ] } }],
      proposed_at: '2026-11-18T00:00:00.000Z',
    }, head.revision, personaPolicy)).ok).toBe(true)
    expect((await core.stores.diary.append({
      schema_version: 1, candidate_id: 'd-inv', base_revision: 'diary-empty-v1',
      event_start: '2026-11-16T10:00:00.000Z', event_end: '2026-11-16T11:00:00.000Z',
      text_first_person: '关联来源的日记条目。', uncertainty: 'qualified',
      source_refs: [{ id: 'src-shared', revision: 'rev-1', generation: 0, audience: 'owner_private', purpose: 'interaction' }],
      audience: 'owner_private', parent_entry_ids: [], layer: 'entry',
    } satisfies DiaryCandidate)).ok).toBe(true)
    const quote = '原话样例正文。'
    expect((await core.stores.expression.propose({
      sample: { sample_id: 's-inv', quote_start: 0, quote_end: [...quote].length, text: quote, tags: [], audience: 'owner_private' },
      source_ref: { id: 'src-shared', revision: 'rev-1', generation: 0, audience: 'owner_private', purpose: 'interaction' },
      source_event_id: 'evt-inv', source_text: quote,
    })).ok).toBe(true)
    const sample = core.stores.expression.inspect('s-inv').sample!
    expect(core.stores.expression.approve('s-inv', { quoteSha256: sample.quote_sha256, reviewRevision: sample.review_revision, audience: 'owner_private', expiresAt: '2099-01-01T00:00:00.000Z' }, auth).then((r) => r.disposition)).resolves.toBe('accepted')
    const before = core.snapshot({ role: 'dialogue', audience: 'private', at: '2026-11-18T00:00:00.000Z' })
    expect(before.diary).toHaveLength(1)
    expect(before.sections.some((section) => section.id === 'persona-behavior')).toBe(true)

    const result = await invalidateDerivedSources(core.stores, { forget_id: 'forget-product-1', source_ids: ['src-shared', 'src-i2'], generation: 5 })
    expect(result.clean).toBe(true)
    const after = core.snapshot({ role: 'dialogue', audience: 'private', at: '2026-11-18T00:00:00.000Z' })
    expect(after.diary).toEqual([])
    expect(after.sections.some((section) => section.id === 'persona-behavior')).toBe(false)
    expect(core.stores.expression.select({ audience: 'owner_private' })).toEqual([])
  })
})

describe('R4 product path: management through the real wiring', () => {
  it('answers inspect-sample pending empty with a structured empty preview (no ticket, no chat)', async () => {
    const h = productHarness()
    const receipt = await h.channel.handler(h.inbound('evt-20', { content: { text: 'myfish inspect-sample' } }), { session_id: h.session })
    expect(receipt.status).toBe('accepted')
    if (receipt.status !== 'accepted' || receipt.management === undefined) throw new Error('no dispatch')
    expect(receipt.management.receipt).toMatchObject({ verb: 'inspect-sample-pending', sample_id: null })
    expect(h.received).toHaveLength(0)
    const count = (table: string) => Number((h.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n)
    expect(count('ticket')).toBe(0)
    h.store.close()
  })
})
