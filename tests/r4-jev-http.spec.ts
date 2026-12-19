import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import { createJevAdapter, jevRequestFields } from '../src/router/jev-adapter.ts'
import {
  createConfiguredJevNeoHorseTransport,
  createJevNeoHorseTransport,
  NEOHORSE_JEV_MODEL,
} from '../src/router/jev-neohorse.ts'
import type { JevDeploymentConfig } from '../src/deployment.ts'

type RequestRecord = { method?: string; url?: string; body: unknown }
type MockReply = { status?: number; body?: unknown; raw?: string; delayMs?: number }
type Handle = (body: unknown) => MockReply

async function withDecisionServer(handle: Handle, run: (endpoint: string, requests: RequestRecord[]) => Promise<void>): Promise<void> {
  const requests: RequestRecord[] = []
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      let body: unknown
      try { body = JSON.parse(text) as unknown } catch { body = text }
      requests.push({ method: request.method, url: request.url, body })
      const reply = handle(body)
      const send = () => {
        if (response.destroyed) return
        response.statusCode = reply.status ?? 200
        response.setHeader('content-type', 'application/json')
        response.end(reply.raw ?? JSON.stringify(reply.body ?? {}))
      }
      if (reply.delayMs !== undefined) setTimeout(send, reply.delayMs)
      else send()
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address() as AddressInfo
  try {
    await run(`http://127.0.0.1:${address.port}/v1/decision`, requests)
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
}

function bodyRequest(body: unknown): Record<string, unknown> {
  return body as Record<string, unknown>
}

function adapterFor(endpoint: string, deadlineMs = 1500, fetchImpl?: typeof fetch) {
  const transport = createJevNeoHorseTransport({
    endpoint,
    model: NEOHORSE_JEV_MODEL,
    apiKey: 'jev-local-test-key-not-a-credential',
    ...(fetchImpl === undefined ? {} : { fetchImpl }),
  })
  return createJevAdapter({ transport, enabled: () => true, questionRevision: 'jev-q-v1', policyEpoch: () => 9, deadlineMs })
}

describe('R4 TokenRhythm NeoHorse HTTP transport (local node:http mock only)', () => {
  it('maps a route Choice and sends model/state/questions to /v1/decision exactly once', async () => {
    await withDecisionServer(() => ({ body: {
      model: NEOHORSE_JEV_MODEL,
      answers: { route_intent: { type: 'choice', choice: 'task_candidate', confidence: 0.91 } },
      input_tokens: 17,
    } }), async (endpoint, requests) => {
      const result = await adapterFor(endpoint).classify(jevRequestFields('req-route', 'route', 'locally filtered route text'), new AbortController().signal)
      expect(result.ok).toBe(true)
      if (result.ok) expect(result.response.signal).toEqual({ kind: 'route', intent: 'task_candidate', confidence: 0.91 })
      expect(requests).toHaveLength(1)
      expect(requests[0]).toMatchObject({ method: 'POST', url: '/v1/decision' })
      expect(bodyRequest(requests[0]!.body)).toMatchObject({
        model: NEOHORSE_JEV_MODEL,
        state: 'locally filtered route text',
        questions: { route_intent: { type: 'choice', instructions: expect.any(String), criteria: expect.objectContaining({
          chat: expect.any(String), task_candidate: expect.any(String), followup_candidate: expect.any(String), ignore: expect.any(String), unclear: expect.any(String),
        }) } },
      })
    })
  })

  it('maps a privacy Choice to the JevResponse privacy contract exactly once', async () => {
    await withDecisionServer(() => ({ body: {
      model: NEOHORSE_JEV_MODEL,
      answers: { privacy_verdict: { type: 'choice', choice: 'deny', confidence: 0.8 } },
      input_tokens: 11,
    } }), async (endpoint, requests) => {
      const result = await adapterFor(endpoint).classify(jevRequestFields('req-privacy', 'privacy', 'locally filtered privacy text'), new AbortController().signal)
      expect(result.ok).toBe(true)
      if (result.ok) expect(result.response.signal).toEqual({ kind: 'privacy', verdict: 'deny', confidence: 0.8 })
      expect(requests).toHaveLength(1)
      expect(bodyRequest(requests[0]!.body)).toMatchObject({
        model: NEOHORSE_JEV_MODEL,
        state: 'locally filtered privacy text',
        questions: { privacy_verdict: { type: 'choice', criteria: expect.objectContaining({
          allow_candidate: expect.any(String), deny: expect.any(String), unknown: expect.any(String),
        }) } },
      })
    })
  })

  it('omits an out-of-range provider confidence rather than inventing or forwarding it', async () => {
    await withDecisionServer(() => ({ body: { answers: { route_intent: { type: 'choice', choice: 'chat', confidence: 1.01 } } } }), async (endpoint) => {
      const result = await adapterFor(endpoint).classify(jevRequestFields('req-confidence', 'route', 'safe text'), new AbortController().signal)
      expect(result.ok).toBe(true)
      if (result.ok) expect(result.response.signal).toEqual({ kind: 'route', intent: 'chat' })
    })
  })

  it('maps non-2xx responses to JEV_TRANSPORT_ERROR without retrying', async () => {
    await withDecisionServer(() => ({ status: 503, body: { error: 'unavailable' } }), async (endpoint, requests) => {
      const result = await adapterFor(endpoint).classify(jevRequestFields('req-http-error', 'route', 'safe text'), new AbortController().signal)
      expect(result).toMatchObject({ ok: false, code: 'JEV_TRANSPORT_ERROR' })
      expect(requests).toHaveLength(1)
    })
  })

  it('leaves missing or invalid choices and malformed JSON for the closed adapter to reject', async () => {
    for (const reply of [
      { body: { answers: { route_intent: { type: 'choice' } } } },
      { body: { answers: { route_intent: { type: 'choice', choice: 'not-a-route-intent' } } } },
      { raw: '{not-json' },
    ]) {
      await withDecisionServer(() => reply, async (endpoint, requests) => {
        const result = await adapterFor(endpoint).classify(jevRequestFields('req-malformed', 'route', 'safe text'), new AbortController().signal)
        expect(result).toMatchObject({ ok: false, code: 'JEV_RESPONSE_MALFORMED' })
        expect(requests).toHaveLength(1)
      })
    }
  })

  it('propagates the adapter AbortSignal to fetch and reports a slow response as JEV_DEADLINE_EXCEEDED', async () => {
    let observedSignal: AbortSignal | null | undefined
    const fetchImpl: typeof fetch = (input, init) => {
      observedSignal = init?.signal
      return globalThis.fetch(input, init)
    }
    await withDecisionServer(() => ({ delayMs: 120, body: { answers: { route_intent: { type: 'choice', choice: 'chat' } } } }), async (endpoint, requests) => {
      const result = await adapterFor(endpoint, 20, fetchImpl).classify(jevRequestFields('req-slow', 'route', 'safe text'), new AbortController().signal)
      expect(result).toMatchObject({ ok: false, code: 'JEV_DEADLINE_EXCEEDED' })
      expect(observedSignal).toBeInstanceOf(AbortSignal)
      expect(observedSignal?.aborted).toBe(true)
      expect(requests).toHaveLength(1)
    })
  })

  it('accepts /v1/systemone (Moark) responses without confidence and rejects chat completions endpoints', async () => {
    await withDecisionServer(() => ({ body: {
      model: NEOHORSE_JEV_MODEL,
      answers: {
        route_intent: {
          type: 'choice',
          choice: 'chat',
          probabilities: { chat: 0.82, task_candidate: 0.01, followup_candidate: 0.01, ignore: 0.03, unclear: 0.13 },
        },
      },
      usage: { expanded_input_tokens: 138, input_tokens: 138, output_tokens: 0 },
    } }), async (endpoint, requests) => {
      const systemOneEndpoint = endpoint.replace('/v1/decision', '/v1/systemone')
      const result = await adapterFor(systemOneEndpoint).classify(jevRequestFields('req-systemone', 'route', 'safe chat text'), new AbortController().signal)
      expect(result.ok).toBe(true)
      if (result.ok) expect(result.response.signal).toEqual({ kind: 'route', intent: 'chat' })
      expect(requests).toHaveLength(1)
      expect(requests[0]).toMatchObject({ method: 'POST', url: '/v1/systemone' })
    })
    expect(() => createJevNeoHorseTransport({
      endpoint: 'https://ai.gitee.com/v1/chat/completions',
      model: NEOHORSE_JEV_MODEL,
      apiKey: 'jev-local-test-key-not-a-credential',
    })).toThrow(/\/v1\/decision or \/v1\/systemone/)
  })

  it('keeps the runtime installer OFF when endpoint or API-key environment value is missing', async () => {
    const cases: Array<{ config: JevDeploymentConfig; env: NodeJS.ProcessEnv }> = [
      { config: { enabled: true, model: NEOHORSE_JEV_MODEL, apiKeyEnv: 'TOKENRHYTHM_TEST_KEY' }, env: { TOKENRHYTHM_TEST_KEY: 'test-only' } },
      { config: { enabled: true, endpoint: 'http://127.0.0.1:9/v1/decision', model: NEOHORSE_JEV_MODEL, apiKeyEnv: 'TOKENRHYTHM_TEST_KEY' }, env: {} },
      { config: { endpoint: 'http://127.0.0.1:9/v1/decision', model: NEOHORSE_JEV_MODEL, apiKeyEnv: 'TOKENRHYTHM_TEST_KEY' }, env: { TOKENRHYTHM_TEST_KEY: 'test-only' } },
    ]
    for (const { config, env } of cases) {
      const transport = createConfiguredJevNeoHorseTransport(config, env)
      const adapter = createJevAdapter({ transport, enabled: () => transport !== undefined, questionRevision: 'jev-q-v1', policyEpoch: () => 9 })
      const result = await adapter.classify(jevRequestFields('req-off', 'route', 'safe text'), new AbortController().signal)
      expect(result).toMatchObject({ ok: false, code: 'JEV_OFF' })
      if (!result.ok) expect(result.audit.attempts).toBe(0)
    }
  })
})
