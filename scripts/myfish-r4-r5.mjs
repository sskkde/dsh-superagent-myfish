#!/usr/bin/env node
/**
 * Bounded local R4/R5 evidence controller. This process never opens network/SSH
 * connections and never invokes product commands; it validates manifest-bound
 * local evidence, budgets, deadlines and exact cleanup paths only.
 */
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, readdirSync, renameSync, rmSync, statSync, statfsSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'

const RUN_RE = /^r4r5-\d{8}T\d{6}Z-[0-9a-f]{8}$/
const PHASES = Object.freeze(['preflight', 'contract', 'isolate', 'r4-real', 'r5-real', 'reconcile', 'cleanup'])
const IMPLEMENTATION_PHASES = new Set(['contract', 'isolate'])
const EXIT = Object.freeze({ ok: 0, usage: 2, realResourceMissing: 3, stopped: 4, integrity: 5, realExecutorUnavailable: 6 })
const CAPS = Object.freeze({
  download_bytes: 2_147_483_648,
  remote_volume: 8_589_934_592,
  control: 67_108_864,
  evidence: 1_073_741_824,
  physical_peak: 9_730_785_280,
  free_min: 3_221_225_472,
  available_min: 536_870_912,
  rss_stop: 2_147_483_648,
  ov_api: 500,
  ov_body_bytes: 2_097_152,
  ov_sources: 40,
  jev_requests: 40,
  generation: 100,
  embedding: 200,
  input_tokens: 500_000,
  output_tokens: 100_000,
  spend_usd: 20,
  qq_text_owner: 16,
  qq_text_group: 8,
  qq_file_attempts: 4,
  qq_file_bytes: 65_536,
})
const INHERITED_USED = Object.freeze({ download_bytes: 115_343_360 }) // Note only; not charged against the new-run cap.
const EXEMPT_DEADLINE_PHASES = new Set(['reconcile', 'cleanup'])

export class ControllerError extends Error {
  constructor(code, message, exitCode = EXIT.integrity) {
    super(message)
    this.name = 'ControllerError'
    this.code = code
    this.exitCode = exitCode
  }
}

const fail = (code, message, exitCode = EXIT.integrity) => { throw new ControllerError(code, message, exitCode) }
const nowIso = () => new Date().toISOString()
const finiteNonnegative = value => typeof value === 'number' && Number.isFinite(value) && value >= 0

