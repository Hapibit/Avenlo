/**
 * Cross-platform `node:sqlite` + BM25F FTS5 + dense vector + RRF index for RAGLite workspace revisions.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/raglite/sqlite-index
 */

import { throwIfCancelledView, throwIfWorkerAborted } from '../shared/abort.ts'
import { pickDefined } from '../shared/utils.ts'
import { dotProduct4Way, TopKMinHeap } from '../shared/vector.ts'
import type { KnowledgeSearchHit } from '../types.ts'
import { canonicalDbPathKey } from './doc-block-cache.ts'
import {
  buildRagliteQueryPlan,
  encodeRagliteIndexTokens,
  type RagliteQueryPlan,
  resolveDocId,
  stripPathBasenameStem,
} from './query-encoding.ts'
import { getRagliteSq8VectorCacheStats } from './sq8-vector-cache.ts'
import {
  buildCachedRagliteChunk,
  buildRerankPassage,
  collectSupportingNeighbors,
  ensureCorpusIndex,
  getOrCreateChunkCache,
  loadSnapshotMeta,
  parseLocatedRow,
  storeChunkInCache,
  toSearchHit,
} from './sqlite-chunk-cache.ts'
import {
  computeRagliteChunkHash,
  executeRagliteCheckRevision,
  executeRagliteReadChunks,
  executeRagliteReadSlice,
  executeRagliteRemove,
  executeRagliteReplace,
  segmentRagliteText,
} from './sqlite-crud.ts'
import {
  fuseSearchLanes,
  selectDiverseRagliteHits,
  tokenizeForMmrJaccard,
} from './sqlite-diversity-mmr.ts'
import { runLexicalLane } from './sqlite-lexical.ts'
import {
  closeRagliteDatabases,
  getDbMutationSeq,
  getOpenRagliteHandle,
  inspectRagliteSqlitePragmas,
  prepareCached,
  readSqliteDataVersion,
  resolveRagliteSqliteMmapSize,
  rollbackQuietly,
  withRagliteDb,
} from './sqlite-pool-schema.ts'
import {
  CACHE_COLS,
  type CachedRagliteChunk,
  CHUNK_DOC_JOIN,
  LOCATED_COLS,
  type LocatedRow,
  RAGLITE_SCHEMA_VERSION,
  RagliteSchemaError,
  type RagliteCheckRevisionResult,
  type RagliteCheckRevisionWorkerRequest,
  type RagliteChunkDiversityMeta,
  type RagliteEncodedSegment,
  type RagliteNeighborsWorkerRequest,
  type RagliteReadChunksWorkerRequest,
  type RagliteReadSliceResult,
  type RagliteReadSliceWorkerRequest,
  type RagliteRemoveWorkerRequest,
  type RagliteReplaceWorkerRequest,
  type RagliteRerankCandidate,
  type RagliteRevisionRef,
  type RagliteSearchWorkerRequest,
  type RagliteSourcePayload,
  type RagliteSqlitePragmas,
  type RagliteVectorCacheTelemetry,
  type RagliteWorkerSearchResult,
} from './sqlite-types.ts'
import {
  getRagliteVectorCacheStats,
  invalidateRagliteVectorCache,
  ragliteVectorCacheStats,
  runDenseVectorLane,
} from './sqlite-vector-cache.ts'

export {
  buildRagliteQueryPlan,
  closeRagliteDatabases,
  computeRagliteChunkHash,
  dotProduct4Way,
  encodeRagliteIndexTokens,
  executeRagliteCheckRevision,
  executeRagliteReadChunks,
  executeRagliteReadSlice,
  executeRagliteRemove,
  executeRagliteReplace,
  getRagliteSq8VectorCacheStats,
  getRagliteVectorCacheStats,
  inspectRagliteSqlitePragmas,
  invalidateRagliteVectorCache,
  RAGLITE_SCHEMA_VERSION,
  RagliteSchemaError,
  ragliteVectorCacheStats,
  resolveRagliteSqliteMmapSize,
  segmentRagliteText,
  selectDiverseRagliteHits,
  stripPathBasenameStem,
  TopKMinHeap,
}
export type {
  RagliteCheckRevisionResult,
  RagliteCheckRevisionWorkerRequest,
  RagliteChunkDiversityMeta,
  RagliteEncodedSegment,
  RagliteNeighborsWorkerRequest,
  RagliteQueryPlan,
  RagliteReadChunksWorkerRequest,
  RagliteReadSliceResult,
  RagliteReadSliceWorkerRequest,
  RagliteRemoveWorkerRequest,
  RagliteReplaceWorkerRequest,
  RagliteRerankCandidate,
  RagliteRevisionRef,
  RagliteSearchWorkerRequest,
  RagliteSourcePayload,
  RagliteSqlitePragmas,
  RagliteVectorCacheTelemetry,
  RagliteWorkerSearchResult,
}

