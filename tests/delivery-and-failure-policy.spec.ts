/** #47/#48 (T03): short-result threshold (<=1000), report delivery text resolution, and de-identified worker failure classification. */
import { describe, expect, it } from 'vitest'
import {
  classifyWorkerFailure,
  isShortTaskResult,
  resolveReportDeliveryText,
  SHORT_TASK_TEXT_MAX,
  WORKER_FAILURE_CATEGORIES,
} from '../src/app/intent.ts'

describe('short result threshold (#48 D7)', () => {
  it('raises the text-delivery threshold to 1000 characters', () => {
    expect(SHORT_TASK_TEXT_MAX).toBe(1000)
    expect(isShortTaskResult('x'.repeat(1000))).toBe(true)
    expect(isShortTaskResult('x'.repeat(1001))).toBe(false)
    expect(isShortTaskResult('   ')).toBe(false)
    expect(isShortTaskResult('说明：' + '内容'.repeat(250))).toBe(true)
  })
})

describe('resolveReportDeliveryText (#48 D7)', () => {
  it('prefers document.body, trims it, and falls back to summary when missing or blank', () => {
    expect(resolveReportDeliveryText({ summary: '摘要', document: { body: '  正文内容  ' } })).toBe('正文内容')
    expect(resolveReportDeliveryText({ summary: '摘要', document: { body: '' } })).toBe('摘要')
    expect(resolveReportDeliveryText({ summary: '  摘要文本  ', document: { kind: 'status_only', body: '   ' } })).toBe('摘要文本')
    expect(resolveReportDeliveryText({ summary: '只有摘要' })).toBe('只有摘要')
    expect(resolveReportDeliveryText({ summary: '  ', document: { body: '  ' } })).toBe('')
    expect(resolveReportDeliveryText(null)).toBe('')
    expect(resolveReportDeliveryText(undefined)).toBe('')
  })
})

describe('classifyWorkerFailure (#47 D6)', () => {
  it('maps raw failures to fixed de-identified categories and never echoes stack traces, keys, env values, URLs or absolute paths', () => {
    const secret = 'sk-test-not-a-real-credential-value'
    const cases: Array<{ summary: string; category: string }> = [
      { summary: 'LlmError: 401 Unauthorized: invalid api key', category: '模型鉴权未配置' },
      { summary: 'Error: 403 Forbidden from upstream', category: '模型鉴权未配置' },
      { summary: 'Missing API key: OPENAI_API_KEY (Bearer https://api.example.invalid/v1)', category: '模型鉴权未配置' },
      { summary: 'Request timeout after 120s (ETIMEDOUT)', category: '模型请求超时' },
      { summary: 'AbortError: The operation was aborted: deadline exceeded', category: '模型请求超时' },
      { summary: 'HTTP 429 Too Many Requests: rate limit exceeded', category: '上游限流或服务不可用' },
      { summary: 'HTTP 503 Service Unavailable', category: '上游限流或服务不可用' },
      { summary: 'fetch failed: ECONNREFUSED 127.0.0.1:3000', category: '上游限流或服务不可用' },
      { summary: 'TypeError: Cannot read properties of undefined (reading "foo")\n    at /srv/app/src/x.ts:12:3\n    at /srv/app/index.ts:4:2', category: '执行异常' },
      { summary: `Error: credential=${secret} at /srv/worker/src/index.ts:42\n    at processTicksAndRejections`, category: '模型鉴权未配置' },
    ]
    for (const { summary, category } of cases) {
      const result = classifyWorkerFailure(summary)
      expect(WORKER_FAILURE_CATEGORIES).toContain(result)
      expect(result).toBe(category)
      expect(result).not.toContain(secret)
      expect(result).not.toContain('/srv/app')
      expect(result).not.toContain('/srv/worker')
      expect(result).not.toContain('http')
      expect(result).not.toContain('OPENAI_API_KEY')
      expect(result).not.toMatch(/\n|at\s+/)
    }
  })

  it('falls back to 执行异常 for unknown, empty or non-string input', () => {
    expect(classifyWorkerFailure('something odd happened')).toBe('执行异常')
    expect(classifyWorkerFailure('')).toBe('执行异常')
    expect(classifyWorkerFailure(null)).toBe('执行异常')
    expect(classifyWorkerFailure(undefined)).toBe('执行异常')
  })
})
