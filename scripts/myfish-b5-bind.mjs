/**
 * B5 stage-2 binding generator (local, read-only inputs).
 *
 * Actual persistence read from src/app/myfish-file-gate.ts and src/router/approval.ts:
 * - KV `myfish.file-attempt-supplement`: stage-1 file gate marker. In stage 1 it is mode `required`; stage 2 turns it
 *   `armed` with a `grant`; consumed markers are rejected here. The marker is NOT the source of the approval fields.
 * - KV `approval-request:<approvalId>` (KV.approvals.request): the durable ApprovalRequest. Its `fileDelivery` has
 *   intentId, manifestId, manifestRevision, packageArtifactId, bytes, packageSha256, filename, deliveryKey and channel.
 * - KV `artifact-manifest:<manifestId>`, `artifact-publication:<manifestId>`, `artifact-package:<manifestId>`.
 * - table `ticket` (JSON value) and `trigger` (JSON value) for ticket/assignment/group checks.
 * - `<stateDir>/b5-budget-pin.json` written by checkB5BudgetPin(): run/authorization/owner/group/window/provider/model/caps.
 *
 * Usage:
 *   node scripts/myfish-b5-bind.mjs --state <sa stateDir> --out <yaml fragment path> [--json] [--owner <id>] [--group <id>]
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

export const B5_FILE_SUPPLEMENT_RUN_ID = 'r4r5-20261129T090500Z-7c2d94b1'
export const B5_FILE_SUPPLEMENT_EXPIRES_AT = '2026-12-02T18:00:00+08:00'
export const B5_FILE_SUPPLEMENT_PRIOR_ATTEMPTS = 4
export const MYFISH_FILE_UPLOAD_ACTION = 'myfish.file.upload'

export const EXIT_CODES = Object.freeze({
  OK: 0,
  USAGE: 2,
  STATE: 3,
  PIN: 4,
  APPROVAL: 5,
  TICKET: 6,
  ARTIFACT: 7,
  OUTPUT: 8,
  INTERNAL: 9,
})

export class BindError extends Error {
  constructor(code, detail = '', exitCode = EXIT_CODES.INTERNAL) {
    super(`${code}: ${detail}`)
    this.name = 'BindError'
    this.code = code
    this.detail = detail
    this.exitCode = exitCode
  }
}

const PIN_KEYS = [
  'schema_version', 'kind', 'run_id', 'authorization_ref', 'owner_id', 'group_id', 'case_started_at', 'expires_at',
  'provider', 'model', 'max_text_attempts', 'max_generation_requests', 'max_input_tokens', 'max_output_tokens',
  'max_spend_usd', 'input_usd_per_million', 'output_usd_per_million',
]
const SUPPLEMENT_FIELDS = [
  'runId', 'authorizationRef', 'priorAttempts', 'ownerId', 'groupId', 'expiresAt', 'caseStartedAt', 'ticketId',
  'assignmentId', 'ownerEpoch', 'intentId', 'approvalId', 'manifestId', 'manifestRevision', 'manifestDigest',
  'packageArtifactId', 'packageSha256', 'bytes', 'filename', 'deliveryKey',
]
const GRANT_FIELDS = [
  'runId', 'authorizationRef', 'ownerId', 'groupId', 'caseStartedAt', 'expiresAt', 'provider', 'model',
  'maxTextAttempts', 'maxGenerationRequests', 'maxInputTokens', 'maxOutputTokens', 'maxSpendUsd',
  'inputUsdPerMillion', 'outputUsdPerMillion',
]
const FILE_DELIVERY_FIELDS = [
  'intentId', 'manifestId', 'manifestRevision', 'packageArtifactId', 'bytes', 'packageSha256', 'filename',
  'deliveryKey', 'noticeKind',
]
const HEX32 = /^[0-9a-f]{32}$/u
const HEX64 = /^[0-9a-f]{64}$/u
const BOUNDED_ID = /^[A-Za-z0-9_.@-]{1,128}$/u

function fail(code, exitCode, detail = '') {
  throw new BindError(code, detail, exitCode)
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function exactKeys(value, keys) {
  if (!isRecord(value)) return false
  const actual = Object.keys(value).sort()
  const expected = [...keys].sort()
  return actual.length === expected.length && actual.every((key, index) => key === expected[index])
}

function positiveInt(value) {
  return Number.isSafeInteger(value) && value > 0
}

function parseJson(text, code, detail) {
  try { return JSON.parse(text) } catch { fail(code, EXIT_CODES.STATE, detail) }
}

export function parseArgs(argv) {
  const args = { json: false, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    if (flag === '--help') { args.help = true; continue }
    if (flag === '--json') { args.json = true; continue }
    if (flag === '--state' || flag === '--out' || flag === '--owner' || flag === '--group') {
      const value = argv[++index]
      if (value === undefined || value === '' || value.startsWith('--')) fail('B5_BIND_USAGE', EXIT_CODES.USAGE, `missing value for ${flag}`)
      args[flag.slice(2)] = value
      continue
    }
    fail('B5_BIND_USAGE', EXIT_CODES.USAGE, `unknown argument ${flag}`)
  }
  if (args.help) return args
  if (!args.state || !args.out) fail('B5_BIND_USAGE', EXIT_CODES.USAGE, '--state and --out are required')
  return args
}

function readPin(stateDir, owner, group) {
  const pinPath = resolve(stateDir, 'b5-budget-pin.json')
  let raw
  try { raw = readFileSync(pinPath, 'utf8') } catch (error) {
    if (error?.code === 'ENOENT') fail('B5_BIND_PIN_MISSING', EXIT_CODES.PIN, pinPath)
    fail('B5_BIND_PIN_UNAVAILABLE', EXIT_CODES.PIN, pinPath)
  }
  let pin
  try { pin = JSON.parse(raw) } catch { fail('B5_BIND_PIN_INVALID', EXIT_CODES.PIN, 'b5-budget-pin.json is not JSON') }
  if (!exactKeys(pin, PIN_KEYS) || pin.schema_version !== 1 || pin.kind !== 'b5-budget-pin') {
    fail('B5_BIND_PIN_INVALID', EXIT_CODES.PIN, 'b5-budget-pin.json does not have the exact B5 pin shape')
  }
  if (pin.run_id !== B5_FILE_SUPPLEMENT_RUN_ID) fail('B5_BIND_RUN_MISMATCH', EXIT_CODES.PIN, pin.run_id)
  if (Date.parse(pin.expires_at) !== Date.parse(B5_FILE_SUPPLEMENT_EXPIRES_AT)) {
    fail('B5_BIND_EXPIRY_MISMATCH', EXIT_CODES.PIN, pin.expires_at)
  }
  if (!Number.isFinite(Date.parse(pin.case_started_at))) fail('B5_BIND_PIN_INVALID', EXIT_CODES.PIN, 'case_started_at')
  if (typeof pin.authorization_ref !== 'string' || pin.authorization_ref.trim() === '') {
    fail('B5_BIND_PIN_INVALID', EXIT_CODES.PIN, 'authorization_ref')
  }
  for (const [key, value] of [['max_text_attempts', pin.max_text_attempts], ['max_generation_requests', pin.max_generation_requests],
    ['max_input_tokens', pin.max_input_tokens], ['max_output_tokens', pin.max_output_tokens]]) {
    if (!positiveInt(value)) fail('B5_BIND_PIN_INVALID', EXIT_CODES.PIN, key)
  }
  for (const [key, value] of [['max_spend_usd', pin.max_spend_usd], ['input_usd_per_million', pin.input_usd_per_million],
    ['output_usd_per_million', pin.output_usd_per_million]]) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) fail('B5_BIND_PIN_INVALID', EXIT_CODES.PIN, key)
  }
  if (owner !== undefined && owner !== pin.owner_id) fail('B5_BIND_OWNER_MISMATCH', EXIT_CODES.PIN, `${owner} != ${pin.owner_id}`)
  if (group !== undefined && group !== pin.group_id) fail('B5_BIND_GROUP_MISMATCH', EXIT_CODES.PIN, `${group} != ${pin.group_id}`)
  return { pin, pinPath }
}

function readJsonValue(db, key, code = 'B5_BIND_STATE_UNAVAILABLE') {
  const row = db.prepare('SELECT value FROM kv WHERE key=?').get(key)
  if (row === undefined) return undefined
  return parseJson(String(row.value), code, key)
}

function readTicket(db, ticketId) {
  const row = db.prepare('SELECT value FROM ticket WHERE id=?').get(ticketId)
  return row === undefined ? undefined : parseJson(String(row.value), 'B5_BIND_TICKET_INVALID', ticketId)
}

function readTrigger(db, triggerId) {
  const row = db.prepare('SELECT value FROM trigger WHERE id=?').get(triggerId)
  return row === undefined ? undefined : parseJson(String(row.value), 'B5_BIND_TICKET_INVALID', triggerId)
}

function validateMarker(marker) {
  if (marker === undefined) fail('B5_BIND_MARKER_MISSING', EXIT_CODES.APPROVAL, 'myfish.file-attempt-supplement')
  if (!isRecord(marker) || marker.schema_version !== 1 || marker.run_id !== B5_FILE_SUPPLEMENT_RUN_ID
    || marker.prior_attempts !== B5_FILE_SUPPLEMENT_PRIOR_ATTEMPTS
    || !['required', 'armed', 'consumed', 'invalid'].includes(String(marker.mode))) {
    fail('B5_BIND_MARKER_INVALID', EXIT_CODES.APPROVAL, 'myfish.file-attempt-supplement')
  }
  if (marker.mode === 'consumed') fail('B5_BIND_ALREADY_CONSUMED', EXIT_CODES.APPROVAL, 'file supplement marker is consumed')
  if (marker.mode === 'invalid') fail('B5_BIND_MARKER_INVALID', EXIT_CODES.APPROVAL, 'file supplement marker is invalid')
  if (marker.mode === 'armed') fail('B5_BIND_ALREADY_BOUND', EXIT_CODES.APPROVAL, 'file supplement marker is already armed')
}

function validateFileDelivery(request) {
  const file = request.fileDelivery
  if (!isRecord(file)) fail('B5_BIND_APPROVAL_FIELD_MISSING', EXIT_CODES.APPROVAL, 'fileDelivery')
  for (const key of FILE_DELIVERY_FIELDS) {
    if (file[key] === undefined) fail('B5_BIND_APPROVAL_FIELD_MISSING', EXIT_CODES.APPROVAL, `fileDelivery.${key}`)
  }
  if (!HEX32.test(String(file.intentId)) || String(file.intentId) !== request.id) {
    fail('B5_BIND_APPROVAL_INVALID', EXIT_CODES.APPROVAL, 'fileDelivery.intentId')
  }
  if (String(file.deliveryKey) !== String(file.intentId)) fail('B5_BIND_APPROVAL_INVALID', EXIT_CODES.APPROVAL, 'fileDelivery.deliveryKey')
  if (!BOUNDED_ID.test(String(file.manifestId))) fail('B5_BIND_APPROVAL_INVALID', EXIT_CODES.APPROVAL, 'fileDelivery.manifestId')
  if (!positiveInt(file.manifestRevision)) fail('B5_BIND_APPROVAL_INVALID', EXIT_CODES.APPROVAL, 'fileDelivery.manifestRevision')
  if (!BOUNDED_ID.test(String(file.packageArtifactId))) fail('B5_BIND_APPROVAL_INVALID', EXIT_CODES.APPROVAL, 'fileDelivery.packageArtifactId')
  if (!positiveInt(file.bytes) || file.bytes > 65_536) fail('B5_BIND_APPROVAL_INVALID', EXIT_CODES.APPROVAL, 'fileDelivery.bytes')
  if (!HEX64.test(String(file.packageSha256))) fail('B5_BIND_APPROVAL_INVALID', EXIT_CODES.APPROVAL, 'fileDelivery.packageSha256')
  if (typeof file.filename !== 'string' || !file.filename.toLowerCase().endsWith('.md')) {
    fail('B5_BIND_APPROVAL_INVALID', EXIT_CODES.APPROVAL, 'fileDelivery.filename')
  }
  if (file.noticeKind !== 'terminal') fail('B5_BIND_APPROVAL_INVALID', EXIT_CODES.APPROVAL, 'fileDelivery.noticeKind')
  const channel = file.channel
  if (!isRecord(channel) || channel.source !== 'qq' || !isRecord(channel.address)
    || channel.address.kind !== 'private' || channel.address.conversation_id !== request.recipient
    || channel.thread !== request.recipient) {
    fail('B5_BIND_APPROVAL_INVALID', EXIT_CODES.APPROVAL, 'fileDelivery.channel')
  }
  return file
}

function sameTicketBinding(ticket, trigger, request, pin) {
  if (!isRecord(ticket) || ticket.id !== request.ticketId || !isRecord(ticket.origin)
    || typeof ticket.origin.triggerId !== 'string') fail('B5_BIND_TICKET_MISMATCH', EXIT_CODES.TICKET, request.ticketId)
  if (!isRecord(ticket.taskChannel) || ticket.taskChannel.source !== 'qq' || !isRecord(ticket.taskChannel.address)
    || ticket.taskChannel.address.kind !== 'private' || ticket.taskChannel.thread !== pin.owner_id
    || ticket.taskChannel.address.conversation_id !== pin.owner_id) fail('B5_BIND_TICKET_MISMATCH', EXIT_CODES.TICKET, 'taskChannel')
  if (!Array.isArray(ticket.assignments)) fail('B5_BIND_TICKET_MISMATCH', EXIT_CODES.TICKET, 'assignments')
  const assignmentIndex = ticket.assignments.findIndex(item => isRecord(item) && item.id === request.assignmentId)
  if (assignmentIndex < 0 || assignmentIndex + 1 !== request.ownerEpoch) {
    fail('B5_BIND_TICKET_MISMATCH', EXIT_CODES.TICKET, 'assignment/ownerEpoch')
  }
  if (!isRecord(trigger) || trigger.id !== ticket.origin.triggerId || trigger.source !== 'qq' || trigger.human !== true
    || !isRecord(trigger.actor) || trigger.actor.source !== 'qq' || trigger.actor.id !== pin.owner_id
    || !isRecord(trigger.channel) || trigger.channel.source !== 'qq' || !isRecord(trigger.channel.address)
    || trigger.channel.address.kind !== 'group' || trigger.channel.thread !== pin.group_id
    || trigger.channel.address.conversation_id !== pin.group_id) {
    fail('B5_BIND_TICKET_MISMATCH', EXIT_CODES.TICKET, 'trigger')
  }
}

function validateArtifacts(db, request, file) {
  const manifest = readJsonValue(db, `artifact-manifest:${file.manifestId}`, 'B5_BIND_ARTIFACT_MISSING')
  const publication = readJsonValue(db, `artifact-publication:${file.manifestId}`, 'B5_BIND_ARTIFACT_MISSING')
  const pkg = readJsonValue(db, `artifact-package:${file.manifestId}`, 'B5_BIND_ARTIFACT_MISSING')
  if (!isRecord(manifest) || !isRecord(publication) || !isRecord(pkg)) {
    fail('B5_BIND_ARTIFACT_MISSING', EXIT_CODES.ARTIFACT, file.manifestId)
  }
  if (publication.state !== 'ready') fail('B5_BIND_ARTIFACT_MISMATCH', EXIT_CODES.ARTIFACT, 'publication')
  if (manifest.manifest_id !== file.manifestId || manifest.manifest_revision !== file.manifestRevision
    || manifest.ticket_id !== request.ticketId || manifest.manifest_sha256 !== request.manifestDigest
    || !['owner_private', 'task_private'].includes(String(manifest.audience))) {
    fail('B5_BIND_ARTIFACT_MISMATCH', EXIT_CODES.ARTIFACT, 'manifest')
  }
  if (pkg.package_artifact_id !== file.packageArtifactId || pkg.sha256 !== file.packageSha256
    || pkg.bytes !== file.bytes || pkg.filename !== file.filename) {
    fail('B5_BIND_ARTIFACT_MISMATCH', EXIT_CODES.ARTIFACT, 'package')
  }
}

function buildBindingFromDb(db, pin, now) {
  const marker = readJsonValue(db, 'myfish.file-attempt-supplement')
  validateMarker(marker)
  const rows = db.prepare("SELECT key, value FROM kv WHERE key LIKE 'approval-request:%' ORDER BY key").all()
  const candidates = []
  for (const row of rows) {
    const request = parseJson(String(row.value), 'B5_BIND_KV_INVALID', String(row.key))
    if (!isRecord(request) || request.action !== MYFISH_FILE_UPLOAD_ACTION) continue
    if (request.recipient !== pin.owner_id) continue
    if (request.target !== `qq:private:${pin.owner_id}` || request.audience !== 'owner_private') continue
    if (typeof request.ticketId !== 'string' || typeof request.assignmentId !== 'string') continue
    const ticket = readTicket(db, request.ticketId)
    if (!isRecord(ticket) || !isRecord(ticket.origin) || typeof ticket.origin.triggerId !== 'string') continue
    const trigger = readTrigger(db, ticket.origin.triggerId)
    if (trigger === undefined) continue
    if (!isRecord(trigger) || trigger.source !== 'qq' || trigger.human !== true || trigger.actor?.source !== 'qq'
      || trigger.actor?.id !== pin.owner_id || trigger.channel?.source !== 'qq' || trigger.channel?.address?.kind !== 'group'
      || trigger.channel?.thread !== pin.group_id || trigger.channel?.address?.conversation_id !== pin.group_id) continue
    candidates.push({ request, ticket, trigger })
  }
  if (candidates.length === 0) fail('B5_BIND_APPROVAL_NOT_FOUND', EXIT_CODES.APPROVAL, 'no matching file approval')
  if (candidates.length > 1) fail('B5_BIND_APPROVAL_AMBIGUOUS', EXIT_CODES.APPROVAL, `${candidates.length} matching file approvals`)
  const { request, ticket, trigger } = candidates[0]
  if (!isRecord(request) || typeof request.id !== 'string' || !HEX32.test(request.id) || request.id === '') {
    fail('B5_BIND_APPROVAL_INVALID', EXIT_CODES.APPROVAL, 'approval id')
  }
  if (typeof request.manifestDigest !== 'string' || !HEX64.test(request.manifestDigest)) {
    fail('B5_BIND_APPROVAL_INVALID', EXIT_CODES.APPROVAL, 'manifestDigest')
  }
  if (request.consumedAt !== null) fail('B5_BIND_ALREADY_CONSUMED', EXIT_CODES.APPROVAL, request.id)
  if (request.revokedAt !== null) fail('B5_BIND_APPROVAL_REVOKED', EXIT_CODES.APPROVAL, request.id)
  if (!Number.isFinite(Date.parse(request.expiresAt)) || Date.parse(request.expiresAt) <= now()) {
    fail('B5_BIND_APPROVAL_EXPIRED', EXIT_CODES.APPROVAL, String(request.expiresAt))
  }
  const file = validateFileDelivery(request)
  sameTicketBinding(ticket, trigger, request, pin)
  validateArtifacts(db, request, file)
  const supplement = {
    runId: pin.run_id,
    authorizationRef: pin.authorization_ref,
    priorAttempts: B5_FILE_SUPPLEMENT_PRIOR_ATTEMPTS,
    ownerId: pin.owner_id,
    groupId: pin.group_id,
    expiresAt: B5_FILE_SUPPLEMENT_EXPIRES_AT,
    caseStartedAt: pin.case_started_at,
    ticketId: request.ticketId,
    assignmentId: request.assignmentId,
    ownerEpoch: request.ownerEpoch,
    intentId: file.intentId,
    approvalId: request.id,
    manifestId: file.manifestId,
    manifestRevision: file.manifestRevision,
    manifestDigest: request.manifestDigest,
    packageArtifactId: file.packageArtifactId,
    packageSha256: file.packageSha256,
    bytes: file.bytes,
    filename: file.filename,
    deliveryKey: file.deliveryKey,
  }
  const grant = {
    runId: pin.run_id,
    authorizationRef: pin.authorization_ref,
    ownerId: pin.owner_id,
    groupId: pin.group_id,
    caseStartedAt: pin.case_started_at,
    expiresAt: B5_FILE_SUPPLEMENT_EXPIRES_AT,
    provider: pin.provider,
    model: pin.model,
    maxTextAttempts: pin.max_text_attempts,
    maxGenerationRequests: pin.max_generation_requests,
    maxInputTokens: pin.max_input_tokens,
    maxOutputTokens: pin.max_output_tokens,
    maxSpendUsd: pin.max_spend_usd,
    inputUsdPerMillion: pin.input_usd_per_million,
    outputUsdPerMillion: pin.output_usd_per_million,
  }
  return { supplement, grant, approval: request, ticket }
}

export function buildBinding({ state, owner, group, now = () => Date.now() }) {
  if (typeof state !== 'string' || state === '') fail('B5_BIND_USAGE', EXIT_CODES.USAGE, 'state')
  const stateDir = resolve(state)
  if (!existsSync(stateDir)) fail('B5_BIND_STATE_UNAVAILABLE', EXIT_CODES.STATE, stateDir)
  const { pin } = readPin(stateDir, owner, group)
  let db
  try {
    db = new DatabaseSync(resolve(stateDir, 'orchestrator.sqlite'), { readOnly: true })
    return buildBindingFromDb(db, pin, now)
  } catch (error) {
    if (error instanceof BindError) throw error
    fail('B5_BIND_STATE_UNAVAILABLE', EXIT_CODES.STATE, String(error.message ?? error))
  } finally {
    try { db?.close() } catch { /* no mutation */ }
  }
}

