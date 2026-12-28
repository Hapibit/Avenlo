/**
 * Shared generic doc-block matrix LRU cache & telemetry accounting for RAGLite Float32 and SQ8 caches.
 * Typed dot-product kernels remain in their own hot-path modules so numeric loops stay monomorphic.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/raglite/doc-block-cache
 */

import { resolve } from 'node:path'

/** Normalize a SQLite database path into a stable cache/worker map key (case-insensitive on Windows). */
export function canonicalDbPathKey(dbPath: string): string {
  const resolved = resolve(dbPath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** Minimal per-document vector block accounting shape shared by Float32 and SQ8 caches. */
export interface DocBlockLike {
  readonly count: number
  readonly bytes: number
}

/** Cached per-`(dbPath, modelKey, dimensions)` matrix entry partitioned by `docId`. */
export interface DocBlockMatrixCacheEntry<TBlock extends DocBlockLike> {
  readonly dbPath: string
  readonly modelKey: string
  readonly dimensions: number
  readonly docs: Map<string, TBlock>
  count: number
  bytes: number
  dataVersion: number
  mutationSeq: number
}

/** Base per-database lifecycle counters shared across dense vector caches. */
export interface DocBlockCacheCounters {
  fullLoads: number
  cacheHits: number
  incrementalUpdates: number
  incrementalRemovals: number
  fullInvalidations: number
}

/** Create a zero-initialized base counter record. */
export function createBaseDocBlockCounters(): DocBlockCacheCounters {
  return { fullLoads: 0, cacheHits: 0, incrementalUpdates: 0, incrementalRemovals: 0, fullInvalidations: 0 }
}

/** Configuration governing capacity, counter eviction, and telemetry semantics of a {@link DocBlockMatrixCache}. */
export interface DocBlockMatrixCacheOptions<TCounters extends DocBlockCacheCounters> {
  readonly maxEntries: number
  readonly maxBytes: number
  readonly maxTrackedCounterPaths: number
  readonly createCounters: () => TCounters
  readonly canEvictCounterPath?: (resolvedPath: string) => boolean
  readonly countFullLoadOnSet?: boolean
  readonly countInvalidationOnInvalidate?: boolean
}

/** Incremental per-document upsert parameters for {@link DocBlockMatrixCache.upsertDoc}. */
export interface DocBlockUpsertParams<TBlock extends DocBlockLike> {
  readonly dbPath: string
  readonly docId: string
  readonly modelKey: string
  readonly dimensions: number
  readonly validSegments: boolean
  readonly buildBlock: () => TBlock
  readonly currentDataVersion?: number | undefined
  readonly nextMutationSeq?: number | undefined
  readonly onMismatch?: ((resolvedPath: string) => void) | undefined
}

/** Bounded byte- and entry-budgeted LRU cache storing per-document matrix blocks keyed by `(dbPath, modelKey, dimensions)`. */
export class DocBlockMatrixCache<
  TBlock extends DocBlockLike,
  TCounters extends DocBlockCacheCounters = DocBlockCacheCounters,
> {
  private readonly entries = new Map<string, DocBlockMatrixCacheEntry<TBlock>>()
  private readonly counters = new Map<string, TCounters>()
  private totalBytes = 0

  constructor(private readonly options: DocBlockMatrixCacheOptions<TCounters>) {}

  private keyOf(resolvedDbPath: string, modelKey: string, dimensions: number): string {
    return `${resolvedDbPath}\0${modelKey}\0${dimensions}`
  }

  /** Touch or create the per-database telemetry counter bucket in LRU order. */
  touchCounters(dbPath: string): TCounters {
    const resolvedPath = canonicalDbPathKey(dbPath)
    const existing = this.counters.get(resolvedPath)
    if (existing !== undefined) {
      this.counters.delete(resolvedPath)
      this.counters.set(resolvedPath, existing)
      return existing
    }
    if (this.counters.size >= this.options.maxTrackedCounterPaths && this.options.canEvictCounterPath !== undefined) {
      for (const candidatePath of this.counters.keys()) {
        if (this.options.canEvictCounterPath(candidatePath)) {
          this.counters.delete(candidatePath)
          break
        }
      }
    }
    while (this.counters.size >= this.options.maxTrackedCounterPaths) {
      const oldest = this.counters.keys().next().value
      if (oldest === undefined) break
      this.counters.delete(oldest)
    }
    const created = this.options.createCounters()
    this.counters.set(resolvedPath, created)
    return created
  }

  private evictEntry(key: string, entry: DocBlockMatrixCacheEntry<TBlock>): void {
    if (!this.entries.delete(key)) return
    this.totalBytes = Math.max(0, this.totalBytes - entry.bytes)
  }

  private trimToBudget(protectedKey?: string): void {
    for (const [key, entry] of [...this.entries.entries()]) {
      if (key === protectedKey) continue
      if (this.entries.size <= this.options.maxEntries && this.totalBytes <= this.options.maxBytes) break
      this.evictEntry(key, entry)
    }
  }

  hasEntriesForDb(dbPath: string): boolean {
    const resolvedPath = canonicalDbPathKey(dbPath)
    for (const entry of this.entries.values()) {
      if (entry.dbPath === resolvedPath) return true
    }
    return false
  }

  getValid(
    dbPath: string, modelKey: string, dimensions: number,
    totalCount: number, currentDataVersion: number, currentMutationSeq: number,
  ): DocBlockMatrixCacheEntry<TBlock> | undefined {
    const resolvedPath = canonicalDbPathKey(dbPath)
    const key = this.keyOf(resolvedPath, modelKey, dimensions)
    const cached = this.entries.get(key)
    if (cached === undefined) return undefined
    this.entries.delete(key)
    if (cached.dataVersion === currentDataVersion && cached.mutationSeq === currentMutationSeq && cached.count === totalCount) {
      this.entries.set(key, cached)
      this.touchCounters(resolvedPath).cacheHits += 1
      return cached
    }
    this.totalBytes = Math.max(0, this.totalBytes - cached.bytes)
    this.touchCounters(resolvedPath).fullInvalidations += 1
    return undefined
  }

  set(entry: DocBlockMatrixCacheEntry<TBlock>): void {
    const resolvedPath = canonicalDbPathKey(entry.dbPath)
    if (entry.count <= 0 || entry.bytes <= 0 || entry.bytes > this.options.maxBytes) return
    const key = this.keyOf(resolvedPath, entry.modelKey, entry.dimensions)
    const existing = this.entries.get(key)
    if (existing !== undefined) this.evictEntry(key, existing)
    while (this.entries.size >= this.options.maxEntries || this.totalBytes + entry.bytes > this.options.maxBytes) {
      const oldest = this.entries.entries().next().value
      if (oldest === undefined) break
      this.evictEntry(oldest[0], oldest[1])
    }
    const normalizedEntry = entry.dbPath === resolvedPath ? entry : { ...entry, dbPath: resolvedPath }
    this.entries.set(key, normalizedEntry)
    this.totalBytes += normalizedEntry.bytes
    if (this.options.countFullLoadOnSet === true) this.touchCounters(resolvedPath).fullLoads += 1
  }

  invalidate(dbPath?: string): void {
    if (dbPath === undefined) {
      const affected = this.options.countInvalidationOnInvalidate === true
        ? new Set([...this.entries.values()].map(entry => entry.dbPath))
        : undefined
      this.entries.clear()
      this.totalBytes = 0
      if (affected !== undefined) {
        for (const path of affected) this.touchCounters(path).fullInvalidations += 1
      }
      return
    }
    const resolvedPath = canonicalDbPathKey(dbPath)
    let cleared = 0
    for (const [key, entry] of [...this.entries.entries()]) {
      if (entry.dbPath !== resolvedPath) continue
      this.evictEntry(key, entry)
      cleared += 1
    }
    if (this.options.countInvalidationOnInvalidate === true && cleared > 0) {
      this.touchCounters(resolvedPath).fullInvalidations += 1
    }
  }

  removeDoc(
    dbPath: string, docId: string, currentDataVersion?: number,
    nextMutationSeq?: number, onVersionMismatch?: (resolvedPath: string) => void,
  ): void {
    const resolvedPath = canonicalDbPathKey(dbPath)
    let removedAny = false
    for (const [key, entry] of [...this.entries.entries()]) {
      if (entry.dbPath !== resolvedPath) continue
      if (currentDataVersion !== undefined && entry.dataVersion !== currentDataVersion) {
        if (onVersionMismatch !== undefined) onVersionMismatch(resolvedPath)
        else this.invalidate(resolvedPath)
        return
      }
      if (nextMutationSeq !== undefined) entry.mutationSeq = nextMutationSeq
      const block = entry.docs.get(docId)
      if (block === undefined) continue
      entry.docs.delete(docId)
      entry.count = Math.max(0, entry.count - block.count)
      entry.bytes = Math.max(0, entry.bytes - block.bytes)
      this.totalBytes = Math.max(0, this.totalBytes - block.bytes)
      if (entry.count <= 0 || entry.docs.size === 0) this.entries.delete(key)
      removedAny = true
    }
    if (removedAny) this.touchCounters(resolvedPath).incrementalRemovals += 1
  }

  upsertDoc(params: DocBlockUpsertParams<TBlock>): void {
    const resolvedPath = canonicalDbPathKey(params.dbPath)
    const dbEntries = [...this.entries.entries()].filter(([, entry]) => entry.dbPath === resolvedPath)
    if (dbEntries.length === 0) return

    const matchingEntries = params.validSegments && dbEntries.every(([, entry]) =>
      entry.modelKey === params.modelKey
      && entry.dimensions === params.dimensions
      && (params.currentDataVersion === undefined || entry.dataVersion === params.currentDataVersion))
    const targetKey = this.keyOf(resolvedPath, params.modelKey, params.dimensions)
    const targetEntry = matchingEntries ? this.entries.get(targetKey) : undefined
    if (targetEntry === undefined) {
      if (params.onMismatch !== undefined) params.onMismatch(resolvedPath)
      else this.invalidate(resolvedPath)
      return
    }

    const newBlock = params.buildBlock()
    const previousBlock = targetEntry.docs.get(params.docId)
    const prevBytes = previousBlock?.bytes ?? 0
    const nextEntryBytes = targetEntry.bytes - prevBytes + newBlock.bytes
    if (nextEntryBytes > this.options.maxBytes) {
      this.evictEntry(targetKey, targetEntry)
      this.touchCounters(resolvedPath).fullInvalidations += 1
      return
    }

    targetEntry.docs.set(params.docId, newBlock)
    targetEntry.count = targetEntry.count - (previousBlock?.count ?? 0) + newBlock.count
    targetEntry.bytes = nextEntryBytes
    if (params.currentDataVersion !== undefined) targetEntry.dataVersion = params.currentDataVersion
    if (params.nextMutationSeq !== undefined) targetEntry.mutationSeq = params.nextMutationSeq
    this.totalBytes = Math.max(0, this.totalBytes - prevBytes + newBlock.bytes)
    this.entries.delete(targetKey)
    this.entries.set(targetKey, targetEntry)
    this.trimToBudget(targetKey)
    this.touchCounters(resolvedPath).incrementalUpdates += 1
  }

  entrySummary(dbPath?: string): { readonly entries: number; readonly totalBytes: number } {
    if (dbPath === undefined) return { entries: this.entries.size, totalBytes: this.totalBytes }
    const resolvedPath = canonicalDbPathKey(dbPath)
    let entries = 0, totalBytes = 0
    for (const entry of this.entries.values()) {
      if (entry.dbPath !== resolvedPath) continue
      entries += 1; totalBytes += entry.bytes
    }
    return { entries, totalBytes }
  }

  aggregateStats(
    dbPath: string | undefined,
    mergeExtra?: (acc: TCounters, item: TCounters) => void,
  ): {
    readonly entries: number
    readonly docCount: number
    readonly vectorCount: number
    readonly totalBytes: number
    readonly counters: TCounters
  } {
    const targetPath = dbPath === undefined ? undefined : canonicalDbPathKey(dbPath)
    let entries = 0, docCount = 0, vectorCount = 0, totalBytes = 0
    for (const entry of this.entries.values()) {
      if (targetPath !== undefined && entry.dbPath !== targetPath) continue
      entries += 1; docCount += entry.docs.size; vectorCount += entry.count; totalBytes += entry.bytes
    }
    const totals = this.options.createCounters()
    for (const [path, item] of this.counters) {
      if (targetPath !== undefined && path !== targetPath) continue
      totals.fullLoads += item.fullLoads; totals.cacheHits += item.cacheHits
      totals.incrementalUpdates += item.incrementalUpdates; totals.incrementalRemovals += item.incrementalRemovals
      totals.fullInvalidations += item.fullInvalidations
      mergeExtra?.(totals, item)
    }
    return { entries, docCount, vectorCount, totalBytes, counters: totals }
  }
}
