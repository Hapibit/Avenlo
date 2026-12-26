/** Unit tests for the shared cross-turn/cross-adapter image base64 LRU cache. */

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AttachmentId, ImageVariantId } from '@deepseek-ai/dsh-attachment/types'
import type { ImageAttachmentRef, RequestImageAttachment } from '@deepseek-ai/dsh-attachment'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  MAX_CACHED_BASE64_IMAGE_BYTES,
  MAX_IMAGE_BASE64_LRU_BYTES,
  MAX_IMAGE_BASE64_LRU_ENTRIES,
  buildImageBase64CacheKey,
  clearImageBase64Cache,
  createImageBase64Cache,
  encodeImageBase64Cached,
  requestImageBase64CacheKey,
} from '../src/image-base64-cache.ts'

afterEach(() => {
  clearImageBase64Cache()
  vi.restoreAllMocks()
})

describe('image-base64-cache', () => {
  it('enforces default bounds of 256 entries, 64 MiB byte ceiling, and 20 MiB raw guard', () => {
    expect(MAX_IMAGE_BASE64_LRU_ENTRIES).toBe(256)
    expect(MAX_IMAGE_BASE64_LRU_BYTES).toBe(64 * 1024 * 1024)
    expect(MAX_CACHED_BASE64_IMAGE_BYTES).toBe(20 * 1024 * 1024)
  })

  it('uses injective length-prefixed NUL-delimited keys that prevent ":", "/", and NUL boundary collisions', () => {
    const keyColonA = buildImageBase64CacheKey('a:b', 'c', 10, '1x1')
    const keyColonB = buildImageBase64CacheKey('a', 'b:c', 10, '1x1')
    expect(keyColonA).not.toBe(keyColonB)
    expect(keyColonA).toBe('3:a:b\u00001:c\u000010\u00003:1x1')
    expect(keyColonB).toBe('1:a\u00003:b:c\u000010\u00003:1x1')

    const keySlashA = buildImageBase64CacheKey('a/b', 'c', 10, '1x1')
    const keySlashB = buildImageBase64CacheKey('a', 'b/c', 10, '1x1')
    expect(keySlashA).not.toBe(keySlashB)

    const cache = createImageBase64Cache()
    const payloadA = Uint8Array.of(1, 2, 3)
    const payloadB = Uint8Array.of(4, 5, 6)
    const encodedA = cache.encode(payloadA, keyColonA)
    const encodedB = cache.encode(payloadB, keyColonB)
    expect(encodedA).not.toBe(encodedB)
    expect(cache.encode(Uint8Array.of(9, 9, 9), keyColonA)).toBe(encodedA)
    expect(cache.encode(Uint8Array.of(9, 9, 9), keyColonB)).toBe(encodedB)
    expect(cache.size).toBe(2)

    const refA: ImageAttachmentRef = {
      attachmentId: brandString<AttachmentId>('sha256:aaa'),
      mediaType: 'image/png',
      bytes: 3,
      width: 100,
      height: 200,
    }
    const versionA: RequestImageAttachment = {
      attachment: refA,
      variantId: brandString<ImageVariantId>('sha256:v1'),
      mediaType: 'image/png',
      bytes: 3,
      data: payloadA,
      width: 100,
      height: 200,
      depth: 'uchar',
      space: 'srgb',
      hasAlpha: true,
    }
    const baseKey = requestImageBase64CacheKey(refA, versionA)
    expect(baseKey).not.toBe(requestImageBase64CacheKey(refA, { ...versionA, width: 200, height: 100 }))
    expect(baseKey).not.toBe(requestImageBase64CacheKey(refA, { ...versionA, mediaType: 'image/jpeg' }))
    expect(baseKey).not.toBe(requestImageBase64CacheKey(refA, { ...versionA, variantId: brandString<ImageVariantId>('sha256:v2') }))
    expect(baseKey).not.toBe(requestImageBase64CacheKey(refA, { ...versionA, data: Uint8Array.of(1, 2, 3, 4) }))
  })

  it('prevents cache poisoning when fields contain embedded NUL or colon characters', () => {
    const key1 = buildImageBase64CacheKey('a\u0000image/png', 'image/jpeg', 3, 'v1')
    const key2 = buildImageBase64CacheKey('a', 'image/png\u0000image/jpeg', 3, 'v1')
    expect(key1).not.toBe(key2)
    expect(key1).toBe('11:a\u0000image/png\u000010:image/jpeg\u00003\u00002:v1')
    expect(key2).toBe('1:a\u000020:image/png\u0000image/jpeg\u00003\u00002:v1')

    // Length prefixes + NUL delimiters also stay disjoint when spoofed length prefixes appear inside values.
    const spoofedA = buildImageBase64CacheKey('a\u00001:b', 'c', 3, '1:v\u00002:x')
    const spoofedB = buildImageBase64CacheKey('a', '1:b\u0000c', 3, '1:v\u00002:x')
    expect(spoofedA).not.toBe(spoofedB)

    const cache = createImageBase64Cache()
    const payload1 = Uint8Array.of(1, 2, 3)
    const payload2 = Uint8Array.of(9, 9, 9)
    const expected1 = Buffer.from(payload1).toString('base64')
    const expected2 = Buffer.from(payload2).toString('base64')

    expect(cache.encode(payload1, key1)).toBe(expected1)
    expect(cache.encode(payload2, key2)).toBe(expected2)
    expect(expected1).not.toBe(expected2)
    expect(cache.size).toBe(2)
  })

  it('evicts least-recently-used entries accurately on maxEntries and maxBytes caps', () => {
    const cache = createImageBase64Cache(2, 8)
    const a = Uint8Array.of(1, 2, 3) // 4 base64 chars
    const b = Uint8Array.of(4, 5, 6) // 4 base64 chars
    const c = Uint8Array.of(7, 8, 9) // 4 base64 chars
    const d = Uint8Array.of(10, 11, 12, 13, 14, 15) // 8 base64 chars
    const oversizedForBudget = Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8, 9) // 12 base64 chars

    const spy = vi.spyOn(Buffer, 'from')
    // WeakMap hit reuses encoded string when later inserted under a key.
    const encA = cache.encode(a)
    expect(cache.encode(a, 'k1')).toBe(encA)
    expect(spy).toHaveBeenCalledTimes(1)

    const encB = cache.encode(b, 'k2')
    expect(cache.size).toBe(2)
    expect(cache.totalBytes).toBe(8)

    // Hit k1 with a fresh buffer copy to promote k1 to MRU; inserting k3 must evict k2.
    spy.mockClear()
    expect(cache.encode(new Uint8Array(a), 'k1')).toBe(encA)
    expect(spy).toHaveBeenCalledTimes(0)

    const encC = cache.encode(c, 'k3')
    expect(cache.size).toBe(2)
    expect(cache.totalBytes).toBe(8)

    // k1 and k3 remain cached; k2 was evicted and requires re-encoding on a fresh copy.
    spy.mockClear()
    expect(cache.encode(new Uint8Array(a), 'k1')).toBe(encA)
    expect(cache.encode(new Uint8Array(c), 'k3')).toBe(encC)
    expect(spy).toHaveBeenCalledTimes(0)
    expect(cache.encode(new Uint8Array(b), 'k2')).toBe(encB)
    expect(spy).toHaveBeenCalledTimes(1)

    // Inserting an 8-byte base64 entry must evict all older entries to stay <= 8 bytes.
    cache.encode(d, 'k4')
    expect(cache.size).toBe(1)
    expect(cache.totalBytes).toBe(8)

    // Entry exceeding maxBytes skips LRU insertion without evicting k4.
    expect(cache.encode(oversizedForBudget, 'k-too-large').length).toBe(12)
    expect(cache.size).toBe(1)
    expect(cache.totalBytes).toBe(8)

    cache.clear()
    expect(cache.size).toBe(0)
    expect(cache.totalBytes).toBe(0)

    // Zero entry cap disables LRU retention cleanly.
    const disabled = createImageBase64Cache(0, 64)
    expect(disabled.encode(a, 'k0')).toBe(encA)
    expect(disabled.size).toBe(0)
    expect(disabled.totalBytes).toBe(0)
  })

  it('enforces the 64 MiB byte ceiling on the default cache configuration', () => {
    const cache = createImageBase64Cache()
    // 15 MiB raw -> 20 MiB base64 (<= 20 MiB raw guard; 3 entries = 60 MiB <= 64 MiB; 4th forces eviction).
    const chunkRawBytes = 15 * 1024 * 1024
    const chunkBase64Bytes = Math.ceil(chunkRawBytes / 3) * 4
    expect(chunkBase64Bytes).toBe(20 * 1024 * 1024)

    for (let index = 0; index < 4; index += 1) {
      const payload = new Uint8Array(chunkRawBytes)
      payload[0] = index
      cache.encode(payload, `big\u0000image/png\u0000${String(chunkRawBytes)}\u0000v${String(index)}`)
    }
    expect(cache.size).toBe(3)
    expect(cache.totalBytes).toBe(60 * 1024 * 1024)
    expect(cache.totalBytes).toBeLessThanOrEqual(MAX_IMAGE_BASE64_LRU_BYTES)
  })

  it('uses GC-safe WeakMap fallback for unkeyed buffers, handles subarrays, and bypasses >20 MiB payloads', () => {
    const parent = Uint8Array.of(0xff, 1, 2, 3, 4, 5, 0xee)
    const viewA = parent.subarray(1, 4)
    const viewB = parent.subarray(3, 6)
    const expectedA = Buffer.from([1, 2, 3]).toString('base64')
    const expectedB = Buffer.from([3, 4, 5]).toString('base64')

    const spy = vi.spyOn(Buffer, 'from')
    // Unkeyed lookup caches by exact Uint8Array identity.
    expect(encodeImageBase64Cached(viewA)).toBe(expectedA)
    expect(encodeImageBase64Cached(viewA)).toBe(expectedA)
    expect(encodeImageBase64Cached(viewA, '')).toBe(expectedA)
    expect(spy).toHaveBeenCalledTimes(1)

    // Distinct subarray view encodes independently using byteOffset/byteLength.
    expect(encodeImageBase64Cached(viewB)).toBe(expectedB)
    expect(encodeImageBase64Cached(viewB)).toBe(expectedB)
    expect(spy).toHaveBeenCalledTimes(2)

    // Distinct Uint8Array instance with identical bytes misses unkeyed WeakMap.
    const copyA = Uint8Array.of(1, 2, 3)
    expect(encodeImageBase64Cached(copyA)).toBe(expectedA)
    expect(spy).toHaveBeenCalledTimes(3)

    // Raw payloads exceeding 20 MiB bypass both WeakMap and LRU retention.
    const oversized = new Uint8Array(MAX_CACHED_BASE64_IMAGE_BYTES + 1)
    oversized[0] = 0x41
    oversized[oversized.length - 1] = 0x5a
    const firstHuge = encodeImageBase64Cached(oversized, 'oversized\u0000image/png\u00001\u0000v1')
    const secondHuge = encodeImageBase64Cached(oversized, 'oversized\u0000image/png\u00001\u0000v1')
    expect(firstHuge).toBe(secondHuge)
    expect(firstHuge.startsWith('QQAA')).toBe(true)
    expect(spy).toHaveBeenCalledTimes(5)
  })
})
