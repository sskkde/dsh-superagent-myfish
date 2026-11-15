export type AdmissionScope = string

export interface AdmissionRecord {
  readonly scope: AdmissionScope
  readonly denied: boolean
  readonly reason: string | null
  readonly epoch: number
  readonly at: string
}

/** Durable single-record storage for an admission scope. */
export interface AdmissionStore {
  get(scope: AdmissionScope): AdmissionRecord | undefined
  set(record: AdmissionRecord): void
}

/** Thrown by {@link AdmissionBarrier.assert} while a scope is denied; carries the durable record that denied it. */
export class AdmissionDenied extends Error {
  readonly code: 'SCOPE_DENIED' = 'SCOPE_DENIED'
  readonly record: AdmissionRecord

  constructor(record: AdmissionRecord) {
    super(`Admission denied for scope ${record.scope}${record.reason === null ? '' : `: ${record.reason}`}`)
    this.name = 'AdmissionDenied'
    this.record = Object.freeze({ ...record })
  }
}

/** Synchronous deny-before-reuse barrier backed by an injected durable record store. */
export class AdmissionBarrier {
  /**
   * Denies that could not be persisted (a store failure) stay here and still block this process: the security
   * direction is memory-deny-first on failure, never "the write failed so the scope is open again".
   */
  readonly #memory = new Map<AdmissionScope, AdmissionRecord>()

  constructor(private readonly store: AdmissionStore, private readonly now: () => string = () => new Date().toISOString()) {}

  /** An unset scope starts allowed at epoch zero; reads do not create a persisted record. */
  state(scope: AdmissionScope): AdmissionRecord {
    const record = this.store.get(scope)
    const memory = this.#memory.get(scope)
    // A deny whose durable write failed is still authoritative in this process (same or newer epoch).
    if (memory?.denied === true && (record === undefined || memory.epoch >= record.epoch)) return Object.freeze({ ...memory })
    return record === undefined
      ? Object.freeze({ scope, denied: false, reason: null, epoch: 0, at: this.now() })
      : Object.freeze({ ...record })
  }

  /** Re-enables the scope as a new epoch, even when it was already allowed. */
  allow(scope: AdmissionScope): AdmissionRecord {
    const current = this.state(scope)
    const record: AdmissionRecord = Object.freeze({ scope, denied: false, reason: null, epoch: current.epoch + 1, at: this.now() })
    // Allow persists first: a failed allow must leave the memory deny in force.
    this.store.set(record)
    this.#memory.delete(scope)
    return record
  }

  /**
   * Persists the denial; when the durable write throws, the deny is kept in memory and the error is re-thrown.
   * A caller that catches it still blocks the scope in this process, but must not pretend the deny is durable.
   * Writing before touching memory also avoids leaking a deny from a transaction that later rolls back.
   */
  deny(scope: AdmissionScope, reason: string): AdmissionRecord {
    const current = this.state(scope)
    const record: AdmissionRecord = Object.freeze({ scope, denied: true, reason, epoch: current.epoch + 1, at: this.now() })
    try { this.store.set(record) } catch (error) { this.#memory.set(scope, record); throw error }
    this.#memory.delete(scope)
    return record
  }

  assert(scope: AdmissionScope): void {
    const record = this.state(scope)
    if (record.denied) throw new AdmissionDenied(record)
  }

  /** Checks the current durable state before invoking the operation. */
  require<T>(scope: AdmissionScope, operation: () => T): T {
    this.assert(scope)
    return operation()
  }

  epoch(scope: AdmissionScope): number {
    return this.state(scope).epoch
  }
}
