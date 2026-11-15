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
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, renameSync } from 'node:fs'
import { isAbsolute, dirname, join, relative, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { parseArgs } from 'node:util'

const BATCH_RE = /^r3-\d{8}T\d{6}Z-[0-9a-f]{8}$/
const EVIDENCE_PREFIX = '.verification/r3'
/** Evidence-hashing bounds: a bigger tree is a failure, not a silent truncation. */
const MAX_FILES = 4096
const MAX_FILE_BYTES = 16 * 1024 * 1024
const MAX_LOG_BYTES = 8 * 1024 * 1024
const ALLOWED_ARGV_HEADS = new Set(['node', 'npm', 'pnpm'])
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

// ---- CLI ----

const USAGE = `usage: myfish-r3.mjs <freeze|preflight|prepare|sync|install|verify|collect|cleanup|gate|status> --batch <BATCH> [options]`

function main(argv) {
  const command = argv[0]
  const spec = { options: { batch: { type: 'string' }, stage: { type: 'string' }, plan: { type: 'string' }, authorization: { type: 'string' },
    evidence: { type: 'string' }, 'approval-ref': { type: 'string' }, 'command-manifest': { type: 'string' }, 'remote-authorization': { type: 'string' },
    'source-root': { type: 'string', multiple: true }, 'cleanup-path': { type: 'string', multiple: true } }, strict: true }
  let values
  try { ({ values } = parseArgs({ args: argv.slice(1), ...spec })) } catch (error) {
    throw new OrchestrationError('CLI_INVALID', `${String(error.message)}\n${USAGE}`)
  }
  const options = {
    batch: values.batch, stage: values.stage, plan: values.plan, authorization: values.authorization, evidence: values.evidence,
    approvalRef: values['approval-ref'], commandManifest: values['command-manifest'], remoteAuthorization: values['remote-authorization'],
    sourceRoot: values['source-root']?.length ? values['source-root'] : undefined, cleanupPath: values['cleanup-path'],
  }
  if (options.evidence !== undefined) {
    // The evidence root is only ever the workspace's `.verification/r3/<BATCH>`; a different --evidence is refused.
    const expected = resolve(EVIDENCE_PREFIX, String(options.batch ?? ''))
    if (resolve(options.evidence) !== expected) throw new OrchestrationError('EVIDENCE_ROOT_INVALID', `--evidence must be ${EVIDENCE_PREFIX}/<BATCH>`)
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

const invoked = process.argv[1] !== undefined && process.argv[1].endsWith('myfish-r3.mjs')
if (invoked) {
  try {
    const result = main(process.argv.slice(2))
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  } catch (error) {
    const code = error instanceof OrchestrationError ? error.code : 'INTERNAL_ERROR'
    process.stderr.write(`myfish-r3: ${code}: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}

export { main, OrchestrationError, evidenceRoot, BATCH_RE, EVIDENCE_PREFIX, validateCommandManifest, validateRemoteAuthorization }
