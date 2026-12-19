/** TokenRhythm NeoHorse Jev HTTP transport. It only adapts the bounded route/privacy Choice contract. */
import type { JevRequest, JevTransport } from './jev-port.ts'
import type { JevDeploymentConfig } from '../deployment.ts'

export const NEOHORSE_JEV_MODEL = 'NeoHorse-Jev-4B'
const ROUTE_QUESTION_ID = 'route_intent'
const PRIVACY_QUESTION_ID = 'privacy_verdict'

const ROUTE_CHOICES = {
  chat: 'Ordinary conversation; no task request or existing-task follow-up is indicated.',
  task_candidate: 'A possible request for new work; this is only a classification candidate, not authorization.',
  followup_candidate: 'A possible follow-up to existing work; the Router must still bind it to its own task ledger.',
  ignore: 'No meaningful response or action appears necessary.',
  unclear: 'The intent is ambiguous or insufficiently clear; use the local deterministic fallback.',
} as const

const PRIVACY_CHOICES = {
  allow_candidate: 'No group-disclosure concern is apparent in this already locally filtered input; this is not a safety guarantee.',
  deny: 'The content appears unsuitable for disclosure to a group audience.',
  unknown: 'The disclosure risk cannot be determined; keep the local fail-closed behavior.',
} as const

export interface JevNeoHorseTransportOptions {
  endpoint: string
  model: string
  apiKey: string
  fetchImpl?: typeof fetch
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const ALLOWED_JEV_PATHS = new Set(['/v1/decision', '/v1/systemone'])

function decisionEndpoint(value: string): string {
  let url: URL
  try { url = new URL(value) } catch { throw new Error('Invalid Jev decision endpoint') }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('Invalid Jev decision endpoint')
  if (url.username || url.password || url.search || url.hash) throw new Error('Invalid Jev decision endpoint')
  if (url.pathname === '' || url.pathname === '/') url.pathname = '/v1/decision'
  if (!ALLOWED_JEV_PATHS.has(url.pathname)) throw new Error('Jev endpoint must target /v1/decision or /v1/systemone')
  return url.toString()
}

/**
 * Create the one-request NeoHorse transport. `endpoint` may be the service root (defaulting to `/v1/decision`)
 * or an exact `/v1/decision` or `/v1/systemone` URL; the model is pinned to the verified NeoHorse Jev model
 * and never uses `/v1/chat/completions`.
 */
export function createJevNeoHorseTransport(options: JevNeoHorseTransportOptions): JevTransport {
  if (typeof options.endpoint !== 'string' || !options.endpoint.trim()
    || typeof options.model !== 'string' || !options.model.trim()
    || typeof options.apiKey !== 'string' || !options.apiKey.trim()) {
    throw new Error('Jev endpoint, model and API key are required')
  }
  if (options.model !== NEOHORSE_JEV_MODEL) throw new Error('Unsupported NeoHorse Jev model')
  const endpoint = decisionEndpoint(options.endpoint)
  const endpointPath = new URL(endpoint).pathname
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') throw new Error('Fetch is unavailable for NeoHorse Jev transport')

  return {
    async send(request: JevRequest, signal: AbortSignal): Promise<unknown> {
      const questionId = request.kind === 'route' ? ROUTE_QUESTION_ID : PRIVACY_QUESTION_ID
      const question = request.kind === 'route'
        ? { type: 'choice', instructions: 'Classify the intent of this locally filtered input. Return exactly one listed choice; do not infer identity, grant authority, or execute actions.', criteria: ROUTE_CHOICES }
        : { type: 'choice', instructions: 'Classify whether this already locally filtered content is suitable for a group audience. Return exactly one listed choice; do not treat this as authorization or a guarantee.', criteria: PRIVACY_CHOICES }
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${options.apiKey}` },
        body: JSON.stringify({ model: NEOHORSE_JEV_MODEL, state: request.safe_input, questions: { [questionId]: question } }),
        signal,
      })
      if (!response.ok) throw new Error(`Jev ${endpointPath} returned HTTP ${response.status}`)

      const text = await response.text()
      let body: unknown
      try { body = JSON.parse(text) as unknown } catch { return text }
      if (!isRecord(body) || !isRecord(body.answers)) return body
      const answer = body.answers[questionId]
      if (!isRecord(answer) || answer.type !== 'choice' || typeof answer.choice !== 'string') return body

      const receivedAt = new Date().toISOString()
      if (request.kind === 'route') {
        if (!Object.hasOwn(ROUTE_CHOICES, answer.choice)) return body
        const confidence = answer.confidence
        return {
          schema_version: 1,
          request_id: request.request_id,
          question_revision: request.question_revision,
          input_sha256: request.input_sha256,
          received_at: receivedAt,
          signal: {
            kind: 'route', intent: answer.choice,
            ...(typeof confidence === 'number' && Number.isFinite(confidence) && confidence >= 0 && confidence <= 1 ? { confidence } : {}),
          },
        }
      }
      if (!Object.hasOwn(PRIVACY_CHOICES, answer.choice)) return body
      const confidence = answer.confidence
      return {
        schema_version: 1,
        request_id: request.request_id,
        question_revision: request.question_revision,
        input_sha256: request.input_sha256,
        received_at: receivedAt,
        signal: {
          kind: 'privacy', verdict: answer.choice,
          ...(typeof confidence === 'number' && Number.isFinite(confidence) && confidence >= 0 && confidence <= 1 ? { confidence } : {}),
        },
      }
    },
  }
}

/** Fail-closed startup installer: missing/disabled volatile configuration or env key leaves the Jev port OFF. */
export function createConfiguredJevNeoHorseTransport(
  config: JevDeploymentConfig,
  env: NodeJS.ProcessEnv = process.env,
): JevTransport | undefined {
  if (config.enabled !== true || !config.endpoint?.trim() || !config.model?.trim() || !config.apiKeyEnv?.trim()) return undefined
  const apiKey = env[config.apiKeyEnv]
  if (!apiKey?.trim()) return undefined
  return createJevNeoHorseTransport({ endpoint: config.endpoint, model: config.model, apiKey })
}
