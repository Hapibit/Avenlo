/**
 * Short-TTL read-only MCP tool call memoization and in-flight coalescing.
 *
 * Strictly scoped to upstream tools annotated with `readOnlyHint: true` and
 * `destructiveHint !== true`. Guarantees:
 * - Deterministic canonical cache keys reusing `stableDigestValue`.
 * - Per-caller `AbortSignal` isolation on coalesced in-flight calls (aborting
 *   one waiter never cancels siblings; cancelling the final waiter aborts the
 *   underlying transport call).
 * - Server-scoped monotonic `epoch` invalidation on `clear()` so pre-mutation
 *   or pre-reconnect flights never write stale results back into the cache.
 * - `structuredClone` isolation on both write and read.
 * - Zero background timers (lazy expiration eviction only).
 *
 * @module
 */

import { stableDigestValue } from './schema-cache.ts'

/** Default time-to-live for cached read-only MCP tool calls in milliseconds (15 seconds). */
export const DEFAULT_READ_CACHE_TTL_MS = 15_000

/** Default maximum cached read-only results retained per MCP server. */
export const DEFAULT_READ_CACHE_MAX_ENTRIES = 64

/** Default maximum combined serialized characters retained in the read cache per MCP server. */
export const DEFAULT_READ_CACHE_MAX_TOTAL_CHARS = 2_000_000

/** Minimal MCP tool annotation shape checked for read-only concurrency & caching eligibility. */
export interface McpToolAnnotationsLike {
  readOnlyHint?: boolean | undefined
  destructiveHint?: boolean | undefined
}

/** Construction options for {@link McpReadCache}. */
export interface McpReadCacheOptions {
  /** Cache TTL in milliseconds (`0` disables caching and coalescing, default 15000). */
  ttlMs?: number
  /** Maximum cached entries before LRU eviction (positive integer, default 64). */
  maxEntries?: number
  /** Maximum combined serialized character budget across entries (positive integer, default 2000000). */
  maxTotalChars?: number
  /** Injectable clock in milliseconds for deterministic tests (default `Date.now`). */
  now?: () => number
}

/** Per-call options for {@link McpReadCache.getOrLoad}. */
export interface McpReadCacheLoadOptions<T> {
  /** Predicate deciding whether a resolved value may be memoized. */
  shouldCache?: (value: T) => boolean
}

/** One memoized value stored in {@link McpReadCache}. */
interface CachedReadEntry<T> {
  readonly value: T
  readonly sizeChars: number
  readonly createdAt: number
}

/** One active coalesced upstream invocation. */
interface InFlightRead<T> {
  readonly epoch: number
  readonly controller: AbortController
  readonly promise: Promise<T>
  activeWaiters: number
  aborted: boolean
}

/** Narrow an unknown value to a plain key-value record. */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether a record represents an MCP payload carrying at least one `image` content block. */
function hasImageContentBlock(record: Record<string, unknown>): boolean {
  if (!Array.isArray(record.content)) return false
  return record.content.some(block => isPlainRecord(block) && block.type === 'image')
}

/**
 * Whether an upstream MCP tool's annotations qualify it for parallel execution and read-only caching.
 * Keeps MCP's default `openWorldHint: true` eligible while rejecting `destructiveHint: true`.
 * @param annotations - Optional upstream MCP tool annotations to evaluate.
 * @returns `true` when `readOnlyHint` is `true` and `destructiveHint` is not `true`.
 */
export function isMcpToolReadOnly(annotations: McpToolAnnotationsLike | undefined): boolean {
  return annotations?.readOnlyHint === true && annotations.destructiveHint !== true
}

/**
 * Whether a raw MCP `tools/call` result is safe to memoize.
 * Rejects non-object values, `isError: true` envelopes, and results containing `image` blocks
 * (whose `projections` WeakMap entries bind to a single `ToolExecution`).
 * @param value - Raw upstream MCP `tools/call` result payload to inspect.
 * @returns `true` when the payload is a cacheable non-error plain object without image blocks.
 */
export function isCacheableMcpResult(value: unknown): boolean {
  if (!isPlainRecord(value)) return false
  if (value.isError === true) return false
  return !hasImageContentBlock(value)
}

/** Default cacheability guard for generic {@link McpReadCache} instances. */
function defaultShouldCache(value: unknown): boolean {
  if (!isPlainRecord(value)) return true
  if (value.isError === true) return false
  return !hasImageContentBlock(value)
}

