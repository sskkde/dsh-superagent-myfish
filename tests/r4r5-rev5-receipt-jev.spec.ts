/**
 * rev5 定向修复 (m01567) — runtime-level fixtures for D1/D2:
 * D1: the REAL authority source (runtime.ts) must distinguish a durably dropped Outbox intent from one still in
 *     flight, so the OV replay gate can deny and dequeue the stale head item instead of blocking the whole queue.
 * D2: every real observeJev outcome appends one bounded record to `jev-audit.json` under the state dir — the file
 *     (not the in-process trail) is the evidence face, readable after a restart.
 * 全部 ISOLATED/MOCK：无真实 QQ/OV/Jev/模型外呼。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startRuntime } from './fixtures/host.ts'
import type { JevTransport } from '../src/router/jev-port.ts'
import type { MyFishMemoryAuthority } from '../src/router/myfish-memory-authority.ts'
import type { Runtime } from '../src/app/runtime.ts'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

const messageOf = (id: string) => ({ id, channel: { source: 'qq', thread: '10001', address: { kind: 'private' as const, conversation_id: '10001' } }, text: 'n', kind: 'notice' as const })

describe('rev5 D1: the real authority source distinguishes dropped from pending receipts', () => {
  it('a bound assistant final whose intent was durably dropped answers SENT_DROPPED through the real source', async () => {
    const { runtime, directory } = await startRuntime()
    dirs.push(directory)
    const authority = (runtime as unknown as { memoryAuthority: MyFishMemoryAuthority }).memoryAuthority!
    // One intent dropped by the Outbox (the rev4 real-run state), one durably sent, one still in flight.
    runtime.store.receipts.add(messageOf('intent-dropped'))
    runtime.store.receipts.settle(messageOf('intent-dropped'), 'channelGone')
    runtime.store.receipts.add(messageOf('intent-sent'))
    runtime.store.receipts.settle(messageOf('intent-sent'), 'sent')
    runtime.store.receipts.add(messageOf('intent-inflight'))
    runtime.store.set('myfish:capture:sent:msg-dropped', { schema_version: 1, intent_id: 'intent-dropped', at: '2026-11-22T00:00:00.000Z' })
    runtime.store.set('myfish:capture:sent:msg-sent', { schema_version: 1, intent_id: 'intent-sent', at: '2026-11-22T00:00:00.000Z' })
    runtime.store.set('myfish:capture:sent:msg-inflight', { schema_version: 1, intent_id: 'intent-inflight', at: '2026-11-22T00:00:00.000Z' })
    const eventOf = (id: string) => ({ type: 'assistant/message', data: { message: { id, role: 'assistant' } } })
    expect(authority.receiptStatus('intent-dropped')).toBe('dropped')
    expect(authority.receiptStatus('intent-sent')).toBe('sent')
    expect(authority.receiptStatus('intent-inflight')).toBe('pending')
    expect(authority.receiptStatus('intent-none')).toBe('missing')
    expect(authority.canonicalSent(eventOf('msg-dropped'))).toEqual({ ok: false, code: 'SENT_DROPPED' })
    expect(authority.canonicalSent(eventOf('msg-sent'))).toEqual({ ok: true, intent_id: 'intent-sent' })
    expect(authority.canonicalSent(eventOf('msg-inflight'))).toEqual({ ok: false, code: 'RECEIPT_NOT_SENT' })
  })
})

describe('rev5 D2: observeJev persists a bounded audit file under the state dir', () => {
  const echoTransport = (): JevTransport => ({
    send: async request => ({
      schema_version: 1, request_id: request.request_id, question_revision: request.question_revision,
      input_sha256: request.input_sha256, received_at: new Date().toISOString(),
      signal: { kind: 'route', intent: 'chat' },
    }),
  })
  const auditPathOf = (runtime: Runtime): string => join((runtime as unknown as { machine: { stateDir: string } }).machine.stateDir, 'jev-audit.json')

  it('records ok and transport-error outcomes, never the input text, and survives a restart read', async () => {
    const { runtime, directory } = await startRuntime()
    dirs.push(directory)
    const path = auditPathOf(runtime)
    runtime.setJevTransport(echoTransport())
    const secret = 'PLAINTEXT-INPUT-绝不能入审计原文'
    runtime.observeJev({ text: secret, scope: 'qq:private:10001' })
    for (let i = 0; i < 200 && !existsSync(path); i++) await new Promise(resolve => setTimeout(resolve, 10))
    expect(existsSync(path)).toBe(true)
    // A throwing transport records the fallback outcome without touching the Router path.
    runtime.setJevTransport({ send: async () => { throw new Error('boom') } })
    runtime.observeJev({ text: secret, scope: 'qq:private:10001' })
    await new Promise(resolve => setTimeout(resolve, 50))
    const raw = readFileSync(path, 'utf8')
    const parsed = JSON.parse(raw) as { schema_version: number; entries: Array<{ outcome: string; shadow: boolean; input_sha256: string; kind: string; attempts: number }> }
    expect(parsed.schema_version).toBe(1)
    expect(parsed.entries.map(entry => entry.outcome)).toEqual(['ok', 'JEV_TRANSPORT_ERROR'])
    expect(parsed.entries.every(entry => entry.shadow === true && entry.kind === 'route')).toBe(true)
    expect(parsed.entries.every(entry => entry.attempts === 1 && entry.input_sha256.length === 64)).toBe(true)
    // The audit face carries hashes/enums only: the plaintext never appears in the file.
    expect(raw.includes(secret)).toBe(false)
    // Restart read: a fresh instance over the same state dir loads the persisted entries.
    const reopened = new (await import('../src/router/jev-persisted-audit.ts')).JevPersistedAudit(directory)
    expect(reopened.entries().map(entry => entry.outcome)).toEqual(['ok', 'JEV_TRANSPORT_ERROR'])
    // The status face exposes the file path and the persisted entries.
    const status = runtime.jevStatus()
    expect(status.audit_path).toBe(path)
    expect(status.persisted_audit.map(entry => entry.outcome)).toEqual(['ok', 'JEV_TRANSPORT_ERROR'])
  })

  it('stays bounded at 100 entries and records nothing while the port is off', async () => {
    const { runtime, directory } = await startRuntime()
    dirs.push(directory)
    const path = auditPathOf(runtime)
    // Off: no transport installed — observeJev performs zero requests and writes nothing.
    runtime.observeJev({ text: 'anything', scope: 'qq:private:10001' })
    expect(existsSync(path)).toBe(false)
    runtime.setJevTransport(echoTransport())
    for (let i = 0; i < 130; i++) runtime.observeJev({ text: `bounded-${i}`, scope: 'qq:private:10001' })
    await new Promise(resolve => setTimeout(resolve, 100))
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { entries: unknown[] }
    expect(parsed.entries.length).toBe(100)
    // No temp/backup residue: every write was an atomic rename.
    const { readdirSync } = await import('node:fs')
    expect(readdirSync(directory).filter(name => name.startsWith('jev-audit.json.tmp'))).toEqual([])
  })
})
