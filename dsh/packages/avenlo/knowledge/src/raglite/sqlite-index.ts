/**
 * Cross-platform `node:sqlite` + BM25F FTS5 + dense vector + RRF index for RAGLite workspace revisions.
 * Eliminates external CPython/DuckDB subprocesses while preserving revision-scoped retrieval, v1->v2 migration, and adjacent support.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/raglite/sqlite-index
 */

import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { throwIfWorkerAborted, WorkerTaskAbortedError } from '../codfish/search.ts'
import { cosine, normalizeVector } from '../codfish/tokenize.ts'
import type { KnowledgeChunk, KnowledgeFileFormat, KnowledgeSearchHit } from '../types.ts'

const RAGLITE_APP_ID = 0x4156524c
/** Current monotonic SQLite user_version for the 3-column BM25F RAGLite schema. */
export const RAGLITE_SCHEMA_VERSION = 2
const MAX_VECTOR_CACHE_ENTRIES = 8
const MAX_VECTOR_CACHE_BYTES = 32 * 1024 * 1024
const MAX_PREPARED_STATEMENTS_PER_DB = 64
const MAX_TRACKED_COUNTER_PATHS = 64
const VECTOR_CANCEL_CHECK_INTERVAL = 512
const MAX_FTS_QUERY_TOKENS = 64
const MAX_RERANK_CANDIDATE_CHARS = 1_800

const BM25F_K1 = 1.2
const BM25F_WEIGHT_PATH = 3.0
const BM25F_WEIGHT_SECTION = 2.0
const BM25F_WEIGHT_BODY = 1.0
const BM25F_B_PATH = 0.2
const BM25F_B_SECTION = 0.3
const BM25F_B_BODY = 0.65

const HAN_RUN = /^[\p{Script_Extensions=Han}]+$/u
const RAW_TOKEN_PATTERN =
  /(?<![a-z0-9_])c\+\+|(?<![a-z0-9_])c#|(?<![a-z0-9_])\.net(?![a-z_])|[\p{Script_Extensions=Han}]+|[\p{L}\p{N}_]+/giu
const COMPOUND_QUERY = /例外|但书|分别|同时|以及|还需|还要|并且|一并|两种情况|\b(?:exception|exceptions|unless|both|and also)\b/iu
const FORWARD_REFERENCE = /下(?:一)?页|下一段|下段|\bnext (?:page|paragraph)\b/iu
const BACKWARD_REFERENCE = /上(?:一)?页|上一段|上段|\bprevious (?:page|paragraph)\b/iu
const VALID_FORMATS = new Set<KnowledgeFileFormat>(['pdf', 'docx', 'pptx', 'xlsx', 'csv', 'tsv', 'text'])

/** High-frequency Chinese function characters excluded from single-character `u<hex>` fallback tokens. */
export const STOP_HAN_CHARS: ReadonlySet<string> = new Set(
  Array.from('的了是在我有你他她它们这那个和与或都也就还把被让给向从到对为着过得地吗呢吧啊哦呀嘛什么怎哪谁几多少很太更最不没别'),
)

/** Exact logical path and content digest authorized by the owning workspace manifest. */
export interface RagliteRevisionRef {
  readonly path: string
  readonly sha256: string
}

/** Parsed chunks for a single immutable workspace document revision. */
export interface RagliteSourcePayload extends RagliteRevisionRef {
  readonly format: KnowledgeFileFormat
  readonly chunks: readonly KnowledgeChunk[]
}

/** Prepared vector segment bound to one chunk ordinal within a document revision. */
export interface RagliteEncodedSegment {
  readonly chunkIndex: number
  readonly segmentIndex: number
  readonly vector: readonly number[]
}

/** Worker payload for inserting or refreshing a document revision and optional embeddings. */
export interface RagliteReplaceWorkerRequest {
  readonly dbPath: string
  readonly source: RagliteSourcePayload
  readonly vectorModel?: string
  readonly segments?: readonly RagliteEncodedSegment[]
}

/** Candidate metadata returned alongside search hits when Host-side cross-encoder reranking is enabled. */
export interface RagliteRerankCandidate {
  readonly chunkId: string
  readonly rrfScore: number
  readonly rerankText: string
}

/** Worker payload for ranking active revisions with 3-field FTS5 BM25F, dense cosine, and RRF. */
export interface RagliteSearchWorkerRequest {
  readonly dbPath: string
  readonly query: string
  readonly active: readonly RagliteRevisionRef[]
  readonly limit: number
  readonly includeCandidates?: boolean
  readonly embedding?: {
    readonly modelKey: string
    readonly vector: readonly number[]
  }
  readonly cancelBuffer?: SharedArrayBuffer
}

/** Worker payload for re-assembling physically adjacent `supportingHits` after Host-side reranking. */
export interface RagliteNeighborsWorkerRequest {
  readonly dbPath: string
  readonly query: string
  readonly anchorChunkIds: readonly string[]
  readonly excludeChunkIds: readonly string[]
  readonly cancelBuffer?: SharedArrayBuffer
}

/** Worker payload for reclaiming a revoked revision from SQLite. */
export interface RagliteRemoveWorkerRequest {
  readonly dbPath: string
  readonly path: string
  readonly sha256: string
}

/** Ranked primary and supporting hits returned by the RAGLite SQLite worker. */
export interface RagliteWorkerSearchResult {
  readonly hits: readonly KnowledgeSearchHit[]
  readonly supportingHits?: readonly KnowledgeSearchHit[]
  readonly candidates?: readonly RagliteRerankCandidate[]
  readonly retrievalMode: 'lexical' | 'hybrid' | 'vector'
}

