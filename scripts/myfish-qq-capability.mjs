#!/usr/bin/env node
/**
 * Write (or inspect) the QQ channel's evidence-backed file capability record.
 *
 * The Outbox refuses every sealed-file delivery while `channel-capability:qq` is missing or does not prove
 * `file_enabled`, `staging_modes: ['local_path']`, the byte ceiling and the MIME allow-list (R3 §3.4). This script is the
 * operator entry that writes that one KV row, and it refuses to invent values: every number must be given explicitly
 * together with at least one evidence reference, and `--apply` must be passed.
 *
 * Usage:
 *   node scripts/myfish-qq-capability.mjs --state <sa stateDir> [--print]
 *   node scripts/myfish-qq-capability.mjs --state <sa stateDir> \
 *     --max-file-bytes 262 --max-wire-bytes 262 --mime .md \
 *     --adapter qq-onebot-snowluma-3000000001 --implementation dsh-qq-onebot-bridge-myfish-fork \
 *     --backend "SnowLuma 2.4.2 / QQ 3.2.35" --target 200000001 \
 *     --evidence "docs/...md#L14-L16" --verified-at 2026-11-17T20:41:00+08:00 --apply
 *
 * Exit codes: 0 written / printed, 2 usage, 3 store unavailable, 4 refusal (missing evidence or invalid numbers).
 */
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

export const CAPABILITY_KEY = 'channel-capability:qq'
export const EXIT = Object.freeze({ OK: 0, USAGE: 2, STORE: 3, REFUSED: 4 })

function fail(code, exit, detail) {
  process.stderr.write(`${code}${detail ? `: ${detail}` : ''}\n`)
  process.exit(exit)
}

export function parseArgs(argv) {
  const args = { evidence: [], mime: [] }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    const next = () => argv[++index]
    switch (flag) {
      case '--state': args.state = next(); break
      case '--out': args.out = next(); break
      case '--max-file-bytes': args.maxFileBytes = Number(next()); break
      case '--max-wire-bytes': args.maxWireBytes = Number(next()); break
      case '--mime': args.mime.push(next()); break
      case '--adapter': args.adapter = next(); break
      case '--implementation': args.implementation = next(); break
      case '--backend': args.backend = next(); break
      case '--target': args.target = next(); break
      case '--evidence': args.evidence.push(next()); break
      case '--verified-at': args.verifiedAt = next(); break
      case '--config-revision': args.configRevision = Number(next()); break
      case '--apply': args.apply = true; break
      case '--print': args.print = true; break
      default: fail('CAPABILITY_USAGE', EXIT.USAGE, `unknown argument ${flag}`)
    }
    const value = argv[index]
    if (flag !== '--apply' && flag !== '--print' && (value === undefined || value === '' || value.startsWith('--'))) {
      fail('CAPABILITY_USAGE', EXIT.USAGE, `missing value for ${flag}`)
    }
  }
  if (args.state === undefined) fail('CAPABILITY_USAGE', EXIT.USAGE, '--state is required')
  return args
}

/** The digest the Outbox stamps on attempts for this channel target; it binds the record to one conversation. */
export function targetDigestOf(target) {
  return createHash('sha256').update(`qq:private:${target}:${target}`, 'utf8').digest('hex')
}

/** Refuse to write a record whose numbers cannot be traced to evidence (R3 §3.4: capability is evidence, not a guess). */
export function buildCapability(args) {
  if (!args.apply) return undefined
  if (args.evidence.length === 0) fail('CAPABILITY_EVIDENCE_REQUIRED', EXIT.REFUSED, 'at least one --evidence is required')
  if (!/^\d+$/u.test(args.target ?? '')) fail('CAPABILITY_TARGET_INVALID', EXIT.REFUSED, '--target must be a numeric QQ id')
  if (args.mime.length === 0) fail('CAPABILITY_MIME_REQUIRED', EXIT.REFUSED, 'at least one --mime is required')
  if (!args.mime.every(mime => /^\.[a-z0-9]+$/u.test(mime))) fail('CAPABILITY_MIME_INVALID', EXIT.REFUSED, '--mime must look like .md')
  const positive = value => Number.isSafeInteger(value) && value > 0
  if (!positive(args.maxFileBytes)) fail('CAPABILITY_BYTES_INVALID', EXIT.REFUSED, '--max-file-bytes must be a positive integer')
  if (!positive(args.maxWireBytes ?? args.maxFileBytes)) fail('CAPABILITY_BYTES_INVALID', EXIT.REFUSED, '--max-wire-bytes must be a positive integer')
  if (args.maxWireBytes !== undefined && args.maxWireBytes < args.maxFileBytes) {
    fail('CAPABILITY_BYTES_INVALID', EXIT.REFUSED, '--max-wire-bytes must not be smaller than --max-file-bytes')
  }
  if (args.verifiedAt !== undefined && !Number.isFinite(Date.parse(args.verifiedAt))) {
    fail('CAPABILITY_VERIFIED_AT_INVALID', EXIT.REFUSED, '--verified-at must be an RFC 3339 instant')
  }
  return {
    schema_version: 1,
    adapter_instance_id: args.adapter ?? 'qq-onebot-bridge',
    implementation: args.implementation ?? 'dsh-qq-onebot-bridge-myfish-fork',
    backend_version: args.backend ?? 'unknown',
    target_digest: targetDigestOf(args.target),
    text_enabled: true,
    file_enabled: true,
    staging_modes: ['local_path'],
    verified_max_file_bytes: args.maxFileBytes,
    verified_max_wire_bytes: args.maxWireBytes ?? args.maxFileBytes,
    allowed_mime: [...args.mime],
    evidence_refs: [...args.evidence],
    ...(args.verifiedAt === undefined ? {} : { verified_at: args.verifiedAt }),
    config_revision: Number.isSafeInteger(args.configRevision) && args.configRevision > 0 ? args.configRevision : 1,
  }
}

function openStore(stateDir) {
  try {
    return new DatabaseSync(`${stateDir}/orchestrator.sqlite`, { readOnly: false })
  } catch (error) {
    fail('CAPABILITY_STORE_UNAVAILABLE', EXIT.STORE, String(error?.message ?? error))
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  const db = openStore(args.state)
  const current = db.prepare('SELECT value FROM kv WHERE key = ?').get(CAPABILITY_KEY)
  if (args.print || !args.apply) {
    process.stdout.write(`${current === undefined ? 'CAPABILITY_ABSENT' : `CAPABILITY_PRESENT ${current.value}`}\n`)
    db.close()
    return
  }
  const record = buildCapability(args)
  db.prepare('INSERT OR REPLACE INTO kv(key, value) VALUES(?, ?)').run(CAPABILITY_KEY, JSON.stringify(record))
  db.close()
  process.stdout.write(`CAPABILITY_WRITTEN ${JSON.stringify(record)}\n`)
}

if (import.meta.url === `file://${process.argv[1]}`) main()
