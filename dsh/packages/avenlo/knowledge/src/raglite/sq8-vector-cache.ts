/**
 * Worker-resident SQ8 (`Int8Array` + per-vector absMax scale) dense vector cache expanding 32 MiB cache capacity 4x.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/raglite/sq8-vector-cache
 */

import { resolve } from 'node:path'
import { throwIfCancelledView } from '../shared/abort.ts'
import type { TopKMinHeap } from '../shared/vector.ts'

/** Maximum cumulative byte budget retained by the SQ8 dense vector matrix cache (32 MiB). */
export const MAX_SQ8_VECTOR_CACHE_BYTES = 32 * 1024 * 1024
const MAX_SQ8_VECTOR_CACHE_ENTRIES = 8
const MAX_SQ8_TRACKED_COUNTER_PATHS = 64
const SQ8_CANCEL_CHECK_INTERVAL = 256

/** Per-document packed SQ8 matrix block with per-vector absMax scales and SQLite `chunk.rowid` anchors. */
export interface Sq8DocVectorBlock {
  readonly chunkIds: readonly string[]
  readonly chunkRowIds: Float64Array
  readonly vectors: Int8Array
  readonly scales: Float32Array
  readonly count: number
  readonly bytes: number
}

/** Cached SQ8 dense matrix bound to `(dbPath, modelKey, dimensions)`. */
export interface Sq8VectorMatrixCacheEntry {
  readonly dbPath: string
  readonly modelKey: string
  readonly dimensions: number
  readonly docs: Map<string, Sq8DocVectorBlock>
  count: number
  bytes: number
  dataVersion: number
  mutationSeq: number
}

/** Telemetry snapshot for SQ8 quantized vector cache occupancy and coarse-to-exact reranking. */
export interface Sq8VectorCacheTelemetry {
  readonly entries: number
  readonly docCount: number
  readonly vectorCount: number
  readonly totalBytes: number
  readonly fullLoads: number
  readonly cacheHits: number
  readonly incrementalUpdates: number
  readonly incrementalRemovals: number
  readonly fullInvalidations: number
  readonly coarseSelections: number
}

/** Newly committed segment payload encoded into SQ8 on incremental replace. */
export interface Sq8CommittedSegment {
  readonly chunkId: string
  readonly chunkRowId: number
  readonly vector: Float32Array
  readonly dimensions: number
  readonly validChunkIndex: boolean
}

interface Sq8CacheCounters {
  fullLoads: number
  cacheHits: number
  incrementalUpdates: number
  incrementalRemovals: number
  fullInvalidations: number
  coarseSelections: number
}

const sq8MatrixCache = new Map<string, Sq8VectorMatrixCacheEntry>()
const sq8CacheCounters = new Map<string, Sq8CacheCounters>()
let sq8CacheTotalBytes = 0

function sq8CacheKey(resolvedDbPath: string, modelKey: string, dimensions: number): string {
  return `${resolvedDbPath}\0${modelKey}\0${dimensions}`
}

function touchSq8Counters(resolvedPath: string): Sq8CacheCounters {
  let counters = sq8CacheCounters.get(resolvedPath)
  if (counters !== undefined) {
    sq8CacheCounters.delete(resolvedPath)
    sq8CacheCounters.set(resolvedPath, counters)
    return counters
  }
  while (sq8CacheCounters.size >= MAX_SQ8_TRACKED_COUNTER_PATHS) {
    const oldest = sq8CacheCounters.keys().next().value
    if (oldest === undefined) break
    sq8CacheCounters.delete(oldest)
  }
  counters = { fullLoads: 0, cacheHits: 0, incrementalUpdates: 0, incrementalRemovals: 0, fullInvalidations: 0, coarseSelections: 0 }
  sq8CacheCounters.set(resolvedPath, counters)
  return counters
}

function evictSq8Entry(key: string, entry: Sq8VectorMatrixCacheEntry): void {
  if (!sq8MatrixCache.delete(key)) return
  sq8CacheTotalBytes = Math.max(0, sq8CacheTotalBytes - entry.bytes)
}

function trimSq8CacheToBudget(protectedKey?: string): void {
  for (const [key, entry] of [...sq8MatrixCache.entries()]) {
    if (key === protectedKey) continue
    const withinEntries = sq8MatrixCache.size <= MAX_SQ8_VECTOR_CACHE_ENTRIES
    if (withinEntries && sq8CacheTotalBytes <= MAX_SQ8_VECTOR_CACHE_BYTES) break
    evictSq8Entry(key, entry)
  }
}

