/**
 * Durable workspace-scoped knowledge index with incremental synchronization and SQLite publications.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/store
 */

import { createHash } from 'node:crypto'
import type { BigIntStats, Dirent, Stats } from 'node:fs'
import { copyFile, lstat, mkdir, readdir, readFile, realpath, rename, rm, stat } from 'node:fs/promises'
import { basename, dirname, extname, join, relative, sep } from 'node:path'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { buildSnippet } from './bm25.ts'
import {
  extractDocumentOutline, MAX_PDF_INDEX_PAGES, MAX_PDF_PAGE_CHARS, MAX_PDF_TEXT_BYTES, yieldToEventLoop,
} from './parsers.ts'
import type { detectKnowledgeFormat, DocumentSliceRequest, parseDocumentBytes, readDocumentSlice } from './parsers.ts'
import type {
  CommittedKnowledgeSnapshot, readCommittedSnapshot, SqliteKnowledgeHit,
} from './codfish/index.ts'
import { QueryEmbeddingCache } from './embedding-cache.ts'
import { isKnowledgeVector } from './local-embedding.ts'
import type { KnowledgeEmbeddingProvider } from './local-embedding.ts'
import { BoundedWorkspaceStores, MAX_WORKSPACE_STORES } from './store-lru.ts'
import type {
  KnowledgeChunk,
  KnowledgeFileDiagnostic,
  KnowledgeFileDetail,
  KnowledgeFileEntry,
  KnowledgeFileFormat,
  KnowledgeFilePage,
  KnowledgeFileStatus,
  KnowledgeIndexedFile,
  KnowledgeIndexDocument,
  KnowledgeOcrPage,
  KnowledgeOutlineResult,
  KnowledgeOversizedFiles,
  KnowledgePdfOcr,
  KnowledgeReadResult,
  KnowledgeSearchHit,
  KnowledgeSearchResponse,
  KnowledgeStatus,
  KnowledgeStoreLimits,
  KnowledgeSyncSummary,
  KnowledgeUploadReceipt,
} from './types.ts'
import { assertKnowledgeUploadName, KNOWLEDGE_ORIGINAL_DIRECTORY, KnowledgeUploadError, publishKnowledgeOriginal } from './upload.ts'
import type { WorkspaceKnowledgeUpload } from './upload.ts'
import { assertRealpathInsideWorkspace, canonicalWorkspaceRoot, computeWorkspaceHash, resolveInsideWorkspace } from './workspace.ts'

type SearchIndexResult = {
  readonly hits: readonly SqliteKnowledgeHit[]
  readonly total: number
  readonly retrievalMode: NonNullable<KnowledgeSearchResponse['retrievalMode']>
}

/** File parsing and SQLite operations owned by a workspace knowledge engine. */
export interface WorkspaceKnowledgeBackend {
  readonly indexFilename: string
  readonly detectKnowledgeFormat: typeof detectKnowledgeFormat
  readonly parseDocumentBytes: typeof parseDocumentBytes
  readonly readDocumentSlice: typeof readDocumentSlice
  readonly readCommittedSnapshot: (
    indexPath: string, cached?: CommittedKnowledgeSnapshot, expectedWorkspaceHash?: string,
  ) => ReturnType<typeof readCommittedSnapshot>
  readonly readCommittedSnapshotAsync?: (
    indexPath: string,
    cached?: CommittedKnowledgeSnapshot,
    expectedWorkspaceHash?: string,
    signal?: AbortSignal,
  ) => Promise<ReturnType<typeof readCommittedSnapshot>>
  readonly publishKnowledgeSnapshot: (
    indexPath: string,
    document: KnowledgeIndexDocument,
    changedPaths: readonly string[],
    embeddings: ReadonlyMap<string, readonly (readonly number[])[]>,
    beforeCommit: () => Promise<void>,
    expectedGeneration?: number | null,
    authorizedVectorReusePaths?: readonly string[],
  ) => Promise<void>
  readonly pathsMissingEmbeddings?: (
    indexPath: string, workspaceHash: string, generation: number, modelKey: string,
  ) => readonly string[]
  readonly pathsMissingEmbeddingsAsync?: (
    indexPath: string,
    workspaceHash: string,
    generation: number,
    modelKey: string,
    signal?: AbortSignal,
  ) => Promise<readonly string[]>
  readonly closeIndex?: (indexPath: string) => Promise<void> | void
  searchIndex(
    indexPath: string,
    query: string,
    generation: number,
    limit: number,
    pathPrefix?: string,
    queryVector?: readonly number[],
    expectedWorkspaceHash?: string,
    signal?: AbortSignal,
  ): SearchIndexResult | Promise<SearchIndexResult>
}

/** Directory names skipped during recursive workspace knowledge scans. */
export const IGNORED_DIRECTORY_NAMES: ReadonlySet<string> = new Set([
  '.git',
  'node_modules',
  'dist',
  'lib',
  'build',
  '.next',
  '.artifacts',
  'vendor',
  'coverage',
  '.venv',
  'venv',
  '__pycache__',
  'target',
  '.turbo',
  '.cache',
  '.nuxt',
  '.dsh',
  '.gradle',
  'out',
])

/** Default maximum file byte size eligible for knowledge base indexing (100 MiB). */
export const DEFAULT_MAX_FILE_BYTES = 100 * 1024 * 1024

/** Default maximum number of candidate files indexed per workspace scan. */
export const DEFAULT_MAX_INDEXED_FILES = 2_000

const DEFAULT_TOP_K = 6
const MAX_TOP_K = 20
const MAX_FILE_PAGE_SIZE = 100
const FILE_LOCK_WAIT_MS = 30_000
const EMBEDDING_BATCH = 8
const OCR_REFRESH_INCOMPLETE = 'PDF OCR 未覆盖已索引的全部识别页，已保留同一源文件的正文。'

const VALID_FORMATS: ReadonlySet<KnowledgeFileFormat> = new Set(['pdf', 'docx', 'pptx', 'xlsx', 'csv', 'tsv', 'text'])
const VALID_STATUSES: ReadonlySet<KnowledgeFileStatus> = new Set(['indexed', 'ocr_required', 'unsupported', 'error'])

class CorruptIndexError extends Error {
  override readonly name = 'CorruptIndexError'
  sourcePath?: string
}

const HASH_CHUNK_BYTES = 1024 * 1024

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

async function sha256HexAsync(bytes: Uint8Array, signal?: AbortSignal): Promise<string> {
  if (bytes.byteLength <= HASH_CHUNK_BYTES) return sha256Hex(bytes)
  const hash = createHash('sha256')
  for (let offset = 0; offset < bytes.byteLength; offset += HASH_CHUNK_BYTES) {
    signal?.throwIfAborted()
    const end = Math.min(bytes.byteLength, offset + HASH_CHUNK_BYTES)
    hash.update(bytes.subarray(offset, end))
    if (end < bytes.byteLength) await yieldToEventLoop()
  }
  signal?.throwIfAborted()
  return hash.digest('hex')
}

function fileDetail(entry: KnowledgeFileEntry): KnowledgeFileDetail {
  return {
    path: entry.relativePath, status: entry.status, format: entry.format, size: entry.size, chunkCount: entry.chunks.length,
    ...(entry.diagnostic === undefined ? {} : { diagnostic: entry.diagnostic }),
    ...(entry.blankPages === undefined ? {} : { blankPages: entry.blankPages }),
  }
}

function hasIgnoredDirectorySegment(relativePath: string): boolean {
  if (relativePath.length === 0) return false
  return relativePath.split('/').some(segment => segment.length > 0 && IGNORED_DIRECTORY_NAMES.has(segment))
}

function indexedWithoutText(file: Pick<KnowledgeFileEntry, 'format' | 'status' | 'chunks'> | undefined): boolean {
  return file !== undefined && file.format !== 'pdf' && file.status === 'indexed' && file.chunks.length === 0
}

function contentReuseKey(format: KnowledgeFileFormat, relativePath: string, sha256: string): string {
  const isMarkdown = format === 'text' && /\.(?:md|markdown|mdx)$/iu.test(relativePath)
  return `${format}\0${isMarkdown ? 'md' : 'plain'}\0${sha256}`
}

function canReusePdfDonor(
  donor: KnowledgeFileEntry,
  pdfOcr: KnowledgePdfOcr | undefined,
  retryFailedOcr: boolean,
): boolean {
  if (donor.format !== 'pdf') return true
  const hasBlankPages = donor.status === 'ocr_required'
    || donor.blankPages !== undefined
    || donor.ocrPages !== undefined
  if (!hasBlankPages || pdfOcr === undefined) return true
  if (donor.ocrKey !== pdfOcr.key) return false
  if (retryFailedOcr && (donor.blankPages !== undefined || donor.diagnostic === OCR_REFRESH_INCOMPLETE)) {
    return false
  }
  return true
}

