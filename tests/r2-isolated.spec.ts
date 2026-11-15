/**
 * UT18/UT19 的真实隔离宿主证据（stage r2）：启动 `tests/fixtures/myfish-isolated-host.mjs --stage r2`，
 * 让它在真实 RC2 agent loop（fake LLM）里创建角色、跑一轮模型请求，并把可观察量写进 run/host-r2-done.json。
 *
 * 本测试只读该文件与它产出的 trace；不自己实现角色装配，也不用 mock 顶替。
 * 远端批次里 runtime/core 路径由批次布局推导；本地演练可用 MYFISH_RUNTIME_NODE_MODULES / MYFISH_CORE_ROOT 覆盖。
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, readFileSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..')
const batchRoot = resolve(repoRoot, '../..')
const runtimeModules = process.env.MYFISH_RUNTIME_NODE_MODULES ?? join(batchRoot, 'runtime/node_modules')
/**
 * F04 步2：同阶段 core 选址。默认从本 SA 树所处的阶段目录推导兄弟 core——batch 布局里候选树在 `src/`、
 * 基线树在 `baseline/`，各自的 `dsh-my-fish` 是同一阶段的 core；工作区演练时即仓库根的兄弟产品仓。
 * 显式 MYFISH_CORE_ROOT 覆盖保留，但必须位于同一阶段目录且构建产物存在：跨阶段取产物会串改证据，
 * 缺构建产物则清晰失败，绝不借另一阶段的产物凑数。
 */
function stageCoreRoot(stageParent: string, override: string | undefined): string {
  const coreRoot = resolve(override ?? join(stageParent, 'dsh-my-fish'))
  if (override !== undefined && dirname(coreRoot) !== resolve(stageParent)) {
    throw new Error(`MYFISH_CORE_ROOT override ${coreRoot} is outside this stage (${resolve(stageParent)}); a cross-stage core would mix baseline and candidate evidence`)
  }
  const built = join(coreRoot, 'lib/index.js')
  if (!existsSync(built)) throw new Error(`same-stage core build output missing: ${built} (build THIS stage's core first; never borrow another stage's products)`)
  return coreRoot
}
const coreRoot = stageCoreRoot(dirname(repoRoot), process.env.MYFISH_CORE_ROOT)

interface HostDone {
  ok?: boolean
  stage?: string
  /** 运行绑定（fixture 回显 host-r2-expected.json）：校验器用它拒绝上一候选遗留/外来运行的结果。 */
  nonce?: string
  revision?: string
  error?: string
  /** 最终完成标识：fixture 只在主链（与 R2 角色链）全部完成后发布一次；缺它就不是最终结果。 */
  final?: boolean
  role_chain_complete?: boolean
  role_setup_order?: string[]
  dialogue_output?: string
  brain_handle?: { role?: string; generation?: number; snapshot_revision?: string; profile_hash?: string }
  role_handle?: { role?: string; generation?: number; snapshot_revision?: string; profile_hash?: string }
  model_request?: { provider?: string; model?: string; system_has_dialogue_section?: boolean; tools?: string[] }
  worker_request_tools?: string[]
  worker_tool_call_ran?: boolean
  guard_live_probe?: { allowed_while_live?: boolean; denied_after_terminal?: boolean; denied_foreign_tool?: boolean; denied_changed_args?: boolean }
  probe_budget?: { race_allowed?: number; race_budget_refusals?: number; tool_delta_during_probes?: number }
  tool_executions?: Record<string, number>
  post_terminal_execution?: { attempted?: boolean; executions_before?: number; executions_after?: number; denied?: boolean }
  worker_tool_call_denied_after_terminal?: boolean
  approval_path?: { accepted?: boolean; second_consume?: string; cross_ticket?: string; stale_epoch?: string; durable_reconsume?: string }
  profile_tools?: { dialogue?: string[]; brain?: string[]; worker?: string[]; unknown?: string[] }
  transient_reply_orchestrator_tools_absent?: boolean
  fenced_current_undefined?: boolean
  next_generation_key_differs?: boolean
  next_generation_same_snapshot?: boolean
  ack_receipt_status?: string
  ack_text?: string
  net_audit?: { blocked?: number }
}

/**
 * F04 步1（诊断，不改安全逻辑）：一次宿主运行的原始观测。runHost 把它原样落到批次证据树，
 * 校验失败时把首个异常、退出状态、进程输出与证据路径一起抛出，不再由缺字段制造一串误导性断言。
 */