/** Estimate packed SQ8 storage bytes (`Int8` weights + `Float32` scale + `Float64` rowid anchor). */
export function estimateSq8MatrixBytes(vectorCount: number, dimensions: number): number {
  return vectorCount * (dimensions + Float32Array.BYTES_PER_ELEMENT + Float64Array.BYTES_PER_ELEMENT)
}

/** Symmetrically quantize one float32 vector into `[-127, 127]` `Int8Array` weights; returns `absMax / 127`. */
export function quantizeFloat32IntoSq8(
  src: Float32Array, srcOffset: number, dst: Int8Array, dstOffset: number, dimensions: number,
): number {
  let absMax = 0
  for (let d = 0; d < dimensions; d += 1) {
    const abs = Math.abs(src[srcOffset + d] ?? 0)
    if (abs > absMax) absMax = abs
  }
  if (absMax <= 0 || !Number.isFinite(absMax)) {
    dst.fill(0, dstOffset, dstOffset + dimensions)
    return 0
  }
  const scale = absMax / 127
  const invScale = 127 / absMax
  for (let d = 0; d < dimensions; d += 1) dst[dstOffset + d] = Math.round((src[srcOffset + d] ?? 0) * invScale)
  return scale
}

/** Compute 4-way unrolled scaled dot product between a packed SQ8 matrix row and normalized query vector. */
export function dotProductSq84Way(
  vectors: Int8Array, offset: number, query: Float32Array, dimensions: number, scale: number,
): number {
  if (scale <= 0 || dimensions <= 0 || offset < 0 || offset + dimensions > vectors.length || dimensions > query.length) {
    return 0
  }
  let s0 = 0
  let s1 = 0
  let s2 = 0
  let s3 = 0
  const unrolledEnd = dimensions & ~3
  let d = 0
  for (; d < unrolledEnd; d += 4) {
    const base = offset + d
    s0 += (vectors[base] ?? 0) * (query[d] ?? 0)
    s1 += (vectors[base + 1] ?? 0) * (query[d + 1] ?? 0)
    s2 += (vectors[base + 2] ?? 0) * (query[d + 2] ?? 0)
    s3 += (vectors[base + 3] ?? 0) * (query[d + 3] ?? 0)
  }
  let tail = 0
  for (; d < dimensions; d += 1) {
    tail += (vectors[offset + d] ?? 0) * (query[d] ?? 0)
  }
  return scale * (s0 + s1 + s2 + s3 + tail)
}

/** Return whether an SQ8 matrix cache entry is currently retained for `dbPath`. */
export function hasSq8VectorCacheForDb(dbPath: string): boolean {
  const resolvedPath = resolve(dbPath)
  for (const entry of sq8MatrixCache.values()) {
    if (entry.dbPath === resolvedPath) return true
  }
  return false
}

/** Look up a valid matching SQ8 cache entry without decoding from SQLite. */
export function getValidSq8VectorCacheEntry(
  dbPath: string,
  modelKey: string,
  dimensions: number,
  totalCount: number,
  currentDataVersion: number,
  currentMutationSeq: number,
): Sq8VectorMatrixCacheEntry | undefined {
  const resolvedPath = resolve(dbPath)
  const key = sq8CacheKey(resolvedPath, modelKey, dimensions)
  const cached = sq8MatrixCache.get(key)
  if (cached === undefined) return undefined
  sq8MatrixCache.delete(key)
  if (cached.dataVersion === currentDataVersion && cached.mutationSeq === currentMutationSeq && cached.count === totalCount) {
    sq8MatrixCache.set(key, cached)
    touchSq8Counters(resolvedPath).cacheHits += 1
    return cached
  }
  sq8CacheTotalBytes = Math.max(0, sq8CacheTotalBytes - cached.bytes)
  touchSq8Counters(resolvedPath).fullInvalidations += 1
  return undefined
}

