/**
 * T04 / Issue #28: the pure policy layer for the first-run QQ onboarding state machine and the daily
 * two-step profile-edit confirmation engine.
 *
 * This module is deliberately side-effect free: it never writes KV, never touches the network and never
 * calls the clock. Every entry point receives the trusted caller context and the caller-supplied `at`
 * timestamp, then returns the next record / decision for the Runtime (T06) to persist and deliver. The only
 * writable values are the six whitelisted `BaseProfileFields` keys — no function here can name, let alone
 * mutate, a safety anchor or any other core setting.
 */
import type { BaseProfileFields, BaseProfileFieldKey } from 'dsh-my-fish'
import { KV, type Key } from '../kv.ts'

/**
 * The canonical whitelist and budgets from T01 (`dsh-my-fish/src/profile/model.ts`). They are mirrored here —
 * not imported as values — so this policy module has no runtime dependency and can be unit-tested in isolation.
 */
const PROFILE_FIELD_KEYS = Object.freeze([
  'aiName',
  'ownerAddress',
  'aiPersona',
  'ownerBackground',
  'ownerPreferences',
  'notes',
] as const)

const PROFILE_FIELD_KEY_SET = new Set<string>(PROFILE_FIELD_KEYS)

const PROFILE_FIELD_LIMITS: Readonly<Record<BaseProfileFieldKey, number>> = Object.freeze({
  aiName: 32,
  ownerAddress: 32,
  aiPersona: 240,
  ownerBackground: 320,
  ownerPreferences: 320,
  notes: 400,
})

function isProfileFieldKey(value: string): value is BaseProfileFieldKey {
  return PROFILE_FIELD_KEY_SET.has(value)
}

const REMOVED_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/gu
const SPACED_CONTROL_RE = /[\t\n\r\u2028\u2029]/gu
const WHITESPACE_RE = /\s+/gu

function truncateProfileText(value: string, maxCodePoints: number): string {
  const points = [...value]
  if (points.length <= maxCodePoints) return value
  return points.slice(0, Math.max(0, Math.floor(maxCodePoints))).join('')
}

/** T01-compatible sanitizer: strip control characters, collapse whitespace, then clip to the field budget. */
function sanitizeProfileText(value: string, maxCodePoints: number = Number.POSITIVE_INFINITY): string {
  const cleaned = value
    .replace(REMOVED_CONTROL_RE, '')
    .replace(SPACED_CONTROL_RE, ' ')
    .replace(WHITESPACE_RE, ' ')
    .trim()
  return truncateProfileText(cleaned, maxCodePoints)
}

/* --------------------------------------------------------------------------------------------------------
 * Records shared with `src/kv.ts`
 * ------------------------------------------------------------------------------------------------------ */

export const ONBOARDING_STAGES = Object.freeze(['collecting', 'awaiting_confirm', 'paused_for_task'] as const)

export type OnboardingStage = (typeof ONBOARDING_STAGES)[number]

/** The owner-private QQ onboarding draft stored under `KV.onboarding.session(ownerId)`. */
export interface OnboardingSessionRecord {
  /** Owner replies consumed so far (0..3). The opening question itself is turn 0. */
  readonly turn: number
  readonly stage: OnboardingStage
  readonly draft: BaseProfileFields
  readonly updatedAt: string
}

/** A proposed daily profile edit stored under `KV.onboarding.pendingEdit(ownerId)` while it awaits confirmation. */
export interface PendingProfileEditRecord {
  readonly proposalId: string
  readonly patch: BaseProfileFields
  readonly before: BaseProfileFields
  readonly summary: string
  readonly createdAt: string
  readonly expiresAt: string
}

/** Hard cap on the number of owner replies the onboarding conversation will consume. */
export const ONBOARDING_MAX_TURNS = 3

/** Daily oral edits expire after five minutes unless the owner explicitly confirms them. */
export const PENDING_EDIT_TTL_MS = 5 * 60 * 1000
export const PENDING_EDIT_TTL_MINUTES = PENDING_EDIT_TTL_MS / 60_000

/** The only two fields that must be collected before the onboarding recital confirmation. */
export type CoreProfileFieldKey = 'aiName' | 'ownerAddress'

/** Human labels used in recitals, proposal summaries and replies. */
export const PROFILE_FIELD_LABELS: Readonly<Record<BaseProfileFieldKey, string>> = Object.freeze({
  aiName: 'AI 名字',
  ownerAddress: '对你的称呼',
  aiPersona: 'AI 角色与风格',
  ownerBackground: '你的背景',
  ownerPreferences: '沟通偏好',
  notes: '备注',
})

/* --------------------------------------------------------------------------------------------------------
 * Trusted caller context
 * ------------------------------------------------------------------------------------------------------ */

/** The caller facts T06 derives from the verified channel; `audience` stays a plain string so an
 * untyped/legacy caller cannot smuggle an unsupported value past the runtime gate through a cast. */
export interface OwnerActorContext {
  readonly ownerId: string
  readonly actorId: string
  readonly audience: string
}

/** Strict fail-closed gate: only the verified owner in an owner-private conversation may drive onboarding. */
export function isOwnerPrivateActor(input: unknown): input is OwnerActorContext {
  if (typeof input !== 'object' || input === null) return false
  const candidate = input as { readonly ownerId?: unknown; readonly actorId?: unknown; readonly audience?: unknown }
  return typeof candidate.ownerId === 'string' && candidate.ownerId.trim() !== ''
    && typeof candidate.actorId === 'string' && candidate.actorId === candidate.ownerId
    && candidate.audience === 'owner_private'
}

