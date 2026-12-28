/**
 * Worker-local dense Float32 & SQ8 vector matrix LRU caches, incremental patching, and dense cosine search lane.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/raglite/sqlite-vector-cache
 */

import type { DatabaseSync } from 'node:sqlite'
import { isStructuralTocChunk } from '../bm25.ts'
import { throwIfCancelledView, throwIfWorkerAborted } from '../shared/abort.ts'
import {
  createFloat32Scratch,
  decodeBlobIntoFloat32,
  dotProduct4Way,
  normalizeVector,
  scoreFloat32Blob,
  TopKMinHeap,
} from '../shared/vector.ts'
import {
  canonicalDbPathKey,
  createBaseDocBlockCounters,
  DocBlockMatrixCache,
} from './doc-block-cache.ts'
import type { RagliteQueryPlan } from './query-encoding.ts'
import {
  estimateSq8MatrixBytes,
  getValidSq8VectorCacheEntry,
  invalidateSq8VectorCache,
  MAX_SQ8_VECTOR_CACHE_BYTES,
  quantizeFloat32IntoSq8,
  recordSq8CoarseSelection,
  scoreSq8VectorBlock,
  setSq8VectorCacheEntry,
  type Sq8DocVectorBlock,
  type Sq8VectorMatrixCacheEntry,
} from './sq8-vector-cache.ts'
import { selectOversampledLane } from './sqlite-diversity-mmr.ts'
import {
  countOpenPreparedStatements,
  hasOpenRagliteDb,
  prepareCached,
  registerRagliteDbCloseHook,
} from './sqlite-pool-schema.ts'
import {
  type CachedRagliteChunk,
  type CommittedEncodedSegment,
  type DbSnapshotMeta,
  type DenseVectorMatrixCacheEntry,
  type DocVectorBlock,
  MAX_VECTOR_CACHE_BYTES,
  MAX_VECTOR_CACHE_ENTRIES,
  type RagliteChunkCache,
  type RagliteChunkDiversityMeta,
  type RagliteSearchWorkerRequest,
  type RagliteVectorCacheTelemetry,
  VECTOR_CANCEL_CHECK_INTERVAL,
} from './sqlite-types.ts'

const MAX_TRACKED_COUNTER_PATHS = 64

const SQL_SELECT_ALL_EMBEDDINGS =
  'SELECT e.chunk_id, c.doc_id, e.vector FROM raglite_embeddings e JOIN raglite_chunks c ON c.chunk_id = e.chunk_id '
  + 'WHERE e.model_key = ? AND e.dimensions = ?'
const SQL_SELECT_ALL_EMBEDDINGS_FOR_SQ8 =
  'SELECT c.rowid AS chunk_rowid, e.chunk_id, c.doc_id, e.vector FROM raglite_embeddings e '
  + 'JOIN raglite_chunks c ON c.chunk_id = e.chunk_id WHERE e.model_key = ? AND e.dimensions = ?'
const SQL_SELECT_EXACT_EMBEDDINGS_BY_ROWIDS =
  'SELECT c.chunk_id, e.vector FROM json_each(?) ids '
  + 'JOIN raglite_chunks c ON c.rowid = CAST(ids.value AS INTEGER) '
  + 'JOIN raglite_embeddings e ON e.chunk_id = c.chunk_id '
  + 'WHERE +e.model_key = ? AND +e.dimensions = ?'
const SQL_SELECT_CHUNK_TOC_FIELDS =
  'SELECT c.chunk_id, c.doc_id, c.section, c.body FROM raglite_chunks c WHERE c.chunk_id IN (SELECT value FROM json_each(?))'
const SQL_COUNT_EMBEDDINGS = 'SELECT COUNT(*) AS count FROM raglite_embeddings WHERE model_key = ? AND dimensions = ?'
const SQL_SCAN_ACTIVE_EMBEDDINGS =
  'SELECT e.chunk_id, e.vector FROM raglite_embeddings e JOIN raglite_chunks c ON c.chunk_id = e.chunk_id '
  + 'WHERE e.model_key = ? AND e.dimensions = ? AND c.doc_id IN (SELECT value FROM json_each(?))'
const SQL_SCAN_ALL_EMBEDDINGS = 'SELECT e.chunk_id, e.vector FROM raglite_embeddings e WHERE e.model_key = ? AND e.dimensions = ?'

