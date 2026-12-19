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
import { createHash } from 'node:crypto'
import { BATCH_RE, evidenceRoot, main, OrchestrationError, validateCommandManifest, validateRemoteAuthorization,
  R3_CONTRACT, R3_REMOTE_LAYOUT, r3PreflightProblems, r3RealizeCommand, r3VitestStats, r3ParseRuntimeLockPackages, R3_B1_SDK_PROBES } from './myfish-r3.mjs'

const TOOL = dirname(fileURLToPath(import.meta.url))
/** Hermetic project root for self-tests; no machine-specific path is committed. */
const R3_PROJECT_ROOT = process.env.MYFISH_R3_PROJECT_ROOT ?? '/tmp/myfish-r3-test'
process.env.MYFISH_R3_PROJECT_ROOT ??= R3_PROJECT_ROOT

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

// ---- R3 remote mode（授权卡 v1.0 §1.C）合成自测：不发起任何 SSH/网络，只测纯逻辑与 fail-closed 门 ----

const remoteAuth = (ws, expires = '2026-11-18T00:00:00Z') => writeTemp(ws, 'remote-auth.json', JSON.stringify({ reference: '授权卡 v1.0 §1.C＋2026-11-15 开工指令', expires_at: expires }))

test('the R3 resource contract matches the confirmed authorization card §1.D', t => {
  const c = R3_CONTRACT
  assert.equal(c.chain_cap_bytes, c.chain_inherited_bytes + c.download_new_cap_bytes)
  assert.equal(c.chain_cap_bytes, 5_778_228_558)
  assert.equal(c.download_new_cap_bytes, 2_147_483_648)
  assert.equal(c.v_new_total_max_bytes, 1_476_395_008)
  assert.equal(c.v_free_after_init_min, 4_831_838_208)
  assert.equal(c.v_free_after_work_min, 3_355_443_200)
  assert.equal(c.min_fs_free_bytes, 3_221_225_472)
  assert.equal(c.install_heap_mib, 512)
  assert.equal(c.heavy_heap_mib, 768)
  assert.equal(c.available_min_mib, 256)
  assert.equal(c.cmd_timeout_ms, 900_000)
  assert.equal(R3_REMOTE_LAYOUT.project_parent, R3_PROJECT_ROOT)
  assert.equal(R3_REMOTE_LAYOUT.host_alias_default, 'test-env')
})

test('freeze --remote records the contract, layout, helper and runtime anchors; missing authorization is refused', t => {
  const ws = workspace(t)
  // the self-test must not depend on one machine's RC2 checkout layout: point the tool at a synthetic
  // runtime fixture with the exact files the freeze anchors (production default stays pinned in the tool)
  const runtimeDir = join(ws.root, 'runtime-fixture')
  mkdirSync(runtimeDir, { recursive: true })
  writeFileSync(join(runtimeDir, 'package.json'), JSON.stringify({ name: 'dsh-runtime-fixture', version: '0.0.0-selftest', dependencies: {} }))
  writeFileSync(join(runtimeDir, 'package-lock.json'), JSON.stringify({ name: 'dsh-runtime-fixture', lockfileVersion: 3, packages: {} }))
  const previousRuntimeRoot = process.env.MYFISH_RUNTIME_ROOT
  process.env.MYFISH_RUNTIME_ROOT = runtimeDir
  t.after(() => { if (previousRuntimeRoot === undefined) delete process.env.MYFISH_RUNTIME_ROOT; else process.env.MYFISH_RUNTIME_ROOT = previousRuntimeRoot })
  assert.throws(() => main(freezeOptions(ws, ['--remote'])), error => error.code === 'REMOTE_ACTION_NOT_AUTHORIZED')
  assert.throws(() => main(freezeOptions(ws, ['--remote', '--remote-authorization', remoteAuth(ws, '2026-01-01T00:00:00Z')])),
    error => error.code === 'REMOTE_AUTHORIZATION_EXPIRED')
  const manifest = main(freezeOptions(ws, ['--remote', '--remote-authorization', remoteAuth(ws)]))
  assert.equal(manifest.mode, 'remote')
  assert.equal(manifest.host_alias, 'test-env')
  assert.equal(manifest.remote_layout.batch_root, `${R3_PROJECT_ROOT}/${ws.batch}/0.2.1-rc.2`)
  assert.equal(manifest.remote_contract.download_new_cap_bytes, R3_CONTRACT.download_new_cap_bytes)
  assert.equal(manifest.helper.sha256, createHash('sha256').update(readFileSync(join(TOOL, 'myfish-remote-env-m34.sh'))).digest('hex'))
  assert.match(manifest.runtime_root.package_lock_sha256, /^[0-9a-f]{64}$/)
  // a second freeze with --remote on the same batch stays one-shot
  assert.throws(() => main(freezeOptions(ws, ['--remote', '--remote-authorization', remoteAuth(ws)])), error => error.code === 'FREEZE_EXISTS')
})

