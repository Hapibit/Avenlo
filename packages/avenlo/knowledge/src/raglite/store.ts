import { AsyncLocalStorage } from 'node:async_hooks'
import { lstat, mkdir, readFile, realpath } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { z } from 'zod'
import type { WorkspaceKnowledgeAccess } from '../access.ts'
import { disposeKnowledgeWorker, runSqliteWorkerTask } from '../codfish/index.ts'
import { QueryEmbeddingCache } from '../embedding-cache.ts'
import { isKnowledgeVector, type KnowledgeEmbeddingProvider } from '../local-embedding.ts'
import { detectKnowledgeFormat, extractDocumentOutline, parseDocumentBytes, readDocumentSlice } from '../parsers.ts'
import type { DocumentSliceRequest, ParsedDocumentResult } from '../parsers.ts'
import { RERANK_TIMEOUT_MS, type KnowledgeRerankProvider } from '../rerank.ts'
import { DEFAULT_MAX_FILE_BYTES } from '../store.ts'
import type { KnowledgeSearchOptions, KnowledgeSyncOptions } from '../store.ts'
import type {
  KnowledgeChunk, KnowledgeFileDetail, KnowledgeFileFormat, KnowledgeFilePage, KnowledgeOutlineResult, KnowledgePdfOcr,
  KnowledgeReadResult, KnowledgeSearchHit, KnowledgeSearchResponse, KnowledgeStatus, KnowledgeSyncSummary,
  KnowledgeUploadReceipt,
} from '../types.ts'
import { assertKnowledgeUploadName, KNOWLEDGE_ORIGINAL_DIRECTORY, KnowledgeUploadError } from '../upload.ts'
import type { WorkspaceKnowledgeUpload } from '../upload.ts'
import { resolveInsideWorkspace } from '../workspace.ts'
import {
  assertPrivateDirectory, checkStoredOriginal, discardOriginal, isMissing, logicalLibraryOriginalPath,
  logicalOriginalPath, ORIGINAL_SLOT_PATTERN, originalRevisionId, readStoredOriginal, stageOriginal, UnavailableOriginalError,
} from './originals.ts'
import type { StoredOriginal } from './originals.ts'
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
  search(
    query: string,
    active: readonly RagliteRevisionRef[],
    limit: number,
    signal?: AbortSignal,
  ): Promise<readonly KnowledgeSearchHit[]>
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
  readSlice?(
    path: string,
    sha256: string,
    slice: DocumentSliceRequest,
    signal?: AbortSignal,
  ): Promise<RagliteReadSliceResult>
  /** Dispose any resident worker resources associated with this workspace index. */
  close?(): Promise<void> | void
}

const RAGLITE_EMBEDDING_BATCH = 32
const MAX_RAGLITE_SEARCH_RESULTS = 80
const RERANK_CANDIDATE_POOL = 20
const VALID_RAGLITE_FORMATS: ReadonlySet<KnowledgeFileFormat> = new Set([
  'pdf', 'docx', 'pptx', 'xlsx', 'csv', 'tsv', 'text',
])

function documentAllowedForScope(scope: 'knowledge-directory' | undefined, path: string): boolean {
  if (scope !== 'knowledge-directory') return true
  const prefix = `${KNOWLEDGE_ORIGINAL_DIRECTORY}/`
  if (!path.startsWith(prefix)) return false
  const name = path.slice(prefix.length)
  return name.length > 0 && name !== '.' && name !== '..' && !/[/\\]/u.test(name)
}

