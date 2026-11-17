/**
 * M35 核验器自测（R3 SnowLuma 详案 §5.2/§7）：本地合成/损坏证据回归。
 * 正控：完整有效合成原件 → PASS、user_acceptance=NOT_CLAIMED、B5=NOT_RUN，且只产生两份根内报告。
 * 负例：缺 receipt、重复 submit、错 hash/target、空 file_id、伪造 ack、不一致 delivery_key、
 * unknown 改 sent、额外通知、预算越界、旧批 ref、过期授权、cleanup_pending、伪造用户验收、
 * 报告路径符号链接逃逸。
 * 运行：node --test scripts/myfish-r3-m35.spec.mjs
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { test } from 'node:test'

const CLI = new URL('./myfish-r3-m35.mjs', import.meta.url).pathname
const sha256 = data => createHash('sha256').update(data).digest('hex')
const BATCH = 'r3-20261117T000334Z-5752bd8b'
const OWNER = '200000001'
const PLAN_HASH = sha256('plan-doc')
const FILE_ID = 'SNOW-FILE-1'
const TARGET_DIGEST = sha256(`qq:private:${OWNER}:${OWNER}`)
const PACKAGE = sha256('package-bytes')
const MANIFEST_SA = sha256('sa-manifest')

const dirs = []
function makeEvidence(overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'm35-evidence-'))
  const deadline = new Date(Date.now() + 3_600_000).toISOString()
  dirs.push(root)
  const write = (rel, value) => { mkdirSync(join(root, dirname(rel)), { recursive: true }); writeFileSync(join(root, rel), JSON.stringify(value, null, 2) + '\n') }
  const saManifestLines = [`0000000000000000000000000000000000000000000000000000000000000000  dsh-superagent-myfish-fork/src/index.ts`,
    `${'0'.repeat(64)}  dsh-superagent-myfish-fork/tests/r3-m34-pause-permit.spec.ts`,
    `${'1'.repeat(64)}  dsh-superagent-myfish-fork/tests/r3-isolated.spec.ts`,
    `${'2'.repeat(64)}  dsh-superagent-myfish-fork/tests/r3-outbox.spec.ts`,
    `${'3'.repeat(64)}  dsh-superagent-myfish-fork/tests/r3-gaps.spec.ts`]
  const saManifest = saManifestLines.join('\n') + '\n'
  mkdirSync(join(root, 'candidate'), { recursive: true })
  writeFileSync(join(root, 'candidate', 'sa-worktree.sha256'), saManifest)
  writeFileSync(join(root, 'candidate', 'qq-worktree.sha256'), 'f'.repeat(64) + '  qq/lib/onebot.js\n')
  writeFileSync(join(root, 'candidate', 'core-worktree.sha256'), 'e'.repeat(64) + '  core/src/index.ts\n')
  const manifestsText = [`${sha256(saManifest)}  candidate/sa-worktree.sha256`, `${sha256('f'.repeat(64) + '  qq/lib/onebot.js\n')}  candidate/qq-worktree.sha256`,
    `${sha256('e'.repeat(64) + '  core/src/index.ts\n')}  candidate/core-worktree.sha256`].join('\n') + '\n'
  writeFileSync(join(root, 'candidate', 'manifest.sha256'), manifestsText)
  const candidate = { repos: { sa: { head: 'f076c4b', manifest_sha256: sha256(saManifest) },
    qq: { head: '2dcdb95', manifest_sha256: sha256('f'.repeat(64) + '  qq/lib/onebot.js\n') },
    core: { head: '65050dc', manifest_sha256: sha256('e'.repeat(64) + '  core/src/index.ts\n') } } }
  write('candidate/candidate.json', candidate)
  write('inputs/authorization.json', { batch_id: BATCH, j0_deadline_at: deadline,
    authority_refs: [{ doc: 'plan', sha256: PLAN_HASH }, { doc: 'r3', sha256: sha256('r3-doc') }, { doc: 'r4', sha256: sha256('r4-doc') }] })
  const permit = { schema: 'm34-permit', version: 1, revision: 9, permit_id: 'permit-m34', j0_authority_ref: 'J0 ref',
    plan_hashes: [PLAN_HASH], candidate_hashes: { sa: sha256(saManifest), qq: sha256('f'.repeat(64) + '  qq/lib/onebot.js\n'), core: sha256('e'.repeat(64) + '  core/src/index.ts\n') },
    config_revision: sha256('config'), bot: '3000000001', owner: OWNER, recipient: OWNER,
    expected_input_sha256: sha256(INPUT_TEXT), execution_mode: 'direct', tool_profile_hash: sha256('profile'),
    fake_model_binding: 'fake-stub', deadline_at: deadline, armed_at: new Date().toISOString(),
    status: 'closed', claimed_at: new Date().toISOString(), trigger_ref: `qq:v1:3000000001:private:${OWNER}:m34-in-1`,
    ticket_ref: 'ticket-1', closed_at: new Date().toISOString(), closed_reason: 'attempt_consumed: sent',
    artifact_binding: { intent_id: 'intent-1', manifest_id: 'manifest-1', manifest_revision: 1, package_sha256: PACKAGE,
      bytes: 128, mime: 'text/markdown', filename: 'myfish-m34-first-send.md', delivery_key: 'intent-1', target_digest: TARGET_DIGEST } }
  write('m34/permit.json', overrides.permit ?? permit)
  write('m34/attempt.json', overrides.attempt ?? { attempt_id: 'attempt-1', intent_id: 'intent-1', ticket_id: 'ticket-1',
    payload_sha256: PACKAGE, bytes: 128, filename: 'myfish-m34-first-send.md', target_digest: TARGET_DIGEST })
  write('m34/ledger.json', overrides.ledger ?? { attempts: 1, may_have_submitted: true, state: 'sent',
    attempts_detail: [{ attempt_id: 'attempt-1', phase: 'resolved', outcome: 'confirmed', target_digest: TARGET_DIGEST,
      confirmation: { level: 'file_action_ack', file_id: FILE_ID } }] })
  write('m34/receipt.json', overrides.receipt ?? { real_submit_count: 1, product_model_calls: 0, text_outbound_count: 0,
    notice_outbound_count: 0, receipt_disposition: 'sent', b5_status: 'NOT_RUN', legacy_ug_status: 'UNCHANGED',
    user_acceptance: 'NOT_CLAIMED', actions: [{ action: 'upload_private_file', file_id: FILE_ID, message_id: '12001' }],
    file_action_ack: { level: 'file_action_ack', file_id: FILE_ID, attempt_id: 'attempt-1', target_digest: TARGET_DIGEST },
    get_msg: { performed: true, performed_count: 1, result: 'confirmed' } })
  write('m33/delta.json', overrides.m33 ?? { suites: [
    { repo: 'qq', suite: 'test/normalized-inbound-unit.mjs', file_sha256: 'f'.repeat(64), exit_code: 0, passed: 55, failed: 0, skipped: 0, todo: 0 },
    { repo: 'sa', suite: 'tests/r3-m34-pause-permit.spec.ts', file_sha256: '0'.repeat(64), exit_code: 0, passed: 9, failed: 0, skipped: 0, todo: 0 },
    { repo: 'sa', suite: 'tests/r3-isolated.spec.ts', file_sha256: '1'.repeat(64), exit_code: 0, passed: 1, failed: 0, skipped: 0, todo: 0 },
    { repo: 'sa', suite: 'tests/r3-outbox.spec.ts', file_sha256: '2'.repeat(64), exit_code: 0, passed: 12, failed: 0, skipped: 0, todo: 0 },
    { repo: 'sa', suite: 'tests/r3-gaps.spec.ts', file_sha256: '3'.repeat(64), exit_code: 0, passed: 13, failed: 0, skipped: 0, todo: 0 }] })
  write('budget/ledger.json', overrides.budget ?? { fresh_download_bytes: 1000, chain_cumulative_bytes: 5363507326,
    rss_peak_bytes: 500_000_000, available_min_bytes: 400_000_000 })
  write('cleanup/receipt.json', overrides.cleanup ?? { cleanup_pending: 0, staging_released: true, processes_stopped: [{ pid: 1 }] })
  return root
}
const INPUT_TEXT = 'M34固定低风险测试输入：请生成一份状态说明文档并发给我。'

function run(root) {
  const result = spawnSync(process.execPath, [CLI, 'verify', '--batch', BATCH, '--evidence', root], { encoding: 'utf8' })
  const gatePath = join(root, 'results', 'gate-m35.json')
  const gate = exists(gatePath) ? JSON.parse(readFileSync(gatePath, 'utf8')) : undefined
  return { code: result.status, stdout: result.stdout, gate }
}
function exists(path) { try { return readFileSync(path, 'utf8').length > 0 } catch { return false } }

test('[M35-POS] 完整有效合成原件 → PASS，user_acceptance=NOT_CLAIMED，B5=NOT_RUN，只写两份根内报告', () => {
  const root = makeEvidence()
  const { code, gate } = run(root)
  assert.equal(code, 0, `stdout: ${run(root).stdout}`)
  assert.equal(gate.verdict, 'PASS')
  assert.equal(gate.user_acceptance, 'NOT_CLAIMED')
  assert.equal(gate.b5_status, 'NOT_RUN')
  assert.equal(gate.m34_attempt_count, 1)
  assert.equal(gate.real_submit_count, 1)
  assert.equal(gate.file_action_ack_bound, true)
  assert.equal(gate.product_model_calls, 0)
  // 唯二派生写入
  assert.ok(exists(join(root, 'results', 'gate-m35.json')))
  assert.ok(exists(join(root, 'output', 'r3-m35-verdict.md')))
  const outside = root + '.out'
  assert.equal(readFileSync(join(root, 'output', 'r3-m35-verdict.md'), 'utf8').includes('NOT_CLAIMED'), true)
  assert.ok(!exists(outside))
})

test('[M35-NEG] 缺 receipt → BLOCKED', () => {
  const root = makeEvidence()
  rmSync(join(root, 'm34', 'receipt.json'))
  const { code, gate } = run(root)
  assert.equal(code, 2)
  assert.equal(gate.verdict, 'BLOCKED')
})

test('[M35-NEG] 重复 submit（real_submit_count=2 / attempts=2）→ FAIL', () => {
  const root = makeEvidence({ receipt: { real_submit_count: 2, actions: [{ action: 'upload_private_file', file_id: FILE_ID }, { action: 'upload_private_file', file_id: 'X' }] } })
  const { code, gate } = run(root)
  assert.equal(code, 1)
  assert.equal(gate.verdict, 'FAIL')
  const root2 = makeEvidence({ ledger: { attempts: 2, may_have_submitted: true, state: 'sent', attempts_detail: [{ attempt_id: 'a1', phase: 'resolved', outcome: 'confirmed' }, { attempt_id: 'a2', phase: 'resolved', outcome: 'confirmed' }] } })
  const second = run(root2)
  assert.equal(second.code, 1)
})

test('[M35-NEG] 错 target digest（绑定与重算不符）→ FAIL', () => {
  const root = makeEvidence({ permit: undefined })
  // 篡改绑定 target
  const permit = JSON.parse(readFileSync(join(root, 'm34', 'permit.json'), 'utf8'))
  permit.artifact_binding.target_digest = sha256('wrong')
  writeFileSync(join(root, 'm34', 'permit.json'), JSON.stringify(permit, null, 2))
  const { code, gate } = run(root)
  assert.equal(code, 1)
  assert.ok(gate.blockers.some(b => b.includes('target_digest')))
})

test('[M35-NEG] 空 file_id → FAIL', () => {
  const root = makeEvidence({ receipt: undefined })
  const receipt = JSON.parse(readFileSync(join(root, 'm34', 'receipt.json'), 'utf8'))
  receipt.actions[0].file_id = ''
  writeFileSync(join(root, 'm34', 'receipt.json'), JSON.stringify(receipt, null, 2))
  const { code, gate } = run(root)
  assert.equal(code, 1)
  assert.ok(gate.blockers.some(b => b.includes('file_id')))
})

test('[M35-NEG] 伪造 ack（level 不是 file_action_ack）→ FAIL', () => {
  const root = makeEvidence({ receipt: undefined })
  const receipt = JSON.parse(readFileSync(join(root, 'm34', 'receipt.json'), 'utf8'))
  receipt.file_action_ack = { level: 'transport-echo', file_id: FILE_ID }
  writeFileSync(join(root, 'm34', 'receipt.json'), JSON.stringify(receipt, null, 2))
  const { code, gate } = run(root)
  assert.equal(code, 1)
  assert.ok(gate.blockers.some(b => b.includes('file_action_ack')))
})

test('[M35-NEG] 绑定 package hash 与 attempt payload 不一致 → FAIL', () => {
  const root = makeEvidence({ attempt: undefined })
  const attempt = JSON.parse(readFileSync(join(root, 'm34', 'attempt.json'), 'utf8'))
  attempt.payload_sha256 = sha256('other-bytes')
  writeFileSync(join(root, 'm34', 'attempt.json'), JSON.stringify(attempt, null, 2))
  const { code, gate } = run(root)
  assert.equal(code, 1)
  assert.ok(gate.blockers.some(b => b.includes('payload_sha256')))
})

test('[M35-NEG] unknown 改 sent（get_msg unknown 但 disposition sent）→ FAIL', () => {
  const root = makeEvidence({ receipt: undefined })
  const receipt = JSON.parse(readFileSync(join(root, 'm34', 'receipt.json'), 'utf8'))
  receipt.get_msg = { performed: true, performed_count: 1, result: 'unknown' }
  receipt.receipt_disposition = 'sent'
  writeFileSync(join(root, 'm34', 'receipt.json'), JSON.stringify(receipt, null, 2))
  const { code, gate } = run(root)
  assert.equal(code, 1)
  assert.ok(gate.blockers.some(b => b.includes('unknown but receipt_disposition upgraded')))
})

test('[M35-NEG] 额外通知（notice_outbound_count>0 / text>0）→ FAIL', () => {
  const root = makeEvidence({ receipt: undefined })
  const receipt = JSON.parse(readFileSync(join(root, 'm34', 'receipt.json'), 'utf8'))
  receipt.notice_outbound_count = 1
  writeFileSync(join(root, 'm34', 'receipt.json'), JSON.stringify(receipt, null, 2))
  assert.equal(run(root).code, 1)
  const root2 = makeEvidence({ receipt: undefined })
  const receipt2 = JSON.parse(readFileSync(join(root2, 'm34', 'receipt.json'), 'utf8'))
  receipt2.text_outbound_count = 1
  writeFileSync(join(root2, 'm34', 'receipt.json'), JSON.stringify(receipt2, null, 2))
  assert.equal(run(root2).code, 1)
})

test('[M35-NEG] 预算越界（fresh download 超 2GiB）→ FAIL', () => {
  const root = makeEvidence({ budget: { fresh_download_bytes: 2147483649, chain_cumulative_bytes: 1000, rss_peak_bytes: 0, available_min_bytes: 400000000 } })
  const { code, gate } = run(root)
  assert.equal(code, 1)
  assert.ok(gate.blockers.some(b => b.includes('fresh_download_bytes')))
})

test('[M35-NEG] cleanup_pending != 0 → FAIL（不转段）', () => {
  const root = makeEvidence({ cleanup: { cleanup_pending: 1, staging_released: true, processes_stopped: [] } })
  const { code, gate } = run(root)
  assert.equal(code, 1)
  assert.ok(gate.blockers.some(b => b.includes('cleanup_pending')))
})

test('[M35-NEG] 伪造用户验收（user_acceptance=approved）→ FAIL', () => {
  const root = makeEvidence({ receipt: undefined })
  const receipt = JSON.parse(readFileSync(join(root, 'm34', 'receipt.json'), 'utf8'))
  receipt.user_acceptance = 'approved'
  writeFileSync(join(root, 'm34', 'receipt.json'), JSON.stringify(receipt, null, 2))
  const { code, gate } = run(root)
  assert.equal(code, 1)
  assert.ok(gate.blockers.some(b => b.includes('user_acceptance')))
})

test('[M35-NEG] 过期授权 → BLOCKED', () => {
  const root = makeEvidence()
  const auth = JSON.parse(readFileSync(join(root, 'inputs', 'authorization.json'), 'utf8'))
  auth.j0_deadline_at = new Date(Date.now() - 1000).toISOString()
  writeFileSync(join(root, 'inputs', 'authorization.json'), JSON.stringify(auth, null, 2))
  const { code, gate } = run(root)
  assert.equal(code, 2)
  assert.ok(gate.blockers.some(b => b.includes('AUTHORIZATION_EXPIRED')))
})

test('[M35-NEG] 旧批 ref（batch_id 不匹配）→ FAIL', () => {
  const root = makeEvidence()
  const auth = JSON.parse(readFileSync(join(root, 'inputs', 'authorization.json'), 'utf8'))
  auth.batch_id = 'r3-20261115T132905Z-af74ca64'
  writeFileSync(join(root, 'inputs', 'authorization.json'), JSON.stringify(auth, null, 2))
  const { code, gate } = run(root)
  assert.equal(code, 1)
  assert.ok(gate.blockers.some(b => b.includes('batch_id')))
})

test('[M35-NEG] B5 非 NOT_RUN → FAIL', () => {
  const root = makeEvidence({ receipt: undefined })
  const receipt = JSON.parse(readFileSync(join(root, 'm34', 'receipt.json'), 'utf8'))
  receipt.b5_status = 'PASS'
  writeFileSync(join(root, 'm34', 'receipt.json'), JSON.stringify(receipt, null, 2))
  const { code, gate } = run(root)
  assert.equal(code, 1)
  assert.ok(gate.blockers.some(b => b.includes('b5_status')))
})

test('[M35-NEG] m33 缺必需 suite / 非 0 失败 → FAIL', () => {
  const root = makeEvidence({ m33: { suites: [{ repo: 'qq', suite: 'test/normalized-inbound-unit.mjs', file_sha256: 'f'.repeat(64), exit_code: 0, passed: 55, failed: 0, skipped: 0, todo: 0 }] } })
  const { code, gate } = run(root)
  assert.equal(code, 1)
  assert.ok(gate.blockers.some(b => b.includes('m33 missing required suite')))
  const root2 = makeEvidence({ m33: { suites: [{ repo: 'sa', suite: 'tests/r3-m34-pause-permit.spec.ts', file_sha256: '0'.repeat(64), exit_code: 0, passed: 8, failed: 1, skipped: 0, todo: 0 },
    { repo: 'sa', suite: 'tests/r3-isolated.spec.ts', file_sha256: '1'.repeat(64), exit_code: 0, passed: 1, failed: 0, skipped: 0, todo: 0 },
    { repo: 'sa', suite: 'tests/r3-outbox.spec.ts', file_sha256: '2'.repeat(64), exit_code: 0, passed: 12, failed: 0, skipped: 0, todo: 0 },
    { repo: 'sa', suite: 'tests/r3-gaps.spec.ts', file_sha256: '3'.repeat(64), exit_code: 0, passed: 13, failed: 0, skipped: 0, todo: 0 }] } })
  const second = run(root2)
  assert.equal(second.code, 1)
  assert.ok(second.gate.blockers.some(b => b.includes('m33 suite not clean')))
})

test('[M35-NEG] permit 与候选 manifest hash 不一致 → FAIL', () => {
  const root = makeEvidence()
  const permit = JSON.parse(readFileSync(join(root, 'm34', 'permit.json'), 'utf8'))
  permit.candidate_hashes.sa = sha256('tampered')
  writeFileSync(join(root, 'm34', 'permit.json'), JSON.stringify(permit, null, 2))
  const { code, gate } = run(root)
  assert.equal(code, 1)
  assert.ok(gate.blockers.some(b => b.includes('candidate_hashes')))
})

test('[M35-NEG] 报告路径符号链接逃逸 → BLOCKED，不写根外文件', () => {
  const root = makeEvidence()
  // m34/attempt.json 指向根外的符号链接：读取路径必须拒绝
  const outside = join(root, '..', `m35-escape-${Date.now()}.json`)
  writeFileSync(outside, JSON.stringify({ attempt_id: 'attempt-1' }))
  rmSync(join(root, 'm34', 'attempt.json'))
  symlinkSync(outside, join(root, 'm34', 'attempt.json'))
  const { code, gate } = run(root)
  assert.equal(code, 2)
  assert.ok(gate.blockers.some(b => b.includes('attempt')))
  rmSync(outside, { force: true })
})

test('[M35-NEG] 输入证据含未知多余文件不影响裁决；permit 未 closed → FAIL', () => {
  const root = makeEvidence()
  writeFileSync(join(root, 'm34', 'stray-notes.txt'), '不该被读取的文件')
  const { code } = run(root)
  assert.equal(code, 0)
  const root2 = makeEvidence()
  const permit = JSON.parse(readFileSync(join(root2, 'm34', 'permit.json'), 'utf8'))
  permit.status = 'claimed'
  writeFileSync(join(root2, 'm34', 'permit.json'), JSON.stringify(permit, null, 2))
  const second = run(root2)
  assert.equal(second.code, 1)
  assert.ok(second.gate.blockers.some(b => b.includes('permit status not closed')))
})

test.after(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
