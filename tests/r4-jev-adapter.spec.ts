/**
 * R4D-06: P0 typed Jev adapter fixtures (R4 详案 §9, 接口契约 §11).
 *
 * 覆盖：off 零请求负例、safe_input 限长、deadline 超时、late response 丢弃、缺 confidence 保留 undefined、
 * 非法 schema/枚举拒绝、关联绑定（request id/revision/input hash）、AbortSignal、0 重试、审计脱敏。
 * 全部 ISOLATED/MOCK：无真实 Jev 外呼。
 */
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { createJevAdapter, jevRequestFields, parseJevResponse } from '../src/router/jev-adapter.ts'
import { JEV_SAFE_INPUT_MAX_CHARS, type JevRequest, type JevTransport } from '../src/router/jev-port.ts'

const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')
const fields = (kind: 'route' | 'privacy', text: string) => jevRequestFields(`req-${kind}-${sha(text).slice(0, 8)}`, kind, text)

/** A transport that records every call and replays canned wire bodies. */
function recordingTransport(response: unknown | ((request: JevRequest) => unknown), delayMs = 0) {
  const calls: { request: JevRequest; signal: AbortSignal }[] = []
  const transport: JevTransport = {
    async send(request, signal) {
      calls.push({ request, signal })
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs))
      return typeof response === 'function' ? (response as (request: JevRequest) => unknown)(request) : response
    },
  }
  return { transport, calls }
}

const routeResponse = (request: JevRequest, extra: Record<string, unknown> = {}): unknown => ({
  schema_version: 1, request_id: request.request_id, question_revision: request.question_revision,
  input_sha256: request.input_sha256, received_at: new Date().toISOString(),
  signal: { kind: 'route', intent: 'chat' }, ...extra,
})

const controller = () => new AbortController().signal

describe('R4 Jev adapter: off mode and input gates', () => {
  it('makes zero transport calls while off (attempts=0) and never treats off as success', async () => {
    const { transport, calls } = recordingTransport(routeResponse(fields('route', 'x') as never))
    const adapter = createJevAdapter({ transport, enabled: () => false, questionRevision: 'q1', policyEpoch: () => 1 })
    expect(adapter.enabled).toBe(false)
    const result = await adapter.classify({ ...fields('route', '在吗'), deadline_at: undefined } as never, controller())
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('JEV_OFF')
      expect(result.audit.attempts).toBe(0)
      expect(result.audit.shadow).toBe(true)
    }
    expect(calls).toHaveLength(0)
    expect(adapter.auditTrail()).toHaveLength(1)
  })

  it('refuses a safe_input over 1024 Unicode characters before any wire exposure', async () => {
    const { transport, calls } = recordingTransport(routeResponse(fields('route', 'x') as never))
    const adapter = createJevAdapter({ transport, enabled: () => true, questionRevision: 'q1', policyEpoch: () => 1 })
    const long = '鱼'.repeat(JEV_SAFE_INPUT_MAX_CHARS + 1)
    const result = await adapter.classify({ ...fields('route', long) } as never, controller())
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('JEV_INPUT_TOO_LONG')
    expect(calls).toHaveLength(0)
  })

  it('refuses an empty safe_input', async () => {
    const { transport, calls } = recordingTransport(routeResponse(fields('route', 'x') as never))
    const adapter = createJevAdapter({ transport, enabled: () => true, questionRevision: 'q1', policyEpoch: () => 1 })
    const result = await adapter.classify({ ...fields('route', '') } as never, controller())
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('JEV_INPUT_INVALID')
    expect(calls).toHaveLength(0)
  })
})

