#!/usr/bin/env node
/**
 * myfish-r1-r2.spec.mjs — guard-rail self tests for the R1/R2 orchestration tool.
 * Pure synthetic: no SSH, no network beyond loopback (the meter proxy test tunnels to a
 * local fake upstream), no product code loaded. Run: node --test scripts/myfish-r1-r2.spec.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readlinkSync, existsSync, rmSync, symlinkSync, openSync, closeSync, unlinkSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import http from 'node:http'
import net from 'node:net'
import { buildManifest, manifestHash, budgetCheckpoint, generateLock, LOCK_GOLDEN_INPUT, LOCK_GOLDEN, relocateSaLinks, deriveGate, startMeterProxy, parseDfAvailable, parseFreeAvailableMib, vitestFailureFingerprint, qqControlFingerprint, compareFingerprint, loadBaselineFingerprint, stageReceiptProblem, REQUIRED_ASSERTION_IDS, REQUIRED_ASSERTION_FILES, fullVitestClaimProblem, assertionBindingProblems, receiptStageOf, loadParentSeed, initializeDownloadState, durableDownloadTotal, reconcileDownloadTotal, diskReservationProblem, buildEvidenceManifest, evidenceManifestProblems, cleanupReceiptProblems, resourceGuardProblems, verifyCleanupRawReceipts, hashTree, reuseDecision, guardLatchProblems, preflightProblems, localBudgetInit, localBudgetReserveFor, writeTextAtomic, parseDiskStatus, parseCollectInventory, priorInstallStep, requiredSdkPackages, requiredWorkspaceDeps, toolBindingProblems, toolReceiptProblems, currentToolScripts, publishDoneAtomic, acceptHostChainDone, classifyHostRegisterFailure, hostChainStopDecision, PARENT_BATCH_ID, PARENT_DOWNLOAD_BYTES } from './myfish-r1-r2.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ENV_SH = join(HERE, 'myfish-remote-env.sh')
const CLI = join(HERE, 'myfish-r1-r2.mjs')

function tmp(label) {
  return mkdtempSync(join(tmpdir(), `myfish-spec-${label}-`))
}
const openSyncForSpec = path => openSync(path, 'r')
const closeSpec = fd => closeSync(fd)
const unlinkSpec = path => unlinkSync(path)

// ---------------------------------------------------------------- argv + policy validation

test('cli rejects unknown verbs and flags', () => {
  const missing = spawnSync('/usr/bin/node', [CLI, 'selfdestruct', '--batch', 'u-20261110T000000Z-00000000'])
  assert.equal(missing.status, 2)
  const unknownFlag = spawnSync('/usr/bin/node', [CLI, 'status', '--batch', 'u-20261110T000000Z-00000000', '--exploit', 'x'])
  assert.equal(unknownFlag.status, 2)
  const noValue = spawnSync('/usr/bin/node', [CLI, 'status', '--batch'])
  assert.equal(noValue.status, 2)
})

test('cli rejects malformed batch ids before touching the filesystem', () => {
  const bad = spawnSync('/usr/bin/node', [CLI, 'status', '--batch', '../escape'])
  assert.equal(bad.status, 2)
  const traversal = spawnSync('/usr/bin/node', [CLI, 'status', '--batch', 'u-20261110T000000Z-00000000', '--evidence', '/etc'])
  assert.equal(traversal.status, 2)
})

test('cli enforces per-verb stage whitelist and host action enum', () => {
  const badInstall = spawnSync('/usr/bin/node', [CLI, 'install', '--batch', 'u-20261110T000000Z-00000000', '--stage', 'closure'])
  assert.equal(badInstall.status, 2)
  const injection = spawnSync('/usr/bin/node', [CLI, 'host', '--batch', 'u-20261110T000000Z-00000000', '--stage', 'r1; touch /tmp/pwned', '--action', 'start'])
  assert.equal(injection.status, 2)
  const badAction = spawnSync('/usr/bin/node', [CLI, 'host', '--batch', 'u-20261110T000000Z-00000000', '--stage', 'r1', '--action', 'reap-all'])
  assert.equal(badAction.status, 2)
  assert.equal(existsSync('/tmp/pwned'), false)
})

// ---------------------------------------------------------------- manifests

test('manifest records files, refuses secret files, records symlinks without following them', () => {
  const root = tmp('manifest')
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'src', 'a.ts'), 'export {}\n')
  assert.throws(() => {
    writeFileSync(join(root, '.npmrc'), 'token=x')
    buildManifest(root)
  }, /secret/)
  rmSync(join(root, '.npmrc'))
  symlinkSync('/etc/passwd', join(root, 'danger-link'))
  const manifest = buildManifest(root)
  assert.equal(manifest.files.filter(entry => entry.link).length, 1)
  assert.equal(manifestHash(manifest), manifestHash(buildManifest(root)))
  rmSync(root, { recursive: true, force: true })
})

// ---------------------------------------------------------------- budget ledger

test('resource parsers read the correct columns from pinned real output', () => {
  assert.equal(parseDfAvailable('/dev/vda3 42949672960 18248400000 5307465728 44% /'), 5307465728)
  assert.equal(parseDfAvailable('overlay 42949672960 18248400000 5307465728 44% /'), 5307465728)
  assert.throws(() => parseDfAvailable('/dev/sda1 42949672960 18248400000'), /unparsable df/)
  assert.throws(() => parseDfAvailable('garbage line'), /unparsable df/)
  assert.equal(parseFreeAvailableMib('Mem:  3723  3111  148  3  757  612'), 612, 'must return available (last column), not buff/cache')
  assert.equal(parseFreeAvailableMib('Mem: 1612 463 263 1 1070 1149'), 1149)
  assert.throws(() => parseFreeAvailableMib('Mem:  3723  3111  148  3  757'), /unparsable free/)
  assert.throws(() => parseFreeAvailableMib('Mem:  x  y  z  1  2  3'), /unparsable free/)
})

test('budget checkpoints are monotonic; regressions are fatal and recorded', () => {
  const ev = tmp('budget')
  budgetCheckpoint(ev, 'download_bytes', 100)
  budgetCheckpoint(ev, 'download_bytes', 200)
  assert.throws(() => budgetCheckpoint(ev, 'download_bytes', 50), /regression/)
  const lines = readFileSync(join(ev, 'budget', 'checkpoints.jsonl'), 'utf8').trim().split('\n')
  assert.equal(JSON.parse(lines.at(-1)).regression, true)
  rmSync(ev, { recursive: true, force: true })
})

// The last registered failed attempt is u-20261112T203159Z-1abb1ba9 with the accounted 2259890340 B floor
// (2029365560 B measured + 230524780 B tail bound, see the 2026-11-13 parent-chain record).
function parentSeedFixture(label, parentBytes = PARENT_DOWNLOAD_BYTES) {
  const ev = tmp(label)
  mkdirSync(join(ev, 'inputs'), { recursive: true })
  mkdirSync(join(ev, 'budget'), { recursive: true })
  const parentLedgerPath = join(ev, 'parent-checkpoints.jsonl')
  writeFileSync(parentLedgerPath, JSON.stringify({ kind: 'download_bytes', value: 461_617_674, cumulative_batch_total: parentBytes }) + '\n')
  const seed = { schema_version: '1.0', parent_batch_id: PARENT_BATCH_ID, parent_bytes: parentBytes, parent_checkpoints_sha256: createHash('sha256').update(readFileSync(parentLedgerPath)).digest('hex') }
  writeFileSync(join(ev, 'inputs', 'budget-parent.json'), JSON.stringify(seed, null, 2) + '\n')
  return { ev, parentLedgerPath, seed }
}

test('download meter accumulates across rebuilds from the frozen parent seed', () => {
  const { ev, parentLedgerPath } = parentSeedFixture('meter-rebuild')
  const seed = loadParentSeed(ev, { parentLedgerPath })
  assert.equal(initializeDownloadState(ev, seed), seed.parent_bytes)
  const first = reconcileDownloadTotal(ev, { download_bytes: seed.parent_bytes + 40_010_660 }, seed)
  assert.equal(first, seed.parent_bytes + 40_010_660)
  assert.equal(durableDownloadTotal(ev, seed), seed.parent_bytes + 40_010_660)
  const afterRestart = reconcileDownloadTotal(ev, { download_bytes: seed.parent_bytes + 90_010_660 }, seed)
  assert.equal(afterRestart, seed.parent_bytes + 90_010_660)
  assert.equal(durableDownloadTotal(ev, seed), seed.parent_bytes + 90_010_660)
  rmSync(ev, { recursive: true, force: true })
})

test('download meter refuses cumulative totals over the 12 GiB cap', () => {
  const { ev, parentLedgerPath } = parentSeedFixture('meter-overquota')
  const seed = loadParentSeed(ev, { parentLedgerPath })
  initializeDownloadState(ev, seed)
  assert.throws(() => reconcileDownloadTotal(ev, { download_bytes: 12_147_483_649 }, seed), /budget exceeded/)
  rmSync(ev, { recursive: true, force: true })
})

test('download meter loss and rollback are rejected instead of reseeding from zero', () => {
  const { ev, parentLedgerPath, seed: seedDoc } = parentSeedFixture('meter-loss')
  const seed = loadParentSeed(ev, { parentLedgerPath })
  initializeDownloadState(ev, seed)
  budgetCheckpoint(ev, 'download_bytes', seedDoc.parent_bytes + 10)
  assert.throws(() => durableDownloadTotal(ev, seed), /state rollback/)
  assert.throws(() => reconcileDownloadTotal(ev, { download_bytes: seedDoc.parent_bytes + 5 }, seed), /below last local checkpoint/)
  rmSync(join(ev, 'budget', 'download-state.json'))
  assert.throws(() => durableDownloadTotal(ev, seed), /state loss/)
  rmSync(ev, { recursive: true, force: true })
})

test('missing frozen parent seed is UNMEASURED and refuses meter admission', () => {
  const ev = tmp('meter-missing-seed')
  assert.throws(() => loadParentSeed(ev, { parentLedgerPath: join(ev, 'missing-parent.jsonl') }), /UNMEASURED.*budget-parent\.json missing/)
  rmSync(ev, { recursive: true, force: true })
})

test('disk reservation enforces aggregate peak and three-GiB free-space reserve', () => {
  assert.equal(diskReservationProblem({ remoteRootBytes: 100, localNewBytes: 200, reserveBytes: 300, remoteFreeBytes: 4_000_000_000, localFreeBytes: 4_000_000_000 }), undefined)
  assert.match(diskReservationProblem({ remoteRootBytes: 6_000_000_000, localNewBytes: 500_000_000, reserveBytes: 100, remoteFreeBytes: 4_000_000_000, localFreeBytes: 4_000_000_000 }) ?? '', /aggregate disk peak/)
  assert.match(diskReservationProblem({ remoteRootBytes: 1, localNewBytes: 1, remoteFreeBytes: 3_000_000_000, localFreeBytes: 4_000_000_000 }) ?? '', /remote filesystem/)
})

test('evidence manifest rejects a missing collected entry and verifies exact local bytes', () => {
  const ev = tmp('evidence-manifest')
  mkdirSync(join(ev, 'results', 'logs'), { recursive: true })
  writeFileSync(join(ev, 'results', 'logs', 'one.txt'), 'verified bytes')
  // Process registrations are control bookkeeping: the helper legitimately prunes dead ones (resource-watch
  // sample-anomaly) and tree-stop moves records into stopped/, so both must be classified local-only (ephemeral,
  // same class as meter.*) and never re-verified against the remote volume at removal time.
  mkdirSync(join(ev, 'storage', 'run', 'processes', 'stopped'), { recursive: true })
  writeFileSync(join(ev, 'storage', 'run', 'processes', '4242.reg'), '4242|4242|0|1234|0|/tmp/bro|4242\n')
  writeFileSync(join(ev, 'storage', 'run', 'processes', 'stopped', '4242.reg'), '4242|4242|0|1234|0|/tmp/bro|4242\n')
  const manifest = buildEvidenceManifest(ev)
  const regEntries = manifest.files.filter(file => file.path.startsWith('storage/run/processes/'))
  assert.equal(regEntries.length, 2, 'both live-dir and stopped/ registration records must be collected')
  assert.ok(regEntries.every(file => file.local_only === true && file.remote_path === undefined), 'process registrations must be ephemeral local-only evidence')
  const marker = { ok: true, evidence_manifest_path: 'output/evidence-manifest.json', evidence_manifest_sha256: createHash('sha256').update(JSON.stringify(manifest, null, 2) + '\n').digest('hex'), file_count: manifest.files.length }
  assert.deepEqual(evidenceManifestProblems(ev, manifest, marker), [])
  const omitted = { ...manifest, files: [] }
  assert.ok(evidenceManifestProblems(ev, omitted, { ...marker, file_count: 0 }).some(problem => /missing or malformed|full collected/.test(problem)))
  rmSync(ev, { recursive: true, force: true })
})

test('resource guard closure rejects missing raw samples, gaps, fired guards and claims without evidence', () => {
  assert.ok(resourceGuardProblems([]).some(problem => /records are missing/.test(problem)))
  const records = [{ kind: 'RESOURCE_MONITOR', event: 'start', phase: 'verify-r2', started_at: 'x' }, { kind: 'RESOURCE_MONITOR', event: 'complete', phase: 'verify-r2', started_at: 'x', sample_count: 2, guard_fired: false }]
  const samples = [
    { at: '2026-11-12T10:00:00.000Z', phase: 'verify-r2', event: 'sample', available_mib: 900, registered_rss_bytes: 1, remote_root_bytes: 1, remote_free_bytes: 4000000000 },
    { at: '2026-11-12T10:00:01.000Z', phase: 'verify-r2', event: 'sample', available_mib: 900, registered_rss_bytes: 1, remote_root_bytes: 1, remote_free_bytes: 4000000000 },
  ]
  assert.deepEqual(resourceGuardProblems(records, samples), [])
  // A completion row alone is a claim, not evidence.
  assert.ok(resourceGuardProblems(records).some(problem => /raw 1s resource sample/.test(problem)))
  assert.ok(resourceGuardProblems(records, samples.slice(0, 1)).some(problem => /fewer than two/.test(problem)))
  assert.ok(resourceGuardProblems(records, [samples[0], { ...samples[1], at: '2026-11-12T10:00:09.000Z' }]).some(problem => /gap over 5s/.test(problem)))
  assert.ok(resourceGuardProblems(records, [samples[0], { ...samples[1], registered_rss_bytes: 'n/a' }]).some(problem => /malformed/.test(problem)))
  assert.ok(resourceGuardProblems([{ ...records[0] }, { ...records[1], guard_fired: true }], samples).some(problem => /guard fired during/.test(problem)))
  // Threshold breaches in raw samples block even without a guard row.
  assert.ok(resourceGuardProblems(records, [samples[0], { ...samples[1], available_mib: 100 }]).some(problem => /below 256MiB/.test(problem)))
  // Missing/NaN disk fields are malformed, never "0 passes".
  const { remote_root_bytes: _r, remote_free_bytes: _f, ...noDisk } = samples[1]
  assert.ok(resourceGuardProblems(records, [samples[0], noDisk]).some(problem => /malformed raw resource sample/.test(problem)))
  assert.ok(resourceGuardProblems(records, [samples[0], { ...samples[1], remote_free_bytes: 'NaN' }]).some(problem => /malformed raw resource sample/.test(problem)))
  assert.ok(resourceGuardProblems(records, [samples[0], { ...samples[1], remote_root_bytes: 7_000_000_000 }]).some(problem => /above 6 GiB/.test(problem)))
  assert.ok(resourceGuardProblems(records, [samples[0], { ...samples[1], remote_free_bytes: 1_000 }]).some(problem => /below 3 GiB/.test(problem)))
  assert.ok(resourceGuardProblems([...records, { kind: 'RESOURCE_GUARD', event: 'available-memory-below-256MiB', phase: 'verify-r2' }], samples).some(problem => /blocks PASS/.test(problem)))
  const installRows = [{ kind: 'RESOURCE_MONITOR', event: 'start', phase: 'install-baseline', started_at: 'i' }, { kind: 'RESOURCE_MONITOR', event: 'complete', phase: 'install-baseline', started_at: 'i', sample_count: 2, guard_fired: false }]
  const zeroRss = samples.map(sample => ({ ...sample, phase: 'install-baseline', registered_rss_bytes: 0 }))
  assert.ok(resourceGuardProblems(installRows, zeroRss).some(problem => /registered install process RSS/.test(problem)))
  assert.deepEqual(resourceGuardProblems(installRows, zeroRss.map(sample => ({ ...sample, registered_rss_bytes: 12345 }))), [])
})

test('cleanup raw receipts are hash-verified; forged and stale receipts block', () => {
  const ev = tmp('cleanup-receipt')
  mkdirSync(join(ev, 'commands'), { recursive: true })
  const raw = {}
  const command = (key, id, exit_code, stdout) => {
    const out = Buffer.from(stdout); const err = Buffer.from('')
    const receipt = { id, exit_code, timed_out: false, output_hashes: { stdout: createHash('sha256').update(out).digest('hex'), stderr: createHash('sha256').update(err).digest('hex') } }
    writeFileSync(join(ev, 'commands', `${id}.json`), JSON.stringify(receipt))
    writeFileSync(join(ev, 'commands', `${id}.stdout`), out)
    writeFileSync(join(ev, 'commands', `${id}.stderr`), err)
    raw[key] = { id, sha256: createHash('sha256').update(readFileSync(join(ev, 'commands', `${id}.json`))).digest('hex'), exit_code, ...(key === 'post_removal' ? { absent: true } : {}) }
  }
  command('meter_stop', 'cleanup-meter-stop-1', 0, 'METER_STOPPED')
  command('remote_remove', 'cleanup-1', 0, 'root-remove released')
  command('post_removal', 'cleanup-post-absence-1', 0, 'REMOTE_ABSENT\n')
  const receipt = { status: 'released', meter_stop_exit: 0, remote_exit: 0, post_removal_absent: true, final_candidate_revision: 'rev2', evidence_manifest_sha256: 'a'.repeat(64), raw_receipts: raw }
  assert.equal(verifyCleanupRawReceipts(ev, receipt).ok, true)
  assert.deepEqual(cleanupReceiptProblems(receipt, 'rev2'), [])
  assert.equal(verifyCleanupRawReceipts(ev, { ...receipt, raw_receipts: { ...raw, remote_remove: { ...raw.remote_remove, sha256: '0'.repeat(64) } } }).ok, false)
  assert.ok(cleanupReceiptProblems({ ...receipt, final_candidate_revision: 'old' }, 'rev2').some(problem => /predates/.test(problem)))
  rmSync(ev, { recursive: true, force: true })
})

// ---------------------------------------------------------------- resolve-lock generator

function lockFixture() {
  return {
    packages: {
      'node_modules/ws': { version: '8.22.0', resolved: 'https://registry.npmjs.org/ws/-/ws-8.22.0.tgz', integrity: 'sha512-AAAA', license: 'MIT' },
      'node_modules/@deepseek-ai/cordis': { version: '4.0.5-alpha.1', integrity: 'sha512-BBBB', license: 'MIT' },
      'node_modules/@deepseek-ai/dsh-agent': { version: '0.2.1-rc.2', integrity: 'sha512-CCCC', license: 'MIT' },
    },
  }
}
function runtimeNodeModules(existing) {
  return name => existing.includes(name) ? '1.0.0' : undefined
}
const QQ_PACKAGE = {
  name: 'dsh-qq-onebot-bridge', version: '0.8.4', type: 'module', main: 'lib/index.js', license: 'MIT',
  engines: { node: '>=20' },
  peerDependencies: { '@deepseek-ai/cordis': '^4.0.1', '@deepseek-ai/dsh-agent': '^0.2.0-rc.2' },
}

test('resolve-lock qq: deterministic, link-only, narrows peers, records ws integrity', () => {
  const base = { target: 'qq', qqPackage: QQ_PACKAGE, corePackage: undefined, runtimePkgs: name => lockFixture().packages[`node_modules/${name}`], runtimeNodeModules: runtimeNodeModules(['ws', '@deepseek-ai/cordis', '@deepseek-ai/dsh-agent']), saNodeModules: () => undefined, stage: 'baseline' }
  const one = generateLock(base)
  const two = generateLock(base)
  assert.equal(one['pnpm-lock.yaml'], two['pnpm-lock.yaml'])
  assert.equal(one['pnpm-workspace.yaml'], two['pnpm-workspace.yaml'])
  const overlay = JSON.parse(one['package.json'])
  assert.equal(overlay.dependencies.ws, 'link:../../runtime/node_modules/ws')
  assert.equal(overlay.peerDependencies['@deepseek-ai/dsh-agent'], '0.2.1-rc.2')
  assert.ok(one['pnpm-lock.yaml'].includes('packages: {}'))
  assert.ok(one['pnpm-lock.yaml'].includes('autoInstallPeers: false'))
  assert.ok(one['pnpm-workspace.yaml'].includes('autoInstallPeers: false'))
  // every peer is required-narrowed; nothing is marked optional
  const selections = one.selections
  for (const selection of selections) assert.equal(selection.source === 'runtime' ? !!selection.integrity || selection.name !== 'ws' : true, true)
  assert.equal(selections.find(selection => selection.name === 'ws').integrity, 'sha512-AAAA')
})

test('lock serializer matches the pinned golden fixture byte-for-byte', () => {
  const out = generateLock(LOCK_GOLDEN_INPUT)
  assert.deepEqual(Object.fromEntries(Object.keys(LOCK_GOLDEN).map(key => [key, out[key]])), LOCK_GOLDEN)
})

test('resolve-lock refuses: wrong ws, missing integrity, missing peer, link outside root', () => {
  assert.throws(() => generateLock({ target: 'qq', qqPackage: { name: 'x', peerDependencies: { '../evil': '^1' } }, runtimePkgs: name => name === 'ws' ? { version: '8.22.0', integrity: 's' } : { version: '1' }, runtimeNodeModules: () => '1', saNodeModules: () => undefined, stage: 'baseline' }), /outside policy/)
  const badVersion = lockFixture()
  badVersion.packages['node_modules/ws'].version = '8.18.0'
  assert.throws(() => generateLock({ target: 'qq', qqPackage: QQ_PACKAGE, runtimePkgs: name => badVersion.packages[`node_modules/${name}`], runtimeNodeModules: runtimeNodeModules(['ws']), saNodeModules: () => undefined, stage: 'baseline' }), /8.22.0/)
  const noIntegrity = lockFixture()
  delete noIntegrity.packages['node_modules/ws'].integrity
  assert.throws(() => generateLock({ target: 'qq', qqPackage: QQ_PACKAGE, runtimePkgs: name => noIntegrity.packages[`node_modules/${name}`], runtimeNodeModules: runtimeNodeModules(['ws']), saNodeModules: () => undefined, stage: 'baseline' }), /integrity/)
  assert.throws(() => generateLock({ target: 'qq', qqPackage: QQ_PACKAGE, runtimePkgs: name => { const f = lockFixture(); if (name === '@deepseek-ai/dsh-agent') return undefined; return f.packages[`node_modules/${name}`] }, runtimeNodeModules: runtimeNodeModules(['ws', '@deepseek-ai/cordis']), saNodeModules: () => undefined, stage: 'baseline' }), /missing from frozen runtime/)
  assert.throws(() => generateLock({ target: 'qq', qqPackage: { ...QQ_PACKAGE, peerDependencies: {} }, runtimePkgs: name => lockFixture().packages[`node_modules/${name}`], runtimeNodeModules: runtimeNodeModules(['ws']), saNodeModules: () => undefined, stage: 'baseline' }), /no peers/)
  assert.throws(() => generateLock({ target: 'qq', qqPackage: QQ_PACKAGE, runtimePkgs: name => lockFixture().packages[`node_modules/${name}`], runtimeNodeModules: runtimeNodeModules([]), saNodeModules: () => undefined, stage: 'baseline' }), /not present in runtime node_modules/)
  // core locks are now valid for every stage (plan §5 C03); the refusal moved to the missing tool path
  assert.throws(() => generateLock({ target: 'core', corePackage: { name: 'x', peerDependencies: { '@deepseek-ai/dsh': '^1' } }, qqPackage: QQ_PACKAGE, runtimePkgs: () => undefined, runtimeNodeModules: () => undefined, saNodeModules: () => undefined, stage: 'r1' }), /missing from frozen runtime/)
})

test('SA overlay relocation: rewrites frozen links or refuses to proceed', () => {
  const before = "  '@deepseek-ai/cordis': link:../../../dsh-runtime-021rc2/node_modules/@deepseek-ai/cordis\n"
  const after = relocateSaLinks(before)
  assert.equal(after, "  '@deepseek-ai/cordis': link:../../runtime/node_modules/@deepseek-ai/cordis\n")
  assert.equal(relocateSaLinks('no links here'), null)
})

// ---------------------------------------------------------------- meter proxy (loopback only)

function fakeUpstream() {
  return new Promise(resolvePromise => {
    const server = net.createServer(socket => {
      socket.on('data', chunk => socket.write(Buffer.concat([Buffer.from('0'.repeat(64)), chunk])))
    })
    server.listen(0, '127.0.0.1', () => resolvePromise(server))
  })
}
function connectThrough(port, host, port2) {
  return new Promise((resolvePromise, rejectPromise) => {
    const socket = net.connect(port, '127.0.0.1')
    let buffer = ''
    let settled = false
    socket.on('data', chunk => {
      buffer += chunk.toString('latin1')
      if (settled) return
      if (buffer.startsWith('HTTP/1.1 200')) { settled = true; resolvePromise(socket); socket.write('X'.repeat(1024)) }
      else if (buffer.startsWith('HTTP/1.1 403')) { settled = true; socket.destroy(); resolvePromise(null) }
    })
    socket.on('error', rejectPromise)
    socket.on('connect', () => socket.write(`CONNECT ${host}:${port2} HTTP/1.1\r\nHost: ${host}:${port2}\r\n\r\n`))
  })
}

test('meter proxy: tunnels only the registry target, counts bytes, persists across restart, enforces budget', async () => {
  const upstream = await fakeUpstream()
  const upstreamPort = upstream.address().port
  const ev = tmp('meter')
  const statePath = join(ev, 'state', 'meter.json')
  mkdirSync(dirname(statePath), { recursive: true })
  const one = startMeterProxy({ statePath, maxBytes: 100_000_000, upstreamHost: '127.0.0.1', upstreamPort })
  const portOne = await one.listen
  const socket = await connectThrough(portOne, 'registry.npmjs.org', 443)
  assert.ok(socket, 'registry CONNECT must be allowed')
  const rejected = await connectThrough(portOne, 'evil.example.com', 443)
  assert.equal(rejected, null, 'non-registry CONNECT must be rejected')
  await new Promise(resolvePromise => setTimeout(resolvePromise, 2500))
  const saved = JSON.parse(readFileSync(statePath, 'utf8'))
  assert.ok(saved.download_bytes >= 2048, `expected counted bytes, got ${saved.download_bytes}`)
  socket.destroy()
  await one.shutdownForTest()
  // restart: counter continues, never resets
  const two = startMeterProxy({ statePath, maxBytes: saved.download_bytes + 512, upstreamHost: '127.0.0.1', upstreamPort })
  const portTwo = await two.listen
  const allowedOnce = await connectThrough(portTwo, 'registry.npmjs.org', 443)
  assert.ok(allowedOnce, 'first CONNECT within remaining budget allowed')
  await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
  const over = await connectThrough(portTwo, 'registry.npmjs.org', 443)
  assert.equal(over, null, 'CONNECT beyond budget must be rejected')
  allowedOnce?.destroy()
  await two.shutdownForTest()
  upstream.close()
  rmSync(ev, { recursive: true, force: true })
})

// ---------------------------------------------------------------- gate derivation

// The stage's UT groups must each be represented (§9); the fixture mirrors the real 23-ID file's shape.
// 直接用工具里冻结的 canonical 断言集构造夹具：夹具若自造 id，就会与 exact-set 规则冲突（这本身是闸门生效的证明）。
// 夹具从**冻结的 id→file 映射**生成：门禁现在要求断言在它声明的文件里通过，夹具自造文件会立刻被拒（这正是闸门生效）。
const R1_ASSERTIONS = REQUIRED_ASSERTION_FILES.r1.map(pair => ({
  id: pair.id, stage: 'r1', ut: pair.id.split('-')[0], file: pair.file,
}))
const resultsFor = (assertions, statusOverride) => [{
  ref: 'vitest-full',
  // 每个断言的结果挂在它自己声明的文件下（fixture 也必须像真实 vitest JSON 一样带 suite 路径）
  content: {
    testResults: [...new Set(assertions.map(a => a.file))].map(file => ({
      name: `/r/${file}`,
      assertionResults: assertions.filter(a => a.file === file).map(a => ({ fullName: `[${a.id}] case`, status: statusOverride?.(a.id) ?? 'passed' })),
    })),
  },
}]
function gateFixture(overrides = {}) {
  const freeze = { batch_id: 'u-20261110T000000Z-00000000', plan: { sha256: 'p' }, authorization_ref: { path: 'authorization-ref.json' }, budgets: { download_total_bytes: 1000 } }
  const base = {
    stage: 'r1', freeze, revisions: { r1: 'rev1' },
    requiredCommands: [{ id: 'verify-r1-typecheck-1' }],
    rawReceipt: id => ({ id, exit_code: 0, timed_out: false }),
    rawResults: resultsFor(R1_ASSERTIONS),
    required: R1_ASSERTIONS,
    exceptions: [], reviews: [{ stage: 'r1', reviewer: 'r1', verdict: 'PASS', candidate_sha256: 'rev1' }],
    budgets: { download_bytes: 10 },
    ...overrides,
  }
  return base
}
const oneTest = (fullName, status) => [{ ref: 'vitest-full', content: { testResults: [{ assertionResults: [{ fullName, status }] }] } }]

// ---------------------------------------------------------------- R2 stage gate: the frozen id→file map binds every required id

// R2 夹具直接从冻结的 57 条映射构造：R1 回归条目带 stage r1（--stage r2 允许 r1/r2 两个 stage 的断言）。
const R2_ASSERTIONS = REQUIRED_ASSERTION_FILES.r2.map(pair => ({
  id: pair.id, stage: pair.file.includes('r1-') ? 'r1' : 'r2', ut: pair.id.split('-')[0], file: pair.file,
}))
function gateFixtureR2(overrides = {}) {
  const freeze = { batch_id: 'u-20261110T000000Z-00000000', plan: { sha256: 'p' }, authorization_ref: { path: 'authorization-ref.json' }, budgets: { download_total_bytes: 1000 } }
  return {
    stage: 'r2', freeze, revisions: { r1: 'rev1', r2: 'rev2' },
    requiredCommands: [{ id: 'verify-r2-typecheck-1' }],
    rawReceipt: id => ({ id, exit_code: 0, timed_out: false }),
    rawResults: resultsFor(R2_ASSERTIONS),
    required: R2_ASSERTIONS,
    exceptions: [], reviews: [{ stage: 'r2', reviewer: 'r2', verdict: 'PASS', candidate_sha256: 'rev2' }],
    budgets: { download_bytes: 10 },
    ...overrides,
  }
}
const closureMonitorRows = [
  { kind: 'RESOURCE_MONITOR', event: 'start', phase: 'verify-r2', started_at: 't1' },
  { kind: 'RESOURCE_MONITOR', event: 'complete', phase: 'verify-r2', started_at: 't1', sample_count: 2, guard_fired: false },
]
// The completion row's claim is re-derived from these raw sampler records (1 s cadence, numeric RSS/memory).
const closureResourceSamples = [
  { at: '2026-11-12T10:00:00.000Z', phase: 'verify-r2', event: 'sample', sample: 1, available_mib: 900, registered_rss_bytes: 123456, remote_root_bytes: 100, remote_free_bytes: 4000000000 },
  { at: '2026-11-12T10:00:01.000Z', phase: 'verify-r2', event: 'sample', sample: 2, available_mib: 880, registered_rss_bytes: 234567, remote_root_bytes: 120, remote_free_bytes: 3999999999 },
]
const closureCleanup = {
  status: 'released', meter_stop_exit: 0, remote_exit: 0, post_removal_absent: true,
  final_candidate_revision: 'rev1', evidence_manifest_sha256: 'a'.repeat(64),
  raw_receipts: {
    meter_stop: { id: 'cleanup-meter-stop-1', sha256: 'b'.repeat(64), exit_code: 0 },
    remote_remove: { id: 'cleanup-1', sha256: 'c'.repeat(64), exit_code: 0 },
    post_removal: { id: 'cleanup-post-absence-1', sha256: 'd'.repeat(64), absent: true },
  },
}
function gateFixtureClosure(overrides = {}) {
  return gateFixture({
    stage: 'closure', revisions: { r1: 'rev1', r2: 'rev1' },
    reviews: [{ stage: 'r2', reviewer: 'r2', verdict: 'PASS', candidate_sha256: 'rev1' }],
    cleanup: closureCleanup, resourceRows: closureMonitorRows, resourceSamples: closureResourceSamples, downloadStateVerified: true,
    diskPeakBytes: 100, evidenceVerification: { ok: true, manifest_sha256: 'a'.repeat(64), file_count: 1 },
    cleanupRawReceiptsVerified: true, budgets: { download_bytes: 500 },
    ...overrides,
  })
}

test('the r2 gate passes only with the complete frozen map, and refuses remapped, omitted or wrongly-suites assertions', () => {
  // 正例：57 条映射完备、逐条在声明文件通过 → PASS。
  assert.equal(deriveGate(gateFixtureR2()).verdict, 'PASS')
  // R1 回归映射省略一条（required 少一条）→ 冻结集合精确相等失败。
  const omitted = gateFixtureR2({ required: R2_ASSERTIONS.filter(a => a.id !== 'UT04-NEG-01') })
  assert.equal(deriveGate(omitted).verdict, 'BLOCKED')
  assert.ok(deriveGate(omitted).blockers.some(b => b.includes('UT04-NEG-01')))
  // 映射仍声明但断言改绑到另一个真实存在的测试文件 → 冻结绑定失败。
  const remapped = gateFixtureR2({ required: R2_ASSERTIONS.map(a => a.id === 'UT13-POS-01' ? { ...a, file: 'tests/r2-context.spec.ts' } : a) })
  assert.equal(deriveGate(remapped).verdict, 'BLOCKED')
  assert.ok(deriveGate(remapped).blockers.some(b => b.includes('frozen as tests/r2-profiles.spec.ts')))
  // 「错误的有效 suite」：断言在另一个有效 suite 里通过、声明文件里没有它的记录 → 阻断。
  const elsewhere = gateFixtureR2({ rawResults: resultsFor(R2_ASSERTIONS.map(a => a.id === 'UT13-POS-01' ? { ...a, file: 'tests/r2-context.spec.ts' } : a)) })
  assert.equal(deriveGate(elsewhere).verdict, 'BLOCKED')
  assert.ok(deriveGate(elsewhere).blockers.some(b => b.includes('has no test row in tests/r2-profiles.spec.ts')))
  // 同 suite 内重复同名标签：即使其中一条 passed 也不可证明唯一性 → 阻断（其余断言正常在声明文件通过）。
  const dupRaw = resultsFor(R2_ASSERTIONS)
  dupRaw[0].content.testResults.push({
    name: '/r/tests/r2-profiles.spec.ts',
    assertionResults: [{ fullName: 'R2 tool profiles and approvals > [UT13-POS-01] duplicate tag in the same suite', status: 'passed' }],
  })
  assert.equal(deriveGate(gateFixtureR2({ rawResults: dupRaw })).verdict, 'BLOCKED')
})

test('the closure gate binds the r2 evidence: receipts, revision and exception re-derivation map closure to r2', () => {
  assert.equal(receiptStageOf('closure'), 'r2')
  assert.equal(receiptStageOf('r2'), 'r2')
  assert.equal(receiptStageOf('r1'), 'r1')
  assert.equal(receiptStageOf('baseline'), 'baseline')
  // fullVitestClaimProblem 本身按传入 stage 校验文件名；cmdGate 必须传 receiptStageOf(stage)——
  // 这样闭包阶段的例外重导按 r2 产物名核（closure 名字本身会被它接受，所以映射必须在调用侧完成）。
  assert.equal(fullVitestClaimProblem('r2', '/remote/logs/r2-sa-vitest-full.json'), undefined)
  assert.match(fullVitestClaimProblem('r2', '/remote/logs/closure-sa-vitest-full.json'), /must quote r2-sa-vitest-full\.json/)
})

test('the frozen assertion maps are complete and self-consistent for both stages', () => {
  // 映射自身：无重复 id、覆盖全部冻结 id、无映射外 id。
  assert.deepEqual(assertionBindingProblems({ canonicalPairs: REQUIRED_ASSERTION_FILES.r1, canonicalIds: REQUIRED_ASSERTION_IDS.r1, required: [] }), [])
  assert.deepEqual(assertionBindingProblems({ canonicalPairs: REQUIRED_ASSERTION_FILES.r2, canonicalIds: REQUIRED_ASSERTION_IDS.r2, required: [] }), [])
  assert.equal(REQUIRED_ASSERTION_FILES.r2.length, REQUIRED_ASSERTION_IDS.r2.length)
  assert.equal(REQUIRED_ASSERTION_FILES.r1.length, REQUIRED_ASSERTION_IDS.r1.length)
  // R1 映射省略（工具自身的映射被削掉 R1 回归段）必须被报告——「部分冻结」与「没冻结」一样是阻断。
  const r2WithoutR1 = REQUIRED_ASSERTION_FILES.r2.filter(pair => !pair.file.includes('r1-'))
  const problems = assertionBindingProblems({ canonicalPairs: r2WithoutR1, canonicalIds: REQUIRED_ASSERTION_IDS.r2, required: [] })
  assert.ok(problems.some(p => p.includes('does not cover every frozen id') && p.includes('UT02-NEG-01')), problems.join(' | '))
  // 每条冻结映射指向的文件真实存在（声明文件不存在 = 门禁永远无法重导）。
  for (const pair of [...REQUIRED_ASSERTION_FILES.r1, ...REQUIRED_ASSERTION_FILES.r2]) {
    assert.ok(existsSync(resolve(HERE, '..', pair.file)), `frozen assertion file must exist: ${pair.file}`)
  }
})

test('gate re-derives PASS only from complete raw evidence; never vacuously', () => {
  assert.equal(deriveGate(gateFixture()).verdict, 'PASS')
  assert.equal(deriveGate(gateFixture({ requiredCommands: [] })).verdict, 'BLOCKED')
  assert.equal(deriveGate(gateFixture({ required: [] })).verdict, 'BLOCKED')
  assert.equal(deriveGate(gateFixture({ rawReceipt: () => undefined })).verdict, 'BLOCKED')
  assert.equal(deriveGate(gateFixture({ rawReceipt: id => ({ id, exit_code: 1 }) })).verdict, 'BLOCKED')
  assert.equal(deriveGate(gateFixture({ rawReceipt: id => ({ id, exit_code: 0, timed_out: true }) })).verdict, 'BLOCKED')
  assert.equal(deriveGate(gateFixture({ rawResults: [] })).verdict, 'BLOCKED')
  assert.equal(deriveGate(gateFixture({ rawResults: [{ ref: 'r', content: { testResults: [] } }] })).verdict, 'BLOCKED')
  assert.equal(deriveGate(gateFixture({ rawResults: resultsFor(R1_ASSERTIONS, id => id === 'UT03-NEG-01' ? 'skipped' : 'passed') })).verdict, 'BLOCKED')
  assert.equal(deriveGate(gateFixture({ rawResults: resultsFor(R1_ASSERTIONS, id => id === 'UT03-NEG-01' ? 'failed' : 'passed') })).verdict, 'BLOCKED')
  assert.equal(deriveGate(gateFixture({ required: [{ id: 'UT99-01', stage: 'r1', ut: 'UT99', file: 'tests/r1-channel.spec.ts' }] })).verdict, 'BLOCKED')
  // P1-B: duplicates, malformed entries and missing UT groups are all blocked
  assert.equal(deriveGate(gateFixture({ required: [...R1_ASSERTIONS, R1_ASSERTIONS[0]] })).verdict, 'BLOCKED')
  assert.equal(deriveGate(gateFixture({ required: R1_ASSERTIONS.slice(0, 2) })).verdict, 'BLOCKED')
  // P1-K：同组漏项（少一条但组内仍有代表）也必须阻断——集合必须精确相等
  assert.equal(deriveGate(gateFixture({ required: R1_ASSERTIONS.filter(assertion => assertion.id !== 'UT02-NEG-02') })).verdict, 'BLOCKED')
  assert.equal(deriveGate(gateFixture({ required: R1_ASSERTIONS.map(a => ({ ...a, file: 'README.md' })) })).verdict, 'BLOCKED')
  assert.equal(deriveGate(gateFixture({ required: R1_ASSERTIONS.map(a => ({ ...a, stage: 'r2' })) })).verdict, 'BLOCKED')
  assert.equal(deriveGate(gateFixture({ reviews: [{ stage: 'r1', reviewer: 'r', verdict: 'NEEDS_REVISION', candidate_sha256: 'rev1' }] })).verdict, 'BLOCKED')
  assert.equal(deriveGate(gateFixture({ reviews: [{ stage: 'r1', verdict: 'PASS' }] })).verdict, 'BLOCKED')
  assert.equal(deriveGate(gateFixture({ reviews: [{ stage: 'r1', reviewer: 'r', verdict: 'PASS', candidate_sha256: 'stale-head' }] })).verdict, 'BLOCKED')
  // 无 stage（无法证明属于本阶段）或只有别的阶段的复核，都不能充当本阶段复核
  assert.equal(deriveGate(gateFixture({ reviews: [{ reviewer: 'r', verdict: 'PASS', candidate_sha256: 'rev1' }] })).verdict, 'BLOCKED')
  assert.equal(deriveGate(gateFixture({ reviews: [{ stage: 'u01-tool', reviewer: 'r', verdict: 'PASS', candidate_sha256: 'rev1' }] })).verdict, 'BLOCKED')
  assert.equal(deriveGate(gateFixture({ reviews: [] })).verdict, 'BLOCKED')
  assert.equal(deriveGate(gateFixture({ reviews: [{ stage: 'r1', reviewer: 'r', verdict: 'ACCEPTED_WITH_LIMITS', candidate_sha256: 'rev1' }] })).verdict, 'PASS')
  assert.equal(deriveGate(gateFixture({ exceptions: [{ id: 'e1' }] })).verdict, 'BLOCKED')
  assert.equal(deriveGate(gateFixture({ budgets: { download_bytes: 2000 } })).verdict, 'BLOCKED')
  assert.equal(deriveGate(gateFixture({ revisions: {} })).verdict, 'BLOCKED')
  assert.equal(deriveGate(gateFixture({ stage: 'closure', revisions: { r1: 'rev1' } })).verdict, 'BLOCKED')
  // UG4 re-derives raw cleanup, manifest, disk, download and resource evidence; status alone never passes.
  const closurePass = deriveGate(gateFixtureClosure())
  assert.equal(closurePass.verdict, 'PASS', closurePass.blockers.join(' | '))
  assert.equal(deriveGate(gateFixtureClosure({ cleanup: { status: 'released' } })).verdict, 'BLOCKED', 'fake status cannot substitute for raw cleanup receipts')
  assert.equal(deriveGate(gateFixtureClosure({ cleanup: { ...closureCleanup, status: 'cleanup_pending' } })).verdict, 'BLOCKED')
  assert.equal(deriveGate(gateFixtureClosure({ cleanup: { ...closureCleanup, final_candidate_revision: 'stale-rev' } })).verdict, 'BLOCKED', 'cleanup before final candidate is stale')
  assert.equal(deriveGate(gateFixtureClosure({ cleanupRawReceiptsVerified: false })).verdict, 'BLOCKED', 'forged raw receipt hashes block closure')
  assert.equal(deriveGate(gateFixtureClosure({ resourceRows: [] })).verdict, 'BLOCKED', 'missing resource records block closure')
  assert.equal(deriveGate(gateFixtureClosure({ evidenceVerification: { ok: false } })).verdict, 'BLOCKED')
  assert.equal(deriveGate(gateFixtureClosure({ downloadStateVerified: false })).verdict, 'BLOCKED')
  assert.equal(deriveGate(gateFixtureClosure({ budgets: { download_bytes: 12_147_483_649 } })).verdict, 'BLOCKED')
  assert.equal(deriveGate(gateFixtureClosure({ diskPeakBytes: 6_442_450_945 })).verdict, 'BLOCKED')
})

// ---------------------------------------------------------------- aggregate stage receipts are canonical and revision-bound

test('full-vitest exception may only quote the stage full result, never another green JSON', () => {
  assert.equal(fullVitestClaimProblem('r1', '/remote/logs/r1-sa-vitest-full.json'), undefined)
  assert.match(fullVitestClaimProblem('r1', '/remote/logs/r1-sa-vitest-r1.json'), /must quote r1-sa-vitest-full\.json/)
  assert.match(fullVitestClaimProblem('r1', ''), /no candidate result/)
  assert.match(fullVitestClaimProblem('r1', '/remote/logs/r1-sa-vitest-full.txt'), /non-vitest/)
  assert.equal(fullVitestClaimProblem('r2', '/remote/logs/r2-sa-vitest-full.json'), undefined)
  assert.match(fullVitestClaimProblem('r2', '/remote/logs/r1-sa-vitest-full.json'), /must quote r2-sa-vitest-full\.json/)
})

test('gate refuses a non-canonical, stale or re-staged aggregate receipt', () => {
  const ev = tmp('stager')
  const write = (rel, body) => { mkdirSync(dirname(join(ev, rel)), { recursive: true }); writeFileSync(join(ev, rel), JSON.stringify(body)) }
  write('commands/install-r1.json', { stage: 'r1', source_revision: 'rev1', steps: [] })
  write('commands/verify-r1.json', { stage: 'r1', source_revision: 'rev1', steps: [] })
  write('commands/install-r1-old.json', { stage: 'r1', source_revision: 'rev0', steps: [] })
  const sha = rel => createHash('sha256').update(readFileSync(join(ev, rel))).digest('hex')
  const bound = (rel, stage = 'r1', revision = 'rev1') => stageReceiptProblem({ bound: { file: rel, sha256: sha(rel) }, name: rel.includes('install') ? 'install' : 'verify', stage, revision, ev })
  assert.equal(bound('commands/install-r1.json'), undefined)
  assert.match(bound('commands/install-r1-old.json'), /not the canonical/)
  assert.match(bound('commands/install-r1.json', 'r1', 'rev0'), /was produced for rev1/)
  // 换 stage 时路径本身就不再 canonical（先被路径规则拦下），错误必须明确指出 canonical 目标
  assert.match(bound('commands/install-r1.json', 'r2'), /not the canonical commands\/install-r2\.json/)
  write('commands/install-r2.json', { stage: 'r1', source_revision: 'rev1', steps: [] })
  assert.match(bound('commands/install-r2.json', 'r2'), /reports stage r1, not r2/)
  assert.match(stageReceiptProblem({ bound: { file: 'commands/install-r1.json', sha256: '0'.repeat(64) }, name: 'install', stage: 'r1', revision: 'rev1', ev }), /changed after the gate input was built/)
  assert.match(stageReceiptProblem({ bound: undefined, name: 'install', stage: 'r1', revision: 'rev1', ev }), /does not bind/)
})

// ---------------------------------------------------------------- UT01: network guard + fake provider machine probes
// These two probes are the evidence the plan §9 UT01/§9 network audit asks for: they run here (local, synthetic, no SSH,
// no product build) so the receipt is produced by the machine rather than described in a report.

test('network guard refuses every non-loopback target and audits each attempt', () => {
  const audit = join(tmp('netaudit'), 'net-audit.jsonl')
  const guardUrl = new URL('../tests/fixtures/myfish-network-guard.mjs', import.meta.url).href
  const script = `
import { networkGuard } from ${JSON.stringify(guardUrl)}
import http from 'node:http'
import dns from 'node:dns'
import net from 'node:net'
import tls from 'node:tls'
const results = []
const attempt = async (name, fn) => { try { await fn(); results.push([name, 'ALLOWED', '']) } catch (error) { results.push([name, 'THREW', String(error && error.message || error)]) } }
const connect = (factory, port, host) => new Promise((resolvePromise, rejectPromise) => { const socket = factory(port, host, () => resolvePromise()); socket.on('error', rejectPromise) })
await attempt('http.get', () => new Promise((resolvePromise, rejectPromise) => { const request = http.get('http://example.com/', resolvePromise); request.on('error', rejectPromise) }))
await attempt('https.get', () => new Promise((resolvePromise, rejectPromise) => { const request = require_https().get('https://example.com/', resolvePromise); request.on('error', rejectPromise) }))
await attempt('dns.promises.lookup', () => dns.promises.lookup('example.com'))
await attempt('dns.promises.resolve4', () => dns.promises.resolve4('example.com'))
await attempt('net.connect', () => connect(net.connect, 80, '1.1.1.1'))
await attempt('tls.connect', () => connect(tls.connect, 443, '1.1.1.1'))
await attempt('fetch', () => fetch('http://example.com/'))
await attempt('loopback.http', () => new Promise((resolvePromise, rejectPromise) => { const request = http.get('http://127.0.0.1:1/', resolvePromise); request.on('error', rejectPromise) }))
function require_https() { return httpsModule }
import httpsModule from 'node:https'
process.stdout.write(JSON.stringify({ results, auditPath: networkGuard.auditPath, blocked: networkGuard.blocked.length, attempts: networkGuard.attempts.length }))
`
  const probe = spawnSync('/usr/bin/node', ['--input-type=module', '-e', script], { encoding: 'utf8', env: { ...process.env, MYFISH_NET_AUDIT: audit }, timeout: 60_000 })
  assert.equal(probe.status, 0, probe.stderr?.slice(0, 800))
  const payload = JSON.parse(probe.stdout.trim().split('\n').at(-1))
  const outcomes = new Map(payload.results.map(([name, state, detail]) => [name, { state, detail }]))
  for (const name of ['http.get', 'https.get', 'dns.promises.lookup', 'dns.promises.resolve4', 'net.connect', 'tls.connect', 'fetch']) {
    const outcome = outcomes.get(name)
    assert.equal(outcome?.state, 'THREW', `${name} must be refused: ${JSON.stringify(outcome)}`)
    assert.match(outcome.detail, /myfish network guard/, `${name} must be refused by the guard, not by chance: ${outcome.detail}`)
  }
  // A loopback target is allowed through the guard (the refusal above is target-based, not "everything fails").
  assert.equal(outcomes.get('loopback.http')?.state, 'THREW')
  assert.match(outcomes.get('loopback.http').detail, /ECONNREFUSED/)
  assert.ok(payload.blocked >= 7, `expected at least 7 blocked attempts, saw ${payload.blocked}`)
  const rows = readFileSync(audit, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
  assert.ok(rows.filter(row => row.allowed === false).length >= 7, 'every blocked attempt must be audited')
  assert.ok(rows.some(row => row.allowed === true && String(row.target).includes('127.0.0.1')), 'loopback attempts are audited as allowed')
})

test('fake provider adapter streams every scripted shape', () => {
  const fixtureUrl = new URL('../tests/fixtures/myfish-fake-provider.ts', import.meta.url).href
  const script = `
import { FakeLlmAdapter } from ${JSON.stringify(fixtureUrl)}
const adapter = new FakeLlmAdapter()
adapter.enqueueText('hello')
adapter.enqueueToolCall('read_file', { path: 'README.md' })
const options = { provider: 'fake-myfish', model: 'fake-model', messages: [{ role: 'user', content: 'hi' }], system: 'sys' }
const collect = async signal => { const chunks = []; for await (const chunk of adapter.stream({ ...options, ...(signal ? { signal } : {}) })) chunks.push(chunk); return chunks }
const shapes = []
const textChunks = await collect()
shapes.push({ shape: 'text', chunks: textChunks.length, text: JSON.stringify(textChunks).includes('hello') })
const toolChunks = await collect()
shapes.push({ shape: 'tool', chunks: toolChunks.length, tool: JSON.stringify(toolChunks).includes('read_file') })
adapter.failNext('throw')
try { await collect(); shapes.push({ shape: 'throw', threw: false }) } catch { shapes.push({ shape: 'throw', threw: true }) }
adapter.failNext('malformed')
const malformed = await collect()
shapes.push({ shape: 'malformed', chunks: malformed.length, badChunk: JSON.stringify(malformed).includes('fake-malformed-chunk') })
const controller = new AbortController()
adapter.failNext('hang')
const hang = collect(controller.signal)
controller.abort()
let hung = false
try { await hang } catch { hung = true }
shapes.push({ shape: 'hang', aborted: hung })
process.stdout.write(JSON.stringify({ shapes, requests: adapter.requests.length }))
`
  const probe = spawnSync('/usr/bin/node', ['--experimental-strip-types', '--input-type=module', '-e', script], { encoding: 'utf8', timeout: 60_000 })
  assert.equal(probe.status, 0, probe.stderr?.slice(0, 1200))
  const payload = JSON.parse(probe.stdout.trim().split('\n').at(-1))
  const byShape = new Map(payload.shapes.map(entry => [entry.shape, entry]))
  assert.ok(byShape.get('text')?.text === true, 'text shape streams its scripted text')
  assert.ok(byShape.get('tool')?.tool === true, 'tool shape streams the scripted call')
  assert.equal(byShape.get('throw')?.threw, true, 'throw shape rejects')
  // 真断言：malformed 形状必须真的产出那条坏 chunk（>=0 的写法是恒真的空断言，不能算证据）
  assert.equal(byShape.get('malformed')?.chunks, 1, 'malformed shape yields exactly the bad chunk')
  assert.equal(byShape.get('malformed')?.badChunk, true, 'malformed shape emits the deliberately broken chunk')
  assert.equal(payload.requests, 5, 'five requests were recorded (one per shape)')
})

// ---------------------------------------------------------------- remote-env.sh (synthetic copy with a test root)

function envScriptCopy(testRoot) {
  const copy = join(tmp('envcopy'), 'env.sh')
  mkdirSync(dirname(copy), { recursive: true })
  const text = readFileSync(ENV_SH, 'utf8').replace('ROOT_EXPECTED="/path/to/myfish-test/myfish-r1-r2"', `ROOT_EXPECTED="${testRoot}"`)
  writeFileSync(copy, text, { mode: 0o700 })
  return copy
}

function envRun(script, root, batch, actionArgs, expectFail = false, input = undefined) {
  const result = spawnSync('bash', [script, ...actionArgs], { cwd: '/tmp', encoding: 'utf8', timeout: 30_000, input })
  if (!expectFail && result.status !== 0) throw new Error(`env action failed unexpectedly: ${actionArgs.join(' ')}\n${result.stderr}`)
  return result
}

function makeBatch(script, root, batch) {
  // The volume-first contract moved the inner layout into the mounted volume; the synthetic
  // harness emulates the inner tree directly (no loop/mount in synthetic tests).
  const bro = join(root, batch, '0.2.1-rc.2')
  for (const dir of ['runtime', 'src', 'baseline', 'home', 'dsh-home', 'cache', 'tmp', 'config', 'state', 'logs', 'run', 'scripts']) {
    mkdirSync(join(bro, dir), { recursive: true, mode: 0o700 })
  }
  writeFileSync(join(bro, '.myfish-batch'), batch + '\n')
  writeFileSync(join(bro, 'config', 'batch.json'), `{"batch_id":"${batch}","download_total_bytes":2147483648,"max_bytes":2147483648}\n`)
  assert.ok(existsSync(join(bro, '.myfish-batch')))
  assert.equal(readFileSync(join(bro, '.myfish-batch'), 'utf8').trim(), batch)
  return bro
}

/** True once the process is gone or a reaped-pending zombie (killed successfully either way). */
function processGone(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, { encoding: 'latin1' })
    return stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z')
  } catch { return true }
}
function sleepInside(dir) {
  const child = spawn('setsid', ['bash', '-c', `cd '${dir}' && exec sleep 60`], { stdio: 'ignore' })
  // wait until /proc/<pid>/cwd points inside dir
  const until = Date.now() + 5000
  while (Date.now() < until) {
    try { if (readlinkSync(`/proc/${child.pid}/cwd`).includes(dir)) return child.pid } catch { /* not yet */ }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)
  }
  throw new Error('spawned process never entered its directory')
}
const wait = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

