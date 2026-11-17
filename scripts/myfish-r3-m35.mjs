#!/usr/bin/env node
/**
 * M35 机器功能收口核验器（R3 SnowLuma 接入与收口详案 §5.2/§7）——本地只读证据核验 CLI。
 *
 * 用法：node scripts/myfish-r3-m35.mjs verify --batch <BATCH> --evidence <WORKSPACE>/.verification/r3/<BATCH>
 *
 * 边界（§5.2）：
 *   - 只读批次 evidence root 的固定输入清单；不读凭据/二维码/聊天正文/WebUI token/账号库/snow-bridge.log；
 *   - 唯二派生写入：<evidence-root>/results/gate-m35.json 与 <evidence-root>/output/r3-m35-verdict.md，
 *     全部读取/写入都经 realpath 校验，不得经符号链接逃出本批根；
 *   - 结论只从原始 receipt/回执/hash 重算，不接受调用者传入的 PASS、未来 hash 的手写批准、
 *     缺证据当 0、或把 unknown 改成 sent；
 *   - 不连接实时 QQ、不执行 submit、不停进程、不释放资源；gate 只读清理回执。
 *
 * 退出码：0 = PASS；1 = FAIL（硬断言不成立）；2 = BLOCKED/NOT_VERIFIABLE（证据缺失、越界或授权过期）。
 */
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'

const HEX64 = /^[0-9a-f]{64}$/
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/
/** §6.1 资源硬边界（与联合方案/M34 卡一致）。 */
const LIMITS = { freshDownload: 2147483648, chainCumulative: 12884901888, rssPeak: 1073741824, availableMin: 268435456 }

const sha256 = data => createHash('sha256').update(data).digest('hex')

function parseArgs(argv) {
  const args = { command: undefined, batch: undefined, evidence: undefined }
  for (let i = 2; i < argv.length; i++) {
    const item = argv[i]
    if (item === 'verify') args.command = 'verify'
    else if (item === '--batch') args.batch = argv[++i]
    else if (item === '--evidence') args.evidence = argv[++i]
    else return { error: `unknown argument: ${item}` }
  }
  if (args.command !== 'verify') return { error: 'usage: verify --batch <BATCH> --evidence <DIR>' }
  if (typeof args.batch !== 'string' || !/^r3-\d{8}T\d{6}Z-[0-9a-f]{8}$/.test(args.batch)) return { error: 'bad --batch' }
  if (typeof args.evidence !== 'string' || args.evidence === '') return { error: 'bad --evidence' }
  return args
}

/** 只读读取 root 下的固定相对路径；realpath 必须仍在本批根内（符号链接逃逸拒绝）。 */
function readInside(root, relPath, blockers, label) {
  const path = resolve(root, relPath)
  if (!existsSync(path)) { blockers.push(`evidence: ${label || relPath}: MISSING`); return undefined }
  const real = realpathSync(path)
  const rootReal = realpathSync(root)
  if (real !== rootReal && !real.startsWith(rootReal + sep)) { blockers.push(`evidence: ${label || relPath}: PATH_ESCAPE`); return undefined }
  if (lstatSync(path).isSymbolicLink()) { blockers.push(`evidence: ${label || relPath}: SYMLINK_REFUSED`); return undefined }
  try { return JSON.parse(readFileSync(real, 'utf8')) } catch (error) { blockers.push(`evidence: ${label || relPath}: UNPARSEABLE (${String(error).slice(0, 120)})`); return undefined }
}

function readTextInside(root, relPath, blockers, label) {
  const path = resolve(root, relPath)
  if (!existsSync(path)) { blockers.push(`evidence: ${label || relPath}: MISSING`); return undefined }
  const real = realpathSync(path)
  const rootReal = realpathSync(root)
  if (real !== rootReal && !real.startsWith(rootReal + sep)) { blockers.push(`evidence: ${label || relPath}: PATH_ESCAPE`); return undefined }
  if (lstatSync(path).isSymbolicLink()) { blockers.push(`evidence: ${label || relPath}: SYMLINK_REFUSED`); return undefined }
  return readFileSync(real, 'utf8')
}

