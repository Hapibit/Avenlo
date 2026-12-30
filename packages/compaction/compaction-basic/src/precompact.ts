/**
 * Dual-watermark asynchronous background pre-compaction cache and deterministic
 * surface-span keying (Contract 3).
 *
 * Key dimensions include: `answeredRoute`, `omittedSeqs`, `toolResultLimits`,
 * `quoteTokens`, plus region/route/tools/fold/focus identity. Volatile
 * `checkpointLimitTokens` is intentionally excluded from the bare-summary key
 * because it fluctuates with every tail message and never affects bare summary
 * generation. Caches ONLY the bare summary text string (+ call audit metadata);
 * consumers ALWAYS re-run `frameSummary` and `checkpointLimitTokens` validation
 * on cache hit.
 *
 * @module @deepseek-ai/dsh-compaction-basic/precompact
 */

import { createHash } from 'node:crypto'
import type { ContentBlock, Message, TokenUsage, ToolSchema } from '@deepseek-ai/dsh-llm'
import type { Session, SessionSeq } from '@deepseek-ai/dsh-session'
import { isDeepFrozen } from '@deepseek-ai/dsh-util-values'
import type { CompactionFoldMode } from './agent-fold.ts'
import type { AnsweredRoute } from './answered-route.ts'
import type { SummaryResult } from './summarizer.ts'
import type { ToolResultLimits } from './types.ts'

/** Default idle retention in milliseconds for ready background pre-compaction summaries. */
export const DEFAULT_PRECOMPACT_TTL_MS = 300_000

/** Minimum newly compactable surface nodes beyond a ready cached prefix before background refresh. */
export const MIN_PRECOMPACT_REFRESH_NODES = 6

/** Minimum token-advance fraction of `thresholdTokens` before refreshing a ready cached prefix. */
export const PRECOMPACT_REFRESH_TOKEN_RATIO = 0.15

/** Upper clamp (tokens) on the ready-prefix refresh advance cooldown. */
export const MAX_PRECOMPACT_REFRESH_TOKENS = 16_384

/** Lower clamp (tokens) on the ready-prefix refresh advance cooldown. */
export const MIN_PRECOMPACT_REFRESH_TOKENS = 128

/**
 * Deterministic cache key identifying one immutable surface span, routed model target,
 * answered route, tool catalog, summary omission/shortening parameters, quote budget,
 * fold mode, and focus instruction.
 */
export interface PreCompactionKey {
  /** Inclusive first surface-node seq in the pre-compacted span. */
  readonly start: SessionSeq
  /** Inclusive last surface-node seq in the pre-compacted span. */
  readonly end: SessionSeq
  /** Monotonic surface replacement generation when pre-compaction was keyed. */
  readonly replaceGeneration: number
  /** Canonical routed `provider/model` target identifier. */
  readonly targetKey: string
  /** Canonical `provider/model` of the auxiliary model that generated this summary, or `''` when unspecified. */
  readonly auxRouteKey: string
  /** Canonical `provider/model` of `answeredRoute`, or `''` before any assistant reply. */
  readonly answeredRouteKey: string
  /** Deterministic SHA-256 hex digest over exact seqs, message roles/block types, and content digests in `[start, end]`. */
  readonly rangeDigest: string
  /** Deterministic SHA-256 hex digest over the latest `request/header` tool catalog, or `'no-tools'` when absent. */
  readonly toolsDigest: string
  /** Canonical comma-separated list of `omittedSeqs` (or `''` when none omitted). */
  readonly omittedSeqsKey: string
  /** Canonical `threshold:head:tail` string for `toolResultLimits` (or `'none'` when uncut). */
  readonly toolResultLimitsKey: string
  /** Effective recent-dialogue quote budget in tokens (`0` when disabled or under AgentFold). */
  readonly quoteTokens: number
  /** Fold granularity mode (`'deep'` vs `'granular'`) that produced this pre-compacted summary. */
  readonly foldMode: CompactionFoldMode
  /** Trimmed user compaction focus directive (`''` when none). */
  readonly focusInstruction: string
}