function resolveReadFromIndexedEntry(
  entry: KnowledgeFileEntry,
  slice: DocumentSliceRequest,
  chunkTargetChars: number,
): {
  readonly format: KnowledgeFileFormat
  readonly page?: number
  readonly ocr?: true
  readonly sheet?: string
  readonly startLine?: number
  readonly endLine?: number
  readonly content: string
} | undefined {
  if (entry.status !== 'indexed' || entry.chunks.length === 0) return undefined
  if (entry.format === 'pdf' || entry.format === 'pptx') {
    if (slice.startLine !== undefined || slice.endLine !== undefined || slice.sheet !== undefined) {
      return undefined
    }
    const targetPage = slice.page ?? 1
    if (!Number.isSafeInteger(targetPage) || targetPage < 1) return undefined
    if (entry.blankPages?.includes(targetPage)) return undefined
    const pageChunks = entry.chunks.filter(chunk => chunk.page === targetPage)
    const only = pageChunks.length === 1 ? pageChunks[0] : undefined
    if (only === undefined || only.text.trim().length === 0) return undefined
    if (entry.format === 'pdf' && only.text.length > chunkTargetChars) return undefined
    const isOcr = entry.ocrPages?.some(page => page.page === targetPage) === true
    return {
      format: entry.format,
      page: targetPage,
      ...(isOcr ? { ocr: true as const } : {}),
      content: only.text,
    }
  }
  if (entry.format === 'docx' || entry.format === 'xlsx' || entry.format === 'csv' || entry.format === 'tsv') {
    if (slice.page !== undefined || slice.startLine === undefined || slice.endLine === undefined) {
      return undefined
    }
    if (slice.sheet !== undefined && entry.format !== 'xlsx') return undefined
    const targetStart = slice.startLine
    const targetEnd = slice.endLine
    const overlapping = entry.chunks.filter((chunk) => {
      if (entry.format === 'xlsx' && slice.sheet !== undefined && chunk.section !== slice.sheet) return false
      if (chunk.startLine === undefined || chunk.endLine === undefined) return false
      return chunk.startLine <= targetEnd && chunk.endLine >= targetStart
    })
    const only = overlapping.length === 1 ? overlapping[0] : undefined
    if (only === undefined || only.startLine !== targetStart || only.endLine !== targetEnd) {
      return undefined
    }
    if (entry.format === 'xlsx' && slice.sheet === undefined) {
      const sheetNames = new Set(entry.chunks.map(chunk => chunk.section).filter(Boolean))
      if (sheetNames.size > 1) return undefined
    }
    return {
      format: entry.format,
      ...(slice.sheet !== undefined ? { sheet: slice.sheet } : {}),
      startLine: targetStart,
      endLine: targetEnd,
      content: only.text,
    }
  }
  return undefined
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isFormat(value: unknown): value is KnowledgeFileFormat {
  return typeof value === 'string' && VALID_FORMATS.has(value as KnowledgeFileFormat)
}

function isStatus(value: unknown): value is KnowledgeFileStatus {
  return typeof value === 'string' && VALID_STATUSES.has(value as KnowledgeFileStatus)
}

function parseChunk(raw: unknown): KnowledgeChunk {
  if (!isPlainRecord(raw) || typeof raw.text !== 'string') {
    throw new CorruptIndexError('knowledge: 索引文件中的 chunk 结构损坏。')
  }
  return {
    ...(typeof raw.page === 'number' ? { page: raw.page } : {}),
    ...(typeof raw.section === 'string' ? { section: raw.section } : {}),
    ...(typeof raw.tableHeader === 'string' ? { tableHeader: raw.tableHeader } : {}),
    ...(typeof raw.startLine === 'number' ? { startLine: raw.startLine } : {}),
    ...(typeof raw.endLine === 'number' ? { endLine: raw.endLine } : {}),
    text: raw.text,
  }
}

function parseBlankPages(raw: unknown): readonly number[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) {
    throw new CorruptIndexError('knowledge: 索引文件中的 blankPages 结构损坏。')
  }
  const pages: number[] = []
  for (const item of raw) {
    if (typeof item !== 'number' || !Number.isInteger(item) || item <= 0) {
      throw new CorruptIndexError('knowledge: 索引文件中的 blankPages 结构损坏。')
    }
    pages.push(item)
  }
  return pages
}

function validOcrKey(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 256 && value.trim().length > 0
}

function parseOcrMetadata(
  raw: Record<string, unknown>, format: KnowledgeFileFormat, blankPages: readonly number[],
): Pick<KnowledgeFileEntry, 'ocrKey' | 'ocrPages'> {
  const { ocrKey, ocrPages } = raw
  if (ocrKey === undefined && ocrPages === undefined) return {}
  const invalid = () => new CorruptIndexError('knowledge: 索引中的 PDF OCR 页信息损坏。')
  if (format !== 'pdf' || !validOcrKey(ocrKey)
    || !Array.isArray(ocrPages) || ocrPages.length > MAX_PDF_INDEX_PAGES) throw invalid()
  const seen = new Set(blankPages)
  const pages: KnowledgeOcrPage[] = []
  let total = 0
  for (const item of ocrPages) {
    if (!isPlainRecord(item)) throw invalid()
    const { page, text } = item
    if (typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1 || page > MAX_PDF_INDEX_PAGES || seen.has(page)
      || typeof text !== 'string' || text.length > MAX_PDF_PAGE_CHARS || text.trim().length === 0) throw invalid()
    total += Buffer.byteLength(text, 'utf8')
    if (total > MAX_PDF_TEXT_BYTES) throw invalid()
    seen.add(page)
    pages.push({ page, text })
  }
  return { ocrKey, ocrPages: pages }
}

function parseFileEntry(raw: unknown): KnowledgeFileEntry {
  if (
    !isPlainRecord(raw)
    || typeof raw.relativePath !== 'string'
    || !isFormat(raw.format)
    || typeof raw.size !== 'number'
    || typeof raw.mtimeMs !== 'number'
    || typeof raw.sha256 !== 'string'
    || !isStatus(raw.status)
    || !Array.isArray(raw.chunks)
  ) {
    throw new CorruptIndexError('knowledge: 索引文件中的文件条目结构损坏。')
  }
  const blankPages = parseBlankPages(raw.blankPages)
  return {
    relativePath: raw.relativePath,
    format: raw.format,
    size: raw.size,
    mtimeMs: raw.mtimeMs,
    ...(typeof raw.ctimeMs === 'number' && Number.isFinite(raw.ctimeMs) ? { ctimeMs: raw.ctimeMs } : {}),
    sha256: raw.sha256,
    status: raw.status,
    ...(typeof raw.diagnostic === 'string' ? { diagnostic: raw.diagnostic } : {}),
    ...(blankPages === undefined ? {} : { blankPages }),
    ...parseOcrMetadata(raw, raw.format, blankPages ?? []),
    chunks: raw.chunks.map(parseChunk),
  }
}

function parseOversizedFiles(raw: unknown, detectFormat: typeof detectKnowledgeFormat): KnowledgeOversizedFiles | undefined {
  if (raw === undefined) return undefined
  if (!isPlainRecord(raw) || !isPlainRecord(raw.sizes)) {
    throw new CorruptIndexError('knowledge: 索引文件中的超大文件记录损坏。')
  }
  const sizes: Record<string, number> = {}
  for (const [path, size] of Object.entries(raw.sizes)) {
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0 || detectFormat(path) === undefined) {
      throw new CorruptIndexError('knowledge: 索引文件中的超大文件记录损坏。')
    }
    sizes[path] = size
  }
  const { legacyCount } = raw
  if (legacyCount !== undefined && (typeof legacyCount !== 'number' || !Number.isSafeInteger(legacyCount) || legacyCount < 0)) {
    throw new CorruptIndexError('knowledge: 索引文件中的旧版超大文件计数损坏。')
  }
  return { sizes, ...(legacyCount === undefined ? {} : { legacyCount }) }
}

function parsePersistedIndex(rawText: string, detectFormat: typeof detectKnowledgeFormat): KnowledgeIndexDocument {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch (error) {
    throw new CorruptIndexError('knowledge: 持久化 index.json 不是合法 JSON。', { cause: error })
  }
  if (
    !isPlainRecord(parsed)
    || parsed.version !== 1
    || typeof parsed.workspaceRoot !== 'string'
    || typeof parsed.workspaceHash !== 'string'
    || (parsed.lastSyncedAt !== null && typeof parsed.lastSyncedAt !== 'string')
    || (
      parsed.skippedLargeFiles !== undefined
      && (typeof parsed.skippedLargeFiles !== 'number' || !Number.isFinite(parsed.skippedLargeFiles) || parsed.skippedLargeFiles < 0)
    )
    || !isPlainRecord(parsed.files)
  ) {
    throw new CorruptIndexError('knowledge: 持久化 index.json 格式版本或顶层结构无效。')
  }
  const files: Record<string, KnowledgeFileEntry> = {}
  for (const [key, entry] of Object.entries(parsed.files)) {
    files[key] = parseFileEntry(entry)
  }
  const oversizedFiles = parseOversizedFiles(parsed.oversizedFiles, detectFormat)
  return {
    version: 1,
    workspaceRoot: parsed.workspaceRoot,
    workspaceHash: parsed.workspaceHash,
    lastSyncedAt: parsed.lastSyncedAt,
    ...(typeof parsed.skippedLargeFiles === 'number' ? { skippedLargeFiles: Math.trunc(parsed.skippedLargeFiles) } : {}),
    ...(oversizedFiles === undefined ? {} : { oversizedFiles }),
    ...(typeof parsed.embeddingModel === 'string' ? { embeddingModel: parsed.embeddingModel } : {}),
    files,
  }
}

function collectDiagnostics(files: Readonly<Record<string, KnowledgeFileEntry>>): {
  readonly indexedFileCount: number
  readonly indexedFiles: KnowledgeIndexedFile[]
  readonly totalChunks: number
  readonly ocrRequiredFiles: KnowledgeFileDiagnostic[]
  readonly errorFiles: KnowledgeFileDiagnostic[]
} {
  let indexedFileCount = 0
  let totalChunks = 0
  const indexedFiles: KnowledgeIndexedFile[] = []
  const ocrRequiredFiles: KnowledgeFileDiagnostic[] = []
  const errorFiles: KnowledgeFileDiagnostic[] = []

  const sortedPaths = Object.keys(files).sort()
  for (const relPath of sortedPaths) {
    const entry = files[relPath]
    if (entry === undefined) continue
    if (entry.status === 'indexed') {
      indexedFileCount += 1
      totalChunks += entry.chunks.length
      if (indexedFiles.length < 12) indexedFiles.push({ path: entry.relativePath, format: entry.format, chunkCount: entry.chunks.length })
    } else if (entry.status === 'ocr_required') {
      ocrRequiredFiles.push({
        path: entry.relativePath,
        diagnostic: entry.diagnostic ?? 'PDF 无可提取文本层',
      })
    } else {
      errorFiles.push({
        path: entry.relativePath,
        diagnostic: entry.diagnostic ?? `文件状态为 ${entry.status}`,
      })
    }
  }

  return { indexedFileCount, indexedFiles, totalChunks, ocrRequiredFiles, errorFiles }
}

interface CachedIndexState {
  readonly doc: KnowledgeIndexDocument
  readonly snapshot?: CommittedKnowledgeSnapshot
  readonly file?: BigIntStats
}

function isCorruptSqlite(error: unknown): boolean {
  return isPlainRecord(error) && (error.errcode === 11 || error.errcode === 26)
}

async function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return promise
  signal.throwIfAborted()
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason instanceof Error ? signal.reason : new DOMException('The operation was aborted.', 'AbortError'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
}

interface DiscoveredFile {
  readonly absolutePath: string
  readonly relativePath: string
  readonly stats: Stats
  readonly explicitTarget: boolean
}

interface WalkOutcome {
  readonly files: DiscoveredFile[]
  readonly dirs: { readonly path: string; readonly mtimeMs: number }[]
  readonly oversizedSizes: Record<string, number>
}