function sha256Text(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function isFormat(value: unknown): value is KnowledgeFileFormat {
  return typeof value === 'string' && VALID_FORMATS.has(value as KnowledgeFileFormat)
}

function hexEncodeTerm(prefix: 't' | 's' | 'u', raw: string): string {
  return `${prefix}${Buffer.from(raw, 'utf8').toString('hex')}`
}

function splitCompoundSubparts(rawWord: string): string[] {
  const underscoreSegments = rawWord
    .split('_')
    .map(seg => seg.toLowerCase())
    .filter(seg => seg.length > 0)
  const camelAndDigitExpanded = rawWord
    .replace(/_/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([A-Za-z])([0-9]+)/g, '$1 $2')
    .replace(/([0-9]+)([A-Za-z])/g, '$1 $2')
    .toLowerCase()
    .split(/\s+/)
    .filter(part => part.length > 0)
  const lowerWhole = rawWord.toLowerCase()
  const out: string[] = []
  const seen = new Set<string>()
  for (const part of [...underscoreSegments, ...camelAndDigitExpanded]) {
    if (part !== lowerWhole && !seen.has(part)) {
      seen.add(part)
      out.push(part)
    }
  }
  return out
}

/**
 * Extract the extensionless basename stem of a file path so directory prefixes and file extensions
 * do not pollute BM25F `path_tokens`.
 * @param filePath - Logical or workspace-relative file path.
 * @returns Basename without its trailing file extension.
 */
export function stripPathBasenameStem(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/').replace(/\/+$/g, '')
  const slashIdx = normalized.lastIndexOf('/')
  const base = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized
  const dotIdx = base.lastIndexOf('.')
  if (dotIdx > 0) {
    return base.slice(0, dotIdx)
  }
  return base
}

/**
 * Encode normalized index-side FTS5 tokens (`t<hex>` whole/bigram, `s<hex>` subword, `u<hex>` non-stop Han char).
 * @param value - Text of one field (`path` stem, `section + tableHeader`, or `body`).
 * @returns Space-delimited FTS5 token string compatible with `unicode61`.
 */
export function encodeRagliteIndexTokens(value: string): string {
  const normalized = value.normalize('NFKC')
  if (normalized.trim().length === 0) return ''
  const matches = normalized.match(RAW_TOKEN_PATTERN) ?? []
  const primaryTokens: string[] = []
  const pureStopBigrams: string[] = []

  for (const raw of matches) {
    const lower = raw.toLowerCase()
    if (lower === 'c++' || lower === 'c#') {
      primaryTokens.push(hexEncodeTerm('t', lower))
      continue
    }
    if (lower === '.net') {
      primaryTokens.push(hexEncodeTerm('t', '.net'))
      primaryTokens.push(hexEncodeTerm('s', 'net'))
      continue
    }
    if (HAN_RUN.test(raw)) {
      const chars = Array.from(raw)
      if (chars.length === 1) {
        const ch = chars[0]
        if (ch !== undefined) {
          primaryTokens.push(hexEncodeTerm('t', ch))
          if (!STOP_HAN_CHARS.has(ch)) {
            primaryTokens.push(hexEncodeTerm('u', ch))
          }
        }
      } else {
        for (let i = 0; i + 1 < chars.length; i++) {
          const first = chars[i] ?? ''
          const second = chars[i + 1] ?? ''
          const bigram = `${first}${second}`
          if (STOP_HAN_CHARS.has(first) && STOP_HAN_CHARS.has(second)) {
            pureStopBigrams.push(hexEncodeTerm('t', bigram))
          } else {
            primaryTokens.push(hexEncodeTerm('t', bigram))
          }
        }
        for (const ch of chars) {
          if (!STOP_HAN_CHARS.has(ch)) {
            primaryTokens.push(hexEncodeTerm('u', ch))
          }
        }
      }
      continue
    }
    primaryTokens.push(hexEncodeTerm('t', lower))
    for (const subpart of splitCompoundSubparts(raw)) {
      primaryTokens.push(hexEncodeTerm('s', subpart))
    }
  }

  const finalTokens = primaryTokens.length > 0 ? primaryTokens : pureStopBigrams
  return finalTokens.join(' ')
}

function encodePathTokens(filePath: string): string {
  return encodeRagliteIndexTokens(stripPathBasenameStem(filePath))
}

function encodeSectionTokens(section: string | null | undefined, tableHeader: string | null | undefined): string {
  const combined = [section, tableHeader]
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .join('\n')
  return encodeRagliteIndexTokens(combined)
}

interface RagliteQueryPlan {
  readonly weights: ReadonlyMap<string, number>
  readonly highlightTerms: readonly string[]
}

/**
 * Build weighted query-side FTS5 lookup tokens (`1.0` exact/bigram, `0.85` subword, `0.35` 1-char Han, `0.25` multi-char Han fallback).
 * @param query - Raw user or model query text.
 * @returns Deduplicated FTS5 token weights and plain-text highlight substrings.
 */
export function buildRagliteQueryPlan(query: string): RagliteQueryPlan {
  const normalized = query.normalize('NFKC')
  const matches = normalized.match(RAW_TOKEN_PATTERN) ?? []
  const primaryWeights = new Map<string, number>()
  const fallbackStopWeights = new Map<string, number>()
  const primaryHighlightSet = new Set<string>()
  const subwordHighlightSet = new Set<string>()
  const singleCharHighlightSet = new Set<string>()

  const upsertWeight = (target: Map<string, number>, token: string, weight: number): void => {
    const prev = target.get(token) ?? 0
    if (weight > prev) target.set(token, weight)
  }

  for (const raw of matches) {
    const lower = raw.toLowerCase()
    if (lower === 'c++' || lower === 'c#') {
      upsertWeight(primaryWeights, hexEncodeTerm('t', lower), 1.0)
      primaryHighlightSet.add(lower)
      continue
    }
    if (lower === '.net') {
      upsertWeight(primaryWeights, hexEncodeTerm('t', '.net'), 1.0)
      upsertWeight(primaryWeights, hexEncodeTerm('t', 'net'), 0.85)
      upsertWeight(primaryWeights, hexEncodeTerm('s', 'net'), 0.85)
      primaryHighlightSet.add('.net')
      subwordHighlightSet.add('net')
      continue
    }
    if (HAN_RUN.test(raw)) {
      const chars = Array.from(raw)
      if (chars.length === 1) {
        const ch = chars[0]
        if (ch !== undefined) {
          if (STOP_HAN_CHARS.has(ch)) {
            upsertWeight(fallbackStopWeights, hexEncodeTerm('t', ch), 0.25)
          } else {
            upsertWeight(primaryWeights, hexEncodeTerm('t', ch), 1.0)
            upsertWeight(primaryWeights, hexEncodeTerm('u', ch), 0.35)
            singleCharHighlightSet.add(ch)
          }
        }
      } else {
        for (let i = 0; i + 1 < chars.length; i++) {
          const first = chars[i] ?? ''
          const second = chars[i + 1] ?? ''
          const bigram = `${first}${second}`
          if (STOP_HAN_CHARS.has(first) && STOP_HAN_CHARS.has(second)) {
            upsertWeight(fallbackStopWeights, hexEncodeTerm('t', bigram), 0.25)
          } else {
            upsertWeight(primaryWeights, hexEncodeTerm('t', bigram), 1.0)
            primaryHighlightSet.add(bigram)
          }
        }
        for (const ch of chars) {
          if (!STOP_HAN_CHARS.has(ch)) {
            upsertWeight(primaryWeights, hexEncodeTerm('u', ch), 0.25)
            singleCharHighlightSet.add(ch)
          }
        }
      }
      continue
    }
    upsertWeight(primaryWeights, hexEncodeTerm('t', lower), 1.0)
    upsertWeight(primaryWeights, hexEncodeTerm('s', lower), 0.85)
    primaryHighlightSet.add(lower)
    for (const subpart of splitCompoundSubparts(raw)) {
      upsertWeight(primaryWeights, hexEncodeTerm('t', subpart), 0.85)
      upsertWeight(primaryWeights, hexEncodeTerm('s', subpart), 0.85)
      if (subpart.length >= 2) subwordHighlightSet.add(subpart)
    }
  }

  const orderedHighlights = [
    ...primaryHighlightSet,
    ...[...subwordHighlightSet].filter(item => !primaryHighlightSet.has(item)),
    ...singleCharHighlightSet,
  ]

  const chosen = primaryWeights.size > 0 ? primaryWeights : fallbackStopWeights
  if (chosen.size <= MAX_FTS_QUERY_TOKENS) {
    return { weights: chosen, highlightTerms: orderedHighlights }
  }
  const bounded = new Map<string, number>(
    [...chosen.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, MAX_FTS_QUERY_TOKENS),
  )
  return { weights: bounded, highlightTerms: orderedHighlights }
}

function encodeFloat32Vector(
  values: readonly number[],
): { readonly vector: Float32Array; readonly bytes: Uint8Array; readonly dimensions: number } | null {
  if (values.length === 0 || values.length > 4096) return null
  const array = Float32Array.from(values)
  if (!normalizeVector(array)) return null
  const buffer = Buffer.allocUnsafe(Float32Array.BYTES_PER_ELEMENT * array.length)
  for (const [index, item] of array.entries()) {
    buffer.writeFloatLE(item, index * Float32Array.BYTES_PER_ELEMENT)
  }
  return { vector: array, bytes: buffer, dimensions: array.length }
}

function decodeFloat32Vector(blob: Uint8Array): Float32Array {
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength)
  const vector = new Float32Array(blob.byteLength / Float32Array.BYTES_PER_ELEMENT)
  for (let index = 0; index < vector.length; index++) {
    vector[index] = view.getFloat32(index * Float32Array.BYTES_PER_ELEMENT, true)
  }
  return vector
}

const SQL_SELECT_DOC_CHUNK_HASH = 'SELECT chunk_hash FROM raglite_documents WHERE doc_id = ?'
const SQL_DELETE_EMBEDDINGS_BY_DOC =
  'DELETE FROM raglite_embeddings WHERE chunk_id IN (SELECT chunk_id FROM raglite_chunks WHERE doc_id = ?)'
const SQL_DELETE_CHUNKS_BY_DOC = 'DELETE FROM raglite_chunks WHERE doc_id = ?'
const SQL_UPDATE_DOC = 'UPDATE raglite_documents SET format = ?, chunk_hash = ? WHERE doc_id = ?'
const SQL_INSERT_DOC =
  'INSERT INTO raglite_documents (doc_id, path, sha256, format, chunk_hash) VALUES (?, ?, ?, ?, ?)'
const SQL_INSERT_CHUNK = `
  INSERT INTO raglite_chunks (
    chunk_id, doc_id, chunk_index, section, table_header, body, page, start_line, end_line,
    path_tokens, section_tokens, search_tokens
  )
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`
const SQL_INSERT_EMBEDDING = `
  INSERT INTO raglite_embeddings (chunk_id, segment_index, model_key, dimensions, vector)
  VALUES (?, ?, ?, ?, ?)
`
const SQL_SELECT_DOC_ID_BY_REV = 'SELECT doc_id FROM raglite_documents WHERE path = ? AND sha256 = ?'
const SQL_DELETE_DOC = 'DELETE FROM raglite_documents WHERE doc_id = ?'
const SQL_SELECT_NEIGHBOR_CHUNK = `
  SELECT c.chunk_id, c.doc_id, c.chunk_index, d.path, d.sha256, d.format,
    c.section, c.table_header, c.body, c.page, c.start_line, c.end_line
  FROM raglite_chunks c
  JOIN raglite_documents d ON d.doc_id = c.doc_id
  WHERE c.doc_id = ? AND c.chunk_index = ?
`
const SQL_SELECT_ALL_EMBEDDINGS = `
  SELECT e.chunk_id, c.doc_id, e.vector
  FROM raglite_embeddings e
  JOIN raglite_chunks c ON c.chunk_id = e.chunk_id
  WHERE e.model_key = ? AND e.dimensions = ?
`
const SQL_HAS_ACTIVE_CHUNKS = `
  SELECT 1 AS present FROM raglite_chunks
  WHERE doc_id IN (SELECT value FROM json_each(?)) LIMIT 1
`
const SQL_COUNT_ACTIVE_CHUNKS = `
  SELECT COUNT(*) AS total FROM raglite_chunks
  WHERE doc_id IN (SELECT value FROM json_each(?))
`
const SQL_FTS_SEARCH = `
  SELECT c.chunk_id, c.path_tokens, c.section_tokens, c.search_tokens
  FROM raglite_chunks_fts
  JOIN raglite_chunks c ON c.rowid = raglite_chunks_fts.rowid
  WHERE raglite_chunks_fts MATCH ? AND c.doc_id IN (SELECT value FROM json_each(?))
  ORDER BY bm25(raglite_chunks_fts, 3.0, 2.0, 1.0) ASC, c.chunk_id ASC
  LIMIT ?
`
const SQL_COUNT_EMBEDDINGS =
  'SELECT COUNT(*) AS count FROM raglite_embeddings WHERE model_key = ? AND dimensions = ?'
