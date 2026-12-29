/**
 * Local SQLite persistence and 90/180/365-day quantile heatmap aggregation for Avenlo token usage.
 * Reuses the shared `avenlo-core.sqlite` kernel (`ctx.avenloCoreDb`) with idempotent cursors.
 */
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import type { AvenloCoreDbPort } from './service-contracts.ts'
import {
  estimateModelReferenceCost,
  formatLocalCalendarDay,
  isTokenUsageSource,
  isValidCalendarDay,
  normalizeTokenUsageSample,
  shiftCalendarDay,
  TOKEN_USAGE_PRICING_VERSION,
  TOKEN_USAGE_SOURCES,
  TOKEN_USAGE_USD_TO_CNY,
  type NormalizedTokenUsageSample,
  type TokenUsageDayDetail,
  type TokenUsageHeatmapCell,
  type TokenUsageModelRow,
  type TokenUsageOverview,
  type TokenUsageOverviewQuery,
  type TokenUsageRangeDays,
  type TokenUsageRecordInput,
  type TokenUsageSource,
  type TokenUsageSourceFilter,
  type TokenUsageSourceRow,
  type TokenUsageStreaks,
  type TokenUsageTotals,
} from './token-usage-types.ts'

/** Idempotent DDL ensuring token usage tables exist even on standalone injected test SQLite handles. */
export const TOKEN_USAGE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS token_usage_daily (
  day TEXT NOT NULL,
  source TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  call_count INTEGER NOT NULL DEFAULT 0,
  estimated INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (day, source, provider, model, estimated)
);
CREATE INDEX IF NOT EXISTS idx_token_usage_daily_day ON token_usage_daily(day DESC);
CREATE TABLE IF NOT EXISTS token_usage_session_cursor (
  session_id TEXT PRIMARY KEY,
  revision TEXT NOT NULL,
  last_seq INTEGER NOT NULL DEFAULT -1,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS token_usage_live_events (
  session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY (session_id, seq)
);`

const SURF_LOG_CURSOR_ID = '__avenlo_companion_surf_log__'
const MAX_MODEL_ROWS = 24

const SQL_UPSERT_DAILY = `
INSERT INTO token_usage_daily (
  day, source, provider, model,
  input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, reasoning_tokens, total_tokens,
  call_count, estimated, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(day, source, provider, model, estimated) DO UPDATE SET
  input_tokens = input_tokens + excluded.input_tokens,
  cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
  cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens,
  output_tokens = output_tokens + excluded.output_tokens,
  reasoning_tokens = reasoning_tokens + excluded.reasoning_tokens,
  total_tokens = total_tokens + excluded.total_tokens,
  call_count = call_count + excluded.call_count,
  updated_at = MAX(updated_at, excluded.updated_at)`

const SQL_SELECT_CURSOR = 'SELECT revision, last_seq FROM token_usage_session_cursor WHERE session_id = ?'
const SQL_SELECT_ALL_CURSORS = 'SELECT session_id, revision, last_seq FROM token_usage_session_cursor'
const SQL_INSERT_LIVE_EVENT = 'INSERT OR IGNORE INTO token_usage_live_events (session_id, seq) VALUES (?, ?)'
const SQL_SELECT_LIVE_EVENTS = 'SELECT seq FROM token_usage_live_events WHERE session_id = ?'
const SQL_PRUNE_LIVE_EVENTS = 'DELETE FROM token_usage_live_events WHERE session_id = ? AND seq <= ?'
const SQL_UPSERT_CURSOR = `
INSERT INTO token_usage_session_cursor (session_id, revision, last_seq, updated_at)
VALUES (?, ?, ?, ?)
ON CONFLICT(session_id) DO UPDATE SET
  revision = excluded.revision,
  last_seq = MAX(last_seq, excluded.last_seq),
  updated_at = MAX(updated_at, excluded.updated_at)`

const SQL_SELECT_RANGE_ROWS = `
SELECT day, source, provider, model,
       input_tokens, cache_read_tokens, cache_write_tokens, output_tokens,
       reasoning_tokens, total_tokens, call_count, estimated
FROM token_usage_daily
WHERE day >= ? AND day <= ?`

const SQL_SELECT_DAY_ROWS = `
SELECT day, source, provider, model,
       input_tokens, cache_read_tokens, cache_write_tokens, output_tokens,
       reasoning_tokens, total_tokens, call_count, estimated
FROM token_usage_daily
WHERE day = ?`

/** Persisted cursor state for one session log. */
export interface TokenUsageSessionCursor {
  readonly revision: string
  readonly lastSeq: number
}

/** One persisted event sample tagged with its monotonic session sequence number. */
export interface SequencedTokenUsageSample {
  readonly seq: number
  readonly sample: NormalizedTokenUsageSample
}

interface RawDailyRow {
  readonly day: string
  readonly source: TokenUsageSource
  readonly provider: string
  readonly model: string
  readonly inputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly outputTokens: number
  readonly reasoningTokens: number
  readonly totalTokens: number
  readonly callCount: number
  readonly estimated: boolean
}

function asNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function parseRawRow(row: Record<string, unknown>): RawDailyRow | null {
  const day = typeof row.day === 'string' ? row.day : ''
  if (!isValidCalendarDay(day) || !isTokenUsageSource(row.source)) return null
  return {
    day,
    source: row.source,
    provider: typeof row.provider === 'string' && row.provider.length > 0 ? row.provider : 'unknown',
    model: typeof row.model === 'string' && row.model.length > 0 ? row.model : 'unknown',
    inputTokens: asNumber(row.input_tokens),
    cacheReadTokens: asNumber(row.cache_read_tokens),
    cacheWriteTokens: asNumber(row.cache_write_tokens),
    outputTokens: asNumber(row.output_tokens),
    reasoningTokens: asNumber(row.reasoning_tokens),
    totalTokens: asNumber(row.total_tokens),
    callCount: asNumber(row.call_count),
    estimated: asNumber(row.estimated) !== 0,
  }
}

function ensureTables(db: DatabaseSync, prepare: (sql: string) => StatementSync): boolean {
  const exists = prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'token_usage_daily'").get() !== undefined
    && prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'token_usage_session_cursor'").get() !== undefined
    && prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'token_usage_live_events'").get() !== undefined
  if (exists) return true
  try {
    db.exec(TOKEN_USAGE_SCHEMA_SQL)
    return true
  } catch (error: unknown) {
    if (error instanceof Error && /readonly|locked|busy/iu.test(error.message)) return false
    console.warn('[avenlo-token-usage] ensureTables failed:', error)
    return false
  }
}

function computeCacheHitRate(inputTokens: number, cacheReadTokens: number, cacheWriteTokens: number): {
  readonly cacheHitRate: number
  readonly cacheDenominator: number
} {
  const denom = inputTokens + cacheReadTokens + cacheWriteTokens
  if (denom <= 0) return { cacheHitRate: 0, cacheDenominator: 0 }
  return {
    cacheHitRate: Math.min(1, Math.max(0, cacheReadTokens / denom)),
    cacheDenominator: denom,
  }
}

function computeQuantileLevel(value: number, thresholds: readonly [number, number, number]): 0 | 1 | 2 | 3 | 4 {
  if (value <= 0) return 0
  if (value <= thresholds[0]) return 1
  if (value <= thresholds[1]) return 2
  if (value <= thresholds[2]) return 3
  return 4
}

/**
 * Compute discrete P25/P50/P75 thresholds for active calendar days.
 * Falls back to linear quartiles of `max` when fewer than 4 active days exist so small datasets
 * still render clear contrast.
 * @param activeTotals - Daily total token counts across active days.
 * @returns Ascending `[p25, p50, p75]` quantile threshold tuple.
 */
export function computeHeatmapThresholds(activeTotals: readonly number[]): readonly [number, number, number] {
  const positives = activeTotals.filter(n => n > 0).sort((a, b) => a - b)
  if (positives.length === 0) return [1, 2, 3]
  const maxVal = positives[positives.length - 1] ?? 1
  if (positives.length < 4) {
    return [
      Math.max(1, Math.floor(maxVal * 0.25)),
      Math.max(1, Math.floor(maxVal * 0.5)),
      Math.max(1, Math.floor(maxVal * 0.75)),
    ]
  }
  const atPercentile = (p: number): number => {
    const idx = Math.min(positives.length - 1, Math.max(0, Math.floor((positives.length - 1) * p)))
    return positives[idx] ?? maxVal
  }
  const q1 = atPercentile(0.25)
  const q2 = Math.max(q1, atPercentile(0.5))
  const q3 = Math.max(q2, atPercentile(0.75))
  if (q1 === q3) {
    return [
      Math.max(1, Math.floor(maxVal * 0.25)),
      Math.max(1, Math.floor(maxVal * 0.5)),
      Math.max(1, Math.floor(maxVal * 0.75)),
    ]
  }
  return [q1, q2, q3]
}

function summarizeRows(rows: readonly RawDailyRow[]): {
  readonly totals: TokenUsageTotals
  readonly byModel: readonly TokenUsageModelRow[]
  readonly bySource: readonly TokenUsageSourceRow[]
} {
  let totalTokens = 0
  let inputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let outputTokens = 0
  let reasoningTokens = 0
  let callCount = 0
  let exactTokens = 0
  let estimatedTokens = 0

  type MutableAgg = {
    inputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    outputTokens: number
    reasoningTokens: number
    totalTokens: number
    callCount: number
    exactTokens: number
    estimatedTokens: number
  }
  const blankAgg = (): MutableAgg => ({
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    callCount: 0,
    exactTokens: 0,
    estimatedTokens: 0,
  })
  const addTo = (agg: MutableAgg, row: RawDailyRow): void => {
    agg.inputTokens += row.inputTokens
    agg.cacheReadTokens += row.cacheReadTokens
    agg.cacheWriteTokens += row.cacheWriteTokens
    agg.outputTokens += row.outputTokens
    agg.reasoningTokens += row.reasoningTokens
    agg.totalTokens += row.totalTokens
    agg.callCount += row.callCount
    if (row.estimated) agg.estimatedTokens += row.totalTokens
    else agg.exactTokens += row.totalTokens
  }

  const modelMap = new Map<string, { readonly provider: string; readonly model: string; readonly agg: MutableAgg }>()
  const sourceMap = new Map<TokenUsageSource, { readonly agg: MutableAgg; usd: number; hasPriced: boolean }>()
  for (const src of TOKEN_USAGE_SOURCES) {
    sourceMap.set(src, { agg: blankAgg(), usd: 0, hasPriced: false })
  }

  let totalUsd = 0
  let totalSavedUsd = 0
  let pricedTokens = 0

  for (const row of rows) {
    totalTokens += row.totalTokens
    inputTokens += row.inputTokens
    cacheReadTokens += row.cacheReadTokens
    cacheWriteTokens += row.cacheWriteTokens
    outputTokens += row.outputTokens
    reasoningTokens += row.reasoningTokens
    callCount += row.callCount
    if (row.estimated) estimatedTokens += row.totalTokens
    else exactTokens += row.totalTokens

    const modelKey = `${row.provider}\u0000${row.model}`
    let modelEntry = modelMap.get(modelKey)
    if (modelEntry === undefined) {
      modelEntry = { provider: row.provider, model: row.model, agg: blankAgg() }
      modelMap.set(modelKey, modelEntry)
    }
    addTo(modelEntry.agg, row)

    const sourceEntry = sourceMap.get(row.source)
    if (sourceEntry !== undefined) {
      addTo(sourceEntry.agg, row)
      const rowCost = estimateModelReferenceCost(row.provider, row.model, row)
      if (rowCost !== null) {
        sourceEntry.usd += rowCost.usd
        sourceEntry.hasPriced = true
        totalUsd += rowCost.usd
        totalSavedUsd += rowCost.cacheSavedUsd
        pricedTokens += row.totalTokens
      }
    }
  }

  const sortedModels: TokenUsageModelRow[] = [...modelMap.values()]
    .map(({ provider, model, agg }) => {
      const { cacheHitRate } = computeCacheHitRate(agg.inputTokens, agg.cacheReadTokens, agg.cacheWriteTokens)
      const cost = estimateModelReferenceCost(provider, model, agg)
      return {
        provider,
        model,
        ...agg,
        cacheHitRate,
        estimatedUsd: cost?.usd ?? null,
        estimatedCny: cost?.cny ?? null,
      }
    })
    .sort((a, b) => b.totalTokens - a.totalTokens || a.model.localeCompare(b.model))

  const byModel: TokenUsageModelRow[] = sortedModels.length <= MAX_MODEL_ROWS
    ? sortedModels
    : (() => {
      const top = sortedModels.slice(0, MAX_MODEL_ROWS - 1)
      const tail = sortedModels.slice(MAX_MODEL_ROWS - 1)
      const otherAgg = blankAgg()
      let otherUsd = 0
      let otherHasPrice = false
      for (const item of tail) {
        otherAgg.inputTokens += item.inputTokens
        otherAgg.cacheReadTokens += item.cacheReadTokens
        otherAgg.cacheWriteTokens += item.cacheWriteTokens
        otherAgg.outputTokens += item.outputTokens
        otherAgg.reasoningTokens += item.reasoningTokens
        otherAgg.totalTokens += item.totalTokens
        otherAgg.callCount += item.callCount
        otherAgg.exactTokens += item.exactTokens
        otherAgg.estimatedTokens += item.estimatedTokens
        if (item.estimatedUsd !== null) {
          otherUsd += item.estimatedUsd
          otherHasPrice = true
        }
      }
      const { cacheHitRate } = computeCacheHitRate(otherAgg.inputTokens, otherAgg.cacheReadTokens, otherAgg.cacheWriteTokens)
      const round6 = (n: number): number => Math.round(n * 1_000_000) / 1_000_000
      return [
        ...top,
        {
          provider: 'other',
          model: 'other',
          ...otherAgg,
          cacheHitRate,
          estimatedUsd: otherHasPrice ? round6(otherUsd) : null,
          estimatedCny: otherHasPrice ? round6(otherUsd * TOKEN_USAGE_USD_TO_CNY) : null,
        },
      ]
    })()

  const round6 = (n: number): number => Math.round(n * 1_000_000) / 1_000_000
  const bySource: TokenUsageSourceRow[] = TOKEN_USAGE_SOURCES.map((source) => {
    const entry = sourceMap.get(source) ?? { agg: blankAgg(), usd: 0, hasPriced: false }
    const { cacheHitRate } = computeCacheHitRate(
      entry.agg.inputTokens,
      entry.agg.cacheReadTokens,
      entry.agg.cacheWriteTokens,
    )
    const usd = entry.hasPriced ? round6(entry.usd) : null
    return {
      source,
      ...entry.agg,
      cacheHitRate,
      estimatedUsd: usd,
      estimatedCny: usd === null ? null : round6(usd * TOKEN_USAGE_USD_TO_CNY),
    }
  })

  const { cacheHitRate, cacheDenominator } = computeCacheHitRate(inputTokens, cacheReadTokens, cacheWriteTokens)
  const roundedUsd = round6(totalUsd)
  const roundedSavedUsd = round6(totalSavedUsd)
  const totals: TokenUsageTotals = {
    totalTokens,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
    callCount,
    exactTokens,
    estimatedTokens,
    cacheHitRate,
    cacheDenominator,
    cost: {
      usd: roundedUsd,
      cny: round6(roundedUsd * TOKEN_USAGE_USD_TO_CNY),
      cacheSavedUsd: roundedSavedUsd,
      cacheSavedCny: round6(roundedSavedUsd * TOKEN_USAGE_USD_TO_CNY),
      pricedCoverage: totalTokens > 0 ? Math.min(1, pricedTokens / totalTokens) : 0,
    },
  }

  return { totals, byModel, bySource }
}

function normalizeRangeDays(days?: number): TokenUsageRangeDays {
  if (days === 90 || days === 180 || days === 365) return days
  return 365
}

function normalizeSourceFilter(source?: string): TokenUsageSourceFilter {
  if (source === undefined || source === 'all') return 'all'
  return isTokenUsageSource(source) ? source : 'all'
}

/** Local SQLite token usage ledger backed by `avenlo-core.sqlite`. */
export class TokenUsageStore {
  private readonly listeners = new Set<() => void>()
  private revision = 0
  private tablesEnsured = false

  constructor(private readonly coreDb: AvenloCoreDbPort) {}

  private ensureTablesCached(db: DatabaseSync, prepare: (sql: string) => StatementSync): boolean {
    if (this.tablesEnsured) return true
    if (ensureTables(db, prepare)) {
      this.tablesEnsured = true
      return true
    }
    return false
  }

  private hasTablesForRead(prepare: (sql: string) => StatementSync): boolean {
    if (this.tablesEnsured) return true
    const exists = prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'token_usage_daily'").get() !== undefined
      && prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'token_usage_session_cursor'").get() !== undefined
      && prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'token_usage_live_events'").get() !== undefined
    if (exists) this.tablesEnsured = true
    return exists
  }

  /**
   * Subscribe to local write notifications (coalescing is handled by the Remote stream layer).
   * @param listener - Callback invoked after each committed ledger mutation.
   * @returns Unsubscribe function that removes the listener.
   */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /**
   * Current monotonic local write revision.
   * @returns Incrementing integer revision bumped on every committed write.
   */
  getRevision(): number {
    return this.revision
  }

  /** Emit one coalesced local change notification after batched mutations complete. */
  notifyChanged(): void {
    this.emitChanged()
  }

  private emitChanged(): void {
    this.revision += 1
    for (const listener of this.listeners) listener()
  }

  /**
   * Record one direct cross-surface sample (QQ, Voice, Surf, Companion).
   * @param input - Raw token usage sample to normalize and upsert.
   * @returns `true` if a non-empty sample was committed to SQLite; otherwise `false`.
   */
  recordSample(input: TokenUsageRecordInput): boolean {
    const sample = normalizeTokenUsageSample(input)
    if (sample === null) return false
    const written = this.coreDb.withImmediateTx((db, prepare) => {
      if (!this.ensureTablesCached(db, prepare)) return false
      prepare(SQL_UPSERT_DAILY).run(
        sample.day,
        sample.source,
        sample.provider,
        sample.model,
        sample.inputTokens,
        sample.cacheReadTokens,
        sample.cacheWriteTokens,
        sample.outputTokens,
        sample.reasoningTokens,
        sample.totalTokens,
        sample.callCount,
        sample.estimated ? 1 : 0,
        sample.updatedAtMs,
      )
      return true
    })
    if (written) this.emitChanged()
    return written
  }

  /**
   * Record one live `session/event` sample without advancing the contiguous backfill cursor.
   * Deduplicates against both the backfill watermark (`last_seq`) and `token_usage_live_events`
   * so out-of-order live events never cause earlier un-backfilled events to be skipped.
   * @param sessionId - Persisted session identifier.
   * @param seq - Non-negative monotonic event sequence number within the session.
   * @param sample - Normalized token usage sample extracted from the event.
   * @returns `true` if the event was newly recorded; `false` if invalid, duplicate, or unavailable.
   */
  recordLiveSessionEvent(
    sessionId: string,
    seq: number,
    sample: NormalizedTokenUsageSample,
  ): boolean {
    if (!sessionId.trim() || !Number.isSafeInteger(seq) || seq < 0) return false
    const written = this.coreDb.withImmediateTx((db, prepare) => {
      if (!this.ensureTablesCached(db, prepare)) return false
      const existing = prepare(SQL_SELECT_CURSOR).get(sessionId) as Record<string, unknown> | undefined
      const prevSeq = existing !== undefined && typeof existing.last_seq === 'number' && Number.isSafeInteger(existing.last_seq)
        ? existing.last_seq
        : -1
      if (seq <= prevSeq) return false
      const inserted = prepare(SQL_INSERT_LIVE_EVENT).run(sessionId, seq)
      if (Number(inserted.changes) === 0) return false
      prepare(SQL_UPSERT_DAILY).run(
        sample.day,
        sample.source,
        sample.provider,
        sample.model,
        sample.inputTokens,
        sample.cacheReadTokens,
        sample.cacheWriteTokens,
        sample.outputTokens,
        sample.reasoningTokens,
        sample.totalTokens,
        sample.callCount,
        sample.estimated ? 1 : 0,
        sample.updatedAtMs,
      )
      return true
    })
    if (written) this.emitChanged()
    return written
  }

  /**
   * Read the last ingested sequence cursor for a persisted session.
   * @param sessionId - Persisted session identifier.
   * @returns Stored cursor `{ revision, lastSeq }`, or `null` if unseen or table missing.
   */
  getSessionCursor(sessionId: string): TokenUsageSessionCursor | null {
    return this.coreDb.withRead((_db, prepare) => {
      if (!this.hasTablesForRead(prepare)) return null
      const row = prepare(SQL_SELECT_CURSOR).get(sessionId) as Record<string, unknown> | undefined
      if (row === undefined) return null
      return {
        revision: typeof row.revision === 'string' ? row.revision : '',
        lastSeq: typeof row.last_seq === 'number' && Number.isSafeInteger(row.last_seq) ? row.last_seq : -1,
      }
    }, null)
  }

  /**
   * Batch-read all stored session ingestion cursors in a single SQLite query.
   * @returns Map from `sessionId` to its stored `{ revision, lastSeq }` cursor.
   */
  getAllSessionCursors(): Map<string, TokenUsageSessionCursor> {
    return this.coreDb.withRead((_db, prepare) => {
      const out = new Map<string, TokenUsageSessionCursor>()
      if (!this.hasTablesForRead(prepare)) return out
      const rows = prepare(SQL_SELECT_ALL_CURSORS).all() as Record<string, unknown>[]
      for (const row of rows) {
        const id = typeof row.session_id === 'string' ? row.session_id : ''
        if (id.length === 0) continue
        out.set(id, {
          revision: typeof row.revision === 'string' ? row.revision : '',
          lastSeq: typeof row.last_seq === 'number' && Number.isSafeInteger(row.last_seq) ? row.last_seq : -1,
        })
      }
      return out
    }, new Map<string, TokenUsageSessionCursor>())
  }

  /**
   * Atomically advance a session's ingestion cursor and upsert only events strictly newer than `last_seq`.
   * Prevents live `session/event` listeners and deferred persistence backfills from ever double-counting.
   * @param sessionId - Persisted session identifier.
   * @param revision - Latest normalized session persistence revision string.
   * @param maxSeenSeq - Highest event sequence number observed during this read pass.
   * @param entries - Sequenced token usage samples extracted from newly read events.
   * @param nowMs - Optional write timestamp in Unix milliseconds (defaults to `Date.now()`).
   * @param opts - Optional notification control (`notify: false` defers to a slice-level notification).
   * @returns Number of newly applied usage samples.
   */
  recordSessionEvents(
    sessionId: string,
    revision: string,
    maxSeenSeq: number,
    entries: readonly SequencedTokenUsageSample[],
    nowMs = Date.now(),
    opts?: { readonly notify?: boolean | undefined },
  ): number {
    if (!sessionId.trim()) return 0
    const inserted = this.coreDb.withImmediateTx((db, prepare) => {
      if (!this.ensureTablesCached(db, prepare)) return 0
      const existing = prepare(SQL_SELECT_CURSOR).get(sessionId) as Record<string, unknown> | undefined
      const prevSeq = existing !== undefined && typeof existing.last_seq === 'number' && Number.isSafeInteger(existing.last_seq)
        ? existing.last_seq
        : -1
      const liveRows = prepare(SQL_SELECT_LIVE_EVENTS).all(sessionId) as Record<string, unknown>[]
      const seenLiveSeqs = new Set<number>()
      for (const row of liveRows) {
        if (typeof row.seq === 'number' && Number.isSafeInteger(row.seq)) seenLiveSeqs.add(row.seq)
      }
      const upsert = prepare(SQL_UPSERT_DAILY)
      let applied = 0
      let highestSeq = Math.max(prevSeq, maxSeenSeq)
      for (const entry of entries) {
        if (!Number.isSafeInteger(entry.seq) || entry.seq <= prevSeq || seenLiveSeqs.has(entry.seq)) continue
        const s = entry.sample
        upsert.run(
          s.day, s.source, s.provider, s.model,
          s.inputTokens, s.cacheReadTokens, s.cacheWriteTokens, s.outputTokens, s.reasoningTokens, s.totalTokens,
          s.callCount, s.estimated ? 1 : 0, s.updatedAtMs,
        )
        applied += 1
        if (entry.seq > highestSeq) highestSeq = entry.seq
      }
      const prevRev = existing !== undefined && typeof existing.revision === 'string' ? existing.revision : ''
      if (applied > 0 || highestSeq > prevSeq || (revision.length > 0 && revision !== prevRev)) {
        prepare(SQL_UPSERT_CURSOR).run(sessionId, revision || prevRev, highestSeq, Math.trunc(nowMs))
      }
      if (highestSeq >= 0 && seenLiveSeqs.size > 0) {
        prepare(SQL_PRUNE_LIVE_EVENTS).run(sessionId, highestSeq)
      }
      return applied
    })
    if (inserted > 0 && opts?.notify !== false) this.emitChanged()
    return inserted
  }

  /**
   * Idempotently fold historical rows from `companion_surf_log` (when present in the same SQLite DB)
   * into `source = 'surf', estimated = 1` using a monotonic cursor on `id`.
   * Checks for new rows via a read-only query first to avoid acquiring a write lock when empty.
   * @param nowMs - Optional fallback timestamp in Unix milliseconds (defaults to `Date.now()`).
   * @param opts - Optional notification control (`notify: false` defers to a slice-level notification).
   * @returns Number of surf log rows folded into `token_usage_daily`.
   */
  syncSurfLogRows(nowMs = Date.now(), opts?: { readonly notify?: boolean | undefined }): number {
    const hasNewRows = this.coreDb.withRead((_db, prepare) => {
      const hasSurf = prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'companion_surf_log'").get() !== undefined
      if (!hasSurf) return false
      const maxRow = prepare('SELECT MAX(id) AS max_id FROM companion_surf_log').get() as Record<string, unknown> | undefined
      const maxId = asNumber(maxRow?.max_id)
      if (maxId <= 0) return false
      if (!this.hasTablesForRead(prepare)) return true
      const cursorRow = prepare(SQL_SELECT_CURSOR).get(SURF_LOG_CURSOR_ID) as Record<string, unknown> | undefined
      const lastId = cursorRow !== undefined && typeof cursorRow.last_seq === 'number' && Number.isSafeInteger(cursorRow.last_seq)
        ? cursorRow.last_seq
        : 0
      return maxId > lastId
    }, false)
    if (!hasNewRows) return 0

    const synced = this.coreDb.withImmediateTx((db, prepare) => {
      if (!this.ensureTablesCached(db, prepare)) return 0
      const hasSurf = prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'companion_surf_log'").get() !== undefined
      if (!hasSurf) return 0
      const cursorRow = prepare(SQL_SELECT_CURSOR).get(SURF_LOG_CURSOR_ID) as Record<string, unknown> | undefined
      const lastId = cursorRow !== undefined && typeof cursorRow.last_seq === 'number' && Number.isSafeInteger(cursorRow.last_seq)
        ? cursorRow.last_seq
        : 0
      const rows = prepare(
        'SELECT id, platform, tokens_used, created_at_ms FROM companion_surf_log WHERE id > ? ORDER BY id ASC LIMIT 2000',
      ).all(lastId) as Record<string, unknown>[]
      if (rows.length === 0) return 0
      const upsert = prepare(SQL_UPSERT_DAILY)
      let maxId = lastId
      let count = 0
      for (const row of rows) {
        const id = asNumber(row.id)
        if (id > maxId) maxId = id
        const tokens = Math.max(0, Math.trunc(asNumber(row.tokens_used)))
        if (tokens <= 0) continue
        const createdAtMs = asNumber(row.created_at_ms) || nowMs
        const platform = typeof row.platform === 'string' && row.platform.length > 0 ? row.platform : 'surf'
        const day = formatLocalCalendarDay(createdAtMs)
        upsert.run(day, 'surf', `surf-${platform}`, 'video-surf', tokens, 0, 0, 0, 0, tokens, 1, 1, Math.trunc(createdAtMs))
        count += 1
      }
      if (maxId > lastId) {
        prepare(SQL_UPSERT_CURSOR).run(SURF_LOG_CURSOR_ID, String(maxId), maxId, Math.trunc(nowMs))
      }
      return count
    })
    if (synced > 0 && opts?.notify !== false) this.emitChanged()
    return synced
  }

  /**
   * Query the contiguous 90/180/365-day token overview, quantile heatmap, streaks, and breakdowns.
   * @param query - Optional range, surface filter, and caller timezone offset.
   * @param opts - Optional evaluation clock (`nowMs`) and backfill-in-progress indicator.
   * @returns Aggregated overview payload for the requested window and surface filter.
   */
  queryOverview(
    query: TokenUsageOverviewQuery = {},
    opts: { readonly nowMs?: number; readonly backfilling?: boolean } = {},
  ): TokenUsageOverview {
    const nowMs = opts.nowMs ?? Date.now()
    const days = normalizeRangeDays(query.days)
    const sourceFilter = normalizeSourceFilter(query.source)
    const today = formatLocalCalendarDay(nowMs, query.timezoneOffsetMinutes)
    const startDay = shiftCalendarDay(today, -(days - 1))

    const allRows = this.coreDb.withRead((_db, prepare) => {
      if (!this.hasTablesForRead(prepare)) return [] as RawDailyRow[]
      const raw = prepare(SQL_SELECT_RANGE_ROWS).all(startDay, today) as Record<string, unknown>[]
      const out: RawDailyRow[] = []
      for (const item of raw) {
        const parsed = parseRawRow(item)
        if (parsed !== null) out.push(parsed)
      }
      return out
    }, [] as RawDailyRow[])

    const availableSourceSet = new Set<TokenUsageSource>()
    for (const row of allRows) {
      if (row.totalTokens > 0) availableSourceSet.add(row.source)
    }
    const availableSources = TOKEN_USAGE_SOURCES.filter(src => availableSourceSet.has(src))
    const filteredRows = sourceFilter === 'all' ? allRows : allRows.filter(row => row.source === sourceFilter)

    const { totals, byModel, bySource } = summarizeRows(filteredRows)

    const dayBuckets = new Map<string, {
      totalTokens: number
      inputTokens: number
      cacheReadTokens: number
      cacheWriteTokens: number
      outputTokens: number
      reasoningTokens: number
      callCount: number
      estimatedTokens: number
    }>()
    for (const row of filteredRows) {
      let bucket = dayBuckets.get(row.day)
      if (bucket === undefined) {
        bucket = {
          totalTokens: 0,
          inputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          callCount: 0,
          estimatedTokens: 0,
        }
        dayBuckets.set(row.day, bucket)
      }
      bucket.totalTokens += row.totalTokens
      bucket.inputTokens += row.inputTokens
      bucket.cacheReadTokens += row.cacheReadTokens
      bucket.cacheWriteTokens += row.cacheWriteTokens
      bucket.outputTokens += row.outputTokens
      bucket.reasoningTokens += row.reasoningTokens
      bucket.callCount += row.callCount
      if (row.estimated) bucket.estimatedTokens += row.totalTokens
    }

    const activeTotals = [...dayBuckets.values()].map(b => b.totalTokens).filter(n => n > 0)
    const thresholds = computeHeatmapThresholds(activeTotals)

    const heatmap: TokenUsageHeatmapCell[] = []
    let activeDays = 0
    let longestStreakDays = 0
    let runningStreak = 0
    let peakDay: { readonly day: string; readonly totalTokens: number } | null = null

    for (let i = 0; i < days; i += 1) {
      const day = shiftCalendarDay(startDay, i)
      const b = dayBuckets.get(day)
      const dayTotal = b?.totalTokens ?? 0
      if (dayTotal > 0) {
        activeDays += 1
        runningStreak += 1
        if (runningStreak > longestStreakDays) longestStreakDays = runningStreak
        if (peakDay === null || dayTotal > peakDay.totalTokens) {
          peakDay = { day, totalTokens: dayTotal }
        }
      } else {
        runningStreak = 0
      }
      heatmap.push({
        day,
        totalTokens: dayTotal,
        inputTokens: b?.inputTokens ?? 0,
        cacheReadTokens: b?.cacheReadTokens ?? 0,
        cacheWriteTokens: b?.cacheWriteTokens ?? 0,
        outputTokens: b?.outputTokens ?? 0,
        reasoningTokens: b?.reasoningTokens ?? 0,
        callCount: b?.callCount ?? 0,
        estimatedTokens: b?.estimatedTokens ?? 0,
        level: computeQuantileLevel(dayTotal, thresholds),
      })
    }

    // Current streak counts backward from today (or yesterday if today has no activity yet).
    let currentStreakDays = 0
    let cursorIdx = heatmap.length - 1
    if (cursorIdx >= 0 && (heatmap[cursorIdx]?.totalTokens ?? 0) === 0) {
      cursorIdx -= 1
    }
    while (cursorIdx >= 0 && (heatmap[cursorIdx]?.totalTokens ?? 0) > 0) {
      currentStreakDays += 1
      cursorIdx -= 1
    }

    const streaks: TokenUsageStreaks = {
      currentStreakDays,
      longestStreakDays,
      activeDays,
      peakDay,
    }

    return {
      range: { days, startDay, endDay: today, today },
      sourceFilter,
      totals,
      streaks,
      heatmap,
      byModel,
      bySource,
      availableSources,
      pricingTableVersion: TOKEN_USAGE_PRICING_VERSION,
      backfilling: opts.backfilling === true,
      updatedAtMs: Math.trunc(nowMs),
    }
  }

  /**
   * Query exact per-model and per-surface drill-down for one clicked calendar day (`YYYY-MM-DD`).
   * @param day - Valid `YYYY-MM-DD` calendar day string.
   * @param source - Optional surface filter (`'all'` by default).
   * @returns Totals plus per-model and per-surface breakdowns for that day.
   */
  queryDayDetail(day: string, source?: TokenUsageSourceFilter): TokenUsageDayDetail {
    if (!isValidCalendarDay(day)) {
      throw new RangeError(`Invalid calendar day: "${day}" (expected YYYY-MM-DD)`)
    }
    const sourceFilter = normalizeSourceFilter(source)
    const rows = this.coreDb.withRead((_db, prepare) => {
      if (!this.hasTablesForRead(prepare)) return [] as RawDailyRow[]
      const raw = prepare(SQL_SELECT_DAY_ROWS).all(day) as Record<string, unknown>[]
      const out: RawDailyRow[] = []
      for (const item of raw) {
        const parsed = parseRawRow(item)
        if (parsed !== null && (sourceFilter === 'all' || parsed.source === sourceFilter)) {
          out.push(parsed)
        }
      }
      return out
    }, [] as RawDailyRow[])

    const { totals, byModel, bySource } = summarizeRows(rows)
    return { day, totals, byModel, bySource }
  }
}
