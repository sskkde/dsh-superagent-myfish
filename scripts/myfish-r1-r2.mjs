#!/usr/bin/env node
/**
 * myfish-r1-r2.mjs — thin orchestration / freeze / metering / acceptance CLI for the
 * DSH-my-fish R1 closure + R2 unattended batch (plan v1.0, UA-Q1..Q17, U00..U15, UG0..UG4).
 *
 * Fixed public verbs: freeze prepare sync resolve-lock install host verify gate collect cleanup status
 * Fixed internal mode: --internal-meter-proxy (started remotely by scripts/myfish-remote-env.sh;
 *                       not part of the public verb set, covered by its own guard tests).
 *
 * Hard guardrails (plan §3/§4/§10/§11/§12):
 *   - strict argv parsing; unknown verb/flag → exit 2; --stage whitelisted per verb;
 *   - every interpolated remote value is validated against a strict pattern before use;
 *   - budget metering with a persistent, monotonic local checkpoint (no silent resets);
 *   - sync only transfers manifest-listed files, refuses symlinks and secret-looking files;
 *   - resolve-lock is a pure deterministic link-only generator (no network, no PM solve);
 *   - gate verdicts are re-derived from RAW receipts/results, never hand-written PASS;
 *   - empty required-assertion or required-command lists are gate blockers, never vacuous PASS.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync, readdirSync, lstatSync, rmSync, renameSync, appendFileSync, statfsSync, openSync, writeSync, fsyncSync, closeSync, readlinkSync, unlinkSync } from 'node:fs'
import { dirname, join, resolve, sep, basename, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import http from 'node:http'
import net from 'node:net'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const SA_ROOT = resolve(SCRIPT_DIR, '..')
const WORKSPACE = resolve(SA_ROOT, '..')

const VERBS = ['freeze', 'preflight', 'parent-finalize', 'prepare', 'sync', 'resolve-lock', 'install', 'host', 'verify', 'gate', 'collect', 'cleanup', 'status']
const STAGES = ['baseline', 'r1', 'r2', 'closure']
const STAGE_PER_VERB = {
  sync: ['baseline', 'r1', 'r2'],
  'resolve-lock': ['baseline', 'r1', 'r2'],
  install: ['baseline', 'r1', 'r2'],
  verify: ['baseline', 'r1', 'r2'],
  host: ['r1', 'r2'],
  gate: ['baseline', 'r1', 'r2', 'closure'],
}
const HOST_ACTIONS = ['start', 'stop', 'status']
const TARGETS = ['qq', 'core']
const REPOS = { sa: 'dsh-superagent-myfish-fork', qq: 'dsh-qq-onebot-bridge-myfish-fork', core: 'dsh-my-fish' }
const BATCH_RE = /^u-\d{8}T\d{6}Z-[0-9a-f]{8}$/
const HOST_ALIAS_RE = /^[\w][\w.-]*$/
const PKG_NAME_RE = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i
const REGISTRY_HOST = 'registry.npmjs.org'
const REGISTRY = `https://${REGISTRY_HOST}`
const SSH_FLAGS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-o', 'StrictHostKeyChecking=yes']
const CMD_TIMEOUT_MS = 900_000
const SA_REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const PNPM_VERSION = '11.7.0'
const WS_VERSION = '8.22.0'
const SKIP_DIRS = new Set(['.git', 'node_modules', '.pnpm-store', 'dist', 'lib', '.verification'])
// the QQ bridge is a plain-JS repository: lib/ is its source, not build output
const SKIP_DIRS_QQ = new Set(['.git', 'node_modules', '.pnpm-store', '.verification'])
const SKIP_DIRS_FOR = { qq: SKIP_DIRS_QQ }
const SECRET_RE = /(^|\/)(\.env(\..+)?|\.npmrc|id_rsa|id_ed25519|credentials(\.json)?|.*\.pem|.*-token\.txt)$/i
const PGK = '0.2.1-rc.2'
const MIN_FS_FREE_BYTES = 3_221_225_472
// 2026-11-13 user authorization: the 256 MiB available-memory guard is disabled for the remaining
// acceptance attempt. The runtime watcher no longer kills the registered tree on low memory and the
// pre-command admission probe no longer refuses heavy work. The closure gate still re-derives the
// 256 MiB floor from RAW samples (GATE_MIN_AVAILABLE_MEM_MIB), so an unguarded run that dips below
// the old reserve can never be reported as PASS.
const MIN_AVAILABLE_MEM_MIB = 0
const GATE_MIN_AVAILABLE_MEM_MIB = 256
const DISK_PEAK_CAP_BYTES = 6_442_450_944
// 2026-11-13 authorization added 10 GB to the metered download budget (old cap 2 GiB).
const DOWNLOAD_CAP_BYTES = 12_147_483_648
// Plan §4.2: the parent of THIS attempt is the last registered failed attempt, and the frozen download
// floor is the accounted inherited total (2029365560 B measured + 230524780 B tail bound = 2259890340 B,
// see .verification/r1-r2/u-20261113T055500Z-4f21b3bf/inputs/parent-chain.json).
// 2026-11-14 chain advance (successor of u-20261114T044126Z-fad05017): the predecessor aborted at its
// baseline install on a guard-latch reader race (fixed as 修复 D: atomic heartbeat write), was wound down
// with a full collect + released volume, and closed at a metered cumulative of 3,177,878,388 B (its
// cleanup.json); the seed inherits that real total so parent-chain accounting is never reset or
// understated. Exported for the guard spec fixtures, which must always track the live values.
export const PARENT_BATCH_ID = 'u-20261114T044126Z-fad05017'
export const PARENT_DOWNLOAD_BYTES = 3_177_878_388
// Plan §4.3 B07: bounded remote loop/ext4 volume + fixed control write set + local evidence budget.
const VOLUME_IMAGE_BYTES = 5_368_709_120
const CONTROL_CAP_BYTES = 67_108_864
const LOCAL_BUDGET_CAP_BYTES = 805_306_368
const CONTROL_REL = 'control'
/** Files in inputs/parent-final that are receipts for the anchor itself, not collected parent material. */
const PARENT_FINAL_RECEIPTS = ['parent-finalize.json', 'parent-probe-absent.txt']
const HELPER_REL = 'myfish-remote-env.sh'
const HEARTBEAT_MAX_MS = 5000

class Fail extends Error {}

function requiredPathEnv(name) {
  const value = process.env[name]?.trim()
  if (!value) throw new Fail(`${name} is required`)
  if (!value.startsWith('/') || value.split('/').includes('..')) {
    throw new Fail(`${name} must be an absolute path without traversal`)
  }
  return value.replace(/\/+$/u, '') || '/'
}
function runtimeRoot() { return requiredPathEnv('MYFISH_RUNTIME_ROOT') }
function projectRoot() { return requiredPathEnv('MYFISH_R1_R2_PROJECT_ROOT') }

// ---------------------------------------------------------------- utilities

function die(code, message) {
  process.stderr.write(`myfish-r1-r2: ${message}\n`)
  process.exit(code)
}
function sha256Bytes(buf) {
  return createHash('sha256').update(buf).digest('hex')
}
function sha256File(path) {
  return sha256Bytes(readFileSync(path))
}
function assertLocalWriteFree(path) {
  let dir = dirname(path)
  while (!existsSync(dir)) dir = dirname(dir)
  const fs = statfsSync(dir)
  const free = Number(fs.bavail) * Number(fs.bsize)
  if (free < MIN_FS_FREE_BYTES) throw new Fail(`local disk guard: only ${free} bytes free (< ${MIN_FS_FREE_BYTES}); refusing write ${path}`)
}
function writeTextAtomicRaw(path, text) {
  mkdirSync(dirname(path), { recursive: true })
  assertLocalWriteFree(path)
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
  const fd = openSync(tmp, 'w', 0o600)
  try { writeSync(fd, text); fsyncSync(fd) } finally { closeSync(fd) }
  renameSync(tmp, path)
  const dirFd = openSync(dirname(path), 'r')
  try { fsyncSync(dirFd) } finally { closeSync(dirFd) }
}
export function writeTextAtomic(path, text) {
  assertLocalWriteFree(path)
  // Reserve BEFORE creating parent dirs: missingDirsUnderEvidence must still see them, or their metadata is free.
  const reservation = localBudgetReserveFor(path, Buffer.byteLength(text))
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
  const fd = openSync(tmp, 'w', 0o600)
  try { writeSync(fd, text); fsyncSync(fd) } finally { closeSync(fd) }
  renameSync(tmp, path)
  const dirFd = openSync(dirname(path), 'r')
  try { fsyncSync(dirFd) } finally { closeSync(dirFd) }
  localBudgetCommitFor(path, reservation)
}
function writeBytesAtomic(path, buf, priorReservation = undefined) {
  assertLocalWriteFree(path)
  // A caller that already knows the incoming size (collect's remote inventory) reserves BEFORE the fetch;
  // the fetched bytes then commit against that same reservation instead of silently reserving after download.
  const reservation = priorReservation ?? localBudgetReserveFor(path, buf.length)
  // Parent dirs are created AFTER the reservation so missingDirsUnderEvidence could count them.
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
  const fd = openSync(tmp, 'w', 0o600)
  try { writeSync(fd, buf); fsyncSync(fd) } finally { closeSync(fd) }
  renameSync(tmp, path)
  const dirFd = openSync(dirname(path), 'r')
  try { fsyncSync(dirFd) } finally { closeSync(dirFd) }
  localBudgetCommitFor(path, reservation)
}
function writeJsonAtomic(path, value) {
  writeTextAtomic(path, JSON.stringify(value, null, 2) + '\n')
}

/**
 * Publish a result file atomically for a READER THAT POLLS (the isolated-host fixture's done.json):
 * unique temp file in the same directory, fsync, then rename. A concurrent `cat`/readFileSync sees
 * either the previous file or the complete new one — never an empty or half-written JSON. This is
 * deliberately NOT the local-evidence budget writer above: it runs inside the remote fixture process
 * (imported by tests/fixtures/myfish-isolated-host.mjs), where no local ledger exists.
 */
export function publishDoneAtomic(path, text) {
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  const fd = openSync(tmp, 'w', 0o600)
  try { writeSync(fd, text); fsyncSync(fd) } finally { closeSync(fd) }
  renameSync(tmp, path)
}

// ------------------------------------------------- local evidence write budget (plan §4.3)
// Every artifact the CLI writes into the evidence tree is accounted with allocated-block
// rounding + directory metadata allowance against LOCAL_BUDGET_CAP_BYTES (768 MiB). The ledger
// is durable: crash recovery re-derives committed bytes from an actual scan (orphan .part/.tmp
// files keep counting — a deleted-but-open file cannot free budget without a confirmed scan)
// and high-water is never reset. The CLI process is the single local writer; unknown writers
// are outside the write set and any unexpected tree growth shows up at the next scan.
let LOCAL_EV = null
let LOCAL_LEDGER = null
const LOCAL_BLOCK = 4096
const LOCAL_LOCKS = new Map()
const LOCAL_STARTTIME_CACHE = new Map()

function localBudgetLedgerPath(ev) { return join(ev, 'budget', 'local-write-budget.json') }
function localWriterLockPath(ev) { return join(ev, 'budget', 'local-writer.lock') }

/** Linux boot-relative start time of a pid (field 22 of /proc/<pid>/stat), or undefined when the pid is gone. */
function procStartTime(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined
  const cached = LOCAL_STARTTIME_CACHE.get(pid)
  if (cached !== undefined) return cached
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const close = stat.lastIndexOf(')')
    const fields = stat.slice(close + 2).trim().split(/\s+/u)
    const value = fields[19] // field 22 overall: state is field 3, so starttime is index 19 after it
    if (value !== undefined && /^\d+$/u.test(value)) { LOCAL_STARTTIME_CACHE.set(pid, value); return value }
    return undefined
  } catch { return undefined }
}

function releaseLocalWriterLock(ev) {
  const held = LOCAL_LOCKS.get(ev)
  if (held === undefined) return
  LOCAL_LOCKS.delete(ev)
  try {
    const raw = readFileSync(held.path, 'utf8')
    const record = JSON.parse(raw)
    if (record.pid === process.pid && record.starttime === held.starttime) unlinkSync(held.path)
  } catch { /* A missing/replaced lock is not ours to remove. */ }
}

/**
 * Enforce one local writer per evidence root with an OS-level exclusive create. A crashed writer leaves a lock
 * whose pid+starttime no longer matches; only such a stale record is renamed aside and taken over. A live
 * second process fails closed instead of racing the durable ledger.
 */
function acquireLocalWriterLock(ev) {
  if (LOCAL_LOCKS.has(ev)) return
  mkdirSync(join(ev, 'budget'), { recursive: true, mode: 0o700 })
  const path = localWriterLockPath(ev)
  const starttime = procStartTime(process.pid) ?? '0'
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(path, 'wx', 0o600)
      try { writeSync(fd, JSON.stringify({ pid: process.pid, starttime, at: new Date().toISOString() })); fsyncSync(fd) } finally { closeSync(fd) }
      LOCAL_LOCKS.set(ev, { path, starttime })
      process.once('exit', () => releaseLocalWriterLock(ev))
      return
    } catch (error) {
      if (error?.code !== 'EEXIST') throw new Fail(`local writer lock failed: ${String(error)}`)
      let record
      try { record = JSON.parse(readFileSync(path, 'utf8')) } catch { record = undefined }
      const live = record === undefined ? false : procStartTime(Number(record.pid)) === record.starttime
      if (live) throw new Fail(`another local writer already holds ${path} (pid ${record.pid}); one writer per evidence root`)
      // Stale (crashed) writer: keep the evidence and take over atomically.
      try { renameSync(path, `${path}.stale.${process.pid}.${Date.now()}`) } catch { /* Another contender won; retry. */ }
    }
  }
  throw new Fail(`local writer lock could not be acquired: ${path}`)
}

function allocBytesOf(path) {
  let st
  try { st = lstatSync(path) } catch { return 0 }
  if (st.isSymbolicLink()) throw new Fail(`local write budget refuses symlink in evidence tree: ${path}`)
  const blocks = Number(st.blocks ?? 0) * 512
  const apparent = Math.ceil(st.size / LOCAL_BLOCK) * LOCAL_BLOCK
  const dirExtra = st.isDirectory() ? LOCAL_BLOCK : 0
  return Math.max(blocks, apparent) + dirExtra
}

/** Bytes of files already unlinked but still open by any process under this evidence tree (§4.3: they keep counting). */
function deletedOpenBytes(ev) {
  let total = 0
  let pids
  try { pids = readdirSync('/proc') } catch { return 0 }
  for (const name of pids) {
    if (!/^\d+$/u.test(name)) continue
    let fds
    try { fds = readdirSync(`/proc/${name}/fd`) } catch { continue }
    for (const fd of fds) {
      let target
      try { target = readlinkSync(`/proc/${name}/fd/${fd}`) } catch { continue }
      if (!target.endsWith(' (deleted)')) continue
      const clean = target.slice(0, -' (deleted)'.length)
      if (!(clean === ev || clean.startsWith(ev + sep))) continue
      try {
        const st = statSync(`/proc/${name}/fd/${fd}`)
        total += Math.max(Number(st.blocks ?? 0) * 512, Math.ceil(Number(st.size) / LOCAL_BLOCK) * LOCAL_BLOCK)
      } catch { /* The fd closed between readlink and stat. */ }
    }
  }
  return total
}

function localBudgetScan(ev) {
  let total = deletedOpenBytes(ev)
  const visit = dir => {
    total += allocBytesOf(dir)
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      const st = lstatSync(p)
      if (st.isDirectory()) visit(p)
      else total += allocBytesOf(p)
    }
  }
  visit(ev)
  return total
}

export function localBudgetInit(ev) {
  acquireLocalWriterLock(ev)
  LOCAL_EV = ev
  const path = localBudgetLedgerPath(ev)
  const SELF_ALLOWANCE = 1_048_576
  if (existsSync(path)) {
    const ledger = readJson(path)
    if (ledger.schema_version !== '1.0' || ledger.batch_id !== basename(ev)) throw new Fail('local write budget ledger failed schema/batch check')
    const scanned = localBudgetScan(ev)
    // Crash-pending reservations are NOT zeroed: an entry whose file now exists is already in the scan and is
    // resolved; an entry whose file never appeared stays pending (the crashed writer may have died after reserving).
    const unresolved = []
    let pending = 0
    for (const entry of ledger.pending_entries ?? []) {
      // Only a matching committed NONCE proves this reservation completed; mere target existence can be the
      // OLD file of a replacement whose rename never happened (discarding it would under-count the temp).
      if (entry.nonce !== undefined && ledger.commits?.[String(entry.rel)] === entry.nonce) continue
      const projected = Number(entry.projected)
      // A malformed pending row is NOT dropped: doing so would recompute pending_bytes from the remaining
      // rows and silently zero unknown crash-pending bytes. Fail closed instead.
      if (!Number.isSafeInteger(projected) || projected < 0) throw new Fail(`local write budget ledger has a malformed pending reservation: ${JSON.stringify(entry).slice(0, 200)}`)
      unresolved.push(entry)
      pending += projected
    }
    ledger.recovery = { at: new Date().toISOString(), scanned_committed_bytes: scanned, unresolved_pending_bytes: pending }
    ledger.pending_bytes = pending
    ledger.pending_entries = unresolved
    ledger.committed_bytes = scanned
    ledger.high_water_bytes = Math.max(Number(ledger.high_water_bytes ?? 0), scanned + pending)
    ledger.cap_bytes = LOCAL_BUDGET_CAP_BYTES
    LOCAL_LEDGER = ledger
    writeTextAtomicRaw(path, canonical(ledger))
    return ledger
  }
  const initial = localBudgetScan(ev)
  LOCAL_LEDGER = {
    schema_version: '1.0', batch_id: basename(ev), initial_bytes: initial,
    committed_bytes: initial + SELF_ALLOWANCE, pending_bytes: 0, pending_entries: [],
    high_water_bytes: initial + SELF_ALLOWANCE, cap_bytes: LOCAL_BUDGET_CAP_BYTES,
    self_allowance_bytes: SELF_ALLOWANCE, single_writer: 'OS lock budget/local-writer.lock (pid+starttime)',
    updated_at: new Date().toISOString(),
  }
  writeTextAtomicRaw(path, canonical(LOCAL_LEDGER))
  return LOCAL_LEDGER
}

function underEvidenceTree(path) {
  return LOCAL_EV !== null && (path === LOCAL_EV || path.startsWith(LOCAL_EV + sep))
}

function missingDirsUnderEvidence(path) {
  let count = 0
  let dir = dirname(path)
  while (LOCAL_EV !== null && dir.startsWith(LOCAL_EV) && dir !== LOCAL_EV && !existsSync(dir)) { count++; dir = dirname(dir) }
  return count
}

function localBudgetProjected(path, bytes) {
  // Old file (replacement keeps BOTH until rename), the new temp/final bytes, a dirent, and any new ancestor dirs.
  const old = existsSync(path) ? allocBytesOf(path) : 0
  return old + Math.ceil(bytes / LOCAL_BLOCK) * LOCAL_BLOCK + LOCAL_BLOCK + missingDirsUnderEvidence(path) * LOCAL_BLOCK
}

export function localBudgetReserveFor(path, bytes, hint = {}) {
  if (!underEvidenceTree(path) || !LOCAL_LEDGER) return null
  const rel = relative(LOCAL_EV, path)
  const dirs = missingDirsUnderEvidence(path) * LOCAL_BLOCK
  const projected = hint.projected ?? localBudgetProjected(path, bytes)
  // Deleted-but-open files are counted conservatively again here: they cannot free budget until a confirmed scan.
  const total = Number(LOCAL_LEDGER.committed_bytes) + Number(LOCAL_LEDGER.pending_bytes) + projected + deletedOpenBytes(LOCAL_EV)
  if (total > LOCAL_BUDGET_CAP_BYTES) {
    throw new Fail(`local evidence budget exceeded: ${total} > ${LOCAL_BUDGET_CAP_BYTES} bytes (write ${rel} refused; the stage cannot PASS with an over-budget write set)`)
  }
  LOCAL_LEDGER.pending_bytes = Number(LOCAL_LEDGER.pending_bytes) + projected
  const nonce = `${Date.now().toString(36)}-${Math.random().toString(16).slice(2)}`
  LOCAL_LEDGER.pending_entries = [...(LOCAL_LEDGER.pending_entries ?? []), { rel, projected, dirs, nonce, at: new Date().toISOString() }]
  LOCAL_LEDGER.updated_at = new Date().toISOString()
  writeTextAtomicRaw(localBudgetLedgerPath(LOCAL_EV), canonical(LOCAL_LEDGER))
  return { rel, projected, dirs, nonce }
}

export function localBudgetCommitFor(path, reservation) {
  if (!underEvidenceTree(path) || !LOCAL_LEDGER || !reservation) return
  const rel = relative(LOCAL_EV, path)
  const actual = allocBytesOf(path)
  const entries = { ...(LOCAL_LEDGER.entries ?? {}) }
  const prior = Number(entries[rel] ?? 0)
  entries[rel] = actual
  LOCAL_LEDGER.entries = entries
  // Directory allocation created by this write is added once; the next full scan re-derives the exact tree total.
  LOCAL_LEDGER.committed_bytes = Number(LOCAL_LEDGER.committed_bytes) + actual - prior + Number(reservation.dirs ?? 0)
  LOCAL_LEDGER.pending_bytes = Math.max(0, Number(LOCAL_LEDGER.pending_bytes) - reservation.projected)
  LOCAL_LEDGER.commits = { ...(LOCAL_LEDGER.commits ?? {}), [rel]: reservation.nonce }
  LOCAL_LEDGER.pending_entries = (LOCAL_LEDGER.pending_entries ?? []).filter(entry => entry.rel !== rel || (entry.nonce !== undefined && entry.nonce !== reservation.nonce))
  LOCAL_LEDGER.high_water_bytes = Math.max(Number(LOCAL_LEDGER.high_water_bytes ?? 0), Number(LOCAL_LEDGER.committed_bytes) + Number(LOCAL_LEDGER.pending_bytes) + deletedOpenBytes(LOCAL_EV))
  LOCAL_LEDGER.updated_at = new Date().toISOString()
  writeTextAtomicRaw(localBudgetLedgerPath(LOCAL_EV), canonical(LOCAL_LEDGER))
}
function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}
function canonical(value) {
  return JSON.stringify(value, null, 2) + '\n'
}

/** Strict flag parser: only known flags, each expecting a value; anything else is fatal. */
function parseArgv(argv, spec) {
  const out = {}
  const known = new Set(Object.keys(spec))
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    if (!known.has(flag)) throw new Fail(`unknown argument: ${flag}`)
    const value = argv[i + 1]
    if (value === undefined || value === '') throw new Fail(`missing value for ${flag}`)
    if (spec[flag].array) {
      out[spec[flag].name] = out[spec[flag].name] ?? []
      out[spec[flag].name].push(value)
    } else {
      if (out[spec[flag].name] !== undefined) throw new Fail(`repeated flag: ${flag}`)
      out[spec[flag].name] = value
    }
    i++
  }
  return out
}

function evidenceRoot(batch, explicit) {
  if (!BATCH_RE.test(batch)) throw new Fail(`batch id outside policy: ${batch}`)
  const root = explicit ? resolve(explicit) : join(WORKSPACE, '.verification/r1-r2', batch)
  if (!root.startsWith(join(WORKSPACE, '.verification/r1-r2') + sep)) throw new Fail(`evidence root escapes policy: ${root}`)
  return root
}

function loadFreeze(ev) {
  const path = join(ev, 'plan-freeze.json')
  if (!existsSync(path)) throw new Fail(`plan-freeze.json missing under ${ev}; run freeze first`)
  const freeze = readJson(path)
  if (freeze.schema_version !== '1.0' || !BATCH_RE.test(freeze.batch_id)) throw new Fail('plan-freeze.json failed schema check')
  if (!HOST_ALIAS_RE.test(freeze.host_alias ?? '')) throw new Fail(`host alias outside policy: ${freeze.host_alias}`)
  return freeze
}

function ensureRun(ev, batch) {
  const path = join(ev, 'run.json')
  if (existsSync(path)) return readJson(path)
  const run = {
    schema_version: '1.0', batch_id: batch, status: 'RUNNING', current_task: 'unknown',
    tasks: {}, revisions: {}, budgets: { download_bytes_used: 0 }, processes: [], history: [],
  }
  writeJsonAtomic(path, run)
  return run
}
/**
 * Why a `sa-vitest-full` exception cannot quote this result file (undefined when it can). The full-vitest result of a
 * stage has one canonical name, so a failed full-vitest receipt cannot borrow the green targeted R1 JSON.
 */
export function fullVitestClaimProblem(stage, candidateRef) {
  const base = basename(String(candidateRef ?? ''))
  if (base === '') return 'claim names no candidate result'
  if (!base.endsWith('.json')) return 'claim names a non-vitest candidate result'
  const canonicalBase = `${stage}-sa-vitest-full.json`
  if (base !== canonicalBase) return `full-vitest exception must quote ${canonicalBase}, not ${base}`
  return undefined
}

/**
 * Why an aggregate stage receipt cannot be trusted as the basis of a gate re-derivation (undefined when it can).
 * The receipt must live at its single canonical path, match the hash the gate input recorded, declare this stage and
 * have been produced for the frozen revision — otherwise a gate input could point at an older cycle's summary.
 */
export function stageReceiptProblem({ bound, name, stage, revision, ev }) {
  if (typeof bound?.file !== 'string' || typeof bound?.sha256 !== 'string') return `gate input does not bind the ${name} stage receipt`
  const canonical = `commands/${name}-${stage}.json`
  if (bound.file !== canonical) return `gate input points the ${name} stage receipt at ${bound.file}, not the canonical ${canonical}`
  const path = join(ev, canonical)
  if (!existsSync(path)) return `stage receipt missing: ${canonical}`
  if (sha256File(path) !== bound.sha256) return `stage receipt changed after the gate input was built: ${canonical}`
  const receipt = readJson(path)
  if (receipt.stage !== stage) return `${canonical} reports stage ${String(receipt.stage)}, not ${stage}`
  if (revision === undefined || receipt.source_revision !== revision) return `${canonical} was produced for ${String(receipt.source_revision)}, not the frozen ${String(revision)}`
  return undefined
}

/** The revision frozen for a stage (what an aggregate receipt must prove it was produced for). */
function frozenRevision(ev, stage) {
  return readJson(join(ev, 'run.json')).revisions?.[stage]
}
function saveRun(ev, run) {
  writeJsonAtomic(join(ev, 'run.json'), run)
}
function runEvent(ev, event, extra = {}) {
  const run = readJson(join(ev, 'run.json'))
  run.history = [...(run.history ?? []), { at: new Date().toISOString(), event, ...extra }].slice(-500)
  saveRun(ev, run)
}

/** Walk a repository worktree into a manifest; symlinks recorded (never followed); secrets rejected. */
/**
 * The frozen assertion set per stage (§9). Exact membership — not a per-group floor — so an input file cannot drop
 * assertions and still pass. Adding/removing a required assertion is a tool change: it re-freezes the revision.
 * The r2 set is filled in before `--stage r2` may gate (the gate fails closed while it is empty).
 */
/** Frozen id→file pairs: an assertion only counts when it passes in the file it declares. */
export const REQUIRED_ASSERTION_FILES = {
  r1: [
    { id: 'UT02-NEG-01', file: 'tests/r1-channel.spec.ts' },
    { id: 'UT02-NEG-02', file: 'tests/r1-channel.spec.ts' },
    { id: 'UT02-NEG-03', file: 'tests/r1-channel.spec.ts' },
    { id: 'UT02-NEG-04', file: 'tests/r1-channel.spec.ts' },
    { id: 'UT02-NEG-05', file: 'tests/r1-channel.spec.ts' },
    { id: 'UT03-POS-01', file: 'tests/r1-channel.spec.ts' },
    { id: 'UT03-NEG-01', file: 'tests/r1-channel.spec.ts' },
    { id: 'UT03-NEG-02', file: 'tests/r1-channel.spec.ts' },
    { id: 'UT03-POS-02', file: 'tests/r1-channel.spec.ts' },
    { id: 'UT04-NEG-01', file: 'tests/r1-durable.spec.ts' },
    { id: 'UT04-POS-01', file: 'tests/r1-durable.spec.ts' },
    { id: 'UT04-NEG-02', file: 'tests/r1-durable.spec.ts' },
    { id: 'UT04-POS-02', file: 'tests/r1-durable.spec.ts' },
    { id: 'UT04-NEG-03', file: 'tests/r1-durable.spec.ts' },
    { id: 'UT05-POS-01', file: 'tests/r1-channel.spec.ts' },
    { id: 'UT05-NEG-01', file: 'tests/r1-channel.spec.ts' },
    { id: 'UT05-NEG-02', file: 'tests/r1-channel.spec.ts' },
    { id: 'UT06-NEG-01', file: 'tests/r1-channel.spec.ts' },
    { id: 'UT06-POS-01', file: 'tests/r1-channel.spec.ts' },
    { id: 'UT06-NEG-02', file: 'tests/r1-channel.spec.ts' },
    { id: 'UT02-NEG-06', file: 'tests/r1-channel.spec.ts' },
    { id: 'UT06-NEG-03', file: 'tests/r1-durable.spec.ts' },
    { id: 'UT06-NEG-04', file: 'tests/r1-durable.spec.ts' },
    { id: 'UT02-NEG-07', file: 'tests/r1-channel.spec.ts' },
    { id: 'UT05-NEG-03', file: 'tests/r1-channel.spec.ts' },
    // 2026-11-13 补齐批次新增（方案 §1.3 B/E 矩阵）：修复断言随 vitest-full 在两阶段都必须通过。
    { id: 'B01-NEG-01', file: 'tests/tools.spec.ts' },
    { id: 'B02-NEG-01', file: 'tests/r1-durable.spec.ts' },
    { id: 'B02-POS-01', file: 'tests/r1-durable.spec.ts' },
    { id: 'B03-NEG-01', file: 'tests/r1-r2-product-path.spec.ts' },
    { id: 'B05-POS-01', file: 'tests/tools.spec.ts' },
  ],
  r2: [
    // R1 回归（25 条，随 --stage r2 的 vitest-full 重跑）：id→file 与 r1 冻结映射一致，不得省略。
    { id: 'UT02-NEG-01', file: 'tests/r1-channel.spec.ts' },
    { id: 'UT02-NEG-02', file: 'tests/r1-channel.spec.ts' },
    { id: 'UT02-NEG-03', file: 'tests/r1-channel.spec.ts' },
    { id: 'UT02-NEG-04', file: 'tests/r1-channel.spec.ts' },
    { id: 'UT02-NEG-05', file: 'tests/r1-channel.spec.ts' },
    { id: 'UT02-NEG-06', file: 'tests/r1-channel.spec.ts' },
    { id: 'UT02-NEG-07', file: 'tests/r1-channel.spec.ts' },
    { id: 'UT03-POS-01', file: 'tests/r1-channel.spec.ts' },
    { id: 'UT03-NEG-01', file: 'tests/r1-channel.spec.ts' },
    { id: 'UT03-NEG-02', file: 'tests/r1-channel.spec.ts' },
    { id: 'UT03-POS-02', file: 'tests/r1-channel.spec.ts' },
    { id: 'UT04-NEG-01', file: 'tests/r1-durable.spec.ts' },
    { id: 'UT04-POS-01', file: 'tests/r1-durable.spec.ts' },
    { id: 'UT04-NEG-02', file: 'tests/r1-durable.spec.ts' },
    { id: 'UT04-POS-02', file: 'tests/r1-durable.spec.ts' },
    { id: 'UT04-NEG-03', file: 'tests/r1-durable.spec.ts' },
    { id: 'UT05-POS-01', file: 'tests/r1-channel.spec.ts' },
    { id: 'UT05-NEG-01', file: 'tests/r1-channel.spec.ts' },
    { id: 'UT05-NEG-02', file: 'tests/r1-channel.spec.ts' },
    { id: 'UT05-NEG-03', file: 'tests/r1-channel.spec.ts' },
    { id: 'UT06-NEG-01', file: 'tests/r1-channel.spec.ts' },
    { id: 'UT06-POS-01', file: 'tests/r1-channel.spec.ts' },
    { id: 'UT06-NEG-02', file: 'tests/r1-channel.spec.ts' },
    { id: 'UT06-NEG-03', file: 'tests/r1-durable.spec.ts' },
    { id: 'UT06-NEG-04', file: 'tests/r1-durable.spec.ts' },
    // 2026-11-13 补齐批次新增（B01–B06/E02–E04）：全部随 vitest-full 重跑，门禁逐条重导。
    { id: 'B01-NEG-01', file: 'tests/tools.spec.ts' },
    { id: 'B02-NEG-01', file: 'tests/r1-durable.spec.ts' },
    { id: 'B02-POS-01', file: 'tests/r1-durable.spec.ts' },
    { id: 'B03-NEG-01', file: 'tests/r1-r2-product-path.spec.ts' },
    { id: 'B04-POS-01', file: 'tests/r1-r2-product-path.spec.ts' },
    { id: 'B05-POS-01', file: 'tests/tools.spec.ts' },
    { id: 'B06-NEG-01', file: 'tests/r1-r2-product-path.spec.ts' },
    { id: 'E02-POS-01', file: 'tests/e02-apply.spec.ts' },
    { id: 'E03-POS-01', file: 'tests/r1-r2-product-path.spec.ts' },
    { id: 'E03-NEG-01', file: 'tests/r1-r2-product-path.spec.ts' },
    { id: 'E04-POS-01', file: 'tests/runtime-concurrency.spec.ts' },
    { id: 'E04-POS-02', file: 'tests/runtime-concurrency.spec.ts' },
    // R2 本波次（32 条，含两项复核修复新增：UT07-NEG-03 会话 fail-closed/fence、UT18-NEG-02 路由确认句 Dialogue 门）。
    { id: 'UT02-POS-04', file: 'tests/r2-roles.spec.ts' },
    { id: 'UT07-NEG-02', file: 'tests/r2-roles.spec.ts' },
    { id: 'UT07-NEG-03', file: 'tests/runtime.spec.ts' },
    { id: 'UT07-POS-01', file: 'tests/r2-isolated.spec.ts' },
    { id: 'UT07-POS-02', file: 'tests/r2-roles.spec.ts' },
    { id: 'UT08-NEG-01', file: 'tests/r2-isolated.spec.ts' },
    { id: 'UT08-NEG-02', file: 'tests/r2-roles.spec.ts' },
    { id: 'UT08-POS-01', file: 'tests/r2-isolated.spec.ts' },
    { id: 'UT08-POS-02', file: 'tests/r2-roles.spec.ts' },
    { id: 'UT09-NEG-01', file: 'tests/r2-control.spec.ts' },
    { id: 'UT09-POS-01', file: 'tests/r2-control.spec.ts' },
    { id: 'UT10-NEG-01', file: 'tests/r2-profiles.spec.ts' },
    { id: 'UT10-POS-01', file: 'tests/r2-profiles.spec.ts' },
    { id: 'UT11-NEG-01', file: 'tests/r2-profiles.spec.ts' },
    { id: 'UT11-POS-01', file: 'tests/r2-profiles.spec.ts' },
    { id: 'UT12-NEG-01', file: 'tests/r2-profiles.spec.ts' },
    { id: 'UT12-POS-01', file: 'tests/r2-profiles.spec.ts' },
    { id: 'UT13-NEG-01', file: 'tests/r2-profiles.spec.ts' },
    { id: 'UT13-POS-01', file: 'tests/r2-profiles.spec.ts' },
    { id: 'UT14-NEG-01', file: 'tests/r2-control.spec.ts' },
    { id: 'UT14-POS-01', file: 'tests/r2-control.spec.ts' },
    { id: 'UT15-NEG-01', file: 'tests/r2-context.spec.ts' },
    { id: 'UT15-POS-01', file: 'tests/r2-context.spec.ts' },
    { id: 'UT16-NEG-01', file: 'tests/r2-context.spec.ts' },
    { id: 'UT16-POS-01', file: 'tests/r2-context.spec.ts' },
    { id: 'UT17-NEG-01', file: 'tests/r2-context.spec.ts' },
    { id: 'UT17-POS-01', file: 'tests/r2-context.spec.ts' },
    { id: 'UT18-NEG-01', file: 'tests/r2-isolated.spec.ts' },
    { id: 'UT18-NEG-02', file: 'tests/tools.spec.ts' },
    { id: 'UT18-POS-01', file: 'tests/r2-profiles.spec.ts' },
    { id: 'UT19-NEG-01', file: 'tests/r2-isolated.spec.ts' },
    { id: 'UT19-POS-01', file: 'tests/r2-isolated.spec.ts' },
  ],
}

