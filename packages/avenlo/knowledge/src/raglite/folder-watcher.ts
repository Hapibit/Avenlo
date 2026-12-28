/**
 * Debounced native OS folder watcher (with graceful polling fallback) and library folder CRUD handlers.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/raglite/folder-watcher
 */

import { existsSync, watch, type FSWatcher } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { debugKnowledgeOptionalError } from '../events.ts'
import {
  type LinkedFolderStoreTarget,
  type LinkedFolderSyncResult,
  purgeLinkedFolderDocuments,
  syncLinkedFolder,
} from './folder-sync.ts'
import {
  normalizePathKey,
  validateLinkedFolderPath,
} from './folder-validation.ts'
import { isMissing } from './originals.ts'

export type {
  LinkedFolderEntryState,
  LinkedFolderStateDoc,
  ValidateLinkedFolderOptions,
} from './folder-validation.ts'
export {
  linkedFolderTag,
  linkedLogicalPrefix,
  readLinkedFolderState,
  resolveLinkedDiskFile,
  validateLinkedFolderPath,
} from './folder-validation.ts'
export type {
  LinkedFolderStoreTarget,
  LinkedFolderSyncResult,
} from './folder-sync.ts'
export {
  purgeLinkedFolderDocuments,
  syncLinkedFolder,
} from './folder-sync.ts'

const DEFAULT_DEBOUNCE_MS = 500
const DEFAULT_FALLBACK_POLL_MS = 2_500

function toRejectionError(reason: unknown, fallback = 'Aborted'): Error {
  if (reason instanceof Error) return reason
  if (typeof reason === 'string' && reason.length > 0) return new Error(reason)
  if (typeof reason === 'number' || typeof reason === 'boolean') return new Error(String(reason))
  return new Error(fallback)
}

/** Configuration for {@link LibraryFolderWatcher}. */
export interface LibraryFolderWatcherOptions {
  readonly debounceMs?: number
  readonly fallbackPollIntervalMs?: number
  readonly forceFallbackPolling?: boolean
  readonly watchFactory?: typeof watch
  readonly onSynced?: (libraryId: string, result: LinkedFolderSyncResult) => void
  readonly onError?: (libraryId: string, folderPath: string, error: unknown) => void
}

interface WatchedFolderSlot {
  readonly libraryId: string
  readonly folderPath: string
  target: LinkedFolderStoreTarget
  watcher?: FSWatcher
  pollTimer?: ReturnType<typeof setInterval>
  debounceTimer?: ReturnType<typeof setTimeout>
}

interface PendingSyncWaiter {
  readonly resolve: (result: LinkedFolderSyncResult) => void
  readonly reject: (error: unknown) => void
  readonly cleanup?: () => void
}

interface PendingFolderSyncBatch {
  target: LinkedFolderStoreTarget
  readonly folders: Map<string, string>
  readonly waiters: PendingSyncWaiter[]
}

interface LibrarySyncCoalesceState {
  inFlight: boolean
  pending?: PendingFolderSyncBatch | undefined
}

function shouldIgnoreWatchFilename(filename: string | Buffer | null): boolean {
  if (filename === null) return false
  const text = typeof filename === 'string' ? filename : filename.toString('utf8')
  const parts = text.replaceAll('\\', '/').split('/').filter(Boolean)
  return parts.some(part => part.startsWith('.') || part === 'node_modules' || part === '__pycache__')
}

/**
 * Manages debounced native `fs.watch` subscriptions (with automatic polling fallback when recursive OS
 * watching is unsupported) and serialized incremental delta sync across standalone libraries.
 */
export class LibraryFolderWatcher {
  private readonly slots = new Map<string, WatchedFolderSlot>()
  private readonly queues = new Map<string, Promise<void>>()
  private readonly syncStates = new Map<string, LibrarySyncCoalesceState>()
  private readonly activeSyncs = new Set<Promise<void>>()
  private readonly lifetime = new AbortController()
  private readonly debounceMs: number
  private readonly fallbackPollIntervalMs: number
  private readonly forceFallbackPolling: boolean
  private readonly watchFactory: typeof watch
  private disposed = false