interface HostSpawnObservation {
  /** spawnSync.error 的可序列化摘要（spawn 失败或 ETIMEDOUT）。 */
  error: string | null
  signal: string | null
  status: number | null
  timedOut: boolean
  /** 供失败消息展示的进程输出尾巴（不属于 done 结构）。 */
  stdoutTail?: string
  stderrTail?: string
}

/** 提取可安全展示/落盘的错误文本：去控制字符、限长（done.error 与进程输出都不是机密，但可能是巨量栈）。 */
function sanitize(text: string | undefined | null, max = 2000): string {
  const cleaned = String(text ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ')
  return cleaned.length > max ? `${cleaned.slice(0, max)}…[truncated ${cleaned.length - max} chars]` : cleaned
}

type HostRunVerdict = { ok: true; done: HostDone } | { ok: false; reason: string; detail: string }

/**
 * F04 步1 的纯校验：真实 runHost 与下面的合成输入负例共用这一个入口。顺序即因果顺序——
 * 先进程/超时，再 done 存在性/可解析性，再运行绑定，再 ok，再 final 最终标识，最后 ok=true 时的
 * 角色结果结构，这样 done.error（宿主自己写的首个异常）不会被更早的通用失败遮住。
 */
function validateHostRun(input: {
  spawn: HostSpawnObservation
  doneText: string | undefined
  expectedStage: string
  expectedNonce: string
  expectedRevision: string
}): HostRunVerdict {
  const { spawn, doneText, expectedStage, expectedNonce, expectedRevision } = input
  const exit = `exit=${spawn.status} signal=${spawn.signal}${spawn.timedOut ? ' (timed out)' : ''}`
  if (spawn.timedOut) return { ok: false, reason: 'host-timeout', detail: `host was killed by SIGTERM after the spawn timeout; ${exit}` }
  if (spawn.error !== null) return { ok: false, reason: 'spawn-error', detail: `spawn failed: ${spawn.error}; ${exit}` }
  if (spawn.signal !== null) return { ok: false, reason: 'host-signalled', detail: `host was terminated by ${spawn.signal} before exiting; ${exit}` }
  if (spawn.status === null) return { ok: false, reason: 'no-exit-status', detail: 'host exited without a status, signal or spawn error' }
  if (doneText === undefined || doneText === '') {
    return { ok: false, reason: 'no-done', detail: `host produced no done.json; ${exit}` }
  }
  let parsed: unknown
  try { parsed = JSON.parse(doneText) } catch (error) {
    return { ok: false, reason: 'done-unparsable', detail: `done.json is not JSON: ${sanitize(String((error as Error)?.message))}; ${exit}; done head: ${sanitize(doneText, 400)}` }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'done-unparsable', detail: `done.json is not an object; ${exit}; done head: ${sanitize(doneText, 400)}` }
  }
  const done = parsed as HostDone
  if (done.stage !== expectedStage) {
    return { ok: false, reason: 'stage-mismatch', detail: `done.json stage ${sanitize(String(done.stage))} != expected ${expectedStage} (stale or foreign run); ${exit}` }
  }
  if (done.nonce !== expectedNonce) {
    return { ok: false, reason: 'nonce-mismatch', detail: `done.json nonce ${sanitize(String(done.nonce))} != expected ${expectedNonce} (stale or foreign run); ${exit}` }
  }
  if (done.revision !== expectedRevision) {
    return { ok: false, reason: 'revision-mismatch', detail: `done.json revision ${sanitize(String(done.revision))} != expected ${expectedRevision} (stale or foreign run); ${exit}` }
  }
  if (done.ok !== true) {
    return {
      ok: false, reason: 'host-reported-failure',
      // done.error 是宿主 catch 写下的首个异常：原样（脱敏限长）展示，再附进程输出尾巴。
      detail: `host reported ok=false; first host exception: ${sanitize(done.error)}\n${exit}\nstdout tail: ${sanitize(input.spawn.stdoutTail, 2000)}\nstderr tail: ${sanitize(input.spawn.stderrTail, 2000)}`,
    }
  }
  // 最终完成标识：ok=true 但缺 final 说明这不是最终发布（旧双写契约的“初版成功”），不得采信。
  if (done.final !== true) {
    return { ok: false, reason: 'not-final', detail: `done.json says ok=true but carries no final:true marker (not the final publication); ${exit}` }
  }
  // 自证 ok=true 但进程非零退出：自证与退出状态矛盾，不得当作成功证据（在 done.error 之后查，失败路径不被遮住）。
  if (spawn.status !== 0) {
    return { ok: false, reason: 'nonzero-exit', detail: `done.json says ok=true but the host exited nonzero; ${exit}` }
  }
  // ok=true 也必须有完整的角色证据结构：超时/异常留下的部分结果在这里被拒绝，而不是当成可用证据。
  // （与 scripts/myfish-r1-r2.mjs 的 acceptHostChainDone/hostChainRoleEvidenceGaps 同一清单，改动须同步。）
  const missing: string[] = []
  if (done.role_chain_complete !== true) missing.push('role_chain_complete')
  if (!Array.isArray(done.role_setup_order) || done.role_setup_order.length === 0) missing.push('role_setup_order[]')
  for (const handle of ['brain_handle', 'role_handle'] as const) {
    const value = done[handle]
    if (value === null || typeof value !== 'object'
      || typeof value.role !== 'string' || typeof value.snapshot_revision !== 'string' || typeof value.profile_hash !== 'string') missing.push(`${handle}{role,snapshot_revision,profile_hash}`)
  }
  if (done.model_request === null || typeof done.model_request !== 'object' || typeof done.model_request.provider !== 'string') missing.push('model_request{provider}')
  const profileTools = done.profile_tools
  if (profileTools === null || typeof profileTools !== 'object'
    || ![...['dialogue', 'brain', 'worker', 'unknown'] as const].every(key => Array.isArray(profileTools[key]))) {
    missing.push('profile_tools{dialogue,brain,worker,unknown}[]')
  }
  if (missing.length > 0) return { ok: false, reason: 'partial-result', detail: `ok=true but the role evidence structure is incomplete (partial/timeout-left result): missing ${missing.join(', ')}; ${exit}` }
  return { ok: true, done }
}

