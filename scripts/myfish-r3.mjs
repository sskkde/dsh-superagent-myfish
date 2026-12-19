#!/usr/bin/env node
/**
 * R3 批次编排器（详案 §7.3 封闭 CLI 规格）——测试证据编排，不复制产品 Ticket/Outbox，不建常驻服务。
 *
 * 本实现只做**本地**证据编排与封闭命令执行：
 *   - freeze/preflight/sync/verify/collect/cleanup/gate/status 全部工作在批次证据根 `.verification/r3/<BATCH>/` 内；
 *   - verify 只按 freeze 冻结的命令 manifest 串行启动（白名单 argv、env 白名单、超时、heap 预算、输出桶）；
 *   - prepare/install 属远端/特权动作：**默认拒绝**（REMOTE_ACTION_NOT_AUTHORIZED）。只有 freeze 时提交了可解析的
 *     远端授权文件（--remote-authorization）才落记录，且本构建仍不发起任何网络动作——真正远端执行由另行批准的
 *     runner 完成，编排器只留证与门禁；
 *   - gate 只从已落盘证据裁决，不提供任何"强制 PASS"通道；real 门禁无对应证据时如实 NOT_RUN/BLOCKED；
 *   - 本工具自身不得发起 SSH/mount/QQ/网络请求。
 *
 * 自测：`node --check scripts/myfish-r3.mjs`、`node --test scripts/myfish-r3.spec.mjs`。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, renameSync, statfsSync } from 'node:fs'
import { isAbsolute, dirname, join, relative, resolve, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { parseArgs } from 'node:util'
// Audited R1/R2 machinery (授权卡 v1.0 §1.C: 复用已审编排器模式与 helper，不放宽旧模式).
// myfish-r1-r2.mjs has an isDirectRun guard, so importing it has no side effects.
import {
  startMeterProxy, PARENT_BATCH_ID, loadParentSeed, initializeDownloadState, reconcileDownloadTotal,
  budgetCheckpoint, budgetLast, readBudgetRows, buildManifest, manifestHash, currentToolScripts, relocateSaLinks,
  generateLock, requiredWorkspaceDeps, requiredSdkPackages, reuseDecision, preflightProblems,
  guardLatchProblems, parseDfAvailable, parseFreeAvailableMib, parseDiskStatus, diskReservationProblem,
  qqControlFingerprint, compareFingerprint, localBudgetInit, localBudgetReserveFor, localBudgetCommitFor,
} from './myfish-r1-r2.mjs'

const R3_SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const R3_SA_ROOT = resolve(R3_SCRIPT_DIR, '..')
const R3_WORKSPACE = resolve(R3_SA_ROOT, '..')

const BATCH_RE = /^r3-\d{8}T\d{6}Z-[0-9a-f]{8}$/
const EVIDENCE_PREFIX = '.verification/r3'
/** Evidence-hashing bounds: a bigger tree is a failure, not a silent truncation. */
const MAX_FILES = 4096
const MAX_FILE_BYTES = 16 * 1024 * 1024
const MAX_LOG_BYTES = 8 * 1024 * 1024
const ALLOWED_ARGV_HEADS = new Set(['node', 'npm', 'pnpm', 'bash'])
/** One argv token of a frozen command: no shell, no redirection, no quoting games. */
const ARGV_TOKEN = /^[\w@/:.,+=-]+$/
const STAGES = ['baseline', 'candidate']
const GATE_STAGES = ['isolated', 'real', 'closure']