const SQL_SELECT_CACHE_CHUNKS_BY_IDS =
  `SELECT ${CACHE_COLS} ${CHUNK_DOC_JOIN} WHERE c.chunk_id IN (SELECT value FROM json_each(?))`
const SQL_SELECT_CHUNKS_BY_IDS = `SELECT ${LOCATED_COLS} ${CHUNK_DOC_JOIN} WHERE c.chunk_id IN (SELECT value FROM json_each(?))`

/**
 * Execute revision-confined 3-field BM25F + dense vector + RRF retrieval inside the worker thread.
 * @param request - Target SQLite path, query text, active revisions, optional query vector, and cancellation slot.
 * @returns Ranked primary and adjacent supporting hits with contributing retrieval mode and optional rerank candidates.
 */
export function executeRagliteSearch(request: RagliteSearchWorkerRequest): RagliteWorkerSearchResult {
  const { dbPath, query, active, limit, includeCandidates, embedding, cancelBuffer } = request
  const cancelView = cancelBuffer === undefined ? undefined : new Int32Array(cancelBuffer)
  throwIfCancelledView(cancelView)
  if (query.trim().length === 0 || active.length === 0 || limit < 1) return { hits: [], retrievalMode: 'lexical' }
  const resolvedPath = canonicalDbPathKey(dbPath)
  return withRagliteDb(dbPath, (db) => {
    db.exec('BEGIN')
    try {
      const activeDocIds = new Set(active.map(rev => resolveDocId(rev.path, rev.sha256)))
      if (activeDocIds.size === 0) return { hits: [], retrievalMode: 'lexical' }
      const handle = getOpenRagliteHandle(resolvedPath)
      const currentDataVersion = readSqliteDataVersion(db)
      const currentMutationSeq = getDbMutationSeq(resolvedPath)
      const chunkCache = getOrCreateChunkCache(handle, currentDataVersion, currentMutationSeq)
      const snapshotMeta = loadSnapshotMeta(db, handle, currentDataVersion)

      let totalDbChunks = 0
      let activeTotal = 0
      let matchedDocs = 0
      for (const [docId, count] of snapshotMeta.docChunkCounts) {
        totalDbChunks += count
        if (activeDocIds.has(docId)) {
          activeTotal += count
          matchedDocs += 1
        }
      }
      if (activeTotal <= 0) return { hits: [], retrievalMode: 'lexical' }
      const allDocsActive = matchedDocs === snapshotMeta.docChunkCounts.size
      const docIdJson = allDocsActive ? '' : JSON.stringify([...activeDocIds])

      throwIfCancelledView(cancelView)
      const oversample = Math.max(limit * 2, 40)
      const queryPlan = buildRagliteQueryPlan(query)
      const diversityMetaByChunkId = new Map<string, RagliteChunkDiversityMeta>()
      const queryChunksByRid = new Map<number, CachedRagliteChunk>()
      const queryChunksById = new Map<string, CachedRagliteChunk>()
      const corpusIndex = ensureCorpusIndex(db, handle, chunkCache, totalDbChunks)

      const { lexicalRanked, exactRanked } = runLexicalLane(
        db, corpusIndex, chunkCache, activeDocIds, allDocsActive, docIdJson, queryPlan,
        activeTotal, limit, oversample, queryChunksByRid, queryChunksById, diversityMetaByChunkId,
      )
      throwIfCancelledView(cancelView)
      const denseRanked = embedding === undefined ? [] : runDenseVectorLane(
        db, dbPath, embedding, snapshotMeta, currentDataVersion, currentMutationSeq, allDocsActive,
        activeDocIds, docIdJson, oversample, limit, queryPlan, queryChunksById, chunkCache,
        diversityMetaByChunkId, cancelBuffer, cancelView,
      )

      const fusedCandidates = fuseSearchLanes(denseRanked, lexicalRanked, exactRanked, queryPlan.isExactIntent, includeCandidates)
      const ranked = selectDiverseRagliteHits(
        fusedCandidates,
        limit,
        activeDocIds.size,
        diversityMetaByChunkId,
        (chunkId) => {
          const cached = queryChunksById.get(chunkId) ?? chunkCache.byId.get(chunkId)
          if (cached === undefined) return undefined
          cached.mmrTokens ??= tokenizeForMmrJaccard(cached.bodyLower, true)
          return cached.mmrTokens
        },
      )

      const retrievalMode: RagliteWorkerSearchResult['retrievalMode'] = denseRanked.length > 0
        ? (lexicalRanked.length > 0 ? 'hybrid' : 'vector')
        : 'lexical'
      if (ranked.length === 0) return { hits: [], retrievalMode }

      const locatedById = new Map<string, LocatedRow>()
      const missingChunkIds: string[] = []
      for (const item of ranked) {
        const cached = queryChunksById.get(item.chunkId) ?? chunkCache.byId.get(item.chunkId)
        if (cached !== undefined) locatedById.set(item.chunkId, cached.row)
        else missingChunkIds.push(item.chunkId)
      }
      if (missingChunkIds.length > 0) {
        for (const raw of prepareCached(db, SQL_SELECT_CACHE_CHUNKS_BY_IDS).all(JSON.stringify(missingChunkIds))) {
          const cached = buildCachedRagliteChunk(raw)
          if (cached !== undefined) {
            queryChunksByRid.set(cached.rid, cached)
            queryChunksById.set(cached.row.chunkId, cached)
            storeChunkInCache(chunkCache, cached)
            locatedById.set(cached.row.chunkId, cached.row)
          } else {
            const parsed = parseLocatedRow(raw)
            if (parsed !== undefined) locatedById.set(parsed.chunkId, parsed)
          }
        }
      }

      const hits: KnowledgeSearchHit[] = []
      const candidates: RagliteRerankCandidate[] = []
      const anchorRows: LocatedRow[] = []
      for (const { chunkId, score } of ranked) {
        const row = locatedById.get(chunkId)
        if (row === undefined) continue
        const bodyLower = (queryChunksById.get(chunkId) ?? chunkCache.byId.get(chunkId))?.bodyLower
        hits.push(toSearchHit(row, score, queryPlan.highlightTerms, bodyLower))
        if (anchorRows.length < 2) anchorRows.push(row)
        if (includeCandidates === true) candidates.push({ chunkId, rrfScore: score, rerankText: buildRerankPassage(row) })
      }
      const supportingHits = collectSupportingNeighbors(
        db, anchorRows, new Set(ranked.map(item => item.chunkId)), query, queryPlan.highlightTerms, queryPlan.isTocIntent, chunkCache,
      )
      return {
        hits,
        retrievalMode,
        ...pickDefined({
          supportingHits: supportingHits.length > 0 ? supportingHits : undefined,
          candidates: includeCandidates === true ? candidates : undefined,
        }),
      }
    } finally {
      rollbackQuietly(db)
    }
  })
}

