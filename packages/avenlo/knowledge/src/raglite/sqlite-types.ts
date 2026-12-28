/**
 * Shared types, schema constants, and SQL column fragments for the RAGLite SQLite index.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/raglite/sqlite-types
 */

import type { DatabaseSync, StatementSync } from 'node:sqlite'
import type { KnowledgeChunk, KnowledgeFileFormat, KnowledgeSearchHit } from '../types.ts'
import type { DocBlockMatrixCacheEntry } from './doc-block-cache.ts'

/** SQLite `PRAGMA application_id` magic tag identifying RAGLite databases (`"AVRL"`). */
export const RAGLITE_APP_ID = 0x4156524c
/** Current monotonic SQLite user_version for the 3-column BM25F RAGLite schema. */
export const RAGLITE_SCHEMA_VERSION = 3

/** Error thrown when an existing SQLite database belongs to a different format or an incompatible higher RAGLite schema version. */
export class RagliteSchemaError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RagliteSchemaError'
  }
}

/** Maximum number of `(dbPath, modelKey, dimensions)` dense vector matrices retained per worker. */
export const MAX_VECTOR_CACHE_ENTRIES = 8
/** Maximum total `Float32Array` payload bytes retained in the worker dense vector matrix cache. */
export const MAX_VECTOR_CACHE_BYTES = 32 * 1024 * 1024
/** Maximum estimated memory bytes retained in each database's decoded chunk cache. */
export const MAX_CHUNK_CACHE_BYTES = 16 * 1024 * 1024
/** Maximum total chunks eligible for building the in-memory lexical postings index. */
export const MAX_LEXICAL_CORPUS_CHUNKS = 4096
/** Power-of-two interval between cooperative SharedArrayBuffer cancellation checks during vector scans. */
export const VECTOR_CANCEL_CHECK_INTERVAL = 512

/** Shared SQL column projection for located chunk rows joined with their owning document record. */
export const LOCATED_COLS =
  'c.chunk_id, c.doc_id, c.chunk_index, d.path, d.sha256, d.format, c.section, c.table_header, c.body, c.page, c.start_line, c.end_line'
/** Shared SQL column projection for cached chunk rows including pre-encoded FTS token columns. */
export const CACHE_COLS = `c.rowid AS rid, ${LOCATED_COLS}, c.path_tokens, c.section_tokens, c.search_tokens`
/** Shared SQL `FROM ... JOIN ...` clause binding `raglite_chunks` (`c`) to `raglite_documents` (`d`). */
export const CHUNK_DOC_JOIN = 'FROM raglite_chunks c JOIN raglite_documents d ON d.doc_id = c.doc_id'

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
  readonly reuseShaVectors?: boolean
}

/** Worker payload checking whether chunks and embeddings for a source revision are already persisted. */
export interface RagliteCheckRevisionWorkerRequest {
  readonly dbPath: string
  readonly path: string
  readonly sha256: string
  readonly chunkHash?: string
  readonly vectorModel?: string
  readonly expectedSegments?: number
  readonly allowShaVectorReuse?: boolean
}

/** Revision persistence status returned by `executeRagliteCheckRevision`. */
export interface RagliteCheckRevisionResult {
  readonly hasChunks: boolean
  readonly hasVectors: boolean
  readonly hasReusableShaVectors: boolean
}

/** Worker payload reading cached chunks for an already-indexed revision or matching content digest. */
export interface RagliteReadChunksWorkerRequest {
  readonly dbPath: string
  readonly path: string
  readonly sha256: string
  readonly format?: KnowledgeFileFormat
  readonly markdownPath?: boolean
}

/** Worker payload resolving an exact cached chunk slice without unpacking the original archive. */
export interface RagliteReadSliceWorkerRequest {
  readonly dbPath: string
  readonly path: string
  readonly sha256: string
  readonly page?: number
  readonly sheet?: string
  readonly startLine?: number
  readonly endLine?: number
}

