/**
 * Worker-resident SQ8 (`Int8Array` + per-vector absMax scale) dense vector cache expanding 32 MiB cache capacity 4x.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/raglite/sq8-vector-cache
 */

import { throwIfCancelledView } from '../shared/abort.ts'
import type { TopKMinHeap } from '../shared/vector.ts'
import {
  canonicalDbPathKey,
  createBaseDocBlockCounters,
  DocBlockMatrixCache,
  type DocBlockCacheCounters,
  type DocBlockMatrixCacheEntry,
} from './doc-block-cache.ts'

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
export type Sq8VectorMatrixCacheEntry = DocBlockMatrixCacheEntry<Sq8DocVectorBlock>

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

interface Sq8CacheCounters extends DocBlockCacheCounters {
  coarseSelections: number
}

const sq8MatrixCache = new DocBlockMatrixCache<Sq8DocVectorBlock, Sq8CacheCounters>({
  maxEntries: MAX_SQ8_VECTOR_CACHE_ENTRIES,
  maxBytes: MAX_SQ8_VECTOR_CACHE_BYTES,
  maxTrackedCounterPaths: MAX_SQ8_TRACKED_COUNTER_PATHS,
  createCounters: () => ({ ...createBaseDocBlockCounters(), coarseSelections: 0 }),
  countFullLoadOnSet: true,
})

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
  return sq8MatrixCache.hasEntriesForDb(dbPath)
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
  return sq8MatrixCache.getValid(dbPath, modelKey, dimensions, totalCount, currentDataVersion, currentMutationSeq)
}

/** Commit a freshly quantized SQ8 matrix cache entry into the bounded LRU. */
export function setSq8VectorCacheEntry(entry: Sq8VectorMatrixCacheEntry): void {
  sq8MatrixCache.set(entry)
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
  sq8MatrixCache.touchCounters(canonicalDbPathKey(dbPath)).coarseSelections += Math.max(0, candidateCount)
}

/** Evict SQ8 cache entries for `dbPath`, or all databases when omitted. */
export function invalidateSq8VectorCache(dbPath?: string): void {
  sq8MatrixCache.invalidate(dbPath)
}

/** Incrementally drop `docId` from cached SQ8 matrices for `dbPath`. */
export function removeDocFromSq8Cache(
  dbPath: string, docId: string, currentDataVersion?: number, nextMutationSeq?: number,
): void {
  sq8MatrixCache.removeDoc(dbPath, docId, currentDataVersion, nextMutationSeq)
}

/** Incrementally quantize and upsert one document's segments into matching SQ8 cache entries. */
export function upsertDocInSq8Cache(
  dbPath: string, docId: string, modelKey: string, segments: readonly Sq8CommittedSegment[],
  currentDataVersion?: number, nextMutationSeq?: number,
): void {
  const first = segments[0]
  if (first === undefined) return
  const dims = first.dimensions
  const validSegments = segments.every(seg => seg.validChunkIndex && seg.dimensions === dims && seg.chunkRowId > 0)
  sq8MatrixCache.upsertDoc({
    dbPath,
    docId,
    modelKey,
    dimensions: dims,
    validSegments,
    currentDataVersion,
    nextMutationSeq,
    buildBlock: () => {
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
      return {
        chunkIds, chunkRowIds, vectors, scales,
        count: chunkIds.length,
        bytes: vectors.byteLength + scales.byteLength + chunkRowIds.byteLength,
      }
    },
  })
}

/** Snapshot SQ8 dense vector matrix cache occupancy and coarse-selection telemetry. */
export function getRagliteSq8VectorCacheStats(dbPath?: string): Sq8VectorCacheTelemetry {
  const stats = sq8MatrixCache.aggregateStats(dbPath, (acc, item) => {
    acc.coarseSelections += item.coarseSelections
  })
  return {
    entries: stats.entries,
    docCount: stats.docCount,
    vectorCount: stats.vectorCount,
    totalBytes: stats.totalBytes,
    ...stats.counters,
  }
}
