import { describe, expect, it } from 'vitest'
import {
  redactSecretsAndPaths,
  sanitizeOpenVikingSummary,
  sanitizeProgressText,
  sanitizeResultDeliveryText,
} from '../src/app/redaction.ts'

// Fake fixtures are assembled at runtime so no credential-shaped literal is committed.
const openAiKey = ['sk', 'demo12345678'].join('-')
const githubClassicToken = ['ghp', 'demo12345678'].join('_')
const githubOAuthToken = ['gho', 'demo12345678'].join('_')
const githubFineGrainedToken = ['github', 'pat', 'demo12345678'].join('_')
const googleApiKey = ['AIza', 'demo12345678'].join('')
const awsAccessKey = ['AKIA', 'EXAMPLETESTKEY12'].join('')
const slackToken = ['xoxb', 'demo12345678'].join('-')
const bearerToken = 'demo-token-123456'
const basicToken = 'dXNlcjpwYXNz'
const jwt = ['eyJhbGciOiJub25lIn0', 'eyJzdWIiOiJkZW1vIn0', 'ZmFrZXNpZw'].join('.')
const pemPrivateKey = [
  '-----BEGIN PRIVATE KEY-----',
  'ZGVtby1wcml2YXRlLWtleS1ib2R5',
  '-----END PRIVATE KEY-----',
].join('\n')

describe('sanitizeResultDeliveryText', () => {
  it('keeps inline-code technical entities for owner-private delivery', () => {
    const text = '主机 `nas-2`、型号 `DS920+`、版本 `v1.2.3`、服务 `nginx`、局域网 IP `192.168.1.23`'
    expect(sanitizeResultDeliveryText(text, 300)).toBe(text)
    expect(sanitizeResultDeliveryText(text, 300, { audience: 'private' })).toBe(text)
    expect(sanitizeResultDeliveryText(text, 300)).not.toContain('[command]')
  })

  it('still redacts credentials and host paths wrapped in inline code', () => {
    const text = `令牌 \`${openAiKey}\`，路径 \`/home/demo/app/config.json\``
    const output = sanitizeResultDeliveryText(text, 300)
    expect(output).not.toContain(openAiKey)
    expect(output).not.toContain('/home/demo')
    expect(output).not.toContain('[command]')
    expect(output).toContain('`[redacted]`')
    expect(output).toContain('`[path]`')
  })

  it('tightens private hosts and intranet addresses for group delivery without masking public entities', () => {
    const text = '主机 `nas-2`，内网 IP `192.168.1.23`，型号 `DXP4800`，版本 `v1.2.3`，服务 `nginx`，公网 `203.0.113.10`，站点 `github.com`'
    const output = sanitizeResultDeliveryText(text, 400, { audience: 'group' })
    expect(output).not.toContain('nas-2')
    expect(output).not.toContain('192.168.1.23')
    expect(output).toContain('[redacted]')
    expect(output).toContain('DXP4800')
    expect(output).toContain('v1.2.3')
    expect(output).toContain('nginx')
    expect(output).toContain('203.0.113.10')
    expect(output).toContain('github.com')
  })

  it.each([
    ['localhost', '[redacted]'],
    ['localhost:3000', '[redacted]:3000'],
    ['nas-2.local', '[redacted]'],
    ['nas-2.local:5666', '[redacted]:5666'],
    ['printer.lan', '[redacted]'],
    ['smtp.internal', '[redacted]'],
    ['10.0.0.5', '[redacted]'],
    ['172.16.4.9', '[redacted]'],
    ['127.0.0.1', '[redacted]'],
    ['169.254.1.2', '[redacted]'],
  ])('masks private group host or address %s', (host, expected) => {
    expect(sanitizeResultDeliveryText(host, 100, { audience: 'group' })).toBe(expected)
  })

  it.each([
    ['OpenAI key', `key ${openAiKey}`, openAiKey],
    ['GitHub classic token', `key ${githubClassicToken}`, githubClassicToken],
    ['GitHub OAuth token', `key ${githubOAuthToken}`, githubOAuthToken],
    ['GitHub fine-grained token', `key ${githubFineGrainedToken}`, githubFineGrainedToken],
    ['Google API key', `key ${googleApiKey}`, googleApiKey],
    ['AWS access key', `key ${awsAccessKey}`, awsAccessKey],
    ['Slack token', `key ${slackToken}`, slackToken],
    ['Bearer token', `Authorization: Bearer ${bearerToken}`, bearerToken],
    ['Basic credentials', `Authorization: Basic ${basicToken}`, basicToken],
    ['JWT', `凭证 ${jwt}`, jwt],
  ])('masks %s', (_name, input, secret) => {
    const output = sanitizeResultDeliveryText(input, 300)
    expect(output).not.toContain(secret)
    expect(output).toContain('[redacted]')
  })

  it('masks PEM private key blocks', () => {
    const output = sanitizeResultDeliveryText(`附件如下\n${pemPrivateKey}\n结束`, 500)
    expect(output).not.toContain('PRIVATE KEY')
    expect(output).not.toContain('ZGVtby1wcml2YXRlLWtleS1ib2R5')
    expect(output).toContain('[redacted]')
  })

  it('masks URL embedded credentials while preserving scheme, host, and path', () => {
    expect(sanitizeResultDeliveryText('https://demo-user:demo-pass@example.test/path?x=1', 300))
      .toBe('https://[redacted]@example.test/path?x=1')
    expect(sanitizeResultDeliveryText('https://example.test/path?token=demo-value&x=1', 300))
      .toBe('https://example.test/path?token=[redacted]&x=1')
  })

  it.each([
    ['api_key=demo-secret-value', 'api_key=[redacted]'],
    ['token=demo-secret-value', 'token=[redacted]'],
    ['secret=demo-secret-value', 'secret=[redacted]'],
    ['password=demo-secret-value', 'password=[redacted]'],
    ['authorization=demo-secret-value', 'authorization=[redacted]'],
    ['OPENAI_API_KEY=demo-secret-value', 'OPENAI_API_KEY=[redacted]'],
    ['x-api-key: demo-secret-value', 'x-api-key: [redacted]'],
    ['"password": "demo secret value"', '"password": [redacted]'],
  ])('masks sensitive assignment %s', (input, expected) => {
    expect(sanitizeResultDeliveryText(input, 200)).toBe(expected)
  })

  it('masks raw exception stack lines and host absolute paths', () => {
    const stack = [
      'Error: request failed',
      '    at handler (/home/demo/app/server.js:42:7)',
      '    at async run (/srv/demo/app/index.js:10:3)',
      '    at /var/demo/lib.js:1:1',
    ].join('\n')
    const output = sanitizeResultDeliveryText(stack, 500)
    expect(output).toContain('Error: request failed')
    expect(output).toContain('[stack]')
    expect(output).not.toContain('/home/demo')
    expect(output).not.toContain('/srv/demo')
    expect(output).not.toContain('/var/demo')
    expect(output).not.toContain('handler')
  })

  it.each(['/vol1/demo/data/file.txt', '/home/demo/app/config.json', '/srv/demo/app/index.js', '/var/log/demo/app.log'])(
    'masks host absolute path %s',
    (path) => {
      expect(sanitizeResultDeliveryText(`目录 ${path} 已处理`, 200)).toBe('目录 [path] 已处理')
    },
  )

  it('does not damage ordinary https URLs', () => {
    const url = 'https://host/path?x=1'
    expect(sanitizeResultDeliveryText(url, 200)).toBe(url)
    expect(sanitizeProgressText(url, 200)).toBe(url)
    expect(sanitizeOpenVikingSummary(url)).toBe(url)
  })

  it('truncates after redaction', () => {
    expect(sanitizeResultDeliveryText('abcdefghij', 4)).toBe('abcd')
    expect(sanitizeResultDeliveryText(`Prefix ${openAiKey} suffix`, 300)).not.toContain(openAiKey)
  })
})