const vectorMatrixCache = new DocBlockMatrixCache<DocVectorBlock>({
  maxEntries: MAX_VECTOR_CACHE_ENTRIES,
  maxBytes: MAX_VECTOR_CACHE_BYTES,
  maxTrackedCounterPaths: MAX_TRACKED_COUNTER_PATHS,
  createCounters: createBaseDocBlockCounters,
  canEvictCounterPath: candidatePath => !hasOpenRagliteDb(candidatePath),
  countInvalidationOnInvalidate: true,
})

/**
 * Clear retained dense vector matrix cache entries for a specific database path or all databases.
 * @param dbPath - Optional database path restricting invalidation; omitted clears every cached database.
 */
export function invalidateRagliteVectorCache(dbPath?: string): void {
  invalidateSq8VectorCache(dbPath)
  vectorMatrixCache.invalidate(dbPath)
}

registerRagliteDbCloseHook(invalidateRagliteVectorCache)

/**
 * Incrementally remove a document's Float32 vector block from cached matrices without full invalidation.
 * @param dbPath - Target SQLite database path.
 * @param docId - Document identifier whose vector block was deleted.
 * @param currentDataVersion - Current SQLite `PRAGMA data_version` after commit.
 * @param nextMutationSeq - Next worker-local mutation sequence number.
 */
export function removeDocFromVectorCache(
  dbPath: string,
  docId: string,
  currentDataVersion?: number,
  nextMutationSeq?: number,
): void {
  vectorMatrixCache.removeDoc(dbPath, docId, currentDataVersion, nextMutationSeq, invalidateRagliteVectorCache)
}

/**
 * Incrementally upsert a document's committed Float32 vector segments into cached matrices without full invalidation.
 * @param dbPath - Target SQLite database path.
 * @param docId - Document identifier whose vectors were replaced.
 * @param modelKey - Embedding model key matching the committed segments.
 * @param segments - Committed Float32 embedding segments for `docId`.
 * @param currentDataVersion - Current SQLite `PRAGMA data_version` after commit.
 * @param nextMutationSeq - Next worker-local mutation sequence number.
 */
export function upsertDocInVectorCache(
  dbPath: string,
  docId: string,
  modelKey: string,
  segments: readonly CommittedEncodedSegment[],
  currentDataVersion?: number,
  nextMutationSeq?: number,
): void {
  const firstSegment = segments[0]
  if (firstSegment === undefined) return
  const uniformDimensions = firstSegment.dimensions
  const validSegments = segments.every(seg => seg.validChunkIndex && seg.dimensions === uniformDimensions)
  vectorMatrixCache.upsertDoc({
    dbPath,
    docId,
    modelKey,
    dimensions: uniformDimensions,
    validSegments,
    currentDataVersion,
    nextMutationSeq,
    onMismatch: invalidateRagliteVectorCache,
    buildBlock: () => {
      const chunkIds: string[] = []
      const vectors = new Float32Array(segments.length * uniformDimensions)
      for (let i = 0; i < segments.length; i += 1) {
        const seg = segments[i]
        if (seg === undefined) continue
        chunkIds.push(seg.chunkId)
        vectors.set(seg.vector, i * uniformDimensions)
      }
      return { chunkIds, vectors, count: chunkIds.length, bytes: vectors.byteLength }
    },
  })
}

/**
 * Snapshot worker-local dense vector matrix LRU cache counts and retained byte size.
 * @param dbPath - Optional database path restricting the reported totals.
 * @returns Cached entry count and total retained `Float32Array` byte usage.
 */
export function ragliteVectorCacheStats(dbPath?: string): { readonly entries: number; readonly totalBytes: number } {
  return vectorMatrixCache.entrySummary(dbPath)
}

/**
 * Snapshot read-only dense vector cache occupancy, incremental update counters, and prepared statement counts.
 * @param dbPath - Optional database path restricting the reported telemetry; omitted aggregates all databases.
 * @returns Current cache occupancy and cumulative load/hit/patch/invalidation counters.
 */
export function getRagliteVectorCacheStats(dbPath?: string): RagliteVectorCacheTelemetry {
  const stats = vectorMatrixCache.aggregateStats(dbPath)
  const targetPath = dbPath === undefined ? undefined : canonicalDbPathKey(dbPath)
  const preparedStatements = countOpenPreparedStatements(targetPath)
  return {
    entries: stats.entries,
    docCount: stats.docCount,
    vectorCount: stats.vectorCount,
    totalBytes: stats.totalBytes,
    ...stats.counters,
    preparedStatements,
  }
}

