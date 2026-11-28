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

/** A short task result that should be delivered as text, not as a file (owner decision: short tasks reply in text). */
export const SHORT_TASK_TEXT_MAX = 400
export function isShortTaskResult(body: string): boolean {
  const value = body.trim()
  return value.length > 0 && value.length <= SHORT_TASK_TEXT_MAX
}

/**
 * A private task result with no sealed artifacts is delivered as text, not as
 * a file notice. This also covers environment/directory tickets, whose private
 * origin channel is trusted but which have no `taskChannel` override.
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