test('remote-env: dirs-prepare idempotent; rejects wrong root/batch; symlink ancestors rejected', () => {
  const root = join(tmp('envroot'), 'myfish-r1-r2')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const script = envScriptCopy(root)
  const batch = 'u-20261110T000000Z-1a2b3c4d'
  makeBatch(script, root, batch)
  makeBatch(script, root, batch) // idempotent
  assert.equal(envRun(script, root, batch, ['dirs-prepare', '/tmp/other-root', batch], true).status > 0, true, 'foreign root refused')
  assert.equal(envRun(script, root, batch, ['dirs-prepare', root, 'not-a-batch'], true).status > 0, true, 'bad batch refused')
  const evil = `${root}-evil`
  mkdirSync(evil, { recursive: true })
  symlinkSync(root, `${evil}/link`)
  assert.equal(envRun(script, root, batch, ['dirs-prepare', `${evil}/link`, batch], true).status > 0, true, 'symlink root refused')
  rmSync(root, { recursive: true, force: true })
  rmSync(evil, { recursive: true, force: true })
})

test('remote-env tree-stop kills only registration-chain nodes; neighbor, unknown descendant and PID reuse are safe', () => {
  const root = join(tmp('envtree'), 'myfish-r1-r2')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const script = envScriptCopy(root)
  const batch = 'u-20261110T000000Z-1a2b3c4d'
  const bro = makeBatch(script, root, batch)
  const ours = sleepInside(join(bro, 'home'))
  envRun(script, root, batch, ['register-root', root, batch, 'synthetic-root', String(ours)])
  const neighbor = sleepInside(join(bro, 'home')) // same cwd, unrelated PID/parent chain
  envRun(script, root, batch, ['tree-stop', root, batch, String(ours)])
  wait(500)
  assert.equal(processGone(ours), true, 'registered process must be stopped')
  assert.equal(processGone(neighbor), false, 'neighbor with matching cwd alone must survive')
  spawnSync('kill', ['-9', String(neighbor)])
  // A changed-cwd child is selected only because /proc parent chain proves it belongs to this registered root.
  const changedRoot = spawn('setsid', ['bash', '-c', `cd '${join(bro, 'home')}' || exit 1; (cd /tmp && exec sleep 60) & wait`], { stdio: 'ignore' })
  wait(500)
  const childList = readFileSync(`/proc/${changedRoot.pid}/task/${changedRoot.pid}/children`, 'utf8').trim()
  assert.ok(childList, 'changed-cwd child must be present')
  const changedChild = Number(childList.split(/\s+/)[0])
  envRun(script, root, batch, ['register-root', root, batch, 'changed-cwd-root', String(changedRoot.pid)])
  envRun(script, root, batch, ['tree-stop', root, batch, String(changedRoot.pid)])
  assert.equal(processGone(changedChild), true, 'changed-cwd descendant with verified parent chain is stopped')
  assert.ok(existsSync(join(bro, 'run', 'processes', 'stopped', `${changedChild}.reg`)), 'changed-cwd child has a retained registration record')
  const reused = sleepInside(join(bro, 'home'))
  envRun(script, root, batch, ['register-root', root, batch, 'reused-root', String(reused)])
  const regPath = join(bro, 'run', 'processes', `${reused}.reg`)
  const registration = readFileSync(regPath, 'utf8').trim().split('|')
  registration[3] = 'wrong-starttime'
  writeFileSync(regPath, registration.join('|') + '\\n')
  const refusedReuse = envRun(script, root, batch, ['tree-stop', root, batch, String(reused)], true)
  assert.ok(refusedReuse.status > 0, 'registration with wrong starttime must refuse PID reuse')
  assert.equal(processGone(reused), false, 'wrong-starttime registration must not kill the live PID')
  spawnSync('kill', ['-9', String(reused)])
  const foreign = spawn('setsid', ['bash', '-c', 'cd /tmp && exec sleep 60'], { stdio: 'ignore', detached: true })
  wait(400)
  const refusedUnknown = envRun(script, root, batch, ['tree-stop', root, batch, String(foreign.pid)], true)
  assert.ok(refusedUnknown.status > 0, 'unregistered process outside root must be refused')
  spawnSync('kill', ['-9', String(foreign.pid)])
  rmSync(root, { recursive: true, force: true })
})