/** Safely render an unknown abort or error value into a readable message without `[object Object]`. */
function formatUnknownMessage(value: unknown, fallback: string): string {
  if (typeof value === 'string' && value.length > 0) return value
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return `${value}`
  }
  return fallback
}

/** Normalize an abort reason to an Error instance so Promise rejections always carry an Error. */
function toAbortError(reason: unknown): Error {
  if (reason instanceof Error) return reason
  const error = new Error(formatUnknownMessage(reason, 'The operation was aborted'))
  error.name = 'AbortError'
  return error
}

/** Normalize an unknown thrown/rejected value to an Error instance. */
function toError(value: unknown, fallback: string): Error {
  if (value instanceof Error) return value
  return new Error(formatUnknownMessage(value, fallback))
}

/** Produce an isolated clone of a cached or resolved value so callers cannot mutate shared state. */
function cloneCacheValue<T>(value: T): T {
  return structuredClone(value)
}

/** Measure serialized character footprint for budget enforcement; non-JSON values return Infinity. */
function estimateValueChars(value: unknown): number {
  if (value === undefined) return 0
  try {
    // Wrapping in a 1-tuple guarantees `JSON.stringify` always returns a string.
    return Math.max(0, JSON.stringify([value]).length - 2)
  } catch {
    return Number.POSITIVE_INFINITY
  }
}

/**
 * Validate and resolve `readCacheTtlMs`, defaulting to {@link DEFAULT_READ_CACHE_TTL_MS}.
 * `0` explicitly disables read-only call caching and coalescing.
 * @param ttlMs - Configured non-negative safe integer TTL in ms, or `undefined` for the default.
 * @param label - Diagnostic prefix for validation errors.
 * @returns A non-negative safe integer TTL in milliseconds.
 */
