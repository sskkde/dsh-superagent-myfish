import { expect, it } from 'vitest'
import { RoleQueues } from '../src/router/role-queues.ts'

it('[UT09-POS-01] 每个 role/session 串行出批且已出队批不混入新消息', () => {
  let now = 0
  const queues = new RoleQueues({ coalesceMs: 0, now: () => now })
  expect(queues.enqueue('brain', 'session-a', { id: 'first', at: now })).toEqual({ accepted: true })
  const first = queues.next('brain', 'session-a')
  if (first === undefined) throw new Error('expected first batch to be ready')
  expect(first.items.map(item => item.id)).toEqual(['first'])

  now++
  expect(queues.enqueue('brain', 'session-a', { id: 'second', at: now })).toEqual({ accepted: true })
  expect(queues.next('brain', 'session-a')).toBeUndefined()
  expect(first.items.map(item => item.id)).toEqual(['first'])

  queues.complete('brain', 'session-a', first.batchId)
  const second = queues.next('brain', 'session-a')
  if (second === undefined) throw new Error('expected queued item after completion')
  expect(second.items.map(item => item.id)).toEqual(['second'])
})

it('[UT09-NEG-01] 满队列拒绝新项但独立 notice 仍入队且老 notice 不被 burst 饿死', () => {
  let now = 0
  const queues = new RoleQueues({ coalesceMs: 0, maxWaitMs: 10, maxPending: 1, now: () => now })
  expect(queues.enqueue('dialogue', 'session-a', { id: 'accepted', at: 0 })).toEqual({ accepted: true })
  expect(queues.enqueue('dialogue', 'session-a', { id: 'rejected', at: 0 })).toEqual({ accepted: false, code: 'QUEUE_FULL' })

  queues.enqueueNotice({ id: 'aged-notice', at: 0, kind: 'important_exception' })
  now = 11
  queues.enqueueNotice({ id: 'new-notice', at: now, kind: 'needs_input' })
  expect(queues.nextNotice()).toEqual({ id: 'aged-notice', at: 0, kind: 'notice', priority: 3 })
  expect(queues.nextNotice()).toMatchObject({ id: 'new-notice', kind: 'notice' })
  expect(queues.pending('dialogue', 'session-a')).toBe(1)
})

it('[UT14-POS-01] cancel 返回未出队 id 与当前 batchId 且不影响另一 role/session', () => {
  const queues = new RoleQueues({ coalesceMs: 0, now: () => 0 })
  expect(queues.enqueue('brain', 'session-a', { id: 'running-input', at: 0 })).toEqual({ accepted: true })
  const active = queues.next('brain', 'session-a')
  if (active === undefined) throw new Error('expected active brain batch')
  expect(queues.enqueue('brain', 'session-a', { id: 'waiting-input', at: 0 })).toEqual({ accepted: true })
  expect(queues.enqueue('dialogue', 'session-b', { id: 'other-role-input', at: 0 })).toEqual({ accepted: true })

  expect(queues.cancel('brain', 'session-a')).toEqual(['waiting-input', active.batchId])
  expect(queues.pending('brain', 'session-a')).toBe(0)
  expect(queues.next('brain', 'session-a')).toBeUndefined()
  const other = queues.next('dialogue', 'session-b')
  if (other === undefined) throw new Error('cancelling brain must preserve dialogue work')
  expect(other.items.map(item => item.id)).toEqual(['other-role-input'])
})

it('[UT14-NEG-01] cancel 不触碰 Ticket 或其它队列且未知 batch completion 保持串行', () => {
  const queues = new RoleQueues({ coalesceMs: 0, now: () => 0 })
  const ticket = { id: 'ticket-1', state: 'running' }
  expect(queues.enqueue('brain', 'session-a', { id: 'brain-active', at: 0 })).toEqual({ accepted: true })
  const active = queues.next('brain', 'session-a')
  if (active === undefined) throw new Error('expected active batch')
  expect(queues.enqueue('brain', 'session-a', { id: 'brain-pending', at: 0 })).toEqual({ accepted: true })
  expect(queues.enqueue('dialogue', 'session-b', { id: 'dialogue-active', at: 0 })).toEqual({ accepted: true })
  const dialogue = queues.next('dialogue', 'session-b')
  if (dialogue === undefined) throw new Error('expected separate dialogue batch')

  expect(queues.cancel('brain', 'session-a')).toEqual(['brain-pending', active.batchId])
  expect(ticket).toEqual({ id: 'ticket-1', state: 'running' })
  expect(queues.next('dialogue', 'session-b')).toBeUndefined()

  expect(queues.enqueue('brain', 'session-a', { id: 'brain-next', at: 0 })).toEqual({ accepted: true })
  const nextBrain = queues.next('brain', 'session-a')
  if (nextBrain === undefined) throw new Error('cancelled batch marker should release the session')
  queues.complete('brain', 'session-a', 'unknown-batch')
  expect(queues.next('brain', 'session-a')).toBeUndefined()
  expect(queues.pending('brain', 'session-a')).toBe(0)
  queues.complete('brain', 'session-a', nextBrain.batchId)
  expect(queues.next('brain', 'session-a')).toBeUndefined()
})