export const REQUIRED_ASSERTION_IDS = {
  r1: [
    'UT02-NEG-01',
    'UT02-NEG-02',
    'UT02-NEG-03',
    'UT02-NEG-04',
    'UT02-NEG-05',
    'UT03-POS-01',
    'UT03-NEG-01',
    'UT03-NEG-02',
    'UT03-POS-02',
    'UT04-NEG-01',
    'UT04-POS-01',
    'UT04-NEG-02',
    'UT04-POS-02',
    'UT04-NEG-03',
    'UT05-POS-01',
    'UT05-NEG-01',
    'UT05-NEG-02',
    'UT06-NEG-01',
    'UT06-POS-01',
    'UT06-NEG-02',
    'UT02-NEG-06',
    'UT06-NEG-03',
    'UT06-NEG-04',
    'UT02-NEG-07',
    'UT05-NEG-03',
    'B01-NEG-01',
    'B02-NEG-01',
    'B02-POS-01',
    'B03-NEG-01',
    'B05-POS-01',
  ],
  r2: [
    'UT02-NEG-01',
    'UT02-NEG-02',
    'UT02-NEG-03',
    'UT02-NEG-04',
    'UT02-NEG-05',
    'UT02-NEG-06',
    'UT02-NEG-07',
    'UT02-POS-04',
    'UT03-NEG-01',
    'UT03-NEG-02',
    'UT03-POS-01',
    'UT03-POS-02',
    'UT04-NEG-01',
    'UT04-NEG-02',
    'UT04-NEG-03',
    'UT04-POS-01',
    'UT04-POS-02',
    'UT05-NEG-01',
    'UT05-NEG-02',
    'UT05-NEG-03',
    'B01-NEG-01',
    'B02-NEG-01',
    'B02-POS-01',
    'B03-NEG-01',
    'B04-POS-01',
    'B05-POS-01',
    'B06-NEG-01',
    'E02-POS-01',
    'E03-POS-01',
    'E03-NEG-01',
    'E04-POS-01',
    'E04-POS-02',
    'UT05-POS-01',
    'UT06-NEG-01',
    'UT06-NEG-02',
    'UT06-NEG-03',
    'UT06-NEG-04',
    'UT06-POS-01',
    'UT07-NEG-02',
    'UT07-NEG-03',
    'UT07-POS-01',
    'UT07-POS-02',
    'UT08-NEG-01',
    'UT08-NEG-02',
    'UT08-POS-01',
    'UT08-POS-02',
    'UT09-NEG-01',
    'UT09-POS-01',
    'UT10-NEG-01',
    'UT10-POS-01',
    'UT11-NEG-01',
    'UT11-POS-01',
    'UT12-NEG-01',
    'UT12-POS-01',
    'UT13-NEG-01',
    'UT13-POS-01',
    'UT14-NEG-01',
    'UT14-POS-01',
    'UT15-NEG-01',
    'UT15-POS-01',
    'UT16-NEG-01',
    'UT16-POS-01',
    'UT17-NEG-01',
    'UT17-POS-01',
    'UT18-NEG-01',
    'UT18-NEG-02',
    'UT18-POS-01',
    'UT19-NEG-01',
    'UT19-POS-01',
  ],
}

/**
 * P1（R2 复核 #1/#5）：冻结的 id→file 断言映射必须是完备、一致且无重复的，且每条必测断言声明的文件与映射逐条相符。
 * 返回问题列表（空数组 = 通过）。`canonicalIds` 缺席的映射（例如 r2 阶段漏掉 R1 回归映射）与映射外的 id 都算问题——
 * 「部分冻结」与「没冻结」一样是阻断，因为未冻结的 id→file 对无法被门禁重导。
 */
export function assertionBindingProblems({ canonicalPairs, canonicalIds, required }) {
  const problems = []
  const pairIds = canonicalPairs.map(pair => pair.id)
  const duplicated = pairIds.filter((id, index) => pairIds.indexOf(id) !== index)
  if (duplicated.length > 0) problems.push(`frozen assertion file map has duplicate ids: ${[...new Set(duplicated)].join(', ')}`)
  if (Array.isArray(canonicalIds)) {
    const unmapped = canonicalIds.filter(id => !pairIds.includes(id))
    if (unmapped.length > 0) problems.push(`frozen assertion file map does not cover every frozen id (unmapped: ${unmapped.join(', ')}); regression mappings cannot be omitted`)
    const outside = pairIds.filter(id => !canonicalIds.includes(id))
    if (outside.length > 0) problems.push(`frozen assertion file map lists ids outside the frozen set: ${outside.join(', ')}`)
  }
  const frozenById = new Map(canonicalPairs.map(pair => [pair.id, pair.file]))
  for (const assertion of required ?? []) {
    const id = String(assertion?.id)
    const frozen = frozenById.get(id)
    if (frozen === undefined) problems.push(`required assertion ${id} has no frozen id→file binding`)
    else if (String(assertion.file) !== frozen) problems.push(`required assertion ${id} is bound to ${String(assertion.file)}, frozen as ${frozen}`)
  }
  return problems
}

/**
 * The stage whose aggregate receipts, revision binding and exception re-derivation a gate binds. install/verify only run
 * for baseline/r1/r2, so the closure gate (UG4) judges the batch closure on the r2 evidence — the last executed stage —
 * instead of demanding receipts no closure run could ever produce.
 */
export function receiptStageOf(stage) { return stage === 'closure' ? 'r2' : stage }

export function buildManifest(repoAbs, { skipDirs = SKIP_DIRS } = {}) {
  const entries = []
  const walk = rel => {
    const abs = rel ? join(repoAbs, rel) : repoAbs
    for (const name of readdirSync(abs).sort()) {
      if (rel === '' && skipDirs.has(name)) continue
      const relPath = rel ? `${rel}/${name}` : name
      const st = lstatSync(join(repoAbs, relPath))
      if (st.isDirectory()) { if (!skipDirs.has(name)) walk(relPath); continue }
      if (st.isSymbolicLink()) { entries.push({ path: relPath, link: readFileSync(join(repoAbs, relPath), 'latin1') }); continue }
      if (!st.isFile()) throw new Fail(`unsupported file type at ${relPath}`)
      if (SECRET_RE.test(relPath)) throw new Fail(`secret-looking file in manifest: ${relPath}`)
      entries.push({ path: relPath, sha256: sha256File(join(repoAbs, relPath)), bytes: st.size, mode: (st.mode & 0o777).toString(8) })
    }
  }
  walk('')
  return { files: entries }
}
export function manifestHash(manifest) {
  return sha256Bytes(Buffer.from(canonical(manifest)))
}
function repoPath(repoKey) {
  const rel = REPOS[repoKey]
  const abs = join(WORKSPACE, rel)
  if (!existsSync(abs)) throw new Fail(`repo missing: ${rel}`)
  return abs
}
function stageRepos(stage) {
  if (stage === 'baseline' || stage === 'r1') return ['sa', 'qq', 'core']
  if (stage === 'r2') return ['sa', 'qq', 'core']
  throw new Fail(`stage ${stage} has no repo set`)
}
function remoteWorkDir(freeze, stage, repoKey) {
  const base = stage === 'baseline' ? 'baseline' : 'src'
  return `${freeze.remote_layout.batch_root}/${base}/${REPOS[repoKey]}`
}

// ---------------------------------------------------------------- budget ledger

function budgetFile(ev) {
  return join(ev, 'budget', 'checkpoints.jsonl')
}
/** Append a monotonic checkpoint; a decreasing counter is recorded as BUDGET_REGRESSION, never accepted silently. */
export function budgetCheckpoint(ev, kind, value, extra = {}) {
  mkdirSync(join(ev, 'budget'), { recursive: true })
  const last = budgetLast(ev, kind)
  if (last !== undefined && Number(value) < Number(last.value)) {
    durableAppend(budgetFile(ev), { at: new Date().toISOString(), kind, value, regression: true, previous: last.value, ...extra })
    throw new Fail(`budget regression for ${kind}: ${value} < ${last.value}; refusing to continue`)
  }
  durableAppend(budgetFile(ev), { at: new Date().toISOString(), kind, value, ...extra })
  return value
}
export function budgetLast(ev, kind) {
  const path = budgetFile(ev)
  if (!existsSync(path)) return undefined
  const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i--) {
    const row = JSON.parse(lines[i])
    if (row.kind === kind && !row.regression) return row
  }
  return undefined
}

function durableAppend(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  assertLocalWriteFree(path)
  const line = `${JSON.stringify(value)}\n`
  const reservation = localBudgetReserveFor(path, Buffer.byteLength(line) + 4096) // append growth + possible block bump
  const fd = openSync(path, 'a', 0o600)
  try { writeSync(fd, line); fsyncSync(fd) } finally { closeSync(fd) }
  localBudgetCommitFor(path, reservation)
}

export function readBudgetRows(ev) {
  const path = budgetFile(ev)
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line, index) => {
    try { return JSON.parse(line) } catch { throw new Fail(`budget ledger row ${index + 1} is corrupt; refusing to continue`) }
  })
}

export function assertMonotonicBudgetRows(rows, kind) {
  let previous
  for (const row of rows.filter(item => item.kind === kind && !item.regression)) {
    const value = Number(row.value)
    if (!Number.isFinite(value) || value < 0) throw new Fail(`invalid ${kind} checkpoint value`)
    if (previous !== undefined && value < previous) throw new Fail(`${kind} ledger rollback: ${value} < ${previous}`)
    previous = value
  }
  return previous
}

/** Strict frozen parent seed. Missing seed is an UNMEASURED hard stop, never zero. */
export function loadParentSeed(ev, { parentLedgerPath } = {}) {
  const path = join(ev, 'inputs', 'budget-parent.json')
  if (!existsSync(path)) throw new Fail('UNMEASURED: inputs/budget-parent.json missing; refusing to install')
  const seed = readJson(path)
  // Chain continuation (2026-11-15, M34): the seed may name the audited R1/R2 parent (u-…) or an
  // R3 batch (r3-…). The ledger that floors the seed is always the NAMED parent's own checkpoints
  // ledger — the hash re-verification and the download-row floor below keep their full force.
  const r3ChainParent = /^r3-\d{8}T\d{6}Z-[0-9a-f]{8}$/.test(String(seed.parent_batch_id))
  if (seed.schema_version !== '1.0' || (seed.parent_batch_id !== PARENT_BATCH_ID && !r3ChainParent)) throw new Fail('budget parent seed schema/batch mismatch')
  const ledger = parentLedgerPath
    ?? (r3ChainParent ? join(WORKSPACE, '.verification/r3', String(seed.parent_batch_id), 'budget', 'checkpoints.jsonl')
      : join(WORKSPACE, '.verification/r1-r2', PARENT_BATCH_ID, 'budget', 'checkpoints.jsonl'))
  const bytes = Number(seed.parent_bytes)
  if (!Number.isSafeInteger(bytes) || bytes < PARENT_DOWNLOAD_BYTES) throw new Fail(`budget parent seed is below measured parent total ${PARENT_DOWNLOAD_BYTES}`)
  if (!/^[0-9a-f]{64}$/.test(String(seed.parent_checkpoints_sha256 ?? ''))) throw new Fail('budget parent seed has no valid parent_checkpoints_sha256')
  if (!existsSync(ledger)) throw new Fail('UNMEASURED: parent budget checkpoint ledger missing')
  const actualHash = sha256File(ledger)
  if (actualHash !== seed.parent_checkpoints_sha256) throw new Fail('budget parent checkpoint hash mismatch; refusing to install')
  const rows = readFileSync(ledger, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
  // Only download-kind rows bound the download floor; disk/monitor rows are different units and
  // must never inflate the download seed (plan §4.2: no max-of-everything masking).
  const ledgerTotal = Math.max(PARENT_DOWNLOAD_BYTES, ...rows
    .filter(row => row.kind === 'download_bytes')
    .map(row => Number(row.cumulative_batch_total ?? row.value ?? 0))
    .filter(Number.isFinite))
  if (bytes < ledgerTotal) throw new Fail(`budget parent seed ${bytes} is below parent download ledger total ${ledgerTotal}`)
  // Parent-final closure binding: once parent-finalize recorded the final audited materials, any
  // drift in the copied parent originals invalidates download admission (plan §4.2 seed freeze).
  if (seed.parent_originals_sha256 !== undefined) {
    const originalsDir = join(ev, 'inputs', 'parent-final')
    if (!existsSync(originalsDir)) throw new Fail('budget parent seed binds parent-final materials that are missing')
    const current = hashTree(originalsDir, { excludeNames: PARENT_FINAL_RECEIPTS })
    if (current !== seed.parent_originals_sha256) throw new Fail(`parent-final materials drifted (${current} != ${seed.parent_originals_sha256}); download admission invalidated`)
  }
  return { path, sha256: sha256File(path), parent_bytes: bytes, parent_checkpoints_sha256: actualHash }
}

/** Deterministic whole-tree hash (relative paths + sha256 per file, sorted); symlinks are fatal. */
export function hashTree(root, options = {}) {
  const excludeNames = options.excludeNames ?? []
  if (!existsSync(root)) throw new Fail(`hashTree: missing root ${root}`)
  const lines = []
  const visit = dir => {
    for (const name of readdirSync(dir).sort()) {
      if (excludeNames.includes(name)) continue
      const p = join(dir, name)
      const st = lstatSync(p)
      if (st.isSymbolicLink()) throw new Fail(`hashTree refuses symlink: ${p}`)
      if (st.isDirectory()) visit(p)
      else lines.push(`${sha256File(p)}  ${relative(root, p).split(sep).join('/')}`)
    }
  }
  visit(root)
  return sha256Bytes(Buffer.from(lines.join('\n'), 'utf8'))
}

/** The frozen, root-protected lifecycle helper lives in the batch control dir, outside the mounted volume. */
function controlHelperPath(freeze) {
  return `${freeze.remote_layout.project_parent}/${freeze.batch_id}/${CONTROL_REL}/${HELPER_REL}`
}

/** The three orchestration tool files, hashed from the bytes actually on disk now. */
export function currentToolScripts() {
  return {
    'scripts/myfish-r1-r2.mjs': sha256File(join(SA_ROOT, 'scripts', 'myfish-r1-r2.mjs')),
    'scripts/myfish-remote-env.sh': sha256File(join(SA_ROOT, 'scripts', ENV_SH_NAME)),
    'scripts/myfish-r1-r2.spec.mjs': sha256File(join(SA_ROOT, 'scripts', 'myfish-r1-r2.spec.mjs')),
  }
}

/**
 * D1: the local scripts, the deployed helper, the frozen revision, the command receipts and the independent
 * review must name the SAME tool candidate. A script edited after sync (or a helper redeployed under a different
 * hash) invalidates the gate instead of letting an old PASS ride on new bytes.
 */
export function toolBindingProblems({ stage, revision, currentScripts, deployedHelper }) {
  const problems = []
  if (!revision || typeof revision.tool_scripts !== 'object' || revision.tool_scripts === null) {
    problems.push(`no frozen tool_scripts binding for stage ${stage}`)
    return problems
  }
  for (const [rel, hash] of Object.entries(currentScripts ?? {})) {
    if (revision.tool_scripts[rel] !== hash) problems.push(`tool script ${rel} changed after sync (${hash} != frozen ${String(revision.tool_scripts[rel])}); re-freeze/sync and re-review`)
  }
  const frozenHelper = revision.tool_scripts['scripts/myfish-remote-env.sh']
  if (deployedHelper === undefined) problems.push('deployed control helper hash is not recorded; cannot bind the remote helper to the frozen candidate')
  else if (deployedHelper !== frozenHelper) problems.push(`deployed control helper ${deployedHelper} does not match the frozen candidate ${String(frozenHelper)}`)
  return problems
}

/**
 * D1: every command receipt that names tool_scripts must name the SAME bytes as the frozen revision of the
 * stage that produced it. The command manifest only binds receipt bytes; without this check a receipt produced
 * by a post-sync script edit could still be hash-valid.
 */
export function toolReceiptProblems({ ev, stage, revisions = {} }) {
  const dir = join(ev, 'commands')
  if (!existsSync(dir)) return []
  const problems = []
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith('.json')) continue
    let doc
    try { doc = readJson(join(dir, name)) } catch { continue }
    if (doc === null || typeof doc !== 'object') continue
    if (doc.tool_scripts === undefined) {
      if (/^guard-local-\d+$/u.test(String(doc.id ?? ''))) problems.push(`guard receipt ${name} has no tool_scripts binding`)
      continue
    }
    if (typeof doc.tool_scripts !== 'object' || doc.tool_scripts === null) { problems.push(`receipt ${name} has a malformed tool_scripts field`); continue }
    const inferred = /^install-(baseline|r1|r2)(?:-|\.json$)/u.exec(String(doc.id ?? name))?.[1]
    const receiptStage = inferred ?? stage
    // run.revisions[stage] is a revision SHA, not the document: load the frozen stage revision from disk.
    const revisionPath = join(ev, 'source', `revision-${receiptStage}.json`)
    const frozen = existsSync(revisionPath) ? readJson(revisionPath).tool_scripts : undefined
    if (frozen === undefined) { problems.push(`receipt ${name} names tool_scripts but stage ${receiptStage} has no frozen tool_scripts binding`); continue }
    if (JSON.stringify(doc.tool_scripts) !== JSON.stringify(frozen)) {
      problems.push(`receipt ${name} was produced by a different tool candidate than the frozen ${receiptStage} revision`)
    }
  }
  return problems
}

function downloadStatePath(ev) { return join(ev, 'budget', 'download-state.json') }
export function durableDownloadTotal(ev, seed) {
  const rows = readBudgetRows(ev)
  const checkpoint = assertMonotonicBudgetRows(rows, 'download_bytes')
  const path = downloadStatePath(ev)
  if (!existsSync(path)) {
    if (checkpoint !== undefined && checkpoint > seed.parent_bytes) throw new Fail('download meter state loss: local durable state is missing above the frozen parent seed')
    return seed.parent_bytes
  }
  const state = readJson(path)
  const total = Number(state.cumulative_total)
  if (state.seed_sha256 !== seed.sha256 || Number(state.parent_bytes) < seed.parent_bytes) throw new Fail('download meter state seed hash/parent total mismatch')
  if (!Number.isSafeInteger(total) || total < seed.parent_bytes) throw new Fail('download meter state loss/rollback: invalid cumulative_total')
  if (checkpoint !== undefined && total < checkpoint) throw new Fail(`download meter state rollback: ${total} < last local checkpoint ${checkpoint}`)
  return total
}

export function initializeDownloadState(ev, seed) {
  const total = durableDownloadTotal(ev, seed)
  const path = downloadStatePath(ev)
  if (!existsSync(path)) {
    writeJsonAtomic(path, { schema_version: '1.0', seed_sha256: seed.sha256, parent_bytes: seed.parent_bytes, cumulative_total: total, updated_at: new Date().toISOString() })
    if (budgetLast(ev, 'download_bytes') === undefined) budgetCheckpoint(ev, 'download_bytes', total, { source: 'frozen parent seed', seed_sha256: seed.sha256 })
  }
  return total
}

export function reconcileDownloadTotal(ev, remoteState, seed, { persist = true } = {}) {
  const remoteTotal = Number(remoteState?.download_bytes ?? remoteState?.cumulative_total)
  if (!Number.isSafeInteger(remoteTotal) || remoteTotal < seed.parent_bytes) throw new Fail('collected remote meter state is missing or below the parent seed')
  const rows = readBudgetRows(ev)
  const checkpoint = assertMonotonicBudgetRows(rows, 'download_bytes')
  if (checkpoint !== undefined && remoteTotal < checkpoint) throw new Fail(`collected remote meter total ${remoteTotal} is below last local checkpoint ${checkpoint}`)
  const prior = durableDownloadTotal(ev, seed)
  if (remoteTotal < prior) throw new Fail(`collected remote meter total ${remoteTotal} is below durable cumulative total ${prior}`)
  if (remoteTotal > DOWNLOAD_CAP_BYTES) throw new Fail(`download budget exceeded: ${remoteTotal} > ${DOWNLOAD_CAP_BYTES}`)
  if (persist) {
    writeJsonAtomic(downloadStatePath(ev), { schema_version: '1.0', seed_sha256: seed.sha256, parent_bytes: seed.parent_bytes, cumulative_total: remoteTotal, remote_state_sha256: sha256Bytes(Buffer.from(JSON.stringify(remoteState))), updated_at: new Date().toISOString() })
    budgetCheckpoint(ev, 'download_bytes', remoteTotal, { source: 'collected remote meter state', seed_sha256: seed.sha256 })
  }
  return remoteTotal
}

function localTreeBytes(root) {
  // allocated-block accounting (plan §4.3: conservative block-rounded upper bound, incl. dirs)
  if (!existsSync(root)) return 0
  let total = 0
  const visit = dir => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      const st = lstatSync(path)
      if (st.isSymbolicLink()) throw new Fail(`disk budget refuses symlink in local evidence tree: ${path}`)
      if (st.isDirectory()) { total += Math.ceil(Number(st.blocks ?? 0) * 512 / 4096) * 4096 || 4096; visit(path) }
      else if (st.isFile()) total += Math.max(Number(st.blocks ?? 0) * 512, Math.ceil(st.size / 4096) * 4096)
      else throw new Fail(`disk budget refuses unsupported local file: ${path}`)
    }
  }
  visit(root)
  return total
}

export function diskReservationProblem({ remoteRootBytes, localNewBytes, reserveBytes = 0, remoteFreeBytes, localFreeBytes, peakCapBytes = DISK_PEAK_CAP_BYTES, minFreeBytes = MIN_FS_FREE_BYTES }) {
  const aggregatePeak = Number(remoteRootBytes) + Number(localNewBytes) + Number(reserveBytes)
  if (![remoteRootBytes, localNewBytes, reserveBytes, remoteFreeBytes, localFreeBytes].every(value => Number.isFinite(Number(value)) && Number(value) >= 0)) return 'disk reservation contains an invalid measurement'
  if (Number(remoteFreeBytes) < minFreeBytes) return `remote filesystem has ${remoteFreeBytes} free bytes (< ${minFreeBytes})`
  if (Number(localFreeBytes) < minFreeBytes) return `local filesystem has ${localFreeBytes} free bytes (< ${minFreeBytes})`
  if (aggregatePeak > peakCapBytes) return `aggregate disk peak ${aggregatePeak} exceeds ${peakCapBytes}`
  return undefined
}

function localFreeBytes(path) {
  let dir = path
  while (!existsSync(dir)) dir = dirname(dir)
  const fs = statfsSync(dir)
  return Number(fs.bavail) * Number(fs.bsize)
}

/**
 * B07 disk admission from the helper's raw response. The mount state is EXPLICIT (`VOLUME_MOUNT_STATE`):
 * a mounted volume whose df failed (0/0) is not silently treated as unmounted. Unmounted is acceptable only
 * for the cleanup retry; every normal phase requires the bounded volume.
 */
export function parseDiskStatus(stdout, { allowUnmountedVolume = false } = {}) {
  const text = String(stdout ?? '')
  const match = /^DISK_STATUS\s+(\d+)\s+(\d+)\s+(\d+)$/m.exec(text)
  if (!match) throw new Fail('disk reservation response is malformed')
  const state = /^VOLUME_MOUNT_STATE\s+([01])$/m.exec(text)
  if (state === null) throw new Fail('volume mount state missing from disk reservation response')
  const volumeMatch = /^VOLUME_STATUS_USED_FREE\s+(\d+)\s+(\d+)$/m.exec(text)
  const volumeUsed = volumeMatch === null ? 0 : Number(volumeMatch[1])
  const volumeFree = volumeMatch === null ? 0 : Number(volumeMatch[2])
  const volumeMounted = state[1] === '1'
  if (volumeMounted && volumeMatch === null) throw new Fail('mounted volume has no used/free endpoint')
  if (volumeMounted && (volumeUsed === 0 || volumeFree === 0)) throw new Fail('volume endpoint meters zero while mounted')
  if (volumeMounted && volumeFree < MIN_FS_FREE_BYTES) throw new Fail(`volume free ${volumeFree} bytes (< ${MIN_FS_FREE_BYTES}); refusing writes`)
  if (!volumeMounted && !allowUnmountedVolume) throw new Fail('bounded volume is not mounted; refusing writes outside the cleanup retry')
  return { remoteRootBytes: Number(match[1]), remoteFreeBytes: Number(match[2]), localDevice: Number(match[3]), volumeUsedBytes: volumeUsed, volumeFreeBytes: volumeFree, volumeMounted }
}

async function reserveDisk(ev, freeze, phase, reserveBytes = 16 * 1024 * 1024, { allowUnmountedVolume = false } = {}) {
  const { batchRoot } = validatedBatchRoot(freeze)
  const script = controlHelperPath(freeze)
  const probe = await sshRun(ev, `disk-reserve-${phase}-${Date.now()}`, freeze.host_alias,
    `bash ${q(script)} disk-status ${q(freeze.remote_layout.project_parent)} ${q(freeze.batch_id)}`)
  if (probe.code !== 0) throw new Fail(`disk reservation probe failed before ${phase}: exit ${probe.code}`)
  let disk
  try { disk = parseDiskStatus(probe.stdout, { allowUnmountedVolume }) }
  catch (error) { throw new Fail(`${error instanceof Fail ? error.message : String(error)} (${phase})`) }
  const remoteRootBytes = Number(disk.remoteRootBytes)
  const remoteFreeBytes = Number(disk.remoteFreeBytes)
  const volumeUsed = disk.volumeUsedBytes
  const volumeFree = disk.volumeFreeBytes
  const volumeMounted = disk.volumeMounted
  const localBytes = localTreeBytes(ev)
  const localFree = localFreeBytes(ev)
  const problem = diskReservationProblem({ remoteRootBytes, remoteFreeBytes, localFreeBytes: localFree, localNewBytes: localBytes, reserveBytes })
  if (problem) throw new Fail(`disk budget reservation refused before ${phase}: ${problem}`)
  const peak = remoteRootBytes + localBytes + reserveBytes
  budgetCheckpoint(ev, 'disk_peak_bytes', Math.max(peak, Number(budgetLast(ev, 'disk_peak_bytes')?.value ?? 0)), { phase, remote_root_bytes: remoteRootBytes, local_new_bytes: localBytes, reserve_bytes: reserveBytes, remote_free_bytes: remoteFreeBytes, local_free_bytes: localFree, volume_used_bytes: volumeUsed, volume_free_bytes: volumeFree })
  return { phase, aggregate_peak_bytes: peak, remote_root_bytes: remoteRootBytes, local_new_bytes: localBytes, remote_free_bytes: remoteFreeBytes, local_free_bytes: localFree, volume_used_bytes: volumeUsed, volume_free_bytes: volumeFree }
}

// ---------------------------------------------------------------- ssh transport

function execLocal(argv, { timeoutMs = CMD_TIMEOUT_MS, cwd, input, binary = false } = {}) {
  return new Promise(resolvePromise => {
    const startedAt = new Date().toISOString()
    const child = spawn(argv[0], argv.slice(1), { cwd, stdio: ['pipe', 'pipe', 'pipe'] })
    const chunks = []
    let stderr = ''
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); setTimeout(() => { try { child.kill('SIGKILL') } catch {} }, 5000) }, timeoutMs)
    if (input !== undefined) child.stdin.write(input)
    child.stdin.end()
    child.stdout.on('data', chunk => { chunks.push(chunk) })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', error => {
      clearTimeout(timer)
      resolvePromise({ code: -1, stdoutBin: Buffer.concat(chunks), stderr: `${stderr}\n${error.message}`, timedOut, argv, startedAt, endedAt: new Date().toISOString() })
    })
    child.on('close', code => {
      clearTimeout(timer)
      resolvePromise({ code, stdoutBin: Buffer.concat(chunks), stderr, timedOut, argv, startedAt, endedAt: new Date().toISOString() })
    })
  })
}

/** Run one fixed remote command over ssh. `cmd` must be assembled only from validated constants. */
async function sshRun(ev, id, host, cmd, { timeoutMs = CMD_TIMEOUT_MS, input, timeoutRecovery } = {}) {
  const result = await execLocal(['ssh', ...SSH_FLAGS, host, cmd], { timeoutMs, input })
  if (result.timedOut && timeoutRecovery) {
    const recoveryCmd = `bash ${q(timeoutRecovery.script)} batch-tree-stop ${q(timeoutRecovery.root)} ${q(timeoutRecovery.batch)}`
    const recovery = await execLocal(['ssh', ...SSH_FLAGS, host, recoveryCmd], { timeoutMs: 120_000 })
    result.timeout_tree_stop = { exit_code: recovery.code, stdout: recovery.stdoutBin.toString('utf8').slice(0, 4000), stderr: recovery.stderr.slice(0, 2000), verified: recovery.code === 0 && recovery.stdoutBin.toString('utf8').includes('BATCH_TREE_STOP_VERIFIED') }
  }
  const stderrBin = Buffer.from(String(result.stderr ?? ''), 'utf8')
  const receipt = {
    id, kind: 'ssh', host, argv: ['ssh', ...SSH_FLAGS, host, cmd], startedAt: result.startedAt, endedAt: result.endedAt,
    timeoutMs, timed_out: result.timedOut, exit_code: result.code,
    ...(result.timeout_tree_stop ? { timeout_tree_stop: result.timeout_tree_stop } : {}),
    // §11.2/P1-1: the raw output is hash-anchored on the receipt so the gate can re-derive a fingerprint
    // from the bytes it checks instead of trusting whatever claim the receipt carries.
    stdout_path: `commands/${id}.stdout`,
    stderr_path: `commands/${id}.stderr`,
    output_hashes: { stdout: sha256Bytes(result.stdoutBin), stderr: sha256Bytes(stderrBin) },
    // D1: every raw receipt names the exact three tool files that produced it, so a post-sync script edit
    // cannot masquerade as the reviewed candidate.
    tool_scripts: currentToolScripts(),
  }
  assertLocalWriteFree(join(ev, 'commands', `${id}.stdout`))
  writeBytesAtomic(join(ev, 'commands', `${id}.stdout`), result.stdoutBin)
  writeTextAtomic(join(ev, 'commands', `${id}.stderr`), result.stderr)
  writeJsonAtomic(join(ev, 'commands', `${id}.json`), receipt)
  return { ...result, receipt, stdout: result.stdoutBin.toString('utf8') }
}

// ---------------------------------------------------------------- validated remote constants

function validatedBatchRoot(freeze) {
  const root = freeze.remote_layout.project_parent
  if (root !== projectRoot()) throw new Fail(`unexpected project parent: ${root}`)
  const batchRoot = freeze.remote_layout.batch_root
  if (batchRoot !== `${root}/${freeze.batch_id}/0.2.1-rc.2`) throw new Fail(`unexpected batch root: ${batchRoot}`)
  return { root, batchRoot }
}
function timeoutRecoveryFor(freeze) {
  const { root, batchRoot } = validatedBatchRoot(freeze)
  return { script: controlHelperPath(freeze), root, batch: freeze.batch_id }
}