describe('R4 Jev adapter: typed schema and association binding', () => {
  it('accepts a well-formed route response and preserves a missing confidence as undefined', async () => {
    const request = fields('route', '今晚聊什么') as never as ReturnType<typeof jevRequestFields>
    const { transport, calls } = recordingTransport((wire: JevRequest) => routeResponse(wire))
    const adapter = createJevAdapter({ transport, enabled: () => true, questionRevision: 'q1', policyEpoch: () => 7 })
    const result = await adapter.classify(request as never, controller())
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.response.signal).toEqual({ kind: 'route', intent: 'chat' })
      expect((result.response.signal as { confidence?: number }).confidence).toBeUndefined()
      expect(result.audit.attempts).toBe(1)
      expect(result.audit.outcome).toBe('ok')
      expect(result.audit.shadow).toBe(true)
      // Audit carries hashes and enums only — never the safe_input text or a raw provider body.
      expect(JSON.stringify(result.audit)).not.toContain('今晚聊什么')
    }
    expect(calls).toHaveLength(1)
    // Exactly ONE attempt: no retry on any path.
    expect(adapter.auditTrail().length).toBe(1)
  })

  it('maps a typed privacy verdict and bounds confidence to [0,1]', async () => {
    const request = fields('privacy', '包含地址吗') as never as ReturnType<typeof jevRequestFields>
    const { transport } = recordingTransport((wire: JevRequest) => ({
      schema_version: 1, request_id: wire.request_id, question_revision: wire.question_revision,
      input_sha256: wire.input_sha256, received_at: new Date().toISOString(),
      signal: { kind: 'privacy', verdict: 'deny', confidence: 0.8 },
    }))
    const adapter = createJevAdapter({ transport, enabled: () => true, questionRevision: 'q1', policyEpoch: () => 1 })
    const result = await adapter.classify(request as never, controller())
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.response.signal).toEqual({ kind: 'privacy', verdict: 'deny', confidence: 0.8 })
  })

  it('rejects out-of-range confidence, unknown enum values and the P1 mood kind', async () => {
    const request = fields('route', '合法输入') as never as ReturnType<typeof jevRequestFields>
    for (const signal of [
      { kind: 'route', intent: 'chat', confidence: 1.5 },
      { kind: 'route', intent: 'executive_decision' },
      { kind: 'mood', signal: { impact: 'v_up', strength: 1 } },
    ]) {
      const { transport } = recordingTransport((wire: JevRequest) => ({
        schema_version: 1, request_id: wire.request_id, question_revision: wire.question_revision,
        input_sha256: wire.input_sha256, received_at: new Date().toISOString(), signal,
      }))
      const adapter = createJevAdapter({ transport, enabled: () => true, questionRevision: 'q1', policyEpoch: () => 1 })
      const result = await adapter.classify(request as never, controller())
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.code).toBe('JEV_RESPONSE_MALFORMED')
    }
  })

  it('binds request id, question revision and input hash; a mismatch is discarded', async () => {
    const request = fields('route', '关联绑定输入') as never as ReturnType<typeof jevRequestFields>
    for (const mutate of [
      (wire: Record<string, unknown>) => ({ ...wire, request_id: 'another-request' }),
      (wire: Record<string, unknown>) => ({ ...wire, question_revision: 'q2' }),
      (wire: Record<string, unknown>) => ({ ...wire, input_sha256: sha('其他输入') }),
    ]) {
      const { transport } = recordingTransport((wire: JevRequest) => mutate(routeResponse(wire) as Record<string, unknown>))
      const adapter = createJevAdapter({ transport, enabled: () => true, questionRevision: 'q1', policyEpoch: () => 1 })
      const result = await adapter.classify(request as never, controller())
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.code).toBe('JEV_RESPONSE_ASSOCIATION_MISMATCH')
    }
  })
})

