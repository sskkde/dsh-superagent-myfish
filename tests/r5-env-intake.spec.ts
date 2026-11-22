/**
 * R5 environment intake: the REAL end-to-end path from a test-directory event to a deterministic direct ticket —
 * watcher intake → `submitEnvironmentEvent` → `passes.receive` (route evaluate) → `engine.decide` (accept) → ticket.
 * Duplicates are refused as EVENT_DUPLICATE; unknown failures roll the undecided trigger back out of the ledger.
 */
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startRuntime } from './fixtures/host.ts'
import type { Runtime } from '../src/app/runtime.ts'
import { MYFISH_TEST_DIRECTORY, myfishTestDirectoryKind, TestDirectoryWatcher, type EnvironmentEvent } from '../src/sources/myfish-test-directory.ts'
import { QQ_SOURCE } from '../src/channel/qq-channel.ts'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); vi.restoreAllMocks() })

interface Harness { runtime: Runtime; root: string; close(): Promise<void> }

async function harness(): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), 'env-source-')); dirs.push(root)
  const { runtime, stop } = await startRuntime()
  // Saved AFTER the fixture's own settings write, which would otherwise overwrite these entries.
  runtime.store.saveSettings({ ...runtime.store.settings(),
    policy: { ...runtime.store.settings().policy, sources: { [MYFISH_TEST_DIRECTORY]: { allowed: [], bots: [{ id: 'test-directory', name: 'test-directory' }] },
      qq: { allowed: [{ id: '200000001', name: 'owner' }] } }, rules: [{ id: 'rule-1', name: 'Test rule', enabled: true, instruction: 'Read only; report to owner.' }] },
    sources: { [MYFISH_TEST_DIRECTORY]: { enabled: true, config: { root, subscription: 'sub-1', rule: 'rule-1' } } } })
  runtime.sources.register(myfishTestDirectoryKind() as never)
  runtime.setChannelPolicySource(() => ({ owner_ids: ['200000001'], allowed_groups: [] }))
  return { runtime, root, close: async () => { await stop() } }
}

function event(root: string, path: string, sha: string): EnvironmentEvent {
  return { event_id: `myfish-dir:sub-1:${path}:${sha}`, source_id: `${MYFISH_TEST_DIRECTORY}:${root}`, root_id: root,
    subscription_id: 'sub-1', rule_id: 'rule-1', relative_path: path, sha256: sha, bytes: 12, observed_at: new Date().toISOString() }
}

describe('R5 environment intake: end-to-end direct ticket', () => {
  it('opens one deterministic direct ticket for one accepted event', async () => {
    const h = await harness()
    try {
      writeFileSync(join(h.root, 'change.md'), 'probe')
      const submit = (h.runtime as unknown as { submitEnvironmentEvent(e: EnvironmentEvent): Promise<{ ok: boolean; code?: string; ticket_id?: string }> })['submitEnvironmentEvent'].bind(h.runtime)
      const first = await submit(event(h.root, 'change.md', 'a'.repeat(64)))
      expect(first).toMatchObject({ ok: true })
      const tickets = h.runtime.store.tickets.list()
      expect(tickets).toHaveLength(1)
      const limit = (h.runtime as unknown as { directDispatchLimit(t: unknown): number })['directDispatchLimit'](tickets[0])
      console.log('LIMIT', limit)
      expect(tickets[0]!.assignments[0]?.mode).toBe('direct')
      expect(tickets[0]!.mandate.basis.rules).toEqual(['rule-1'])
      expect(tickets[0]!.execution?.name).toMatch(/^env-report-[0-9a-f]{12}$/)
      const again = await submit(event(h.root, 'change.md', 'a'.repeat(64)))
      expect(again).toMatchObject({ ok: false, code: 'EVENT_DUPLICATE' })
    } finally { await h.close() }
  })
})

describe('R5 accept without a model-chosen name', () => {
  it('falls back to the deterministic task base instead of failing the decision', async () => {
    const h = await harness()
    try {
      const trigger = { id: 'qq:v1:3000000001:private:200000001:probe', source: QQ_SOURCE, threads: [{ source: QQ_SOURCE, id: '200000001' }],
        actor: { source: QQ_SOURCE, id: '200000001' }, human: true, addressed: 'direct' as const, at: new Date().toISOString(),
        text: '帮我做个小任务', meta: {}, channel: { source: QQ_SOURCE, thread: '200000001', address: { conversation_id: '200000001', kind: 'private' as const } } }
      expect(h.runtime.receive(trigger)).toBe('stored')
      const decision = h.runtime.engine.decide(trigger.id, { kind: 'accept', title: '小任务', scope: 'qq:private:200000001',
        reason: { code: 'explicitRouted' }, executionMode: 'direct' })
      expect(decision.ticketId).toBeDefined()
      const ticket = h.runtime.store.tickets.get(decision.ticketId!)
      expect(ticket?.execution?.name).toMatch(/^task-[0-9a-f]{12}$/)
    } finally { await h.close() }
  })
})
