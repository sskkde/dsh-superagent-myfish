import { expect, it } from 'vitest'
import { AdmissionBarrier, AdmissionDenied, type AdmissionRecord, type AdmissionStore } from '../src/router/admission.ts'
import { SessionIndex, type IndexEntry } from '../src/router/session-index.ts'
import { SourceDependencies, type SourceRef } from '../src/router/source-dependencies.ts'

const indexEntry = (entry: Omit<IndexEntry, 'owner'> & { owner?: string }): IndexEntry => ({ owner: 'owner-a', ...entry })
const sourceRef = (id: string, generation: number): SourceRef => ({
  id,
  revision: `r${generation}`,
  generation,
  audience: 'group',
  purpose: 'reply-context',
})

function memoryAdmissionStore(): AdmissionStore {
  const records = new Map<string, AdmissionRecord>()
  return {
    get: scope => records.get(scope),
    set: record => { records.set(record.scope, record) },
  }
}

it('[UT15-POS-01] 群索引只返回本群条目并按上限返回版本化切片', () => {
  const index = new SessionIndex()
  index.add(indexEntry({ id: 'g1', audience: 'group', groupId: 'group-a', topic: '本群主题', at: 't1', revision: 'rev-1', generation: 7, text: 'abcdefghij' }))
  index.add(indexEntry({ id: 'p1', owner: 'owner-a', audience: 'private', groupId: null, topic: '私聊主题', at: 't2', revision: 'rev-2', generation: 2, text: 'private text' }))
  index.add(indexEntry({ id: 'g2', audience: 'group', groupId: 'group-b', topic: '别群主题', at: 't3', revision: 'rev-3', generation: 3, text: 'other group' }))
  index.add(indexEntry({ id: 'task1', audience: 'task', groupId: 'group-a', topic: '任务主题', at: 't4', revision: 'rev-4', generation: 4, text: 'task text' }))

  const viewer = { kind: 'group' as const, owner: 'owner-a', groupId: 'group-a' }
  const listed = index.list(viewer)
  expect(listed.map(item => item.id)).toEqual(['g1'])
  expect(listed).toHaveLength(1)

  const sliced = index.slice('g1', viewer, { maxChars: 4, purpose: 'current-reply' })
  expect(sliced).toEqual({ id: 'g1', text: 'abcd', revision: 'rev-1', generation: 7, purpose: 'current-reply' })
  expect(sliced?.text).toHaveLength(4)
})

it('[UT15-NEG-01] 私聊切片对群 viewer 隐藏且 owner 只能额外看到指定群', () => {
  const index = new SessionIndex()
  index.add(indexEntry({ id: 'private-1', audience: 'private', groupId: null, topic: '私聊', at: 't1', revision: 'r1', generation: 1, text: 'private body' }))
  index.add(indexEntry({ id: 'group-a', audience: 'group', groupId: 'group-a', topic: '本群', at: 't2', revision: 'r2', generation: 2, text: 'group a body' }))
  index.add(indexEntry({ id: 'group-b', audience: 'group', groupId: 'group-b', topic: '别群', at: 't3', revision: 'r3', generation: 3, text: 'group b body' }))

  expect(index.slice('private-1', { kind: 'group', owner: 'owner-b', groupId: 'group-a' })).toBeUndefined()
  const owner = { kind: 'private' as const, owner: 'owner-a', groupId: 'group-a', allowOwnerSlice: true }
  expect(index.slice('group-a', owner)).toMatchObject({ id: 'group-a', text: 'group a body', revision: 'r2', generation: 2 })
  expect(index.slice('group-b', owner)).toBeUndefined()
  const ownerIds = index.list(owner).map(item => item.id)
  expect(ownerIds).toEqual(['private-1', 'group-a'])
  expect(ownerIds).toHaveLength(2)
  // R2 §8.4: another private principal never sees owner-a's private entries, not even by id.
  const otherOwner = { kind: 'private' as const, owner: 'owner-b', groupId: 'group-a', allowOwnerSlice: false }
  expect(index.list(otherOwner)).toEqual([])
  expect(index.slice('private-1', otherOwner)).toBeUndefined()
  expect(index.size(otherOwner)).toBe(0)
})

