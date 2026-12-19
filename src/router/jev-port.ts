/**
 * JevSignalPort (接口契约 §11): the Router's ONLY outbound Jev seam. P0 supports the bounded `route|privacy` kinds;
 * the mood kind stays a P1 contract type that R4 never sends. Jev never authorizes, never executes, never decides
 * Ticket ownership — its result is a bounded typed candidate at most.
 */
export type JevKind = 'route' | 'privacy'

export interface JevRequest {
  readonly schema_version: 1
  readonly request_id: string
  readonly kind: JevKind
  readonly question_revision: string
  /** Locally filtered, de-identified input; ≤1024 Unicode characters; no credentials, private memory, QQ ids or task history. */
  readonly safe_input: string
  readonly input_sha256: string
  /** Design deadline (default 1500ms), not an SLA; the whole turn shares one budget. */
  readonly deadline_at: string
  readonly policy_epoch: number
}

export type JevSignal =
  | { readonly kind: 'route'; readonly intent: 'chat' | 'task_candidate' | 'followup_candidate' | 'ignore' | 'unclear'; readonly confidence?: number }
  | { readonly kind: 'privacy'; readonly verdict: 'allow_candidate' | 'deny' | 'unknown'; readonly confidence?: number }

export interface JevResponse {
  readonly schema_version: 1
  readonly request_id: string
  readonly question_revision: string
  readonly input_sha256: string
  readonly signal: JevSignal
  readonly received_at: string
}

export type JevOutcome =
  | { readonly ok: true; readonly response: JevResponse; readonly audit: JevAudit }
  | { readonly ok: false; readonly code: JevErrorCode; readonly audit: JevAudit }

export type JevErrorCode =
  | 'JEV_OFF'
  | 'JEV_INPUT_INVALID'
  | 'JEV_INPUT_TOO_LONG'
  | 'JEV_DEADLINE_EXCEEDED'
  | 'JEV_ABORTED'
  | 'JEV_TRANSPORT_ERROR'
  | 'JEV_RESPONSE_MALFORMED'
  | 'JEV_RESPONSE_ASSOCIATION_MISMATCH'

/** Audit record: run/request ids, hashes and outcome enums only — never the safe_input text or the provider's raw body. */
export interface JevAudit {
  readonly request_id: string
  readonly kind: JevKind
  readonly question_revision: string
  readonly input_sha256: string
  readonly started_at: string
  readonly elapsed_ms: number
  readonly outcome: 'ok' | JevErrorCode
  readonly attempts: 1 | 0
  readonly shadow: boolean
}

/** The single outbound seam: one attempt per classify, no retry, deadline enforced by the caller. */
export interface JevTransport {
  send(request: JevRequest, signal: AbortSignal): Promise<unknown>
}

export interface JevSignalPort {
  /** Off by default: an off port returns JEV_OFF with attempts=0 and performs exactly zero transport calls. */
  /**
   * One bounded classify. The caller supplies the request id, kind, locally filtered input and its hash; the adapter
   * alone stamps `question_revision`, `policy_epoch` and the deadline from its own trusted options.
   */
  classify(request: Omit<JevRequest, 'schema_version' | 'deadline_at' | 'question_revision' | 'policy_epoch'> & { deadline_at?: string }, signal: AbortSignal): Promise<JevOutcome>
  readonly enabled: boolean
}

export const JEV_SAFE_INPUT_MAX_CHARS = 1024
export const JEV_DEADLINE_MS_DEFAULT = 1500
