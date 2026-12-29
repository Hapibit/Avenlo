/**
 * Session-event token extractor and bounded, cursor-idempotent historical backfill reader
 * over public `ctx.sessionPersistence` handles (zero edits to `packages/core/*`).
 */
import type { Context } from '@deepseek-ai/cordis'
import { lastAssistantStreamChunk } from '@deepseek-ai/dsh-llm/assistant-stream'
import type { TokenUsage } from '@deepseek-ai/dsh-llm/types'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import { isRecord } from './record-guard.ts'
import type { SequencedTokenUsageSample, TokenUsageStore } from './token-usage-store.ts'
import { normalizeTokenUsageSample } from './token-usage-types.ts'

interface SessionPersistenceReadHandlePort {
  readonly inheritedEventCount?: number
  read(
    offset?: number,
    length?: number,
    options?: { readonly signal?: AbortSignal },
  ): Promise<{ readonly events: readonly SessionEvent[] }>
  close(): Promise<void>
}

interface SessionPersistenceSnapshotLike {
  readonly header?: {
    readonly id?: string
    readonly createdAt?: number
    readonly updatedAt?: number
  } | undefined
  readonly formatStatus?: string | undefined
  readonly revision?: string | undefined
}

interface SessionPersistencePort {
  list(options?: { readonly signal?: AbortSignal }): Promise<readonly SessionPersistenceSnapshotLike[]>
  stat?(id: string, options?: { readonly signal?: AbortSignal }): Promise<{ readonly revision?: string } | null | undefined>
  open(id: string, access: 'read', options?: { readonly signal?: AbortSignal }): Promise<SessionPersistenceReadHandlePort>
}

function isSessionPersistencePort(value: unknown): value is SessionPersistencePort {
  return isRecord(value)
    && typeof value.list === 'function'
    && typeof value.open === 'function'
}

function readSessionPersistencePort(ctx: Context): SessionPersistencePort | undefined {
  const raw: unknown = (ctx as { get(name: string): unknown }).get('sessionPersistence')
  return isSessionPersistencePort(raw) ? raw : undefined
}

function extractUsagePayload(event: SessionEvent): TokenUsage | undefined {
  if (event.type !== 'assistant/message') return undefined
  const data = event.data
  if (data.usage !== undefined) return data.usage
  return lastAssistantStreamChunk(data.stream, 'usage')?.usage
}

/**
 * Extract one normalized `chat` token usage sample from a `SessionEvent`.
 * @param event - Session event to inspect for assistant token usage.
 * @param timezoneOffsetMinutes - Optional caller `Date.getTimezoneOffset()` in minutes for day bucketing.
 * @returns Sequenced usage sample, or `null` for non-assistant events or events without usage data.
 */
export function extractSessionEventTokenSample(
  event: SessionEvent,
  timezoneOffsetMinutes?: number,
): SequencedTokenUsageSample | null {
  if (event.type !== 'assistant/message') return null
  const usage = extractUsagePayload(event)
  if (usage === undefined) return null
  const source = event.data.message.source
  const sample = normalizeTokenUsageSample({
    source: 'chat',
    provider: source.provider,
    model: source.model,
    inputTokens: usage.inputTokens,
    cacheReadTokens: usage.cacheReadTokens,
    cacheWriteTokens: usage.cacheWriteTokens,
    outputTokens: usage.outputTokens,
    reasoningTokens: usage.reasoningTokens,
    totalTokens: usage.totalTokens,
    callCount: 1,
    estimated: false,
    occurredAtMs: event.time,
  }, timezoneOffsetMinutes)
  if (sample === null) return null
  return { seq: event.seq, sample }
}

const READ_CHUNK_SIZE = 512
const MAX_FAILED_REVISIONS = 4096
const FILE_REVISION_PREFIX_RE = /^(\d+:\d+:\d+:\d+:\d+):.+$/u
const FILE_REVISION_MTIME_RE = /^\d+:\d+:\d+:(\d+):\d+(?::.+)?$/u

/**
 * Strip any trailing `:corpusDigest` suffix appended to historical session file revisions
 * (`dev:ino:size:mtimeNs:ctimeNs:<corpusDigest>`) so writes to unrelated sessions do not
 * invalidate unchanged historical session cursors.
 * @param revision - Raw persistence revision string returned by `sessionPersistence.list()` or `stat()`.
 * @returns Stable per-file revision string suitable for cursor comparison and persistence.
 */
