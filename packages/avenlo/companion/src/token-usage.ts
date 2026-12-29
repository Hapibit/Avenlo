/**
 * Standalone toggleable Cordis Host plugin (`@deepseek-ai/dsh-avenlo-companion/token-usage`)
 * aggregating local LLM token consumption across Desktop Chat, QQ, Skydive Voice, Video Surf,
 * and Background Companion generation into `avenlo-core.sqlite` with zero outbound telemetry.
 *
 * @module @deepseek-ai/dsh-avenlo-companion/token-usage
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import z from '@deepseek-ai/schemastery'
import { readCoreDbPort } from './service-contracts.ts'
import {
  backfillPersistedSessions,
  extractSessionEventTokenSample,
} from './token-usage-backfill.ts'
import { TokenUsageUiRemote } from './token-usage-remote.ts'
import { TokenUsageStore } from './token-usage-store.ts'
import type {
  TokenUsageDayDetail,
  TokenUsageOverview,
  TokenUsageOverviewQuery,
  TokenUsageRecordInput,
  TokenUsageSourceFilter,
} from './types.ts'

export {
  TOKEN_USAGE_PRICING_VERSION,
  TOKEN_USAGE_SOURCES,
  TOKEN_USAGE_USD_TO_CNY,
  estimateModelReferenceCost,
  formatLocalCalendarDay,
  isTokenUsageSource,
  isValidCalendarDay,
  normalizeTokenUsageSample,
  shiftCalendarDay,
} from './token-usage-types.ts'
export { TokenUsageStore, TOKEN_USAGE_SCHEMA_SQL, computeHeatmapThresholds } from './token-usage-store.ts'
export {
  backfillPersistedSessions,
  extractSessionEventTokenSample,
  normalizeBackfillRevision,
} from './token-usage-backfill.ts'
export { TokenUsageUiRemote } from './token-usage-remote.ts'

/** Cordis plugin name for local token statistics and calendar heatmap aggregation. */
export const name = 'avenlo-token-usage'

/** Optional dependency injection — waits lazily for `avenloCoreDb` inside `apply()`. */
export const inject: readonly string[] = []

/** Configuration for the local token usage aggregator plugin. */
export interface Config {
  /** Enable local token usage aggregation and heatmap Remote (default `true`). */
  enabled?: boolean
  /** Maximum milliseconds spent per on-demand historical backfill slice (default `1500`). */
  onDemandBackfillBudgetMs?: number
  /** Minimum milliseconds between automatic full persistence re-scans (default `15000`). */
  minBackfillIntervalMs?: number
}

/** Resolved token usage plugin configuration. */
export interface ResolvedTokenUsageConfig {
  readonly enabled: boolean
  readonly onDemandBackfillBudgetMs: number
  readonly minBackfillIntervalMs: number
}

/** Schemastery schema validating token usage aggregator configuration. */
export const Config: z<Config, ResolvedTokenUsageConfig> = z.object({
  enabled: z.boolean().default(true),
  onDemandBackfillBudgetMs: z.number().min(100).max(15_000).default(1_500),
  minBackfillIntervalMs: z.number().min(1_000).max(300_000).default(15_000),
})