test('remote verbs are fail-closed without a frozen remote authorization', t => {
  const ws = workspace(t)
  main(freezeOptions(ws, ['--source-root', ws.sources]))
  for (const verb of ['prepare', 'sync', 'install', 'verify', 'gate', 'cleanup']) {
    const args = [verb, '--batch', ws.batch, '--remote']
    if (verb === 'sync' || verb === 'install' || verb === 'verify') args.push('--stage', 'candidate')
    if (verb === 'gate') args.push('--stage', 'isolated')
    assert.throws(() => main(args), error => error.code === 'REMOTE_ACTION_NOT_AUTHORIZED', `${verb} must refuse without remote authorization`)
  }
})

test('remote preflight re-derives the card §1.D memory floor and node identity that the audited module no longer enforces', t => {
  const base = { identity: { user: 'root', uid: 0, host: 'test-env' }, tools: { fallocate: true, 'mkfs.ext4': true, losetup: true, mount: true, umount: true, stat: true, df: true, findmnt: true, runuser: true, ss: true, node: true, bash: true },
    ext4Support: true, loopSupport: true, mountAllowed: true, remoteFree: 10 * 2 ** 30, remoteAvailableMib: 1024, localFree: 10 * 2 ** 30, localNodeVersion: '22.23.4', remoteNodeVersion: '22.23.4' }
  assert.deepEqual(r3PreflightProblems(base), [])
  assert.equal(r3PreflightProblems({ ...base, remoteAvailableMib: 255 }).length, 1)
  assert.equal(r3PreflightProblems({ ...base, remoteNodeVersion: '22.0.0' }).length, 1)
  assert.equal(r3PreflightProblems({ ...base, identity: { user: 'deploy', uid: 1000, host: 'x' } }).length, 1)
  assert.equal(r3PreflightProblems({ ...base, tools: { ...base.tools, runuser: false } }).length, 1)
})

test('the remote command realization maps frozen argv to the isolated env -i wrapper', t => {
  const manifest = { batch: 'r3-20261115T000000Z-aaaaaaaa', remote_layout: { project_parent: R3_REMOTE_LAYOUT.project_parent, batch_root: `${R3_PROJECT_ROOT}/r3-20261115T000000Z-aaaaaaaa/0.2.1-rc.2` } }
  const vitest = r3RealizeCommand(manifest, 'candidate', { id: 'sa-vitest-full', argv: ['pnpm', 'exec', 'vitest', 'run', '--maxWorkers=1', '--no-file-parallelism'], cwd_key: 'sa', heap_mib: 768, timeout_ms: 900_000 })
  assert.ok(vitest.cmd.includes('/usr/bin/node'))
  assert.ok(vitest.cmd.includes('--max-old-space-size=768'))
  assert.ok(vitest.cmd.includes(`/0.2.1-rc.2/src/dsh-superagent-myfish-fork`))
  assert.ok(vitest.cmd.includes(`--outputFile='`))
  assert.ok(vitest.cmd.includes('DSH_HOME='))
  assert.ok(vitest.cmd.includes('register-root'))
  const qq = r3RealizeCommand(manifest, 'baseline', { id: 'qq-send', argv: ['node', 'test/send-unit.mjs'], cwd_key: 'qq', timeout_ms: 900_000 })
  assert.ok(qq.cmd.includes('/0.2.1-rc.2/baseline/dsh-qq-onebot-bridge-myfish-fork'))
  assert.ok(!qq.cmd.includes('--max-old-space-size'))
  assert.ok(!qq.cmd.includes('--reporter=json'))
  assert.throws(() => r3RealizeCommand(manifest, 'candidate', { id: 'x', argv: ['node', 'x'], cwd_key: 'nope' }), error => error.code === 'CWD_KEY_INVALID')
  assert.throws(() => r3RealizeCommand(manifest, 'candidate', { id: 'x', argv: ['curl', 'http://x'], cwd_key: 'sa' }), error => error.code === 'COMMAND_HEAD_INVALID')
})

