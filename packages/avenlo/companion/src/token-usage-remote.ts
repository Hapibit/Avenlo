/**
 * Owner-only Typert `@Remote` facade (`avenloTokenUsage`) exposing local token usage overview,
 * clicked-day drill-down, and coalesced live change notifications to the web client.
 */
import type { Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { waitForObserverChange } from './remote-extra-ops.ts'
import { isAbortSignalLike } from './shared.ts'
import type { TokenUsageStore } from './token-usage-store.ts'
import type {
  TokenUsageDayDetail,
  TokenUsageOverview,
  TokenUsageOverviewQuery,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    avenloTokenUsageUi: TokenUsageUiRemote
  }
}

const STREAM_COALESCE_MS = 1_000

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref()
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** Callback allowing the Remote layer to trigger lifetime-scoped single-flight backfill. */
export type EnsureTokenUsageFreshFn = () => Promise<{ readonly backfilling: boolean }>

function toAbortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError')
}

function awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(toAbortError(signal))
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(toAbortError(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
}

/** Owner-authenticated Remote service for Avenlo's Token Statistics & Heatmap workspace. */
export class TokenUsageUiRemote extends TypertRemoteService {
  private revision = 0
  private readonly observers = new Set<() => void>()
  private readonly unsubscribeStore: () => void

  constructor(
    ctx: Context,
    private readonly store: TokenUsageStore,
    private readonly lifetime: AbortSignal,
    private readonly ensureFresh: EnsureTokenUsageFreshFn,
  ) {
    super(ctx, 'avenloTokenUsageUi', { namespace: 'avenloTokenUsage' })
    this.unsubscribeStore = store.subscribe(() => {
      if (!this.lifetime.aborted) this.changed()
    })
    const cleanup = (): void => {
      this.unsubscribeStore()
      for (const notify of this.observers) notify()
      this.observers.clear()
    }
    if (lifetime.aborted) {
      cleanup()
    } else {
      lifetime.addEventListener('abort', cleanup, { once: true })
    }
  }

  /** Notify subscribed UI clients that local token usage totals changed. */
  changed(): void {
    this.revision += 1
    for (const notify of this.observers) notify()
  }

  private assertOwner(): void {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') {
      throw new Error('avenlo-token-usage: 仅拥有者界面可查看本地 Token 统计与热力图。')
    }
  }

  private requireOwner(signal?: AbortSignal): AbortSignal {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') {
      throw new Error('avenlo-token-usage: 仅拥有者界面可查看本地 Token 统计与热力图。')
    }
    const effective = isAbortSignalLike(signal) ? signal : this.ctx.invocation.signal
    const combined = AbortSignal.any([this.lifetime, effective])
    combined.throwIfAborted()
    return combined
  }

  /**
   * Read the contiguous 90/180/365-day token usage overview, heatmap cells, streaks, and breakdowns.
   * @param input - Optional range, surface filter, and caller timezone offset.
   * @param signal - Caller cancellation signal.
   * @returns Aggregated local token usage snapshot.
   */
  @Remote
  async getOverview(
    input?: TokenUsageOverviewQuery,
    signal?: AbortSignal,
  ): Promise<TokenUsageOverview> {
    this.assertOwner()
    const combined = this.requireOwner(signal)
    const { backfilling } = await awaitWithAbort(this.ensureFresh(), combined)
    combined.throwIfAborted()
    // Standardize overview day boundaries on host-local calendar day matching all SQLite writers.
    return this.store.queryOverview(
      input === undefined ? undefined : { days: input.days, source: input.source },
      { backfilling },
    )
  }

  /**
   * Read exact per-model and per-surface breakdown for a single clicked calendar day (`YYYY-MM-DD`).
   * @param day - Calendar date in `YYYY-MM-DD` format.
   * @param signal - Caller cancellation signal.
   * @returns Single-day token usage detail.
   */
  @Remote
  async getDayDetail(day: string, signal?: AbortSignal): Promise<TokenUsageDayDetail> {
    this.assertOwner()
    const combined = this.requireOwner(signal)
    await awaitWithAbort(this.ensureFresh(), combined)
    combined.throwIfAborted()
    return this.store.queryDayDetail(day)
  }

  /**
   * Subscribe to coalesced monotonic revision ticks whenever local token usage updates.
   * @param signal - Caller cancellation signal.
   * @returns Stream of monotonic revision numbers.
   */
  @Remote({ mode: 'stream' })
  watchChanges(signal: AbortSignal): AsyncIterable<number> {
    this.assertOwner()
    const combined = this.requireOwner(signal)
    return this.streamChanges(combined)
  }

  private async *streamChanges(combined: AbortSignal): AsyncIterable<number> {
    const isAborted = (): boolean => combined.aborted
    let lastYielded = this.revision
    while (!isAborted()) {
      if (this.revision === lastYielded) {
        await waitForObserverChange(this.observers, () => this.revision, lastYielded, combined)
        if (isAborted()) return
      }
      await sleepAbortable(STREAM_COALESCE_MS, combined)
      if (isAborted()) return
      lastYielded = this.revision
      yield lastYielded
    }
  }
}