function loadOrReadDenseVectorMatrix(
  db: DatabaseSync,
  dbPath: string,
  modelKey: string,
  dimensions: number,
  totalCount: number,
  currentDataVersion: number,
  currentMutationSeq: number,
  cancelBuffer?: SharedArrayBuffer,
): DenseVectorMatrixCacheEntry {
  const resolvedPath = canonicalDbPathKey(dbPath)
  const cached = vectorMatrixCache.getValid(
    dbPath, modelKey, dimensions, totalCount, currentDataVersion, currentMutationSeq,
  )
  if (cached !== undefined) return cached

  const pendingByDoc = new Map<string, { readonly chunkIds: string[]; readonly blobs: Uint8Array[] }>()
  const expectedBlobBytes = dimensions * Float32Array.BYTES_PER_ELEMENT
  let loaded = 0
  for (const row of prepareCached(db, SQL_SELECT_ALL_EMBEDDINGS).iterate(modelKey, dimensions)) {
    if (loaded > 0 && loaded % VECTOR_CANCEL_CHECK_INTERVAL === 0) throwIfWorkerAborted(cancelBuffer)
    if (typeof row.chunk_id !== 'string' || typeof row.doc_id !== 'string' || !(row.vector instanceof Uint8Array)) continue
    if (row.vector.byteLength !== expectedBlobBytes || loaded >= totalCount) continue
    let group = pendingByDoc.get(row.doc_id)
    if (group === undefined) {
      group = { chunkIds: [], blobs: [] }
      pendingByDoc.set(row.doc_id, group)
    }
    group.chunkIds.push(row.chunk_id)
    group.blobs.push(row.vector)
    loaded += 1
  }

  const docs = new Map<string, DocVectorBlock>()
  let totalBytes = 0
  let decoded = 0
  const scratch = createFloat32Scratch(dimensions)
  for (const [docId, group] of pendingByDoc) {
    const docCount = group.blobs.length
    const vectors = new Float32Array(docCount * dimensions)
    for (let i = 0; i < docCount; i += 1) {
      if (decoded > 0 && decoded % VECTOR_CANCEL_CHECK_INTERVAL === 0) throwIfWorkerAborted(cancelBuffer)
      const blob = group.blobs[i]
      if (blob !== undefined) {
        decodeBlobIntoFloat32(blob, vectors, i * dimensions, dimensions, scratch.bytes, scratch.floats)
        decoded += 1
      }
    }
    const block: DocVectorBlock = { chunkIds: group.chunkIds, vectors, count: docCount, bytes: vectors.byteLength }
    docs.set(docId, block)
    totalBytes += block.bytes
  }

  vectorMatrixCache.touchCounters(resolvedPath).fullLoads += 1
  const entry: DenseVectorMatrixCacheEntry = {
    dbPath: resolvedPath, modelKey, dimensions, docs, count: loaded, bytes: totalBytes,
    dataVersion: currentDataVersion, mutationSeq: currentMutationSeq,
  }
  if (loaded > 0) vectorMatrixCache.set(entry)
  return entry
}

