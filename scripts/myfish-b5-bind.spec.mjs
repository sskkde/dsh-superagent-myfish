/** Synthetic tests for scripts/myfish-b5-bind.mjs. Local temp SQLite only; no product runtime or channel. */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import {
  B5_FILE_SUPPLEMENT_EXPIRES_AT,
  B5_FILE_SUPPLEMENT_RUN_ID,
  BindError,
  buildBinding,
  renderYaml,
} from './myfish-b5-bind.mjs'

const OWNER = '10001'
const GROUP = '20001'
const TICKET = 'ticket-b5-1'
const ASSIGNMENT = 'assignment-b5-1'
const APPROVAL = 'a'.repeat(32)
const MANIFEST = 'manifest-b5-1'
const PACKAGE = 'package-b5-1'
const MANIFEST_DIGEST = 'b'.repeat(64)
const PACKAGE_SHA = 'c'.repeat(64)
const NOW = Date.parse('2026-11-30T10:05:00.000Z')

function json(value) {
  return JSON.stringify(value)
}

function pin(overrides = {}) {
  return {
    schema_version: 1,
    kind: 'b5-budget-pin',
    run_id: B5_FILE_SUPPLEMENT_RUN_ID,
    authorization_ref: 'synthetic sealed file grant',
    owner_id: OWNER,
    group_id: GROUP,
    case_started_at: '2026-11-29T10:00:00.000Z',
    expires_at: B5_FILE_SUPPLEMENT_EXPIRES_AT,
    provider: 'fake-provider',
    model: 'fake-model',
    max_text_attempts: 2,
    max_generation_requests: 4,
    max_input_tokens: 32_000,
    max_output_tokens: 3_200,
    max_spend_usd: 0.005,
    input_usd_per_million: 0.1,
    output_usd_per_million: 0.5,
    ...overrides,
  }
}

function approval(overrides = {}) {
  return {
    id: APPROVAL,
    ticketId: TICKET,
    assignmentId: ASSIGNMENT,
    ownerEpoch: 1,
    scope: `qq:private:${OWNER}`,
    recipient: OWNER,
    manifestDigest: MANIFEST_DIGEST,
    action: 'myfish.file.upload',
    argsDigest: 'd'.repeat(64),
    target: `qq:private:${OWNER}`,
    audience: 'owner_private',
    createdAt: '2026-11-30T10:00:00.000Z',
    expiresAt: '2026-12-01T17:00:00+08:00',
    consumedAt: null,
    revokedAt: null,
    fileDelivery: {
      intentId: APPROVAL,
      channel: { source: 'qq', thread: OWNER, address: { conversation_id: OWNER, kind: 'private' } },
      manifestId: MANIFEST,
      manifestRevision: 1,
      packageArtifactId: PACKAGE,
      bytes: 10,
      packageSha256: PACKAGE_SHA,
      filename: 'b5-test.md',
      deliveryKey: APPROVAL,
      noticeKind: 'terminal',
    },
    ...overrides,
  }
}

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'b5-bind-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'orchestrator.sqlite'), '')
  const db = new DatabaseSync(join(dir, 'orchestrator.sqlite'))
  db.exec(`
    CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE ticket (id TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE trigger (id TEXT PRIMARY KEY, value TEXT NOT NULL, at TEXT NOT NULL);
  `)
  const trigger = {
    id: 'qq-group-task-1', source: 'qq', threads: [{ source: 'qq', id: GROUP }], actor: { source: 'qq', id: OWNER },
    human: true, addressed: 'mention', at: '2026-11-29T10:01:00.000Z', text: 'b5 group task',
    channel: { source: 'qq', thread: GROUP, address: { conversation_id: GROUP, kind: 'group' } }, meta: {},
  }
  const ticket = {
    id: TICKET, title: 'b5 task', decisionId: 'd1', channels: [], inputs: [], undelivered: [],
    assignments: [{ id: ASSIGNMENT, state: 'ended', mode: 'direct', createdAt: '2026-11-29T10:01:00.000Z' }],
    createdAt: '2026-11-29T10:01:00.000Z', updatedAt: '2026-11-29T10:02:00.000Z',
    origin: { triggerId: trigger.id, triggerIds: [trigger.id] },
    taskChannel: { source: 'qq', thread: OWNER, address: { conversation_id: OWNER, kind: 'private' } },
  }
  const manifest = {
    manifest_id: MANIFEST, manifest_revision: 1, ticket_id: TICKET, manifest_sha256: MANIFEST_DIGEST,
    audience: 'task_private',
  }
  const packageValue = { package_artifact_id: PACKAGE, sha256: PACKAGE_SHA, bytes: 10, filename: 'b5-test.md' }
  const put = (key, value) => db.prepare('INSERT INTO kv (key,value) VALUES (?,?)').run(key, json(value))
  db.prepare('INSERT INTO ticket (id,value) VALUES (?,?)').run(TICKET, json(ticket))
  db.prepare('INSERT INTO trigger (id,value,at) VALUES (?,?,?)').run(trigger.id, json(trigger), trigger.at)
  put('myfish.file-attempt-supplement', {
    schema_version: 1, run_id: B5_FILE_SUPPLEMENT_RUN_ID, prior_attempts: 4, mode: 'required',
  })
  put(`approval-request:${APPROVAL}`, approval())
  put(`artifact-manifest:${MANIFEST}`, manifest)
  put(`artifact-publication:${MANIFEST}`, { manifest_id: MANIFEST, state: 'ready', at: '2026-11-29T10:02:00.000Z' })
  put(`artifact-package:${MANIFEST}`, packageValue)
  writeFileSync(join(dir, 'b5-budget-pin.json'), json(pin()))
  db.close()
  return dir
}

