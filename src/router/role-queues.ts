export type Role = 'brain' | 'dialogue'

export interface QueueItem {
  readonly id: string
  readonly at: number
  readonly kind?: 'input' | 'notice'
  readonly priority?: number
}

export type NoticeKind = 'terminal' | 'important_exception' | 'approval' | 'needs_input'

interface PendingItem {
  readonly item: QueueItem
  readonly enqueuedAt: number
}

interface ActiveBatch {
  readonly batchId: string
  readonly items: readonly QueueItem[]
}

interface SessionQueue {
  pending: PendingItem[]
  firstEnqueuedAt: number | undefined
  lastEnqueuedAt: number | undefined
  /** Extra typing-signal extension accumulated for the current debounce window; reset with the batch. */
  coalesceExtendMs: number
  active: ActiveBatch | undefined
}

interface QueuedNotice {
  readonly item: QueueItem
  readonly noticeKind: NoticeKind
  readonly enqueuedAt: number
  readonly sequence: number
}

const NOTICE_PRIORITY: Record<NoticeKind, number> = {
  terminal: 4,
  important_exception: 3,
  approval: 2,
  needs_input: 1,
}

/**
 * Default lane for consumers that do not partition one role/session themselves. Each role/session keeps independent
 * lanes: a batch and its active marker belong to exactly one lane, so another lane's `next`/`complete` can never clear or
 * swallow its pending items.
 */
const DEFAULT_LANE = 'default'

/** Per-role/session serial queues (partitioned by optional lane) plus a separate notice queue. */
export class RoleQueues {
  #coalesceMs: number
  #maxWaitMs: number
  readonly #maxPending: number
  readonly #now: () => number
  readonly #queues = new Map<Role, Map<string, Map<string, SessionQueue>>>()
  readonly #notices: QueuedNotice[] = []
  #batchSequence = 0
  #noticeSequence = 0

  constructor(options: { coalesceMs?: number; maxWaitMs?: number; maxPending?: number; now?: () => number } = {}) {
    this.#coalesceMs = this.#duration(options.coalesceMs, 500)
    this.#maxWaitMs = this.#duration(options.maxWaitMs, 2000)
    this.#maxPending = options.maxPending === undefined
      ? 32
      : Number.isFinite(options.maxPending) ? Math.max(0, Math.floor(options.maxPending)) : 32
    this.#now = options.now ?? (() => Date.now())
  }