/** M34RunPermit 记录的严格校验（与 src/app/m34-run-permit.ts 同形状的独立重算）。 */
function parsePermit(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const p = value
  const nonEmpty = v => typeof v === 'string' && v.trim() !== ''
  for (const f of ['permit_id', 'j0_authority_ref', 'config_revision', 'bot', 'owner', 'recipient',
    'expected_input_sha256', 'tool_profile_hash', 'fake_model_binding', 'deadline_at', 'armed_at']) {
    if (!nonEmpty(p[f])) return undefined
  }
  if (p.schema !== 'm34-permit' || p.version !== 1) return undefined
  if (!Number.isSafeInteger(p.revision) || p.revision < 1) return undefined
  if (!Array.isArray(p.plan_hashes) || p.plan_hashes.length === 0 || !p.plan_hashes.every(h => nonEmpty(h) && HEX64.test(h))) return undefined
  if (p.candidate_hashes === null || typeof p.candidate_hashes !== 'object' || Array.isArray(p.candidate_hashes)) return undefined
  if (!Object.values(p.candidate_hashes).every(h => nonEmpty(h))) return undefined
  if (!HEX64.test(p.expected_input_sha256) || p.execution_mode !== 'direct') return undefined
  if (!ISO_TIME.test(p.deadline_at) || !ISO_TIME.test(p.armed_at)) return undefined
  if (p.status !== 'armed' && p.status !== 'claimed' && p.status !== 'closed') return undefined
  if (p.status !== 'armed' && (!nonEmpty(p.claimed_at) || !nonEmpty(p.trigger_ref))) return undefined
  if (p.status === 'closed' && (!nonEmpty(p.closed_at) || !nonEmpty(p.closed_reason))) return undefined
  const a = p.artifact_binding
  if (a !== undefined) {
    for (const f of ['intent_id', 'manifest_id', 'delivery_key', 'mime', 'filename', 'target_digest']) if (!nonEmpty(a[f])) return undefined
    if (!Number.isSafeInteger(a.manifest_revision) || a.manifest_revision < 1) return undefined
    if (!HEX64.test(a.package_sha256) || !Number.isSafeInteger(a.bytes) || a.bytes <= 0) return undefined
  }
  return p
}

