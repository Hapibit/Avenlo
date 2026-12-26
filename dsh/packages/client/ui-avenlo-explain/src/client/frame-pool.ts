/**
 * Session-scoped and global LRU keep-alive pool for `avenlo_explain_widget` iframes.
 * Preserves interactive DOM/JS state when scrolling within budget and evicts only cold offscreen unpinned frames.
 * @module @deepseek-ai/dsh-client-ui-avenlo-explain/client/frame-pool
 */

/** Maximum concurrently mounted explanation widget iframes per Session before offscreen LRU eviction. */
export const MAX_ACTIVE_FRAMES_PER_SESSION = 4

/** Maximum concurrently mounted explanation widget iframes across all Sessions before offscreen LRU eviction. */
export const MAX_ACTIVE_FRAMES_GLOBAL = 10

/** Tracked lifecycle record for one explanation widget frame inside {@link ExplainFrameLruPool}. */
export interface ExplainFramePoolEntry {
  /** Unique card frame key (`${sessionId}:${callId}`). */
  readonly key: string
  /** Owning Session identifier. */
  readonly sessionId: string
  /** Whether the card currently intersects the conversation viewport preload margin. */
  inViewport: boolean
  /** Whether the frame is pinned against eviction (e.g. expanded fullscreen lab). */
  pinned: boolean
  /** Timestamp (ms) when the frame was most recently activated or observed in viewport. */
  lastActiveAt: number
  /** Whether the pool currently grants this entry a live `<iframe srcDoc>` mount slot. */
  mounted: boolean
  /** Callback invoked synchronously when the pool evicts this entry to sleep state. */
  onEvict: () => void
}

/** Input parameters for {@link ExplainFrameLruPool.touch}. */
export interface ExplainFrameTouchOptions {
  /** Unique card frame key. */
  readonly key: string
  /** Owning Session identifier. */
  readonly sessionId: string
  /** Current viewport intersection flag. */
  readonly inViewport: boolean
  /** Current fullscreen-lab pin flag. */
  readonly pinned: boolean
  /** Eviction callback transitioning the owning card into height-preserved sleep mode. */
  readonly onEvict: () => void
  /** Optional timestamp override in milliseconds for deterministic tests. */
  readonly now?: number
}

/** Partial state update passed to {@link ExplainFrameLruPool.syncState}. */
export interface ExplainFrameSyncPatch {
  /** Updated viewport intersection flag. */
  readonly inViewport?: boolean
  /** Updated fullscreen-lab pin flag. */
  readonly pinned?: boolean
  /** Updated eviction callback reference. */
  readonly onEvict?: () => void
  /** Optional timestamp override in milliseconds for deterministic tests. */
  readonly now?: number
}

interface InternalPoolEntry extends ExplainFramePoolEntry {
  touchOrder: number
}

/**
 * Bounded LRU pool managing active `<iframe srcDoc>` mounts per Session and globally.
 * Never evicts entries that currently have `inViewport === true` or `pinned === true`.
 */
export class ExplainFrameLruPool {
  private readonly entries = new Map<string, InternalPoolEntry>()
  private readonly mountedBySession = new Map<string, number>()
  private mountedGlobalCount = 0
  private seq = 0

  /**
   * @param maxPerSession - Per-session mounted iframe budget (default `4`).
   * @param maxGlobal - Global mounted iframe budget across all sessions (default `10`).
   */
  constructor(
    private readonly maxPerSession: number = MAX_ACTIVE_FRAMES_PER_SESSION,
    private readonly maxGlobal: number = MAX_ACTIVE_FRAMES_GLOBAL,
  ) {}

  private adjustMountedCount(sessionId: string, delta: 1 | -1): void {
    this.mountedGlobalCount = Math.max(0, this.mountedGlobalCount + delta)
    const nextSessionCount = (this.mountedBySession.get(sessionId) ?? 0) + delta
    if (nextSessionCount <= 0) {
      this.mountedBySession.delete(sessionId)
    } else {
      this.mountedBySession.set(sessionId, nextSessionCount)
    }
  }

  /**
   * Activate or refresh a widget frame in the pool and evict cold offscreen unpinned entries if caps are exceeded.
   * @param options - Entry key, session, viewport/pin flags, and eviction callback.
   * @returns `true` once the entry holds a mounted slot.
   */
  touch(options: ExplainFrameTouchOptions): boolean {
    const now = options.now ?? Date.now()
    this.seq += 1
    const existing = this.entries.get(options.key)
    if (existing === undefined) {
      this.entries.set(options.key, {
        key: options.key,
        sessionId: options.sessionId,
        inViewport: options.inViewport,
        pinned: options.pinned,
        lastActiveAt: now,
        mounted: true,
        onEvict: options.onEvict,
        touchOrder: this.seq,
      })
      this.adjustMountedCount(options.sessionId, 1)
    } else {
      if (!existing.mounted) {
        this.adjustMountedCount(existing.sessionId, 1)
      }
      existing.inViewport = options.inViewport
      existing.pinned = options.pinned
      existing.lastActiveAt = now
      existing.mounted = true
      existing.onEvict = options.onEvict
      existing.touchOrder = this.seq
    }
    this.evictOverflow(options.sessionId, options.key)
    return true
  }

