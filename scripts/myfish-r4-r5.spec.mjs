import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CAPS, ControllerError, checkDeadlines, createLedger, evaluateStop, loadManifest, main, runPhase, validateCleanupPaths } from './myfish-r4-r5.mjs'

const RUN = 'r4r5-20990101T010203Z-a1b2c3d4'
const HEALTHY = { memAvailableBytes: 2_147_483_648, filesystemFreeBytes: 10_737_418_240 }

function fixture(t, overrides = {}) {
  const temp = mkdtempSync(join(tmpdir(), 'myfish-r4-r5-spec-'))
  const isolatedRoot = join(temp, 'isolated-root')
  mkdirSync(isolatedRoot, { recursive: true, mode: 0o700 })
  const manifestPath = join(temp, 'manifest.json')
  const manifest = {
    run_id: RUN,
    t0: '2099-01-01T00:00:00.000Z',
    deadline_impl: '2099-01-08T00:00:00.000Z',
    deadline_overall: '2099-01-15T00:00:00.000Z',
    target: { host: 'synthetic.invalid', isolated_root: isolatedRoot },
    real_resources: [],
    cleanup: { paths: [] },
    ...overrides,
  }
  writeFileSync(manifestPath, JSON.stringify(manifest), { mode: 0o600 })
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  return { temp, isolatedRoot, manifestPath, manifest }
}

function expectControllerError(fn, code, exitCode) {
  assert.throws(fn, error => error instanceof ControllerError && error.code === code && (exitCode === undefined || error.exitCode === exitCode))
}

test('unknown phase is rejected before any evidence side effect', t => {
  const f = fixture(t)
  const root = join(f.temp, 'no-side-effects')
  expectControllerError(() => main(['--phase', 'unknown', '--run', RUN, '--manifest', f.manifestPath, '--root', root]), 'PHASE_INVALID', 2)
  assert.equal(existsSync(root), false)
})

test('bad run id is rejected before reading or creating evidence', t => {
  const f = fixture(t)
  const root = join(f.temp, 'no-side-effects')
  expectControllerError(() => runPhase({ phase: 'preflight', run: 'r4r5-bad', manifestPath: f.manifestPath, root, sample: HEALTHY }), 'RUN_ID_INVALID', 2)
  assert.equal(existsSync(root), false)
})

test('manifest/run mismatch is rejected without creating the ledger', t => {
  const f = fixture(t)
  const other = 'r4r5-20990101T010203Z-ffffffff'
  const root = join(f.temp, 'no-side-effects')
  expectControllerError(() => loadManifest(f.manifestPath, other), 'MANIFEST_RUN_MISMATCH', 2)
  assert.equal(existsSync(root), false)
})

test('expired implementation deadline refuses contract phase', t => {
  const f = fixture(t, { t0: '1999-01-01T00:00:00Z', deadline_impl: '2000-01-02T00:00:00Z', deadline_overall: '2099-01-15T00:00:00Z' })
  expectControllerError(() => runPhase({ phase: 'contract', run: RUN, manifestPath: f.manifestPath, now: '2050-01-01T00:00:00Z', sample: HEALTHY }), 'DEADLINE_IMPL_EXPIRED', 4)
  assert.equal(existsSync(join(f.isolatedRoot, 'steps.jsonl')), false)
})

test('expired overall deadline latches and refuses non-reconcile phases', t => {
  const f = fixture(t, { t0: '1990-01-01T00:00:00Z', deadline_impl: '1999-01-02T00:00:00Z', deadline_overall: '2000-01-03T00:00:00Z' })
  expectControllerError(() => runPhase({ phase: 'preflight', run: RUN, manifestPath: f.manifestPath, now: '2050-01-01T00:00:00Z', sample: HEALTHY }), 'STOP_LATCHED', 4)
  const counters = JSON.parse(readFileSync(join(f.isolatedRoot, 'counters.json'), 'utf8'))
  assert.match(counters.stop_latch.reason, /deadline_overall_expired/)
})

test('reserve refuses amounts above the fixed cap', t => {
  const f = fixture(t)
  const ledger = createLedger(f.isolatedRoot)
  expectControllerError(() => ledger.reserve('ov_api', CAPS.ov_api + 1), 'BUDGET_EXCEEDED', 5)
  assert.equal(ledger.remaining('ov_api'), CAPS.ov_api)
})

test('settle commits actual usage and reconcile reports remaining reservations', t => {
  const f = fixture(t)
  const ledger = createLedger(f.isolatedRoot)
  ledger.reserve('ov_api', 100)
  ledger.reserve('input_tokens', 500)
  const result = ledger.settle('ov_api', 60)
  assert.equal(result.remaining, CAPS.ov_api - 60)
  const reconciled = ledger.reconcile()
  assert.equal(reconciled.used.ov_api, 60)
  assert.equal(reconciled.reserved.ov_api, 0)
  assert.equal(reconciled.reserved.input_tokens, 500)
  assert.equal(reconciled.remaining.input_tokens, CAPS.input_tokens - 500)
})

test('injected low-memory sample persists a stop latch without faking procfs', t => {
  const f = fixture(t)
  const result = evaluateStop({ manifest: f.manifest, root: f.isolatedRoot,
    sample: { memAvailableBytes: 536_870_911, filesystemFreeBytes: 10_737_418_240 }, now: '2099-01-02T00:00:00Z' })
  assert.equal(result.latched, true)
  assert.match(result.stop_latch.reason, /memavailable_below_536870912/)
  assert.equal(JSON.parse(readFileSync(join(f.isolatedRoot, 'counters.json'), 'utf8')).stop_latch.at, '2099-01-02T00:00:00.000Z')
})

