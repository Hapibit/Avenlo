import { AsyncLocalStorage } from 'node:async_hooks'
import type { Context } from '@deepseek-ai/cordis'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { join } from 'node:path'
import type {
  KnowledgeLibraryAccessManager,
  KnowledgeSearchOptions,
  KnowledgeSyncOptions,
  WorkspaceKnowledgeAccess,
} from '../access.ts'
import { disposeKnowledgeWorker } from '../shared/sqlite-worker.ts'
import {
  debugKnowledgeOptionalError,
  ignoreKnowledgeFallbackError,
  reportKnowledgeUnexpectedFallback,
} from '../events.ts'
import { EMPTY_ISOLATED_KNOWLEDGE_STORE, type SessionMemoryLens } from '../memory-lens.ts'
import type { DocumentSliceRequest } from '../parsers.ts'
import type { BoundedWorkspaceStores } from '../store-lru.ts'
import type {
  KnowledgeFileDetail,
  KnowledgeFileFormat,
  KnowledgeFilePage,
  KnowledgeOutlineResult,
  KnowledgeReadResult,
  KnowledgeSearchResponse,
  KnowledgeStatus,
  KnowledgeSyncSummary,
  KnowledgeUploadReceipt,
} from '../types.ts'
import { KnowledgeUploadError, type WorkspaceKnowledgeUpload } from '../upload.ts'
import {
  createLinkedFolderLibraryHandlers,
  type LinkedFolderStoreTarget,
  type LibraryFolderWatcher,
  reconcileStartupLibraryWatchers,
} from './folder-watcher.ts'
import {
  collectAllFiles,
  compareFiles,
  fuseMultiLibraryHits,
  isFatalMultiLibrarySearchError,
  mergeRetrievalMode,
} from './multi-fusion.ts'
import { UnavailableOriginalError } from './originals.ts'
import { KNOWLEDGE_LIBRARY_ID, RagliteLibraryRegistry, type RagliteLibraryRecord } from './registry.ts'
import {
  ragliteSearchBatchScope,
  type RagliteWorkspaceStore,
} from './store.ts'

export { fuseMultiLibraryHits }

/** Request-scoped workspace identity passed through AsyncLocalStorage to evaluate Bailian consent dynamically. */
export interface RagliteConsentScope {
  readonly root: string
  readonly hash: string
  readonly workspaceId: string
}

const EMPTY_CONSENT_SCOPE: RagliteConsentScope = { root: '', hash: '', workspaceId: '' }

/** Async-scoped consent context read by shared per-library `createNodeRagliteEngine` providers. */
export const ragliteConsentScope = new AsyncLocalStorage<RagliteConsentScope>()



class RagliteWorkspaceCompositeAccess implements WorkspaceKnowledgeAccess {
  constructor(
    private readonly workspaceRoot: string,
    private readonly workspaceHash: string,
    private readonly workspaceId: string | undefined,
    private readonly workspaceTitle: string | undefined,
    private readonly registry: RagliteLibraryRegistry,
    private readonly resolveStore: (record: RagliteLibraryRecord) => RagliteWorkspaceStore,
    private readonly subscribeStoreChanges?: (listener: () => void) => () => void,
    private readonly knownTitles?: () => ReadonlyMap<string, string> | undefined,
    private readonly syncLinkedFolders?: (libraryId: string, signal?: AbortSignal) => Promise<void>,
    private readonly allowGlobalAutoAttach = true,
  ) {}

  private runWithConsent<T>(fn: () => Promise<T>): Promise<T> {
    const scope = this.workspaceId === undefined
      ? EMPTY_CONSENT_SCOPE
      : { root: this.workspaceRoot, hash: this.workspaceHash, workspaceId: this.workspaceId }
    return ragliteConsentScope.run(scope, fn)
  }

  private async resolveAttached(signal?: AbortSignal) {
    const titles = this.knownTitles?.()
    if (this.workspaceId === undefined) {
      if (!this.allowGlobalAutoAttach) {
        return {
          attached: [],
          defaultLibrary: null,
          binding: {
            mode: 'custom' as const,
            attachedLibraryIds: [],
            defaultLibraryId: null,
          },
        }
      }
      const attached = await this.registry.listGlobalRecords(signal, titles)
      return {
        attached,
        defaultLibrary: attached[0] ?? null,
        binding: {
          mode: 'global' as const,
          attachedLibraryIds: attached.map(item => item.id),
          defaultLibraryId: attached[0]?.id ?? null,
        },
      }
    }
    return this.registry.ensureWorkspaceBinding(
      this.workspaceId,
      this.workspaceRoot,
      this.workspaceTitle,
      signal,
      titles,
      { allowGlobalAutoAttach: this.allowGlobalAutoAttach },
    )
  }