function normalizeRerankScore(raw: number, needsSigmoid: boolean): number {
  if (needsSigmoid) {
    return 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, raw))))
  }
  return Math.max(0, Math.min(1, raw))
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
    if (closed) {
      throw new Error('knowledge: 当前 RAGLite 引擎已关闭。')
    }
  }

  async function prepareSegments(
    source: RagliteSourcePayload,
    provider: KnowledgeEmbeddingProvider,
    signal?: AbortSignal,
  ): Promise<readonly RagliteEncodedSegment[] | undefined> {
    const rawParts: Array<{ readonly chunkIndex: number; readonly segmentIndex: number; readonly text: string }> = []
    for (const [chunkIndex, chunk] of source.chunks.entries()) {
      const prefixParts = [chunk.section, chunk.tableHeader].filter(
        (part): part is string => typeof part === 'string' && part.trim().length > 0,
      )
      for (const [segmentIndex, segmentText] of segmentRagliteText(chunk.text).entries()) {
        const text = prefixParts.length > 0 ? [...prefixParts, segmentText].join('\n') : segmentText
        rawParts.push({ chunkIndex, segmentIndex, text })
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
        || !vectors.every(vec => usableVector(vec) && vec.length === expectedDim)) {
        throw new Error('knowledge: RAGLite 词向量批次维度无效。')
      }
      for (const [idx, part] of batch.entries()) {
        const vector = vectors[idx]
        if (vector !== undefined) {
          encoded.push({ chunkIndex: part.chunkIndex, segmentIndex: part.segmentIndex, vector })
        }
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
    assertOpen()
    signal?.throwIfAborted()
    return runSqliteWorkerTask(
      dbPath,
      {
        kind: 'raglite-check-revision',
        request: {
          dbPath,
          path,
          sha256,
          ...(chunkHash === undefined ? {} : { chunkHash }),
          ...(vectorModel === undefined ? {} : { vectorModel }),
          ...(expectedSegments === undefined ? {} : { expectedSegments }),
          ...(allowShaVectorReuse === undefined ? {} : { allowShaVectorReuse }),
        },
      },
      signal === undefined ? undefined : { signal },
    )
  }

  async function replaceWithMode(source: RagliteSourcePayload, signal?: AbortSignal): Promise<string | undefined> {
    assertOpen()
    signal?.throwIfAborted()
    const provider = currentEmbedding()
    const canEmbed = provider !== undefined
      && documentAllowedForScope(provider.documentScope, source.path)
      && source.chunks.length > 0
    const chunkHash = computeRagliteChunkHash(source.chunks)
    const revState = await checkRevision(
      source.path,
      source.sha256,
      chunkHash,
      canEmbed ? provider.modelKey : undefined,
      source.chunks.length,
      canEmbed,
      signal,
    )
    if (revState.hasChunks && (!canEmbed || revState.hasVectors)) {
      return canEmbed ? provider.modelKey : undefined
    }
    if (canEmbed) {
      try {
        if (revState.hasReusableShaVectors) {
          assertOpen()
          const cloned = await runSqliteWorkerTask(
            dbPath,
            {
              kind: 'raglite-replace',
              request: { dbPath, source, vectorModel: provider.modelKey, reuseShaVectors: true },
            },
            signal === undefined ? undefined : { signal },
          )
          if (cloned.committedVectors) return provider.modelKey
        }
        const segments = await prepareSegments(source, provider, signal)
        if (segments !== undefined && segments.length > 0) {
          assertOpen()
          const outcome = await runSqliteWorkerTask(
            dbPath,
            { kind: 'raglite-replace', request: { dbPath, source, vectorModel: provider.modelKey, segments } },
            signal === undefined ? undefined : { signal },
          )
          return outcome.committedVectors ? provider.modelKey : undefined
        }
      } catch {
        signal?.throwIfAborted()
        assertOpen()
        // Fall back to committing the FTS5 keyword index so retrieval stays available.
      }
    }
    if (revState.hasChunks) return undefined
    assertOpen()
    await runSqliteWorkerTask(
      dbPath,
      { kind: 'raglite-replace', request: { dbPath, source } },
      signal === undefined ? undefined : { signal },
    )
    return undefined
  }

  async function searchWithMode(
    query: string,
    active: readonly RagliteRevisionRef[],
    limit: number,
    signal?: AbortSignal,
  ): Promise<RagliteEngineSearchOutcome> {
    assertOpen()
    signal?.throwIfAborted()
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_RAGLITE_SEARCH_RESULTS) {
      throw new RangeError('knowledge: RAGLite 检索条数无效。')
    }
    if (query.trim().length === 0 || active.length === 0) return { hits: [], retrievalMode: 'lexical' }
    const provider = currentEmbedding()
    const activeModelKey = provider?.modelKey
    if (activeModelKey !== lastEmbeddingModelKey) {
      queryEmbeddingCache.clear()
      lastEmbeddingModelKey = activeModelKey
    }
    let queryEmbedding: { readonly modelKey: string; readonly vector: readonly number[] } | undefined
    let bailianEmbeddingFailed = false
    if (provider !== undefined && active.some(item => documentAllowedForScope(provider.documentScope, item.path))) {
      try {
        const batchScope = ragliteSearchBatchScope.getStore()
        const vector = await queryEmbeddingCache.getOrFetch(
          provider.modelKey,
          query,
          async (fetchSignal) => {
            if (batchScope !== undefined) {
              const cacheKey = `${provider.modelKey}\0${query}`
              let pending = batchScope.embedCache.get(cacheKey)
              if (pending === undefined) {
                pending = provider.embed([query], fetchSignal).then(
                  ([embedded]) => (usableVector(embedded) ? embedded : undefined),
                  (error: unknown) => {
                    if (fetchSignal.aborted) throw error
                    return undefined
                  },
                )
                batchScope.embedCache.set(cacheKey, pending)
              }
              return pending
            }
            const [embedded] = await provider.embed([query], fetchSignal)
            return usableVector(embedded) ? embedded : undefined
          },
          signal,
        )
        if (vector !== undefined) {
          queryEmbedding = { modelKey: provider.modelKey, vector }
        } else if (provider.documentScope === 'knowledge-directory') {
          bailianEmbeddingFailed = true
        }
      } catch {
        signal?.throwIfAborted()
        assertOpen()
        if (provider.documentScope === 'knowledge-directory') {
          bailianEmbeddingFailed = true
        }
      }
    }
    assertOpen()
    const reranker = currentRerank()
    const useRerank = reranker !== undefined
      && active.every(item => documentAllowedForScope(reranker.documentScope, item.path))
    const fetchLimit = useRerank ? Math.max(limit, RERANK_CANDIDATE_POOL) : limit

    const initial = await runSqliteWorkerTask(
      dbPath,
      {
        kind: 'raglite-search',
        request: {
          dbPath,
          query,
          active,
          limit: fetchLimit,
          ...(useRerank ? { includeCandidates: true } : {}),
          ...(queryEmbedding === undefined ? {} : { embedding: queryEmbedding }),
        },
      },
      signal === undefined ? undefined : { signal },
    )

    if (
      reranker === undefined
      || !useRerank
      || initial.candidates === undefined
      || initial.candidates.length === 0
      || initial.hits.length !== initial.candidates.length
      || !initial.hits.every(hit => documentAllowedForScope(reranker.documentScope, hit.path))
    ) {
      const slicedHits = initial.hits.slice(0, limit)
      return {
        hits: slicedHits,
        retrievalMode: initial.retrievalMode,
        ...(bailianEmbeddingFailed ? { bailianEmbeddingFailed: true } : {}),
        ...(initial.supportingHits === undefined ? {} : { supportingHits: initial.supportingHits }),
      }
    }

    const candidates = initial.candidates
    const timeoutSignal = AbortSignal.timeout(RERANK_TIMEOUT_MS)
    const combinedSignal = signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal])
    try {
      const scores = await reranker.rerank(
        query.trim(),
        candidates.map(candidate => candidate.rerankText),
        candidates.length,
        combinedSignal,
      )
      signal?.throwIfAborted()
      const rawByIndex = new Map<number, number>()
      let needsSigmoid = false
      for (const item of scores) {
        if (item.index < 0 || item.index >= candidates.length || !Number.isFinite(item.relevanceScore)) continue
        rawByIndex.set(item.index, item.relevanceScore)
        if (item.relevanceScore < 0 || item.relevanceScore > 1) needsSigmoid = true
      }
      if (rawByIndex.size === 0) {
        throw new Error('empty rerank response')
      }
      const maxRrf = Math.max(...candidates.map(candidate => candidate.rrfScore), 1e-9)
      const fusedOrder = candidates.map((candidate, idx) => {
        const rawScore = rawByIndex.get(idx)
        const rerankNorm = rawScore === undefined ? 0 : normalizeRerankScore(rawScore, needsSigmoid)
        const rrfNorm = candidate.rrfScore / maxRrf
        const fused = 0.75 * rerankNorm + 0.25 * rrfNorm
        return { idx, chunkId: candidate.chunkId, fused }
      }).sort((a, b) => b.fused - a.fused || a.idx - b.idx)

      const selected = fusedOrder.slice(0, limit)
      const rerankedHits: KnowledgeSearchHit[] = selected.flatMap(({ idx, fused }) => {
        const hit = initial.hits[idx]
        if (hit === undefined) return []
        const rounded = fused > 0 ? Math.max(0.0001, Math.round(fused * 10_000) / 10_000) : 0
        return [{ ...hit, score: rounded }]
      })
      const top2AnchorIds = selected.slice(0, 2).map(item => item.chunkId)
      const topLimitIds = selected.map(item => item.chunkId)
      assertOpen()
      const neighbors = await runSqliteWorkerTask(
        dbPath,
        {
          kind: 'raglite-neighbors',
          request: {
            dbPath,
            query,
            anchorChunkIds: top2AnchorIds,
            excludeChunkIds: topLimitIds,
          },
        },
        signal === undefined ? undefined : { signal },
      )
      return {
        hits: rerankedHits,
        retrievalMode: initial.retrievalMode,
        reranked: true,
        ...(bailianEmbeddingFailed ? { bailianEmbeddingFailed: true } : {}),
        ...(neighbors.length === 0 ? {} : { supportingHits: neighbors }),
      }
    } catch {
      signal?.throwIfAborted()
      assertOpen()
      return {
        hits: initial.hits.slice(0, limit),
        retrievalMode: initial.retrievalMode,
        rerankDegraded: true,
        ...(bailianEmbeddingFailed ? { bailianEmbeddingFailed: true } : {}),
        ...(initial.supportingHits === undefined ? {} : { supportingHits: initial.supportingHits }),
      }
    }
  }

  return {
    get embeddingModelKey() {
      return currentEmbedding()?.modelKey
    },
    async replace(source, signal) {
      await replaceWithMode(source, signal)
    },
    replaceWithMode,
    async search(query, active, limit, signal) {
      return (await searchWithMode(query, active, limit, signal)).hits
    },
    searchWithMode,
    async remove(path, sha256, signal) {
      assertOpen()
      signal?.throwIfAborted()
      await runSqliteWorkerTask(
        dbPath,
        { kind: 'raglite-remove', request: { dbPath, path, sha256 } },
        signal === undefined ? undefined : { signal },
      )
    },
    checkRevision,
    async readChunks(path, sha256, format, markdownPath, signal) {
      assertOpen()
      signal?.throwIfAborted()
      return await runSqliteWorkerTask(
        dbPath,
        {
          kind: 'raglite-read-chunks',
          request: {
            dbPath,
            path,
            sha256,
            ...(format === undefined ? {} : { format }),
            ...(markdownPath === undefined ? {} : { markdownPath }),
          },
        },
        signal === undefined ? undefined : { signal },
      )
    },
    async readSlice(path, sha256, slice, signal) {
      assertOpen()
      signal?.throwIfAborted()
      return await runSqliteWorkerTask(
        dbPath,
        {
          kind: 'raglite-read-slice',
          request: {
            dbPath,
            path,
            sha256,
            ...(slice.page === undefined ? {} : { page: slice.page }),
            ...(slice.sheet === undefined ? {} : { sheet: slice.sheet }),
            ...(slice.startLine === undefined ? {} : { startLine: slice.startLine }),
            ...(slice.endLine === undefined ? {} : { endLine: slice.endLine }),
          },
        },
        signal === undefined ? undefined : { signal },
      )
    },
    async close() {
      closed = true
      queryEmbeddingCache.clear()
      lastEmbeddingModelKey = undefined
      await disposeKnowledgeWorker(dbPath)
    },
  }
}

