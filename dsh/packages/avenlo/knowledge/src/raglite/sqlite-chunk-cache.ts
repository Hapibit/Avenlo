/**
 * Decoded chunk LRU cache, in-memory corpus postings index, excerpt builder, and adjacent neighbor collector.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/raglite/sqlite-chunk-cache
 */

import type { DatabaseSync } from 'node:sqlite'
import { isStructuralTocChunk, isTocQuery } from '../bm25.ts'
import { pickDefined } from '../shared/utils.ts'
import type { KnowledgeSearchHit } from '../types.ts'
import {
  BACKWARD_REFERENCE,
  COMPOUND_QUERY,
  fastLowerNfkc,
  FORWARD_REFERENCE,
  parseFormat,
  stripPathBasenameStem,
} from './query-encoding.ts'
import { prepareCached } from './sqlite-pool-schema.ts'
import {
  CACHE_COLS,
  type CachedRagliteChunk,
  CHUNK_DOC_JOIN,
  type ChunkBuildMemo,
  type DbSnapshotMeta,
  type FieldTokenStats,
  LOCATED_COLS,
  type LocatedRow,
  MAX_CHUNK_CACHE_BYTES,
  MAX_LEXICAL_CORPUS_CHUNKS,
  type OpenRagliteDatabase,
  type RagliteChunkCache,
  type RagliteCorpusIndex,
} from './sqlite-types.ts'

const MAX_RERANK_CANDIDATE_CHARS = 1_800
const MAX_SUPPORTING_ITEMS = 2
const MAX_SUPPORTING_CONTEXT_CHARS = 1_200

const SQL_SELECT_NEIGHBOR_CHUNK = `SELECT ${LOCATED_COLS} ${CHUNK_DOC_JOIN} WHERE c.doc_id = ? AND c.chunk_index = ?`
const SQL_SELECT_PARENT_SECTION_CHUNK =
  `SELECT ${LOCATED_COLS} ${CHUNK_DOC_JOIN} WHERE c.doc_id = ? AND c.section = ? AND c.chunk_index < ? ORDER BY c.chunk_index ASC LIMIT 1`
const SQL_GROUP_CHUNK_COUNTS = 'SELECT doc_id, COUNT(*) AS total FROM raglite_chunks GROUP BY doc_id'
const SQL_SELECT_ALL_CACHE_CHUNKS = `SELECT ${CACHE_COLS} ${CHUNK_DOC_JOIN} ORDER BY c.doc_id ASC, c.chunk_index ASC`

const EMPTY_TF_MAP: ReadonlyMap<string, number> = new Map()

/**
 * Parse a raw SQLite row containing `LOCATED_COLS` into a validated `LocatedRow`.
 * @param raw - Raw SQLite row record.
 * @returns Validated chunk row, or `undefined` when required columns are malformed.
 */
export function parseLocatedRow(raw: Record<string, unknown>): LocatedRow | undefined {
  const format = parseFormat(raw.format)
  if (typeof raw.chunk_id !== 'string' || typeof raw.doc_id !== 'string' || typeof raw.chunk_index !== 'number'
    || typeof raw.path !== 'string' || typeof raw.sha256 !== 'string' || format === undefined || typeof raw.body !== 'string') {
    return undefined
  }
  return {
    chunkId: raw.chunk_id,
    docId: raw.doc_id,
    chunkIndex: raw.chunk_index,
    path: raw.path,
    sha256: raw.sha256,
    format,
    section: typeof raw.section === 'string' ? raw.section : null,
    tableHeader: typeof raw.table_header === 'string' ? raw.table_header : null,
    body: raw.body,
    page: typeof raw.page === 'number' ? raw.page : null,
    startLine: typeof raw.start_line === 'number' ? raw.start_line : null,
    endLine: typeof raw.end_line === 'number' ? raw.end_line : null,
  }
}

/**
 * Build a UTF-16 surrogate-safe bounded snippet centered near the earliest highlighted query term.
 * @param body - Full chunk body text.
 * @param highlightTerms - Normalized lowercase query terms used to anchor the excerpt window.
 * @param precomputedBodyLower - Optional cached NFKC-lowercased body text.
 * @returns Bounded excerpt string with leading/trailing ellipsis when truncated.
 */
