/**
 * Deterministic wire-value canonicalization and GC-safe zero-copy base64 image caching
 * for pi-ai request contexts.
 *
 * @module dsh-llm-pi-ai/canonical
 */

/** Maximum raw image byte length cached in the WeakMap base64 encoder (20 MiB). */
export const MAX_CACHED_BASE64_IMAGE_BYTES = 20 * 1024 * 1024

/** GC-safe per-Uint8Array base64 encoding cache for immutable inline request image bytes. */
const imageBase64Cache = new WeakMap<Uint8Array, string>()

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
 * Encode immutable inline image bytes to RFC 4648 base64 via a zero-copy `Buffer` view,
 * memoizing the encoded string in a GC-safe `WeakMap` keyed by the `Uint8Array` instance
 * whenever `data.byteLength <= MAX_CACHED_BASE64_IMAGE_BYTES`.
 * @param data - Immutable encoded image bytes (may be a subarray view with a non-zero `byteOffset`).
 * @returns Base64-encoded image string.
 */
export function encodeImageBase64Cached(data: Uint8Array): string {
  if (data.byteLength > MAX_CACHED_BASE64_IMAGE_BYTES) {
    return encodeZeroCopyBase64(data)
  }
  const cached = imageBase64Cache.get(data)
  if (cached !== undefined) return cached
  const encoded = encodeZeroCopyBase64(data)
  imageBase64Cache.set(data, encoded)
  return encoded
}
