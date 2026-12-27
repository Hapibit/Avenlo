/**
 * 3-field BM25F lexical retrieval lane over the in-memory corpus postings index or SQLite FTS5.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/raglite/sqlite-lexical
 */

import type { DatabaseSync } from 'node:sqlite'
import { hasOrderedProximity } from '../bm25.ts'
import { collectCorpusLexicalHits } from './corpus-and-expr.ts'
import { hexEncodeTerm, type RagliteQueryPlan } from './query-encoding.ts'
import { buildCachedRagliteChunk, storeChunkInCache } from './sqlite-chunk-cache.ts'
import { computeMultiDocPerDocCap, selectOversampledLane } from './sqlite-diversity-mmr.ts'
import { prepareCached } from './sqlite-pool-schema.ts'
import {
  CACHE_COLS,
  type CachedRagliteChunk,
  CHUNK_DOC_JOIN,
  type ChunkBuildMemo,
  type RagliteChunkCache,
  type RagliteChunkDiversityMeta,
  type RagliteCorpusIndex,
} from './sqlite-types.ts'

const BM25F_K1 = 1.2
const BM25F_WEIGHT_PATH = 3.0
const BM25F_WEIGHT_SECTION = 2.0
const BM25F_WEIGHT_BODY = 1.0
const BM25F_B_PATH = 0.2
const BM25F_B_SECTION = 0.3
const BM25F_B_BODY = 0.65

const SQL_FTS_SEARCH =
  'SELECT c.rowid AS rid, c.chunk_id, c.doc_id, bm25(raglite_chunks_fts, 3.0, 2.0, 1.0) AS fts_bm25 FROM raglite_chunks_fts '
  + 'JOIN raglite_chunks c ON c.rowid = raglite_chunks_fts.rowid '
  + 'WHERE raglite_chunks_fts MATCH ? AND c.doc_id IN (SELECT value FROM json_each(?)) ORDER BY fts_bm25 ASC, c.chunk_id ASC LIMIT ?'
const SQL_FTS_SEARCH_ALL_DOCS =
  'SELECT c.rowid AS rid, c.chunk_id, c.doc_id, bm25(raglite_chunks_fts, 3.0, 2.0, 1.0) AS fts_bm25 FROM raglite_chunks_fts '
  + 'JOIN raglite_chunks c ON c.rowid = raglite_chunks_fts.rowid WHERE raglite_chunks_fts MATCH ? ORDER BY fts_bm25 ASC, c.chunk_id ASC LIMIT ?'
const SQL_SELECT_CACHE_CHUNKS_BY_ROWIDS =
  `SELECT ${CACHE_COLS} ${CHUNK_DOC_JOIN} WHERE c.rowid IN (SELECT value FROM json_each(?))`

function indexTokenFactor(token: string): number {
  if (token.startsWith('u')) return 0.35
  if (token.startsWith('s')) return 0.85
  return 1.0
}