describe('sanitizeProgressText', () => {
  it('keeps strict command and path redaction semantics', () => {
    expect(sanitizeProgressText('执行 `ls -la /vol1/demo` 完成', 100)).toBe('执行 [command] 完成')
    expect(sanitizeProgressText('/home/demo/app.log 已写入', 100)).toBe('[path] 已写入')
    expect(sanitizeProgressText('token=demo-value 已完成', 100)).toBe('token=[redacted] 已完成')
    expect(sanitizeProgressText(`key ${openAiKey}`, 100)).toBe('key [redacted]')
    expect(sanitizeProgressText(`Bearer ${bearerToken}`, 100)).toBe('Bearer [redacted]')
  })

  it('truncates to max after sanitizing', () => {
    expect(sanitizeProgressText('abcdefghij', 3)).toBe('abc')
  })
})

describe('sanitizeOpenVikingSummary', () => {
  it('folds whitespace, trims, and redacts paths and credentials', () => {
    expect(sanitizeOpenVikingSummary('  token=demo-value   at /vol1/demo/file.txt  '))
      .toBe('token=[redacted] at [path]')
    expect(sanitizeOpenVikingSummary(`Bearer ${bearerToken}`)).toBe('Bearer [redacted]')
    expect(sanitizeOpenVikingSummary(`key ${openAiKey}`)).toBe('key [redacted]')
  })
})

describe('redactSecretsAndPaths', () => {
  it('keeps line structure and inline code while redacting secrets and paths', () => {
    const output = redactSecretsAndPaths('a  `nas-2`\n  /home/demo/x token=demo-value')
    expect(output).toContain('a  `nas-2`')
    expect(output).toContain('\n')
    expect(output).toContain('[path]')
    expect(output).toContain('token=[redacted]')
  })
})
