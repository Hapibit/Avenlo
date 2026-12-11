/**
 * Adapted from CodfishYao/dsh-knowledge-base-local 1.2.6, commit
 * e98ccfc3ff9113f2dc686ff6eeec408331c466ee (MIT), src/store.js::KnowledgeStore.search
 * and src/embedding.js::queryVectorFor.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/codfish/search
 */

import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import {
  expandBilingualEngineeringSynonyms,
  extractCompoundIdentifiers,
  isStructuralTocChunk,
  isTocQuery,
} from '../bm25.ts'
import type { CodfishSearchResult, SqliteKnowledgeHit } from './index.ts'
import { bm25, type CorpusStats, cosine, hashVector, normalizeVector, termFrequency, terms } from './tokenize.ts'

function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve)
  })
}

// Scoring defaults from Codfish 1.2.6 settings.js.
const HASH_DIMENSION = 1024
const VECTOR_WEIGHT = 0.55
const LEXICAL_WEIGHT = 0.45
const MIN_SCORE = 0.0001
const SCORE_YIELD_BATCH = 64

/** Raised inside a SQLite worker task when its caller signals cooperative cancellation via `SharedArrayBuffer`. */
export class WorkerTaskAbortedError extends Error {
  constructor(message = 'knowledge: SQLite 工作线程任务已取消。', options?: ErrorOptions) {
    super(message, options)
    this.name = 'WorkerTaskAbortedError'
  }
}

function createCancelView(cancelBuffer?: SharedArrayBuffer): Int32Array | undefined {
  return cancelBuffer === undefined ? undefined : new Int32Array(cancelBuffer)
}

function throwIfCancelled(cancelView?: Int32Array): void {
  if (cancelView !== undefined && Atomics.load(cancelView, 0) !== 0) {
    throw new WorkerTaskAbortedError()
  }
}

/**
 * Throw {@link WorkerTaskAbortedError} when the shared 4-byte cancellation slot is non-zero.
 * @param cancelBuffer - Optional `SharedArrayBuffer` shared between Host and worker thread.
 */
export function throwIfWorkerAborted(cancelBuffer?: SharedArrayBuffer): void {
  throwIfCancelled(createCancelView(cancelBuffer))
}

function readStats(db: DatabaseSync, workspaceKey: string, cancelView?: Int32Array): CorpusStats {
  throwIfCancelled(cancelView)
  const size = db.prepare(`
    SELECT count(*) AS total, avg(unique_terms) AS average FROM codfish_chunks WHERE workspace_key = ?
  `).get(workspaceKey)
  const df = new Map<string, number>()
  const rows = db.prepare('SELECT term, document_count FROM codfish_document_frequency WHERE workspace_key = ?')
    .iterate(workspaceKey)
  let scanned = 0
  for (const row of rows) {
    if (scanned > 0 && scanned % SCORE_YIELD_BATCH === 0) throwIfCancelled(cancelView)
    scanned += 1
    if (typeof row.term !== 'string' || typeof row.document_count !== 'number') {
      throw new Error('knowledge: Codfish 词频索引损坏。')
    }
    df.set(row.term, row.document_count)
  }
  return {
    df,
    total: typeof size?.total === 'number' ? size.total : 0,
    avgdl: typeof size?.average === 'number' ? Math.max(1, size.average) : 1,
  }
}

function parseFrequencies(json: string): Map<string, number> {
  const parsed: unknown = JSON.parse(json)
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('knowledge: Codfish 词频索引损坏。')
  }
  const tf = new Map<string, number>()
  for (const [term, count] of Object.entries(parsed)) {
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count <= 0) {
      throw new Error('knowledge: Codfish 词频索引损坏。')
    }
    tf.set(term, count)
  }
  return tf
}

function readModelVector(blob: Uint8Array): Float32Array {
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength)
  const vector = new Float32Array(blob.byteLength / Float32Array.BYTES_PER_ELEMENT)
  for (let index = 0; index < vector.length; index++) {
    vector[index] = view.getFloat32(index * Float32Array.BYTES_PER_ELEMENT, true)
  }
  return vector
}

interface PreparedSearch {
  readonly queryTerms: readonly string[]
  readonly synonymTerms: readonly string[]
  readonly compoundIds: readonly string[]
  readonly tocRequested: boolean
  readonly stats: CorpusStats
  readonly localQuery: Float32Array
  readonly denseQuery: Float32Array
  readonly rows: IterableIterator<Record<string, SQLOutputValue>>
}