  constructor(private readonly options: LibraryFolderWatcherOptions = {}) {
    this.debounceMs = Math.max(10, Math.trunc(options.debounceMs ?? DEFAULT_DEBOUNCE_MS))
    this.fallbackPollIntervalMs = Math.max(50, Math.trunc(options.fallbackPollIntervalMs ?? DEFAULT_FALLBACK_POLL_MS))
    this.forceFallbackPolling = options.forceFallbackPolling === true
    this.watchFactory = options.watchFactory ?? watch
  }

  /** Number of active directory watch/poll slots currently managed by this watcher. */
  get activeSlotCount(): number {
    return this.slots.size
  }

  /** Number of open native `FSWatcher` handles currently held by this watcher. */
  get activeWatchHandleCount(): number {
    let count = 0
    for (const slot of this.slots.values()) {
      if (slot.watcher !== undefined) count += 1
    }
    return count
  }

  /** Number of pending debounce or polling timers currently scheduled. */
  get activeTimerCount(): number {
    let count = 0
    for (const slot of this.slots.values()) {
      if (slot.debounceTimer !== undefined) count += 1
      if (slot.pollTimer !== undefined) count += 1
    }
    return count
  }

  private slotKey(libraryId: string, folderPath: string): string {
    return `${libraryId}\0${normalizePathKey(folderPath)}`
  }

  private closeSlot(slot: WatchedFolderSlot): void {
    if (slot.debounceTimer !== undefined) {
      clearTimeout(slot.debounceTimer)
      delete slot.debounceTimer
    }
    if (slot.pollTimer !== undefined) {
      clearInterval(slot.pollTimer)
      delete slot.pollTimer
    }
    if (slot.watcher !== undefined) {
      slot.watcher.close()
      delete slot.watcher
    }
  }

  private enqueueLibraryTask<T>(libraryId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(libraryId) ?? Promise.resolve()
    const run = previous.then(work, work)
    const holder: { settled?: Promise<void> } = {}
    const cleanup = (): void => {
      if (holder.settled === undefined) return
      this.activeSyncs.delete(holder.settled)
      if (this.queues.get(libraryId) === holder.settled) this.queues.delete(libraryId)
    }
    const settled = run.then(
      () => { cleanup() },
      (error: unknown) => {
        cleanup()
        debugKnowledgeOptionalError(undefined, 'folder-watcher-queue', error)
      },
    )
    holder.settled = settled
    this.queues.set(libraryId, settled)
    this.activeSyncs.add(settled)
    return run
  }

  private triggerDebouncedSync(slot: WatchedFolderSlot): void {
    if (this.disposed) return
    if (slot.debounceTimer !== undefined) clearTimeout(slot.debounceTimer)
    slot.debounceTimer = setTimeout(() => {
      delete slot.debounceTimer
      if (this.disposed || !this.slots.has(this.slotKey(slot.libraryId, slot.folderPath))) return
      this.scheduleFolderSync(slot.target, slot.folderPath)
    }, this.debounceMs)
    slot.debounceTimer.unref()
  }

  private startSlotMonitor(slot: WatchedFolderSlot): void {
    const activateFallbackPolling = (): void => {
      if (this.disposed || slot.pollTimer !== undefined) return
      slot.pollTimer = setInterval(() => {
        if (this.disposed) return
        this.scheduleFolderSync(slot.target, slot.folderPath)
      }, this.fallbackPollIntervalMs)
      slot.pollTimer.unref()
    }

    if (this.forceFallbackPolling) {
      activateFallbackPolling()
      return
    }

    try {
      const watcher = this.watchFactory(
        slot.folderPath,
        { recursive: true },
        (_eventType, filename) => {
          if (this.disposed || shouldIgnoreWatchFilename(filename)) return
          this.triggerDebouncedSync(slot)
        },
      )
      watcher.on('error', (error) => {
        if (this.disposed) return
        this.options.onError?.(slot.libraryId, slot.folderPath, error)
        watcher.close()
        if (slot.watcher === watcher) delete slot.watcher
        activateFallbackPolling()
      })
      if (typeof watcher.unref === 'function') watcher.unref()
      slot.watcher = watcher
    } catch (error) {
      this.options.onError?.(slot.libraryId, slot.folderPath, error)
      activateFallbackPolling()
    }
  }

