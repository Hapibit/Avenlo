/**
 * Adapted from CodfishYao/dsh-knowledge-base-local 1.2.6, commit
 * e98ccfc3ff9113f2dc686ff6eeec408331c466ee (MIT), src/store.js::KnowledgeStore.search
 * and src/embedding.js::queryVectorFor.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/codfish/search
 */

import { resolve as resolvePath } from 'node:path'
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import {
  buildBilingualQueryConcepts,
  expandBilingualEngineeringSynonyms,
  extractCompoundIdentifiers,
  hasOrderedProximity,
  isStructuralTocChunk,
  isTocQuery,
} from '../bm25.ts'
import type { CodfishSearchResult, SqliteKnowledgeHit } from './index.ts'
import { bm25, type CorpusStats, cosine, hashVector, normalizeVector, termFrequency, terms } from './tokenize.ts'

// Scoring defaults from Codfish 1.2.6 settings.js.
const HASH_DIMENSION = 1024
const VECTOR_WEIGHT = 0.55
const LEXICAL_WEIGHT = 0.45
const MIN_SCORE = 0.0001
const SCORE_YIELD_BATCH = 64
const MAX_CORPUS_CACHE_ENTRIES = 8
const MAX_CORPUS_CACHE_BYTES = 64 * 1024 * 1024
const MAX_UNKEYED_CORPUS_ENTRIES = 8
const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/gu
const WHITESPACE_RE = /\s/u

/** Optional connection-scoped cache coordinates passed by {@link searchCodfishIndex}. */
export interface CodfishRankOptions {
  readonly indexPath?: string
  readonly revision?: number
  readonly dataVersion?: number
  readonly prepare?: (sql: string) => StatementSync
}

interface CachedCodfishChunk {
  readonly path: string
  readonly sha256: string
  readonly index: number
  readonly title: string
  readonly heading: string
  readonly body: string
  readonly frequencies: ReadonlyMap<string, number>
  readonly uniqueTerms: number
  readonly modelVector: Float32Array | null
  readonly isToc: boolean
  hashedVector?: Float32Array
}

interface CodfishCorpusEntry {
  readonly cacheKey: string
  readonly dbPath: string | null
  readonly workspaceKey: string
  readonly revision: number
  readonly dataVersion: number
  readonly stats: CorpusStats
  readonly chunks: readonly CachedCodfishChunk[]
  readonly postings: ReadonlyMap<string, readonly number[]>
  readonly titlePostings: ReadonlyMap<string, readonly number[]>
  readonly cjkCharPostings: ReadonlyMap<string, readonly number[]>
  readonly vectorChunkIndices: readonly number[]
  readonly vocabTerms: readonly string[]
  readonly estimatedBytes: number
}

interface CorpusCacheTelemetry {
  corpusLoads: number
  corpusHits: number
  corpusInvalidations: number
}

const corpusCache = new Map<string, CodfishCorpusEntry>()
const unkeyedCorpusCache = new WeakMap<DatabaseSync, Map<string, CodfishCorpusEntry>>()
const corpusTelemetry = new Map<string, CorpusCacheTelemetry>()
let corpusCacheBytes = 0

function touchCorpusTelemetry(dbPath: string): CorpusCacheTelemetry {
  let stats = corpusTelemetry.get(dbPath)
  if (stats === undefined) {
    stats = { corpusLoads: 0, corpusHits: 0, corpusInvalidations: 0 }
    corpusTelemetry.set(dbPath, stats)
  }
  return stats
}

/**
 * Invalidate retained parsed Codfish corpus caches for one database or all databases.
 * @param indexPath - Optional SQLite database path; omitted clears all entries.
 */
export function invalidateCodfishCorpusCache(indexPath?: string): void {
  if (indexPath === undefined) {
    for (const entry of corpusCache.values()) {
      if (entry.dbPath !== null) touchCorpusTelemetry(entry.dbPath).corpusInvalidations += 1
    }
    corpusCache.clear()
    corpusCacheBytes = 0
    return
  }
  const resolved = resolvePath(indexPath)
  let removed = 0
  for (const [key, entry] of [...corpusCache.entries()]) {
    if (entry.dbPath !== resolved) continue
    corpusCache.delete(key)
    corpusCacheBytes = Math.max(0, corpusCacheBytes - entry.estimatedBytes)
    removed += 1
  }
  if (removed > 0) {
    touchCorpusTelemetry(resolved).corpusInvalidations += 1
  }
}