it('[UT16-POS-01] source generation 失效后标记 consumer 并通过更高代绑定恢复', () => {
  const dependencies = new SourceDependencies()
  dependencies.bind('consumer-a', sourceRef('source-a', 4))
  expect(dependencies.isCurrent('consumer-a', 'source-a', 4)).toBe(true)

  expect(dependencies.invalidate('source-a', 5)).toEqual(['consumer-a'])
  expect(dependencies.isCurrent('consumer-a', 'source-a', 4)).toBe(false)
  expect(dependencies.staleConsumers()).toEqual(['consumer-a'])

  dependencies.bind('consumer-a', sourceRef('source-a', 6))
  expect(dependencies.isCurrent('consumer-a', 'source-a', 6)).toBe(true)
  expect(dependencies.staleConsumers()).toEqual([])
})

it('[UT16-NEG-01] revoke 阻断旧引用直到更高 generation 且不影响无关 consumer', () => {
  const dependencies = new SourceDependencies()
  dependencies.bind('consumer-a', sourceRef('source-a', 8))
  dependencies.bind('consumer-b', sourceRef('source-b', 2))

  expect(dependencies.revoke('source-a')).toEqual(['consumer-a'])
  expect(dependencies.isCurrent('consumer-a', 'source-a', 8)).toBe(false)
  expect(dependencies.staleConsumers()).toEqual(['consumer-a'])
  expect(dependencies.isCurrent('consumer-b', 'source-b', 2)).toBe(true)
  expect(dependencies.refs('consumer-b')).toHaveLength(1)

  dependencies.bind('consumer-a', sourceRef('source-a', 9))
  expect(dependencies.isCurrent('consumer-a', 'source-a', 9)).toBe(true)
  expect(dependencies.staleConsumers()).toEqual([])
})

it('[UT17-POS-01] denial survives barrier reconstruction and only allow opens a newer epoch', () => {
  const store = memoryAdmissionStore()
  let tick = 0
  const now = () => `time-${++tick}`
  const original = new AdmissionBarrier(store, now)
  const staleReference = original.state('group:42')
  const denied = original.deny('group:42', 'source revoked')
  const rebuilt = new AdmissionBarrier(store, now)

  expect(staleReference.denied).toBe(false)
  expect(rebuilt.epoch('group:42')).toBe(denied.epoch)
  let caught: unknown
  try { rebuilt.assert('group:42') } catch (error) { caught = error }
  expect(caught).toBeInstanceOf(AdmissionDenied)
  if (!(caught instanceof AdmissionDenied)) throw new Error('expected AdmissionDenied with persisted record')
  expect(caught.record).toMatchObject({ scope: 'group:42', denied: true, reason: 'source revoked', epoch: denied.epoch })

  const allowed = rebuilt.allow('group:42')
  expect(allowed.epoch).toBeGreaterThan(denied.epoch)
  expect(rebuilt.require('group:42', () => 'executed')).toBe('executed')
})

it('[UT17-NEG-01] deny 时 require 在副作用前失败并保留 reason 与 epoch', () => {
  const store = memoryAdmissionStore()
  const barrier = new AdmissionBarrier(store, () => 'fixed-time')
  const record = barrier.deny('private:owner', 'approval withdrawn')
  let effects = 0
  let caught: unknown
  try { barrier.require('private:owner', () => { effects++; return 'must not run' }) } catch (error) { caught = error }

  expect(effects).toBe(0)
  expect(record).toMatchObject({ denied: true, reason: 'approval withdrawn', epoch: 1 })
  expect(caught).toBeInstanceOf(AdmissionDenied)
  if (!(caught instanceof AdmissionDenied)) throw new Error('expected denied operation to expose its record')
  expect(caught.record).toMatchObject({ reason: 'approval withdrawn', epoch: 1 })
})