function buildExcerpt(body: string, highlightTerms: readonly string[], precomputedBodyLower?: string): string {
  const maxChars = 500
  if (body.length <= maxChars) return body
  const normalized = precomputedBodyLower ?? fastLowerNfkc(body)
  let earliest = -1
  for (const minLen of [3, 2]) {
    for (const term of highlightTerms) {
      if (Array.from(term).length < minLen) continue
      const pos = normalized.indexOf(term)
      if (pos >= 0) {
        earliest = pos
        break
      }
    }
    if (earliest !== -1) break
  }
  if (earliest === -1) {
    for (const term of highlightTerms) {
      if (Array.from(term).length !== 1) continue
      const pos = normalized.indexOf(term)
      if (pos >= 0 && (earliest === -1 || pos < earliest)) earliest = pos
    }
  }
  let start = Math.max(0, (earliest >= 0 ? earliest : 0) - 100)
  if (start > 0 && /[\uDC00-\uDFFF]/u.test(body.charAt(start))) start -= 1
  let end = Math.min(body.length, start + maxChars)
  if (end < body.length && /[\uDC00-\uDFFF]/u.test(body.charAt(end))) end -= 1
  return `${start > 0 ? '…' : ''}${body.slice(start, end)}${end < body.length ? '…' : ''}`
}

/**
 * Convert a located SQLite chunk row and rank score into a public `KnowledgeSearchHit`.
 * @param row - Located chunk row.
 * @param score - Relevance score to round to 4 decimal places.
 * @param highlightTerms - Normalized query terms for excerpt anchoring.
 * @param precomputedBodyLower - Optional cached lowercase body text.
 * @returns Public knowledge search hit payload.
 */
export function toSearchHit(
  row: LocatedRow,
  score: number,
  highlightTerms: readonly string[],
  precomputedBodyLower?: string,
): KnowledgeSearchHit {
  return {
    path: row.path,
    sha256: row.sha256,
    format: row.format,
    score: score > 0 ? Math.max(0.0001, Math.round(score * 10_000) / 10_000) : 0,
    snippet: buildExcerpt(row.body, highlightTerms, precomputedBodyLower),
    ...pickDefined({
      section: row.section ?? undefined,
      tableHeader: row.tableHeader ?? undefined,
      page: row.page ?? undefined,
      startLine: row.startLine ?? undefined,
      endLine: row.endLine ?? undefined,
    }),
  }
}

/**
 * Assemble a surrogate-safe bounded passage combining section, table header, and chunk body for reranking.
 * @param row - Located chunk row.
 * @returns Passage string capped at `1,800` UTF-16 code units.
 */
export function buildRerankPassage(row: LocatedRow): string {
  const joined = [row.section, row.tableHeader, row.body]
    .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
    .join('\n')
  if (joined.length <= MAX_RERANK_CANDIDATE_CHARS) return joined
  let end = MAX_RERANK_CANDIDATE_CHARS
  if (/[\uDC00-\uDFFF]/u.test(joined.charAt(end))) end -= 1
  return joined.slice(0, end)
}

function physicallyAdjacent(before: LocatedRow, after: LocatedRow): boolean {
  if (before.page !== null || after.page !== null) {
    return before.page !== null && after.page !== null && after.page - before.page >= 0 && after.page - before.page <= 1
  }
  if (before.format === 'xlsx' && before.section !== after.section) return false
  return before.endLine === null || after.startLine === null || after.startLine <= before.endLine + 1
}

/**
 * Collect up to two physically adjacent or parent-section supporting chunks for the top anchor hits.
 * @param db - Open SQLite connection.
 * @param anchorRows - Top-ranked anchor rows to expand around.
 * @param excludedChunkIds - Chunk IDs already returned as primary hits.
 * @param query - Original user query text.
 * @param highlightTerms - Normalized highlight terms for excerpt creation.
 * @param precomputedTocRequested - Optional cached TOC-query intent flag.
 * @param chunkCache - Optional per-database decoded chunk cache to avoid SQLite round-trips.
 * @returns Up to two bounded supporting hits.
 */