function prepareCodfishSearch(
  db: DatabaseSync,
  workspaceKey: string,
  query: string,
  pathPrefix: string | undefined,
  queryVector: readonly number[] | undefined,
  cancelView?: Int32Array,
): PreparedSearch {
  const normalizedQuery = query.normalize('NFKC')
  const queryTerms = terms(normalizedQuery)
  const synonymPhrases = expandBilingualEngineeringSynonyms(normalizedQuery)
  const synonymTerms = [...new Set(synonymPhrases.flatMap(phrase => terms(phrase)))].filter(
    term => !queryTerms.includes(term),
  )
  const compoundIds = extractCompoundIdentifiers(normalizedQuery)
  const tocRequested = isTocQuery(normalizedQuery)
  const allMatchTerms = [...new Set([...queryTerms, ...synonymTerms])]
  const stats = readStats(db, workspaceKey, cancelView)
  throwIfCancelled(cancelView)
  const localQuery = hashVector(termFrequency(queryTerms), HASH_DIMENSION, stats)
  const denseQuery = Float32Array.from(queryVector ?? [])
  const denseBytes = denseQuery.length <= 4096 && normalizeVector(denseQuery) ? denseQuery.byteLength : 0
  const prefix = pathPrefix || null
  const rows = db.prepare(`
    WITH options (workspace_key, prefix, directory, query, dense_bytes, terms) AS (VALUES (?, ?, ?, ?, ?, ?)),
    matches AS (
      SELECT source_path, source_sha, chunk_number, heading, body, term_frequency, unique_terms,
        instr(heading, query) AS heading_match, instr(title, query) AS title_match, instr(body, query) AS body_match,
        CASE WHEN length(model_vector) = dense_bytes THEN model_vector END AS matching_vector,
        EXISTS (SELECT 1 FROM json_each(term_frequency) WHERE key IN (SELECT value FROM json_each(terms))) AS term_match
      FROM options JOIN codfish_chunks USING (workspace_key)
      WHERE prefix IS NULL OR source_path = prefix OR substr(source_path, 1, length(directory)) = directory
    )
    SELECT * FROM matches WHERE term_match OR heading_match OR title_match OR body_match OR matching_vector IS NOT NULL
  `).iterate(workspaceKey, prefix, `${prefix ?? ''}/`, query, denseBytes, JSON.stringify(allMatchTerms))
  return { queryTerms, synonymTerms, compoundIds, tocRequested, stats, localQuery, denseQuery, rows }
}

function scoreCandidateRow(
  row: Record<string, SQLOutputValue>,
  prepared: PreparedSearch,
): { readonly hit: SqliteKnowledgeHit; readonly lexical: boolean; readonly vector: boolean } | undefined {
  if (typeof row.source_path !== 'string' || typeof row.source_sha !== 'string' || typeof row.chunk_number !== 'number'
    || typeof row.term_frequency !== 'string' || typeof row.unique_terms !== 'number') {
    throw new Error('knowledge: Codfish 分块索引损坏。')
  }
  const boost = (row.heading_match ? 0.12 : 0) + (row.title_match ? 0.1 : 0) + (row.body_match ? 0.08 : 0)
  let lexicalRaw = 0
  let hashedCosine = 0
  let compoundBonus = 0
  if (row.term_match) {
    const frequencies = parseFrequencies(row.term_frequency)
    lexicalRaw = bm25(frequencies, prepared.queryTerms, prepared.stats, row.unique_terms)
    if (prepared.synonymTerms.length > 0) {
      lexicalRaw += 0.45 * bm25(frequencies, prepared.synonymTerms, prepared.stats, row.unique_terms)
    }
    if (prepared.compoundIds.length > 0) {
      const matched = prepared.compoundIds.filter(cid => frequencies.has(cid)).length
      if (matched > 0) {
        compoundBonus = 0.15 * (matched / prepared.compoundIds.length)
      }
    }
    // Require a shared term before admitting a local hash score. Hash buckets may collide.
    if (row.matching_vector === null) {
      hashedCosine = Math.max(0, cosine(hashVector(frequencies, HASH_DIMENSION, prepared.stats), prepared.localQuery))
    }
  }
  const lexical = lexicalRaw / (lexicalRaw + 6)
  const dense = row.matching_vector instanceof Uint8Array
    ? Math.max(0, cosine(readModelVector(row.matching_vector), prepared.denseQuery))
    : 0
  let score = VECTOR_WEIGHT * (dense + hashedCosine) + LEXICAL_WEIGHT * lexical + boost + compoundBonus
  if (
    !prepared.tocRequested
    && typeof row.body === 'string'
    && isStructuralTocChunk(typeof row.heading === 'string' ? row.heading : undefined, row.body)
  ) {
    score *= 0.2
  }
  if (!Number.isFinite(score) || score <= MIN_SCORE) return undefined
  return {
    hit: { path: row.source_path, sha256: row.source_sha, index: row.chunk_number, score },
    lexical: lexicalRaw > 0 || boost > 0,
    vector: dense > MIN_SCORE,
  }
}