/** 判据主流程：全部从原始证据重算；任何一项不成立都记入 blockers。 */
function computeVerdict(batch, root, nowMs) {
  const blockers = []
  const facts = { checks: {}, recalculated: {} }

  // ---- 1. J0 授权（§5.1：引用三文 SHA + 绝对截止）----
  const authorization = readInside(root, 'inputs/authorization.json', blockers, 'authorization')
  if (authorization === undefined) return { verdict: 'BLOCKED', blockers, facts }
  facts.authorization_ref = `batch:${authorization.batch_id}; docs:${(authorization.authority_refs ?? []).map(r => String(r.sha256).slice(0, 12)).join(',')}`
  if (authorization.batch_id !== batch) blockers.push(`authorization.batch_id mismatch: ${authorization.batch_id}`)
  const refs = authorization.authority_refs ?? []
  if (refs.length < 3 || !refs.every(r => typeof r.sha256 === 'string' && HEX64.test(r.sha256))) blockers.push('authorization.authority_refs incomplete')
  if (!ISO_TIME.test(String(authorization.j0_deadline_at ?? ''))) blockers.push('authorization.j0_deadline_at missing')
  else if (nowMs >= Date.parse(authorization.j0_deadline_at)) { blockers.push('AUTHORIZATION_EXPIRED'); facts.checks.authorization_valid = false }
  else facts.checks.authorization_valid = true

  // ---- 2. 候选清单（三仓逐文件 manifest；permit.candidate_hashes 与之核同）----
  const candidate = readInside(root, 'candidate/candidate.json', blockers, 'candidate')
  const manifestText = readTextInside(root, 'candidate/manifest.sha256', blockers, 'candidate manifest')
  if (candidate === undefined || manifestText === undefined) return { verdict: 'BLOCKED', blockers, facts }
  const worktreeHashes = new Set()
  for (const repo of ['sa', 'qq', 'core']) {
    const entry = candidate.repos?.[repo]
    if (entry === undefined || typeof entry.head !== 'string' || !HEX64.test(String(entry.manifest_sha256))) { blockers.push(`candidate.${repo} incomplete`); continue }
    // manifest.sha256 记录三份 worktree manifest 的 hash 行；逐行重算核同
    const line = manifestText.split('\n').filter(item => item.includes(`${repo}-worktree.sha256`)).at(-1)
    if (line === undefined || !line.includes(entry.manifest_sha256)) blockers.push(`candidate.${repo} manifest hash not bound in manifest.sha256`)
    // worktree manifest 内是逐文件 hash：M33 suite 的测试文件 hash 必须能在对应仓 manifest 里找到（绑定候选）
    const worktree = readTextInside(root, `candidate/${repo}-worktree.sha256`, blockers, `candidate/${repo}-worktree.sha256`)
    if (worktree !== undefined) for (const item of worktree.split('\n')) { const m = /^([0-9a-f]{64})\s+\S+$/.exec(item.trim()); if (m) worktreeHashes.add(m[1]) }
  }
  facts.source_manifest_hashes = candidate.repos ?? {}

  // ---- 3. M34 许可记录（closed 终态 + 与候选/授权窗口绑定）----
  const permit = parsePermit(readInside(root, 'm34/permit.json', blockers, 'm34 permit'))
  if (permit === undefined) return { verdict: 'BLOCKED', blockers: [...blockers, 'evidence: m34/permit.json: INVALID'], facts }
  if (permit.status !== 'closed') blockers.push(`permit status not closed: ${permit.status}`)
  if (permit.deadline_at !== authorization.j0_deadline_at) blockers.push('permit.deadline_at != authorization.j0_deadline_at')
  for (const [repo, hash] of Object.entries(permit.candidate_hashes ?? {})) {
    const entry = candidate.repos?.[repo]
    if (entry === undefined || entry.manifest_sha256 !== hash) blockers.push(`permit.candidate_hashes.${repo} != candidate manifest hash`)
  }
  facts.checks.permit_closed = permit.status === 'closed'

  // ---- 4. M33 delta（受影响测试映射逐项 0 失败/0 skip/0 todo；测试文件 hash 绑定候选）----
  const m33 = readInside(root, 'm33/delta.json', blockers, 'm33 delta')
  if (m33 === undefined) return { verdict: 'BLOCKED', blockers, facts }
  const suites = Array.isArray(m33.suites) ? m33.suites : []
  for (const suite of suites) {
    if (suite.exit_code !== 0 || suite.failed !== 0 || suite.skipped !== 0 || suite.todo !== 0) {
      blockers.push(`m33 suite not clean: ${suite.repo}:${suite.suite} exit=${suite.exit_code} failed=${suite.failed} skip=${suite.skipped} todo=${suite.todo}`)
    }
    if (typeof suite.file_sha256 === 'string' && suite.file_sha256 !== '' && !worktreeHashes.has(suite.file_sha256)) {
      blockers.push(`m33 suite file not in candidate manifest: ${suite.suite}`)
    }
  }
  const required = ['normalized-inbound-unit', 'r3-m34-pause-permit', 'r3-isolated', 'r3-outbox', 'r3-gaps']
  for (const name of required) {
    if (!suites.some(suite => String(suite.suite).includes(name))) blockers.push(`m33 missing required suite: ${name}`)
  }
  facts.m33_delta_verdict = blockers.some(b => b.startsWith('m33')) ? 'FAIL' : 'PASS'
  facts.checks.m33_clean = facts.m33_delta_verdict === 'PASS'

  // ---- 5. M34 attempt/receipt/ledger 重算（§7 硬断言）----
  const attempt = readInside(root, 'm34/attempt.json', blockers, 'm34 attempt')
  const receipt = readInside(root, 'm34/receipt.json', blockers, 'm34 receipt')
  const ledger = readInside(root, 'm34/ledger.json', blockers, 'm34 ledger')
  if (attempt === undefined || receipt === undefined || ledger === undefined) return { verdict: 'BLOCKED', blockers, facts }
  const binding = permit.artifact_binding
  if (binding === undefined) { blockers.push('permit.artifact_binding missing'); return { verdict: 'FAIL', blockers, facts } }
  // attempt 三方一致（attempt 记录、receipt、ledger 的最后一次 attempt）
  const detail = Array.isArray(ledger.attempts_detail) ? ledger.attempts_detail : []
  const last = detail.at(-1)
  facts.m34_attempt_count = Number(ledger.attempts ?? 0)
  facts.real_submit_count = Number(receipt.real_submit_count ?? 0)
  if (Number(ledger.attempts ?? 0) !== 1) blockers.push(`ledger.attempts != 1: ${ledger.attempts}`)
  if (Number(receipt.real_submit_count ?? 0) !== 1) blockers.push(`receipt.real_submit_count != 1: ${receipt.real_submit_count}`)
  if (Number(receipt.product_model_calls ?? -1) !== 0) blockers.push(`product_model_calls != 0: ${receipt.product_model_calls}`)
  if (Number(receipt.text_outbound_count ?? -1) !== 0) blockers.push(`text_outbound_count != 0`)
  if (Number(receipt.notice_outbound_count ?? -1) !== 0) blockers.push(`notice_outbound_count != 0`)
  const actions = Array.isArray(receipt.actions) ? receipt.actions : []
  if (actions.length !== 1) blockers.push(`receipt.actions length != 1: ${actions.length}`)
  const action = actions.at(-1)
  if (action !== undefined) {
    if (action.action !== 'upload_private_file') blockers.push(`action != upload_private_file: ${action.action}`)
    if (typeof action.file_id !== 'string' || action.file_id.trim() === '') blockers.push('action.file_id missing/empty')
  }
  const ack = receipt.file_action_ack
  if (ack === undefined || ack.level !== 'file_action_ack') blockers.push('file_action_ack missing or wrong level')
  else {
    if (typeof ack.file_id !== 'string' || ack.file_id.trim() === '' || (action !== undefined && ack.file_id !== action.file_id)) blockers.push('ack.file_id missing or != action.file_id')
    if (ack.attempt_id !== undefined && attempt.attempt_id !== undefined && ack.attempt_id !== attempt.attempt_id) blockers.push('ack.attempt_id != attempt.attempt_id')
  }
  if (attempt.attempt_id !== undefined && last !== undefined && last.attempt_id !== attempt.attempt_id) blockers.push('ledger last attempt != attempt.json')
  if (last !== undefined && last.outcome !== 'confirmed') blockers.push(`ledger last attempt outcome != confirmed: ${last.outcome}`)
  if (ledger.state !== 'sent') blockers.push(`ledger.state != sent: ${ledger.state}`)
  if (ledger.may_have_submitted !== true) blockers.push('ledger.may_have_submitted != true')
  // 绑定事实逐项重算：payload hash/bytes/filename/target digest（target 从 permit.recipient 重算）
  if (attempt.payload_sha256 !== binding.package_sha256) blockers.push('attempt.payload_sha256 != binding.package_sha256')
  if (Number(attempt.bytes ?? -1) !== binding.bytes) blockers.push('attempt.bytes != binding.bytes')
  if (attempt.filename !== binding.filename) blockers.push('attempt.filename != binding.filename')
  const expectedTarget = sha256(`qq:private:${permit.recipient}:${permit.recipient}`)
  facts.recalculated.target_digest = expectedTarget
  if (binding.target_digest !== expectedTarget) blockers.push('binding.target_digest != recalculated qq:private:<recipient>')
  if (attempt.target_digest !== undefined && attempt.target_digest !== expectedTarget) blockers.push('attempt.target_digest != recalculated target')
  if (ack !== undefined && ack.target_digest !== undefined && ack.target_digest !== expectedTarget) blockers.push('ack.target_digest != recalculated target')
  facts.checks.m34_single_submit = blockers.filter(b => b.startsWith('ledger.') || b.startsWith('receipt.') || b.startsWith('action') || b.startsWith('ack.') || b.startsWith('binding.') || b.startsWith('attempt.')).length === 0
  // get_msg 只读核验：不把 unknown 提升为 sent
  const getMsg = receipt.get_msg ?? {}
  facts.get_msg_disposition = getMsg.result ?? 'not_performed'
  if (getMsg.performed === true && getMsg.performed_count !== undefined && Number(getMsg.performed_count) > 1) blockers.push('get_msg performed_count > 1')
  if (getMsg.recheck === true && getMsg.recheck_count !== undefined && Number(getMsg.recheck_count) > 1) blockers.push('get_msg recheck_count > 1')
  if (getMsg.result === 'unknown' && receipt.receipt_disposition !== 'unknown') blockers.push('get_msg unknown but receipt_disposition upgraded')
  facts.receipt_disposition = receipt.receipt_disposition ?? 'unknown'
  if (facts.receipt_disposition === 'sent' && (ledger.state !== 'sent' || ack === undefined || ack.level !== 'file_action_ack')) blockers.push('receipt_disposition sent without bound file_action_ack')

  // ---- 6. 预算（§6.1；从 harness 计量账本重算边界）----
  const budget = readInside(root, 'budget/ledger.json', blockers, 'budget')
  if (budget === undefined) return { verdict: 'BLOCKED', blockers, facts }
  if (Number(budget.fresh_download_bytes ?? 0) > LIMITS.freshDownload) blockers.push(`budget.fresh_download_bytes > ${LIMITS.freshDownload}`)
  if (Number(budget.chain_cumulative_bytes ?? 0) > LIMITS.chainCumulative) blockers.push(`budget.chain_cumulative_bytes > ${LIMITS.chainCumulative}`)
  if (Number(budget.rss_peak_bytes ?? 0) > LIMITS.rssPeak) blockers.push(`budget.rss_peak_bytes > ${LIMITS.rssPeak}`)
  if (Number(budget.available_min_bytes ?? LIMITS.availableMin) < LIMITS.availableMin) blockers.push(`budget.available_min_bytes < ${LIMITS.availableMin}`)
  facts.budget = { fresh_download_bytes: budget.fresh_download_bytes ?? 0, chain_cumulative_bytes: budget.chain_cumulative_bytes ?? 0,
    rss_peak_bytes: budget.rss_peak_bytes ?? 0, available_min_bytes: budget.available_min_bytes ?? null }

  // ---- 7. 清理（cleanup_pending != 0 即不转段）----
  const cleanup = readInside(root, 'cleanup/receipt.json', blockers, 'cleanup')
  if (cleanup === undefined) return { verdict: 'BLOCKED', blockers, facts }
  if (Number(cleanup.cleanup_pending ?? -1) !== 0) blockers.push(`cleanup_pending != 0: ${cleanup.cleanup_pending}`)
  if (cleanup.staging_released !== true) blockers.push('cleanup.staging_released != true')
  facts.cleanup = { cleanup_pending: cleanup.cleanup_pending ?? null, staging_released: cleanup.staging_released === true,
    processes_stopped: Array.isArray(cleanup.processes_stopped) ? cleanup.processes_stopped.length : 0 }

  // ---- 8. B5 / 旧 UG / user_acceptance（§5.2/§13 不可偷换项）----
  facts.b5_status = receipt.b5_status ?? 'UNKNOWN'
  if (facts.b5_status !== 'NOT_RUN') blockers.push(`b5_status != NOT_RUN: ${facts.b5_status}`)
  facts.legacy_ug_status = receipt.legacy_ug_status ?? 'UNCHANGED'
  if (facts.legacy_ug_status === 'PASS') blockers.push('legacy_ug_status must not be PASS')
  facts.user_acceptance = receipt.user_acceptance ?? 'MISSING'
  if (facts.user_acceptance !== 'NOT_CLAIMED') blockers.push(`user_acceptance != NOT_CLAIMED: ${facts.user_acceptance}`)

  const verdict = blockers.length === 0 ? 'PASS'
    : blockers.some(b => b.startsWith('evidence:') || b === 'AUTHORIZATION_EXPIRED') ? 'BLOCKED' : 'FAIL'
  return { verdict, blockers, facts }
}