const SQL_SCAN_ACTIVE_EMBEDDINGS = `
  SELECT e.chunk_id, e.vector
  FROM raglite_embeddings e
  JOIN raglite_chunks c ON c.chunk_id = e.chunk_id
  WHERE e.model_key = ? AND e.dimensions = ? AND c.doc_id IN (SELECT value FROM json_each(?))
`
const SQL_SELECT_CHUNKS_BY_IDS = `
  SELECT c.chunk_id, c.doc_id, c.chunk_index, d.path, d.sha256, d.format,
    c.section, c.table_header, c.body, c.page, c.start_line, c.end_line
  FROM raglite_chunks c
  JOIN raglite_documents d ON d.doc_id = c.doc_id
  WHERE c.chunk_id IN (SELECT value FROM json_each(?))
`

interface OpenRagliteDatabase {
  readonly db: DatabaseSync
  readonly statements: Map<string, StatementSync>
}

interface DocVectorBlock {
  readonly chunkIds: readonly string[]
  readonly vectors: Float32Array
  readonly count: number
  readonly bytes: number
}

interface DenseVectorMatrixCacheEntry {
  readonly dbPath: string
  readonly modelKey: string
  readonly dimensions: number
  readonly docs: Map<string, DocVectorBlock>
  count: number
  bytes: number
}

interface VectorCacheCounters {
  fullLoads: number
  cacheHits: number
  incrementalUpdates: number
  incrementalRemovals: number
  fullInvalidations: number
}

/** Read-only snapshot of worker-local dense vector cache state and lifecycle telemetry. */
export interface RagliteVectorCacheTelemetry {
  /** Number of cached `(dbPath, modelKey, dimensions)` matrix entries currently retained. */
  readonly entries: number
  /** Total number of per-document vector blocks currently retained across matching entries. */
  readonly docCount: number
  /** Total number of dense segment vectors currently retained across matching entries. */
  readonly vectorCount: number
  /** Total `Float32Array` payload bytes currently retained across matching entries. */
  readonly totalBytes: number
  /** Number of full-table SQLite BLOB loads performed to populate cache entries. */
  readonly fullLoads: number
  /** Number of dense searches satisfied directly from the in-memory vector cache. */
  readonly cacheHits: number
  /** Number of incremental per-document vector block upserts applied without full invalidation. */
  readonly incrementalUpdates: number
  /** Number of incremental per-document vector block removals applied without full invalidation. */
  readonly incrementalRemovals: number
  /** Number of full vector cache invalidations triggered by model/dimension changes, resets, or closes. */
  readonly fullInvalidations: number
  /** Number of cached `StatementSync` handles currently retained on open SQLite connections. */
  readonly preparedStatements: number
}

const openDatabases = new Map<string, OpenRagliteDatabase>()
const databaseStatementCaches = new WeakMap<DatabaseSync, Map<string, StatementSync>>()
const vectorMatrixCache = new Map<string, DenseVectorMatrixCacheEntry>()
const vectorCacheCounters = new Map<string, VectorCacheCounters>()
let vectorCacheTotalBytes = 0

function prepareCached(db: DatabaseSync, sql: string): StatementSync {
  const cache = databaseStatementCaches.get(db)
  if (cache === undefined) {
    return db.prepare(sql)
  }
  const existing = cache.get(sql)
  if (existing !== undefined) {
    cache.delete(sql)
    cache.set(sql, existing)
    return existing
  }
  const stmt = db.prepare(sql)
  if (cache.size >= MAX_PREPARED_STATEMENTS_PER_DB) {
    const oldestKey = cache.keys().next().value
    if (oldestKey !== undefined) {
      cache.delete(oldestKey)
    }
  }
  cache.set(sql, stmt)
  return stmt
}

function touchVectorCacheCounters(resolvedPath: string): VectorCacheCounters {
  const existing = vectorCacheCounters.get(resolvedPath)
  if (existing !== undefined) {
    vectorCacheCounters.delete(resolvedPath)
    vectorCacheCounters.set(resolvedPath, existing)
    return existing
  }
  if (vectorCacheCounters.size >= MAX_TRACKED_COUNTER_PATHS) {
    for (const candidatePath of vectorCacheCounters.keys()) {
      if (!openDatabases.has(candidatePath)) {
        vectorCacheCounters.delete(candidatePath)
        break
      }
    }
    if (vectorCacheCounters.size >= MAX_TRACKED_COUNTER_PATHS) {
      const oldestPath = vectorCacheCounters.keys().next().value
      if (oldestPath !== undefined) {
        vectorCacheCounters.delete(oldestPath)
      }
    }
  }
  const created: VectorCacheCounters = {
    fullLoads: 0,
    cacheHits: 0,
    incrementalUpdates: 0,
    incrementalRemovals: 0,
    fullInvalidations: 0,
  }
  vectorCacheCounters.set(resolvedPath, created)
  return created
}

function vectorCacheKey(dbPath: string, modelKey: string, dimensions: number): string {
  return `${resolve(dbPath)}\0${modelKey}\0${dimensions}`
}

function getVectorCacheEntry(key: string): DenseVectorMatrixCacheEntry | undefined {
  const existing = vectorMatrixCache.get(key)
  if (existing === undefined) return undefined
  vectorMatrixCache.delete(key)
  vectorMatrixCache.set(key, existing)
  return existing
}

function setVectorCacheEntry(key: string, entry: DenseVectorMatrixCacheEntry): void {
  if (entry.count <= 0 || entry.bytes <= 0 || entry.bytes > MAX_VECTOR_CACHE_BYTES) return
  const previous = vectorMatrixCache.get(key)
  if (previous !== undefined) {
    vectorMatrixCache.delete(key)
    vectorCacheTotalBytes = Math.max(0, vectorCacheTotalBytes - previous.bytes)
  }
  for (const [oldestKey, oldestEntry] of vectorMatrixCache.entries()) {
    if (vectorMatrixCache.size + 1 <= MAX_VECTOR_CACHE_ENTRIES
      && vectorCacheTotalBytes + entry.bytes <= MAX_VECTOR_CACHE_BYTES) {
      break
    }
    vectorMatrixCache.delete(oldestKey)
    vectorCacheTotalBytes = Math.max(0, vectorCacheTotalBytes - oldestEntry.bytes)
  }
  vectorMatrixCache.set(key, entry)
  vectorCacheTotalBytes += entry.bytes
}

/**
 * Clear retained dense vector matrix cache entries for a specific database path or all databases.
 * @param dbPath - Optional database path restricting invalidation; omitted clears every cached database.
 */
export function invalidateRagliteVectorCache(dbPath?: string): void {
  if (dbPath === undefined) {
    const affectedPaths = new Set<string>()
    for (const entry of vectorMatrixCache.values()) {
      affectedPaths.add(entry.dbPath)
    }
    vectorMatrixCache.clear()
    vectorCacheTotalBytes = 0
    for (const affected of affectedPaths) {
      touchVectorCacheCounters(affected).fullInvalidations += 1
    }
    return
  }
  const resolvedPath = resolve(dbPath)
  let cleared = 0
  for (const [key, entry] of [...vectorMatrixCache.entries()]) {
    if (entry.dbPath !== resolvedPath) continue
    vectorMatrixCache.delete(key)
    vectorCacheTotalBytes = Math.max(0, vectorCacheTotalBytes - entry.bytes)
    cleared += 1
  }
  if (cleared > 0) {
    touchVectorCacheCounters(resolvedPath).fullInvalidations += 1
  }
}