/**
 * Snapshot parsed Codfish corpus cache occupancy and hit/load telemetry.
 * @param indexPath - Optional SQLite database path filter.
 * @returns Corpus entry count, chunk count, estimated bytes, and load/hit/invalidation counters.
 */
export function getCodfishCorpusCacheStats(indexPath?: string): {
  readonly corpusEntries: number
  readonly corpusChunks: number
  readonly corpusBytes: number
  readonly corpusLoads: number
  readonly corpusHits: number
  readonly corpusInvalidations: number
} {
  if (indexPath === undefined) {
    let corpusChunks = 0
    for (const entry of corpusCache.values()) corpusChunks += entry.chunks.length
    let corpusLoads = 0
    let corpusHits = 0
    let corpusInvalidations = 0
    for (const item of corpusTelemetry.values()) {
      corpusLoads += item.corpusLoads
      corpusHits += item.corpusHits
      corpusInvalidations += item.corpusInvalidations
    }
    return {
      corpusEntries: corpusCache.size,
      corpusChunks,
      corpusBytes: corpusCacheBytes,
      corpusLoads,
      corpusHits,
      corpusInvalidations,
    }
  }
  const resolved = resolvePath(indexPath)
  let corpusEntries = 0
  let corpusChunks = 0
  let corpusBytes = 0
  for (const entry of corpusCache.values()) {
    if (entry.dbPath !== resolved) continue
    corpusEntries += 1
    corpusChunks += entry.chunks.length
    corpusBytes += entry.estimatedBytes
  }
  const stats = corpusTelemetry.get(resolved)
  return {
    corpusEntries,
    corpusChunks,
    corpusBytes,
    corpusLoads: stats?.corpusLoads ?? 0,
    corpusHits: stats?.corpusHits ?? 0,
    corpusInvalidations: stats?.corpusInvalidations ?? 0,
  }
}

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

function prepareStmt(db: DatabaseSync, sql: string, options?: CodfishRankOptions): StatementSync {
  return options?.prepare !== undefined ? options.prepare(sql) : db.prepare(sql)
}