test('remote-env safe root-remove requires a matching evidence manifest and quarantines before deletion', () => {
  const root = join(tmp('envrm'), 'myfish-r1-r2')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const script = envScriptCopy(root)
  const batch = 'u-20261110T000000Z-1a2b3c4d'
  const bro = makeBatch(script, root, batch)
  assert.ok(envRun(script, root, batch, ['root-remove', root, batch], true).status > 0, 'no manifest refused')
  const fake = JSON.stringify({ schema_version: '1.0', files: [{ path: 'missing.json', sha256: 'a'.repeat(64), bytes: 1 }] })
  const fakeSha = createHash('sha256').update(fake).digest('hex')
  assert.ok(envRun(script, root, batch, ['root-remove', root, batch, '--evidence-collected'], true).status > 0, 'legacy flag refused')
  assert.ok(envRun(script, root, batch, ['evidence-manifest-stage', root, batch, fakeSha], false, fake).status === 0)
  const ours = sleepInside(join(bro, 'home'))
  assert.ok(envRun(script, root, batch, ['root-remove', root, batch, '--evidence-manifest', fakeSha], true).status > 0, 'live process blocks removal')
  spawnSync('kill', ['-9', String(ours)])
  wait(500)
  const goodText = JSON.stringify({ schema_version: '1.0', files: [{ path: 'result.txt', sha256: 'b'.repeat(64), bytes: 1, local_only: true }] })
  const goodSha = createHash('sha256').update(goodText).digest('hex')
  envRun(script, root, batch, ['evidence-manifest-stage', root, batch, goodSha], false, goodText)
  envRun(script, root, batch, ['root-remove', root, batch, '--evidence-manifest', goodSha])
  assert.equal(existsSync(bro), false, 'batch root must be gone')
  assert.ok(existsSync(root), 'project parent must survive')
  rmSync(root, { recursive: true, force: true })
})