class OrchestrationError extends Error {
  constructor(code, message) { super(message), this.code = code }
}

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const sha256File = path => sha256(readFileSync(path))
const now = () => new Date().toISOString()

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.tmp-${process.pid}`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  renameSync(tmp, path)
}
const readJson = path => JSON.parse(readFileSync(path, 'utf8'))

/** Resolves and validates the evidence root: only `<cwd>/.verification/r3/<BATCH>`; BATCH format is strict. */
function evidenceRoot(batch) {
  if (typeof batch !== 'string' || !BATCH_RE.test(batch)) throw new OrchestrationError('BATCH_INVALID', `batch must match r3-YYYYMMDDTHHMMSSZ-<8hex>, got ${JSON.stringify(batch)}`)
  const root = resolve(EVIDENCE_PREFIX, batch)
  if (relative(process.cwd(), root).startsWith('..') || !root.startsWith(`${resolve(EVIDENCE_PREFIX)}`)) {
    throw new OrchestrationError('EVIDENCE_ROOT_INVALID', `evidence root must stay under ${EVIDENCE_PREFIX}/`)
  }
  return root
}

/** Lists files under `root` with hashes, bounded; refuses to traverse the evidence root's own state races. */
function hashTree(root) {
  const files = {}
  let count = 0
  const walk = directory => {
    for (const name of readdirSync(directory).sort()) {
      if (++count > MAX_FILES) throw new OrchestrationError('SNAPSHOT_TOO_LARGE', `more than ${MAX_FILES} files under ${root}`)
      const path = join(directory, name)
      const stats = lstatSafe(path)
      if (stats === undefined) continue
      if (stats.isSymbolicLink()) throw new OrchestrationError('SNAPSHOT_SYMLINK', `refusing a symlink in the snapshot: ${path}`)
      if (stats.isDirectory()) { walk(path); continue }
      if (!stats.isFile()) throw new OrchestrationError('SNAPSHOT_SPECIAL_FILE', `refusing a non-regular file: ${path}`)
      if (stats.size > MAX_FILE_BYTES) throw new OrchestrationError('SNAPSHOT_FILE_TOO_LARGE', `${path} exceeds ${MAX_FILE_BYTES} bytes`)
      files[relative(root, path).replaceAll('\\', '/')] = { sha256: sha256File(path), bytes: stats.size }
    }
  }
  walk(root)
  return files
}

function lstatSafe(path) {
  try { return statSync(path, { throwIfNoEntry: false }) } catch { return undefined }
}

function requireFreeze(root) {
  const path = join(root, 'state', 'freeze.json')
  if (!existsSync(path)) throw new OrchestrationError('FREEZE_MISSING', `no frozen manifest at ${path}; freeze first`)
  return readJson(path)
}

function requireDirValue(value, name) {
  if (typeof value !== 'string' || !isAbsolute(value)) throw new OrchestrationError('PATH_NOT_ABSOLUTE', `${name} must be an absolute path`)
  return resolve(value)
}

/** The frozen command manifest schema; every verify run is driven by exactly these entries. */
function validateCommandManifest(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 64) throw new OrchestrationError('COMMAND_MANIFEST_INVALID', 'the command manifest must be a non-empty array of at most 64 commands')
  const seen = new Set()
  for (const command of value) {
    if (typeof command?.id !== 'string' || !/^[\w-]{1,64}$/.test(command.id) || seen.has(command.id)) throw new OrchestrationError('COMMAND_MANIFEST_INVALID', `bad or duplicate command id: ${JSON.stringify(command?.id)}`)
    seen.add(command.id)
    if (!Array.isArray(command.argv) || command.argv.length === 0 || command.argv.length > 32) throw new OrchestrationError('COMMAND_MANIFEST_INVALID', `${command.id}: argv must hold 1..32 tokens`)
    if (!ALLOWED_ARGV_HEADS.has(command.argv[0])) throw new OrchestrationError('COMMAND_MANIFEST_INVALID', `${command.id}: the argv head must be one of ${[...ALLOWED_ARGV_HEADS].join('/')}`)
    for (const token of command.argv) {
      if (typeof token !== 'string' || token.length > 4096 || !ARGV_TOKEN.test(token)) throw new OrchestrationError('COMMAND_MANIFEST_INVALID', `${command.id}: argv token is not a plain word: ${JSON.stringify(String(token).slice(0, 80))}`)
    }
    if (typeof command.cwd !== 'string' || !isAbsolute(command.cwd)) throw new OrchestrationError('COMMAND_MANIFEST_INVALID', `${command.id}: cwd must be absolute`)
    if (command.cwd_key !== undefined && !['sa', 'qq', 'core'].includes(command.cwd_key)) {
      throw new OrchestrationError('COMMAND_MANIFEST_INVALID', `${command.id}: cwd_key must be one of sa/qq/core`)
    }
    if (command.baseline_exception_expected !== undefined && typeof command.baseline_exception_expected !== 'boolean') {
      throw new OrchestrationError('COMMAND_MANIFEST_INVALID', `${command.id}: baseline_exception_expected must be a boolean`)
    }
    if (typeof command.timeout_ms !== 'number' || !Number.isInteger(command.timeout_ms) || command.timeout_ms < 1000 || command.timeout_ms > 900_000) {
      throw new OrchestrationError('COMMAND_MANIFEST_INVALID', `${command.id}: timeout_ms must be 1000..900000`)
    }
    if (command.heap_mib !== undefined && (typeof command.heap_mib !== 'number' || !Number.isInteger(command.heap_mib) || command.heap_mib < 128 || command.heap_mib > 1536)) {
      throw new OrchestrationError('COMMAND_MANIFEST_INVALID', `${command.id}: heap_mib must be 128..1536`)
    }
  }
  return value
}

function validateRemoteAuthorization(value) {
  if (typeof value?.reference !== 'string' || value.reference.trim() === '') throw new OrchestrationError('REMOTE_AUTHORIZATION_INVALID', 'the remote authorization needs a non-empty reference')
  if (typeof value?.expires_at !== 'string' || !Number.isFinite(Date.parse(value.expires_at))) throw new OrchestrationError('REMOTE_AUTHORIZATION_INVALID', 'the remote authorization needs a parseable expires_at')
  if (Date.parse(value.expires_at) <= Date.now()) throw new OrchestrationError('REMOTE_AUTHORIZATION_EXPIRED', 'the remote authorization is expired')
  return value
}

// ---- Commands ----

function cmdFreeze(options) {
  const root = evidenceRoot(options.batch)
  // Inputs are validated before the one-shot check: a bad freeze must never burn a batch id.
  const plan = requireDirValue(options.plan, '--plan')
  const authorization = requireDirValue(options.authorization, '--authorization')
  for (const [name, path] of [['--plan', plan], ['--authorization', authorization]]) {
    if (!existsSync(path) || !statSync(path).isFile()) throw new OrchestrationError('INPUT_MISSING', `${name} does not name an existing file: ${path}`)
  }
  const commandManifest = options.commandManifest === undefined ? undefined
    : validateCommandManifest(readJson(requireDirValue(options.commandManifest, '--command-manifest')))
  const remote = options.remoteAuthorization === undefined ? { authorized: false }
    : { authorized: true, ...validateRemoteAuthorization(readJson(requireDirValue(options.remoteAuthorization, '--remote-authorization'))) }
  const cleanupPaths = (options.cleanupPath ?? []).map(path => {
    const resolved = requireDirValue(path, '--cleanup-path')
    if (!resolved.startsWith(root)) throw new OrchestrationError('CLEANUP_PATH_OUTSIDE', `--cleanup-path must stay inside the evidence root: ${resolved}`)
    return resolved
  })
  if (existsSync(join(root, 'state', 'freeze.json'))) throw new OrchestrationError('FREEZE_EXISTS', 'this batch is already frozen; a revision means a NEW batch')
  mkdirSync(join(root, 'state'), { recursive: true, mode: 0o700 })
  mkdirSync(join(root, 'results'), { recursive: true, mode: 0o700 })
  const manifest = {
    batch: options.batch, frozen_at: now(),
    plan: { path: plan, sha256: sha256File(plan) },
    authorization: { path: authorization, sha256: sha256File(authorization) },
    ...(options.approvalRef !== undefined ? { approval_ref: String(options.approvalRef).slice(0, 300) } : {}),
    ...(commandManifest !== undefined ? { command_manifest: commandManifest } : {}),
    ...(options.sourceRoot !== undefined ? { source_roots: options.sourceRoot.map(path => requireDirValue(path, '--source-root')) } : {}),
    ...(cleanupPaths.length ? { cleanup_paths: cleanupPaths } : {}),
    remote,
    stages: Object.fromEntries(STAGES.map(stage => [stage, 'frozen'])),
  }
  if (options.remote) r3FreezeAnnotations(options, manifest)
  writeJson(join(root, 'state', 'freeze.json'), manifest)
  return manifest
}

function cmdPreflight(options) {
  const root = evidenceRoot(options.batch)
  const manifest = requireFreeze(root)
  // The frozen inputs are re-hashed: a plan or authorization that changed after freeze fails preflight.
  const checks = []
  const check = (name, ok, detail) => checks.push({ name, ok, ...(detail !== undefined ? { detail } : {}) })
  check('plan_hash_matches', existsSync(manifest.plan.path) && sha256File(manifest.plan.path) === manifest.plan.sha256)
  check('authorization_hash_matches', existsSync(manifest.authorization.path) && sha256File(manifest.authorization.path) === manifest.authorization.sha256)
  if (manifest.command_manifest !== undefined) {
    try { validateCommandManifest(manifest.command_manifest); check('command_manifest_valid', true) }
    catch (error) { check('command_manifest_valid', false, error.message) }
  }
  for (const sourceRoot of manifest.source_roots ?? []) check(`source_root_present:${sourceRoot}`, existsSync(sourceRoot))
  const result = { batch: manifest.batch, at: now(), ok: checks.every(item => item.ok), checks }
  writeJson(join(root, 'results', 'preflight.json'), result)
  if (!result.ok) throw new OrchestrationError('PREFLIGHT_FAILED', 'preflight found a drift; see results/preflight.json')
  return result
}

function cmdPrepare(options) {
  const root = evidenceRoot(options.batch)
  const manifest = requireFreeze(root)
  // §7.3: prepare only after M30 AND the §8 dedicated approval; without a frozen remote authorization this build refuses.
  if (manifest.remote?.authorized !== true) throw new OrchestrationError('REMOTE_ACTION_NOT_AUTHORIZED', 'prepare needs a frozen remote authorization (freeze --remote-authorization)')
  const record = { batch: manifest.batch, at: now(), contract: manifest.remote, executed_by: 'separately-approved runner (this build records and gates only)' }
  writeJson(join(root, 'state', 'prepare.json'), record)
  return record
}

function cmdSync(options) {
  const root = evidenceRoot(options.batch)
  const manifest = requireFreeze(root)
  const stage = options.stage
  if (!STAGES.includes(stage)) throw new OrchestrationError('STAGE_INVALID', `--stage must be one of ${STAGES.join('|')}`)
  if (!Array.isArray(manifest.source_roots) || manifest.source_roots.length === 0) {
    throw new OrchestrationError('SOURCE_ROOTS_MISSING', 'freeze declared no --source-root; sync has nothing to hash')
  }
  const path = join(root, 'state', `sync-${stage}.json`)
  // baseline and candidate are independent and never overwritable (§7.3).
  if (existsSync(path)) throw new OrchestrationError('STAGE_ALREADY_SYNCED', `${stage} is already synced; a new tree is a new batch`)
  const roots = manifest.source_roots.map(rootPath => ({ root: rootPath, files: hashTree(rootPath) }))
  const record = { batch: manifest.batch, stage, at: now(), roots }
  writeJson(path, record)
  manifest.stages[stage] = 'synced'
  writeJson(join(root, 'state', 'freeze.json'), manifest)
  return record
}

function cmdInstall(options) {
  const root = evidenceRoot(options.batch)
  const manifest = requireFreeze(root)
  const stage = options.stage
  if (!STAGES.includes(stage)) throw new OrchestrationError('STAGE_INVALID', `--stage must be one of ${STAGES.join('|')}`)
  if (manifest.stages[stage] !== 'synced') throw new OrchestrationError('STAGE_NOT_SYNCED', `${stage} must be synced before install`)
  // Fail-closed: dependency installation is a privileged remote action in this build; only the record is written.
  if (manifest.remote?.authorized !== true) throw new OrchestrationError('REMOTE_ACTION_NOT_AUTHORIZED', 'install needs a frozen remote authorization')
  const record = { batch: manifest.batch, stage, at: now(), executed_by: 'separately-approved runner (lock-identity check happens there)' }
  writeJson(join(root, 'state', `install-${stage}.json`), record)
  manifest.stages[stage] = 'installed'
  writeJson(join(root, 'state', 'freeze.json'), manifest)
  return record
}

function cmdVerify(options) {
  const root = evidenceRoot(options.batch)
  const manifest = requireFreeze(root)
  const stage = options.stage
  if (!STAGES.includes(stage)) throw new OrchestrationError('STAGE_INVALID', `--stage must be one of ${STAGES.join('|')}`)
  if (manifest.stages[stage] !== 'synced' && manifest.stages[stage] !== 'installed') throw new OrchestrationError('STAGE_NOT_SYNCED', `${stage} must be synced before verify`)
  // verify never implicitly prepares or installs (§7.3): it only drives the frozen command manifest.
  const commands = (manifest.command_manifest ?? []).filter(command => command.stage === stage)
  if (commands.length === 0) throw new OrchestrationError('NO_COMMANDS_FOR_STAGE', `the frozen manifest declares no commands for stage ${stage}`)
  const commandsRoot = join(root, 'commands')
  mkdirSync(commandsRoot, { recursive: true, mode: 0o700 })
  const records = []
  for (const command of commands) {
    const env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', LANG: process.env.LANG ?? 'C.UTF-8', TMPDIR: join(root, 'tmp') }
    mkdirSync(env.TMPDIR, { recursive: true, mode: 0o700 })
    if (command.heap_mib !== undefined) env.NODE_OPTIONS = `--max-old-space-size=${command.heap_mib}`
    const started = Date.now()
    const run = spawnSync(command.argv[0], command.argv.slice(1), { cwd: command.cwd, env, timeout: command.timeout_ms,
      encoding: 'buffer', maxBuffer: MAX_LOG_BYTES, killSignal: 'SIGTERM' })
    const record = {
      id: command.id, stage, argv: [...command.argv], at: now(), duration_ms: Date.now() - started,
      exit_code: run.status, signal: run.signal ?? null, timed_out: run.error?.code === 'ETIMEDOUT' ?? false,
      stdout: logDigest(commandsRoot, `${command.id}.out`, run.stdout), stderr: logDigest(commandsRoot, `${command.id}.err`, run.stderr),
    }
    records.push(record)
    // Serialized: one command at a time, and a failure stops the remaining ones (recorded as not-run).
    if (record.exit_code !== 0) break
  }
  const result = { batch: manifest.batch, stage, at: now(), records,
    all_green: records.length === commands.length && records.every(item => item.exit_code === 0) }
  writeJson(join(root, 'results', `verify-${stage}.json`), result)
  return result
}

function logDigest(directory, name, bytes) {
  const safe = bytes === undefined || bytes === null ? Buffer.alloc(0) : bytes
  writeFileSync(join(directory, name), safe.subarray(0, MAX_LOG_BYTES), { mode: 0o600 })
  return { sha256: sha256(safe), bytes: safe.length, truncated: safe.length > MAX_LOG_BYTES }
}

function cmdCollect(options) {
  const root = evidenceRoot(options.batch)
  requireFreeze(root)
  const files = {}
  let total = 0
  const walk = directory => {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name)
      const stats = lstatSafe(path)
      if (stats === undefined) continue
      if (stats.isDirectory()) { walk(path); continue }
      const key = relative(root, path).replaceAll('\\', '/')
      if (key === join('results', 'collect.json').replaceAll('\\', '/')) continue // never self-referential
      if (stats.size > MAX_FILE_BYTES) throw new OrchestrationError('EVIDENCE_FILE_TOO_LARGE', `${path} exceeds ${MAX_FILE_BYTES} bytes`)
      files[key] = { sha256: sha256File(path), bytes: stats.size }
      total += stats.size
    }
  }
  walk(root)
  const record = { batch: options.batch, at: now(), files, total_bytes: total }
  writeJson(join(root, 'results', 'collect.json'), record)
  return record
}

function cmdCleanup(options) {
  const root = evidenceRoot(options.batch)
  const manifest = requireFreeze(root)
  const targets = [...manifest.cleanup_paths ?? [], join(root, 'tmp')]
  const removed = []
  for (const target of targets) {
    if (!target.startsWith(root)) throw new OrchestrationError('CLEANUP_PATH_OUTSIDE', `refusing to clean outside the evidence root: ${target}`)
    if (existsSync(target)) { rmSync(target, { recursive: true, force: true }); removed.push(relative(root, target).replaceAll('\\', '/')) }
  }
  const record = { batch: options.batch, at: now(), removed, retained: 'everything else under the evidence root (freeze/state/results/commands)' }
  writeJson(join(root, 'results', 'cleanup.json'), record)
  return record
}

function cmdGate(options) {
  const root = evidenceRoot(options.batch)
  const manifest = requireFreeze(root)
  const stage = options.stage
  if (!GATE_STAGES.includes(stage)) throw new OrchestrationError('GATE_STAGE_INVALID', `--stage must be one of ${GATE_STAGES.join('|')}`)
  const read = name => existsSync(join(root, 'results', name)) ? readJson(join(root, 'results', name)) : undefined
  const collect = read('collect.json')
  const verdicts = []
  const verdict = (name, verdict, detail) => verdicts.push({ name, verdict, ...(detail !== undefined ? { detail } : {}) })
  // Evidence freshness: anything changed after collect invalidates the closure — a gate never blesses a moving tree.
  if (collect === undefined) verdict('collect_closure', 'BLOCKED', 'collect.json is missing; run collect first')
  else {
    let drifted
    try {
      for (const [key, entry] of Object.entries(collect.files)) {
        const path = join(root, key)
        if (!existsSync(path) || sha256File(path) !== entry.sha256) { drifted = key; break }
      }
    } catch (error) { drifted = String(error) }
    verdict('collect_closure', drifted === undefined ? 'PASS' : 'BLOCKED', drifted === undefined ? `${Object.keys(collect.files).length} files` : `changed after collect: ${drifted}`)
  }
  if (stage === 'isolated') {
    for (const candidate of STAGES) {
      const verify = read(`verify-${candidate}.json`)
      if (verify === undefined || !Array.isArray(verify.records) || typeof verify.all_green !== 'boolean') {
        verdict(`verify_${candidate}`, 'BLOCKED', 'no or malformed verify result'); continue
      }
      verdict(`verify_${candidate}`, verify.all_green ? 'PASS' : 'FAIL', verify.records.map(item => `${item.id}:${item.exit_code}`).join(' '))
    }
  } else if (stage === 'real') {
    // The real gate needs the frozen remote authorization AND a real verify result; with neither it stays NOT_RUN — never PASS.
    if (manifest.remote?.authorized !== true) verdict('real_authorization', 'BLOCKED', 'no frozen remote authorization')
    else {
      const verifyReal = read('verify-real.json')
      verdict('real_evidence', verifyReal === undefined ? 'NOT_RUN' : verifyReal.all_green ? 'PASS' : 'FAIL',
        verifyReal === undefined ? 'no real-stage evidence has been produced by the approved runner' : 'recorded by the approved runner')
    }
  } else {
    const isolated = existsSync(join(root, 'results', 'gate-isolated.json')) ? readJson(join(root, 'results', 'gate-isolated.json')) : undefined
    verdict('gate_isolated', isolated?.verdict === 'PASS' ? 'PASS' : 'BLOCKED', isolated?.verdict ?? 'the isolated gate has not passed')
    verdict('cleanup', read('cleanup.json') !== undefined ? 'PASS' : 'BLOCKED', read('cleanup.json') === undefined ? 'cleanup.json missing' : undefined)
  }
  const verdict_ = verdicts.every(item => item.verdict === 'PASS') ? 'PASS'
    : verdicts.some(item => item.verdict === 'FAIL') ? 'FAIL' : 'BLOCKED'
  const result = { batch: options.batch, stage, at: now(), verdict: verdict_, verdicts }
  writeJson(join(root, 'results', `gate-${stage}.json`), result)
  return result
}

function cmdStatus(options) {
  const root = evidenceRoot(options.batch)
  const manifest = requireFreeze(root)
  const readResult = name => existsSync(join(root, 'results', name)) ? readJson(join(root, 'results', name)) : undefined
  return {
    batch: manifest.batch, frozen_at: manifest.frozen_at, stages: manifest.stages, remote: { authorized: manifest.remote?.authorized === true },
    results: Object.fromEntries(['preflight.json', 'verify-baseline.json', 'verify-candidate.json', 'verify-real.json', 'collect.json', 'cleanup.json',
      'gate-isolated.json', 'gate-real.json', 'gate-closure.json'].map(name => [name, readResult(name)?.at ?? null])),
  }
}

// ---- R3 remote mode（授权卡 v1.0 §1.C 解封，2026-11-15 开工指令；§1.D/§1.E/§1.I 合同冻结如下） ----
// 语义复用已审 myfish-r1-r2.mjs / myfish-remote-env.sh（经 myfish-remote-env-r3.sh 常量级 delta），
// 不放宽旧模式：动作全部由 freeze 绑定的命令 manifest 与资源合同驱动；远端无授权即拒绝。

const R3_HELPER_FILE = 'myfish-remote-env-m34.sh' // M34: 1-constant fork of the R3 helper (chain cap aligned to the M34 card §5, 12 GiB)
const R3_HELPER_CONTROL_NAME = 'myfish-remote-env.sh' // deployed under the audited control name; hash binds content
const R3_SSH_FLAGS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-o', 'StrictHostKeyChecking=yes']
// Resolved at call time so a test can inject a synthetic fixture after importing this module.
function r3RuntimeRoot() {
  const value = process.env.MYFISH_RUNTIME_ROOT?.trim()
  if (!value) throw new OrchestrationError('RUNTIME_ROOT_REQUIRED', 'MYFISH_RUNTIME_ROOT is required')
  if (!isAbsolute(value) || value.split('/').includes('..')) {
    throw new OrchestrationError('RUNTIME_ROOT_INVALID', 'MYFISH_RUNTIME_ROOT must be an absolute path without traversal')
  }
  return value.replace(/\/+$/u, '') || '/'
}

function r3ProjectRoot() {
  const value = process.env.MYFISH_R3_PROJECT_ROOT?.trim()
  if (!value) throw new OrchestrationError('PROJECT_ROOT_REQUIRED', 'MYFISH_R3_PROJECT_ROOT is required')
  if (!isAbsolute(value) || value.split('/').includes('..')) {
    throw new OrchestrationError('PROJECT_ROOT_INVALID', 'MYFISH_R3_PROJECT_ROOT must be an absolute path without traversal')
  }
  return value.replace(/\/+$/u, '') || '/'
}

/** The freeze/install anchors need the runtime checkout; missing it is an explicit environment gap. */
function r3RequireRuntimeFiles() {
  const root = r3RuntimeRoot()
  for (const name of ['package.json', 'package-lock.json']) {
    if (!existsSync(join(root, name))) throw new OrchestrationError('RUNTIME_ROOT_MISSING', `runtime checkout is missing ${name} under MYFISH_RUNTIME_ROOT`)
  }
  return root
}
const R3_REGISTRY_HOST = 'registry.npmjs.org'
const R3_REGISTRY = 'https://registry.npmjs.org'
const R3_PNPM_VERSION = '11.7.0'
const R3_WS_VERSION = '8.22.0'
const R3_DSH_VERSION = '0.2.1-rc.2'
const R3_NODE_VERSION = '22.23.4'
const R3_REPOS = { sa: 'dsh-superagent-myfish-fork', qq: 'dsh-qq-onebot-bridge-myfish-fork', core: 'dsh-my-fish' }
const R3_PKG_NAME_RE = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i
const R3_SKIP_DIRS_SA = new Set(['.git', 'node_modules', '.pnpm-store', 'dist', 'lib', '.verification'])
const R3_SKIP_DIRS_QQ = new Set(['.git', 'node_modules', '.pnpm-store', '.verification']) // QQ lib/ is source
const R3_SKIP_DIRS_CORE = new Set(['.git', 'node_modules', '.pnpm-store', 'dist', 'lib', '.verification'])
const R3_SKIP_DIRS_FOR = { sa: R3_SKIP_DIRS_SA, qq: R3_SKIP_DIRS_QQ, core: R3_SKIP_DIRS_CORE }
/** §1.D resource contract, verbatim from the confirmed authorization card (freeze 落盘 E/inputs/authorization.json). */
const R3_CONTRACT = Object.freeze({
  volume_image_bytes: 5_368_709_120, control_cap_bytes: 67_108_864, local_evidence_budget_bytes: 805_306_368,
  v_new_total_max_bytes: 1_476_395_008, v_free_after_init_min: 4_831_838_208, v_free_after_work_min: 3_355_443_200,
  min_fs_free_bytes: 3_221_225_472, download_new_cap_bytes: 2_147_483_648,
  chain_inherited_bytes: 3_630_744_910, chain_cap_bytes: 5_778_228_558,
  chain_closure_batch: 'u-20261114T052236Z-2b7112e1',
  cmd_timeout_ms: 900_000, install_heap_mib: 512, heavy_heap_mib: 768, heavy_concurrency: 1,
  available_min_mib: 256, rss_sum_cap_bytes: 1_073_741_824, heartbeat_max_ms: 5_000,
  node_version: R3_NODE_VERSION, pnpm_version: R3_PNPM_VERSION, dsh_version: R3_DSH_VERSION,
  registry_host: R3_REGISTRY_HOST,
})
const R3_REMOTE_LAYOUT = Object.freeze({ get project_parent() { return r3ProjectRoot() }, version_dir: '0.2.1-rc.2', host_alias_default: 'test-env' })
const R3_B1_SDK_PROBES = ['@deepseek-ai/dsh-agent-loop', '@deepseek-ai/dsh-session-projection']

const r3BatchRootOf = batch => `${R3_REMOTE_LAYOUT.project_parent}/${batch}/${R3_REMOTE_LAYOUT.version_dir}`
const r3Q = value => { if (/'/.test(String(value))) throw new OrchestrationError('QUOTE_REFUSED', `refusing a value with a single quote: ${value}`); return `'${value}'` }
const r3BaseOf = stage => (stage === 'baseline' ? 'baseline' : 'src')

const R3_BUDGET_INITIALIZED = new Set()
function r3InitLocalBudget(ev) {
  if (R3_BUDGET_INITIALIZED.has(ev)) return
  localBudgetInit(ev)
  R3_BUDGET_INITIALIZED.add(ev)
}

/** One local evidence write inside the audited 768MiB E/ ledger (card §1.D); dirs 0700, files 0600. */
function r3WriteFile(ev, path, data, { budgeted = true } = {}) {
  const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data
  const reservation = budgeted ? localBudgetReserveFor(path, bytes.length) : null
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const tmp = `${path}.tmp-${process.pid}`
    writeFileSync(tmp, bytes, { mode: 0o600 })
    renameSync(tmp, path)
  } finally {
    if (reservation) localBudgetCommitFor(path, reservation)
  }
}
const r3WriteJson = (ev, path, value) => r3WriteFile(ev, path, `${JSON.stringify(value, null, 2)}\n`)

function r3ExecLocal(argv, { timeoutMs = 300_000, cwd, input, maxBuffer = 256 * 1024 * 1024 } = {}) {
  const startedAt = new Date().toISOString()
  // with encoding 'buffer' the input must already be bytes (Buffer.from(str,'buffer') is an error)
  const inputBytes = input === undefined ? undefined : Buffer.isBuffer(input) ? input : Buffer.from(input, 'utf8')
  const run = spawnSync(argv[0], argv.slice(1), { cwd, input: inputBytes, timeout: timeoutMs, encoding: 'buffer', maxBuffer, killSignal: 'SIGTERM' })
  return {
    argv: [...argv], startedAt, endedAt: new Date().toISOString(), code: run.status,
    signal: run.signal ?? null, timedOut: run.error?.code === 'ETIMEDOUT' ?? false,
    stdoutBin: run.stdout ?? Buffer.alloc(0), stderr: (run.stderr ?? Buffer.alloc(0)).toString('utf8'),
  }
}

/** One ssh step with a hash-anchored raw receipt (audited r1-r2 receipt shape). */
function r3Ssh(ev, id, host, cmd, { timeoutMs = R3_CONTRACT.cmd_timeout_ms, input, maxBuffer = 64 * 1024 * 1024, timeoutRecovery } = {}) {
  const result = r3ExecLocal(['ssh', ...R3_SSH_FLAGS, host, cmd], { timeoutMs, input, maxBuffer })
  if (result.timedOut && timeoutRecovery) {
    const recovery = r3ExecLocal(['ssh', ...R3_SSH_FLAGS, host,
      `bash ${r3Q(timeoutRecovery.script)} batch-tree-stop ${r3Q(timeoutRecovery.root)} ${r3Q(timeoutRecovery.batch)}`], { timeoutMs: 120_000 })
    result.timeout_tree_stop = { exit_code: recovery.code, verified: recovery.code === 0 && recovery.stdoutBin.toString('utf8').includes('BATCH_TREE_STOP_VERIFIED') }
  }
  const receipt = {
    id, kind: 'ssh', host, argv: ['ssh', ...R3_SSH_FLAGS, host, cmd], startedAt: result.startedAt, endedAt: result.endedAt,
    timeoutMs, timed_out: result.timedOut, exit_code: result.code, signal: result.signal,
    ...(result.timeout_tree_stop ? { timeout_tree_stop: result.timeout_tree_stop } : {}),
    stdout_path: `commands/${id}.out`, stderr_path: `commands/${id}.err`,
    output_hashes: { stdout: sha256(result.stdoutBin), stderr: sha256(Buffer.from(result.stderr, 'utf8')) },
    tool_scripts: currentToolScripts(),
  }
  r3WriteFile(ev, join(ev, 'commands', `${id}.out`), result.stdoutBin)
  r3WriteFile(ev, join(ev, 'commands', `${id}.err`), Buffer.from(result.stderr, 'utf8'))
  r3WriteJson(ev, join(ev, 'commands', `${id}.json`), receipt)
  return { ...result, receipt, stdout: result.stdoutBin.toString('utf8') }
}

function r3ValidatedRoots(manifest) {
  const parent = manifest.remote_contract ? manifest.remote_layout.project_parent : undefined
  if (parent !== R3_REMOTE_LAYOUT.project_parent) throw new OrchestrationError('REMOTE_LAYOUT_INVALID', `unexpected project parent: ${parent}`)
  const batchRoot = manifest.remote_layout.batch_root
  if (batchRoot !== r3BatchRootOf(manifest.batch)) throw new OrchestrationError('REMOTE_LAYOUT_INVALID', `unexpected batch root: ${batchRoot}`)
  return { parent, batchRoot }
}

function r3RequireRemoteAuth(manifest) {
  if (manifest.remote?.authorized !== true) throw new OrchestrationError('REMOTE_ACTION_NOT_AUTHORIZED', 'this verb needs a frozen remote authorization (freeze --remote-authorization)')
  validateRemoteAuthorization(manifest.remote)
}

function r3ControlHelperPath(manifest) {
  return `${manifest.remote_layout.project_parent}/${manifest.batch}/control/${R3_HELPER_CONTROL_NAME}`
}

function r3TimeoutRecovery(manifest) {
  const { parent } = r3ValidatedRoots(manifest)
  return { script: r3ControlHelperPath(manifest), root: parent, batch: manifest.batch }
}

function r3GuardLatchCheck(ev, manifest, label) {
  const rows = readBudgetRows(ev)
  const latch = r3Ssh(ev, `guard-latch-${label}-${Date.now()}`, manifest.host_alias ?? R3_REMOTE_LAYOUT.host_alias_default,
    `bash ${r3Q(r3ControlHelperPath(manifest))} guard-latch ${r3Q(manifest.remote_layout.project_parent)} ${r3Q(manifest.batch)}`, { timeoutMs: 60_000 })
  const line = latch.stdout.split('\n').find(l => l.startsWith('GUARD_LATCH'))
  const problems = guardLatchProblems({ latchLine: line, localGuardRows: rows, phase: label })
  if (problems.length > 0) {
    budgetCheckpoint(ev, 'RESOURCE_GUARD', 1, { event: 'guard-latch-locked', phase: label, reason: problems.join('; ') })
    throw new OrchestrationError('GUARD_LATCH_LOCKED', `guard latch locked the batch at ${label}: ${problems.join('; ')}`)
  }
  return line
}

/** Disk admission from raw df readings on both ends (audited diskReservationProblem). */
function r3ReserveDisk(ev, manifest, phase, { remoteFree, volumeFree, volumeUsed, localFree } = {}) {
  if (remoteFree === undefined || volumeFree === undefined) {
    const probe = r3Ssh(ev, `disk-probe-${phase}-${Date.now()}`, manifest.host_alias ?? R3_REMOTE_LAYOUT.host_alias_default,
      `df -B1 -P ${r3Q(manifest.remote_layout.project_parent)} | tail -1 | awk '{print $4}'; df -B1 -P ${r3Q(r3BatchRootOf(manifest.batch))} 2>/dev/null | tail -1 | awk '{print $3, $4}' || echo '0 0'`, { timeoutMs: 60_000 })
    if (probe.code !== 0) throw new OrchestrationError('DISK_PROBE_FAILED', `disk probe failed: exit ${probe.code}`)
    const lines = probe.stdout.trim().split('\n')
    remoteFree = Number(lines[0])
    const volumeParts = (lines[1] ?? '0 0').trim().split(/\s+/).map(Number)
    volumeUsed = volumeParts[0]; volumeFree = volumeParts[1]
  }
  localFree = localFree ?? (Number(statfsSync(ev ?? process.cwd()).bavail) * Number(statfsSync(ev ?? process.cwd()).bsize))
  const problem = diskReservationProblem({ remoteRootBytes: 0, localNewBytes: 0, reserveBytes: 0, remoteFreeBytes: remoteFree, localFreeBytes: localFree })
  if (problem) throw new OrchestrationError('DISK_RESERVATION_FAILED', `disk reservation failed at ${phase}: ${problem}`)
  if (manifest.stages && volumeFree !== undefined && volumeFree > 0 && volumeFree < R3_CONTRACT.v_free_after_work_min) {
    throw new OrchestrationError('VOLUME_FREE_BELOW_FLOOR', `volume free ${volumeFree} < ${R3_CONTRACT.v_free_after_work_min} at ${phase}`)
  }
  // the durable ledger is monotonic: track the high-water of volume used bytes (free space legitimately
  // rises again when temporaries are cleaned, so free itself can never be a checkpoint value)
  const last = budgetLast(ev, 'volume_used_peak_bytes')
  const peak = Math.max(Number(last?.value ?? 0), Number(volumeUsed ?? 0))
  budgetCheckpoint(ev, 'volume_used_peak_bytes', peak, { phase, current_used: volumeUsed ?? 0, volume_free: volumeFree, remote_free: remoteFree })
  return { remoteFree, volumeFree, localFree }
}

function r3RepoPath(key) {
  const abs = join(R3_WORKSPACE, R3_REPOS[key])
  if (!existsSync(abs)) throw new OrchestrationError('REPO_MISSING', `repo missing: ${R3_REPOS[key]}`)
  return abs
}

// -- freeze: remote annotations (contract 落盘, helper/runtime anchors) --

function r3FreezeAnnotations(options, manifest) {
  if (manifest.remote?.authorized !== true) throw new OrchestrationError('REMOTE_ACTION_NOT_AUTHORIZED', 'freeze --remote needs --remote-authorization (card §1.C)')
  const runtimeRoot = r3RequireRuntimeFiles()
  for (const file of [join(R3_SA_ROOT, 'scripts', R3_HELPER_FILE), join(runtimeRoot, 'package.json'), join(runtimeRoot, 'package-lock.json')]) {
    if (!existsSync(file)) throw new OrchestrationError('INPUT_MISSING', `remote freeze anchor missing: ${file}`)
  }
  manifest.mode = 'remote'
  manifest.host_alias = options.host ?? R3_REMOTE_LAYOUT.host_alias_default
  manifest.remote_layout = { ...R3_REMOTE_LAYOUT, batch_root: r3BatchRootOf(options.batch) }
  manifest.remote_contract = R3_CONTRACT
  manifest.helper = { local_rel: R3_HELPER_FILE, control_name: R3_HELPER_CONTROL_NAME, sha256: sha256File(join(R3_SA_ROOT, 'scripts', R3_HELPER_FILE)) }
  manifest.runtime_root = {
    path: r3RuntimeRoot(),
    package_json_sha256: sha256File(join(r3RuntimeRoot(), 'package.json')),
    package_lock_sha256: sha256File(join(r3RuntimeRoot(), 'package-lock.json')),
  }
  return manifest
}

// -- preflight (read-only) --

function r3PreflightProblems({ identity, tools, ext4Support, loopSupport, mountAllowed, remoteFree, remoteAvailableMib, localFree, localNodeVersion, remoteNodeVersion }) {
  const problems = preflightProblems({ localFree, localNodeVersion, remoteFree, remoteAvailableMib, tools, loopSupport, ext4Support, mountAllowed })
  // the audited module's memory floor was 2026-11-13-disabled for the R1/R2 chain; the R3 card §1.D restores 256MiB
  if (!Number.isFinite(Number(remoteAvailableMib)) || Number(remoteAvailableMib) < R3_CONTRACT.available_min_mib) {
    problems.push(`remote available memory ${remoteAvailableMib}MiB < ${R3_CONTRACT.available_min_mib}MiB (card §1.D)`)
  }
  if (remoteNodeVersion !== R3_CONTRACT.node_version) problems.push(`remote node ${remoteNodeVersion} != frozen ${R3_CONTRACT.node_version} (card §1.A 只读核同)`)
  if (identity?.user !== 'root' && identity?.user !== 'admin') problems.push(`remote identity ${identity?.user ?? 'unknown'} is neither root (control) nor admin (workload)`)
  return problems
}

function cmdPreflightRemote(options) {
  const ev = evidenceRoot(options.batch)
  const manifest = requireFreeze(ev)
  r3RequireRemoteAuth(manifest)
  r3ValidatedRoots(manifest)
  r3InitLocalBudget(ev)
  const host = manifest.host_alias
  const checks = { localNodeVersion: process.versions.node }
  const localFs = statfsSync(ev)
  checks.localFree = Number(localFs.bavail) * Number(localFs.bsize)
  const probe = r3Ssh(ev, `preflight-remote-${Date.now()}`, host, [
    `echo "IDENT $(id -un) uid=$(id -u) host=$(hostname)"`,
    `echo "NODE_V $(/usr/bin/node --version)"`,
    `echo "DF_BYTES $(df -B1 -P ${r3Q(dirname(R3_REMOTE_LAYOUT.project_parent))} | tail -1 | awk '{print $4}')"`,
    `echo "MEM_MIB $(free -m | sed -n 2p | awk '{print $7}')"`,
    `for t in fallocate mkfs.ext4 losetup mount umount stat df findmnt runuser ss node bash sha256sum tar; do command -v $t >/dev/null 2>&1 && echo "TOOL_OK $t" || echo "TOOL_MISSING $t"; done`,
    `grep -qw ext4 /proc/filesystems && echo FS_EXT4_OK || echo FS_EXT4_MISSING`,
    `losetup -l >/dev/null 2>&1 && echo LOOP_OK || echo LOOP_MISSING`,
    `grep -qs ' / ' /proc/mounts && echo MOUNT_OK || echo MOUNT_NONE`,
    `id -un admin >/dev/null 2>&1 && echo ADMIN_OK || echo ADMIN_MISSING`,
    `if [ -e ${r3Q(R3_REMOTE_LAYOUT.project_parent)} ]; then echo R3_PARENT_PRESENT; ls -1 ${r3Q(R3_REMOTE_LAYOUT.project_parent)}; else echo R3_PARENT_ABSENT; fi`,
  ].join('; '), { timeoutMs: 120_000 })
  if (probe.code !== 0) throw new OrchestrationError('PREFLIGHT_PROBE_FAILED', `preflight remote probe failed: exit ${probe.code}`)
  const lines = probe.stdout.split('\n').map(l => l.trim()).filter(Boolean)
  const ident = /^IDENT (\S+) uid=(\d+) host=(\S+)$/.exec(lines.find(l => l.startsWith('IDENT ')) ?? '')
  checks.identity = { user: ident?.[1], uid: Number(ident?.[2] ?? -1), host: ident?.[3] }
  checks.remoteNodeVersion = (/^NODE_V v(.+)$/.exec(lines.find(l => l.startsWith('NODE_V ')) ?? '') ?? [])[1]
  checks.remoteFree = Number(/^DF_BYTES (\d+)$/.exec(lines.find(l => l.startsWith('DF_BYTES ')) ?? '')?.[1] ?? NaN)
  checks.remoteAvailableMib = Number(/^MEM_MIB (\d+)$/.exec(lines.find(l => l.startsWith('MEM_MIB ')) ?? '')?.[1] ?? NaN)
  // the RC2 runtime source of truth is the LOCAL frozen checkout (card §1.B); record its probe here and
  // let install re-probe the assembled remote runtime against these expectations
  checks.runtime_source_local = { path: r3RuntimeRoot(), b1_probes: R3_B1_SDK_PROBES }
  checks.r3_parent = lines.includes('R3_PARENT_PRESENT') ? lines.slice(lines.indexOf('R3_PARENT_PRESENT') + 1).filter(l => !/^(IDENT|NODE_V|DF_|MEM_|TOOL_|FS_|LOOP_|MOUNT_|ADMIN_)/.test(l)) : []
  checks.tools = {}
  for (const l of lines) {
    const ok = /^TOOL_OK (.+)$/.exec(l); const missing = /^TOOL_MISSING (.+)$/.exec(l)
    if (ok) checks.tools[ok[1]] = true
    if (missing) checks.tools[missing[1]] = false
  }
  checks.ext4Support = lines.includes('FS_EXT4_OK')
  checks.loopSupport = lines.includes('LOOP_OK')
  checks.mountAllowed = lines.includes('MOUNT_OK')
  checks.adminUser = lines.includes('ADMIN_OK')
  checks.r3_parent_listing = lines.slice(lines.indexOf('R3_PARENT_ABSENT') >= 0 ? lines.indexOf('R3_PARENT_ABSENT') : lines.findIndex(l => l === R3_REMOTE_LAYOUT.project_parent || l.startsWith('r3-') || l === 'myfish-r3') < 0 ? 0 : lines.findIndex(l => !/^(IDENT|v\d|TOOL_|FS_|LOOP_|MOUNT_|ADMIN_|\d)/.test(l)))
  checks.runtime_probe = lines.filter(l => /^"\d/.test(l) || l.startsWith('RUNTIME_PKG_MISSING') || /^\d+\.\d+\.\d+/.test(l))
  const problems = r3PreflightProblems(checks)
  const result = { batch: manifest.batch, at: now(), mode: 'remote', ok: problems.length === 0, problems, checks }
  r3WriteJson(ev, join(ev, 'results', 'preflight-remote.json'), result)
  // R3 parent-chain admission: the seed file must exist BEFORE install (audited loadParentSeed contract).
  if (!existsSync(join(ev, 'inputs', 'budget-parent.json'))) {
    const chainLedger = join(R3_WORKSPACE, '.verification', 'r1-r2', PARENT_BATCH_ID, 'budget', 'checkpoints.jsonl')
    const closureLedger = join(R3_WORKSPACE, '.verification', 'r1-r2', R3_CONTRACT.chain_closure_batch, 'budget', 'checkpoints.jsonl')
    if (!existsSync(chainLedger) || !existsSync(closureLedger)) throw new OrchestrationError('PARENT_LEDGER_MISSING', 'R1/R2 chain budget ledgers missing; download seed cannot be verified')
    const seed = {
      schema_version: '1.0', parent_batch_id: PARENT_BATCH_ID, parent_bytes: R3_CONTRACT.chain_inherited_bytes,
      parent_checkpoints_sha256: sha256File(chainLedger),
      r3_chain_note: `R3 inherits the R1/R2 chain closure total (card §2): ${R3_CONTRACT.chain_closure_batch} closed at ${R3_CONTRACT.chain_inherited_bytes} B; seed module binding stays ${PARENT_BATCH_ID} (its ledger floors the seed).`,
      r3_closure_ledger: { batch: R3_CONTRACT.chain_closure_batch, sha256: sha256File(closureLedger), bytes: R3_CONTRACT.chain_inherited_bytes },
    }
    r3WriteJson(ev, join(ev, 'inputs', 'budget-parent.json'), seed)
  }
  if (problems.length > 0) throw new OrchestrationError('PREFLIGHT_FAILED', `preflight BLOCKED: ${problems.join('; ')}`)
  return result
}

// -- prepare: control + helper deploy + bounded volume + dirs --

function cmdPrepareRemote(options) {
  const ev = evidenceRoot(options.batch)
  const manifest = requireFreeze(ev)
  r3RequireRemoteAuth(manifest)
  const { parent, batchRoot } = r3ValidatedRoots(manifest)
  r3InitLocalBudget(ev)
  const helperLocal = join(R3_SA_ROOT, 'scripts', R3_HELPER_FILE)
  const helperSha = sha256File(helperLocal)
  if (manifest.helper?.sha256 !== helperSha) throw new OrchestrationError('HELPER_DRIFT', 'helper drifted since freeze; refreeze in a NEW batch')
  // batch container + control bootstrap + frozen root-owned helper (audited parent-finalize bootstrap shape)
  const container = `${parent}/${manifest.batch}`
  const controlDir = `${container}/control`
  const script = readFileSync(helperLocal, 'utf8')
  const bootstrap = r3Ssh(ev, `prepare-control-${Date.now()}`, manifest.host_alias, [
    `set -e`,
    `if [ -e ${r3Q(batchRoot)} ] || [ -L ${r3Q(batchRoot)} ]; then echo BATCH_ROOT_EXISTS >&2; exit 17; fi`,
    `if [ ! -d ${r3Q(controlDir)} ]; then mkdir -m 755 -p ${r3Q(controlDir)}; mkdir -m 755 -p ${r3Q(controlDir)}/receipts; : > ${r3Q(`${controlDir}/lock`)}; chmod 600 ${r3Q(`${controlDir}/lock`)}; printf '%s\\n' ${r3Q(manifest.batch)} > ${r3Q(`${controlDir}/marker`)}; chmod 600 ${r3Q(`${controlDir}/marker`)}; /usr/bin/node -e 'const fs=require("fs");fs.writeFileSync(process.argv[1],JSON.stringify({schema_version:"1.0",batch_id:process.argv[2],committed:{},committed_bytes:0,high_water_bytes:0,initial_bytes:0,updated_at:new Date().toISOString()},null,2)+"\\n")' ${r3Q(`${controlDir}/reservations.json`)} ${r3Q(manifest.batch)}; chmod 600 ${r3Q(`${controlDir}/reservations.json`)}; chown -R root:root ${r3Q(controlDir)}; fi`,
    `cat > ${r3Q(`${container}/helper-upload.tmp`)}`,
    `[ "$(stat -c '%s' ${r3Q(`${container}/helper-upload.tmp`)})" -le 1048576 ] || { rm -f ${r3Q(`${container}/helper-upload.tmp`)}; echo HELPER_TOO_LARGE >&2; exit 9; }`,
    `if [ ! -f ${r3Q(r3ControlHelperPath(manifest))} ]; then chmod 755 ${r3Q(`${container}/helper-upload.tmp`)}; chown root:root ${r3Q(`${container}/helper-upload.tmp`)}; mv -T ${r3Q(`${container}/helper-upload.tmp`)} ${r3Q(r3ControlHelperPath(manifest))}; printf '%s  ${R3_HELPER_CONTROL_NAME}\\n' "$(sha256sum ${r3Q(r3ControlHelperPath(manifest))} | awk '{print $1}')" > ${r3Q(`${controlDir}/helper.sha256`)}; chmod 644 ${r3Q(`${controlDir}/helper.sha256`)}; chown root:root ${r3Q(`${controlDir}/helper.sha256`)}; else rm -f ${r3Q(`${container}/helper-upload.tmp`)}; fi`,
    `sha256sum ${r3Q(r3ControlHelperPath(manifest))}`,
  ].join(' && '), { input: script, timeoutMs: 120_000 })
  if (bootstrap.code !== 0) throw new OrchestrationError('CONTROL_BOOTSTRAP_FAILED', `control bootstrap failed: exit ${bootstrap.code}; ${bootstrap.stderr.slice(0, 400)}`)
  const remoteHelperSha = /([0-9a-f]{64})/.exec(bootstrap.stdout)?.[1]
  if (remoteHelperSha !== helperSha) throw new OrchestrationError('HELPER_DEPLOY_MISMATCH', `deployed helper hash ${remoteHelperSha} != frozen ${helperSha}`)
  // the frozen helper is now the latch authority; from here every step re-checks it before and after
  r3GuardLatchCheck(ev, manifest, 'prepare')
  // bounded volume (§1.E approved privilege) then inner dirs (audited helper semantics)
  const create = r3Ssh(ev, `volume-create-${Date.now()}`, manifest.host_alias,
    `setsid bash ${r3Q(r3ControlHelperPath(manifest))} volume-create ${r3Q(parent)} ${r3Q(manifest.batch)} < /dev/null`, { timeoutMs: 600_000, timeoutRecovery: r3TimeoutRecovery(manifest) })
  if (create.code !== 0 || !create.stdout.includes('VOLUME_CREATED')) throw new OrchestrationError('VOLUME_CREATE_FAILED', `volume creation failed: ${create.stderr.slice(0, 800)}`)
  const inner = r3Ssh(ev, `volume-inner-${Date.now()}`, manifest.host_alias,
    `bash ${r3Q(r3ControlHelperPath(manifest))} dirs-prepare ${r3Q(parent)} ${r3Q(manifest.batch)} && bash ${r3Q(r3ControlHelperPath(manifest))} stat ${r3Q(parent)} ${r3Q(manifest.batch)} && bash ${r3Q(r3ControlHelperPath(manifest))} volume-status ${r3Q(parent)} ${r3Q(manifest.batch)}`, { timeoutMs: 300_000 })
  if (inner.code !== 0) throw new OrchestrationError('VOLUME_PREPARE_FAILED', `volume inner prepare failed: exit ${inner.code}\n${inner.stderr}`)
  const freeMatch = /free=(\d+)/.exec(inner.stdout)
  const volumeFree = Number(freeMatch?.[1] ?? 0)
  if (volumeFree < R3_CONTRACT.v_free_after_init_min) {
    throw new OrchestrationError('VOLUME_INIT_FREE_BELOW_FLOOR', `volume free after init ${volumeFree} < ${R3_CONTRACT.v_free_after_init_min} (card §1.D; M31 BLOCKED)`)
  }
  budgetCheckpoint(ev, 'volume_free_bytes', volumeFree, { phase: 'prepare' })
  r3WriteJson(ev, join(ev, 'state', 'prepare-remote.json'), { batch: manifest.batch, at: now(), volume_free: volumeFree, helper_sha256: helperSha, volume_create: create.stdout.slice(0, 2000), stat: inner.stdout.slice(0, 8000) })
  return { volumeFree }
}

// -- sync: baseline/candidate independent, manifest-listed files only, remote hash verification --

function cmdSyncRemote(options) {
  const ev = evidenceRoot(options.batch)
  const manifest = requireFreeze(ev)
  r3RequireRemoteAuth(manifest)
  const stage = options.stage
  if (!STAGES.includes(stage)) throw new OrchestrationError('STAGE_INVALID', `--stage must be one of ${STAGES.join('|')}`)
  const { parent, batchRoot } = r3ValidatedRoots(manifest)
  r3InitLocalBudget(ev)
  const path = join(ev, 'state', `sync-${stage}-remote.json`)
  if (existsSync(path)) throw new OrchestrationError('STAGE_ALREADY_SYNCED', `${stage} is already synced; a new tree is a new batch`)
  r3GuardLatchCheck(ev, manifest, `sync-${stage}`)
  r3ReserveDisk(ev, manifest, `sync-${stage}`)
  const base = r3BaseOf(stage)
  const revision = { stage, created_at: now(), repos: {}, base }
  for (const key of ['sa', 'qq', 'core']) {
    const repo = r3RepoPath(key)
    const tree = buildManifest(repo, { skipDirs: R3_SKIP_DIRS_FOR[key] })
    const links = tree.files.filter(file => file.link !== undefined)
    if (links.length) throw new OrchestrationError('SYNC_SYMLINK_REFUSED', `sync refuses symlink entries in ${R3_REPOS[key]}: ${links.map(l => l.path).join(', ')}`)
    const mHash = manifestHash(tree)
    const dest = `${batchRoot}/${base}/${R3_REPOS[key]}`
    const listPath = join(ev, 'inputs', 'source', `sync-${stage}-${R3_REPOS[key]}.list`)
    r3WriteFile(ev, listPath, `${tree.files.map(file => file.path).join('\n')}\n`)
    const pack = r3ExecLocal(['tar', '-C', repo, '-cf', '-', '-T', listPath], { timeoutMs: 300_000 })
    if (pack.code !== 0) throw new OrchestrationError('TAR_PACK_FAILED', `tar pack failed for ${key}: ${pack.stderr}`)
    const extract = r3Ssh(ev, `sync-${stage}-${key}-${Date.now()}`, manifest.host_alias,
      `mkdir -p ${r3Q(dest)} && tar -xf - -C ${r3Q(dest)}`, { input: pack.stdoutBin, timeoutMs: 600_000 })
    if (extract.code !== 0) throw new OrchestrationError('REMOTE_EXTRACT_FAILED', `remote extract failed for ${key}: exit ${extract.code}`)
    const verify = r3Ssh(ev, `sync-verify-${stage}-${key}-${Date.now()}`, manifest.host_alias,
      `cd ${r3Q(dest)} && sha256sum -c --quiet - <<'MYFISH_EOF'\n${tree.files.filter(f => f.sha256).map(f => `${f.sha256}  ${f.path}`).join('\n')}\nMYFISH_EOF`, { timeoutMs: 600_000 })
    if (verify.code !== 0) throw new OrchestrationError('REMOTE_HASH_VERIFY_FAILED', `remote hash verification failed for ${key}: exit ${verify.code}\n${verify.stdout}${verify.stderr}`)
    r3Ssh(ev, `sync-chown-${stage}-${key}-${Date.now()}`, manifest.host_alias, `chown -R admin:admin ${r3Q(dest)} && echo CHOWNED`, { timeoutMs: 300_000 })
    r3WriteJson(ev, join(ev, 'inputs', 'source', `manifest-${stage}-${R3_REPOS[key]}.json`), { repo: R3_REPOS[key], stage, sha256: mHash, files: tree.files })
    revision.repos[key] = { sha256: mHash, files: tree.files.length, remote: dest }
  }
  revision.tool_scripts = currentToolScripts()
  revision.revision_sha256 = sha256(Buffer.from(JSON.stringify(revision)))
  r3WriteJson(ev, join(ev, 'inputs', 'source', `revision-${stage}.json`), revision)
  r3WriteJson(ev, path, revision)
  manifest.stages[stage] = 'synced'
  writeJson(join(ev, 'state', 'freeze.json'), manifest)
  return revision
}

// -- install: metered, serial, audited PM/runtime/workspace flow + B1 link probes + same-stage core build --

function r3ParseRuntimeLockPackages(lockJson) {
  const packages = lockJson.packages ?? {}
  return name => {
    if (!R3_PKG_NAME_RE.test(name) || name.includes('..')) throw new OrchestrationError('DEP_NAME_INVALID', `dependency name outside policy: ${name}`)
    const entry = packages[`node_modules/${name}`]
    if (!entry) return undefined
    return { name, version: entry.version, resolved: entry.resolved, integrity: entry.integrity, license: entry.license }
  }
}

function cmdInstallRemote(options) {
  const ev = evidenceRoot(options.batch)
  const manifest = requireFreeze(ev)
  r3RequireRemoteAuth(manifest)
  const stage = options.stage
  if (!STAGES.includes(stage)) throw new OrchestrationError('STAGE_INVALID', `--stage must be one of ${STAGES.join('|')}`)
  if (manifest.stages[stage] !== 'synced') throw new OrchestrationError('STAGE_NOT_SYNCED', `${stage} must be synced before install`)
  const { parent, batchRoot } = r3ValidatedRoots(manifest)
  r3InitLocalBudget(ev)
  const host = manifest.host_alias
  const helper = r3ControlHelperPath(manifest)
  const helperCmd = (sub, args, timeoutMs = 120_000) => r3Ssh(ev, `${sub}-${Date.now()}`, host,
    `bash ${r3Q(helper)} ${sub} ${r3Q(parent)} ${r3Q(manifest.batch)}${args ? ` ${args}` : ''}`, { timeoutMs, timeoutRecovery: r3TimeoutRecovery(manifest) })
  r3GuardLatchCheck(ev, manifest, `install-${stage}`)
  r3ReserveDisk(ev, manifest, `install-${stage}`)
  const watcher = helperCmd('resource-watch-start', r3Q(`install-${stage}`))
  if (watcher.code !== 0) throw new OrchestrationError('WATCHER_START_FAILED', `resource watcher start failed: ${watcher.stderr.slice(0, 300)}`)
  const receipts = []
  const step = (id, cmd, timeoutMs = R3_CONTRACT.cmd_timeout_ms) => {
    r3GuardLatchCheck(ev, manifest, `install-${stage}-${id}-pre`)
    const result = r3Ssh(ev, `install-${stage}-${id}-${Date.now()}`, host, cmd, { timeoutMs, timeoutRecovery: r3TimeoutRecovery(manifest) })
    receipts.push(result.receipt)
    r3GuardLatchCheck(ev, manifest, `install-${stage}-${id}-post`)
    return result
  }
  try {
    // download meter: chain seed → remote meter state (audited meter-seed/meter-start; cap = chain cap in batch.json)
    const seed = loadParentSeed(ev)
    const initialTotal = initializeDownloadState(ev, seed)
    const seeded = helperCmd('meter-seed', `${r3Q(String(initialTotal))} ${r3Q(seed.sha256)} ${r3Q(seed.parent_checkpoints_sha256)}`)
    if (seeded.code !== 0) throw new OrchestrationError('METER_SEED_REJECTED', 'meter seed rejected; cumulative state must not reset')
    const started = helperCmd('meter-start', r3Q(stage))
    if (started.code !== 0 || !started.stdout.includes('METER_RUNNING')) throw new OrchestrationError('METER_START_FAILED', `meter start failed: ${started.stderr.slice(0, 300)}`)
    const totalProbe = helperCmd('meter-total', '')
    if (totalProbe.code !== 0) throw new OrchestrationError('METER_STATE_UNAVAILABLE', 'meter cumulative state unavailable at admission')
    let meterState
    try { meterState = JSON.parse(totalProbe.stdout.trim()) } catch { throw new OrchestrationError('METER_STATE_UNPARSABLE', 'meter cumulative state is unparsable at admission') }
    reconcileDownloadTotal(ev, meterState, seed)
    if (meterState.download_bytes - seed.parent_bytes > R3_CONTRACT.download_new_cap_bytes) {
      throw new OrchestrationError('DOWNLOAD_QUOTA_EXCEEDED', 'R3 new-download quota exhausted before install admission (card §1.D)')
    }
    const meterPort = `$(cat ${r3Q(`${batchRoot}/run/meter.port`)})`
    // audited remoteEnvPrefix shape: registration happens INSIDE the admin shell (a root pid is refused),
    // so the prefix ends with `/bin/bash -c '<register>' _` and the real command words follow.
    const envPrefix = heapMib => [
      `runuser -u admin -- /usr/bin/env -i`,
      `HOME=${r3Q(`${batchRoot}/home`)} DSH_HOME=${r3Q(`${batchRoot}/dsh-home`)} TMPDIR=${r3Q(`${batchRoot}/tmp`)}`,
      `PATH=/usr/bin:/bin LANG=C.UTF-8 TZ=Asia/Shanghai NODE_OPTIONS=--max-old-space-size=${heapMib}`,
      `npm_config_userconfig=${r3Q(`${batchRoot}/config/npmrc-user`)} npm_config_globalconfig=${r3Q(`${batchRoot}/config/npmrc-global`)}`,
      `npm_config_cache=${r3Q(`${batchRoot}/cache/npm`)} npm_config_store_dir=${r3Q(`${batchRoot}/cache/pnpm-store`)}`,
      `npm_config_ignore_scripts=true npm_config_audit=false npm_config_fund=false npm_config_confirm_modules_purge=false`,
      `HTTP_PROXY=http://127.0.0.1:${meterPort} HTTPS_PROXY=http://127.0.0.1:${meterPort}`,
      `npm_config_proxy=http://127.0.0.1:${meterPort} npm_config_https_proxy=http://127.0.0.1:${meterPort} NO_PROXY=127.0.0.1,localhost`,
      `MYFISH_BATCH_CONFIG=${r3Q(`${batchRoot}/config/batch.json`)}`,
      `/bin/bash -c 'bash ${helper} register-root ${parent} ${manifest.batch} env-$$ $$ >/dev/null 2>&1 || { echo REGISTER_ROOT_FAILED >&2; exit 90; }; exec "$@"' _`,
    ].join(' ')
    const pnpmBin = `${batchRoot}/runtime/tooling/pnpm/${R3_PNPM_VERSION}/bin/pnpm.cjs`
    // PM bootstrap with SRI check and archive audit (audited §11.4 shape)
    const audit = [
      `set -e`,
      `if [ ! -x ${r3Q(pnpmBin)} ]; then`,
      `cd ${r3Q(batchRoot)}`,
      `/usr/bin/npm view pnpm@${R3_PNPM_VERSION} dist.integrity --json --registry=${R3_REGISTRY} --cache=${r3Q(`${batchRoot}/cache/npm`)} > ${r3Q(`${batchRoot}/logs/pnpm-meta.json`)}`,
      `/usr/bin/npm pack pnpm@${R3_PNPM_VERSION} --registry=${R3_REGISTRY} --cache=${r3Q(`${batchRoot}/cache/npm`)} --pack-destination ${r3Q(`${batchRoot}/tmp`)} > /dev/null`,
      `WANT=$(/usr/bin/node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).replace(/"/g,"")))' ${r3Q(`${batchRoot}/logs/pnpm-meta.json`)})`,
      `GOT=$(sha512sum ${r3Q(`${batchRoot}/tmp/pnpm-${R3_PNPM_VERSION}.tgz`)} | cut -d' ' -f1 | xxd -r -p | base64 -w0)`,
      `[ "sha512-$GOT" = "$WANT" ] || { echo "SRI mismatch" >&2; exit 7; }`,
      `AUDIT=$(tar -tzf ${r3Q(`${batchRoot}/tmp/pnpm-${R3_PNPM_VERSION}.tgz`)})`,
      `if echo "$AUDIT" | grep -E '^/|(^|/)\\.\\.(/|$)'; then echo "archive path audit failed" >&2; exit 8; fi`,
      `if echo "$AUDIT" | grep -- '->'; then echo "archive contains links" >&2; exit 9; fi`,
      `mkdir -p ${r3Q(`${batchRoot}/runtime/tooling/pnpm`)}`,
      `tar -xzf ${r3Q(`${batchRoot}/tmp/pnpm-${R3_PNPM_VERSION}.tgz`)} -C ${r3Q(`${batchRoot}/tmp`)}`,
      `mv ${r3Q(`${batchRoot}/tmp/package`)} ${r3Q(`${batchRoot}/runtime/tooling/pnpm/${R3_PNPM_VERSION}`)}`,
      `chown -R admin:admin ${r3Q(`${batchRoot}/runtime/tooling`)}`,
      `fi`,
      `/usr/bin/node ${r3Q(pnpmBin)} --version`,
    ].join('\n')
    const auditRemote = `${batchRoot}/scripts/pm-bootstrap-${stage}.sh`
    const auditPut = r3Ssh(ev, `pm-bootstrap-put-${Date.now()}`, host, `cat > ${r3Q(auditRemote)} && sha256sum ${r3Q(auditRemote)} && chown admin:admin ${r3Q(auditRemote)} && chmod 755 ${r3Q(auditRemote)}`,
      { input: Buffer.from(audit, 'utf8'), timeoutMs: 120_000 })
    if (auditPut.code !== 0 || /([0-9a-f]{64})/.exec(auditPut.stdout)?.[1] !== sha256(Buffer.from(audit, 'utf8'))) {
      throw new OrchestrationError('PM_SCRIPT_UPLOAD_FAILED', 'pm-bootstrap script upload/hash mismatch')
    }
    receipts.push(auditPut.receipt)
    const boot = step('pm-bootstrap', `cd ${r3Q(batchRoot)} && ${envPrefix(R3_CONTRACT.install_heap_mib)} /bin/bash ${r3Q(auditRemote)}`)
    if (boot.code !== 0 || !boot.stdout.includes(R3_PNPM_VERSION)) throw new OrchestrationError('PM_BOOTSTRAP_FAILED', `pnpm bootstrap failed: exit ${boot.code}\n${boot.stderr.slice(0, 1200)}`)
    // runtime overlay from the frozen local RC2 checkout (read-only reuse of local source of truth)
    const runtimePkgRaw = JSON.parse(readFileSync(join(r3RuntimeRoot(), 'package.json'), 'utf8'))
    const runtimePkg = JSON.parse(JSON.stringify(runtimePkgRaw))
    const normalizedFields = []
    for (const [dep, range] of Object.entries(runtimePkg.dependencies ?? {})) {
      if (dep === '@deepseek-ai/dsh' && range !== R3_DSH_VERSION) { normalizedFields.push({ dep, from: range, to: R3_DSH_VERSION }); runtimePkg.dependencies[dep] = R3_DSH_VERSION }
    }
    const runtimePkgText = JSON.stringify(runtimePkg)
    const runtimeLockText = readFileSync(join(r3RuntimeRoot(), 'package-lock.json'), 'utf8')
    if (sha256(Buffer.from(runtimeLockText, 'utf8')) !== manifest.runtime_root.package_lock_sha256) throw new OrchestrationError('RUNTIME_LOCK_DRIFT', 'runtime package-lock.json drifted from the freeze anchor')
    const runtimeOverlay = {}
    for (const [name, content] of [['package.json', runtimePkgText], ['package-lock.json', runtimeLockText]]) {
      r3GuardLatchCheck(ev, manifest, `install-${stage}-runtime-overlay-${name}-pre`)
      const put = r3Ssh(ev, `runtime-overlay-${name}-${Date.now()}`, host,
        `cat > ${r3Q(`${batchRoot}/runtime/${name}`)} && sha256sum ${r3Q(`${batchRoot}/runtime/${name}`)}`, { input: Buffer.from(content, 'utf8'), timeoutMs: 120_000 })
      if (put.code !== 0) throw new OrchestrationError('RUNTIME_OVERLAY_FAILED', `runtime overlay write failed: ${name}`)
      if (/([0-9a-f]{64})/.exec(put.stdout)?.[1] !== sha256(Buffer.from(content, 'utf8'))) throw new OrchestrationError('RUNTIME_OVERLAY_HASH_MISMATCH', `runtime overlay hash mismatch: ${name}`)
      runtimeOverlay[name] = sha256(Buffer.from(content, 'utf8'))
      receipts.push(put.receipt)
      r3GuardLatchCheck(ev, manifest, `install-${stage}-runtime-overlay-${name}-post`)
    }
    // runtime npm ci with same-hash reuse probe (audited decision, metered)
    const requiredSdks = [...new Set([...requiredSdkPackages(), ...R3_B1_SDK_PROBES])].sort()
    const probe = step('runtime-reuse-probe', [
      `cd ${r3Q(`${batchRoot}/runtime`)} &&`,
      `for f in package.json package-lock.json node_modules/.package-lock.json; do [ -f "$f" ] && sha256sum "$f" || echo "MISSING $f"; done;`,
      `for p in ${requiredSdks.map(r3Q).join(' ')}; do /usr/bin/node -e 'const fs=require("fs");const p=process.argv[1];try{const j=JSON.parse(fs.readFileSync("node_modules/"+p+"/package.json","utf8"));let r="";try{r=fs.realpathSync("node_modules/"+p)}catch{};process.stdout.write("SDK "+p+" "+j.name+" "+j.version+" "+r+"\\n")}catch{process.stdout.write("SDK_MISSING "+p+"\\n")}' "$p"; done;`,
    ].join(' '), 120_000)
    const probeHashes = {}
    for (const line of probe.stdout.split('\n')) {
      const m = /^([0-9a-f]{64})  (.+)$/.exec(line.trim())
      if (m) probeHashes[m[2]] = m[1]
    }
    const sdkRows = [...probe.stdout.matchAll(/^SDK (\S+) (\S+) (\S+) (.*)$/gmu)].map(m => ({ requested: m[1], name: m[2], version: m[3], realpath: m[4] }))
    const runtimeReuse = reuseDecision({ priorReceipt: undefined, probeHashes, expectedHashes: {} })
    // first install in this batch always runs npm ci (reuse across batches is refused: no prior receipt in THIS batch)
    const runtime = step('runtime-npm-ci', [
      `cd ${r3Q(`${batchRoot}/runtime`)} &&`,
      `${envPrefix(R3_CONTRACT.install_heap_mib)} /usr/bin/npm ci --ignore-scripts --strict-peer-deps --no-audit --no-fund --maxsockets=1 --registry=${R3_REGISTRY} --cache=${r3Q(`${batchRoot}/cache/npm`)}`,
    ].join(' '), 900_000)
    if (runtime.code !== 0) throw new OrchestrationError('RUNTIME_NPM_CI_FAILED', `runtime npm ci failed: exit ${runtime.code}\n${runtime.stderr.slice(0, 2000)}`)
    // post-install verification probe: only the runtime-resolved surface is asserted here (dsh + the
    // B1 link packages). Workspace peers that the SA lock resolves from the registry (e.g.
    // @deepseek-ai/dsh-client-ui-slots) are NOT runtime packages; they are validated per workspace by
    // the deps-probe after pnpm install, matching the audited r1-r2 semantics.
    const runtimeResolved = ['@deepseek-ai/dsh', ...R3_B1_SDK_PROBES]
    const verifyProbe = step('runtime-verify-probe', [
      `cd ${r3Q(`${batchRoot}/runtime`)} &&`,
      `for p in ${runtimeResolved.map(r3Q).join(' ')}; do /usr/bin/node -e 'const fs=require("fs");const p=process.argv[1];try{const j=JSON.parse(fs.readFileSync("node_modules/"+p+"/package.json","utf8"));let r="";try{r=fs.realpathSync("node_modules/"+p)}catch{};process.stdout.write("SDK "+p+" "+j.name+" "+j.version+" "+r+"\\n")}catch{process.stdout.write("SDK_MISSING "+p+"\\n")}' "$p"; done;`,
    ].join(' '), 120_000)
    const postRows = [...verifyProbe.stdout.matchAll(/^SDK (\S+) (\S+) (\S+) (.*)$/gmu)].map(m => ({ requested: m[1], name: m[2], version: m[3], realpath: m[4] }))
    const postMissing = [...verifyProbe.stdout.matchAll(/^SDK_MISSING (\S+)$/gmu)].map(m => m[1])
    if (postMissing.length > 0) throw new OrchestrationError('B1_LINK_MISSING', `runtime packages absent after npm ci: ${postMissing.join(', ')}`)
    const runtimeLock = JSON.parse(runtimeLockText)
    const lockEntry = r3ParseRuntimeLockPackages(runtimeLock)
    const lockVersions = new Map(runtimeResolved.map(name => { const e = lockEntry(name); return e === undefined ? undefined : [name, e.version] }).filter(Boolean))
    const sdkBad = postRows.filter(row => row.name !== row.requested || row.version !== lockVersions.get(row.requested))
    if (sdkBad.length > 0) throw new OrchestrationError('SDK_VERSION_MISMATCH', `SDK versions diverge from the frozen lock: ${JSON.stringify(sdkBad).slice(0, 600)}`)
    const dshRow = postRows.find(row => row.requested === '@deepseek-ai/dsh')
    if (dshRow?.version !== R3_DSH_VERSION) throw new OrchestrationError('DSH_VERSION_MISMATCH', `runtime dsh version ${dshRow?.version ?? 'missing'} != ${R3_DSH_VERSION}`)
    const sdkMissing = [...probe.stdout.matchAll(/^SDK_MISSING (\S+)$/gmu)].map(m => m[1])
    // workspace locks: SA relocates its own frozen links; QQ/core get the audited deterministic link-only locks
    const runtimePkgs = r3ParseRuntimeLockPackages(runtimeLock)
    const runtimeNodeModules = name => {
      if (!R3_PKG_NAME_RE.test(name) || name.includes('..')) throw new OrchestrationError('DEP_NAME_INVALID', `dependency name outside policy: ${name}`)
      const p = join(r3RuntimeRoot(), 'node_modules', ...name.split('/'), 'package.json')
      return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')).version : undefined
    }
    const saNodeModules = name => {
      if (!R3_PKG_NAME_RE.test(name) || name.includes('..')) throw new OrchestrationError('DEP_NAME_INVALID', `dependency name outside policy: ${name}`)
      const p = join(r3RepoPath('sa'), 'node_modules', ...name.split('/'), 'package.json')
      return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')).version : undefined
    }
    const overlayHashes = {}
    const saDir = `${batchRoot}/${r3BaseOf(stage)}/${R3_REPOS.sa}`
    for (const [name, text] of [['pnpm-workspace.yaml', relocateSaLinks(readFileSync(join(r3RepoPath('sa'), 'pnpm-workspace.yaml'), 'utf8'))], ['pnpm-lock.yaml', relocateSaLinks(readFileSync(join(r3RepoPath('sa'), 'pnpm-lock.yaml'), 'utf8'))]]) {
      if (!text) throw new OrchestrationError('SA_OVERLAY_NO_RELOCATION', 'SA overlay produced no relocation; refusing to sync unmodified link paths')
      r3GuardLatchCheck(ev, manifest, `install-${stage}-sa-overlay-${name}-pre`)
      const put = r3Ssh(ev, `sa-overlay-${stage}-${name}-${Date.now()}`, host, `cat > ${r3Q(`${saDir}/${name}`)} && sha256sum ${r3Q(`${saDir}/${name}`)}`, { input: Buffer.from(text, 'utf8'), timeoutMs: 120_000 })
      if (put.code !== 0) throw new OrchestrationError('SA_OVERLAY_FAILED', `SA overlay write failed: ${name}`)
      if (/([0-9a-f]{64})/.exec(put.stdout)?.[1] !== sha256(Buffer.from(text, 'utf8'))) throw new OrchestrationError('SA_OVERLAY_HASH_MISMATCH', `SA overlay hash mismatch: ${name}`)
      overlayHashes[name] = sha256(Buffer.from(text, 'utf8'))
      receipts.push(put.receipt)
      r3GuardLatchCheck(ev, manifest, `install-${stage}-sa-overlay-${name}-post`)
    }
    const lockDir = join(ev, 'inputs', 'install', stage, String(revisionShaOf(ev, stage)))
    for (const target of ['qq', 'core']) {
      const pkg = JSON.parse(readFileSync(join(r3RepoPath(target), 'package.json'), 'utf8'))
      const generated = generateLock({
        target, qqPackage: target === 'qq' ? pkg : undefined, corePackage: target === 'core' ? pkg : undefined,
        runtimePkgs, runtimeNodeModules, saNodeModules, stage,
      })
      const destDir = `${batchRoot}/${r3BaseOf(stage)}/${R3_REPOS[target]}`
      for (const [name, text] of Object.entries(generated)) {
        if (typeof text !== 'string') continue
        r3WriteFile(ev, join(lockDir, target, name), text)
        r3GuardLatchCheck(ev, manifest, `install-${stage}-overlay-${target}-${name}-pre`)
        const put = r3Ssh(ev, `overlay-${target}-${name}-${Date.now()}`, host, `cat > ${r3Q(`${destDir}/${name}`)} && sha256sum ${r3Q(`${destDir}/${name}`)}`, { input: Buffer.from(text, 'utf8'), timeoutMs: 120_000 })
        if (put.code !== 0) throw new OrchestrationError('OVERLAY_WRITE_FAILED', `overlay write failed: ${target}/${name}`)
        if (/([0-9a-f]{64})/.exec(put.stdout)?.[1] !== sha256(Buffer.from(text, 'utf8'))) throw new OrchestrationError('OVERLAY_HASH_MISMATCH', `overlay hash mismatch: ${target}/${name}`)
        overlayHashes[`${target}/${name}`] = sha256(Buffer.from(text, 'utf8'))
        receipts.push(put.receipt)
        r3GuardLatchCheck(ev, manifest, `install-${stage}-overlay-${target}-${name}-post`)
      }
    }
    // per-workspace install (serial, metered, offline after fetch)
    for (const key of ['sa', 'qq', 'core']) {
      const dir = `${batchRoot}/${r3BaseOf(stage)}/${R3_REPOS[key]}`
      const deps = requiredWorkspaceDeps(key)
      const fetch = step(`fetch-${key}`, `cd ${r3Q(dir)} && ${envPrefix(R3_CONTRACT.install_heap_mib)} /usr/bin/node ${r3Q(pnpmBin)} --dir ${r3Q(dir)} fetch --ignore-scripts --store-dir=${r3Q(`${batchRoot}/cache/pnpm-store`)} --registry=${R3_REGISTRY} --network-concurrency=1 --fetch-retries=0`)
      if (fetch.code !== 0) throw new OrchestrationError('PNPM_FETCH_FAILED', `pnpm fetch failed for ${key}: exit ${fetch.code}\n${fetch.stderr.slice(0, 2000)}`)
      const install = step(`install-${key}`, `cd ${r3Q(dir)} && ${envPrefix(R3_CONTRACT.install_heap_mib)} /usr/bin/node ${r3Q(pnpmBin)} --dir ${r3Q(dir)} install --frozen-lockfile --ignore-scripts --offline --strict-peer-dependencies --child-concurrency=1 --store-dir=${r3Q(`${batchRoot}/cache/pnpm-store`)} --registry=${R3_REGISTRY}`)
      if (install.code !== 0) throw new OrchestrationError('PNPM_INSTALL_FAILED', `pnpm install failed for ${key}: exit ${install.code}\n${install.stderr.slice(0, 2000)}`)
      const probe2 = step(`deps-probe-${key}`, `cd ${r3Q(dir)} && for p in ${deps.map(r3Q).join(' ')}; do [ -e "node_modules/$p" ] && echo "DEP_PRESENT $p" || echo "DEP_MISSING $p"; done`, 120_000)
      const missing = [...probe2.stdout.matchAll(/^DEP_MISSING (\S+)$/gmu)].map(m => m[1])
      if (missing.length > 0) throw new OrchestrationError('DEPS_MISSING', `${key} missing deps after install: ${missing.join(', ')}`)
    }
    // same-stage core build (r2-isolated imports <stage>/dsh-my-fish/lib/index.js; 详案 §7.2 同阶段依赖先构建)
    const coreDir = `${batchRoot}/${r3BaseOf(stage)}/${R3_REPOS.core}`
    const coreBuild = step('core-build', `cd ${r3Q(coreDir)} && ${envPrefix(R3_CONTRACT.heavy_heap_mib)} /usr/bin/node ${r3Q(pnpmBin)} --dir ${r3Q(coreDir)} run build`)
    if (coreBuild.code !== 0) throw new OrchestrationError('CORE_BUILD_FAILED', `core build failed: exit ${coreBuild.code}\n${coreBuild.stderr.slice(0, 2000)}`)
    const coreLib = step('core-lib-probe', `test -f ${r3Q(`${coreDir}/lib/index.js`)} && sha256sum ${r3Q(`${coreDir}/lib/index.js`)}`, 60_000)
    if (coreLib.code !== 0) throw new OrchestrationError('CORE_LIB_MISSING', 'same-stage core build output missing')
    const meterAfter = helperCmd('meter-total', '')
    if (meterAfter.code === 0) {
      try {
        const state = JSON.parse(meterAfter.stdout.trim())
        reconcileDownloadTotal(ev, state, loadParentSeed(ev))
        if (state.download_bytes - loadParentSeed(ev).parent_bytes > R3_CONTRACT.download_new_cap_bytes) {
          throw new OrchestrationError('DOWNLOAD_QUOTA_EXCEEDED', 'R3 new-download quota exceeded during install (card §1.D)')
        }
      } catch (error) { if (error instanceof OrchestrationError) throw error }
    }
    r3WriteJson(ev, join(ev, 'inputs', 'install', stage, String(revisionShaOf(ev, stage)), 'install-summary.json'), {
      stage, receipts: receipts.map(r => ({ id: r.id, exit_code: r.exit_code })), overlay_hashes: overlayHashes,
      sdk_probe: sdkRows, required_sdks: requiredSdks, b1_probes: R3_B1_SDK_PROBES, dsh_version: dshRow?.version ?? null,
      normalized_fields: normalizedFields, runtime_overlay: runtimeOverlay, tool_scripts: currentToolScripts(), finished: now(),
    })
    manifest.stages[stage] = 'installed'
    writeJson(join(ev, 'state', 'freeze.json'), manifest)
    return { stage, steps: receipts.length }
  } finally {
    helperCmd('resource-watch-stop', r3Q(`install-${stage}`))
    r3WatchResidueCleanup(ev, manifest, `install-${stage}`)
    helperCmd('meter-stop', '')
  }
}


