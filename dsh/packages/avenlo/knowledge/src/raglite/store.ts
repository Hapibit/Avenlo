import { lstat, mkdir, readFile, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { z } from 'zod'
import {
  DEFAULT_MAX_FILE_BYTES, type KnowledgeSearchOptions, type KnowledgeSyncOptions, type WorkspaceKnowledgeAccess,
} from '../access.ts'
import { reportKnowledgeUnexpectedFallback } from '../events.ts'
import {
  detectKnowledgeFormat, type DocumentSliceRequest, extractDocumentOutline,
  parseDocumentBytes, type ParsedDocumentResult, readDocumentSlice,
} from '../parsers.ts'
import { ByteBudgetSemaphore, mapWithByteBudget, trySliceVerifiedPlainText } from '../parsers-streaming.ts'
import { pickDefined } from '../shared/utils.ts'
import type {
  KnowledgeFileFormat, KnowledgeFilePage, KnowledgeOutlineResult, KnowledgePdfOcr, KnowledgeReadResult,
  KnowledgeSearchHit, KnowledgeSearchResponse, KnowledgeStatus, KnowledgeSyncSummary, KnowledgeUploadReceipt,
} from '../types.ts'
import { KnowledgeUploadError, type WorkspaceKnowledgeUpload } from '../upload.ts'
import { resolveInsideWorkspace } from '../workspace.ts'
import {
  createNodeRagliteEngine,
  type RagliteEngine,
  type RagliteEngineSearchOutcome,
  ragliteReadBatchScope,
  type RagliteReadBatchScope,
  ragliteSearchBatchScope,
  type RagliteSearchBatchScope,
} from './engine.ts'
import {
  assertPrivateDirectory,
  checkStoredOriginal,
  discardOriginal,
  isMissing,
  logicalLibraryOriginalPath,
  logicalOriginalPath,
  openVerifiedOriginalHandle,
  originalRevisionId,
  readStoredOriginal,
  resolveUploadLogicalPath,
  stageOriginal,
  type StoredOriginal,
  UnavailableOriginalError,
} from './originals.ts'
import {
  type BatchRollbackRevision,
  CLEANUP_FAILURE,
  deepFreeze,
  fileDetail,
  filePageRangeSchema,
  formatListSchema,
  INDEX_FAILURE,
  isCurrent,
  type Manifest,
  type ManifestCacheEntry,
  manifestSchema,
  normalizeCrossWorkspacePrefix,
  OCR_INCOMPLETE,
  rollbackBatchUploads,
  sha256Schema,
  type Source,
  topKSchema,
  validOcrKey,
  VECTORS_UNAVAILABLE,
  versionConflict,
} from './store-manifest.ts'

export { createNodeRagliteEngine, ragliteReadBatchScope, ragliteSearchBatchScope }
export type { RagliteEngine, RagliteEngineSearchOutcome, RagliteReadBatchScope, RagliteSearchBatchScope }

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
  private readonly syncBudget = new ByteBudgetSemaphore()
  private manifestCache: ManifestCacheEntry | undefined
  private closed = false

  private assertOpen(): void {
    if (this.closed) throw new Error('knowledge: 工作区资料存储已关闭。')
  }

  private trackRead<T>(operation: () => Promise<T>): Promise<T> {
    this.assertOpen()
    const run = operation()
    const settled = run.then(() => undefined, () => undefined)
    this.activeReads.add(settled)
    void settled.finally(() => { this.activeReads.delete(settled) })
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
    if (!options.allowCrossWorkspace || workspaceRoot !== '') assertPrivateDirectory(workspaceRoot, this.directory)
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
    if (!this.options.allowCrossWorkspace || this.workspaceRoot !== '') assertPrivateDirectory(this.workspaceRoot, directory)
    if (!(await lstat(this.directory)).isDirectory()) throw new Error('knowledge: 资料存储目录已变化。')
  }

  private async load(mutable = false): Promise<Manifest> {
    try {
      await this.verifyPrivateDirectory()
      const stat = await lstat(this.manifestPath, { bigint: true })
      if (!stat.isFile()) throw new Error('knowledge: 资料修订记录不可用。')
      const cached = this.manifestCache
      if (cached !== undefined && cached.dev === stat.dev && cached.ino === stat.ino
        && cached.size === stat.size && cached.mtimeNs === stat.mtimeNs && cached.ctimeNs === stat.ctimeNs) {
        return mutable ? structuredClone(cached.manifest) : cached.manifest
      }
      const manifest = manifestSchema.parse(JSON.parse(await readFile(this.manifestPath, 'utf8')))
      if (this.options.allowCrossWorkspace !== true
        && (manifest.workspaceRoot !== this.workspaceRoot || manifest.workspaceId !== this.options.workspaceId)) {
        throw new Error('knowledge: 资料存储不属于当前登记工作区。')
      }
      for (const { path } of [...manifest.files, ...manifest.revocations]) {
        if (this.normalizeLogicalPath(path) !== path) throw new UnavailableOriginalError()
      }
      const frozen = deepFreeze(manifest)
      this.manifestCache = {
        dev: stat.dev,
        ino: stat.ino,
        size: stat.size,
        mtimeNs: stat.mtimeNs,
        ctimeNs: stat.ctimeNs,
        manifest: frozen,
      }
      return mutable ? structuredClone(frozen) : frozen
    } catch (error) {
      if (!isMissing(error)) throw error
      this.manifestCache = undefined
      return {
        version: 1, workspaceId: this.options.workspaceId, workspaceRoot: this.workspaceRoot,
        lastSyncedAt: null, files: [], revocations: [],
      }
    }
  }

  private async save(manifest: Manifest): Promise<void> {
    await this.verifyPrivateDirectory()
    await writeFileAtomic(this.manifestPath, JSON.stringify(manifest), { mode: 0o600, dirMode: 0o700 })
    try {
      const stat = await lstat(this.manifestPath, { bigint: true })
      this.manifestCache = stat.isFile()
        ? {
          dev: stat.dev,
          ino: stat.ino,
          size: stat.size,
          mtimeNs: stat.mtimeNs,
          ctimeNs: stat.ctimeNs,
          manifest: deepFreeze(structuredClone(manifest)),
        }
        : undefined
    } catch {
      this.manifestCache = undefined
    }
    for (const notify of this.statusListeners) notify()
  }

  private async loadSource(
    candidate: string,
    signal?: AbortSignal,
  ): Promise<{ readonly path: string; readonly source: Source | undefined }> {
    const path = this.normalizeLogicalPath(candidate)
    signal?.throwIfAborted()
    return { path, source: (await this.load()).files.find(file => file.path === path) }
  }

  private async mutate<T>(signal: AbortSignal | undefined, operation: (manifest: Manifest) => Promise<T>): Promise<T> {
    signal?.throwIfAborted()
    this.assertOpen()
    const run = (async () => {
      await mkdir(this.directory, { recursive: true, mode: 0o700 })
      await this.verifyPrivateDirectory()
      return withFileLock(this.manifestPath, async () => operation(await this.load(true)), { waitMs: 30_000, ...pickDefined({ signal }) })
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
    const indexed = manifest.files.filter(({ status }) => status === 'indexed')
    return {
      raglite: true,
      workspaceRoot: this.workspaceRoot,
      workspaceHash: this.workspaceHash,
      indexedFileCount: indexed.length,
      indexedFiles: indexed.slice(0, 12).map(({ path, format, chunkCount }) => ({ ...(this.libraryMeta ?? {}), path, format, chunkCount })),
      ocrRequiredFiles: manifest.files.filter(({ status }) => status === 'ocr_required')
        .map(({ path, diagnostic }) => ({ path, diagnostic: diagnostic ?? 'PDF 需要 OCR。' })),
      errorFiles: manifest.files.filter(f => f.status === 'error' || f.status === 'unsupported' || (f.status === 'indexed' && f.pendingIndex))
        .map(({ path, diagnostic }) => ({ path, diagnostic: diagnostic ?? INDEX_FAILURE })),
      skippedLargeFiles: 0,
      totalChunks: indexed.reduce((total, file) => total + file.chunkCount, 0),
      lastSyncedAt: manifest.lastSyncedAt,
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
            await new Promise<void>((resolveWait) => {
              wake = resolveWait
              timer = setTimeout(resolveWait, 5_000)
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
    if (!filePageRangeSchema.safeParse({ offset, limit }).success) {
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
      return new Set(files.filter(f => f.status === 'indexed' && f.current.size <= this.maxFileBytes).map(f => originalRevisionId(f.current)))
    })
  }

  /** @returns Lightweight map of logical paths to current SHA-256 and revision IDs across all managed entries. */
  async indexedFileRefs(
    signal?: AbortSignal,
  ): Promise<ReadonlyMap<string, { readonly sha256: string; readonly revisionId: string }>> {
    this.assertOpen()
    return this.trackRead(async () => {
      signal?.throwIfAborted()
      const { files } = await this.load()
      signal?.throwIfAborted()
      return new Map(
        files.map(file => [file.path, { sha256: file.current.sha256, revisionId: originalRevisionId(file.current) }]),
      )
    })
  }

  private resolveValidatedUpload(upload: WorkspaceKnowledgeUpload): { readonly path: string; readonly format: KnowledgeFileFormat } {
    const path = resolveUploadLogicalPath(this.options.allowCrossWorkspace === true, upload)
    const format = detectKnowledgeFormat(path)
    if (format === undefined) throw new KnowledgeUploadError('knowledge/unsupported-format', '此文件格式暂不支持。')
    if (upload.expectedSha256 !== undefined && !sha256Schema.safeParse(upload.expectedSha256).success) throw versionConflict()
    if (upload.expectedRevisionId !== undefined
      && (upload.expectedSha256 === undefined || !z.uuidv4().safeParse(upload.expectedRevisionId).success)) {
      throw versionConflict()
    }
    return { path, format }
  }

  private async stageAndIndexUpload(
    manifest: Manifest,
    upload: WorkspaceKnowledgeUpload,
    path: string,
    format: KnowledgeFileFormat,
    current: Source | undefined,
    replaceInManifest: (source: Source) => void,
    savePerStep: boolean,
    batchHooks?: {
      readonly onStagedSlot: (slot: string) => void
      readonly onBeforeIndex: (source: Source) => void
    },
  ): Promise<{ readonly receipt: KnowledgeUploadReceipt; readonly stagedSlot?: string; readonly reindexed: boolean }> {
    const { signal, expectedSha256, expectedRevisionId, validateWorkspace, reportIncomplete } = upload
    const original = await stageOriginal(this.directory, this.maxFileBytes, upload)
    let retained = false
    let stagedSlot: string | undefined
    let reindexed = false
    try {
      const repeated = current !== undefined && current.path === path && current.current.sha256 === original.sha256
      const matchesRev = (sha256: string, revisionId?: string) =>
        sha256 === expectedSha256 && (expectedRevisionId === undefined || revisionId === expectedRevisionId)
      const matchesExpected = expectedSha256 === undefined ? current === undefined || repeated
        : current !== undefined && current.path === path
          && (matchesRev(current.current.sha256, originalRevisionId(current.current))
            || (repeated && current.previousSha256 !== undefined && matchesRev(current.previousSha256, current.previousRevisionId)))
      if (!matchesExpected) {
        if (expectedSha256 !== undefined) throw versionConflict()
        throw new KnowledgeUploadError('knowledge/name-conflict', '资料已存在，请选择更新版本。')
      }
      let source: Source
      if (repeated) {
        source = current
      } else {
        source = {
          path,
          format,
          current: original,
          history: [...(current?.history ?? []), ...(current === undefined ? [] : [current.current])],
          previousSha256: current?.current.sha256,
          previousRevisionId: current === undefined ? undefined : originalRevisionId(current.current),
          status: 'processing',
          pendingIndex: true,
          chunkCount: 0,
        }
        await validateWorkspace()
        signal.throwIfAborted()
        batchHooks?.onStagedSlot(original.slot)
        replaceInManifest(source)
        if (savePerStep) await this.save(manifest)
        retained = true
        stagedSlot = original.slot
      }
      if (source.pendingIndex) {
        batchHooks?.onBeforeIndex(source)
        source = await this.indexSource(source, signal, validateWorkspace, reportIncomplete, manifest.files, false)
        await validateWorkspace()
        signal.throwIfAborted()
        replaceInManifest(source)
        reindexed = true
        if (savePerStep) {
          manifest.lastSyncedAt = new Date().toISOString()
          await this.save(manifest)
        }
      }
      const receipt: KnowledgeUploadReceipt = {
        path,
        size: original.size,
        file: fileDetail(source, this.libraryMeta),
        ...pickDefined({ bailianEmbeddingFailed: this.bailianVectorsAreMissing(source) ? (true as const) : undefined }),
      }
      return { receipt, ...pickDefined({ stagedSlot }), reindexed }
    } finally {
      if (!retained) await discardOriginal(this.directory, original.slot).catch(reportIncomplete)
    }
  }

  /** @returns The accepted revision and its current parse/index outcome. */
  async importOriginal(upload: WorkspaceKnowledgeUpload): Promise<KnowledgeUploadReceipt> {
    this.assertOpen()
    const { path, format } = this.resolveValidatedUpload(upload)
    await upload.validateWorkspace()
    return this.mutate(upload.signal, async (manifest) => {
      const current = manifest.files.find(file => file.path.toLowerCase() === path.toLowerCase())
      if (current === undefined) {
        if (upload.expectedSha256 !== undefined) throw versionConflict()
        if (manifest.files.length >= this.maxIndexedFiles) {
          throw new KnowledgeUploadError('knowledge/upload-failed', '已达到当前知识库的资料数量上限。')
        }
      }
      const staged = await this.stageAndIndexUpload(
        manifest,
        upload,
        path,
        format,
        current,
        (source) => { this.replaceSource(manifest, source) },
        true,
      )
      return staged.receipt
    })
  }

  /** Batch-import multiple uploads atomically with a single manifest sort, atomic write, and status notification. */
  async importOriginalsBatch(
    uploads: readonly (WorkspaceKnowledgeUpload | (() => WorkspaceKnowledgeUpload | Promise<WorkspaceKnowledgeUpload>))[],
    signal?: AbortSignal,
  ): Promise<readonly KnowledgeUploadReceipt[]> {
    this.assertOpen()
    signal?.throwIfAborted()
    if (uploads.length === 0) return []
    return this.mutate(signal, async (manifest) => {
      const existingByLower = new Map<string, Source>()
      const indexByPath = new Map<string, number>()
      for (const [idx, file] of manifest.files.entries()) {
        existingByLower.set(file.path.toLowerCase(), file)
        indexByPath.set(file.path, idx)
      }
      const preBatchIndexedKeys = new Set(
        manifest.files
          .filter(file => file.status === 'indexed')
          .map(file => `${file.path}\0${file.current.sha256}`),
      )
      const stagedSlots = new Set<string>()
      const indexedRevisions = new Map<string, BatchRollbackRevision>()
      const receipts: KnowledgeUploadReceipt[] = []
      let committed = false
      const batchState = { mutated: false, addedNew: false }
      let reportIncompleteFallback: ((error: unknown) => void) | undefined
      const replaceInBatch = (source: Source): void => {
        const existingIdx = indexByPath.get(source.path)
        if (existingIdx === undefined) {
          indexByPath.set(source.path, manifest.files.length)
          manifest.files.push(source)
          batchState.addedNew = true
        } else {
          manifest.files[existingIdx] = source
        }
        existingByLower.set(source.path.toLowerCase(), source)
      }
      const batchHooks = {
        onStagedSlot: (slot: string): void => {
          stagedSlots.add(slot)
          batchState.mutated = true
        },
        onBeforeIndex: (source: Source): void => {
          const revKey = `${source.path}\0${source.current.sha256}`
          if (!preBatchIndexedKeys.has(revKey)) {
            indexedRevisions.set(revKey, { path: source.path, sha256: source.current.sha256 })
          }
        },
      }
      try {
        for (const item of uploads) {
          signal?.throwIfAborted()
          const upload = typeof item === 'function' ? await item() : item
          reportIncompleteFallback ??= upload.reportIncomplete
          const effectiveSignal = signal === undefined || signal === upload.signal
            ? upload.signal
            : AbortSignal.any([signal, upload.signal])
          const { path, format } = this.resolveValidatedUpload(upload)
          await upload.validateWorkspace()
          const current = existingByLower.get(path.toLowerCase())
          if (current === undefined) {
            if (upload.expectedSha256 !== undefined) throw versionConflict()
            if (manifest.files.length >= this.maxIndexedFiles) {
              throw new KnowledgeUploadError('knowledge/upload-failed', '已达到当前知识库的资料数量上限。')
            }
          }
          const staged = await this.stageAndIndexUpload(
            manifest,
            { ...upload, signal: effectiveSignal },
            path,
            format,
            current,
            replaceInBatch,
            false,
            batchHooks,
          )
          if (staged.stagedSlot !== undefined) {
            stagedSlots.add(staged.stagedSlot)
            batchState.mutated = true
          }
          if (staged.reindexed) batchState.mutated = true
          receipts.push(staged.receipt)
        }
        if (batchState.mutated) {
          if (batchState.addedNew) manifest.files.sort((first, second) => first.path.localeCompare(second.path))
          manifest.lastSyncedAt = new Date().toISOString()
          await this.save(manifest)
        }
        committed = true
        return receipts
      } finally {
        if (!committed && (stagedSlots.size > 0 || indexedRevisions.size > 0)) {
          const removeIndexed = this.engine.remove === undefined
            ? undefined
            : (path: string, sha256: string) => this.engine.remove?.(path, sha256) ?? Promise.resolve()
          await rollbackBatchUploads(
            this.directory,
            stagedSlots,
            indexedRevisions.values(),
            removeIndexed,
            reportIncompleteFallback,
          )
        }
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

  private async tryReuseDonorChunks(
    source: Source,
    ocr: KnowledgePdfOcr | undefined,
    existingFiles: readonly Source[] | undefined,
    retryOcr: boolean,
    signal?: AbortSignal,
  ): Promise<ParsedDocumentResult | undefined> {
    if (this.engine.readChunks === undefined) return undefined
    const { path, current, format } = source
    const isMarkdown = /\.(?:md|markdown|mdx)$/iu.test(path)
    const canReusePdf = (candidate: Source): boolean => {
      if (candidate.format !== 'pdf') return true
      const hasBlank = candidate.status === 'ocr_required'
        || (candidate.blankPages !== undefined && candidate.blankPages.length > 0)
        || candidate.diagnostic === OCR_INCOMPLETE
      return !hasBlank || ocr === undefined ? true : (candidate.ocrKey === ocr.key && !retryOcr)
    }
    const selfReusable = source.status === 'indexed' && !source.pendingIndex && source.chunkCount > 0 && !retryOcr
    const donor = selfReusable ? source : existingFiles?.find(c =>
      c !== source && c.status === 'indexed' && c.chunkCount > 0 && c.format === format && c.current.sha256 === current.sha256
      && (format !== 'text' || /\.(?:md|markdown|mdx)$/iu.test(c.path) === isMarkdown) && canReusePdf(c),
    )
    if (donor === undefined) return undefined
    await checkStoredOriginal(this.directory, path, current, signal)
    const chunks = await this.engine.readChunks(donor.path, donor.current.sha256, format, isMarkdown, signal)
    if (chunks === null || chunks.length === 0) return undefined
    return {
      format,
      status: 'indexed',
      ...pickDefined({
        diagnostic: donor.diagnostic,
        blankPages: donor.blankPages,
        ocrKey: donor.ocrKey,
        ocrPages: donor.ocrPages,
      }),
      chunks,
    }
  }

  private async indexSource(
    source: Source,
    signal?: AbortSignal,
    validate?: () => Promise<void>,
    reportIncomplete?: (error: unknown) => void,
    existingFiles?: readonly Source[],
    retryOcr = true,
  ): Promise<Source> {
    const { path, current } = source
    signal?.throwIfAborted()
    await validate?.()
    const ocr = this.currentPdfOcr()
    let parsed: ParsedDocumentResult | undefined
    try {
      parsed = await this.tryReuseDonorChunks(source, ocr, existingFiles, retryOcr, signal)
      if (parsed === undefined) {
        const bytes = await readStoredOriginal(this.directory, path, current, this.maxFileBytes, signal)
        parsed = await parseDocumentBytes(path, bytes, {
          ...pickDefined({ signal, chunkTargetChars: this.options.chunkTargetChars, pdfOcr: ocr }),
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
        const revision = { path, format: source.format, sha256: current.sha256, chunks: parsed.chunks }
        if (this.engine.replaceWithMode === undefined) {
          await this.engine.replace(revision, signal)
          embeddingModelKey = requestedModelKey
        } else {
          embeddingModelKey = await this.engine.replaceWithMode(revision, signal)
        }
      } catch (error) {
        signal?.throwIfAborted()
        reportIncomplete?.(error)
        return source.status === 'indexed'
          ? { ...source, diagnostic: INDEX_FAILURE, pendingIndex: true }
          : { ...source, status: 'error', diagnostic: INDEX_FAILURE, pendingIndex: true, chunkCount: 0 }
      }
    }
    const diagnostic = indexed && requestedModelKey !== undefined && embeddingModelKey === undefined
      ? VECTORS_UNAVAILABLE
      : status === 'error'
        ? '资料中没有可检索正文。'
        : undefined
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
    const paths = options.paths === undefined ? undefined : new Set(options.paths.map(path => this.normalizeLogicalPath(path)))
    return this.mutate(signal, async (manifest) => {
      await validateWorkspace?.()
      const added: string[] = []
      const updated: string[] = []
      const removed: string[] = []
      let unchangedCount = 0
      const snapshotFiles = [...manifest.files]
      const targets = snapshotFiles.filter(source => paths === undefined || paths.has(source.path))
      type SyncFileOutcome =
        | { readonly kind: 'revoked'; readonly source: Source }
        | { readonly kind: 'reindexed'; readonly previous: Source; readonly next: Source }
        | { readonly kind: 'unchanged' }
      const outcomes = await mapWithByteBudget(
        targets, this.syncBudget, source => source.current.size, signal,
        async (source): Promise<SyncFileOutcome> => {
          try {
            await checkStoredOriginal(this.directory, source.path, source.current, signal)
          } catch (error) {
            if (!(error instanceof UnavailableOriginalError)) throw error
            return { kind: 'revoked', source }
          }
          const ocr = this.currentPdfOcr()
          const retryOcr = ocr !== undefined && (source.ocrKey !== ocr.key || options.retryFailedOcr !== false)
            && (source.status === 'ocr_required' || !!source.blankPages?.length || source.diagnostic === OCR_INCOMPLETE)
          if (source.pendingIndex || source.status === 'error' || retryOcr || this.needsVectors(source)) {
            const next = await this.indexSource(source, signal, validateWorkspace, undefined, snapshotFiles, retryOcr)
            return { kind: 'reindexed', previous: source, next }
          }
          return { kind: 'unchanged' }
        },
      )
      for (const outcome of outcomes) {
        if (outcome.kind === 'revoked') {
          this.revoke(manifest, outcome.source)
          removed.push(outcome.source.path)
        } else if (outcome.kind === 'reindexed') {
          this.replaceSource(manifest, outcome.next)
          const targetList = outcome.previous.previousSha256 === undefined && outcome.previous.pendingIndex && outcome.previous.status !== 'indexed' ? added : updated
          targetList.push(outcome.previous.path)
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
        workspaceRoot: this.workspaceRoot,
        workspaceHash: this.workspaceHash,
        syncedAt,
        added,
        updated,
        removed,
        unchangedCount,
        ocrRequired: status.ocrRequiredFiles,
        errors: [...status.errorFiles, ...cleanupErrors],
        skippedLargeFiles: 0,
        indexedFileCount: status.indexedFileCount,
        totalChunks: status.totalChunks,
        ...pickDefined({
          indexedFiles: status.indexedFiles,
          bailianEmbeddingFailed: manifest.files.some(file => this.bailianVectorsAreMissing(file)) ? (true as const) : undefined,
        }),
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
    if (!topKSchema.safeParse(topK).success) throw new Error('knowledge: top_k 必须是 1–20 之间的整数。')
    if (options.formats !== undefined && !formatListSchema.safeParse(options.formats).success) {
      throw new Error('knowledge: 文档格式过滤包含不支持的类型。')
    }
    const formatSet = options.formats === undefined ? undefined : new Set(options.formats)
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
        .slice(0, 12)
        .map(file => ({
          path: file.path,
          diagnostic: file.status === 'processing' ? '资料更新处理中，请稍后重试。' : INDEX_FAILURE,
        }))
      if (active.size === 0 && unavailableUpdates[0] !== undefined) throw new Error(`knowledge: ${unavailableUpdates[0].diagnostic}`)
      return { active, unavailableUpdates }
    }
    signal?.throwIfAborted()
    await validateWorkspace?.()
    const { active, unavailableUpdates } = select(await this.load())
    const emptyBase: KnowledgeSearchResponse = { workspaceRoot: this.workspaceRoot, autoSynced: false, hits: [], totalHits: 0 }
    if (active.size === 0 || query.trim().length === 0) {
      return { ...emptyBase, ...pickDefined({ unavailableUpdates: unavailableUpdates.length > 0 ? unavailableUpdates : undefined }) }
    }

    const allowed = [...active.values()].map(({ path, current }) => ({ path, sha256: current.sha256 }))
    type RankedOutcome = Omit<RagliteEngineSearchOutcome, 'retrievalMode'> & {
      readonly retrievalMode?: KnowledgeSearchResponse['retrievalMode']
    }
    const rank = async (): Promise<RankedOutcome> => (
      this.engine.searchWithMode !== undefined
        ? this.engine.searchWithMode(query, allowed, topK, signal)
        : {
          hits: await this.engine.search(query, allowed, topK, signal),
          ...pickDefined({ retrievalMode: this.options.retrievalMode }),
        }
    )
    let modelKey = this.engine.embeddingModelKey
    let ranked = await rank()
    if (modelKey !== this.engine.embeddingModelKey) {
      await validateWorkspace?.()
      modelKey = this.engine.embeddingModelKey
      ranked = await rank()
    }
    const verified = new Map<string, boolean>()
    const verifyHits = async (items: readonly KnowledgeSearchHit[]): Promise<KnowledgeSearchHit[]> => {
      const out: KnowledgeSearchHit[] = []
      for (const hit of items) {
        const source = active.get(hit.path)
        if (source === undefined || hit.sha256 !== source.current.sha256 || hit.format !== source.format) continue
        if (!verified.has(source.path)) {
          try {
            if (source.current.size > this.maxFileBytes) throw new UnavailableOriginalError()
            await checkStoredOriginal(this.directory, source.path, source.current, signal)
            verified.set(source.path, true)
          } catch (error) {
            if (!(error instanceof UnavailableOriginalError)) throw error
            verified.set(source.path, false)
          }
        }
        if (verified.get(source.path)) {
          const ocr = source.ocrPages?.some(page => page.page === hit.page) === true
          out.push({
            ...(this.libraryMeta ?? {}),
            ...hit,
            revisionId: originalRevisionId(source.current),
            ...pickDefined({ ocr: ocr ? (true as const) : undefined }),
          })
        }
      }
      return out
    }
    const validHits = await verifyHits(ranked.hits)
    const validSupport = ranked.supportingHits === undefined ? [] : await verifyHits(ranked.supportingHits)
    await validateWorkspace?.()
    const latest = select(await this.load())
    signal?.throwIfAborted()
    if (modelKey !== this.engine.embeddingModelKey) throw new Error('knowledge: 检索期间向量模型设置已变化，请重试。')
    const hits = validHits.filter((hit) => {
      const source = latest.active.get(hit.path)
      return source !== undefined && originalRevisionId(source.current) === hit.revisionId
    }).slice(0, topK)
    const supportingHits = validSupport
      .filter(hit => hits.some(anchor => anchor.path === hit.path && anchor.revisionId === hit.revisionId))
      .slice(0, 2)
    return {
      ...emptyBase,
      hits,
      totalHits: hits.length,
      ...pickDefined({
        supportingHits: supportingHits.length > 0 ? supportingHits : undefined,
        retrievalMode: ranked.retrievalMode,
        reranked: ranked.reranked,
        rerankDegraded: ranked.rerankDegraded,
        bailianEmbeddingFailed: ranked.bailianEmbeddingFailed,
        unavailableUpdates: latest.unavailableUpdates.length > 0 ? latest.unavailableUpdates : undefined,
      }),
    }
  }

  private buildStaleRead(path: string, file: Source): KnowledgeReadResult {
    return {
      ...(this.libraryMeta ?? {}),
      path,
      format: file.format,
      currentSha256: file.current.sha256,
      revisionId: originalRevisionId(file.current),
      stale: true,
      content: '',
      ...pickDefined({ indexedSha256: file.status === 'indexed' ? file.current.sha256 : undefined }),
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
    const { path, source } = await this.loadSource(candidate, signal)
    if (source === undefined) throw new UnavailableOriginalError()
    if (source.status !== 'indexed' || (slice.expectedSha256 !== undefined && slice.expectedSha256 !== source.current.sha256)
      || (slice.expectedRevisionId !== undefined && slice.expectedRevisionId !== originalRevisionId(source.current))) {
      signal?.throwIfAborted()
      return this.buildStaleRead(path, source)
    }
    const readBatch = ragliteReadBatchScope.getStore()
    const batchKey = readBatch === undefined ? undefined : `${this.directory}\0${path}\0${source.current.slot}\0${source.current.sha256}`
    let parsed: Awaited<ReturnType<typeof readDocumentSlice>> | undefined
    if (this.engine.readSlice !== undefined && source.format !== 'text'
      && (slice.page !== undefined || (slice.startLine !== undefined && slice.endLine !== undefined))) {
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
          content: cached.content,
          ...pickDefined({
            page: cached.page,
            ocr: isOcr ? (true as const) : undefined,
            sheet: cached.sheet,
            startLine: cached.startLine,
            endLine: cached.endLine,
          }),
        }
      }
    }
    if (parsed === undefined && source.format === 'text' && slice.sheet === undefined
      && (batchKey === undefined || !readBatch?.originals.has(batchKey))) {
      const streamed = await trySliceVerifiedPlainText(
        () => openVerifiedOriginalHandle(this.directory, path, source.current, this.maxFileBytes, signal),
        source.current.size, slice.startLine, slice.endLine, signal,
      )
      if (streamed !== null) parsed = { format: 'text', ...streamed }
    }
    if (parsed === undefined) {
      let bytes = batchKey === undefined ? undefined : readBatch?.originals.get(batchKey)
      if (bytes === undefined) {
        bytes = await readStoredOriginal(this.directory, path, source.current, this.maxFileBytes, signal)
        if (batchKey !== undefined) readBatch?.originals.set(batchKey, bytes)
      }
      parsed = await readDocumentSlice(path, bytes, slice, signal, source.ocrPages, source.blankPages)
    }
    const latest = (await this.loadSource(candidate, signal)).source
    if (latest === undefined) throw new UnavailableOriginalError()
    if (!isCurrent(latest, source) || latest.status !== 'indexed') return this.buildStaleRead(path, latest)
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
  async outline(candidate: string, _options?: { readonly libraryId?: string }, signal?: AbortSignal): Promise<KnowledgeOutlineResult> {
    this.assertOpen()
    return this.trackRead(() => this.runOutline(candidate, signal))
  }

  private async runOutline(candidate: string, signal?: AbortSignal): Promise<KnowledgeOutlineResult> {
    const { path, source } = await this.loadSource(candidate, signal)
    if (source === undefined || (source.status !== 'indexed' && source.status !== 'ocr_required')) {
      throw new UnavailableOriginalError()
    }
    const bytes = await readStoredOriginal(this.directory, path, source.current, this.maxFileBytes, signal)
    const extracted = await extractDocumentOutline(path, bytes, signal)
    const latest = (await this.loadSource(candidate, signal)).source
    if (latest === undefined || !isCurrent(latest, source)) throw new UnavailableOriginalError()
    return { ...(this.libraryMeta ?? {}), ...extracted }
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
    candidate: string,
    sha256: string,
    signal?: AbortSignal,
    revisionId?: string,
  ): Promise<{ bytes: Uint8Array; format: KnowledgeFileFormat }> {
    this.assertOpen()
    return this.trackRead(() => this.runOriginal(candidate, sha256, signal, revisionId))
  }

  private async runOriginal(
    candidate: string,
    sha256: string,
    signal?: AbortSignal,
    revisionId?: string,
  ): Promise<{ bytes: Uint8Array; format: KnowledgeFileFormat }> {
    const { path, source } = await this.loadSource(candidate, signal)
    const authorized = (file: Source | undefined): StoredOriginal | undefined =>
      [file?.current, ...file?.history ?? []].find(original =>
        original !== undefined && original.sha256 === sha256 && (revisionId === undefined || originalRevisionId(original) === revisionId))
    const revision = authorized(source)
    if (source === undefined || revision === undefined) throw new UnavailableOriginalError()
    const bytes = await readStoredOriginal(this.directory, path, revision, this.maxFileBytes, signal)
    const latest = (await this.loadSource(candidate, signal)).source
    if (latest === undefined || authorized(latest)?.slot !== revision.slot) throw new UnavailableOriginalError()
    await checkStoredOriginal(this.directory, path, latest.current, signal)
    if (authorized((await this.loadSource(candidate, signal)).source)?.slot !== revision.slot) throw new UnavailableOriginalError()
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
    candidate: string,
    expectedSha256: string,
    signal?: AbortSignal,
    validateWorkspace?: () => Promise<void>,
    expectedRevisionId?: string,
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

  /** Batch-remove multiple stored revisions atomically with a single manifest write and status broadcast. */
  async removeOriginalsBatch(
    items: readonly { readonly path: string; readonly expectedSha256: string; readonly expectedRevisionId?: string }[],
    signal?: AbortSignal,
    validateWorkspace?: () => Promise<void>,
  ): Promise<void> {
    this.assertOpen()
    signal?.throwIfAborted()
    if (items.length === 0) return
    const normalizedItems = items.map(item => ({ ...item, path: this.normalizeLogicalPath(item.path) }))
    await validateWorkspace?.()
    await this.mutate(signal, async (manifest) => {
      const byPath = new Map(manifest.files.map(file => [file.path, file]))
      const toRemove = new Set<string>()
      for (const item of normalizedItems) {
        const source = byPath.get(item.path)
        if (source === undefined || source.current.sha256 !== item.expectedSha256
          || (item.expectedRevisionId !== undefined && originalRevisionId(source.current) !== item.expectedRevisionId)) {
          throw versionConflict()
        }
        if (toRemove.has(source.path)) continue
        toRemove.add(source.path)
        manifest.revocations.push(...[source.current, ...source.history].map(original => ({ path: source.path, original })))
      }
      await validateWorkspace?.()
      signal?.throwIfAborted()
      manifest.files = manifest.files.filter(file => !toRemove.has(file.path))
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
      } catch (error: unknown) {
        // Ignore status listener failures.
        reportKnowledgeUnexpectedFallback('raglite-status-listener', error)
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
    this.manifestCache = undefined
    for (const notify of this.statusListeners) notify()
    this.statusListeners.clear()
    if (this.activeMutations.size > 0 || this.activeReads.size > 0) {
      await Promise.allSettled([...this.activeMutations, ...this.activeReads])
    }
    await this.engine.close?.()
  }
}
