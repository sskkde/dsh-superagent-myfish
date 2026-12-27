import { createHash } from 'node:crypto'
import {
  JEV_DEADLINE_MS_DEFAULT,
  JEV_SAFE_INPUT_MAX_CHARS,
  type JevAudit,
  type JevOutcome,
  type JevRequest,
  type JevResponse,
  type JevSignalPort,
  type JevTransport,
} from './jev-port.ts'

/**
 * P0 typed Jev adapter (R4 详案 §9): default OFF (zero requests), one attempt per classify (no retry), a shared
 * turn deadline (initial 1500ms — a design parameter, not an SLA), late/malformed/mismatched responses discarded,
 * missing confidence preserved as undefined, and a deterministic local fallback outcome on every failure path.
 * The adapter is shadow-only by construction: it returns results + audit; it never touches routing, permissions,
 * ticket ownership, or mood.
 */
export interface JevAdapterOptions {
  /** The wire transport; `undefined` (or enabled=false) keeps the port OFF with attempts=0. */
  transport?: JevTransport
  /** Runtime switch read per call (a config write can turn the port off without a restart). */
  enabled: () => boolean
  /** Audit mode read per call; legacy adapters remain shadow-only. */
  shadow?: () => boolean
  /** Question/schema revision bound into every request; a response with another revision is association-mismatched. */
  questionRevision: string
  /** The Router's current policy epoch, read per call and bound into every request. */
  policyEpoch: () => number
  /** The shared turn deadline; a function is read per classify so a saved config takes effect on the next request. */
  deadlineMs?: number | (() => number)
  now?: () => number
}

interface JevResponseWire {
  schema_version?: unknown
  request_id?: unknown
  question_revision?: unknown
  input_sha256?: unknown
  signal?: unknown
  received_at?: unknown
}

const ROUTE_INTENTS = ['chat', 'task_candidate', 'followup_candidate', 'ignore', 'unclear'] as const
const PRIVACY_VERDICTS = ['allow_candidate', 'deny', 'unknown'] as const

export function createJevAdapter(options: JevAdapterOptions): JevSignalPort & { readonly auditTrail: () => readonly JevAudit[] } {
  const now = options.now ?? (() => Date.now())
  const trail: JevAudit[] = []
  return {
    get enabled(): boolean { return options.enabled() },
    async classify(request, signal) {
      const startedAt = now()
      const startedIso = new Date(startedAt).toISOString()
      // Read the deadline per classify: a runtime config save must change the next request without a restart.
      const deadlineMs = typeof options.deadlineMs === 'function'
        ? options.deadlineMs()
        : options.deadlineMs ?? JEV_DEADLINE_MS_DEFAULT
      const enabled = options.enabled()
      const base = {
        request_id: request.request_id,
        kind: request.kind,
        // The revision the adapter actually stamps (the caller no longer supplies it).
        question_revision: options.questionRevision,
        input_sha256: request.input_sha256,
        started_at: startedIso,
      }
      const audit = (elapsed_ms: number, outcome: JevAudit['outcome'], attempts: 1 | 0): JevAudit =>
        ({ ...base, elapsed_ms, outcome, attempts, shadow: options.shadow?.() ?? true })
      // OFF is a real mode with a real negative: zero transport calls, attempts=0, deterministic code.
      if (!enabled || options.transport === undefined) {
        trail.push(audit(0, 'JEV_OFF', 0))
        return { ok: false, code: 'JEV_OFF', audit: trail[trail.length - 1]! }
      }
      // Input gates: local length limit on Unicode characters; the wire never sees anything longer.
      if (typeof request.safe_input !== 'string' || request.safe_input.length === 0) {
        trail.push(audit(0, 'JEV_INPUT_INVALID', 0))
        return { ok: false, code: 'JEV_INPUT_INVALID', audit: trail[trail.length - 1]! }
      }
      if ([...request.safe_input].length > JEV_SAFE_INPUT_MAX_CHARS) {
        trail.push(audit(0, 'JEV_INPUT_TOO_LONG', 0))
        return { ok: false, code: 'JEV_INPUT_TOO_LONG', audit: trail[trail.length - 1]! }
      }
      const full: JevRequest = {
        schema_version: 1,
        request_id: request.request_id,
        kind: request.kind,
        question_revision: options.questionRevision,
        safe_input: request.safe_input,
        input_sha256: request.input_sha256,
        deadline_at: new Date(startedAt + deadlineMs).toISOString(),
        policy_epoch: options.policyEpoch(),
      }
      // Exactly ONE attempt. The deadline timer aborts the transport signal; the response promise races the timer.
      const controller = new AbortController()
      const onOuterAbort = () => controller.abort()
      signal.addEventListener('abort', onOuterAbort, { once: true })
      const timer = setTimeout(() => controller.abort(), deadlineMs)
      let settled = false
      try {
        const wire = await Promise.race([
          options.transport.send(full, controller.signal).catch((error: unknown) => ({ __transport_error: String(error instanceof Error ? error.message : error) })),
          new Promise((resolve) => { controller.signal.addEventListener('abort', () => resolve({ __aborted: true }), { once: true }) }),
        ])
        const elapsed = Math.max(0, now() - startedAt)
        if (signal.aborted) {
          trail.push(audit(elapsed, 'JEV_ABORTED', 1))
          return { ok: false, code: 'JEV_ABORTED', audit: trail[trail.length - 1]! }
        }
        if (controller.signal.aborted) {
          // Deadline exceeded OR outer abort: a late transport resolution must never be consumed afterwards.
          settled = true
          trail.push(audit(elapsed, 'JEV_DEADLINE_EXCEEDED', 1))
          return { ok: false, code: 'JEV_DEADLINE_EXCEEDED', audit: trail[trail.length - 1]! }
        }
        if (typeof wire === 'object' && wire !== null && '__transport_error' in wire) {
          trail.push(audit(elapsed, 'JEV_TRANSPORT_ERROR', 1))
          return { ok: false, code: 'JEV_TRANSPORT_ERROR', audit: trail[trail.length - 1]! }
        }
        const parsed = parseJevResponse(wire, full)
        if (!parsed.ok) {
          settled = true
          trail.push(audit(elapsed, parsed.code, 1))
          return { ok: false, code: parsed.code, audit: trail[trail.length - 1]! }
        }
        settled = true
        trail.push(audit(elapsed, 'ok', 1))
        return { ok: true, response: parsed.response, audit: trail[trail.length - 1]! }
      } finally {
        clearTimeout(timer)
        signal.removeEventListener('abort', onOuterAbort)
        void settled
      }
    },
    auditTrail: () => Object.freeze([...trail]),
  }
}