function q(value) {
  if (/'/.test(value)) throw new Fail(`refusing to quote value containing a single quote: ${value}`)
  return `'${value}'`
}

// ---------------------------------------------------------------- freeze

async function cmdFreeze(ev, args) {
  const planPath = resolve(args.planPath)
  const authPath = resolve(args.authorization)
  if (!existsSync(planPath)) throw new Fail(`plan document missing: ${planPath}`)
  if (!existsSync(authPath)) throw new Fail(`authorization-ref.json missing: ${authPath}`)
  const auth = readJson(authPath)
  const planSha = sha256File(planPath)
  if (auth.plan_sha256 !== planSha) throw new Fail(`authorization binds plan ${auth.plan_sha256}, document hashes to ${planSha}: drift`)
  for (const required of ['authorization_source', 'verbatim_request', 'hard_restrictions']) {
    if (auth[required] === undefined) throw new Fail(`authorization-ref.json missing ${required}`)
  }
  const priorPath = join(ev, 'plan-freeze.json')
  const freezePrior = existsSync(priorPath) ? readJson(priorPath) : null
  const localRuntimeRoot = runtimeRoot()
  const expectedProjectRoot = projectRoot()
  const anchors = {
    runtime_package_lock_sha256: sha256File(join(localRuntimeRoot, 'package-lock.json')),
    sa_pnpm_lock_sha256: sha256File(join(repoPath('sa'), 'pnpm-lock.yaml')),
    qq_package_sha256: sha256File(join(repoPath('qq'), 'package.json')),
  }
  if (freezePrior?.anchors && JSON.stringify(freezePrior.anchors) !== JSON.stringify(anchors)) {
    throw new Fail('input anchor drift since freeze; refusing to continue without a new user authorization')
  }
  const repos = {}
  for (const key of Object.keys(REPOS)) {
    const manifest = buildManifest(repoPath(key))
    writeJsonAtomic(join(ev, 'inputs', `source-manifest-${REPOS[key]}.json`), { repo: REPOS[key], files: manifest.files })
    repos[key] = { rel: REPOS[key], manifest_sha256: manifestHash(manifest), files: manifest.files.length }
  }
  const freeze = {
    schema_version: '1.0',
    batch_id: (freezePrior?.batch_id ?? basename(ev)),
    plan: { sha256: planSha, bytes: statSync(planPath).size },
    authorization_ref: { path: authPath, sha256: sha256File(authPath), verbatim_request: auth.authorization_source.verbatim_request },
    // plan §6.1: the remediation plan freezes BOTH the original joint plan hash and this plan's
    // hash plus the verbatim authorization (never misjudged as tampering of the original plan).
    parent_plan: { sha256: auth.parent_plan_sha256 ?? null, rel: auth.parent_plan_rel ?? null },
    parent_batch: { batch_id: PARENT_BATCH_ID, download_floor_bytes: PARENT_DOWNLOAD_BYTES, seed_bound_at_freeze: 'read-only binding; final anchoring happens in parent-finalize after old-root release' },
    anchors,
    repos,
    runtime_root: { path: localRuntimeRoot, package_lock_sha256: anchors.runtime_package_lock_sha256 },
    budgets: freezePrior?.budgets ?? { download_total_bytes: 12147483648, disk_new_peak_bytes: 6442450944, min_fs_free_bytes: MIN_FS_FREE_BYTES, cmd_timeout_ms: CMD_TIMEOUT_MS, node_heap_mib: 768, heavy_concurrency: 1, real_service_quota: 0 },
    // plan §4.3/§4.4: bounded volume + control write set + install heap/de-peak parameters.
    b07_layout: { volume_image_bytes: VOLUME_IMAGE_BYTES, volume_image_rel: 'volume.ext4', control_rel: CONTROL_REL, control_cap_bytes: CONTROL_CAP_BYTES, helper_rel: HELPER_REL, local_evidence_budget_bytes: LOCAL_BUDGET_CAP_BYTES },
    e01_params: { install_node_heap_mib: 512, heavy_command_heap_mib: 768, npm_maxsockets: 1, pnpm_network_concurrency: 1, pnpm_child_concurrency: 1, pnpm_fetch_retries: 0, heartbeat_max_ms: HEARTBEAT_MAX_MS },
    remote_layout: freezePrior?.remote_layout ?? {
      project_parent: expectedProjectRoot,
      batch_root: `${expectedProjectRoot}/${basename(ev)}/0.2.1-rc.2`,
      web_bind: '127.0.0.1:13082', onebot_mock_bind: '127.0.0.1:6799', mock_llm_bind: '127.0.0.1:13083',
    },
    host_alias: freezePrior?.host_alias ?? 'test-env',
    created_at: freezePrior?.created_at ?? new Date().toISOString(),
    refrozen_at: new Date().toISOString(),
  }
  writeJsonAtomic(priorPath, freeze)
  ensureRun(ev, freeze.batch_id)
  runEvent(ev, 'freeze recomputed and bound to authorization', { plan_sha256: planSha })
  return freeze
}

// ---------------------------------------------------------------- prepare

const ENV_SH_NAME = 'myfish-remote-env.sh'

// ---------------------------------------------------------------- preflight (C02, read-only)

export function preflightProblems({ localFree, localNodeVersion, remoteFree, remoteAvailableMib, tools, loopSupport, ext4Support, mountAllowed }) {
  const problems = []
  if (!Number.isFinite(Number(localFree)) || Number(localFree) < MIN_FS_FREE_BYTES) problems.push(`local fs free ${localFree} < ${MIN_FS_FREE_BYTES}`)
  if (!Number.isFinite(Number(remoteFree)) || Number(remoteFree) < VOLUME_IMAGE_BYTES + MIN_FS_FREE_BYTES) problems.push(`remote fs free ${remoteFree} cannot hold 5GiB image plus 3GiB reserve`)
  if (!Number.isFinite(Number(remoteAvailableMib)) || Number(remoteAvailableMib) < MIN_AVAILABLE_MEM_MIB) problems.push(`remote available memory ${remoteAvailableMib}MiB < ${MIN_AVAILABLE_MEM_MIB}MiB`)
  for (const tool of ['fallocate', 'mkfs.ext4', 'losetup', 'mount', 'umount', 'stat', 'df', 'findmnt', 'runuser', 'ss', 'node', 'bash']) {
    if (tools?.[tool] !== true) problems.push(`remote tool missing: ${tool}`)
  }
  if (loopSupport !== true) problems.push('remote loop device support unavailable')
  if (ext4Support !== true) problems.push('remote ext4 filesystem support unavailable')
  if (mountAllowed !== true) problems.push('remote mount capability unverified')
  if (localNodeVersion !== '22.23.4') problems.push(`local node version ${localNodeVersion} != frozen 22.23.4`)
  return problems
}

async function cmdPreflight(ev, freeze) {
  const checks = {}
  checks.localNodeVersion = process.versions.node
  checks.localFree = localFreeBytes(ev)
  const probe = await sshRun(ev, `preflight-remote-${Date.now()}`, freeze.host_alias,
    `df -B1 -P / | tail -1 | awk '{print $4}'; free -m | sed -n 2p | awk '{print $7}'; for t in fallocate mkfs.ext4 losetup mount umount stat df findmnt runuser ss node bash; do command -v $t >/dev/null 2>&1 && echo "TOOL_OK $t" || echo "TOOL_MISSING $t"; done; grep -qw ext4 /proc/filesystems && echo FS_EXT4_OK || echo FS_EXT4_MISSING; losetup -l >/dev/null 2>&1 && echo LOOP_OK || echo LOOP_MISSING; grep -qs ' / ' /proc/mounts && echo MOUNT_OK || echo MOUNT_NONE`)
  if (probe.code !== 0) throw new Fail(`preflight remote probe failed: exit ${probe.code}`)
  const lines = probe.stdout.trim().split('\n')
  checks.remoteFree = Number(lines[0] ?? 0)
  checks.remoteAvailableMib = Number(lines[1] ?? 0)
  checks.tools = {}
  for (const line of lines) {
    const toolOk = /^TOOL_OK (.+)$/.exec(line.trim())
    const toolMissing = /^TOOL_MISSING (.+)$/.exec(line.trim())
    if (toolOk) checks.tools[toolOk[1]] = true
    if (toolMissing) checks.tools[toolMissing[1]] = false
  }
  checks.ext4Support = lines.some(l => l.trim() === 'FS_EXT4_OK')
  checks.loopSupport = lines.some(l => l.trim() === 'LOOP_OK')
  // read-only mount-capability evidence: an existing root mount in /proc/mounts proves the kernel mounts work
  checks.mountAllowed = lines.some(l => l.trim() === 'MOUNT_OK')
  // old root presence probe (read-only, plain-shell existence check: the control helper is only
  // deployed by parent-finalize, so preflight cannot invoke it yet)
  const oldProbe = await sshRun(ev, `preflight-parent-probe-${Date.now()}`, freeze.host_alias,
    `if [ -e ${q(`${freeze.remote_layout.project_parent}/${PARENT_BATCH_ID}/0.2.1-rc.2`)} ]; then echo PARENT_ROOT_PRESENT; else echo PARENT_ROOT_ABSENT; fi; ls -1 ${q(freeze.remote_layout.project_parent)} 2>/dev/null || echo PARENT_DIR_UNLISTABLE`)
  checks.parent_probe = oldProbe.stdout.trim().split('\n')
  const problems = preflightProblems(checks)
  const receipt = { id: `preflight-${Date.now()}`, batch: freeze.batch_id, checks, problems, verdict: problems.length === 0 ? 'OK' : 'BLOCKED', at: new Date().toISOString() }
  writeJsonAtomic(join(ev, 'commands', 'preflight.json'), receipt)
  runEvent(ev, 'preflight completed (read-only)', { verdict: receipt.verdict, problems: problems.length })
  if (problems.length > 0) throw new Fail(`preflight BLOCKED: ${problems.join('; ')}`)
  return receipt
}

// ---------------------------------------------------------------- parent-finalize (C02)

async function cmdParentFinalize(ev, freeze) {
  const { root } = validatedBatchRoot(freeze)
  await resourceGuard(ev, freeze, 'parent-finalize')
  // 1) control dir + frozen root-protected helper (bootstrap by plain root dir preparation,
  // then the helper itself verifies its frozen hash on every later invocation)
  const script = readFileSync(join(SA_ROOT, 'scripts', ENV_SH_NAME), 'utf8')
  const scriptSha = sha256Bytes(Buffer.from(script))
  const controlDir = `${root}/${freeze.batch_id}/${CONTROL_REL}`
  const bootstrap = await sshRun(ev, `parent-control-bootstrap-${Date.now()}`, freeze.host_alias,
    [
      `set -e`,
      `mkdir -p ${q(`${root}/${freeze.batch_id}`)}`,
      `if [ ! -d ${q(controlDir)} ]; then mkdir -m 755 -p ${q(controlDir)}; mkdir -m 755 -p ${q(controlDir)}/receipts; : > ${q(`${controlDir}/lock`)}; chmod 600 ${q(`${controlDir}/lock`)}; printf '%s\\n' ${q(freeze.batch_id)} > ${q(`${controlDir}/marker`)}; chmod 600 ${q(`${controlDir}/marker`)}; /usr/bin/node -e 'const fs=require("fs");fs.writeFileSync(process.argv[1],JSON.stringify({schema_version:"1.0",batch_id:process.argv[2],committed:{},committed_bytes:0,high_water_bytes:0,initial_bytes:0,updated_at:new Date().toISOString()},null,2)+"\\n")' ${q(`${controlDir}/reservations.json`)} ${q(freeze.batch_id)}; chmod 600 ${q(`${controlDir}/reservations.json`)}; chown -R root:root ${q(controlDir)}; fi`,
      `cat > ${q(`${root}/${freeze.batch_id}/helper-upload.tmp`)}`,
      `[ "$(stat -c '%s' ${q(`${root}/${freeze.batch_id}/helper-upload.tmp`)})" -le 1048576 ] || { rm -f ${q(`${root}/${freeze.batch_id}/helper-upload.tmp`)}; echo HELPER_TOO_LARGE >&2; exit 9; }`,
      `if [ ! -f ${q(controlHelperPath(freeze))} ]; then chmod 755 ${q(`${root}/${freeze.batch_id}/helper-upload.tmp`)}; chown root:root ${q(`${root}/${freeze.batch_id}/helper-upload.tmp`)}; mv -T ${q(`${root}/${freeze.batch_id}/helper-upload.tmp`)} ${q(controlHelperPath(freeze))}; printf '%s  myfish-remote-env.sh\\n' "$(sha256sum ${q(controlHelperPath(freeze))} | awk '{print $1}')" > ${q(`${controlDir}/helper.sha256`)}; chmod 644 ${q(`${controlDir}/helper.sha256`)}; chown root:root ${q(`${controlDir}/helper.sha256`)}; else rm -f ${q(`${root}/${freeze.batch_id}/helper-upload.tmp`)}; fi`,
      `sha256sum ${q(controlHelperPath(freeze))}`,
    ].join(' && '),
    { input: script })
  if (bootstrap.code !== 0) throw new Fail(`control bootstrap failed: exit ${bootstrap.code}; ${bootstrap.stderr.slice(0, 400)}`)
  let remoteHelperSha = /([0-9a-f]{64})/.exec(bootstrap.stdout)?.[1]
  if (remoteHelperSha !== scriptSha) {
    // Authorized in-batch fix: the deployed helper drifted from the frozen local one (e.g. a review
    // fix after the first deploy). Replace it ATOMICALLY as root, refresh helper.sha256, re-verify.
    // No concurrent helper run may hold it (single executor; heavy steps are serialized).
    const redeploy = await sshRun(ev, `parent-helper-redeploy-${Date.now()}`, freeze.host_alias,
      [
        `set -e`,
        `cat > ${q(`${root}/${freeze.batch_id}/helper-upload.tmp`)}`,
        `[ "$(stat -c '%s' ${q(`${root}/${freeze.batch_id}/helper-upload.tmp`)})" -le 1048576 ] || { rm -f ${q(`${root}/${freeze.batch_id}/helper-upload.tmp`)}; echo HELPER_TOO_LARGE >&2; exit 9; }`,
        `chmod 755 ${q(`${root}/${freeze.batch_id}/helper-upload.tmp`)}; chown root:root ${q(`${root}/${freeze.batch_id}/helper-upload.tmp`)}`,
        `mv -fT ${q(`${root}/${freeze.batch_id}/helper-upload.tmp`)} ${q(controlHelperPath(freeze))}`,
        `printf '%s  myfish-remote-env.sh\n' "$(sha256sum ${q(controlHelperPath(freeze))} | awk '{print $1}')" > ${q(`${controlDir}/helper.sha256`)}`,
        `chmod 644 ${q(`${controlDir}/helper.sha256`)}; chown root:root ${q(`${controlDir}/helper.sha256`)}`,
        `sha256sum ${q(controlHelperPath(freeze))}`,
      ].join(' && '),
      { input: script })
    if (redeploy.code !== 0) throw new Fail(`helper redeploy failed: ${redeploy.stderr.slice(0, 400)}`)
    const redeployedSha = /([0-9a-f]{64})/.exec(redeploy.stdout)?.[1]
    if (redeployedSha !== scriptSha) throw new Fail(`control helper redeploy hash mismatch: ${redeployedSha} != ${scriptSha}`)
    remoteHelperSha = redeployedSha
    runEvent(ev, 'control helper redeployed under the frozen local hash', { previous: remoteHelperSha, current: redeployedSha })
  }
  // 1b) seed the durable control ledger from ACTUAL allocated blocks AFTER the helper + hash file exist.
  // The JS bootstrap cannot scan remote bytes, so without this the first control_write would start from 0
  // and drop the helper/marker/lock allocation from the 64MiB aggregate bound.
  const reseed = await sshRun(ev, `parent-control-reseed-${Date.now()}`, freeze.host_alias,
    `bash ${q(controlHelperPath(freeze))} control-reseed ${q(root)} ${q(freeze.batch_id)}`)
  if (reseed.code !== 0 || !reseed.stdout.includes('CONTROL_RESEED')) throw new Fail(`control ledger reseed failed: exit ${reseed.code}; ${reseed.stderr.slice(0, 400)}`)
  writeJsonAtomic(join(ev, 'commands', 'control-helper.json'), { schema_version: '1.0', sha256: remoteHelperSha, local_sha256: scriptSha, reseed: reseed.stdout.trim(), at: new Date().toISOString() })
  // 2) read-only probe of the old parent batch root
  const probe = await sshRun(ev, `parent-probe-${Date.now()}`, freeze.host_alias,
    `bash ${q(controlHelperPath(freeze))} parent-probe ${q(root)} ${q(PARENT_BATCH_ID)}`)
  if (probe.code !== 0) throw new Fail(`parent probe failed: exit ${probe.code}`)
  const probeLine = probe.stdout.trim().split('\n').find(l => l.startsWith('PARENT_PROBE'))
  if (!probeLine) throw new Fail('parent probe returned no PARENT_PROBE line')
  const present = probeLine.includes('state=present')
  // 3) old root processing: stop -> collect final materials -> verify -> release
  let parentBytes = PARENT_DOWNLOAD_BYTES
  let meterRecovered = false
  let collectedSha = null
  const finalDir = join(ev, 'inputs', 'parent-final')
  mkdirSync(finalDir, { recursive: true, mode: 0o700 })
  if (present) {
    // stop any process still owned by the old batch: lingering watchers first (pidfile identity —
    // they are not .reg trees), then the identity-verified registration trees. Never wide pkill.
    await sshRun(ev, `parent-watchers-stop-${Date.now()}`, freeze.host_alias,
      `bash ${q(controlHelperPath(freeze))} watchers-stop ${q(root)} ${q(PARENT_BATCH_ID)} || true`)
    await sshRun(ev, `parent-tree-stop-${Date.now()}`, freeze.host_alias,
      `bash ${q(controlHelperPath(freeze))} batch-tree-stop ${q(root)} ${q(PARENT_BATCH_ID)} || echo OLD_TREE_STOP_EMPTY`)
    // collect old logs / guard log / meter state verbatim (末轮取证; written to parent-final, not old originals)
    const oldBro = `${root}/${PARENT_BATCH_ID}/0.2.1-rc.2`
    const collect = await sshRun(ev, `parent-collect-${Date.now()}`, freeze.host_alias,
      `for f in logs/resource-guard.jsonl state/meter.json logs/meter.log; do p=${q(oldBro)}/$f; if [ -f "$p" ]; then echo "==FILE $f"; cat "$p"; echo "==END $f"; fi; done; echo PARENT_COLLECT_END`)
    writeBytesAtomic(join(finalDir, 'parent-raw-materials.txt'), Buffer.from(collect.stdout, 'utf8'))
    const meterMatch = /==FILE state\/meter\.json\n([\s\S]*?)==END state\/meter\.json/.exec(collect.stdout)
    if (meterMatch) {
      try {
        const meter = JSON.parse(meterMatch[1].trim())
        const total = Number(meter.download_bytes ?? meter.cumulative_total)
        if (Number.isSafeInteger(total) && total > parentBytes) { parentBytes = total; meterRecovered = true }
      } catch { /* unparsable meter state is recorded raw above; never guessed */ }
    }
    // meter-stop via frozen helper (idempotent; never executes the old admin-owned script)
    await sshRun(ev, `parent-meter-stop-${Date.now()}`, freeze.host_alias,
      `bash ${q(controlHelperPath(freeze))} meter-stop ${q(root)} ${q(PARENT_BATCH_ID)} || true`)
    // The materials hash EXCLUDES the seed receipt itself, so the anchor stays stable across
    // idempotent re-runs (the receipt documents the anchor; it is not collected material).
    collectedSha = hashTree(finalDir, { excludeNames: PARENT_FINAL_RECEIPTS })
    // release the old root (strict path/identity/quarantine branch; refuses mounts)
    const remove = await sshRun(ev, `parent-remove-${Date.now()}`, freeze.host_alias,
      `bash ${q(controlHelperPath(freeze))} parent-remove ${q(root)} ${q(PARENT_BATCH_ID)} ${q(collectedSha)}`)
    if (remove.code !== 0) throw new Fail(`parent root release failed: ${remove.stderr.slice(0, 600)}`)
    const absent = await sshRun(ev, `parent-absent-${Date.now()}`, freeze.host_alias,
      `if [ ! -e ${q(`${root}/${PARENT_BATCH_ID}`)} ]; then echo OLD_ROOT_ABSENT; else echo OLD_ROOT_PRESENT; exit 4; fi`)
    if (absent.code !== 0 || !absent.stdout.includes('OLD_ROOT_ABSENT')) throw new Fail('old parent root still present after release')
  } else {
    writeBytesAtomic(join(finalDir, 'parent-probe-absent.txt'), Buffer.from(`${probeLine}\n${probe.stdout}`, 'utf8'))
    // The root is gone (released by a previous parent-finalize run whose CLI side was interrupted):
    // the meter reading may still live in the materials THAT run collected before releasing. It is
    // raw evidence already in the new tree (hash-bound below); adopt it, never reconstruct it.
    const materialsPath = join(finalDir, 'parent-raw-materials.txt')
    if (existsSync(materialsPath)) {
      const materials = readFileSync(materialsPath, 'utf8')
      const meterMatch = /==FILE state\/meter\.json\n([\s\S]*?)==END state\/meter\.json/.exec(materials)
      if (meterMatch) {
        try {
          const meter = JSON.parse(meterMatch[1].trim())
          const total = Number(meter.download_bytes ?? meter.cumulative_total)
          if (Number.isSafeInteger(total) && total > parentBytes) { parentBytes = total; meterRecovered = true }
        } catch { /* unparsable meter state is recorded raw above; never guessed */ }
      }
    }
    // The materials hash EXCLUDES the seed receipt itself, so the anchor stays stable across
    // idempotent re-runs (the receipt documents the anchor; it is not collected material).
    collectedSha = hashTree(finalDir, { excludeNames: PARENT_FINAL_RECEIPTS })
    runEvent(ev, 'parent root already absent; current probe recorded; materials adopted from the interrupted prior run', { probe: probeLine, meter_recovered: meterRecovered })
  }
  // 4) reconcile the frozen seed. §4.2: the anchor is written ONCE — a re-run never lowers it or
  // silently re-binds materials; when the old remote meter state is unavailable, the unmeasured
  // download tail (the 13:15 npm ci whose meter state was lost with the old root) is covered by a
  // grounded conservative upper bound: the largest single-install download delta ever measured in
  // the parent chain (a retry install cannot exceed a full cold install's metered download).
  const seedPath = join(ev, 'inputs', 'budget-parent.json')
  if (existsSync(seedPath)) {
    const anchored = readJson(seedPath)
    if (present) throw new Fail(`parent seed already anchored (${anchored.parent_bytes} B) but the old root re-appeared; parent materials changed — a new attempt/batch must re-verify, not silently re-anchor`)
    const currentOriginals = hashTree(finalDir, { excludeNames: PARENT_FINAL_RECEIPTS })
    if (anchored.parent_originals_sha256 !== undefined && currentOriginals !== anchored.parent_originals_sha256) {
      throw new Fail(`parent-final materials drifted after anchoring (${currentOriginals} != ${anchored.parent_originals_sha256}); re-anchoring is refused`)
    }
    runEvent(ev, 'parent-finalize idempotent: seed stays anchored; old root still absent', { parent_bytes: anchored.parent_bytes })
    return anchored
  }
  let unmeasuredTailBound = 0
  if (!meterRecovered) {
    const rows = readFileSync(join(WORKSPACE, '.verification/r1-r2', PARENT_BATCH_ID, 'budget', 'checkpoints.jsonl'), 'utf8')
      .split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(row => row.kind === 'download_bytes')
    let previous = null
    for (const row of rows) {
      const value = Number(row.cumulative_batch_total ?? row.value)
      if (previous !== null && Number.isSafeInteger(value) && value > previous) unmeasuredTailBound = Math.max(unmeasuredTailBound, value - previous)
      previous = value
    }
    parentBytes += unmeasuredTailBound
  }
  const seed = {
    schema_version: '1.0',
    parent_batch_id: PARENT_BATCH_ID,
    parent_bytes: parentBytes,
    parent_checkpoints_sha256: sha256File(join(WORKSPACE, '.verification/r1-r2', PARENT_BATCH_ID, 'budget', 'checkpoints.jsonl')),
    parent_originals_sha256: collectedSha,
    parent_download_floor: PARENT_DOWNLOAD_BYTES,
    meter_recovered_from_remote: meterRecovered,
    unmeasured_tail_bound_bytes: unmeasuredTailBound,
    remote_meter_note: meterRecovered ? 'old remote meter state recovered and adopted (real measurement)'
      : `old remote meter state unavailable; durable floor ${PARENT_DOWNLOAD_BYTES} + grounded single-install tail bound ${unmeasuredTailBound} (the largest install-to-install download delta measured in the parent ledger)`,
    download_admission: 'open',
    rationale: 'parent bytes cover every measured download plus a grounded upper bound for the unmeasured tail; no unmeasured increment is assumed away',
    updated_at: new Date().toISOString(),
  }
  writeJsonAtomic(seedPath, seed)
  writeJsonAtomic(join(ev, 'inputs', 'parent-final', 'parent-finalize.json'), { ...seed, batch: freeze.batch_id })
  runEvent(ev, 'parent-finalize complete; seed anchored after old-root release', { parent_bytes: parentBytes, meter_recovered: meterRecovered, tail_bound: unmeasuredTailBound })
  return seed
}

// ---------------------------------------------------------------- prepare (volume creation only)

async function cmdPrepare(ev, freeze) {
  const { root, batchRoot } = validatedBatchRoot(freeze)
  await resourceGuard(ev, freeze, 'prepare')
  assertLocalWriteFree(join(ev, 'commands', 'prepare.json'))
  // the old root must be released (or proven absent) before the big volume is allocated (plan §4.2)
  const probe = await sshRun(ev, `prepare-parent-probe-${Date.now()}`, freeze.host_alias,
    `bash ${q(controlHelperPath(freeze))} parent-probe ${q(root)} ${q(PARENT_BATCH_ID)}`)
  if (!probe.stdout.includes('state=absent')) throw new Fail('prepare refused: parent batch root not yet released (run parent-finalize first)')
  if (!existsSync(join(ev, 'inputs', 'budget-parent.json'))) throw new Fail('prepare refused: inputs/budget-parent.json missing (run parent-finalize first)')
  // setsid: a dropped ssh channel must not SIGHUP mkfs/losetup mid-create (a partial image + a bound
  // loop would otherwise be left behind); the helper completes in its own session regardless.
  const create = await sshRun(ev, `volume-create-${Date.now()}`, freeze.host_alias,
    `setsid bash ${q(controlHelperPath(freeze))} volume-create ${q(root)} ${q(freeze.batch_id)} < /dev/null`, { timeoutMs: 600_000 })
  if (create.code !== 0 || !create.stdout.includes('VOLUME_CREATED')) throw new Fail(`volume creation failed: ${create.stderr.slice(0, 800)}`)
  const inner = await sshRun(ev, `volume-inner-prepare-${Date.now()}`, freeze.host_alias,
    `bash ${q(controlHelperPath(freeze))} dirs-prepare ${q(root)} ${q(freeze.batch_id)} && bash ${q(controlHelperPath(freeze))} stat ${q(root)} ${q(freeze.batch_id)} && bash ${q(controlHelperPath(freeze))} volume-status ${q(root)} ${q(freeze.batch_id)}`)
  if (inner.code !== 0) throw new Fail(`volume inner prepare failed: exit ${inner.code}\n${inner.stderr}`)
  writeJsonAtomic(join(ev, 'commands', 'prepare.json'), { id: `prepare-${Date.now()}`, volume_create_stdout: create.stdout.slice(0, 2000), stat_stdout: inner.stdout.slice(0, 8000), exit_code: inner.code })
  runEvent(ev, 'remote bounded volume created and mounted; inner layout prepared', { root: batchRoot })
  return { ok: true }
}

// ---------------------------------------------------------------- sync

async function cmdSync(ev, freeze, args) {
  const { batchRoot } = validatedBatchRoot(freeze)
  await reserveDisk(ev, freeze, `sync-${args.stage}`)
  const stage = args.stage
  const revision = { stage, created_at: new Date().toISOString(), repos: {} }
  for (const repoKey of stageRepos(stage)) {
    await reserveDisk(ev, freeze, `sync-${stage}-${repoKey}`)
    const repo = repoPath(repoKey)
    const manifest = buildManifest(repo, { skipDirs: SKIP_DIRS_FOR[repoKey] ?? SKIP_DIRS })
    const links = manifest.files.filter(file => file.link !== undefined)
    if (links.length) throw new Fail(`sync refuses symlink entries in ${REPOS[repoKey]}: ${links.map(link => link.path).join(', ')}`)
    const mHash = manifestHash(manifest)
    const dest = `${batchRoot}/${stage === 'baseline' ? 'baseline' : 'src'}/${REPOS[repoKey]}`
    const listPath = join(ev, 'source', `sync-${stage}-${REPOS[repoKey]}.list`)
    writeTextAtomic(listPath, manifest.files.map(file => file.path).join('\n') + '\n')
    const pack = await execLocal(['tar', '-C', repo, '-cf', '-', '-T', listPath], { timeoutMs: 300_000 })
    if (pack.code !== 0) throw new Fail(`tar pack failed for ${repoKey}: ${pack.stderr}`)
    const extract = await sshRun(ev, `sync-${stage}-${repoKey}-${Date.now()}`, freeze.host_alias,
      `mkdir -p ${q(dest)} && tar -xf - -C ${q(dest)}`, { input: pack.stdoutBin, timeoutMs: 600_000 })
    if (extract.code !== 0) throw new Fail(`remote extract failed for ${repoKey}: exit ${extract.code}`)
    const verifyScript = `cd ${q(dest)} && sha256sum -c --quiet - <<'MYFISH_EOF'\n${manifest.files.filter(file => file.sha256).map(file => `${file.sha256}  ${file.path}`).join('\n')}\nMYFISH_EOF`
    const check = await sshRun(ev, `sync-verify-${stage}-${repoKey}-${Date.now()}`, freeze.host_alias, verifyScript, { timeoutMs: 600_000 })
    if (check.code !== 0) throw new Fail(`remote hash verification failed for ${repoKey}: exit ${check.code}\n${check.stdout}${check.stderr}`)
    // the ssh session is root; workloads run as admin — hand the synced tree over
    await sshRun(ev, `sync-chown-${stage}-${repoKey}-${Date.now()}`, freeze.host_alias,
      `chown -R admin:admin ${q(dest)} && echo CHOWNED`, { timeoutMs: 300_000 })
    writeJsonAtomic(join(ev, 'source', `manifest-${stage}-${REPOS[repoKey]}.json`), { repo: REPOS[repoKey], stage, sha256: mHash, files: manifest.files })
    revision.repos[repoKey] = { sha256: mHash, files: manifest.files.length, remote: dest }
  }
  // plan §6.1: record the effective/origin tool hashes and per-stage core presence with every revision
  revision.tool_scripts = currentToolScripts()
  revision.core_present = existsSync(join(repoPath('core'), 'package.json'))
  revision.revision_sha256 = sha256Bytes(Buffer.from(canonical(revision)))
  writeJsonAtomic(join(ev, 'source', `revision-${stage}.json`), revision)
  const run = ensureRun(ev, freeze.batch_id)
  run.revisions = { ...(run.revisions ?? {}), [stage]: revision.revision_sha256 }
  saveRun(ev, run)
  runEvent(ev, `sync stage ${stage} complete`, { revision: revision.revision_sha256 })
  return revision
}

// ---------------------------------------------------------------- resolve-lock (deterministic link-only generator)

function parseRuntimeLockPackages(lockJson) {
  const packages = lockJson.packages ?? {}
  return name => {
    if (!PKG_NAME_RE.test(name) || name.includes('..')) throw new Fail(`dependency name outside policy: ${name}`)
    const entry = packages[`node_modules/${name}`]
    if (!entry) return undefined
    return { name, version: entry.version, resolved: entry.resolved, integrity: entry.integrity, license: entry.license }
  }
}

function safeLinkTarget(kind, name) {
  // relative link targets are inherently inside the batch layout; traversal-shaped names refused
  if (!PKG_NAME_RE.test(name) || name.includes('..') || name.startsWith('/')) throw new Fail(`link name outside policy: ${name}`)
  const target = kind === 'runtime' ? `../../runtime/node_modules/${name}` : `../../src/${REPOS.sa}/node_modules/${name}`
  return `link:${target}`
}

function lockV9Text({ dependencies, devDependencies, overrides }) {
  const render = entries => Object.keys(entries).sort().map(name => {
    const spec = entries[name]
    return `      ${JSON.stringify(name)}:\n        specifier: ${spec}\n        version: ${spec}`
  }).join('\n')
  const deps = Object.keys(dependencies).length ? `    dependencies:\n${render(dependencies)}` : '    dependencies: {}'
  const dev = Object.keys(devDependencies).length ? `    devDependencies:\n${render(devDependencies)}` : '    devDependencies: {}'
  // pnpm v9 records the workspace `overrides` inside the lockfile itself; frozen installs compare them
  const overridesText = Object.keys(overrides ?? {}).length
    ? `overrides:\n${Object.keys(overrides).sort().map(name => `  ${JSON.stringify(name)}: ${overrides[name]}`).join('\n')}\n\n`
    : ''
  return `lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: false\n  excludeLinksFromLockfile: false\n\n${overridesText}importers:\n\n  .:\n${deps}\n${dev}\n\npackages: {}\n\nsnapshots: {}\n`
}

function workspaceYamlText(overrides) {
  const lines = ['packages:', '  - "."', 'autoInstallPeers: false', 'confirmModulesPurge: false', 'overrides:']
  for (const name of Object.keys(overrides).sort()) lines.push(`  ${JSON.stringify(name)}: ${overrides[name]}`)
  return lines.join('\n') + '\n'
}

/** Golden fixture of the serializer (plan §11.5.4): pinned byte-exact output for a fixed input. */
export const LOCK_GOLDEN_INPUT = {
  target: 'qq',
  qqPackage: { name: 'demo', version: '1.0.0', peerDependencies: { 'a-pkg': '^1.0.0' } },
  runtimePkgs: name => ({ ws: { version: WS_VERSION, integrity: 'sha512-GOLDEN' }, 'a-pkg': { version: '1.2.3', integrity: 'sha512-PEER' } })[name],
  runtimeNodeModules: name => ['ws', 'a-pkg'].includes(name) ? '1' : undefined,
  saNodeModules: () => undefined,
  stage: 'baseline',
}
export const LOCK_GOLDEN = {
  'package.json': `{\n  "name": "demo",\n  "version": "1.0.0",\n  "scripts": {\n    "test": "node test/control-unit.mjs"\n  },\n  "dependencies": {\n    "ws": "link:../../runtime/node_modules/ws"\n  },\n  "devDependencies": {\n    "a-pkg": "link:../../runtime/node_modules/a-pkg"\n  },\n  "peerDependencies": {\n    "a-pkg": "1.2.3"\n  }\n}\n`,
  'pnpm-workspace.yaml': `packages:\n  - "."\nautoInstallPeers: false\nconfirmModulesPurge: false\noverrides:\n  "ws": link:../../runtime/node_modules/ws\n`,
  'pnpm-lock.yaml': `lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: false\n  excludeLinksFromLockfile: false\n\noverrides:\n  "ws": link:../../runtime/node_modules/ws\n\nimporters:\n\n  .:\n    dependencies:\n      "ws":\n        specifier: link:../../runtime/node_modules/ws\n        version: link:../../runtime/node_modules/ws\n    devDependencies:\n      "a-pkg":\n        specifier: link:../../runtime/node_modules/a-pkg\n        version: link:../../runtime/node_modules/a-pkg\n\npackages: {}\n\nsnapshots: {}\n`,
}

/**
 * Deterministic link-only lock generation (plan §11.5). Same inputs → byte-identical outputs.
 * No network, no PM solve; every link target must exist in the frozen runtime/SA install trees
 * and resolve inside the batch's own roots (traversal / out-of-batch links refused).
 */
export function generateLock({ target, qqPackage, corePackage, runtimePkgs, runtimeNodeModules, saNodeModules, stage }) {
  if (target === 'qq') {
    const ws = runtimePkgs('ws')
    if (!ws || ws.version !== WS_VERSION) throw new Fail(`runtime ws must be ${WS_VERSION}, found ${ws?.version ?? 'none'}`)
    if (!ws.integrity) throw new Fail('runtime ws entry lacks integrity')
    const peers = Object.entries(qqPackage.peerDependencies ?? {})
    if (!peers.length) throw new Fail('qq package declares no peers; refusing to guess the SDK set')
    const dependencies = { ws: safeLinkTarget('runtime', 'ws') }
    const devDependencies = {}
    const selections = [{ name: 'ws', version: ws.version, source: 'runtime', integrity: ws.integrity }]
    for (const [name, originalRange] of peers) {
      if (!runtimePkgs(name)) throw new Fail(`required peer ${name} missing from frozen runtime`)
      if (!runtimeNodeModules(name)) throw new Fail(`peer ${name} not present in runtime node_modules tree`)
      devDependencies[name] = safeLinkTarget('runtime', name)
      const pkg = runtimePkgs(name)
      selections.push({ name, version: pkg.version, original_range: originalRange, narrowed_to: pkg.version, source: 'runtime', integrity: pkg.integrity ?? null })
    }
    const overlay = {
      name: qqPackage.name, version: qqPackage.version, description: qqPackage.description,
      type: qqPackage.type, main: qqPackage.main, author: qqPackage.author, license: qqPackage.license,
      engines: qqPackage.engines, exports: qqPackage.exports, files: qqPackage.files,
      scripts: { test: 'node test/control-unit.mjs' },
      dependencies, devDependencies,
      peerDependencies: Object.fromEntries(peers.map(([name]) => [name, selections.find(item => item.name === name).version])),
    }
    // overrides carry only the real dependency: overridden entries that exist only as
    // peers/devDeps make pnpm's frozen comparison count them as wanted `dependencies`
    const overrides = { ws: safeLinkTarget('runtime', 'ws') }
    return {
      'package.json': canonical(overlay),
      'pnpm-workspace.yaml': workspaceYamlText(overrides),
      'pnpm-lock.yaml': lockV9Text({ dependencies, devDependencies, overrides }),
      selections,
    }
  }
  if (target === 'core') {
    // plan §5 C03: the frozen initial tree contains core, so core locks are generated for all three
    // stages; the historical r2-only restriction no longer applies in this remediation batch.
    if (!corePackage) throw new Fail('core package.json required')
    const tools = ['typescript', 'tsdown', 'vitest', '@types/node']
    const devDependencies = {}
    const selections = []
    for (const name of Object.keys(corePackage.peerDependencies ?? {})) {
      if (!runtimePkgs(name)) throw new Fail(`required peer ${name} missing from frozen runtime`)
      if (!runtimeNodeModules(name)) throw new Fail(`peer ${name} not present in runtime node_modules tree`)
      devDependencies[name] = safeLinkTarget('runtime', name)
      selections.push({ name, version: runtimePkgs(name).version, source: 'runtime', integrity: runtimePkgs(name).integrity ?? null })
    }
    // The core checkout lives under <batch>/baseline/ for the baseline stage and <batch>/src/ for
    // r1/r2. The SA node_modules link must resolve inside the SAME stage root (a fixed ../../src/ made
    // baseline core resolve to a nonexistent tree and `pnpm exec tsc` failed with "tsc not found").
    const saBase = stage === 'baseline' ? 'baseline' : 'src'
    for (const name of tools) {
      const version = saNodeModules(name)
      if (!version) throw new Fail(`tool ${name} not present in SA node_modules tree`)
      if (!PKG_NAME_RE.test(name) || name.includes('..')) throw new Fail(`tool name outside policy: ${name}`)
      devDependencies[name] = `link:../../${saBase}/${REPOS.sa}/node_modules/${name}`
      selections.push({ name, version, source: 'sa', integrity: null })
    }
    const overlay = {
      name: corePackage.name, version: corePackage.version, private: true,
      type: 'module', main: './lib/index.js', types: './lib/index.d.ts',
      scripts: { typecheck: 'tsc --noEmit', test: 'echo "use: pnpm exec vitest run --maxWorkers=1 --no-file-parallelism"', build: 'tsdown' },
      peerDependencies: Object.fromEntries(Object.keys(corePackage.peerDependencies ?? {}).map(name => [name, runtimePkgs(name).version])),
      devDependencies,
    }
    // tools are explicit devDependency links; no overrides (see qq note)
    const overrides = {}
    return {
      'package.json': canonical(overlay),
      'pnpm-workspace.yaml': workspaceYamlText(overrides),
      'pnpm-lock.yaml': lockV9Text({ dependencies: {}, devDependencies, overrides }),
      selections,
    }
  }
  throw new Fail(`unknown resolve-lock target: ${target}`)
}

async function cmdResolveLock(ev, freeze, args) {
  await reserveDisk(ev, freeze, `resolve-lock-${args.stage}-${args.target}`)
  const stage = args.stage
  const target = args.target
  if (!TARGETS.includes(target)) throw new Fail(`resolve-lock target must be one of ${TARGETS.join('/')}`)
  if (target === 'core' && !(ensureRun(ev, freeze.batch_id).revisions?.[stage])) throw new Fail(`core lock generation requires the ${stage} revision (run sync first)`)
  const revision = readJson(join(ev, 'source', `revision-${stage}.json`))
  const sourceRev = revision.revision_sha256
  const localRuntimeRoot = runtimeRoot()
  const runtimeLock = readJson(join(localRuntimeRoot, 'package-lock.json'))
  const runtimeDir = join(localRuntimeRoot, 'node_modules')
  const runtimePkgs = parseRuntimeLockPackages(runtimeLock)
  const runtimeNodeModules = name => {
    if (!PKG_NAME_RE.test(name) || name.includes('..')) throw new Fail(`dependency name outside policy: ${name}`)
    return existsSync(join(runtimeDir, ...name.split('/'), 'package.json'))
      ? JSON.parse(readFileSync(join(runtimeDir, ...name.split('/'), 'package.json'), 'utf8')).version : undefined
  }
  const saNodeModules = name => {
    if (!PKG_NAME_RE.test(name) || name.includes('..')) throw new Fail(`dependency name outside policy: ${name}`)
    return existsSync(join(repoPath('sa'), 'node_modules', ...name.split('/'), 'package.json'))
      ? JSON.parse(readFileSync(join(repoPath('sa'), 'node_modules', ...name.split('/'), 'package.json'), 'utf8')).version : undefined
  }
  const qqPackage = JSON.parse(readFileSync(join(repoPath('qq'), 'package.json'), 'utf8'))
  const corePackage = target === 'core' ? JSON.parse(readFileSync(join(repoPath('core'), 'package.json'), 'utf8')) : undefined
  const generated = generateLock({ target, qqPackage, corePackage, runtimePkgs, runtimeNodeModules, saNodeModules, stage })
  const outDir = join(ev, 'inputs', 'install', stage, sourceRev, target)
  mkdirSync(outDir, { recursive: true, mode: 0o700 })
  const files = {
    'package.json': generated['package.json'],
    'pnpm-workspace.yaml': generated['pnpm-workspace.yaml'],
    'pnpm-lock.yaml': generated['pnpm-lock.yaml'],
  }
  const again = generateLock({ target, qqPackage, corePackage, runtimePkgs, runtimeNodeModules, saNodeModules, stage })
  for (const name of Object.keys(files)) {
    if (again[name] !== files[name]) throw new Fail(`resolve-lock not deterministic for ${name}`)
    writeTextAtomic(join(outDir, name), files[name])
  }
  const generation = {
    stage, target, source_rev: sourceRev,
    inputs: { runtime_lock_sha256: sha256File(join(localRuntimeRoot, 'package-lock.json')), qq_package_sha256: sha256File(join(repoPath('qq'), 'package.json')) },
    tool: { script: 'scripts/myfish-r1-r2.mjs', script_sha256: sha256File(join(SA_ROOT, 'scripts', 'myfish-r1-r2.mjs')), argv: ['node', 'scripts/myfish-r1-r2.mjs', 'resolve-lock', '--batch', freeze.batch_id, '--stage', stage, '--target', target] },
    selections: generated.selections, network_bytes: 0,
    outputs: Object.fromEntries(Object.keys(files).map(name => [name, sha256Bytes(Buffer.from(files[name]))])),
  }
  writeJsonAtomic(join(outDir, 'lock-generation.json'), generation)
  runEvent(ev, `resolve-lock ${stage}/${target} generated`, { out_dir: relative(ev, outDir) })
  return { outDir, generation }
}

// ---------------------------------------------------------------- SA install overlay (§11.4.2: relocate link bindings only)

export function relocateSaLinks(text) {
  const before = '../../../dsh-runtime-021rc2/node_modules/'
  const after = '../../runtime/node_modules/'
  if (!text.includes(before)) return null
  let out = text.split(before).join(after)
  // install-environment adaptation (§6.1): make module purges non-interactive; does not affect resolution
  const anchor = 'packages:\n  - "."\n'
  if (out.startsWith(anchor) && !out.includes('confirmModulesPurge')) {
    out = anchor + 'confirmModulesPurge: false\n' + out.slice(anchor.length)
  }
  return out
}

// ---------------------------------------------------------------- resource guards (§4.3)

/** Parse one POSIX `df -P` data line (6 whitespace-separated columns); returns available bytes. */
export function parseDfAvailable(line) {
  const parts = String(line).trim().split(/\s+/)
  if (parts.length < 4 || !/^\d+$/.test(parts[2] ?? '') || !/^\d+$/.test(parts[3] ?? '')) {
    throw new Fail(`unparsable df line; refusing to guess free space: ${String(line).slice(0, 120)}`)
  }
  return Number(parts[3])
}
export function parseFreeAvailableMib(line) {
  // `free -m` Mem line: label + total used free shared buff/cache available → available is parts[6]
  const parts = String(line).trim().split(/\s+/)
  if (parts.length !== 7 || parts.slice(1).some(part => !/^\d+$/.test(part))) {
    throw new Fail(`unparsable free line; refusing to guess available memory: ${String(line).slice(0, 120)}`)
  }
  return Number(parts[6])
}
async function resourceGuard(ev, freeze, label) {
  const result = await sshRun(ev, `guard-${label}-${Date.now()}`, freeze.host_alias, 'df -B1 -P / | tail -1; free -m | sed -n 2p')
  if (result.code !== 0) throw new Fail(`resource guard probe failed: exit ${result.code}`)
  const freeBytes = parseDfAvailable(result.stdout.trim().split('\n')[0] ?? '')
  const availableMib = parseFreeAvailableMib(result.stdout.trim().split('\n')[1] ?? '')
  if (freeBytes < MIN_FS_FREE_BYTES) throw new Fail(`disk guard: only ${freeBytes} bytes free (< ${MIN_FS_FREE_BYTES}); refusing new writes (${label})`)
  if (availableMib < MIN_AVAILABLE_MEM_MIB) throw new Fail(`memory guard: only ${availableMib}MiB available (< ${MIN_AVAILABLE_MEM_MIB}); refusing heavy work (${label})`)
  return { freeBytes, availableMib }
}

export function resourceGuardProblems(rows, samples = []) {
  const monitors = (rows ?? []).filter(row => row.kind === 'RESOURCE_MONITOR')
  const starts = monitors.filter(row => row.event === 'start')
  const completed = monitors.filter(row => row.event === 'complete' && Number(row.sample_count) > 0)
  const problems = []
  if (starts.length === 0) problems.push('resource monitor records are missing')
  for (const start of starts) {
    if (!completed.some(row => row.phase === start.phase && row.started_at === start.started_at)) problems.push(`resource monitor has no complete samples for ${start.phase}`)
  }
  if (!completed.some(row => /^verify-|^host-|^install-/.test(String(row.phase)))) problems.push('no completed host/verify/install resource sampling is recorded')
  const raw = samples ?? []
  if (raw.length === 0) problems.push('raw 1s resource sample records are missing')
  for (const row of completed) {
    // A completion row is a claim; the gate re-derives it from the raw per-sample records written by the remote sampler.
    if (row.guard_fired === true) problems.push(`resource guard fired during ${row.phase}`)
    const phaseSamples = raw.filter(sample => sample?.phase === row.phase && sample?.event === 'sample')
    if (phaseSamples.length < 2) { problems.push(`fewer than two raw resource samples for ${row.phase}`); continue }
    // The install tree must actually have been registered and sampled, not only the meter root: require observed RSS.
    if (/^install-/.test(String(row.phase)) && !phaseSamples.some(sample => Number(sample.registered_rss_bytes) > 0)) {
      problems.push(`no registered install process RSS was sampled for ${row.phase}`)
    }
    let previous = null
    for (const sample of phaseSamples) {
      const numbers = ['available_mib', 'registered_rss_bytes', 'remote_root_bytes', 'remote_free_bytes']
      if (!Number.isFinite(Date.parse(String(sample.at))) || numbers.some(name => !Number.isFinite(Number(sample[name])) || Number(sample[name]) < 0)) {
        problems.push(`malformed raw resource sample for ${row.phase}`); break
      }
      const at = Date.parse(String(sample.at))
      // The raw sample is the authority: a threshold breach in a recorded sample blocks even when no guard row exists
      // (a forged/missing guard event cannot hide it).
      if (Number(sample.available_mib) < GATE_MIN_AVAILABLE_MEM_MIB) problems.push(`raw memory sample below ${GATE_MIN_AVAILABLE_MEM_MIB}MiB (${row.phase})`)
      if (Number(sample.remote_root_bytes) > DISK_PEAK_CAP_BYTES) problems.push(`raw disk peak sample above 6 GiB (${row.phase})`)
      if (Number(sample.remote_free_bytes) < MIN_FS_FREE_BYTES) problems.push(`raw free-space sample below 3 GiB (${row.phase})`)
      if (previous !== null && at - previous > 5000) { problems.push(`resource sampling gap over 5s for ${row.phase}`); break }
      previous = at
    }
  }
  for (const row of rows ?? []) {
    if (row.kind === 'RESOURCE_GUARD') problems.push(`resource guard event blocks PASS: ${row.event ?? 'unknown'} (${row.phase ?? 'unknown phase'})`)
    if (row.kind === 'DISK_GUARD') problems.push(`disk guard event blocks PASS: ${row.event ?? 'unknown'}`)
  }
  return [...new Set(problems)]
}

async function resourceWatchStart(ev, freeze, phase) {
  const { root, batchRoot } = validatedBatchRoot(freeze)
  const script = controlHelperPath(freeze)
  const start = await sshRun(ev, `resource-watch-start-${phase}-${Date.now()}`, freeze.host_alias,
    `bash ${q(script)} resource-watch-start ${q(root)} ${q(freeze.batch_id)} ${q(phase)}`)
  if (start.code !== 0 || !start.stdout.includes('RESOURCE_WATCH_RUNNING')) {
    durableAppend(budgetFile(ev), { at: new Date().toISOString(), kind: 'RESOURCE_GUARD', event: 'sampling-loss', phase, reason: `watch start failed (${start.code})` })
    throw new Fail(`resource guard sampling failed to start for ${phase}`)
  }
  const startedAt = new Date().toISOString()
  durableAppend(budgetFile(ev), { at: startedAt, kind: 'RESOURCE_MONITOR', event: 'start', phase, started_at: startedAt })
  return { phase, started_at: startedAt }
}

async function resourceWatchStop(ev, freeze, phase) {
  const { root, batchRoot } = validatedBatchRoot(freeze)
  const script = controlHelperPath(freeze)
  let stop
  try {
    stop = await sshRun(ev, `resource-watch-stop-${phase}-${Date.now()}`, freeze.host_alias,
      `bash ${q(script)} resource-watch-stop ${q(root)} ${q(freeze.batch_id)} ${q(phase)}`)
    if (stop.code !== 0 || !stop.stdout.includes('RESOURCE_WATCH_STOPPED')) throw new Fail(`resource watch stop/verification failed (${stop.code})`)
    const logPath = `${batchRoot}/logs/resource-guard.jsonl`
    const log = await sshRun(ev, `resource-watch-log-${phase}-${Date.now()}`, freeze.host_alias, `cat ${q(logPath)}`)
    if (log.code !== 0) throw new Fail('resource guard sampling log missing')
    const events = log.stdout.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
    for (const event of events.filter(row => row.phase === phase)) {
      if (event.event === 'RESOURCE_GUARD') durableAppend(budgetFile(ev), { ...event, kind: 'RESOURCE_GUARD' })
      else if (event.event === 'DISK_GUARD') durableAppend(budgetFile(ev), { ...event, kind: 'DISK_GUARD' })
    }
    const summary = JSON.parse(stop.stdout.trim().split(/\r?\n/).at(-1).replace(/^RESOURCE_WATCH_STOPPED\s+/, ''))
    const startRows = readBudgetRows(ev).filter(row => row.kind === 'RESOURCE_MONITOR' && row.event === 'start' && row.phase === phase)
    const started_at = startRows.at(-1)?.started_at
    durableAppend(budgetFile(ev), { at: new Date().toISOString(), kind: 'RESOURCE_MONITOR', event: 'complete', phase, started_at, sample_count: Number(summary.sample_count), guard_fired: Boolean(summary.guard_fired), log_sha256: sha256Bytes(Buffer.from(log.stdout)) })
    if (Number(summary.sample_count) < 1 || summary.sampling_loss || summary.guard_fired) throw new Fail(`resource guard fired or sampling was lost during ${phase}`)
    return summary
  } catch (error) {
    durableAppend(budgetFile(ev), { at: new Date().toISOString(), kind: 'RESOURCE_GUARD', event: 'sampling-loss', phase, reason: String(error?.message ?? error) })
    throw error
  }
}

async function meterAssertRunning(ev, freeze) {
  const { batchRoot } = validatedBatchRoot(freeze)
  const check = await sshRun(ev, `meter-check-${Date.now()}`, freeze.host_alias,
    `bash ${q(controlHelperPath(freeze))} meter-status ${q(freeze.remote_layout.project_parent)} ${q(freeze.batch_id)}`)
  if (check.code !== 0 || !check.stdout.includes('METER_RUNNING')) {
    throw new Fail('metering proxy is not running; un-metered installs are forbidden')
  }
}

// ---------------------------------------------------------------- guard latch (plan §4.4.7)
// Every heavy step (install/verify/host and each PM/fetch/overlay/heavy command) re-checks, before
// starting and after returning: local durable guard events, the remote fired markers and the
// watcher heartbeat (<= 5 s). Even a sub-command with exit 0 cannot override the latch.

export function guardLatchProblems({ latchLine, localGuardRows, phase }) {
  const problems = []
  for (const row of localGuardRows ?? []) {
    if (row.kind === 'RESOURCE_GUARD' || row.kind === 'DISK_GUARD') {
      problems.push(`local durable guard event present: ${row.event ?? 'unknown'} (${row.phase ?? '?'}; kind ${row.kind})`)
    }
  }
  const match = /^GUARD_LATCH fired=([\w+]+) heartbeat_age_ms=(-?\d+) heartbeat_seq=(\d+)(?: watcher_expected=(\d+))?(?: watcher_identity_ok=(\d+))?$/.exec(String(latchLine ?? '').trim())
  if (!match) { problems.push(`guard latch response unparsable: ${String(latchLine ?? '').slice(0, 120)}`); return problems }
  const fired = match[1]
  if (fired !== 'none') problems.push(`remote guard marker fired: ${fired}`)
  // A heartbeat timestamp a few ms ahead of the reading clock yields a small negative age (observed
  // -29ms); that is a fresh heartbeat, not a stalled one. Clamp before the threshold comparison.
  const age = Math.max(0, Number(match[2]))
  if (Number.isFinite(age) && age < 999999 && age > HEARTBEAT_MAX_MS) {
    problems.push(`watcher heartbeat age ${age}ms > ${HEARTBEAT_MAX_MS}ms (sampling stall or watcher loss)`)
  }
  // A watcher was expected (pidfile present) but no heartbeat ever appeared: the watcher died before
  // its first sample — never treat the sentinel age as healthy in that state.
  if (Number(match[4]) === 1 && age >= 999999) problems.push('watcher pidfile present but no heartbeat was ever written (watcher lost before first sample)')
  if (Number(match[3]) === 0 && age < 999999) problems.push('watcher heartbeat seq is 0 while a heartbeat exists')
  if (Number(match[5]) === 0) problems.push('watcher pidfile identity does not match /proc (stale/reused PID)')
  return problems
}

async function guardLatchCheck(ev, freeze, label) {
  const rows = readBudgetRows(ev)
  const latch = await sshRun(ev, `guard-latch-${label}-${Date.now()}`, freeze.host_alias,
    `bash ${q(controlHelperPath(freeze))} guard-latch ${q(freeze.remote_layout.project_parent)} ${q(freeze.batch_id)}`)
  const line = latch.stdout.trim().split('\n').find(l => l.startsWith('GUARD_LATCH'))
  const problems = guardLatchProblems({ latchLine: line, localGuardRows: rows, phase: label })
  if (problems.length > 0) {
    durableAppend(budgetFile(ev), { at: new Date().toISOString(), kind: 'RESOURCE_GUARD', event: 'guard-latch-locked', phase: label, reason: problems.join('; ') })
    throw new Fail(`guard latch locked the batch at ${label}: ${problems.join('; ')}`)
  }
  return line
}

// ---------------------------------------------------------------- install

const ENV_WHITELIST_NOTE = 'HOME DSH_HOME TMPDIR PATH LANG TZ NODE_OPTIONS PNPM_HOME npm_config_userconfig npm_config_globalconfig npm_config_cache npm_config_store_dir npm_config_ignore_scripts npm_config_audit npm_config_fund npm_config_confirm_modules_purge HTTP_PROXY HTTPS_PROXY npm_config_proxy npm_config_https_proxy NO_PROXY MYFISH_BATCH_CONFIG'

function remoteEnvPrefix(freeze, { proxy = true, heapMib = 768 } = {}) {
  const { root, batchRoot } = validatedBatchRoot(freeze)
  const meterPort = `$(cat ${q(`${batchRoot}/run/meter.port`)})`
  const proxyPart = proxy
    ? `HTTP_PROXY=http://127.0.0.1:${meterPort} HTTPS_PROXY=http://127.0.0.1:${meterPort} npm_config_proxy=http://127.0.0.1:${meterPort} npm_config_https_proxy=http://127.0.0.1:${meterPort} NO_PROXY=127.0.0.1,localhost`
    : 'NO_PROXY=127.0.0.1,localhost'
  // Every long command runs inside an admin shell that registers itself with the batch sampler before it execs the real
  // binary. The 1 s watcher then samples/kills exactly this tree (npm/pnpm install, tsc, tsdown, vitest) by identity.
  const script = controlHelperPath(freeze)
  // Values are already validated (fixed root, batch pattern, fixed batch-root path); no quotes keeps the inner command free
  // of single quotes so the outer shell quoting stays unambiguous.
  const register = `bash ${script} register-root ${root} ${freeze.batch_id} env-$$ $$ >/dev/null 2>&1 || { echo REGISTER_ROOT_FAILED >&2; exit 90; }; exec "$@"`
  return `runuser -u admin -- /usr/bin/env -i HOME=${q(`${batchRoot}/home`)} DSH_HOME=${q(`${batchRoot}/dsh-home`)} TMPDIR=${q(`${batchRoot}/tmp`)} PATH=/usr/bin:/bin LANG=C.UTF-8 TZ=Asia/Shanghai NODE_OPTIONS=--max-old-space-size=${heapMib} npm_config_userconfig=${q(`${batchRoot}/config/npmrc-user`)} npm_config_globalconfig=${q(`${batchRoot}/config/npmrc-global`)} npm_config_cache=${q(`${batchRoot}/cache/npm`)} npm_config_store_dir=${q(`${batchRoot}/cache/pnpm-store`)} npm_config_ignore_scripts=true npm_config_audit=false npm_config_fund=false npm_config_confirm_modules_purge=false ${proxyPart} MYFISH_BATCH_CONFIG=${q(`${batchRoot}/config/batch.json`)} /bin/bash -c ${q(register)} _`
}

async function cmdInstall(ev, freeze, args) {
  // R2 §11.4: the install itself is a long, memory-heavy remote phase; the same 1 s sampler that covers host/verify covers it.
  const phase = `install-${args.stage}`
  await resourceWatchStart(ev, freeze, phase)
  try {
    return await cmdInstallImpl(ev, freeze, args)
  } finally {
    await resourceWatchStop(ev, freeze, phase)
  }
}

// Same-hash install reuse (plan §4.4.3): a previous successful heavy install in this batch plus a
// matching remote manifest allows read-only reuse instead of unconditionally repeating npm ci /
// purge / fetch / install. Lock/tree drift forces a full reinstall. Reuse still probes the real
// SDK resolution (24 @deepseek-ai links) and records its manifest — never a bare old-success flag.
export function reuseDecision({ priorReceipt, probeHashes, expectedHashes, required = [] }) {
  if (!priorReceipt || priorReceipt.exit_code !== 0) {
    return { reuse: false, reason: priorReceipt ? 'no prior successful install receipt in this batch' : 'no prior install receipt in this batch' }
  }
  const expected = expectedHashes ?? {}
  if (Object.keys(expected).length === 0) return { reuse: false, reason: 'prior receipt has no recorded hashes to compare' }
  for (const name of required) {
    if (typeof expected[name] !== 'string' || !/^[0-9a-f]{64}$/u.test(expected[name])) {
      return { reuse: false, reason: `prior receipt is missing the required ${name} hash` }
    }
  }
  for (const [name, wanted] of Object.entries(expected)) {
    if (probeHashes?.[name] !== wanted) {
      return { reuse: false, reason: `remote ${name} hash ${probeHashes?.[name] ?? 'missing'} != expected ${wanted}` }
    }
  }
  return { reuse: true, reason: 'prior successful install with identical lock/overlay hashes and live tree probes' }
}

export function priorInstallStep(ev, stepId, stage = undefined) {
  const dir = join(ev, 'commands')
  if (!existsSync(dir)) return undefined
  // Step receipts are written by `step(id)` as `install-<stage>-<id>-<epoch-ms>`; matching the short id
  // exactly NEVER found them, so every install looked like the first one. Match the full receipt shape,
  // use the FILENAME stage (never the document's own claim), and only look at stages at or before the
  // current one. The newest attempt is returned even when it FAILED: falling back to an older green
  // receipt would hide a partial tree left by the later failed attempt.
  const order = { baseline: 0, r1: 1, r2: 2 }
  const limit = stage === undefined ? 2 : (order[stage] ?? 2)
  const escaped = String(stepId).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const rawPattern = new RegExp(`^install-(baseline|r1|r2)-${escaped}-(\\d+)\\.json$`)
  const aggregatePattern = /^install-(baseline|r1|r2)\.json$/
  const found = new Map()
  for (const name of readdirSync(dir).sort()) {
    const raw = rawPattern.exec(name)
    const agg = aggregatePattern.exec(name)
    if (raw === null && agg === null) continue
    const fileStage = raw?.[1] ?? agg?.[1]
    if ((order[fileStage] ?? 99) > limit) continue
    if (raw !== null) {
      // A failed install aborts before the aggregate is written; the raw receipt is the only durable
      // record of that attempt. Keep it so it can block a fallback to an older green aggregate.
      let receipt
      try { receipt = readJson(join(dir, name)) } catch { continue }
      if (receipt.id !== name.replace(/\.json$/u, '')) continue
      found.set(String(receipt.id), { stage: fileStage, step: receipt, doc: {}, at: Number(raw[2]) })
    } else {
      let doc
      try { doc = readJson(join(dir, name)) } catch { continue }
      if (doc.stage !== fileStage) throw new Fail(`install receipt ${name} claims stage ${String(doc.stage)}, not ${fileStage}`)
      for (const step of doc.steps ?? []) {
        const match = new RegExp(`^install-(?:baseline|r1|r2)-${escaped}-(\\d+)$`).exec(String(step?.id ?? ''))
        if (match === null) continue
        // The aggregate carries the overlay hashes; prefer it for the same attempt id.
        found.set(String(step.id), { stage: fileStage, step, doc, at: Number(match[1]) })
      }
    }
  }
  const latest = [...found.values()].sort((a, b) => a.at - b.at).at(-1)
  return latest === undefined ? undefined : { stage: latest.stage, step: latest.step, doc: latest.doc }
}

/** Every direct (non-optional) dependency the workspace needs present in its own node_modules. */
export function requiredWorkspaceDeps(key) {
  const pkgPath = join(repoPath(key), 'package.json')
  if (!existsSync(pkgPath)) return []
  const pkg = readJson(pkgPath)
  return [...new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})])].sort()
}

