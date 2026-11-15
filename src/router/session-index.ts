export type IndexAudience = 'group' | 'private' | 'task'

export interface IndexEntry {
  readonly id: string
  /** Trusted principal (owner) the entry belongs to; private entries are visible only to the same principal. */
  readonly owner: string
  readonly audience: IndexAudience
  readonly groupId: string | null
  readonly topic: string
  readonly at: string
  readonly revision: string
  readonly generation: number
  readonly text: string
}

export interface IndexViewer {
  readonly kind: 'group' | 'private'
  /** The viewer's verified principal; a private viewer sees only its own private entries, never another owner's. */
  readonly owner: string
  readonly groupId?: string | null
  readonly allowOwnerSlice?: boolean
}

export interface SliceResult {
  readonly id: string
  readonly text: string
  readonly revision: string
  readonly generation: number
  readonly purpose: string | null
}

/** Hard observation budgets: a viewer can never ask for "everything" (§8.4 bounded slice). */
export const LIST_DEFAULT_LIMIT = 20
export const LIST_MAX_LIMIT = 100
export const SLICE_DEFAULT_MAX_CHARS = 600
export const SLICE_MAX_CHARS = 4000

/**
 * In-memory, audience-filtered index of session metadata and retrievable text slices.
 *
 * `authorizeEntry` is the Router's CURRENT authority check (durable tombstone/watermark and the trusted
 * channel policy): it is consulted by every add/list/slice/size, so a projection can never outlive the
 * authority that admitted it merely because the in-memory map still holds a copy.
 */
export class SessionIndex {
  readonly #entries = new Map<string, IndexEntry>()

  constructor(private readonly authorizeEntry: (entry: IndexEntry) => boolean = () => true) {}

  add(entry: IndexEntry): void {
    if (!this.authorizeEntry(entry)) return
    this.#entries.set(entry.id, Object.freeze({ ...entry }))
  }

  /** The entry as stored, without the viewer filter; the Router uses it to tombstone an exact revision/generation. */
  get(id: string): IndexEntry | undefined {
    return this.#entries.get(id)
  }

  /** Private entries of one verified owner (used to revoke a removed owner's private scopes). */
  entriesForOwner(owner: string): readonly IndexEntry[] {
    const matched: IndexEntry[] = []
    for (const entry of this.#entries.values()) if (entry.audience === 'private' && entry.owner === owner) matched.push(entry)
    return Object.freeze(matched)
  }

  /** Entries of one audience+conversation, WITHOUT deleting them (teardown happens after durable tombstones). */
  entriesInScope(kind: 'group' | 'private', groupId: string | null): readonly IndexEntry[] {
    const matched: IndexEntry[] = []
    for (const entry of this.#entries.values()) {
      if (kind === 'group'
        ? entry.audience === 'group' && entry.groupId === groupId
        : entry.audience === 'private' && entry.groupId === groupId) matched.push(entry)
    }
    return Object.freeze(matched)
  }

  list(viewer: IndexViewer, options: { limit?: number } = { limit: LIST_DEFAULT_LIMIT }): readonly { id: string; topic: string; at: string }[] {
    const requested = options.limit === undefined ? LIST_DEFAULT_LIMIT : Math.floor(options.limit)
    const limit = Number.isFinite(requested) ? Math.min(LIST_MAX_LIMIT, Math.max(0, requested)) : 0
    const visible: { id: string; topic: string; at: string }[] = []
    for (const entry of this.#entries.values()) {
      if (!this.#visible(entry, viewer)) continue
      if (visible.length >= limit) break
      visible.push(Object.freeze({ id: entry.id, topic: entry.topic, at: entry.at }))
    }
    return Object.freeze(visible)
  }

  slice(id: string, viewer: IndexViewer, options: { maxChars?: number; purpose?: string } = { maxChars: SLICE_DEFAULT_MAX_CHARS }): SliceResult | undefined {
    const entry = this.#entries.get(id)
    if (entry === undefined || !this.#visible(entry, viewer)) return undefined
    // slice 永远是有界的：不传就用默认上限，传大了会被钳到硬上限，不允许"返回全文"。
    const requested = options.maxChars === undefined ? SLICE_DEFAULT_MAX_CHARS : Math.floor(options.maxChars)
    const maxChars = Number.isFinite(requested) ? Math.min(SLICE_MAX_CHARS, Math.max(0, requested)) : 0
    return Object.freeze({
      id: entry.id,
      text: entry.text.slice(0, maxChars),
      revision: entry.revision,
      generation: entry.generation,
      purpose: options.purpose ?? null,
    })
  }

  /**
   * The number of entries THIS viewer may see. A global count would be an existence side channel (§8.4): a group viewer
   * could learn that private or other-group conversations exist by watching a total it cannot list.
   */
  /** Drop an entry whose audience or permission no longer holds; later slices and lists no longer serve it (R2-4). */
  revoke(id: string): boolean {
    return this.#entries.delete(id)
  }

  /** E03 revocation chain: removes every entry of one audience+conversation; returns the removed ids (projection teardown runs AFTER the durable deny). */
  revokeScope(kind: 'group' | 'private', groupId: string | null): string[] {
    const removed = this.entriesInScope(kind, groupId).map(entry => entry.id)
    for (const id of removed) this.#entries.delete(id)
    return removed
  }

  size(viewer: IndexViewer): number {
    let visible = 0
    for (const entry of this.#entries.values()) if (this.#visible(entry, viewer)) visible++
    return visible
  }

  #visible(entry: IndexEntry, viewer: IndexViewer): boolean {
    // The Router's live authority (tombstone + current host policy) is checked BEFORE the audience tag:
    // a same-owner or same-Session label never substitutes for a source/grant that is gone.
    if (!this.authorizeEntry(entry)) return false
    if (viewer.kind === 'group') return entry.audience === 'group' && entry.groupId === viewer.groupId
    // Private means private to that principal: tags/labels never widen it (R2 §8.4).
    if (entry.audience === 'private') return entry.owner === viewer.owner
    return viewer.allowOwnerSlice === true && entry.audience === 'group' && entry.groupId === viewer.groupId
  }
}