export type OnboardingRefusalCode = 'ONBOARDING_NOT_OWNER_PRIVATE'
export type ProfileEditRefusalCode = 'PROFILE_EDIT_NOT_OWNER_PRIVATE'

/* --------------------------------------------------------------------------------------------------------
 * Small pure helpers
 * ------------------------------------------------------------------------------------------------------ */

type MutableProfileFields = { -readonly [K in keyof BaseProfileFields]?: string }

function codePointLength(value: string): number {
  return [...value].length
}

function timeOf(value: string): number | undefined {
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : undefined
}

function formatProfileValue(value: string | undefined): string {
  return value === undefined || value === '' ? '（未设置）' : value
}

/** Copies only known profile keys, sanitizes them and drops empty values. */
export function copyProfileFields(input: BaseProfileFields | undefined): BaseProfileFields {
  const fields: MutableProfileFields = {}
  if (input === undefined) return Object.freeze(fields) as BaseProfileFields
  for (const key of PROFILE_FIELD_KEYS) {
    const value = input[key]
    if (typeof value !== 'string') continue
    const cleaned = sanitizeProfileText(value, PROFILE_FIELD_LIMITS[key])
    if (cleaned !== '') fields[key] = cleaned
  }
  return Object.freeze(fields) as BaseProfileFields
}

/** Merges a whitelisted patch over a base profile; absent/empty patch values never erase existing values. */
export function mergeProfileFields(base: BaseProfileFields | undefined, patch: BaseProfileFields | undefined): BaseProfileFields {
  const merged: MutableProfileFields = {}
  for (const key of PROFILE_FIELD_KEYS) {
    const value = patch?.[key] ?? base?.[key]
    if (typeof value !== 'string') continue
    const cleaned = sanitizeProfileText(value, PROFILE_FIELD_LIMITS[key])
    if (cleaned !== '') merged[key] = cleaned
  }
  return Object.freeze(merged) as BaseProfileFields
}

/** The core fields still missing from a draft, in the order the onboarding flow asks for them. */
export function missingCoreFields(fields: BaseProfileFields | undefined): readonly CoreProfileFieldKey[] {
  const missing: CoreProfileFieldKey[] = []
  if ((fields?.aiName ?? '').trim() === '') missing.push('aiName')
  if ((fields?.ownerAddress ?? '').trim() === '') missing.push('ownerAddress')
  return missing
}

export function hasCoreFields(fields: BaseProfileFields | undefined): boolean {
  return missingCoreFields(fields).length === 0
}

/* --------------------------------------------------------------------------------------------------------
 * Reply classification
 * ------------------------------------------------------------------------------------------------------ */