  /** Ensure watch/poll subscriptions for `libraryId` match `folders`. */
  reconcileLibrary(target: LinkedFolderStoreTarget, folders: readonly string[]): void {
    if (this.disposed) return
    const desired = new Map<string, string>()
    for (const folderPath of folders) desired.set(normalizePathKey(folderPath), folderPath)
    for (const [key, slot] of this.slots) {
      if (slot.libraryId === target.libraryId && !desired.has(normalizePathKey(slot.folderPath))) {
        this.closeSlot(slot)
        this.slots.delete(key)
      }
    }
    for (const folderPath of desired.values()) {
      const key = this.slotKey(target.libraryId, folderPath)
      const existing = this.slots.get(key)
      if (existing !== undefined) {
        existing.target = target
        continue
      }
      const slot: WatchedFolderSlot = { libraryId: target.libraryId, folderPath, target }
      this.slots.set(key, slot)
      this.startSlotMonitor(slot)
    }
  }

  private async runFoldersSyncBatch(
    target: LinkedFolderStoreTarget,
    folders: readonly string[],
    signal: AbortSignal,
  ): Promise<LinkedFolderSyncResult> {
    const added: string[] = []
    const updated: string[] = []
    const removed: string[] = []
    let unchangedCount = 0
    let truncated = false
    for (const folderPath of folders) {
      signal.throwIfAborted()
      const outcome = await syncLinkedFolder(
        target,
        folderPath,
        signal,
        (entryPath, err) => {
          this.options.onError?.(target.libraryId, entryPath, err)
        },
      )
      added.push(...outcome.added)
      updated.push(...outcome.updated)
      removed.push(...outcome.removed)
      unchangedCount += outcome.unchangedCount
      if (outcome.truncated) truncated = true
    }
    const summary: LinkedFolderSyncResult = { added, updated, removed, unchangedCount, ...(truncated ? { truncated: true } : {}) }
    if (added.length > 0 || updated.length > 0 || removed.length > 0) {
      this.options.onSynced?.(target.libraryId, summary)
    }
    return summary
  }

  private isDisposed(): boolean {
    return this.disposed
  }

  private scheduleFolderSync(target: LinkedFolderStoreTarget, folderPath: string): void {
    void this.requestCoalescedSync(target, [folderPath], undefined, false).catch((error: unknown) => {
      if (!this.disposed) this.options.onError?.(target.libraryId, folderPath, error)
    })
  }