/** The @deepseek-ai packages the three workspaces directly need resolved from the runtime tree (per-package, never a count). */
export function requiredSdkPackages() {
  const names = new Set()
  for (const key of ['sa', 'qq', 'core']) {
    const pkgPath = join(repoPath(key), 'package.json')
    if (!existsSync(pkgPath)) continue
    const pkg = readJson(pkgPath)
    // The frozen lock is generated from the workspaces' PEER dependencies; dev-only packages are not part
    // of the runtime tree the lock pins. Counting all dependency fields produced 26 and demanded absent
    // dev-only packages, so use the same set generateLock uses (falling back to deps for a peerless repo).
    const peers = Object.keys(pkg.peerDependencies ?? {}).filter(name => name.startsWith('@deepseek-ai/'))
    const names_ = peers.length > 0 ? peers : Object.keys(pkg.dependencies ?? {}).filter(name => name.startsWith('@deepseek-ai/'))
    for (const name of names_) names.add(name)
  }
  return [...names].sort()
}

async function cmdInstallImpl(ev, freeze, args) {
  const stage = args.stage
  const diskReservation = await reserveDisk(ev, freeze, `install-${stage}`)
  // No install admission without the frozen parent seed and durable local cumulative state.
  const seed = loadParentSeed(ev)
  const initialTotal = initializeDownloadState(ev, seed)
  const { batchRoot } = validatedBatchRoot(freeze)
  const helper = controlHelperPath(freeze)
  const seedResult = await sshRun(ev, `meter-seed-${stage}-${Date.now()}`, freeze.host_alias,
    `bash ${q(helper)} meter-seed ${q(freeze.remote_layout.project_parent)} ${q(freeze.batch_id)} ${q(String(initialTotal))} ${q(seed.sha256)} ${q(seed.parent_checkpoints_sha256)}`)
  if (seedResult.code !== 0) throw new Fail(`meter seed rejected: exit ${seedResult.code}; cumulative state must not reset`)
  // start the metering proxy first (idempotent); the synced remote CLI is required
  const meterStart = await sshRun(ev, `meter-start-${stage}-${Date.now()}`, freeze.host_alias,
    `bash ${q(helper)} meter-start ${q(freeze.remote_layout.project_parent)} ${q(freeze.batch_id)} ${q(stage)}`)
  if (meterStart.code !== 0 || !meterStart.stdout.includes('METER_RUNNING')) {
    throw new Fail(`meter start failed: exit ${meterStart.code}\n${meterStart.stderr.slice(0, 800)}`)
  }
  await meterAssertRunning(ev, freeze)
  const cumulativeProbe = await sshRun(ev, `meter-total-admission-${Date.now()}`, freeze.host_alias,
    `bash ${q(helper)} meter-total ${q(freeze.remote_layout.project_parent)} ${q(freeze.batch_id)}`)
  if (cumulativeProbe.code !== 0) throw new Fail('meter cumulative state unavailable at admission')
  let admissionState
  try { admissionState = JSON.parse(cumulativeProbe.stdout.trim()) } catch { throw new Fail('meter cumulative state is unparsable at admission') }
  reconcileDownloadTotal(ev, admissionState, seed)
  if (admissionState.download_bytes >= DOWNLOAD_CAP_BYTES) throw new Fail('download quota exhausted before install admission')
  const guard = await resourceGuard(ev, freeze, `install-${stage}`)
  // Install is the memory peak (pnpm resolves the whole tree); cap V8's heap low enough to stay above the 256 MiB reserve.
  const envPrefix = remoteEnvPrefix(freeze, { proxy: true, heapMib: 512 })
  const receipts = []
  const step = async (id, cmd, timeoutMs = CMD_TIMEOUT_MS) => {
    await reserveDisk(ev, freeze, `install-${stage}-${id}`, 1024 * 1024)
    await guardLatchCheck(ev, freeze, `install-${stage}-${id}-pre`)
    const result = await sshRun(ev, `install-${stage}-${id}-${Date.now()}`, freeze.host_alias, cmd, { timeoutMs, timeoutRecovery: timeoutRecoveryFor(freeze) })
    receipts.push(result.receipt)
    await guardLatchCheck(ev, freeze, `install-${stage}-${id}-post`)
    return result
  }
  // PM bootstrap with SRI check and archive audit (§11.4 PM bootstrap row)
  const pnpmBin = `${batchRoot}/runtime/tooling/pnpm/${PNPM_VERSION}/bin/pnpm.cjs`
  const auditScript = `set -e
if [ ! -x ${q(pnpmBin)} ]; then
  cd ${q(batchRoot)}
  ${envPrefix} /usr/bin/npm view pnpm@${PNPM_VERSION} dist.integrity --json --registry=${REGISTRY} --cache=${q(`${batchRoot}/cache/npm`)} > ${q(`${batchRoot}/logs/pnpm-meta.json`)}
  ${envPrefix} /usr/bin/npm pack pnpm@${PNPM_VERSION} --registry=${REGISTRY} --cache=${q(`${batchRoot}/cache/npm`)} --pack-destination ${q(`${batchRoot}/tmp`)} > /dev/null
  WANT=$(/usr/bin/node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).replace(/"/g,"")))' ${q(`${batchRoot}/logs/pnpm-meta.json`)})
  GOT=$(sha512sum ${q(`${batchRoot}/tmp/pnpm-${PNPM_VERSION}.tgz`)} | cut -d' ' -f1 | xxd -r -p | base64 -w0)
  if [ "sha512-$GOT" != "$WANT" ]; then echo "SRI mismatch: sha512-$GOT vs $WANT" >&2; exit 7; fi
  AUDIT=$(tar -tzf ${q(`${batchRoot}/tmp/pnpm-${PNPM_VERSION}.tgz`)})
  if echo "$AUDIT" | grep -E '^/|(^|/)\\.\\.(/|$)'; then echo "archive path audit failed" >&2; exit 8; fi
  if echo "$AUDIT" | grep -- '->'; then echo "archive contains links" >&2; exit 9; fi
  mkdir -p ${q(`${batchRoot}/runtime/tooling/pnpm`)}
  rm -rf ${q(`${batchRoot}/runtime/tooling/pnpm/${PNPM_VERSION}`)}
  tar -xzf ${q(`${batchRoot}/tmp/pnpm-${PNPM_VERSION}.tgz`)} -C ${q(`${batchRoot}/tmp`)}
  mv ${q(`${batchRoot}/tmp/package`)} ${q(`${batchRoot}/runtime/tooling/pnpm/${PNPM_VERSION}`)}
  if [ "$(id -u)" = "0" ]; then chown -R admin:admin ${q(`${batchRoot}/runtime/tooling`)}; fi
fi
${envPrefix} /usr/bin/node ${q(pnpmBin)} --version`
  const boot = await step('pm-bootstrap', auditScript)
  if (boot.code !== 0 || !boot.stdout.includes(PNPM_VERSION)) throw new Fail(`pnpm bootstrap failed: exit ${boot.code}\n${boot.stderr.slice(0, 1500)}`)
  // runtime overlay: normalized package.json (root dep exacted) + byte-frozen package-lock.json
  const runtimePkgRaw = JSON.parse(readFileSync(join(runtimeRoot(), 'package.json'), 'utf8'))
  const runtimePkgNormalized = JSON.parse(JSON.stringify(runtimePkgRaw))
  let normalizedFields = []
  for (const [dep, range] of Object.entries(runtimePkgNormalized.dependencies ?? {})) {
    if (dep === '@deepseek-ai/dsh' && range !== PGK) {
      normalizedFields.push({ dep, from: range, to: PGK })
      runtimePkgNormalized.dependencies[dep] = PGK
    }
  }
  const runtimePkgText = canonical(runtimePkgNormalized)
  const runtimeLockText = readFileSync(join(runtimeRoot(), 'package-lock.json'), 'utf8')
  if (sha256Bytes(Buffer.from(runtimeLockText)) !== freeze.anchors.runtime_package_lock_sha256) throw new Fail('runtime package-lock.json drifted from the frozen anchor')
  const runtimeOverlay = {}
  for (const [name, content] of [['package.json', runtimePkgText], ['package-lock.json', runtimeLockText]]) {
    await reserveDisk(ev, freeze, `install-runtime-overlay-${name}`, content.length)
    await guardLatchCheck(ev, freeze, `install-${stage}-runtime-overlay-${name}-pre`)
    const put = await sshRun(ev, `runtime-overlay-${name}-${Date.now()}`, freeze.host_alias,
      `cat > ${q(`${batchRoot}/runtime/${name}`)} && sha256sum ${q(`${batchRoot}/runtime/${name}`)}`, { input: content })
    if (put.code !== 0) throw new Fail(`runtime overlay write failed: ${name}`)
    const remoteSha = /([0-9a-f]{64})/.exec(put.stdout)?.[1]
    if (remoteSha !== sha256Bytes(Buffer.from(content))) throw new Fail(`runtime overlay hash mismatch: ${name}`)
    runtimeOverlay[name] = remoteSha
    await guardLatchCheck(ev, freeze, `install-${stage}-runtime-overlay-${name}-post`)
  }
  // same-hash reuse probe for the runtime npm ci (read-only remote manifest)
  const requiredSdks = requiredSdkPackages()
  const runtimeProbe = await step('runtime-reuse-probe', [
    `cd ${q(`${batchRoot}/runtime`)} &&`,
    `for f in package.json package-lock.json node_modules/.package-lock.json; do [ -f "$f" ] && sha256sum "$f" || echo "MISSING $f"; done;`,
    `for p in ${requiredSdks.map(name => q(name)).join(' ')}; do /usr/bin/node -e 'const fs=require("fs");const p=process.argv[1];try{const j=JSON.parse(fs.readFileSync("node_modules/"+p+"/package.json","utf8"));let r="";try{r=fs.realpathSync("node_modules/"+p)}catch{};process.stdout.write("SDK "+p+" "+j.name+" "+j.version+" "+r+"\\n")}catch{process.stdout.write("SDK_MISSING "+p+"\\n")}' "$p"; done;`,
    `/usr/bin/node -e 'try{const j=JSON.parse(require("fs").readFileSync("node_modules/.package-lock.json","utf8"));const n=Object.keys(j.packages||{}).length;process.stdout.write(n>0?"HIDDEN_LOCK_VALID packages="+n+"\\n":"HIDDEN_LOCK_INVALID packages=0\\n")}catch{process.stdout.write("HIDDEN_LOCK_INVALID unreadable\\n")}'`,
  ].join(' '), 120_000)
  const runtimeProbeHashes = {}
  for (const line of runtimeProbe.stdout.split('\n')) {
    const m = /^([0-9a-f]{64})  (.+)$/.exec(line.trim())
    if (m) runtimeProbeHashes[m[2]] = m[1]
  }
  const sdkMissing = [...runtimeProbe.stdout.matchAll(/^SDK_MISSING (\S+)$/gmu)].map(match => match[1])
  const sdkRows = [...runtimeProbe.stdout.matchAll(/^SDK (\S+) (\S+) (\S+) (.*)$/gmu)].map(match => ({ requested: match[1], name: match[2], version: match[3], realpath: match[4] }))
  const lockEntry = parseRuntimeLockPackages(JSON.parse(runtimeLockText))
  const lockVersions = new Map(requiredSdks.map(name => { const entry = lockEntry(name); return entry === undefined ? undefined : [name, entry.version] }).filter(Boolean))
  const sdkBad = sdkRows.filter(row => row.name !== row.requested || row.version !== lockVersions.get(row.requested))
  const sdkPresent = sdkRows.map(row => row.requested)
  const dshRow = sdkRows.find(row => row.requested === '@deepseek-ai/dsh')
  const dshVersion = dshRow?.version
  const hiddenLockValid = /^HIDDEN_LOCK_VALID packages=\d+$/mu.test(runtimeProbe.stdout)
  // npm's node_modules/.package-lock.json is a generated hidden lockfile; its bytes are not equal
  // to package-lock.json — reuse requires a PARSABLE hidden lock with packages, not mere existence.
  // The expected hashes come ONLY from the PRIOR receipt's recorded overlay (review NB2): falling back
  // to the just-written overlay compared the tree with itself and always passed.
  const priorRuntime = priorInstallStep(ev, 'runtime-npm-ci', stage)
  const priorOverlay = priorRuntime?.doc?.runtime_overlay ?? {}
  const runtimeExpected = { 'package.json': priorOverlay.package_json_sha256, 'package-lock.json': priorOverlay.package_lock_sha256 }
  const runtimeReuse = reuseDecision({ priorReceipt: priorRuntime?.step, probeHashes: runtimeProbeHashes, expectedHashes: runtimeExpected, required: ['package.json', 'package-lock.json'] })
  if (runtimeReuse.reuse && runtimeProbeHashes['package-lock.json'] !== freeze.anchors.runtime_package_lock_sha256) runtimeReuse.reuse = false
  if (runtimeReuse.reuse && !hiddenLockValid) runtimeReuse.reuse = false
  if (runtimeReuse.reuse && (sdkMissing.length > 0 || sdkBad.length > 0 || sdkPresent.length !== requiredSdks.length)) runtimeReuse.reuse = false
  if (runtimeReuse.reuse && dshVersion !== PGK) runtimeReuse.reuse = false
  if (!runtimeReuse.reuse) {
    // npm ci keeps every originally frozen parameter; §4.4 adds --maxsockets=1 and --offline
    // only when this batch already has a populated npm cache (no new download permissions).
    const cacheReady = priorInstallStep(ev, 'runtime-npm-ci', stage) !== undefined
    const runtime = await step('runtime-npm-ci', [
      `cd ${q(`${batchRoot}/runtime`)} &&`,
      `${envPrefix} /usr/bin/npm ci --ignore-scripts --strict-peer-deps --no-audit --no-fund --maxsockets=1${cacheReady ? ' --offline' : ''} --registry=${REGISTRY} --cache=${q(`${batchRoot}/cache/npm`)}`,
    ].join(' '), 900_000)
    if (runtime.code !== 0) throw new Fail(`runtime npm ci failed: exit ${runtime.code}\n${runtime.stderr.slice(0, 2000)}`)
  }
  const workspaces = stageRepos(stage).map(key => ({ key, dir: remoteWorkDir(freeze, stage, key) }))
  for (const workspace of workspaces) {
    const overlayHashes = {}
    if (workspace.key === 'sa') {
      const ov = await applySaOverlay(ev, freeze, stage, workspace.dir)
      receipts.push(ov)
      Object.assign(overlayHashes, ov.files)
    } else {
      const revision = readJson(join(ev, 'source', `revision-${stage}.json`))
      const srcDir = join(ev, 'inputs', 'install', stage, revision.revision_sha256, workspace.key)
      for (const name of ['package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml']) {
        const text = readFileSync(join(srcDir, name), 'utf8')
        await reserveDisk(ev, freeze, `install-overlay-${workspace.key}-${name}`, Buffer.byteLength(text))
        await guardLatchCheck(ev, freeze, `install-${stage}-overlay-${workspace.key}-${name}-pre`)
        const put = await sshRun(ev, `overlay-${workspace.key}-${name}-${Date.now()}`, freeze.host_alias,
          `cat > ${q(`${workspace.dir}/${name}`)} && sha256sum ${q(`${workspace.dir}/${name}`)}`, { input: text })
        if (put.code !== 0) throw new Fail(`overlay write failed: ${workspace.key}/${name}`)
        const remoteSha = /([0-9a-f]{64})/.exec(put.stdout)?.[1]
        if (remoteSha !== sha256Bytes(Buffer.from(text))) throw new Fail(`overlay hash mismatch: ${workspace.key}/${name}`)
        overlayHashes[name] = remoteSha
        await guardLatchCheck(ev, freeze, `install-${stage}-overlay-${workspace.key}-${name}-post`)
      }
    }
    // same-hash reuse probe for the workspace install (read-only)
    const workspaceDeps = requiredWorkspaceDeps(workspace.key)
    const wsProbe = await step(`workspace-reuse-probe-${workspace.key}`, [
      `cd ${q(workspace.dir)} &&`,
      `for f in package.json pnpm-workspace.yaml pnpm-lock.yaml; do [ -f "$f" ] && sha256sum "$f" || echo "MISSING $f"; done;`,
      `[ -f node_modules/.modules.yaml ] && echo MODULES_PRESENT || echo MODULES_MISSING;`,
      `for p in ${workspaceDeps.map(name => q(name)).join(' ')}; do [ -f "node_modules/$p/package.json" ] && echo "DEP_PRESENT $p" || echo "DEP_MISSING $p"; done;`,
    ].join(' '), 120_000)
    const wsProbeHashes = {}
    for (const line of wsProbe.stdout.split('\n')) {
      const m = /^([0-9a-f]{64})  (.+)$/.exec(line.trim())
      if (m) wsProbeHashes[m[2]] = m[1]
    }
    const modulesPresent = wsProbe.stdout.includes('MODULES_PRESENT')
    const depMissing = [...wsProbe.stdout.matchAll(/^DEP_MISSING (\S+)$/gmu)].map(match => match[1])
    const depPresent = [...wsProbe.stdout.matchAll(/^DEP_PRESENT (\S+)$/gmu)].map(match => match[1])
    const priorWs = priorInstallStep(ev, `install-${workspace.key}`, stage)
    // NB2: the expected workspace hashes are the FIRST recorded overlay for this workspace in the
    // batch (the stage that actually installed it), not the files this stage just overwrote.
    let priorWsExpected = {}
    try {
      const priorReuse = readJson(join(ev, 'inputs', 'install', priorWs?.stage ?? 'baseline', readJson(join(ev, 'source', `revision-${priorWs?.stage ?? 'baseline'}.json`)).revision_sha256, `reuse-${workspace.key}.json`))
      priorWsExpected = priorReuse.expected_hashes ?? {}
    } catch { priorWsExpected = {} }
    const wsExpected = priorWsExpected
    const wsReuse = reuseDecision({ priorReceipt: priorWs?.step, probeHashes: wsProbeHashes, expectedHashes: wsExpected, required: ['package.json', 'pnpm-lock.yaml'] })
    if (wsReuse.reuse && (!modulesPresent || depMissing.length > 0 || depPresent.length !== workspaceDeps.length)) wsReuse.reuse = false
    if (!wsReuse.reuse) {
      // pnpm 11's workspace-state can make install skip relinking after fetch purged the
      // modules dir; force a deterministic offline relink from the store every time we reinstall
      const purge = await step(`purge-modules-${workspace.key}`, `rm -rf ${q(workspace.dir)}/node_modules && echo purged`)
      if (purge.code !== 0) throw new Fail(`modules purge failed for ${workspace.key}`)
      const fetch = await step(`fetch-${workspace.key}`, [
        `cd ${q(workspace.dir)} &&`,
        `${envPrefix} /usr/bin/node ${q(pnpmBin)} --dir ${q(workspace.dir)} fetch --ignore-scripts --store-dir=${q(`${batchRoot}/cache/pnpm-store`)} --registry=${REGISTRY} --network-concurrency=1 --fetch-retries=0`,
      ].join(' '), 900_000)
      if (fetch.code !== 0) throw new Fail(`pnpm fetch failed for ${workspace.key}: exit ${fetch.code}\n${fetch.stderr.slice(0, 2000)}`)
      const install = await step(`install-${workspace.key}`, [
        `cd ${q(workspace.dir)} &&`,
        `${envPrefix} /usr/bin/node ${q(pnpmBin)} --dir ${q(workspace.dir)} install --frozen-lockfile --ignore-scripts --offline --strict-peer-dependencies --child-concurrency=1 --store-dir=${q(`${batchRoot}/cache/pnpm-store`)} --registry=${REGISTRY}`,
      ].join(' '), 900_000)
      if (install.code !== 0) throw new Fail(`pnpm install failed for ${workspace.key}: exit ${install.code}\n${install.stderr.slice(0, 2000)}`)
    }
    writeJsonAtomic(join(ev, 'inputs', 'install', stage, frozenRevision(ev, stage), `reuse-${workspace.key}.json`), { workspace: workspace.key, decision: wsReuse, probe_hashes: wsProbeHashes, expected_hashes: overlayHashes, modules_present: modulesPresent, required_deps: workspaceDeps, dep_missing: depMissing, prior_receipt_stage: priorWs?.stage ?? null, prior_receipt_ok: priorWs === undefined ? null : Number(priorWs.step.exit_code) === 0, at: new Date().toISOString() })
  }
  writeJsonAtomic(join(ev, 'inputs', 'install', stage, frozenRevision(ev, stage), 'reuse-runtime.json'), { decision: runtimeReuse, probe_hashes: runtimeProbeHashes, expected_hashes: runtimeExpected, required_sdks: requiredSdks, sdk_missing: sdkMissing, dsh_version: dshVersion ?? null, prior_receipt_stage: priorRuntime?.stage ?? null, at: new Date().toISOString() })
  const probe = await step('runtime-probe', `grep -o '"version": *"[^"]*"' ${q(`${batchRoot}/runtime/node_modules/@deepseek-ai/dsh/package.json`)} | head -1`)
  if (probe.code !== 0 || !probe.stdout.includes(PGK)) throw new Fail(`runtime dsh version probe failed: ${probe.stdout.trim()}`)
  writeJsonAtomic(join(ev, 'commands', `install-${stage}.json`), { stage, source_revision: frozenRevision(ev, stage), tool_scripts: currentToolScripts(), steps: receipts, guard, disk_reservation: diskReservation, download_seed: { parent_bytes: seed.parent_bytes, seed_sha256: seed.sha256 }, env_whitelist: ENV_WHITELIST_NOTE, runtime_overlay: { normalized_fields: normalizedFields, package_json_sha256: sha256Bytes(Buffer.from(runtimePkgText)), package_lock_sha256: sha256Bytes(Buffer.from(runtimeLockText)) }, finished: new Date().toISOString() })
  runEvent(ev, `install stage ${stage} complete`, { steps: receipts.length })
  return { stage, steps: receipts.length }
}

