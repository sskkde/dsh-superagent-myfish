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

/** Per-role/session serial queues plus a separate notice queue. */
export class RoleQueues {
  readonly #coalesceMs: number
  readonly #maxWaitMs: number
  readonly #maxPending: number
  readonly #now: () => number
  readonly #queues = new Map<Role, Map<string, SessionQueue>>()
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

  enqueue(role: Role, sessionId: string, item: QueueItem): { accepted: boolean; code?: string } {
    const queue = this.#sessionQueue(role, sessionId, true)!
    if (queue.pending.length >= this.#maxPending) return { accepted: false, code: 'QUEUE_FULL' }
    const enqueuedAt = this.#now()
    if (queue.pending.length === 0) queue.firstEnqueuedAt = enqueuedAt
    queue.lastEnqueuedAt = enqueuedAt
    queue.pending.push({ item: this.#copyItem(item), enqueuedAt })
    return { accepted: true }
  }

  next(role: Role, sessionId: string): { batchId: string; items: readonly QueueItem[] } | undefined {
    const queue = this.#sessionQueue(role, sessionId, false)
    if (queue === undefined || queue.active !== undefined || queue.pending.length === 0) return undefined
    const firstAt = queue.firstEnqueuedAt
    const lastAt = queue.lastEnqueuedAt
    if (firstAt === undefined || lastAt === undefined) return undefined
    // Debounce arrivals, but cap the wait from the first item so a steady stream cannot starve the queue.
    const readyAt = Math.min(lastAt + this.#coalesceMs, firstAt + this.#maxWaitMs)
    if (this.#now() < readyAt) return undefined

    const items = Object.freeze(queue.pending.map(pending => pending.item))
    const batchId = `batch-${++this.#batchSequence}`
    queue.pending = []
    queue.firstEnqueuedAt = undefined
    queue.lastEnqueuedAt = undefined
    queue.active = { batchId, items }
    return Object.freeze({ batchId, items })
  }

  complete(role: Role, sessionId: string, batchId: string): void {
    const queue = this.#sessionQueue(role, sessionId, false)
    if (queue?.active?.batchId === batchId) queue.active = undefined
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

  pending(role: Role, sessionId: string): number {
    return this.#sessionQueue(role, sessionId, false)?.pending.length ?? 0
  }

  /** Drops queued items and releases the batch marker only; task/Ticket state is outside this queue. */
  cancel(role: Role, sessionId: string): string[] {
    const queue = this.#sessionQueue(role, sessionId, false)
    if (queue === undefined) return []
    const cancelled = queue.pending.map(pending => pending.item.id)
    if (queue.active !== undefined) cancelled.push(queue.active.batchId)
    queue.pending = []
    queue.firstEnqueuedAt = undefined
    queue.lastEnqueuedAt = undefined
    queue.active = undefined
    return cancelled
  }

  #duration(value: number | undefined, fallback: number): number {
    return value === undefined || !Number.isFinite(value) ? fallback : Math.max(0, value)
  }

  #copyItem(item: QueueItem): QueueItem {
    return Object.freeze({ ...item })
  }

  #sessionQueue(role: Role, sessionId: string, create: boolean): SessionQueue | undefined {
    let sessions = this.#queues.get(role)
    if (sessions === undefined) {
      if (!create) return undefined
      sessions = new Map<string, SessionQueue>()
      this.#queues.set(role, sessions)
    }
    let queue = sessions.get(sessionId)
    if (queue === undefined && create) {
      queue = { pending: [], firstEnqueuedAt: undefined, lastEnqueuedAt: undefined, active: undefined }
      sessions.set(sessionId, queue)
    }
    return queue
  }
}