// ---------------------------------------------------------------- B07 control/volume synthetic negatives

test('remote-env helper defines every action exactly once (stale duplicates must never shadow fixes)', () => {
  const text = readFileSync(ENV_SH, 'utf8')
  const names = [...text.matchAll(/^([a-z_]+)\(\) \{/gm)].map(match => match[1])
  const duplicates = names.filter((name, index) => names.indexOf(name) !== index)
  assert.deepEqual(duplicates, [], `duplicate helper function definitions: ${[...new Set(duplicates)].join(', ')}`)
})

test('remote-env control/volume: privileged actions refuse as non-root and in wrong order', () => {
  const root = join(tmp('envctl'), 'myfish-r1-r2')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const script = envScriptCopy(root)
  const batch = 'u-20261110T000000Z-1a2b3c4d'
  assert.ok(envRun(script, root, batch, ['control-init', root, batch], true).status > 0, 'control-init requires root')
  assert.ok(envRun(script, root, batch, ['volume-create', root, batch], true).status > 0, 'volume-create requires root')
  assert.ok(envRun(script, root, batch, ['volume-stop', root, batch, '--evidence-manifest', 'a'.repeat(64)], true).status > 0, 'volume-stop requires root')
  assert.ok(envRun(script, root, batch, ['volume-stop', root, batch, '--wrong-flag'], true).status > 0, 'volume-stop rejects a wrong flag shape even before root check')
  rmSync(root, { recursive: true, force: true })
})

test('remote-env dirs-prepare refuses a version root that is not a mounted ext4 volume', () => {
  const root = join(tmp('envdirs'), 'myfish-r1-r2')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const script = envScriptCopy(root)
  const batch = 'u-20261110T000000Z-1a2b3c4d'
  const bro = join(root, batch, '0.2.1-rc.2')
  mkdirSync(join(bro, 'run'), { recursive: true })
  writeFileSync(join(bro, '.myfish-batch'), batch + '\n')
  assert.ok(envRun(script, root, batch, ['dirs-prepare', root, batch], true).status > 0, 'unmounted version root must be refused')
  rmSync(root, { recursive: true, force: true })
})

test('remote-env parent-probe is read-only and truthful; guard-latch reports markers and heartbeat age', () => {
  const root = join(tmp('envprobe'), 'myfish-r1-r2')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const script = envScriptCopy(root)
  const batch = 'u-20261110T000000Z-1a2b3c4d'
  const absent = envRun(script, root, batch, ['parent-probe', root, batch])
  assert.match(absent.stdout, /state=absent/, 'absent batch reported absent')
  const bro = makeBatch(script, root, batch)
  const present = envRun(script, root, batch, ['parent-probe', root, batch])
  assert.match(present.stdout, /state=present marker_ok=1 meter_state=0 processes=0/, 'present batch reported with marker ok and no processes')
  const latch = envRun(script, root, batch, ['guard-latch', root, batch])
  assert.match(latch.stdout.trim().split('\n')[0], /^GUARD_LATCH fired=none heartbeat_age_ms=\d+ heartbeat_seq=\d+ watcher_expected=\d+ watcher_identity_ok=\d+$/, 'latch emits one parseable verdict line')
  // A pidfile whose identity names a DIFFERENT live PID must not count as a healthy watcher.
  writeFileSync(join(bro, 'run', 'resource-watch-x.pid'), '99999999')
  writeFileSync(join(bro, 'run', 'resource-watch-x.identity'), '12345|0|0|/')
  const mismatch = envRun(script, root, batch, ['guard-latch', root, batch])
  assert.match(mismatch.stdout, /watcher_identity_ok=0/, 'pidfile/identity PID mismatch is surfaced')
  rmSync(join(bro, 'run', 'resource-watch-x.pid'), { force: true })
  rmSync(join(bro, 'run', 'resource-watch-x.identity'), { force: true })
  writeFileSync(join(bro, 'run', '.resource-guard-fired'), 'x')
  const latched = envRun(script, root, batch, ['guard-latch', root, batch])
  assert.match(latched.stdout.trim(), /fired=resource/, 'fired marker is surfaced by the latch')
  rmSync(root, { recursive: true, force: true })
})

test('parent-remove quarantines the old root, refuses live processes, and never touches a mount', () => {
  const root = join(tmp('envpremove'), 'myfish-r1-r2')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const script = envScriptCopy(root)
  const batch = 'u-20261110T000000Z-1a2b3c4d'
  const bro = makeBatch(script, root, batch)
  const ours = sleepInside(join(bro, 'home'))
  assert.ok(envRun(script, root, batch, ['parent-remove', root, batch, 'b'.repeat(64)], true).status > 0, 'live process blocks parent removal')
  spawnSync('kill', ['-9', String(ours)])
  wait(500)
  envRun(script, root, batch, ['parent-remove', root, batch, 'b'.repeat(64)])
  assert.equal(existsSync(bro), false, 'old root removed after quarantine')
  rmSync(root, { recursive: true, force: true })
})

test('physical disk accounting excludes the mounted volume content exactly once (B07 fix)', () => {
  // Mirrors disk_root_bytes' fixed du form: GNU du matches excludes against traversal names, so the
  // bare directory name is the only pattern that drops the mounted content from the container walk.
  const dir = tmp('du-exclude')
  mkdirSync(join(dir, '0.2.1-rc.2'), { recursive: true })
  writeFileSync(join(dir, 'image.bin'), Buffer.alloc(4096))
  writeFileSync(join(dir, '0.2.1-rc.2', 'inner.bin'), Buffer.alloc(4096))
  const plain = Number(spawnSync('du', ['-sb', dir], { encoding: 'utf8' }).stdout.split('\t')[0])
  const excluded = Number(spawnSync('du', ['-sb', '--exclude=0.2.1-rc.2', dir], { encoding: 'utf8' }).stdout.split('\t')[0])
  assert.ok(excluded > 0 && excluded < plain, 'the fixed bare-name exclude drops the mounted content from the walk')
  const oldForm = Number(spawnSync('du', ['-sb', '--exclude=./0.2.1-rc.2', dir], { encoding: 'utf8' }).stdout.split('\t')[0])
  assert.equal(oldForm, plain, 'the old ./-prefixed form is proven broken (regression guard for the review fix)')
  rmSync(dir, { recursive: true, force: true })
})

// ---------------------------------------------------------------- E01/B07 decision logic in the CLI

test('loadParentSeed floors only on download rows; disk/monitor rows never inflate the seed', () => {
  const ev = tmp('seed-floor')
  mkdirSync(join(ev, 'inputs'), { recursive: true })
  const rows = [
    { at: 't', kind: 'download_bytes', value: PARENT_DOWNLOAD_BYTES },
    { at: 't', kind: 'disk_peak_bytes', value: 1146829556 },
    { at: 't', kind: 'RESOURCE_MONITOR', event: 'complete' },
  ]
  const ledgerText = rows.map(r => JSON.stringify(r)).join('\n') + '\n'
  const ledgerPath = join(ev, 'parent-checkpoints.jsonl')
  writeFileSync(ledgerPath, ledgerText)
  const ledgerSha = createHash('sha256').update(ledgerText).digest('hex')
  writeFileSync(join(ev, 'inputs', 'budget-parent.json'), JSON.stringify({ schema_version: '1.0', parent_batch_id: PARENT_BATCH_ID, parent_bytes: PARENT_DOWNLOAD_BYTES, parent_checkpoints_sha256: ledgerSha }))
  const seed = loadParentSeed(ev, { parentLedgerPath: ledgerPath })
  assert.equal(seed.parent_bytes, PARENT_DOWNLOAD_BYTES, 'seed survives despite the huge disk row (kind filter works)')
  writeFileSync(join(ev, 'inputs', 'budget-parent.json'), JSON.stringify({ schema_version: '1.0', parent_batch_id: PARENT_BATCH_ID, parent_bytes: PARENT_DOWNLOAD_BYTES - 1, parent_checkpoints_sha256: ledgerSha }))
  assert.throws(() => loadParentSeed(ev, { parentLedgerPath: ledgerPath }), /below measured parent total/, 'below the download floor is refused')
})

test('loadParentSeed binds parent-final materials; any drift invalidates download admission', () => {
  const ev = tmp('seed-bind')
  mkdirSync(join(ev, 'inputs', 'parent-final'), { recursive: true })
  writeFileSync(join(ev, 'inputs', 'parent-final', 'm.txt'), 'material')
  const treeSha = hashTree(join(ev, 'inputs', 'parent-final'))
  const rows = [{ at: 't', kind: 'download_bytes', value: PARENT_DOWNLOAD_BYTES }]
  const ledgerPath = join(ev, 'parent-checkpoints.jsonl')
  writeFileSync(ledgerPath, JSON.stringify(rows[0]) + '\n')
  const ledgerSha = createHash('sha256').update(JSON.stringify(rows[0]) + '\n').digest('hex')
  writeFileSync(join(ev, 'inputs', 'budget-parent.json'), JSON.stringify({ schema_version: '1.0', parent_batch_id: PARENT_BATCH_ID, parent_bytes: PARENT_DOWNLOAD_BYTES, parent_checkpoints_sha256: ledgerSha, parent_originals_sha256: treeSha }))
  loadParentSeed(ev, { parentLedgerPath: ledgerPath })
  writeFileSync(join(ev, 'inputs', 'parent-final', 'm.txt'), 'tampered')
  assert.throws(() => loadParentSeed(ev, { parentLedgerPath: ledgerPath }), /download admission invalidated/, 'drifted parent materials are fatal')
})

test('same-hash install reuse: no prior receipt or hash drift refuses; matching probes reuse', () => {
  const noPrior = reuseDecision({ priorReceipt: undefined, probeHashes: { 'package.json': 'a'.repeat(64) }, expectedHashes: { 'package.json': 'a'.repeat(64) } })
  assert.equal(noPrior.reuse, false, 'no prior receipt refuses reuse')
  const failedPrior = reuseDecision({ priorReceipt: { exit_code: 1 }, probeHashes: { 'package.json': 'a'.repeat(64) }, expectedHashes: { 'package.json': 'a'.repeat(64) } })
  assert.equal(failedPrior.reuse, false, 'a failed prior install refuses reuse')
  const drift = reuseDecision({ priorReceipt: { exit_code: 0 }, probeHashes: { 'package.json': 'b'.repeat(64) }, expectedHashes: { 'package.json': 'a'.repeat(64) } })
  assert.equal(drift.reuse, false, 'lock/overlay hash drift forces reinstall')
  const ok = reuseDecision({ priorReceipt: { exit_code: 0 }, probeHashes: { 'package.json': 'a'.repeat(64), 'pnpm-lock.yaml': 'c'.repeat(64) }, expectedHashes: { 'package.json': 'a'.repeat(64), 'pnpm-lock.yaml': 'c'.repeat(64) } })
  assert.equal(ok.reuse, true, 'identical hashes with a prior success reuse the install')
  assert.equal(reuseDecision({ priorReceipt: { exit_code: 0 }, probeHashes: {}, expectedHashes: {} }).reuse, false, 'an empty expected-hash set never reuses')
  const incomplete = reuseDecision({ priorReceipt: { exit_code: 0 }, probeHashes: { 'package.json': 'a'.repeat(64) }, expectedHashes: { 'package.json': 'a'.repeat(64) }, required: ['package.json', 'package-lock.json'] })
  assert.equal(incomplete.reuse, false, 'a partial expected-hash set never reuses')
  assert.match(incomplete.reason, /package-lock\.json/)
})

test('guard latch: fired markers, stale heartbeats and unparsable responses lock the batch', () => {
  assert.ok(guardLatchProblems({ latchLine: 'GUARD_LATCH fired=none heartbeat_age_ms=999999 heartbeat_seq=0', localGuardRows: [] }).length === 0, 'no watcher + no guards is unlocked')
  assert.ok(guardLatchProblems({ latchLine: 'GUARD_LATCH fired=resource heartbeat_age_ms=999999 heartbeat_seq=0', localGuardRows: [] }).some(p => /remote guard marker/.test(p)), 'fired remote marker locks')
  assert.ok(guardLatchProblems({ latchLine: 'GUARD_LATCH fired=none heartbeat_age_ms=7000 heartbeat_seq=9', localGuardRows: [] }).some(p => /heartbeat age/.test(p)), 'heartbeat age > 5s locks')
  assert.ok(guardLatchProblems({ latchLine: 'GUARD_LATCH fired=none heartbeat_age_ms=999999 heartbeat_seq=0', localGuardRows: [{ kind: 'RESOURCE_GUARD', event: 'sampling-loss', phase: 'x' }] }).some(p => /local durable guard event/.test(p)), 'a durable local guard event locks even when remote markers are clean')
  assert.ok(guardLatchProblems({ latchLine: 'GARBAGE', localGuardRows: [] }).some(p => /unparsable/.test(p)), 'unparsable latch response locks')
  // A watcher pidfile was present but no heartbeat ever appeared: the watcher died before its first sample.
  assert.ok(guardLatchProblems({ latchLine: 'GUARD_LATCH fired=none heartbeat_age_ms=999999 heartbeat_seq=0 watcher_expected=1', localGuardRows: [] }).some(p => /no heartbeat was ever written/.test(p)), 'expected-but-silent watcher locks')
  assert.ok(guardLatchProblems({ latchLine: 'GUARD_LATCH fired=none heartbeat_age_ms=999999 heartbeat_seq=0 watcher_expected=0', localGuardRows: [] }).length === 0, 'no watcher expected stays unlocked')
})

test('preflight names every missing capability instead of passing vacuously', () => {
  const problems = preflightProblems({ localFree: 1000, localNodeVersion: '20.0.0', remoteFree: 1000, remoteAvailableMib: 10, tools: {}, loopSupport: false, ext4Support: false, mountAllowed: false })
  // 2026-11-13 user authorization removed the memory admission threshold (MIN_AVAILABLE_MEM_MIB=0),
  // so preflight no longer blocks on remote available memory; every other capability is still named.
  for (const frag of ['local fs free', 'remote fs free', 'remote tool missing: fallocate', 'remote tool missing: mkfs.ext4', 'loop device', 'ext4 filesystem', 'mount capability', 'local node version']) {
    assert.ok(problems.some(p => p.includes(frag)), `preflight problem expected: ${frag} in [${problems.join('; ')}]`)
  }
  const ok = preflightProblems({ localFree: 4_000_000_000, localNodeVersion: '22.23.4', remoteFree: 9_000_000_000, remoteAvailableMib: 500, tools: Object.fromEntries(['fallocate', 'mkfs.ext4', 'losetup', 'mount', 'umount', 'stat', 'df', 'findmnt', 'runuser', 'ss', 'node', 'bash'].map(t => [t, true])), loopSupport: true, ext4Support: true, mountAllowed: true })
  assert.equal(ok.length, 0, 'a fully capable environment passes preflight')
})

test('local write budget: block-rounded accounting, cap refusal, crash recovery keeps high-water', () => {
  const ev = tmp('localbudget')
  mkdirSync(join(ev, 'work'), { recursive: true })
  const ledger0 = localBudgetInit(ev)
  assert.ok(ledger0.committed_bytes > 0, 'initial scan accounts the existing tree')
  const before = ledger0.committed_bytes
  writeTextAtomic(join(ev, 'work', 'a.txt'), 'x'.repeat(5000)) // 2 blocks + tmp + dirent
  const after = readFileSync(join(ev, 'budget', 'local-write-budget.json'), 'utf8')
  const committed = JSON.parse(after).committed_bytes
  assert.ok(committed > before, 'committed grows by the allocated-block amount after a write')
  assert.throws(() => localBudgetReserveFor(join(ev, 'work', 'huge.bin'), 900_000_000), /local evidence budget exceeded/, 'a write over the 768MiB cap is refused before bytes hit disk')
  // crash recovery: fake pending entry from a crashed run, orphan tmp file keeps counting
  const ledgerPath = join(ev, 'budget', 'local-write-budget.json')
  const fake = JSON.parse(readFileSync(ledgerPath, 'utf8'))
  fake.pending_bytes = 12345
  fake.pending_entries = [{ rel: 'work/lost.bin', projected: 12345, at: new Date().toISOString() }]
  writeFileSync(ledgerPath, JSON.stringify(fake, null, 2) + '\n')
  const recovered = localBudgetInit(ev)
  // 2026-11-13 §D2: a crash-pending reservation is NOT zeroed. The file never appeared, so the reserved bytes stay
  // charged (the crashed writer may have died between reservation and the first byte); high-water never drops.
  assert.equal(recovered.pending_bytes, 12345, 'an unresolved crash-pending reservation stays charged')
  assert.ok(recovered.high_water_bytes >= recovered.committed_bytes + recovered.pending_bytes, 'high-water never resets downward')
  // A pending entry is resolved ONLY by the matching committed nonce: an existing target may be the OLD file
  // of a replacement whose rename never happened.
  const present = JSON.parse(readFileSync(ledgerPath, 'utf8'))
  present.pending_bytes = 4096
  present.pending_entries = [{ rel: 'work/a.txt', projected: 4096, nonce: 'lost-write', at: new Date().toISOString() }]
  present.commits = { 'work/other.txt': 'different-write' }
  writeFileSync(ledgerPath, JSON.stringify(present, null, 2) + '\n')
  assert.equal(localBudgetInit(ev).pending_bytes, 4096, 'target existence alone does not resolve a crash-pending replacement')
  const done = JSON.parse(readFileSync(ledgerPath, 'utf8'))
  done.commits = { 'work/a.txt': 'lost-write' }
  writeFileSync(ledgerPath, JSON.stringify(done, null, 2) + '\n')
  assert.equal(localBudgetInit(ev).pending_bytes, 0, 'the matching committed nonce resolves the reservation')
  // A malformed crash-pending row is fatal, never silently dropped (which would zero unknown pending bytes).
  const badPending = JSON.parse(readFileSync(ledgerPath, 'utf8'))
  badPending.pending_bytes = 4096
  badPending.pending_entries = [{ rel: 'work/corrupt.bin', projected: 'not-a-number' }]
  writeFileSync(ledgerPath, JSON.stringify(badPending, null, 2) + '\n')
  assert.throws(() => localBudgetInit(ev), /malformed pending reservation/, 'a corrupt pending row fails closed')
  // One OS-level writer per evidence root: a real second process is refused while this one holds the lock.
  const second = spawnSync(process.execPath, ['-e', `import(${JSON.stringify(CLI)}).then(m => m.localBudgetInit(${JSON.stringify(ev)}))`], { encoding: 'utf8' })
  assert.notEqual(second.status, 0, 'a second local writer cannot enter the same evidence root')
  assert.match(String(second.stderr), /another local writer/, 'the refusal names the writer lock')
  // Replacement projection keeps the OLD allocation plus the new temp (old+new coexist until rename).
  writeTextAtomic(join(ev, 'work', 'large.bin'), 'x'.repeat(100_000))
  const replacement = localBudgetReserveFor(join(ev, 'work', 'large.bin'), 1000)
  assert.ok(replacement.projected > 100_000, 'old+new coexist high-water is projected for a shrinking replacement')
  rmSync(ev, { recursive: true, force: true })
})

test('local write budget counts a deleted-but-still-open file until it is closed', () => {
  const ev = tmp('localdeleted')
  mkdirSync(join(ev, 'work'), { recursive: true })
  const path = join(ev, 'work', 'open.bin')
  writeFileSync(path, 'y'.repeat(20_000))
  const fd = openSyncForSpec(path)
  try {
    unlinkSpec(path)
    const ledger = localBudgetInit(ev)
    assert.ok(ledger.committed_bytes >= 20_000, 'an unlinked open file still consumes the evidence budget')
  } finally { closeSpec(fd); rmSync(ev, { recursive: true, force: true }) }
})

test('B07 disk admission requires an explicit mounted/unmounted state (a mounted df failure is not "unmounted")', () => {
  const mounted = 'DISK_STATUS 1000 9000000000 42\nVOLUME_MOUNT_STATE 1\nVOLUME_STATUS_USED_FREE 500 4000000000\n'
  assert.equal(parseDiskStatus(mounted).volumeMounted, true)
  assert.throws(() => parseDiskStatus('DISK_STATUS 1000 9000000000 42\nVOLUME_MOUNT_STATE 1\nVOLUME_STATUS_USED_FREE 0 0\n'), /meters zero while mounted/)
  assert.throws(() => parseDiskStatus('DISK_STATUS 1000 9000000000 42\nVOLUME_MOUNT_STATE 1\nVOLUME_STATUS_USED_FREE 10 1000\n'), /volume free/)
  assert.throws(() => parseDiskStatus('DISK_STATUS 1000 9000000000 42\nVOLUME_MOUNT_STATE 0\n'), /not mounted/)
  const unmounted = parseDiskStatus('DISK_STATUS 1000 9000000000 42\nVOLUME_MOUNT_STATE 0\nVOLUME_STATUS_USED_FREE 0 0\n', { allowUnmountedVolume: true })
  assert.equal(unmounted.volumeMounted, false)
  assert.throws(() => parseDiskStatus('DISK_STATUS 1000 9000000000 42\n'), /mount state missing/)
})

test('collect inventory refuses truncation, count mismatch, duplicates and escaping paths', () => {
  const sha = 'a'.repeat(64)
  const valid = `ENTRY 12 ${sha} logs/a.log\nENTRY 3 ${sha} logs/b.log\nCOLLECT_LIST_COUNT 2\nCOLLECT_LIST_END\n`
  assert.equal(parseCollectInventory(valid, 'logs').entries.length, 2)
  assert.throws(() => parseCollectInventory(`ENTRY 12 ${sha} logs/a.log\nCOLLECT_LIST_COUNT 1\n`, 'logs'), /completion marker/)
  assert.throws(() => parseCollectInventory(`ENTRY 12 ${sha} logs/a.log\nCOLLECT_LIST_COUNT 2\nCOLLECT_LIST_END\n`, 'logs'), /declares 2 files but listed 1/)
  assert.throws(() => parseCollectInventory(`ENTRY 12 ${sha} logs/a.log\nENTRY 12 ${sha} logs/a.log\nCOLLECT_LIST_COUNT 2\nCOLLECT_LIST_END\n`, 'logs'), /duplicates/)
  assert.throws(() => parseCollectInventory(`ENTRY 12 ${sha} ../escape\nCOLLECT_LIST_COUNT 1\nCOLLECT_LIST_END\n`, 'logs'), /escapes/)
  assert.throws(() => parseCollectInventory(`ENTRY 12 ${sha} logs/a.log\nENTRY nope\nCOLLECT_LIST_COUNT 1\nCOLLECT_LIST_END\n`, 'logs'), /unparsable/)
})

test('install reuse matches the REAL receipt id shape and selects the newest successful step', () => {
  const ev = tmp('priorinstall')
  mkdirSync(join(ev, 'commands'), { recursive: true })
  const step = (id, code) => ({ id, exit_code: code })
  writeFileSync(join(ev, 'commands', 'install-baseline.json'), JSON.stringify({ stage: 'baseline', steps: [
    step('install-baseline-runtime-npm-ci-100', 0), step('install-baseline-install-sa-150', 0), step('install-baseline-install-qq-160', 1) ] }))
  writeFileSync(join(ev, 'commands', 'install-r1.json'), JSON.stringify({ stage: 'r1', steps: [
    step('install-r1-runtime-npm-ci-200', 0), step('install-r1-install-sa-210', 0) ] }))
  assert.equal(priorInstallStep(ev, 'runtime-npm-ci', 'r1')?.stage, 'r1', 'newest runtime step wins within allowed stages')
  assert.equal(priorInstallStep(ev, 'runtime-npm-ci', 'r1')?.step.id, 'install-r1-runtime-npm-ci-200')
  assert.equal(priorInstallStep(ev, 'install-sa', 'r1')?.stage, 'r1')
  assert.equal(priorInstallStep(ev, 'runtime-npm-ci', 'baseline')?.step.id, 'install-baseline-runtime-npm-ci-100', 'a baseline install cannot borrow a future r1 receipt')
  // A failed attempt is RETURNED (not skipped): the caller must see exit_code != 0 and refuse reuse instead of
  // falling back to an older green receipt that may predate a partial tree.
  const failed = priorInstallStep(ev, 'install-qq', 'r1')
  assert.equal(failed?.step.exit_code, 1)
  assert.equal(reuseDecision({ priorReceipt: failed?.step, probeHashes: {}, expectedHashes: {} }).reuse, false)
  // A newer failed attempt hides the older green one for the same step.
  writeFileSync(join(ev, 'commands', 'install-r1.json'), JSON.stringify({ stage: 'r1', steps: [
    step('install-r1-runtime-npm-ci-300', 1), step('install-r1-install-sa-210', 0) ] }))
  assert.equal(priorInstallStep(ev, 'runtime-npm-ci', 'r1')?.step.exit_code, 1, 'the newest attempt is returned even when it failed')
  // A failed RAW receipt (the aggregate is never written after an abort) must still block a fallback.
  writeFileSync(join(ev, 'commands', 'install-r1-runtime-npm-ci-400.json'), JSON.stringify({ id: 'install-r1-runtime-npm-ci-400', exit_code: 1, kind: 'ssh' }))
  assert.equal(priorInstallStep(ev, 'runtime-npm-ci', 'r1')?.step.exit_code, 1, 'a failed raw attempt is not hidden by an older green aggregate')
  assert.equal(priorInstallStep(ev, 'runtime-npm', 'r1'), undefined, 'prefixes do not match another step')
  // A future-stage receipt is never borrowed by an earlier stage.
  writeFileSync(join(ev, 'commands', 'install-r2.json'), JSON.stringify({ stage: 'r2', steps: [step('install-r2-runtime-npm-ci-500', 0)] }))
  assert.equal(priorInstallStep(ev, 'runtime-npm-ci', 'r1')?.step.exit_code, 1, 'r1 cannot borrow an r2 receipt')
  assert.ok(requiredWorkspaceDeps('sa').includes('@deepseek-ai/dsh-agent'), 'workspace completeness checks direct deps by name')
  rmSync(ev, { recursive: true, force: true })
})

test('required SDK packages are verified by name, not by a directory count', () => {
  const required = requiredSdkPackages()
  assert.equal(required.length, 24, `the lock is generated from the 24-name peer union, got ${required.length}`)
  assert.ok(required.includes('@deepseek-ai/dsh-agent'), 'the agent SDK is required')
  assert.ok(required.includes('@deepseek-ai/dsh-agent-default-model'), 'the QQ-only peer is in the union')
  assert.ok(!required.includes('@deepseek-ai/dsh-settings'), 'a dev-only package is not demanded from the runtime tree')
  assert.ok(required.every(name => name.startsWith('@deepseek-ai/')), 'only @deepseek-ai packages are in the set')
})

test('tool binding refuses script drift and a helper that does not match the frozen candidate', () => {
  const current = currentToolScripts()
  const revision = { tool_scripts: { ...current } }
  assert.deepEqual(toolBindingProblems({ stage: 'r1', revision, currentScripts: current, deployedHelper: current['scripts/myfish-remote-env.sh'] }), [])
  const drifted = { ...current, 'scripts/myfish-r1-r2.mjs': '0'.repeat(64) }
  assert.ok(toolBindingProblems({ stage: 'r1', revision, currentScripts: drifted, deployedHelper: current['scripts/myfish-remote-env.sh'] }).some(p => /changed after sync/.test(p)))
  assert.ok(toolBindingProblems({ stage: 'r1', revision, currentScripts: current, deployedHelper: undefined }).some(p => /not recorded/.test(p)))
  assert.ok(toolBindingProblems({ stage: 'r1', revision, currentScripts: current, deployedHelper: '1'.repeat(64) }).some(p => /does not match/.test(p)))
  assert.ok(toolBindingProblems({ stage: 'r1', revision: undefined, currentScripts: current, deployedHelper: '1'.repeat(64) }).some(p => /no frozen tool_scripts binding/.test(p)))
})

test('B07 helper wiring keeps the bare-name du exclude and the decoupled fast disk sampler', () => {
  const text = readFileSync(ENV_SH, 'utf8')
  const diskStart = text.indexOf('disk_root_bytes() {')
  const diskFn = text.slice(diskStart, text.indexOf('\n}', diskStart))
  assert.match(diskFn, /exclude=\(--exclude="\$\(basename "\$bro"\)"\)/, 'the live helper must exclude the mounted volume by bare name')
  assert.doesNotMatch(diskFn, /--exclude=\.\//, 'the old ./-prefixed no-op exclude must not return')
  const watchStart = text.indexOf('resource_watch_loop() {')
  const watchFn = text.slice(watchStart, text.indexOf('\nresource_watch_start() {', watchStart))
  assert.match(watchFn, /resource-watch-\$phase\.disk/, 'slow disk measurement runs in a separate cache worker')
  assert.match(watchFn, /disk-sample-stale/, 'a stale/missing disk sample fails closed')
  assert.equal((watchFn.match(/disk_root_bytes/g) ?? []).length, 1, 'du is called only by the low-frequency worker, never by the 1s loop')
  assert.match(watchFn, /resource_watch_loop[\s\S]*\) &/u, 'the disk worker is backgrounded')
})

test('parent-final anchor hashes exclude both anchor receipts but still detect material drift', () => {
  const dir = tmp('parentfinal')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'parent-raw-materials.txt'), 'material')
  const material = hashTree(dir, { excludeNames: ['parent-finalize.json', 'parent-probe-absent.txt'] })
  const firstDir = tmp('parentfinalreceipt')
  mkdirSync(firstDir, { recursive: true })
  writeFileSync(join(firstDir, 'parent-raw-materials.txt'), 'material')
  writeFileSync(join(firstDir, 'parent-finalize.json'), '{"anchor":1}')
  assert.equal(hashTree(firstDir, { excludeNames: ['parent-finalize.json', 'parent-probe-absent.txt'] }), material)
  writeFileSync(join(firstDir, 'parent-probe-absent.txt'), 'probe retry')
  assert.equal(hashTree(firstDir, { excludeNames: ['parent-finalize.json', 'parent-probe-absent.txt'] }), material, 'a retry receipt does not change the anchor')
  writeFileSync(join(firstDir, 'parent-raw-materials.txt'), 'changed')
  assert.notEqual(hashTree(firstDir, { excludeNames: ['parent-finalize.json', 'parent-probe-absent.txt'] }), material, 'real material drift still fails')
  rmSync(dir, { recursive: true, force: true }); rmSync(firstDir, { recursive: true, force: true })
})

