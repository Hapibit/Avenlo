/**
 * Deterministic wire-value canonicalization and bounded-LRU / GC-safe zero-copy base64 image caching
 * for pi-ai request contexts.
 *
 * @module dsh-llm-pi-ai/canonical
 */

/** Maximum raw image byte length eligible for base64 memoization (20 MiB). */
export const MAX_CACHED_BASE64_IMAGE_BYTES = 20 * 1024 * 1024

/** Maximum entry count retained in the keyed base64 image LRU cache. */
export const MAX_BASE64_LRU_ENTRIES = 64

/** Maximum total encoded base64 byte budget retained in the keyed LRU cache (48 MiB). */
export const MAX_BASE64_LRU_BYTES = 48 * 1024 * 1024

/** Bounded keyed LRU + GC-safe WeakMap cache for zero-copy base64 image encoding. */
export interface Base64ImageCache {
  /** Encode immutable image bytes, reusing keyed LRU or GC-safe WeakMap memoization. */
  encode(data: Uint8Array, cacheKey?: string): string
  /** Current number of keyed entries retained in the LRU cache. */
  readonly size: number
  /** Total encoded base64 byte count retained in the LRU cache. */
  readonly totalBytes: number
  /** Clear all keyed LRU entries and reset retained byte accounting. */
  clear(): void
}

/**
 * Determine whether a runtime value is a plain JavaScript object (either `Object.prototype` or `null` prototype).
 * @param value - Value to classify.
 * @returns `true` when `value` is a non-null, non-array plain object.
 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function assignOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__') {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    })
    return
  }
  target[key] = value
}

function canonicalizeValue(value: unknown, ancestors: WeakSet<object>): unknown {
  if (Array.isArray(value)) {
    if (ancestors.has(value)) return value
    ancestors.add(value)
    try {
      return value.map(item => canonicalizeValue(item, ancestors))
    } finally {
      ancestors.delete(value)
    }
  }
  if (isPlainObject(value)) {
    return canonicalizePlainObject(value, ancestors)
  }
  return value
}

/**
 * Recursively canonicalize a plain object by sorting its enumerable own keys lexicographically,
 * preserving arrays, primitives, non-plain objects, own `__proto__` keys, and cyclic references
 * without mutating the input.
 * @param value - Plain object whose keys should be sorted deterministically.
 * @param ancestors - Active ancestor set used to break cyclic references safely.
 * @returns A new plain object with canonically ordered keys, or `value` itself when a cycle is detected.
 */
export function canonicalizePlainObject(
  value: Record<string, unknown>,
  ancestors: WeakSet<object> = new WeakSet(),
): Record<string, unknown> {
  if (ancestors.has(value)) return value
  ancestors.add(value)
  try {
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(value).sort()) {
      assignOwnProperty(sorted, key, canonicalizeValue(value[key], ancestors))
    }
    return sorted
  } finally {
    ancestors.delete(value)
  }
}

/**
 * Recursively canonicalize a pi-ai context value for deterministic JSON serialization by sorting
 * plain object keys lexicographically while preserving arrays, primitives, non-plain objects,
 * own `__proto__` keys, and cyclic references without mutating the input.
 * @param value - Arbitrary value to canonicalize.
 * @returns A canonicalized copy for plain objects and arrays, or the original value otherwise.
 */
export function canonicalizePiValue(value: unknown): unknown {
  return canonicalizeValue(value, new WeakSet())
}

function encodeZeroCopyBase64(data: Uint8Array): string {
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64')
}

/**
 * Create a bounded LRU + GC-safe `WeakMap` base64 image cache. Keyed lookups survive fresh
 * `Uint8Array` allocations read from disk across turns while bounding retained entry count and
 * encoded byte memory; unkeyed lookups remain GC-safe per `Uint8Array` instance.
 * @param maxEntries - Maximum keyed entries retained in the LRU map.
 * @param maxBytes - Maximum total encoded base64 byte count retained in the LRU map.
 * @returns Isolated base64 image cache instance.
 */
export function createBase64ImageCache(
  maxEntries: number = MAX_BASE64_LRU_ENTRIES,
  maxBytes: number = MAX_BASE64_LRU_BYTES,
): Base64ImageCache {
  const weakCache = new WeakMap<Uint8Array, string>()
  const lru = new Map<string, string>()
  let totalBytes = 0

  return {
    get size(): number {
      return lru.size
    },
    get totalBytes(): number {
      return totalBytes
    },
    clear(): void {
      lru.clear()
      totalBytes = 0
    },
    encode(data: Uint8Array, cacheKey?: string): string {
      if (data.byteLength > MAX_CACHED_BASE64_IMAGE_BYTES) {
        return encodeZeroCopyBase64(data)
      }
      if (cacheKey !== undefined && cacheKey.length > 0) {
        const hit = lru.get(cacheKey)
        if (hit !== undefined) {
          lru.delete(cacheKey)
          lru.set(cacheKey, hit)
          return hit
        }
        const encoded = weakCache.get(data) ?? encodeZeroCopyBase64(data)
        weakCache.set(data, encoded)
        if (maxEntries > 0 && encoded.length <= maxBytes) {
          for (const [oldKey, oldValue] of lru) {
            if (lru.size < maxEntries && totalBytes + encoded.length <= maxBytes) break
            lru.delete(oldKey)
            totalBytes -= oldValue.length
          }
          lru.set(cacheKey, encoded)
          totalBytes += encoded.length
        }
        return encoded
      }
      const cached = weakCache.get(data)
      if (cached !== undefined) return cached
      const encoded = encodeZeroCopyBase64(data)
      weakCache.set(data, encoded)
      return encoded
    },
  }
}

const defaultImageBase64Cache = createBase64ImageCache()

/**
 * Encode immutable inline image bytes to RFC 4648 base64 via a zero-copy `Buffer` view.
 * When `cacheKey` names a stable immutable attachment variant, memoizes across turns in a
 * bounded LRU cache (max 64 entries / 48 MiB encoded bytes) so fresh `Uint8Array` reads from
 * disk still hit; otherwise falls back to a GC-safe `WeakMap` keyed by the `Uint8Array` instance.
 * Payloads larger than `MAX_CACHED_BASE64_IMAGE_BYTES` (20 MiB) bypass caching.
 * @param data - Immutable encoded image bytes (may be a subarray view with a non-zero `byteOffset`).
 * @param cacheKey - Optional deterministic attachment-variant identity key for cross-turn LRU hits.
 * @returns Base64-encoded image string.
 */
export function encodeImageBase64Cached(data: Uint8Array, cacheKey?: string): string {
  return defaultImageBase64Cache.encode(data, cacheKey)
}