/** Host service facade exposed as `ctx.avenloTokenUsage` for programmatic inspection and recording. */
export interface AvenloTokenUsageService {
  /**
   * Record one direct cross-surface token usage sample.
   * @param sample - Validated cross-surface token counters and source metadata.
   * @returns `true` when the sample carried positive usage and was persisted.
   */
  record(sample: TokenUsageRecordInput): boolean
  /**
   * Query aggregated overview and calendar heatmap.
   * @param query - Optional range, surface filter, and timezone offset.
   * @returns Aggregated local token usage overview snapshot.
   */
  getOverview(query?: TokenUsageOverviewQuery): TokenUsageOverview
  /**
   * Query detailed per-model and per-surface breakdown for one calendar day.
   * @param day - Local calendar date in `YYYY-MM-DD` format.
   * @param source - Optional surface filter (`'all'` by default).
   * @returns Single-day token usage breakdown.
   */
  getDayDetail(day: string, source?: TokenUsageSourceFilter): TokenUsageDayDetail
  /**
   * Trigger an incremental historical backfill pass.
   * @param signal - Optional cancellation signal.
   * @returns Whether additional historical sessions still remain to scan.
   */
  backfillNow(signal?: AbortSignal): Promise<{ readonly backfilling: boolean }>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    avenloTokenUsage: AvenloTokenUsageService
  }
  interface Events {
    /**
     * Record a local token usage sample from any Avenlo surface (QQ, Voice, Surf, Companion).
     * @param sample - Token usage counters, source surface, model route, and estimation flag.
     * @mode emit
     */
    'avenlo/token-usage-recorded'(sample: {
      readonly source: 'chat' | 'qq' | 'voice' | 'surf' | 'companion'
      readonly provider?: string | undefined
      readonly model?: string | undefined
      readonly inputTokens?: number | undefined
      readonly cacheReadTokens?: number | undefined
      readonly cacheWriteTokens?: number | undefined
      readonly outputTokens?: number | undefined
      readonly reasoningTokens?: number | undefined
      readonly totalTokens?: number | undefined
      readonly callCount?: number | undefined
      readonly estimated?: boolean | undefined
      readonly occurredAtMs?: number | undefined
      readonly day?: string | undefined
    }): void
  }
}

/**
 * Mount the local token usage aggregator, live listeners, incremental backfill, and owner Remote.
 * @param ctx - Host Cordis plugin context.
 * @param config - Validated token usage plugin configuration.
 */