interface AutoSyncCleanSnapshot {
  readonly generation: number
  readonly embeddingModel: string | undefined
  readonly pdfOcrKey: string | undefined
  readonly indexDev: bigint
  readonly indexIno: bigint
  readonly indexSize: bigint
  readonly indexMtimeNs: bigint
  readonly indexCtimeNs: bigint
  readonly dirs: readonly { readonly path: string; readonly mtimeMs: number }[]
  readonly files: readonly {
    readonly path: string
    readonly size: number
    readonly mtimeMs: number
    readonly ctimeMs: number
  }[]
  readonly oversizedCount: number
}

/** Options for {@link WorkspaceKnowledgeStore.sync}. */
export interface KnowledgeSyncOptions {
  /** Optional relative paths inside the workspace to sync selectively; omitted scans the full workspace. */
  readonly paths?: readonly string[]
  /** Optional attached library filter when multiple RAGLite libraries are mounted. */
  readonly libraryId?: string
  /** Cancellation signal propagated from tool execution or Host disposal. */
  readonly signal?: AbortSignal
  /** Recheck registered workspace identity before scanning and committing under the file lock. */
  readonly validateWorkspace?: () => Promise<void>
  /** Whether to rewrite `lastSyncedAt` when the scan finds no content changes. Defaults to `true`. */
  readonly touch?: boolean
  /** Retry unresolved or incomplete OCR for these source bytes. Automatic search synchronization opts out. Defaults to `true`. */
  readonly retryFailedOcr?: boolean
}

/** Options for {@link WorkspaceKnowledgeStore.search}. */
export interface KnowledgeSearchOptions {
  /** Maximum number of ranked hits to return (`1..20`, default `6`). */
  readonly topK?: number
  /** Optional relative directory or file prefix confining candidate files. */
  readonly pathPrefix?: string
  /** Optional attached library identifier restricting search scope. */
  readonly libraryId?: string
  /** Optional allowlist of document format families restricting candidate files. */
  readonly formats?: readonly KnowledgeFileFormat[]
  /** Whether to incrementally synchronize the workspace before searching. Defaults to `true`. */
  readonly autoSync?: boolean
  /** Cancellation signal propagated from tool execution or Host disposal. */
  readonly signal?: AbortSignal
  /** Caller-supplied proof that the workspace remains accessible for synchronization. */
  readonly validateWorkspace?: () => Promise<void>
}

type WorkspaceEmbeddingSource = KnowledgeEmbeddingProvider | ((workspaceRoot: string) => KnowledgeEmbeddingProvider | undefined)

/** Static PDF OCR provider or live Host settings lookup returning the active provider. */
export type WorkspacePdfOcrSource = KnowledgePdfOcr | (() => KnowledgePdfOcr | undefined)

function isKnowledgeOriginal(path: string): boolean {
  return path.startsWith(`${KNOWLEDGE_ORIGINAL_DIRECTORY}/`)
}

/**
 * Owns the durable knowledge index for a single canonical workspace directory.
 * Coordinates in-process mutations via an internal queue and cross-process writes via `withFileLock` + `writeFileAtomic`.
 */
export class WorkspaceKnowledgeStore {
  private mutationQueue: Promise<void> = Promise.resolve()
  private autoSyncFlight: { modelKey: string | undefined; promise: Promise<KnowledgeSyncSummary> } | null = null
  private readonly statusListeners = new Set<() => void>()
  private cachedIndex: CachedIndexState | null = null
  private corruptBackupSeq = 0
  private closed = false
  private activeOps = 0
  private readonly opDrainWaiters = new Set<() => void>()
  private closePromise: Promise<void> | null = null
  private readonly maxFileBytes: number
  private readonly chunkTargetChars: number
  private readonly maxIndexedFiles: number
  private readonly queryEmbeddingCache = new QueryEmbeddingCache()
  private lastQueryEmbeddingModelKey: string | undefined
  private autoSyncCleanSnapshot: AutoSyncCleanSnapshot | undefined

  /**
   * @param workspaceRoot - Canonicalized absolute path of the workspace directory.
   * @param workspaceHash - Deterministic 24-hex-char workspace identifier.
   * @param backend - Parser and index selected by the mounting plugin.
   * @param limits - Optional file size, chunk length, and max file count limits.
   * @param embedding - Optional fixed provider or lookup for the Host's live embedding configuration.
   * @param pdfOcr - Optional static provider or live lookup for PDF pages with no native text.
   */
  constructor(
    readonly workspaceRoot: string,
    readonly workspaceHash: string,
    private readonly backend: WorkspaceKnowledgeBackend,
    limits: KnowledgeStoreLimits = {},
    private readonly embedding?: WorkspaceEmbeddingSource,
    private readonly pdfOcr?: WorkspacePdfOcrSource,
  ) {
    if (pdfOcr !== undefined && typeof pdfOcr !== 'function' && !validOcrKey(pdfOcr.key)) {
      throw new Error('knowledge: PDF OCR 提供方标识无效。')
    }
    this.maxFileBytes = limits.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
    this.chunkTargetChars = limits.chunkTargetChars ?? 1_000
    this.maxIndexedFiles = Math.max(1, Math.trunc(limits.maxIndexedFiles ?? DEFAULT_MAX_INDEXED_FILES))
  }

  private currentEmbedding(): KnowledgeEmbeddingProvider | undefined {
    return typeof this.embedding === 'function' ? this.embedding(this.workspaceRoot) : this.embedding
  }

  private currentPdfOcr(): KnowledgePdfOcr | undefined {
    const ocr = typeof this.pdfOcr === 'function' ? this.pdfOcr() : this.pdfOcr
    if (ocr !== undefined && !validOcrKey(ocr.key)) {
      throw new Error('knowledge: PDF OCR 提供方标识无效。')
    }
    return ocr
  }

  /**
   * Resolve the path used to coordinate writes for this backend.
   * @returns Engine SQLite database path for this workspace.
   */
  get indexFilePath(): string {
    return this.sqliteIndexPath
  }