const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u)
const originalSchema = z.object({
  slot: z.string().regex(ORIGINAL_SLOT_PATTERN),
  sha256: sha256Schema,
  size: z.int().positive(),
  fileIdentity: z.string(),
})
const sourceSchema = z.object({
  path: z.string(),
  current: originalSchema,
  history: z.array(originalSchema),
  previousSha256: sha256Schema.optional(),
  previousRevisionId: z.uuidv4().optional(),
  format: z.enum(['pdf', 'docx', 'pptx', 'xlsx', 'csv', 'tsv', 'text']),
  status: z.enum(['indexed', 'ocr_required', 'unsupported', 'error', 'processing']),
  pendingIndex: z.boolean(),
  embeddingModelKey: z.string().optional(),
  chunkCount: z.int().nonnegative(),
  diagnostic: z.string().optional(),
  blankPages: z.array(z.int().positive()).optional(),
  ocrKey: z.string().optional(),
  ocrPages: z.array(z.object({ page: z.int().positive(), text: z.string() })).optional(),
})
const revocationSchema = z.object({ path: z.string(), original: originalSchema })
const manifestSchema = z.object({
  version: z.literal(1),
  workspaceId: z.string(),
  workspaceRoot: z.string(),
  lastSyncedAt: z.string().nullable(),
  files: z.array(sourceSchema),
  revocations: z.array(revocationSchema),
})

type Source = z.infer<typeof sourceSchema>
type Manifest = z.infer<typeof manifestSchema>

/** Host-selected storage and extraction settings for the registered workspace or standalone library. */
export interface RagliteWorkspaceStoreOptions {
  readonly workspaceId: string
  readonly libraryId?: string
  readonly libraryName?: string
  readonly allowCrossWorkspace?: boolean
  readonly maxFileBytes?: number
  readonly maxIndexedFiles?: number
  readonly chunkTargetChars?: number
  readonly pdfOcr?: KnowledgePdfOcr | (() => KnowledgePdfOcr | undefined)
  readonly retrievalMode?: NonNullable<KnowledgeSearchResponse['retrievalMode']>
  readonly bailianEmbedding?: boolean | (() => boolean)
}

function validOcrKey(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 256 && value.trim().length > 0
}