function loadOrReadSq8VectorMatrix(
  db: DatabaseSync,
  dbPath: string,
  modelKey: string,
  dimensions: number,
  totalCount: number,
  currentDataVersion: number,
  currentMutationSeq: number,
  cancelBuffer?: SharedArrayBuffer,
): Sq8VectorMatrixCacheEntry {
  const existing = getValidSq8VectorCacheEntry(
    dbPath, modelKey, dimensions, totalCount, currentDataVersion, currentMutationSeq,
  )
  if (existing !== undefined) return existing

  const resolvedPath = canonicalDbPathKey(dbPath)
  const pendingByDoc = new Map<string, { readonly chunkIds: string[]; readonly rowIds: number[]; readonly blobs: Uint8Array[] }>()
  const expectedBlobBytes = dimensions * Float32Array.BYTES_PER_ELEMENT
  let loaded = 0
  for (const row of prepareCached(db, SQL_SELECT_ALL_EMBEDDINGS_FOR_SQ8).iterate(modelKey, dimensions)) {
    if (loaded > 0 && loaded % VECTOR_CANCEL_CHECK_INTERVAL === 0) throwIfWorkerAborted(cancelBuffer)
    if (typeof row.chunk_id !== 'string' || typeof row.doc_id !== 'string'
      || typeof row.chunk_rowid !== 'number' || !(row.vector instanceof Uint8Array)) continue
    if (row.vector.byteLength !== expectedBlobBytes || loaded >= totalCount) continue
    let group = pendingByDoc.get(row.doc_id)
    if (group === undefined) {
      group = { chunkIds: [], rowIds: [], blobs: [] }
      pendingByDoc.set(row.doc_id, group)
    }
    group.chunkIds.push(row.chunk_id)
    group.rowIds.push(row.chunk_rowid)
    group.blobs.push(row.vector)
    loaded += 1
  }

  const docs = new Map<string, Sq8DocVectorBlock>()
  let totalBytes = 0
  let decoded = 0
  const scratch = createFloat32Scratch(dimensions)
  for (const [docId, group] of pendingByDoc) {
    const docCount = group.blobs.length
    const chunkRowIds = Float64Array.from(group.rowIds)
    const vectors = new Int8Array(docCount * dimensions)
    const scales = new Float32Array(docCount)
    for (let i = 0; i < docCount; i += 1) {
      if (decoded > 0 && decoded % VECTOR_CANCEL_CHECK_INTERVAL === 0) throwIfWorkerAborted(cancelBuffer)
      const blob = group.blobs[i]
      if (blob !== undefined) {
        decodeBlobIntoFloat32(blob, scratch.floats, 0, dimensions, scratch.bytes, scratch.floats)
        scales[i] = quantizeFloat32IntoSq8(scratch.floats, 0, vectors, i * dimensions, dimensions)
        decoded += 1
      }
    }
    const block: Sq8DocVectorBlock = {
      chunkIds: group.chunkIds,
      chunkRowIds,
      vectors,
      scales,
      count: docCount,
      bytes: vectors.byteLength + scales.byteLength + chunkRowIds.byteLength,
    }
    docs.set(docId, block)
    totalBytes += block.bytes
  }

  const entry: Sq8VectorMatrixCacheEntry = {
    dbPath: resolvedPath,
    modelKey,
    dimensions,
    docs,
    count: loaded,
    bytes: totalBytes,
    dataVersion: currentDataVersion,
    mutationSeq: currentMutationSeq,
  }
  if (loaded > 0) setSq8VectorCacheEntry(entry)
  return entry
}

function scoreDenseVectorBlock(
  block: DocVectorBlock,
  dimensions: number,
  queryArray: Float32Array,
  heap: TopKMinHeap,
  scannedStart: number,
  cancelView?: Int32Array,
): number {
  let scanned = scannedStart
  const { chunkIds, vectors, count } = block
  if (dimensions <= 0 || queryArray.length < dimensions || vectors.length < count * dimensions) return scanned
  let threshold = heap.minThreshold
  for (let i = 0, offset = 0; i < count; i += 1, offset += dimensions) {
    if (cancelView !== undefined && scanned > 0 && (scanned & (VECTOR_CANCEL_CHECK_INTERVAL - 1)) === 0) {
      throwIfCancelledView(cancelView)
    }
    scanned += 1
    const sim = dotProduct4Way(vectors, offset, queryArray, dimensions)
    if ((sim > threshold || (sim === threshold && threshold > 0)) && Number.isFinite(sim)) {
      const chunkId = chunkIds[i]
      if (chunkId !== undefined) {
        heap.push(chunkId, sim)
        threshold = heap.minThreshold
      }
    }
  }
  return scanned
}