function hasBoundaryTokenMatch(lowerText: string, needle: string): boolean {
  if (needle.length === 0) return false
  const isAsciiId = (ch: string) => (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch === '_' || ch === '-'
  const isAsciiAlphaNum = (ch: string) => (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9')
  const isDigit = (ch: string) => ch >= '0' && ch <= '9'
  const isHanNeedle = /^[\p{Script_Extensions=Han}0-9]+$/u.test(needle)
  let pos = lowerText.indexOf(needle)
  while (pos >= 0) {
    const before = pos > 0 ? lowerText.charAt(pos - 1) : ''
    const afterIdx = pos + needle.length
    const after = afterIdx < lowerText.length ? lowerText.charAt(afterIdx) : ''
    if (isHanNeedle) {
      if (!isDigit(before) && !isDigit(after)) return true
    } else {
      const beforeDotCont = before === '.' && pos >= 2 && isAsciiAlphaNum(lowerText.charAt(pos - 2))
      const afterDotCont = after === '.' && afterIdx + 1 < lowerText.length && isAsciiAlphaNum(lowerText.charAt(afterIdx + 1))
      if (!isAsciiId(before) && !isAsciiId(after) && !beforeDotCont && !afterDotCont) return true
    }
    pos = lowerText.indexOf(needle, pos + 1)
  }
  return false
}

/**
 * Execute the 3-field BM25F + exact-phrase/compound lexical retrieval lane using either the in-memory corpus index or FTS5.
 * @param db - Open SQLite connection.
 * @param corpusIndex - Optional in-memory postings index for small corpora.
 * @param chunkCache - Per-database decoded chunk cache.
 * @param activeDocIds - Authorized document IDs for this search.
 * @param allDocsActive - Whether every stored document in the database is active.
 * @param docIdJson - JSON-encoded `activeDocIds` array when `allDocsActive` is false.
 * @param queryPlan - Precomputed query plan with token weights, concepts, and exact compounds.
 * @param activeTotal - Total active chunks in scope.
 * @param limit - Final requested hit limit.
 * @param oversample - Oversampled lane budget before RRF fusion.
 * @param queryChunksByRid - Per-query rowid cache populated during candidate loading.
 * @param queryChunksById - Per-query chunk ID cache populated during candidate loading.
 * @param diversityMetaByChunkId - Diversity metadata table updated with lexical candidates.
 * @returns Ranked lexical and exact-match candidate lanes.
 */
export function runLexicalLane(
  db: DatabaseSync,
  corpusIndex: RagliteCorpusIndex | undefined,
  chunkCache: RagliteChunkCache,
  activeDocIds: ReadonlySet<string>,
  allDocsActive: boolean,
  docIdJson: string,
  queryPlan: RagliteQueryPlan,
  activeTotal: number,
  limit: number,
  oversample: number,
  queryChunksByRid: Map<number, CachedRagliteChunk>,
  queryChunksById: Map<string, CachedRagliteChunk>,
  diversityMetaByChunkId: Map<string, RagliteChunkDiversityMeta>,
): {
  readonly lexicalRanked: Array<{ readonly chunkId: string; readonly score: number }>
  readonly exactRanked: Array<{ readonly chunkId: string; readonly score: number }>
} {
  const empty = { lexicalRanked: [], exactRanked: [] }
  if (queryPlan.weights.size === 0) return empty

  const tier1Keys = queryPlan.tier1Weights.size > 0 ? [...queryPlan.tier1Weights.keys()] : [...queryPlan.weights.keys()]
  const tier1Limit = Math.max(256, oversample * 4)
  const perDocCap = activeDocIds.size > 1 ? computeMultiDocPerDocCap(limit) : Number.POSITIVE_INFINITY
  const docHitCounts = new Map<string, number>()
  let effectiveHits = 0
  let andHitCount = 0
  let ftsHits: Array<{ readonly rid: number; readonly ftsBm25: number }> = []
  const seenRids = new Set<number>()

  const recordFtsHit = (rid: number, ftsBm25: number, docId: string | undefined): void => {
    if (seenRids.has(rid)) return
    seenRids.add(rid)
    ftsHits.push({ rid, ftsBm25 })
    if (docId === undefined || perDocCap === Number.POSITIVE_INFINITY) {
      effectiveHits += 1
      return
    }
    const prev = docHitCounts.get(docId) ?? 0
    if (prev < perDocCap) {
      docHitCounts.set(docId, prev + 1)
      effectiveHits += 1
    }
  }

  const shouldScanTier2 = (): boolean =>
    queryPlan.tier1Weights.size > 0 && queryPlan.tier2Weights.size > 0
    && effectiveHits < (andHitCount > 0 ? Math.max(limit * 2, 16) : oversample)

  if (corpusIndex !== undefined) {
    const tier2Only = queryPlan.tier2Weights.size > 0
      ? [...queryPlan.weights.keys()].filter(k => !queryPlan.tier1Weights.has(k))
      : []
    ftsHits = collectCorpusLexicalHits({
      corpusIndex,
      chunkByRid: chunkCache.byRid,
      allDocsActive,
      activeDocIds,
      andFtsExpr: queryPlan.andFtsExpr,
      tier1Keys,
      tier2Keys: tier2Only,
      tier1Limit,
      recordFtsHit,
      setAndHitCount: (count) => { andHitCount = count },
      shouldScanTier2,
      ftsHits,
    })
  } else {
    const ftsStmt = prepareCached(db, allDocsActive ? SQL_FTS_SEARCH_ALL_DOCS : SQL_FTS_SEARCH)
    const runFts = (expr: string, rowLimit: number): Record<string, unknown>[] =>
      allDocsActive ? ftsStmt.all(expr, rowLimit) : ftsStmt.all(expr, docIdJson, rowLimit)
    const appendRows = (rows: readonly Record<string, unknown>[]): void => {
      for (const row of rows) {
        if (typeof row.rid === 'number') {
          recordFtsHit(row.rid, typeof row.fts_bm25 === 'number' ? row.fts_bm25 : 0, typeof row.doc_id === 'string' ? row.doc_id : undefined)
        }
      }
    }
    if (queryPlan.andFtsExpr !== undefined) {
      const andRows = runFts(queryPlan.andFtsExpr, Math.max(128, oversample * 2))
      andHitCount = andRows.length
      appendRows(andRows)
    }
    const tier1Rows = runFts(tier1Keys.join(' OR '), tier1Limit)
    appendRows(tier1Rows)
    if (shouldScanTier2()) {
      const tier2ExprKeys = tier1Rows.length < tier1Limit
        ? [...queryPlan.weights.keys()].filter(k => !queryPlan.tier1Weights.has(k))
        : [...queryPlan.weights.keys()]
      if (tier2ExprKeys.length > 0) appendRows(runFts(tier2ExprKeys.join(' OR '), Math.max(oversample * 2, 96)))
    }
    if (ftsHits.length > 0) {
      const missingRids: number[] = []
      for (const hit of ftsHits) {
        const existing = chunkCache.byRid.get(hit.rid)
        if (existing !== undefined) {
          queryChunksByRid.set(hit.rid, existing)
          queryChunksById.set(existing.row.chunkId, existing)
        } else {
          missingRids.push(hit.rid)
        }
      }
      if (missingRids.length > 0) {
        const memo: ChunkBuildMemo = { pathStats: new Map(), sectionStats: new Map() }
        for (const raw of prepareCached(db, SQL_SELECT_CACHE_CHUNKS_BY_ROWIDS).all(JSON.stringify(missingRids))) {
          const cached = buildCachedRagliteChunk(raw, memo)
          if (cached !== undefined) {
            queryChunksByRid.set(cached.rid, cached)
            queryChunksById.set(cached.row.chunkId, cached)
            storeChunkInCache(chunkCache, cached)
          }
        }
      }
    }
  }

  const qTokens: string[] = []
  const qWeightFactors: number[] = []
  for (const [token, qWeight] of queryPlan.weights) {
    if (qWeight <= 0) continue
    qTokens.push(token)
    qWeightFactors.push(Math.min(indexTokenFactor(token), qWeight))
  }
  const qLen = qTokens.length
  const qDfs = new Int32Array(qLen)
  const candidates: Array<{
    readonly chunk: CachedRagliteChunk
    readonly ftsBm25: number
    readonly matchQi: readonly number[]
    readonly matchPTf: readonly number[]
    readonly matchSTf: readonly number[]
    readonly matchBTf: readonly number[]
  }> = []
  let totalPathDl = 0
  let totalSectionDl = 0
  let totalBodyDl = 0

  for (const hit of ftsHits) {
    const chunk = queryChunksByRid.get(hit.rid) ?? chunkCache.byRid.get(hit.rid)
    if (chunk === undefined) continue
    diversityMetaByChunkId.set(chunk.row.chunkId, chunk.diversityMeta)
    const matchQi: number[] = []
    const matchPTf: number[] = []
    const matchSTf: number[] = []
    const matchBTf: number[] = []
    for (let qi = 0; qi < qLen; qi += 1) {
      const tok = qTokens[qi]
      if (tok === undefined) continue
      const pTf = chunk.pathStats.tf.get(tok) ?? 0
      const sTf = chunk.sectionStats.tf.get(tok) ?? 0
      const bTf = chunk.bodyStats.tf.get(tok) ?? 0
      if (pTf > 0 || sTf > 0 || bTf > 0) {
        qDfs[qi] = (qDfs[qi] ?? 0) + 1
        matchQi.push(qi)
        matchPTf.push(pTf)
        matchSTf.push(sTf)
        matchBTf.push(bTf)
      }
    }
    if (matchQi.length === 0) continue
    totalPathDl += chunk.pathStats.dl
    totalSectionDl += chunk.sectionStats.dl
    totalBodyDl += chunk.bodyStats.dl
    candidates.push({ chunk, ftsBm25: Number.isFinite(hit.ftsBm25) ? Math.max(0, -hit.ftsBm25) : 0, matchQi, matchPTf, matchSTf, matchBTf })
  }
  if (candidates.length === 0) return empty

  const avgPathDl = corpusIndex !== undefined ? corpusIndex.avgPathDl : Math.max(1, totalPathDl / candidates.length)
  const avgSectionDl = corpusIndex !== undefined ? corpusIndex.avgSectionDl : Math.max(1, totalSectionDl / candidates.length)
  const avgBodyDl = corpusIndex !== undefined ? corpusIndex.avgBodyDl : Math.max(1, totalBodyDl / candidates.length)
  const qIdfWeights = new Float64Array(qLen)
  for (let qi = 0; qi < qLen; qi += 1) {
    const df = Math.min(activeTotal, qDfs[qi] ?? 1)
    qIdfWeights[qi] = (qWeightFactors[qi] ?? 0) * Math.log(1 + Math.max(0.05, (activeTotal - df + 0.5) / (df + 0.5)))
  }
  const exactCompoundTokens = queryPlan.exactCompounds.map(cid => ({ cid, tToken: hexEncodeTerm('t', cid) }))
  const scored: Array<{ readonly chunkId: string; readonly score: number }> = []
  const exactScored: Array<{ readonly chunkId: string; readonly score: number }> = []

  for (const candidate of candidates) {
    const { chunk } = candidate
    const pathLenNorm = 1 - BM25F_B_PATH + BM25F_B_PATH * (Math.max(1, chunk.pathStats.dl) / avgPathDl)
    const secLenNorm = 1 - BM25F_B_SECTION + BM25F_B_SECTION * (Math.max(1, chunk.sectionStats.dl) / avgSectionDl)
    const bodyLenNorm = 1 - BM25F_B_BODY + BM25F_B_BODY * (Math.max(1, chunk.bodyStats.dl) / avgBodyDl)
    let score = 0
    for (let m = 0; m < candidate.matchQi.length; m += 1) {
      const qi = candidate.matchQi[m]
      const pTf = candidate.matchPTf[m]
      const sTf = candidate.matchSTf[m]
      const bTf = candidate.matchBTf[m]
      if (qi === undefined || pTf === undefined || sTf === undefined || bTf === undefined) continue
      const pseudoTf = (pTf > 0 ? BM25F_WEIGHT_PATH * (pTf / pathLenNorm) : 0)
        + (sTf > 0 ? BM25F_WEIGHT_SECTION * (sTf / secLenNorm) : 0)
        + (bTf > 0 ? BM25F_WEIGHT_BODY * (bTf / bodyLenNorm) : 0)
      if (pseudoTf > 0) score += (qIdfWeights[qi] ?? 0) * ((pseudoTf * (BM25F_K1 + 1)) / (pseudoTf + BM25F_K1))
    }
    if (corpusIndex === undefined && candidate.ftsBm25 > 0) score += 0.25 * Math.min(20, candidate.ftsBm25)

    let exactScore = 0
    if (queryPlan.queryConcepts.length > 1) {
      let matchedConcepts = 0
      for (const variants of queryPlan.queryConcepts) {
        if (variants.some(v => chunk.pathStemLower.includes(v) || chunk.sectionLower.includes(v) || chunk.bodyLower.includes(v))) {
          matchedConcepts += 1
        }
      }
      score *= 0.4 + 0.6 * (matchedConcepts / queryPlan.queryConcepts.length)
      if (matchedConcepts === queryPlan.queryConcepts.length) exactScore += 2.2
    }
    if (queryPlan.normalizedQuery.length >= 2) {
      const phraseBonus = chunk.pathStemLower.includes(queryPlan.normalizedQuery) ? 4.5
        : chunk.sectionLower.includes(queryPlan.normalizedQuery) ? 3.0
          : chunk.bodyLower.includes(queryPlan.normalizedQuery) ? 1.8 : 0
      score += phraseBonus
      exactScore += phraseBonus
    }
    if (exactCompoundTokens.length > 0) {
      let matchedCompounds = 0
      let fieldScore = 0
      for (const { cid, tToken } of exactCompoundTokens) {
        if (chunk.pathStats.tf.has(tToken) || hasBoundaryTokenMatch(chunk.pathStemLower, cid)) {
          matchedCompounds += 1
          fieldScore += 4.5
        } else if (chunk.sectionStats.tf.has(tToken) || hasBoundaryTokenMatch(chunk.sectionLower, cid)) {
          matchedCompounds += 1
          fieldScore += 3.2
        } else if (chunk.bodyStats.tf.has(tToken) || hasBoundaryTokenMatch(chunk.bodyLower, cid)) {
          matchedCompounds += 1
          fieldScore += 2.2
        }
      }
      if (matchedCompounds > 0) {
        const n = exactCompoundTokens.length
        const boost = (fieldScore / n) * (matchedCompounds / n) + (matchedCompounds === n ? 2.5 : 0)
        score += boost
        exactScore += boost
      } else {
        score *= 0.25
      }
    }
    if (queryPlan.orderedTerms.length >= 2) {
      if (hasOrderedProximity(chunk.sectionLower, queryPlan.orderedTerms)) score += 1.6
      else if (hasOrderedProximity(chunk.bodyLower, queryPlan.orderedTerms)) score += 1.1
    }
    if (chunk.isToc) {
      if (queryPlan.isTocIntent) {
        score *= 1.8
        exactScore *= 1.5
      } else {
        score *= 0.15
        exactScore = 0
      }
    }
    if (score > 0) scored.push({ chunkId: chunk.row.chunkId, score })
    if (exactScore > 0) exactScored.push({ chunkId: chunk.row.chunkId, score: exactScore })
  }

  const byScoreDesc = (a: { readonly chunkId: string; readonly score: number }, b: { readonly chunkId: string; readonly score: number }) =>
    b.score - a.score || a.chunkId.localeCompare(b.chunkId)
  return {
    lexicalRanked: selectOversampledLane(scored.sort(byScoreDesc), oversample, limit, activeDocIds.size, diversityMetaByChunkId),
    exactRanked: selectOversampledLane(exactScored.sort(byScoreDesc), oversample, limit, activeDocIds.size, diversityMetaByChunkId),
  }
}