  private assertAttached(attached: readonly RagliteLibraryRecord[], libraryId: string): RagliteLibraryRecord {
    const match = attached.find(item => item.id === libraryId)
    if (match === undefined) {
      throw new Error(
        this.workspaceId === undefined
          ? 'knowledge: 所选资料库不存在或不可用。'
          : 'knowledge: 所选资料库未挂载到当前工作区。',
      )
    }
    return match
  }

  async status(signal?: AbortSignal): Promise<KnowledgeStatus> {
    return this.runWithConsent(async () => {
      signal?.throwIfAborted()
      const { attached, defaultLibrary } = await this.resolveAttached(signal)
      const statuses = await Promise.all(attached.map(record => this.resolveStore(record).status(signal)))
      const indexedFiles = statuses
        .flatMap(item => item.indexedFiles ?? [])
        .sort((a, b) => a.path.localeCompare(b.path) || (a.libraryId ?? '').localeCompare(b.libraryId ?? ''))
        .slice(0, 12)
      const ocrRequiredFiles = statuses.flatMap(item => item.ocrRequiredFiles)
      const errorFiles = statuses.flatMap(item => item.errorFiles)
      const syncTimes = statuses
        .map(item => item.lastSyncedAt)
        .filter((value): value is string => value !== null)
        .sort()
      return {
        raglite: true,
        workspaceRoot: this.workspaceRoot,
        workspaceHash: this.workspaceHash,
        attachedLibraryIds: attached.map(item => item.id),
        defaultLibraryId: defaultLibrary?.id ?? null,
        libraries: attached.map((record, index) => ({
          id: record.id,
          name: record.name,
          indexedFileCount: statuses[index]?.indexedFileCount ?? 0,
          totalChunks: statuses[index]?.totalChunks ?? 0,
        })),
        indexedFileCount: statuses.reduce((sum, item) => sum + item.indexedFileCount, 0),
        indexedFiles,
        ocrRequiredFiles,
        errorFiles,
        skippedLargeFiles: 0,
        totalChunks: statuses.reduce((sum, item) => sum + item.totalChunks, 0),
        lastSyncedAt: syncTimes.at(-1) ?? null,
      }
    })
  }

  async * watchStatus(signal: AbortSignal): AsyncIterable<KnowledgeStatus> {
    let previous: string | undefined
    let pending = true
    let wake: (() => void) | undefined
    const trigger = () => {
      pending = true
      wake?.()
    }
    const unbindRegistry = this.registry.subscribeBindings((workspaceIds) => {
      if (workspaceIds === undefined || (this.workspaceId !== undefined && workspaceIds.has(this.workspaceId))) {
        trigger()
      }
    })
    const unbindStoreChanges = this.subscribeStoreChanges?.(trigger)
    signal.addEventListener('abort', trigger, { once: true })

    let childAbort: AbortController | undefined
    let activeSignature = ''
    let watchedStores: readonly RagliteWorkspaceStore[] = []
    const syncChildWatchers = (attached: readonly RagliteLibraryRecord[]) => {
      const signature = attached.map(item => `${item.id}\0${item.name}`).join('\n')
      const resolvedStores = attached.map(record => this.resolveStore(record))
      const storesChanged = resolvedStores.length !== watchedStores.length
        || resolvedStores.some((store, index) => store !== watchedStores[index])
      if (signature === activeSignature && !storesChanged) return
      childAbort?.abort()
      childAbort = new AbortController()
      activeSignature = signature
      watchedStores = resolvedStores
      const combined = AbortSignal.any([signal, childAbort.signal])
      for (const store of resolvedStores) {
        let skippedInitial = false
        void this.runWithConsent(async () => {
          try {
            for await (const _frame of store.watchStatus(combined)) {
              if (combined.aborted) return
              if (!skippedInitial) {
                skippedInitial = true
                continue
              }
              trigger()
            }
          } catch (error: unknown) {
            // Child watcher terminates cleanly on abort or binding change.
            if (!combined.aborted) {
              reportKnowledgeUnexpectedFallback('raglite-child-watch-status', error)
            }
          }
        })
      }
    }

    try {
      while (!signal.aborted) {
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
        pending = false
        signal.throwIfAborted()
        const { attached } = await this.resolveAttached(signal)
        syncChildWatchers(attached)
        const next = await this.status(signal)
        const serialized = JSON.stringify(next)
        if (serialized !== previous) {
          previous = serialized
          yield next
        }
      }
    } catch (error) {
      if (!signal.aborted) throw error
    } finally {
      childAbort?.abort()
      unbindStoreChanges?.()
      unbindRegistry()
      signal.removeEventListener('abort', trigger)
    }
  }

