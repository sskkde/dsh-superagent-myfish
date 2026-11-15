/**
 * R3 编排器合成自测（详案 §7.3：`node --test scripts/myfish-r3.spec.mjs`）。
 * 全部在临时目录内进行：不发起 SSH/mount/QQ/任何网络请求；verify 只跑冻结清单里的本地 node 脚本。
 * 这些是**工具自测**，不是产品测试，不计入任何 RT/S/A/G 断言。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BATCH_RE, evidenceRoot, main, OrchestrationError, validateCommandManifest, validateRemoteAuthorization } from './myfish-r3.mjs'

const TOOL = dirname(fileURLToPath(import.meta.url))

/** One hermetic workspace: a fresh cwd whose `.verification/r3` exists, with a plan, an authorization and node scripts. */
function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'myfish-r3-spec-'))
  t.after(() => { process.chdir(TOOL); rmSync(root, { recursive: true, force: true }) })
  mkdirSync(join(root, '.verification', 'r3'), { recursive: true })
  const plan = join(root, 'plan.md'); writeFileSync(plan, '# plan\n')
  const authorization = join(root, 'authorization.md'); writeFileSync(authorization, 'authorized\n')
  const okScript = join(root, 'ok.mjs'); writeFileSync(okScript, 'process.exit(0)\n')
  const failScript = join(root, 'fail.mjs'); writeFileSync(failScript, 'process.exit(3)\n')
  const sources = join(root, 'src-root'); mkdirSync(sources); writeFileSync(join(sources, 'a.txt'), 'a\n')
  const batch = `r3-20261115T000000Z-${Math.random().toString(16).slice(2, 10).padEnd(8, '0')}`
  const previous = process.cwd()
  process.chdir(root)
  return { root, plan, authorization, okScript, failScript, sources, batch, previous }
}

const freezeOptions = (ws, extra = []) => ['freeze', '--batch', ws.batch, '--plan', ws.plan, '--authorization', ws.authorization, ...extra]

const commandManifest = ws => JSON.stringify([
  { id: 'green', stage: 'candidate', argv: ['node', ws.okScript], cwd: ws.root, timeout_ms: 10_000, heap_mib: 128 },
  { id: 'red', stage: 'baseline', argv: ['node', ws.failScript], cwd: ws.root, timeout_ms: 10_000 },
  { id: 'green-base', stage: 'baseline', argv: ['node', ws.okScript], cwd: ws.root, timeout_ms: 10_000 },
])

test('batch and evidence-root validation is strict', t => {
  const ws = workspace(t)
  assert.ok(BATCH_RE.test('r3-20261115T000000Z-4a7ce19f')) // shape sanity
  assert.throws(() => evidenceRoot('r3-bad'), error => error instanceof OrchestrationError && error.code === 'BATCH_INVALID')
  assert.throws(() => main(['freeze', '--batch', 'not-a-batch']), error => error.code === 'BATCH_INVALID')
  // A different --evidence value is refused even when the batch id is valid.
  assert.throws(() => main(['freeze', '--batch', ws.batch, '--plan', ws.plan, '--authorization', ws.authorization, '--evidence', ws.root]),
    error => error.code === 'EVIDENCE_ROOT_INVALID')
})

test('freeze is one-shot, binds plan/authorization hashes, and validates its inputs', t => {
  const ws = workspace(t)
  const manifest = main(freezeOptions(ws, ['--command-manifest', writeTemp(ws, 'commands.json', commandManifest(ws))]))
  assert.equal(manifest.batch, ws.batch)
  assert.equal(manifest.remote.authorized, false)
  assert.equal(manifest.stages.baseline, 'frozen')
  assert.throws(() => main(freezeOptions(ws)), error => error.code === 'FREEZE_EXISTS')
  assert.throws(() => main(['freeze', '--batch', ws.batch, '--plan', join(ws.root, 'missing.md'), '--authorization', ws.authorization]),
    error => error.code === 'INPUT_MISSING')
  assert.throws(() => main(['freeze', '--batch', ws.batch, '--plan', 'plan.md', '--authorization', ws.authorization]),
    error => error.code === 'PATH_NOT_ABSOLUTE')
})