  private get sqliteIndexPath(): string {
    return dshHomePath('avenlo', 'knowledge', this.workspaceHash, this.backend.indexFilename)
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error('knowledge: 当前知识库存储已关闭。')
    }
  }

  private trackOp<T>(operation: () => Promise<T>): Promise<T> {
    this.assertOpen()
    this.activeOps += 1
    return operation().finally(() => {
      this.activeOps -= 1
      if (this.activeOps === 0) {
        for (const resolve of this.opDrainWaiters) resolve()
        this.opDrainWaiters.clear()
      }
    })
  }

  private async drainActiveOps(): Promise<void> {
    if (this.activeOps === 0) return
    await new Promise<void>((resolve) => {
      this.opDrainWaiters.add(resolve)
    })
  }

  /**
   * Whether this cached store is currently idle with no active operations.
   * @returns `true` when no read or mutation operations are in flight.
   */
  isEvictable(): boolean {
    return this.activeOps === 0
  }

  /**
   * Wait for any in-flight synchronization and read operations on this workspace store to settle.
   * @returns Resolution after the current mutation queue and active operations drain.
   */
  async idle(): Promise<void> {
    await this.mutationQueue
    await this.drainActiveOps()
  }

  /**
   * Drain pending operations, wake and release status listeners, and dispose any resident index worker.
   */
  async close(): Promise<void> {
    if (this.closePromise !== null) return this.closePromise
    this.closePromise = (async () => {
      this.closed = true
      for (const notify of this.statusListeners) notify()
      this.statusListeners.clear()
      this.cachedIndex = null
      this.queryEmbeddingCache.clear()
      this.lastQueryEmbeddingModelKey = undefined
      await this.mutationQueue
      await this.drainActiveOps()
      await this.backend.closeIndex?.(this.sqliteIndexPath)
    })()
    return this.closePromise
  }

  private enqueueMutation<T>(operation: () => Promise<T>): Promise<T> {
    return this.trackOp(() => {
      const run = this.mutationQueue.then(operation, operation)
      this.mutationQueue = run.then(() => undefined, () => undefined)
      return run
    })
  }

  private emptyDocument(): KnowledgeIndexDocument {
    return {
      version: 1,
      workspaceRoot: this.workspaceRoot,
      workspaceHash: this.workspaceHash,
      lastSyncedAt: null,
      skippedLargeFiles: 0,
      files: {},
    }
  }

  private async loadIndexState(signal?: AbortSignal): Promise<CachedIndexState | null> {
    signal?.throwIfAborted()
    const sqlitePath = this.sqliteIndexPath
    let file: BigIntStats | undefined
    try {
      file = await stat(sqlitePath, { bigint: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw error
    }

    if (file !== undefined) {
      const last = this.cachedIndex?.file
      const sameFile = last !== undefined && file.ino !== 0n && last.dev === file.dev && last.ino === file.ino
      const cached = sameFile && last.size === file.size && last.ctimeNs === file.ctimeNs && last.mtimeNs === file.mtimeNs
        ? this.cachedIndex : null
      try {
        const snapshot = this.backend.readCommittedSnapshotAsync !== undefined
          ? await this.backend.readCommittedSnapshotAsync(sqlitePath, cached?.snapshot, this.workspaceHash, signal)
          : this.backend.readCommittedSnapshot(sqlitePath, cached?.snapshot, this.workspaceHash)
        if (snapshot !== undefined) {
          if (snapshot === cached?.snapshot) return cached
          const state = { doc: this.parseWorkspaceIndex(snapshot.document), snapshot, file }
          this.cachedIndex = state
          return state
        }
      } catch (error) {
        signal?.throwIfAborted()
        if (error instanceof CorruptIndexError) {
          error.sourcePath = sqlitePath
          throw error
        }
        // Recover an unreadable header only when this process previously validated this exact file.
        if (isCorruptSqlite(error) || (sameFile && error instanceof Error && isCorruptSqlite(error.cause))) {
          const corrupt = new CorruptIndexError('knowledge: SQLite 知识库文件损坏。', { cause: error })
          corrupt.sourcePath = sqlitePath
          throw corrupt
        }
        throw error
      }
    }

    this.cachedIndex = null
    return null
  }

  private parseWorkspaceIndex(raw: string): KnowledgeIndexDocument {
    const doc = parsePersistedIndex(raw, this.backend.detectKnowledgeFormat)
    if (doc.workspaceHash !== this.workspaceHash || doc.workspaceRoot !== this.workspaceRoot) {
      throw new Error('knowledge: 索引的工作区身份与当前目录不符。')
    }
    return doc
  }

  private async backupCorruptIndex(indexPath: string): Promise<void> {
    this.cachedIndex = null
    await this.backend.closeIndex?.(indexPath)
    this.corruptBackupSeq += 1
    const suffix = this.corruptBackupSeq === 1
      ? String(Date.now())
      : `${String(Date.now())}-${String(this.corruptBackupSeq)}`
    const extension = extname(indexPath)
    const backupPath = join(dirname(indexPath), `${basename(indexPath, extension)}.corrupt.${suffix}${extension}`)
    try {
      await rename(indexPath, backupPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
        await copyFile(indexPath, backupPath)
        await rm(indexPath, { force: true, maxRetries: 5, retryDelay: 50 })
      }
    }
    await Promise.all([
      rm(`${indexPath}-wal`, { force: true, maxRetries: 5, retryDelay: 50 }),
      rm(`${indexPath}-shm`, { force: true, maxRetries: 5, retryDelay: 50 }),
    ])
  }

  private async walkDirectory(
    dirAbsolutePath: string,
    signal?: AbortSignal,
    budgetState: {
      count: number
      oversizedSizes: Record<string, number>
      dirs: { readonly path: string; readonly mtimeMs: number }[]
    } = { count: 0, oversizedSizes: {}, dirs: [] },
  ): Promise<WalkOutcome> {
    signal?.throwIfAborted()
    let dirStats: Stats
    let entries: Dirent[]
    try {
      dirStats = await stat(dirAbsolutePath)
      entries = await readdir(dirAbsolutePath, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        return { files: [], dirs: budgetState.dirs, oversizedSizes: budgetState.oversizedSizes }
      }
      throw error
    }
    budgetState.dirs.push({ path: dirAbsolutePath, mtimeMs: dirStats.mtimeMs })

    entries.sort((a, b) => a.name.localeCompare(b.name))
    const found: DiscoveredFile[] = []

    for (const entry of entries) {
      signal?.throwIfAborted()
      if (entry.isSymbolicLink()) continue
      const childAbs = join(dirAbsolutePath, entry.name)
      if (entry.isDirectory()) {
        if (IGNORED_DIRECTORY_NAMES.has(entry.name)) continue
        const nested = await this.walkDirectory(childAbs, signal, budgetState)
        found.push(...nested.files)
      } else if (entry.isFile()) {
        if (this.backend.detectKnowledgeFormat(entry.name) === undefined) continue
        let fileStats: Stats
        try {
          fileStats = await stat(childAbs)
        } catch (error) {
          if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') continue
          throw error
        }
        const rel = relative(this.workspaceRoot, childAbs).split(sep).join('/')
        if (fileStats.size > this.maxFileBytes) {
          budgetState.oversizedSizes[rel] = fileStats.size
          continue
        }
        if (budgetState.count >= this.maxIndexedFiles) {
          continue
        }
        budgetState.count += 1
        found.push({
          absolutePath: childAbs,
          relativePath: rel,
          stats: fileStats,
          explicitTarget: false,
        })
      }
    }

    return { files: found, dirs: budgetState.dirs, oversizedSizes: budgetState.oversizedSizes }
  }

  private async buildUpdatedEntry(
    discovered: DiscoveredFile,
    previous: KnowledgeFileEntry | undefined,
    retryFailedOcr: boolean,
    signal?: AbortSignal,
    contentDonors?: Map<string, KnowledgeFileEntry>,
  ): Promise<{ readonly entry: KnowledgeFileEntry; readonly disposition: 'added' | 'updated' | 'unchanged' }> {
    signal?.throwIfAborted()
    await assertRealpathInsideWorkspace(this.workspaceRoot, discovered.absolutePath)
    const liveStat = await lstat(discovered.absolutePath)
    if (liveStat.isSymbolicLink()) {
      throw new Error(`knowledge: 拒绝索引符号链接路径：${discovered.relativePath}`)
    }
    const pdfOcr = this.currentPdfOcr()
    const hasBlankPdfPages = previous?.format === 'pdf'
      && (previous.status === 'ocr_required' || previous.blankPages !== undefined || previous.ocrPages !== undefined)
    const ocrNeedsRetry = retryFailedOcr && (previous?.blankPages !== undefined || previous?.diagnostic === OCR_REFRESH_INCOMPLETE)
    const ocrNeedsRefresh = hasBlankPdfPages && pdfOcr !== undefined
      && (previous.ocrKey !== pdfOcr.key || ocrNeedsRetry)
    if (
      !discovered.explicitTarget
      && previous !== undefined
      && previous.size === liveStat.size
      && previous.mtimeMs === liveStat.mtimeMs
      && previous.ctimeMs !== undefined
      && previous.ctimeMs === liveStat.ctimeMs
      && !ocrNeedsRefresh
      && !indexedWithoutText(previous)
      && Date.now() - liveStat.mtimeMs > 2_000
    ) {
      return { entry: previous, disposition: 'unchanged' }
    }
    const bytes = await readFile(discovered.absolutePath)
    signal?.throwIfAborted()
    const digest = await sha256HexAsync(bytes, signal)
    await yieldToEventLoop()
    signal?.throwIfAborted()

    const sameSource = previous !== undefined && previous.sha256 === digest
    if (sameSource && !ocrNeedsRefresh && !indexedWithoutText(previous)) {
      return {
        entry: {
          ...previous,
          size: liveStat.size,
          mtimeMs: liveStat.mtimeMs,
          ctimeMs: liveStat.ctimeMs,
        },
        disposition: 'unchanged',
      }
    }

    const detectedFormat = this.backend.detectKnowledgeFormat(discovered.relativePath)
    if (!sameSource && detectedFormat !== undefined && contentDonors !== undefined) {
      const donorKey = contentReuseKey(detectedFormat, discovered.relativePath, digest)
      const donor = contentDonors.get(donorKey)
      if (
        donor !== undefined
        && donor.status === 'indexed'
        && !indexedWithoutText(donor)
        && canReusePdfDonor(donor, pdfOcr, retryFailedOcr)
      ) {
        const reused: KnowledgeFileEntry = {
          relativePath: discovered.relativePath,
          format: donor.format,
          size: liveStat.size,
          mtimeMs: liveStat.mtimeMs,
          ctimeMs: liveStat.ctimeMs,
          sha256: digest,
          status: donor.status,
          ...(donor.diagnostic === undefined ? {} : { diagnostic: donor.diagnostic }),
          ...(donor.blankPages === undefined ? {} : { blankPages: donor.blankPages }),
          ...(donor.ocrKey === undefined ? {} : { ocrKey: donor.ocrKey }),
          ...(donor.ocrPages === undefined ? {} : { ocrPages: donor.ocrPages }),
          chunks: donor.chunks,
        }
        return {
          entry: reused,
          disposition: previous === undefined ? 'added' : 'updated',
        }
      }
    }

    const parsed = await this.backend.parseDocumentBytes(discovered.relativePath, bytes, {
      chunkTargetChars: this.chunkTargetChars,
      ...(signal === undefined ? {} : { signal }),
      ...(pdfOcr === undefined ? {} : { pdfOcr }),
    })
    if (parsed.ocrKey !== undefined && await this.currentSourceHash(discovered.relativePath, signal) !== digest) {
      throw new Error('knowledge: OCR 期间源文档已变更，请重试同步。')
    }
    if (sameSource && parsed.ocrKey !== undefined && previous.ocrPages !== undefined) {
      const recognizedPages = new Set(parsed.ocrPages?.map(page => page.page))
      if (previous.ocrPages.some(page => !recognizedPages.has(page.page))) {
        // Keep the verified generation's pages. The attempted key limits automatic retry to one pass.
        const changed = previous.ocrKey !== parsed.ocrKey || previous.diagnostic !== OCR_REFRESH_INCOMPLETE
        return {
          entry: {
            ...previous,
            size: liveStat.size,
            mtimeMs: liveStat.mtimeMs,
            ctimeMs: liveStat.ctimeMs,
            ocrKey: parsed.ocrKey,
            diagnostic: OCR_REFRESH_INCOMPLETE,
          },
          disposition: changed ? 'updated' : 'unchanged',
        }
      }
    }
    const noSearchableText = indexedWithoutText(parsed)
    const diagnostic = noSearchableText ? '文件没有可检索正文。' : parsed.diagnostic
    const entry: KnowledgeFileEntry = {
      relativePath: discovered.relativePath,
      format: parsed.format,
      size: liveStat.size,
      mtimeMs: liveStat.mtimeMs,
      ctimeMs: liveStat.ctimeMs,
      sha256: digest,
      status: noSearchableText ? 'error' : parsed.status,
      ...(diagnostic === undefined ? {} : { diagnostic }),
      ...(parsed.blankPages === undefined ? {} : { blankPages: parsed.blankPages }),
      ...(parsed.ocrKey === undefined ? {} : { ocrKey: parsed.ocrKey }),
      ...(parsed.ocrPages === undefined ? {} : { ocrPages: parsed.ocrPages }),
      chunks: parsed.chunks,
    }

    return {
      entry,
      disposition: previous === undefined ? 'added' : 'updated',
    }
  }

  private async loadDiagnosticDocument(signal?: AbortSignal): Promise<KnowledgeIndexDocument> {
    signal?.throwIfAborted()
    try {
      const state = await this.loadIndexState(signal)
      signal?.throwIfAborted()
      return state?.doc ?? this.emptyDocument()
    } catch (error) {
      if (error instanceof CorruptIndexError) return this.emptyDocument()
      throw error
    }
  }

  /**
   * Read current workspace index statistics without mutating disk.
   * @param signal - Optional cancellation signal.
   * @returns Current {@link KnowledgeStatus} snapshot.
   */
  async status(signal?: AbortSignal): Promise<KnowledgeStatus> {
    this.assertOpen()
    return this.trackOp(() => this.runStatus(signal))
  }

  private async runStatus(signal?: AbortSignal): Promise<KnowledgeStatus> {
    const doc = await this.loadDiagnosticDocument(signal)
    const stats = collectDiagnostics(doc.files)
    return {
      workspaceRoot: this.workspaceRoot,
      workspaceHash: this.workspaceHash,
      indexedFileCount: stats.indexedFileCount,
      indexedFiles: stats.indexedFiles,
      ocrRequiredFiles: stats.ocrRequiredFiles,
      errorFiles: stats.errorFiles,
      skippedLargeFiles: doc.skippedLargeFiles ?? 0,
      totalChunks: stats.totalChunks,
      lastSyncedAt: doc.lastSyncedAt,
    }
  }

  /**
   * Page through the committed index's file metadata in path order.
   * @param offset - Non-negative integer offset.
   * @param limit - Integer page size between 1 and 100.
   * @param signal - Optional cancellation signal.
   * @returns File details and any count-only legacy oversized report.
   */
  async files(offset: number, limit: number, signal?: AbortSignal): Promise<KnowledgeFilePage> {
    this.assertOpen()
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > MAX_FILE_PAGE_SIZE) {
      throw new Error('knowledge: 文件明细的起始位置或每页条数无效。')
    }
    return this.trackOp(() => this.runFiles(offset, limit, signal))
  }

  private async runFiles(offset: number, limit: number, signal?: AbortSignal): Promise<KnowledgeFilePage> {
    const doc = await this.loadDiagnosticDocument(signal)
    const oversizedSizes = doc.oversizedFiles?.sizes ?? {}
    const paths = Object.keys(doc.files).concat(Object.keys(oversizedSizes)).sort()
    const items: KnowledgeFileDetail[] = []
    for (const path of paths.slice(offset, offset + limit)) {
      const entry = doc.files[path]
      if (entry !== undefined) {
        items.push(fileDetail(entry))
      } else {
        const size = oversizedSizes[path]
        const format = this.backend.detectKnowledgeFormat(path)
        if (size !== undefined && format !== undefined) items.push({ path, format, size, status: 'oversize', chunkCount: 0 })
      }
    }
    const undocumentedOversizedCount = doc.oversizedFiles === undefined
      ? doc.skippedLargeFiles ?? 0
      : doc.oversizedFiles.legacyCount ?? 0
    return { total: paths.length, offset, undocumentedOversizedCount, items }
  }

  /**
   * Save an original and incrementally index the same bytes under its registered workspace.
   * Once saved, the original remains available to normal sync if publication of its index fails.
   * @param upload - Original stream and registered workspace guard for this operation.
   * @returns Receipt for the saved original and any committed diagnostics for its revision.
   */
  async importOriginal(upload: WorkspaceKnowledgeUpload): Promise<KnowledgeUploadReceipt> {
    this.assertOpen()
    assertKnowledgeUploadName(upload.name)
    if (this.backend.detectKnowledgeFormat(upload.name) === undefined) {
      throw new KnowledgeUploadError('knowledge/unsupported-format', '当前知识库不支持此文件格式。')
    }
    return this.trackOp(() => this.runImportOriginal(upload))
  }

  private async runImportOriginal(upload: WorkspaceKnowledgeUpload): Promise<KnowledgeUploadReceipt> {
    const { path, size, sha256 } = await publishKnowledgeOriginal(this.workspaceRoot, this.maxFileBytes, upload)
    let file: KnowledgeFileDetail | null = null
    let bailianEmbeddingFailed = false
    try {
      const { signal, validateWorkspace } = upload
      const summary = await this.sync({ paths: [path], signal, validateWorkspace })
      bailianEmbeddingFailed = summary.bailianEmbeddingFailed === true
      const document = await this.loadDiagnosticDocument(signal)
      await validateWorkspace()
      const entry = document.files[path]
      if (entry?.sha256 === sha256) file = fileDetail(entry)
    } catch (error) {
      upload.reportIncomplete(error)
    }
    return { path, size, file, ...(bailianEmbeddingFailed ? { bailianEmbeddingFailed: true } : {}) }
  }

  /** Read an initial status and coalesce committed changes while the subscriber is busy.
   * @param signal - Closes the subscription and removes the pending listener.
   * @returns Current status followed by committed index updates for this workspace.
   */
  async * watchStatus(signal: AbortSignal): AsyncIterable<KnowledgeStatus> {
    this.assertOpen()
    let pending = true
    let wake: (() => void) | undefined
    const invalidate = (): void => {
      pending = true
      wake?.()
    }
    this.statusListeners.add(invalidate)
    signal.addEventListener('abort', invalidate, { once: true })
    try {
      const stillWatching = (): boolean => !signal.aborted && !this.closed
      while (stillWatching()) {
        if (!pending) {
          await new Promise<void>((resolve) => { wake = resolve })
          wake = undefined
        }
        if (!stillWatching()) return
        pending = false
        let snapshot: KnowledgeStatus
        try {
          snapshot = await this.status(signal)
        } catch (error) {
          if (!stillWatching()) return
          throw error
        }
        if (stillWatching()) yield snapshot
      }
    } finally {
      this.statusListeners.delete(invalidate)
      signal.removeEventListener('abort', invalidate)
    }
  }

  /**
   * Incrementally synchronize the workspace or selected confined paths and publish one SQLite generation.
   * Reparse changed source bytes, PDFs with a new OCR provider, or unsuccessful OCR when retry is enabled.
   * @param options - Optional target `paths` inside the workspace and `signal`.
   * @returns Summary of added, updated, removed, unchanged, `skippedLargeFiles`, and `ocr_required` files.
   */
  async sync(options: KnowledgeSyncOptions = {}): Promise<KnowledgeSyncSummary> {
    this.assertOpen()
    return this.trackOp(() => this.runSync(options))
  }

  private async runSync(options: KnowledgeSyncOptions = {}): Promise<KnowledgeSyncSummary> {
    const { paths, signal, validateWorkspace, retryFailedOcr = true } = options
    signal?.throwIfAborted()
    this.autoSyncCleanSnapshot = undefined

    // Validate path confinement up front before acquiring the mutation queue or file lock.
    const resolvedTargets: { readonly absolutePath: string; readonly relativePath: string }[] = []
    if (paths !== undefined && paths.length > 0) {
      for (const rawPath of paths) {
        const confined = resolveInsideWorkspace(this.workspaceRoot, rawPath)
        await assertRealpathInsideWorkspace(this.workspaceRoot, confined.absolutePath)
        resolvedTargets.push(confined)
      }
    }

    return this.enqueueMutation(async () => {
      signal?.throwIfAborted()
      const indexPath = this.indexFilePath
      await mkdir(dirname(indexPath), { recursive: true, mode: 0o700 })

      return withFileLock(
        indexPath,
        async () => {
          signal?.throwIfAborted()
          await validateWorkspace?.()
          signal?.throwIfAborted()
          const embedding = this.currentEmbedding()
          let previous: KnowledgeIndexDocument
          let healedFromCorrupt = false
          let previousGeneration: number | null = null
          try {
            const loaded = await this.loadIndexState(signal)
            previousGeneration = loaded?.snapshot?.generation ?? null
            previous = loaded?.doc ?? this.emptyDocument()
          } catch (error) {
            if (error instanceof CorruptIndexError) {
              await this.backupCorruptIndex(error.sourcePath ?? indexPath)
              previous = this.emptyDocument()
              healedFromCorrupt = true
            } else {
              throw error
            }
          }
          const hasCommittedIndex = previousGeneration !== null

          const added: string[] = []
          const updated: string[] = []
          const removed: string[] = []
          let unchangedCount = 0
          let oversizedSizes = { ...previous.oversizedFiles?.sizes }
          let legacyOversizedCount = previous.oversizedFiles === undefined
            ? previous.skippedLargeFiles ?? 0
            : previous.oversizedFiles.legacyCount ?? 0

          const contentDonors = new Map<string, KnowledgeFileEntry>()
          for (const prevEntry of Object.values(previous.files)) {
            if (prevEntry.status === 'indexed' && !indexedWithoutText(prevEntry)) {
              contentDonors.set(contentReuseKey(prevEntry.format, prevEntry.relativePath, prevEntry.sha256), prevEntry)
            }
          }
          const registerDonor = (entry: KnowledgeFileEntry): void => {
            if (entry.status === 'indexed' && !indexedWithoutText(entry)) {
              contentDonors.set(contentReuseKey(entry.format, entry.relativePath, entry.sha256), entry)
            }
          }

          let nextFiles: Record<string, KnowledgeFileEntry>
          let fullWalkOutcome: WalkOutcome | undefined

          if (resolvedTargets.length === 0 || healedFromCorrupt) {
            const walkOutcome = await this.walkDirectory(this.workspaceRoot, signal)
            fullWalkOutcome = walkOutcome
            oversizedSizes = walkOutcome.oversizedSizes
            legacyOversizedCount = 0
            nextFiles = {}
            const seen = new Set<string>()
            for (const item of walkOutcome.files) {
              seen.add(item.relativePath)
              const prevEntry = previous.files[item.relativePath]
              const outcome = await this.buildUpdatedEntry(item, prevEntry, retryFailedOcr, signal, contentDonors)
              nextFiles[item.relativePath] = outcome.entry
              registerDonor(outcome.entry)
              if (outcome.disposition === 'added') added.push(item.relativePath)
              else if (outcome.disposition === 'updated') updated.push(item.relativePath)
              else unchangedCount += 1
              await yieldToEventLoop()
              signal?.throwIfAborted()
            }
            for (const oldPath of Object.keys(previous.files)) {
              if (!seen.has(oldPath)) removed.push(oldPath)
            }
          } else {
            nextFiles = { ...previous.files }
            const removedSet = new Set<string>()
            const purgeSubtree = (relPrefix: string, keep?: ReadonlySet<string>): void => {
              const inScope = (key: string): boolean => relPrefix.length === 0
                || key === relPrefix
                || key.startsWith(`${relPrefix}/`)
              for (const key of Object.keys(oversizedSizes)) {
                if (inScope(key)) Reflect.deleteProperty(oversizedSizes, key)
              }
              for (const existingKey of Object.keys(nextFiles)) {
                if (inScope(existingKey) && (keep === undefined || !keep.has(existingKey))) {
                  Reflect.deleteProperty(nextFiles, existingKey)
                  removedSet.add(existingKey)
                }
              }
            }

            for (const target of resolvedTargets) {
              signal?.throwIfAborted()
              if (hasIgnoredDirectorySegment(target.relativePath)) {
                purgeSubtree(target.relativePath)
                continue
              }
              await assertRealpathInsideWorkspace(this.workspaceRoot, target.absolutePath)
              let linkStat: Stats
              try {
                linkStat = await lstat(target.absolutePath)
              } catch (error) {
                if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
                  purgeSubtree(target.relativePath)
                  continue
                }
                throw error
              }

              if (linkStat.isSymbolicLink()) {
                throw new Error(`knowledge: 拒绝索引符号链接路径：${target.relativePath}`)
              }

              if (linkStat.isDirectory()) {
                const subWalk = await this.walkDirectory(target.absolutePath, signal)
                const keepSet = new Set(subWalk.files.map(f => f.relativePath))
                purgeSubtree(target.relativePath, keepSet)
                Object.assign(oversizedSizes, subWalk.oversizedSizes)
                for (const item of subWalk.files) {
                  if (!(item.relativePath in nextFiles) && Object.keys(nextFiles).length >= this.maxIndexedFiles) {
                    continue
                  }
                  const prevEntry = previous.files[item.relativePath]
                  const outcome = await this.buildUpdatedEntry(item, prevEntry, retryFailedOcr, signal, contentDonors)
                  nextFiles[item.relativePath] = outcome.entry
                  registerDonor(outcome.entry)
                  if (outcome.disposition === 'added') added.push(item.relativePath)
                  else if (outcome.disposition === 'updated') updated.push(item.relativePath)
                  else unchangedCount += 1
                  await yieldToEventLoop()
                  signal?.throwIfAborted()
                }
              } else if (linkStat.isFile()) {
                const detectedFormat = this.backend.detectKnowledgeFormat(target.relativePath)
                if (detectedFormat === undefined || linkStat.size > this.maxFileBytes) {
                  purgeSubtree(target.relativePath)
                  if (detectedFormat !== undefined && linkStat.size > this.maxFileBytes) {
                    oversizedSizes[target.relativePath] = linkStat.size
                  }
                  continue
                }
                purgeSubtree(target.relativePath, new Set([target.relativePath]))
                if (!(target.relativePath in nextFiles) && Object.keys(nextFiles).length >= this.maxIndexedFiles) {
                  continue
                }
                const relPath = target.relativePath
                const prevEntry = previous.files[relPath]
                const outcome = await this.buildUpdatedEntry(
                  {
                    absolutePath: target.absolutePath,
                    relativePath: relPath,
                    stats: linkStat,
                    explicitTarget: true,
                  },
                  prevEntry,
                  retryFailedOcr,
                  signal,
                  contentDonors,
                )
                nextFiles[relPath] = outcome.entry
                registerDonor(outcome.entry)
                if (outcome.disposition === 'added') added.push(relPath)
                else if (outcome.disposition === 'updated') updated.push(relPath)
                else unchangedCount += 1
                await yieldToEventLoop()
                signal?.throwIfAborted()
              }
            }
            removed.push(...removedSet)
          }

          added.sort()
          updated.sort()
          removed.sort()

          const oversizedChanged = JSON.stringify(previous.oversizedFiles?.sizes ?? {}) !== JSON.stringify(oversizedSizes)
            || (previous.oversizedFiles?.legacyCount ?? 0) !== legacyOversizedCount
          const embeddingModelChanged = previous.embeddingModel !== embedding?.modelKey
          const contentChanged = added.length > 0 || updated.length > 0 || removed.length > 0 || oversizedChanged || embeddingModelChanged
          if (options.touch === false && hasCommittedIndex && !contentChanged && !healedFromCorrupt && previous.lastSyncedAt !== null) {
            if (resolvedTargets.length === 0 && fullWalkOutcome !== undefined && previousGeneration !== null) {
              await this.captureAutoSyncCleanSnapshot(
                previousGeneration,
                embedding?.modelKey,
                fullWalkOutcome,
                Object.keys(oversizedSizes).length,
              )
            }
            const diagnostics = collectDiagnostics(previous.files)
            return {
              workspaceRoot: this.workspaceRoot,
              workspaceHash: this.workspaceHash,
              added,
              updated,
              removed,
              unchangedCount,
              ocrRequired: diagnostics.ocrRequiredFiles,
              errors: diagnostics.errorFiles,
              skippedLargeFiles: Math.max(legacyOversizedCount, Object.keys(oversizedSizes).length),
              indexedFileCount: diagnostics.indexedFileCount,
              indexedFiles: diagnostics.indexedFiles,
              totalChunks: diagnostics.totalChunks,
              syncedAt: previous.lastSyncedAt,
            }
          }

          const syncedAt = new Date().toISOString()
          const skippedLargeFiles = Math.max(legacyOversizedCount, Object.keys(oversizedSizes).length)
          const nextDoc: KnowledgeIndexDocument = {
            version: 1,
            workspaceRoot: this.workspaceRoot,
            workspaceHash: this.workspaceHash,
            lastSyncedAt: syncedAt,
            skippedLargeFiles,
            oversizedFiles: {
              sizes: oversizedSizes,
              ...(legacyOversizedCount === 0 ? {} : { legacyCount: legacyOversizedCount }),
            },
            ...(embedding === undefined ? {} : { embeddingModel: embedding.modelKey }),
            files: nextFiles,
          }

          const changedPaths = [...new Set([...added, ...updated, ...removed,
            ...(!hasCommittedIndex || embeddingModelChanged ? Object.keys(nextFiles) : []),
          ])]
          const missingPaths = options.touch !== false && embedding !== undefined && !embeddingModelChanged
            && previousGeneration !== null
            ? (this.backend.pathsMissingEmbeddingsAsync !== undefined
              ? await this.backend.pathsMissingEmbeddingsAsync(
                this.sqliteIndexPath, this.workspaceHash, previousGeneration, embedding.modelKey, signal,
              )
              : (this.backend.pathsMissingEmbeddings?.(
                this.sqliteIndexPath, this.workspaceHash, previousGeneration, embedding.modelKey,
              ) ?? []))
            : []
          const retryPaths = missingPaths.filter(path => resolvedTargets.length === 0
            || resolvedTargets.some(({ relativePath }) =>
              path === relativePath || path.startsWith(`${relativePath}/`),
            ))
          const verifiedSqliteDonorChunks = new Map<string, number>()
          if (previousGeneration !== null && !embeddingModelChanged && embedding !== undefined) {
            const missingSet = new Set(missingPaths)
            for (const prevEntry of Object.values(previous.files)) {
              if (
                prevEntry.status === 'indexed'
                && prevEntry.chunks.length > 0
                && !missingSet.has(prevEntry.relativePath)
              ) {
                verifiedSqliteDonorChunks.set(prevEntry.sha256, prevEntry.chunks.length)
              }
            }
          }
          await validateWorkspace?.()
          const { vectors: embeddings, authorizedVectorReusePaths, bailianEmbeddingFailed } = await this.buildEmbeddings(
            nextFiles,
            [...new Set([...changedPaths, ...retryPaths])],
            embedding,
            verifiedSqliteDonorChunks,
            signal,
            validateWorkspace,
          )
          await validateWorkspace?.()
          signal?.throwIfAborted()
          const publishedPaths = [...new Set([...changedPaths, ...embeddings.keys(), ...authorizedVectorReusePaths])]
          await this.backend.publishKnowledgeSnapshot(
            this.sqliteIndexPath,
            nextDoc,
            publishedPaths,
            embeddings,
            async () => {
              await validateWorkspace?.()
              signal?.throwIfAborted()
            },
            previousGeneration,
            authorizedVectorReusePaths,
          )
          const nextGeneration = (previousGeneration ?? 0) + 1
          const committedStat = await stat(this.sqliteIndexPath, { bigint: true }).catch(() => undefined)
          if (committedStat !== undefined) {
            this.cachedIndex = {
              doc: nextDoc,
              snapshot: { generation: nextGeneration, document: '' },
              file: committedStat,
            }
            if (resolvedTargets.length === 0 && fullWalkOutcome !== undefined && !healedFromCorrupt) {
              await this.captureAutoSyncCleanSnapshot(
                nextGeneration,
                embedding?.modelKey,
                fullWalkOutcome,
                Object.keys(oversizedSizes).length,
                committedStat,
              )
            }
          } else {
            this.cachedIndex = null
          }

          const diagnostics = collectDiagnostics(nextFiles)
          for (const notify of this.statusListeners) notify()
          return {
            workspaceRoot: this.workspaceRoot,
            workspaceHash: this.workspaceHash,
            added,
            updated,
            removed,
            unchangedCount,
            ocrRequired: diagnostics.ocrRequiredFiles,
            errors: diagnostics.errorFiles,
            skippedLargeFiles,
            indexedFileCount: diagnostics.indexedFileCount,
            indexedFiles: diagnostics.indexedFiles,
            totalChunks: diagnostics.totalChunks,
            syncedAt,
            ...(bailianEmbeddingFailed ? { bailianEmbeddingFailed: true } : {}),
          }
        },
        { waitMs: FILE_LOCK_WAIT_MS, ...(signal === undefined ? {} : { signal }) },
      )
    })
  }

  private async buildEmbeddings(
    files: Readonly<Record<string, KnowledgeFileEntry>>,
    changedPaths: readonly string[],
    embedding: KnowledgeEmbeddingProvider | undefined,
    verifiedSqliteDonorChunks: ReadonlyMap<string, number>,
    signal?: AbortSignal,
    validateWorkspace?: () => Promise<void>,
  ): Promise<{
    readonly vectors: ReadonlyMap<string, readonly (readonly number[])[]>
    readonly authorizedVectorReusePaths: readonly string[]
    readonly bailianEmbeddingFailed?: true
  }> {
    const vectors = new Map<string, readonly (readonly number[])[]>()
    const authorizedVectorReusePaths: string[] = []
    if (embedding === undefined) return { vectors, authorizedVectorReusePaths }
    const cloud = embedding.documentScope === 'knowledge-directory'
    const batchVectorsByKey = new Map<string, readonly (readonly number[])[]>()
    try {
      for (const path of changedPaths) {
        const file = files[path]
        if (file?.status !== 'indexed') continue
        if (cloud && (!isKnowledgeOriginal(path) || !await this.isCurrentKnowledgeOriginal(path, file.sha256, signal))) continue
        const key = contentReuseKey(file.format, path, file.sha256)
        const cachedBatch = batchVectorsByKey.get(key)
        if (cachedBatch !== undefined) {
          vectors.set(path, cachedBatch)
          continue
        }
        if (
          file.chunks.length > 0
          && verifiedSqliteDonorChunks.get(file.sha256) === file.chunks.length
        ) {
          authorizedVectorReusePaths.push(path)
          continue
        }
        const collected: (readonly number[])[] = []
        for (let index = 0; index < file.chunks.length; index += EMBEDDING_BATCH) {
          if (cloud) {
            await validateWorkspace?.()
            if (this.currentEmbedding()?.modelKey !== embedding.modelKey) throw new Error('knowledge: 百炼词向量已更改。')
          }
          signal?.throwIfAborted()
          const texts = file.chunks.slice(index, index + EMBEDDING_BATCH).map(chunk => chunk.text)
          const batch = await embedding.embed(texts, signal)
          if (batch.length !== texts.length || !batch.every(isKnowledgeVector)) throw new Error('knowledge: 词向量批次不完整。')
          collected.push(...batch)
        }
        vectors.set(path, collected)
        batchVectorsByKey.set(key, collected)
      }
    } catch {
      signal?.throwIfAborted()
      // A failed file stays searchable by keywords and can be retried later.
      return { vectors, authorizedVectorReusePaths, ...(cloud ? { bailianEmbeddingFailed: true } : {}) }
    }
    return { vectors, authorizedVectorReusePaths }
  }

  private async isCurrentKnowledgeOriginal(path: string, sha256: string, signal?: AbortSignal): Promise<boolean> {
    const { absolutePath, relativePath } = resolveInsideWorkspace(this.workspaceRoot, path)
    if (!isKnowledgeOriginal(relativePath)) return false
    try {
      if (await realpath(absolutePath) !== absolutePath || (await lstat(absolutePath)).nlink !== 1) return false
      return await this.currentSourceHash(relativePath, signal) === sha256 && await realpath(absolutePath) === absolutePath
    } catch (_error) {
      signal?.throwIfAborted()
      return false
    }
  }

  private async captureAutoSyncCleanSnapshot(
    generation: number,
    embeddingModel: string | undefined,
    walkOutcome: WalkOutcome,
    oversizedCount: number,
    precomputedIndexStat?: BigIntStats,
  ): Promise<void> {
    if (oversizedCount > 0) {
      this.autoSyncCleanSnapshot = undefined
      return
    }
    const indexStat = precomputedIndexStat ?? await stat(this.sqliteIndexPath, { bigint: true }).catch(() => undefined)
    if (indexStat === undefined) {
      this.autoSyncCleanSnapshot = undefined
      return
    }
    this.autoSyncCleanSnapshot = {
      generation,
      embeddingModel,
      pdfOcrKey: this.currentPdfOcr()?.key,
      indexDev: indexStat.dev,
      indexIno: indexStat.ino,
      indexSize: indexStat.size,
      indexMtimeNs: indexStat.mtimeNs,
      indexCtimeNs: indexStat.ctimeNs,
      dirs: walkOutcome.dirs,
      files: walkOutcome.files.map(item => ({
        path: item.absolutePath,
        size: item.stats.size,
        mtimeMs: item.stats.mtimeMs,
        ctimeMs: item.stats.ctimeMs,
      })),
      oversizedCount,
    }
  }

  private async tryFastCleanAutoSync(
    signal?: AbortSignal,
    validateWorkspace?: () => Promise<void>,
  ): Promise<CachedIndexState | null> {
    const snap = this.autoSyncCleanSnapshot
    const cached = this.cachedIndex
    if (
      snap === undefined
      || cached === null
      || this.autoSyncFlight !== null
      || cached.snapshot === undefined
      || cached.snapshot.generation !== snap.generation
      || cached.doc.lastSyncedAt === null
      || snap.embeddingModel !== this.currentEmbedding()?.modelKey
      || snap.pdfOcrKey !== this.currentPdfOcr()?.key
    ) {
      return null
    }
    await validateWorkspace?.()
    signal?.throwIfAborted()
    const indexStat = await stat(this.sqliteIndexPath, { bigint: true }).catch(() => undefined)
    if (
      indexStat === undefined
      || indexStat.dev !== snap.indexDev
      || indexStat.ino !== snap.indexIno
      || indexStat.size !== snap.indexSize
      || indexStat.mtimeNs !== snap.indexMtimeNs
      || indexStat.ctimeNs !== snap.indexCtimeNs
    ) {
      this.autoSyncCleanSnapshot = undefined
      return null
    }
    try {
      const dirChecks = await Promise.all(snap.dirs.map(async (dir) => {
        const st = await stat(dir.path)
        return st.isDirectory() && st.mtimeMs === dir.mtimeMs
      }))
      if (dirChecks.some(ok => !ok)) {
        this.autoSyncCleanSnapshot = undefined
        return null
      }
      const fileChecks = await Promise.all(snap.files.map(async (file) => {
        const st = await stat(file.path)
        return st.isFile() && st.size === file.size && st.mtimeMs === file.mtimeMs && st.ctimeMs === file.ctimeMs
      }))
      if (fileChecks.some(ok => !ok)) {
        this.autoSyncCleanSnapshot = undefined
        return null
      }
    } catch {
      signal?.throwIfAborted()
      this.autoSyncCleanSnapshot = undefined
      return null
    }
    return cached
  }

  private ensureSingleFlightAutoSync(signal?: AbortSignal, validateWorkspace?: () => Promise<void>): Promise<KnowledgeSyncSummary> {
    const modelKey = this.currentEmbedding()?.modelKey
    if (this.autoSyncFlight === null || this.autoSyncFlight.modelKey !== modelKey) {
      const flight = this.sync({
        touch: false, retryFailedOcr: false, ...(validateWorkspace === undefined ? {} : { validateWorkspace }),
      }).finally(() => {
        if (this.autoSyncFlight?.promise === flight) {
          this.autoSyncFlight = null
        }
      })
      this.autoSyncFlight = { modelKey, promise: flight }
    }
    return raceAbort(this.autoSyncFlight.promise, signal)
  }

  /**
   * Search the current workspace generation with its text index and any configured model vectors.
   * @param query - Non-empty search query string.
   * @param options - Hit limit, optional path prefix, auto-sync policy and cancellation signal.
   * @returns Ranked hits with exact file, SHA-256, page/line citation, score, and snippet.
   */
  async search(query: string, options: KnowledgeSearchOptions = {}): Promise<KnowledgeSearchResponse> {
    this.assertOpen()
    return this.trackOp(() => this.runSearch(query, options))
  }

  private async runSearch(query: string, options: KnowledgeSearchOptions = {}): Promise<KnowledgeSearchResponse> {
    const { signal } = options
    signal?.throwIfAborted()

    const topK = options.topK ?? DEFAULT_TOP_K
    if (!Number.isInteger(topK) || topK < 1 || topK > MAX_TOP_K) {
      throw new Error(`knowledge: top_k 必须是 1–${MAX_TOP_K} 之间的整数。`)
    }
    let formatSet: ReadonlySet<KnowledgeFileFormat> | undefined
    if (options.formats !== undefined) {
      for (const fmt of options.formats) {
        if (!VALID_FORMATS.has(fmt)) {
          throw new Error('knowledge: 文档格式过滤包含不支持的类型。')
        }
      }
      formatSet = new Set(options.formats)
    }

    let normalizedPrefix: string | undefined
    if (options.pathPrefix !== undefined && options.pathPrefix.trim().length > 0) {
      const confined = resolveInsideWorkspace(this.workspaceRoot, options.pathPrefix)
      normalizedPrefix = confined.relativePath
    }

    let indexState: CachedIndexState | null = null
    let autoSynced = false
    let bailianEmbeddingFailed = false
    if (options.autoSync !== false) {
      const cleanCached = await this.tryFastCleanAutoSync(signal, options.validateWorkspace)
      if (cleanCached !== null) {
        indexState = cleanCached
      } else {
        let hadCommittedIndex = false
        try {
          const before = this.cachedIndex ?? await this.loadIndexState(signal)
          hadCommittedIndex = before?.snapshot !== undefined && before.doc.lastSyncedAt !== null
        } catch (error) {
          if (!(error instanceof CorruptIndexError)) throw error
        }
        const sync = await this.ensureSingleFlightAutoSync(signal, options.validateWorkspace)
        bailianEmbeddingFailed = sync.bailianEmbeddingFailed === true
        indexState = this.cachedIndex ?? await this.loadIndexState(signal)
        autoSynced = !hadCommittedIndex
      }
    } else {
      try {
        indexState = await this.loadIndexState(signal)
      } catch (error) {
        if (!(error instanceof CorruptIndexError)) throw error
      }
    }

    signal?.throwIfAborted()
    if (
      query.trim().length === 0
      || indexState?.snapshot === undefined
      || indexState.doc.lastSyncedAt === null
      || formatSet?.size === 0
    ) {
      return {
        workspaceRoot: this.workspaceRoot,
        autoSynced,
        totalHits: 0,
        hits: [],
      }
    }

    const generation = indexState.snapshot.generation
    let queryVector: readonly number[] | undefined
    const embedding = this.currentEmbedding()
    const activeModelKey = embedding?.modelKey
    if (activeModelKey !== this.lastQueryEmbeddingModelKey) {
      this.queryEmbeddingCache.clear()
      this.lastQueryEmbeddingModelKey = activeModelKey
    }
    const cloud = embedding?.documentScope === 'knowledge-directory'
    const hasCloudSources = cloud && Object.entries(indexState.doc.files).some(([path, file]) =>
      file.status === 'indexed' && isKnowledgeOriginal(path)
      && (formatSet === undefined || formatSet.has(file.format))
      && (normalizedPrefix === undefined || path === normalizedPrefix || path.startsWith(`${normalizedPrefix}/`)),
    )
    if (embedding !== undefined && embedding.modelKey === indexState.doc.embeddingModel && (!cloud || hasCloudSources)) {
      try {
        if (cloud) await options.validateWorkspace?.()
        const cached = await this.queryEmbeddingCache.getOrFetch(
          embedding.modelKey,
          query,
          async (fetchSignal) => {
            const [candidate] = await embedding.embed([query], fetchSignal)
            return isKnowledgeVector(candidate) ? candidate : undefined
          },
          signal,
        )
        if (cached !== undefined) queryVector = cached
      } catch {
        signal?.throwIfAborted()
        bailianEmbeddingFailed ||= cloud
      }
    }
    const candidateLimit = formatSet === undefined ? topK * 4 : Math.max(topK * 8, 64)
    const ranked = await this.backend.searchIndex(
      this.sqliteIndexPath, query, generation, candidateLimit, normalizedPrefix, queryVector, this.workspaceHash, signal,
    )
    const checkedSources = new Map<string, string | null>()
    const hits: KnowledgeSearchHit[] = []
    let matchedFormatCount = 0
    for (const { path, sha256, index, score } of ranked.hits) {
      const entry = indexState.doc.files[path]
      const chunk = entry?.chunks[index]
      if (entry?.sha256 !== sha256 || chunk === undefined) continue
      if (formatSet !== undefined && !formatSet.has(entry.format)) continue
      matchedFormatCount += 1
      if (hits.length >= topK) continue
      if (!checkedSources.has(path)) checkedSources.set(path, await this.currentSourceHash(path, signal))
      if (checkedSources.get(path) !== sha256) continue
      hits.push({
        path,
        format: entry.format,
        sha256,
        ...(chunk.page === undefined ? {} : { page: chunk.page }),
        ...(entry.ocrPages?.some(page => page.page === chunk.page) === true ? { ocr: true } : {}),
        ...(chunk.section === undefined ? {} : { section: chunk.section }),
        ...(chunk.tableHeader === undefined ? {} : { tableHeader: chunk.tableHeader }),
        ...(chunk.startLine === undefined ? {} : { startLine: chunk.startLine }),
        ...(chunk.endLine === undefined ? {} : { endLine: chunk.endLine }),
        score,
        snippet: buildSnippet(chunk.text, query),
      })
    }

    return {
      workspaceRoot: this.workspaceRoot,
      autoSynced,
      totalHits: formatSet === undefined ? ranked.total : Math.max(hits.length, matchedFormatCount),
      retrievalMode: ranked.retrievalMode,
      ...(bailianEmbeddingFailed ? { bailianEmbeddingFailed: true } : {}),
      hits,
    }
  }

  private async currentSourceHash(path: string, signal?: AbortSignal): Promise<string | null> {
    try {
      const { absolutePath } = resolveInsideWorkspace(this.workspaceRoot, path)
      await assertRealpathInsideWorkspace(this.workspaceRoot, absolutePath)
      const info = await lstat(absolutePath)
      if (!info.isFile() || info.size > this.maxFileBytes) return null
      const bytes = await readFile(absolutePath, { signal })
      return bytes.length <= this.maxFileBytes ? sha256Hex(bytes) : null
    } catch {
      signal?.throwIfAborted()
      return null
    }
  }

  /**
   * Read a cited page or line range from a confined workspace document and compare its current SHA-256 with the committed index.
   * Cached OCR pages are used only for matching source bytes; an unavailable index permits a live native read.
   * @param candidatePath - Relative document path inside the workspace.
   * @param slice - Optional 1-based `page` or `startLine`–`endLine` coordinates.
   * @param signal - Optional cancellation signal.
   * @returns Extracted slice content with `currentSha256`, optional `indexedSha256`, and `stale` flag.
   */
  async read(
    candidatePath: string,
    slice: DocumentSliceRequest & { readonly expectedSha256?: string } = {},
    signal?: AbortSignal,
  ): Promise<KnowledgeReadResult> {
    this.assertOpen()
    return this.trackOp(() => this.runRead(candidatePath, slice, signal))
  }

  private async runRead(
    candidatePath: string,
    slice: DocumentSliceRequest & { readonly expectedSha256?: string } = {},
    signal?: AbortSignal,
  ): Promise<KnowledgeReadResult> {
    signal?.throwIfAborted()
    const confined = resolveInsideWorkspace(this.workspaceRoot, candidatePath)
    if (confined.relativePath.length === 0) {
      throw new Error('knowledge: avenlo_kb_read 需要指定具体文档路径，不能读取工作区根目录。')
    }
    await assertRealpathInsideWorkspace(this.workspaceRoot, confined.absolutePath)

    let info: Stats
    try {
      info = await stat(confined.absolutePath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        throw new Error(`knowledge: 工作区文档不存在：${confined.relativePath}`)
      }
      throw error
    }
    if (!info.isFile()) {
      throw new Error(`knowledge: 目标路径不是普通文件：${confined.relativePath}`)
    }
    if (info.size > this.maxFileBytes) {
      throw new Error(`knowledge: 文档超过大小上限（${this.maxFileBytes} 字节），拒绝读取：${confined.relativePath}`)
    }

    const bytes = await readFile(confined.absolutePath)
    signal?.throwIfAborted()
    const currentSha256 = sha256Hex(bytes)

    let indexedEntry: KnowledgeFileEntry | undefined
    try {
      const state = await this.loadIndexState(signal)
      indexedEntry = state?.snapshot === undefined ? undefined : state.doc.files[confined.relativePath]
    } catch (error) {
      if (error instanceof CorruptIndexError) {
        indexedEntry = undefined
      } else {
        throw error
      }
    }
    const stale = indexedEntry === undefined || indexedEntry.sha256 !== currentSha256
    if (slice.expectedSha256 !== undefined && (slice.expectedSha256 !== currentSha256 || stale)) {
      const format = this.backend.detectKnowledgeFormat(confined.relativePath)
      if (format === undefined) throw new Error('knowledge: 此文件格式不支持引用。')
      return {
        path: confined.relativePath,
        format,
        currentSha256,
        ...(indexedEntry === undefined ? {} : { indexedSha256: indexedEntry.sha256 }),
        stale: true,
        content: '',
      }
    }

    const cachedOcrPages = stale ? undefined : indexedEntry?.ocrPages
    const extracted = (!stale && indexedEntry !== undefined
      ? resolveReadFromIndexedEntry(indexedEntry, slice, this.chunkTargetChars)
      : undefined)
      ?? await this.backend.readDocumentSlice(confined.relativePath, bytes, slice, signal, cachedOcrPages)
    return {
      path: confined.relativePath,
      format: extracted.format,
      currentSha256,
      ...(indexedEntry === undefined ? {} : { indexedSha256: indexedEntry.sha256 }),
      stale,
      ...(extracted.page === undefined ? {} : { page: extracted.page }),
      ...(extracted.ocr === true ? { ocr: true } : {}),
      ...(extracted.sheet === undefined ? {} : { sheet: extracted.sheet }),
      ...(extracted.startLine === undefined ? {} : { startLine: extracted.startLine }),
      ...(extracted.endLine === undefined ? {} : { endLine: extracted.endLine }),
      content: extracted.content,
    }
  }

  /**
   * Extract a bounded structural outline for a workspace file after enforcing workspace path and symlink boundaries.
   * @param candidatePath - Workspace-relative file path supplied to `avenlo_kb_outline`.
   * @param _options - Reserved optional selector for compatibility with multi-library backends.
   * @param signal - Optional cancellation signal.
   * @returns Bounded outline entries with page, line-range, or worksheet coordinates.
   */
  async outline(
    candidatePath: string,
    _options?: { readonly libraryId?: string },
    signal?: AbortSignal,
  ): Promise<KnowledgeOutlineResult> {
    signal?.throwIfAborted()
    const confined = resolveInsideWorkspace(this.workspaceRoot, candidatePath)
    if (confined.relativePath.length === 0) {
      throw new Error('knowledge: avenlo_kb_outline 需要指定具体文档路径，不能读取工作区根目录。')
    }
    await assertRealpathInsideWorkspace(this.workspaceRoot, confined.absolutePath)

    let info: Stats
    try {
      info = await stat(confined.absolutePath)
    } catch (error: unknown) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
        throw new Error(`knowledge: 工作区文档不存在：${confined.relativePath}`)
      }
      throw error
    }
    if (!info.isFile()) {
      throw new Error(`knowledge: 目标路径不是普通文件：${confined.relativePath}`)
    }
    if (info.size > this.maxFileBytes) {
      throw new Error(`knowledge: 文档超过大小上限（${this.maxFileBytes} 字节），拒绝读取目录：${confined.relativePath}`)
    }

    const bytes = await readFile(confined.absolutePath)
    signal?.throwIfAborted()
    return extractDocumentOutline(confined.relativePath, bytes, signal)
  }
}