export function collectSupportingNeighbors(
  db: DatabaseSync,
  anchorRows: readonly LocatedRow[],
  excludedChunkIds: ReadonlySet<string>,
  query: string,
  highlightTerms: readonly string[],
  precomputedTocRequested?: boolean,
  chunkCache?: RagliteChunkCache,
): KnowledgeSearchHit[] {
  if (anchorRows.length === 0) return []
  const compound = COMPOUND_QUERY.test(query)
  const tocRequested = precomputedTocRequested ?? isTocQuery(query)
  const seen = new Set(excludedChunkIds)
  const supportingHits: KnowledgeSearchHit[] = []
  let usedContextChars = 0
  const byDocChunks = chunkCache?.corpusIndex?.byDocChunks
  const neighborStmt = byDocChunks === undefined ? prepareCached(db, SQL_SELECT_NEIGHBOR_CHUNK) : undefined
  const parentStmt = byDocChunks === undefined ? prepareCached(db, SQL_SELECT_PARENT_SECTION_CHUNK) : undefined

  const tryAcceptNeighbor = (candidate: LocatedRow): boolean => {
    if (supportingHits.length >= MAX_SUPPORTING_ITEMS || seen.has(candidate.chunkId)) return false
    const cached = chunkCache?.byId.get(candidate.chunkId)
    if (!tocRequested && (cached?.isToc ?? isStructuralTocChunk(candidate.section, candidate.body))) return false
    const hit = { ...toSearchHit(candidate, 0, highlightTerms, cached?.bodyLower), score: 0 }
    if (supportingHits.length > 0 && usedContextChars + hit.snippet.length > MAX_SUPPORTING_CONTEXT_CHARS) return false
    seen.add(candidate.chunkId)
    supportingHits.push(hit)
    usedContextChars += hit.snippet.length
    return true
  }

  for (const anchor of anchorRows.slice(0, 2)) {
    const docChunks = byDocChunks?.get(anchor.docId)
    const offsets: number[] = []
    if (compound || FORWARD_REFERENCE.test(anchor.body)) offsets.push(1)
    if (compound || BACKWARD_REFERENCE.test(anchor.body)) offsets.push(-1)
    for (const offset of offsets) {
      const targetIndex = anchor.chunkIndex + offset
      const neighbor = docChunks !== undefined
        ? docChunks.find(c => c.row.chunkIndex === targetIndex)?.row
        : (() => {
          const raw = neighborStmt?.get(anchor.docId, targetIndex)
          return raw === undefined ? undefined : parseLocatedRow(raw)
        })()
      if (neighbor === undefined || seen.has(neighbor.chunkId)) continue
      const [before, after] = offset > 0 ? [anchor, neighbor] : [neighbor, anchor]
      if (!physicallyAdjacent(before, after)) continue
      tryAcceptNeighbor(neighbor)
      if (supportingHits.length >= MAX_SUPPORTING_ITEMS) break
    }
    if (supportingHits.length < MAX_SUPPORTING_ITEMS && anchor.section !== null && anchor.section.includes(' > ')) {
      let currentSection = anchor.section
      while (supportingHits.length < MAX_SUPPORTING_ITEMS) {
        const sepIdx = currentSection.lastIndexOf(' > ')
        if (sepIdx <= 0) break
        const parentSection = currentSection.slice(0, sepIdx)
        const parentRow = docChunks !== undefined
          ? docChunks.find(c => c.row.chunkIndex < anchor.chunkIndex && c.row.section === parentSection)?.row
          : (() => {
            const raw = parentStmt?.get(anchor.docId, parentSection, anchor.chunkIndex)
            return raw === undefined ? undefined : parseLocatedRow(raw)
          })()
        if (parentRow !== undefined) tryAcceptNeighbor(parentRow)
        currentSection = parentSection
      }
    }
    if (supportingHits.length >= MAX_SUPPORTING_ITEMS) break
  }
  return supportingHits
}

function buildFieldTokenStats(encoded: string): FieldTokenStats {
  const len = encoded.length
  if (len === 0) return { dl: 0, tf: EMPTY_TF_MAP }
  const tf = new Map<string, number>()
  let dl = 0
  let pos = 0
  while (pos < len) {
    const spaceIdx = encoded.indexOf(' ', pos)
    const end = spaceIdx === -1 ? len : spaceIdx
    if (end > pos) {
      dl += 1
      const token = encoded.slice(pos, end)
      tf.set(token, (tf.get(token) ?? 0) + 1)
    }
    if (spaceIdx === -1) break
    pos = spaceIdx + 1
  }
  return { dl, tf }
}

function resolveCachedFieldStats(
  memoMap: Map<string, { readonly textLower: string; readonly stats: FieldTokenStats }> | undefined,
  key: string,
  rawText: string,
  encodedTokens: string,
): { readonly textLower: string; readonly stats: FieldTokenStats } {
  const cached = memoMap?.get(key)
  if (cached !== undefined) return cached
  const computed = { textLower: rawText === '' ? '' : fastLowerNfkc(rawText), stats: buildFieldTokenStats(encodedTokens) }
  memoMap?.set(key, computed)
  return computed
}

