import { describe, expect, it } from 'vitest'
import { adjustBrainDecision, isChatOnlyRequest, isGroupTaskRequest, isShortTaskResult, shouldDeliverReportAsText } from '../src/app/intent.ts'

const B4 = 'MF-W2-B4-C1 测试私聊：请只回复一句确认。'
const B5_TASK = 'MF-W2-B5-D2 私密任务测试：请生成一份不超过 200 字的测试说明。'
const B5_CHAT = 'MF-W2-B5-D1 群里测试：这句只用于普通群聊。'

describe('deterministic brain intent guard', () => {
  it('treats a one-line confirmation request as chat, not a task', () => {
    expect(isChatOnlyRequest(B4)).toBe(true)
    expect(adjustBrainDecision({ kind: 'accept', text: B4, group: false, hasPrivateChannel: true }))
      .toEqual({ kind: 'ignore', reason: 'Ordinary chat; hand to Dialogue' })
  })

  it('treats an explicit group generation request as a private task', () => {
    expect(isGroupTaskRequest('MF-W2-B5-TXT 私密任务测试：请用一句话说明这次测试的目的。')).toBe(true)
    expect(isGroupTaskRequest(B5_TASK)).toBe(true)
    expect(adjustBrainDecision({ kind: 'ignore', text: B5_TASK, group: true, hasPrivateChannel: true }))
      .toEqual({ kind: 'accept', reason: 'Group task defaults to the owner private conversation' })
  })

  it('leaves ordinary group chat to the model', () => {
    expect(isGroupTaskRequest(B5_CHAT)).toBe(false)
    expect(adjustBrainDecision({ kind: 'ignore', text: B5_CHAT, group: true, hasPrivateChannel: true }))
      .toEqual({ kind: 'ignore' })
  })

  it('does not reply in the group when a group task has no verified private target', () => {
    expect(adjustBrainDecision({ kind: 'ignore', text: B5_TASK, group: true, hasPrivateChannel: false }))
      .toEqual({ kind: 'ignore', reason: 'Group task has no verified owner-private channel', suppressDialogue: true })
  })

  it('delivers a short task result as text, not a file', () => {
    expect(isShortTaskResult('确认。')).toBe(true)
    expect(isShortTaskResult('x'.repeat(1000))).toBe(true)
    expect(isShortTaskResult('x'.repeat(1001))).toBe(false)
    expect(isShortTaskResult('   ')).toBe(false)
  })

  it('delivers a short private report with no artifacts as text, including directory tickets without taskChannel', () => {
    expect(shouldDeliverReportAsText({ channelKind: 'private', reportBody: 'Observed change event: fixture, 91 bytes.', artifactCount: 0 })).toBe(true)
    expect(shouldDeliverReportAsText({ channelKind: 'private', reportBody: '确认。', artifactCount: 0 })).toBe(true)
    expect(shouldDeliverReportAsText({ channelKind: 'private', reportBody: 'x'.repeat(1001), artifactCount: 0 })).toBe(false)
    expect(shouldDeliverReportAsText({ channelKind: 'private', reportBody: 'body', artifactCount: 1 })).toBe(false)
    expect(shouldDeliverReportAsText({ channelKind: 'group', reportBody: 'body', artifactCount: 0 })).toBe(false)
  })

  it('keeps a real task accepted and a greeting ignored', () => {
    expect(adjustBrainDecision({ kind: 'accept', text: '请生成一份测试说明文档', group: false, hasPrivateChannel: true }))
      .toEqual({ kind: 'accept' })
    expect(adjustBrainDecision({ kind: 'accept', text: '你好', group: false, hasPrivateChannel: true }))
      .toEqual({ kind: 'ignore', reason: 'Ordinary chat; hand to Dialogue' })
  })
})