function finalizeCodfishSearch(
  hits: SqliteKnowledgeHit[],
  limit: number,
  lexicalMatches: boolean,
  vectorMatches: boolean,
): CodfishSearchResult {
  hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.index - b.index)
  return {
    hits: hits.slice(0, limit),
    total: hits.length,
    retrievalMode: vectorMatches ? (lexicalMatches ? 'hybrid' : 'vector') : 'lexical',
  }
}

/**
 * Apply Codfish 1.2.6 BM25, hashed cosine, and title/heading/body boosts synchronously.
 * @param db - Read transaction opened at the committed workspace revision.
 * @param workspaceKey - Owner of this workspace index.
 * @param query - Nonempty, normalized lowercase query text.
 * @param limit - Maximum number of returned chunks.
 * @param pathPrefix - Literal file or directory restriction; undefined searches the whole workspace.
 * @param queryVector - Optional dense local model query vector. No dense lane runs when absent.
 * @param cancelBuffer - Optional shared 4-byte cancellation slot checked before and during SQLite scans.
 * @returns Source ranks, total before limiting, and the contributing retrieval lanes.
 */
export function rankCodfishChunks(
  db: DatabaseSync,
  workspaceKey: string,
  query: string,
  limit: number,
  pathPrefix: string | undefined,
  queryVector: readonly number[] | undefined,
  cancelBuffer?: SharedArrayBuffer,
): CodfishSearchResult {
  const cancelView = createCancelView(cancelBuffer)
  throwIfCancelled(cancelView)
  const prepared = prepareCodfishSearch(db, workspaceKey, query, pathPrefix, queryVector, cancelView)
  throwIfCancelled(cancelView)
  const hits: SqliteKnowledgeHit[] = []
  let lexicalMatches = false
  let vectorMatches = false
  let scanned = 0
  for (const row of prepared.rows) {
    if (scanned > 0 && scanned % SCORE_YIELD_BATCH === 0) throwIfCancelled(cancelView)
    scanned += 1
    const scored = scoreCandidateRow(row, prepared)
    if (scored === undefined) continue
    lexicalMatches ||= scored.lexical
    vectorMatches ||= scored.vector
    hits.push(scored.hit)
  }
  return finalizeCodfishSearch(hits, limit, lexicalMatches, vectorMatches)
}

/**
 * Non-blocking variant of {@link rankCodfishChunks} that yields to the event loop between candidate slices.
 * @param db - Read transaction opened at the committed workspace revision.
 * @param workspaceKey - Owner of this workspace index.
 * @param query - Nonempty, normalized lowercase query text.
 * @param limit - Maximum number of returned chunks.
 * @param pathPrefix - Literal file or directory restriction; undefined searches the whole workspace.
 * @param queryVector - Optional dense local model query vector.
 * @param cancelBuffer - Optional shared 4-byte cancellation slot checked before and during SQLite scans.
 * @returns Source ranks, total before limiting, and the contributing retrieval lanes.
 */
export async function rankCodfishChunksAsync(
  db: DatabaseSync,
  workspaceKey: string,
  query: string,
  limit: number,
  pathPrefix: string | undefined,
  queryVector: readonly number[] | undefined,
  cancelBuffer?: SharedArrayBuffer,
): Promise<CodfishSearchResult> {
  const cancelView = createCancelView(cancelBuffer)
  throwIfCancelled(cancelView)
  const prepared = prepareCodfishSearch(db, workspaceKey, query, pathPrefix, queryVector, cancelView)
  throwIfCancelled(cancelView)
  const hits: SqliteKnowledgeHit[] = []
  let lexicalMatches = false
  let vectorMatches = false
  let scanned = 0
  for (const row of prepared.rows) {
    if (scanned > 0 && scanned % SCORE_YIELD_BATCH === 0) throwIfCancelled(cancelView)
    const scored = scoreCandidateRow(row, prepared)
    if (scored !== undefined) {
      lexicalMatches ||= scored.lexical
      vectorMatches ||= scored.vector
      hits.push(scored.hit)
    }
    scanned += 1
    if (scanned % SCORE_YIELD_BATCH === 0) await yieldToEventLoop()
  }
  return finalizeCodfishSearch(hits, limit, lexicalMatches, vectorMatches)
}