/**
 * Decode a raw `CACHE_COLS` SQLite row into a `CachedRagliteChunk` with normalized fields and BM25F stats.
 * @param raw - Raw SQLite row record.
 * @param memo - Optional per-batch memo tables avoiding redundant path/section tokenization.
 * @returns Cached chunk entry, or `undefined` when required columns are missing.
 */
export function buildCachedRagliteChunk(raw: Record<string, unknown>, memo?: ChunkBuildMemo): CachedRagliteChunk | undefined {
  if (typeof raw.rid !== 'number') return undefined
  const row = parseLocatedRow(raw)
  if (row === undefined || typeof raw.path_tokens !== 'string'
    || typeof raw.section_tokens !== 'string' || typeof raw.search_tokens !== 'string') {
    return undefined
  }
  const pathMeta = resolveCachedFieldStats(
    memo?.pathStats, `${row.path}\0${raw.path_tokens}`, stripPathBasenameStem(row.path), raw.path_tokens,
  )
  const sectionMeta = resolveCachedFieldStats(
    memo?.sectionStats, `${row.section ?? ''}\0${raw.section_tokens}`, row.section ?? '', raw.section_tokens,
  )
  const bodyStats = buildFieldTokenStats(raw.search_tokens)
  return {
    rid: raw.rid,
    row,
    pathStemLower: pathMeta.textLower,
    sectionLower: sectionMeta.textLower,
    bodyLower: fastLowerNfkc(row.body),
    isToc: isStructuralTocChunk(row.section, row.body),
    pathStats: pathMeta.stats,
    sectionStats: sectionMeta.stats,
    bodyStats,
    diversityMeta: { docId: row.docId, body: row.body },
    estimatedBytes: Math.max(512, (row.body.length + raw.search_tokens.length + row.path.length) * 4 + bodyStats.tf.size * 48),
  }
}

/**
 * Insert or refresh a decoded chunk inside the bounded LRU `RagliteChunkCache`.
 * @param cache - Target per-database chunk cache.
 * @param chunk - Decoded chunk entry to store.
 */
export function storeChunkInCache(cache: RagliteChunkCache, chunk: CachedRagliteChunk): void {
  if (chunk.estimatedBytes > MAX_CHUNK_CACHE_BYTES) return
  const existing = cache.byRid.get(chunk.rid)
  if (existing !== undefined) {
    cache.bytes = Math.max(0, cache.bytes - existing.estimatedBytes)
    cache.byRid.delete(chunk.rid)
    cache.byId.delete(existing.row.chunkId)
  }
  while (cache.bytes + chunk.estimatedBytes > MAX_CHUNK_CACHE_BYTES && cache.byRid.size > 0) {
    const oldest = cache.byRid.entries().next().value
    if (oldest === undefined) break
    cache.byRid.delete(oldest[0])
    cache.byId.delete(oldest[1].row.chunkId)
    cache.bytes = Math.max(0, cache.bytes - oldest[1].estimatedBytes)
  }
  cache.byRid.set(chunk.rid, chunk)
  cache.byId.set(chunk.row.chunkId, chunk)
  cache.bytes += chunk.estimatedBytes
}

/**
 * Reuse or allocate a fresh version-bound `RagliteChunkCache` on an open database handle.
 * @param handle - Open database handle, or `undefined` when unpooled.
 * @param dataVersion - Current SQLite `PRAGMA data_version`.
 * @param mutationSeq - Current worker-local mutation sequence counter.
 * @returns Validated chunk cache matching `(dataVersion, mutationSeq)`.
 */
export function getOrCreateChunkCache(
  handle: OpenRagliteDatabase | undefined,
  dataVersion: number,
  mutationSeq: number,
): RagliteChunkCache {
  const existing = handle?.chunkCache
  if (existing !== undefined && existing.dataVersion === dataVersion && existing.mutationSeq === mutationSeq) return existing
  const fresh: RagliteChunkCache = { dataVersion, mutationSeq, byRid: new Map(), byId: new Map(), bytes: 0 }
  if (handle !== undefined) handle.chunkCache = fresh
  return fresh
}