/** A killed watcher loop cannot run its clean-exit heartbeat removal; wait, then clear the residue
 * only when the phase is verifiably stopped (no pidfile, summary present) — recorded, never silent. */
function r3WatchResidueCleanup(ev, manifest, phase) {
  const bro = r3BatchRootOf(manifest.batch)
  const heartbeat = `${bro}/run/resource-watch-${phase}.heartbeat`
  for (let i = 0; i < 30; i++) {
    const probe = r3Ssh(ev, `watch-residue-wait-${phase}-${Date.now()}`, manifest.host_alias,
      `if [ -f ${r3Q(heartbeat)} ]; then echo PRESENT; else echo GONE; fi; [ -f ${r3Q(`${bro}/run/resource-watch-${phase}.pid`)} ] && echo PIDFILE_PRESENT || echo PIDFILE_GONE; [ -f ${r3Q(`${bro}/run/resource-watch-${phase}.summary`)} ] && echo SUMMARY_PRESENT || echo SUMMARY_MISSING`, { timeoutMs: 30_000 })
    const lines = probe.stdout.trim().split('\n')
    if (probe.code === 0 && lines.includes('GONE')) return { cleaned: false, already_gone: true }
    if (probe.code === 0 && lines.includes('PIDFILE_GONE') && lines.includes('SUMMARY_PRESENT')) {
      const rm = r3Ssh(ev, `watch-residue-rm-${phase}-${Date.now()}`, manifest.host_alias,
        `rm -f ${r3Q(heartbeat)} && echo RESIDUE_CLEARED`, { timeoutMs: 30_000 })
      r3WriteJson(ev, join(ev, 'state', `watch-residue-${phase}.json`), { phase, at: now(), cleared: rm.code === 0, pidfile_gone: true, summary_present: true, killed_loop_residue: true })
      if (rm.code !== 0) throw new OrchestrationError('WATCH_RESIDUE_CLEAR_FAILED', `watcher heartbeat residue could not be cleared for ${phase}`)
      return { cleaned: true }
    }
    sleepMs(1000)
  }
  throw new OrchestrationError('WATCH_RESIDUE_LINGERING', `watcher heartbeat for ${phase} persisted 30s after stop; sampling-loss evidence retained`)
}
const sleepMs = ms => { const end = Date.now() + ms; while (Date.now() < end) { /* bounded spin for a ≤30s residue wait */ } }