async function applySaOverlay(ev, freeze, stage, remoteDir) {
  const workspaceText = readFileSync(join(repoPath('sa'), 'pnpm-workspace.yaml'), 'utf8')
  const lockText = readFileSync(join(repoPath('sa'), 'pnpm-lock.yaml'), 'utf8')
  const newWorkspace = relocateSaLinks(workspaceText)
  const newLock = relocateSaLinks(lockText)
  if (!newWorkspace || !newLock) throw new Fail('SA overlay produced no relocation; refusing to sync unmodified link paths')
  const receipt = { files: {} }
  for (const [name, text] of [['pnpm-workspace.yaml', newWorkspace], ['pnpm-lock.yaml', newLock]]) {
    await reserveDisk(ev, freeze, `sa-overlay-${stage}-${name}`, Buffer.byteLength(text))
    const put = await sshRun(ev, `sa-overlay-${stage}-${name}-${Date.now()}`, freeze.host_alias,
      `cat > ${q(`${remoteDir}/${name}`)} && sha256sum ${q(`${remoteDir}/${name}`)}`, { input: text })
    if (put.code !== 0) throw new Fail(`SA overlay write failed: ${name}`)
    const remoteSha = /([0-9a-f]{64})/.exec(put.stdout)?.[1]
    const localSha = sha256Bytes(Buffer.from(text))
    if (remoteSha !== localSha) throw new Fail(`SA overlay hash mismatch: ${name}`)
    receipt.files[name] = localSha
  }
  return receipt
}

// ---------------------------------------------------------------- host

async function cmdHost(ev, freeze, args) {
  const { batchRoot } = validatedBatchRoot(freeze)
  const scriptPath = controlHelperPath(freeze)
  if (args.action === 'status') {
    const out = await sshRun(ev, `host-status-${Date.now()}`, freeze.host_alias,
      `bash ${q(scriptPath)} host-status ${q(freeze.remote_layout.project_parent)} ${q(freeze.batch_id)} ${q(args.stage)}`)
    process.stdout.write(out.stdout)
    return { code: out.code }
  }
  if (args.action === 'start') {
    const saDir = remoteWorkDir(freeze, args.stage, 'sa')
    const envPrefix = remoteEnvPrefix(freeze, { proxy: false })
    const disk = await reserveDisk(ev, freeze, `host-${args.stage}`)
    await resourceWatchStart(ev, freeze, `host-${args.stage}`)
    // register the real admin-uid node pid: runuser's watching wrapper would otherwise be recorded;
    // setsid --fork detaches the session so ssh never waits on the host process
    const started = await sshRun(ev, `host-start-${args.stage}-${Date.now()}`, freeze.host_alias, [
      `cd ${q(saDir)} && setsid --fork ${envPrefix} /bin/sh -c 'echo $$ > ${`${batchRoot}/run/host-${args.stage}.pid`}; exec /usr/bin/node tests/fixtures/myfish-isolated-host.mjs --stage ${args.stage}'`,
      `> ${q(`${batchRoot}/logs/host-${args.stage}.stdout`)} 2> ${q(`${batchRoot}/logs/host-${args.stage}.stderr`)} < /dev/null`,
      `sleep 1 && bash ${q(scriptPath)} register-root ${q(freeze.remote_layout.project_parent)} ${q(freeze.batch_id)} ${q(`host-${args.stage}`)} "$(cat ${q(`${batchRoot}/run/host-${args.stage}.pid`)})" && cat ${q(`${batchRoot}/run/host-${args.stage}.pid`)}`,
    ].join(' '), { timeoutRecovery: timeoutRecoveryFor(freeze) })
    if (started.code !== 0) throw new Fail(`host start failed: exit ${started.code}`)
    let ready = false
    for (let i = 0; i < 60; i++) {
      await new Promise(resolvePromise => setTimeout(resolvePromise, 2000))
      const probe = await sshRun(ev, `host-ready-${args.stage}-${Date.now()}`, freeze.host_alias,
        `test -f ${q(`${batchRoot}/run/host-${args.stage}.ready.json`)} && echo READY || echo WAITING`)
      if (probe.stdout.includes('READY')) { ready = true; break }
      if (probe.code !== 0) throw new Fail('host readiness probe failed')
    }
    if (!ready) {
      const pid = (await sshRun(ev, `host-timeout-pid-${Date.now()}`, freeze.host_alias, `cat ${q(`${batchRoot}/run/host-${args.stage}.pid`)}`)).stdout.trim()
      const stopped = await sshRun(ev, `host-stop-timeout-${Date.now()}`, freeze.host_alias,
        `bash ${q(scriptPath)} tree-stop ${q(freeze.remote_layout.project_parent)} ${q(freeze.batch_id)} ${q(pid)}`)
      if (stopped.code !== 0) throw new Fail(`host not ready and tree-stop failed: exit ${stopped.code}; leaving the scene untouched for inspection`)
      throw new Fail('host did not become ready within 120s; registered tree stopped')
    }
    const meta = await sshRun(ev, `host-meta-${args.stage}-${Date.now()}`, freeze.host_alias,
      `cat ${q(`${batchRoot}/run/host-${args.stage}.ready.json`)}`)
    writeJsonAtomic(join(ev, 'commands', `host-start-${args.stage}.json`), { stage: args.stage, ready: meta.stdout.slice(0, 4000) })
    return { ready: true, meta: meta.stdout }
  }
  await reserveDisk(ev, freeze, `host-stop-${args.stage}`)
  const stopped = await sshRun(ev, `host-stop-${args.stage}-${Date.now()}`, freeze.host_alias,
    `bash ${q(scriptPath)} host-stop ${q(freeze.remote_layout.project_parent)} ${q(freeze.batch_id)} ${q(args.stage)}`, { timeoutRecovery: timeoutRecoveryFor(freeze) })
  await resourceWatchStop(ev, freeze, `host-${args.stage}`)
  writeJsonAtomic(join(ev, 'commands', `host-stop-${args.stage}.json`), { stage: args.stage, exit_code: stopped.code, stdout: stopped.stdout.slice(0, 4000) })
  if (stopped.code !== 0) throw new Fail(`host stop failed: exit ${stopped.code}`)
  return { stopped: true }
}

// ---------------------------------------------------------------- verify

const SA_R1_SPEC_FILES = 'tests/r1-router.spec.ts tests/r1-ledger.spec.ts tests/r1-channel.spec.ts tests/r1-durable.spec.ts'
const SA_R2_SPEC_FILES = 'tests/r2-roles.spec.ts tests/r2-profiles.spec.ts tests/r2-control.spec.ts tests/r2-context.spec.ts tests/r2-isolated.spec.ts tests/r1-r2-product-path.spec.ts'

// ---------------------------------------------------------------- 旧失败基线比对（方案 §10.2）

/** A vitest suite file path relative to its repository root, so baseline and candidate workdirs compare equal. */
function repoSuiteName(name) {
  const text = String(name ?? '')
  const index = text.lastIndexOf('/tests/')
  return index === -1 ? text : text.slice(index + 1)
}

/**
 * Failure fingerprint of a vitest JSON report: one entry per failing assertion plus one per failed suite, so a
 * collection/file-level error can never be read as "no failing test". The key omits the status on purpose: a test that
 * changes failure mode still matches its baseline entry, while the status is recorded alongside for the reviewer.
 */
export function vitestFailureFingerprint(raw) {
  const failures = []
  const entries = []
  for (const suite of raw?.testResults ?? []) {
    const file = repoSuiteName(suite?.name)
    const assertions = Array.isArray(suite?.assertionResults) ? suite.assertionResults : []
    for (const assertion of assertions) {
      if (assertion?.status === 'passed') continue
      const id = `${file} :: ${String(assertion?.fullName ?? assertion?.title ?? '')}`
      failures.push(id)
      entries.push({ id, status: String(assertion?.status ?? 'unknown') })
    }
    if (suite?.status === 'failed' && !assertions.some(assertion => assertion?.status !== 'passed')) {
      const id = `${file} :: <file>`
      failures.push(id)
      entries.push({ id, status: 'file' })
    }
  }
  return {
    failures: failures.sort(),
    entries: entries.sort((a, b) => a.id.localeCompare(b.id)),
    stats: { total: raw?.numTotalTests ?? 0, passed: raw?.numPassedTests ?? 0, failed: raw?.numFailedTests ?? 0, failed_suites: raw?.numFailedTestSuites ?? 0 },
  }
}

/** Failure fingerprint of the QQ `control-unit.mjs` transcript: `FAIL <name>` lines plus the `N passed, M failed` tally. */
export function qqControlFingerprint(stdout) {
  const text = String(stdout ?? '')
  const failures = []
  // Only column-0 `FAIL <name>` lines count: indented occurrences inside dumped expectations are not test results.
  for (const line of text.split(/\r?\n/)) {
    const match = /^FAIL (.+)$/.exec(line.replace(/\r$/, ''))
    if (match) failures.push(match[1].trimEnd())
  }
  const tally = /(\d+) passed, (\d+) failed/.exec(text)
  return { failures: failures.sort(), entries: failures.map(id => ({ id, status: 'failed' })), stats: tally ? { passed: Number(tally[1]), failed: Number(tally[2]) } : null }
}

/** Candidate-versus-baseline comparison; only `newFailures` blocks, exactly as §10.2 requires. */
export function compareFingerprint(baseline, candidate) {
  const expected = new Set(baseline?.failures ?? [])
  const actual = candidate?.failures ?? []
  const seen = new Set(actual)
  return { newFailures: actual.filter(id => !expected.has(id)), stillFailing: actual.filter(id => expected.has(id)), resolved: [...expected].filter(id => !seen.has(id)) }
}

/**
 * Loads the recorded baseline fingerprint for `kind` from `output/exceptions.json` and verifies the evidence file hash,
 * so a candidate run can only inherit failures the frozen baseline actually showed.
 */
export function loadBaselineFingerprint(ev, kind) {
  const path = join(ev, 'output', 'exceptions.json')
  if (!existsSync(path)) throw new Fail(`exceptions.json missing; a candidate run cannot be compared with the baseline (${kind})`)
  const list = readJson(path)
  const entry = (Array.isArray(list) ? list : []).find(item => item?.kind === kind)
  if (entry === undefined) throw new Fail(`no baseline exception of kind ${kind} in exceptions.json`)
  const evidence = entry.baseline_evidence
  if (typeof evidence?.ref !== 'string' || typeof evidence?.sha256 !== 'string') throw new Fail(`baseline exception ${entry.id} lacks ref/sha256`)
  const refPath = join(ev, evidence.ref)
  if (!existsSync(refPath)) throw new Fail(`baseline evidence missing: ${evidence.ref}`)
  const actual = sha256File(refPath)
  if (actual !== evidence.sha256) throw new Fail(`baseline evidence hash mismatch: ${evidence.ref}`)
  const text = readFileSync(refPath, 'utf8')
  let fingerprint
  if (kind === 'sa-vitest-full') fingerprint = vitestFailureFingerprint(JSON.parse(text))
  else if (kind === 'qq-control') fingerprint = qqControlFingerprint(text)
  else throw new Fail(`unknown baseline exception kind: ${kind}`)
  return { id: entry.id, kind, ref: evidence.ref, sha256: actual, fingerprint }
}


function vitestArgs(files) {
  const base = ['exec', 'vitest', 'run', '--maxWorkers=1', '--no-file-parallelism']
  if (files) base.push(...files.split(' '))
  return base
}

// ---------------------------------------------------------------- host chain done contract
// 绑定校验唯一入口（fixture done.json 的全部消费者都走这里；r2-isolated.spec.ts 的 validateHostRun
// 是同契约的第二消费者——两份必需字段清单必须保持一致，改动时同步）。

/** Structural gaps in the r2 role-chain evidence: ok:true alone is never success. */
export function hostChainRoleEvidenceGaps(done) {
  const missing = []
  if (!Array.isArray(done.role_setup_order) || done.role_setup_order.length === 0) missing.push('role_setup_order[]')
  for (const handle of ['brain_handle', 'role_handle']) {
    const value = done[handle]
    if (value === null || typeof value !== 'object'
      || typeof value.role !== 'string' || typeof value.snapshot_revision !== 'string' || typeof value.profile_hash !== 'string') missing.push(`${handle}{role,snapshot_revision,profile_hash}`)
  }
  if (done.model_request === null || typeof done.model_request !== 'object' || typeof done.model_request.provider !== 'string') missing.push('model_request{provider}')
  const profileTools = done.profile_tools
  if (profileTools === null || typeof profileTools !== 'object'
    || !['dialogue', 'brain', 'worker', 'unknown'].every(key => Array.isArray(profileTools[key]))) missing.push('profile_tools{dialogue,brain,worker,unknown}[]')
  return missing
}

/**
 * Accept a fixture done.json or throw Fail. 只接受本次运行、本阶段、当前候选、最终发布（final 标记）、
 * 网络零阻断的结果；stage r2 还必须带完整角色链证据与 role_chain_complete。任何一项不符即失败
 * （不是继续等），绑定错误/明确失败/最终格式错误不得被重试吞掉。
 */
export function acceptHostChainDone(text, { stage, nonce, revision }) {
  let parsed
  try { parsed = JSON.parse(text) } catch {
    throw new Fail(`host chain done.json is not JSON: ${String(text).slice(0, 200)}`)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Fail(`host chain done.json is not an object: ${String(text).slice(0, 200)}`)
  }
  if (parsed.stage !== stage) throw new Fail(`host chain done.json stage mismatch: ${String(parsed.stage)} != ${stage}`)
  if (typeof parsed.nonce !== 'string' || parsed.nonce === '') {
    throw new Fail(`host chain done.json carries no run nonce (the fixture could not read its run binding): ${String(parsed.error ?? '').slice(0, 300)}`)
  }
  if (parsed.nonce !== nonce) throw new Fail('host chain done.json carries a foreign run nonce (stale or unrelated run)')
  if (parsed.revision !== revision) throw new Fail(`host chain done.json revision mismatch: ${String(parsed.revision)} != ${revision}`)
  if (parsed.ok !== true) throw new Fail(`host chain reported failure: ${String(parsed.error ?? '').slice(0, 600)}`)
  if (parsed.final !== true) throw new Fail('host chain done.json is not the final publication (final:true missing; a main-chain-only result must never be taken as success)')
  if (parsed.net_audit === undefined || parsed.net_audit.blocked !== 0) {
    throw new Fail(`host chain network audit is missing or non-zero: ${JSON.stringify(parsed.net_audit)}`)
  }
  if (stage === 'r2') {
    if (parsed.role_chain_complete !== true) {
      throw new Fail(`host chain r2 done.json does not carry role_chain_complete (main chain may have finished but the role chain had not): ${JSON.stringify(parsed.role_chain_complete)}`)
    }
    const missing = hostChainRoleEvidenceGaps(parsed)
    if (missing.length > 0) throw new Fail(`host chain r2 done.json is missing required role-chain evidence (role chain not finished or partial): missing ${missing.join(', ')}`)
  }
  return parsed
}

/**
 * Classify WHY register-root failed, from a read-only /proc identity probe of the recorded pid.
 * 只有 `host-ended` 允许免停止：原宿主身份已确认结束（pid 消失，或 ready.json 记录的 starttime
 * 不再匹配——pid 已被复用，原宿主同样已结束）。宿主仍按期望身份活着 → `host-alive-expected`
 * （须报错并安全收尾，不得凭合法 done 豁免）；身份无法核实 → `identity-unverifiable`（报错、
 * 不杀、不免停止）。expectedCwd 是宿主启动时的 cwd（verify 树的 sa 目录）。
 */
