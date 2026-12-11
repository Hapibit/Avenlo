/**
 * Bounded LRU cache and in-flight request coalescer for knowledge query embeddings.
 * Stores cached vectors compactly as `Float32Array` and isolates per-caller `AbortSignal` cancellations.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/embedding-cache
 */

import { addAbortListener } from 'node:events'
import { isKnowledgeVector } from './local-embedding.ts'

/** Default maximum number of query embeddings retained per cache instance. */
export const DEFAULT_QUERY_EMBEDDING_CACHE_MAX_ENTRIES = 256

/** Default time-to-live for cached query embeddings in milliseconds (10 minutes). */
export const DEFAULT_QUERY_EMBEDDING_CACHE_TTL_MS = 10 * 60_000

/** Maximum UTF-16 query length eligible for caching; longer queries bypass the cache. */
export const DEFAULT_QUERY_EMBEDDING_MAX_QUERY_CHARS = 8_192

/** Configuration options for {@link QueryEmbeddingCache}. */
export interface QueryEmbeddingCacheOptions {
  /** Maximum entries retained in LRU order (defaults to `256`). */
  readonly maxEntries?: number
  /** Time-to-live per cached entry in milliseconds (defaults to `600_000`). */
  readonly ttlMs?: number
  /** Maximum query length cached; longer queries always hit upstream (defaults to `8_192`). */
  readonly maxQueryChars?: number
  /** Clock returning current epoch milliseconds for deterministic TTL testing (defaults to `Date.now`). */
  readonly now?: () => number
}

interface CachedQueryVector {
  readonly vector: Float32Array
  readonly expiresAt: number
}

interface InFlightQueryFetch {
  readonly key: string
  readonly generation: number
  readonly controller: AbortController
  promise: Promise<Float32Array | undefined>
  waiters: number
  settled: boolean
  invalidated: boolean
}

function toCompactUsableVector(raw: readonly number[] | undefined): Float32Array | undefined {
  if (raw === undefined || !isKnowledgeVector(raw)) return undefined
  const compact = new Float32Array(raw.length)
  let nonZero = false
  for (let index = 0; index < raw.length; index += 1) {
    const rawValue = raw.at(index)
    if (rawValue === undefined) return undefined
    const value = Math.fround(rawValue)
    if (!Number.isFinite(value)) return undefined
    if (value !== 0) nonZero = true
    compact[index] = value
  }
  return nonZero ? compact : undefined
}

function toAbortRejection(signal: AbortSignal): unknown {
  const reason: unknown = signal.reason
  return reason instanceof Error ? reason : new DOMException('The operation was aborted.', 'AbortError')
}

/**
 * Bounded LRU cache with in-flight coalescing and per-caller `AbortSignal` isolation for query embeddings.
 * Never caches failed, aborted, or invalid vectors and installs no background timers.
 */
export class QueryEmbeddingCache {
  private readonly maxEntries: number
  private readonly ttlMs: number
  private readonly maxQueryChars: number
  private readonly now: () => number
  private readonly entries = new Map<string, CachedQueryVector>()
  private readonly inFlight = new Map<string, InFlightQueryFetch>()
  private generation = 0

  constructor(options: QueryEmbeddingCacheOptions = {}) {
    this.maxEntries = Math.max(1, Math.trunc(options.maxEntries ?? DEFAULT_QUERY_EMBEDDING_CACHE_MAX_ENTRIES))
    this.ttlMs = Math.max(1, Math.trunc(options.ttlMs ?? DEFAULT_QUERY_EMBEDDING_CACHE_TTL_MS))
    this.maxQueryChars = Math.max(0, Math.trunc(options.maxQueryChars ?? DEFAULT_QUERY_EMBEDDING_MAX_QUERY_CHARS))
    this.now = options.now ?? Date.now
  }

  /** Number of entries currently stored in the LRU map (before lazy expiration). */
  get size(): number {
    return this.entries.size
  }

  /** Number of active coalesced upstream fetches currently in flight. */
  get inFlightCount(): number {
    return this.inFlight.size
  }