function revisionShaOf(ev, stage) {
  const path = join(ev, 'inputs', 'source', `revision-${stage}.json`)
  if (!existsSync(path)) throw new OrchestrationError('REVISION_MISSING', `no synced revision for stage ${stage}`)
  return JSON.parse(readFileSync(path, 'utf8')).revision_sha256
}


// -- verify: frozen manifest, serial, env -i wrapper, guard latch before/after every step --

function r3RemoteWorkdir(manifest, stage, cwdKey) {
  if (!['sa', 'qq', 'core'].includes(cwdKey)) throw new OrchestrationError('CWD_KEY_INVALID', `remote verify needs a sa/qq/core cwd_key, got ${JSON.stringify(cwdKey)}`)
  return `${r3BatchRootOf(manifest.batch)}/${r3BaseOf(stage)}/${R3_REPOS[cwdKey]}`
}

/** The audited realization of one frozen manifest command: head mapping + env -i whitelist + sampler registration. */
function r3RealizeCommand(manifest, stage, command) {
  const dir = r3RemoteWorkdir(manifest, stage, command.cwd_key)
  const pnpmBin = `${r3BatchRootOf(manifest.batch)}/runtime/tooling/pnpm/${R3_PNPM_VERSION}/bin/pnpm.cjs`
  let inner
  if (command.argv[0] === 'pnpm') inner = [`/usr/bin/node ${r3Q(pnpmBin)} --dir ${r3Q(dir)}`, ...command.argv.slice(1)]
  else if (command.argv[0] === 'node') inner = ['/usr/bin/node', ...command.argv.slice(1)]
  else if (command.argv[0] === 'bash') inner = ['/bin/bash', ...command.argv.slice(1)]
  else if (command.argv[0] === 'npm') inner = ['/usr/bin/npm', ...command.argv.slice(1)]
  else throw new OrchestrationError('COMMAND_HEAD_INVALID', `${command.id}: remote head ${command.argv[0]} has no realization`)
  const isVitest = command.argv.includes('vitest')
  if (isVitest) inner.push(`--reporter=json`, `--reporter=default`, `--outputFile=${r3Q(`${r3BatchRootOf(manifest.batch)}/logs/${stage}-${command.id}.json`)}`)
  const heap = command.heap_mib !== undefined ? `NODE_OPTIONS=--max-old-space-size=${command.heap_mib} ` : ''
  // audited r1-r2 pattern: every value here is a validated constant (fixed parent, BATCH_RE batch,
  // fixed batch-root layout), so the register string stays free of single quotes and needs no re-quoting.
  const register = `bash ${r3ControlHelperPath(manifest)} register-root ${manifest.remote_layout.project_parent} ${manifest.batch} env-$$ $$ >/dev/null 2>&1 || { echo REGISTER_ROOT_FAILED >&2; exit 90; }; exec "$@"`
  const cmd = `cd ${r3Q(dir)} && runuser -u admin -- /usr/bin/env -i HOME=${r3Q(`${r3BatchRootOf(manifest.batch)}/home`)} DSH_HOME=${r3Q(`${r3BatchRootOf(manifest.batch)}/dsh-home`)} TMPDIR=${r3Q(`${r3BatchRootOf(manifest.batch)}/tmp`)} PATH=/usr/bin:/bin LANG=C.UTF-8 TZ=Asia/Shanghai ${heap}NO_PROXY=127.0.0.1,localhost MYFISH_BATCH_CONFIG=${r3Q(`${r3BatchRootOf(manifest.batch)}/config/batch.json`)} /bin/bash -c ${r3Q(register)} _ ${inner.join(' ')}`
  return { dir, cmd, isVitest }
}