test('preflight re-verifies the frozen hashes and fails closed on drift', t => {
  const ws = workspace(t)
  main(freezeOptions(ws))
  main(['preflight', '--batch', ws.batch])
  const ok = JSON.parse(readFileSync(join('.verification', 'r3', ws.batch, 'results', 'preflight.json'), 'utf8'))
  assert.equal(ok.ok, true)
  // A changed plan invalidates the freeze: preflight fails and records the drift.
  writeFileSync(ws.plan, '# plan, revised\n')
  assert.throws(() => main(['preflight', '--batch', ws.batch]), error => error.code === 'PREFLIGHT_FAILED')
  const drifted = JSON.parse(readFileSync(join('.verification', 'r3', ws.batch, 'results', 'preflight.json'), 'utf8'))
  assert.equal(drifted.ok, false)
})

test('the command manifest refuses anything that is not a plain argv word list', t => {
  assert.throws(() => validateCommandManifest([{ id: 'x', argv: ['sh', '-c', 'rm'], cwd: '/tmp', timeout_ms: 1000 }]),
    error => error.code === 'COMMAND_MANIFEST_INVALID')
  assert.throws(() => validateCommandManifest([{ id: 'x', argv: ['node', 'a;rm'], cwd: '/tmp', timeout_ms: 1000 }]),
    error => error.code === 'COMMAND_MANIFEST_INVALID')
  assert.throws(() => validateCommandManifest([{ id: 'x', argv: ['node'], cwd: '/tmp', timeout_ms: 50 }]),
    error => error.code === 'COMMAND_MANIFEST_INVALID')
  assert.throws(() => validateCommandManifest([{ id: 'a', argv: ['node'] }, { id: 'a', argv: ['node'] }]),
    error => error.code === 'COMMAND_MANIFEST_INVALID')
})

test('prepare and install fail closed without a frozen remote authorization', t => {
  const ws = workspace(t)
  main(freezeOptions(ws))
  assert.throws(() => main(['prepare', '--batch', ws.batch]), error => error.code === 'REMOTE_ACTION_NOT_AUTHORIZED')
  // install also refuses an unsynced stage (that check comes first), and even a synced one without authorization.
  assert.throws(() => main(['install', '--batch', ws.batch, '--stage', 'baseline']), error => error.code === 'STAGE_NOT_SYNCED')
  const fresh = workspace(t)
  main(freezeOptions(fresh, ['--source-root', fresh.sources]))
  main(['sync', '--batch', fresh.batch, '--stage', 'baseline'])
  assert.throws(() => main(['install', '--batch', fresh.batch, '--stage', 'baseline']), error => error.code === 'REMOTE_ACTION_NOT_AUTHORIZED')
})

test('prepare records only against a live remote authorization; an expired one is refused at freeze', t => {
  const ws = workspace(t)
  const expired = writeTemp(ws, 'expired.json', JSON.stringify({ reference: 'R-1', expires_at: '2020-01-01T00:00:00Z' }))
  assert.throws(() => main(freezeOptions(ws, ['--remote-authorization', expired])), error => error.code === 'REMOTE_AUTHORIZATION_EXPIRED')
  assert.throws(() => validateRemoteAuthorization({ reference: '', expires_at: '2030-01-01T00:00:00Z' }),
    error => error.code === 'REMOTE_AUTHORIZATION_INVALID')
  const live = writeTemp(ws, 'live.json', JSON.stringify({ reference: 'R-2026-11-15-01', expires_at: '2030-01-01T00:00:00Z' }))
  main(freezeOptions(ws, ['--remote-authorization', live]))
  const record = main(['prepare', '--batch', ws.batch])
  assert.equal(record.contract.reference, 'R-2026-11-15-01')
  assert.ok(existsSync(join('.verification', 'r3', ws.batch, 'state', 'prepare.json')))
})

