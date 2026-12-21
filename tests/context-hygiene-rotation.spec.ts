import { afterEach, describe, expect, it } from 'vitest'
import { KV } from '../src/kv.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

type RuntimeInternals = {
  injectedContext: (agentSessionId: string, key: string, value: string) => string
  recordRoleHistory: (logicalSessionId: string, entry: { id: string; at: string; kind: 'user' | 'reply'; text: string }) => void
  roleHandoffSeed: (logicalSessionId: string, role: 'brain' | 'dialogue') => string
  rotateColdRole: (logicalSessionId: string, role: 'brain' | 'dialogue') => boolean
}

const internals = (host: Host): RuntimeInternals => host.runtime as unknown as RuntimeInternals
const DIALOGUE = 'dialogue:private:hygiene-owner'
const BRAIN = 'brain:private:hygiene-owner'

let host: Host | undefined
afterEach(async () => {
  await host?.stop()
  host = undefined
})

describe('Dialogue/Brain context hygiene and cold rotation', () => {
  it('injects a context block once per fingerprint and only again after a change', async () => {
    host = await startRuntime()
    const api = internals(host)
    expect(api.injectedContext('agent-1', 'registered_projects', '["demo"]')).toBe('\nregistered_projects: ["demo"]')
    expect(api.injectedContext('agent-1', 'registered_projects', '["demo"]')).toBe('')
    expect(api.injectedContext('agent-1', 'registered_projects', '["demo","other"]')).toBe('\nregistered_projects: ["demo","other"]')
    expect(api.injectedContext('agent-2', 'registered_projects', '["demo"]')).toBe('\nregistered_projects: ["demo"]')
  })

  it('keeps a bounded recent-turn seed for cross-generation handoff', async () => {
    host = await startRuntime()
    const api = internals(host)
    api.recordRoleHistory(DIALOGUE, { id: 'm1', at: '2026-12-22T00:00:00.000Z', kind: 'user', text: '你好' })
    api.recordRoleHistory(DIALOGUE, { id: 'm2', at: '2026-12-22T00:01:00.000Z', kind: 'reply', text: '你好，有什么可以帮你？' })
    api.recordRoleHistory(DIALOGUE, { id: 'm1', at: '2026-12-22T00:00:00.000Z', kind: 'user', text: '你好' })
    const seed = api.roleHandoffSeed(DIALOGUE, 'dialogue')
    expect(seed).toContain('Recent conversation handoff seed')
    expect(seed).toContain('你好')
    expect(seed.match(/"kind":"user"/g)?.length).toBe(1)
    expect(seed.match(/"kind":"reply"/g)?.length).toBe(1)
  })

  it('rotates after the cold-idle threshold and not while the role is fresh', async () => {
    host = await startRuntime()
    const api = internals(host)
    host.runtime.store.set(KV.router.roleActivity(DIALOGUE), { lastActivityAt: new Date().toISOString() })
    expect(api.rotateColdRole(DIALOGUE, 'dialogue')).toBe(false)

    host.runtime.store.set(KV.router.roleActivity(DIALOGUE), { lastActivityAt: new Date(Date.now() - 9 * 60 * 60_000).toISOString() })
    const before = host.runtime.store.get(KV.router.sessionGeneration(DIALOGUE)) ?? 1
    expect(api.rotateColdRole(DIALOGUE, 'dialogue')).toBe(true)
    expect(host.runtime.store.get(KV.router.sessionGeneration(DIALOGUE))).toBe(before + 1)

    host.runtime.store.set(KV.router.roleActivity(BRAIN), { lastActivityAt: new Date(Date.now() - 2 * 60 * 60_000).toISOString() })
    const brainBefore = host.runtime.store.get(KV.router.sessionGeneration(BRAIN)) ?? 1
    expect(api.rotateColdRole(BRAIN, 'brain')).toBe(true)
    expect(host.runtime.store.get(KV.router.sessionGeneration(BRAIN))).toBe(brainBefore + 1)
  })
})