function removeDocFromVectorCache(dbPath: string, docId: string): void {
  const resolvedPath = resolve(dbPath)
  let removedAny = false
  for (const [key, entry] of [...vectorMatrixCache.entries()]) {
    if (entry.dbPath !== resolvedPath) continue
    const block = entry.docs.get(docId)
    if (block === undefined) continue
    entry.docs.delete(docId)
    entry.count = Math.max(0, entry.count - block.count)
    entry.bytes = Math.max(0, entry.bytes - block.bytes)
    vectorCacheTotalBytes = Math.max(0, vectorCacheTotalBytes - block.bytes)
    if (entry.count <= 0 || entry.docs.size === 0) {
      vectorMatrixCache.delete(key)
    }
    removedAny = true
  }
  if (removedAny) {
    touchVectorCacheCounters(resolvedPath).incrementalRemovals += 1
  }
}

interface CommittedEncodedSegment {
  readonly chunkId: string
  readonly vector: Float32Array
  readonly dimensions: number
  readonly validChunkIndex: boolean
}

function upsertDocInVectorCache(
  dbPath: string,
  docId: string,
  modelKey: string,
  segments: readonly CommittedEncodedSegment[],
): void {
  if (segments.length === 0) return
  const resolvedPath = resolve(dbPath)
  const dbEntries: Array<[string, DenseVectorMatrixCacheEntry]> = []
  for (const pair of vectorMatrixCache.entries()) {
    if (pair[1].dbPath === resolvedPath) {
      dbEntries.push(pair)
    }
  }
  if (dbEntries.length === 0) return

  const firstSegment = segments[0]
  if (firstSegment === undefined) return
  const uniformDimensions = firstSegment.dimensions
  for (const segment of segments) {
    if (!segment.validChunkIndex || segment.dimensions !== uniformDimensions) {
      invalidateRagliteVectorCache(resolvedPath)
      return
    }
  }

  for (const [, entry] of dbEntries) {
    if (entry.modelKey !== modelKey || entry.dimensions !== uniformDimensions) {
      invalidateRagliteVectorCache(resolvedPath)
      return
    }
  }

  const targetKey = vectorCacheKey(resolvedPath, modelKey, uniformDimensions)
  const targetEntry = vectorMatrixCache.get(targetKey)
  if (targetEntry === undefined) {
    invalidateRagliteVectorCache(resolvedPath)
    return
  }

  const chunkIds: string[] = []
  const vectors = new Float32Array(segments.length * uniformDimensions)
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]
    if (segment === undefined) continue
    chunkIds.push(segment.chunkId)
    vectors.set(segment.vector, i * uniformDimensions)
  }
  const newBlock: DocVectorBlock = {
    chunkIds,
    vectors,
    count: chunkIds.length,
    bytes: vectors.byteLength,
  }

  const previousBlock = targetEntry.docs.get(docId)
  const prevBytes = previousBlock?.bytes ?? 0
  const prevCount = previousBlock?.count ?? 0
  const nextEntryBytes = targetEntry.bytes - prevBytes + newBlock.bytes
  const nextEntryCount = targetEntry.count - prevCount + newBlock.count

  if (nextEntryBytes > MAX_VECTOR_CACHE_BYTES) {
    vectorMatrixCache.delete(targetKey)
    vectorCacheTotalBytes = Math.max(0, vectorCacheTotalBytes - targetEntry.bytes)
    touchVectorCacheCounters(resolvedPath).fullInvalidations += 1
    return
  }

  targetEntry.docs.set(docId, newBlock)
  targetEntry.count = nextEntryCount
  targetEntry.bytes = nextEntryBytes
  vectorCacheTotalBytes = Math.max(0, vectorCacheTotalBytes - prevBytes + newBlock.bytes)

  vectorMatrixCache.delete(targetKey)
  vectorMatrixCache.set(targetKey, targetEntry)

  for (const [oldestKey, oldestEntry] of [...vectorMatrixCache.entries()]) {
    if (vectorCacheTotalBytes <= MAX_VECTOR_CACHE_BYTES || oldestKey === targetKey) break
    vectorMatrixCache.delete(oldestKey)
    vectorCacheTotalBytes = Math.max(0, vectorCacheTotalBytes - oldestEntry.bytes)
  }

  touchVectorCacheCounters(resolvedPath).incrementalUpdates += 1
}

/**
 * Snapshot worker-local dense vector matrix LRU cache counts and retained byte size.
 * @param dbPath - Optional database path restricting the reported totals.
 * @returns Cached entry count and total retained `Float32Array` byte usage.
 */
export function ragliteVectorCacheStats(dbPath?: string): { readonly entries: number; readonly totalBytes: number } {
  if (dbPath === undefined) {
    return { entries: vectorMatrixCache.size, totalBytes: vectorCacheTotalBytes }
  }
  const resolvedPath = resolve(dbPath)
  let entries = 0
  let totalBytes = 0
  for (const entry of vectorMatrixCache.values()) {
    if (entry.dbPath !== resolvedPath) continue
    entries += 1
    totalBytes += entry.bytes
  }
  return { entries, totalBytes }
}

/**
 * Snapshot read-only dense vector cache occupancy, incremental update counters, and prepared statement counts.
 * @param dbPath - Optional database path restricting the reported telemetry; omitted aggregates all databases.
 * @returns Current cache occupancy and cumulative load/hit/patch/invalidation counters.
 */
export function getRagliteVectorCacheStats(dbPath?: string): RagliteVectorCacheTelemetry {
  if (dbPath === undefined) {
    let docCount = 0
    let vectorCount = 0
    for (const entry of vectorMatrixCache.values()) {
      docCount += entry.docs.size
      vectorCount += entry.count
    }
    let fullLoads = 0
    let cacheHits = 0
    let incrementalUpdates = 0
    let incrementalRemovals = 0
    let fullInvalidations = 0
    for (const counters of vectorCacheCounters.values()) {
      fullLoads += counters.fullLoads
      cacheHits += counters.cacheHits
      incrementalUpdates += counters.incrementalUpdates
      incrementalRemovals += counters.incrementalRemovals
      fullInvalidations += counters.fullInvalidations
    }
    let preparedStatements = 0
    for (const handle of openDatabases.values()) {
      preparedStatements += handle.statements.size
    }
    return {
      entries: vectorMatrixCache.size,
      docCount,
      vectorCount,
      totalBytes: vectorCacheTotalBytes,
      fullLoads,
      cacheHits,
      incrementalUpdates,
      incrementalRemovals,
      fullInvalidations,
      preparedStatements,
    }
  }
  const resolvedPath = resolve(dbPath)
  let entries = 0
  let docCount = 0
  let vectorCount = 0
  let totalBytes = 0
  for (const entry of vectorMatrixCache.values()) {
    if (entry.dbPath !== resolvedPath) continue
    entries += 1
    docCount += entry.docs.size
    vectorCount += entry.count
    totalBytes += entry.bytes
  }
  const counters = vectorCacheCounters.get(resolvedPath)
  const preparedStatements = openDatabases.get(resolvedPath)?.statements.size ?? 0
  return {
    entries,
    docCount,
    vectorCount,
    totalBytes,
    fullLoads: counters?.fullLoads ?? 0,
    cacheHits: counters?.cacheHits ?? 0,
    incrementalUpdates: counters?.incrementalUpdates ?? 0,
    incrementalRemovals: counters?.incrementalRemovals ?? 0,
    fullInvalidations: counters?.fullInvalidations ?? 0,
    preparedStatements,
  }
}