  async sync(options: KnowledgeSyncOptions = {}): Promise<KnowledgeSyncSummary> {
    return this.runWithConsent(async () => {
      const { attached } = await this.resolveAttached(options.signal)
      const targets = options.libraryId !== undefined
        ? [this.assertAttached(attached, options.libraryId)]
        : attached
      const summaries: KnowledgeSyncSummary[] = []
      for (const record of targets) {
        if (options.paths === undefined && (record.linkedFolders?.length ?? 0) > 0) {
          await this.syncLinkedFolders?.(record.id, options.signal)
        }
        summaries.push(await this.resolveStore(record).sync(options))
      }
      if (summaries.length === 0) {
        return {
          workspaceRoot: this.workspaceRoot,
          workspaceHash: this.workspaceHash,
          added: [],
          updated: [],
          removed: [],
          unchangedCount: 0,
          ocrRequired: [],
          errors: [],
          skippedLargeFiles: 0,
          indexedFileCount: 0,
          indexedFiles: [],
          totalChunks: 0,
          syncedAt: new Date().toISOString(),
        }
      }
      const bailianFailed = summaries.some(s => s.bailianEmbeddingFailed === true)
      return {
        workspaceRoot: this.workspaceRoot,
        workspaceHash: this.workspaceHash,
        added: summaries.flatMap(s => s.added),
        updated: summaries.flatMap(s => s.updated),
        removed: summaries.flatMap(s => s.removed),
        unchangedCount: summaries.reduce((sum, s) => sum + s.unchangedCount, 0),
        ocrRequired: summaries.flatMap(s => s.ocrRequired),
        errors: summaries.flatMap(s => s.errors),
        skippedLargeFiles: 0,
        indexedFileCount: summaries.reduce((sum, s) => sum + s.indexedFileCount, 0),
        indexedFiles: summaries
          .flatMap(s => s.indexedFiles ?? [])
          .sort((a, b) => a.path.localeCompare(b.path) || (a.libraryId ?? '').localeCompare(b.libraryId ?? ''))
          .slice(0, 12),
        totalChunks: summaries.reduce((sum, s) => sum + s.totalChunks, 0),
        syncedAt: summaries.map(s => s.syncedAt).sort().at(-1) ?? new Date().toISOString(),
        ...(bailianFailed ? { bailianEmbeddingFailed: true as const } : {}),
      }
    })
  }