/** Input fields used to construct a {@link PreCompactionKey}. */
export interface BuildPreCompactionKeyParams {
  readonly session: Session
  readonly start: SessionSeq
  readonly end: SessionSeq
  readonly shadowedSeqs: readonly SessionSeq[]
  readonly targetKey: string
  readonly auxRouteKey?: string | undefined
  readonly answeredRoute: AnsweredRoute
  readonly omittedSeqs?: readonly SessionSeq[] | undefined
  readonly toolResultLimits?: ToolResultLimits | undefined
  readonly quoteTokens: number
  readonly foldMode?: CompactionFoldMode | undefined
  readonly focusInstruction?: string | undefined
}

/** Read-only snapshot of an active (`pending` or `ready`) cached entry for prefix inspection. */
export interface PreCompactionEntrySnapshot {
  readonly key: PreCompactionKey
  readonly status: 'pending' | 'ready'
  readonly result?: CachedBareSummary
}

/** Non-span Contract 3 dimensions that must match for a cached prefix to remain compatible. */
export interface PreCompactionPrefixMatchCriteria {
  readonly start: SessionSeq
  readonly replaceGeneration: number
  readonly targetKey: string
  readonly auxRouteKey?: string | undefined
  readonly answeredRouteKey: string
  readonly toolsDigest: string
  readonly omittedSeqsKey: string
  readonly toolResultLimitsKey: string
  readonly quoteTokens: number
  readonly foldMode: CompactionFoldMode
  readonly focusInstruction: string
}

/**
 * Bare unframed summary cached by {@link PreCompactionCache}.
 * Never holds framed `<compacted-summary>`, `<recent-messages>`, or a `UserMessage` —
 * callers ALWAYS re-run `frameSummary` and `checkpointLimitTokens` validation on hit.
 */
export interface CachedBareSummary {
  /** Bare unframed summary text string. */
  readonly summaryText: string
  readonly provider: string
  readonly model: string
  readonly maxTokens?: number
  readonly usage?: TokenUsage
  readonly rawOutput?: ContentBlock[]
  readonly llmStreamCall?: true
}

/** Options configuring {@link PreCompactionCache}. */
export interface PreCompactionCacheOptions {
  /** Idle TTL in milliseconds for ready summaries before automatic eviction; `0` disables TTL timers. Defaults to `300000`. */
  readonly ttlMs?: number
}

type PreCompactionOutcome =
  | { readonly ok: true; readonly result: CachedBareSummary }
  | { readonly ok: false; readonly error: unknown }

type PreCompactionStatus = 'pending' | 'ready' | 'consumed' | 'invalidated'

interface PreCompactionEntry {
  readonly key: PreCompactionKey
  readonly controller: AbortController
  readonly outcome: Promise<PreCompactionOutcome>
  status: PreCompactionStatus
  result?: CachedBareSummary | undefined
  ttlTimer?: ReturnType<typeof setTimeout> | undefined
  verifiedContentGeneration?: number | undefined
}

interface VerifiedSpanStamp {
  readonly session: Session
  readonly contentGeneration: number
  readonly replaceGeneration: number
}

const toolsDigestCache = new WeakMap<readonly ToolSchema[], string>()
const verifiedSpanStamps = new WeakMap<PreCompactionKey, VerifiedSpanStamp>()

/**
 * Format an {@link AnsweredRoute} into its canonical cache-key segment.
 * @param answeredRoute - latest answered provider/model route, or `null` before any reply.
 * @returns canonical `provider/model` key segment, or `''` when `answeredRoute` is `null`.
 */
export function formatAnsweredRouteKey(answeredRoute: AnsweredRoute): string {
  if (answeredRoute === null) return ''
  return `${answeredRoute.provider}/${answeredRoute.model}`
}

/**
 * Format `omittedSeqs` into its canonical cache-key segment.
 * @param omittedSeqs - optional ordered sequence numbers omitted from summarization input.
 * @returns comma-separated sequence numbers, or `''` when none are omitted.
 */
export function formatOmittedSeqsKey(omittedSeqs: readonly SessionSeq[] | undefined): string {
  if (omittedSeqs === undefined || omittedSeqs.length === 0) return ''
  return omittedSeqs.map(seq => String(seq)).join(',')
}