export function classifyHostRegisterFailure({ probeLine, expectedCwd }) {
  const fields = Object.fromEntries(String(probeLine ?? '').trim().split(/\s+/).filter(part => part.includes('=')).map(part => [part.slice(0, part.indexOf('=')), part.slice(part.indexOf('=') + 1)]))
  if (fields.PROBE === 'GONE') return { kind: 'host-ended', detail: `recorded host pid ${fields.pid ?? '?'} is absent from /proc (original identity ended)` }
  if (fields.PROBE === 'NO_PIDFILE') return { kind: 'no-pidfile', detail: 'host pid file was empty or missing; the start never recorded a host pid and identity cannot be verified' }
  if (fields.PROBE !== 'ALIVE') return { kind: 'identity-unverifiable', detail: `identity probe produced no recognizable verdict: ${String(probeLine).slice(0, 200)}` }
  // ready.json 绑定（宿主启动早期写下 pid_starttime）：命中 → 我们的原宿主；不命中 → pid 已被复用。
  if (fields.ready_starttime !== undefined && fields.ready_starttime !== '') {
    if (fields.ready_starttime === fields.starttime) return { kind: 'host-alive-expected', pid: fields.pid, detail: `host pid ${fields.pid} is alive and matches the ready.json starttime binding (register failed for a non-absence reason)` }
    return { kind: 'host-ended', detail: `pid ${fields.pid} now has starttime ${fields.starttime} but ready.json recorded ${fields.ready_starttime} (PID reused); the original host identity has ended` }
  }
  // 无 ready 绑定（宿主尚未走到 ready 或未写出）：uid+cwd 与期望一致才认定是我们的宿主。
  if (fields.uid !== undefined && fields.uid === fields.admin_uid && fields.cwd === expectedCwd) {
    return { kind: 'host-alive-expected', pid: fields.pid, detail: `host pid ${fields.pid} is alive with the expected uid/cwd before ready.json existed (register/start race)` }
  }
  return { kind: 'identity-unverifiable', detail: `live pid ${fields.pid ?? '?'} does not match the expected host identity (uid=${fields.uid ?? '?'} admin=${fields.admin_uid ?? '?'} cwd=${fields.cwd ?? '?'} expected cwd=${expectedCwd}); it is not safely stoppable and its ended-ness cannot be confirmed` }
}

/**
 * Post-done cleanup decision for a REGISTERED host tree. `host-status` re-verifies the registration
 * identity (pid+starttime+uid+cwd): HOST_STOPPED therefore means the ORIGINAL host identity ended
 * (process gone or identity drifted). 免停止还要求登记树无存活节点（按 .reg 记录的 starttime 复核）。
 */
export function hostChainStopDecision({ hostStatusLine, treeVerified = false, treeLiveCount = 0 }) {
  const line = String(hostStatusLine ?? '').trim()
  if (line.startsWith('HOST_RUNNING')) return { action: 'stop', reason: `registered host still alive after done (${line}); targeted tree-stop required` }
  if (!line.startsWith('HOST_STOPPED')) return { action: 'fail', reason: `host-status output was not recognized: ${line.slice(0, 120)}` }
  if (treeVerified !== true) return { action: 'fail', reason: 'the registration tree could not be verified (tree verify failed); refusing to waive the stop' }
  if (treeLiveCount === 0) return { action: 'skip-stop', reason: 'original host identity ended and no live registered nodes remain in this tree' }
  return { action: 'fail', reason: `${treeLiveCount} registered node(s) still alive under the ended host root; cleanup incomplete — the identity-bound stop refuses an unregistered/dead root and no wider kill was attempted` }
}

async function cmdVerifyImpl(ev, freeze, args) {
  const stage = args.stage
  const guard = await resourceGuard(ev, freeze, `verify-${stage}`)
  const { batchRoot } = validatedBatchRoot(freeze)
  const envPrefix = remoteEnvPrefix(freeze, { proxy: false })
  const pnpmBin = `${batchRoot}/runtime/tooling/pnpm/${PNPM_VERSION}/bin/pnpm.cjs`
  const frozenStageRevision = ensureRun(ev, freeze.batch_id).revisions?.[stage]
  if (typeof frozenStageRevision !== 'string' || frozenStageRevision === '') throw new Fail(`run.json has no frozen ${stage} revision; run sync first`)
  const revision = frozenStageRevision
  const steps = []
  const run = async (id, cmd, timeoutMs = CMD_TIMEOUT_MS) => {
    await reserveDisk(ev, freeze, `verify-${stage}-${id}`, 1024 * 1024)
    await guardLatchCheck(ev, freeze, `verify-${stage}-${id}-pre`)
    const result = await sshRun(ev, `verify-${stage}-${id}-${Date.now()}`, freeze.host_alias, cmd, { timeoutMs, timeoutRecovery: timeoutRecoveryFor(freeze) })
    steps.push({ id, ...result.receipt })
    await guardLatchCheck(ev, freeze, `verify-${stage}-${id}-post`)
    return result
  }
  if (stage !== 'baseline') {
    const preStop = await run('host-stop-pre', `bash ${q(controlHelperPath(freeze))} host-stop ${q(freeze.remote_layout.project_parent)} ${q(freeze.batch_id)} ${q(stage)}`)
    if (preStop.code !== 0) throw new Fail(`host-stop before unit work failed: exit ${preStop.code}`)
  }
  // 基线也运行冻结初始树内实际存在的全部 QQ 用例（channel-receipt/router-auth 是初始树的未跟踪文件，
  // 属于基线内容；未来新增用例由 gate 以 NOT_PRESENT_AT_BASELINE 处理，不从这里拿候选拿测试替换基线）。
  const qqTests = ['normalized-inbound-unit.mjs', 'router-only-unit.mjs', 'channel-receipt-unit.mjs', 'router-auth-unit.mjs']
  // core 先于 SA 隔离宿主链完成 typecheck/build（隔离宿主 import 核心构建产物）；所有阶段一致。
  const orderedKeys = ['core', 'sa', 'qq']
  const repos = orderedKeys.map(key => ({ key, dir: remoteWorkDir(freeze, stage, key) }))
  for (const repo of repos) {
    if (repo.key === 'qq') {
      for (const test of qqTests) {
        const result = await run(`qq-${test}`, `cd ${q(repo.dir)} && ${envPrefix} /usr/bin/node test/${test}`)
        if (result.code !== 0) throw new Fail(`QQ ${test} failed (exit ${result.code}); see receipt stderr`)
      }
      const control = await run('qq-control-baseline', `cd ${q(repo.dir)} && ${envPrefix} /usr/bin/node test/control-unit.mjs`)
      if (control.code !== 0) {
        if (stage === 'baseline') {
          // The baseline run defines the fingerprint exceptions.json later cites.
          const seen = qqControlFingerprint(control.stdout)
          control.receipt.control_fingerprint = { failures: seen.entries, stats: seen.stats }
          writeJsonAtomic(join(ev, 'commands', `${control.receipt.id}.json`), control.receipt)
          runEvent(ev, 'QQ control baseline recorded failures (pre-existing candidates)', { exit: control.code })
        } else {
          // 方案 §10.2: a candidate may reproduce only the exact baseline failures; the raw exit code stays recorded and the
          // gate re-checks this receipt against the declared exception (no silent green).
          const baseline = loadBaselineFingerprint(ev, 'qq-control')
          const candidate = qqControlFingerprint(control.stdout)
          const comparison = compareFingerprint(baseline.fingerprint, candidate)
          control.receipt.baseline_exception = {
            id: baseline.id, kind: baseline.kind, baseline_ref: baseline.ref, baseline_sha256: baseline.sha256,
            baseline_stats: baseline.fingerprint.stats, candidate_stats: candidate.stats, candidate_entries: candidate.entries,
            new_failures: comparison.newFailures, still_failing: comparison.stillFailing, resolved: comparison.resolved,
          }
          writeJsonAtomic(join(ev, 'commands', `${control.receipt.id}.json`), control.receipt)
          if (comparison.newFailures.length > 0) throw new Fail(`QQ control-unit shows failures absent from the recorded baseline: ${comparison.newFailures.slice(0, 5).join(' | ')}`)
          runEvent(ev, 'QQ control-unit failures match the recorded baseline fingerprint', { exit: control.code, still_failing: comparison.stillFailing.length, resolved: comparison.resolved.length })
        }
      }
      continue
    }
    const tsc = await run('typecheck', `cd ${q(repo.dir)} && ${envPrefix} /usr/bin/node ${q(pnpmBin)} --dir ${q(repo.dir)} exec tsc --noEmit`)
    if (tsc.code !== 0) throw new Fail(`${repo.key} typecheck failed: exit ${tsc.code}`)
    const build = await run('build', `cd ${q(repo.dir)} && ${envPrefix} /usr/bin/node ${q(pnpmBin)} --dir ${q(repo.dir)} exec tsdown`)
    if (build.code !== 0) throw new Fail(`${repo.key} build failed: exit ${build.code}`)
    const full = await run('vitest-full', [
      `cd ${q(repo.dir)} && ${envPrefix} /usr/bin/node ${q(pnpmBin)} --dir ${q(repo.dir)} ${vitestArgs(null).join(' ')}`,
      `--reporter=json --reporter=default --outputFile=${q(`${batchRoot}/logs/${stage}-${repo.key}-vitest-full.json`)}`,
    ].join(' '), 900_000)
    if (full.code !== 0) {
      if (stage === 'baseline') {
        runEvent(ev, 'baseline vitest-full recorded failures (pre-existing fingerprints)', { exit: full.code, repo: repo.key })
      } else {
        // 方案 §10.2: the full regression must still run; a candidate may reproduce only the baseline-recorded failures.
        // File-level/collection errors are part of the fingerprint, and every new failure blocks.
        const baseline = loadBaselineFingerprint(ev, 'sa-vitest-full')
        const remoteJson = `${batchRoot}/logs/${stage}-${repo.key}-vitest-full.json`
        const fetched = await sshRun(ev, `verify-${stage}-vitest-full-readback-${Date.now()}`, freeze.host_alias, `cat ${q(remoteJson)}`, { timeoutMs: 120_000 })
        if (fetched.code !== 0) throw new Fail(`candidate vitest JSON could not be read back: ${remoteJson}`)
        let raw
        try { raw = JSON.parse(fetched.stdout) } catch { throw new Fail(`candidate vitest JSON unparsable: ${remoteJson}`) }
        const candidate = vitestFailureFingerprint(raw)
        const comparison = compareFingerprint(baseline.fingerprint, candidate)
        full.receipt.baseline_exception = {
          id: baseline.id, kind: baseline.kind, baseline_ref: baseline.ref, baseline_sha256: baseline.sha256,
          baseline_stats: baseline.fingerprint.stats, candidate_stats: candidate.stats, candidate_entries: candidate.entries,
          candidate_ref: remoteJson, new_failures: comparison.newFailures, still_failing: comparison.stillFailing, resolved: comparison.resolved,
        }
        writeJsonAtomic(join(ev, 'commands', `${full.receipt.id}.json`), full.receipt)
        if (comparison.newFailures.length > 0) throw new Fail(`${repo.key} full vitest shows failures absent from the recorded baseline: ${comparison.newFailures.slice(0, 5).join(' | ')}`)
        // 收集/文件级失败不带断言名：额外核失败的套件数不得高于基线（vitest 会把未处理错误计入 failed suites）。
        if (Number(candidate.stats.failed_suites ?? 0) > Number(baseline.fingerprint.stats?.failed_suites ?? 0)) {
          throw new Fail(`${repo.key} full vitest reports more failed suites than the baseline (${candidate.stats.failed_suites} > ${baseline.fingerprint.stats?.failed_suites}): a suite/collection error has no assertion-level fingerprint`)
        }
        runEvent(ev, `${repo.key} full vitest failures match the recorded baseline fingerprint`, { exit: full.code, still_failing: comparison.stillFailing.length, resolved: comparison.resolved.length })
      }
    }
    // 定向回归只在 SA 仓跑：循环里还有 core/qq，它们没有这些 spec 文件，误跑会把无关失败记成候选失败。
    if (stage === 'r1' && repo.key === 'sa') {
      await run('vitest-r1', `cd ${q(repo.dir)} && ${envPrefix} /usr/bin/node ${q(pnpmBin)} --dir ${q(repo.dir)} ${vitestArgs(SA_R1_SPEC_FILES).join(' ')} --reporter=json --reporter=default --outputFile=${q(`${batchRoot}/logs/${stage}-${repo.key}-vitest-r1.json`)}`)
    }
    if (stage === 'r2' && repo.key === 'sa') {
      // r2 也要把 R1 定向回归落成 JSON 结果：门禁在 r2 阶段同样从原始结果重导断言通过情况。
      await run('vitest-r1', `cd ${q(repo.dir)} && ${envPrefix} /usr/bin/node ${q(pnpmBin)} --dir ${q(repo.dir)} ${vitestArgs(SA_R1_SPEC_FILES).join(' ')} --reporter=json --reporter=default --outputFile=${q(`${batchRoot}/logs/${stage}-${repo.key}-vitest-r1.json`)}`)
      // §6.2's merged nine-file R2 command is realized as the r1 regression (vitest-r1 above) plus this
      // vitest-r2 command: same nine files, same flags, two receipts; the gate unions their assertions.
      await run('vitest-r2', `cd ${q(repo.dir)} && ${envPrefix} /usr/bin/node ${q(pnpmBin)} --dir ${q(repo.dir)} ${vitestArgs(SA_R2_SPEC_FILES).join(' ')} --reporter=json --reporter=default --outputFile=${q(`${batchRoot}/logs/${stage}-${repo.key}-vitest-r2.json`)}`)
    }
  }
  // UT01 guidance-tool guard self-test (§11.2 allows it locally, it never touches SSH or the product build):
  // the receipt is produced here by the machine, not hand-written, and a failing self-test fails the stage.
  const guardSpecId = `guard-local-${Date.now()}`
  {
    const selfTestTmp = join(ev, 'selftest')
    mkdirSync(selfTestTmp, { recursive: true, mode: 0o700 })
    const spec = spawnSync(process.execPath, ['--test', join(dirname(fileURLToPath(import.meta.url)), 'myfish-r1-r2.spec.mjs')], { encoding: 'utf8', timeout: 300_000, env: { ...process.env, TMPDIR: selfTestTmp } })
    const tapText = `${spec.stdout ?? ''}`
    const passMatch = /# pass (\d+)/.exec(tapText)
    const failMatch = /# fail (\d+)/.exec(tapText)
    const tap = { tests: (Number(passMatch?.[1] ?? 0) + Number(failMatch?.[1] ?? 0)), pass: Number(passMatch?.[1] ?? 0), fail: Number(failMatch?.[1] ?? 0) }
    const receipt = { id: guardSpecId, stage, kind: 'guidance-tool-guard-selftest', tool_scripts: currentToolScripts(), argv: ['node', '--test', 'scripts/myfish-r1-r2.spec.mjs'], exit_code: spec.status ?? 1, timed_out: spec.status === null, tap,
      stdout_path: `commands/${guardSpecId}.stdout`, stderr_path: `commands/${guardSpecId}.stderr`,
      output_hashes: { stdout: sha256Bytes(Buffer.from(tapText, 'utf8')), stderr: sha256Bytes(Buffer.from(`${spec.stderr ?? ''}`, 'utf8')) },
      finished: new Date().toISOString() }
    writeJsonAtomic(join(ev, 'commands', `${guardSpecId}.json`), receipt)
    assertLocalWriteFree(join(ev, 'commands', `${guardSpecId}.stdout`))
    writeBytesAtomic(join(ev, 'commands', `${guardSpecId}.stdout`), Buffer.from(tapText, 'utf8'))
    assertLocalWriteFree(join(ev, 'commands', `${guardSpecId}.stderr`))
    writeBytesAtomic(join(ev, 'commands', `${guardSpecId}.stderr`), Buffer.from(`${spec.stderr ?? ''}`, 'utf8'))
    if ((spec.status ?? 1) !== 0 || tap.fail !== 0 || tap.pass === 0) throw new Fail(`guidance-tool guard self-test failed (${tap.pass} pass / ${tap.fail} fail, exit ${spec.status})`)
    steps.push({ id: guardSpecId, exit_code: receipt.exit_code, timed_out: receipt.timed_out, tap })
  }
  if (stage !== 'baseline') {
    // 真实隔离宿主链路：start → 登记身份 → 等待最终 done.json（fixture 场景自证）→ 按登记身份收尾；receipt 各自独立
    const saDir = remoteWorkDir(freeze, stage, 'sa')
    const envPrefixHost = remoteEnvPrefix(freeze, { proxy: false })
    const pidfile = `${batchRoot}/run/host-${stage}.pid`
    const readyFile = `${batchRoot}/run/host-${stage}.ready.json`
    const doneFile = `${batchRoot}/run/host-${stage}-done.json`
    const helper = controlHelperPath(freeze)
    const hostStopCmd = `bash ${q(helper)} host-stop ${q(freeze.remote_layout.project_parent)} ${q(freeze.batch_id)} ${q(stage)}`
    const hostStatusCmd = `bash ${q(helper)} host-status ${q(freeze.remote_layout.project_parent)} ${q(freeze.batch_id)} ${q(stage)}`
    const registerCmd = `bash ${q(helper)} register-root ${q(freeze.remote_layout.project_parent)} ${q(freeze.batch_id)} ${q(`host-${stage}`)} "$(cat ${q(pidfile)})"`
    // 只读身份探针：读 /proc 中原 pid 的 starttime/uid/cwd、ready.json 的 starttime 绑定与 admin 期望 uid。
    // 不杀任何进程；输出一行 PROBE=*，由 classifyHostRegisterFailure 解释（与 helper 的 proc_stat_tail/
    // proc_starttime 同一口径：") " 之后的第 20 个字段是 starttime）。
    const identityProbeCmd = [
      `pid=$(cat ${q(pidfile)} 2>/dev/null | tr -d '[:space:]')`,
      `if [ -z "$pid" ]; then echo 'PROBE=NO_PIDFILE'; exit 0; fi`,
      `if [ ! -d "/proc/$pid" ]; then echo "PROBE=GONE pid=$pid"; exit 0; fi`,
      `st=$(awk '{ i=index($0,") "); print substr($0, i+2) }' "/proc/$pid/stat" 2>/dev/null | awk '{print $20}')`,
      `uid=$(stat -c '%u' "/proc/$pid" 2>/dev/null || true)`,
      `cwd=$(readlink "/proc/$pid/cwd" 2>/dev/null || true)`,
      `rst=$(grep -o '"pid_starttime": [0-9]*' ${q(readyFile)} 2>/dev/null | grep -o '[0-9][0-9]*' | head -n 1)`,
      `auid=$(id -u admin 2>/dev/null || id -u)`,
      `echo "PROBE=ALIVE pid=$pid starttime=$st uid=$uid cwd=$cwd ready_starttime=$rst admin_uid=$auid"`,
    ].join('; ')
    // 登记树复核（只读）：遍历 .reg 登记记录里 REG_ROOT=宿主根的节点，按记录 starttime 复核是否仍存活。
    // start 缺失或 /proc 不可读时按存活计（fail-closed：宁可报错，不可漏计存活节点）。
    const treeVerifyCmd = [
      `rootpid=$(cat ${q(pidfile)} 2>/dev/null | tr -d '[:space:]')`,
      `pdir=${q(`${batchRoot}/run/processes`)}`,
      `live=0`,
      `if [ -d "$pdir" ]; then for reg in "$pdir"/*.reg; do [ -f "$reg" ] || continue; IFS='|' read -r rp child parent start rguid rgcwd chain < "$reg" || continue; [ "$rp" = "$rootpid" ] || continue; if [ -d "/proc/$child" ]; then cst=$(awk '{ i=index($0,") "); print substr($0, i+2) }' "/proc/$child/stat" 2>/dev/null | awk '{print $20}'); if [ -z "$start" ] || [ "$cst" = "$start" ]; then live=$((live+1)); echo "TREE_LIVE child=$child"; fi; fi; done; fi`,
      `echo "TREE_LIVE_COUNT=$live"`,
    ].join('; ')
    // 运行绑定（复核 P1）：先写本次 nonce/candidate revision 的期望文件，再删掉任何遗留的 done/ready，
    // 这样“上一候选遗留的 done.json”绝不可能被当成本次宿主的证据。
    const hostNonce = randomBytes(8).toString('hex')
    const expectedJson = JSON.stringify({ stage, nonce: hostNonce, revision })
    const hostStart = await run(`host-chain-start`, [
      // 以 admin 身份落盘（宿以 admin 运行，root 0600 会让 fixture 读不到 → 绑定失效）
      `cd ${batchRoot} && rm -f run/host-${stage}-expected.json`,
      `&& printf '%s' '${expectedJson}' | runuser -u admin -- /usr/bin/tee run/host-${stage}-expected.json > /dev/null && chmod 600 run/host-${stage}-expected.json`,
      `&& rm -f run/host-${stage}-done.json run/host-${stage}.ready.json run/host-${stage}-trace.json`,
      // 每次宿主链都从干净合成库开始：上一轮中断留下的 in-flight eval/subscription 会让新链等不到候选。
      `&& rm -f state/orchestrator.sqlite state/orchestrator.sqlite-wal state/orchestrator.sqlite-shm`,
      // stage r2 imports the TS fake-provider fixture, so that stage's frozen argv carries --experimental-strip-types
      // (documented deviation from the plan's r1 argv; identical node/runtime, no new dependency).
      `&& cd ${q(saDir)} && setsid --fork ${envPrefixHost} /bin/sh -c 'echo $$ > ${pidfile}; exec /usr/bin/node ${stage === 'r2' ? '--experimental-strip-types ' : ''}tests/fixtures/myfish-isolated-host.mjs --stage ${stage}'`,
      `> ${q(`${batchRoot}/logs/host-${stage}.stdout`)} 2> ${q(`${batchRoot}/logs/host-${stage}.stderr`)} < /dev/null`,
    ].join(' '))
    if (hostStart.code !== 0) throw new Fail(`host chain start failed: exit ${hostStart.code}`)
    // 绑定校验唯一入口：容忍路径与等待循环走完全相同的 acceptHostChainDone 校验
    // （stage/nonce/revision/ok/final/net_audit/r2 角色证据）。
    const acceptDone = text => acceptHostChainDone(text, { stage, nonce: hostNonce, revision })
    const probeDone = async id => {
      const probe = await run(id, `cat ${q(doneFile)} 2>/dev/null || echo WAITING`)
      if (probe.code !== 0) throw new Fail(`${id} failed: exit ${probe.code}`)
      const text = probe.stdout.trim()
      return text === '' || text.endsWith('WAITING') ? null : text
    }
    let hostTreeRegistered = false
    let hostCleanup = null
    let registerDiagnosis = null
    let parsed = null
    let done = null
    try {
      // ① 登记：register-root 记录宿主身份（pid+starttime+uid+cwd）。登记失败不再被合法 done 豁免：
      //    先用只读身份探针判定原宿主是否确实结束，再决定容忍 / 安全收尾 / 报错。
      const hostPidRegister = await run('host-chain-register', registerCmd)
      if (hostPidRegister.code === 0) {
        hostTreeRegistered = true
      } else {
        const probe = await run('host-chain-register-identity-probe', identityProbeCmd)
        if (probe.code !== 0) throw new Fail(`host chain process registration failed: exit ${hostPidRegister.code}; identity probe failed: exit ${probe.code}`)
        const verdict = classifyHostRegisterFailure({ probeLine: probe.stdout.trim(), expectedCwd: saDir })
        registerDiagnosis = { initial_exit: hostPidRegister.code, kind: verdict.kind, detail: verdict.detail }
        if (verdict.kind === 'host-ended') {
          // 唯一免停止豁免：原宿主身份已确认结束。register 从未成功 → 本批登记树为空（后代发现只对
          // 已注册 root 进行），无可停止也无需停止；done 仍必须通过 ② 的同一绑定校验。
          hostCleanup = { mode: 'unregistered-ended', detail: verdict.detail }
        } else if (verdict.kind === 'host-alive-expected') {
          // 宿主仍按期望身份活着：先尝试一次登记重试建立可停止的登记树（登记成功后走正常收尾）；
          // 重试仍失败则尽力定向停止并如实报错——不凭合法 done 豁免，也不扩大杀进程范围。
          const retry = await run('host-chain-register-retry', registerCmd)
          if (retry.code === 0) {
            hostTreeRegistered = true
            registerDiagnosis.retried = true
          } else {
            const stopAttempt = await run('host-chain-safe-stop-attempt', hostStopCmd)
            const retryProbe = await run('host-chain-register-retry-probe', identityProbeCmd)
            const verdict2 = retryProbe.code === 0
              ? classifyHostRegisterFailure({ probeLine: retryProbe.stdout.trim(), expectedCwd: saDir })
              : { kind: 'identity-unverifiable', detail: `retry identity probe failed: exit ${retryProbe.code}` }
            if (verdict2.kind === 'host-ended') {
              hostCleanup = { mode: 'unregistered-ended', detail: `${verdict.detail}; the host ended before the registration retry completed` }
              registerDiagnosis.kind = 'host-ended'
              registerDiagnosis.detail = verdict2.detail
            } else {
              throw new Fail([
                `host chain process registration failed: exit ${hostPidRegister.code} (${String(hostPidRegister.stderr ?? '').split('\n')[0].slice(0, 200)})`,
                `register retry also failed: exit ${retry.code}`,
                `identity: ${verdict.detail}`,
                `safe cleanup: host-stop attempt exit ${stopAttempt.code}; cleanup INCOMPLETE — the live unregistered host was not verifiably stopped; no wider kill attempted`,
              ].join('; '))
            }
          }
        } else {
          // no-pidfile / identity-unverifiable：报错；身份无法核实就不停任何进程，也不免停止
          throw new Fail(`host chain process registration failed: exit ${hostPidRegister.code}; ${verdict.detail}; cleanup not attempted (identity unverifiable, no wider kill)`)
        }
      }
      // ② 等待最终 done.json：fixture 只发布一次最终结果（主链 + 可能的 R2 角色链全部完成后）。
      //    不存在 → 继续等（有界轮询）；存在但绑定/ok/final/角色证据不符 → 立即报错，不重试吞掉。
      for (let i = 0; i < 45 && done === null; i++) {
        await new Promise(resolvePromise => setTimeout(resolvePromise, 2000))
        const text = await probeDone(`host-chain-probe-${i}`)
        if (text === null) continue
        parsed = acceptDone(text)
        done = text
      }
      // ③ 按登记身份收尾：done 成功不等于进程已退出。原宿主仍活着时，先经 host-status（登记身份
      //    复核：pid+starttime+uid+cwd）有界等待其自行退出；仍活着则 host-stop 定向停止（tree_stop
      //    只 TERM/KILL 身份核验过的登记节点并核验全树终结）。免停止必须同时确认：原宿主身份已结束
      //    且登记树无存活节点。
      if (hostTreeRegistered) {
        let statusLine = null
        for (let i = 0; i < 10; i++) {
          const status = await run(`host-chain-status-${i}`, hostStatusCmd)
          if (status.code !== 0) throw new Fail(`host chain status failed: exit ${status.code}`)
          statusLine = status.stdout.trim()
          if (statusLine.startsWith('HOST_STOPPED')) break
          // 有界退避：每一轮都用登记身份重新判定，不用固定 sleep 代替退出判断
          await new Promise(resolvePromise => setTimeout(resolvePromise, 1000))
        }
        if (statusLine.startsWith('HOST_RUNNING')) {
          const hostStop = await run('host-chain-stop', hostStopCmd)
          if (hostStop.code !== 0) throw new Fail(`host chain stop failed: exit ${hostStop.code}`)
          hostCleanup = { mode: 'tree-stopped', detail: `registered host was still alive after done (${statusLine}); host-stop verified the whole registered tree down` }
        } else if (statusLine.startsWith('HOST_STOPPED')) {
          const tree = await run('host-chain-tree-verify', treeVerifyCmd)
          if (tree.code !== 0) throw new Fail(`host chain tree verify failed: exit ${tree.code}`)
          const treeLiveCount = Number(/TREE_LIVE_COUNT=(\d+)/.exec(tree.stdout)?.[1] ?? -1)
          if (!Number.isSafeInteger(treeLiveCount) || treeLiveCount < 0) throw new Fail(`host chain tree verify output was not recognized: ${tree.stdout.slice(0, 120)}`)
          const decision = hostChainStopDecision({ hostStatusLine: statusLine, treeVerified: true, treeLiveCount })
          if (decision.action === 'skip-stop') hostCleanup = { mode: 'self-exited-verified', detail: decision.reason, tree_live: treeLiveCount }
          else throw new Fail(`host chain cleanup refused after done: ${decision.reason}`)
        } else {
          throw new Fail(`host chain status output was not recognized: ${statusLine.slice(0, 120)}`)
        }
      }
      if (done === null) {
        const errTail = (await sshRun(ev, `host-chain-err-${Date.now()}`, freeze.host_alias, `tail -c 1500 ${q(`${batchRoot}/logs/host-${stage}.stderr`)}`)).stdout
        throw new Fail(`host chain did not finish in 90s; stderr: ${errTail.slice(0, 1000)}`)
      }
    } catch (error) {
      // 成功、异常、超时路径统一收尾：登记过且常规收尾未完成 → 尽力定向停止一次，host-stop 拒绝时
      // 用身份探针复核原宿主是否已自行结束；无法核实就如实报告未完成清理，不扩大杀进程范围。
      if (hostTreeRegistered && hostCleanup === null) {
        try {
          const stop = await run('host-chain-stop-on-error', hostStopCmd)
          if (stop.code === 0) hostCleanup = { mode: 'tree-stopped', detail: 'registered tree stopped by the error-path sweep' }
        } catch { /* fall through to the identity probe */ }
        if (hostCleanup === null) {
          try {
            const cleanupProbe = await run('host-chain-cleanup-probe', identityProbeCmd)
            const verdict = cleanupProbe.code === 0
              ? classifyHostRegisterFailure({ probeLine: cleanupProbe.stdout.trim(), expectedCwd: saDir })
              : null
            hostCleanup = verdict?.kind === 'host-ended'
              ? { mode: 'self-exited-verified', detail: 'host-stop refused (identity gone) and the probe confirms the original host ended' }
              : { mode: 'incomplete', detail: `error-path stop did not verify cleanup${verdict ? `; ${verdict.detail}` : ''}; no wider kill attempted` }
          } catch (probeError) {
            hostCleanup = { mode: 'incomplete', detail: `cleanup verification failed: ${String(probeError?.message ?? probeError).slice(0, 160)}` }
          }
        }
        if (hostCleanup.mode === 'incomplete') {
          const note = `; cleanup after failure: ${hostCleanup.detail}`
          if (error instanceof Fail) { error.message += note; throw error }
          throw new Fail(`${String(error?.stack ?? error).slice(0, 600)}${note}`)
        }
      }
      throw error
    }
    runEvent(ev, `host chain ${stage} done`, {
      ticket: parsed.ticket,
      reply_message_id: parsed.reply_message_id,
      nonce: hostNonce,
      // true = register 失败但身份探针确认原宿主已结束且登记树为空（唯一免停止豁免，不得凭合法 done 豁免）
      register_clean_exit_tolerance: hostCleanup?.mode === 'unregistered-ended',
      host_cleanup: hostCleanup?.mode ?? null,
      host_cleanup_detail: hostCleanup?.detail ?? null,
      register_failure_diagnosis: registerDiagnosis,
      net_audit: parsed.net_audit,
      // 回执等级/渠道 id 也进事件（复核要求：run.json 事件要能独立说明这次 ack 的确认级别）
      ack_receipt_status: parsed.ack_receipt_status ?? null,
      ack_delivery_state: parsed.ack_delivery_state ?? null,
      ack_delivery_confirmation: parsed.ack_delivery_confirmation ?? null,
      // stage r2：确认回执正文来自真实 Dialogue 角色的输出（角色→唯一 Outbox 的纵向链）；
      // acceptHostChainDone 已确保这些字段存在，不是可有可无的自报
      ...(stage === 'r2' ? { ack_text: parsed.ack_text ?? null, dialogue_output: parsed.dialogue_output ?? null, role_setup_order: parsed.role_setup_order ?? null, brain_role: parsed.brain_handle?.role ?? null } : {}),
    })
  }
  writeJsonAtomic(join(ev, 'commands', `verify-${stage}.json`), { stage, source_revision: frozenRevision(ev, stage), tool_scripts: currentToolScripts(), steps, guard, finished: new Date().toISOString() })
  runEvent(ev, `verify stage ${stage} complete`, { steps: steps.length })
  return { stage, steps: steps.length }
}

async function cmdVerify(ev, freeze, args) {
  const phase = `verify-${args.stage}`
  const disk = await reserveDisk(ev, freeze, phase)
  await resourceWatchStart(ev, freeze, phase)
  try {
    const result = await cmdVerifyImpl(ev, freeze, args)
    result.disk_reservation = disk
    return result
  } finally {
    await resourceWatchStop(ev, freeze, phase)
  }
}

// ---------------------------------------------------------------- gate