  async files(offset: number, limit: number, signal?: AbortSignal): Promise<KnowledgeFilePage> {
    return this.runWithConsent(async () => {
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
        throw new Error('knowledge: 文件明细的偏移无效，或每页数量超出 1–100。')
      }
      signal?.throwIfAborted()
      const { attached } = await this.resolveAttached(signal)
      const all: KnowledgeFileDetail[] = []
      for (const record of attached) {
        all.push(...await collectAllFiles(this.resolveStore(record), signal))
      }
      all.sort(compareFiles)
      return {
        offset,
        total: all.length,
        undocumentedOversizedCount: 0,
        items: all.slice(offset, offset + limit),
      }
    })
  }

  async search(query: string, options: KnowledgeSearchOptions = {}): Promise<KnowledgeSearchResponse> {
    return this.runWithConsent(async () => {
      const topK = options.topK ?? 6
      if (!Number.isInteger(topK) || topK < 1 || topK > 20) {
        throw new Error('knowledge: top_k 必须是 1–20 之间的整数。')
      }
      options.signal?.throwIfAborted()
      const { attached } = await this.resolveAttached(options.signal)
      const targets = options.libraryId !== undefined
        ? [this.assertAttached(attached, options.libraryId)]
        : attached
      if (targets.length === 0) {
        return { workspaceRoot: this.workspaceRoot, autoSynced: false, hits: [], totalHits: 0 }
      }
      const single = targets[0]
      if (targets.length === 1 && single !== undefined) {
        const response = await this.resolveStore(single).search(query, options)
        return response.workspaceRoot === this.workspaceRoot
          ? response
          : { ...response, workspaceRoot: this.workspaceRoot }
      }
      const settled = await ragliteSearchBatchScope.run({ embedCache: new Map() }, () => Promise.allSettled(
        targets.map(async record => this.resolveStore(record).search(query, { ...options, topK })),
      ))
      options.signal?.throwIfAborted()
      const perStore: KnowledgeSearchResponse[] = []
      const failures: unknown[] = []
      for (const outcome of settled) {
        if (outcome.status === 'fulfilled') perStore.push(outcome.value)
        else failures.push(outcome.reason)
      }
      const fatalFailure = failures.find(isFatalMultiLibrarySearchError)
      if (fatalFailure !== undefined) {
        throw fatalFailure
      }
      if ((perStore.length === 0 || !perStore.some(item => item.hits.length > 0)) && failures.length > 0) {
        const first = failures[0]
        throw first instanceof Error ? first : new Error(String(first))
      }
      const mergedHits = fuseMultiLibraryHits(perStore, topK)
      const mergedSupport = perStore
        .flatMap(item => item.supportingHits ?? [])
        .filter(support => mergedHits.some(anchor =>
          anchor.path === support.path
          && anchor.revisionId === support.revisionId
          && anchor.libraryId === support.libraryId,
        ))
        .slice(0, 2)
      const unavailableUpdates = perStore.flatMap(item => item.unavailableUpdates ?? []).slice(0, 12)
      const bailianFailed = perStore.some(item => item.bailianEmbeddingFailed === true)
      const reranked = perStore.some(item => item.reranked === true)
      const rerankDegraded = perStore.some(item => item.rerankDegraded === true)
      const retrievalMode = mergeRetrievalMode(perStore.map(item => item.retrievalMode))
      return {
        workspaceRoot: this.workspaceRoot,
        autoSynced: false,
        hits: mergedHits,
        totalHits: mergedHits.length,
        ...(mergedSupport.length === 0 ? {} : { supportingHits: mergedSupport }),
        ...(retrievalMode === undefined ? {} : { retrievalMode }),
        ...(reranked ? { reranked: true as const } : {}),
        ...(rerankDegraded ? { rerankDegraded: true as const } : {}),
        ...(bailianFailed ? { bailianEmbeddingFailed: true as const } : {}),
        ...(unavailableUpdates.length === 0 ? {} : { unavailableUpdates }),
      }
    })
  }

  async importOriginal(upload: WorkspaceKnowledgeUpload): Promise<KnowledgeUploadReceipt> {
    return this.runWithConsent(async () => {
      const { attached, defaultLibrary } = await this.resolveAttached(upload.signal)
      let target: RagliteLibraryRecord | undefined
      if (upload.libraryId !== undefined) {
        target = attached.find(item => item.id === upload.libraryId)
        if (target === undefined) {
          throw new KnowledgeUploadError(
            'knowledge/workspace-unavailable',
            this.workspaceId === undefined ? '所选资料库不存在或不可用。' : '所选资料库未挂载到当前工作区。',
          )
        }
      } else {
        target = defaultLibrary ?? attached[0]
        if (target === undefined) {
          const created = await this.registry.createLibrary(this.workspaceTitle || '默认资料库', upload.signal)
          if (this.workspaceId !== undefined) {
            await this.registry.setWorkspaceBinding(
              this.workspaceId, [created.id], created.id, this.workspaceTitle, upload.signal, this.knownTitles?.(),
            )
          }
          target = await this.registry.getLibrary(created.id, upload.signal)
        }
      }
      if (target === undefined) {
        throw new KnowledgeUploadError('knowledge/workspace-unavailable', '无法定位目标资料库。')
      }
      return this.resolveStore(target).importOriginal(upload)
    })
  }

  async original(
    path: string,
    sha256: string,
    signal?: AbortSignal,
    revisionId?: string,
    libraryId?: string,
  ): Promise<{ bytes: Uint8Array; format: KnowledgeFileFormat }> {
    return this.runWithConsent(async () => {
      const { attached } = await this.resolveAttached(signal)
      if (libraryId !== undefined) {
        const target = attached.find(item => item.id === libraryId)
        if (target === undefined) throw new UnavailableOriginalError()
        return this.resolveStore(target).original(path, sha256, signal, revisionId)
      }
      for (const record of attached) {
        try {
          return await this.resolveStore(record).original(path, sha256, signal, revisionId)
        } catch (error) {
          if (!(error instanceof UnavailableOriginalError)) throw error
        }
      }
      throw new UnavailableOriginalError()
    })
  }

  async removeOriginal(
    path: string,
    expectedSha256: string,
    signal?: AbortSignal,
    validateWorkspace?: () => Promise<void>,
    expectedRevisionId?: string,
    libraryId?: string,
  ): Promise<void> {
    return this.runWithConsent(async () => {
      const { attached } = await this.resolveAttached(signal)
      if (libraryId !== undefined) {
        const target = attached.find(item => item.id === libraryId)
        if (target === undefined) {
          throw new KnowledgeUploadError('knowledge/version-conflict', '所选资料库未挂载到当前工作区。')
        }
        await this.resolveStore(target).removeOriginal(path, expectedSha256, signal, validateWorkspace, expectedRevisionId)
        return
      }
      for (const record of attached) {
        const store = this.resolveStore(record)
        const files = await collectAllFiles(store, signal)
        const matched = files.find(file => file.path === path
          && file.sha256 === expectedSha256
          && (expectedRevisionId === undefined || file.revisionId === expectedRevisionId))
        if (matched !== undefined) {
          await store.removeOriginal(path, expectedSha256, signal, validateWorkspace, expectedRevisionId)
          return
        }
      }
      throw new KnowledgeUploadError('knowledge/version-conflict', '资料版本已变化或已移除，请刷新后重试。')
    })
  }

  async currentRevisionIds(signal?: AbortSignal, libraryId?: string): Promise<ReadonlySet<string>> {
    return this.runWithConsent(async () => {
      const { attached } = await this.resolveAttached(signal)
      const targets = libraryId !== undefined
        ? attached.filter(item => item.id === libraryId)
        : attached
      const sets = await Promise.all(targets.map(record => this.resolveStore(record).currentRevisionIds(signal)))
      const combined = new Set<string>()
      for (const set of sets) {
        for (const rev of set) combined.add(rev)
      }
      return combined
    })
  }

  async read(
    path: string,
    slice: DocumentSliceRequest & {
      readonly expectedSha256?: string
      readonly expectedRevisionId?: string
      readonly libraryId?: string
    } = {},
    signal?: AbortSignal,
  ): Promise<KnowledgeReadResult> {
    return this.runWithConsent(async () => {
      const { attached } = await this.resolveAttached(signal)
      if (slice.libraryId !== undefined) {
        const target = attached.find(item => item.id === slice.libraryId)
        if (target === undefined) throw new UnavailableOriginalError()
        return this.resolveStore(target).read(path, slice, signal)
      }
      let staleCandidate: KnowledgeReadResult | undefined
      for (const record of attached) {
        try {
          const outcome = await this.resolveStore(record).read(path, slice, signal)
          if (!outcome.stale) return outcome
          staleCandidate ??= outcome
        } catch (error) {
          if (!(error instanceof UnavailableOriginalError)) throw error
        }
      }
      if (staleCandidate !== undefined) return staleCandidate
      throw new UnavailableOriginalError()
    })
  }

  async outline(
    path: string,
    options?: { readonly libraryId?: string },
    signal?: AbortSignal,
  ): Promise<KnowledgeOutlineResult> {
    return this.runWithConsent(async () => {
      const { attached } = await this.resolveAttached(signal)
      if (options?.libraryId !== undefined) {
        const target = attached.find(item => item.id === options.libraryId)
        if (target === undefined) throw new UnavailableOriginalError()
        return this.resolveStore(target).outline(path, options, signal)
      }
      for (const record of attached) {
        try {
          return await this.resolveStore(record).outline(path, options, signal)
        } catch (error) {
          if (!(error instanceof UnavailableOriginalError)) throw error
        }
      }
      throw new UnavailableOriginalError()
    })
  }
}