/**
 * Re-assemble physically adjacent `supportingHits` for newly top-ranked chunks after Host-side reranking.
 * @param request - Target SQLite path, query text, reranked Top-2 anchor chunk IDs, and excluded primary chunk IDs.
 * @returns Up to two physically adjacent supporting hits from the same active document revisions.
 */
export function executeRagliteNeighbors(request: RagliteNeighborsWorkerRequest): readonly KnowledgeSearchHit[] {
  const { dbPath, query, anchorChunkIds, excludeChunkIds, cancelBuffer } = request
  throwIfWorkerAborted(cancelBuffer)
  if (anchorChunkIds.length === 0) return []
  return withRagliteDb(dbPath, (db) => {
    db.exec('BEGIN')
    try {
      const topIds = anchorChunkIds.slice(0, 2)
      const locatedById = new Map<string, LocatedRow>()
      for (const raw of prepareCached(db, SQL_SELECT_CHUNKS_BY_IDS).all(JSON.stringify(topIds))) {
        const parsed = parseLocatedRow(raw)
        if (parsed !== undefined) locatedById.set(parsed.chunkId, parsed)
      }
      const orderedAnchors = topIds.flatMap((id) => {
        const row = locatedById.get(id)
        return row === undefined ? [] : [row]
      })
      const queryPlan = buildRagliteQueryPlan(query)
      return collectSupportingNeighbors(db, orderedAnchors, new Set([...topIds, ...excludeChunkIds]), query, queryPlan.highlightTerms)
    } finally {
      rollbackQuietly(db)
    }
  })
}