  /**
   * Look up a cached query vector for `(modelKey, query)`, join an identical in-flight fetch, or invoke `fetcher`.
   * Aborting `signal` rejects only this caller immediately; the shared upstream `fetchSignal` aborts only if every
   * waiting caller aborts. Returned arrays are fresh copies safe for structured cloning into worker threads.
   * @param modelKey - Active embedding model identity namespace.
   * @param query - Query text to vectorize.
   * @param fetcher - Upstream embedding function receiving a shared abort signal.
   * @param signal - Optional per-caller cancellation signal.
   * @returns Validated query vector as `readonly number[]`, or `undefined` when upstream returned no usable vector.
   */
  async getOrFetch(
    modelKey: string,
    query: string,
    fetcher: (fetchSignal: AbortSignal) => Promise<readonly number[] | undefined>,
    signal?: AbortSignal,
  ): Promise<readonly number[] | undefined> {
    signal?.throwIfAborted()
    if (query.length > this.maxQueryChars) {
      const controller = new AbortController()
      const abort = signal === undefined
        ? undefined
        : addAbortListener(signal, () => { controller.abort(signal.reason) })
      try {
        const raw = await this.raceSignal(fetcher(controller.signal), signal)
        const compact = toCompactUsableVector(raw)
        return compact === undefined ? undefined : Array.from(compact)
      } finally {
        abort?.[Symbol.dispose]()
      }
    }

    const key = `${modelKey}\0${query}`
    const cached = this.entries.get(key)
    if (cached !== undefined) {
      if (this.now() < cached.expiresAt) {
        this.entries.delete(key)
        this.entries.set(key, cached)
        return Array.from(cached.vector)
      }
      this.entries.delete(key)
    }

    let flight = this.inFlight.get(key)
    if (flight === undefined) {
      const controller = new AbortController()
      const generation = this.generation
      const created: InFlightQueryFetch = {
        key,
        generation,
        controller,
        promise: Promise.resolve(undefined),
        waiters: 0,
        settled: false,
        invalidated: false,
      }
      const promise = (async (): Promise<Float32Array | undefined> => {
        try {
          const raw = await fetcher(controller.signal)
          const compact = toCompactUsableVector(raw)
          if (
            compact !== undefined
            && !controller.signal.aborted
            && !created.invalidated
            && this.generation === generation
          ) {
            this.putEntry(key, compact)
          }
          return compact
        } finally {
          created.settled = true
          if (this.inFlight.get(key) === created) {
            this.inFlight.delete(key)
          }
        }
      })()
      // Prevent unhandled rejection warnings when all waiters abort before upstream settles.
      void promise.catch(() => undefined)
      created.promise = promise
      flight = created
      this.inFlight.set(key, flight)
    }

    return await this.awaitFlight(flight, signal)
  }

  /**
   * Evict every cached query embedding and prevent any currently in-flight fetch from populating the cache.
   */
  clear(): void {
    this.generation += 1
    this.entries.clear()
    for (const flight of this.inFlight.values()) {
      flight.invalidated = true
    }
    this.inFlight.clear()
  }

  /**
   * Evict all cached query embeddings belonging to `modelKey` and detach matching in-flight fetches.
   * @param modelKey - Model namespace to invalidate.
   */
  invalidateModel(modelKey: string): void {
    const prefix = `${modelKey}\0`
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(prefix)) this.entries.delete(key)
    }
    for (const [key, flight] of [...this.inFlight.entries()]) {
      if (key.startsWith(prefix)) {
        flight.invalidated = true
        this.inFlight.delete(key)
      }
    }
  }

  private putEntry(key: string, vector: Float32Array): void {
    const now = this.now()
    if (this.entries.has(key)) {
      this.entries.delete(key)
    }
    this.entries.set(key, { vector, expiresAt: now + this.ttlMs })
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      this.entries.delete(oldestKey)
    }
  }

  private raceSignal<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal === undefined) return work
    signal.throwIfAborted()
    return new Promise<T>((resolve, reject) => {
      let finished = false
      const cleanup = addAbortListener(signal, () => {
        if (finished) return
        finished = true
        // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Preserve the exact cancellation reason.
        reject(toAbortRejection(signal))
      })
      work.then(
        (value) => {
          if (finished) return
          finished = true
          cleanup[Symbol.dispose]()
          resolve(value)
        },
        (error: unknown) => {
          if (finished) return
          finished = true
          cleanup[Symbol.dispose]()
          reject(error instanceof Error ? error : new Error(String(error)))
        },
      )
    })
  }

  private awaitFlight(flight: InFlightQueryFetch, signal?: AbortSignal): Promise<readonly number[] | undefined> {
    flight.waiters += 1
    return new Promise<readonly number[] | undefined>((resolve, reject) => {
      let done = false
      const releaseWaiter = (abortReason?: unknown): void => {
        if (done) return
        done = true
        abortCleanup?.[Symbol.dispose]()
        flight.waiters -= 1
        if (flight.waiters === 0 && !flight.settled) {
          if (this.inFlight.get(flight.key) === flight) {
            this.inFlight.delete(flight.key)
          }
          flight.controller.abort(abortReason)
        }
      }
      const abortCleanup = signal === undefined
        ? undefined
        : addAbortListener(signal, () => {
          const reason = toAbortRejection(signal)
          releaseWaiter(reason)
          // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Preserve the exact cancellation reason.
          reject(reason)
        })
      flight.promise.then(
        (compact) => {
          if (done) return
          releaseWaiter()
          resolve(compact === undefined ? undefined : Array.from(compact))
        },
        (error: unknown) => {
          if (done) return
          releaseWaiter()
          reject(error instanceof Error ? error : new Error(String(error)))
        },
      )
    })
  }
}