function atomicWriteJson(filePath, value) {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  const tempPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`
  try {
    writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    chmodSync(tempPath, 0o600)
    renameSync(tempPath, filePath)
  } catch (error) {
    try { rmSync(tempPath, { force: true }) } catch { /* preserve the original failure */ }
    fail('ATOMIC_JSON_WRITE_FAILED', `could not atomically write ${basename(filePath)}`)
  }
}

function readJson(filePath, code = 'MANIFEST_INVALID') {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch {
    fail(code, code === 'MANIFEST_MISSING' ? 'manifest file is missing or unreadable' : 'JSON file is missing, unreadable, or malformed')
  }
}

/** Read and bind the manifest without creating evidence or ledger files. */
export function loadManifest(manifestPath, run) {
  if (typeof manifestPath !== 'string' || manifestPath.length === 0) fail('MANIFEST_MISSING', 'a manifest path is required', EXIT.integrity)
  if (typeof run !== 'string' || !RUN_RE.test(run)) fail('RUN_ID_INVALID', 'run id must match r4r5-YYYYMMDDTHHMMSSZ-<8hex>', EXIT.usage)
  const absoluteManifest = resolve(manifestPath)
  if (!existsSync(absoluteManifest)) fail('MANIFEST_MISSING', 'manifest file is missing or unreadable', EXIT.integrity)
  const manifest = readJson(absoluteManifest, 'MANIFEST_INVALID')
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) fail('MANIFEST_INVALID', 'manifest must be a JSON object')
  if (manifest.run_id !== run) fail('MANIFEST_RUN_MISMATCH', 'manifest run_id does not match --run', EXIT.usage)
  if (!manifest.target || typeof manifest.target !== 'object' || Array.isArray(manifest.target)) fail('MANIFEST_TARGET_INVALID', 'manifest target must be an object')
  if (typeof manifest.target.host !== 'string' || manifest.target.host.trim() === '') fail('MANIFEST_TARGET_INVALID', 'manifest target.host must be a non-empty string')
  if (manifest.target.isolated_root !== undefined && (!isAbsolute(manifest.target.isolated_root) || manifest.target.isolated_root.includes('\0'))) {
    fail('MANIFEST_TARGET_INVALID', 'target.isolated_root must be an absolute path')
  }
  if (manifest.real_resources !== undefined && !Array.isArray(manifest.real_resources)) fail('MANIFEST_INVALID', 'real_resources must be an array')
  if (manifest.cleanup !== undefined && (!manifest.cleanup || typeof manifest.cleanup !== 'object' || Array.isArray(manifest.cleanup))) {
    fail('MANIFEST_INVALID', 'cleanup must be an object')
  }
  validateTimeFields(manifest)
  return manifest
}

function validateTimeFields(manifest) {
  const parsed = {}
  for (const key of ['t0', 'deadline_impl', 'deadline_overall']) {
    const value = manifest[key]
    if (value === undefined || value === null || value === '') continue
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) fail('MANIFEST_TIME_INVALID', `${key} must be an ISO timestamp with an explicit UTC offset`)
    const ms = Date.parse(value)
    if (!Number.isFinite(ms)) fail('MANIFEST_TIME_INVALID', `${key} is not parseable`)
    parsed[key] = ms
  }
  if (Object.keys(parsed).some(key => key !== 't0') && parsed.t0 === undefined) fail('MANIFEST_TIME_INVALID', 'deadlines require t0')
  if (parsed.t0 !== undefined && parsed.deadline_impl !== undefined && parsed.deadline_impl < parsed.t0) fail('MANIFEST_TIME_INCONSISTENT', 'deadline_impl precedes t0')
  if (parsed.t0 !== undefined && parsed.deadline_overall !== undefined && parsed.deadline_overall < parsed.t0) fail('MANIFEST_TIME_INCONSISTENT', 'deadline_overall precedes t0')
  if (parsed.deadline_impl !== undefined && parsed.deadline_overall !== undefined && parsed.deadline_overall < parsed.deadline_impl) fail('MANIFEST_TIME_INCONSISTENT', 'deadline_overall precedes deadline_impl')
  return parsed
}

function normalizeNow(value) {
  if (value === undefined) return Date.now()
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  fail('NOW_INVALID', 'now must be a valid Date, epoch milliseconds, or parseable string')
}

/** Deadline policy: implementation cutoff applies only to contract/isolate; overall cutoff applies to all but reconcile/cleanup. */
export function checkDeadlines(manifest, phase, now = Date.now()) {
  if (!PHASES.includes(phase)) fail('PHASE_INVALID', 'phase is missing or unknown', EXIT.usage)
  const times = validateTimeFields(manifest)
  const current = normalizeNow(now)
  if (EXEMPT_DEADLINE_PHASES.has(phase)) return { allowed: true, exempt: true, times }
  if (times.t0 === undefined || times.deadline_impl === undefined || times.deadline_overall === undefined) {
    fail('DEADLINE_MISSING', 'a required deadline is missing; only reconcile/cleanup remain allowed', EXIT.stopped)
  }
  if (times.deadline_overall <= current) fail('DEADLINE_OVERALL_EXPIRED', 'deadline_overall has expired', EXIT.stopped)
  if (IMPLEMENTATION_PHASES.has(phase) && times.deadline_impl <= current) fail('DEADLINE_IMPL_EXPIRED', 'deadline_impl has expired for this implementation phase', EXIT.stopped)
  return { allowed: true, exempt: false, times }
}

function rejectSymlinkComponents(path, includeLeaf = true, label = 'path') {
  const absolute = resolve(path)
  const parts = absolute.split(sep).filter(Boolean)
  const limit = includeLeaf ? parts.length : Math.max(0, parts.length - 1)
  let cursor = sep
  for (let index = 0; index < limit; index += 1) {
    cursor = join(cursor, parts[index])
    let stats
    try { stats = lstatSync(cursor, { throwIfNoEntry: false }) } catch { fail('PATH_INSPECTION_FAILED', `could not inspect ${label}`) }
    if (stats?.isSymbolicLink()) fail('PATH_SYMLINK_REFUSED', `${label} contains a symlink component`)
  }
  return absolute
}

function initialLedger() {
  return {
    schema_version: '1.0',
    caps: { ...CAPS },
    used: Object.fromEntries(Object.keys(CAPS).map(metric => [metric, 0])),
    reservations: Object.fromEntries(Object.keys(CAPS).map(metric => [metric, []])),
    inherited_used: { ...INHERITED_USED },
    stop_latch: null,
    updated_at: nowIso(),
  }
}

function validateLedger(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || doc.schema_version !== '1.0') fail('COUNTERS_INVALID', 'counters.json schema is invalid')
  const capNames = Object.keys(CAPS)
  if (!doc.caps || typeof doc.caps !== 'object' || Array.isArray(doc.caps) || Object.keys(doc.caps).length !== capNames.length || capNames.some(metric => doc.caps[metric] !== CAPS[metric])) {
    fail('COUNTERS_INVALID', 'counters.json caps do not match the fixed policy')
  }
  for (const metric of Object.keys(CAPS)) {
    if (!finiteNonnegative(doc.used?.[metric])) fail('COUNTERS_INVALID', `counter ${metric} is invalid`)
    const rows = doc.reservations?.[metric]
    if (!Array.isArray(rows) || rows.some(row => !finiteNonnegative(row?.amount))) fail('COUNTERS_INVALID', `reservations for ${metric} are invalid`)
    if (doc.used[metric] + rows.reduce((sum, row) => sum + row.amount, 0) > CAPS[metric]) fail('COUNTERS_INVALID', `counter ${metric} exceeds its cap`)
  }
  if (doc.stop_latch !== null && doc.stop_latch !== undefined && (typeof doc.stop_latch.reason !== 'string' || typeof doc.stop_latch.at !== 'string')) {
    fail('COUNTERS_INVALID', 'stop_latch is malformed')
  }
  return doc
}

/** Create a persistent, atomic, fixed-cap ledger. settle(metric, actual) settles the oldest reservation. */
export function createLedger(root) {
  if (typeof root !== 'string' || root.length === 0) fail('ROOT_INVALID', 'ledger root is required', EXIT.usage)
  const absoluteRoot = rejectSymlinkComponents(resolve(root), true, 'ledger root')
  const countersPath = join(absoluteRoot, 'counters.json')
  const countersStat = lstatSync(countersPath, { throwIfNoEntry: false })
  if (countersStat?.isSymbolicLink()) fail('COUNTERS_INVALID', 'counters.json must not be a symlink')
  let doc
  if (countersStat) doc = validateLedger(readJson(countersPath, 'COUNTERS_INVALID'))
  else {
    mkdirSync(absoluteRoot, { recursive: true, mode: 0o700 })
    doc = initialLedger()
    atomicWriteJson(countersPath, doc)
  }
  const persist = () => {
    doc.updated_at = nowIso()
    atomicWriteJson(countersPath, doc)
  }
  const metricCheck = metric => {
    if (typeof metric !== 'string' || !Object.hasOwn(CAPS, metric)) fail('METRIC_INVALID', 'unknown budget metric')
  }
  const amountCheck = amount => {
    if (!finiteNonnegative(amount)) fail('AMOUNT_INVALID', 'budget amount must be finite and non-negative')
  }
  const totals = metric => doc.reservations[metric].reduce((sum, item) => sum + item.amount, 0)
  const remaining = metric => {
    if (metric !== undefined) {
      metricCheck(metric)
      return CAPS[metric] - doc.used[metric] - totals(metric)
    }
    return Object.fromEntries(Object.keys(CAPS).map(key => [key, CAPS[key] - doc.used[key] - totals(key)]))
  }
  const reserve = (metric, amount) => {
    metricCheck(metric); amountCheck(amount)
    if (amount > remaining(metric)) fail('BUDGET_EXCEEDED', `budget cap would be exceeded for ${metric}`)
    const reservation = { amount, at: nowIso() }
    doc.reservations[metric].push(reservation)
    persist()
    return { ...reservation }
  }
  const settle = (metric, amount) => {
    metricCheck(metric); amountCheck(amount)
    const reservation = doc.reservations[metric][0]
    if (!reservation) fail('RESERVATION_MISSING', `no outstanding reservation for ${metric}`)
    if (amount > reservation.amount) fail('SETTLEMENT_EXCEEDS_RESERVATION', `settlement exceeds the oldest reservation for ${metric}`)
    doc.reservations[metric].shift() // releases the unused part of this reservation
    doc.used[metric] += amount
    persist()
    return { metric, settled: amount, remaining: remaining(metric) }
  }
  const reconcile = () => {
    validateLedger(doc)
    return { used: { ...doc.used }, reserved: Object.fromEntries(Object.keys(CAPS).map(key => [key, totals(key)])), remaining: remaining(), stop_latch: doc.stop_latch ?? null }
  }
  const latchStop = (reason, at = nowIso()) => {
    if (typeof reason !== 'string' || reason.length === 0) fail('STOP_REASON_INVALID', 'stop latch reason is required')
    if (!doc.stop_latch) {
      doc.stop_latch = { reason, at }
      persist()
    }
    return { ...doc.stop_latch }
  }
  const snapshot = () => JSON.parse(JSON.stringify(doc))
  return { root: absoluteRoot, countersPath, reserve, settle, remaining, reconcile, latchStop, snapshot }
}

function existingFilesystemPath(path) {
  let cursor = resolve(path)
  while (!existsSync(cursor)) {
    const parent = dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  return cursor
}

function readMemAvailableBytes() {
  let text
  try { text = readFileSync('/proc/meminfo', 'utf8') } catch { fail('RESOURCE_SAMPLE_FAILED', 'cannot read /proc/meminfo') }
  const match = /^MemAvailable:\s+(\d+)\s+kB\s*$/m.exec(text)
  if (!match) fail('RESOURCE_SAMPLE_FAILED', 'MemAvailable is missing or malformed in /proc/meminfo')
  return Number(match[1]) * 1024
}

function realResourceSample(manifest, root) {
  const fsPath = rejectSymlinkComponents(manifest.target.isolated_root ?? root, true, 'manifest filesystem path')
  let free
  try {
    const stats = statfsSync(existingFilesystemPath(fsPath))
    free = Number(stats.bavail) * Number(stats.bsize)
  } catch { fail('RESOURCE_SAMPLE_FAILED', 'cannot sample the manifest filesystem with statfsSync') }
  return { memAvailableBytes: readMemAvailableBytes(), filesystemFreeBytes: free }
}

function validateSample(sample) {
  if (!sample || !finiteNonnegative(sample.memAvailableBytes) || !finiteNonnegative(sample.filesystemFreeBytes)) {
    fail('RESOURCE_SAMPLE_INVALID', 'sample requires finite non-negative memAvailableBytes and filesystemFreeBytes')
  }
  return sample
}

/** Evaluate real or injected resource samples and persist a durable stop latch when a guard fires. */
export function evaluateStop({ manifest, root, sample, now = Date.now() }) {
  validateTimeFields(manifest)
  const current = normalizeNow(now)
  const sampled = validateSample(sample ?? realResourceSample(manifest, root))
  const ledger = createLedger(root)
  const existing = ledger.snapshot().stop_latch
  if (existing) return { latched: true, stop_latch: existing, sample: sampled }

  const reasons = []
  const times = validateTimeFields(manifest)
  if (times.t0 === undefined || times.deadline_impl === undefined || times.deadline_overall === undefined) reasons.push('deadline_missing')
  else if (times.deadline_overall <= current) reasons.push('deadline_overall_expired')
  if (sampled.memAvailableBytes < CAPS.available_min) reasons.push('memavailable_below_536870912')
  if (sampled.filesystemFreeBytes < CAPS.free_min) reasons.push('filesystem_free_below_3221225472')
  if (!reasons.length) return { latched: false, stop_latch: null, sample: sampled }
  const stopLatch = ledger.latchStop(reasons.join(','), new Date(current).toISOString())
  return { latched: true, stop_latch: stopLatch, sample: sampled }
}

function getRoot(manifest, run, override) {
  if (override !== undefined) return resolve(override)
  if (manifest.target.isolated_root !== undefined) return resolve(manifest.target.isolated_root)
  return resolve('.verification', 'r4-r5', run)
}

function isWithin(root, candidate) {
  const rel = relative(root, candidate)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

/** Cleanup targets are exact, absolute, run-bound entries; no globbing or computed parents. */
export function validateCleanupPaths(paths, isolatedRoot, run) {
  if (!Array.isArray(paths)) fail('CLEANUP_PATHS_INVALID', 'cleanup.paths must be an array')
  if (typeof isolatedRoot !== 'string' || !isAbsolute(isolatedRoot)) fail('CLEANUP_ROOT_INVALID', 'target.isolated_root must be absolute for cleanup')
  if (typeof run !== 'string' || !RUN_RE.test(run)) fail('RUN_ID_INVALID', 'run id is invalid', EXIT.usage)
  const root = rejectSymlinkComponents(resolve(isolatedRoot), true, 'isolated_root')
  const validated = []
  for (const raw of paths) {
    if (typeof raw !== 'string' || !isAbsolute(raw) || raw.includes('\0') || raw.includes('\n') || raw.includes('\r')) {
      fail('CLEANUP_PATH_INVALID', 'each cleanup path must be a plain absolute path')
    }
    const target = resolve(raw)
    if (!isWithin(root, target)) fail('CLEANUP_PATH_OUTSIDE', 'cleanup path escapes target.isolated_root')
    if (!target.includes(run)) fail('CLEANUP_PATH_RUN_MISMATCH', 'cleanup path must contain the RUN_ID')
    rejectSymlinkComponents(target, target === root, 'cleanup path ancestor')
    validated.push(target)
  }
  return validated
}

function repoRoots(manifest) {
  const roots = []
  const addRoot = value => {
    if (typeof value === 'string') roots.push(value)
    else if (value && typeof value === 'object' && !Array.isArray(value)) {
      const root = value.root ?? value.path ?? value.repo_root
      if (typeof root === 'string') roots.push(root)
    }
  }
  for (const key of ['repo_root', 'root', 'source_root', 'candidate_root']) addRoot(manifest[key])
  const repos = manifest.repo_roots ?? manifest.repos
  if (Array.isArray(repos)) repos.forEach(addRoot)
  else if (repos && typeof repos === 'object') Object.values(repos).forEach(addRoot)
  return roots.filter(path => isAbsolute(path))
}

function scopeRows(manifest, kind) {
  const scope = manifest[`${kind}_scope`] ?? manifest.scope?.[kind]
  const list = manifest[`${kind}_paths`] ?? manifest[`${kind}_files`]
  const rows = []
  const rootCandidates = [...repoRoots(manifest)]
  const addScope = value => {
    if (value === undefined || value === null) return
    if (typeof value === 'string') {
      rows.push({ path: value, root: undefined })
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string') rows.push({ path: item, root: undefined })
        else if (item && typeof item === 'object') rows.push({ path: item.path ?? item.file, root: item.root ?? item.repo_root, repo: item.repo })
        else fail('SCOPE_INVALID', `${kind}_scope contains an invalid entry`)
      }
      return
    }
    if (typeof value !== 'object') fail('SCOPE_INVALID', `${kind}_scope has an invalid shape`)
    const localRoot = value.root ?? value.repo_root ?? value.path_root
    if (typeof localRoot === 'string') rootCandidates.push(localRoot)
    const entries = value.paths ?? value.files ?? value.allowed_paths ?? value.allowed_files
    if (entries !== undefined) {
      if (!Array.isArray(entries)) fail('SCOPE_INVALID', `${kind}_scope paths/files must be an array`)
      for (const item of entries) {
        if (typeof item === 'string') rows.push({ path: item, root: localRoot })
        else if (item && typeof item === 'object') rows.push({ path: item.path ?? item.file, root: item.root ?? item.repo_root ?? localRoot, repo: item.repo })
        else fail('SCOPE_INVALID', `${kind}_scope contains an invalid entry`)
      }
      return
    }
    // Also accept { repoName: [relative paths] } maps when each repo is bound in repo_roots.
    for (const [repo, repoEntries] of Object.entries(value)) {
      if (['root', 'repo_root', 'path_root'].includes(repo)) continue
      const boundRoot = typeof manifest.repo_roots?.[repo] === 'string' ? manifest.repo_roots[repo] : undefined
      const entriesList = Array.isArray(repoEntries) ? repoEntries : repoEntries?.paths ?? repoEntries?.files
      const entryRoot = repoEntries?.root ?? repoEntries?.repo_root ?? boundRoot
      if (!Array.isArray(entriesList)) fail('SCOPE_INVALID', `${kind}_scope repo entries must be arrays`)
      for (const item of entriesList) rows.push(typeof item === 'string' ? { path: item, root: entryRoot, repo } : { path: item?.path ?? item?.file, root: item?.root ?? item?.repo_root ?? entryRoot, repo })
    }
  }
  addScope(scope)
  addScope(list)
  for (const row of rows) {
    if (row.root === undefined && row.repo && manifest.repo_roots && typeof manifest.repo_roots[row.repo] === 'string') row.root = manifest.repo_roots[row.repo]
    if (row.root === undefined) {
      const abs = typeof row.path === 'string' && isAbsolute(row.path) ? resolve(row.path) : undefined
      const matches = rootCandidates.filter(candidate => abs && isWithin(resolve(candidate), abs))
      if (matches.length) row.root = matches.sort((a, b) => b.length - a.length)[0]
      else if (rootCandidates.length === 1) row.root = rootCandidates[0]
    }
  }
  return rows
}

/** Validate every candidate/source path, its scope root, existence and realpath containment. */
export function validateCandidateSourceScope(manifest) {
  const checked = []
  for (const kind of ['candidate', 'source']) {
    for (const row of scopeRows(manifest, kind)) {
      if (typeof row.path !== 'string' || row.path.length === 0 || row.path.includes('\0')) fail('SCOPE_INVALID', `${kind} scope has an empty or invalid path`)
      if (typeof row.root !== 'string' || !isAbsolute(row.root)) fail('SCOPE_ROOT_MISSING', `${kind} scope path is missing an absolute repo/root binding`)
      const root = resolve(row.root)
      const candidate = isAbsolute(row.path) ? resolve(row.path) : resolve(root, row.path)
      if (!isWithin(root, candidate)) fail('SCOPE_PATH_OUTSIDE', `${kind} path escapes its declared root`)
      if (!existsSync(root) || !existsSync(candidate)) fail('SCOPE_PATH_MISSING', `${kind} scope root or listed path does not exist`)
      let rootReal; let candidateReal
      try { rootReal = realpathSync(root); candidateReal = realpathSync(candidate) } catch { fail('SCOPE_PATH_MISSING', `${kind} scope root or listed path cannot be resolved`) }
      if (!isWithin(rootReal, candidateReal)) fail('SCOPE_SYMLINK_ESCAPE', `${kind} path resolves outside its declared root`)
      checked.push({ kind, root, path: candidate })
    }
  }
  return checked
}

function appendStep(root, record) {
  const safeRoot = rejectSymlinkComponents(root, true, 'evidence root')
  const filePath = join(safeRoot, 'steps.jsonl')
  mkdirSync(safeRoot, { recursive: true, mode: 0o700 })
  const existing = lstatSync(filePath, { throwIfNoEntry: false })
  if (existing?.isSymbolicLink()) fail('STEP_LOG_INVALID', 'steps.jsonl must not be a symlink')
  appendFileSync(filePath, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 })
  chmodSync(filePath, 0o600)
}

function listEvLogs(root) {
  const ev = join(root, 'ev')
  if (!existsSync(ev)) return []
  const evStat = lstatSync(ev)
  if (evStat.isSymbolicLink()) fail('EVIDENCE_SYMLINK', 'ev evidence root must not be a symlink')
  if (!evStat.isDirectory()) return []
  const found = []
  const walk = dir => {
    for (const name of readFileNames(dir)) {
      const path = join(dir, name)
      const stat = lstatSync(path)
      if (stat.isSymbolicLink()) fail('EVIDENCE_SYMLINK', 'ev evidence contains a symlink')
      if (stat.isDirectory()) walk(path)
      else if (stat.isFile() && /\.(?:log|jsonl)$/i.test(name)) found.push(path)
    }
  }
  walk(ev)
  return found
}

function readFileNames(dir) {
  try { return readdirSync(dir) } catch { fail('EVIDENCE_READ_FAILED', 'could not enumerate ev evidence') }
}

function validateAuthorization(path, run, phase) {
  if (typeof path !== 'string' || path.length === 0 || !existsSync(resolve(path))) fail('AUTHORIZATION_MISSING', 'real phase requires --authorization <file>', EXIT.usage)
  const doc = readJson(resolve(path), 'AUTHORIZATION_INVALID')
  const auth = doc?.authorization && typeof doc.authorization === 'object' ? doc.authorization : doc
  if (auth?.run_id !== run) fail('AUTHORIZATION_RUN_MISMATCH', 'authorization run_id does not match --run', EXIT.usage)
  const scope = auth?.scope
  const covered = scope === phase || (Array.isArray(scope) && scope.includes(phase)) || (scope && typeof scope === 'object' && Array.isArray(scope.phases) && scope.phases.includes(phase))
  if (!covered) fail('AUTHORIZATION_SCOPE_MISMATCH', 'authorization scope does not cover this real phase', EXIT.usage)
  return { run_id: run, phase }
}

function stepRecord(run, phase, status, details = {}) {
  return { run_id: run, phase, at: nowIso(), status, ...details }
}

/** Run a single local phase. No network, SSH, shell or product test execution is reachable here. */
export function runPhase({ phase, run, manifestPath, root: rootOverride, execute = false, authorizationPath, now = Date.now(), sample } = {}) {
  if (typeof phase !== 'string' || !PHASES.includes(phase)) fail('PHASE_INVALID', 'phase is missing or unknown', EXIT.usage)
  if (typeof run !== 'string' || !RUN_RE.test(run)) fail('RUN_ID_INVALID', 'run id must match r4r5-YYYYMMDDTHHMMSSZ-<8hex>', EXIT.usage)
  if (typeof execute !== 'boolean') fail('EXECUTE_INVALID', '--execute must be boolean', EXIT.usage)
  const defaultManifest = resolve('.verification', 'r4-r5', run, 'manifest.json')
  const manifest = loadManifest(manifestPath ?? defaultManifest, run)
  const root = getRoot(manifest, run, rootOverride)
  const timestamp = normalizeNow(now)

  // Complete all path and authorization binding checks before creating counters/steps or removing anything.
  const cleanupPaths = phase === 'cleanup'
    ? validateCleanupPaths(manifest.cleanup?.paths, manifest.target.isolated_root, run)
    : undefined
  const scopePaths = phase === 'contract' ? validateCandidateSourceScope(manifest) : undefined
  if (phase === 'r4-real' || phase === 'r5-real') {
    if ((manifest.real_resources ?? []).length > 0) validateAuthorization(authorizationPath, run, phase)
  }

  const stop = evaluateStop({ manifest, root, sample, now: timestamp })
  const ledger = createLedger(root)
  if (stop.latched && !EXEMPT_DEADLINE_PHASES.has(phase)) fail('STOP_LATCHED', `stop latch active: ${stop.stop_latch.reason}`, EXIT.stopped)
  checkDeadlines(manifest, phase, timestamp)
  if (ledger.snapshot().stop_latch && !EXEMPT_DEADLINE_PHASES.has(phase)) fail('STOP_LATCHED', `stop latch active: ${ledger.snapshot().stop_latch.reason}`, EXIT.stopped)

  let record
  if (phase === 'preflight') {
    record = stepRecord(run, phase, 'PREFLIGHT_RECORDED', { local_checks: { deadline_valid: true, stop_latch: ledger.snapshot().stop_latch ?? null } })
  } else if (phase === 'contract') {
    record = stepRecord(run, phase, 'CONTRACT_VALIDATED', { candidate_source_paths_checked: scopePaths.length })
  } else if (phase === 'isolate') {
    const logs = listEvLogs(root)
    if (!logs.length) fail('ISOLATION_EVIDENCE_MISSING', 'root/ev must exist and contain at least one .log or .jsonl file')
    const count = manifest.candidate_files_count_rev2
    if (count !== undefined && (!Number.isInteger(count) || count <= 0)) fail('CANDIDATE_COUNT_INVALID', 'candidate_files_count_rev2 must be a positive integer when present')
    record = stepRecord(run, phase, 'ISOLATION_EVIDENCE_PRESENT', { ev_logs: logs.length, candidate_files_count_rev2: count ?? null })
  } else if (phase === 'r4-real' || phase === 'r5-real') {
    const resources = manifest.real_resources ?? []
    if (!resources.length) {
      record = stepRecord(run, phase, 'REAL_RESOURCE_NOT_CONFIGURED', { exit_code: EXIT.realResourceMissing })
      appendStep(root, record)
      return { ...record, exitCode: EXIT.realResourceMissing }
    }
    // A recorded authorization is not a real run. Return nonzero so shell callers cannot mistake it for success.
    const exitCode = EXIT.realExecutorUnavailable
    record = stepRecord(run, phase, 'NOT_RUN_EXTERNAL_EXECUTOR_UNAVAILABLE', {
      real_resources_configured: resources.length, authorization_verified: true, exit_code: exitCode,
    })
    appendStep(root, record)
    return { ...record, exitCode }
  } else if (phase === 'reconcile') {
    record = stepRecord(run, phase, 'RECONCILED', { ledger: ledger.reconcile() })
  } else {
    const at = new Date(timestamp).toISOString()
    const results = cleanupPaths.map(path => {
      if (!execute) return { path, status: 'pending', reason: 'dry_run' }
      // Retain the manifest root and evidence root so counters/steps/receipt remain available.
      if (path === resolve(manifest.target.isolated_root) || isWithin(path, root)) return { path, status: 'failed', reason: 'evidence_root_retained', pending: true }
      try {
        if (!existsSync(path)) return { path, status: 'done', reason: 'already_absent' }
        const stat = lstatSync(path)
        if (stat.isDirectory() && !stat.isSymbolicLink()) rmSync(path, { recursive: true, force: false })
        else if (stat.isFile() || stat.isSymbolicLink()) rmSync(path, { force: false })
        else return { path, status: 'failed', reason: 'unsupported_file_type', pending: true }
        return { path, status: 'done' }
      } catch { return { path, status: 'failed', reason: 'remove_failed', pending: true } }
    })
    const released = execute && results.every(item => item.status === 'done')
    const cleanup = { run_id: run, at, execute, status: released ? 'done' : 'pending', paths: results, released }
    atomicWriteJson(join(root, 'cleanup.json'), cleanup)
    record = stepRecord(run, phase, cleanup.status.toUpperCase(), { released, paths: results.length })
    appendStep(root, record)
    return { ...cleanup, exitCode: results.some(item => item.status === 'failed') ? EXIT.integrity : EXIT.ok }
  }
  appendStep(root, record)
  return { ...record, exitCode: EXIT.ok }
}

const USAGE = 'usage: myfish-r4-r5.mjs --phase preflight|contract|isolate|r4-real|r5-real|reconcile|cleanup --run <RUN_ID> [--manifest <path>] [--root <dir>] [--execute] [--authorization <file>]'

export function main(argv) {
  let values
  try {
    ({ values } = parseArgs({ args: argv, options: {
      phase: { type: 'string' }, run: { type: 'string' }, manifest: { type: 'string' }, root: { type: 'string' },
      execute: { type: 'boolean' }, authorization: { type: 'string' },
    }, strict: true }))
  } catch {
    fail('CLI_INVALID', USAGE, EXIT.usage)
  }
  if (!values.phase || !PHASES.includes(values.phase)) fail('PHASE_INVALID', `phase is missing or unknown; ${USAGE}`, EXIT.usage)
  if (!values.run || !RUN_RE.test(values.run)) fail('RUN_ID_INVALID', `run id is missing or invalid; ${USAGE}`, EXIT.usage)
  if (values.execute && values.phase !== 'cleanup') fail('EXECUTE_PHASE_INVALID', '--execute is only valid for cleanup', EXIT.usage)
  return runPhase({ phase: values.phase, run: values.run, manifestPath: values.manifest, root: values.root, execute: values.execute === true, authorizationPath: values.authorization })
}

const isDirectRun = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isDirectRun) {
  try {
    const result = main(process.argv.slice(2))
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    process.exitCode = result.exitCode ?? EXIT.ok
  } catch (error) {
    const code = error instanceof ControllerError ? error.code : 'INTERNAL_ERROR'
    const exitCode = error instanceof ControllerError ? error.exitCode : EXIT.integrity
    process.stderr.write(`myfish-r4-r5: ${code}: ${error instanceof Error ? error.message : 'operation failed'}\n`)
    process.exitCode = exitCode
  }
}

export { CAPS, EXIT, INHERITED_USED, PHASES, RUN_RE, isDirectRun }