test('sync is stage-independent and never overwritable', t => {
  const ws = workspace(t)
  main(freezeOptions(ws, ['--source-root', ws.sources]))
  assert.throws(() => main(['sync', '--batch', ws.batch, '--stage', 'real']), error => error.code === 'STAGE_INVALID')
  main(['sync', '--batch', ws.batch, '--stage', 'baseline'])
  assert.throws(() => main(['sync', '--batch', ws.batch, '--stage', 'baseline']), error => error.code === 'STAGE_ALREADY_SYNCED')
  main(['sync', '--batch', ws.batch, '--stage', 'candidate'])
  const baseline = JSON.parse(readFileSync(join('.verification', 'r3', ws.batch, 'state', 'sync-baseline.json'), 'utf8'))
  assert.equal(baseline.roots[0].files['a.txt'].sha256.length, 64)
  // A freeze without source roots has nothing to sync.
  const bare = workspace(t)
  main(freezeOptions(bare))
  assert.throws(() => main(['sync', '--batch', bare.batch, '--stage', 'baseline']), error => error.code === 'SOURCE_ROOTS_MISSING')
})

test('verify refuses an unsynced stage and drives only the frozen commands, serially', t => {
  const ws = workspace(t)
  main(freezeOptions(ws, ['--source-root', ws.sources, '--command-manifest', writeTemp(ws, 'commands.json', commandManifest(ws))]))
  assert.throws(() => main(['verify', '--batch', ws.batch, '--stage', 'baseline']), error => error.code === 'STAGE_NOT_SYNCED')
  main(['sync', '--batch', ws.batch, '--stage', 'baseline'])
  const result = main(['verify', '--batch', ws.batch, '--stage', 'baseline'])
  assert.equal(result.all_green, false) // the frozen red command fails
  assert.equal(result.records.length, 1) // the failure stops the remaining commands
  assert.equal(result.records[0].id, 'red')
  assert.equal(result.records[0].exit_code, 3)
  main(['sync', '--batch', ws.batch, '--stage', 'candidate'])
  const green = main(['verify', '--batch', ws.batch, '--stage', 'candidate'])
  assert.equal(green.all_green, true)
  assert.equal(green.records[0].exit_code, 0)
  // A stage the manifest knows nothing about refuses instead of inventing a run.
  assert.throws(() => main(['verify', '--batch', ws.batch, '--stage', 'baseline', '--nope']), error => error.code === 'CLI_INVALID')
})

test('install still refuses without authorization even after a sync', t => {
  const ws = workspace(t)
  main(freezeOptions(ws, ['--source-root', ws.sources]))
  main(['sync', '--batch', ws.batch, '--stage', 'baseline'])
  assert.throws(() => main(['install', '--batch', ws.batch, '--stage', 'baseline']), error => error.code === 'REMOTE_ACTION_NOT_AUTHORIZED')
})

test('collect hashes the evidence closure and the gate reads it honestly', t => {
  const ws = workspace(t)
  main(freezeOptions(ws, ['--source-root', ws.sources, '--command-manifest', writeTemp(ws, 'commands.json', commandManifest(ws))]))
  // BLOCKED is a recorded verdict, not an exception: no collect, no verify.
  const blocked = main(['gate', '--batch', ws.batch, '--stage', 'isolated'])
  assert.equal(blocked.verdict, 'BLOCKED')
  main(['sync', '--batch', ws.batch, '--stage', 'baseline'])
  main(['verify', '--batch', ws.batch, '--stage', 'baseline'])
  main(['sync', '--batch', ws.batch, '--stage', 'candidate'])
  main(['verify', '--batch', ws.batch, '--stage', 'candidate'])
  // The baseline run is red: the isolated gate FAILs, never PASSes.
  let gate = main(['gate', '--batch', ws.batch, '--stage', 'isolated'])
  assert.equal(gate.verdict, 'FAIL')
  // Make the frozen red command green (same id, same argv binding via a new batch), then the gate passes.
  const fresh = workspace(t)
  writeFileSync(join(fresh.root, 'fail.mjs'), 'process.exit(0)\n')
  main(freezeOptions(fresh, ['--source-root', fresh.sources, '--command-manifest', writeTemp(fresh, 'commands.json', commandManifest(fresh))]))
  for (const stage of ['baseline', 'candidate']) { main(['sync', '--batch', fresh.batch, '--stage', stage]); main(['verify', '--batch', fresh.batch, '--stage', stage]) }
  main(['collect', '--batch', fresh.batch])
  const isolated = main(['gate', '--batch', fresh.batch, '--stage', 'isolated'])
  assert.equal(isolated.verdict, 'PASS')
  // Anything changed after collect invalidates the closure: BLOCKED, never a stale PASS.
  writeFileSync(join('.verification', 'r3', fresh.batch, 'results', 'verify-candidate.json'), '{"tampered":true}\n')
  gate = main(['gate', '--batch', fresh.batch, '--stage', 'isolated'])
  assert.equal(gate.verdict, 'BLOCKED')
})