/** 每次宿主运行的证据目录序号（串行单 worker，顺序即 describe 顺序），用于区分同文件里的两次运行。 */
let hostRunCounter = 0

function runHost(): { done: HostDone; dir: string; evidenceDir: string } {
  hostRunCounter += 1
  const dir = mkdtempSync(join(tmpdir(), 'r2-isolated-'))
  const runDir = join(dir, 'run')
  const stateDir = join(dir, 'state')
  mkdirSync(runDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(join(dir, 'logs'), { recursive: true })
  const expected = { stage: 'r2', nonce: 'r2-spec-nonce', revision: 'r2-spec' }
  writeFileSync(join(runDir, 'host-r2-expected.json'), JSON.stringify(expected))
  const startedAt = new Date().toISOString()
  const result = spawnSync('/usr/bin/node', [
    '--experimental-strip-types',
    join(here, 'fixtures/myfish-isolated-host.mjs'), '--stage', 'r2',
  ], {
    encoding: 'utf8',
    env: {
      ...process.env,
      MYFISH_STATE_DIR: stateDir,
      MYFISH_RUN_DIR: runDir,
      MYFISH_NET_AUDIT: join(dir, 'logs/net-audit.jsonl'),
      MYFISH_RUNTIME_NODE_MODULES: runtimeModules,
      MYFISH_CORE_ROOT: coreRoot,
      DSH_HOME: join(dir, 'dsh-home'),
    },
    timeout: 180_000,
  })
  const doneText = existsSync(join(runDir, 'host-r2-done.json')) ? readFileSync(join(runDir, 'host-r2-done.json'), 'utf8') : undefined
  const observation: HostSpawnObservation = {
    error: result.error === undefined ? null : sanitize(String((result.error as Error)?.stack ?? result.error)),
    signal: result.signal,
    status: result.status,
    timedOut: result.status === null && result.signal === 'SIGTERM',
  }
  // 证据先落盘、后校验：失败路径（包括 done 缺失/坏 JSON）也必须留下完整原始输出（方案 F04 步1）。
  // 批次布局里 batchRoot/logs 由生命周期脚本持有；本地演练用 MYFISH_ISOLATED_EVIDENCE_DIR 覆盖。
  const evidenceRoot = process.env.MYFISH_ISOLATED_EVIDENCE_DIR ?? join(batchRoot, 'logs/r2-isolated')
  const evidenceDir = join(evidenceRoot, `run-${hostRunCounter}-${startedAt.replace(/[:.]/g, '-')}-${expected.nonce}`)
  let evidenceError: string | undefined
  try {
    mkdirSync(evidenceDir, { recursive: true, mode: 0o700 })
    writeFileSync(join(evidenceDir, 'spawn-stdout.txt'), result.stdout ?? '', { mode: 0o600 })
    writeFileSync(join(evidenceDir, 'spawn-stderr.txt'), result.stderr ?? '', { mode: 0o600 })
    writeFileSync(join(evidenceDir, 'observation.json'), JSON.stringify({
      run: hostRunCounter, started_at: startedAt, finished_at: new Date().toISOString(), expected,
      spawn: { error: observation.error, signal: observation.signal, status: observation.status, timed_out: observation.timedOut },
      core_root: coreRoot, runtime_modules: runtimeModules,
    }, null, 2), { mode: 0o600 })
    if (doneText !== undefined) writeFileSync(join(evidenceDir, 'host-r2-done.json'), doneText, { mode: 0o600 })
    const tracePath = join(runDir, 'host-r2-role-trace.json')
    if (existsSync(tracePath)) copyFileSync(tracePath, join(evidenceDir, 'host-r2-role-trace.json'))
  } catch (error) {
    // 证据写不进去不改变用例成败，但必须在错误消息里可见，不允许静默丢证据。
    evidenceError = String((error as Error)?.message ?? error)
  }
  const verdict = validateHostRun({
    spawn: { ...observation, stdoutTail: result.stdout?.slice(-4000), stderrTail: result.stderr?.slice(-4000) },
    doneText,
    expectedStage: expected.stage, expectedNonce: expected.nonce, expectedRevision: expected.revision,
  })
  if (!verdict.ok) {
    throw new Error(`[${verdict.reason}] ${verdict.detail}\nevidence: ${evidenceDir}${evidenceError === undefined ? '' : ` (evidence write failed: ${sanitize(evidenceError)})`}`)
  }
  if (evidenceError !== undefined) console.warn(`[r2-isolated] evidence write failed (run ${hostRunCounter}): ${sanitize(evidenceError)}`)
  return { done: verdict.done, dir, evidenceDir }
}


describe('R2 isolated host chain (real RC2 roles + fake LLM)', () => {
  const { done } = runHost()

  it('[UT07-POS-01] setup runs before the agent is published, for every role', () => {
    expect(done.ok).toBe(true)
    expect(done.stage).toBe('r2')
    // 最终发布契约：主链与角色链全部完成后一次性发布（final + role_chain_complete），无初版双写
    expect(done.final).toBe(true)
    expect(done.role_chain_complete).toBe(true)
    // Brain / Dialogue / Worker 三个角色都真的被创建（不是同一个角色跑三遍）
    expect(done.brain_handle?.role).toBe('brain')
    expect(done.role_handle?.role).toBe('dialogue')
    expect(done.brain_handle?.profile_hash).not.toBe(done.role_handle?.profile_hash)
    const order = done.role_setup_order ?? []
    expect(order.length).toBeGreaterThanOrEqual(20) // 4 roles × create/setup/setup-done/commit/created
    // 每个角色都必须是 create → setup → setup-done → commit → created，且不能出现"先 created 再 setup"
    const chunks: string[][] = []
    for (const step of order) {
      if (step === 'create') chunks.push([])
      chunks.at(-1)?.push(step)
    }
    for (const chunk of chunks) expect(chunk).toEqual(['create', 'setup', 'setup-done', 'commit', 'created'])
    expect(done.role_handle?.role).toBe('dialogue')
    expect(done.role_handle?.snapshot_revision).toBeTruthy()
    expect(done.role_handle?.profile_hash).toBeTruthy()
  })

  it('[UT08-POS-01] the first model request carries the role prompt and exactly the profile tools', () => {
    const request = done.model_request
    expect(request?.provider).toBe('fake-myfish')
    expect(request?.system_has_dialogue_section).toBe(true)
    expect([...(request?.tools ?? [])].sort()).toEqual([...(done.profile_tools?.dialogue ?? [])].sort())
    // 继承面被 profile 收窄：worker 的可见工具来自同一继承面，且绝不含 dialogue_notice
    for (const name of done.worker_request_tools ?? []) expect((done.profile_tools?.worker ?? []).includes(name)).toBe(true)
    expect(done.worker_request_tools ?? []).not.toContain('dialogue_notice')
  })

  it('[UT18-NEG-01] legacy reply/ack tools are invisible to role agents and the outbox stayed single', () => {
    expect(done.transient_reply_orchestrator_tools_absent).toBe(true)
    // 确认回执的正文就是 Dialogue 角色这一轮的模型输出：角色 → 当前权限 → 唯一 Outbox → 桥 → 回执
    expect(done.dialogue_output).toBeTruthy()
    expect(done.ack_text).toBe(done.dialogue_output)
    expect(done.model_request?.tools ?? []).not.toContain('orchestrator_reply')
    expect(done.model_request?.tools ?? []).not.toContain('orchestrator_ack')
    // 同一次运行里的 r1 段落：确认回执仍由唯一 Outbox 发出，且零被拦截的外网请求
    expect(done.ack_receipt_status).toBe('sent')
    expect(done.net_audit?.blocked).toBe(0)
  })

  it('[UT19-NEG-01] unverified capabilities stay out of every profile', () => {
    expect(done.profile_tools?.unknown ?? ['sentinel']).toEqual([])
    for (const tools of Object.values(done.profile_tools ?? {})) {
      for (const name of tools ?? []) expect(name).not.toMatch(/shell_exec|project_exec|mcp/i)
    }
  })

  it('[UT08-NEG-01] a fenced generation no longer resolves and a new generation is a new session', () => {
    expect(done.fenced_current_undefined).toBe(true)
    expect(done.next_generation_key_differs).toBe(true)
    expect(done.next_generation_same_snapshot).toBe(true)
  })
})

describe('R2 unverified capability defaults', () => {
  const { done } = runHost()

  it('[UT11-POS-02] a real model tool call executes once through the shipped guard, and the guard refuses after terminal', () => {
    // 真实 RC2 工具面：模型的 tool-call 走完 guard → 工具体真的执行了一次（不是只看令牌）
    expect(done.worker_tool_call_ran).toBe(true)
    expect(done.tool_executions?.probe_echo).toBe(1)
    // 终态拒绝的真实证据：通过真实 RC2 agent 再发起一次 probe_echo 工具调用，工具体没有再执行（成功计数保持 1）
    expect(done.post_terminal_execution).toEqual({ attempted: true, executions_before: 1, executions_after: 1, denied: true })
    // 产物里的 installProfile + 同一组实时读取器：放行 → 终态拒绝 / 外部工具拒绝 / 参数漂移拒绝
    expect(done.guard_live_probe).toEqual({
      allowed_while_live: true, denied_after_terminal: true, denied_foreign_tool: true, denied_changed_args: true,
    })
    // F04 步3 预算合同：探针有独立预算基线；并发竞争最后一个额度恰好一放行、一按预算拒绝；
    // 探针/拒绝阶段工具体零增量（探针次数不是真实工具执行）。
    expect(done.probe_budget).toEqual({ race_allowed: 1, race_budget_refusals: 1, tool_delta_during_probes: 0 })
    // 审批：一次性消费 + 跨票重放拒绝（APPROVAL_TICKET_MISMATCH）+ 换代重放拒绝（ASSIGNMENT/EPOCH mismatch）+ 权威账本持久（重启后第二个实例看到已消费）
    expect(done.approval_path?.accepted).toBe(true)
    expect(done.approval_path?.second_consume).toBe('APPROVAL_ALREADY_CONSUMED')
    expect(done.approval_path?.cross_ticket).toBe('APPROVAL_TICKET_MISMATCH')
    expect(done.approval_path?.stale_epoch).toBe('APPROVAL_ASSIGNMENT_MISMATCH')
    expect(done.approval_path?.durable_reconsume).toBe('APPROVAL_ALREADY_CONSUMED')
  })

  it('[UT19-POS-01] every role profile is a subset of what the request actually exposed', () => {
    expect(done.profile_tools?.unknown ?? ['sentinel']).toEqual([])
    const requestTools = [...(done.model_request?.tools ?? [])].sort()
    expect(requestTools.every(name => (done.profile_tools?.dialogue ?? []).includes(name))).toBe(true)
    expect(done.profile_tools?.brain ?? []).not.toContain('orchestrator_reply')
  })
})

/**
 * F04 步1 的 runner 契约（合成输入，无宿主进程）：缺 done、坏 JSON、ok:false、非零退出、超时、
 * 部分结果和错误运行绑定都必须拒绝；成功输入必须字段齐全。这是纯校验器的回归，不代替真实宿主链。
 */
describe('R2 isolated runner validation (synthetic contract)', () => {
  const spawn = (overrides: Partial<HostSpawnObservation> = {}): HostSpawnObservation => ({
    error: null, signal: null, status: 0, timedOut: false, ...overrides,
  })
  const binding = { expectedStage: 'r2', expectedNonce: 'nonce-1', expectedRevision: 'rev-1' }
  /** 一份字段齐全的合法 done：把它逐项破坏，任何一项缺失都必须被拒。 */
  const completeDone = (overrides: Record<string, unknown> = {}): string => JSON.stringify({
    ok: true, final: true, stage: 'r2', nonce: 'nonce-1', revision: 'rev-1', role_chain_complete: true,
    role_setup_order: ['create', 'setup', 'setup-done', 'commit', 'created'],
    brain_handle: { role: 'brain', generation: 1, snapshot_revision: 's1', profile_hash: 'p1' },
    role_handle: { role: 'dialogue', generation: 1, snapshot_revision: 's1', profile_hash: 'p2' },
    model_request: { provider: 'fake-myfish', model: 'fake-model', tools: ['probe_echo'] },
    profile_tools: { dialogue: ['probe_echo'], brain: ['probe_echo'], worker: ['probe_echo'], unknown: [] },
    ...overrides,
  })
  const run = (overrides: { spawn?: Partial<HostSpawnObservation>; doneText?: string | undefined } = {}) =>
    validateHostRun({ spawn: spawn(overrides.spawn), doneText: 'doneText' in overrides ? overrides.doneText : completeDone(), ...binding })

  it('rejects a missing done.json with the exit status in the detail', () => {
    const verdict = run({ doneText: undefined, spawn: { status: 1 } })
    expect(verdict).toMatchObject({ ok: false, reason: 'no-done' })
    expect(verdict.ok === false && verdict.detail).toContain('exit=1')
  })
  it('rejects unparsable done.json and shows its head', () => {
    const verdict = run({ doneText: '{"ok":true,"stage":"r2" truncated' })
    expect(verdict).toMatchObject({ ok: false, reason: 'done-unparsable' })
    expect(verdict.ok === false && verdict.detail).toContain('done head')
  })
  it('rejects a non-object done.json', () => {
    expect(run({ doneText: '[1,2]' })).toMatchObject({ ok: false, reason: 'done-unparsable' })
  })
  it('rejects ok=false and surfaces the host first exception and process output tails', () => {
    const verdict = run({ doneText: completeDone({ ok: false, error: 'Error: HOST_CHAIN_FAILED at fixture' }), spawn: { status: 1, stdoutTail: 'partial stdout', stderrTail: 'HOST_CHAIN_FAILED' } })
    expect(verdict).toMatchObject({ ok: false, reason: 'host-reported-failure' })
    expect(verdict.ok === false && verdict.detail).toContain('HOST_CHAIN_FAILED at fixture')
    expect(verdict.ok === false && verdict.detail).toContain('exit=1')
    expect(verdict.ok === false && verdict.detail).toContain('HOST_CHAIN_FAILED')
  })
  it('rejects a nonzero exit without a failure verdict being mistaken for success', () => {
    // ok:true 但退出码非零：宿主进程自证与退出状态矛盾，一律拒绝。
    expect(run({ spawn: { status: 2 } })).toMatchObject({ ok: false, reason: 'nonzero-exit' })
  })
  it('rejects a killed host (timeout and foreign signal)', () => {
    expect(run({ spawn: { status: null, signal: 'SIGTERM', timedOut: true } })).toMatchObject({ ok: false, reason: 'host-timeout' })
    expect(run({ spawn: { status: null, signal: 'SIGKILL', timedOut: false } })).toMatchObject({ ok: false, reason: 'host-signalled' })
    expect(run({ spawn: { status: null, signal: null } })).toMatchObject({ ok: false, reason: 'no-exit-status' })
  })
  it('rejects spawn errors before reading any done', () => {
    expect(run({ spawn: { error: 'spawnSync ENOENT', status: null } })).toMatchObject({ ok: false, reason: 'spawn-error' })
  })
  it('rejects foreign run bindings (stage, nonce, revision)', () => {
    expect(run({ doneText: completeDone({ stage: 'r1' }) })).toMatchObject({ ok: false, reason: 'stage-mismatch' })
    expect(run({ doneText: completeDone({ nonce: 'other-run' }) })).toMatchObject({ ok: false, reason: 'nonce-mismatch' })
    expect(run({ doneText: completeDone({ revision: 'other-rev' }) })).toMatchObject({ ok: false, reason: 'revision-mismatch' })
  })
  it('rejects an ok=true result without the final publication marker', () => {
    expect(run({ doneText: completeDone({ final: false }) })).toMatchObject({ ok: false, reason: 'not-final' })
    expect(run({ doneText: completeDone({ final: undefined }) })).toMatchObject({ ok: false, reason: 'not-final' })
  })
  it('rejects an ok=true partial result missing required role evidence', () => {
    // role_chain_complete 缺失：主链可能已完成但角色链未结束（旧双写契约的初版结果），必须拒绝
    expect(run({ doneText: completeDone({ role_chain_complete: false }) })).toMatchObject({ ok: false, reason: 'partial-result' })
    expect(run({ doneText: completeDone({ role_setup_order: [] }) })).toMatchObject({ ok: false, reason: 'partial-result' })
    expect(run({ doneText: completeDone({ brain_handle: undefined }) })).toMatchObject({ ok: false, reason: 'partial-result' })
    expect(run({ doneText: completeDone({ role_handle: { role: 'dialogue' } }) })).toMatchObject({ ok: false, reason: 'partial-result' })
    expect(run({ doneText: completeDone({ model_request: undefined }) })).toMatchObject({ ok: false, reason: 'partial-result' })
    expect(run({ doneText: completeDone({ profile_tools: { dialogue: [] } }) })).toMatchObject({ ok: false, reason: 'partial-result' })
  })
  it('accepts a complete successful done', () => {
    const verdict = run()
    expect(verdict.ok).toBe(true)
    expect(verdict.ok && verdict.done.model_request?.provider).toBe('fake-myfish')
  })
})

/**
 * F04 步2 的选址契约（合成布局，无宿主进程）：baseline 与 src 两种批次布局都推导同阶段兄弟 core；
 * 跨阶段覆盖（baseline 树指向候选 core）被拒绝；缺构建产物清晰失败，不借别处产物凑数。
 */
describe('same-stage core root derivation (F04 step 2 contract)', () => {
  it('derives the sibling core for both batch layouts (baseline and src)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stage-layouts-'))
    try {
      for (const stage of ['baseline', 'src']) {
        mkdirSync(join(dir, stage, 'dsh-my-fish/lib'), { recursive: true })
        writeFileSync(join(dir, stage, 'dsh-my-fish/lib/index.js'), 'export {}')
      }
      expect(stageCoreRoot(join(dir, 'baseline'), undefined)).toBe(resolve(join(dir, 'baseline/dsh-my-fish')))
      expect(stageCoreRoot(join(dir, 'src'), undefined)).toBe(resolve(join(dir, 'src/dsh-my-fish')))
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
  it('rejects a cross-stage override and keeps same-stage overrides', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stage-override-'))
    try {
      mkdirSync(join(dir, 'src/dsh-my-fish/lib'), { recursive: true })
      writeFileSync(join(dir, 'src/dsh-my-fish/lib/index.js'), 'export {}')
      const candidate = join(dir, 'src/dsh-my-fish')
      // baseline 树显式指向候选 core：跨阶段，拒绝（不串证据）。
      expect(() => stageCoreRoot(join(dir, 'baseline'), candidate)).toThrow(/outside this stage/)
      expect(stageCoreRoot(join(dir, 'src'), candidate)).toBe(resolve(candidate))
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
  it('fails clearly when the same-stage core build output is missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stage-missing-'))
    try {
      expect(() => stageCoreRoot(dir, undefined)).toThrow(/build output missing/)
      mkdirSync(join(dir, 'dsh-my-fish/lib'), { recursive: true })
      expect(() => stageCoreRoot(dir, undefined)).toThrow(/build output missing/) // 目录在、产物不在：仍然拒绝
      writeFileSync(join(dir, 'dsh-my-fish/lib/index.js'), 'export {}')
      expect(stageCoreRoot(dir, undefined)).toBe(resolve(join(dir, 'dsh-my-fish')))
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})
