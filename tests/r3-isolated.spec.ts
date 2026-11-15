/**
 * R3 隔离宿主纵向链（L2）：真实桥 → 真实通道宿主 → 原账本 → direct 任务轮 → ArtifactPort →
 * 唯一 Outbox → 桥 sendRouterFile → 模拟 OneBot upload_private_file → file_action_ack。
 *
 * 宿主进程真实运行并单次原子发布 done.json；本 spec 校验其运行绑定（stage/nonce）与链上每一环的
 * 事实（不以 helper 返回值自证）。角色轮的 RC2 agent loop 机制由 R2 既有隔离证据覆盖；真实 QQ
 * 送达 NOT_RUN（file_action_ack 只是渠道文件动作确认层级）。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

const dirs: string[] = []
afterAll(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

const HERE = new URL('.', import.meta.url).pathname
const HOST = join(HERE, 'fixtures', 'myfish-r3-isolated-host.mjs')

interface HostDone {
  ok: boolean
  error?: string
  final: boolean
  stage: string
  nonce: string
  revision: string
  net_audit: { blocked: number; audit_path: string }
  tickets_created: number
  worker_launches: number
  assignment_mode: string | null
  direct_budget: { dispatches: number; toolMs: number; tokens?: number } | null
  brain_decide_executions: number
  manifest_publication: string | null
  manifest_entries: { name: string; bytes: number; sha256: string }[]
  file_receipt_status: string | null
  file_delivery_state: string | null
  file_confirmation: { level: string; channel_message_id?: string } | null
  attempt_detail: { phase: string; outcome?: string; confirmation?: { level: string; file_id?: string } }[]
  upload_actions: { action: string; name?: string; has_file_path: boolean }[]
  notice_closed_schema_ok: boolean
  notice_has_no_body: boolean
  guard_refusals: { foreign_tool: number; changed_args: number }
  staging_left: number
  text_sends: number
}

describe('R3 isolated vertical chain (real bridge, real ledger, real ArtifactPort, one Outbox)', () => {
  it('[RT24-L2] authenticated private input → direct owner → sealed report → one artifact intent → file_action_ack', async () => {
    const runDir = mkdtempSync(join(tmpdir(), 'r3-isolated-run-'))
    const stateDir = mkdtempSync(join(tmpdir(), 'r3-isolated-state-'))
    dirs.push(runDir, stateDir)
    // 运行绑定：nonce 由本测试写入，宿主必须原样回显，旧遗留 done 不可能冒充本次结果
    const nonce = `r3-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`
    writeFileSync(join(runDir, 'host-r3-expected.json'), JSON.stringify({ nonce, stage: 'r3', revision: 'r3-spec' }))
    const child = spawn(process.execPath, [HOST], {
      env: { ...process.env, MYFISH_STATE_DIR: stateDir, MYFISH_RUN_DIR: runDir, MYFISH_ONEBOT_PORT: '6812', MYFISH_NET_AUDIT: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stderr = ''
    child.stderr?.on('data', chunk => { stderr += String(chunk) })
    const exit = await new Promise<{ code: number | null; signal: string | null }>(resolvePromise => {
      const timer = setTimeout(() => { child.kill('SIGKILL') }, 60_000)
      child.on('close', (code, signal) => { clearTimeout(timer); resolvePromise({ code, signal }) })
    })
    const donePath = join(runDir, 'host-r3-done.json')
    expect(existsSync(donePath), `host done.json missing; stderr: ${stderr.slice(0, 400)}`).toBe(true)
    const done = JSON.parse(readFileSync(donePath, 'utf8')) as HostDone
    // 单次原子最终发布 + 运行绑定
    expect(done.final).toBe(true)
    expect(done.stage).toBe('r3')
    expect(done.nonce).toBe(nonce)
    if (!done.ok) throw new Error(`host chain failed: ${done.error ?? ''}`)
    expect(done.ok).toBe(true)
    expect(done.net_audit.blocked).toBe(0)
    // 主链：一张票、direct 模式、Worker 启动数 0、直接预算真实记账
    expect(done.tickets_created).toBe(1)
    expect(done.assignment_mode).toBe('direct')
    expect(done.worker_launches).toBe(0)
    expect(done.direct_budget?.dispatches).toBeGreaterThan(0)
    expect(done.brain_decide_executions).toBe(1)
    // 封存与交付：manifest ready、单一 Markdown 包、唯一的 Outbox 文件 intent
    expect(done.manifest_publication).toBe('ready')
    expect(done.manifest_entries.length).toBeGreaterThan(0)
    expect(done.file_receipt_status).toBe('sent')
    expect(done.file_delivery_state).toBe('sent')
    expect(done.file_confirmation?.level).toBe('file_action_ack')
    // attempt 证据：resolved/confirmed 且绑定真实 file_id
    const attempt = done.attempt_detail.at(-1)
    expect(attempt?.phase).toBe('resolved')
    expect(attempt?.outcome).toBe('confirmed')
    expect(attempt?.confirmation?.level).toBe('file_action_ack')
    expect(attempt?.confirmation?.file_id).toBe('MOCK-FILE-1')
    // 渠道动作：恰好一次 upload_private_file，携带中性文件名与封存路径（不进对话文本）
    expect(done.upload_actions).toHaveLength(1)
    expect(done.upload_actions[0]!.action).toBe('upload_private_file')
    expect(done.upload_actions[0]!.name).toMatch(/^task-[0-9a-f]+-r1\.md$/)
    expect(done.upload_actions[0]!.has_file_path).toBe(true)

    // 任务通知走闭 schema，且不携带文档正文；发送计数为 0（文件不是 assistant 文本）
    expect(done.notice_closed_schema_ok).toBe(true)
    expect(done.notice_has_no_body).toBe(true)
    expect(done.text_sends).toBe(0)
    // guard 负例在真实 profile guard 上发生：外工具与参数漂移都被拒
    expect(done.guard_refusals.foreign_tool).toBe(1)
    expect(done.guard_refusals.changed_args).toBe(1)
    // 终态发送后 staging 副本释放
    expect(done.staging_left).toBe(0)
    expect(exit.code).toBe(0)
  }, 90_000)
})