  /**
   * Synchronize `inViewport`, `pinned`, or `onEvict` flags on an existing tracked entry.
   * When an entry leaves the viewport or unpins, any deferred over-budget frames are evicted cleanly.
   * @param key - Unique card frame key.
   * @param patch - Updated flags and optional timestamp.
   */
  syncState(key: string, patch: ExplainFrameSyncPatch): void {
    const existing = this.entries.get(key)
    if (existing === undefined) return
    if (patch.onEvict !== undefined) {
      existing.onEvict = patch.onEvict
    }
    const prevProtected = existing.inViewport || existing.pinned
    if (patch.inViewport !== undefined) {
      existing.inViewport = patch.inViewport
    }
    if (patch.pinned !== undefined) {
      existing.pinned = patch.pinned
    }
    const nextProtected = existing.inViewport || existing.pinned
    if (existing.mounted && nextProtected && (patch.inViewport === true || patch.pinned === true)) {
      existing.lastActiveAt = patch.now ?? Date.now()
      this.seq += 1
      existing.touchOrder = this.seq
    }
    if (prevProtected && !nextProtected) {
      this.evictOverflow(existing.sessionId)
    }
  }

  /**
   * Remove a frame entry on card unmount or reset without invoking its sleep eviction callback.
   * @param key - Unique card frame key to release.
   */
  release(key: string): void {
    const existing = this.entries.get(key)
    if (existing !== undefined) {
      if (existing.mounted) this.adjustMountedCount(existing.sessionId, -1)
      this.entries.delete(key)
    }
  }

  /**
   * Remove all tracked entries (for diagnostics and isolated test resets).
   */
  clear(): void {
    this.entries.clear()
    this.mountedBySession.clear()
    this.mountedGlobalCount = 0
    this.seq = 0
  }

  /**
   * Read an immutable snapshot of a tracked entry when present.
   * @param key - Unique card frame key.
   * @returns Tracked entry snapshot, or `undefined` when untracked.
   */
  get(key: string): Readonly<ExplainFramePoolEntry> | undefined {
    return this.entries.get(key)
  }

  /**
   * Check whether a frame key currently holds a mounted slot.
   * @param key - Unique card frame key.
   * @returns `true` if tracked and `mounted === true`.
   */
  isMounted(key: string): boolean {
    return this.entries.get(key)?.mounted === true
  }

  /**
   * Count currently mounted frames globally or within one Session.
   * @param sessionId - Optional Session filter.
   * @returns Number of entries with `mounted === true`.
   */
  activeCount(sessionId?: string): number {
    if (sessionId !== undefined) {
      return this.mountedBySession.get(sessionId) ?? 0
    }
    return this.mountedGlobalCount
  }

  private evictOverflow(sessionId: string, protectedKey?: string): void {
    while ((this.mountedBySession.get(sessionId) ?? 0) > this.maxPerSession) {
      const victim = this.pickOldestEvictable(entry => entry.sessionId === sessionId, protectedKey)
      if (victim === undefined) break
      victim.mounted = false
      this.adjustMountedCount(victim.sessionId, -1)
      victim.onEvict()
    }
    while (this.mountedGlobalCount > this.maxGlobal) {
      const victim = this.pickOldestEvictable(() => true, protectedKey)
      if (victim === undefined) break
      victim.mounted = false
      this.adjustMountedCount(victim.sessionId, -1)
      victim.onEvict()
    }
  }

  private pickOldestEvictable(
    predicate: (entry: InternalPoolEntry) => boolean,
    protectedKey?: string,
  ): InternalPoolEntry | undefined {
    let oldest: InternalPoolEntry | undefined
    for (const entry of this.entries.values()) {
      if (!entry.mounted || entry.inViewport || entry.pinned || entry.key === protectedKey) continue
      if (!predicate(entry)) continue
      if (
        oldest === undefined
        || entry.lastActiveAt < oldest.lastActiveAt
        || (entry.lastActiveAt === oldest.lastActiveAt && entry.touchOrder < oldest.touchOrder)
      ) {
        oldest = entry
      }
    }
    return oldest
  }
}

/** Shared browser singleton keeping up to 4 active frames per Session (10 global). */
export const explainFramePool = new ExplainFrameLruPool()
