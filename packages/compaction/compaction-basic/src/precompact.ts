/**
 * Dual-watermark asynchronous background pre-compaction cache and deterministic
 * surface-span keying.
 *
 * @module @deepseek-ai/dsh-compaction-basic/precompact
 */

import { createHash } from 'node:crypto'
import type { ContentBlock, Message, ToolSchema } from '@deepseek-ai/dsh-llm'
import { deriveEventMessage, type Session, type SessionSeq } from '@deepseek-ai/dsh-session'
import type { CompactionFoldMode } from './agent-fold.ts'
import type { SummaryResult } from './summarizer.ts'

/** Default idle retention in milliseconds for ready background pre-compaction summaries. */
export const DEFAULT_PRECOMPACT_TTL_MS = 300_000

/** Deterministic cache key identifying one immutable surface span, routed model target, and tool catalog. */
export interface PreCompactionKey {
  /** Inclusive first surface-node seq in the pre-compacted span. */
  readonly start: SessionSeq
  /** Inclusive last surface-node seq in the pre-compacted span. */
  readonly end: SessionSeq
  /** Monotonic surface replacement generation when pre-compaction was keyed. */
  readonly replaceGeneration: number
  /** Canonical routed `provider/model` target identifier. */
  readonly targetKey: string
  /** Deterministic SHA-256 hex digest over exact seqs, message roles/block types, and content digests in `[start, end]`. */
  readonly rangeDigest: string
  /** Deterministic SHA-256 hex digest over the latest `request/header` tool catalog, or `'no-tools'` when absent. */
  readonly toolsDigest: string
  /** Fold granularity mode (`'deep'` vs `'granular'`) that produced this pre-compacted summary. */
  readonly foldMode: CompactionFoldMode
}

/** Options configuring {@link PreCompactionCache}. */
export interface PreCompactionCacheOptions {
  /** Idle TTL in milliseconds for ready summaries before automatic eviction; `0` disables TTL timers. Defaults to `300000`. */
  readonly ttlMs?: number
}

type PreCompactionOutcome =
  | { readonly ok: true; readonly result: SummaryResult }
  | { readonly ok: false; readonly error: unknown }

type PreCompactionStatus = 'pending' | 'ready' | 'consumed' | 'invalidated'

interface PreCompactionEntry {
  readonly key: PreCompactionKey
  readonly controller: AbortController
  readonly outcome: Promise<PreCompactionOutcome>
  status: PreCompactionStatus
  result?: SummaryResult | undefined
  ttlTimer?: ReturnType<typeof setTimeout> | undefined
  verifiedContentGeneration?: number | undefined
}

const toolsDigestCache = new WeakMap<readonly ToolSchema[], string>()