class RagliteScopedStoreAdapter implements WorkspaceKnowledgeAccess {
  constructor(
    private readonly store: RagliteWorkspaceStore,
    private readonly scope: RagliteConsentScope,
    private readonly beforeSync?: (signal?: AbortSignal) => Promise<void>,
  ) {}

  private run<T>(fn: () => Promise<T>): Promise<T> {
    return ragliteConsentScope.run(this.scope, fn)
  }

  status(signal?: AbortSignal) { return this.run(() => this.store.status(signal)) }

  async * watchStatus(signal: AbortSignal): AsyncIterable<KnowledgeStatus> {
    for await (const item of ragliteConsentScope.run(this.scope, () => this.store.watchStatus(signal))) {
      yield item
    }
  }

  sync(options?: KnowledgeSyncOptions) {
    return this.run(async () => {
      if (options?.paths === undefined && this.beforeSync !== undefined) await this.beforeSync(options?.signal)
      return this.store.sync(options)
    })
  }
  files(offset: number, limit: number, signal?: AbortSignal) { return this.run(() => this.store.files(offset, limit, signal)) }
  search(query: string, options?: KnowledgeSearchOptions) { return this.run(() => this.store.search(query, options)) }
  importOriginal(upload: WorkspaceKnowledgeUpload) { return this.run(() => this.store.importOriginal(upload)) }
  original(path: string, sha256: string, signal?: AbortSignal, revisionId?: string) {
    return this.run(() => this.store.original(path, sha256, signal, revisionId))
  }
  removeOriginal(
    path: string, expectedSha256: string, signal?: AbortSignal, validateWorkspace?: () => Promise<void>, expectedRevisionId?: string,
  ) {
    return this.run(() => this.store.removeOriginal(path, expectedSha256, signal, validateWorkspace, expectedRevisionId))
  }
  indexedFileRefs(signal?: AbortSignal) { return this.run(() => this.store.indexedFileRefs(signal)) }
  importOriginalsBatch(
    uploads: readonly (WorkspaceKnowledgeUpload | (() => WorkspaceKnowledgeUpload | Promise<WorkspaceKnowledgeUpload>))[],
    signal?: AbortSignal,
  ) {
    return this.run(() => this.store.importOriginalsBatch(uploads, signal))
  }
  removeOriginalsBatch(
    items: readonly { readonly path: string; readonly expectedSha256: string; readonly expectedRevisionId?: string }[],
    signal?: AbortSignal,
    validateWorkspace?: () => Promise<void>,
  ) {
    return this.run(() => this.store.removeOriginalsBatch(items, signal, validateWorkspace))
  }
  currentRevisionIds(signal?: AbortSignal) { return this.run(() => this.store.currentRevisionIds(signal)) }
  read(
    path: string,
    slice?: DocumentSliceRequest & { readonly expectedSha256?: string; readonly expectedRevisionId?: string },
    signal?: AbortSignal,
  ) {
    return this.run(() => this.store.read(path, slice, signal))
  }
  outline(
    path: string,
    options?: { readonly libraryId?: string },
    signal?: AbortSignal,
  ) {
    return this.run(() => this.store.outline(path, options, signal))
  }
}