function expectCode(code, fn) {
  assert.throws(fn, error => error instanceof BindError && error.code === code)
}

test('unique armed approval produces the exact B5 supplement and 15-field grant', t => {
  const dir = fixture(t)
  const binding = buildBinding({ state: dir, now: () => NOW })
  assert.equal(binding.supplement.ticketId, TICKET)
  assert.equal(binding.supplement.assignmentId, ASSIGNMENT)
  assert.equal(binding.supplement.ownerEpoch, 1)
  assert.equal(binding.supplement.intentId, APPROVAL)
  assert.equal(binding.supplement.approvalId, APPROVAL)
  assert.equal(binding.supplement.manifestId, MANIFEST)
  assert.equal(binding.supplement.manifestDigest, MANIFEST_DIGEST)
  assert.equal(binding.supplement.packageSha256, PACKAGE_SHA)
  assert.equal(binding.supplement.bytes, 10)
  assert.equal(binding.supplement.filename, 'b5-test.md')
  assert.equal(binding.supplement.deliveryKey, APPROVAL)
  assert.equal(binding.supplement.priorAttempts, 4)
  assert.equal(binding.grant.runId, B5_FILE_SUPPLEMENT_RUN_ID)
  assert.equal(binding.grant.maxGenerationRequests, 4)
  assert.equal(binding.grant.maxInputTokens, 32_000)
  assert.equal(binding.grant.maxOutputTokens, 3_200)
  assert.equal(binding.grant.maxSpendUsd, 0.005)
  const yaml = renderYaml(binding.supplement, binding.grant)
  assert.match(yaml, /^b5FileSupplement:$/mu)
  assert.match(yaml, /^b5BudgetGrant:$/mu)
  assert.equal(yaml.split('b5BudgetGrant:')[0].match(/^  \w+:/gmu)?.length, 20)
  assert.equal(yaml.split('b5BudgetGrant:')[1].match(/^  \w+:/gmu)?.length, 15)
  assert.match(yaml, /^  priorAttempts: 4$/mu)
  assert.match(yaml, /^  approvalId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'$/mu)
})

test('two matching pending approvals are refused as ambiguous', t => {
  const dir = fixture(t)
  const db = new DatabaseSync(join(dir, 'orchestrator.sqlite'))
  const second = approval({ id: 'b'.repeat(32), fileDelivery: { ...approval().fileDelivery, intentId: 'b'.repeat(32), deliveryKey: 'b'.repeat(32) } })
  db.prepare('INSERT INTO kv (key,value) VALUES (?,?)').run(`approval-request:${second.id}`, json(second))
  db.close()
  expectCode('B5_BIND_APPROVAL_AMBIGUOUS', () => buildBinding({ state: dir, now: () => NOW }))
})

test('a missing fileDelivery field is refused', t => {
  const dir = fixture(t)
  const db = new DatabaseSync(join(dir, 'orchestrator.sqlite'))
  const broken = approval()
  delete broken.fileDelivery.packageSha256
  db.prepare('UPDATE kv SET value=? WHERE key=?').run(json(broken), `approval-request:${APPROVAL}`)
  db.close()
  expectCode('B5_BIND_APPROVAL_FIELD_MISSING', () => buildBinding({ state: dir, now: () => NOW }))
})

test('a pin expiry that does not equal the frozen supplement expiry is refused', t => {
  const dir = fixture(t)
  writeFileSync(join(dir, 'b5-budget-pin.json'), json(pin({ expires_at: '2026-12-01T18:00:01+08:00' })))
  expectCode('B5_BIND_EXPIRY_MISMATCH', () => buildBinding({ state: dir, now: () => NOW }))
})