export function resolveReadCacheTtlMs(
  ttlMs: number | undefined,
  label = 'readCacheTtlMs',
): number {
  const value = ttlMs ?? DEFAULT_READ_CACHE_TTL_MS
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer`)
  }
  return value
}

/**
 * Build a deterministic canonical cache key for one `(rawName, args)` MCP tool call,
 * reusing `stableDigestValue` so nested key ordering does not affect the key.
 * @param rawName - Upstream MCP tool name.
 * @param args - Parsed tool arguments object.
 * @returns Canonical key uniquely identifying `(rawName, args)`.
 */
export function canonicalReadCacheKey(rawName: string, args: Record<string, unknown>): string {
  return `${JSON.stringify(rawName)}\0${stableDigestValue(args)}`
}

/**
 * Short-TTL bounded LRU memoization cache with in-flight request coalescing,
 * per-caller `AbortSignal` isolation, and monotonic server-level `epoch` invalidation.
 */
export class McpReadCache<T = unknown> {
  /** Effective TTL in milliseconds (`0` disables caching and coalescing). */
  readonly ttlMs: number
  private readonly maxEntries: number
  private readonly maxTotalChars: number
  private readonly now: () => number
  private readonly entries = new Map<string, CachedReadEntry<T>>()
  private readonly inFlight = new Map<string, InFlightRead<T>>()
  private currentTotalChars = 0
  /** Monotonic invalidation counter preventing stale pre-mutation flights from populating the cache. */
  private epoch = 0

  /**
   * Create a bounded read-only call cache.
   * @param options - Optional TTL, entry cap, character budget, and clock overrides.
   */
  constructor(options?: McpReadCacheOptions) {
    const ttlMs = resolveReadCacheTtlMs(options?.ttlMs, 'McpReadCache: ttlMs')
    const maxEntries = options?.maxEntries ?? DEFAULT_READ_CACHE_MAX_ENTRIES
    const maxTotalChars = options?.maxTotalChars ?? DEFAULT_READ_CACHE_MAX_TOTAL_CHARS
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
      throw new Error('McpReadCache: maxEntries must be a positive integer')
    }
    if (!Number.isSafeInteger(maxTotalChars) || maxTotalChars < 1) {
      throw new Error('McpReadCache: maxTotalChars must be a positive integer')
    }
    this.ttlMs = ttlMs
    this.maxEntries = maxEntries
    this.maxTotalChars = maxTotalChars
    this.now = options?.now ?? Date.now
  }

  /** Monotonic invalidation epoch incremented on every {@link clear} / {@link dispose}. */
  get currentEpoch(): number {
    return this.epoch
  }

  /** Number of unexpired memoized entries currently held in the cache. */
  get size(): number {
    this.pruneExpired()
    return this.entries.size
  }

  /** Combined serialized character count of all unexpired memoized entries. */
  get totalChars(): number {
    this.pruneExpired()
    return this.currentTotalChars
  }

  /** Number of currently active coalesced upstream calls. */
  get inFlightSize(): number {
    return this.inFlight.size
  }

  /**
   * Look up a cached result by canonical key, returning an isolated clone on hit.
   * Refreshes LRU recency; returns `undefined` when disabled, missing, or expired.
   * @param key - Canonical cache key from {@link canonicalReadCacheKey}.
   * @returns A cloned cached result, or `undefined` on miss.
   */
  get(key: string): T | undefined {
    if (this.ttlMs === 0) return undefined
    const entry = this.entries.get(key)
    if (entry === undefined) return undefined
    if (this.now() - entry.createdAt >= this.ttlMs) {
      this.deleteEntry(key)
      return undefined
    }
    this.entries.delete(key)
    this.entries.set(key, entry)
    return cloneCacheValue(entry.value)
  }

  /**
   * Store a cloned value under `key` if caching is enabled and the entry fits within `maxTotalChars`.
   * @param key - Canonical cache key.
   * @param value - Value to clone and store.
   * @returns `true` if stored, or `false` if disabled, uncloneable, or larger than `maxTotalChars`.
   */
  set(key: string, value: T): boolean {
    if (this.ttlMs === 0) return false
    return this.storeEntry(key, value)
  }

  /**
   * Resolve a cached value, join an active coalesced in-flight call for the
   * same key, or start a new upstream call via `loader`.
   *
   * Per-caller `AbortSignal` isolation guarantees that aborting one caller
   * rejects only that caller promptly while other waiters continue undisturbed;
   * aborting the final remaining waiter cancels the upstream `flightSignal`.
   *
   * @param key - Canonical cache key identifying `(rawName, args)`.
   * @param signal - Caller-owned cancellation signal, if any.
   * @param loader - Upstream invocation receiving a flight-scoped `AbortSignal`.
   * @param options - Optional cacheability predicate.
   * @returns An isolated clone of the resolved result.
   */
  getOrLoad(
    key: string,
    signal: AbortSignal | undefined,
    loader: (flightSignal: AbortSignal) => Promise<T>,
    options?: McpReadCacheLoadOptions<T>,
  ): Promise<T> {
    if (signal?.aborted === true) {
      return Promise.reject(toAbortError(signal.reason))
    }

    if (this.ttlMs === 0) {
      const directSignal = signal ?? new AbortController().signal
      try {
        return loader(directSignal)
      } catch (error: unknown) {
        return Promise.reject(toError(error, 'Read cache loader threw a non-Error value'))
      }
    }

    const cached = this.get(key)
    if (cached !== undefined) {
      return Promise.resolve(cached)
    }

    const existing = this.inFlight.get(key)
    if (existing !== undefined && !existing.aborted && existing.epoch === this.epoch) {
      return this.attachWaiter(key, existing, signal)
    }

    const controller = new AbortController()
    const flightEpoch = this.epoch
    const shouldCache = options?.shouldCache ?? defaultShouldCache

    let rawPromise: Promise<T>
    try {
      rawPromise = loader(controller.signal)
    } catch (error: unknown) {
      return Promise.reject(toError(error, 'Read cache loader threw a non-Error value'))
    }

    const flight: InFlightRead<T> = {
      epoch: flightEpoch,
      controller,
      promise: rawPromise,
      activeWaiters: 0,
      aborted: false,
    }
    if (this.epoch === flightEpoch) {
      this.inFlight.set(key, flight)
    }

    // Detach on settlement, memoize only non-aborted, same-epoch, cacheable results,
    // and ensure a late rejection after all waiters aborted never becomes unhandled.
    void flight.promise.then(
      (value) => {
        if (this.inFlight.get(key) === flight) this.inFlight.delete(key)
        if (!flight.aborted && flight.epoch === this.epoch && shouldCache(value)) {
          this.storeEntry(key, value)
        }
      },
      () => {
        if (this.inFlight.get(key) === flight) this.inFlight.delete(key)
      },
    )

    return this.attachWaiter(key, flight, signal)
  }

  /**
   * Immediately clear all cached entries and increment the epoch so any
   * in-flight reads started before this call neither coalesce with future
   * reads nor write stale results back into the cache.
   */
  clear(): void {
    this.epoch += 1
    this.entries.clear()
    this.inFlight.clear()
    this.currentTotalChars = 0
  }

  /** Dispose cache state on server teardown. */
  dispose(): void {
    this.clear()
  }

  /** Attach one caller to a shared in-flight request with isolated AbortSignal semantics. */
  private attachWaiter(key: string, flight: InFlightRead<T>, signal: AbortSignal | undefined): Promise<T> {
    if (signal?.aborted === true) {
      return Promise.reject(toAbortError(signal.reason))
    }
    flight.activeWaiters += 1

    return new Promise<T>((resolve, reject) => {
      let settled = false

      const onAbort = (): void => {
        if (settled) return
        settled = true
        flight.activeWaiters -= 1
        const abortErr = toAbortError(signal?.reason)
        if (flight.activeWaiters <= 0 && !flight.aborted) {
          flight.aborted = true
          if (this.inFlight.get(key) === flight) this.inFlight.delete(key)
          flight.controller.abort(abortErr)
        }
        reject(abortErr)
      }

      signal?.addEventListener('abort', onAbort, { once: true })

      flight.promise.then(
        (value) => {
          if (settled) return
          settled = true
          signal?.removeEventListener('abort', onAbort)
          try {
            resolve(cloneCacheValue(value))
          } catch (error: unknown) {
            this.deleteEntry(key)
            if (flight.activeWaiters > 1) {
              console.warn(
                'mcp-client: read cache value could not be cloned for coalesced waiters; rejecting to prevent shared mutable reference',
                error,
              )
              reject(toError(error, 'McpReadCache: value could not be cloned safely across coalesced waiters'))
              return
            }
            console.warn(
              'mcp-client: read cache value could not be cloned; bypassing cache for sole waiter',
              error,
            )
            resolve(value)
          }
        },
        (error: unknown) => {
          if (settled) return
          settled = true
          signal?.removeEventListener('abort', onAbort)
          reject(toError(error, 'Read cache loader rejected with a non-Error value'))
        },
      )
    })
  }

  /** Evict expired entries and LRU entries as needed, then store a cloned value. */
  private storeEntry(key: string, value: T): boolean {
    this.pruneExpired()
    let cloned: T
    try {
      cloned = cloneCacheValue(value)
    } catch (error: unknown) {
      console.warn('mcp-client: skipping read cache entry because value is not structuredClone-compatible', error)
      return false
    }
    const sizeChars = estimateValueChars(cloned)
    if (sizeChars > this.maxTotalChars) return false

    this.deleteEntry(key)
    while (
      this.entries.size >= this.maxEntries
      || (this.entries.size > 0 && this.currentTotalChars + sizeChars > this.maxTotalChars)
    ) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      this.deleteEntry(oldestKey)
    }

    this.entries.set(key, {
      value: cloned,
      sizeChars,
      createdAt: this.now(),
    })
    this.currentTotalChars += sizeChars
    return true
  }

  /** Remove every entry whose age has reached `ttlMs`. */
  private pruneExpired(): void {
    const current = this.now()
    for (const [key, entry] of this.entries) {
      if (current - entry.createdAt >= this.ttlMs) {
        this.deleteEntry(key)
      }
    }
  }

  /** Remove one entry and update the tracked character footprint. */
  private deleteEntry(key: string): void {
    const existing = this.entries.get(key)
    if (existing === undefined) return
    this.entries.delete(key)
    this.currentTotalChars = Math.max(0, this.currentTotalChars - existing.sizeChars)
  }
}

/**
 * Route one MCP tool call through a server-scoped {@link McpReadCache}.
 * Non-read-only calls immediately invalidate the server cache epoch before running;
 * read-only calls coalesce and memoize cacheable MCP results.
 * @param cache - Optional server-scoped read cache; when `undefined`, calls invoke `loader` directly.
 * @param readOnly - Whether the tool is annotated read-only (non-read-only calls clear the cache).
 * @param rawName - Upstream MCP tool name used in the canonical cache key.
 * @param args - Parsed tool call arguments object.
 * @param signal - Caller-owned cancellation signal.
 * @param loader - Upstream invocation receiving a flight-scoped `AbortSignal`.
 * @returns Promise resolving to the upstream or memoized tool call result.
 */
export function callThroughReadCache<T>(
  cache: McpReadCache<T> | undefined,
  readOnly: boolean,
  rawName: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
  loader: (flightSignal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (cache === undefined) return loader(signal)
  if (!readOnly) {
    cache.clear()
    return loader(signal)
  }
  return cache.getOrLoad(
    canonicalReadCacheKey(rawName, args),
    signal,
    loader,
    { shouldCache: isCacheableMcpResult },
  )
}