function normalizeCrossWorkspacePrefix(prefix: string): string {
  const normalized = prefix.replace(/\\/gu, '/').replace(/^\.\//u, '').replace(/^\/+|\/+$/gu, '')
  if (normalized.length === 0) return ''
  if (isAbsolute(prefix) || /^[a-zA-Z]:/u.test(prefix)
    || normalized.split('/').some(segment => segment === '' || segment === '.' || segment === '..')) {
    throw new Error('knowledge: 检索路径前缀无效。')
  }
  return normalized
}

const INDEX_FAILURE = '资料索引更新失败，请同步重试。'
const CLEANUP_FAILURE = '资料已撤销，存储清理未完成，请同步重试。'
const VECTORS_UNAVAILABLE = '词向量未更新，当前可按关键词检索同版资料。'
const OCR_INCOMPLETE = '本次识别未覆盖已索引的全部页，已保留同版资料的正文。'

function fileDetail(
  source: Source,
  libraryMeta?: { readonly libraryId: string; readonly libraryName: string },
): KnowledgeFileDetail {
  const { path, format, status, chunkCount, diagnostic, blankPages, current, embeddingModelKey } = source
  return {
    ...(libraryMeta === undefined ? {} : libraryMeta),
    path, format, status, chunkCount, sha256: current.sha256, revisionId: originalRevisionId(current), size: current.size,
    ...(embeddingModelKey === undefined ? {} : { embeddingModelKey }),
    ...(diagnostic === undefined ? {} : { diagnostic }),
    ...(blankPages === undefined ? {} : { blankPages }),
  }
}

function isCurrent(source: Source | undefined, snapshot: Source): source is Source {
  return source?.current.slot === snapshot.current.slot && source.current.sha256 === snapshot.current.sha256
}

function versionConflict(): KnowledgeUploadError {
  return new KnowledgeUploadError('knowledge/version-conflict', '资料版本已变化，请刷新后重试。')
}

/** Owns private originals and the current searchable revision of an explicitly registered workspace or library. */
export class RagliteWorkspaceStore implements WorkspaceKnowledgeAccess {
  private readonly directory: string
  private readonly manifestPath: string
  private readonly maxFileBytes: number
  private readonly maxIndexedFiles: number
  private libraryMeta?: { readonly libraryId: string; readonly libraryName: string }
  private readonly activeMutations = new Set<Promise<unknown>>()
  private readonly activeReads = new Set<Promise<unknown>>()
  private readonly statusListeners = new Set<() => void>()
  private closed = false

  private assertOpen(): void {
    if (this.closed) {
      throw new Error('knowledge: 工作区资料存储已关闭。')
    }
  }

  private trackRead<T>(operation: () => Promise<T>): Promise<T> {
    this.assertOpen()
    const run = operation()
    const settled = run.then(() => undefined, () => undefined)
    this.activeReads.add(settled)
    void settled.finally(() => {
      this.activeReads.delete(settled)
    })
    return run
  }

  /**
   * @param workspaceRoot - Canonical root of the registered workspace (or empty string for standalone libraries).
   * @param workspaceHash - Stable folder or library hash exposed by the existing knowledge contract.
   * @param directory - Host-private storage directory specific to the registered workspace or library ID.
   * @param engine - Retrieval and indexing engine dedicated to the same store.
   * @param options - Registered workspace or library identity and extraction configuration.
   */
  constructor(
    readonly workspaceRoot: string,
    readonly workspaceHash: string,
    directory: string,
    private readonly engine: RagliteEngine,
    private readonly options: RagliteWorkspaceStoreOptions,
  ) {
    if (!options.allowCrossWorkspace && options.workspaceId.trim().length === 0) {
      throw new Error('knowledge: 内置知识库需要已登记的工作区。')
    }
    this.directory = resolve(directory)
    if (!options.allowCrossWorkspace || workspaceRoot !== '') {
      assertPrivateDirectory(workspaceRoot, this.directory)
    }
    if (options.libraryId !== undefined && options.libraryName !== undefined) {
      this.libraryMeta = { libraryId: options.libraryId, libraryName: options.libraryName }
    }
    this.manifestPath = join(this.directory, 'originals.json')
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
    this.maxIndexedFiles = options.maxIndexedFiles ?? 10_000
  }

  private normalizeLogicalPath(candidate: string): string {
    return this.options.allowCrossWorkspace === true
      ? logicalLibraryOriginalPath(candidate)
      : logicalOriginalPath(this.workspaceRoot, candidate)
  }

  private async verifyPrivateDirectory(): Promise<void> {
    const directory = await realpath(this.directory)
    if (!this.options.allowCrossWorkspace || this.workspaceRoot !== '') {
      assertPrivateDirectory(this.workspaceRoot, directory)
    }
    if (!(await lstat(this.directory)).isDirectory()) throw new Error('knowledge: 资料存储目录已变化。')
  }

  private async load(): Promise<Manifest> {
    try {
      await this.verifyPrivateDirectory()
      if (!(await lstat(this.manifestPath)).isFile()) throw new Error('knowledge: 资料修订记录不可用。')
      const manifest = manifestSchema.parse(JSON.parse(await readFile(this.manifestPath, 'utf8')))
      if (this.options.allowCrossWorkspace !== true
        && (manifest.workspaceRoot !== this.workspaceRoot || manifest.workspaceId !== this.options.workspaceId)) {
        throw new Error('knowledge: 资料存储不属于当前登记工作区。')
      }
      for (const { path } of [...manifest.files, ...manifest.revocations]) {
        if (this.normalizeLogicalPath(path) !== path) throw new UnavailableOriginalError()
      }
      return manifest
    } catch (error) {
      if (!isMissing(error)) throw error
      return {
        version: 1, workspaceId: this.options.workspaceId, workspaceRoot: this.workspaceRoot,
        lastSyncedAt: null, files: [], revocations: [],
      }
    }
  }

  private async save(manifest: Manifest): Promise<void> {
    await this.verifyPrivateDirectory()
    await writeFileAtomic(this.manifestPath, JSON.stringify(manifest), { mode: 0o600, dirMode: 0o700 })
    this.notifyStatusListeners()
  }

  private notifyStatusListeners(): void {
    for (const notify of this.statusListeners) notify()
  }

  private async mutate<T>(signal: AbortSignal | undefined, operation: (manifest: Manifest) => Promise<T>): Promise<T> {
    signal?.throwIfAborted()
    this.assertOpen()
    const run = (async () => {
      await mkdir(this.directory, { recursive: true, mode: 0o700 })
      await this.verifyPrivateDirectory()
      return withFileLock(this.manifestPath, async () => operation(await this.load()), {
        waitMs: 30_000,
        ...(signal === undefined ? {} : { signal }),
      })
    })()
    const settled = run.then(() => undefined, () => undefined)
    this.activeMutations.add(settled)
    try {
      return await run
    } finally {
      this.activeMutations.delete(settled)
    }
  }

  private summarize(manifest: Manifest): KnowledgeStatus {
    const { files, lastSyncedAt } = manifest
    const indexed = files.filter(({ status }) => status === 'indexed')
    const errorFiles = files.filter(file => file.status === 'error' || file.status === 'unsupported'
      || (file.status === 'indexed' && file.pendingIndex))
      .map(({ path, diagnostic }) => ({ path, diagnostic: diagnostic ?? INDEX_FAILURE }))
    return {
      raglite: true,
      workspaceRoot: this.workspaceRoot,
      workspaceHash: this.workspaceHash,
      indexedFileCount: indexed.length,
      indexedFiles: indexed.slice(0, 12).map(({ path, format, chunkCount }) => ({
        ...(this.libraryMeta ?? {}),
        path,
        format,
        chunkCount,
      })),
      ocrRequiredFiles: files.filter(({ status }) => status === 'ocr_required')
        .map(({ path, diagnostic }) => ({ path, diagnostic: diagnostic ?? 'PDF 需要 OCR。' })),
      errorFiles,
      skippedLargeFiles: 0,
      totalChunks: indexed.reduce((total, file) => total + file.chunkCount, 0),
      lastSyncedAt,
    }
  }

  /** @returns Current ingestion and index summary for this registered workspace. */
  async status(signal?: AbortSignal): Promise<KnowledgeStatus> {
    this.assertOpen()
    return this.trackRead(async () => {
      signal?.throwIfAborted()
      const manifest = await this.load()
      signal?.throwIfAborted()
      return this.summarize(manifest)
    })
  }

  private shouldStopWatching(signal: AbortSignal): boolean {
    return signal.aborted || this.closed
  }

  /** @returns Initial status followed by changes while the caller is connected. */
  async * watchStatus(signal: AbortSignal): AsyncIterable<KnowledgeStatus> {
    this.assertOpen()
    let previous: string | undefined
    let pending = true
    let wake: (() => void) | undefined
    const invalidate = (): void => {
      pending = true
      wake?.()
    }
    this.statusListeners.add(invalidate)
    signal.addEventListener('abort', invalidate, { once: true })
    try {
      while (!this.shouldStopWatching(signal)) {
        if (!pending) {
          let timer: ReturnType<typeof setTimeout> | undefined
          try {
            await new Promise<void>((resolve) => {
              wake = resolve
              timer = setTimeout(resolve, 5_000)
              timer.unref()
            })
          } finally {
            if (timer !== undefined) clearTimeout(timer)
            wake = undefined
          }
        }
        if (this.shouldStopWatching(signal)) return
        pending = false
        const status = await this.status(signal)
        if (this.shouldStopWatching(signal)) return
        const serialized = JSON.stringify(status)
        if (serialized !== previous) {
          previous = serialized
          yield status
        }
      }
    } catch (error) {
      if (!this.shouldStopWatching(signal)) throw error
    } finally {
      this.statusListeners.delete(invalidate)
      signal.removeEventListener('abort', invalidate)
    }
  }

  /** @returns A bounded page of managed logical file paths and currently submitted revisions. */
  async files(offset: number, limit: number, signal?: AbortSignal): Promise<KnowledgeFilePage> {
    this.assertOpen()
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new Error('knowledge: 文件明细的偏移无效，或每页数量超出 1–100。')
    }
    return this.trackRead(async () => {
      signal?.throwIfAborted()
      const { files } = await this.load()
      signal?.throwIfAborted()
      return {
        offset,
        total: files.length,
        undocumentedOversizedCount: 0,
        items: files.slice(offset, offset + limit).map(source => fileDetail(source, this.libraryMeta)),
      }
    })
  }

  /** @returns Current indexed revision IDs for final authorization checks on a batch of reads. */
  async currentRevisionIds(signal?: AbortSignal): Promise<ReadonlySet<string>> {
    this.assertOpen()
    return this.trackRead(async () => {
      signal?.throwIfAborted()
      const { files } = await this.load()
      signal?.throwIfAborted()
      return new Set(files.filter(file => file.status === 'indexed' && file.current.size <= this.maxFileBytes)
        .map(file => originalRevisionId(file.current)))
    })
  }

  /** @returns The accepted revision and its current parse/index outcome. */
  async importOriginal(upload: WorkspaceKnowledgeUpload): Promise<KnowledgeUploadReceipt> {
    this.assertOpen()
    const { name, signal, expectedSha256, expectedRevisionId, validateWorkspace, reportIncomplete } = upload
    assertKnowledgeUploadName(name)
    const path = `${KNOWLEDGE_ORIGINAL_DIRECTORY}/${name}`
    const format = detectKnowledgeFormat(path)
    if (format === undefined) throw new KnowledgeUploadError('knowledge/unsupported-format', '此文件格式暂不支持。')
    if (expectedSha256 !== undefined && !sha256Schema.safeParse(expectedSha256).success) {
      throw versionConflict()
    }
    if (expectedRevisionId !== undefined && (expectedSha256 === undefined || !z.uuidv4().safeParse(expectedRevisionId).success)) {
      throw versionConflict()
    }
    await validateWorkspace()
    return this.mutate(signal, async (manifest) => {
      const current = manifest.files.find(file => file.path.toLowerCase() === path.toLowerCase())
      if (current === undefined) {
        if (expectedSha256 !== undefined) throw versionConflict()
        if (manifest.files.length >= this.maxIndexedFiles) {
          throw new KnowledgeUploadError('knowledge/upload-failed', '已达到当前知识库的资料数量上限。')
        }
      }
      const original = await stageOriginal(this.directory, this.maxFileBytes, upload)
      let retained = false
      try {
        const repeated = current !== undefined && current.path === path && current.current.sha256 === original.sha256
        const matchesRevision = (sha256: string, revisionId?: string) => sha256 === expectedSha256
          && (expectedRevisionId === undefined || revisionId === expectedRevisionId)
        const matchesExpected = expectedSha256 === undefined ? current === undefined || repeated
          : current !== undefined && current.path === path
            && (matchesRevision(current.current.sha256, originalRevisionId(current.current))
              || (repeated && current.previousSha256 !== undefined && matchesRevision(current.previousSha256, current.previousRevisionId)))
        if (!matchesExpected) {
          if (expectedSha256 !== undefined) throw versionConflict()
          throw new KnowledgeUploadError('knowledge/name-conflict', '资料已存在，请选择更新版本。')
        }

        let source: Source
        if (repeated) {
          source = current
        } else {
          const history = [...(current?.history ?? []), ...(current === undefined ? [] : [current.current])]
          source = {
            path, format, current: original, history,
            previousSha256: current?.current.sha256,
            previousRevisionId: current === undefined ? undefined : originalRevisionId(current.current),
            status: 'processing', pendingIndex: true, chunkCount: 0,
          }
          await validateWorkspace()
          signal.throwIfAborted()
          this.replaceSource(manifest, source)
          await this.save(manifest)
          retained = true
        }
        if (source.pendingIndex) {
          source = await this.indexSource(source, signal, validateWorkspace, reportIncomplete, manifest.files, false)
          manifest.lastSyncedAt = new Date().toISOString()
          await validateWorkspace()
          signal.throwIfAborted()
          this.replaceSource(manifest, source)
          await this.save(manifest)
        }
        return {
          path, size: original.size, file: fileDetail(source, this.libraryMeta),
          ...(this.bailianVectorsAreMissing(source) ? { bailianEmbeddingFailed: true } : {}),
        }
      } finally {
        if (!retained) await discardOriginal(this.directory, original.slot).catch(reportIncomplete)
      }
    })
  }

  private replaceSource(manifest: Manifest, source: Source): void {
    const index = manifest.files.findIndex(file => file.path === source.path)
    if (index === -1) {
      manifest.files.push(source)
      manifest.files.sort((first, second) => first.path.localeCompare(second.path))
    } else {
      manifest.files[index] = source
    }
  }

  private needsVectors(source: Source): boolean {
    const modelKey = this.engine.embeddingModelKey
    return source.status === 'indexed' && modelKey !== undefined && source.embeddingModelKey !== modelKey
  }

  private bailianVectorsAreMissing(source: Source): boolean {
    const configured = this.options.bailianEmbedding
    return this.needsVectors(source) && (typeof configured === 'function' ? configured() : configured === true)
  }

  private currentPdfOcr(): KnowledgePdfOcr | undefined {
    const ocr = typeof this.options.pdfOcr === 'function' ? this.options.pdfOcr() : this.options.pdfOcr
    return ocr !== undefined && validOcrKey(ocr.key) ? ocr : undefined
  }

  private async indexSource(
    source: Source,
    signal?: AbortSignal,
    validate?: () => Promise<void>,
    reportIncomplete?: (error: unknown) => void,
    existingFiles?: readonly Source[],
    retryOcr = true,
  ): Promise<Source> {
    const { path, current, format } = source
    signal?.throwIfAborted()
    await validate?.()
    let parsed: ParsedDocumentResult | undefined
    const ocr = this.currentPdfOcr()
    const isMarkdown = /\.(?:md|markdown|mdx)$/iu.test(path)
    const canReusePdf = (candidate: Source): boolean => {
      if (candidate.format !== 'pdf') return true
      const hasBlank = candidate.status === 'ocr_required'
        || (candidate.blankPages !== undefined && candidate.blankPages.length > 0)
        || candidate.diagnostic === OCR_INCOMPLETE
      if (!hasBlank || ocr === undefined) return true
      return candidate.ocrKey === ocr.key && !retryOcr
    }

    try {
      if (this.engine.readChunks !== undefined) {
        const selfReusable = source.status === 'indexed'
          && !source.pendingIndex
          && source.chunkCount > 0
          && !retryOcr
        const donor = selfReusable
          ? source
          : existingFiles?.find(candidate =>
            candidate !== source
            && candidate.status === 'indexed'
            && candidate.chunkCount > 0
            && candidate.format === format
            && candidate.current.sha256 === current.sha256
            && (format !== 'text' || /\.(?:md|markdown|mdx)$/iu.test(candidate.path) === isMarkdown)
            && canReusePdf(candidate),
          )
        if (donor !== undefined) {
          await checkStoredOriginal(this.directory, path, current, signal)
          const cachedChunks = await this.engine.readChunks(donor.path, donor.current.sha256, format, isMarkdown, signal)
          if (cachedChunks !== null && cachedChunks.length > 0) {
            parsed = {
              format,
              status: 'indexed',
              ...(donor.diagnostic === undefined ? {} : { diagnostic: donor.diagnostic }),
              ...(donor.blankPages === undefined ? {} : { blankPages: donor.blankPages }),
              ...(donor.ocrKey === undefined ? {} : { ocrKey: donor.ocrKey }),
              ...(donor.ocrPages === undefined ? {} : { ocrPages: donor.ocrPages }),
              chunks: cachedChunks,
            }
          }
        }
      }
      if (parsed === undefined) {
        const bytes = await readStoredOriginal(this.directory, path, current, this.maxFileBytes, signal)
        parsed = await parseDocumentBytes(path, bytes, {
          ...(signal === undefined ? {} : { signal }),
          ...(this.options.chunkTargetChars === undefined ? {} : { chunkTargetChars: this.options.chunkTargetChars }),
          ...(ocr === undefined ? {} : { pdfOcr: ocr }),
        })
      }
    } catch (error) {
      signal?.throwIfAborted()
      reportIncomplete?.(error)
      return { ...source, status: 'error', diagnostic: INDEX_FAILURE, pendingIndex: true, chunkCount: 0 }
    }

    if (parsed.ocrKey !== undefined && source.ocrPages !== undefined) {
      const recognized = new Set(parsed.ocrPages?.map(page => page.page))
      if (source.ocrPages.some(page => !recognized.has(page.page))) {
        return { ...source, ocrKey: parsed.ocrKey, diagnostic: OCR_INCOMPLETE }
      }
    }

    const status = parsed.status === 'indexed' && parsed.chunks.length === 0 ? 'error' : parsed.status
    const indexed = status === 'indexed'
    const requestedModelKey = this.engine.embeddingModelKey
    let embeddingModelKey: string | undefined
    if (indexed) {
      await validate?.()
      signal?.throwIfAborted()
      try {
        await checkStoredOriginal(this.directory, path, current, signal)
        const revision = { path, format, sha256: current.sha256, chunks: parsed.chunks }
        if (this.engine.replaceWithMode === undefined) {
          await this.engine.replace(revision, signal)
          embeddingModelKey = requestedModelKey
        } else {
          embeddingModelKey = await this.engine.replaceWithMode(revision, signal)
        }
      } catch (error) {
        signal?.throwIfAborted()
        reportIncomplete?.(error)
        if (source.status === 'indexed') return { ...source, diagnostic: INDEX_FAILURE, pendingIndex: true }
        return { ...source, status: 'error', diagnostic: INDEX_FAILURE, pendingIndex: true, chunkCount: 0 }
      }
    }
    const diagnostic = indexed && requestedModelKey !== undefined && embeddingModelKey === undefined
      ? VECTORS_UNAVAILABLE : status === 'error' ? '资料中没有可检索正文。' : undefined
    return {
      ...source,
      status,
      pendingIndex: false,
      embeddingModelKey,
      chunkCount: indexed ? parsed.chunks.length : 0,
      diagnostic: parsed.diagnostic ?? diagnostic,
      blankPages: parsed.blankPages === undefined ? undefined : [...parsed.blankPages],
      ocrKey: parsed.ocrKey,
      ocrPages: parsed.ocrPages === undefined ? undefined : [...parsed.ocrPages],
    }
  }

  /** @returns Parse/index repairs and removals committed by this synchronization. */
  async sync(options: KnowledgeSyncOptions = {}): Promise<KnowledgeSyncSummary> {
    const { signal, validateWorkspace } = options
    const paths = options.paths === undefined ? undefined
      : new Set(options.paths.map(path => this.normalizeLogicalPath(path)))
    return this.mutate(signal, async (manifest) => {
      await validateWorkspace?.()
      const added: string[] = []
      const updated: string[] = []
      const removed: string[] = []
      let unchangedCount = 0
      for (const source of [...manifest.files]) {
        signal?.throwIfAborted()
        if (paths !== undefined && !paths.has(source.path)) continue
        try {
          await checkStoredOriginal(this.directory, source.path, source.current, signal)
        } catch (error) {
          if (!(error instanceof UnavailableOriginalError)) throw error
          this.revoke(manifest, source)
          removed.push(source.path)
          continue
        }
        const ocr = this.currentPdfOcr()
        const retryOcr = ocr !== undefined && (source.ocrKey !== ocr.key || options.retryFailedOcr !== false)
          && (source.status === 'ocr_required' || !!source.blankPages?.length || source.diagnostic === OCR_INCOMPLETE)
        if (source.pendingIndex || source.status === 'error' || retryOcr || this.needsVectors(source)) {
          this.replaceSource(manifest, await this.indexSource(source, signal, validateWorkspace, undefined, manifest.files, retryOcr))
          const changed = source.previousSha256 === undefined && source.pendingIndex && source.status !== 'indexed' ? added : updated
          changed.push(source.path)
        } else {
          unchangedCount += 1
        }
      }
      const syncedAt = new Date().toISOString()
      if (options.touch !== false || added.length + updated.length + removed.length > 0) {
        await validateWorkspace?.()
        signal?.throwIfAborted()
        manifest.lastSyncedAt = syncedAt
        await this.save(manifest)
      }
      const cleanupErrors = await this.cleanRevocations(manifest, signal)
      const status = this.summarize(manifest)
      return {
        workspaceRoot: this.workspaceRoot, workspaceHash: this.workspaceHash, syncedAt,
        added, updated, removed, unchangedCount,
        ocrRequired: status.ocrRequiredFiles, errors: [...status.errorFiles, ...cleanupErrors],
        skippedLargeFiles: 0, indexedFileCount: status.indexedFileCount, totalChunks: status.totalChunks,
        ...(status.indexedFiles === undefined ? {} : { indexedFiles: status.indexedFiles }),
        ...(manifest.files.some(file => this.bailianVectorsAreMissing(file)) ? { bailianEmbeddingFailed: true } : {}),
      }
    })
  }

  /** @returns Ranked hits restricted to the current indexed SHA-256s and available originals. */
  async search(query: string, options: KnowledgeSearchOptions = {}): Promise<KnowledgeSearchResponse> {
    this.assertOpen()
    return this.trackRead(() => this.runSearch(query, options))
  }

  private async runSearch(query: string, options: KnowledgeSearchOptions = {}): Promise<KnowledgeSearchResponse> {
    const { signal, validateWorkspace } = options
    const topK = options.topK ?? 6
    if (!Number.isInteger(topK) || topK < 1 || topK > 20) throw new Error('knowledge: top_k 必须是 1–20 之间的整数。')
    let formatSet: ReadonlySet<KnowledgeFileFormat> | undefined
    if (options.formats !== undefined) {
      for (const fmt of options.formats) {
        if (!VALID_RAGLITE_FORMATS.has(fmt)) {
          throw new Error('knowledge: 文档格式过滤包含不支持的类型。')
        }
      }
      formatSet = new Set(options.formats)
    }
    const prefix = options.pathPrefix?.trim()
    const pathPrefix = prefix
      ? (this.options.allowCrossWorkspace === true
        ? normalizeCrossWorkspacePrefix(prefix)
        : resolveInsideWorkspace(this.workspaceRoot, prefix).relativePath)
      : ''
    const inScope = (source: Source) =>
      (pathPrefix === '' || source.path === pathPrefix || source.path.startsWith(`${pathPrefix}/`))
      && (formatSet === undefined || formatSet.has(source.format))
    const select = ({ files }: Manifest) => {
      const scoped = files.filter(inScope)
      const active = new Map(scoped.filter(file => file.status === 'indexed').map(file => [file.path, file]))
      const unavailableUpdates = scoped.filter(file => file.previousSha256 !== undefined && file.status !== 'indexed')
        .slice(0, 12).map(file => ({
          path: file.path,
          diagnostic: file.status === 'processing' ? '资料更新处理中，请稍后重试。' : INDEX_FAILURE,
        }))
      if (active.size === 0 && unavailableUpdates[0] !== undefined) {
        throw new Error(`knowledge: ${unavailableUpdates[0].diagnostic}`)
      }
      return { active, unavailableUpdates }
    }
    signal?.throwIfAborted()
    await validateWorkspace?.()
    const { active, unavailableUpdates } = select(await this.load())
    const result: KnowledgeSearchResponse = { workspaceRoot: this.workspaceRoot, autoSynced: false, hits: [], totalHits: 0 }
    if (active.size === 0 || query.trim().length === 0) {
      return { ...result, ...(unavailableUpdates.length === 0 ? {} : { unavailableUpdates }) }
    }

    const allowed = [...active.values()].map(({ path, current }) => ({ path, sha256: current.sha256 }))
    const rank = async (): Promise<{
      readonly hits: readonly KnowledgeSearchHit[]
      readonly supportingHits?: readonly KnowledgeSearchHit[]
      readonly retrievalMode?: KnowledgeSearchResponse['retrievalMode']
      readonly reranked?: true
      readonly rerankDegraded?: true
      readonly bailianEmbeddingFailed?: true
    }> => {
      if (this.engine.searchWithMode !== undefined) return this.engine.searchWithMode(query, allowed, topK, signal)
      return { hits: await this.engine.search(query, allowed, topK, signal), retrievalMode: this.options.retrievalMode }
    }
    let modelKey = this.engine.embeddingModelKey
    let ranked = await rank()
    if (modelKey !== this.engine.embeddingModelKey) {
      await validateWorkspace?.()
      modelKey = this.engine.embeddingModelKey
      ranked = await rank()
    }
    const verified = new Map<string, boolean>()
    const verifyHit = async (hit: KnowledgeSearchHit): Promise<KnowledgeSearchHit | undefined> => {
      const source = active.get(hit.path)
      if (source === undefined || hit.sha256 !== source.current.sha256 || hit.format !== source.format) return undefined
      if (!verified.has(source.path)) {
        try {
          await readStoredOriginal(this.directory, source.path, source.current, this.maxFileBytes, signal)
          verified.set(source.path, true)
        } catch (error) {
          if (!(error instanceof UnavailableOriginalError)) throw error
          verified.set(source.path, false)
        }
      }
      if (verified.get(source.path)) {
        const ocr = source.ocrPages?.some(page => page.page === hit.page) === true
        return {
          ...(this.libraryMeta ?? {}),
          ...hit,
          revisionId: originalRevisionId(source.current),
          ...(ocr ? { ocr: true } : {}),
        }
      }
      return undefined
    }
    const validHits = []
    for (const hit of ranked.hits) {
      const valid = await verifyHit(hit)
      if (valid !== undefined) validHits.push(valid)
    }
    const validSupport = []
    if ('supportingHits' in ranked) {
      for (const hit of ranked.supportingHits ?? []) {
        const valid = await verifyHit(hit)
        if (valid !== undefined) validSupport.push(valid)
      }
    }
    await validateWorkspace?.()
    const latest = select(await this.load())
    signal?.throwIfAborted()
    if (modelKey !== this.engine.embeddingModelKey) throw new Error('knowledge: 检索期间向量模型设置已变化，请重试。')
    const hits = validHits.filter((hit) => {
      const source = latest.active.get(hit.path)
      return source !== undefined && originalRevisionId(source.current) === hit.revisionId
    }).slice(0, topK)
    const supportingHits = validSupport.filter(hit => hits.some(anchor =>
      anchor.path === hit.path && anchor.revisionId === hit.revisionId,
    )).slice(0, 2)
    return {
      ...result, hits, totalHits: hits.length,
      ...(supportingHits.length === 0 ? {} : { supportingHits }),
      ...(ranked.retrievalMode === undefined ? {} : { retrievalMode: ranked.retrievalMode }),
      ...(ranked.reranked === true ? { reranked: true } : {}),
      ...(ranked.rerankDegraded === true ? { rerankDegraded: true } : {}),
      ...(ranked.bailianEmbeddingFailed === true ? { bailianEmbeddingFailed: true } : {}),
      ...(latest.unavailableUpdates.length === 0 ? {} : { unavailableUpdates: latest.unavailableUpdates }),
    }
  }

  /**
   * Read a verified page or line slice of an indexed original.
   * @param candidate - Logical `.avenlo/knowledge/` document path.
   * @param slice - Page/line coordinates and expected SHA-256 or revision ID.
   * @param signal - Optional cancellation signal.
   * @returns A slice of the current committed source, or an empty stale citation.
   */
  async read(
    candidate: string,
    slice: DocumentSliceRequest & { readonly expectedSha256?: string; readonly expectedRevisionId?: string } = {},
    signal?: AbortSignal,
  ): Promise<KnowledgeReadResult> {
    this.assertOpen()
    return this.trackRead(() => this.runRead(candidate, slice, signal))
  }

  private async runRead(
    candidate: string,
    slice: DocumentSliceRequest & { readonly expectedSha256?: string; readonly expectedRevisionId?: string } = {},
    signal?: AbortSignal,
  ): Promise<KnowledgeReadResult> {
    const path = this.normalizeLogicalPath(candidate)
    signal?.throwIfAborted()
    const source = (await this.load()).files.find(file => file.path === path)
    if (source === undefined) throw new UnavailableOriginalError()
    const stale = (file: Source): KnowledgeReadResult => ({
      ...(this.libraryMeta ?? {}),
      path, format: file.format, currentSha256: file.current.sha256, revisionId: originalRevisionId(file.current), stale: true, content: '',
      ...(file.status === 'indexed' ? { indexedSha256: file.current.sha256 } : {}),
    })
    if (source.status !== 'indexed' || (slice.expectedSha256 !== undefined && slice.expectedSha256 !== source.current.sha256)
      || (slice.expectedRevisionId !== undefined && slice.expectedRevisionId !== originalRevisionId(source.current))) {
      signal?.throwIfAborted()
      return stale(source)
    }
    const readBatch = ragliteReadBatchScope.getStore()
    const batchKey = readBatch === undefined
      ? undefined
      : `${this.directory}\0${path}\0${source.current.slot}\0${source.current.sha256}`
    let parsed: Awaited<ReturnType<typeof readDocumentSlice>> | undefined
    if (
      this.engine.readSlice !== undefined
      && source.format !== 'text'
      && (slice.page !== undefined || (slice.startLine !== undefined && slice.endLine !== undefined))
    ) {
      if (batchKey === undefined || !readBatch?.originals.has(batchKey)) {
        await checkStoredOriginal(this.directory, path, source.current, signal)
      }
      const cached = await this.engine.readSlice(path, source.current.sha256, slice, signal)
      const targetChunkChars = this.options.chunkTargetChars ?? 1_000
      const pageAllowed = cached.page === undefined
        || (source.blankPages?.includes(cached.page) !== true
          && (source.format !== 'pdf' || (cached.content?.length ?? 0) <= targetChunkChars))
      if (cached.hit && cached.content !== undefined && pageAllowed) {
        const isOcr = source.format === 'pdf'
          && cached.page !== undefined
          && source.ocrPages?.some(page => page.page === cached.page) === true
        parsed = {
          format: source.format,
          ...(cached.page === undefined ? {} : { page: cached.page }),
          ...(isOcr ? { ocr: true as const } : {}),
          ...(cached.sheet === undefined ? {} : { sheet: cached.sheet }),
          ...(cached.startLine === undefined ? {} : { startLine: cached.startLine }),
          ...(cached.endLine === undefined ? {} : { endLine: cached.endLine }),
          content: cached.content,
        }
      }
    }
    if (parsed === undefined) {
      let bytes = batchKey === undefined ? undefined : readBatch?.originals.get(batchKey)
      if (bytes === undefined) {
        bytes = await readStoredOriginal(this.directory, path, source.current, this.maxFileBytes, signal)
        if (batchKey !== undefined) readBatch?.originals.set(batchKey, bytes)
      }
      parsed = await readDocumentSlice(path, bytes, slice, signal, source.ocrPages)
    }
    const latest = (await this.load()).files.find(file => file.path === path)
    signal?.throwIfAborted()
    if (latest === undefined) throw new UnavailableOriginalError()
    if (!isCurrent(latest, source) || latest.status !== 'indexed') return stale(latest)
    const { sha256 } = source.current
    return {
      ...(this.libraryMeta ?? {}),
      ...parsed,
      path,
      currentSha256: sha256,
      indexedSha256: sha256,
      revisionId: originalRevisionId(source.current),
      stale: false,
    }
  }

  /**
   * Extract a bounded structural outline from the current authorized original stored in this library.
   * @param candidate - Logical `.avenlo/knowledge/` document path.
   * @param _options - Optional library selector (ignored by single-library store).
   * @param signal - Optional cancellation signal.
   * @returns Bounded outline with owning library metadata when applicable.
   */
  async outline(
    candidate: string,
    _options?: { readonly libraryId?: string },
    signal?: AbortSignal,
  ): Promise<KnowledgeOutlineResult> {
    this.assertOpen()
    return this.trackRead(() => this.runOutline(candidate, signal))
  }

  private async runOutline(
    candidate: string,
    signal?: AbortSignal,
  ): Promise<KnowledgeOutlineResult> {
    const path = this.normalizeLogicalPath(candidate)
    signal?.throwIfAborted()
    const source = (await this.load()).files.find(file => file.path === path)
    if (source === undefined || (source.status !== 'indexed' && source.status !== 'ocr_required')) {
      throw new UnavailableOriginalError()
    }
    const bytes = await readStoredOriginal(this.directory, path, source.current, this.maxFileBytes, signal)
    const extracted = await extractDocumentOutline(path, bytes, signal)
    const latest = (await this.load()).files.find(file => file.path === path)
    signal?.throwIfAborted()
    if (latest === undefined || !isCurrent(latest, source)) throw new UnavailableOriginalError()
    return {
      ...(this.libraryMeta ?? {}),
      ...extracted,
    }
  }

  /**
   * Read raw original bytes for an authorized path and revision.
   * @param candidate - Logical `.avenlo/knowledge/` document path.
   * @param sha256 - Expected SHA-256 digest.
   * @param signal - Optional cancellation signal.
   * @param revisionId - Optional UUIDv4 revision identifier.
   * @returns Exact original bytes for a currently authorized path and revision, including history.
   */
  async original(
    candidate: string, sha256: string, signal?: AbortSignal, revisionId?: string,
  ): Promise<{ bytes: Uint8Array; format: KnowledgeFileFormat }> {
    this.assertOpen()
    return this.trackRead(() => this.runOriginal(candidate, sha256, signal, revisionId))
  }

  private async runOriginal(
    candidate: string, sha256: string, signal?: AbortSignal, revisionId?: string,
  ): Promise<{ bytes: Uint8Array; format: KnowledgeFileFormat }> {
    const path = this.normalizeLogicalPath(candidate)
    signal?.throwIfAborted()
    const source = (await this.load()).files.find(file => file.path === path)
    const authorized = (file: Source | undefined): StoredOriginal | undefined =>
      [file?.current, ...file?.history ?? []].find(original => original !== undefined && original.sha256 === sha256
        && (revisionId === undefined || originalRevisionId(original) === revisionId))
    const revision = authorized(source)
    if (source === undefined || revision === undefined) throw new UnavailableOriginalError()
    const bytes = await readStoredOriginal(this.directory, path, revision, this.maxFileBytes, signal)
    const latest = (await this.load()).files.find(file => file.path === path)
    if (latest === undefined || authorized(latest)?.slot !== revision.slot) throw new UnavailableOriginalError()
    await checkStoredOriginal(this.directory, path, latest.current, signal)
    signal?.throwIfAborted()
    if (authorized((await this.load()).files.find(file => file.path === path))?.slot !== revision.slot) throw new UnavailableOriginalError()
    signal?.throwIfAborted()
    return { bytes, format: latest.format }
  }

  /**
   * Revoke the current path and all citation revisions if the current SHA matches.
   * @param candidate - Logical `.avenlo/knowledge/` document path.
   * @param expectedSha256 - Expected current SHA-256 digest.
   * @param signal - Optional cancellation signal.
   * @param validateWorkspace - Optional live workspace ownership verifier.
   * @param expectedRevisionId - Optional expected current UUIDv4 revision ID.
   */
  async removeOriginal(
    candidate: string, expectedSha256: string, signal?: AbortSignal, validateWorkspace?: () => Promise<void>, expectedRevisionId?: string,
  ): Promise<void> {
    this.assertOpen()
    const path = this.normalizeLogicalPath(candidate)
    await validateWorkspace?.()
    await this.mutate(signal, async (manifest) => {
      const source = manifest.files.find(file => file.path === path)
      if (source === undefined || source.current.sha256 !== expectedSha256
        || (expectedRevisionId !== undefined && originalRevisionId(source.current) !== expectedRevisionId)) throw versionConflict()
      await validateWorkspace?.()
      signal?.throwIfAborted()
      this.revoke(manifest, source)
      manifest.lastSyncedAt = new Date().toISOString()
      await this.save(manifest)
      await this.cleanRevocations(manifest, signal)
    })
  }

  private revoke(manifest: Manifest, source: Source): void {
    manifest.files = manifest.files.filter(file => file.path !== source.path)
    manifest.revocations.push(...[source.current, ...source.history].map(original => ({ path: source.path, original })))
  }

  private async cleanRevocations(manifest: Manifest, signal?: AbortSignal) {
    const failed = new Set<string>()
    const pending: Manifest['revocations'] = []
    for (const revocation of manifest.revocations) {
      const { path, original } = revocation
      if (signal?.aborted) {
        pending.push(revocation)
        continue
      }
      try {
        await discardOriginal(this.directory, original.slot)
        if (!manifest.files.some(file => file.path === path && file.current.sha256 === original.sha256)) {
          await this.engine.remove?.(path, original.sha256, signal)
        }
      } catch {
        failed.add(path)
        pending.push(revocation)
      }
    }
    if (pending.length !== manifest.revocations.length) {
      manifest.revocations = pending
      await this.save(manifest)
    }
    return [...failed].map(path => ({ path, diagnostic: CLEANUP_FAILURE }))
  }

  /**
   * Update the cached display name for this standalone library in-place without closing SQLite workers.
   * @param name - Normalized standalone library display name.
   */
  setLibraryName(name: string): void {
    if (this.closed || this.libraryMeta === undefined || this.libraryMeta.libraryName === name) return
    this.libraryMeta = { ...this.libraryMeta, libraryName: name }
    for (const notify of this.statusListeners) {
      try {
        notify()
      } catch {
        // Ignore status listener failures.
      }
    }
  }

  /**
   * Whether this cached store is currently idle with no active reads, mutations, or status watchers.
   * @returns `true` when safe to evict from the bounded workspace store LRU cache.
   */
  isEvictable(): boolean {
    return this.activeMutations.size === 0 && this.activeReads.size === 0 && this.statusListeners.size === 0
  }

  /** Dispose the resident SQLite worker associated with this workspace store. */
  async close(): Promise<void> {
    this.closed = true
    for (const notify of this.statusListeners) notify()
    this.statusListeners.clear()
    if (this.activeMutations.size > 0 || this.activeReads.size > 0) {
      await Promise.allSettled([...this.activeMutations, ...this.activeReads])
    }
    await this.engine.close?.()
  }
}