function contentDigest(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function blockSignature(block: ContentBlock): string {
  switch (block.type) {
    case 'text':
      return `text:${String(block.text.length)}:${contentDigest(block.text)}`
    case 'reasoning':
      return `reasoning:${String(block.text.length)}:${contentDigest(block.text)}`
    case 'image':
      return `image:${block.attachment.attachmentId}:${block.offloaded === true ? '1' : '0'}`
    case 'file':
      return `file:${block.attachment.attachmentId}:${String(block.attachment.bytes)}`
    case 'tool-call':
      return `tool-call:${block.name}:${String(block.arguments.length)}:${contentDigest(block.arguments)}`
    case 'tool-addition':
      return `tool-addition:${block.toolName}`
    case 'tool-removal':
      return `tool-removal:${block.toolName}`
    default: {
      const other: { readonly type: string } = block
      return `other:${other.type}:${contentDigest(stableJsonStringify(other))}`
    }
  }
}

function readEntryStatus(entry: PreCompactionEntry): PreCompactionStatus {
  return entry.status
}

async function awaitOutcomeWithSignal(
  outcome: Promise<PreCompactionOutcome>,
  signal: AbortSignal | undefined,
  onAbort: () => void,
): Promise<PreCompactionOutcome> {
  if (signal === undefined) return outcome
  signal.throwIfAborted()
  const settled = await new Promise<PreCompactionOutcome | null>((resolve) => {
    const handleAbort = (): void => {
      onAbort()
      resolve(null)
    }
    signal.addEventListener('abort', handleAbort, { once: true })
    void outcome.then((value) => {
      signal.removeEventListener('abort', handleAbort)
      resolve(value)
    })
  })
  if (settled === null) {
    signal.throwIfAborted()
    throw new Error('pre-compaction aborted')
  }
  return settled
}

function messageSignature(message: Message): string {
  const blocks = message.content.map(blockSignature).join(',')
  return `${message.role}:${blocks}`
}

function isUnknownRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stableJsonStringify(value: unknown): string {
  if (value === undefined) return 'undefined'
  if (Array.isArray(value)) {
    const items: readonly unknown[] = value
    return `[${items.map(item => (item === undefined ? 'null' : stableJsonStringify(item))).join(',')}]`
  }
  if (isUnknownRecord(value)) {
    const keys = Object.keys(value).sort()
    const entries: string[] = []
    for (const key of keys) {
      const entryValue = value[key]
      if (entryValue === undefined) continue
      entries.push(`${JSON.stringify(key)}:${stableJsonStringify(entryValue)}`)
    }
    return `{${entries.join(',')}}`
  }
  return JSON.stringify(value)
}

/**
 * Compute a fast deterministic digest over the latest durable `request/header`
 * tool catalog (`name`, `description`, `parameters`, and `deferLoading`), or
 * `'no-tools'` when no tools are configured.
 * @param session - session supplying `requestHeader()`.
 * @returns `'no-tools'` or a deterministic SHA-256 hex digest of the active tools.
 */
export function computeToolsDigest(session: Session): string {
  const tools = session.requestHeader()?.tools
  if (tools === undefined || tools.length === 0) return 'no-tools'
  if (Object.isFrozen(tools)) {
    const cached = toolsDigestCache.get(tools)
    if (cached !== undefined) return cached
  }
  const hash = createHash('sha256')
  for (const tool of tools) {
    hash.update(JSON.stringify(tool.name))
    hash.update('\u0000')
    hash.update(JSON.stringify(tool.description))
    hash.update('\u0000')
    hash.update(tool.deferLoading === true ? '1' : '0')
    hash.update('\u0000')
    hash.update(stableJsonStringify(tool.parameters))
    hash.update('\n')
  }
  const digest = hash.digest('hex')
  if (Object.isFrozen(tools)) {
    toolsDigestCache.set(tools, digest)
  }
  return digest
}

/**
 * Compute a deterministic digest over the exact seqs, message roles, block
 * types, and content digests in `[start, end]` (plus any leading system head).
 * @param session - session supplying the surface events and projection state.
 * @param shadowedSeqs - ordered surface node seqs covering `[start, end]`.
 * @returns deterministic SHA-256 hex digest.
 */
export function computeRangeDigest(
  session: Session,
  shadowedSeqs: readonly SessionSeq[],
): string {
  const hash = createHash('sha256')
  const useSurfaceProjection = session.surface.contentGeneration > 0
  const deriveMessage = (event: ReturnType<Session['eventAt']>): Message | null => {
    if (event === undefined) return null
    return useSurfaceProjection ? session.deriveEventMessage(event) : deriveEventMessage(event)
  }

  const headSeq = session.surface.nodes[0]
  let headMessage: Message | null | undefined
  if (headSeq !== undefined) {
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
    headMessage = deriveMessage(session.eventAt(headSeq))
    if (headMessage !== null && headMessage.role === 'system') {
      hash.update(`head:${String(headSeq)}|${messageSignature(headMessage)}\n`)
    }
  }

  for (const seq of shadowedSeqs) {
    let message: Message | null
    if (seq === headSeq && headMessage !== undefined) {
      message = headMessage
    } else {
      // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
      message = deriveMessage(session.eventAt(seq))
    }
    if (message === null) {
      hash.update(`${String(seq)}|empty\n`)
    } else {
      hash.update(`${String(seq)}|${messageSignature(message)}\n`)
    }
  }

  return hash.digest('hex')
}

/**
 * Build an immutable {@link PreCompactionKey} for one validated surface span, route, and tool catalog.
 * @param session - session supplying `replaceGeneration`, surface messages, and latest `requestHeader()`.
 * @param start - inclusive first surface-node seq.
 * @param end - inclusive last surface-node seq.
 * @param shadowedSeqs - exact surface seqs in `[start, end]`.
 * @param targetKey - canonical `provider/model` route identifier.
 * @returns frozen pre-compaction cache key.
 */
export function buildPreCompactionKey(
  session: Session,
  start: SessionSeq,
  end: SessionSeq,
  shadowedSeqs: readonly SessionSeq[],
  targetKey: string,
  foldMode: CompactionFoldMode = 'deep',
): PreCompactionKey {
  return Object.freeze({
    start,
    end,
    replaceGeneration: session.surface.replaceGeneration,
    targetKey,
    rangeDigest: computeRangeDigest(session, shadowedSeqs),
    toolsDigest: computeToolsDigest(session),
    foldMode,
  })
}

/**
 * Compare two {@link PreCompactionKey} values for exact equality.
 * @param a - first key.
 * @param b - second key.
 * @returns true when every key field matches identically.
 */
export function preCompactionKeysEqual(a: PreCompactionKey, b: PreCompactionKey): boolean {
  return a.start === b.start
    && a.end === b.end
    && a.replaceGeneration === b.replaceGeneration
    && a.targetKey === b.targetKey
    && a.rangeDigest === b.rangeDigest
    && a.toolsDigest === b.toolsDigest
    && a.foldMode === b.foldMode
}

/**
 * Per-session background pre-compaction coordinator holding at most one pending
 * or ready summary per session, with `.unref()` idle expiration timers and
 * deterministic abort/invalidation on drift, session disposal, or plugin teardown.
 */
export class PreCompactionCache {
  private readonly entries = new Map<Session, PreCompactionEntry>()
  private readonly ttlMs: number
  private disposed = false

  /**
   * @param options - optional idle expiration configuration.
   */
  constructor(options: PreCompactionCacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_PRECOMPACT_TTL_MS
  }

  /** Number of sessions currently holding a pending or ready pre-compaction entry. */
  get size(): number {
    return this.entries.size
  }

  /**
   * Whether `session` currently tracks a pending or ready entry.
   * @param session - target session.
   * @returns true if an entry is present.
   */
  has(session: Session): boolean {
    return this.entries.has(session)
  }

  /**
   * Return the cached entry's key for `session`, if any.
   * @param session - target session.
   * @returns the active {@link PreCompactionKey}, or `undefined`.
   */
  peekKey(session: Session): PreCompactionKey | undefined {
    return this.entries.get(session)?.key
  }

  /**
   * Whether a pending or ready entry for `session` already matches `key`.
   * @param session - target session.
   * @param key - expected span and route key.
   * @returns true when a live matching entry exists.
   */
  hasMatching(session: Session, key: PreCompactionKey): boolean {
    const entry = this.entries.get(session)
    if (entry === undefined) return false
    if (entry.status !== 'pending' && entry.status !== 'ready') return false
    return preCompactionKeysEqual(entry.key, key)
  }

  /**
   * Launch a non-blocking background summarization for `(session, key)`.
   * No-ops if an identical pending or ready entry already exists; otherwise
   * aborts any stale entry for `session` and starts detached background work
   * whose rejections are always caught and reported through `onError`.
   * @param session - target session.
   * @param key - deterministic span and route key.
   * @param run - background summarizer receiving a detached `AbortSignal`.
   * @param onError - optional warning callback for non-abort background failures.
   * @returns true when a new background summarization was launched.
   */
  start(
    session: Session,
    key: PreCompactionKey,
    run: (signal: AbortSignal) => Promise<SummaryResult>,
    onError?: (error: unknown) => void,
  ): boolean {
    if (this.disposed) return false
    if (this.hasMatching(session, key)) return false

    this.invalidate(session)

    const controller = new AbortController()
    let outcome: Promise<PreCompactionOutcome>
    try {
      outcome = run(controller.signal).then(
        (result): PreCompactionOutcome => ({ ok: true, result }),
        (error: unknown): PreCompactionOutcome => ({ ok: false, error }),
      )
    } catch (syncError: unknown) {
      outcome = Promise.resolve({ ok: false, error: syncError })
    }

    const entry: PreCompactionEntry = {
      key,
      controller,
      outcome,
      status: 'pending',
    }
    this.entries.set(session, entry)

    void outcome.then((settled) => {
      if (settled.ok) {
        if (
          this.disposed
          || this.entries.get(session) !== entry
          || entry.status !== 'pending'
          || controller.signal.aborted
        ) {
          return
        }
        entry.status = 'ready'
        entry.result = settled.result
        if (this.ttlMs > 0) {
          const timer = setTimeout(() => {
            this.invalidateEntry(session, entry)
          }, this.ttlMs)
          timer.unref()
          entry.ttlTimer = timer
        }
        return
      }

      if (this.entries.get(session) === entry && entry.status === 'pending') {
        entry.status = 'invalidated'
        this.entries.delete(session)
      }
      if (!controller.signal.aborted && !this.disposed) {
        onError?.(settled.error)
      }
    })

    return true
  }

  /**
   * Consume a matching ready or in-flight pre-compacted summary for `(session, key)`.
   * Ready entries return immediately; in-flight entries are awaited raced against
   * `signal` (aborting the background call only if `signal` aborts); mismatched or
   * failed entries are cleanly aborted/discarded and yield `null` so the caller
   * falls back to normal summarization.
   * @param session - target session.
   * @param key - exact span and route key required for consumption.
   * @param signal - optional live compaction cancellation signal.
   * @returns the consumed {@link SummaryResult}, or `null` on miss/fallback.
   */
  async consume(
    session: Session,
    key: PreCompactionKey,
    signal?: AbortSignal,
  ): Promise<SummaryResult | null> {
    const entry = this.entries.get(session)
    if (entry === undefined) return null

    if (!preCompactionKeysEqual(entry.key, key)) {
      this.invalidateEntry(session, entry)
      return null
    }

    if (entry.status === 'ready' && entry.result !== undefined) {
      this.clearTimer(entry)
      entry.status = 'consumed'
      this.entries.delete(session)
      return entry.result
    }

    if (entry.status !== 'pending') {
      this.invalidateEntry(session, entry)
      return null
    }

    if (signal?.aborted === true) {
      this.invalidateEntry(session, entry)
      signal.throwIfAborted()
    }

    const outcome = await awaitOutcomeWithSignal(
      entry.outcome,
      signal,
      () => { this.invalidateEntry(session, entry) },
    )

    if (this.entries.get(session) === entry) {
      this.clearTimer(entry)
      this.entries.delete(session)
    }

    const postStatus = readEntryStatus(entry)
    if (
      !outcome.ok
      || postStatus === 'invalidated'
      || postStatus === 'consumed'
      || this.disposed
    ) {
      return null
    }

    entry.status = 'consumed'
    return outcome.result
  }

  /**
   * Abort and discard any cached entry for `session`.
   * @param session - target session.
   * @returns true if an entry existed and was removed.
   */
  invalidate(session: Session): boolean {
    const entry = this.entries.get(session)
    if (entry === undefined) return false
    this.invalidateEntry(session, entry)
    return true
  }

  /**
   * Abort and discard the cached entry for `session` only when the surface
   * replacement generation, routed target, tool catalog digest, span presence,
   * or span digest has drifted since the entry was keyed.
   * @param session - target session.
   * @param currentTargetKey - optional current `provider/model` route identifier.
   * @returns true if a superseded entry was invalidated.
   */
  invalidateIfSuperseded(session: Session, currentTargetKey?: string): boolean {
    const entry = this.entries.get(session)
    if (entry === undefined) return false

    if (session.surface.replaceGeneration !== entry.key.replaceGeneration) {
      this.invalidateEntry(session, entry)
      return true
    }
    if (currentTargetKey !== undefined && currentTargetKey !== entry.key.targetKey) {
      this.invalidateEntry(session, entry)
      return true
    }
    if (computeToolsDigest(session) !== entry.key.toolsDigest) {
      this.invalidateEntry(session, entry)
      return true
    }

    const nodes = session.surface.nodes
    const startIdx = nodes.indexOf(entry.key.start)
    const endIdx = nodes.indexOf(entry.key.end)
    if (startIdx === -1 || endIdx === -1 || startIdx > endIdx) {
      this.invalidateEntry(session, entry)
      return true
    }

    const currentContentGeneration = session.surface.contentGeneration
    if (entry.verifiedContentGeneration === currentContentGeneration) {
      return false
    }

    const currentDigest = computeRangeDigest(session, nodes.slice(startIdx, endIdx + 1))
    if (currentDigest !== entry.key.rangeDigest) {
      this.invalidateEntry(session, entry)
      return true
    }
    entry.verifiedContentGeneration = currentContentGeneration
    return false
  }

  /** Abort all in-flight background work, clear all timers, and disable future starts. */
  dispose(): void {
    this.disposed = true
    for (const [session, entry] of [...this.entries]) {
      this.invalidateEntry(session, entry)
    }
    this.entries.clear()
  }

  private invalidateEntry(session: Session, entry: PreCompactionEntry): void {
    this.clearTimer(entry)
    if (this.entries.get(session) === entry) {
      this.entries.delete(session)
    }
    if (entry.status !== 'invalidated' && entry.status !== 'consumed') {
      entry.status = 'invalidated'
    }
    if (!entry.controller.signal.aborted) {
      entry.controller.abort()
    }
  }

  private clearTimer(entry: PreCompactionEntry): void {
    if (entry.ttlTimer !== undefined) {
      clearTimeout(entry.ttlTimer)
      entry.ttlTimer = undefined
    }
  }
}