export function deriveGate({ stage, freeze, required, requiredCommands, rawReceipt, rawResults, exceptions, reviews, budgets, revisions, gateManifests = {},
  cleanup, resourceRows = [], resourceSamples = [], downloadStateVerified = false, diskPeakBytes, evidenceVerification, cleanupRawReceiptsVerified = false,
  rederiveException = () => undefined, baselineOf = () => { throw new Fail('baseline fingerprint loader not provided') } }) {
  const blockers = []
  const checked = { commands: 0, assertions: 0, exceptions: 0, missing: [], failed: [], skipped: [] }
  // 1. non-vacuous requirement: both lists must be present and non-empty
  if (!Array.isArray(requiredCommands) || requiredCommands.length === 0) blockers.push('required command list empty or missing; vacuous gates are refused')
  if (!Array.isArray(required) || required.length === 0) blockers.push('required assertion list empty or missing; vacuous gates are refused')
  // 2. raw command receipts must exist and be cleanly successful — or carry a machine-computed baseline exception that
  //    is declared in exceptions.json, bound to the same baseline evidence hash, and reports zero new failures (§10.2).
  for (const requiredCommand of requiredCommands ?? []) {
    checked.commands++
    const receipt = rawReceipt?.(requiredCommand.id)
    if (receipt === undefined) { blockers.push(`missing raw command receipt: ${requiredCommand.id}`); continue }
    if (receipt.timed_out === true || receipt.timedOut === true) {
      blockers.push(`command timed out: ${requiredCommand.id} (exit ${receipt.exit_code}); a timeout is never exception-eligible`)
      continue
    }
    if (receipt.exit_code === 0) continue
    const claim = receipt.baseline_exception
    // P1-A: an exception kind describes ONE command class. A Feishu-timing full-vitest exception cannot excuse a failed
    // typecheck/build receipt by pointing at a green full-vitest result file; a QQ control exception is only valid on the
    // control baseline receipt.
    const exceptionCommandClass = { 'sa-vitest-full': /^verify-.+-vitest-full-\d+$/, 'qq-control': /^verify-.+-qq-control-baseline-\d+$/ }
    const declared = claim === undefined || !Array.isArray(exceptions) ? undefined : exceptions.find(exception => exception?.id === claim.id)
    if (claim === undefined || declared === undefined) {
      blockers.push(`command not cleanly successful: ${requiredCommand.id} (exit ${receipt.exit_code}, timed_out ${receipt.timed_out ?? receipt.timedOut})`)
      continue
    }
    // §10.2/P1-1: the receipt's own claim is NEVER trusted. The gate re-derives the candidate fingerprint from the
    // hash-bound raw output, recomputes the baseline from the hash-bound baseline evidence, and recomputes the comparison.
    const expectedClass = exceptionCommandClass[declared.kind]
    if (expectedClass === undefined) {
      blockers.push(`exception kind ${String(declared.kind)} is not one this gate knows how to re-derive: ${requiredCommand.id}`)
      continue
    }
    if (!expectedClass.test(requiredCommand.id)) {
      blockers.push(`exception ${declared.id} (${declared.kind}) cannot excuse command ${requiredCommand.id}: wrong command class`)
      continue
    }
    let derived
    try { derived = rederiveException(requiredCommand.id, receipt) } catch (error) { blockers.push(`exception raw output cannot be re-derived: ${requiredCommand.id} (${error.message})`); continue }
    if (derived === undefined) { blockers.push(`exception claim has no re-derivable raw output: ${requiredCommand.id}`); continue }
    const baseline = baselineOf(derived.kind)
    const stats = derived.fingerprint?.stats
    // P1-2: a non-zero run must actually show its failures; silence is never "only the baseline failures".
    if (derived.kind === 'qq-control') {
      if (stats === null || stats === undefined) { blockers.push(`candidate control run is non-zero without a parseable tally: ${requiredCommand.id}`); continue }
      if (!Number.isFinite(stats.failed) || stats.failed < 1) { blockers.push(`candidate control run is non-zero but reports no failed test: ${requiredCommand.id}`); continue }
    } else if (!Number.isFinite(stats?.total) || stats.total <= 0) {
      blockers.push(`candidate vitest result carries no tests: ${requiredCommand.id}`)
      continue
    }
    if (!Array.isArray(derived.fingerprint?.failures) || derived.fingerprint.failures.length === 0) {
      blockers.push(`candidate run is non-zero but shows no failing test: ${requiredCommand.id}`)
      continue
    }
    if (derived.kind === 'qq-control' && derived.fingerprint.failures.length !== stats.failed) {
      blockers.push(`candidate control tally disagrees with its FAIL lines: ${requiredCommand.id} (${derived.fingerprint.failures.length} lines vs ${stats.failed} failures)`)
      continue
    }
    const recomputed = compareFingerprint(baseline.fingerprint, derived.fingerprint)
    if (recomputed.newFailures.length > 0) {
      blockers.push(`command failed with new (non-baseline) failures: ${requiredCommand.id} (${recomputed.newFailures.slice(0, 3).join(' | ')})`)
      continue
    }
    if (derived.kind === 'sa-vitest-full'
      && Number(derived.fingerprint.stats?.failed_suites ?? 0) > Number(baseline.fingerprint.stats?.failed_suites ?? 0)) {
      blockers.push(`candidate vitest reports more failed suites than the baseline: ${requiredCommand.id} (${derived.fingerprint.stats?.failed_suites} > ${baseline.fingerprint.stats?.failed_suites})`)
      continue
    }
    // the recorded claim must be exactly what the gate just re-derived (any edit is a blocker, not a shortcut)
    const claimMismatch = []
    if (JSON.stringify([...(claim.new_failures ?? [])].sort()) !== JSON.stringify([...recomputed.newFailures].sort())) claimMismatch.push('new_failures')
    if (JSON.stringify([...(claim.still_failing ?? [])].sort()) !== JSON.stringify([...recomputed.stillFailing].sort())) claimMismatch.push('still_failing')
    if (JSON.stringify(claim.candidate_stats ?? null) !== JSON.stringify(derived.fingerprint.stats ?? null)) claimMismatch.push('candidate_stats')
    if (JSON.stringify(claim.baseline_stats ?? null) !== JSON.stringify(baseline.fingerprint.stats ?? null)) claimMismatch.push('baseline_stats')
    if (claim.kind !== declared.kind || derived.kind !== declared.kind) claimMismatch.push('kind')
    if (declared.baseline_evidence?.sha256 === undefined || claim.baseline_sha256 !== declared.baseline_evidence.sha256) claimMismatch.push('baseline_sha256')
    // the claim and the exception must name the same baseline identity and evidence, not just any hash-valid one
    if (claim.id !== baseline.id) claimMismatch.push('id')
    if (claim.baseline_ref !== baseline.ref) claimMismatch.push('baseline_ref')
    if (claim.baseline_sha256 !== baseline.sha256) claimMismatch.push('baseline_sha256')
    if (declared.baseline_evidence?.ref !== baseline.ref) claimMismatch.push('declared_baseline_ref')
    if (claimMismatch.length > 0) {
      blockers.push(`exception claim disagrees with the re-derived raw output: ${requiredCommand.id} (${claimMismatch.join(', ')})`)
      continue
    }
    checked.exceptions++
  }
  // 3. required assertions re-derived from raw vitest result files (hash-verified)
  const index = new Map()
  for (const entry of rawResults ?? []) {
    const raw = entry.content
    const tests = []
    for (const suite of raw?.testResults ?? []) {
      for (const assertion of suite.assertionResults ?? []) tests.push({ fullName: assertion.fullName, status: assertion.status, file: String(suite.name ?? '') })
    }
    if (!tests.length) blockers.push(`result file carries no tests: ${entry.ref}`)
    for (const test of tests) index.set(test.fullName, { status: test.status, ref: entry.ref, file: test.file })
  }
  // P1-B: the required-assertion list is an input file, so the gate enforces its shape and coverage itself: ids are
  // unique, each entry names its stage/UT/file, and every UT group the stage must prove is represented.
  // The UT-group floor belongs to the stage that PROVES the behaviour: r1 = UT02–UT06, r2 = UT02–UT19. The closure
  // gate judges the evidence/cleanup closure instead, so it only enforces shape (unique ids, real files, bound stages).
  const r1Groups = ['UT02', 'UT03', 'UT04', 'UT05', 'UT06']
  const r2Groups = ['UT07', 'UT08', 'UT09', 'UT10', 'UT11', 'UT12', 'UT13', 'UT14', 'UT15', 'UT16', 'UT17', 'UT18', 'UT19']
  const requiredUtGroups = stage === 'r1' ? r1Groups : stage === 'r2' ? [...r1Groups, ...r2Groups] : []
  // P1-K: a group floor still lets someone drop every assertion of a group except one and rebuild the gate input.
  // The canonical set is a constant of THIS tool (hash-frozen with it): the listed ids must match exactly.
  const canonical = REQUIRED_ASSERTION_IDS[stage]
  if (stage !== 'closure' && (canonical === undefined || canonical.length === 0)) {
    blockers.push(`no canonical assertion set is frozen for stage ${stage}; refusing to gate on a floor alone`)
  } else if (canonical !== undefined && canonical.length > 0) {
    const listed = (required ?? []).map(assertion => String(assertion?.id))
    const missing = canonical.filter(id => !listed.includes(id))
    const extra = listed.filter(id => id !== undefined && !canonical.includes(id))
    if (missing.length > 0 || extra.length > 0) {
      blockers.push(`required assertion set differs from the frozen ${stage} set (missing: ${missing.join(', ') || 'none'}; unexpected: ${extra.join(', ') || 'none'})`)
    }
  }
  // P1（R2 复核 #1/#5）：id→file 冻结映射必须覆盖**全部**必测 id（含 r2 阶段重跑的 R1 回归映射，不得省略）、
  // 与冻结 id 集一致、无重复，且每条必测断言声明的文件与冻结映射逐条相符。
  const canonicalPairs = REQUIRED_ASSERTION_FILES[stage]
  if (stage !== 'closure' && canonical !== undefined && canonical.length > 0) {
    if (canonicalPairs === undefined) blockers.push(`no frozen id→file assertion map is declared for stage ${stage}`)
    else for (const problem of assertionBindingProblems({ canonicalPairs, canonicalIds: canonical, required })) blockers.push(problem)
  }
  const allowedAssertionStages = stage === 'r1' ? ['r1'] : ['r1', 'r2']
  const requiredIds = new Set()
  const coveredGroups = new Set()
  for (const assertion of required ?? []) {
    if (typeof assertion?.id !== 'string' || assertion.id.trim() === '') { blockers.push('required assertion without an id'); continue }
    if (requiredIds.has(assertion.id)) { blockers.push(`required assertion listed twice: ${assertion.id}`); continue }
    requiredIds.add(assertion.id)
    if (typeof assertion.file !== 'string' || !/^tests\/[\w./-]+\.spec\.tsx?$/.test(assertion.file)) {
      blockers.push(`required assertion names no real test file: ${assertion.id} (${String(assertion.file)})`)
    } else if (!existsSync(join(SA_REPO_ROOT, assertion.file))) {
      blockers.push(`required assertion maps to a file that does not exist in this repo: ${assertion.id} (${assertion.file})`)
    }
    if (!allowedAssertionStages.includes(String(assertion.stage))) {
      blockers.push(`required assertion is bound to stage ${String(assertion.stage)}, not ${stage}: ${assertion.id}`)
    }
    if (typeof assertion.ut === 'string') coveredGroups.add(assertion.ut)
  }
  const missingGroups = requiredUtGroups.filter(group => !coveredGroups.has(group))
  if (missingGroups.length > 0) blockers.push(`required assertion set does not cover UT groups: ${missingGroups.join(', ')}`)
  for (const assertion of required ?? []) {
    checked.assertions++
    let found = null
    for (const [fullName, record] of index) {
      if (fullName.includes(`[${assertion.id}]`)) { found = { fullName, ...record }; break }
    }
    if (!found) { checked.missing.push(assertion.id); blockers.push(`required assertion has no test result: ${assertion.id}`); continue }
    if (found.status !== 'passed') {
      if (found.status === 'skipped') checked.skipped.push(assertion.id)
      else checked.failed.push(assertion.id)
      blockers.push(`required assertion not passed: ${assertion.id} (${found.status})`)
      continue
    }
    // P1（R2 复核 #1/#5）：同名标签必须在它声明的那个测试文件里**恰好一条**记录且为 passed。
    // 同 suite 内的重复标签（多条同名测试）与"别处通过"都不能证明声明文件的这条断言。
    if (typeof assertion.file === 'string') {
      const declared = assertion.file.replace(/\\/g, '/')
      const inDeclared = [...index.entries()].filter(([fullName, record]) => fullName.includes(`[${assertion.id}]`)
        && String(record.file ?? '').replace(/\\/g, '/').endsWith(`/${declared}`))
      if (inDeclared.length === 0) blockers.push(`required assertion ${assertion.id} has no test row in ${declared}`)
      else if (inDeclared.length > 1) {
        blockers.push(`required assertion ${assertion.id} matches ${inDeclared.length} tests in ${declared}; a required tag must name exactly one test in its suite`)
      } else if (inDeclared[0][1].status !== 'passed') {
        blockers.push(`required assertion ${assertion.id} did not pass inside ${declared} (${inDeclared[0][1].status})`)
      }
    }
  }
  // 4. exceptions must be scoped and justified
  for (const exception of exceptions ?? []) {
    if (!exception.id || !exception.reason || !exception.scope || !exception.baseline_evidence) {
      blockers.push(`exception non-compliant: ${exception.id ?? '(no id)'}`)
    }
  }
  // 5. the independent review of THIS stage must cover its CURRENT candidate revision. Reviews declare their stage, so a
  //    tooling/review from another stage can never stand in for this one; a stage without a matching review is blocked.
  //    Only reviews bound to the CURRENT candidate revision decide this gate: a verdict on a superseded candidate is
  //    history (neither an approval nor a permanent veto — §10.3 「不能把旧HEAD review继承到新HEAD」). A repair round
  //    therefore needs a fresh verdict on the frozen revision, which the gate reports when none exists yet.
  const reviewStage = stage === 'closure' ? 'r2' : stage
  const candidate = revisions?.[reviewStage]
  const currentReviews = []
  let historyReviews = 0
  for (const review of reviews ?? []) {
    if (review === null || typeof review !== 'object' || typeof review.stage !== 'string') {
      blockers.push(`review record missing stage/reviewer/verdict/candidate binding: ${JSON.stringify(review)?.slice(0, 120) ?? 'null'}`)
      continue
    }
    if (review.stage !== reviewStage) continue
    if (!review.reviewer || !review.verdict || typeof review.candidate_sha256 !== 'string') {
      blockers.push(`review record missing reviewer/verdict/candidate binding: ${review.stage}`)
      continue
    }
    if (candidate !== undefined && review.candidate_sha256 === candidate) currentReviews.push(review)
    else historyReviews++
  }
  for (const review of currentReviews) {
    if (review.verdict !== 'PASS' && review.verdict !== 'ACCEPTED_WITH_LIMITS') {
      blockers.push(`review verdict on the current candidate blocks the gate: ${review.verdict} (${review.reviewer})`)
    }
  }
  if (currentReviews.length === 0) blockers.push(`no independent review covers the current candidate (${reviewStage} ${String(candidate ?? 'unbound')})`)
  checked.reviews_current = currentReviews.length
  checked.reviews_history = historyReviews
  // 6. budgets
  if ((budgets?.download_bytes ?? 0) > (freeze.budgets.download_total_bytes ?? 0)) blockers.push('download budget exceeded')
  // 7. source binding
  if (stage === 'closure') {
    if (revisions?.r2 === undefined) blockers.push('closure gate requires the r2 revision binding')
    if (Number(budgets?.download_bytes) > DOWNLOAD_CAP_BYTES) blockers.push('cumulative download total exceeds the 12 GiB batch quota')
    if (downloadStateVerified !== true) blockers.push('durable cumulative download state is missing, rolled back, or not bound to the collected remote state')
    if (!Number.isSafeInteger(Number(diskPeakBytes)) || Number(diskPeakBytes) <= 0) blockers.push('aggregate disk peak measurement is missing')
    else if (Number(diskPeakBytes) > DISK_PEAK_CAP_BYTES) blockers.push(`aggregate disk peak ${diskPeakBytes} exceeds ${DISK_PEAK_CAP_BYTES}`)
    if (!evidenceVerification?.ok || !/^[0-9a-f]{64}$/.test(String(evidenceVerification?.manifest_sha256 ?? '')) || Number(evidenceVerification?.file_count) < 1) blockers.push('full evidence/collect-verified manifest is missing or does not match collected bytes')
    for (const problem of resourceGuardProblems(resourceRows, resourceSamples)) blockers.push(problem)
    for (const problem of cleanupReceiptProblems(cleanup, revisions?.r2)) blockers.push(problem)
    if (!cleanupRawReceiptsVerified) blockers.push('cleanup raw receipts are not hash-verified against commands/')
  } else if (revisions?.[stage] === undefined) {
    blockers.push(`no synced revision for stage ${stage}`)
  }
  const verdict = blockers.length === 0 ? 'PASS' : 'BLOCKED'
  return {
    schema_version: '1.0', batch_id: freeze.batch_id, plan_hash: freeze.plan.sha256,
    authorization_ref: freeze.authorization_ref?.path ?? 'authorization-ref.json', stage,
    source_manifest_hash: revisions?.[stage === 'closure' ? 'r2' : stage] ?? null,
    runtime_manifest_hash: gateManifests.runtime ?? null,
    dependency_manifest_hash: gateManifests.dependency ?? null,
    command_manifest_hash: gateManifests.command ?? null,
    required_assertion_ids: (required ?? []).map(assertion => assertion.id),
    result_refs: (rawResults ?? []).map(entry => entry.ref),
    exception_refs: (exceptions ?? []).map(exception => exception.id),
    review_refs: (reviews ?? []).filter(review => review?.stage === stage || (stage === 'closure' && review?.stage === 'r2')).map(review => review.reviewer),
    budget_snapshot: budgets ?? {},
    resource_guard_records: (resourceRows ?? []).filter(row => ['RESOURCE_GUARD', 'RESOURCE_MONITOR'].includes(row.kind)).length,
    disk_peak_bytes: Number(diskPeakBytes ?? 0),
    evidence_manifest: evidenceVerification ?? null,
    cleanup_receipt: cleanup ? { status: cleanup.status, meter_stop_exit: cleanup.meter_stop_exit, remote_exit: cleanup.remote_exit, post_removal_absent: cleanup.post_removal_absent, final_candidate_revision: cleanup.final_candidate_revision } : null,
    capability_disabled: ['real_qq', 'real_ov', 'real_jev', 'real_product_model', 'shell_profile', 'artifact_delivery'],
    verdict, blockers, checked,
  }
}

async function cmdGate(ev, freeze, args) {
  const stage = args.stage
  const inputPath = join(ev, 'output', 'gate-input.json')
  if (!existsSync(inputPath)) throw new Fail(`gate input missing: ${relative(ev, inputPath)}; write it before gating (stage ${stage})`)
  const gateInput = readJson(inputPath)
  // 每阶段一份必测断言清单：r2 的阶段文件包含 R1 的必测（R2 必须重跑 R1 回归）加 R2 增量。
  const assertionsPath = [join(ev, 'results', `required-assertions-${stage}.json`), join(ev, 'results', 'required-assertions.json')]
    .find(path => existsSync(path)) ?? join(ev, 'results', 'required-assertions.json')
  const assertionsFile = existsSync(assertionsPath) ? readJson(assertionsPath) : []
  // Both shapes appear in the batch (`[...]` and `{ "assertions": [...] }`); the gate accepts either and works on the list.
  const required = Array.isArray(assertionsFile) ? assertionsFile : (assertionsFile?.assertions ?? [])
  const exceptions = existsSync(join(ev, 'output', 'exceptions.json')) ? readJson(join(ev, 'output', 'exceptions.json')) : []
  const reviews = existsSync(join(ev, 'reviews', 'index.json')) ? readJson(join(ev, 'reviews', 'index.json')) : []
  const run = ensureRun(ev, freeze.batch_id)
  let budgetRows = readBudgetRows(ev)
  let downloadStateVerified = false
  let downloadTotal = Number(budgetLast(ev, 'download_bytes')?.value ?? 0)
  let diskPeakBytes
  try { diskPeakBytes = assertMonotonicBudgetRows(budgetRows, 'disk_peak_bytes') } catch { diskPeakBytes = undefined }
  if (stage === 'closure') {
    try {
      const seed = loadParentSeed(ev)
      const meterPath = join(ev, 'storage', 'state', 'meter.json')
      if (!existsSync(meterPath)) throw new Fail('collected remote meter state missing')
      const total = reconcileDownloadTotal(ev, readJson(meterPath), seed, { persist: true })
      downloadTotal = total
      budgetRows = readBudgetRows(ev)
      downloadStateVerified = true
    } catch { downloadStateVerified = false }
  }
  const budgets = { download_bytes: downloadTotal, disk_peak_bytes: Number(diskPeakBytes ?? 0) }
  let evidenceVerification = null
  if (stage === 'closure') {
    try {
      const manifestPath = join(ev, 'output', 'evidence-manifest.json')
      const collectPath = join(ev, 'output', 'collect-verified.json')
      const manifest = readJson(manifestPath)
      const collect = readJson(collectPath)
      const problems = evidenceManifestProblems(ev, manifest, collect)
      evidenceVerification = { ok: problems.length === 0, manifest_sha256: sha256File(manifestPath), file_count: manifest.files.length, collect_verified_sha256: sha256File(collectPath), problems }
    } catch (error) { evidenceVerification = { ok: false, problems: [String(error?.message ?? error)] } }
  }
  let resourceSamples = []
  try {
    const rawPath = join(ev, 'results', 'logs', 'resource-guard.jsonl')
    if (existsSync(rawPath)) resourceSamples = readFileSync(rawPath, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
  } catch { resourceSamples = [] }
  const cleanup = existsSync(join(ev, 'output', 'cleanup.json')) ? readJson(join(ev, 'output', 'cleanup.json')) : undefined
  const cleanupRaw = stage === 'closure' ? verifyCleanupRawReceipts(ev, cleanup) : { ok: false, problems: [] }
  const rawReceipt = id => {
    const path = join(ev, 'commands', `${id}.json`)
    return existsSync(path) ? readJson(path) : undefined
  }
  // P1-1: a receipt may only be used if its bytes still match what the gate input recorded when it was built.
  const frozenReceipts = new Map()
  for (const command of gateInput.required_commands ?? []) {
    if (typeof command?.sha256 === 'string') frozenReceipts.set(command.id, command.sha256)
  }
  const verifiedReceipt = id => {
    const receipt = rawReceipt(id)
    if (receipt === undefined) return undefined
    const frozen = frozenReceipts.get(id)
    if (frozen === undefined) throw new Fail(`gate input has no receipt hash for ${id}; rebuild the gate input (no editable claims)`)
    const actual = sha256File(join(ev, 'commands', `${id}.json`))
    if (actual !== frozen) throw new Fail(`receipt changed after the gate input was built: ${id}`)
    return receipt
  }
  // Re-derive the candidate fingerprint from the hash-anchored raw output. The branch is chosen by the kind DECLARED in
  // exceptions.json (hash-bound baseline evidence), never by the receipt's own claim — otherwise "which output to read"
  // would be attacker-chosen and the claim/derived consistency check would be circular.
  const rederiveException = (id, receipt) => {
    const claim = receipt.baseline_exception
    const declaredList = Array.isArray(exceptions) ? exceptions : []
    const declared = declaredList.find(exception => exception?.id === claim?.id)
    if (declared === undefined) throw new Fail(`claim names no declared exception: ${String(claim?.id)}`)
    const claimKind = declared.kind
    if (claim?.kind !== claimKind) throw new Fail(`claim kind ${String(claim?.kind)} disagrees with the declared kind ${String(claimKind)}`)
    if (claimKind === 'qq-control') {
      const stdoutPath = join(ev, 'commands', `${id}.stdout`)
      const expectedSha = receipt.output_hashes?.stdout
      if (typeof expectedSha !== 'string' || !existsSync(stdoutPath)) throw new Fail('receipt has no hash-anchored stdout')
      const actualSha = sha256File(stdoutPath)
      if (actualSha !== expectedSha) throw new Fail('stdout bytes changed since the receipt was recorded')
      return { kind: claimKind, fingerprint: qqControlFingerprint(readFileSync(stdoutPath, 'utf8')), source: `commands/${id}.stdout` }
    }
    if (claimKind === 'sa-vitest-full') {
      const problem = fullVitestClaimProblem(receiptStage, claim.candidate_ref)
      if (problem !== undefined) throw new Fail(problem)
      const base = basename(String(claim.candidate_ref ?? ''))
      const entry = rawResults.find(result => result.ref === `results/logs/${base}`)
      if (entry === undefined) throw new Fail(`candidate vitest JSON ${base} is not a hash-verified gate result`)
      return { kind: claimKind, fingerprint: vitestFailureFingerprint(entry.content), source: entry.ref }
    }
    throw new Fail(`claim names an unknown exception kind: ${String(claimKind)}`)
  }
  // gate input hardening: ids and result paths validated, hashes mandatory, cross-checked against the machine-built index
  const idOk = value => /^[\w.-]+$/.test(String(value))
  const requiredCommands = []
  for (const command of gateInput.required_commands ?? []) {
    if (!idOk(command?.id)) throw new Fail(`gate input: invalid required command id: ${JSON.stringify(command)}`)
    if (typeof command.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(command.sha256)) {
      throw new Fail(`gate input: required command without a receipt hash: ${command.id}`)
    }
    requiredCommands.push(command)
  }
  if (requiredCommands.length === 0) throw new Fail('gate input: empty required command set')
  // The canonical command set is re-derived from the machine-written install/verify receipts (plus any local guard
  // receipt actually present); a gate input that silently drops a command cannot pass.
  // Receipt ids look like `verify-r1-host-chain-probe-0-<ts>`; the bare step id is `host-chain-probe-0`.
  // host-chain-status-N is the same variable-count polling class (bounded exit wait) and is skipped likewise;
  // the one-shot cleanup receipts (register/identity-probe/tree-verify/stop) stay canonical evidence.
  const skipPolling = id => /host-chain-(probe|status)-\d+(-\d+)?$/.test(id)
  // The aggregate install/verify receipts are what the gate re-derives from, so they are hash-bound too.
  // UG4/closure binds the r2 receipts: no install/verify ever runs at stage closure (receiptStageOf).
  const receiptStage = receiptStageOf(stage)
  const stageReceipt = name => {
    const bound = gateInput.stage_receipts?.[name]
    const problem = stageReceiptProblem({ bound, name, stage: receiptStage, revision: run.revisions?.[receiptStage], ev })
    if (problem !== undefined) throw new Fail(problem)
    return readJson(join(ev, `commands/${name}-${receiptStage}.json`))
  }
  const installStageReceipt = stageReceipt('install')
  const overlay = installStageReceipt.runtime_overlay ?? {}
  if (typeof overlay.package_lock_sha256 !== 'string') throw new Fail('install receipt carries no runtime overlay; cannot re-derive the runtime manifest')
  const canonicalIds = []
  for (const steps of [installStageReceipt.steps ?? [], stageReceipt('verify').steps ?? []]) {
    for (const step of steps) {
      if (typeof step?.id === 'string' && !skipPolling(step.id)) canonicalIds.push(step.id)
    }
  }
  // only the newest local guard receipt is canonical evidence for this candidate (older runs are history)
  const guardNames = readdirSync(join(ev, 'commands')).filter(entry => /^guard-local-\d+\.json$/.test(entry)).sort()
  if (guardNames.length > 0) canonicalIds.push(guardNames.at(-1).replace(/\.json$/, ''))
  const canonicalSet = [...new Set(canonicalIds)].sort()
  const providedSet = [...new Set(requiredCommands.map(command => command.id))].sort()
  const missingCommands = canonicalSet.filter(id => !providedSet.includes(id))
  const extraCommands = providedSet.filter(id => !canonicalSet.includes(id))
  if (missingCommands.length > 0) throw new Fail(`gate input omits commands the stage actually ran: ${missingCommands.slice(0, 5).join(', ')}`)
  if (extraCommands.length > 0) throw new Fail(`gate input invents commands the stage never ran: ${extraCommands.slice(0, 5).join(', ')}`)
  // The command manifest must be re-derivable from the frozen receipts: a curated manifest that disagrees with the
  // receipts it claims to summarize is rejected instead of being trusted.
  const manifestLines = requiredCommands.map(command => {
    const receiptPath = join(ev, 'commands', `${command.id}.json`)
    if (!existsSync(receiptPath)) throw new Fail(`required receipt missing: ${command.id}`)
    const actualSha = sha256File(receiptPath)
    if (actualSha !== command.sha256) throw new Fail(`receipt changed after the gate input was built: ${command.id}`)
    const receipt = readJson(receiptPath)
    return `${command.id}:${receipt.exit_code}:${command.sha256}`
  }).sort()
  const recomputedCommandManifest = createHash('sha256').update(manifestLines.join('\n')).digest('hex')
  if (gateInput.manifests?.command !== recomputedCommandManifest) {
    throw new Fail(`gate input command manifest disagrees with the frozen receipts (${String(gateInput.manifests?.command)} != ${recomputedCommandManifest})`)
  }
  // P1-C: runtime/dependency manifests must be re-derived from hash-bound originals, not copied from the gate input.
  // Originals: the stage's install receipt (itself pinned by sha256) for the runtime overlay, the local SA lock, and the
  // frozen QQ link-only lock generation for this revision.
  const recomputedRuntime = sha256Bytes(Buffer.from(JSON.stringify({
    package_json_sha256: overlay.package_json_sha256,
    package_lock_sha256: overlay.package_lock_sha256,
    normalized_fields: overlay.normalized_fields ?? [],
  })))
  const lockDir = join(ev, 'inputs', 'install', receiptStage, String(run.revisions?.[receiptStage] ?? ''), 'qq')
  const saLockPath = join(dirname(dirname(fileURLToPath(import.meta.url))), 'pnpm-lock.yaml')
  const recomputedDependency = sha256Bytes(Buffer.from(JSON.stringify({
    runtime_package_lock_sha256: overlay.package_lock_sha256,
    sa_pnpm_lock_sha256: existsSync(saLockPath) ? sha256File(saLockPath) : null,
    qq_lock_generation_sha256: existsSync(join(lockDir, 'lock-generation.json')) ? sha256File(join(lockDir, 'lock-generation.json')) : null,
    qq_pnpm_lock_sha256: existsSync(join(lockDir, 'pnpm-lock.yaml')) ? sha256File(join(lockDir, 'pnpm-lock.yaml')) : null,
  })))
  if (gateInput.manifests?.runtime !== recomputedRuntime) {
    throw new Fail(`gate input runtime manifest disagrees with the install receipt (${String(gateInput.manifests?.runtime)} != ${recomputedRuntime})`)
  }
  if (gateInput.manifests?.dependency !== recomputedDependency) {
    throw new Fail(`gate input dependency manifest disagrees with the frozen locks (${String(gateInput.manifests?.dependency)} != ${recomputedDependency})`)
  }
  const stageRevision = run.revisions?.[receiptStage]
  if (typeof stageRevision !== 'string' || stageRevision === '') throw new Fail(`run.json has no revision for stage ${receiptStage}`)
  if (required.length === 0) throw new Fail('required-assertions.json is missing or empty')
  if (typeof gateInput.required_assertions_sha256 !== 'string' || gateInput.required_assertions_sha256 !== sha256File(assertionsPath)) {
    throw new Fail('required-assertions.json changed after the gate input was built (hash mismatch)')
  }
  const gateInputRevision = gateInput.source_revision ?? gateInput.revision
  if (gateInputRevision !== stageRevision) throw new Fail(`gate input revision ${String(gateInputRevision)} is not the current candidate ${stageRevision}; rebuild it after the last sync`)
  const indexEntries = existsSync(join(ev, 'results', 'vitest-index.json')) ? readJson(join(ev, 'results', 'vitest-index.json')) : []
  const indexByRef = new Map(indexEntries.map(entry => [entry.file, entry.sha256]))
  const results = []
  for (const entry of gateInput.results ?? []) {
    if (typeof entry?.file !== 'string' || entry.file.includes('..') || entry.file.startsWith('/')) {
      throw new Fail(`gate input: result path outside results/: ${JSON.stringify(entry?.file)}`)
    }
    if (typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.sha256)) {
      throw new Fail(`gate input: result entry without sha256: ${entry.file}`)
    }
    const boundSha = indexByRef.get(entry.file)
    if (boundSha === undefined) throw new Fail(`gate input result not machine-collected (absent from vitest-index.json): ${entry.file}`)
    if (boundSha !== entry.sha256) throw new Fail(`gate input result disagrees with collected index: ${entry.file}`)
    results.push(entry)
  }
  // load raw vitest content only after validation, verifying each hash
  const rawResults = []
  for (const entry of results) {
    const path = join(ev, entry.file)
    if (!existsSync(path)) throw new Fail(`gate result file missing: ${entry.file}`)
    const actualSha = sha256File(path)
    if (actualSha !== entry.sha256) throw new Fail(`gate result hash mismatch: ${entry.file}`)
    rawResults.push({ ref: entry.file, file: entry.file, sha256: actualSha, content: JSON.parse(readFileSync(path, 'utf8')) })
  }
  const verdict = deriveGate({ stage, freeze, required, requiredCommands, rawReceipt: verifiedReceipt, rawResults, exceptions, reviews, budgets,
    revisions: run.revisions ?? {}, gateManifests: gateInput.manifests ?? {}, cleanup,
    resourceRows: budgetRows, resourceSamples, downloadStateVerified, diskPeakBytes, evidenceVerification, cleanupRawReceiptsVerified: cleanupRaw.ok,
    rederiveException, baselineOf: kind => loadBaselineFingerprint(ev, kind) })
  // D1: a gate may only pass when today's local scripts and the deployed helper still hash to the frozen
  // tool candidate the stage was synced and reviewed against.
  const revisionStage = stage === 'closure' ? 'r2' : stage
  const revisionPath = join(ev, 'source', `revision-${revisionStage}.json`)
  const revisionDoc = existsSync(revisionPath) ? readJson(revisionPath) : undefined
  const helperReceipt = existsSync(join(ev, 'commands', 'control-helper.json')) ? readJson(join(ev, 'commands', 'control-helper.json')) : undefined
  for (const problem of toolBindingProblems({ stage, revision: revisionDoc, currentScripts: currentToolScripts(), deployedHelper: helperReceipt?.sha256 })) verdict.blockers.push(problem)
  for (const problem of toolReceiptProblems({ ev, stage: revisionStage, revisions: run.revisions ?? {} })) verdict.blockers.push(problem)
  if (verdict.blockers.length > 0) verdict.verdict = 'BLOCKED'
  // Traceability: which gate input was judged, and the re-derived command manifest it was checked against.
  verdict.gate_input = { path: 'output/gate-input.json', sha256: sha256File(join(ev, 'output', 'gate-input.json')), command_manifest_recomputed: recomputedCommandManifest }
  writeJsonAtomic(join(ev, 'output', 'gates.json'), verdict)
  if (stage === 'r1') writeJsonAtomic(join(ev, 'output', 'r1-acceptance.json'), verdict)
  if (stage === 'r2') writeJsonAtomic(join(ev, 'output', 'r2-acceptance.json'), verdict)
  runEvent(ev, `gate ${stage} derived`, { verdict: verdict.verdict, blockers: verdict.blockers.length })
  process.stdout.write(canonical(verdict))
  if (verdict.verdict !== 'PASS') process.exitCode = 1
  return verdict
}