/**
 * Format optional `toolResultLimits` into its canonical cache-key segment.
 * @param limits - optional tool-result shortening budgets applied to summarization input.
 * @returns canonical `threshold:head:tail` key segment, or `'none'` when uncut.
 */
export function formatToolResultLimitsKey(limits: ToolResultLimits | undefined): string {
  if (limits === undefined) return 'none'
  return `${String(limits.thresholdChars)}:${String(limits.headChars)}:${String(limits.tailChars)}`
}

/**
 * Extract ONLY the bare unframed summary text (plus call audit fields) from a {@link SummaryResult}
 * for cache storage.
 * @param result - raw summarizer output before framing.
 * @returns immutable bare summary record suitable for caching.
 */
export function toCachedBareSummary(result: SummaryResult): CachedBareSummary {
  const summaryText = result.summary
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map(block => block.text)
    .join('\n')
  if (summaryText.trim().length === 0) {
    throw /* plain-error: cache invariant matching summarizeWithLlm empty-summary guard. */ new Error(
      'pre-compaction cache: cannot cache an empty bare summary',
    )
  }
  return Object.freeze({
    summaryText,
    provider: result.provider,
    model: result.model,
    ...(result.maxTokens === undefined ? {} : { maxTokens: result.maxTokens }),
    ...(result.usage === undefined ? {} : { usage: result.usage }),
    ...(result.rawOutput === undefined ? {} : { rawOutput: result.rawOutput }),
    ...(result.llmStreamCall === true ? { llmStreamCall: true as const } : {}),
  })
}

/**
 * Reconstruct a bare {@link SummaryResult} from a cached {@link CachedBareSummary} so
 * callers always pass it through `frameSummary` and `checkpointLimitTokens` validation.
 * @param cached - bare cached summary entry.
 * @returns unframed {@link SummaryResult}.
 */