/** Commit a freshly quantized SQ8 matrix cache entry into the bounded LRU. */
export function setSq8VectorCacheEntry(entry: Sq8VectorMatrixCacheEntry): void {
  const resolvedPath = resolve(entry.dbPath)
  if (entry.count <= 0 || entry.bytes <= 0 || entry.bytes > MAX_SQ8_VECTOR_CACHE_BYTES) return
  const key = sq8CacheKey(resolvedPath, entry.modelKey, entry.dimensions)
  const existing = sq8MatrixCache.get(key)
  if (existing !== undefined) evictSq8Entry(key, existing)
  while (sq8MatrixCache.size >= MAX_SQ8_VECTOR_CACHE_ENTRIES || sq8CacheTotalBytes + entry.bytes > MAX_SQ8_VECTOR_CACHE_BYTES) {
    const oldest = sq8MatrixCache.entries().next().value
    if (oldest === undefined) break
    evictSq8Entry(oldest[0], oldest[1])
  }
  sq8MatrixCache.set(key, entry)
  sq8CacheTotalBytes += entry.bytes
  touchSq8Counters(resolvedPath).fullLoads += 1
}

/** Score one SQ8 document block into `heap` while recording the SQLite `chunk.rowid` anchor per coarse `chunkId`. */
export function scoreSq8VectorBlock(
  block: Sq8DocVectorBlock, dimensions: number, queryArray: Float32Array,
  heap: TopKMinHeap, rowIdByChunkId: Map<string, number>, scannedStart: number, cancelView?: Int32Array,
): number {
  let scanned = scannedStart
  const { chunkIds, chunkRowIds, vectors, scales, count } = block
  if (dimensions <= 0 || queryArray.length < dimensions || vectors.length < count * dimensions) return scanned
  let threshold = heap.minThreshold
  for (let i = 0, offset = 0; i < count; i += 1, offset += dimensions) {
    if (cancelView !== undefined && scanned > 0 && (scanned & (SQ8_CANCEL_CHECK_INTERVAL - 1)) === 0) {
      throwIfCancelledView(cancelView)
    }
    scanned += 1
    const sim = dotProductSq84Way(vectors, offset, queryArray, dimensions, scales[i] ?? 0)
    if ((sim > threshold || (sim === threshold && threshold > 0)) && Number.isFinite(sim)) {
      const chunkId = chunkIds[i]
      if (chunkId !== undefined) {
        heap.push(chunkId, sim)
        threshold = heap.minThreshold
        const rowId = chunkRowIds[i]
        if (rowId !== undefined && Number.isFinite(rowId)) rowIdByChunkId.set(chunkId, rowId)
      }
    }
  }
  return scanned
}

/** Record how many coarse SQ8 candidates were routed to exact float32 `rowid` reranking. */
export function recordSq8CoarseSelection(dbPath: string, candidateCount: number): void {
  touchSq8Counters(resolve(dbPath)).coarseSelections += Math.max(0, candidateCount)
}

/** Evict SQ8 cache entries for `dbPath`, or all databases when omitted. */
export function invalidateSq8VectorCache(dbPath?: string): void {
  if (dbPath === undefined) {
    sq8MatrixCache.clear()
    sq8CacheTotalBytes = 0
    return
  }
  const resolvedPath = resolve(dbPath)
  for (const [key, entry] of [...sq8MatrixCache.entries()]) {
    if (entry.dbPath === resolvedPath) evictSq8Entry(key, entry)
  }
}

/** Incrementally drop `docId` from cached SQ8 matrices for `dbPath`. */
export function removeDocFromSq8Cache(
  dbPath: string, docId: string, currentDataVersion?: number, nextMutationSeq?: number,
): void {
  const resolvedPath = resolve(dbPath)
  let removedAny = false
  for (const [key, entry] of [...sq8MatrixCache.entries()]) {
    if (entry.dbPath !== resolvedPath) continue
    if (currentDataVersion !== undefined && entry.dataVersion !== currentDataVersion) {
      invalidateSq8VectorCache(resolvedPath)
      return
    }
    if (nextMutationSeq !== undefined) entry.mutationSeq = nextMutationSeq
    const block = entry.docs.get(docId)
    if (block === undefined) continue
    entry.docs.delete(docId)
    entry.count = Math.max(0, entry.count - block.count)
    entry.bytes = Math.max(0, entry.bytes - block.bytes)
    sq8CacheTotalBytes = Math.max(0, sq8CacheTotalBytes - block.bytes)
    if (entry.count <= 0 || entry.docs.size === 0) sq8MatrixCache.delete(key)
    removedAny = true
  }
  if (removedAny) touchSq8Counters(resolvedPath).incrementalRemovals += 1
}