export function apply(ctx: Context, config: ResolvedTokenUsageConfig): void {
  if (!config.enabled) return

  const mountWithDb = (inner: Context): void => {
    const coreDb = readCoreDbPort(inner)
    if (coreDb === undefined) return
    const lifetime = new AbortController()
    const store = new TokenUsageStore(coreDb)

    const BACKFILL_CONTINUATION_DELAY_MS = 120
    let inflightBackfill: Promise<{ readonly backfilling: boolean }> | undefined
    let hasPendingBackfill = false
    let lastCompletedBackfillMs = 0
    let backgroundBackfillTimer: ReturnType<typeof setTimeout> | undefined
    let continuationTimer: ReturnType<typeof setTimeout> | undefined
    const failedSessionRevisions = new Map<string, string>()

    const isBackfilling = (): boolean => inflightBackfill !== undefined || hasPendingBackfill

    const clearScheduledTimers = (): void => {
      if (backgroundBackfillTimer !== undefined) {
        clearTimeout(backgroundBackfillTimer)
        backgroundBackfillTimer = undefined
      }
      if (continuationTimer !== undefined) {
        clearTimeout(continuationTimer)
        continuationTimer = undefined
      }
    }

    const scheduleContinuation = (budgetMs: number): void => {
      if (lifetime.signal.aborted || continuationTimer !== undefined) return
      hasPendingBackfill = true
      continuationTimer = setTimeout(() => {
        continuationTimer = undefined
        if (lifetime.signal.aborted) {
          hasPendingBackfill = false
          return
        }
        void runBackfill({ budgetMs, force: true })
      }, BACKFILL_CONTINUATION_DELAY_MS)
      continuationTimer.unref()
    }

    const runBackfill = (options: {
      readonly budgetMs?: number | undefined
      readonly force?: boolean | undefined
    }): Promise<{ readonly backfilling: boolean }> => {
      if (lifetime.signal.aborted) {
        hasPendingBackfill = false
        return Promise.resolve({ backfilling: false })
      }
      if (inflightBackfill !== undefined) return inflightBackfill
      const now = Date.now()
      const withinCooldown = !options.force
        && !hasPendingBackfill
        && lastCompletedBackfillMs > 0
        && now - lastCompletedBackfillMs < config.minBackfillIntervalMs
      if (withinCooldown) {
        return Promise.resolve({ backfilling: false })
      }
      clearScheduledTimers()
      const sliceBudgetMs = options.budgetMs ?? config.onDemandBackfillBudgetMs

      const work = (async (): Promise<{ readonly backfilling: boolean }> => {
        let wroteAny = false
        let hasMore = false
        try {
          const surfSynced = store.syncSurfLogRows(Date.now(), { notify: false })
          if (surfSynced > 0) wroteAny = true
          const result = await backfillPersistedSessions(inner, store, {
            signal: lifetime.signal,
            maxDurationMs: sliceBudgetMs,
            failedRevisions: failedSessionRevisions,
            notify: false,
          })
          if (result.ingestedEvents > 0) wroteAny = true
          hasMore = result.hasMore && !lifetime.signal.aborted
          if (!result.hasMore && !lifetime.signal.aborted) {
            lastCompletedBackfillMs = Date.now()
          }
          return { backfilling: hasMore }
        } catch (error: unknown) {
          if (!lifetime.signal.aborted) {
            inner.logger.warn('avenlo-token-usage: backfill failed: %s', error)
          }
          hasMore = false
          return { backfilling: false }
        } finally {
          inflightBackfill = undefined
          if (hasMore && !lifetime.signal.aborted) {
            scheduleContinuation(sliceBudgetMs)
          } else {
            hasPendingBackfill = false
          }
          if (!lifetime.signal.aborted) {
            if (wroteAny) {
              store.notifyChanged()
            } else if (!isBackfilling()) {
              remote.changed()
            }
          }
        }
      })()
      inflightBackfill = work
      return work
    }

    const kickBackfill = (): { readonly backfilling: boolean } => {
      if (lifetime.signal.aborted) return { backfilling: false }
      const now = Date.now()
      const withinCooldown = !hasPendingBackfill
        && inflightBackfill === undefined
        && lastCompletedBackfillMs > 0
        && now - lastCompletedBackfillMs < config.minBackfillIntervalMs
      if (!withinCooldown && !isBackfilling()) {
        void runBackfill({ budgetMs: config.onDemandBackfillBudgetMs })
      }
      return { backfilling: isBackfilling() }
    }

    const service: AvenloTokenUsageService = {
      record: sample => store.recordSample(sample),
      getOverview: query => store.queryOverview(query),
      getDayDetail: (day, source) => store.queryDayDetail(day, source),
      backfillNow: () => runBackfill({ force: true }),
    }
    inner.provide('avenloTokenUsage')
    inner.set('avenloTokenUsage', service)

    const remote = new TokenUsageUiRemote(inner, store, lifetime.signal, kickBackfill)

    const offSessionEvent = inner.on('session/event', (session: Session, event: SessionEvent) => {
      if (lifetime.signal.aborted) return
      const extracted = extractSessionEventTokenSample(event)
      if (extracted === null) return
      try {
        store.recordLiveSessionEvent(session.id, event.seq, extracted.sample)
      } catch (error: unknown) {
        inner.logger.debug('avenlo-token-usage: live session event write skipped: %s', error)
      }
    }, { global: true })

    const offRecordedEvent = inner.on('avenlo/token-usage-recorded', (sample: TokenUsageRecordInput) => {
      if (lifetime.signal.aborted) return
      try {
        store.recordSample(sample)
      } catch (error: unknown) {
        inner.logger.debug('avenlo-token-usage: cross-surface usage write skipped: %s', error)
      }
    }, { global: true })

    // Run one deferred, non-blocking startup backfill so first page open is warm.
    backgroundBackfillTimer = setTimeout(() => {
      backgroundBackfillTimer = undefined
      if (!lifetime.signal.aborted) {
        void runBackfill({ budgetMs: 3_000 })
      }
    }, 2_500)
    backgroundBackfillTimer.unref()

    inner.effect(() => () => {
      clearScheduledTimers()
      hasPendingBackfill = false
      failedSessionRevisions.clear()
      lifetime.abort()
      offSessionEvent()
      offRecordedEvent()
    })
  }

  if (readCoreDbPort(ctx) !== undefined) {
    mountWithDb(ctx)
  } else {
    ctx.inject(['avenloCoreDb'], (inner) => {
      mountWithDb(inner)
    })
  }
}

/** Default Cordis plugin definition for `@deepseek-ai/dsh-avenlo-companion/token-usage`. */
export default { name, inject, Config, apply }