export function normalizeBackfillRevision(revision: string): string {
  const match = FILE_REVISION_PREFIX_RE.exec(revision)
  return match?.[1] ?? revision
}

function extractSummaryRecencyNs(summary: SessionPersistenceSnapshotLike | undefined): bigint {
  if (summary === undefined) return 0n
  if (typeof summary.revision === 'string') {
    const match = FILE_REVISION_MTIME_RE.exec(summary.revision)
    if (match?.[1] !== undefined) return BigInt(match[1])
  }
  const updatedAt = summary.header?.updatedAt
  if (typeof updatedAt === 'number' && Number.isFinite(updatedAt) && updatedAt > 0) {
    return BigInt(Math.trunc(updatedAt)) * 1_000_000n
  }
  const createdAt = summary.header?.createdAt
  if (typeof createdAt === 'number' && Number.isFinite(createdAt) && createdAt > 0) {
    return BigInt(Math.trunc(createdAt)) * 1_000_000n
  }
  return 0n
}

function rememberFailedRevision(
  failedRevisions: Map<string, string> | undefined,
  sessionId: string,
  revision: string,
): void {
  if (failedRevisions === undefined || revision.length === 0) return
  if (failedRevisions.size >= MAX_FAILED_REVISIONS && !failedRevisions.has(sessionId)) {
    const oldest = failedRevisions.keys().next()
    if (!oldest.done) failedRevisions.delete(oldest.value)
  }
  failedRevisions.set(sessionId, revision)
}

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve)
  })
}

/** Result of one bounded backfill pass over persisted sessions. */
export interface BackfillPassResult {
  readonly scannedSessions: number
  readonly ingestedEvents: number
  readonly hasMore: boolean
}

/**
 * Incrementally backfill historical persisted sessions into {@link TokenUsageStore}.
 * Batch-loads all cursors up front, normalizes historical `fileRevision:corpusDigest` tokens,
 * scans newest sessions first, skips fork-inherited prefixes (`handle.inheritedEventCount`),
 * remembers corrupt/unsupported revisions, and emits at most one coalesced notification per pass.
 * @param ctx - Cordis context providing the optional `sessionPersistence` service and logger.
 * @param store - Target token usage store to receive ingested session samples.
 * @param options - Optional abort signal, duration budget, failed-revision cache, and notification flag.
 * @returns Counts of scanned sessions, ingested events, and whether more sessions remain.
 */
