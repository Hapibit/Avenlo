/**
 * Bounded LRU cache for workspace knowledge stores with eviction disposal and registry pruning.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/store-lru
 */

import type { Context } from '@deepseek-ai/cordis'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { reportKnowledgeUnexpectedFallback } from './events.ts'
import { getWorkspaceDirectoryPath } from './workspace.ts'

/** Maximum number of workspace knowledge stores retained per mounted backend. */
export const MAX_WORKSPACE_STORES = 16

/** Optional resource cleanup hook invoked when a workspace store is evicted or closed. */
export interface ClosableWorkspaceStore {
  close?(): Promise<void> | void
  /** Return `false` while active mutations or live watchers should block LRU eviction. */
  isEvictable?(): boolean
}

interface StoreRecord<V> {
  readonly store: V
  readonly workspaceRoot: string
  readonly workspaceId?: string
}

function closeQuietly(store: ClosableWorkspaceStore): void {
  if (typeof store.close !== 'function') return
  try {
    const outcome = store.close()
    if (outcome instanceof Promise) {
      void outcome.catch((error: unknown) => {
        reportKnowledgeUnexpectedFallback('store-lru-close-async', error)
      })
    }
  } catch (error: unknown) {
    // Eviction cleanup must never break the foreground workspace request.
    reportKnowledgeUnexpectedFallback('store-lru-close', error)
  }
}

/**
 * Check whether a cached store's workspace association remains active in `ctx.workspaceRegistry`.
 * @param ctx - Host plugin context.
 * @param workspaceId - Registered workspace ID when known.
 * @param workspaceRoot - Canonical directory path owned by the store.
 * @returns `false` when the workspace has been removed or rebound to another path.
 */
export function isWorkspaceStillRegistered(
  ctx: Context,
  workspaceId: string | undefined,
  workspaceRoot: string,
): boolean {
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined) return true
  if (workspaceId !== undefined) {
    return getWorkspaceDirectoryPath(registry, registry.get(WorkspaceId(workspaceId))) === workspaceRoot
  }
  const maybeList: unknown = Reflect.get(registry, 'list')
  if (typeof maybeList === 'function') {
    return registry.list().some(workspace => getWorkspaceDirectoryPath(registry, workspace) === workspaceRoot)
  }
  return true
}

/**
 * Fixed-capacity LRU store map that closes evicted, unregistered, and disposed workspace stores.
 */
export class BoundedWorkspaceStores<V extends ClosableWorkspaceStore> {
  private readonly entries = new Map<string, StoreRecord<V>>()
  private readonly maxSize: number

  /**
   * @param maxSize - Maximum retained store count (defaults to {@link MAX_WORKSPACE_STORES}).
   */
  constructor(maxSize = MAX_WORKSPACE_STORES) {
    this.maxSize = Math.max(1, Math.trunc(maxSize))
  }

  /** Number of stores currently held in memory. */
  get size(): number {
    return this.entries.size
  }

  /**
   * Snapshot of currently cached store instances from oldest to most recently used.
   * @returns Cached store instances in LRU order.
   */
  values(): V[] {
    return [...this.entries.values()].map(record => record.store)
  }

  /**
   * Return an existing store (refreshing its recency) or insert a new one and evict the LRU entry above capacity.
   * @param key - Deterministic cache key for this workspace store.
   * @param meta - Workspace path and optional registry ID for unregister pruning.
   * @param create - Factory invoked on cache miss.
   * @returns Active workspace store.
   */
  getOrCreate(
    key: string,
    meta: { readonly workspaceRoot: string; readonly workspaceId?: string },
    create: () => V,
  ): V {
    const existing = this.entries.get(key)
    if (existing !== undefined) {
      this.entries.delete(key)
      const updated: StoreRecord<V> = meta.workspaceId !== undefined && existing.workspaceId === undefined
        ? { ...existing, workspaceId: meta.workspaceId }
        : existing
      this.entries.set(key, updated)
      return updated.store
    }

    const store = create()
    while (this.entries.size >= this.maxSize) {
      let evictKey: string | undefined
      let evictRecord: StoreRecord<V> | undefined
      for (const [candidateKey, candidate] of this.entries.entries()) {
        if (candidate.store.isEvictable?.() !== false) {
          evictKey = candidateKey
          evictRecord = candidate
          break
        }
      }
      if (evictKey === undefined || evictRecord === undefined) break
      this.entries.delete(evictKey)
      closeQuietly(evictRecord.store)
    }

    this.entries.set(key, {
      store,
      workspaceRoot: meta.workspaceRoot,
      ...(meta.workspaceId === undefined ? {} : { workspaceId: meta.workspaceId }),
    })
    return store
  }

  /**
   * Evict and close every cached store whose workspace is no longer registered.
   * @param isRegistered - Predicate returning `true` while a workspace remains valid.
   */
  pruneUnregistered(isRegistered: (workspaceId: string | undefined, workspaceRoot: string) => boolean): void {
    for (const [key, record] of [...this.entries.entries()]) {
      if (isRegistered(record.workspaceId, record.workspaceRoot)) continue
      this.entries.delete(key)
      closeQuietly(record.store)
    }
  }

  /**
   * Evict and close any store matching the given `workspaceId` or cache `key`.
   * @param target - Registered workspace ID or internal store key.
   */
  evict(target: string): void {
    for (const [key, record] of [...this.entries.entries()]) {
      if (key !== target && record.workspaceId !== target) continue
      this.entries.delete(key)
      closeQuietly(record.store)
    }
  }

  /**
   * Clear the cache and await `close()` on every retained store.
   */
  async closeAll(): Promise<void> {
    const records = [...this.entries.values()]
    this.entries.clear()
    await Promise.allSettled(records.map(record => Promise.resolve(record.store.close?.())))
  }
}