describe('R4 Jev adapter: deadline, abort, late response, transport error', () => {
  it('returns the deterministic fallback on deadline and never consumes a late response', async () => {
    let resolveLate!: (value: unknown) => void
    const late = new Promise<unknown>((resolve) => { resolveLate = resolve })
    const transport: JevTransport = { async send() { return await late } }
    const adapter = createJevAdapter({ transport, enabled: () => true, questionRevision: 'q1', policyEpoch: () => 1, deadlineMs: 25 })
    const request = fields('route', '超时输入') as never as ReturnType<typeof jevRequestFields>
    const result = await adapter.classify(request as never, controller())
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('JEV_DEADLINE_EXCEEDED')
    // The late response arrives afterwards; the audit trail is closed and unchanged (one record, deadline outcome).
    resolveLate(routeResponse(JSON.parse(JSON.stringify(result)) && (request as never)))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(adapter.auditTrail()).toHaveLength(1)
    expect(adapter.auditTrail()[0]!.outcome).toBe('JEV_DEADLINE_EXCEEDED')
  })

  it('reads a function deadline on every classify so a saved config change applies to the next request', async () => {
    let deadlineMs = 25
    const fixedNow = 1_700_000_000_000
    const { transport, calls } = recordingTransport((wire: JevRequest) => routeResponse(wire))
    const adapter = createJevAdapter({ transport, enabled: () => true, questionRevision: 'q1', policyEpoch: () => 1,
      deadlineMs: () => deadlineMs, now: () => fixedNow })
    const request = fields('route', '热更新超时') as never as ReturnType<typeof jevRequestFields>
    expect((await adapter.classify(request as never, controller())).ok).toBe(true)
    deadlineMs = 4_000
    expect((await adapter.classify(request as never, controller())).ok).toBe(true)
    expect(calls.map(call => call.request.deadline_at)).toEqual([
      new Date(fixedNow + 25).toISOString(),
      new Date(fixedNow + 4_000).toISOString(),
    ])
  })

  it('discards the response when the caller aborts the turn', async () => {
    const ac = new AbortController()
    const { transport } = recordingTransport(routeResponse({} as never))
    const adapter = createJevAdapter({ transport, enabled: () => true, questionRevision: 'q1', policyEpoch: () => 1 })
    const request = fields('route', '取消输入') as never as ReturnType<typeof jevRequestFields>
    const pending = adapter.classify(request as never, ac.signal)
    ac.abort()
    const result = await pending
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('JEV_ABORTED')
  })

  it('maps a transport rejection to JEV_TRANSPORT_ERROR without retrying', async () => {
    const transport: JevTransport = { async send() { throw new Error('connection refused') } }
    const adapter = createJevAdapter({ transport, enabled: () => true, questionRevision: 'q1', policyEpoch: () => 1 })
    const request = fields('route', '网络故障输入') as never as ReturnType<typeof jevRequestFields>
    const result = await adapter.classify(request as never, controller())
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('JEV_TRANSPORT_ERROR')
      expect(result.audit.attempts).toBe(1)
    }
    expect(adapter.auditTrail()).toHaveLength(1)
  })

  it('turning the port off mid-run stops the next request immediately', async () => {
    const { transport, calls } = recordingTransport((wire: JevRequest) => routeResponse(wire))
    let on = true
    const adapter = createJevAdapter({ transport, enabled: () => on, questionRevision: 'q1', policyEpoch: () => 1 })
    const request = fields('route', '开关输入') as never as ReturnType<typeof jevRequestFields>
    expect((await adapter.classify(request as never, controller())).ok).toBe(true)
    on = false
    const second = await adapter.classify(request as never, controller())
    expect(second.ok).toBe(false)
    if (!second.ok) expect(second.code).toBe('JEV_OFF')
    expect(calls).toHaveLength(1)
  })
})

describe('R4 Jev response parser (direct)', () => {
  const request = { ...fields('route', '解析输入'), question_revision: 'q1' } as unknown as JevRequest
  const privacyRequest = { ...fields('privacy', '隐私解析输入'), question_revision: 'q1' } as unknown as JevRequest
  it('refuses non-object and wrong-schema bodies', () => {
    expect(parseJevResponse(null, request).ok).toBe(false)
    expect(parseJevResponse('text', request).ok).toBe(false)
    expect(parseJevResponse({ schema_version: 2 }, request).ok).toBe(false)
  })
  it('accepts the well-formed privacy unknown verdict (danger stays closed)', () => {
    const parsed = parseJevResponse({
      schema_version: 1, request_id: privacyRequest.request_id, question_revision: privacyRequest.question_revision,
      input_sha256: privacyRequest.input_sha256, received_at: new Date().toISOString(),
      signal: { kind: 'privacy', verdict: 'unknown' },
    }, privacyRequest)
    expect(parsed.ok).toBe(true)
    if (parsed.ok) expect(parsed.response.signal).toEqual({ kind: 'privacy', verdict: 'unknown' })
  })
})
