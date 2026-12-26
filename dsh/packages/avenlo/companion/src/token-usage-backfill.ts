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
  readonly header?: { readonly id?: string } | undefined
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
 * Skips sessions whose `revision` already matches the cursor, skips fork-inherited prefixes
 * (`handle.inheritedEventCount`) to avoid double-counting branched sessions, and stops cleanly
 * when `maxDurationMs` expires so UI reads never stall.
 * @param ctx - Cordis context providing the optional `sessionPersistence` service and logger.
 * @param store - Target token usage store to receive ingested session samples.
 * @param options - Optional abort signal and per-pass wall-clock duration budget.
 * @returns Counts of scanned sessions, ingested events, and whether more sessions remain.
 */
export async function backfillPersistedSessions(
  ctx: Context,
  store: TokenUsageStore,
  options: {
    readonly signal?: AbortSignal | undefined
    readonly maxDurationMs?: number | undefined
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
  const deadlineMs = options.maxDurationMs !== undefined && Number.isFinite(options.maxDurationMs) && options.maxDurationMs > 0
    ? Date.now() + options.maxDurationMs
    : Number.POSITIVE_INFINITY

  let summaries: readonly SessionPersistenceSnapshotLike[]
  try {
    summaries = await persistence.list(signal ? { signal } : undefined)
  } catch (error: unknown) {
    if (!signal?.aborted) {
      ctx.logger.debug('avenlo-token-usage: sessionPersistence.list skipped: %s', error)
    }
    return { scannedSessions: 0, ingestedEvents: 0, hasMore: false }
  }

  let scannedSessions = 0
  let ingestedEvents = 0

  for (let i = 0; i < summaries.length; i += 1) {
    if (signal?.aborted || Date.now() >= deadlineMs) {
      return { scannedSessions, ingestedEvents, hasMore: true }
    }
    const summary = summaries[i]
    const sessionId = typeof summary?.header?.id === 'string' ? summary.header.id : ''
    if (sessionId.length === 0) continue

    const cursor = store.getSessionCursor(sessionId)
    let revision = typeof summary?.revision === 'string' ? summary.revision : ''
    if (revision.length === 0 && typeof persistence.stat === 'function') {
      try {
        const stat = await persistence.stat(sessionId, signal ? { signal } : undefined)
        if (stat !== null && stat !== undefined && typeof stat.revision === 'string') {
          revision = stat.revision
        }
      } catch (error: unknown) {
        if (signal?.aborted) return { scannedSessions, ingestedEvents, hasMore: true }
        ctx.logger.debug('avenlo-token-usage: sessionPersistence.stat(%s) skipped: %s', sessionId, error)
      }
    }

    if (cursor !== null && revision.length > 0 && cursor.revision === revision) {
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
        const applied = store.recordSessionEvents(sessionId, revision, maxSeenSeq, samples)
        ingestedEvents += applied
        scannedSessions += 1
      }
    } catch (error: unknown) {
      if (signal?.aborted) return { scannedSessions, ingestedEvents, hasMore: true }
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

  return { scannedSessions, ingestedEvents, hasMore: false }
}