/** Incrementally quantize and upsert one document's segments into matching SQ8 cache entries. */
export function upsertDocInSq8Cache(
  dbPath: string, docId: string, modelKey: string, segments: readonly Sq8CommittedSegment[],
  currentDataVersion?: number, nextMutationSeq?: number,
): void {
  const first = segments[0]
  if (first === undefined) return
  const resolvedPath = resolve(dbPath)
  const dbEntries = [...sq8MatrixCache.entries()].filter(([, entry]) => entry.dbPath === resolvedPath)
  if (dbEntries.length === 0) return

  const dims = first.dimensions
  const validSegments = segments.every(seg => seg.validChunkIndex && seg.dimensions === dims && seg.chunkRowId > 0)
  const matchingEntries = validSegments && dbEntries.every(([, entry]) =>
    entry.modelKey === modelKey && entry.dimensions === dims
    && (currentDataVersion === undefined || entry.dataVersion === currentDataVersion))
  const targetKey = sq8CacheKey(resolvedPath, modelKey, dims)
  const targetEntry = matchingEntries ? sq8MatrixCache.get(targetKey) : undefined
  if (targetEntry === undefined) {
    invalidateSq8VectorCache(resolvedPath)
    return
  }

  const chunkIds: string[] = []
  const chunkRowIds = new Float64Array(segments.length)
  const vectors = new Int8Array(segments.length * dims)
  const scales = new Float32Array(segments.length)
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]
    if (seg === undefined) continue
    chunkIds.push(seg.chunkId)
    chunkRowIds[i] = seg.chunkRowId
    scales[i] = quantizeFloat32IntoSq8(seg.vector, 0, vectors, i * dims, dims)
  }
  const newBlock: Sq8DocVectorBlock = {
    chunkIds, chunkRowIds, vectors, scales,
    count: chunkIds.length,
    bytes: vectors.byteLength + scales.byteLength + chunkRowIds.byteLength,
  }
  const previousBlock = targetEntry.docs.get(docId)
  const prevBytes = previousBlock?.bytes ?? 0
  const nextEntryBytes = targetEntry.bytes - prevBytes + newBlock.bytes
  if (nextEntryBytes > MAX_SQ8_VECTOR_CACHE_BYTES) {
    evictSq8Entry(targetKey, targetEntry)
    touchSq8Counters(resolvedPath).fullInvalidations += 1
    return
  }

  targetEntry.docs.set(docId, newBlock)
  targetEntry.count = targetEntry.count - (previousBlock?.count ?? 0) + newBlock.count
  targetEntry.bytes = nextEntryBytes
  if (currentDataVersion !== undefined) targetEntry.dataVersion = currentDataVersion
  if (nextMutationSeq !== undefined) targetEntry.mutationSeq = nextMutationSeq
  sq8CacheTotalBytes = Math.max(0, sq8CacheTotalBytes - prevBytes + newBlock.bytes)
  sq8MatrixCache.delete(targetKey)
  sq8MatrixCache.set(targetKey, targetEntry)
  trimSq8CacheToBudget(targetKey)
  touchSq8Counters(resolvedPath).incrementalUpdates += 1
}

/** Snapshot SQ8 dense vector matrix cache occupancy and coarse-selection telemetry. */
export function getRagliteSq8VectorCacheStats(dbPath?: string): Sq8VectorCacheTelemetry {
  const targetPath = dbPath === undefined ? undefined : resolve(dbPath)
  let entries = 0, docCount = 0, vectorCount = 0, totalBytes = 0
  for (const entry of sq8MatrixCache.values()) {
    if (targetPath !== undefined && entry.dbPath !== targetPath) continue
    entries += 1; docCount += entry.docs.size; vectorCount += entry.count; totalBytes += entry.bytes
  }
  let fullLoads = 0, cacheHits = 0, incrementalUpdates = 0, incrementalRemovals = 0, fullInvalidations = 0, coarseSelections = 0
  for (const [path, counters] of sq8CacheCounters) {
    if (targetPath !== undefined && path !== targetPath) continue
    fullLoads += counters.fullLoads; cacheHits += counters.cacheHits
    incrementalUpdates += counters.incrementalUpdates; incrementalRemovals += counters.incrementalRemovals
    fullInvalidations += counters.fullInvalidations; coarseSelections += counters.coarseSelections
  }
  return {
    entries, docCount, vectorCount, totalBytes,
    fullLoads, cacheHits, incrementalUpdates, incrementalRemovals, fullInvalidations, coarseSelections,
  }
}