/** Closed-schema parse + association check: unknown fields/enums are malformed, not coerced. */
export function parseJevResponse(wire: unknown, request: JevRequest): { ok: true; response: JevResponse } | { ok: false; code: 'JEV_RESPONSE_MALFORMED' | 'JEV_RESPONSE_ASSOCIATION_MISMATCH' } {
  if (typeof wire !== 'object' || wire === null) return { ok: false, code: 'JEV_RESPONSE_MALFORMED' }
  const raw = wire as JevResponseWire
  if (raw.schema_version !== 1) return { ok: false, code: 'JEV_RESPONSE_MALFORMED' }
  if (typeof raw.request_id !== 'string' || typeof raw.question_revision !== 'string' || typeof raw.input_sha256 !== 'string'
    || typeof raw.received_at !== 'string' || Number.isNaN(new Date(raw.received_at).getTime())) {
    return { ok: false, code: 'JEV_RESPONSE_MALFORMED' }
  }
  // Association binding: a response for another request/revision/input is discarded, never applied.
  if (raw.request_id !== request.request_id || raw.question_revision !== request.question_revision || raw.input_sha256 !== request.input_sha256) {
    return { ok: false, code: 'JEV_RESPONSE_ASSOCIATION_MISMATCH' }
  }
  if (typeof raw.signal !== 'object' || raw.signal === null) return { ok: false, code: 'JEV_RESPONSE_MALFORMED' }
  const signal = raw.signal as Record<string, unknown>
  const confidence = signal.confidence === undefined || signal.confidence === null
    ? undefined
    : (typeof signal.confidence === 'number' && Number.isFinite(signal.confidence) && signal.confidence >= 0 && signal.confidence <= 1
        ? signal.confidence
        : false)
  if (confidence === false) return { ok: false, code: 'JEV_RESPONSE_MALFORMED' }
  if (signal.kind === 'route' && request.kind === 'route') {
    if (!ROUTE_INTENTS.includes(signal.intent as (typeof ROUTE_INTENTS)[number])) return { ok: false, code: 'JEV_RESPONSE_MALFORMED' }
    return { ok: true, response: { schema_version: 1, request_id: raw.request_id, question_revision: raw.question_revision,
      input_sha256: raw.input_sha256, received_at: raw.received_at, signal: { kind: 'route', intent: signal.intent as (typeof ROUTE_INTENTS)[number], ...(confidence === undefined ? {} : { confidence }) } } }
  }
  if (signal.kind === 'privacy' && request.kind === 'privacy') {
    if (!PRIVACY_VERDICTS.includes(signal.verdict as (typeof PRIVACY_VERDICTS)[number])) return { ok: false, code: 'JEV_RESPONSE_MALFORMED' }
    return { ok: true, response: { schema_version: 1, request_id: raw.request_id, question_revision: raw.question_revision,
      input_sha256: raw.input_sha256, received_at: raw.received_at, signal: { kind: 'privacy', verdict: signal.verdict as (typeof PRIVACY_VERDICTS)[number], ...(confidence === undefined ? {} : { confidence }) } } }
  }
  // The mood signal kind is a P1 contract type R4 never sends or accepts.
  return { ok: false, code: 'JEV_RESPONSE_MALFORMED' }
}

/** Builds the locally-filtered request fields: the caller supplies the filtered text; the hash binds it. */
export function jevRequestFields(requestId: string, kind: 'route' | 'privacy', safeInput: string): { request_id: string; kind: 'route' | 'privacy'; safe_input: string; input_sha256: string } {
  return {
    request_id: requestId,
    kind,
    safe_input: safeInput,
    input_sha256: createHash('sha256').update(safeInput, 'utf8').digest('hex'),
  }
}