  private requestCoalescedSync(
    target: LinkedFolderStoreTarget,
    folders: readonly string[],
    signal: AbortSignal | undefined,
    trackWaiter: boolean,
  ): Promise<LinkedFolderSyncResult> {
    const emptyResult: LinkedFolderSyncResult = { added: [], updated: [], removed: [], unchangedCount: 0 }
    if (this.disposed || folders.length === 0) return Promise.resolve(emptyResult)
    if (signal?.aborted) return Promise.reject(toRejectionError(signal.reason))

    const libraryId = target.libraryId
    let state = this.syncStates.get(libraryId)
    if (state === undefined) {
      state = { inFlight: false }
      this.syncStates.set(libraryId, state)
    }

    if (state.inFlight) {
      if (state.pending === undefined) {
        state.pending = { target, folders: new Map(), waiters: [] }
      } else {
        state.pending.target = target
      }
      for (const folder of folders) state.pending.folders.set(normalizePathKey(folder), folder)
      if (!trackWaiter) return Promise.resolve(emptyResult)
      const pendingBatch = state.pending
      return new Promise<LinkedFolderSyncResult>((resolveWaiter, rejectWaiter) => {
        const waiter: PendingSyncWaiter = { resolve: resolveWaiter, reject: rejectWaiter }
        if (signal === undefined) {
          pendingBatch.waiters.push(waiter)
          return
        }
        const onAbort = (): void => {
          const idx = pendingBatch.waiters.indexOf(wrappedWaiter)
          if (idx !== -1) pendingBatch.waiters.splice(idx, 1)
          rejectWaiter(toRejectionError(signal.reason))
        }
        const wrappedWaiter: PendingSyncWaiter = {
          resolve: resolveWaiter,
          reject: rejectWaiter,
          cleanup: () => { signal.removeEventListener('abort', onAbort) },
        }
        signal.addEventListener('abort', onAbort, { once: true })
        pendingBatch.waiters.push(wrappedWaiter)
      })
    }

    state.inFlight = true
    const firstCombined = signal === undefined ? this.lifetime.signal : AbortSignal.any([this.lifetime.signal, signal])
    return new Promise<LinkedFolderSyncResult>((resolveFirst, rejectFirst) => {
      void this.enqueueLibraryTask(libraryId, async () => {
        try {
          const outcome = await this.runFoldersSyncBatch(target, folders, firstCombined)
          resolveFirst(outcome)
        } catch (error) {
          rejectFirst(toRejectionError(error, 'Linked folder sync failed'))
        } finally {
          while (!this.disposed && state.pending !== undefined) {
            const next = state.pending
            state.pending = undefined
            const nextFolders = [...next.folders.values()]
            if (nextFolders.length === 0) {
              for (const waiter of next.waiters) {
                waiter.cleanup?.()
                waiter.resolve(emptyResult)
              }
              continue
            }
            try {
              this.lifetime.signal.throwIfAborted()
              const nextOutcome = await this.runFoldersSyncBatch(next.target, nextFolders, this.lifetime.signal)
              for (const waiter of next.waiters) {
                waiter.cleanup?.()
                waiter.resolve(nextOutcome)
              }
            } catch (nextError) {
              for (const waiter of next.waiters) {
                waiter.cleanup?.()
                waiter.reject(nextError)
              }
              if (!this.isDisposed() && next.waiters.length === 0) {
                this.options.onError?.(libraryId, nextFolders[0] ?? '', nextError)
              }
            }
          }
          if (state.pending !== undefined) {
            for (const waiter of state.pending.waiters) {
              waiter.cleanup?.()
              waiter.resolve(emptyResult)
            }
            state.pending = undefined
          }
          state.inFlight = false
          this.syncStates.delete(libraryId)
        }
      })
    })
  }

  /** Synchronize one linked folder immediately on the library's coalesced sync queue. */
  syncFolderNow(
    target: LinkedFolderStoreTarget,
    folderPath: string,
    signal?: AbortSignal,
  ): Promise<LinkedFolderSyncResult> {
    return this.requestCoalescedSync(target, [folderPath], signal, true)
  }

  /** Synchronize all linked folders currently assigned to `target.libraryId`. */
  syncLibraryNow(
    target: LinkedFolderStoreTarget,
    folders: readonly string[],
    signal?: AbortSignal,
  ): Promise<LinkedFolderSyncResult> {
    return this.requestCoalescedSync(target, folders, signal, true)
  }