function readStats(db: DatabaseSync, workspaceKey: string, cancelView?: Int32Array, options?: CodfishRankOptions): CorpusStats {
  throwIfCancelled(cancelView)
  const size = prepareStmt(
    db,
    'SELECT count(*) AS total, avg(unique_terms) AS average FROM codfish_chunks WHERE workspace_key = ?',
    options,
  ).get(workspaceKey)
  const df = new Map<string, number>()
  const rows = prepareStmt(
    db,
    'SELECT term, document_count FROM codfish_document_frequency WHERE workspace_key = ?',
    options,
  ).iterate(workspaceKey)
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

function resolveRevisionAndDataVersion(
  db: DatabaseSync,
  options?: CodfishRankOptions,
): { readonly revision: number; readonly dataVersion: number } {
  let revision = options?.revision
  if (revision === undefined) {
    const revRow = prepareStmt(db, 'SELECT revision FROM codfish_index_state WHERE id = 1', options).get()
    revision = typeof revRow?.revision === 'number' ? revRow.revision : 0
  }
  let dataVersion = options?.dataVersion
  if (dataVersion === undefined) {
    const dvRow = prepareStmt(db, 'PRAGMA data_version', options).get()
    dataVersion = typeof dvRow?.data_version === 'number' ? dvRow.data_version : 0
  }
  return { revision, dataVersion }
}

function setKeyedCorpusCache(cacheKey: string, entry: CodfishCorpusEntry): void {
  if (entry.estimatedBytes > MAX_CORPUS_CACHE_BYTES) return
  const existing = corpusCache.get(cacheKey)
  if (existing !== undefined) {
    corpusCache.delete(cacheKey)
    corpusCacheBytes = Math.max(0, corpusCacheBytes - existing.estimatedBytes)
  }
  for (const [oldestKey, oldest] of [...corpusCache.entries()]) {
    if (corpusCache.size + 1 <= MAX_CORPUS_CACHE_ENTRIES && corpusCacheBytes + entry.estimatedBytes <= MAX_CORPUS_CACHE_BYTES) {
      break
    }
    corpusCache.delete(oldestKey)
    corpusCacheBytes = Math.max(0, corpusCacheBytes - oldest.estimatedBytes)
  }
  corpusCache.set(cacheKey, entry)
  corpusCacheBytes += entry.estimatedBytes
}

function loadOrReuseCodfishCorpus(
  db: DatabaseSync,
  workspaceKey: string,
  cancelView?: Int32Array,
  options?: CodfishRankOptions,
): CodfishCorpusEntry {
  throwIfCancelled(cancelView)
  const resolvedDbPath = options?.indexPath === undefined ? null : resolvePath(options.indexPath)
  const { revision, dataVersion } = resolveRevisionAndDataVersion(db, options)
  const cacheKey = resolvedDbPath === null ? workspaceKey : `${resolvedDbPath}\0${workspaceKey}`

  if (resolvedDbPath !== null) {
    const cached = corpusCache.get(cacheKey)
    if (
      cached !== undefined
      && cached.workspaceKey === workspaceKey
      && cached.revision === revision
      && cached.dataVersion === dataVersion
    ) {
      corpusCache.delete(cacheKey)
      corpusCache.set(cacheKey, cached)
      touchCorpusTelemetry(resolvedDbPath).corpusHits += 1
      return cached
    }
    if (cached !== undefined) {
      corpusCache.delete(cacheKey)
      corpusCacheBytes = Math.max(0, corpusCacheBytes - cached.estimatedBytes)
      touchCorpusTelemetry(resolvedDbPath).corpusInvalidations += 1
    }
  } else {
    const perDb = unkeyedCorpusCache.get(db)
    const cached = perDb?.get(cacheKey)
    if (perDb !== undefined && cached !== undefined && cached.revision === revision && cached.dataVersion === dataVersion) {
      perDb.delete(cacheKey)
      perDb.set(cacheKey, cached)
      return cached
    }
  }

  const stats = readStats(db, workspaceKey, cancelView, options)
  throwIfCancelled(cancelView)

  const chunks: CachedCodfishChunk[] = []
  const postings = new Map<string, number[]>()
  const titlePostings = new Map<string, number[]>()
  const cjkCharPostings = new Map<string, number[]>()
  const vectorChunkIndices: number[] = []
  let estimatedBytes = 0

  const rows = prepareStmt(
    db,
    `SELECT source_path, source_sha, chunk_number, title, heading, body, term_frequency, unique_terms, model_vector
     FROM codfish_chunks WHERE workspace_key = ? ORDER BY source_path, chunk_number`,
    options,
  ).iterate(workspaceKey)

  let loaded = 0
  for (const row of rows) {
    if (loaded > 0 && loaded % SCORE_YIELD_BATCH === 0) throwIfCancelled(cancelView)
    loaded += 1
    if (
      typeof row.source_path !== 'string'
      || typeof row.source_sha !== 'string'
      || typeof row.chunk_number !== 'number'
      || typeof row.title !== 'string'
      || typeof row.heading !== 'string'
      || typeof row.body !== 'string'
      || typeof row.term_frequency !== 'string'
      || typeof row.unique_terms !== 'number'
    ) {
      throw new Error('knowledge: Codfish 分块索引损坏。')
    }
    const frequencies = parseFrequencies(row.term_frequency)
    const modelVector = row.model_vector instanceof Uint8Array ? readModelVector(row.model_vector) : null
    const chunkIndex = chunks.length
    chunks.push({
      path: row.source_path,
      sha256: row.source_sha,
      index: row.chunk_number,
      title: row.title,
      heading: row.heading,
      body: row.body,
      frequencies,
      uniqueTerms: row.unique_terms,
      modelVector,
      isToc: isStructuralTocChunk(row.heading.length > 0 ? row.heading : undefined, row.body),
    })
    estimatedBytes += (row.title.length + row.heading.length + row.body.length) * 2
      + frequencies.size * 48
      + (modelVector?.byteLength ?? 0)
    if (modelVector !== null) {
      vectorChunkIndices.push(chunkIndex)
    }
    for (const term of frequencies.keys()) {
      let bucket = postings.get(term)
      if (bucket === undefined) {
        bucket = []
        postings.set(term, bucket)
      }
      bucket.push(chunkIndex)
    }
    if (row.title.length > 0) {
      for (const titleTerm of new Set(terms(row.title))) {
        let bucket = titlePostings.get(titleTerm)
        if (bucket === undefined) {
          bucket = []
          titlePostings.set(titleTerm, bucket)
        }
        bucket.push(chunkIndex)
      }
    }
    const seenCjk = new Set<string>()
    for (const field of [row.title, row.heading, row.body]) {
      if (field.length === 0) continue
      CJK_CHAR_RE.lastIndex = 0
      for (const m of field.matchAll(CJK_CHAR_RE)) {
        const ch = m[0]
        if (seenCjk.has(ch)) continue
        seenCjk.add(ch)
        let bucket = cjkCharPostings.get(ch)
        if (bucket === undefined) {
          bucket = []
          cjkCharPostings.set(ch, bucket)
        }
        bucket.push(chunkIndex)
      }
    }
  }

  const vocabSet = new Set<string>(postings.keys())
  for (const term of titlePostings.keys()) vocabSet.add(term)

  const entry: CodfishCorpusEntry = {
    cacheKey,
    dbPath: resolvedDbPath,
    workspaceKey,
    revision,
    dataVersion,
    stats,
    chunks,
    postings,
    titlePostings,
    cjkCharPostings,
    vectorChunkIndices,
    vocabTerms: [...vocabSet],
    estimatedBytes,
  }

  if (resolvedDbPath !== null) {
    touchCorpusTelemetry(resolvedDbPath).corpusLoads += 1
    setKeyedCorpusCache(cacheKey, entry)
  } else {
    let perDb = unkeyedCorpusCache.get(db)
    if (perDb === undefined) {
      perDb = new Map()
      unkeyedCorpusCache.set(db, perDb)
    }
    if (perDb.has(cacheKey)) {
      perDb.delete(cacheKey)
    }
    while (perDb.size >= MAX_UNKEYED_CORPUS_ENTRIES) {
      const oldestKey = perDb.keys().next().value
      if (oldestKey === undefined) break
      perDb.delete(oldestKey)
    }
    perDb.set(cacheKey, entry)
  }
  return entry
}

interface PreparedCorpusSearch {
  readonly corpus: CodfishCorpusEntry
  readonly normalizedQuery: string
  readonly lowerQuery: string
  readonly queryTerms: readonly string[]
  readonly synonymTerms: readonly string[]
  readonly compoundIds: readonly string[]
  readonly queryConcepts: readonly (readonly string[])[]
  readonly orderedTerms: readonly string[]
  readonly tocRequested: boolean
  readonly localQuery: Float32Array
  readonly denseQuery: Float32Array
  readonly hasDense: boolean
  readonly prefix: string | null
  readonly directoryPrefix: string | null
  readonly termMatched: Uint8Array
  readonly candidateIndices: readonly number[] | null
}

function prepareCodfishCorpusSearch(
  db: DatabaseSync,
  workspaceKey: string,
  query: string,
  pathPrefix: string | undefined,
  queryVector: readonly number[] | undefined,
  cancelView?: Int32Array,
  options?: CodfishRankOptions,
): PreparedCorpusSearch {
  const normalizedQuery = query.normalize('NFKC')
  const lowerQuery = normalizedQuery.toLowerCase()
  const queryTerms = terms(normalizedQuery)
  const synonymPhrases = expandBilingualEngineeringSynonyms(normalizedQuery)
  const synonymTerms = [...new Set(synonymPhrases.flatMap(phrase => terms(phrase)))].filter(
    term => !queryTerms.includes(term),
  )
  const compoundIds = extractCompoundIdentifiers(normalizedQuery)
  const queryConcepts = buildBilingualQueryConcepts(normalizedQuery)
  const orderedTerms = queryConcepts
    .map(variants => variants[0])
    .filter((item): item is string => typeof item === 'string' && item.length >= 2)
  const tocRequested = isTocQuery(normalizedQuery)
  const allMatchTerms = [...new Set([...queryTerms, ...synonymTerms])]
  const corpus = loadOrReuseCodfishCorpus(db, workspaceKey, cancelView, options)
  throwIfCancelled(cancelView)
  const localQuery = hashVector(termFrequency(queryTerms), HASH_DIMENSION, corpus.stats)
  const denseQuery = Float32Array.from(queryVector ?? [])
  const hasDense = denseQuery.length > 0 && denseQuery.length <= 4096 && normalizeVector(denseQuery)
  const prefix = pathPrefix || null
  const termMatched = new Uint8Array(corpus.chunks.length)
  const candidateSet = new Set<number>()
  let needFullScan = false
  for (const term of allMatchTerms) {
    const indices = corpus.postings.get(term)
    if (indices !== undefined) {
      for (const idx of indices) {
        termMatched[idx] = 1
        candidateSet.add(idx)
      }
    }
    const titleIndices = corpus.titlePostings.get(term)
    if (titleIndices !== undefined) {
      for (const idx of titleIndices) {
        candidateSet.add(idx)
      }
    }
  }
  if (hasDense) {
    for (const idx of corpus.vectorChunkIndices) {
      const vec = corpus.chunks[idx]?.modelVector
      if (vec !== null && vec !== undefined && vec.length === denseQuery.length) {
        candidateSet.add(idx)
      }
    }
  }
  if (lowerQuery.length > 0) {
    CJK_CHAR_RE.lastIndex = 0
    const cjkChars = lowerQuery.match(CJK_CHAR_RE)
    if (cjkChars !== null && cjkChars.length > 0) {
      let rarestList: readonly number[] | undefined
      for (const ch of new Set(cjkChars)) {
        const list = corpus.cjkCharPostings.get(ch)
        if (list === undefined || list.length === 0) {
          rarestList = []
          break
        }
        if (rarestList === undefined || list.length < rarestList.length) {
          rarestList = list
        }
      }
      if (allMatchTerms.length === 0) {
        if (rarestList !== undefined) {
          for (const idx of rarestList) candidateSet.add(idx)
        }
      } else if (rarestList !== undefined && rarestList.length < 64) {
        for (const idx of rarestList) candidateSet.add(idx)
      }
    } else if (allMatchTerms.length === 0 || (!WHITESPACE_RE.test(lowerQuery) && /[+#]/u.test(lowerQuery))) {
      needFullScan = true
    } else if (!WHITESPACE_RE.test(lowerQuery) && lowerQuery.length >= 2) {
      for (const vocabTerm of corpus.vocabTerms) {
        if (vocabTerm.includes(lowerQuery)) {
          for (const idx of corpus.postings.get(vocabTerm) ?? []) candidateSet.add(idx)
          for (const idx of corpus.titlePostings.get(vocabTerm) ?? []) candidateSet.add(idx)
        }
      }
    }
  }
  const candidateIndices = needFullScan ? null : [...candidateSet].sort((a, b) => a - b)
  return {
    corpus,
    normalizedQuery,
    lowerQuery,
    queryTerms,
    synonymTerms,
    compoundIds,
    queryConcepts,
    orderedTerms,
    tocRequested,
    localQuery,
    denseQuery,
    hasDense,
    prefix,
    directoryPrefix: prefix === null ? null : `${prefix}/`,
    termMatched,
    candidateIndices,
  }
}

function scoreCorpusChunk(
  chunkIndex: number,
  prepared: PreparedCorpusSearch,
): { readonly hit: SqliteKnowledgeHit; readonly lexical: boolean; readonly vector: boolean } | undefined {
  const chunk = prepared.corpus.chunks[chunkIndex]
  if (chunk === undefined) return undefined
  if (
    prepared.prefix !== null
    && chunk.path !== prepared.prefix
    && (prepared.directoryPrefix === null || !chunk.path.startsWith(prepared.directoryPrefix))
  ) {
    return undefined
  }
  const termMatch = prepared.termMatched[chunkIndex] === 1
  const q = prepared.lowerQuery
  const headingMatch = q.length > 0 && chunk.heading.includes(q)
  const titleMatch = q.length > 0 && chunk.title.includes(q)
  const bodyMatch = q.length > 0 && chunk.body.includes(q)
  const matchingDense = prepared.hasDense
    && chunk.modelVector !== null
    && chunk.modelVector.length === prepared.denseQuery.length

  if (!termMatch && !headingMatch && !titleMatch && !bodyMatch && !matchingDense) {
    return undefined
  }

  const boost = (headingMatch ? 0.12 : 0) + (titleMatch ? 0.1 : 0) + (bodyMatch ? 0.08 : 0)
  let lexicalRaw = 0
  let hashedCosine = 0
  let compoundBonus = 0
  if (termMatch) {
    lexicalRaw = bm25(chunk.frequencies, prepared.queryTerms, prepared.corpus.stats, chunk.uniqueTerms)
    if (prepared.synonymTerms.length > 0) {
      lexicalRaw += 0.45 * bm25(chunk.frequencies, prepared.synonymTerms, prepared.corpus.stats, chunk.uniqueTerms)
    }
    if (prepared.compoundIds.length > 0) {
      const matched = prepared.compoundIds.filter(cid => chunk.frequencies.has(cid)).length
      if (matched > 0) {
        compoundBonus = 0.15 * (matched / prepared.compoundIds.length)
      }
    }
    // Require a shared term before admitting a local hash score. Hash buckets may collide.
    if (!matchingDense) {
      chunk.hashedVector ??= hashVector(chunk.frequencies, HASH_DIMENSION, prepared.corpus.stats)
      hashedCosine = Math.max(0, cosine(chunk.hashedVector, prepared.localQuery))
    }
  }
  const lexical = lexicalRaw / (lexicalRaw + 6)
  const dense = matchingDense
    ? Math.max(0, cosine(chunk.modelVector, prepared.denseQuery))
    : 0
  let score = VECTOR_WEIGHT * (dense + hashedCosine) + LEXICAL_WEIGHT * lexical + boost + compoundBonus

  const isLexicalHit = lexicalRaw > 0 || boost > 0
  if (isLexicalHit && (prepared.queryConcepts.length > 1 || prepared.queryTerms.length > 1)) {
    if (prepared.queryConcepts.length > 1) {
      let matchedConcepts = 0
      for (const variants of prepared.queryConcepts) {
        if (variants.some(v => chunk.title.includes(v) || chunk.heading.includes(v) || chunk.body.includes(v))) {
          matchedConcepts += 1
        }
      }
      const coverage = matchedConcepts / prepared.queryConcepts.length
      if (matchedConcepts === prepared.queryConcepts.length) {
        score += 0.14
      } else if (dense === 0) {
        score *= 0.55 + 0.45 * coverage
      }
    } else {
      let matchedTerms = 0
      for (const term of prepared.queryTerms) {
        if (chunk.frequencies.has(term) || chunk.body.includes(term) || chunk.heading.includes(term)) {
          matchedTerms += 1
        }
      }
      if (matchedTerms === prepared.queryTerms.length) {
        score += 0.10
      } else if (dense === 0 && matchedTerms > 0) {
        score *= 0.65 + 0.35 * (matchedTerms / prepared.queryTerms.length)
      }
    }

    if (prepared.orderedTerms.length >= 2) {
      if (hasOrderedProximity(chunk.heading, prepared.orderedTerms)) {
        score += 0.08
      } else if (hasOrderedProximity(chunk.body, prepared.orderedTerms)) {
        score += 0.05
      }
    }
  }

  if (!prepared.tocRequested && chunk.isToc) {
    score *= 0.2
  }
  if (!Number.isFinite(score) || score <= MIN_SCORE) return undefined
  return {
    hit: { path: chunk.path, sha256: chunk.sha256, index: chunk.index, score },
    lexical: isLexicalHit,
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
 * @param options - Optional connection-scoped cache coordinates.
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
  options?: CodfishRankOptions,
): CodfishSearchResult {
  const cancelView = createCancelView(cancelBuffer)
  throwIfCancelled(cancelView)
  const prepared = prepareCodfishCorpusSearch(db, workspaceKey, query, pathPrefix, queryVector, cancelView, options)
  throwIfCancelled(cancelView)
  const hits: SqliteKnowledgeHit[] = []
  let lexicalMatches = false
  let vectorMatches = false
  const indices = prepared.candidateIndices
  const totalCount = indices === null ? prepared.corpus.chunks.length : indices.length
  for (let pos = 0; pos < totalCount; pos += 1) {
    if (pos > 0 && pos % SCORE_YIELD_BATCH === 0) throwIfCancelled(cancelView)
    const chunkIndex = indices === null ? pos : indices[pos]
    if (chunkIndex === undefined) continue
    const scored = scoreCorpusChunk(chunkIndex, prepared)
    if (scored === undefined) continue
    lexicalMatches ||= scored.lexical
    vectorMatches ||= scored.vector
    hits.push(scored.hit)
  }
  return finalizeCodfishSearch(hits, limit, lexicalMatches, vectorMatches)
}
