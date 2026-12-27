import { AsyncLocalStorage } from 'node:async_hooks'
import { addAbortListener } from 'node:events'
import { isAbsolute, join } from 'node:path'
import { toAbortError } from '../abort-error.ts'
import { QueryEmbeddingCache } from '../embedding-cache.ts'
import { reportKnowledgeUnexpectedFallback } from '../events.ts'
import { isKnowledgeVector, type KnowledgeEmbeddingProvider } from '../local-embedding.ts'
import type { DocumentSliceRequest } from '../parsers.ts'
import { type KnowledgeRerankProvider, RERANK_TIMEOUT_MS } from '../rerank.ts'
import {
  disposeKnowledgeWorker,
  runSqliteWorkerTask,
  type SqliteWorkerTaskPayload,
  type SqliteWorkerTaskResultMap,
} from '../shared/sqlite-worker.ts'
import { pickDefined } from '../shared/utils.ts'
import type { KnowledgeChunk, KnowledgeFileFormat, KnowledgeSearchHit } from '../types.ts'
import { KNOWLEDGE_ORIGINAL_DIRECTORY } from '../upload.ts'
import {
  computeRagliteChunkHash,
  type RagliteCheckRevisionResult,
  type RagliteEncodedSegment,
  type RagliteReadSliceResult,
  type RagliteRevisionRef,
  type RagliteSourcePayload,
  type RagliteWorkerSearchResult,
  segmentRagliteText,
} from './sqlite-index.ts'

/** Request-scoped query-embedding deduplication across multi-library RAGLite searches. */
export interface RagliteSearchBatchScope {
  readonly embedCache: Map<string, Promise<readonly number[] | undefined>>
}

interface SharedBatchEmbedFlight {
  readonly controller: AbortController
  promise: Promise<readonly number[] | undefined>
  waiters: number
  settled: boolean
}

const sharedBatchEmbedFlights = new WeakMap<RagliteSearchBatchScope, Map<string, SharedBatchEmbedFlight>>()

function getBatchFlights(batchScope: RagliteSearchBatchScope): Map<string, SharedBatchEmbedFlight> {
  let flights = sharedBatchEmbedFlights.get(batchScope)
  if (flights === undefined) {
    flights = new Map()
    sharedBatchEmbedFlights.set(batchScope, flights)
  }
  return flights
}

