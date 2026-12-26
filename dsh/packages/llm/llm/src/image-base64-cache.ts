/**
 * Shared cross-turn, cross-adapter bounded LRU + GC-safe `WeakMap` cache for
 * zero-copy inline image base64 encoding.
 *
 * @module @deepseek-ai/dsh-llm/image-base64-cache
 */

import type { ImageAttachmentRef, RequestImageAttachment } from '@deepseek-ai/dsh-attachment'

/** Maximum raw image byte length eligible for base64 memoization (20 MiB). */
export const MAX_CACHED_BASE64_IMAGE_BYTES = 20 * 1024 * 1024

/** Maximum entry count retained in the keyed base64 image LRU cache. */
export const MAX_IMAGE_BASE64_LRU_ENTRIES = 256

/** Maximum total encoded base64 byte ceiling retained in the keyed LRU cache (64 MiB). */
export const MAX_IMAGE_BASE64_LRU_BYTES = 64 * 1024 * 1024

/** Bounded keyed LRU + GC-safe WeakMap cache for zero-copy base64 image encoding. */
export interface ImageBase64Cache {
  /** Encode immutable image bytes, reusing keyed LRU or GC-safe WeakMap memoization. */
  encode(data: Uint8Array, cacheKey?: string): string
  /** Current number of keyed entries retained in the LRU cache. */
  readonly size: number
  /** Total encoded base64 byte count retained in the LRU cache. */
  readonly totalBytes: number
  /** Clear all keyed LRU entries and reset retained byte accounting. */
  clear(): void
}

function encodeZeroCopyBase64(data: Uint8Array): string {
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64')
}

/**
 * Build a mathematically injective, length-prefixed `\0`-delimited LRU key from
 * image identity fields:
 * `${attachmentId.length}:${attachmentId}\0${mediaType.length}:${mediaType}\0${byteLength}\0${targetBounds.length}:${targetBounds}`.
 * Prefixing each variable-length string with its exact decimal UTF-16 length and `:`
 * guarantees unique left-to-right recovery of all 4 fields even when any string
 * contains `\0`, `:`, or `/`, with zero JSON-escaping overhead.
 * @param attachmentId - durable attachment identifier.
 * @param mediaType - encoded image MIME type.
 * @param byteLength - encoded raw byte length of the image buffer.
 * @param targetBounds - variant/dimension target discriminator.
 * @returns deterministic, injective length-prefixed `\0`-delimited cache key.
 */
export function buildImageBase64CacheKey(
  attachmentId: string,
  mediaType: string,
  byteLength: number,
  targetBounds: string,
): string {
  return `${String(attachmentId.length)}:${attachmentId}\u0000${String(mediaType.length)}:${mediaType}\u0000${String(byteLength)}\u0000${String(targetBounds.length)}:${targetBounds}`
}

/**
 * Derive a deterministic, collision-proof `\0`-delimited LRU key for one
 * prepared request-image attachment shared across provider adapters.
 * @param attachment - durable image reference.
 * @param version - encoded request version carrying variant identity, MIME type, dimensions, and bytes.
 * @returns deterministic `\0`-delimited cache key.
 */
export function requestImageBase64CacheKey(
  attachment: Pick<ImageAttachmentRef, 'attachmentId'>,
  version: Pick<RequestImageAttachment, 'variantId' | 'mediaType' | 'width' | 'height' | 'data'>,
): string {
  return buildImageBase64CacheKey(
    attachment.attachmentId,
    version.mediaType,
    version.data.byteLength,
    `${version.variantId}\u0000${String(version.width)}x${String(version.height)}`,
  )
}

/**
 * Create a bounded LRU + GC-safe `WeakMap` base64 image cache.
 *
 * Keyed lookups survive fresh `Uint8Array` allocations read from disk across
 * turns or shared across adapters while bounding both entry count and encoded
 * byte memory via true LRU eviction. Unkeyed lookups fall back to a GC-safe
 * `WeakMap` keyed by `Uint8Array` identity.
 * @param maxEntries - maximum keyed entries retained in the LRU map (default 256).
 * @param maxBytes - maximum total encoded base64 byte ceiling retained in the LRU map (default 64 MiB).
 * @returns isolated base64 image cache instance.
 */
export function createImageBase64Cache(
  maxEntries: number = MAX_IMAGE_BASE64_LRU_ENTRIES,
  maxBytes: number = MAX_IMAGE_BASE64_LRU_BYTES,
): ImageBase64Cache {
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

let sharedImageBase64Cache: ImageBase64Cache | undefined

function getSharedImageBase64Cache(): ImageBase64Cache {
  sharedImageBase64Cache ??= createImageBase64Cache()
  return sharedImageBase64Cache
}

/**
 * Encode immutable inline image bytes to RFC 4648 base64 via a zero-copy `Buffer` view,
 * backed by the process-wide shared LRU cache (max 256 entries / 64 MiB encoded ceiling)
 * when `cacheKey` is provided, or a GC-safe `WeakMap` keyed by buffer identity otherwise.
 * @param data - immutable encoded image bytes (supports subarray views with non-zero `byteOffset`).
 * @param cacheKey - optional collision-proof `\0`-delimited identity key for cross-turn/cross-adapter hits.
 * @returns base64-encoded image string.
 */
export function encodeImageBase64Cached(data: Uint8Array, cacheKey?: string): string {
  return getSharedImageBase64Cache().encode(data, cacheKey)
}

/** Clear all keyed entries from the process-wide shared image base64 LRU cache. */
export function clearImageBase64Cache(): void {
  sharedImageBase64Cache?.clear()
}