const REPLY_TRIM_RE = /[\s。．.!！?？,，、;；:：~～…"'“”‘’（）()【】\[\]]+/gu

function normalizeReply(text: string): string {
  return text.normalize('NFKC').replace(REPLY_TRIM_RE, '').toLowerCase()
}

const AFFIRMATIVE_REPLIES = new Set([
  '好', '好的', '好呀', '好啊', '好吧', '行', '行吧', '可以', '没问题', '确认', '确定', '是的', '是', '对', '对的',
  '嗯', '嗯嗯', '没错', '就这样', '就这样吧', 'ok', 'okay', 'yes', 'y',
])

/** Natural-language confirmation ("好/确认/行/是的/没问题…"), never a broad substring match. */
export function isAffirmativeReply(text: string): boolean {
  const value = normalizeReply(text)
  if (value === '') return false
  if (AFFIRMATIVE_REPLIES.has(value)) return true
  return /^(?:好|行|可以|没问题|确认|确定|是的|对|嗯|没错)(?:呀|啊|吧|的|了|呢|哈|哦|一下|一次)*(?:谢谢|多谢)?$/u.test(value)
}

const NEGATIVE_REPLIES = new Set([
  '算了', '取消', '不用', '不用了', '不要', '不了', '不必', '不必了', '停止', '否', '不确认', '先不要', '还是算了',
  'no', 'nope', 'cancel',
])

/** Natural-language cancellation ("算了/取消/不用/不必…"). */
export function isNegativeReply(text: string): boolean {
  const value = normalizeReply(text)
  if (value === '') return false
  if (NEGATIVE_REPLIES.has(value)) return true
  return /^(?:算了|取消|不用|不要|不了|不必|停止|不确认)(?:了|吧|啦|哈|哦)*(?:谢谢)?$/u.test(value)
}

const SKIP_PATTERNS: readonly RegExp[] = [
  /跳过/u,
  /以后(?:再|在)说/u,
  /(?:先|暂时)(?:不用|不填|不弄|不设置|不聊)/u,
  /不用了/u,
  /不(?:想|要)(?:填|设置|继续)/u,
  /^(?:算了|不了|取消|不用)(?:吧|啦|哦)?$/u,
]

/** Explicit "skip / later" that ends the first-run onboarding immediately. */
export function isSkipReply(text: string): boolean {
  const value = text.trim()
  return SKIP_PATTERNS.some(pattern => pattern.test(value))
}

/**
 * An explicit formal work instruction that must take precedence over onboarding ("帮我修复…", "部署一下…").
 * Profile answers such as "帮我记住，我喜欢简洁" are deliberately not treated as work.
 */
const WORK_INSTRUCTION_PATTERNS: readonly RegExp[] = [
  /^(?:请|麻烦)?\s*(?:帮我|替我|给我)(?:把|将)?\s*(?:写|做|生成|查|找|搜|修复|排查|检查|分析|整理|总结|翻译|改|创建|删除|安装|更新|部署|运行|执行|提交|推送|发|看|处理|优化|重构|测试)/u,
  /^(?:请|麻烦)?\s*(?:帮我|替我|给我)\s*(?:把|将).{1,60}?(?:发|改|修|删|创建|生成|整理|提交|推送|查|看|处理)(?:一下|下|给我|吧|$)/u,
  /^(?:请|麻烦)?\s*(?:把|将).{1,60}?(?:发|改|修|删|创建|生成|整理|提交|推送|查|看|处理)(?:一下|下|给我|吧|$)/u,
  /(?:修复|排查|检查|分析|处理)(?:一下|下)?(?:这个|一下)?(?:问题|bug|故障|报错|错误|代码|需求|任务)(?:$|[，,。；;！？\s])/iu,
  /^(?:执行|运行|部署|发布|回滚|提交|推送)(?:一下|下)?(?:\s|$)/iu,
  /^(?:please\s+)?(?:fix|run|deploy|check|analyze|generate|write|create|delete|install|update|search|find|send|commit|push)\b/iu,
]

export function isWorkInstruction(text: string): boolean {
  const trimmed = text.trim()
  if (trimmed === '') return false
  return WORK_INSTRUCTION_PATTERNS.some(pattern => pattern.test(trimmed))
}

/* --------------------------------------------------------------------------------------------------------
 * Profile-field extraction (the whitelist is the only vocabulary)
 * ------------------------------------------------------------------------------------------------------ */

function cleanCapturedValue(raw: string, maxCodePoints: number, stripParticles = false): string {
  let value = raw
    .replace(/^[\s“”"'「」『』]+/u, '')
    .replace(/[\s“”"'「」『』]+$/u, '')
    .replace(/[，,。．.!！?？、；;：:]+$/u, '')
  if (stripParticles) value = value.replace(/(?:吧|呀|啊|哦|呢|啦|哈|嘛|咯)+$/u, '')
  return sanitizeProfileText(value, maxCodePoints)
}

function captureFirst(patterns: readonly RegExp[], text: string): string | undefined {
  for (const pattern of patterns) {
    const match = pattern.exec(text)
    if (match !== null && match[1] !== undefined) return match[1]
  }
  return undefined
}

function assignCaptured(
  fields: MutableProfileFields,
  key: BaseProfileFieldKey,
  raw: string | undefined,
  options?: { readonly stripParticles?: boolean; readonly accept?: (value: string) => boolean },
): void {
  if (raw === undefined) return
  const value = cleanCapturedValue(raw, PROFILE_FIELD_LIMITS[key], options?.stripParticles === true)
  if (value === '') return
  if (options?.accept !== undefined && !options.accept(value)) return
  fields[key] = value
}

const AI_NAME_PATTERNS: readonly RegExp[] = [
  /(?:以后|之后|今后)(?:就)?(?:叫你|称呼你|喊你)(?:为|成|做)?\s*([^\s，,。．.!！?？；;：:]{1,32})/u,
  /(?:改|换)(?:叫|称呼)你(?:为|成|做)?\s*([^\s，,。．.!！?？；;：:]{1,32})/u,
  /(?:^|[，,。；;\s])(?:你的|你)?名字(?:改成|改为|换成|改叫|叫|是)\s*([^\s，,。．.!！?？；;：:]{1,32})/u,
  /你(?:以后|之后|今后)(?:就)?叫\s*([^\s，,。．.!！?？；;：:]{1,32})/u,
  /你(?:就)?叫\s*([^\s，,。．.!！?？；;：:]{1,32})/u,
]

const OWNER_ADDRESS_PATTERNS: readonly RegExp[] = [
  /(?:以后|之后|今后)(?:请)?(?:就)?(?:叫我|喊我|称呼我)(?:为|成|做)?\s*([^\s，,。．.!！?？；;：:]{1,32})/u,
  /(?:请|可以|就)?(?:叫我|喊我|称呼我)(?:为|成|做)?\s*([^\s，,。．.!！?？；;：:]{1,32})/u,
  /(?:我的)?称呼(?:改成|改为|换成|是)\s*([^\s，,。．.!！?？；;：:]{1,32})/u,
  /(?:^|[，,。；;\s])我的名字(?:是|叫)\s*([^\s，,。．.!！?？；;：:]{1,32})/u,
  /我叫\s*([^\s，,。．.!！?？；;：:]{1,32})/u,
]

const ADDRESS_VERB_PREFIX_RE = /^(?:去|来|帮|把|给|看|做|说|过|吃|玩|走|睡)/u
const AI_NAME_PRONOUN_PREFIX_RE = /^(?:我|你|他|她|它)/u

const AI_PERSONA_PATTERNS: readonly RegExp[] = [
  /你(?:是|要当|要成为|得是)(?:一个|一位|一名)?\s*([^。！？\n，,；;]{1,240})/u,
  /(?:你的)?(?:人设|角色|定位|性格|说话风格|语气)(?:是|改成|改为|变成|设定为)\s*([^。！？\n，,；;]{1,240})/u,
]

const OWNER_BACKGROUND_PATTERNS: readonly RegExp[] = [
  /我的(?:职业|工作|背景|行业)(?:是|为)\s*([^。！？\n，,；;]{1,320})/u,
  /我(?:是|做|从事|干)(?:一名|一位|一个|个)?\s*([^。！？\n，,；;]{1,320})/u,
]

const BACKGROUND_HINT_RE = /(?:工程师|程序员|设计师|产品|运营|市场|销售|教师|老师|学生|医生|律师|会计|财务|顾问|经理|总监|创业|自由职业|研究|科研|分析|开发|做|从事)/u

const OWNER_PREFERENCE_PATTERNS: readonly RegExp[] = [
  /我(?:更)?(?:喜欢|习惯|偏好|希望)\s*([^。！？\n，,；;]{1,320})/u,
  /(?:以后|之后|今后)(?:请)?(?:你)?(?:说话|回答|回复|沟通|交流)(?:风格|方式|语气)?(?:要|要更|更|尽量)?\s*([^。！？\n，,；;]{1,320})/u,
]

const NOTES_PATTERNS: readonly RegExp[] = [
  /(?:^|[，,。；;])\s*备注[:：]\s*([^。！？\n]{1,400})/u,
  /(?:^|[，,。；;])\s*补充(?:一下)?[:：]\s*([^。！？\n]{1,400})/u,
]

export interface ExtractedProfileFields {
  readonly fields: BaseProfileFields
  readonly keys: readonly BaseProfileFieldKey[]
}

/** Extracts every whitelisted field the owner stated; unknown statements are simply ignored. */
export function extractProfileFields(text: string): ExtractedProfileFields {
  const fields: MutableProfileFields = {}
  assignCaptured(fields, 'aiName', captureFirst(AI_NAME_PATTERNS, text), {
    stripParticles: true,
    accept: value => !AI_NAME_PRONOUN_PREFIX_RE.test(value),
  })
  assignCaptured(fields, 'ownerAddress', captureFirst(OWNER_ADDRESS_PATTERNS, text), {
    stripParticles: true,
    accept: value => !ADDRESS_VERB_PREFIX_RE.test(value),
  })
  assignCaptured(fields, 'aiPersona', captureFirst(AI_PERSONA_PATTERNS, text))
  assignCaptured(fields, 'ownerBackground', captureFirst(OWNER_BACKGROUND_PATTERNS, text), {
    accept: value => BACKGROUND_HINT_RE.test(value),
  })
  assignCaptured(fields, 'ownerPreferences', captureFirst(OWNER_PREFERENCE_PATTERNS, text))
  assignCaptured(fields, 'notes', captureFirst(NOTES_PATTERNS, text))
  const keys = PROFILE_FIELD_KEYS.filter(key => fields[key] !== undefined)
  return { fields: Object.freeze(fields) as BaseProfileFields, keys: Object.freeze([...keys]) }
}

/* --------------------------------------------------------------------------------------------------------
 * Onboarding copy
 * ------------------------------------------------------------------------------------------------------ */

export function buildOnboardingOpening(): string {
  return '你好呀，我是你的 MyFish 小助手，初次见面先认识一下吧～\n你希望我怎么称呼你？又想给我起个什么名字呢？（例如：“叫我小明，你叫小鱼”）'
}

export function buildOnboardingFollowUp(draft: BaseProfileFields): string {
  const missing = missingCoreFields(draft)
  const asks: string[] = []
  if (missing.includes('aiName')) asks.push('你想让我叫什么名字')
  if (missing.includes('ownerAddress')) asks.push('我该怎么称呼你')
  return `记下啦～还差一点：${asks.join('、')}。直接告诉我就好；也可以说“跳过”，之后随时在控制台补充。`
}

export function buildOnboardingRecital(draft: BaseProfileFields): string {
  const lines = PROFILE_FIELD_KEYS
    .filter(key => (draft[key] ?? '') !== '')
    .map(key => `· ${PROFILE_FIELD_LABELS[key]}：${formatProfileValue(draft[key])}`)
  return `我复述一下，看看有没有记错：\n${lines.join('\n')}\n没问题就回复“确认/好”；想改直接告诉我。`
}

export function buildOnboardingCompletedReply(fields: BaseProfileFields): string {
  const name = fields.aiName?.trim() || 'my-fish'
  const address = fields.ownerAddress?.trim() || ''
  return `设置完成～以后我就叫「${name}」，称呼你「${address}」。之后随时可以在 MyFish 控制台「档案与人格」里调整。`
}

export function buildOnboardingSkippedReply(): string {
  return '好的，初始化先跳过。之后随时可以在 MyFish 控制台「档案与人格」里补充。'
}

export function buildOnboardingMaxTurnsReply(): string {
  return '没关系，初始化先到这里。之后可以在 MyFish 控制台「档案与人格」里继续补充。'
}

/* --------------------------------------------------------------------------------------------------------
 * First-run onboarding state machine
 * ------------------------------------------------------------------------------------------------------ */

export type OnboardingIgnoredReason = 'NO_SESSION' | 'PAUSED_FOR_TASK' | 'NOT_PAUSED'

export type OnboardingStep =
  | { readonly kind: 'reply'; readonly reply: string; readonly session: OnboardingSessionRecord }
  | { readonly kind: 'completed'; readonly reply: string; readonly fields: BaseProfileFields }
  | { readonly kind: 'skipped'; readonly reply: string }
  | { readonly kind: 'paused_for_task'; readonly session: OnboardingSessionRecord }
  | { readonly kind: 'refused'; readonly code: OnboardingRefusalCode }
  | { readonly kind: 'ignored'; readonly reason: OnboardingIgnoredReason }

export interface BeginOnboardingInput {
  readonly context: OwnerActorContext
  readonly at: string
  readonly draft?: BaseProfileFields
}

/** Starts the conversation at turn 0: opening questions, or a recital when a draft already has both core fields. */
export function beginOnboarding(input: BeginOnboardingInput): OnboardingStep {
  if (!isOwnerPrivateActor(input.context)) return { kind: 'refused', code: 'ONBOARDING_NOT_OWNER_PRIVATE' }
  const draft = copyProfileFields(input.draft)
  const stage: OnboardingStage = hasCoreFields(draft) ? 'awaiting_confirm' : 'collecting'
  const session: OnboardingSessionRecord = Object.freeze({ turn: 0, stage, draft, updatedAt: input.at })
  return { kind: 'reply', reply: stage === 'awaiting_confirm' ? buildOnboardingRecital(draft) : buildOnboardingOpening(), session }
}

export interface AdvanceOnboardingInput {
  readonly context: OwnerActorContext
  readonly session: OnboardingSessionRecord | null | undefined
  readonly text: string
  readonly at: string
}

/**
 * Consumes one owner reply. Order of precedence: work instruction (pause and hand back) → explicit skip →
 * stage-specific progression. The state machine never exceeds `ONBOARDING_MAX_TURNS` owner replies.
 */
export function advanceOnboarding(input: AdvanceOnboardingInput): OnboardingStep {
  if (!isOwnerPrivateActor(input.context)) return { kind: 'refused', code: 'ONBOARDING_NOT_OWNER_PRIVATE' }
  const stored = input.session
  if (stored === null || stored === undefined) return { kind: 'ignored', reason: 'NO_SESSION' }
  if (stored.stage === 'paused_for_task') return { kind: 'ignored', reason: 'PAUSED_FOR_TASK' }
  // Defense in depth: the stored draft is re-copied through the whitelist before it can influence a write.
  const session: OnboardingSessionRecord = Object.freeze({ ...stored, draft: copyProfileFields(stored.draft) })

  if (isWorkInstruction(input.text)) {
    const paused: OnboardingSessionRecord = Object.freeze({ ...session, stage: 'paused_for_task', updatedAt: input.at })
    return { kind: 'paused_for_task', session: paused }
  }
  if (isSkipReply(input.text)) return { kind: 'skipped', reply: buildOnboardingSkippedReply() }

  if (session.stage === 'awaiting_confirm') {
    if (isAffirmativeReply(input.text)) {
      return { kind: 'completed', reply: buildOnboardingCompletedReply(session.draft), fields: session.draft }
    }
    const extracted = extractProfileFields(input.text)
    if (extracted.keys.length > 0) {
      const draft = mergeProfileFields(session.draft, extracted.fields)
      const turn = Math.min(session.turn + 1, ONBOARDING_MAX_TURNS)
      const nextStage: OnboardingStage = hasCoreFields(draft) ? 'awaiting_confirm' : 'collecting'
      const reply = nextStage === 'awaiting_confirm' ? buildOnboardingRecital(draft) : buildOnboardingFollowUp(draft)
      return { kind: 'reply', reply, session: Object.freeze({ ...session, turn, stage: nextStage, draft, updatedAt: input.at }) }
    }
    if (session.turn >= ONBOARDING_MAX_TURNS) return { kind: 'skipped', reply: buildOnboardingMaxTurnsReply() }
    const turn = session.turn + 1
    return {
      kind: 'reply',
      reply: '如果确认没问题，回复“好/确认”就可以；想修改的话直接告诉我。',
      session: Object.freeze({ ...session, turn, updatedAt: input.at }),
    }
  }

  const extracted = extractProfileFields(input.text)
  const draft = mergeProfileFields(session.draft, extracted.fields)
  const turn = Math.min(session.turn + 1, ONBOARDING_MAX_TURNS)
  if (hasCoreFields(draft)) {
    return {
      kind: 'reply',
      reply: buildOnboardingRecital(draft),
      session: Object.freeze({ ...session, turn, stage: 'awaiting_confirm', draft, updatedAt: input.at }),
    }
  }
  if (turn >= ONBOARDING_MAX_TURNS) return { kind: 'skipped', reply: buildOnboardingMaxTurnsReply() }
  return {
    kind: 'reply',
    reply: buildOnboardingFollowUp(draft),
    session: Object.freeze({ ...session, turn, stage: 'collecting', draft, updatedAt: input.at }),
  }
}

export interface ResumeOnboardingInput {
  readonly context: OwnerActorContext
  readonly session: OnboardingSessionRecord
  readonly at: string
}

/** Resumes a `paused_for_task` session after the interrupting task ends; no-op for any other stage. */
export function resumeOnboarding(input: ResumeOnboardingInput): OnboardingStep {
  if (!isOwnerPrivateActor(input.context)) return { kind: 'refused', code: 'ONBOARDING_NOT_OWNER_PRIVATE' }
  if (input.session.stage !== 'paused_for_task') return { kind: 'ignored', reason: 'NOT_PAUSED' }
  const draft = copyProfileFields(input.session.draft)
  const stage: OnboardingStage = hasCoreFields(draft) ? 'awaiting_confirm' : 'collecting'
  const session: OnboardingSessionRecord = Object.freeze({ ...input.session, stage, draft, updatedAt: input.at })
  return {
    kind: 'reply',
    reply: stage === 'awaiting_confirm' ? buildOnboardingRecital(draft) : buildOnboardingFollowUp(draft),
    session,
  }
}

/* --------------------------------------------------------------------------------------------------------
 * Daily oral profile edits: validation and proposal construction
 * ------------------------------------------------------------------------------------------------------ */

export type ProfileEditRejectionCode =
  | 'PROFILE_EDIT_NOT_OBJECT'
  | 'PROFILE_EDIT_EMPTY'
  | 'PROFILE_EDIT_FIELD_UNKNOWN'
  | 'PROFILE_EDIT_FIELD_FORBIDDEN'
  | 'PROFILE_EDIT_FIELD_TYPE'
  | 'PROFILE_EDIT_FIELD_EMPTY'
  | 'PROFILE_EDIT_FIELD_TOO_LONG'
  | 'PROFILE_EDIT_NO_CHANGE'
  | 'PROFILE_EDIT_TIME_INVALID'

/** Keys that look like settings/anchor names are rejected with a distinct, auditable code. */
const FORBIDDEN_PROFILE_EDIT_KEYS = new Set([
  'systemPrompt', 'system_prompt', 'safetyAnchor', 'safetyAnchors', 'safety_anchor', 'safety', 'anchor',
  'permissions', 'permission', 'tools', 'tool', 'model', 'models', 'apiKey', 'api_key', 'accessToken',
  'identity', 'identityName', 'role', 'policy', 'policyEpoch', 'ownerId', 'actorId', 'audience', 'status',
  'revision', 'updatedBy', 'updatedAt', 'fields', 'profile', 'prompt', 'prompts', 'memory', 'workspace',
])

export type ProfileEditPatchResult =
  | { readonly ok: true; readonly patch: BaseProfileFields }
  | { readonly ok: false; readonly code: ProfileEditRejectionCode }

/** Strict whitelist validator: unknown/forbidden keys, non-strings, empty and over-budget values are refused. */
export function validateProfileEditPatch(input: unknown): ProfileEditPatchResult {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return { ok: false, code: 'PROFILE_EDIT_NOT_OBJECT' }
  const raw = input as Record<string, unknown>
  const keys = Object.keys(raw)
  if (keys.length === 0) return { ok: false, code: 'PROFILE_EDIT_EMPTY' }
  const patch: MutableProfileFields = {}
  for (const key of keys) {
    if (!isProfileFieldKey(key)) {
      return { ok: false, code: FORBIDDEN_PROFILE_EDIT_KEYS.has(key) ? 'PROFILE_EDIT_FIELD_FORBIDDEN' : 'PROFILE_EDIT_FIELD_UNKNOWN' }
    }
    const value = raw[key]
    if (typeof value !== 'string') return { ok: false, code: 'PROFILE_EDIT_FIELD_TYPE' }
    const cleaned = sanitizeProfileText(value)
    if (cleaned === '') return { ok: false, code: 'PROFILE_EDIT_FIELD_EMPTY' }
    if (codePointLength(cleaned) > PROFILE_FIELD_LIMITS[key]) return { ok: false, code: 'PROFILE_EDIT_FIELD_TOO_LONG' }
    patch[key] = cleaned
  }
  return { ok: true, patch: Object.freeze(patch) as BaseProfileFields }
}

function hashText(text: string): string {
  let hash = 0x811c9dc5
  for (const character of text) {
    hash ^= character.codePointAt(0) ?? 0
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(36)
}

/** Deterministic, content-addressed proposal id (no randomness / clock read in this pure module). */
export function makeProfileEditProposalId(input: { readonly ownerId: string; readonly text: string; readonly at: string; readonly patch: BaseProfileFields }): string {
  return `pe-${hashText(`${input.ownerId}\n${input.at}\n${input.text}\n${JSON.stringify(input.patch)}`)}`
}

export function summarizeProfilePatch(patch: BaseProfileFields, before: BaseProfileFields): string {
  return PROFILE_FIELD_KEYS
    .filter(key => patch[key] !== undefined)
    .map(key => `${PROFILE_FIELD_LABELS[key]}：${formatProfileValue(before[key])} → ${formatProfileValue(patch[key])}`)
    .join('；')
}

export type ProfileEditProposalResult =
  | { readonly kind: 'proposal'; readonly proposal: PendingProfileEditRecord }
  | { readonly kind: 'invalid'; readonly code: ProfileEditRejectionCode }
  | { readonly kind: 'refused'; readonly code: ProfileEditRefusalCode }

export interface BuildProfileEditProposalInput {
  readonly context: OwnerActorContext
  readonly current: BaseProfileFields
  readonly patch: unknown
  readonly at: string
  readonly proposalId?: string
  readonly summary?: string
  /** The owner utterance the proposal came from; only used to derive a stable proposal id. */
  readonly text?: string
}

/** Builds the step-one proposal (old value → new value, created/expires timestamps) for a whitelisted patch. */
export function buildProfileEditProposal(input: BuildProfileEditProposalInput): ProfileEditProposalResult {
  if (!isOwnerPrivateActor(input.context)) return { kind: 'refused', code: 'PROFILE_EDIT_NOT_OWNER_PRIVATE' }
  const validated = validateProfileEditPatch(input.patch)
  if (!validated.ok) return { kind: 'invalid', code: validated.code }
  const createdAtMs = timeOf(input.at)
  if (createdAtMs === undefined) return { kind: 'invalid', code: 'PROFILE_EDIT_TIME_INVALID' }

  const changed: MutableProfileFields = {}
  const before: MutableProfileFields = {}
  let changedCount = 0
  const current = copyProfileFields(input.current)
  for (const key of PROFILE_FIELD_KEYS) {
    const next = validated.patch[key]
    if (next === undefined) continue
    const currentValue = current[key] ?? ''
    if (currentValue === next) continue
    changed[key] = next
    before[key] = currentValue
    changedCount++
  }
  if (changedCount === 0) return { kind: 'invalid', code: 'PROFILE_EDIT_NO_CHANGE' }

  const patch = Object.freeze(changed) as BaseProfileFields
  const beforeFields = Object.freeze(before) as BaseProfileFields
  const proposal: PendingProfileEditRecord = Object.freeze({
    proposalId: input.proposalId ?? makeProfileEditProposalId({ ownerId: input.context.ownerId, text: input.text ?? '', at: input.at, patch }),
    patch,
    before: beforeFields,
    summary: input.summary ?? summarizeProfilePatch(patch, beforeFields),
    createdAt: input.at,
    expiresAt: new Date(createdAtMs + PENDING_EDIT_TTL_MS).toISOString(),
  })
  return { kind: 'proposal', proposal }
}

/* --------------------------------------------------------------------------------------------------------
 * Daily oral profile edits: intent detection
 * ------------------------------------------------------------------------------------------------------ */

const AI_NAME_EDIT_PATTERNS: readonly RegExp[] = [
  /(?:以后|之后|今后)?(?:改|换)(?:叫|称呼)你(?:为|成|做)?\s*([^\s，,。．.!！?？；;：:]{1,32})/u,
  /(?:以后|之后|今后)(?:就)?(?:叫你|称呼你|喊你)(?:为|成|做)?\s*([^\s，,。．.!！?？；;：:]{1,32})/u,
  /(?:^|[，,。；;\s])(?:你的|你)?名字(?:改成|改为|换成|改叫)\s*([^\s，,。．.!！?？；;：:]{1,32})/u,
  /你(?:以后|之后|今后)(?:就)?叫\s*([^\s，,。．.!！?？；;：:]{1,32})/u,
]

const OWNER_ADDRESS_EDIT_PATTERNS: readonly RegExp[] = [
  /(?:以后|之后|今后)(?:请)?(?:就)?(?:叫我|喊我|称呼我)(?:为|成|做)?\s*([^\s，,。．.!！?？；;：:]{1,32})/u,
  /(?:改|换)(?:叫|称呼|喊)我(?:为|成|做)?\s*([^\s，,。．.!！?？；;：:]{1,32})/u,
  /(?:我的)?称呼(?:改成|改为|换成)\s*([^\s，,。．.!！?？；;：:]{1,32})/u,
]

const AI_PERSONA_EDIT_PATTERNS: readonly RegExp[] = [
  /(?:以后|之后|今后)?(?:你的)?(?:人设|角色|定位|性格|语气)(?:改成|改为|换成|设定为|变成|要)\s*([^。！？\n，,；;]{1,240})/u,
]

const OWNER_BACKGROUND_EDIT_PATTERNS: readonly RegExp[] = [
  /(?:我的)?(?:背景|职业|工作|行业)(?:改成|改为|换成|变成)\s*([^。！？\n，,；;]{1,320})/u,
]

const OWNER_PREFERENCE_EDIT_PATTERNS: readonly RegExp[] = [
  /(?:以后|之后|今后)(?:请)?(?:你)?(?:说话|回答|回复|沟通|交流)(?:风格|方式|语气)?(?:改成|改为|换成|要|要更|更|尽量)?\s*([^。！？\n，,；;]{1,320})/u,
  /(?:你的)?(?:沟通|说话|回答|回复)(?:风格|方式|语气)(?:改成|改为|换成)\s*([^。！？\n，,；;]{1,320})/u,
]

const NOTES_EDIT_PATTERNS: readonly RegExp[] = [
  /备注(?:改成|改为|换成)\s*[:：]?\s*([^。！？\n]{1,400})/u,
]

/** Only explicit change phrasing is accepted; a plain statement ("我喜欢猫") is not an edit instruction. */
export function extractProfileEditPatch(text: string): BaseProfileFields {
  const fields: MutableProfileFields = {}
  assignCaptured(fields, 'aiName', captureFirst(AI_NAME_EDIT_PATTERNS, text), {
    stripParticles: true,
    accept: value => !AI_NAME_PRONOUN_PREFIX_RE.test(value),
  })
  assignCaptured(fields, 'ownerAddress', captureFirst(OWNER_ADDRESS_EDIT_PATTERNS, text), {
    stripParticles: true,
    accept: value => !ADDRESS_VERB_PREFIX_RE.test(value),
  })
  assignCaptured(fields, 'aiPersona', captureFirst(AI_PERSONA_EDIT_PATTERNS, text))
  assignCaptured(fields, 'ownerBackground', captureFirst(OWNER_BACKGROUND_EDIT_PATTERNS, text), {
    accept: value => BACKGROUND_HINT_RE.test(value),
  })
  assignCaptured(fields, 'ownerPreferences', captureFirst(OWNER_PREFERENCE_EDIT_PATTERNS, text))
  assignCaptured(fields, 'notes', captureFirst(NOTES_EDIT_PATTERNS, text))
  return Object.freeze(fields) as BaseProfileFields
}

export type ProfileEditDetection =
  | { readonly kind: 'proposal'; readonly proposal: PendingProfileEditRecord; readonly reply: string }
  | { readonly kind: 'none' }
  | { readonly kind: 'invalid'; readonly code: ProfileEditRejectionCode }
  | { readonly kind: 'refused'; readonly code: ProfileEditRefusalCode }

export interface DetectProfileEditIntentInput {
  readonly context: OwnerActorContext
  readonly text: string
  readonly current: BaseProfileFields
  readonly at: string
  readonly proposalId?: string
}

/** Step one of the daily two-step edit: detect an explicit whitelisted change and build its proposal. */
export function detectProfileEditIntent(input: DetectProfileEditIntentInput): ProfileEditDetection {
  if (!isOwnerPrivateActor(input.context)) return { kind: 'refused', code: 'PROFILE_EDIT_NOT_OWNER_PRIVATE' }
  const patch = extractProfileEditPatch(input.text)
  if (Object.keys(patch).length === 0) return { kind: 'none' }
  const built = buildProfileEditProposal({
    context: input.context,
    current: input.current,
    patch,
    at: input.at,
    text: input.text,
    ...(input.proposalId === undefined ? {} : { proposalId: input.proposalId }),
  })
  if (built.kind !== 'proposal') return built
  return { kind: 'proposal', proposal: built.proposal, reply: buildProfileEditPrompt(built.proposal) }
}

/* --------------------------------------------------------------------------------------------------------
 * Daily oral profile edits: confirmation / cancellation / expiry
 * ------------------------------------------------------------------------------------------------------ */

export function buildProfileEditPrompt(proposal: PendingProfileEditRecord): string {
  return `我理解你想修改档案：${proposal.summary}。\n请回复“确认/好”生效，回复“取消/算了”放弃；本次确认在 ${PENDING_EDIT_TTL_MINUTES} 分钟内有效。`
}

export function buildProfileEditConfirmedReply(proposal: PendingProfileEditRecord): string {
  return `已确认，档案已更新：${proposal.summary}。`
}

export function buildProfileEditCancelledReply(): string {
  return '好的，这次修改已取消，档案保持原样。'
}

export function buildProfileEditExpiredReply(): string {
  return `这次修改提议已超过 ${PENDING_EDIT_TTL_MINUTES} 分钟有效期，已自动作废；需要的话请重新告诉我。`
}

/** True when `at` is at or past `expiresAt`; an unparseable timestamp fails closed as expired. */
export function isPendingProfileEditExpired(proposal: PendingProfileEditRecord, at: string): boolean {
  const expiresAtMs = timeOf(proposal.expiresAt)
  const atMs = timeOf(at)
  if (expiresAtMs === undefined || atMs === undefined) return true
  return atMs >= expiresAtMs
}

export type PendingProfileEditResolution =
  | { readonly kind: 'confirmed'; readonly fields: BaseProfileFields; readonly reply: string }
  | { readonly kind: 'cancelled'; readonly reply: string }
  | { readonly kind: 'expired'; readonly reply: string }
  | { readonly kind: 'unrelated' }
  | { readonly kind: 'invalid'; readonly code: ProfileEditRejectionCode }
  | { readonly kind: 'refused'; readonly code: ProfileEditRefusalCode }

export interface ResolvePendingProfileEditInput {
  readonly context: OwnerActorContext
  readonly proposal: PendingProfileEditRecord
  readonly text: string
  readonly at: string
}

/**
 * Step two of the daily two-step edit. A confirmation returns the whitelisted patch for T06 to merge and
 * persist; a cancellation or expiry returns no fields at all, so the stored profile can never change.
 */
export function resolvePendingProfileEdit(input: ResolvePendingProfileEditInput): PendingProfileEditResolution {
  if (!isOwnerPrivateActor(input.context)) return { kind: 'refused', code: 'PROFILE_EDIT_NOT_OWNER_PRIVATE' }
  if (isPendingProfileEditExpired(input.proposal, input.at)) {
    // An unrelated message must not trigger an expiry notice; only an actual attempt to answer does.
    const attempted = isAffirmativeReply(input.text) || isNegativeReply(input.text)
    return { kind: 'expired', reply: attempted ? buildProfileEditExpiredReply() : '' }
  }
  // Defense in depth: a pending record read back from KV is re-validated, never trusted as typed.
  const validated = validateProfileEditPatch(input.proposal.patch)
  if (!validated.ok) return { kind: 'invalid', code: validated.code }
  if (isAffirmativeReply(input.text)) {
    return { kind: 'confirmed', fields: validated.patch, reply: buildProfileEditConfirmedReply(input.proposal) }
  }
  if (isNegativeReply(input.text)) return { kind: 'cancelled', reply: buildProfileEditCancelledReply() }
  return { kind: 'unrelated' }
}

/* --------------------------------------------------------------------------------------------------------
 * Runtime binding handoff (T04 / Issue #39): the first QQ reply after a successful owner bind
 * ------------------------------------------------------------------------------------------------------ */

/**
 * The first owner-private QQ reply after an 8-character code (or manual fallback) binds the owner: it
 * confirms the exclusive administrator role plus the opened dialogue/dispatch/web permissions, then
 * flows straight into the `#21` base-profile questions without an extra menu.
 */
export function postBindOpeningMessage(profile: BaseProfileFields = {}): string {
  const name = profile.aiName?.trim() ?? ''
  const address = profile.ownerAddress?.trim() ?? ''
  const greeting = address === '' ? '你好呀～' : `你好，${address}～`
  const remembered = name === '' ? '' : `我记住你想叫我「${name}」啦。\n`
  return `${greeting}已成功把你绑定为我的唯一管理员，并为你开通了对话、派工与联网权限。\n${remembered}接下来想先认识一下：你希望我怎么称呼你？又想给我起个什么名字呢？（例如：“叫我小明，你叫小鱼”）`
}

/** Read-only view of the onboarding session storage used by the binding handoff. */
export interface OnboardingSessionReader {
  get<V>(key: Key<V>): V | undefined
}

function isOnboardingSessionReader(value: unknown): value is OnboardingSessionReader {
  return typeof value === 'object' && value !== null && typeof (value as { get?: unknown }).get === 'function'
}

/**
 * Advance the `#21` onboarding flow to a fresh `collecting` turn 0 as soon as the owner binding succeeds.
 * Any existing draft is preserved (only its stage/turn are reset), so the next owner reply is consumed by
 * the unchanged `advanceOnboarding` state machine. `storeOrRecord` may be a reader (the Runtime passes its
 * Store) or an already-read record; the function itself never writes.
 */
export function advanceToCollectingOnBind(
  storeOrRecord: OnboardingSessionRecord | OnboardingSessionReader | null | undefined,
  ownerId: string,
  at: string,
): OnboardingSessionRecord {
  const current = isOnboardingSessionReader(storeOrRecord)
    ? storeOrRecord.get<OnboardingSessionRecord>(KV.onboarding.session(ownerId))
    : storeOrRecord ?? undefined
  const draft = copyProfileFields(current?.draft)
  const session: OnboardingSessionRecord = { turn: 0, stage: 'collecting', draft, updatedAt: at }
  return Object.freeze(session)
}