  /** Current debounce configuration (the same values `next`/`nextReadyAt` use). */
  get config(): { coalesceMs: number; maxWaitMs: number; maxPending: number } {
    return { coalesceMs: this.#coalesceMs, maxWaitMs: this.#maxWaitMs, maxPending: this.#maxPending }
  }

  /**
   * D6/D9: hot-update the debounce windows at runtime without touching pending items. Omitted or non-finite values keep
   * the current window; negative values clamp to zero. Existing timers need no restart because readiness is computed
   * from the queue timestamps on every opportunity.
   */
  configure(options: { coalesceMs?: number; maxWaitMs?: number } = {}): { coalesceMs: number; maxWaitMs: number; maxPending: number } {
    if (options.coalesceMs !== undefined) this.#coalesceMs = this.#duration(options.coalesceMs, this.#coalesceMs)
    if (options.maxWaitMs !== undefined) this.#maxWaitMs = this.#duration(options.maxWaitMs, this.#maxWaitMs)
    return this.config
  }

  enqueue(role: Role, sessionId: string, item: QueueItem, lane = DEFAULT_LANE): { accepted: boolean; code?: string } {
    const queue = this.#sessionQueue(role, sessionId, lane, true)!
    if (queue.pending.length >= this.#maxPending) return { accepted: false, code: 'QUEUE_FULL' }
    const enqueuedAt = this.#now()
    if (queue.pending.length === 0) {
      queue.firstEnqueuedAt = enqueuedAt
      queue.coalesceExtendMs = 0
    }
    queue.lastEnqueuedAt = enqueuedAt
    queue.pending.push({ item: this.#copyItem(item), enqueuedAt })
    return { accepted: true }
  }

  next(role: Role, sessionId: string, lane = DEFAULT_LANE): { batchId: string; items: readonly QueueItem[] } | undefined {
    const queue = this.#sessionQueue(role, sessionId, lane, false)
    if (queue === undefined || queue.active !== undefined || queue.pending.length === 0) return undefined
    // Debounce arrivals, but cap the wait from the first item so a steady stream cannot starve the queue.
    const readyAt = this.#readyAt(queue)
    if (readyAt === undefined || this.#now() < readyAt) return undefined

    const items = Object.freeze(queue.pending.map(pending => pending.item))
    const batchId = `batch-${++this.#batchSequence}`
    queue.pending = []
    queue.firstEnqueuedAt = undefined
    queue.lastEnqueuedAt = undefined
    queue.coalesceExtendMs = 0
    queue.active = { batchId, items }
    return Object.freeze({ batchId, items })
  }

  /**
   * D6: the computed readiness instant of the pending batch, or `undefined` when nothing is pending. The value follows
   * the same `min(lastEnqueuedAt + coalesceMs, firstEnqueuedAt + maxWaitMs)` rule as `next`, including any typing extension.
   */
  nextReadyAt(role: Role, sessionId: string, lane = DEFAULT_LANE): number | undefined {
    const queue = this.#sessionQueue(role, sessionId, lane, false)
    return queue === undefined ? undefined : this.#readyAt(queue)
  }

  /**
   * D6: slide the debounce window after a private-chat typing signal. The extension is accumulated on the pending batch
   * but `next`/`nextReadyAt` always cap the result at `firstEnqueuedAt + maxWaitMs`, so a continuously typing peer can
   * never starve the queue. Returns the effective readiness instant, or `undefined` when nothing is pending or `extraMs`
   * is not a finite non-negative duration.
   */
  extendCoalesce(role: Role, sessionId: string, extraMs: number, lane = DEFAULT_LANE): number | undefined {
    if (!Number.isFinite(extraMs) || extraMs < 0) return undefined
    const queue = this.#sessionQueue(role, sessionId, lane, false)
    if (queue === undefined || queue.pending.length === 0) return undefined
    queue.coalesceExtendMs += extraMs
    return this.#readyAt(queue)
  }

  /**
   * Releases the active batch marker for that exact batch id. Without a lane every lane of the role/session is checked,
   * but only the matching batch is released and no lane's pending items are touched.
   */
  complete(role: Role, sessionId: string, batchId: string, lane?: string): void {
    if (lane !== undefined) {
      const queue = this.#sessionQueue(role, sessionId, lane, false)
      if (queue?.active?.batchId === batchId) queue.active = undefined
      return
    }
    for (const queue of this.#sessionQueues(role, sessionId)) {
      if (queue.active?.batchId === batchId) {
        queue.active = undefined
        return
      }
    }
  }

  enqueueNotice(notice: { id: string; at: number; kind: NoticeKind }): void {
    const enqueuedAt = this.#now()
    this.#notices.push({
      item: Object.freeze({ id: notice.id, at: notice.at, kind: 'notice', priority: NOTICE_PRIORITY[notice.kind] }),
      noticeKind: notice.kind,
      enqueuedAt,
      sequence: this.#noticeSequence++,
    })
  }

  /** An overdue high-priority notice jumps ahead of newer arrivals; ties remain deterministic. */
  nextNotice(maxWaitMs?: number): QueueItem | undefined {
    if (this.#notices.length === 0) return undefined
    const waitMs = maxWaitMs === undefined ? this.#maxWaitMs : this.#duration(maxWaitMs, this.#maxWaitMs)
    const now = this.#now()
    let selectedIndex = 0
    let selected: QueuedNotice | undefined
    for (let index = 0; index < this.#notices.length; index++) {
      const candidate = this.#notices[index]
      if (candidate === undefined || now - candidate.enqueuedAt <= waitMs) continue
      if (selected === undefined || candidate.enqueuedAt < selected.enqueuedAt
        || candidate.enqueuedAt === selected.enqueuedAt && candidate.sequence < selected.sequence) {
        selected = candidate
        selectedIndex = index
      }
    }
    const [notice] = this.#notices.splice(selectedIndex, 1)
    return notice?.item
  }

  pending(role: Role, sessionId: string, lane?: string): number {
    if (lane !== undefined) return this.#sessionQueue(role, sessionId, lane, false)?.pending.length ?? 0
    let count = 0
    for (const queue of this.#sessionQueues(role, sessionId)) count += queue.pending.length
    return count
  }

  /** Drops queued items and releases the batch marker only; task/Ticket state is outside this queue. */
  cancel(role: Role, sessionId: string, lane?: string): string[] {
    const queues = lane === undefined
      ? this.#sessionQueues(role, sessionId)
      : [this.#sessionQueue(role, sessionId, lane, false)].filter((queue): queue is SessionQueue => queue !== undefined)
    const cancelled: string[] = []
    for (const queue of queues) {
      cancelled.push(...queue.pending.map(pending => pending.item.id))
      if (queue.active !== undefined) cancelled.push(queue.active.batchId)
      queue.pending = []
      queue.firstEnqueuedAt = undefined
      queue.lastEnqueuedAt = undefined
      queue.coalesceExtendMs = 0
      queue.active = undefined
    }
    return cancelled
  }

  /** Effective readiness instant for a pending batch, or `undefined` when the queue holds no pending items. */
  #readyAt(queue: SessionQueue): number | undefined {
    const { firstEnqueuedAt: firstAt, lastEnqueuedAt: lastAt } = queue
    if (queue.pending.length === 0 || firstAt === undefined || lastAt === undefined) return undefined
    return Math.min(lastAt + this.#coalesceMs + queue.coalesceExtendMs, firstAt + this.#maxWaitMs)
  }

  #duration(value: number | undefined, fallback: number): number {
    return value === undefined || !Number.isFinite(value) ? fallback : Math.max(0, value)
  }

  #copyItem(item: QueueItem): QueueItem {
    return Object.freeze({ ...item })
  }

  #sessionQueues(role: Role, sessionId: string): SessionQueue[] {
    const lanes = this.#queues.get(role)?.get(sessionId)
    return lanes === undefined ? [] : [...lanes.values()]
  }

  #sessionQueue(role: Role, sessionId: string, lane: string, create: boolean): SessionQueue | undefined {
    let sessions = this.#queues.get(role)
    if (sessions === undefined) {
      if (!create) return undefined
      sessions = new Map<string, Map<string, SessionQueue>>()
      this.#queues.set(role, sessions)
    }
    let lanes = sessions.get(sessionId)
    if (lanes === undefined) {
      if (!create) return undefined
      lanes = new Map<string, SessionQueue>()
      sessions.set(sessionId, lanes)
    }
    let queue = lanes.get(lane)
    if (queue === undefined && create) {
      queue = { pending: [], firstEnqueuedAt: undefined, lastEnqueuedAt: undefined, coalesceExtendMs: 0, active: undefined }
      lanes.set(lane, queue)
    }
    return queue
  }
}