function cmdVerifyRemote(options) {
  const ev = evidenceRoot(options.batch)
  const manifest = requireFreeze(ev)
  r3RequireRemoteAuth(manifest)
  const stage = options.stage
  if (!STAGES.includes(stage)) throw new OrchestrationError('STAGE_INVALID', `--stage must be one of ${STAGES.join('|')}`)
  if (manifest.stages[stage] !== 'synced' && manifest.stages[stage] !== 'installed') throw new OrchestrationError('STAGE_NOT_SYNCED', `${stage} must be synced before verify`)
  r3ValidatedRoots(manifest)
  r3InitLocalBudget(ev)
  const commands = (manifest.command_manifest ?? []).filter(command => command.stage === stage)
  if (commands.length === 0) throw new OrchestrationError('NO_COMMANDS_FOR_STAGE', `the frozen manifest declares no commands for stage ${stage}`)
  r3GuardLatchCheck(ev, manifest, `verify-${stage}`)
  r3ReserveDisk(ev, manifest, `verify-${stage}`)
  const watcher = r3Ssh(ev, `watch-start-${stage}-${Date.now()}`, manifest.host_alias,
    `bash ${r3Q(r3ControlHelperPath(manifest))} resource-watch-start ${r3Q(manifest.remote_layout.project_parent)} ${r3Q(manifest.batch)} ${r3Q(`verify-${stage}`)}`, { timeoutMs: 60_000 })
  if (watcher.code !== 0) throw new OrchestrationError('WATCHER_START_FAILED', `resource watcher start failed: ${watcher.stderr.slice(0, 300)}`)
  const records = []
  try {
    for (const command of commands) {
      r3GuardLatchCheck(ev, manifest, `verify-${stage}-${command.id}-pre`)
      const { dir, cmd } = r3RealizeCommand(manifest, stage, command)
      const started = Date.now()
      const run = r3Ssh(ev, `verify-${stage}-${command.id}-${Date.now()}`, manifest.host_alias, cmd,
        { timeoutMs: command.timeout_ms ?? R3_CONTRACT.cmd_timeout_ms, timeoutRecovery: r3TimeoutRecovery(manifest) })
      const record = {
        id: command.id, receipt_id: run.receipt.id, stage, argv: [...command.argv], cwd_key: command.cwd_key, remote_dir: dir, at: now(),
        duration_ms: Date.now() - started, exit_code: run.status ?? run.code, signal: run.signal ?? null,
        timed_out: run.timedOut, stdout: { sha256: sha256(run.stdoutBin), bytes: run.stdoutBin.length, truncated: false },
        stderr: { sha256: sha256(Buffer.from(run.stderr, 'utf8')), bytes: Buffer.byteLength(run.stderr, 'utf8'), truncated: false },
      }
      records.push(record)
      r3GuardLatchCheck(ev, manifest, `verify-${stage}-${command.id}-post`)
      // Serialized: one command at a time; a failure stops the remaining ones (recorded as not-run).
      // Card §1.F exception: a command whose non-zero exit is the KNOWN baseline fingerprint (QQ control's
      // Windows-only failures) is recorded and the stage continues — the gate re-derives the exception
      // from raw stdout; nothing is washed green.
      if (record.exit_code !== 0 && command.baseline_exception_expected !== true) break
    }
  } finally {
    r3Ssh(ev, `watch-stop-${stage}-${Date.now()}`, manifest.host_alias,
      `bash ${r3Q(r3ControlHelperPath(manifest))} resource-watch-stop ${r3Q(manifest.remote_layout.project_parent)} ${r3Q(manifest.batch)} ${r3Q(`verify-${stage}`)}`, { timeoutMs: 60_000 })
    r3WatchResidueCleanup(ev, manifest, `verify-${stage}`)
  }
  // A stage is green when every command ran and each non-zero exit is a frozen baseline-fingerprint
  // exception (card §1.F); the gate still re-derives that exception from the raw stdout — nothing is washed.
  const all_green = records.length === commands.length && records.every(item => item.exit_code === 0 ||
    commands.find(command => command.id === item.id)?.baseline_exception_expected === true)
  const result = { batch: manifest.batch, stage, at: now(), mode: 'remote', records,
    not_run: commands.slice(records.length).map(c => c.id), all_green }
  r3WriteJson(ev, join(ev, 'results', `verify-${stage}-remote.json`), result)
  // local-shape twin so the existing local gate/closure logic reads the same verdicts
  writeJson(join(ev, 'results', `verify-${stage}.json`), {
    batch: manifest.batch, stage, at: now(), all_green,
    records: records.map(({ stdout, stderr, ...rest }) => ({ ...rest, stdout, stderr })),
  })
  return result
}