/**
 * Lazily build and attach the in-memory inverted postings index when corpus size fits within budget.
 * @param db - Open SQLite connection.
 * @param handle - Pooled database handle.
 * @param chunkCache - Version-validated per-database chunk cache.
 * @param totalDbChunks - Total chunk count currently stored in the database.
 * @returns In-memory corpus postings index, or `undefined` when oversized or empty.
 */
export function ensureCorpusIndex(
  db: DatabaseSync,
  handle: OpenRagliteDatabase | undefined,
  chunkCache: RagliteChunkCache,
  totalDbChunks: number,
): RagliteCorpusIndex | undefined {
  if (handle === undefined || totalDbChunks === 0 || totalDbChunks > MAX_LEXICAL_CORPUS_CHUNKS) return undefined
  if (chunkCache.corpusIndex !== undefined) return chunkCache.corpusIndex
  if (chunkCache.corpusOversized === true) return undefined

  const postings = new Map<string, CachedRagliteChunk[]>()
  const byDocChunks = new Map<string, CachedRagliteChunk[]>()
  let count = 0
  let totalDl = 0
  let totalPathDl = 0
  let totalSectionDl = 0
  let totalBodyDl = 0

  for (const raw of prepareCached(db, SQL_SELECT_ALL_CACHE_CHUNKS).all()) {
    if (typeof raw.rid !== 'number') continue
    let chunk = chunkCache.byRid.get(raw.rid)
    if (chunk === undefined) {
      chunk = buildCachedRagliteChunk(raw)
      if (chunk === undefined) continue
      if (chunkCache.bytes + chunk.estimatedBytes > MAX_CHUNK_CACHE_BYTES) {
        chunkCache.corpusOversized = true
        return undefined
      }
      storeChunkInCache(chunkCache, chunk)
    }
    count += 1
    totalPathDl += chunk.pathStats.dl
    totalSectionDl += chunk.sectionStats.dl
    totalBodyDl += chunk.bodyStats.dl
    totalDl += chunk.pathStats.dl + chunk.sectionStats.dl + chunk.bodyStats.dl
    let docList = byDocChunks.get(chunk.row.docId)
    if (docList === undefined) {
      docList = []
      byDocChunks.set(chunk.row.docId, docList)
    }
    docList.push(chunk)

    const pTf = chunk.pathStats.tf
    const sTf = chunk.sectionStats.tf
    const bTf = chunk.bodyStats.tf
    const indexPosting = (tok: string): void => {
      let list = postings.get(tok)
      if (list === undefined) {
        list = []
        postings.set(tok, list)
      }
      list.push(chunk)
    }
    for (const tok of pTf.keys()) indexPosting(tok)
    for (const tok of sTf.keys()) if (!pTf.has(tok)) indexPosting(tok)
    for (const tok of bTf.keys()) if (!pTf.has(tok) && !sTf.has(tok)) indexPosting(tok)
  }

  const denom = Math.max(1, count)
  const corpus: RagliteCorpusIndex = {
    totalChunks: count,
    avgTotalDl: Math.max(1, totalDl / denom),
    avgPathDl: Math.max(1, totalPathDl / denom),
    avgSectionDl: Math.max(1, totalSectionDl / denom),
    avgBodyDl: Math.max(1, totalBodyDl / denom),
    postings,
    byDocChunks,
  }
  chunkCache.corpusIndex = corpus
  return corpus
}

/**
 * Load or reuse per-document chunk counts and lazy embedding counts keyed to SQLite `data_version`.
 * @param db - Open SQLite connection.
 * @param handle - Optional pooled database handle storing cached snapshot metadata.
 * @param currentDataVersion - Current SQLite `PRAGMA data_version`.
 * @returns Snapshot metadata valid for `currentDataVersion`.
 */
export function loadSnapshotMeta(db: DatabaseSync, handle: OpenRagliteDatabase | undefined, currentDataVersion: number): DbSnapshotMeta {
  const existing = handle?.snapshotMeta
  if (existing !== undefined && existing.dataVersion === currentDataVersion) return existing
  const docChunkCounts = new Map<string, number>()
  for (const row of prepareCached(db, SQL_GROUP_CHUNK_COUNTS).all()) {
    if (typeof row.doc_id === 'string' && typeof row.total === 'number' && row.total > 0) docChunkCounts.set(row.doc_id, row.total)
  }
  const fresh: DbSnapshotMeta = { dataVersion: currentDataVersion, docChunkCounts, embeddingCounts: new Map() }
  if (handle !== undefined) handle.snapshotMeta = fresh
  return fresh
}
