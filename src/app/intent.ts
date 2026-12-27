/**
 * Deterministic intent guard for the Brain's routing decision.
 *
 * The Brain model still decides ordinary cases, but two chat/task confusions are safety-relevant and must not depend on a
 * sampled answer:
 *  - a pure chat reply request ("reply one confirmation") must never open a task/artifact;
 *  - a group execution request must default to the owner's private conversation, never a group-visible task reply.
 *
 * The guard is intentionally conservative: it only overrides a decision when the message contains an explicit reply/chat
 * phrase with no task verb+object, or an explicit task verb+object in a group with a verified private target.
 */
export type IntentDecisionKind = 'accept' | 'ignore'

export interface BrainIntentInput {
  readonly kind: IntentDecisionKind
  readonly text: string
  readonly group: boolean
  readonly hasPrivateChannel: boolean
}

export interface BrainIntentResult {
  readonly kind: IntentDecisionKind
  readonly reason?: string
  /** A group task with no verified owner-private target: record the refusal but do not let Dialogue answer in the group. */
  readonly suppressDialogue?: boolean
}

const CHAT_PHRASE = /(只回复|回复一句|一句确认|请确认|确认一下|收到|你好|谢谢|在吗)/u
const TASK_VERB = /(生成|创建|实现|修改|修复|更新|编写|制作|整理|总结|说明|描述|部署|安装|运行|执行|提交|推送|上传|导出|转换)/u
const TASK_OBJECT = /(文档|报告|说明|代码|文件|脚本|任务|测试|页面|接口|数据|配置|PR|issue)/iu

function hasTaskIntent(text: string): boolean {
  return TASK_VERB.test(text) && TASK_OBJECT.test(text)
}

/** A chat-only request: an explicit reply/chat phrase with no task verb+object. */
export function isChatOnlyRequest(text: string): boolean {
  const value = text.trim()
  if (value === '') return true
  return CHAT_PHRASE.test(value) && !hasTaskIntent(value)
}

/** An explicit group execution request that should be routed to the owner's private task channel. */
export function isGroupTaskRequest(text: string): boolean {
  return hasTaskIntent(text) && !isChatOnlyRequest(text)
}

/**
 * Apply the two deterministic overrides to the model's decision. Ordinary messages keep the model's decision.
 * `accept` of a chat-only request becomes `ignore` (the Router hands it to Dialogue); `ignore` of a group task becomes
 * `accept` when a verified owner-private channel exists, else a suppressed refusal (no group explanation).
 */
export function adjustBrainDecision(input: BrainIntentInput): BrainIntentResult {
  if (input.kind === 'accept' && isChatOnlyRequest(input.text)) {
    return { kind: 'ignore', reason: 'Ordinary chat; hand to Dialogue' }
  }
  if (input.kind === 'ignore' && input.group && isGroupTaskRequest(input.text)) {
    return input.hasPrivateChannel
      ? { kind: 'accept', reason: 'Group task defaults to the owner private conversation' }
      : { kind: 'ignore', reason: 'Group task has no verified owner-private channel', suppressDialogue: true }
  }
  return { kind: input.kind }
}

/**
 * #48 D7: a short task result that should be delivered as text, not as a file (owner decision: short tasks reply in text).
 * Results of at most 1000 characters are relayed by Brain → Dialogue as natural text instead of a sealed file approval.
 */
export const SHORT_TASK_TEXT_MAX = 1000
export function isShortTaskResult(body: string): boolean {
  const value = body.trim()
  return value.length > 0 && value.length <= SHORT_TASK_TEXT_MAX
}

/** The report fields `resolveReportDeliveryText` reads: the result `document.body` (preferred) and `summary` (fallback). */
export interface ReportDeliveryInput {
  readonly summary?: string | null
  readonly document?: { readonly kind?: string; readonly body?: string | null } | null
}

/**
 * #48 D7: resolve the user-visible text of a worker report. The submitted `document.body` is preferred; when it is
 * missing or blank (or the report is `status_only`), the `summary` is the fallback. Returns the trimmed text, or an
 * empty string when the report carries neither.
 */
export function resolveReportDeliveryText(report: ReportDeliveryInput | null | undefined): string {
  if (report === null || report === undefined) return ''
  const body = typeof report.document?.body === 'string' ? report.document.body.trim() : ''
  if (body !== '') return body
  return typeof report.summary === 'string' ? report.summary.trim() : ''
}

/** #47 D6: the fixed, de-identified failure categories shown to the owner; never the raw error text. */
export const WORKER_FAILURE_CATEGORIES = ['模型鉴权未配置', '模型请求超时', '上游限流或服务不可用', '执行异常'] as const
export type WorkerFailureCategory = (typeof WORKER_FAILURE_CATEGORIES)[number]