  /** Stop watching `folderPath` for `libraryId` and purge its indexed documents from `target`. */
  async unlinkAndPurgeFolder(
    target: LinkedFolderStoreTarget,
    folderPath: string,
    signal?: AbortSignal,
  ): Promise<readonly string[]> {
    const key = this.slotKey(target.libraryId, folderPath)
    const slot = this.slots.get(key)
    if (slot !== undefined) {
      this.closeSlot(slot)
      this.slots.delete(key)
    }
    this.syncStates.get(target.libraryId)?.pending?.folders.delete(normalizePathKey(folderPath))
    if (this.disposed) return []
    const combined = signal === undefined ? this.lifetime.signal : AbortSignal.any([this.lifetime.signal, signal])
    return this.enqueueLibraryTask(target.libraryId, () => purgeLinkedFolderDocuments(target, folderPath, combined))
  }

  /** Detach all folder watchers belonging to `libraryId` (e.g. before library deletion). */
  unwatchLibrary(libraryId: string): void {
    for (const [key, slot] of this.slots) {
      if (slot.libraryId === libraryId) {
        this.closeSlot(slot)
        this.slots.delete(key)
      }
    }
  }

  /** Idempotently close every watcher handle, timer, and pending sync task. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.lifetime.abort()
    for (const slot of this.slots.values()) {
      this.closeSlot(slot)
    }
    this.slots.clear()
    if (this.activeSyncs.size > 0) {
      await Promise.allSettled([...this.activeSyncs])
    }
  }
}

/** Dependencies for {@link createLinkedFolderLibraryHandlers}. */
export interface LinkedFolderControllerDeps {
  readonly listFolders: (libraryId: string, signal?: AbortSignal) => Promise<readonly string[]>
  readonly updateFolders: (
    libraryId: string,
    transform: (current: readonly string[]) => readonly string[],
    signal?: AbortSignal,
  ) => Promise<readonly string[]>
  readonly resolveTarget: (libraryId: string, signal?: AbortSignal) => Promise<LinkedFolderStoreTarget>
  readonly getLibraryStorage?: (
    libraryId: string,
    signal?: AbortSignal,
  ) => Promise<{ readonly libraryDir: string; readonly linkedFolders: readonly string[] } | undefined>
  readonly watcher?: LibraryFolderWatcher
  readonly onMutated?: () => void
}

/** Reconcile startup OS watchers and trigger an asynchronous delta sync for libraries with linked folders. */
export async function reconcileStartupLibraryWatchers<
  T extends { readonly id: string; readonly linkedFolders?: readonly string[] | undefined },
>(options: {
  readonly watcher: LibraryFolderWatcher | undefined
  readonly ragliteRootDir: string
  readonly listRecords: (signal: AbortSignal) => Promise<readonly T[]>
  readonly isDeleted: (libraryId: string) => boolean
  readonly buildTarget: (record: T) => LinkedFolderStoreTarget
  readonly onSyncError: (error: unknown) => void
  readonly signal: AbortSignal
}): Promise<void> {
  if (options.watcher === undefined || !existsSync(join(options.ragliteRootDir, 'registry.json'))) return
  for (const record of await options.listRecords(options.signal)) {
    const rawFolders = record.linkedFolders ?? []
    if (options.signal.aborted || options.isDeleted(record.id) || rawFolders.length === 0) continue
    const validFolders: string[] = []
    const seenKeys = new Set<string>()
    for (const rawFolder of rawFolders) {
      try {
        const canonical = await validateLinkedFolderPath(rawFolder)
        const key = normalizePathKey(canonical)
        if (!seenKeys.has(key)) {
          seenKeys.add(key)
          validFolders.push(canonical)
        }
      } catch (error) {
        options.onSyncError(error)
      }
    }
    if (validFolders.length === 0) continue
    const target = options.buildTarget(record)
    options.watcher.reconcileLibrary(target, validFolders)
    void options.watcher.syncLibraryNow(target, validFolders, options.signal).catch(options.onSyncError)
  }
}

/** Build owner-callable library folder management handlers backed by registry persistence and {@link LibraryFolderWatcher}. */
export function createLinkedFolderLibraryHandlers(deps: LinkedFolderControllerDeps) {
  return {
    listLinkedFolders: (libraryId: string, signal?: AbortSignal) => deps.listFolders(libraryId, signal),
    linkLibraryFolder: async (libraryId: string, folderPath: string, signal?: AbortSignal) => {
      const canonical = await validateLinkedFolderPath(folderPath)
      const targetKey = normalizePathKey(canonical)
      const folderMutation = { added: false }
      const updated = await deps.updateFolders(
        libraryId,
        (current) => {
          if (current.some(item => normalizePathKey(item) === targetKey)) return current
          folderMutation.added = true
          return [...current, canonical]
        },
        signal,
      )
      try {
        const target = await deps.resolveTarget(libraryId, signal)
        const syncSignal = signal ?? new AbortController().signal
        if (deps.watcher !== undefined) {
          await deps.watcher.syncFolderNow(target, canonical, syncSignal)
          deps.watcher.reconcileLibrary(target, updated)
        } else {
          await syncLinkedFolder(target, canonical, syncSignal)
        }
        deps.onMutated?.()
        return updated
      } catch (error) {
        if (folderMutation.added) {
          const rollbackSignal = AbortSignal.timeout(5_000)
          await deps.updateFolders(
            libraryId,
            current => current.filter(item => normalizePathKey(item) !== targetKey),
            rollbackSignal,
          ).catch((rollbackError: unknown) => {
            debugKnowledgeOptionalError(undefined, 'linked-folder-rollback', rollbackError)
          })
          try {
            const target = await deps.resolveTarget(libraryId, rollbackSignal)
            if (deps.watcher !== undefined) {
              await deps.watcher.unlinkAndPurgeFolder(target, canonical, rollbackSignal)
            } else {
              await purgeLinkedFolderDocuments(target, canonical, rollbackSignal)
            }
          } catch (purgeError: unknown) {
            debugKnowledgeOptionalError(undefined, 'linked-folder-rollback-purge', purgeError)
          }
          deps.onMutated?.()
        }
        throw error
      }
    },
    unlinkLibraryFolder: async (libraryId: string, folderPath: string, signal?: AbortSignal) => {
      const trimmed = folderPath.trim()
      if (trimmed.length === 0) throw new Error('knowledge: 请提供要取消关联的文件夹路径。')
      let candidate = trimmed
      try {
        candidate = await realpath(trimmed)
      } catch (error) {
        if (!isMissing(error)) throw error
        candidate = resolve(trimmed)
      }
      const current = await deps.listFolders(libraryId, signal)
      const matched = current.find(item => normalizePathKey(item) === normalizePathKey(candidate)) ?? candidate
      const updated = await deps.updateFolders(
        libraryId,
        list => list.filter(item => normalizePathKey(item) !== normalizePathKey(matched)),
        signal,
      )
      const target = await deps.resolveTarget(libraryId, signal)
      const purgeSignal = signal ?? new AbortController().signal
      if (deps.watcher !== undefined) {
        await deps.watcher.unlinkAndPurgeFolder(target, matched, purgeSignal)
        deps.watcher.reconcileLibrary(target, updated)
      } else {
        await purgeLinkedFolderDocuments(target, matched, purgeSignal)
      }
      deps.onMutated?.()
      return updated
    },
    syncLibraryFolders: async (libraryId: string, signal?: AbortSignal) => {
      const folders = await deps.listFolders(libraryId, signal)
      if (folders.length === 0) return
      const target = await deps.resolveTarget(libraryId, signal)
      const syncSignal = signal ?? new AbortController().signal
      if (deps.watcher !== undefined) {
        deps.watcher.reconcileLibrary(target, folders)
        await deps.watcher.syncLibraryNow(target, folders, syncSignal)
      } else {
        for (const folder of folders) await syncLinkedFolder(target, folder, syncSignal)
      }
      deps.onMutated?.()
    },
    resolveLibraryStorage: (libraryId: string, signal?: AbortSignal) =>
      deps.getLibraryStorage ? deps.getLibraryStorage(libraryId, signal) : Promise.resolve(undefined),
  }
}