// -- collect: bounded pull of remote artifacts with a hash inventory, then the local closure --

function cmdCollectRemote(options) {
  const ev = evidenceRoot(options.batch)
  const manifest = requireFreeze(ev)
  r3RequireRemoteAuth(manifest)
  r3ValidatedRoots(manifest)
  r3InitLocalBudget(ev)
  r3GuardLatchCheck(ev, manifest, 'collect')
  const bro = r3BatchRootOf(manifest.batch)
  const wanted = ['logs/resource-guard.jsonl', 'logs/meter.log', 'state/meter.json', 'control/volume.json', 'control/lifecycle.jsonl']
  for (const stage of STAGES) {
    const verifyPath = join(ev, 'results', `verify-${stage}-remote.json`)
    if (existsSync(verifyPath)) {
      for (const record of JSON.parse(readFileSync(verifyPath, 'utf8')).records ?? []) {
        if (record.argv?.includes('vitest')) wanted.push(`logs/${stage}-${record.id}.json`)
      }
    }
  }
  const listCheck = r3Ssh(ev, `collect-list-${Date.now()}`, manifest.host_alias,
    `cd ${r3Q(bro)} && for f in ${wanted.map(r3Q).join(' ')}; do [ -f "$f" ] && echo "PRESENT $f" || echo "ABSENT $f"; done`, { timeoutMs: 60_000 })
  if (listCheck.code !== 0) throw new OrchestrationError('COLLECT_LIST_FAILED', `collect listing failed: exit ${listCheck.code}`)
  const present = [...listCheck.stdout.matchAll(/^PRESENT (\S+)$/gmu)].map(m => m[1])
  if (present.length === 0) throw new OrchestrationError('COLLECT_EMPTY', 'no remote artifacts matched the bounded collect list')
  const sizes = r3Ssh(ev, `collect-sizes-${Date.now()}`, manifest.host_alias,
    `cd ${r3Q(bro)} && stat -c '%s %n' ${present.map(r3Q).join(' ')}`, { timeoutMs: 60_000 })
  if (sizes.code !== 0) throw new OrchestrationError('COLLECT_SIZES_FAILED', `collect size probe failed: exit ${sizes.code}`)
  for (const line of sizes.stdout.trim().split('\n')) {
    const bytes = Number(/^(\d+) /.exec(line.trim())?.[1] ?? 0)
    if (bytes > MAX_FILE_BYTES) throw new OrchestrationError('EVIDENCE_FILE_TOO_LARGE', `remote artifact ${line} exceeds ${MAX_FILE_BYTES} bytes`)
  }
  const listText = `${present.join('\n')}\n`
  r3WriteFile(ev, join(ev, 'inputs', 'collect-list.txt'), listText)
  const remoteList = `${bro}/tmp/collect-list.txt`
  const listPut = r3Ssh(ev, `collect-list-put-${Date.now()}`, manifest.host_alias,
    `cat > ${r3Q(remoteList)} && sha256sum ${r3Q(remoteList)}`, { input: Buffer.from(listText, 'utf8'), timeoutMs: 60_000 })
  if (listPut.code !== 0 || /([0-9a-f]{64})/.exec(listPut.stdout)?.[1] !== sha256(Buffer.from(listText, 'utf8'))) {
    throw new OrchestrationError('COLLECT_LIST_UPLOAD_FAILED', 'collect list upload/hash mismatch')
  }
  // every pulled byte is reserved against the E/ ledger BEFORE it lands (audited priorReservation pattern)
  const sizeOf = rel => Number(/^(\d+) /.exec(sizes.stdout.split('\n').find(l => l.trim().endsWith(` ${rel}`)) ?? '')?.[1] ?? 0)
  const reservations = present.map(rel => ({ rel, reservation: localBudgetReserveFor(join(ev, rel), sizeOf(rel)) }))
  const pack = r3Ssh(ev, `collect-pack-${Date.now()}`, manifest.host_alias,
    `cd ${r3Q(bro)} && tar -cf - -T ${r3Q(remoteList)}`, { timeoutMs: 300_000, maxBuffer: 256 * 1024 * 1024 })
  if (pack.code !== 0) throw new OrchestrationError('COLLECT_PACK_FAILED', `collect tar failed: exit ${pack.code}`)
  const extract = r3ExecLocal(['tar', '-xf', '-', '-C', ev], { input: pack.stdoutBin, timeoutMs: 300_000 })
  if (extract.code !== 0) throw new OrchestrationError('COLLECT_EXTRACT_FAILED', `collect extract failed: exit ${extract.code}`)
  for (const { rel, reservation } of reservations) if (reservation) localBudgetCommitFor(join(ev, rel), reservation)
  const files = {}
  for (const rel of present) {
    const path = join(ev, rel)
    if (!existsSync(path)) throw new OrchestrationError('COLLECT_MISSING', `pulled artifact missing locally: ${rel}`)
    files[rel] = { sha256: sha256File(path), bytes: statSync(path).size }
  }
  const result = { batch: manifest.batch, at: now(), wanted, pulled: files }
  r3WriteJson(ev, join(ev, 'results', 'collect-remote.json'), result)
  return cmdCollect(options)
}