/**
 * Build the Host-level standalone library manager & composite multi-library access provider.
 * @param ctx - Host plugin Cordis context.
 * @param stores - Bounded LRU store cache holding open `RagliteWorkspaceStore` instances.
 * @param createStore - Factory instantiating a `RagliteWorkspaceStore` for one library record and directory.
 * @param ragliteRootDir - Optional root directory storing `registry.json` and per-library subdirectories.
 * @returns Registry handle, library manager API, composite workspace/global view factories, and view eviction hooks.
 */
export function createRagliteLibraryManager(
  ctx: Context,
  stores: BoundedWorkspaceStores<RagliteWorkspaceStore>,
  createStore: (record: RagliteLibraryRecord, directory: string) => RagliteWorkspaceStore,
  ragliteRootDir = dshHomePath('avenlo', 'raglite'),
  watcher?: LibraryFolderWatcher,
): {
  readonly registry: RagliteLibraryRegistry
  readonly libraries: KnowledgeLibraryAccessManager
  readonly forWorkspace: (
    root: string,
    hash: string,
    workspaceId?: string,
    workspaceTitle?: string,
    options?: { readonly lens?: SessionMemoryLens },
  ) => WorkspaceKnowledgeAccess
  readonly forGlobal: () => WorkspaceKnowledgeAccess
  readonly evictWorkspaceView: (workspaceId: string) => void
  readonly clearWorkspaceViews: () => void
  readonly notifyStoreChanges: () => void
  readonly reconcileStartupWatchers: (signal: AbortSignal) => Promise<void>
} {
  const registry = new RagliteLibraryRegistry(ragliteRootDir)
  const deletedLibraries = new Set<string>()

  const resolveLibraryStore = (record: RagliteLibraryRecord): RagliteWorkspaceStore => {
    if (deletedLibraries.has(record.id)) {
      throw new Error('knowledge: 所选资料库已删除或不可用。')
    }
    const directory = registry.resolveStorageDirectory(record.storageDir)
    const store = stores.getOrCreate(record.id, { workspaceRoot: directory, workspaceId: record.id }, () => createStore(record, directory))
    store.setLibraryName(record.name)
    return store
  }

  const workspaceViews = new Map<string, RagliteWorkspaceCompositeAccess>()
  const storeChangeListeners = new Set<() => void>()
  const subscribeStoreChanges = (listener: () => void): () => void => {
    storeChangeListeners.add(listener)
    return () => {
      storeChangeListeners.delete(listener)
    }
  }
  const notifyStoreChanges = (): void => {
    for (const listener of storeChangeListeners) {
      try {
        listener()
      } catch (error: unknown) {
        // Ignore subscriber failures.
        debugKnowledgeOptionalError(ctx, 'raglite-store-change-listener', error)
      }
    }
  }

  const knownTitles = (): ReadonlyMap<string, string> | undefined => {
    const workspaces = ctx.get('workspaceRegistry')?.list()
    if (workspaces === undefined) return undefined
    return new Map(workspaces.map(ws => [ws.id, ws.title]))
  }

  const buildWatcherTarget = (record: RagliteLibraryRecord): LinkedFolderStoreTarget => ({
    libraryId: record.id,
    libraryDir: registry.resolveStorageDirectory(record.storageDir),
    store: new RagliteScopedStoreAdapter(resolveLibraryStore(record), ragliteConsentScope.getStore() ?? EMPTY_CONSENT_SCOPE),
  })

  const folderHandlers = createLinkedFolderLibraryHandlers({
    listFolders: (libraryId, signal) => registry.listLinkedFolders(libraryId, signal),
    updateFolders: (libraryId, transform, signal) => registry.updateLinkedFolders(libraryId, transform, signal),
    resolveTarget: async (libraryId, signal) => {
      const record = await registry.getLibrary(libraryId, signal)
      if (record === undefined) throw new Error('knowledge: 未找到指定资料库。')
      return buildWatcherTarget(record)
    },
    getLibraryStorage: async (libraryId, signal) => {
      if (!KNOWLEDGE_LIBRARY_ID.test(libraryId)) return undefined
      const rec = await registry.getLibrary(libraryId, signal)
      return rec === undefined
        ? undefined
        : { libraryDir: registry.resolveStorageDirectory(rec.storageDir), linkedFolders: rec.linkedFolders ?? [] }
    },
    ...(watcher === undefined ? {} : { watcher }),
    onMutated: notifyStoreChanges,
  })

  const libraries: KnowledgeLibraryAccessManager = {
    listLibraries(signal) {
      return registry.listLibraries(signal, knownTitles())
    },
    createLibrary(name, signal) {
      return registry.createLibrary(name, signal)
    },
    async renameLibrary(libraryId, name, signal) {
      const updated = await registry.renameLibrary(libraryId, name, signal, (record) => {
        const cached = stores.values().find(item => item.workspaceHash === record.id)
        cached?.setLibraryName(record.name)
      })
      notifyStoreChanges()
      return updated
    },
    async deleteLibrary(libraryId, signal) {
      signal?.throwIfAborted()
      watcher?.unwatchLibrary(libraryId)
      const alreadyTombstoned = deletedLibraries.has(libraryId)
      deletedLibraries.add(libraryId)
      let removed: Awaited<ReturnType<RagliteLibraryRegistry['removeLibraryMetadata']>>
      try {
        removed = await registry.removeLibraryMetadata(libraryId, signal)
      } catch (error) {
        if (!alreadyTombstoned) deletedLibraries.delete(libraryId)
        throw error
      }
      const cached = stores.values().find(item => item.workspaceHash === libraryId)
      if (cached !== undefined) {
        await cached.close().catch((error: unknown) => {
          ignoreKnowledgeFallbackError('raglite-delete-store-close', error, signal)
        })
      }
      stores.evict(libraryId)
      await disposeKnowledgeWorker(join(removed.storageDirectory, 'raglite-sqlite-v1.sqlite')).catch((error: unknown) => {
        ignoreKnowledgeFallbackError('raglite-delete-worker-dispose', error, signal)
      })
      await registry.deleteStorageDirectory(removed.storageDirectory)
    },
    workspaceLibraries(workspaceId, workspaceRoot, workspaceTitle, signal) {
      const titles = knownTitles()
      const resolvedTitle = workspaceTitle ?? titles?.get(workspaceId)
      return registry.workspaceLibraries(workspaceId, workspaceRoot, resolvedTitle, signal, titles)
    },
    async setWorkspaceLibraries(
      workspaceId, attachedLibraryIds, defaultLibraryId, workspaceRoot, workspaceTitle, signal,
    ) {
      const titles = knownTitles()
      const resolvedTitle = workspaceTitle ?? titles?.get(workspaceId)
      await registry.ensureWorkspaceBinding(workspaceId, workspaceRoot, resolvedTitle, signal, titles)
      return registry.setWorkspaceBinding(workspaceId, attachedLibraryIds, defaultLibraryId, resolvedTitle, signal, titles)
    },
    async forLibrary(libraryId, consentWorkspace, signal) {
      if (!KNOWLEDGE_LIBRARY_ID.test(libraryId)) throw new Error('knowledge: 资料库编号无效。')
      const record = await registry.getLibrary(libraryId, signal)
      if (record === undefined) throw new Error('knowledge: 未找到指定资料库。')
      const store = resolveLibraryStore(record)
      const scope = consentWorkspace ?? EMPTY_CONSENT_SCOPE
      return {
        store: new RagliteScopedStoreAdapter(store, scope, syncSig => folderHandlers.syncLibraryFolders(record.id, syncSig)),
        name: record.name,
      }
    },
    async isLibraryAttached(workspaceId, workspaceRoot, workspaceTitle, libraryId, signal, options) {
      if (options?.lens === 'incognito' || !KNOWLEDGE_LIBRARY_ID.test(libraryId)) return false
      const allowGlobalAutoAttach = options?.lens === 'workspace'
        ? false
        : (options?.allowGlobalAutoAttach !== false)
      const titles = knownTitles()
      const resolvedTitle = workspaceTitle ?? titles?.get(workspaceId)
      const { attached } = await registry.ensureWorkspaceBinding(
        workspaceId, workspaceRoot, resolvedTitle, signal, titles, { allowGlobalAutoAttach },
      )
      return attached.some(item => item.id === libraryId)
    },
    listLinkedFolders: folderHandlers.listLinkedFolders,
    linkLibraryFolder: folderHandlers.linkLibraryFolder,
    unlinkLibraryFolder: folderHandlers.unlinkLibraryFolder,
    syncLinkedFolders: folderHandlers.syncLibraryFolders,
    resolveLibraryStorage: folderHandlers.resolveLibraryStorage,
  }

  let globalView: RagliteWorkspaceCompositeAccess | undefined

  return {
    registry,
    libraries,
    forWorkspace(
      root: string,
      hash: string,
      workspaceId?: string,
      workspaceTitle?: string,
      options?: { readonly lens?: SessionMemoryLens },
    ): WorkspaceKnowledgeAccess {
      if (options?.lens === 'incognito') return EMPTY_ISOLATED_KNOWLEDGE_STORE
      if (!workspaceId) throw new Error('knowledge: 请先将会话加入已登记的工作区。')
      const allowGlobalAutoAttach = options?.lens === undefined || options.lens === 'full'
      const key = `${workspaceId}\0${root}\0${allowGlobalAutoAttach ? 'full' : 'isolated'}`
      const cached = workspaceViews.get(key)
      if (cached !== undefined) return cached
      const resolvedTitle = workspaceTitle ?? ctx.get('workspaceRegistry')?.get(WorkspaceId(workspaceId))?.title
      const created = new RagliteWorkspaceCompositeAccess(
        root, hash, workspaceId, resolvedTitle, registry, resolveLibraryStore, subscribeStoreChanges, knownTitles,
        folderHandlers.syncLibraryFolders, allowGlobalAutoAttach,
      )
      workspaceViews.set(key, created)
      return created
    },
    forGlobal(): WorkspaceKnowledgeAccess {
      globalView ??= new RagliteWorkspaceCompositeAccess(
        '', 'global', undefined, undefined, registry, resolveLibraryStore, subscribeStoreChanges, knownTitles,
        folderHandlers.syncLibraryFolders,
      )
      return globalView
    },
    evictWorkspaceView(workspaceId: string) {
      const prefix = `${workspaceId}\0`
      for (const key of workspaceViews.keys()) {
        if (key.startsWith(prefix)) workspaceViews.delete(key)
      }
    },
    clearWorkspaceViews() {
      workspaceViews.clear()
      globalView = undefined
    },
    notifyStoreChanges,
    reconcileStartupWatchers(signal: AbortSignal) {
      return reconcileStartupLibraryWatchers<RagliteLibraryRecord>({
        watcher,
        ragliteRootDir,
        listRecords: s => registry.listGlobalRecords(s, knownTitles()),
        isDeleted: id => deletedLibraries.has(id),
        buildTarget: buildWatcherTarget,
        onSyncError: (err) => { debugKnowledgeOptionalError(ctx, 'raglite-startup-folder-sync', err) },
        signal,
      })
    },
  }
}