test('the real gate stays NOT_RUN without real evidence, and BLOCKED without authorization', t => {
  const ws = workspace(t)
  main(freezeOptions(ws))
  const unauthorized = main(['gate', '--batch', ws.batch, '--stage', 'real']) // BLOCKED (no remote authorization)
  assert.equal(unauthorized.verdict, 'BLOCKED')
  // A new batch for the authorized case (freeze is one-shot).
  const fresh = workspace(t)
  const auth = writeTemp(fresh, 'live.json', JSON.stringify({ reference: 'R-2', expires_at: '2030-01-01T00:00:00Z' }))
  main(freezeOptions(fresh, ['--remote-authorization', auth]))
  main(['collect', '--batch', fresh.batch])
  const real = main(['gate', '--batch', fresh.batch, '--stage', 'real'])
  assert.equal(real.verdict, 'BLOCKED') // collect closure passes, but the real evidence itself...
  assert.equal(real.verdicts.find(item => item.name === 'real_evidence').verdict, 'NOT_RUN')
})

test('the closure gate needs the isolated pass and a recorded cleanup', t => {
  const ws = workspace(t)
  main(freezeOptions(ws, ['--source-root', ws.sources, '--command-manifest', writeTemp(ws, 'commands.json', commandManifest(ws))]))
  for (const stage of ['baseline', 'candidate']) { main(['sync', '--batch', ws.batch, '--stage', stage]); main(['verify', '--batch', ws.batch, '--stage', stage]) }
  // The red baseline fails → isolated FAIL → closure BLOCKED (recorded verdicts, not exceptions).
  const isolated = main(['gate', '--batch', ws.batch, '--stage', 'isolated'])
  assert.equal(isolated.verdict, 'FAIL')
  const closure = main(['gate', '--batch', ws.batch, '--stage', 'closure'])
  assert.equal(closure.verdict, 'BLOCKED')
})

test('cleanup removes only the registered paths and the tmp bucket, keeping the evidence', t => {
  const ws = workspace(t)
  const staging = join(ws.root, '.verification', 'r3', ws.batch, 'staging-demo')
  main(freezeOptions(ws, ['--source-root', ws.sources, '--cleanup-path', staging]))
  mkdirSync(staging, { recursive: true }); writeFileSync(join(staging, 'x.bin'), 'x')
  main(['collect', '--batch', ws.batch])
  const record = main(['cleanup', '--batch', ws.batch])
  assert.ok(record.removed.includes('staging-demo'))
  assert.ok(!existsSync(staging))
  assert.ok(existsSync(join('.verification', 'r3', ws.batch, 'results', 'collect.json')))
  // A cleanup path outside the evidence root is refused at freeze time.
  const fresh = workspace(t)
  assert.throws(() => main(freezeOptions(fresh, ['--cleanup-path', fresh.sources])), error => error.code === 'CLEANUP_PATH_OUTSIDE')
})

test('status reports the batch state without mutating it', t => {
  const ws = workspace(t)
  main(freezeOptions(ws, ['--source-root', ws.sources]))
  const status = main(['status', '--batch', ws.batch])
  assert.equal(status.stages.baseline, 'frozen')
  assert.equal(status.remote.authorized, false)
  assert.equal(status.results['preflight.json'], null)
})

test('the CLI refuses unknown commands and unknown options', t => {
  const ws = workspace(t)
  assert.throws(() => main(['deploy', '--batch', ws.batch]), error => error.code === 'CLI_INVALID')
  assert.throws(() => main(['status', '--batch', ws.batch, '--force']), error => error.code === 'CLI_INVALID')
})

/** Writes a temp file inside the workspace and returns its absolute path. */
function writeTemp(ws, name, text) {
  const path = join(ws.root, name)
  writeFileSync(path, text)
  return path
}