test('stop latch blocks implementation phases but permits reconcile', t => {
  const f = fixture(t)
  evaluateStop({ manifest: f.manifest, root: f.isolatedRoot,
    sample: { memAvailableBytes: 1, filesystemFreeBytes: 10_737_418_240 }, now: '2099-01-02T00:00:00Z' })
  expectControllerError(() => runPhase({ phase: 'contract', run: RUN, manifestPath: f.manifestPath, sample: HEALTHY }), 'STOP_LATCHED', 4)
  const result = runPhase({ phase: 'reconcile', run: RUN, manifestPath: f.manifestPath, sample: HEALTHY })
  assert.equal(result.status, 'RECONCILED')
  assert.equal(result.ledger.stop_latch.reason.includes('memavailable_below_536870912'), true)
})

test('real phase without configured resources records refusal and returns code 3', t => {
  const f = fixture(t)
  const result = runPhase({ phase: 'r4-real', run: RUN, manifestPath: f.manifestPath, sample: HEALTHY })
  assert.equal(result.status, 'REAL_RESOURCE_NOT_CONFIGURED')
  assert.equal(result.exitCode, 3)
  const steps = readFileSync(join(f.isolatedRoot, 'steps.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(steps.at(-1).status, 'REAL_RESOURCE_NOT_CONFIGURED')
})

for (const phase of ['r4-real', 'r5-real']) {
  test(`${phase} with a scoped authorization is still nonzero when there is no executor`, t => {
    const f = fixture(t, { real_resources: [{ name: 'fixture' }] })
    const authorizationPath = join(f.temp, 'authorization.json')
    writeFileSync(authorizationPath, JSON.stringify({ run_id: RUN, scope: phase }), { mode: 0o600 })
    const result = runPhase({ phase, run: RUN, manifestPath: f.manifestPath, authorizationPath, sample: HEALTHY })
    assert.equal(result.exitCode, 6)
    assert.equal(result.status, 'NOT_RUN_EXTERNAL_EXECUTOR_UNAVAILABLE')
    const steps = readFileSync(join(f.isolatedRoot, 'steps.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
    assert.equal(steps.length, 1)
    assert.equal(steps[0].exit_code, 6)
    assert.equal(steps[0].status, result.status)
  })
}

test('cleanup path escapes and paths without the run id are refused', t => {
  const f = fixture(t)
  expectControllerError(() => validateCleanupPaths([join(f.temp, 'outside')], f.isolatedRoot, RUN), 'CLEANUP_PATH_OUTSIDE', 5)
  expectControllerError(() => validateCleanupPaths([join(f.isolatedRoot, 'plain-dir')], f.isolatedRoot, RUN), 'CLEANUP_PATH_RUN_MISMATCH', 5)
})

test('cleanup dry-run writes pending receipt and removes nothing', t => {
  const f = fixture(t)
  const target = join(f.isolatedRoot, `artifact-${RUN}.log`)
  writeFileSync(target, 'retain me')
  f.manifest.cleanup.paths = [target]
  writeFileSync(f.manifestPath, JSON.stringify(f.manifest))
  const result = runPhase({ phase: 'cleanup', run: RUN, manifestPath: f.manifestPath, sample: HEALTHY })
  assert.equal(result.status, 'pending')
  assert.equal(result.released, false)
  assert.equal(result.paths[0].status, 'pending')
  assert.equal(existsSync(target), true)
  assert.equal(JSON.parse(readFileSync(join(f.isolatedRoot, 'cleanup.json'), 'utf8')).execute, false)
})

test('cleanup execute removes only the listed exact path', t => {
  const f = fixture(t)
  const selected = join(f.isolatedRoot, `selected-${RUN}`)
  const untouched = join(f.isolatedRoot, `untouched-${RUN}`)
  mkdirSync(selected); writeFileSync(join(selected, 'item.log'), 'remove')
  writeFileSync(untouched, 'keep')
  f.manifest.cleanup.paths = [selected]
  writeFileSync(f.manifestPath, JSON.stringify(f.manifest))
  const result = runPhase({ phase: 'cleanup', run: RUN, manifestPath: f.manifestPath, execute: true, sample: HEALTHY })
  assert.equal(result.released, true)
  assert.equal(existsSync(selected), false)
  assert.equal(existsSync(untouched), true)
})

test('atomic counters file is readable valid JSON with mode 0600 and inherited note', t => {
  const f = fixture(t)
  const ledger = createLedger(f.isolatedRoot)
  const doc = JSON.parse(readFileSync(ledger.countersPath, 'utf8'))
  assert.equal(doc.caps.download_bytes, 2_147_483_648)
  assert.equal(doc.inherited_used.download_bytes, 115_343_360)
  assert.equal(statSync(ledger.countersPath).mode & 0o777, 0o600)
  assert.deepEqual(ledger.remaining('download_bytes'), CAPS.download_bytes)
})

test('missing deadlines are rejected except reconcile and cleanup', t => {
  const f = fixture(t, { deadline_impl: undefined })
  assert.throws(() => checkDeadlines(f.manifest, 'preflight', '2099-01-02T00:00:00Z'), error => error.code === 'DEADLINE_MISSING')
  assert.equal(checkDeadlines(f.manifest, 'reconcile', '2099-01-02T00:00:00Z').allowed, true)
})