function openRagliteDb(dbPath: string): DatabaseSync {
  const key = resolve(dbPath)
  const existing = openDatabases.get(key)
  if (existing !== undefined) return existing.db
  mkdirSync(dirname(key), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(key)
  try {
    ensureRagliteSchema(db)
  } catch (error) {
    try {
      db.close()
    } catch {
      // Ignore secondary close failures while cleaning up initialization error.
    }
    throw error
  }
  const statements = new Map<string, StatementSync>()
  openDatabases.set(key, { db, statements })
  databaseStatementCaches.set(db, statements)
  return db
}

function disposeOpenRagliteHandle(handle: OpenRagliteDatabase): void {
  handle.statements.clear()
  databaseStatementCaches.delete(handle.db)
  try {
    handle.db.close()
  } catch {
    // Handle might already be closed or invalidated.
  }
}

function discardRagliteDb(dbPath: string): void {
  invalidateRagliteVectorCache(dbPath)
  const key = resolve(dbPath)
  const handle = openDatabases.get(key)
  if (handle === undefined) return
  openDatabases.delete(key)
  disposeOpenRagliteHandle(handle)
}

/**
 * Close and clear cached SQLite handles, prepared statements, and vector matrices held by the RAGLite worker thread.
 * @param dbPath - Optional specific database path to close; omitted closes all cached databases.
 */
export function closeRagliteDatabases(dbPath?: string): void {
  if (dbPath !== undefined) {
    discardRagliteDb(dbPath)
    return
  }
  invalidateRagliteVectorCache()
  for (const [key, handle] of [...openDatabases.entries()]) {
    openDatabases.delete(key)
    disposeOpenRagliteHandle(handle)
  }
}

function withRagliteDb<T>(dbPath: string, run: (db: DatabaseSync) => T): T {
  const db = openRagliteDb(dbPath)
  try {
    return run(db)
  } catch (error) {
    if (!(error instanceof WorkerTaskAbortedError)) {
      discardRagliteDb(dbPath)
    }
    throw error
  }
}

const CREATE_FTS_V2_SQL = `
  CREATE VIRTUAL TABLE IF NOT EXISTS raglite_chunks_fts USING fts5(
    path_tokens,
    section_tokens,
    search_tokens,
    content='raglite_chunks',
    content_rowid='rowid',
    tokenize='unicode61',
    detail='column'
  );
  CREATE TRIGGER IF NOT EXISTS raglite_chunks_ai AFTER INSERT ON raglite_chunks BEGIN
    INSERT INTO raglite_chunks_fts(rowid, path_tokens, section_tokens, search_tokens)
      VALUES (new.rowid, new.path_tokens, new.section_tokens, new.search_tokens);
  END;
  CREATE TRIGGER IF NOT EXISTS raglite_chunks_ad AFTER DELETE ON raglite_chunks BEGIN
    INSERT INTO raglite_chunks_fts(raglite_chunks_fts, rowid, path_tokens, section_tokens, search_tokens)
      VALUES ('delete', old.rowid, old.path_tokens, old.section_tokens, old.search_tokens);
  END;
`

function migrateRagliteSchemaV1ToV2(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec(`
      DROP TRIGGER IF EXISTS raglite_chunks_ai;
      DROP TRIGGER IF EXISTS raglite_chunks_ad;
      DROP TRIGGER IF EXISTS raglite_chunks_au;
      DROP TABLE IF EXISTS raglite_chunks_fts;
    `)
    const columnRows = db.prepare('PRAGMA table_info(raglite_chunks)').all()
    const existingColumns = new Set(
      columnRows.flatMap(col => (typeof col.name === 'string' ? [col.name] : [])),
    )
    if (!existingColumns.has('path_tokens')) {
      db.exec("ALTER TABLE raglite_chunks ADD COLUMN path_tokens TEXT NOT NULL DEFAULT '';")
    }
    if (!existingColumns.has('section_tokens')) {
      db.exec("ALTER TABLE raglite_chunks ADD COLUMN section_tokens TEXT NOT NULL DEFAULT '';")
    }
    if (!existingColumns.has('table_header')) {
      db.exec('ALTER TABLE raglite_chunks ADD COLUMN table_header TEXT;')
    }

    const storedRows = db.prepare(`
      SELECT c.rowid, d.path, c.section, c.table_header, c.body
      FROM raglite_chunks c
      JOIN raglite_documents d ON d.doc_id = c.doc_id
    `).all()
    const backfillStmt = db.prepare(`
      UPDATE raglite_chunks
      SET path_tokens = ?, section_tokens = ?, search_tokens = ?
      WHERE rowid = ?
    `)
    const pathTokenCache = new Map<string, string>()
    for (const row of storedRows) {
      if (typeof row.rowid !== 'number' || typeof row.path !== 'string' || typeof row.body !== 'string') continue
      let pathTokens = pathTokenCache.get(row.path)
      if (pathTokens === undefined) {
        pathTokens = encodePathTokens(row.path)
        pathTokenCache.set(row.path, pathTokens)
      }
      const section = typeof row.section === 'string' ? row.section : null
      const tableHeader = typeof row.table_header === 'string' ? row.table_header : null
      const sectionTokens = encodeSectionTokens(section, tableHeader)
      const bodyTokens = encodeRagliteIndexTokens(row.body)
      backfillStmt.run(pathTokens, sectionTokens, bodyTokens, row.rowid)
    }

    db.exec(CREATE_FTS_V2_SQL)
    db.exec("INSERT INTO raglite_chunks_fts(raglite_chunks_fts) VALUES('rebuild');")
    db.exec(`PRAGMA application_id = ${RAGLITE_APP_ID}; PRAGMA user_version = ${RAGLITE_SCHEMA_VERSION};`)
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // Ignore rollback error if transaction already closed.
    }
    throw error
  }
}

