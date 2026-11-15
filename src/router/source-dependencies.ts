export type SourceAudience = 'group' | 'private' | 'task'

export interface SourceRef {
  readonly id: string
  readonly revision: string
  readonly generation: number
  readonly audience: SourceAudience
  readonly purpose: string
}

/** Tracks source references and invalidation metadata only; source bodies are never retained here. */
export class SourceDependencies {
  readonly #refsByConsumer = new Map<string, Map<string, SourceRef>>()
  readonly #invalidatedThrough = new Map<string, number>()
  readonly #maxGeneration = new Map<string, number>()

  bind(consumer: string, ref: SourceRef): void {
    let refs = this.#refsByConsumer.get(consumer)
    if (refs === undefined) {
      refs = new Map<string, SourceRef>()
      this.#refsByConsumer.set(consumer, refs)
    }
    refs.set(ref.id, Object.freeze({ ...ref }))
    const known = this.#maxGeneration.get(ref.id)
    if (known === undefined || ref.generation > known) this.#maxGeneration.set(ref.id, ref.generation)
  }

  /** Invalidates references at or below this generation and returns affected consumers once, in bind order. */
  invalidate(sourceId: string, generation: number): string[] {
    const known = this.#invalidatedThrough.get(sourceId)
    if (known === undefined || generation > known) this.#invalidatedThrough.set(sourceId, generation)
    const threshold = this.#invalidatedThrough.get(sourceId)!
    return this.#consumersAtOrBelow(sourceId, threshold)
  }

  /** Revokes every currently known generation; a later bind is current only if its generation is higher. */
  revoke(sourceId: string): string[] {
    const invalidated = this.#invalidatedThrough.get(sourceId)
    const latest = this.#maxGeneration.get(sourceId)
    const threshold = Math.max(invalidated ?? Number.NEGATIVE_INFINITY, latest ?? Number.NEGATIVE_INFINITY)
    if (threshold !== Number.NEGATIVE_INFINITY) this.#invalidatedThrough.set(sourceId, threshold)
    return this.#consumersAtOrBelow(sourceId, threshold)
  }

  consumersOf(sourceId: string): string[] {
    const consumers: string[] = []
    for (const [consumer, refs] of this.#refsByConsumer) {
      if (refs.has(sourceId)) consumers.push(consumer)
    }
    return consumers
  }

  refs(consumer: string): readonly SourceRef[] {
    const refs = this.#refsByConsumer.get(consumer)
    return refs === undefined ? Object.freeze([]) : Object.freeze([...refs.values()].map(ref => Object.freeze({ ...ref })))
  }

  isCurrent(consumer: string, sourceId: string, generation: number): boolean {
    const ref = this.#refsByConsumer.get(consumer)?.get(sourceId)
    if (ref === undefined || ref.generation !== generation) return false
    return generation > (this.#invalidatedThrough.get(sourceId) ?? Number.NEGATIVE_INFINITY)
  }

  /** The highest generation ever bound for a source (used to persist an exact tombstone watermark). */
  latestGeneration(sourceId: string): number | undefined {
    return this.#maxGeneration.get(sourceId)
  }

  /** Whether this consumer holds a reference at or below the source's invalidation watermark. */
  isStale(consumer: string): boolean {
    const refs = this.#refsByConsumer.get(consumer)
    if (refs === undefined) return false
    for (const ref of refs.values()) {
      if (ref.generation <= (this.#invalidatedThrough.get(ref.id) ?? Number.NEGATIVE_INFINITY)) return true
    }
    return false
  }

  staleConsumers(): string[] {
    const stale: string[] = []
    for (const [consumer, refs] of this.#refsByConsumer) {
      for (const ref of refs.values()) {
        if (ref.generation <= (this.#invalidatedThrough.get(ref.id) ?? Number.NEGATIVE_INFINITY)) {
          stale.push(consumer)
          break
        }
      }
    }
    return stale
  }

  clear(consumer: string): void {
    this.#refsByConsumer.delete(consumer)
  }

  #consumersAtOrBelow(sourceId: string, generation: number): string[] {
    const consumers: string[] = []
    for (const [consumer, refs] of this.#refsByConsumer) {
      const ref = refs.get(sourceId)
      if (ref !== undefined && ref.generation <= generation) consumers.push(consumer)
    }
    return consumers
  }
}