/**
 * Execute the dense cosine similarity lane using cached Float32 matrices, SQ8 coarse-to-exact reranking, or SQLite streaming.
 * @param db - Open SQLite connection.
 * @param dbPath - Target SQLite database path.
 * @param embedding - Query embedding model key and vector payload.
 * @param snapshotMeta - Cached database snapshot metadata holding embedding counts.
 * @param currentDataVersion - Current SQLite `PRAGMA data_version`.
 * @param currentMutationSeq - Current worker-local mutation sequence counter.
 * @param allDocsActive - Whether all documents in the database are active.
 * @param activeDocIds - Authorized document IDs for this search.
 * @param docIdJson - JSON-encoded `activeDocIds` array when `allDocsActive` is false.
 * @param oversample - Oversampled lane size retained for fusion.
 * @param limit - Final requested hit limit.
 * @param queryPlan - Precomputed query plan carrying TOC-intent flags.
 * @param queryChunksById - Per-query chunk cache for TOC/diversity metadata reuse.
 * @param chunkCache - Per-database chunk cache for TOC/diversity metadata reuse.
 * @param diversityMetaByChunkId - Diversity metadata table updated with dense candidates.
 * @param cancelBuffer - Optional cooperative cancellation `SharedArrayBuffer`.
 * @param cancelView - Optional `Int32Array` view over `cancelBuffer`.
 * @returns Deterministically ranked oversampled dense candidate lane.
 */