test('gate rejects a receipt produced by a different tool candidate', () => {
  const ev = tmp('toolreceipt')
  mkdirSync(join(ev, 'commands'), { recursive: true })
  const frozen = { 'scripts/a.mjs': 'a'.repeat(64) }
  mkdirSync(join(ev, 'source'), { recursive: true })
  writeFileSync(join(ev, 'source', 'revision-r1.json'), JSON.stringify({ tool_scripts: frozen }))
  writeFileSync(join(ev, 'commands', 'guard-local-1.json'), JSON.stringify({ id: 'guard-local-1', tool_scripts: frozen }))
  assert.deepEqual(toolReceiptProblems({ ev, stage: 'r1' }), [])
  writeFileSync(join(ev, 'commands', 'guard-local-2.json'), JSON.stringify({ id: 'guard-local-2', tool_scripts: { 'scripts/a.mjs': 'b'.repeat(64) } }))
  assert.ok(toolReceiptProblems({ ev, stage: 'r1' }).some(p => /different tool candidate/.test(p)))
  writeFileSync(join(ev, 'commands', 'guard-local-3.json'), JSON.stringify({ id: 'guard-local-3' }))
  assert.ok(toolReceiptProblems({ ev, stage: 'r1' }).some(p => /guard receipt .* has no tool_scripts/.test(p)), 'a guard receipt without the binding is a blocker, not skipped')
  writeFileSync(join(ev, 'commands', 'install-baseline-x-100.json'), JSON.stringify({ id: 'install-baseline-x-100', tool_scripts: frozen }))
  assert.ok(toolReceiptProblems({ ev, stage: 'r1' }).some(p => /baseline has no frozen/.test(p)), 'an unbound stage is a blocker, not a pass')
  rmSync(ev, { recursive: true, force: true })
})