/**
 * #47 D6: classify a raw worker failure summary into one fixed, de-identified category. The raw summary may contain
 * stack traces, API keys, environment values, endpoint URLs or absolute paths; none of them is ever echoed back.
 */
export function classifyWorkerFailure(summary: unknown): WorkerFailureCategory {
  const text = typeof summary === 'string' ? summary : summary === null || summary === undefined ? '' : String(summary)
  const value = text.toLowerCase()
  // Model authentication / missing credentials (401/403, invalid or absent API key, auth errors).
  if (/\b401\b|\b403\b|unauthori[sz]ed|forbidden|authentication|invalid[_ -]?api[_ -]?key|api[_ -]?key|no auth|missing (auth|key|token|credential)|credential|auth(entication)? (failed|error|required)/i.test(value)) {
    return '模型鉴权未配置'
  }
  // Timeouts and aborted requests.
  if (/\btimeout\b|timed? ?out|etimedout|deadline exceeded|abort(ed|error)?\b|time limit/i.test(value)) {
    return '模型请求超时'
  }
  // Upstream rate limits, unavailable services and network failures.
  if (/\b429\b|\b502\b|\b503\b|\b504\b|rate[_ -]?limit|too many requests|service unavailable|unavailable|overloaded|econnreset|econnrefused|enotfound|network|fetch failed|upstream|bad gateway|gateway timeout|http 5\d\d/i.test(value)) {
    return '上游限流或服务不可用'
  }
  return '执行异常'
}

/**
 * A private task result with no sealed artifacts is delivered as text, not as
 * a file notice. Environment/directory tickets normally take the deterministic
 * metadata branch in `onArtifactPublished`; this rule stays their fallback when
 * an event field is malformed, and is unchanged for ordinary private tickets.
 */
export function shouldDeliverReportAsText(input: {
  channelKind: string | undefined
  reportBody: string
  artifactCount: number
}): boolean {
  return input.channelKind === 'private'
    && input.artifactCount === 0
    && isShortTaskResult(input.reportBody)
}

/**
 * Round-2 B6: a test-directory event is not from a person, so its owner-private acknowledgement and final report are
 * deterministic metadata texts rather than model paraphrases (the B6 real run degraded the acknowledgement to the
 * generic fallback and answered in English). Both texts are fixed here so the same Ticket/Assignment/Outbox facts and
 * the run budget gate keep working unchanged; ordinary human tasks never reach these helpers.
 */
export const ENVIRONMENT_QUEUE_TEXT = '任务已排队，等待处理。'

/** Longest filename the deterministic report renders; a longer source name is capped, never echoed whole. */
export const ENVIRONMENT_REPORT_FILENAME_MAX = 200

/**
 * A single-line, spoof-resistant rendering of a source-supplied file name: control characters (C0/C1) and line breaks
 * become spaces, Unicode bidi/zero-width formatting is removed so a name cannot visually reorder the report, the
 * full-width separators the report's own template uses are neutralized, and the length is bounded.
 */
export function safeReportFilename(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu, ' ')
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\u061c\ufeff]/gu, '')
    .replace(/[，。：]/gu, '_')
    .replace(/\s+/gu, ' ')
    .trim()
  if (cleaned === '') return undefined
  return cleaned.length > ENVIRONMENT_REPORT_FILENAME_MAX ? cleaned.slice(0, ENVIRONMENT_REPORT_FILENAME_MAX) : cleaned
}

/**
 * The frozen round-2 B6 card's exact metadata-only line, built from the trusted trigger facts:
 * `检测到测试目录文件变更：{文件名}，{字节数} 字节，SHA-256 {摘要}，观测时间 {时间}。`
 * The observation time is normalized to canonical UTC ISO-8601 so two renderings of one event always agree.
 * A missing or malformed field returns undefined so the caller fails closed instead of guessing.
 */
export function environmentReportText(input: {
  relative_path?: unknown
  bytes?: unknown
  sha256?: unknown
  observed_at?: unknown
}): string | undefined {
  const filename = safeReportFilename(input.relative_path)
  const bytes = input.bytes
  const sha = typeof input.sha256 === 'string' ? input.sha256.trim().toLowerCase() : ''
  const observedMs = typeof input.observed_at === 'string' ? Date.parse(input.observed_at.trim()) : NaN
  if (filename === undefined || typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0
    || !/^[0-9a-f]{64}$/u.test(sha) || !Number.isFinite(observedMs)) return undefined
  return `检测到测试目录文件变更：${filename}，${bytes} 字节，SHA-256 ${sha}，观测时间 ${new Date(observedMs).toISOString()}。`
}