export function runDenseVectorLane(
  db: DatabaseSync,
  dbPath: string,
  embedding: NonNullable<RagliteSearchWorkerRequest['embedding']>,
  snapshotMeta: DbSnapshotMeta,
  currentDataVersion: number,
  currentMutationSeq: number,
  allDocsActive: boolean,
  activeDocIds: ReadonlySet<string>,
  docIdJson: string,
  oversample: number,
  limit: number,
  queryPlan: RagliteQueryPlan,
  queryChunksById: Map<string, CachedRagliteChunk>,
  chunkCache: RagliteChunkCache,
  diversityMetaByChunkId: Map<string, RagliteChunkDiversityMeta>,
  cancelBuffer?: SharedArrayBuffer,
  cancelView?: Int32Array,
): Array<{ readonly chunkId: string; readonly score: number }> {
  const queryArray = Float32Array.from(embedding.vector)
  const dimensions = queryArray.length
  if (dimensions === 0 || dimensions > 4096 || !normalizeVector(queryArray)) return []

  const embCacheKey = `${embedding.modelKey}\0${dimensions}`
  let totalVectors = snapshotMeta.embeddingCounts.get(embCacheKey)
  if (totalVectors === undefined) {
    const row = prepareCached(db, SQL_COUNT_EMBEDDINGS).get(embedding.modelKey, dimensions)
    totalVectors = typeof row?.count === 'number' ? row.count : 0
    snapshotMeta.embeddingCounts.set(embCacheKey, totalVectors)
  }
  throwIfCancelledView(cancelView)
  if (totalVectors <= 0) return []

  const denseHeap = new TopKMinHeap(Math.max(oversample * 2, 80))
  if (totalVectors * dimensions * Float32Array.BYTES_PER_ELEMENT <= MAX_VECTOR_CACHE_BYTES) {
    const entry = loadOrReadDenseVectorMatrix(
      db, dbPath, embedding.modelKey, dimensions, totalVectors, currentDataVersion, currentMutationSeq, cancelBuffer,
    )
    let scanned = 0
    if (!allDocsActive && activeDocIds.size <= entry.docs.size) {
      for (const docId of activeDocIds) {
        const block = entry.docs.get(docId)
        if (block !== undefined) scanned = scoreDenseVectorBlock(block, dimensions, queryArray, denseHeap, scanned, cancelView)
      }
    } else {
      for (const [docId, block] of entry.docs) {
        if (allDocsActive || activeDocIds.has(docId)) {
          scanned = scoreDenseVectorBlock(block, dimensions, queryArray, denseHeap, scanned, cancelView)
        }
      }
    }
  } else if (estimateSq8MatrixBytes(totalVectors, dimensions) <= MAX_SQ8_VECTOR_CACHE_BYTES) {
    const sq8Entry = loadOrReadSq8VectorMatrix(
      db, dbPath, embedding.modelKey, dimensions, totalVectors, currentDataVersion, currentMutationSeq, cancelBuffer,
    )
    const coarseLimit = Math.max(limit * 4, 64)
    const coarseHeap = new TopKMinHeap(coarseLimit)
    const rowIdByChunkId = new Map<string, number>()
    let scanned = 0
    if (!allDocsActive && activeDocIds.size <= sq8Entry.docs.size) {
      for (const docId of activeDocIds) {
        const block = sq8Entry.docs.get(docId)
        if (block !== undefined) {
          scanned = scoreSq8VectorBlock(block, dimensions, queryArray, coarseHeap, rowIdByChunkId, scanned, cancelView)
        }
      }
    } else {
      for (const [docId, block] of sq8Entry.docs) {
        if (allDocsActive || activeDocIds.has(docId)) {
          scanned = scoreSq8VectorBlock(block, dimensions, queryArray, coarseHeap, rowIdByChunkId, scanned, cancelView)
        }
      }
    }
    const coarseRowIds: number[] = []
    for (const candidate of coarseHeap.toSortedDescending()) {
      const rowId = rowIdByChunkId.get(candidate.chunkId)
      if (rowId !== undefined) coarseRowIds.push(rowId)
    }
    recordSq8CoarseSelection(dbPath, coarseRowIds.length)
    if (coarseRowIds.length > 0) {
      const expectedBlobBytes = dimensions * Float32Array.BYTES_PER_ELEMENT
      const scratch = createFloat32Scratch(dimensions)
      for (const row of prepareCached(db, SQL_SELECT_EXACT_EMBEDDINGS_BY_ROWIDS).all(
        JSON.stringify(coarseRowIds), embedding.modelKey, dimensions,
      )) {
        if (typeof row.chunk_id !== 'string' || !(row.vector instanceof Uint8Array) || row.vector.byteLength !== expectedBlobBytes) continue
        const sim = scoreFloat32Blob(row.vector, queryArray, dimensions, scratch)
        if (sim > 0 && Number.isFinite(sim)) denseHeap.push(row.chunk_id, sim)
      }
    }
  } else {
    const expectedBlobBytes = dimensions * Float32Array.BYTES_PER_ELEMENT
    const scratch = createFloat32Scratch(dimensions)
    const vecRows = allDocsActive
      ? prepareCached(db, SQL_SCAN_ALL_EMBEDDINGS).iterate(embedding.modelKey, dimensions)
      : prepareCached(db, SQL_SCAN_ACTIVE_EMBEDDINGS).iterate(embedding.modelKey, dimensions, docIdJson)
    let scanned = 0
    for (const row of vecRows) {
      if (scanned > 0 && (scanned & (VECTOR_CANCEL_CHECK_INTERVAL - 1)) === 0) throwIfCancelledView(cancelView)
      scanned += 1
      if (typeof row.chunk_id !== 'string' || !(row.vector instanceof Uint8Array) || row.vector.byteLength !== expectedBlobBytes) continue
      const sim = scoreFloat32Blob(row.vector, queryArray, dimensions, scratch)
      if (sim > 0 && Number.isFinite(sim)) denseHeap.push(row.chunk_id, sim)
    }
  }

  const preDense = denseHeap.toSortedDescending()
  if (preDense.length > 0) {
    const tocIds = new Set<string>()
    const missingTocIds: string[] = []
    for (const item of preDense) {
      const cached = queryChunksById.get(item.chunkId) ?? chunkCache.byId.get(item.chunkId)
      if (cached !== undefined) {
        if (!diversityMetaByChunkId.has(item.chunkId)) diversityMetaByChunkId.set(item.chunkId, cached.diversityMeta)
        if (cached.isToc) tocIds.add(item.chunkId)
      } else {
        missingTocIds.push(item.chunkId)
      }
    }
    if (missingTocIds.length > 0) {
      for (const row of prepareCached(db, SQL_SELECT_CHUNK_TOC_FIELDS).all(JSON.stringify(missingTocIds))) {
        if (typeof row.chunk_id !== 'string' || typeof row.doc_id !== 'string' || typeof row.body !== 'string') continue
        if (!diversityMetaByChunkId.has(row.chunk_id)) diversityMetaByChunkId.set(row.chunk_id, { docId: row.doc_id, body: row.body })
        if (isStructuralTocChunk(typeof row.section === 'string' ? row.section : null, row.body)) tocIds.add(row.chunk_id)
      }
    }
    if (tocIds.size > 0) {
      const tocFactor = queryPlan.isTocIntent ? 1.5 : 0.25
      for (let i = 0; i < preDense.length; i += 1) {
        const item = preDense[i]
        if (item !== undefined && tocIds.has(item.chunkId)) preDense[i] = { chunkId: item.chunkId, score: item.score * tocFactor }
      }
      preDense.sort((a, b) => b.score - a.score || a.chunkId.localeCompare(b.chunkId))
    }
  }
  return selectOversampledLane(preDense, oversample, limit, activeDocIds.size, diversityMetaByChunkId)
}