function yamlScalar(value) {
  if (typeof value === 'number') return String(value)
  return `'${String(value).replace(/'/gu, "''")}'`
}

export function renderYaml(supplement, grant) {
  const lines = []
  for (const [name, fields, value] of [['b5FileSupplement', SUPPLEMENT_FIELDS, supplement], ['b5BudgetGrant', GRANT_FIELDS, grant]]) {
    lines.push(`${name}:`)
    for (const field of fields) {
      if (!(field in value)) fail('B5_BIND_FIELD_MISSING', EXIT_CODES.INTERNAL, `${name}.${field}`)
      lines.push(`  ${field}: ${yamlScalar(value[field])}`)
    }
  }
  return `${lines.join('\n')}\n`
}

function writeOutput(path, content) {
  const absolute = resolve(path)
  if (existsSync(absolute)) fail('B5_BIND_OUTPUT_EXISTS', EXIT_CODES.OUTPUT, absolute)
  mkdirSync(dirname(absolute), { recursive: true, mode: 0o700 })
  const temporary = `${absolute}.tmp-${process.pid}-${Date.now()}`
  try {
    writeFileSync(temporary, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    renameSync(temporary, absolute)
    return absolute
  } catch (error) {
    try { unlinkSync(temporary) } catch { /* temporary may not exist */ }
    if (error instanceof BindError) throw error
    fail('B5_BIND_OUTPUT_WRITE_FAILED', EXIT_CODES.OUTPUT, absolute)
  }
}

export function runCli(argv = process.argv.slice(2)) {
  let args
  try {
    args = parseArgs(argv)
    if (args.help) {
      process.stdout.write('usage: node scripts/myfish-b5-bind.mjs --state <stateDir> --out <yaml> [--json] [--owner <id>] [--group <id>]\n')
      return EXIT_CODES.OK
    }
    const binding = buildBinding({ state: args.state, owner: args.owner, group: args.group })
    const yaml = renderYaml(binding.supplement, binding.grant)
    const output = writeOutput(args.out, yaml)
    const summary = {
      state: resolve(args.state),
      output,
      yamlSha256: createHash('sha256').update(yaml, 'utf8').digest('hex'),
      runId: binding.grant.runId,
      ticketId: binding.supplement.ticketId,
      assignmentId: binding.supplement.assignmentId,
      ownerEpoch: binding.supplement.ownerEpoch,
      intentId: binding.supplement.intentId,
      approvalId: binding.supplement.approvalId,
      manifestId: binding.supplement.manifestId,
      manifestRevision: binding.supplement.manifestRevision,
      manifestDigest: binding.supplement.manifestDigest,
      packageArtifactId: binding.supplement.packageArtifactId,
      packageSha256: binding.supplement.packageSha256,
      bytes: binding.supplement.bytes,
      filename: binding.supplement.filename,
      deliveryKey: binding.supplement.deliveryKey,
      approvalExpiresAt: binding.approval.expiresAt,
    }
    if (args.json) process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
    else process.stdout.write(`wrote ${output}\napprovalId=${summary.approvalId}\nticketId=${summary.ticketId}\n`)
    return EXIT_CODES.OK
  } catch (error) {
    const bind = error instanceof BindError ? error : new BindError('B5_BIND_INTERNAL', String(error?.message ?? error), EXIT_CODES.INTERNAL)
    process.stderr.write(`B5_BIND_ERROR ${bind.code}${bind.detail === '' ? '' : `: ${bind.detail}`}\n`)
    return bind.exitCode
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = runCli()
}