/** Cached chunk slice lookup result returned by `executeRagliteReadSlice`. */
export interface RagliteReadSliceResult {
  readonly hit: boolean
  readonly page?: number
  readonly sheet?: string
  readonly startLine?: number
  readonly endLine?: number
  readonly content?: string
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

/** Snapshot of active per-connection SQLite performance pragmas on a RAGLite database handle. */
export interface RagliteSqlitePragmas {
  readonly cacheSize: number
  readonly tempStore: number
  readonly walAutocheckpoint: number
  readonly mmapSize: number
}

/** Lightweight chunk metadata used by multi-document cap and same-document MMR deduplication. */
export interface RagliteChunkDiversityMeta {
  readonly docId: string
  readonly body: string
}

/** Validated chunk row joined with its parent document metadata. */
export interface LocatedRow {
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

/** Pre-tokenized field length and term frequency map for BM25F scoring. */
export interface FieldTokenStats {
  readonly dl: number
  readonly tf: ReadonlyMap<string, number>
}

/** Per-query memoization tables deduplicating repeated path and section token stats. */
export interface ChunkBuildMemo {
  readonly pathStats: Map<string, { readonly textLower: string; readonly stats: FieldTokenStats }>
  readonly sectionStats: Map<string, { readonly textLower: string; readonly stats: FieldTokenStats }>
}

/** Cached chunk entry retaining normalized fields, BM25F stats, and lazy MMR tokens. */
export interface CachedRagliteChunk {
  readonly rid: number
  readonly row: LocatedRow
  readonly pathStemLower: string
  readonly sectionLower: string
  readonly bodyLower: string
  readonly isToc: boolean
  readonly pathStats: FieldTokenStats
  readonly sectionStats: FieldTokenStats
  readonly bodyStats: FieldTokenStats
  readonly diversityMeta: RagliteChunkDiversityMeta
  mmrTokens?: ReadonlySet<string>
  readonly estimatedBytes: number
}

/** In-memory postings index built for corpora within `MAX_LEXICAL_CORPUS_CHUNKS`. */
export interface RagliteCorpusIndex {
  readonly totalChunks: number
  readonly avgTotalDl: number
  readonly avgPathDl: number
  readonly avgSectionDl: number
  readonly avgBodyDl: number
  readonly postings: Map<string, CachedRagliteChunk[]>
  readonly byDocChunks: Map<string, CachedRagliteChunk[]>
}

/** Version-guarded per-database LRU cache of decoded chunks and optional corpus index. */
export interface RagliteChunkCache {
  readonly dataVersion: number
  readonly mutationSeq: number
  readonly byRid: Map<number, CachedRagliteChunk>
  readonly byId: Map<string, CachedRagliteChunk>
  bytes: number
  corpusIndex?: RagliteCorpusIndex | undefined
  corpusOversized?: boolean | undefined
}

/** Cached per-database chunk and embedding counts keyed to SQLite `data_version`. */
export interface DbSnapshotMeta {
  readonly dataVersion: number
  readonly docChunkCounts: ReadonlyMap<string, number>
  readonly embeddingCounts: Map<string, number>
}

/** Pooled SQLite handle with statement cache, inode identity, and per-handle read caches. */
export interface OpenRagliteDatabase {
  readonly db: DatabaseSync
  readonly statements: Map<string, StatementSync>
  mutationSeq: number
  readonly fileDev: bigint
  readonly fileIno: bigint
  snapshotMeta?: DbSnapshotMeta | undefined
  chunkCache?: RagliteChunkCache | undefined
}

/** Contiguous Float32 vector block storing all dense segment vectors for a single document. */
export interface DocVectorBlock {
  readonly chunkIds: readonly string[]
  readonly vectors: Float32Array
  readonly count: number
  readonly bytes: number
}

/** Cache entry storing per-document Float32 dense vector blocks for a `(dbPath, modelKey, dimensions)` key. */
export type DenseVectorMatrixCacheEntry = DocBlockMatrixCacheEntry<DocVectorBlock>

/** Committed Float32 embedding segment prepared for incremental dense/SQ8 cache upserts. */
export interface CommittedEncodedSegment {
  readonly chunkId: string
  readonly vector: Float32Array
  readonly dimensions: number
  readonly validChunkIndex: boolean
}