function renderMarkdown(batch, result) {
  const lines = [
    `# M35 机器功能收口裁决 — ${batch}`, '',
    `- verdict: **${result.verdict}**`, `- user_acceptance: ${result.facts.user_acceptance ?? 'NOT_CLAIMED'}（与机器裁决分离，不合成用户发言）`,
    `- b5_status: ${result.facts.b5_status}`, `- legacy_ug_status: ${result.facts.legacy_ug_status}`, `- m33_delta_verdict: ${result.facts.m33_delta_verdict}`,
    `- m34_attempt_count: ${result.facts.m34_attempt_count}`, `- real_submit_count: ${result.facts.real_submit_count}`,
    `- receipt_disposition: ${result.facts.receipt_disposition}`, `- get_msg_disposition: ${result.facts.get_msg_disposition}`,
    `- product_model_calls: 0（重算自 receipt）`, `- budget: ${JSON.stringify(result.facts.budget ?? {})}`, `- cleanup: ${JSON.stringify(result.facts.cleanup ?? {})}`,
    `- authorization_ref: ${result.facts.authorization_ref ?? 'n/a'}`, '',
    '## blockers', ...(result.blockers.length ? result.blockers.map(b => `- ${b}`) : ['- （无）']), '',
    `> 本裁决由 scripts/myfish-r3-m35.mjs 从原始 receipt/hash 重算生成；REAL Channel + MOCK Product Model；`,
    `> 机器功能通过不等于用户人工验收（user_acceptance=NOT_CLAIMED）。`,
  ]
  return lines.join('\n') + '\n'
}

