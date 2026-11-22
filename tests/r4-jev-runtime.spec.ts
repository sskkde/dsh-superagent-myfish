/**
 * R4 §9: Jev runtime reachability and local filtering. The adapter itself is covered by `r4-jev-adapter.spec.ts`;
 * these fixtures cover the runtime-side contract: the local filter removes ids/links/paths before any request, one
 * shadow call is made when (and only when) a transport is installed, and the Router-independent audit counter stays
 * truthful on a transport failure.
 */
import { describe, expect, it } from 'vitest'
import { createJevAdapter, jevRequestFields } from '../src/router/jev-adapter.ts'
import { jevSafeInput } from '../src/app/runtime.ts'
import type { JevRequest } from '../src/router/jev-port.ts'

describe('R4 Jev runtime: local de-identification', () => {
  it('removes links, absolute paths and long digit runs before the wire sees the text', () => {
    const safe = jevSafeInput('看 https://example.com/a?b=1 和 /home/owner/secret/notes.md 以及 ID 100012345 好吗')
    expect(safe).not.toContain('https://')
    expect(safe).not.toContain('/home/')
    expect(safe).not.toContain('100012345')
    expect(safe).toContain('好吗')
  })

  it('caps the filtered input at the contract limit and never returns control characters', () => {
    const safe = jevSafeInput('鱼'.repeat(2000) + '\u0000\u0007')
    expect([...safe]).toHaveLength(1024)
    expect(/[\u0000-\u001f\u007f]/u.test(safe)).toBe(false)
  })
})

describe('R4 Jev runtime: one shadow call, no routing effect', () => {
  it('stays OFF with zero transport calls until a transport is installed, then makes exactly one attempt', async () => {
    const calls: JevRequest[] = []
    const options: import('../src/router/jev-adapter.ts').JevAdapterOptions = {
      transport: undefined,
      enabled: () => options.transport !== undefined,
      questionRevision: 'jev-q-v1',
      policyEpoch: () => 2,
    }
    const adapter = createJevAdapter(options)
    const fields = jevRequestFields('jev-fixed-1', 'route', '今晚聊什么')
    const off = await adapter.classify(fields, new AbortController().signal)
    expect(off.ok).toBe(false)
    if (!off.ok) expect(off.code).toBe('JEV_OFF')
    expect(calls).toHaveLength(0)

    options.transport = {
      async send(request) {
        calls.push(request)
        return { schema_version: 1, request_id: request.request_id, question_revision: request.question_revision,
          input_sha256: request.input_sha256, received_at: '2026-11-19T00:00:00.000Z', signal: { kind: 'route', intent: 'chat' } }
      },
    }
    // `enabled` is read per call, so installing the transport turns the same adapter on without a restart.
    const on = await adapter.classify(fields, new AbortController().signal)
    expect(on.ok).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ kind: 'route', policy_epoch: 2, question_revision: 'jev-q-v1', safe_input: '今晚聊什么' })
    expect(adapter.auditTrail().map(item => item.outcome)).toEqual(['JEV_OFF', 'ok'])
    expect(adapter.auditTrail().every(item => item.shadow === true)).toBe(true)
  })

  it('counts a transport failure as a counted attempt and never retries', async () => {
    let attempts = 0
    const adapter = createJevAdapter({
      transport: { async send() { attempts++; throw new Error('endpoint down') } },
      enabled: () => true,
      questionRevision: 'jev-q-v1',
      policyEpoch: () => 0,
    })
    const result = await adapter.classify(jevRequestFields('jev-fixed-2', 'privacy', '这段合适吗'), new AbortController().signal)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('JEV_TRANSPORT_ERROR')
      expect(result.audit.attempts).toBe(1)
    }
    expect(attempts).toBe(1)
  })
})
