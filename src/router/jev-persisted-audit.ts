/**
 * rev5 (D2): the durable Jev audit face. `JevAudit` only lived in the adapter's in-process trail, so a real run's
 * Jev calls could not be verified after the fact. Every observeJev outcome appends one bounded record here, persisted
 * atomically under the state dir (`jev-audit.json`, most recent N ≤ 100 kept) and re-readable after a restart.
 *
 * Privacy invariants (R4 §9, unchanged): the record carries run ids, hashes and outcome enums ONLY — never the
 * `safe_input` text, tokens, credentials or the provider's raw response body. A failed write is logged and swallowed:
 * the audit face must never affect the Router's main path.
 */
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { JevAudit } from './jev-port.ts'

/** One persisted audit row: the adapter's JevAudit plus the wall-clock moment it was flushed. */
export type JevAuditRecord = JevAudit & { readonly recorded_at: string }

export interface JevAuditFile {
  readonly schema_version: 1
  readonly entries: readonly JevAuditRecord[]
}

export const JEVAUDIT_MAX_ENTRIES = 100

function isRecord(value: unknown): value is JevAuditRecord {
  if (typeof value !== 'object' || value === null) return false
  const r = value as Record<string, unknown>
  return typeof r.request_id === 'string' && typeof r.kind === 'string' && typeof r.question_revision === 'string'
    && typeof r.input_sha256 === 'string' && typeof r.started_at === 'string' && typeof r.elapsed_ms === 'number'
    && typeof r.outcome === 'string' && typeof r.attempts === 'number'
    && typeof r.shadow === 'boolean' && typeof r.recorded_at === 'string'
}

/** Bounded, atomic, restart-readable audit log for Jev outcomes (never the safe-input text). */
export class JevPersistedAudit {
  readonly path: string
  private loaded = false
  private rows: JevAuditRecord[] = []

  constructor(
    stateDir: string,
    private readonly limit: number = JEVAUDIT_MAX_ENTRIES,
    private readonly log: (message: string) => void = () => {},
  ) {
    this.path = join(stateDir, 'jev-audit.json')
  }

  /** Reads the existing file once; a missing/corrupt file starts an empty log instead of failing the process. */
  load(): void {
    if (this.loaded) return
    this.loaded = true
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.path, 'utf8'))
      if (typeof parsed === 'object' && parsed !== null && (parsed as { schema_version?: unknown }).schema_version === 1
        && Array.isArray((parsed as { entries?: unknown }).entries)) {
        this.rows = (parsed as { entries: unknown[] }).entries.filter(isRecord).slice(-this.limit)
      }
    } catch {
      // No file yet (or unreadable): start empty. The first write recreates it atomically.
    }
  }

  /** Appends one outcome, trims to the limit and flushes atomically; write failures never propagate. */
  record(audit: JevAudit): void {
    this.load()
    const record: JevAuditRecord = { ...audit, recorded_at: new Date().toISOString() }
    this.rows = [...this.rows, record].slice(-this.limit)
    this.flush()
  }

  /** The persisted (and in-flight) entries, oldest first — the readable evidence face. */
  entries(): readonly JevAuditRecord[] {
    this.load()
    return [...this.rows]
  }

  private flush(): void {
    // Atomic replace: write a unique temp sibling, then rename over the target — a crash mid-write never leaves a
    // half-written JSON that a restart could not parse.
    const file: JevAuditFile = { schema_version: 1, entries: this.rows }
    const tmp = `${this.path}.tmp.${process.pid}.${Date.now()}`
    try {
      writeFileSync(tmp, JSON.stringify(file), { encoding: 'utf8', mode: 0o600 })
      renameSync(tmp, this.path)
    } catch (error) {
      try { unlinkSync(tmp) } catch { /* best-effort temp cleanup */ }
      this.log(`jev-audit write failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}