// ---------------------------------------------------------------- collect + cleanup + status

function evidenceFiles(ev) {
  const files = []
  for (const base of ['results', 'storage']) {
    const root = join(ev, base)
    if (!existsSync(root)) continue
    const walk = dir => {
      for (const name of readdirSync(dir).sort()) {
        const abs = join(dir, name)
        const st = lstatSync(abs)
        if (st.isSymbolicLink()) throw new Fail(`evidence manifest refuses symlink: ${relative(ev, abs)}`)
        if (st.isDirectory()) walk(abs)
        else if (st.isFile()) {
          const rel = relative(ev, abs).split(sep).join('/')
          // Process-control files are collected for the record but are gone by design after meter-stop — and the
          // helper's own dead-registration prune (resource-watch sample-anomaly) / tree-stop (moves records into
          // stopped/) legitimately remove run/processes/*.reg between collect and volume-stop. Neither can be
          // re-verified against the remote tree at removal time, so they are local-only evidence.
          const ephemeral = /^storage\/run\/(meter\.(pid|port|root-pid)|evidence-manifest\.json|processes\/.+\.reg)$/.test(rel)
          const remote = ephemeral ? null : rel.startsWith('results/logs/') ? `logs/${rel.slice('results/logs/'.length)}`
            : rel.startsWith('storage/run/') ? `run/${rel.slice('storage/run/'.length)}`
              : rel.startsWith('storage/state/') ? `state/${rel.slice('storage/state/'.length)}` : null
          files.push({ path: rel, sha256: sha256File(abs), bytes: st.size, ...(remote ? { remote_path: remote } : { local_only: true }) })
        }
        else throw new Fail(`evidence manifest refuses unsupported file: ${relative(ev, abs)}`)
      }
    }
    walk(root)
  }
  return files.sort((a, b) => a.path.localeCompare(b.path))
}

export function buildEvidenceManifest(ev) {
  return { schema_version: '1.0', files: evidenceFiles(ev) }
}

export function evidenceManifestProblems(ev, manifest, collectVerified = undefined) {
  const problems = []
  if (manifest?.schema_version !== '1.0' || !Array.isArray(manifest.files) || manifest.files.length === 0) return ['evidence manifest missing or malformed']
  const expected = []
  const seen = new Set()
  for (const entry of manifest.files) {
    if (typeof entry?.path !== 'string' || entry.path.startsWith('/') || entry.path.split('/').some(part => part === '..' || part === '')) { problems.push(`invalid evidence manifest path: ${String(entry?.path)}`); continue }
    if (!/^[0-9a-f]{64}$/.test(String(entry.sha256 ?? ''))) { problems.push(`invalid evidence manifest hash: ${entry.path}`); continue }
    if ((typeof entry.remote_path !== 'string') === (entry.local_only !== true)) problems.push(`evidence manifest entry must declare one source: ${entry.path}`)
    if (typeof entry.remote_path === 'string' && (entry.remote_path.startsWith('/') || entry.remote_path.split('/').some(part => part === '..' || part === ''))) problems.push(`invalid remote evidence path: ${entry.remote_path}`)
    if (seen.has(entry.path)) { problems.push(`duplicate evidence manifest path: ${entry.path}`); continue }
    seen.add(entry.path)
    const path = join(ev, entry.path)
    if (!existsSync(path) || !lstatSync(path).isFile() || lstatSync(path).isSymbolicLink()) { problems.push(`evidence manifest entry missing or not a regular file: ${entry.path}`); continue }
    const actual = sha256File(path)
    if (actual !== entry.sha256) problems.push(`evidence manifest hash mismatch: ${entry.path}`)
    expected.push({ path: entry.path, sha256: entry.sha256, bytes: Number(entry.bytes), ...(entry.remote_path ? { remote_path: entry.remote_path } : { local_only: true }) })
  }
  const actualFiles = evidenceFiles(ev)
  if (JSON.stringify(actualFiles) !== JSON.stringify(expected.sort((a, b) => a.path.localeCompare(b.path)))) problems.push('evidence manifest does not cover the full collected local results/storage bytes')
  if (collectVerified !== undefined) {
    if (collectVerified.ok !== true || collectVerified.evidence_manifest_path !== 'output/evidence-manifest.json' || collectVerified.evidence_manifest_sha256 !== sha256Bytes(Buffer.from(canonical(manifest)))) problems.push('collect-verified manifest binding is missing or forged')
    if (collectVerified.file_count !== manifest.files.length) problems.push('collect-verified file count disagrees with the evidence manifest')
  }
  return problems
}

export function verifyCleanupRawReceipts(ev, cleanup) {
  const problems = []
  const verified = {}
  for (const key of ['meter_stop', 'remote_remove', 'post_removal']) {
    const binding = cleanup?.raw_receipts?.[key]
    if (!binding?.id) { problems.push(`cleanup raw ${key} id missing`); continue }
    const path = join(ev, 'commands', `${binding.id}.json`)
    if (!existsSync(path) || sha256File(path) !== binding.sha256) { problems.push(`cleanup raw ${key} receipt missing or hash-forged`); continue }
    const receipt = readJson(path)
    if (receipt.id !== binding.id || receipt.exit_code !== binding.exit_code) problems.push(`cleanup raw ${key} receipt fields disagree`)
    for (const stream of ['stdout', 'stderr']) {
      const streamPath = join(ev, 'commands', `${binding.id}.${stream}`)
      if (!existsSync(streamPath) || sha256File(streamPath) !== receipt.output_hashes?.[stream]) problems.push(`cleanup raw ${key} ${stream} hash mismatch`)
    }
    if (key === 'meter_stop' && receipt.exit_code !== cleanup.meter_stop_exit) problems.push('cleanup meter-stop exit disagrees with its raw receipt')
    if (key === 'remote_remove' && receipt.exit_code !== cleanup.remote_exit) problems.push('cleanup remote-remove exit disagrees with its raw receipt')
    if (key === 'post_removal') {
      const stdoutPath = join(ev, 'commands', `${binding.id}.stdout`)
      const stdout = existsSync(stdoutPath) ? readFileSync(stdoutPath, 'utf8') : ''
      const absent = receipt.exit_code === 0 && stdout.includes('REMOTE_ABSENT') && !stdout.includes('REMOTE_PRESENT')
      if (binding.absent !== absent || cleanup.post_removal_absent !== absent) problems.push('cleanup post-removal absence disagrees with raw command output')
    }
    verified[key] = receipt
  }
  return { ok: problems.length === 0 && Object.keys(verified).length === 3, problems, receipts: verified }
}

export function cleanupReceiptProblems(cleanup, candidateRevision) {
  const problems = []
  if (!cleanup || cleanup.status !== 'released') problems.push('cleanup status is not released')
  if (cleanup?.meter_stop_exit !== 0 || cleanup?.raw_receipts?.meter_stop?.exit_code !== 0) problems.push('raw meter-stop receipt is absent or failed')
  if (cleanup?.remote_exit !== 0 || cleanup?.raw_receipts?.remote_remove?.exit_code !== 0) problems.push('raw remote-remove receipt is absent or failed')
  if (cleanup?.post_removal_absent !== true || cleanup?.raw_receipts?.post_removal?.absent !== true) problems.push('post-removal absence is not proven')
  if (cleanup?.final_candidate_revision !== candidateRevision || typeof candidateRevision !== 'string') problems.push('cleanup receipt predates or is not bound to the final candidate revision')
  if (typeof cleanup?.evidence_manifest_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(cleanup.evidence_manifest_sha256)) problems.push('cleanup receipt has no verified evidence manifest hash')
  for (const key of ['meter_stop', 'remote_remove', 'post_removal']) {
    const item = cleanup?.raw_receipts?.[key]
    if (!item || !/^[\w.-]+$/.test(String(item.id ?? '')) || !/^[0-9a-f]{64}$/.test(String(item.sha256 ?? ''))) problems.push(`cleanup receipt raw ${key} binding is missing/forged`)
  }
  return problems
}

/**
 * Parse the remote evidence inventory. Completeness is part of the value: a missing END marker, a declared
 * count that disagrees with the parsed entries, a duplicate path or an escaping path is an error, never a
 * silently smaller evidence set.
 */
export function parseCollectInventory(stdout, remoteRel) {
  const lines = String(stdout ?? '').split('\n').filter(Boolean)
  if (lines.at(-1) !== 'COLLECT_LIST_END') throw new Fail(`collect inventory for ${remoteRel} has no completion marker; refusing to lose evidence`)
  const countLine = lines.findLast(line => /^COLLECT_LIST_COUNT \d+$/u.test(line))
  if (countLine === undefined) throw new Fail(`collect inventory for ${remoteRel} has no declared count`)
  const declared = Number(/^COLLECT_LIST_COUNT (\d+)$/u.exec(countLine)[1])
  const entries = []
  const seen = new Set()
  for (const line of lines) {
    const match = /^ENTRY (\d+) ([0-9a-f]{64}) (.+)$/u.exec(line)
    if (match === null) {
      if (line.startsWith('COLLECT_LIST_')) continue
      throw new Fail(`unparsable collect inventory line for ${remoteRel}: ${line.slice(0, 120)}`)
    }
    const size = Number(match[1])
    if (!Number.isSafeInteger(size) || size < 0) throw new Fail(`collect inventory size invalid for ${remoteRel}: ${line.slice(0, 120)}`)
    const rel = match[3]
    if (rel === '' || rel.split('/').some(part => part === '..' || part === '')) throw new Fail(`collect path escapes the remote evidence root: ${rel}`)
    if (seen.has(rel)) throw new Fail(`collect inventory duplicates ${rel}`)
    seen.add(rel)
    entries.push({ sha: match[2], size, path: `/${rel}`, rel })
  }
  if (entries.length !== declared) throw new Fail(`collect inventory for ${remoteRel} declares ${declared} files but listed ${entries.length}`)
  return { declared, entries }
}

async function cmdCollect(ev, freeze) {
  const { batchRoot } = validatedBatchRoot(freeze)
  await reserveDisk(ev, freeze, 'collect')
  for (const [remoteRel, localDir] of [['logs', 'results'], ['run', 'storage'], ['state', 'storage']]) {
    const remotePath = `${batchRoot}/${remoteRel}`
    const list = await sshRun(ev, `collect-list-${remoteRel}-${Date.now()}`, freeze.host_alias,
      `set -eo pipefail; cd ${q(remotePath)}; count=$(find . -type f | wc -l); find . -type f -print0 | sort -z | while IFS= read -r -d '' f; do printf 'ENTRY %s %s %s\\n' "$(stat -c '%s' "$f")" "$(sha256sum "$f" | cut -d' ' -f1)" "\${f#./}"; done; echo COLLECT_LIST_COUNT "$count"; echo COLLECT_LIST_END`)
    if (list.code !== 0) throw new Fail(`collect inventory for ${remoteRel} failed: exit ${list.code}; refusing to treat a partial listing as complete`)
    const { entries } = parseCollectInventory(list.stdout, remoteRel)
    const inventorySha = sha256Bytes(Buffer.from(JSON.stringify(entries.map(entry => [entry.rel, entry.size, entry.sha]))))
    writeJsonAtomic(join(ev, 'commands', `collect-inventory-${remoteRel}.json`),
      { schema_version: '1.0', remote_rel: remoteRel, entries: entries.length, total_bytes: entries.reduce((sum, entry) => sum + entry.size, 0), inventory_sha256: inventorySha, at: new Date().toISOString() })
    for (const entry of entries) {
      const dest = join(ev, localDir, remoteRel, entry.path)
      // Reserve the exact known payload (plus old/temp/dirs) BEFORE the fetch, then verify both size and hash.
      const reservation = localBudgetReserveFor(dest, entry.size)
      await reserveDisk(ev, freeze, `collect-${remoteRel}-${entry.path.replace(/[^A-Za-z0-9._-]/g, '-')}`, 1024 * 1024)
      mkdirSync(dirname(dest), { recursive: true })
      assertLocalWriteFree(dest)
      const fetch = await execLocal(['ssh', ...SSH_FLAGS, freeze.host_alias, `cat ${q(`${remotePath}${entry.path}`)}`], { timeoutMs: 300_000 })
      if (fetch.code !== 0) throw new Fail(`collect fetch failed: ${entry.path}`)
      let buf = fetch.stdoutBin
      if (buf.length !== entry.size) throw new Fail(`collect size mismatch for ${entry.path}: fetched ${buf.length}, inventory ${entry.size}`)
      if (sha256Bytes(buf) !== entry.sha) {
        const b64 = await execLocal(['ssh', ...SSH_FLAGS, freeze.host_alias, `base64 -w0 ${q(`${remotePath}${entry.path}`)}`], { timeoutMs: 300_000 })
        if (b64.code !== 0) throw new Fail(`collect base64 fetch failed: ${entry.path}`)
        buf = Buffer.from(b64.stdout.toString('utf8').replace(/\s+/g, ''), 'base64')
        if (buf.length !== entry.size) throw new Fail(`collect size mismatch after base64 for ${entry.path}`)
        if (sha256Bytes(buf) !== entry.sha) throw new Fail(`collect hash mismatch after base64: ${entry.path}`)
      }
      assertLocalWriteFree(dest)
      writeBytesAtomic(dest, buf, reservation)
    }
  }
  // Reconcile the collected cumulative state; absence, loss, or rollback is never interpreted as zero.
  const meterState = join(ev, 'storage', 'state', 'meter.json')
  if (!existsSync(meterState)) throw new Fail('collected remote meter state is missing; refusing to reset cumulative download accounting')
  const seed = loadParentSeed(ev)
  const meter = readJson(meterState)
  const cumulative = reconcileDownloadTotal(ev, meter, seed)
  // Re-append remote guard events to the local append-only budget ledger for closure derivation.
  const guardLog = join(ev, 'results', 'logs', 'resource-guard.jsonl')
  if (existsSync(guardLog)) for (const line of readFileSync(guardLog, 'utf8').split('\n').filter(Boolean)) {
    const row = JSON.parse(line)
    if (row.event === 'RESOURCE_GUARD') durableAppend(budgetFile(ev), { ...row, kind: 'RESOURCE_GUARD' })
    if (row.event === 'DISK_GUARD') durableAppend(budgetFile(ev), { ...row, kind: 'DISK_GUARD' })
  }
  // build the vitest result index consumed by the gate (hash-bound)
  const resultsDir = join(ev, 'results')
  const index = []
  const scan = dir => {
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name)
      if (lstatSync(abs).isDirectory()) { scan(abs); continue }
      if (/vitest.*\.json$/.test(name) && name !== 'vitest-index.json') index.push({ ref: relative(ev, abs), file: relative(ev, abs), sha256: sha256File(abs) })
    }
  }
  scan(resultsDir)
  writeJsonAtomic(join(ev, 'results', 'vitest-index.json'), index)
  const evidenceManifest = buildEvidenceManifest(ev)
  const evidenceManifestPath = join(ev, 'output', 'evidence-manifest.json')
  writeJsonAtomic(evidenceManifestPath, evidenceManifest)
  const evidenceManifestSha = sha256File(evidenceManifestPath)
  const collectVerified = { at: new Date().toISOString(), result_files: index.length, file_count: evidenceManifest.files.length, evidence_manifest_path: 'output/evidence-manifest.json', evidence_manifest_sha256: evidenceManifestSha, download_cumulative_total: cumulative, ok: true }
  const evidenceProblems = evidenceManifestProblems(ev, evidenceManifest, collectVerified)
  if (evidenceProblems.length) throw new Fail(`collected evidence manifest verification failed: ${evidenceProblems.join('; ')}`)
  writeJsonAtomic(join(ev, 'output', 'collect-verified.json'), collectVerified)
  runEvent(ev, 'evidence collected; evidence manifest hash verified; cumulative budget checkpointed; vitest index rebuilt')
  return { ok: true, result_files: index.length, evidence_manifest_sha256: evidenceManifestSha, download_cumulative_total: cumulative }
}

async function cmdCleanup(ev, freeze) {
  const { root, batchRoot } = validatedBatchRoot(freeze)
  // The volume may already be partially released from an earlier failed attempt: convergence, not deadlock.
  await reserveDisk(ev, freeze, 'cleanup', 1024 * 1024, { allowUnmountedVolume: true })
  // Close any host monitor left active by an interrupted public host-start sequence before deletion.
  const monitorRows = readBudgetRows(ev).filter(row => row.kind === 'RESOURCE_MONITOR')
  for (const started of monitorRows.filter(row => row.event === 'start')) {
    const completed = monitorRows.some(row => row.event === 'complete' && row.phase === started.phase && row.started_at === started.started_at)
    if (!completed) {
      try { await resourceWatchStop(ev, freeze, started.phase) }
      catch (error) { durableAppend(budgetFile(ev), { at: new Date().toISOString(), kind: 'RESOURCE_GUARD', event: 'sampling-loss', phase: started.phase, reason: String(error?.message ?? error) }) }
    }
  }
  let manifestSha = null
  let evidenceVerified = false
  const manifestPath = join(ev, 'output', 'evidence-manifest.json')
  const collectPath = join(ev, 'output', 'collect-verified.json')
  if (existsSync(manifestPath) && existsSync(collectPath)) {
    const manifest = readJson(manifestPath)
    const collect = readJson(collectPath)
    const problems = evidenceManifestProblems(ev, manifest, collect)
    if (!problems.length) { evidenceVerified = true; manifestSha = sha256File(manifestPath) }
  }
  const envScript = `bash ${q(controlHelperPath(freeze))}`
  const meterStop = await sshRun(ev, `cleanup-meter-stop-${Date.now()}`, freeze.host_alias,
    `${envScript} meter-stop ${q(root)} ${q(freeze.batch_id)}`, { timeoutRecovery: timeoutRecoveryFor(freeze) })
  const meterRead = await sshRun(ev, `cleanup-meter-state-${Date.now()}`, freeze.host_alias, `cat ${q(`${batchRoot}/state/meter.json`)}`)
  let cumulative = null
  if (meterRead.code === 0) {
    try {
      const state = JSON.parse(meterRead.stdout.trim())
      const seed = loadParentSeed(ev)
      cumulative = reconcileDownloadTotal(ev, state, seed)
      const localStatePath = join(ev, 'storage', 'state', 'meter.json')
      mkdirSync(dirname(localStatePath), { recursive: true })
      assertLocalWriteFree(localStatePath)
      writeBytesAtomic(localStatePath, Buffer.from(meterRead.stdout, 'utf8'))
      if (evidenceVerified) {
        const nextManifest = buildEvidenceManifest(ev)
        writeJsonAtomic(manifestPath, nextManifest)
        manifestSha = sha256File(manifestPath)
        writeJsonAtomic(collectPath, { ...readJson(collectPath), file_count: nextManifest.files.length, evidence_manifest_sha256: manifestSha, download_cumulative_total: cumulative, ok: true })
      }
    } catch { evidenceVerified = false; manifestSha = null }
  } else { evidenceVerified = false; manifestSha = null }
  if (evidenceVerified && manifestSha) {
    const manifestBytes = readFileSync(manifestPath)
    const staged = await sshRun(ev, `cleanup-evidence-manifest-${Date.now()}`, freeze.host_alias,
      `${envScript} evidence-manifest-stage ${q(root)} ${q(freeze.batch_id)} ${q(manifestSha)}`, { input: manifestBytes })
    if (staged.code !== 0) { evidenceVerified = false; manifestSha = null }
  }
  const evidenceFlag = evidenceVerified && manifestSha ? `--evidence-manifest ${q(manifestSha)}` : '--no-evidence-yet'
  // B07 §4.3.6 dedicated branch: normal umount (no -l/-f) -> loop backing check -> detach ->
  // image inode check -> quarantine delete image + empty root; then control teardown.
  // Without verified evidence the volume is NOT released (nothing may fake a released state).
  let result
  if (evidenceVerified && manifestSha) {
    result = await sshRun(ev, `cleanup-volume-stop-${Date.now()}`, freeze.host_alias,
      `${envScript} volume-stop ${q(root)} ${q(freeze.batch_id)} ${evidenceFlag}`, { timeoutRecovery: timeoutRecoveryFor(freeze) })
  } else {
    result = { code: 11, receipt: { id: `cleanup-volume-stop-skipped-${Date.now()}`, exit_code: 11 }, stdout: '', stderr: 'cleanup refused: evidence not verified; volume retained (cleanup_pending)' }
    writeJsonAtomic(join(ev, 'commands', `${result.receipt.id}.json`), { id: result.receipt.id, kind: 'cleanup-volume-stop-skipped', exit_code: 11, reason: 'evidence not verified' })
  }
  // control teardown (root): only after the volume branch succeeded — receipts/state remain for
  // forensics otherwise, keeping the exact failure state on disk.
  let controlExit = 0
  let controlStdout = ''
  if (result.code === 0) {
    const control = await sshRun(ev, `cleanup-control-teardown-${Date.now()}`, freeze.host_alias,
      `rm -rf ${q(`${root}/${freeze.batch_id}/${CONTROL_REL}`)} && if [ -d ${q(`${root}/${freeze.batch_id}`)} ] && [ -z "$(ls -A ${q(`${root}/${freeze.batch_id}`)})" ]; then rmdir ${q(`${root}/${freeze.batch_id}`)}; echo CONTAINER_REMOVED; else echo CONTAINER_KEPT; fi`)
    controlExit = control.code
    controlStdout = control.stdout.slice(0, 800)
  }
  const absence = await sshRun(ev, `cleanup-post-absence-${Date.now()}`, freeze.host_alias,
    `if [ ! -e ${q(`${root}/${freeze.batch_id}`)} ] && [ ! -L ${q(`${root}/${freeze.batch_id}`)} ]; then echo REMOTE_ABSENT; else echo REMOTE_PRESENT; exit 4; fi`)
  const raw = (resultObj, extra = {}) => ({ id: resultObj.receipt.id ?? 'unknown', sha256: sha256File(join(ev, 'commands', `${resultObj.receipt.id}.json`)), exit_code: resultObj.code, ...extra })
  const run = ensureRun(ev, freeze.batch_id)
  const cleanup = {
    batch_id: freeze.batch_id, meter_stop_exit: meterStop.code, remote_exit: result.code,
    control_teardown_exit: controlExit, control_teardown_stdout: controlStdout,
    stdout: result.stdout.slice(0, 8000), stderr: result.stderr.slice(0, 4000),
    evidence_collected: evidenceVerified, evidence_manifest_sha256: manifestSha,
    download_cumulative_total: cumulative,
    final_candidate_revision: run.revisions?.r2 ?? null,
    post_removal_absent: absence.code === 0 && absence.stdout.includes('REMOTE_ABSENT'),
    raw_receipts: { meter_stop: raw(meterStop), meter_state: raw(meterRead), remote_remove: raw(result), post_removal: raw(absence, { absent: absence.code === 0 && absence.stdout.includes('REMOTE_ABSENT') }) },
    at: new Date().toISOString(),
    status: result.code === 0 && meterStop.code === 0 && absence.code === 0 && evidenceVerified && controlExit === 0 ? 'released' : 'cleanup_pending',
  }
  writeJsonAtomic(join(ev, 'output', 'cleanup.json'), cleanup)
  runEvent(ev, 'cleanup attempted with raw receipts and post-removal check', { exit: result.code, absent: cleanup.post_removal_absent })
  if (cleanup.status !== 'released') throw new Fail('remote cleanup could not be verified; see output/cleanup.json (status cleanup_pending)')
  return { released: true }
}

function cmdStatus(ev) {
  const run = readJson(join(ev, 'run.json'))
  const freeze = readJson(join(ev, 'plan-freeze.json'))
  process.stdout.write(canonical({
    batch_id: freeze.batch_id, status: run?.status, current_task: run?.current_task,
    revisions: run?.revisions, budgets: run?.budgets, history_tail: (run?.history ?? []).slice(-5),
  }))
}

// ---------------------------------------------------------------- internal metering proxy

export function startMeterProxy({ port = 0, statePath, maxBytes, seedBytes = 0, seedSha256 = null, log = () => {}, upstreamHost = REGISTRY_HOST, upstreamPort = 443 }) {
  let downloadBytes = Number(seedBytes)
  if (!Number.isSafeInteger(downloadBytes) || downloadBytes < 0) throw new Fail('meter seed is invalid; refusing to start')
  if (downloadBytes > Number(maxBytes)) throw new Fail(`meter seed ${downloadBytes} exceeds quota ${maxBytes}`)
  if (existsSync(statePath)) {
    let state
    try { state = JSON.parse(readFileSync(statePath, 'utf8')) } catch (error) {
      throw new Fail(`meter state at ${statePath} is corrupt; refusing to reset the budget: ${error.message}`)
    }
    if (typeof state.download_bytes !== 'number' || !Number.isFinite(state.download_bytes) || state.download_bytes < 0) {
      throw new Fail(`meter state at ${statePath} has no valid download_bytes; refusing to reset the budget`)
    }
    if (seedSha256 && state.seed_sha256 !== seedSha256) throw new Fail('meter state seed hash mismatch; refusing rebuild/restart')
    if (state.download_bytes < downloadBytes) throw new Fail(`meter state rollback: ${state.download_bytes} < frozen seed ${downloadBytes}`)
    downloadBytes = state.download_bytes
  } else if (downloadBytes > 0) {
    const initial = { download_bytes: downloadBytes, parent_bytes: downloadBytes, seed_sha256: seedSha256, updated_at: new Date().toISOString() }
    writeTextAtomic(statePath, JSON.stringify(initial))
  }
  if (downloadBytes > Number(maxBytes)) throw new Fail(`meter state ${downloadBytes} exceeds quota ${maxBytes}`)
  let dirty = false
  const sockets = new Set()
  const persist = () => {
    if (!dirty) return
    writeTextAtomic(statePath, JSON.stringify({ download_bytes: downloadBytes, cumulative_total: downloadBytes, parent_bytes: Number(seedBytes), seed_sha256: seedSha256, updated_at: new Date().toISOString() }))
    dirty = false
  }
  const persistTimer = setInterval(persist, 2000)
  const rejectTarget = (req, socket, reason) => {
    log(JSON.stringify({ at: new Date().toISOString(), event: 'rejected', target: req.url ?? req.headers?.host, reason }))
    if (socket.writable) socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
  }
  const server = http.createServer((req, res) => {
    const url = req.url ?? ''
    if (!url.startsWith(`http://${REGISTRY_HOST}/`)) { rejectTarget(req, res.socket, 'non-registry absolute-form request'); return }
    rejectTarget(req, res.socket, 'plain-http registry fetch is not allowed; use https')
  })
  server.on('connect', (req, socket, head) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    const target = req.url ?? ''
    const match = /^([^:]+):(\d+)$/.exec(target)
    const host = match?.[1]
    const portNumber = Number(match?.[2] ?? 0)
    if (host !== REGISTRY_HOST || portNumber !== 443) { rejectTarget(req, socket, 'non-registry CONNECT'); return }
    if (downloadBytes >= maxBytes) { rejectTarget(req, socket, 'download budget exhausted'); return }
    const upstream = net.connect(upstreamPort, upstreamHost)
    let counting = false
    upstream.on('connect', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head?.length) upstream.write(head)
      counting = true
    })
    const fail = error => {
      log(JSON.stringify({ at: new Date().toISOString(), event: 'upstream-error', target, reason: String(error) }))
      socket.destroy(); upstream.destroy()
    }
    upstream.on('error', fail)
    const killSwitch = () => {
      log(JSON.stringify({ at: new Date().toISOString(), event: 'budget-crossed-midstream', downloaded: downloadBytes }))
      socket.destroy(); upstream.destroy()
    }
    socket.on('error', () => { upstream.destroy() })
    socket.on('data', chunk => {
      downloadBytes += chunk.length; dirty = true; persist()
      if (downloadBytes > maxBytes) { killSwitch(); return }
      if (counting && !upstream.destroyed) upstream.write(chunk)
    })
    upstream.on('data', chunk => {
      downloadBytes += chunk.length; dirty = true; persist()
      if (downloadBytes > maxBytes) { killSwitch(); return }
      if (!socket.destroyed) socket.write(chunk)
    })
    const closeBoth = () => { socket.destroy(); upstream.destroy() }
    socket.on('close', closeBoth); upstream.on('close', closeBoth)
  })
  const listen = new Promise(resolvePromise => { server.listen(port, '127.0.0.1', () => resolvePromise(server.address().port)) })
  const shutdown = () => { clearInterval(persistTimer); persist(); server.close(); process.exit(0) }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
  return {
    listen, getState: () => ({ downloadBytes }),
    shutdownForTest: () => {
      clearInterval(persistTimer); persist()
      for (const socket of sockets) socket.destroy()
      return new Promise(resolvePromise => server.close(() => resolvePromise()))
    },
  }
}

// ---------------------------------------------------------------- main

async function main() {
  const argv = process.argv.slice(2)
  if (argv[0] === '--internal-meter-proxy') {
    const args = parseArgv(argv.slice(1), {
      '--state-path': { name: 'statePath' }, '--max-bytes': { name: 'maxBytes' }, '--port': { name: 'port' }, '--seed-bytes': { name: 'seedBytes' }, '--seed-sha256': { name: 'seedSha256' },
    })
    const { listen } = startMeterProxy({
      port: Number(args.port ?? 0), statePath: args.statePath, maxBytes: Number(args.maxBytes ?? DOWNLOAD_CAP_BYTES), seedBytes: Number(args.seedBytes ?? 0), seedSha256: args.seedSha256 ?? null,
      log: line => process.stdout.write(`${line}\n`),
    })
    const boundPort = await listen
    process.stdout.write(`METER_LISTENING ${boundPort}\n`)
    return
  }
  const verb = argv[0]
  if (verb === undefined || !VERBS.includes(verb)) die(2, `first argument must be one of: ${VERBS.join(' ')}`)
  const spec = {
    '--batch': { name: 'batch' }, '--stage': { name: 'stage' }, '--target': { name: 'target' }, '--action': { name: 'action' },
    '--plan': { name: 'planPath' }, '--authorization': { name: 'authorization' }, '--evidence': { name: 'evidence' },
  }
  let args
  try {
    args = parseArgv(argv.slice(1), spec)
  } catch (error) {
    die(2, error instanceof Fail ? error.message : String(error))
  }
  if (args.batch === undefined) die(2, '--batch is required')
  if (args.stage !== undefined) {
    const allowed = STAGE_PER_VERB[verb]
    if (allowed !== undefined && !allowed.includes(args.stage)) die(2, `--stage ${args.stage} not allowed for verb ${verb} (allowed: ${allowed.join('|')})`)
  }
  if (args.action !== undefined && verb === 'host' && !HOST_ACTIONS.includes(args.action)) die(2, 'host action must be start|stop|status')
  let ev
  try {
    ev = evidenceRoot(args.batch, args.evidence)
  } catch (error) {
    die(2, error instanceof Fail ? error.message : String(error))
  }
  if (verb !== 'freeze') ensureRun(ev, args.batch)
  // local evidence write budget (plan §4.3): every artifact this CLI writes into E is accounted;
  // initialized from an actual allocated-block scan so crash leftovers keep counting. The read-only
  // status verb performs no controlled writes and skips the ledger.
  if (verb !== 'status') { try { localBudgetInit(ev) } catch (error) { die(1, error instanceof Fail ? error.message : String(error)) } }
  // freeze rebuilds plan-freeze.json from its raw predecessor; the strict loader applies afterwards
  let freeze = null
  if (existsSync(join(ev, 'plan-freeze.json')) && verb !== 'freeze') freeze = loadFreeze(ev)
  switch (verb) {
    case 'freeze': {
      if (args.planPath === undefined || args.authorization === undefined) die(2, 'freeze requires --plan and --authorization')
      await cmdFreeze(ev, args)
      break
    }
    case 'preflight': await cmdPreflight(ev, freeze); break
    case 'parent-finalize': await cmdParentFinalize(ev, freeze); break
    case 'prepare': await cmdPrepare(ev, freeze); break
    case 'sync': await cmdSync(ev, freeze, args); break
    case 'resolve-lock':
      if (args.target === undefined) die(2, 'resolve-lock requires --target')
      await cmdResolveLock(ev, freeze, args)
      break
    case 'install': await cmdInstall(ev, freeze, args); break
    case 'host': await cmdHost(ev, freeze, args); break
    case 'verify': await cmdVerify(ev, freeze, args); break
    case 'gate': await cmdGate(ev, freeze, args); break
    case 'collect': await cmdCollect(ev, freeze); break
    case 'cleanup': await cmdCleanup(ev, freeze); break
    case 'status': cmdStatus(ev); break
    default: die(2, 'unreachable')
  }
}

const isDirectRun = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isDirectRun) {
  main().catch(error => {
    if (error instanceof Fail) die(1, error.message)
    die(1, `unexpected failure: ${error?.stack ?? String(error)}`)
  })
}