test('control_lifecycle embedded program is valid JavaScript, not shell text', () => {
  const text = readFileSync(ENV_SH, 'utf8')
  const start = text.indexOf('control_lifecycle() {')
  const end = text.indexOf('\n}\n\ncontrol_init() {', start)
  const fn = text.slice(start, end)
  const js = /\/usr\/bin\/node -e '([\s\S]*?)' \|\|/u.exec(fn)?.[1]
  assert.ok(js !== undefined && js.includes('fs.renameSync'), 'the lifecycle program is embedded as JavaScript')
  assert.doesNotThrow(() => new Function(js), 'the embedded program must parse as JavaScript')
  assert.doesNotMatch(js, /^\s*(#|projected=|\[ |printf )/mu, 'no shell lines may be embedded in the JS')
})

test('control_ledger_entry treats an absent committed key as 0 but a malformed value as fatal', () => {
  const text = readFileSync(ENV_SH, 'utf8')
  const start = text.indexOf('control_ledger_entry() {')
  const fn = text.slice(start, text.indexOf('\n}', start) + 2)
  const ev = tmp('ledgerentry')
  const ledger = join(ev, 'reservations.json')
  const call = (doc) => {
    writeFileSync(ledger, JSON.stringify(doc))
    return spawnSync('bash', ['-c', `die() { return 3; }\n${fn}\ncontrol_ledger_entry "$1" lifecycle.jsonl`, '-', ledger], { encoding: 'utf8' })
  }
  const absent = call({ schema_version: '1.0', committed: {} })
  assert.equal(absent.status, 0, absent.stderr)
  assert.equal(absent.stdout.trim(), '0', 'a first lifecycle append starts from zero')
  const present = call({ schema_version: '1.0', committed: { 'lifecycle.jsonl': 4096 } })
  assert.equal(present.stdout.trim(), '4096')
  const corrupt = call({ schema_version: '1.0', committed: { 'lifecycle.jsonl': 'not-a-number' } })
  assert.notEqual(corrupt.status, 0, 'a malformed committed value is fatal, not zero')
  rmSync(ev, { recursive: true, force: true })
})

test('control_lifecycle embedded program keeps the numeric committed shape and includes initial_bytes', () => {
  const text = readFileSync(ENV_SH, 'utf8')
  const start = text.indexOf('control_lifecycle() {')
  const end = text.indexOf('\n}\n\ncontrol_init() {', start)
  const js = /\/usr\/bin\/node -e '([\s\S]*?)' \|\|/u.exec(text.slice(start, end))?.[1]
  assert.ok(js !== undefined)
  const ev = tmp('lifecyclejs')
  const ledger = join(ev, 'reservations.json')
  writeFileSync(ledger, JSON.stringify({ schema_version: '1.0', initial_bytes: 1000, committed: { other: 500 }, committed_bytes: 1500, high_water_bytes: 1500 }))
  const run = spawnSync(process.execPath, ['-e', js], { encoding: 'utf8', env: { ...process.env, LEDGER_REL: 'lifecycle.jsonl', LEDGER_ALLOC: '4096', LEDGER_PROJECTED: '4596', LEDGER_FILE: ledger } })
  assert.equal(run.status, 0, run.stderr)
  const after = JSON.parse(readFileSync(ledger, 'utf8'))
  assert.equal(after.committed['lifecycle.jsonl'], 4096, 'lifecycle stores the numeric committed shape used by control_write')
  assert.equal(after.committed_bytes, 1000 + 500 + 4096, 'initial_bytes plus all numeric entries')
  assert.ok(after.high_water_bytes >= 4596)
  rmSync(ev, { recursive: true, force: true })
})

test('collect listing uses pipefail so a failed find/stat/sha cannot emit a complete inventory', () => {
  const text = readFileSync(CLI, 'utf8')
  assert.match(text, /set -eo pipefail; cd \$\{q\(remotePath\)\}/, 'the inventory pipeline must fail when any stage fails')
})

test('control ledger arithmetic counts initial allocation and old+new coexistence', () => {
  const text = readFileSync(ENV_SH, 'utf8')
  assert.match(text, /let total = Number\(doc\.initial_bytes \?\? 0\);/, 'committed_bytes must include the seeded initial allocation')
  assert.match(text, /projected=\$\(\( committed \+ new_alloc \+ leftovers \)\)/, 'a control replace keeps the old allocation and adds the new temp')
  assert.doesNotMatch(text, /committed - old_alloc \+ new_alloc/, 'the old allocation must not be subtracted before the rename')
  assert.match(text, /head -c \$\(\( cap \+ 1 \)\) > "\$tmp"/, 'bounded temp write before the per-file cap check')
  assert.match(text, /if \(!Number\.isSafeInteger\(v\) \|\| v < 0\) process\.exit\(3\)/, 'invalid numeric ledger fields are fatal, not zero')
  assert.match(text, /doc\.committed\[process\.env\.LEDGER_REL\] = alloc;/, 'lifecycle stores the same numeric shape as control_write')
})

test('hashTree is deterministic and refuses symlinks', () => {
  const dir = tmp('hashtree')
  mkdirSync(join(dir, 'sub'), { recursive: true })
  writeFileSync(join(dir, 'a.txt'), 'A')
  writeFileSync(join(dir, 'sub', 'b.txt'), 'B')
  const first = hashTree(dir)
  const second = hashTree(dir)
  assert.equal(first, second, 'same content, same hash')
  symlinkSync('/etc/hostname', join(dir, 'sub', 'link'))
  assert.throws(() => hashTree(dir), /refuses symlink/, 'symlinked evidence content is refused')
  rmSync(dir, { recursive: true, force: true })
})

// ---------------------------------------------------------------- baseline fingerprint exceptions (§10.2)

const vitestReport = (suites) => ({ numTotalTests: suites.reduce((n, s) => n + s.assertionResults.length, 0), numPassedTests: 0, numFailedTests: 0, numFailedTestSuites: suites.filter(s => s.status === 'failed').length, testResults: suites })

test('vitest fingerprint keeps failing assertions and file-level errors apart', () => {
  const raw = vitestReport([
    { name: '/r/tests/a.spec.ts', status: 'passed', assertionResults: [{ fullName: 'ok', status: 'passed' }] },
    { name: '/r/tests/b.spec.ts', status: 'failed', assertionResults: [{ fullName: 'flaky timing', status: 'failed' }, { fullName: 'fine', status: 'passed' }] },
    { name: '/r/tests/c.spec.ts', status: 'failed', assertionResults: [] },
    { name: '/r/tests/d.spec.ts', status: 'failed', assertionResults: [{ fullName: 'skipped here', status: 'skipped' }] },
  ])
  const fp = vitestFailureFingerprint(raw)
  assert.deepEqual(fp.failures, [
    'tests/b.spec.ts :: flaky timing',
    'tests/c.spec.ts :: <file>',
    'tests/d.spec.ts :: skipped here',
  ])
  // 文件级失败不能被读成“没有失败断言”
  assert.equal(fp.failures.some(id => id.endsWith('<file>')), true)
  assert.equal(fp.stats.failed_suites, 3)
  const empty = vitestFailureFingerprint({ testResults: [] })
  assert.deepEqual(empty.failures, [])
})

test('qq control fingerprint parses FAIL names and the tally', () => {
  const stdout = 'PASS a\nFAIL b\n  FAIL indented is not a test line\nPASS c\nFAIL d\n\n176 passed, 5 failed\n'
  const fp = qqControlFingerprint(stdout)
  assert.deepEqual(fp.failures, ['b', 'd'])
  assert.deepEqual(fp.stats, { passed: 176, failed: 5 })
  assert.equal(qqControlFingerprint('no tally here').stats, null)
})

test('fingerprint comparison blocks only new failures', () => {
  const baseline = { failures: ['x', 'y'] }
  assert.deepEqual(compareFingerprint(baseline, { failures: ['x', 'y'] }).newFailures, [])
  assert.deepEqual(compareFingerprint(baseline, { failures: ['x', 'y', 'z'] }).newFailures, ['z'])
  assert.deepEqual(compareFingerprint(baseline, { failures: ['x'] }).resolved, ['y'])
  assert.equal(compareFingerprint(undefined, { failures: ['any'] }).newFailures.length, 1)
})

test('baseline evidence must hash-match before a candidate may inherit failures', () => {
  const ev = tmp('exceptions')
  mkdirSync(join(ev, 'output'), { recursive: true })
  mkdirSync(join(ev, 'results'), { recursive: true })
  const baselinePath = join(ev, 'results', 'baseline.json')
  writeFileSync(baselinePath, JSON.stringify(vitestReport([{ name: '/r/tests/a.spec.ts', status: 'failed', assertionResults: [{ fullName: 'known', status: 'failed' }] }])))
  const sha = createHash('sha256').update(readFileSync(baselinePath)).digest('hex')
  const write = (evidence) => writeFileSync(join(ev, 'output', 'exceptions.json'), JSON.stringify([{ id: 'BASE-X', kind: 'sa-vitest-full', reason: 'r', scope: 's', baseline_evidence: evidence }]))
  write({ ref: 'results/baseline.json', sha256: sha })
  assert.deepEqual(loadBaselineFingerprint(ev, 'sa-vitest-full').fingerprint.failures, ['tests/a.spec.ts :: known'])
  write({ ref: 'results/baseline.json', sha256: 'deadbeef'.padEnd(64, '0') })
  assert.throws(() => loadBaselineFingerprint(ev, 'sa-vitest-full'), /hash mismatch/)
  assert.throws(() => loadBaselineFingerprint(ev, 'qq-control'), /no baseline exception of kind qq-control/)
  rmSync(join(ev, 'output', 'exceptions.json'))
  assert.throws(() => loadBaselineFingerprint(ev, 'sa-vitest-full'), /exceptions\.json missing/)
})

test('gate re-derives the exception fingerprint from raw output and refuses every forged claim', () => {
  const sha = 'a'.repeat(64)
  const exceptions = [{ id: 'BASE-X', kind: 'sa-vitest-full', reason: 'r', scope: 's', baseline_evidence: { ref: 'results/baseline.json', sha256: sha } }]
  const baselineFp = { failures: ['tests/a.spec.ts :: known'], entries: [{ id: 'tests/a.spec.ts :: known', status: 'failed' }], stats: { total: 10, passed: 9, failed: 1, failed_suites: 1 } }
  const candidateRaw = (failures) => ({
    testResults: [
      { name: '/r/tests/a.spec.ts', status: 'failed', assertionResults: failures.map(name => ({ fullName: name, status: 'failed' })) },
      { name: '/r/tests/b.spec.ts', status: 'passed', assertionResults: [{ fullName: '[UT03-NEG-01] ok', status: 'passed' }] },
    ],
    numTotalTests: 12, numPassedTests: 12 - failures.length, numFailedTests: failures.length, numFailedTestSuites: 1,
  })
  // The baseline loader is hash-checked by the CLI; here it stands in for that verified fingerprint.
  const baselineOf = () => ({ id: 'BASE-X', kind: 'sa-vitest-full', ref: 'results/baseline.json', sha256: sha, fingerprint: baselineFp })
  const claimFor = (fingerprint) => ({
    id: 'BASE-X', kind: 'sa-vitest-full', baseline_ref: 'results/baseline.json', baseline_sha256: sha,
    baseline_stats: baselineFp.stats, candidate_stats: fingerprint.stats, candidate_entries: fingerprint.entries,
    candidate_ref: '/remote/logs/r1-sa-vitest-full.json',
    new_failures: compareFingerprint(baselineFp, fingerprint).newFailures,
    still_failing: compareFingerprint(baselineFp, fingerprint).stillFailing,
    resolved: compareFingerprint(baselineFp, fingerprint).resolved,
  })
  const fixture = (raw, claim) => gateFixture({
    requiredCommands: [{ id: 'verify-r1-vitest-full-1794000000000' }],
    exceptions, baselineOf,
    rawReceipt: id => ({ id, exit_code: 1, timed_out: false, baseline_exception: claim }),
    rederiveException: () => ({ kind: 'sa-vitest-full', fingerprint: vitestFailureFingerprint(raw), source: 'results/logs/r1-sa-vitest-full.json' }),
  })
  // 基线重现 + 无新增失败 → 放行（原始 exit 1 仍留在回执里）
  const same = vitestFailureFingerprint(candidateRaw(['known']))
  const accepted = deriveGate(fixture(candidateRaw(['known']), claimFor(same)))
  assert.equal(accepted.verdict, 'PASS')
  assert.equal(accepted.checked.exceptions, 1)
  // 篡改 claim：raw output 里有基线之外的失败，claim 却写 new_failures=[]
  const forged = fixture(candidateRaw(['known', 'tests/c.spec.ts :: brand new']), { ...claimFor(same), new_failures: [] })
  assert.equal(deriveGate(forged).verdict, 'BLOCKED')
  assert.match(deriveGate(forged).blockers.join(' '), /new \(non-baseline\) failures/)
  // 声明缺失 / 未声明 / 超时 / 空指纹 / 无 tally：一律阻断
  assert.equal(deriveGate(fixture(candidateRaw(['known']), undefined)).verdict, 'BLOCKED')
  assert.equal(deriveGate(gateFixture({ requiredCommands: [{ id: 'verify-r1-vitest-full-1794000000000' }], exceptions: [], baselineOf, rawReceipt: id => ({ id, exit_code: 1, baseline_exception: claimFor(same) }), rederiveException: () => ({ kind: 'sa-vitest-full', fingerprint: same }) })).verdict, 'BLOCKED')
  assert.equal(deriveGate(fixture(candidateRaw([]), { ...claimFor(same), candidate_stats: { total: 0 } })).verdict, 'BLOCKED')
  // 结构性反例：非 0 退出但没有任何失败断言（空/截断输出不能被当成“只有旧失败”）
  const emptyRaw = { testResults: [{ name: '/r/tests/a.spec.ts', status: 'failed', assertionResults: [] }], numTotalTests: 3, numPassedTests: 3, numFailedTests: 0, numFailedTestSuites: 1 }
  assert.equal(deriveGate(fixture(emptyRaw, claimFor(vitestFailureFingerprint(emptyRaw)))).verdict, 'BLOCKED')
  const noTests = { testResults: [], numTotalTests: 0, numPassedTests: 0, numFailedTests: 0 }
  assert.equal(deriveGate(fixture(noTests, claimFor(vitestFailureFingerprint(noTests)))).verdict, 'BLOCKED')
  // claim 与重导结果不一致（改统计/改指纹）也是阻断项，不是捷径
  const stale = deriveGate(fixture(candidateRaw(['known']), { ...claimFor(same), candidate_stats: { total: 999, passed: 999, failed: 0, failed_suites: 0 } }))
  assert.equal(stale.verdict, 'BLOCKED')
  assert.match(stale.blockers.join(' '), /disagrees with the re-derived raw output/)
  // 原始输出不可重导（缺失/被改）→ 阻断
  const unreadable = gateFixture({ requiredCommands: [{ id: 'verify-r1-vitest-full-1794000000000' }], exceptions, baselineOf, rawReceipt: id => ({ id, exit_code: 1, baseline_exception: claimFor(same) }), rederiveException: () => { throw new Error('stdout bytes changed since the receipt was recorded') } })
  assert.equal(deriveGate(unreadable).verdict, 'BLOCKED')
  assert.match(deriveGate(unreadable).blockers.join(' '), /cannot be re-derived/)
  // P1-A：例外只豁免它描述的那一类命令。把 full-vitest 例外挂到 typecheck 回执、或把 control 例外挂到普通 unit 回执，都必须阻断。
  const wrongClass = gateFixture({
    requiredCommands: [{ id: 'verify-r1-typecheck-1794000000000' }],
    exceptions, baselineOf,
    rawReceipt: id => ({ id, exit_code: 1, baseline_exception: claimFor(same) }),
    rederiveException: () => ({ kind: 'sa-vitest-full', fingerprint: same }),
  })
  assert.equal(deriveGate(wrongClass).verdict, 'BLOCKED')
  assert.match(deriveGate(wrongClass).blockers.join(' '), /wrong command class/)
  // 未知 kind / 换基线身份（id / ref / sha 任一不符）→ 阻断：claim 不能借用另一条证据的身份
  assert.equal(deriveGate(fixture(candidateRaw(['known']), { ...claimFor(same), kind: 'something-else' })).verdict, 'BLOCKED')
  assert.equal(deriveGate(fixture(candidateRaw(['known']), { ...claimFor(same), baseline_ref: 'results/other.json' })).verdict, 'BLOCKED')
  assert.equal(deriveGate(fixture(candidateRaw(['known']), { ...claimFor(same), baseline_sha256: 'c'.repeat(64) })).verdict, 'BLOCKED')
  assert.equal(deriveGate(fixture(candidateRaw(['known']), { ...claimFor(same), id: 'BASE-OTHER' })).verdict, 'BLOCKED')
})

test('gate refuses a control-unit exception without a parseable tally (silence is never green)', () => {
  const sha = 'b'.repeat(64)
  const exceptions = [{ id: 'BASE-QQ', kind: 'qq-control', reason: 'r', scope: 's', baseline_evidence: { ref: 'results/baseline.txt', sha256: sha } }]
  const wins = ['windows shim one', 'windows shim two', 'windows shim three', 'windows shim four', 'windows shim five']
  const transcript = names => `${names.map(name => `FAIL ${name}`).join('\n')}\n${176 + 5 - names.length} passed, ${names.length} failed`
  const baselineFp = qqControlFingerprint(transcript(wins))
  const baselineOf = () => ({ id: 'BASE-QQ', kind: 'qq-control', ref: 'results/baseline.txt', sha256: sha, fingerprint: baselineFp })
  const claim = (fp) => ({
    id: 'BASE-QQ', kind: 'qq-control', baseline_ref: 'results/baseline.txt', baseline_sha256: sha,
    baseline_stats: baselineFp.stats, candidate_stats: fp.stats,
    candidate_entries: fp.entries, new_failures: compareFingerprint(baselineFp, fp).newFailures, still_failing: compareFingerprint(baselineFp, fp).stillFailing,
  })
  const fixture = (stdout) => {
    const fp = qqControlFingerprint(stdout)
    return gateFixture({ requiredCommands: [{ id: 'verify-r1-qq-control-baseline-1794000000000' }], exceptions, baselineOf, rawReceipt: id => ({ id, exit_code: 1, baseline_exception: claim(fp) }), rederiveException: () => ({ kind: 'qq-control', fingerprint: fp }) })
  }
  // 基线重现（5 条 FAIL 行 + 同 tally）→ 放行
  assert.equal(deriveGate(fixture(transcript(wins))).verdict, 'PASS')
  // 有 tally 但没有任何失败行、没有 tally、FAIL 行与 tally 不一致、出现基线外的新失败：全部阻断
  assert.equal(deriveGate(fixture('  1 passed, 0 failed')).verdict, 'BLOCKED')
  assert.equal(deriveGate(fixture(wins.map(name => `FAIL ${name}`).join('\n'))).verdict, 'BLOCKED')
  assert.equal(deriveGate(fixture('FAIL windows shim one\n176 passed, 5 failed')).verdict, 'BLOCKED')
  assert.match(deriveGate(fixture('FAIL windows shim one\n176 passed, 5 failed')).blockers.join(' '), /disagrees with its FAIL lines/)
  const withNew = deriveGate(fixture(transcript([...wins, 'brand new failure'])))
  assert.equal(withNew.verdict, 'BLOCKED')
  assert.match(withNew.blockers.join(' '), /new \(non-baseline\) failures/)
})

// ------------------------------------------------- host chain done contract (第四项最小功能检查回归)

/** A complete r2 done payload: every field the consumers demand, before per-case damage. */
const r2DonePayload = (overrides = {}) => ({
  ok: true, final: true, stage: 'r2', nonce: 'n1', revision: 'rev1', ticket: 't1',
  net_audit: { blocked: 0, audit_path: 'audit.jsonl' },
  role_chain_complete: true,
  role_setup_order: ['create', 'setup', 'setup-done', 'commit', 'created'],
  brain_handle: { role: 'brain', generation: 1, snapshot_revision: 's1', profile_hash: 'p1' },
  role_handle: { role: 'dialogue', generation: 1, snapshot_revision: 's1', profile_hash: 'p2' },
  model_request: { provider: 'fake-myfish', model: 'fake-model', tools: ['probe_echo'] },
  profile_tools: { dialogue: ['probe_echo'], brain: ['probe_echo'], worker: ['probe_echo'], unknown: [] },
  ...overrides,
})
const R2_DONE_CTX = { stage: 'r2', nonce: 'n1', revision: 'rev1' }

test('publishDoneAtomic: a concurrent reader never observes a torn done.json and no temp files survive', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'publish-atomic-'))
  const target = join(dir, 'done.json')
  // Large payload: a truncate-then-write would be observable mid-write by the reader; a rename never is.
  const payload = JSON.stringify({ ok: true, padding: 'x'.repeat(512 * 1024) })
  const readerPath = join(dir, 'reader.cjs')
  writeFileSync(readerPath, `
    const fs = require('fs')
    const deadline = Date.now() + 1200
    let reads = 0
    while (Date.now() < deadline) {
      let text = null
      try { text = fs.readFileSync(process.argv[2], 'utf8') } catch (error) {
        if (error.code !== 'ENOENT') { process.exit(3) }
      }
      if (text !== null) {
        reads++
        try { JSON.parse(text) } catch { process.exit(2) }
      }
    }
    process.stdout.write('READS ' + reads)
  `)
  const reader = spawn(process.execPath, [readerPath, target], { stdio: ['ignore', 'pipe', 'pipe'] })
  let readerOut = ''
  reader.stdout.on('data', chunk => { readerOut += String(chunk) })
  let publishes = 0
  try {
    const publishDeadline = Date.now() + 1500
    while (Date.now() < publishDeadline) { publishDoneAtomic(target, payload); publishes++ }
    const [code] = await once(reader, 'exit')
    assert.equal(code, 0, `reader must finish clean (2 = torn read observed, 3 = unexpected read error); output: ${readerOut}`)
    assert.match(readerOut, /^READS \d+$/)
    assert(Number(readerOut.slice(6)) > 0, 'the reader must actually have read the file at least once')
    assert(publishes > 50, `the publisher must have published repeatedly (got ${publishes})`)
    assert.deepEqual(readdirSync(dir).sort(), ['done.json', 'reader.cjs'], 'every temp file must be renamed away; only the final publication remains')
  } finally {
    // 成功、断言失败与超时路径都要收掉本次测试自己的子进程，不遗留后台进程
    if (reader.exitCode === null && reader.signalCode === null) {
      reader.kill('SIGKILL')
      await once(reader, 'exit').catch(() => {})
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('acceptHostChainDone: binding, ok, final marker, net audit and (r2) role evidence are all mandatory at the single entry', () => {
  // 正例：r2 完整结果通过；r1（无角色链）也只要求绑定+ok+final+net_audit
  assert.equal(acceptHostChainDone(JSON.stringify(r2DonePayload()), R2_DONE_CTX).ticket, 't1')
  const r1Text = JSON.stringify({ ok: true, final: true, stage: 'r1', nonce: 'n1', revision: 'rev1', net_audit: { blocked: 0 }, ticket: 't1' })
  assert.equal(acceptHostChainDone(r1Text, { stage: 'r1', nonce: 'n1', revision: 'rev1' }).ok, true)
  // 非 JSON / 非对象：最终格式错误必须报错，不能靠继续等待吞掉
  assert.throws(() => acceptHostChainDone('{"ok":true,"stage":"r2" trunc', R2_DONE_CTX), /not JSON/)
  assert.throws(() => acceptHostChainDone('[1]', R2_DONE_CTX), /not an object/)
  // 绑定错误：stage / nonce 缺失 / nonce 外来 / revision
  assert.throws(() => acceptHostChainDone(JSON.stringify(r2DonePayload({ stage: 'r1' })), R2_DONE_CTX), /stage mismatch/)
  assert.throws(() => acceptHostChainDone(JSON.stringify(r2DonePayload({ nonce: '' })), R2_DONE_CTX), /no run nonce/)
  assert.throws(() => acceptHostChainDone(JSON.stringify(r2DonePayload({ nonce: 'foreign' })), R2_DONE_CTX), /foreign run nonce/)
  assert.throws(() => acceptHostChainDone(JSON.stringify(r2DonePayload({ revision: 'other' })), R2_DONE_CTX), /revision mismatch/)
  // 明确失败：ok:false 如实抛出并带出宿主的第一个异常
  assert.throws(
    () => acceptHostChainDone(JSON.stringify(r2DonePayload({ ok: false, error: 'Error: HOST_CHAIN_FAILED boom' })), R2_DONE_CTX),
    error => /reported failure/.test(error.message) && error.message.includes('HOST_CHAIN_FAILED boom'),
  )
  // 非最终发布：final 标记缺失/false 一律拒绝（初版结果不得被当成最终成功）
  assert.throws(() => acceptHostChainDone(JSON.stringify(r2DonePayload({ final: false })), R2_DONE_CTX), /not the final publication/)
  assert.throws(() => acceptHostChainDone(JSON.stringify(r2DonePayload({ final: undefined })), R2_DONE_CTX), /not the final publication/)
  // 网络审计：缺失或非零阻断都拒绝
  assert.throws(() => acceptHostChainDone(JSON.stringify(r2DonePayload({ net_audit: { blocked: 2 } })), R2_DONE_CTX), /network audit/)
  assert.throws(() => acceptHostChainDone(JSON.stringify(r2DonePayload({ net_audit: undefined })), R2_DONE_CTX), /network audit/)
  // r2 必需角色结果：缺任何一项（含 role_chain_complete）都不能凭 ok:true 通过
  for (const [key, value] of [
    ['role_setup_order', []], ['brain_handle', undefined], ['role_handle', { role: 'dialogue' }],
    ['model_request', undefined], ['profile_tools', { dialogue: [] }], ['role_chain_complete', false],
  ]) {
    assert.throws(
      () => acceptHostChainDone(JSON.stringify(r2DonePayload({ [key]: value })), R2_DONE_CTX),
      error => /role[-_]chain/.test(error.message),
      `r2 done without a valid ${key} must be refused`,
    )
  }
})

test('classifyHostRegisterFailure: only a confirmed original-identity end may tolerate skipping the stop', () => {
  const expectedCwd = '/batch/src/dsh-superagent-myfish-fork'
  // /proc 无该 pid：原宿主身份已结束（唯一豁免路径）
  assert.equal(classifyHostRegisterFailure({ probeLine: 'PROBE=GONE pid=4242', expectedCwd }).kind, 'host-ended')
  // pid 文件为空/缺失：身份不可核实
  assert.equal(classifyHostRegisterFailure({ probeLine: 'PROBE=NO_PIDFILE', expectedCwd }).kind, 'no-pidfile')
  // ready.json 的 starttime 命中：我们的宿主仍活着（须报错并安全收尾，不能凭合法 done 豁免）
  assert.equal(classifyHostRegisterFailure({
    probeLine: `PROBE=ALIVE pid=4242 starttime=777 uid=1001 cwd=${expectedCwd} ready_starttime=777 admin_uid=1001`, expectedCwd,
  }).kind, 'host-alive-expected')
  // ready starttime 不匹配：pid 已被复用 → 原宿主已结束（记录复用；绝不杀新进程）
  assert.equal(classifyHostRegisterFailure({
    probeLine: `PROBE=ALIVE pid=4242 starttime=888 uid=1001 cwd=${expectedCwd} ready_starttime=777 admin_uid=1001`, expectedCwd,
  }).kind, 'host-ended')
  // 无 ready 绑定：uid+cwd 命中期望 → 宿主活着（启动早期竞态，可安全重试登记）
  assert.equal(classifyHostRegisterFailure({
    probeLine: `PROBE=ALIVE pid=4242 starttime=777 uid=1001 cwd=${expectedCwd} ready_starttime= admin_uid=1001`, expectedCwd,
  }).kind, 'host-alive-expected')
  // 无 ready 绑定且 uid/cwd 不符：无法核实 → 报错、不杀、不免停止
  assert.equal(classifyHostRegisterFailure({
    probeLine: 'PROBE=ALIVE pid=4242 starttime=777 uid=0 cwd=/root ready_starttime= admin_uid=1001', expectedCwd,
  }).kind, 'identity-unverifiable')
  // 探针输出畸形：同样不可核实
  assert.equal(classifyHostRegisterFailure({ probeLine: 'garbage output', expectedCwd }).kind, 'identity-unverifiable')
})

test('hostChainStopDecision: valid done never waives cleanup; skip-stop needs identity ended plus an empty tree', () => {
  // 登记宿主在完成后仍活着 → 通过已有登记身份定向停止
  assert.equal(hostChainStopDecision({ hostStatusLine: 'HOST_RUNNING pid=4242' }).action, 'stop')
  // 原宿主身份已结束且登记树无存活节点 → 可免于停止
  assert.equal(hostChainStopDecision({ hostStatusLine: 'HOST_STOPPED', treeVerified: true, treeLiveCount: 0 }).action, 'skip-stop')
  // 树里仍有存活登记节点 → 报告未完成清理（root 已亡，tree-stop 拒绝；不扩大杀进程范围）
  const liveTree = hostChainStopDecision({ hostStatusLine: 'HOST_STOPPED', treeVerified: true, treeLiveCount: 2 })
  assert.equal(liveTree.action, 'fail')
  assert.match(liveTree.reason, /cleanup incomplete|still alive/i)
  // 树未核实（verify 命令失败等）→ 不可免停止
  assert.equal(hostChainStopDecision({ hostStatusLine: 'HOST_STOPPED', treeVerified: false, treeLiveCount: 0 }).action, 'fail')
  // host-status 输出意外 → fail（不以固定 sleep 或猜测代替判断）
  assert.equal(hostChainStopDecision({ hostStatusLine: 'something unexpected' }).action, 'fail')
})