export async function backfillPersistedSessions(
  ctx: Context,
  store: TokenUsageStore,
  options: {
    readonly signal?: AbortSignal | undefined
    readonly maxDurationMs?: number | undefined
    readonly failedRevisions?: Map<string, string> | undefined
    readonly notify?: boolean | undefined
  } = {},
): Promise<BackfillPassResult> {
  const persistence = readSessionPersistencePort(ctx)
  if (persistence === undefined) {
    return { scannedSessions: 0, ingestedEvents: 0, hasMore: false }
  }
  const signal = options.signal
  if (signal?.aborted) {
    return { scannedSessions: 0, ingestedEvents: 0, hasMore: true }
  }
  let summaries: readonly SessionPersistenceSnapshotLike[]
  try {
    summaries = await persistence.list(signal ? { signal } : undefined)
  } catch (error: unknown) {
    if (!signal?.aborted) {
      ctx.logger.debug('avenlo-token-usage: sessionPersistence.list skipped: %s', error)
    }
    return { scannedSessions: 0, ingestedEvents: 0, hasMore: false }
  }

  // Compute the slice deadline after `persistence.list()` finishes and require >= 1 scanned
  // session before stopping early so slow disks always make guaranteed forward progress.
  const deadlineMs = options.maxDurationMs !== undefined && Number.isFinite(options.maxDurationMs) && options.maxDurationMs > 0
    ? Date.now() + options.maxDurationMs
    : Number.POSITIVE_INFINITY

  const ordered = summaries
    .map((summary, index) => ({ summary, index, recencyNs: extractSummaryRecencyNs(summary) }))
    .sort((a, b) => (b.recencyNs > a.recencyNs ? 1 : b.recencyNs < a.recencyNs ? -1 : a.index - b.index))
  const cursors = store.getAllSessionCursors()
  const failedRevisions = options.failedRevisions

  let scannedSessions = 0
  let ingestedEvents = 0
  let hasMore = false

  for (let i = 0; i < ordered.length; i += 1) {
    if (signal?.aborted) {
      hasMore = true
      break
    }
    const summary = ordered[i]?.summary
    const sessionId = typeof summary?.header?.id === 'string' ? summary.header.id : ''
    if (sessionId.length === 0) continue

    const cursor = cursors.get(sessionId) ?? null
    let rawRevision = typeof summary?.revision === 'string' ? summary.revision : ''
    if (rawRevision.length > 0) {
      const preNormalized = normalizeBackfillRevision(rawRevision)
      if (cursor !== null && normalizeBackfillRevision(cursor.revision) === preNormalized) {
        continue
      }
      if (failedRevisions?.get(sessionId) === preNormalized) {
        continue
      }
    }
    if (scannedSessions > 0 && Date.now() >= deadlineMs) {
      hasMore = true
      break
    }
    if (rawRevision.length === 0 && typeof persistence.stat === 'function') {
      try {
        const stat = await persistence.stat(sessionId, signal ? { signal } : undefined)
        if (stat !== null && stat !== undefined && typeof stat.revision === 'string') {
          rawRevision = stat.revision
        }
      } catch (error: unknown) {
        if (signal?.aborted) {
          hasMore = true
          break
        }
        ctx.logger.debug('avenlo-token-usage: sessionPersistence.stat(%s) skipped: %s', sessionId, error)
      }
    }

    const revision = normalizeBackfillRevision(rawRevision)
    if (cursor !== null && revision.length > 0 && normalizeBackfillRevision(cursor.revision) === revision) {
      continue
    }
    if (revision.length > 0 && failedRevisions?.get(sessionId) === revision) {
      continue
    }
    if (summary?.formatStatus === 'corrupt' || summary?.formatStatus === 'unsupported') {
      rememberFailedRevision(failedRevisions, sessionId, revision)
      continue
    }

    let handle: SessionPersistenceReadHandlePort | undefined
    try {
      handle = await persistence.open(sessionId, 'read', signal ? { signal } : undefined)
      const inherited = typeof handle.inheritedEventCount === 'number' && Number.isSafeInteger(handle.inheritedEventCount) && handle.inheritedEventCount > 0
        ? handle.inheritedEventCount
        : 0
      let offset = Math.max(inherited, (cursor?.lastSeq ?? -1) + 1)
      let maxSeenSeq = Math.max(cursor?.lastSeq ?? -1, inherited - 1)
      const samples: SequencedTokenUsageSample[] = []

      while (!signal?.aborted) {
        const slice = await handle.read(offset, READ_CHUNK_SIZE, signal ? { signal } : undefined)
        if (slice.events.length === 0) break
        for (const ev of slice.events) {
          if (ev.seq > maxSeenSeq) maxSeenSeq = ev.seq
          const extracted = extractSessionEventTokenSample(ev)
          if (extracted !== null) samples.push(extracted)
        }
        offset += slice.events.length
        if (slice.events.length < READ_CHUNK_SIZE) break
      }

      if (!signal?.aborted) {
        const applied = store.recordSessionEvents(sessionId, revision, maxSeenSeq, samples, Date.now(), { notify: false })
        failedRevisions?.delete(sessionId)
        ingestedEvents += applied
        scannedSessions += 1
      }
    } catch (error: unknown) {
      if (signal?.aborted) {
        hasMore = true
        break
      }
      rememberFailedRevision(failedRevisions, sessionId, revision)
      ctx.logger.debug('avenlo-token-usage: backfill session %s skipped: %s', sessionId, error)
    } finally {
      if (handle !== undefined) {
        try {
          await handle.close()
        } catch (closeError: unknown) {
          ctx.logger.debug('avenlo-token-usage: close handle %s skipped: %s', sessionId, closeError)
        }
      }
    }

    if (i % 4 === 3) {
      await yieldEventLoop()
    }
  }

  if (ingestedEvents > 0 && options.notify !== false) {
    store.notifyChanged()
  }
  return { scannedSessions, ingestedEvents, hasMore }
}