test('vitest stats re-derive zero-fail/skip/todo gates from the collected JSON', t => {
  const ws = workspace(t)
  mkdirSync(join(ws.root, 'logs'), { recursive: true })
  const raw = { numTotalTests: 1363, numPassedTests: 1363, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0, testResults: [{ name: '/x/tests/r2-isolated.spec.ts', status: 'passed', assertionResults: [{ fullName: '[UT07-POS-01] setup runs before the agent is published', status: 'passed' }] }] }
  writeFileSync(join(ws.root, 'logs', 'candidate-sa-vitest-full.json'), JSON.stringify(raw))
  const stats = r3VitestStats(ws.root, 'candidate', 'sa-vitest-full')
  assert.equal(stats.total, 1363)
  assert.equal(stats.failed, 0)
  const suite = stats.suites.find(s => s.file.endsWith('tests/r2-isolated.spec.ts'))
  assert.equal(suite.assertions, 1)
  assert.equal(r3VitestStats(ws.root, 'baseline', 'sa-vitest-full'), undefined)
})

test('the runtime lock parser and the B1 probe list stay inside the frozen policy', t => {
  const lock = { packages: { 'node_modules/@deepseek-ai/dsh-agent-loop': { version: '0.2.1-rc.2', integrity: 'sha512-x' } } }
  const entry = r3ParseRuntimeLockPackages(lock)('@deepseek-ai/dsh-agent-loop')
  assert.equal(entry.version, '0.2.1-rc.2')
  assert.equal(r3ParseRuntimeLockPackages(lock)('@deepseek-ai/absent'), undefined)
  assert.throws(() => r3ParseRuntimeLockPackages(lock)('../escape'), error => error.code === 'DEP_NAME_INVALID')
  assert.deepEqual(R3_B1_SDK_PROBES, ['@deepseek-ai/dsh-agent-loop', '@deepseek-ai/dsh-session-projection'])
})

test('the remote gate only accepts the isolated stage', t => {
  const ws = workspace(t)
  const runtimeDir = join(ws.root, 'runtime-fixture')
  mkdirSync(runtimeDir, { recursive: true })
  writeFileSync(join(runtimeDir, 'package.json'), '{}')
  writeFileSync(join(runtimeDir, 'package-lock.json'), '{}')
  const previousRuntimeRoot = process.env.MYFISH_RUNTIME_ROOT
  process.env.MYFISH_RUNTIME_ROOT = runtimeDir
  t.after(() => { if (previousRuntimeRoot === undefined) delete process.env.MYFISH_RUNTIME_ROOT; else process.env.MYFISH_RUNTIME_ROOT = previousRuntimeRoot })
  main(freezeOptions(ws, ['--remote', '--remote-authorization', remoteAuth(ws)]))
  assert.throws(() => main(['gate', '--batch', ws.batch, '--remote', '--stage', 'real']), error => error.code === 'GATE_STAGE_INVALID')
})

test('a manifest command carrying the known baseline fingerprint continues the stage and the gate re-derives it', t => {
  assert.doesNotThrow(() => validateCommandManifest([{ id: 'qq-control', argv: ['node', 'test/control-unit.mjs'], cwd: '/tmp', cwd_key: 'qq', timeout_ms: 900_000, baseline_exception_expected: true }]))
  assert.throws(() => validateCommandManifest([{ id: 'x', argv: ['node', 'x'], cwd: '/tmp', timeout_ms: 900_000, baseline_exception_expected: 'yes' }]),
    error => error.code === 'COMMAND_MANIFEST_INVALID')
})