export function fromCachedBareSummary(cached: CachedBareSummary): SummaryResult {
  const summary: ContentBlock[] = [{ type: 'text', text: cached.summaryText }]
  if (cached.llmStreamCall === true && cached.rawOutput !== undefined) {
    return {
      summary,
      rawOutput: cached.rawOutput,
      llmStreamCall: true,
      provider: cached.provider,
      model: cached.model,
      ...(cached.maxTokens === undefined ? {} : { maxTokens: cached.maxTokens }),
      ...(cached.usage === undefined ? {} : { usage: cached.usage }),
    }
  }
  return {
    summary,
    ...(cached.rawOutput === undefined ? {} : { rawOutput: cached.rawOutput }),
    provider: cached.provider,
    model: cached.model,
    ...(cached.maxTokens === undefined ? {} : { maxTokens: cached.maxTokens }),
    ...(cached.usage === undefined ? {} : { usage: cached.usage }),
  }
}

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
    throw /* plain-error: unreachable post-abort fallback matching throwIfAborted. */ new Error(
      'pre-compaction aborted',
    )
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
  const cacheable = isDeepFrozen(tools)
  if (cacheable) {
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
  if (cacheable) {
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
  const deriveMessage = (event: ReturnType<Session['eventAt']>): Message | null => {
    if (event === undefined) return null
    return session.deriveEventMessage(event)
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

function matchesSurfaceSpan(
  nodes: readonly SessionSeq[],
  start: SessionSeq,
  end: SessionSeq,
  shadowedSeqs: readonly SessionSeq[],
): boolean {
  const startIdx = nodes.indexOf(start)
  const endIdx = nodes.indexOf(end)
  if (startIdx === -1 || endIdx === -1 || startIdx > endIdx) return false
  if (shadowedSeqs.length !== endIdx - startIdx + 1) return false
  for (let i = 0; i < shadowedSeqs.length; i += 1) {
    if (shadowedSeqs[i] !== nodes[startIdx + i]) return false
  }
  return true
}

/**
 * Build an immutable {@link PreCompactionKey} covering all bare-summary Contract 3
 * dimensions: span, generation, routed target, `answeredRoute`, content digest,
 * tool catalog, `omittedSeqs`, `toolResultLimits`, `quoteTokens`, `foldMode`, and
 * `focusInstruction` (excluding volatile `checkpointLimitTokens`).
 * @param params - key inputs.
 * @returns frozen pre-compaction cache key.
 */
export function buildPreCompactionKey(params: BuildPreCompactionKeyParams): PreCompactionKey {
  const {
    session,
    start,
    end,
    shadowedSeqs,
    targetKey,
    auxRouteKey = '',
    answeredRoute,
    omittedSeqs,
    toolResultLimits,
    quoteTokens,
    foldMode = 'deep',
    focusInstruction = '',
  } = params
  const { nodes, replaceGeneration, contentGeneration } = session.surface
  const hasVerifiedSurfaceSpan = matchesSurfaceSpan(nodes, start, end, shadowedSeqs)
  const key: PreCompactionKey = Object.freeze({
    start,
    end,
    replaceGeneration,
    targetKey,
    auxRouteKey,
    answeredRouteKey: formatAnsweredRouteKey(answeredRoute),
    rangeDigest: computeRangeDigest(session, shadowedSeqs),
    toolsDigest: computeToolsDigest(session),
    omittedSeqsKey: formatOmittedSeqsKey(omittedSeqs),
    toolResultLimitsKey: formatToolResultLimitsKey(toolResultLimits),
    quoteTokens,
    foldMode,
    focusInstruction: focusInstruction.trim(),
  })
  if (hasVerifiedSurfaceSpan) {
    verifiedSpanStamps.set(key, {
      session,
      contentGeneration,
      replaceGeneration,
    })
  }
  return key
}

/**
 * Compare two {@link PreCompactionKey} values for exact equality across every
 * bare-summary Contract 3 field (decoupled from volatile `checkpointLimitTokens`).
 * @param a - first key.
 * @param b - second key.
 * @returns true when every key field matches identically.
 */
export function preCompactionKeysEqual(a: PreCompactionKey, b: PreCompactionKey): boolean {
  return a.start === b.start
    && a.end === b.end
    && a.replaceGeneration === b.replaceGeneration
    && a.targetKey === b.targetKey
    && a.auxRouteKey === b.auxRouteKey
    && a.answeredRouteKey === b.answeredRouteKey
    && a.rangeDigest === b.rangeDigest
    && a.toolsDigest === b.toolsDigest
    && a.omittedSeqsKey === b.omittedSeqsKey
    && a.toolResultLimitsKey === b.toolResultLimitsKey
    && a.quoteTokens === b.quoteTokens
    && a.foldMode === b.foldMode
    && a.focusInstruction === b.focusInstruction
}

/**
 * Verify that `cached` matches every non-span dimension in `criteria` and covers
 * a valid contiguous prefix `[criteria.start, cached.end]` within
 * `[criteria.start, targetEnd]` on `nodes`.
 * @param nodes - authoritative current session surface nodes.
 * @param cached - active cached key to evaluate as a reusable prefix.
 * @param targetEnd - inclusive end seq of the current target compactable range.
 * @param criteria - required non-span key dimensions.
 * @returns surface index positions on match, or `null` when incompatible.
 */
export function matchPreCompactionPrefixSpan(
  nodes: readonly SessionSeq[],
  cached: PreCompactionKey,
  targetEnd: SessionSeq,
  criteria: PreCompactionPrefixMatchCriteria,
): { readonly startIdx: number; readonly cachedEndIdx: number; readonly targetEndIdx: number } | null {
  if (
    cached.start !== criteria.start
    || cached.replaceGeneration !== criteria.replaceGeneration
    || cached.targetKey !== criteria.targetKey
    || cached.auxRouteKey !== (criteria.auxRouteKey ?? '')
    || cached.answeredRouteKey !== criteria.answeredRouteKey
    || cached.toolsDigest !== criteria.toolsDigest
    || cached.omittedSeqsKey !== criteria.omittedSeqsKey
    || cached.toolResultLimitsKey !== criteria.toolResultLimitsKey
    || cached.quoteTokens !== criteria.quoteTokens
    || cached.foldMode !== criteria.foldMode
    || cached.focusInstruction !== criteria.focusInstruction
  ) {
    return null
  }
  const startIdx = nodes.indexOf(cached.start)
  const cachedEndIdx = nodes.indexOf(cached.end)
  const targetEndIdx = nodes.indexOf(targetEnd)
  if (
    startIdx === -1
    || cachedEndIdx === -1
    || targetEndIdx === -1
    || startIdx > cachedEndIdx
    || cachedEndIdx > targetEndIdx
  ) {
    return null
  }
  return { startIdx, cachedEndIdx, targetEndIdx }
}

/**
 * Per-session background pre-compaction coordinator holding at most one pending
 * or ready bare summary per session, with `.unref()` idle expiration timers and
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
   * Inspect an active (`pending` or `ready`) entry for `session` without consuming it.
   * @param session - target session.
   * @returns read-only entry snapshot, or `undefined` when no live entry exists.
   */
  inspect(session: Session): PreCompactionEntrySnapshot | undefined {
    const entry = this.entries.get(session)
    if (entry === undefined || (entry.status !== 'pending' && entry.status !== 'ready')) {
      return undefined
    }
    return {
      key: entry.key,
      status: entry.status,
      ...(entry.result === undefined ? {} : { result: entry.result }),
    }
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
   * Extracts and caches ONLY the bare summary text string via {@link toCachedBareSummary}.
   * @param session - target session.
   * @param key - deterministic Contract 3 key.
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
        (result): PreCompactionOutcome => ({ ok: true, result: toCachedBareSummary(result) }),
        (error: unknown): PreCompactionOutcome => ({ ok: false, error }),
      )
    } catch (syncError: unknown) {
      outcome = Promise.resolve({ ok: false, error: syncError })
    }

    const stamp = verifiedSpanStamps.get(key)
    const verifiedContentGeneration = stamp !== undefined
      && stamp.session === session
      && stamp.contentGeneration === session.surface.contentGeneration
      && stamp.replaceGeneration === session.surface.replaceGeneration
      && key.replaceGeneration === session.surface.replaceGeneration
      ? stamp.contentGeneration
      : undefined
    const entry: PreCompactionEntry = {
      key,
      controller,
      outcome,
      status: 'pending',
      verifiedContentGeneration,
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
   * Consume a matching ready or in-flight bare summary for `(session, key)`.
   * Callers MUST ALWAYS re-run `frameSummary` and `checkpointLimitTokens` validation
   * on the returned {@link CachedBareSummary}.
   * @param session - target session.
   * @param key - exact Contract 3 key required for consumption.
   * @param signal - optional live compaction cancellation signal.
   * @returns the bare cached summary, or `null` on miss/fallback.
   */
  async consume(
    session: Session,
    key: PreCompactionKey,
    signal?: AbortSignal,
  ): Promise<CachedBareSummary | null> {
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
   * replacement generation, routed target, answered route, tool catalog digest,
   * span presence, or span digest has drifted since the entry was keyed.
   * @param session - target session.
   * @param currentTargetKey - optional current `provider/model` route identifier.
   * @param currentAnsweredRoute - optional current `answeredRoute` to compare.
   * @returns true if a superseded entry was invalidated.
   */
  invalidateIfSuperseded(
    session: Session,
    currentTargetKey?: string,
    currentAnsweredRoute?: AnsweredRoute,
  ): boolean {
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
    if (
      currentAnsweredRoute !== undefined
      && formatAnsweredRouteKey(currentAnsweredRoute) !== entry.key.answeredRouteKey
    ) {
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
    if (
      entry.verifiedContentGeneration !== undefined
      && entry.verifiedContentGeneration === currentContentGeneration
    ) {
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

  /** Abort and clear every active cached entry without permanently disposing the cache. */
  invalidateAll(): void {
    for (const [session, entry] of [...this.entries]) {
      this.invalidateEntry(session, entry)
    }
    this.entries.clear()
  }

  /** Abort all in-flight background work, clear all timers, and disable future starts. */
  dispose(): void {
    this.disposed = true
    this.invalidateAll()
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