/**
 * Process-level registry mapping canonical workspace hashes to shared {@link WorkspaceKnowledgeStore} instances.
 * Bounded to at most 16 LRU entries, disposing evicted and unregistered workspace workers automatically.
 */
export class WorkspaceKnowledgeManager {
  private readonly stores: BoundedWorkspaceStores<WorkspaceKnowledgeStore>

  /**
   * @param backend - Parser and index selected by the mounting plugin.
   * @param limits - Validated file size, chunk target, and max file count limits applied to managed stores.
   * @param embedding - Optional fixed provider or lookup for the Host's live embedding configuration.
   * @param pdfOcr - Optional static provider or live lookup for PDF pages with no native text.
   * @param isRegistered - Optional predicate pruning workspaces removed from `workspaceRegistry`.
   * @param maxStores - Maximum cached stores before LRU eviction (defaults to 16).
   */
  constructor(
    private readonly backend: WorkspaceKnowledgeBackend,
    private readonly limits: KnowledgeStoreLimits = {},
    private readonly embedding?: WorkspaceEmbeddingSource,
    private readonly pdfOcr?: WorkspacePdfOcrSource,
    private readonly isRegistered?: (workspaceId: string | undefined, workspaceRoot: string) => boolean,
    maxStores = MAX_WORKSPACE_STORES,
  ) {
    this.stores = new BoundedWorkspaceStores(maxStores)
  }