function awaitSharedBatchEmbed(
  batchScope: RagliteSearchBatchScope,
  cacheKey: string,
  provider: KnowledgeEmbeddingProvider,
  query: string,
  callerSignal: AbortSignal,
): Promise<readonly number[] | undefined> {
  callerSignal.throwIfAborted()
  const cached = batchScope.embedCache.get(cacheKey)
  if (cached !== undefined) {
    return new Promise<readonly number[] | undefined>((resolve, reject) => {
      let done = false
      const cleanup = addAbortListener(callerSignal, () => {
        if (done) return
        done = true
        reject(toAbortError(callerSignal))
      })
      cached.then(
        (vector) => {
          if (done) return
          done = true
          cleanup[Symbol.dispose]()
          resolve(vector)
        },
        (error: unknown) => {
          if (batchScope.embedCache.get(cacheKey) === cached) {
            batchScope.embedCache.delete(cacheKey)
          }
          if (done) return
          done = true
          cleanup[Symbol.dispose]()
          reject(error instanceof Error ? error : new Error(String(error)))
        },
      )
    })
  }

  const flights = getBatchFlights(batchScope)
  let flight = flights.get(cacheKey)
  if (flight === undefined) {
    const controller = new AbortController()
    const created: SharedBatchEmbedFlight = {
      controller,
      promise: Promise.resolve(undefined),
      waiters: 0,
      settled: false,
    }
    const promise = (async (): Promise<readonly number[] | undefined> => {
      try {
        const [embedded] = await provider.embed([query], controller.signal)
        const vector = usableVector(embedded) ? embedded : undefined
        if (vector !== undefined && !controller.signal.aborted) {
          batchScope.embedCache.set(cacheKey, Promise.resolve(vector))
        }
        return vector
      } finally {
        created.settled = true
        if (flights.get(cacheKey) === created) {
          flights.delete(cacheKey)
        }
      }
    })()
    void promise.catch((error: unknown) => {
      if (created.waiters > 0 || controller.signal.aborted) return
      reportKnowledgeUnexpectedFallback('raglite-batch-embed-inflight', error, undefined, true)
    })
    created.promise = promise
    flight = created
    flights.set(cacheKey, flight)
  }

  const activeFlight = flight
  activeFlight.waiters += 1
  return new Promise<readonly number[] | undefined>((resolve, reject) => {
    let done = false
    const releaseWaiter = (abortReason?: Error): void => {
      if (done) return
      done = true
      abortCleanup[Symbol.dispose]()
      activeFlight.waiters -= 1
      if (activeFlight.waiters === 0 && !activeFlight.settled) {
        if (flights.get(cacheKey) === activeFlight) {
          flights.delete(cacheKey)
        }
        activeFlight.controller.abort(abortReason)
      }
    }
    const abortCleanup = addAbortListener(callerSignal, () => {
      const reason = toAbortError(callerSignal)
      releaseWaiter(reason)
      reject(reason)
    })
    activeFlight.promise.then(
      (vector) => {
        if (done) return
        releaseWaiter()
        resolve(vector)
      },
      (error: unknown) => {
        if (done) return
        releaseWaiter()
        reject(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
}

/** Async-scoped batch cache shared by parallel per-library searches in one multi-library query. */
export const ragliteSearchBatchScope = new AsyncLocalStorage<RagliteSearchBatchScope>()

/** Request-scoped verified original-bytes cache scoped strictly to one search citation verification pass. */
export interface RagliteReadBatchScope {
  readonly originals: Map<string, Uint8Array>
}

/** Async-scoped verified-original cache avoiding repeated disk reads and SHA-256 passes during `verifyRagliteSearch`. */
export const ragliteReadBatchScope = new AsyncLocalStorage<RagliteReadBatchScope>()

/** Search outcome returned by `RagliteEngine.searchWithMode`, including optional rerank telemetry. */
export interface RagliteEngineSearchOutcome extends RagliteWorkerSearchResult {
  readonly reranked?: true
  readonly rerankDegraded?: true
  readonly bailianEmbeddingFailed?: true
}

/** Durable index contract for source revisions selected by the owning workspace. */
export interface RagliteEngine {
  /** Embedding space configured for this engine instance. */
  readonly embeddingModelKey?: string | undefined
  /** Insert or refresh the extracted contents of one revision. */
  replace(source: RagliteSourcePayload, signal?: AbortSignal): Promise<void>
  /** Reports the model key after newly generated document vectors commit. */
  replaceWithMode?(source: RagliteSourcePayload, signal?: AbortSignal): Promise<string | undefined>
  /** Rank only the exact path and SHA-256 pairs supplied by the owner. */
  search(query: string, active: readonly RagliteRevisionRef[], limit: number, signal?: AbortSignal): Promise<readonly KnowledgeSearchHit[]>
  /** Report which retrieval lanes and optional reranker contributed candidates. */
  searchWithMode?(
    query: string,
    active: readonly RagliteRevisionRef[],
    limit: number,
    signal?: AbortSignal,
  ): Promise<RagliteEngineSearchOutcome>
  /** Reclaim an inactive revision. */
  remove?(path: string, sha256: string, signal?: AbortSignal): Promise<void>
  /** Check whether chunks and embeddings for a revision (or SHA donor) are already persisted. */
  checkRevision?(
    path: string,
    sha256: string,
    chunkHash?: string,
    vectorModel?: string,
    expectedSegments?: number,
    allowShaVectorReuse?: boolean,
    signal?: AbortSignal,
  ): Promise<RagliteCheckRevisionResult>
  /** Load cached chunks for an indexed revision or content-identical SHA-256 donor. */
  readChunks?(
    path: string,
    sha256: string,
    format?: KnowledgeFileFormat,
    markdownPath?: boolean,
    signal?: AbortSignal,
  ): Promise<readonly KnowledgeChunk[] | null>
  /** Read an exact single-chunk slice from SQLite without re-parsing the original package. */
  readSlice?(path: string, sha256: string, slice: DocumentSliceRequest, signal?: AbortSignal): Promise<RagliteReadSliceResult>
  /** Dispose any resident worker resources associated with this workspace index. */
  close?(): Promise<void> | void
}

const RAGLITE_EMBEDDING_BATCH = 32
const MAX_RAGLITE_SEARCH_RESULTS = 80
const RERANK_CANDIDATE_POOL = 20

function documentAllowedForScope(scope: 'knowledge-directory' | undefined, path: string): boolean {
  if (scope !== 'knowledge-directory') return true
  const prefix = `${KNOWLEDGE_ORIGINAL_DIRECTORY}/`
  if (!path.startsWith(prefix)) return false
  const name = path.slice(prefix.length)
  return name.length > 0 && name !== '.' && name !== '..' && !/[/\\]/u.test(name)
}

function normalizeRerankScore(raw: number, needsSigmoid: boolean): number {
  return needsSigmoid ? 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, raw)))) : Math.max(0, Math.min(1, raw))
}

function usableVector(value: unknown): value is readonly number[] {
  return isKnowledgeVector(value) && value.some(item => Math.fround(item) !== 0)
}

/**
 * Create a cross-platform `node:sqlite` + BM25F FTS5 + resident Worker engine for a workspace's private RAGLite directory.
 * @param directory - Absolute Host-owned directory for the workspace index.
 * @param embedding - Optional embedding provider or live settings getter.
 * @param rerank - Optional cross-encoder rerank provider or live settings getter.
 * @returns Stateful workspace RAGLite engine bound to `directory`.
 */
export function createNodeRagliteEngine(
  directory: string,
  embedding?: KnowledgeEmbeddingProvider | (() => KnowledgeEmbeddingProvider | undefined),
  rerank?: KnowledgeRerankProvider | (() => KnowledgeRerankProvider | undefined),
): RagliteEngine {
  if (!isAbsolute(directory)) throw new Error('knowledge: RAGLite 需要绝对索引路径。')
  const dbPath = join(directory, 'raglite-sqlite-v1.sqlite')
  const currentEmbedding = typeof embedding === 'function' ? embedding : () => embedding
  const currentRerank = typeof rerank === 'function' ? rerank : () => rerank
  const queryEmbeddingCache = new QueryEmbeddingCache()
  let lastEmbeddingModelKey: string | undefined
  let closed = false

  const assertOpen = (): void => {
    if (closed) throw new Error('knowledge: 当前 RAGLite 引擎已关闭。')
  }

  const runTask = <K extends SqliteWorkerTaskPayload['kind']>(
    payload: Extract<SqliteWorkerTaskPayload, { readonly kind: K }>,
    signal?: AbortSignal,
  ): Promise<SqliteWorkerTaskResultMap[K]> => {
    assertOpen()
    signal?.throwIfAborted()
    return runSqliteWorkerTask(dbPath, payload, signal === undefined ? undefined : { signal })
  }

  async function prepareSegments(
    source: RagliteSourcePayload,
    provider: KnowledgeEmbeddingProvider,
    signal?: AbortSignal,
  ): Promise<readonly RagliteEncodedSegment[] | undefined> {
    const rawParts: Array<{ readonly chunkIndex: number; readonly segmentIndex: number; readonly text: string }> = []
    for (const [chunkIndex, chunk] of source.chunks.entries()) {
      const prefix = [chunk.section, chunk.tableHeader].filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
      for (const [segmentIndex, seg] of segmentRagliteText(chunk.text).entries()) {
        rawParts.push({ chunkIndex, segmentIndex, text: prefix.length > 0 ? [...prefix, seg].join('\n') : seg })
      }
    }
    if (rawParts.length === 0) return undefined
    const encoded: RagliteEncodedSegment[] = []
    let expectedDim: number | undefined
    for (let offset = 0; offset < rawParts.length; offset += RAGLITE_EMBEDDING_BATCH) {
      signal?.throwIfAborted()
      const batch = rawParts.slice(offset, offset + RAGLITE_EMBEDDING_BATCH)
      const vectors = await provider.embed(batch.map(item => item.text), signal)
      expectedDim ??= vectors[0]?.length
      if (vectors.length !== batch.length || expectedDim === undefined
        || !vectors.every(v => usableVector(v) && v.length === expectedDim)) {
        throw new Error('knowledge: RAGLite 词向量批次维度无效。')
      }
      for (const [idx, part] of batch.entries()) {
        const vector = vectors[idx]
        if (vector !== undefined) encoded.push({ chunkIndex: part.chunkIndex, segmentIndex: part.segmentIndex, vector })
      }
    }
    return encoded
  }

  async function checkRevision(
    path: string,
    sha256: string,
    chunkHash?: string,
    vectorModel?: string,
    expectedSegments?: number,
    allowShaVectorReuse?: boolean,
    signal?: AbortSignal,
  ): Promise<RagliteCheckRevisionResult> {
    return runTask({
      kind: 'raglite-check-revision',
      request: { dbPath, path, sha256, ...pickDefined({ chunkHash, vectorModel, expectedSegments, allowShaVectorReuse }) },
    }, signal)
  }

  async function replaceWithMode(source: RagliteSourcePayload, signal?: AbortSignal): Promise<string | undefined> {
    assertOpen()
    signal?.throwIfAborted()
    const provider = currentEmbedding()
    const canEmbed = provider !== undefined && documentAllowedForScope(provider.documentScope, source.path) && source.chunks.length > 0
    const chunkHash = computeRagliteChunkHash(source.chunks)
    const revState = await checkRevision(
      source.path, source.sha256, chunkHash, canEmbed ? provider.modelKey : undefined, source.chunks.length, canEmbed, signal,
    )
    if (revState.hasChunks && (!canEmbed || revState.hasVectors)) return canEmbed ? provider.modelKey : undefined
    if (canEmbed) {
      try {
        if (revState.hasReusableShaVectors) {
          const cloned = await runTask({
            kind: 'raglite-replace',
            request: { dbPath, source, vectorModel: provider.modelKey, reuseShaVectors: true },
          }, signal)
          if (cloned.committedVectors) return provider.modelKey
        }
        const segments = await prepareSegments(source, provider, signal)
        if (segments !== undefined && segments.length > 0) {
          const outcome = await runTask({
            kind: 'raglite-replace',
            request: { dbPath, source, vectorModel: provider.modelKey, segments },
          }, signal)
          return outcome.committedVectors ? provider.modelKey : undefined
        }
      } catch {
        signal?.throwIfAborted()
        assertOpen()
        // Fall back to committing the FTS5 keyword index so retrieval stays available.
      }
    }
    if (revState.hasChunks) return undefined
    await runTask({ kind: 'raglite-replace', request: { dbPath, source } }, signal)
    return undefined
  }

  async function resolveQueryEmbedding(
    provider: KnowledgeEmbeddingProvider,
    query: string,
    signal?: AbortSignal,
  ): Promise<readonly number[] | undefined> {
    const batchScope = ragliteSearchBatchScope.getStore()
    return queryEmbeddingCache.getOrFetch(provider.modelKey, query, async (fetchSignal) => {
      if (batchScope !== undefined) {
        const cacheKey = `${provider.modelKey}\0${query}`
        return awaitSharedBatchEmbed(batchScope, cacheKey, provider, query, fetchSignal)
      }
      const [embedded] = await provider.embed([query], fetchSignal)
      return usableVector(embedded) ? embedded : undefined
    }, signal)
  }

  async function searchWithMode(
    query: string,
    active: readonly RagliteRevisionRef[],
    limit: number,
    signal?: AbortSignal,
  ): Promise<RagliteEngineSearchOutcome> {
    assertOpen()
    signal?.throwIfAborted()
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_RAGLITE_SEARCH_RESULTS) throw new RangeError('knowledge: RAGLite 检索条数无效。')
    if (query.trim().length === 0 || active.length === 0) return { hits: [], retrievalMode: 'lexical' }
    const provider = currentEmbedding()
    if (provider?.modelKey !== lastEmbeddingModelKey) {
      queryEmbeddingCache.clear()
      lastEmbeddingModelKey = provider?.modelKey
    }
    let queryEmbedding: { readonly modelKey: string; readonly vector: readonly number[] } | undefined
    let bailianEmbeddingFailed = false
    if (provider !== undefined && active.some(item => documentAllowedForScope(provider.documentScope, item.path))) {
      try {
        const vector = await resolveQueryEmbedding(provider, query, signal)
        if (vector !== undefined) queryEmbedding = { modelKey: provider.modelKey, vector }
        else if (provider.documentScope === 'knowledge-directory') bailianEmbeddingFailed = true
      } catch {
        signal?.throwIfAborted()
        assertOpen()
        if (provider.documentScope === 'knowledge-directory') bailianEmbeddingFailed = true
      }
    }
    const reranker = currentRerank()
    const useRerank = reranker !== undefined && active.some(item => documentAllowedForScope(reranker.documentScope, item.path))
    const initial = await runTask({
      kind: 'raglite-search',
      request: {
        dbPath,
        query,
        active,
        limit: useRerank ? Math.max(limit, RERANK_CANDIDATE_POOL) : limit,
        ...pickDefined({ includeCandidates: useRerank ? (true as const) : undefined, embedding: queryEmbedding }),
      },
    }, signal)
    const buildOutcome = (
      hits: readonly KnowledgeSearchHit[],
      supportingHits: readonly KnowledgeSearchHit[] | undefined,
      flags: { readonly reranked?: true; readonly rerankDegraded?: true } = {},
    ): RagliteEngineSearchOutcome => ({
      hits,
      retrievalMode: initial.retrievalMode,
      ...flags,
      ...pickDefined({
        bailianEmbeddingFailed: bailianEmbeddingFailed ? (true as const) : undefined,
        supportingHits: supportingHits !== undefined && supportingHits.length > 0 ? supportingHits : undefined,
      }),
    })

    if (
      reranker === undefined || !useRerank || initial.candidates === undefined || initial.candidates.length === 0
      || initial.hits.length !== initial.candidates.length
      || !initial.hits.every(hit => documentAllowedForScope(reranker.documentScope, hit.path))
    ) {
      return buildOutcome(initial.hits.slice(0, limit), initial.supportingHits)
    }

    const candidates = initial.candidates
    const timeoutSignal = AbortSignal.timeout(RERANK_TIMEOUT_MS)
    const combinedSignal = signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal])
    try {
      const scores = await reranker.rerank(query.trim(), candidates.map(c => c.rerankText), candidates.length, combinedSignal)
      signal?.throwIfAborted()
      const rawByIndex = new Map<number, number>()
      let needsSigmoid = false
      for (const item of scores) {
        if (item.index < 0 || item.index >= candidates.length || !Number.isFinite(item.relevanceScore)) continue
        rawByIndex.set(item.index, item.relevanceScore)
        if (item.relevanceScore < 0 || item.relevanceScore > 1) needsSigmoid = true
      }
      if (rawByIndex.size === 0) throw new Error('empty rerank response')
      const maxRrf = Math.max(...candidates.map(c => c.rrfScore), 1e-9)
      const selected = candidates.map((candidate, idx) => {
        const raw = rawByIndex.get(idx)
        const rerankNorm = raw === undefined ? 0 : normalizeRerankScore(raw, needsSigmoid)
        return { idx, chunkId: candidate.chunkId, fused: 0.75 * rerankNorm + 0.25 * (candidate.rrfScore / maxRrf) }
      }).sort((a, b) => b.fused - a.fused || a.idx - b.idx).slice(0, limit)
      const rerankedHits: KnowledgeSearchHit[] = selected.flatMap(({ idx, fused }) => {
        const hit = initial.hits[idx]
        if (hit === undefined) return []
        return [{ ...hit, score: fused > 0 ? Math.max(0.0001, Math.round(fused * 10_000) / 10_000) : 0 }]
      })
      const neighbors = await runTask({
        kind: 'raglite-neighbors',
        request: {
          dbPath,
          query,
          anchorChunkIds: selected.slice(0, 2).map(item => item.chunkId),
          excludeChunkIds: selected.map(item => item.chunkId),
        },
      }, signal)
      return buildOutcome(rerankedHits, neighbors, { reranked: true })
    } catch {
      signal?.throwIfAborted()
      assertOpen()
      return buildOutcome(initial.hits.slice(0, limit), initial.supportingHits, { rerankDegraded: true })
    }
  }

  return {
    get embeddingModelKey() { return currentEmbedding()?.modelKey },
    async replace(source, signal) { await replaceWithMode(source, signal) },
    replaceWithMode,
    async search(query, active, limit, signal) { return (await searchWithMode(query, active, limit, signal)).hits },
    searchWithMode,
    async remove(path, sha256, signal) { await runTask({ kind: 'raglite-remove', request: { dbPath, path, sha256 } }, signal) },
    checkRevision,
    readChunks: (path, sha256, format, markdownPath, signal) =>
      runTask({ kind: 'raglite-read-chunks', request: { dbPath, path, sha256, ...pickDefined({ format, markdownPath }) } }, signal),
    readSlice: (path, sha256, slice, signal) => runTask({
      kind: 'raglite-read-slice',
      request: {
        dbPath,
        path,
        sha256,
        ...pickDefined({ page: slice.page, sheet: slice.sheet, startLine: slice.startLine, endLine: slice.endLine }),
      },
    }, signal),
    async close() {
      closed = true
      queryEmbeddingCache.clear()
      lastEmbeddingModelKey = undefined
      await disposeKnowledgeWorker(dbPath)
    },
  }
}