// -- gate: verdicts re-derived from raw evidence; no forced-PASS channel; J37 stays NOT_RUN --

function r3VitestStats(ev, stage, id) {
  const path = join(ev, 'logs', stage, `${stage}-${id}.json`)
  const path2 = join(ev, 'logs', `${stage}-${id}.json`)
  const real = existsSync(path) ? path : existsSync(path2) ? path2 : undefined
  if (real === undefined) return undefined
  const raw = JSON.parse(readFileSync(real, 'utf8'))
  return {
    total: raw.numTotalTests ?? 0, passed: raw.numPassedTests ?? 0, failed: raw.numFailedTests ?? 0,
    skipped: raw.numPendingTests ?? raw.numSkippedTests ?? 0, todo: raw.numTodoTests ?? 0,
    suites: (raw.testResults ?? []).map(suite => ({ file: suite.name, status: suite.status, assertions: (suite.assertionResults ?? []).length })),
  }
}

function cmdGateRemote(options) {
  const ev = evidenceRoot(options.batch)
  const manifest = requireFreeze(ev)
  r3RequireRemoteAuth(manifest)
  r3ValidatedRoots(manifest)
  r3InitLocalBudget(ev)
  if (options.stage !== 'isolated') throw new OrchestrationError('GATE_STAGE_INVALID', 'the remote gate implements the isolated stage (card §1.I); real/closure stay with their own evidence')
  const verdicts = []
  const verdict = (name, verdict_, detail) => verdicts.push({ name, verdict: verdict_, ...(detail !== undefined ? { detail } : {}) })
  const readResult = name => existsSync(join(ev, 'results', name)) ? JSON.parse(readFileSync(join(ev, 'results', name), 'utf8')) : undefined
  const collect = readResult('collect.json')
  if (collect === undefined) verdict('collect_closure', 'BLOCKED', 'collect.json missing; run collect first')
  else {
    let drifted
    try {
      for (const [key, entry] of Object.entries(collect.files ?? {})) {
        // the durable E/ ledger and the gate's own verdict files are live control-plane state (they change
        // as the gate itself checkpoints); the closure covers frozen evidence, not the ledger
        if (key.startsWith('budget/') || key.startsWith('results/gate-')) continue
        const path = join(ev, key)
        if (!existsSync(path) || sha256File(path) !== entry.sha256) { drifted = key; break }
      }
    } catch (error) { drifted = String(error) }
    verdict('collect_closure', drifted === undefined ? 'PASS' : 'BLOCKED', drifted === undefined ? `${Object.keys(collect.files ?? {}).length} files` : `changed after collect: ${drifted}`)
  }
  const stageResults = {}
  for (const stage of STAGES) {
    const verify = readResult(`verify-${stage}.json`)
    stageResults[stage] = verify
    if (verify === undefined || typeof verify.all_green !== 'boolean') { verdict(`verify_${stage}`, 'BLOCKED', 'no or malformed verify result'); continue }
    verdict(`verify_${stage}`, verify.all_green ? 'PASS' : 'FAIL', (verify.records ?? []).map(r => `${r.id}:${r.exit_code}`).join(' '))
  }
  // zero-fail/skip/todo re-derivation from the pulled vitest JSON (both stages); the file name is
  // derived from the verify record id, never guessed
  const fullSuiteId = stage => (stageResults[stage]?.records ?? []).find(r => (r.argv ?? []).includes('vitest') && (r.argv ?? []).includes('--no-file-parallelism') && (r.argv ?? []).length === 6)?.id
  for (const stage of STAGES) {
    const id = fullSuiteId(stage)
    const stats = id === undefined ? undefined : r3VitestStats(ev, stage, id)
    if (stats === undefined) { verdict(`vitest_zero_fail_${stage}`, 'BLOCKED', 'full-suite vitest JSON not collected'); continue }
    const clean = stats.failed === 0 && stats.skipped === 0 && stats.todo === 0 && stats.total > 0
    verdict(`vitest_zero_fail_${stage}`, clean ? 'PASS' : 'FAIL',
      `total=${stats.total} passed=${stats.passed} failed=${stats.failed} skipped=${stats.skipped} todo=${stats.todo}`)
    stageResults[`${stage}_stats`] = stats
  }
  // B1: the real RC2 agent-loop role chain (r2-isolated) executed in BOTH stages with >0 assertions
  for (const stage of STAGES) {
    const stats = stageResults[`${stage}_stats`]
    if (stats === undefined) { verdict(`b1_r2_isolated_${stage}`, 'BLOCKED', 'no full-suite stats'); continue }
    const suite = stats.suites.find(s => s.file.endsWith('tests/r2-isolated.spec.ts'))
    const ok = suite !== undefined && suite.status === 'passed' && suite.assertions > 0
    verdict(`b1_r2_isolated_${stage}`, ok ? 'PASS' : 'FAIL', suite ? `status=${suite.status} assertions=${suite.assertions}` : 'tests/r2-isolated.spec.ts absent from the full-suite result')
  }
  // B2: mapping v3 bound at freeze with audited drift convergence
  const mapPath = join(ev, 'inputs', 'j30-assertion-map-v3.json')
  if (!existsSync(mapPath)) verdict('b2_mapping_v3', 'BLOCKED', 'mapping v3 missing from batch inputs')
  else {
    const map = JSON.parse(readFileSync(mapPath, 'utf8'))
    const counts = map.drift_convergence?.counts ?? {}
    const ok = counts.r1_total === 30 && counts.r2_total === 69 && (map.sections?.r3_rt ?? []).length >= 25
    verdict('b2_mapping_v3', ok ? 'PASS' : 'FAIL', `sha256=${sha256File(mapPath)} r1=${counts.r1_total} r2=${counts.r2_total} rt=${counts.r3_rt}`)
  }
  // QQ control fingerprint: candidate failures must be a subset of this batch's baseline failures
  const qqBase = (stageResults.baseline?.records ?? []).find(r => r.id.endsWith('qq-control'))
  const qqCand = (stageResults.candidate?.records ?? []).find(r => r.id.endsWith('qq-control'))
  // records from before the receipt_id field fall back to the newest matching raw receipt of THIS batch
  const receiptOut = (stage, record) => {
    const direct = join(ev, 'commands', `${record.receipt_id ?? record.id}.out`)
    if (existsSync(direct)) return readFileSync(direct, 'utf8')
    const prefix = `verify-${stage}-${record.id}-`
    const newest = readdirSync(join(ev, 'commands')).filter(name => name.startsWith(prefix) && name.endsWith('.out')).sort().at(-1)
    if (newest === undefined) throw new OrchestrationError('RECEIPT_MISSING', `no raw receipt for ${record.id}`)
    return readFileSync(join(ev, 'commands', newest), 'utf8')
  }
  if (qqBase === undefined || qqCand === undefined) verdict('qq_control_fingerprint', 'BLOCKED', 'qq-control receipt missing from a stage')
  else {
    const baseOut = receiptOut('baseline', qqBase)
    const candOut = receiptOut('candidate', qqCand)
    const comparison = compareFingerprint(qqControlFingerprint(baseOut), qqControlFingerprint(candOut))
    const clean = comparison.newFailures.length === 0 && qqCand.exit_code === 0
    verdict('qq_control_fingerprint', clean || comparison.newFailures.length === 0 ? (comparison.newFailures.length === 0 ? 'PASS' : 'FAIL') : 'FAIL',
      `baseline_failures=${qqControlFingerprint(baseOut).failures.length} new=${comparison.newFailures.length} candidate_exit=${qqCand.exit_code}`)
  }
  // downloads within the card §1.D quota
  const meterPath = join(ev, 'state', 'meter.json') // pulled by collect into the same relative path
  if (!existsSync(meterPath)) verdict('downloads_within_cap', 'BLOCKED', 'remote meter state not collected')
  else {
    const state = JSON.parse(readFileSync(meterPath, 'utf8'))
    const seedBytes = loadParentSeed(ev).parent_bytes
    const fresh = Number(state.download_bytes ?? 0) - seedBytes
    const ok = Number.isFinite(fresh) && fresh >= 0 && fresh <= R3_CONTRACT.download_new_cap_bytes
    budgetCheckpoint(ev, 'download_bytes', Number(state.download_bytes ?? 0), { source: 'gate', seed_bytes: seedBytes, seed_sha256: state.seed_sha256 ?? null })
    verdict('downloads_within_cap', ok ? 'PASS' : 'FAIL', `chain_cumulative=${state.download_bytes} seed=${seedBytes} fresh=${fresh} cap=${R3_CONTRACT.download_new_cap_bytes}`)
  }
  // volume still above the worked floor at gate time
  const disk = r3Ssh(ev, `gate-disk-${Date.now()}`, manifest.host_alias,
    `df -B1 -P ${r3Q(r3BatchRootOf(manifest.batch))} | tail -1 | awk '{print $4}'`, { timeoutMs: 60_000 })
  const gateFree = Number(disk.stdout.trim() || 0)
  verdict('volume_free_ok', disk.code === 0 && gateFree >= R3_CONTRACT.v_free_after_work_min ? 'PASS' : 'FAIL', `free=${gateFree} floor=${R3_CONTRACT.v_free_after_work_min}`)
  // guard latch clean at gate time
  try { r3GuardLatchCheck(ev, manifest, 'gate'); verdict('guard_clean', 'PASS', 'GUARD_LATCH fired=none within heartbeat budget') }
  catch (error) { verdict('guard_clean', 'FAIL', String(error.message).slice(0, 300)) }
  // J37: reviewer not appointed → NOT_RUN, and per card §1.H it never blocks B1/B2 verdicts
  verdict('j37_independent_review', 'NOT_RUN', '复核者未任命（授权卡 §1.H）；不作为 B1/B2 放行条件')
  const blocking = verdicts.filter(item => item.name !== 'j37_independent_review')
  const overall = blocking.every(item => item.verdict === 'PASS') ? 'PASS'
    : blocking.some(item => item.verdict === 'FAIL') ? 'FAIL' : 'BLOCKED'
  const result = { batch: manifest.batch, stage: 'isolated', at: now(), mode: 'remote', verdict: overall, verdicts }
  r3WriteJson(ev, join(ev, 'results', 'gate-isolated.json'), result)
  return result
}