  /** Number of workspace stores currently retained in the bounded LRU cache. */
  get storeCount(): number {
    return this.stores.size
  }

  /**
   * Return the shared {@link WorkspaceKnowledgeStore} for a workspace path after canonicalizing it.
   * @param rawWorkspacePath - Directory path from `workspaceRegistry` or `session.header.cwd`.
   * @returns Shared store instance bound to the canonical directory and its 24-char hash.
   */
  async forWorkspacePath(rawWorkspacePath: string): Promise<WorkspaceKnowledgeStore> {
    const canonical = await canonicalWorkspaceRoot(rawWorkspacePath)
    const hash = computeWorkspaceHash(canonical)
    return this.forCanonicalWorkspace(canonical, hash)
  }

  /**
   * Return the shared {@link WorkspaceKnowledgeStore} for an already canonicalized workspace root and hash.
   * @param workspaceRoot - Canonical workspace root directory.
   * @param workspaceHash - Deterministic 24-hex-char workspace hash.
   * @param workspaceId - Optional registered workspace ID for timely unregister cleanup.
   * @returns Shared store instance for `workspaceHash`.
   */
  forCanonicalWorkspace(workspaceRoot: string, workspaceHash: string, workspaceId?: string): WorkspaceKnowledgeStore {
    if (this.isRegistered !== undefined) {
      this.stores.pruneUnregistered(this.isRegistered)
    }
    return this.stores.getOrCreate(
      workspaceHash,
      { workspaceRoot, ...(workspaceId === undefined ? {} : { workspaceId }) },
      () => new WorkspaceKnowledgeStore(workspaceRoot, workspaceHash, this.backend, this.limits, this.embedding, this.pdfOcr),
    )
  }

  /**
   * Evict and close a specific workspace store by registered workspace ID or hash.
   * @param workspaceIdOrHash - Registered workspace ID or 24-hex-char workspace hash.
   */
  evictWorkspace(workspaceIdOrHash: string): void {
    this.stores.evict(workspaceIdOrHash)
  }

  /** Prune stores belonging to workspaces no longer registered in the Host. */
  pruneUnregistered(): void {
    if (this.isRegistered !== undefined) {
      this.stores.pruneUnregistered(this.isRegistered)
    }
  }

  /**
   * Drain all in-flight sync queues across every workspace store opened in this Host fiber.
   * @returns Resolution once all workspace stores are idle.
   */
  async idle(): Promise<void> {
    await Promise.all(this.stores.values().map(store => store.idle()))
  }

  /**
   * Drain in-flight work and close all retained workspace stores and resident workers.
   */
  async close(): Promise<void> {
    await this.idle()
    await this.stores.closeAll()
  }
}