function ensureRagliteSchema(db: DatabaseSync): void {
  const appId = db.prepare('PRAGMA application_id').get()?.application_id
  const version = db.prepare('PRAGMA user_version').get()?.user_version
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;')
  if (appId === RAGLITE_APP_ID && version === RAGLITE_SCHEMA_VERSION) return
  db.exec('PRAGMA journal_mode = WAL;')
  if (appId === RAGLITE_APP_ID && version === 1) {
    migrateRagliteSchemaV1ToV2(db)
    return
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS raglite_documents (
      doc_id TEXT PRIMARY KEY,
      path TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      format TEXT NOT NULL,
      chunk_hash TEXT NOT NULL,
      UNIQUE (path, sha256)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS raglite_chunks (
      rowid INTEGER PRIMARY KEY AUTOINCREMENT,
      chunk_id TEXT NOT NULL UNIQUE,
      doc_id TEXT NOT NULL,
      chunk_index INTEGER NOT NULL,
      section TEXT,
      table_header TEXT,
      body TEXT NOT NULL,
      page INTEGER,
      start_line INTEGER,
      end_line INTEGER,
      path_tokens TEXT NOT NULL DEFAULT '',
      section_tokens TEXT NOT NULL DEFAULT '',
      search_tokens TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS raglite_chunks_doc_idx ON raglite_chunks(doc_id, chunk_index);
    ${CREATE_FTS_V2_SQL}
    CREATE TABLE IF NOT EXISTS raglite_embeddings (
      chunk_id TEXT NOT NULL,
      segment_index INTEGER NOT NULL,
      model_key TEXT NOT NULL,
      dimensions INTEGER NOT NULL,
      vector BLOB NOT NULL,
      PRIMARY KEY (chunk_id, segment_index)
    ) WITHOUT ROWID, STRICT;
    CREATE INDEX IF NOT EXISTS raglite_embeddings_model_idx ON raglite_embeddings(model_key, dimensions);
    PRAGMA application_id = ${RAGLITE_APP_ID};
    PRAGMA user_version = ${RAGLITE_SCHEMA_VERSION};
  `)
}

/**
 * Deterministically split long text into `<= 512` character sentence-aligned segments for dense embedding.
 * @param text - Extracted chunk text.
 * @returns Non-empty segments preserving exact substring text.
 */
export function segmentRagliteText(text: string): string[] {
  const chars = Array.from(text)
  const n = chars.length
  const minLen = 128
  const maxLen = 512
  if (n <= maxLen) return text.trim().length > 0 ? [text] : []
  const firstValid = minLen - 1
  const lastValid = n - minLen - 1
  if (lastValid < firstValid) return [text]

  const threshold = 0.25
  const scores = chars.map((ch, idx) => {
    if ('。！？!?；;\n'.includes(ch)) return 0.55 - threshold
    const next = chars[idx + 1]
    if (ch === '.' && next !== undefined && /\s/u.test(next)) return 0.5 - threshold
    if (/\s/u.test(ch)) return 0.15 - threshold
    return -threshold
  })

  const dp = new Float64Array(n).fill(Number.NEGATIVE_INFINITY)
  const back = new Int32Array(n).fill(-1)
  const dqScores: number[] = []
  const dqIndices: number[] = []
  let dqHead = 0

  for (let i = firstValid; i <= lastValid; i++) {
    const j = i - minLen
    const dpJ = j >= firstValid ? (dp[j] ?? Number.NEGATIVE_INFINITY) : Number.NEGATIVE_INFINITY
    if (Number.isFinite(dpJ)) {
      while (dqScores.length > dqHead && (dqScores[dqScores.length - 1] ?? Number.NEGATIVE_INFINITY) <= dpJ) {
        dqScores.pop()
        dqIndices.pop()
      }
      dqScores.push(dpJ)
      dqIndices.push(j)
    }
    while (dqIndices.length > dqHead && (dqIndices[dqHead] ?? 0) < i - maxLen) {
      dqHead += 1
    }
    const scoreI = scores[i] ?? -threshold
    if (i + 1 <= maxLen) dp[i] = scoreI
    const bestWindow = dqScores[dqHead]
    const bestIndex = dqIndices[dqHead]
    const currentBest = dp[i] ?? Number.NEGATIVE_INFINITY
    if (dqScores.length > dqHead && bestWindow !== undefined && bestIndex !== undefined && bestWindow + scoreI > currentBest) {
      dp[i] = bestWindow + scoreI
      back[i] = bestIndex
    }
  }

  const answerMin = Math.max(firstValid, n - maxLen - 1)
  let bestScore = Number.NEGATIVE_INFINITY
  let bestLast = -1
  for (let i = answerMin; i <= lastValid; i++) {
    const candidate = dp[i] ?? Number.NEGATIVE_INFINITY
    if (candidate > bestScore) {
      bestScore = candidate
      bestLast = i
    }
  }

  if (bestLast === -1) {
    const fallback: string[] = []
    for (let offset = 0; offset < n; offset += maxLen) {
      const part = chars.slice(offset, offset + maxLen).join('')
      if (part.trim().length > 0) fallback.push(part)
    }
    return fallback
  }

  const boundaries: number[] = []
  for (let pos = bestLast; pos >= 0; pos = back[pos] ?? -1) {
    boundaries.push(pos + 1)
  }
  boundaries.reverse()
  const cuts = [0, ...boundaries, n]
  const segments: string[] = []
  for (let idx = 0; idx + 1 < cuts.length; idx++) {
    const slice = chars.slice(cuts[idx] ?? 0, cuts[idx + 1] ?? n).join('')
    if (slice.trim().length > 0) segments.push(slice)
  }
  return segments
}

/**
 * Execute an atomic RAGLite document replacement inside the worker thread.
 * @param request - Target SQLite path, parsed source chunks, and optional dense segment vectors.
 * @returns Whether dense segment vectors were committed in this transaction.
 */
export function executeRagliteReplace(request: RagliteReplaceWorkerRequest): { readonly committedVectors: boolean } {
  const { dbPath, source, vectorModel, segments } = request
  return withRagliteDb(dbPath, (db) => {
    const docId = sha256Text(`${source.path}\0${source.sha256}`)
    const chunkHash = sha256Text(JSON.stringify(source.chunks))
    db.exec('BEGIN IMMEDIATE')
    try {
      let embeddingsCleared = false
      const existing = prepareCached(db, SQL_SELECT_DOC_CHUNK_HASH).get(docId)
      if (existing === undefined || existing.chunk_hash !== chunkHash) {
        if (existing !== undefined) {
          prepareCached(db, SQL_DELETE_EMBEDDINGS_BY_DOC).run(docId)
          embeddingsCleared = true
          prepareCached(db, SQL_DELETE_CHUNKS_BY_DOC).run(docId)
          prepareCached(db, SQL_UPDATE_DOC).run(source.format, chunkHash, docId)
        } else {
          prepareCached(db, SQL_INSERT_DOC).run(docId, source.path, source.sha256, source.format, chunkHash)
        }
        const pathTokens = encodePathTokens(source.path)
        const insertChunk = prepareCached(db, SQL_INSERT_CHUNK)
        for (const [index, chunk] of source.chunks.entries()) {
          const chunkId = sha256Text(`${docId}-${index}`)
          const sectionTokens = encodeSectionTokens(chunk.section, chunk.tableHeader)
          const bodyTokens = encodeRagliteIndexTokens(chunk.text)
          insertChunk.run(
            chunkId,
            docId,
            index,
            chunk.section ?? null,
            chunk.tableHeader ?? null,
            chunk.text,
            chunk.page ?? null,
            chunk.startLine ?? null,
            chunk.endLine ?? null,
            pathTokens,
            sectionTokens,
            bodyTokens,
          )
        }
      }

      const encodedSegments: CommittedEncodedSegment[] = []
      if (vectorModel !== undefined && segments !== undefined && segments.length > 0) {
        prepareCached(db, SQL_DELETE_EMBEDDINGS_BY_DOC).run(docId)
        embeddingsCleared = true
        const insertVec = prepareCached(db, SQL_INSERT_EMBEDDING)
        const chunkCount = source.chunks.length
        for (const seg of segments) {
          const encoded = encodeFloat32Vector(seg.vector)
          if (encoded === null) continue
          const chunkId = sha256Text(`${docId}-${seg.chunkIndex}`)
          insertVec.run(chunkId, seg.segmentIndex, vectorModel, encoded.dimensions, encoded.bytes)
          encodedSegments.push({
            chunkId,
            vector: encoded.vector,
            dimensions: encoded.dimensions,
            validChunkIndex: Number.isInteger(seg.chunkIndex) && seg.chunkIndex >= 0 && seg.chunkIndex < chunkCount,
          })
        }
      }

      db.exec('COMMIT')
      const committedVectors = encodedSegments.length > 0
      if (vectorModel !== undefined && committedVectors) {
        upsertDocInVectorCache(dbPath, docId, vectorModel, encodedSegments)
      } else if (embeddingsCleared) {
        removeDocFromVectorCache(dbPath, docId)
      }
      return { committedVectors }
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // Ignore rollback error if SQLite already rolled back the transaction.
      }
      throw error
    }
  })
}

/**
 * Remove a revoked document revision and its chunks/vectors inside the worker thread.
 * @param request - Target SQLite path and revoked revision identity.
 * @returns Null completion marker for worker IPC.
 */
export function executeRagliteRemove(request: RagliteRemoveWorkerRequest): null {
  const { dbPath, path, sha256 } = request
  return withRagliteDb(dbPath, (db) => {
    db.exec('BEGIN IMMEDIATE')
    try {
      const row = prepareCached(db, SQL_SELECT_DOC_ID_BY_REV).get(path, sha256)
      const removedDocId = row !== undefined && typeof row.doc_id === 'string' ? row.doc_id : undefined
      if (removedDocId !== undefined) {
        prepareCached(db, SQL_DELETE_EMBEDDINGS_BY_DOC).run(removedDocId)
        prepareCached(db, SQL_DELETE_CHUNKS_BY_DOC).run(removedDocId)
        prepareCached(db, SQL_DELETE_DOC).run(removedDocId)
      }
      db.exec('COMMIT')
      if (removedDocId !== undefined) {
        removeDocFromVectorCache(dbPath, removedDocId)
      }
      return null
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // Ignore rollback error if SQLite already rolled back the transaction.
      }
      throw error
    }
  })
}

interface LocatedRow {
  readonly chunkId: string
  readonly docId: string
  readonly chunkIndex: number
  readonly path: string
  readonly sha256: string
  readonly format: KnowledgeFileFormat
  readonly section: string | null
  readonly tableHeader: string | null
  readonly body: string
  readonly page: number | null
  readonly startLine: number | null
  readonly endLine: number | null
}

function buildExcerpt(body: string, highlightTerms: readonly string[]): string {
  const maxChars = 500
  if (body.length <= maxChars) return body
  const normalized = body.normalize('NFKC').toLowerCase()
  let earliest = -1
  for (const term of highlightTerms) {
    if (Array.from(term).length < 2) continue
    const pos = normalized.indexOf(term)
    if (pos >= 0) {
      earliest = pos
      break
    }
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

function toSearchHit(row: LocatedRow, score: number, highlightTerms: readonly string[]): KnowledgeSearchHit {
  const roundedScore = score > 0 ? Math.max(0.0001, Math.round(score * 10_000) / 10_000) : 0
  return {
    path: row.path,
    sha256: row.sha256,
    format: row.format,
    score: roundedScore,
    snippet: buildExcerpt(row.body, highlightTerms),
    ...(row.section === null ? {} : { section: row.section }),
    ...(row.tableHeader === null ? {} : { tableHeader: row.tableHeader }),
    ...(row.page === null ? {} : { page: row.page }),
    ...(row.startLine === null ? {} : { startLine: row.startLine }),
    ...(row.endLine === null ? {} : { endLine: row.endLine }),
  }
}

function buildRerankPassage(row: LocatedRow): string {
  const parts = [row.section, row.tableHeader, row.body].filter(
    (part): part is string => typeof part === 'string' && part.trim().length > 0,
  )
  const joined = parts.join('\n')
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

function reciprocalRankFusion(
  rankings: readonly (readonly string[])[],
  weights: readonly number[],
  k = 60,
): Array<{ readonly chunkId: string; readonly score: number }> {
  const scores = new Map<string, number>()
  for (const [laneIndex, ranking] of rankings.entries()) {
    const weight = weights[laneIndex] ?? 1
    for (const [rank, chunkId] of ranking.entries()) {
      scores.set(chunkId, (scores.get(chunkId) ?? 0) + weight / (k + rank))
    }
  }
  return [...scores.entries()]
    .map(([chunkId, score]) => ({ chunkId, score }))
    .sort((a, b) => b.score - a.score || a.chunkId.localeCompare(b.chunkId))
}

function parseLocatedRow(raw: Record<string, unknown>): LocatedRow | undefined {
  if (typeof raw.chunk_id !== 'string' || typeof raw.doc_id !== 'string' || typeof raw.chunk_index !== 'number'
    || typeof raw.path !== 'string' || typeof raw.sha256 !== 'string' || !isFormat(raw.format)
    || typeof raw.body !== 'string') {
    return undefined
  }
  return {
    chunkId: raw.chunk_id,
    docId: raw.doc_id,
    chunkIndex: raw.chunk_index,
    path: raw.path,
    sha256: raw.sha256,
    format: raw.format,
    section: typeof raw.section === 'string' ? raw.section : null,
    tableHeader: typeof raw.table_header === 'string' ? raw.table_header : null,
    body: raw.body,
    page: typeof raw.page === 'number' ? raw.page : null,
    startLine: typeof raw.start_line === 'number' ? raw.start_line : null,
    endLine: typeof raw.end_line === 'number' ? raw.end_line : null,
  }
}

function collectSupportingNeighbors(
  db: DatabaseSync,
  anchorRows: readonly LocatedRow[],
  excludedChunkIds: ReadonlySet<string>,
  query: string,
  highlightTerms: readonly string[],
): KnowledgeSearchHit[] {
  if (anchorRows.length === 0) return []
  const compound = COMPOUND_QUERY.test(query)
  const seen = new Set(excludedChunkIds)
  const supportingHits: KnowledgeSearchHit[] = []
  const neighborStmt = prepareCached(db, SQL_SELECT_NEIGHBOR_CHUNK)
  for (const anchor of anchorRows.slice(0, 2)) {
    const offsets: number[] = []
    if (compound || FORWARD_REFERENCE.test(anchor.body)) offsets.push(1)
    if (compound || BACKWARD_REFERENCE.test(anchor.body)) offsets.push(-1)
    for (const offset of offsets) {
      const rawNeighbor = neighborStmt.get(anchor.docId, anchor.chunkIndex + offset)
      if (rawNeighbor === undefined) continue
      const neighbor = parseLocatedRow(rawNeighbor)
      if (neighbor === undefined || seen.has(neighbor.chunkId)) continue
      const [before, after] = offset > 0 ? [anchor, neighbor] : [neighbor, anchor]
      if (!physicallyAdjacent(before, after)) continue
      seen.add(neighbor.chunkId)
      supportingHits.push({ ...toSearchHit(neighbor, 0, highlightTerms), score: 0 })
      if (supportingHits.length >= 2) break
    }
    if (supportingHits.length >= 2) break
  }
  return supportingHits
}

function loadOrReadDenseVectorMatrix(
  db: DatabaseSync,
  dbPath: string,
  modelKey: string,
  dimensions: number,
  totalCount: number,
  cancelBuffer?: SharedArrayBuffer,
): DenseVectorMatrixCacheEntry {
  const resolvedPath = resolve(dbPath)
  const key = vectorCacheKey(resolvedPath, modelKey, dimensions)
  const cached = getVectorCacheEntry(key)
  if (cached !== undefined && cached.count === totalCount) {
    touchVectorCacheCounters(resolvedPath).cacheHits += 1
    return cached
  }
  const pendingByDoc = new Map<string, { readonly chunkIds: string[]; readonly blobs: Uint8Array[] }>()
  const expectedBlobBytes = dimensions * Float32Array.BYTES_PER_ELEMENT
  let loaded = 0
  const rows = prepareCached(db, SQL_SELECT_ALL_EMBEDDINGS).iterate(modelKey, dimensions)
  for (const row of rows) {
    if (loaded > 0 && loaded % VECTOR_CANCEL_CHECK_INTERVAL === 0) {
      throwIfWorkerAborted(cancelBuffer)
    }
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
  for (const [docId, group] of pendingByDoc.entries()) {
    const docCount = group.blobs.length
    const vectors = new Float32Array(docCount * dimensions)
    for (let i = 0; i < docCount; i++) {
      if (decoded > 0 && decoded % VECTOR_CANCEL_CHECK_INTERVAL === 0) {
        throwIfWorkerAborted(cancelBuffer)
      }
      const blob = group.blobs[i]
      if (blob === undefined) continue
      const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength)
      const offset = i * dimensions
      for (let d = 0; d < dimensions; d++) {
        vectors[offset + d] = view.getFloat32(d * Float32Array.BYTES_PER_ELEMENT, true)
      }
      decoded += 1
    }
    const block: DocVectorBlock = {
      chunkIds: group.chunkIds,
      vectors,
      count: docCount,
      bytes: vectors.byteLength,
    }
    docs.set(docId, block)
    totalBytes += block.bytes
  }

  touchVectorCacheCounters(resolvedPath).fullLoads += 1
  const entry: DenseVectorMatrixCacheEntry = {
    dbPath: resolvedPath,
    modelKey,
    dimensions,
    docs,
    count: loaded,
    bytes: totalBytes,
  }
  if (loaded > 0) {
    setVectorCacheEntry(key, entry)
  }
  return entry
}

function scoreDenseVectorBlock(
  block: DocVectorBlock,
  dimensions: number,
  queryArray: Float32Array,
  bestByChunk: Map<string, number>,
  scannedStart: number,
  cancelBuffer?: SharedArrayBuffer,
): number {
  let scanned = scannedStart
  const { chunkIds, vectors, count } = block
  for (let i = 0; i < count; i++) {
    if (scanned > 0 && scanned % VECTOR_CANCEL_CHECK_INTERVAL === 0) {
      throwIfWorkerAborted(cancelBuffer)
    }
    scanned += 1
    const chunkId = chunkIds[i]
    if (chunkId === undefined) continue
    const offset = i * dimensions
    let sim = 0
    for (let d = 0; d < dimensions; d++) {
      sim += (vectors[offset + d] ?? 0) * (queryArray[d] ?? 0)
    }
    if (sim > 0 && Number.isFinite(sim)) {
      const prev = bestByChunk.get(chunkId) ?? 0
      if (sim > prev) bestByChunk.set(chunkId, sim)
    }
  }
  return scanned
}

interface FieldTokenStats {
  readonly dl: number
  readonly tf: ReadonlyMap<string, number>
}

function analyzeCandidateField(encoded: string, queryWeights: ReadonlyMap<string, number>): FieldTokenStats {
  if (encoded.length === 0) return { dl: 0, tf: new Map() }
  const parts = encoded.split(' ')
  const tf = new Map<string, number>()
  let dl = 0
  for (const token of parts) {
    if (token.length === 0) continue
    dl += 1
    if (queryWeights.has(token)) {
      tf.set(token, (tf.get(token) ?? 0) + 1)
    }
  }
  return { dl, tf }
}

function indexTokenFactor(token: string): number {
  if (token.startsWith('u')) return 0.35
  if (token.startsWith('s')) return 0.85
  return 1.0
}

/**
 * Execute revision-confined 3-field BM25F + dense vector + RRF retrieval inside the worker thread.
 * @param request - Target SQLite path, query text, active revisions, optional query vector, and cancellation slot.
 * @returns Ranked primary and adjacent supporting hits with contributing retrieval mode and optional rerank candidates.
 */
export function executeRagliteSearch(request: RagliteSearchWorkerRequest): RagliteWorkerSearchResult {
  const { dbPath, query, active, limit, includeCandidates, embedding, cancelBuffer } = request
  throwIfWorkerAborted(cancelBuffer)
  if (query.trim().length === 0 || active.length === 0 || limit < 1) {
    return { hits: [], retrievalMode: 'lexical' }
  }
  return withRagliteDb(dbPath, (db) => {
    db.exec('BEGIN')
    try {
      const activeDocIds = new Set(active.map(rev => sha256Text(`${rev.path}\0${rev.sha256}`)))
      if (activeDocIds.size === 0) return { hits: [], retrievalMode: 'lexical' }
      const docIdJson = JSON.stringify([...activeDocIds])
      const hasAny = prepareCached(db, SQL_HAS_ACTIVE_CHUNKS).get(docIdJson)
      if (hasAny === undefined) return { hits: [], retrievalMode: 'lexical' }

      const activeCountRow = prepareCached(db, SQL_COUNT_ACTIVE_CHUNKS).get(docIdJson)
      const activeTotal = typeof activeCountRow?.total === 'number' && activeCountRow.total > 0
        ? activeCountRow.total
        : 1

      throwIfWorkerAborted(cancelBuffer)
      const oversample = Math.max(limit * 2, 40)
      const queryPlan = buildRagliteQueryPlan(query)
      const lexicalRanked: Array<{ readonly chunkId: string; readonly score: number }> = []
      if (queryPlan.weights.size > 0) {
        const matchExpr = [...queryPlan.weights.keys()].join(' OR ')
        const candidateLimit = 256
        const ftsRows = prepareCached(db, SQL_FTS_SEARCH).all(matchExpr, docIdJson, candidateLimit)

        interface Bm25fCandidate {
          readonly chunkId: string
          readonly path: FieldTokenStats
          readonly section: FieldTokenStats
          readonly body: FieldTokenStats
          readonly matchedTokens: ReadonlySet<string>
        }

        const candidates: Bm25fCandidate[] = []
        const df = new Map<string, number>()
        let totalPathDl = 0
        let totalSectionDl = 0
        let totalBodyDl = 0

        for (const row of ftsRows) {
          if (
            typeof row.chunk_id !== 'string'
            || typeof row.path_tokens !== 'string'
            || typeof row.section_tokens !== 'string'
            || typeof row.search_tokens !== 'string'
          ) {
            continue
          }
          const pathStats = analyzeCandidateField(row.path_tokens, queryPlan.weights)
          const sectionStats = analyzeCandidateField(row.section_tokens, queryPlan.weights)
          const bodyStats = analyzeCandidateField(row.search_tokens, queryPlan.weights)
          const matchedTokens = new Set<string>([
            ...pathStats.tf.keys(),
            ...sectionStats.tf.keys(),
            ...bodyStats.tf.keys(),
          ])
          if (matchedTokens.size === 0) continue
          totalPathDl += pathStats.dl
          totalSectionDl += sectionStats.dl
          totalBodyDl += bodyStats.dl
          for (const token of matchedTokens) {
            df.set(token, (df.get(token) ?? 0) + 1)
          }
          candidates.push({
            chunkId: row.chunk_id,
            path: pathStats,
            section: sectionStats,
            body: bodyStats,
            matchedTokens,
          })
        }

        if (candidates.length > 0) {
          const avgPathDl = Math.max(1, totalPathDl / candidates.length)
          const avgSectionDl = Math.max(1, totalSectionDl / candidates.length)
          const avgBodyDl = Math.max(1, totalBodyDl / candidates.length)
          const scored: Array<{ readonly chunkId: string; readonly score: number }> = []

          for (const candidate of candidates) {
            let score = 0
            for (const token of candidate.matchedTokens) {
              const qWeight = queryPlan.weights.get(token) ?? 0
              if (qWeight <= 0) continue
              const effectiveWeight = Math.min(indexTokenFactor(token), qWeight)
              const pathTf = candidate.path.tf.get(token) ?? 0
              const sectionTf = candidate.section.tf.get(token) ?? 0
              const bodyTf = candidate.body.tf.get(token) ?? 0

              const normPath = pathTf > 0
                ? BM25F_WEIGHT_PATH * (pathTf / (1 - BM25F_B_PATH + BM25F_B_PATH * (Math.max(1, candidate.path.dl) / avgPathDl)))
                : 0
              const sectionDlRatio = Math.max(1, candidate.section.dl) / avgSectionDl
              const normSection = sectionTf > 0
                ? BM25F_WEIGHT_SECTION * (sectionTf / (1 - BM25F_B_SECTION + BM25F_B_SECTION * sectionDlRatio))
                : 0
              const normBody = bodyTf > 0
                ? BM25F_WEIGHT_BODY * (bodyTf / (1 - BM25F_B_BODY + BM25F_B_BODY * (Math.max(1, candidate.body.dl) / avgBodyDl)))
                : 0
              const pseudoTf = normPath + normSection + normBody
              if (pseudoTf <= 0) continue

              const docFreq = df.get(token) ?? 1
              const idf = Math.log(1 + Math.max(0.05, (activeTotal - docFreq + 0.5) / (docFreq + 0.5)))
              score += effectiveWeight * idf * ((pseudoTf * (BM25F_K1 + 1)) / (pseudoTf + BM25F_K1))
            }
            if (score > 0) scored.push({ chunkId: candidate.chunkId, score })
          }
          scored.sort((a, bSort) => bSort.score - a.score || a.chunkId.localeCompare(bSort.chunkId))
          lexicalRanked.push(...scored.slice(0, oversample))
        }
      }

      throwIfWorkerAborted(cancelBuffer)
      const denseRanked: Array<{ readonly chunkId: string; readonly score: number }> = []
      if (embedding !== undefined) {
        const queryArray = Float32Array.from(embedding.vector)
        const dimensions = queryArray.length
        if (dimensions > 0 && dimensions <= 4096 && normalizeVector(queryArray)) {
          const countRow = prepareCached(db, SQL_COUNT_EMBEDDINGS).get(embedding.modelKey, dimensions)
          const totalVectors = typeof countRow?.count === 'number' ? countRow.count : 0
          throwIfWorkerAborted(cancelBuffer)
          if (totalVectors > 0) {
            const bestByChunk = new Map<string, number>()
            if (totalVectors * dimensions * Float32Array.BYTES_PER_ELEMENT <= MAX_VECTOR_CACHE_BYTES) {
              const entry = loadOrReadDenseVectorMatrix(
                db,
                dbPath,
                embedding.modelKey,
                dimensions,
                totalVectors,
                cancelBuffer,
              )
              let scanned = 0
              if (activeDocIds.size <= entry.docs.size) {
                for (const docId of activeDocIds) {
                  const block = entry.docs.get(docId)
                  if (block === undefined) continue
                  scanned = scoreDenseVectorBlock(block, dimensions, queryArray, bestByChunk, scanned, cancelBuffer)
                }
              } else {
                for (const [docId, block] of entry.docs.entries()) {
                  if (!activeDocIds.has(docId)) continue
                  scanned = scoreDenseVectorBlock(block, dimensions, queryArray, bestByChunk, scanned, cancelBuffer)
                }
              }
            } else {
              const vecRows = prepareCached(db, SQL_SCAN_ACTIVE_EMBEDDINGS).iterate(embedding.modelKey, dimensions, docIdJson)
              let scanned = 0
              for (const row of vecRows) {
                if (scanned > 0 && scanned % VECTOR_CANCEL_CHECK_INTERVAL === 0) {
                  throwIfWorkerAborted(cancelBuffer)
                }
                scanned += 1
                if (typeof row.chunk_id !== 'string' || !(row.vector instanceof Uint8Array)) continue
                const sim = cosine(decodeFloat32Vector(row.vector), queryArray)
                if (sim > 0 && Number.isFinite(sim)) {
                  const prev = bestByChunk.get(row.chunk_id) ?? 0
                  if (sim > prev) bestByChunk.set(row.chunk_id, sim)
                }
              }
            }
            denseRanked.push(
              ...[...bestByChunk.entries()]
                .map(([chunkId, score]) => ({ chunkId, score }))
                .sort((a, b) => b.score - a.score || a.chunkId.localeCompare(b.chunkId))
                .slice(0, oversample),
            )
          }
        }
      }

      const ranked = denseRanked.length > 0
        ? reciprocalRankFusion(
          [denseRanked.map(item => item.chunkId), lexicalRanked.map(item => item.chunkId)],
          [0.75, 0.25],
        ).slice(0, limit)
        : (includeCandidates === true
          ? reciprocalRankFusion([lexicalRanked.map(item => item.chunkId)], [1.0]).slice(0, limit)
          : lexicalRanked.slice(0, limit))

      const retrievalMode: RagliteWorkerSearchResult['retrievalMode'] = denseRanked.length > 0
        ? (lexicalRanked.length > 0 ? 'hybrid' : 'vector')
        : 'lexical'

      if (ranked.length === 0) return { hits: [], retrievalMode }

      const chunkIdJson = JSON.stringify(ranked.map(item => item.chunkId))
      const detailRows = prepareCached(db, SQL_SELECT_CHUNKS_BY_IDS).all(chunkIdJson)

      const locatedById = new Map<string, LocatedRow>()
      for (const raw of detailRows) {
        const parsed = parseLocatedRow(raw)
        if (parsed !== undefined) locatedById.set(parsed.chunkId, parsed)
      }

      const hits: KnowledgeSearchHit[] = []
      const candidates: RagliteRerankCandidate[] = []
      const anchorRows: LocatedRow[] = []
      for (const { chunkId, score } of ranked) {
        const row = locatedById.get(chunkId)
        if (row === undefined) continue
        hits.push(toSearchHit(row, score, queryPlan.highlightTerms))
        if (anchorRows.length < 2) anchorRows.push(row)
        if (includeCandidates === true) {
          candidates.push({
            chunkId,
            rrfScore: score,
            rerankText: buildRerankPassage(row),
          })
        }
      }

      const supportingHits = collectSupportingNeighbors(
        db,
        anchorRows,
        new Set(ranked.map(item => item.chunkId)),
        query,
        queryPlan.highlightTerms,
      )

      return {
        hits,
        retrievalMode,
        ...(supportingHits.length === 0 ? {} : { supportingHits }),
        ...(includeCandidates === true ? { candidates } : {}),
      }
    } finally {
      try {
        db.exec('ROLLBACK')
      } catch {
        // Ignore if transaction already terminated.
      }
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
      const detailRows = prepareCached(db, SQL_SELECT_CHUNKS_BY_IDS).all(JSON.stringify(topIds))

      const locatedById = new Map<string, LocatedRow>()
      for (const raw of detailRows) {
        const parsed = parseLocatedRow(raw)
        if (parsed !== undefined) locatedById.set(parsed.chunkId, parsed)
      }
      const orderedAnchors = topIds.flatMap((id) => {
        const row = locatedById.get(id)
        return row === undefined ? [] : [row]
      })
      const queryPlan = buildRagliteQueryPlan(query)
      return collectSupportingNeighbors(
        db,
        orderedAnchors,
        new Set([...topIds, ...excludeChunkIds]),
        query,
        queryPlan.highlightTerms,
      )
    } finally {
      try {
        db.exec('ROLLBACK')
      } catch {
        // Ignore if transaction already terminated.
      }
    }
  })
}