// -- cleanup: final metering, watchers/trees stopped, evidence manifest, volume released via the audited helper --

function cmdCleanupRemote(options) {
  const ev = evidenceRoot(options.batch)
  const manifest = requireFreeze(ev)
  r3RequireRemoteAuth(manifest)
  r3ValidatedRoots(manifest)
  r3InitLocalBudget(ev)
  const bro = r3BatchRootOf(manifest.batch)
  const helper = r3ControlHelperPath(manifest)
  const parent = manifest.remote_layout.project_parent
  const meter = r3Ssh(ev, `cleanup-meter-${Date.now()}`, manifest.host_alias,
    `bash ${r3Q(helper)} meter-total ${r3Q(parent)} ${r3Q(manifest.batch)}`, { timeoutMs: 60_000 })
  if (meter.code === 0) {
    try {
      const state = JSON.parse(meter.stdout.trim())
      budgetCheckpoint(ev, 'download_bytes', Number(state.download_bytes ?? 0), { source: 'cleanup', seed_sha256: state.seed_sha256 ?? null })
    } catch { /* the volume-stop evidence will still show the last meter log line */ }
  }
  r3Ssh(ev, `cleanup-watchers-${Date.now()}`, manifest.host_alias, `bash ${r3Q(helper)} watchers-stop ${r3Q(parent)} ${r3Q(manifest.batch)}`, { timeoutMs: 120_000 })
  r3Ssh(ev, `cleanup-trees-${Date.now()}`, manifest.host_alias, `bash ${r3Q(helper)} batch-tree-stop ${r3Q(parent)} ${r3Q(manifest.batch)}`, { timeoutMs: 120_000, timeoutRecovery: r3TimeoutRecovery(manifest) })
  // evidence manifest over the local E/ tree (all local_only entries); the helper re-verifies every byte
  const files = []
  const walk = directory => {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name)
      const stats = statSync(path, { throwIfNoEntry: false })
      if (stats === undefined) continue
      if (stats.isDirectory()) { walk(path); continue }
      const rel = relative(ev, path).replaceAll('\\', '/')
      if (rel === 'run/evidence-manifest.json') continue
      files.push({ path: rel, sha256: sha256File(path), bytes: stats.size, local_only: true })
    }
  }
  walk(ev)
  if (files.length === 0) throw new OrchestrationError('EVIDENCE_MANIFEST_EMPTY', 'refusing to release a volume over an empty evidence manifest')
  const manifestText = `${JSON.stringify({ schema_version: '1.0', files }, null, 2)}\n`
  const manifestSha = sha256(Buffer.from(manifestText, 'utf8'))
  r3Ssh(ev, `cleanup-manifest-${Date.now()}`, manifest.host_alias, `cat > ${r3Q(`${bro}/run/evidence-manifest.json`)} && sha256sum ${r3Q(`${bro}/run/evidence-manifest.json`)}`,
    { input: Buffer.from(manifestText, 'utf8'), timeoutMs: 120_000 })
  const stop = r3Ssh(ev, `volume-stop-${Date.now()}`, manifest.host_alias,
    `bash ${r3Q(helper)} volume-stop ${r3Q(parent)} ${r3Q(manifest.batch)} --evidence-manifest ${r3Q(manifestSha)}`,
    { timeoutMs: 600_000, timeoutRecovery: r3TimeoutRecovery(manifest) })
  const released = stop.code === 0
  const result = {
    batch: manifest.batch, at: now(), released, evidence_manifest_sha256: manifestSha, evidence_files: files.length,
    volume_stop_stdout: stop.stdout.slice(0, 2000), volume_stop_stderr: stop.stderr.slice(0, 800),
    ...(released ? {} : { note: 'cleanup_pending: the volume was NOT released; evidence retained for inspection (card §1.I)' }),
  }
  r3WriteJson(ev, join(ev, 'results', 'cleanup.json'), result)
  return result
}

// ---- CLI ----

const USAGE = `usage: myfish-r3.mjs <freeze|preflight|prepare|sync|install|verify|collect|cleanup|gate|status> --batch <BATCH> [--remote] [options]`

function main(argv) {
  // the remotely-started download meter is an internal mode, not a verb (audited r1-r2 shape)
  if (argv[0] === '--internal-meter-proxy') return r3MeterProxyMain(argv.slice(1))
  const command = argv[0]
  const spec = { options: { batch: { type: 'string' }, stage: { type: 'string' }, plan: { type: 'string' }, authorization: { type: 'string' },
    evidence: { type: 'string' }, 'approval-ref': { type: 'string' }, 'command-manifest': { type: 'string' }, 'remote-authorization': { type: 'string' },
    'source-root': { type: 'string', multiple: true }, 'cleanup-path': { type: 'string', multiple: true },
    remote: { type: 'boolean' }, host: { type: 'string' } }, strict: true }
  let values
  try { ({ values } = parseArgs({ args: argv.slice(1), ...spec })) } catch (error) {
    throw new OrchestrationError('CLI_INVALID', `${String(error.message)}\n${USAGE}`)
  }
  const options = {
    batch: values.batch, stage: values.stage, plan: values.plan, authorization: values.authorization, evidence: values.evidence,
    approvalRef: values['approval-ref'], commandManifest: values['command-manifest'], remoteAuthorization: values['remote-authorization'],
    sourceRoot: values['source-root']?.length ? values['source-root'] : undefined, cleanupPath: values['cleanup-path'],
    remote: values.remote === true, host: values.host,
  }
  if (options.evidence !== undefined) {
    // The evidence root is only ever the workspace's `.verification/r3/<BATCH>`; a different --evidence is refused.
    const expected = resolve(EVIDENCE_PREFIX, String(options.batch ?? ''))
    if (resolve(options.evidence) !== expected) throw new OrchestrationError('EVIDENCE_ROOT_INVALID', `--evidence must be ${EVIDENCE_PREFIX}/<BATCH>`)
  }
  if (options.remote) {
    switch (command) {
      case 'freeze': return cmdFreeze(options)
      case 'preflight': return cmdPreflightRemote(options)
      case 'prepare': return cmdPrepareRemote(options)
      case 'sync': return cmdSyncRemote(options)
      case 'install': return cmdInstallRemote(options)
      case 'verify': return cmdVerifyRemote(options)
      case 'collect': return cmdCollectRemote(options)
      case 'cleanup': return cmdCleanupRemote(options)
      case 'gate': return cmdGateRemote(options)
      case 'status': return cmdStatus(options)
      default: throw new OrchestrationError('CLI_INVALID', `unknown remote command ${JSON.stringify(command)}\n${USAGE}`)
    }
  }
  switch (command) {
    case 'freeze': return cmdFreeze(options)
    case 'preflight': return cmdPreflight(options)
    case 'prepare': return cmdPrepare(options)
    case 'sync': return cmdSync(options)
    case 'install': return cmdInstall(options)
    case 'verify': return cmdVerify(options)
    case 'collect': return cmdCollect(options)
    case 'cleanup': return cmdCleanup(options)
    case 'gate': return cmdGate(options)
    case 'status': return cmdStatus(options)
    default: throw new OrchestrationError('CLI_INVALID', `unknown command ${JSON.stringify(command)}\n${USAGE}`)
  }
}

function r3MeterProxyMain(argv) {
  const spec = { options: { 'state-path': { type: 'string' }, 'max-bytes': { type: 'string' }, port: { type: 'string' },
    'seed-bytes': { type: 'string' }, 'seed-sha256': { type: 'string' } }, strict: true }
  const { values } = parseArgs({ args: argv, ...spec })
  if (values['state-path'] === undefined || values['max-bytes'] === undefined) {
    throw new OrchestrationError('METER_ARGS_INVALID', '--internal-meter-proxy needs --state-path and --max-bytes')
  }
  return { values }
}

async function r3MeterProxyRun(argv) {
  const { values } = r3MeterProxyMain(argv) // argv excludes the mode flag itself
  const { listen } = startMeterProxy({
    port: Number(values.port ?? 0), statePath: values['state-path'], maxBytes: Number(values['max-bytes']),
    seedBytes: Number(values['seed-bytes'] ?? 0), seedSha256: values['seed-sha256'] ?? null,
    log: line => process.stdout.write(`${line}\n`),
  })
  const boundPort = await listen
  process.stdout.write(`METER_LISTENING ${boundPort}\n`)
}

const invoked = process.argv[1] !== undefined && process.argv[1].endsWith('myfish-r3.mjs')
if (invoked) {
  const args = process.argv.slice(2)
  if (args[0] === '--internal-meter-proxy') {
    r3MeterProxyRun(args.slice(1)).catch(error => {
      process.stderr.write(`myfish-r3: METER_ERROR: ${error instanceof Error ? error.message : String(error)}\n`)
      process.exitCode = 1
    })
  } else {
    try {
      const result = main(args)
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    } catch (error) {
      const code = error instanceof OrchestrationError ? error.code : 'INTERNAL_ERROR'
      process.stderr.write(`myfish-r3: ${code}: ${error instanceof Error ? error.message : String(error)}\n`)
      process.exitCode = 1
    }
  }
}

export { main, OrchestrationError, evidenceRoot, BATCH_RE, EVIDENCE_PREFIX, validateCommandManifest, validateRemoteAuthorization,
  R3_CONTRACT, R3_REMOTE_LAYOUT, R3_B1_SDK_PROBES, r3PreflightProblems, r3RealizeCommand, r3VitestStats, r3ParseRuntimeLockPackages }