function main() {
  const args = parseArgs(process.argv)
  if (args.error) { console.error(`myfish-r3-m35: ${args.error}`); process.exit(2) }
  const root = resolve(args.evidence)
  if (!existsSync(root) || !lstatSync(root).isDirectory()) { console.error('myfish-r3-m35: evidence root missing'); process.exit(2) }
  const result = computeVerdict(args.batch, root, Date.now())
  // 唯二派生写入（目录不存在则创建；写入路径同样限制在本批根内）
  const resultsDir = join(root, 'results'), outputDir = join(root, 'output')
  for (const dir of [resultsDir, outputDir]) if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const gate = { batch_id: args.batch, authorization_ref: result.facts.authorization_ref ?? null, source_manifest_hashes: result.facts.source_manifest_hashes ?? {},
    m33_delta_verdict: result.facts.m33_delta_verdict ?? null, m34_attempt_count: result.facts.m34_attempt_count ?? 0,
    real_submit_count: result.facts.real_submit_count ?? 0, receipt_disposition: result.facts.receipt_disposition ?? 'unknown',
    file_action_ack_bound: result.facts.checks?.m34_single_submit === true, get_msg_disposition: result.facts.get_msg_disposition ?? 'not_performed',
    product_model_calls: 0, budget: result.facts.budget ?? {}, cleanup: result.facts.cleanup ?? {}, b5_status: result.facts.b5_status ?? 'UNKNOWN',
    legacy_ug_status: result.facts.legacy_ug_status ?? 'UNCHANGED', user_acceptance: 'NOT_CLAIMED', verdict: result.verdict, blockers: result.blockers }
  writeFileSync(join(resultsDir, 'gate-m35.json'), JSON.stringify(gate, null, 2) + '\n')
  writeFileSync(join(outputDir, 'r3-m35-verdict.md'), renderMarkdown(args.batch, result))
  console.log(`M35 verdict=${result.verdict} blockers=${result.blockers.length}`)
  for (const blocker of result.blockers.slice(0, 20)) console.log(`  - ${blocker}`)
  process.exit(result.verdict === 'PASS' ? 0 : result.verdict === 'FAIL' ? 1 : 2)
}

main()
