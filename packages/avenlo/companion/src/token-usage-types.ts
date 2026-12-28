/**
 * Local-first token usage types, calendar day normalization, and optional reference cost estimator
 * for `@deepseek-ai/dsh-avenlo-companion/token-usage`.
 */

/** Closed set of Avenlo execution surfaces tracked in the daily token usage ledger. */
export type TokenUsageSource = 'chat' | 'qq' | 'voice' | 'surf' | 'companion'

/** Supported calendar heatmap window lengths in days. */
export type TokenUsageRangeDays = 90 | 180 | 365

/** Source filter accepted by overview queries (`'all'` aggregates across every Avenlo surface). */
export type TokenUsageSourceFilter = TokenUsageSource | 'all'

/** Reference public pricing table identifier shown transparently beside optional cost estimates. */
export const TOKEN_USAGE_PRICING_VERSION = '2026-ref-v1' as const

/** Reference USD-to-CNY display factor used strictly for optional local spend estimates. */
export const TOKEN_USAGE_USD_TO_CNY = 7.2

/** Ordered list of all tracked Avenlo surfaces. */
export const TOKEN_USAGE_SOURCES: readonly TokenUsageSource[] = [
  'chat',
  'qq',
  'voice',
  'surf',
  'companion',
] as const

const SOURCE_SET: ReadonlySet<string> = new Set(TOKEN_USAGE_SOURCES)
const CALENDAR_DAY_RE = /^\d{4}-\d{2}-\d{2}$/u

/** One atomic token usage sample recorded by live session listeners or cross-surface hooks. */
export interface TokenUsageRecordInput {
  /** Originating Avenlo surface. */
  readonly source: TokenUsageSource
  /** Provider identifier (normalized; empty values collapse to `'unknown'`). */
  readonly provider?: string | undefined
  /** Model identifier (normalized; empty values collapse to `'unknown'`). */
  readonly model?: string | undefined
  /** Uncached prompt input tokens. */
  readonly inputTokens?: number | undefined
  /** KV-cache read hit tokens. */
  readonly cacheReadTokens?: number | undefined
  /** KV-cache creation/write tokens. */
  readonly cacheWriteTokens?: number | undefined
  /** Output completion tokens. */
  readonly outputTokens?: number | undefined
  /** Reasoning/thinking tokens (subset of output or separately billed by provider). */
  readonly reasoningTokens?: number | undefined
  /** Optional provider-reported total tokens (derived cleanly when omitted). */
  readonly totalTokens?: number | undefined
  /** Number of billed LLM calls represented by this sample (default `1`). */
  readonly callCount?: number | undefined
  /** `true` when derived from character heuristics rather than exact provider usage payloads. */
  readonly estimated?: boolean | undefined
  /** Unix epoch timestamp in milliseconds (defaults to `Date.now()`). */
  readonly occurredAtMs?: number | undefined
  /** Optional explicit local calendar day (`YYYY-MM-DD`); overrides `occurredAtMs` formatting. */
  readonly day?: string | undefined
}

/** Validated, normalized token usage bucket ready for SQLite upsert. */
export interface NormalizedTokenUsageSample {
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
  readonly updatedAtMs: number
}

/** Optional query filter for reading the token usage overview and heatmap. */
export interface TokenUsageOverviewQuery {
  /** Calendar window length in days (`90`, `180`, or `365`; default `365`). */
  readonly days?: TokenUsageRangeDays | undefined
  /** Surface filter (`'all'` by default). */
  readonly source?: TokenUsageSourceFilter | undefined
  /** Caller's `Date.prototype.getTimezoneOffset()` in minutes (clamped to `[-840, 840]`). */
  readonly timezoneOffsetMinutes?: number | undefined
}

/** Reference monetary cost estimate derived strictly from public per-1M token list rates. */
export interface TokenUsageCostEstimate {
  /** Estimated billable spend in USD across matched models. */
  readonly usd: number
  /** Estimated billable spend in CNY across matched models. */
  readonly cny: number
  /** Estimated USD saved by KV-cache hits versus full uncached input rates. */
  readonly cacheSavedUsd: number
  /** Estimated CNY saved by KV-cache hits versus full uncached input rates. */
  readonly cacheSavedCny: number
  /** Fraction (`0..1`) of total tokens matched by the reference pricing table. */
  readonly pricedCoverage: number
}

/** Aggregated token counters over the active window or a single day. */
export interface TokenUsageTotals {
  readonly totalTokens: number
  readonly inputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly outputTokens: number
  readonly reasoningTokens: number
  readonly callCount: number
  readonly exactTokens: number
  readonly estimatedTokens: number
  /** `cacheReadTokens / (inputTokens + cacheReadTokens + cacheWriteTokens)`, or `0` when denominator is `0`. */
  readonly cacheHitRate: number
  readonly cacheDenominator: number
  readonly cost: TokenUsageCostEstimate
}

/** Consecutive-day streak and peak consumption indicators across the queried window. */
export interface TokenUsageStreaks {
  readonly currentStreakDays: number
  readonly longestStreakDays: number
  readonly activeDays: number
  readonly peakDay: {
    readonly day: string
    readonly totalTokens: number
  } | null
}

/** One contiguous calendar cell in the GitHub-style token heatmap. */
export interface TokenUsageHeatmapCell {
  readonly day: string
  readonly totalTokens: number
  readonly inputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly outputTokens: number
  readonly reasoningTokens: number
  readonly callCount: number
  readonly estimatedTokens: number
  /** Discrete quantile intensity tier (`0` = empty, `1..4` = active quartiles). */
  readonly level: 0 | 1 | 2 | 3 | 4
}

/** Per-model aggregated breakdown row. */
export interface TokenUsageModelRow {
  readonly provider: string
  readonly model: string
  readonly totalTokens: number
  readonly inputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly outputTokens: number
  readonly reasoningTokens: number
  readonly callCount: number
  readonly exactTokens: number
  readonly estimatedTokens: number
  readonly cacheHitRate: number
  readonly estimatedUsd: number | null
  readonly estimatedCny: number | null
}

/** Per-surface aggregated breakdown row covering one of Avenlo's 5 surfaces. */
export interface TokenUsageSourceRow {
  readonly source: TokenUsageSource
  readonly totalTokens: number
  readonly inputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly outputTokens: number
  readonly reasoningTokens: number
  readonly callCount: number
  readonly exactTokens: number
  readonly estimatedTokens: number
  readonly cacheHitRate: number
  readonly estimatedUsd: number | null
  readonly estimatedCny: number | null
}

/** Complete read-only overview returned to the Token Usage & Heatmap UI. */
export interface TokenUsageOverview {
  readonly range: {
    readonly days: TokenUsageRangeDays
    readonly startDay: string
    readonly endDay: string
    readonly today: string
  }
  readonly sourceFilter: TokenUsageSourceFilter
  readonly totals: TokenUsageTotals
  readonly streaks: TokenUsageStreaks
  readonly heatmap: readonly TokenUsageHeatmapCell[]
  readonly byModel: readonly TokenUsageModelRow[]
  readonly bySource: readonly TokenUsageSourceRow[]
  readonly availableSources: readonly TokenUsageSource[]
  readonly pricingTableVersion: string
  readonly backfilling: boolean
  readonly updatedAtMs: number
}

/** Detailed per-model and per-surface drill-down for one clicked calendar day. */
export interface TokenUsageDayDetail {
  readonly day: string
  readonly totals: TokenUsageTotals
  readonly byModel: readonly TokenUsageModelRow[]
  readonly bySource: readonly TokenUsageSourceRow[]
}

interface ModelPricePerMillionUsd {
  readonly pattern: RegExp
  readonly input: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly output: number
}

/**
 * Curated 2026 public reference list rates (USD per 1M tokens).
 * Unknown / local / self-hosted models intentionally return `null` rather than guessing.
 */
const REFERENCE_MODEL_RATES: readonly ModelPricePerMillionUsd[] = [
  // DeepSeek official V3 / R1 family
  { pattern: /(?:^|\/)deepseek-(?:reasoner|r1)/iu, input: 0.55, cacheRead: 0.14, cacheWrite: 0.55, output: 2.19 },
  { pattern: /(?:^|\/)deepseek-(?:chat|v3)/iu, input: 0.27, cacheRead: 0.07, cacheWrite: 0.27, output: 1.10 },
  // Alibaba Bailian Qwen Omni / VL / Qwen3 family
  { pattern: /qwen3(?:\.\d+)?-omni-flash/iu, input: 0.25, cacheRead: 0.05, cacheWrite: 0.25, output: 1.00 },
  { pattern: /qwen-vl-max/iu, input: 0.42, cacheRead: 0.10, cacheWrite: 0.42, output: 1.25 },
  { pattern: /qwen-vl-plus/iu, input: 0.21, cacheRead: 0.05, cacheWrite: 0.21, output: 0.63 },
  { pattern: /qwen3?-max/iu, input: 0.34, cacheRead: 0.08, cacheWrite: 0.34, output: 1.36 },
  { pattern: /qwen3?-plus/iu, input: 0.11, cacheRead: 0.03, cacheWrite: 0.11, output: 0.28 },
  { pattern: /qwen3?-(?:turbo|flash)/iu, input: 0.04, cacheRead: 0.01, cacheWrite: 0.04, output: 0.11 },
  // OpenAI family
  { pattern: /(?:^|\/)gpt-4o-mini/iu, input: 0.15, cacheRead: 0.075, cacheWrite: 0.15, output: 0.60 },
  { pattern: /(?:^|\/)gpt-4o/iu, input: 2.50, cacheRead: 1.25, cacheWrite: 2.50, output: 10.00 },
  { pattern: /(?:^|\/)o4-mini/iu, input: 1.10, cacheRead: 0.275, cacheWrite: 1.10, output: 4.40 },
  { pattern: /(?:^|\/)o3(?:-mini)?/iu, input: 2.00, cacheRead: 0.50, cacheWrite: 2.00, output: 8.00 },
  // Anthropic Claude family
  { pattern: /claude-opus-4/iu, input: 15.00, cacheRead: 1.50, cacheWrite: 18.75, output: 75.00 },
  { pattern: /claude-(?:sonnet-4|3[.-]7-sonnet|3[.-]5-sonnet)/iu, input: 3.00, cacheRead: 0.30, cacheWrite: 3.75, output: 15.00 },
  { pattern: /claude-(?:haiku-4|3[.-]5-haiku)/iu, input: 0.80, cacheRead: 0.08, cacheWrite: 1.00, output: 4.00 },
  // Google Gemini family
  { pattern: /gemini-2\.5-pro/iu, input: 1.25, cacheRead: 0.31, cacheWrite: 1.25, output: 10.00 },
  { pattern: /gemini-2\.5-flash/iu, input: 0.15, cacheRead: 0.0375, cacheWrite: 0.15, output: 0.60 },
]

/**
 * Check whether a string is a strictly valid `YYYY-MM-DD` calendar date.
 * @param day - Candidate calendar day string.
 * @returns `true` if `day` matches `YYYY-MM-DD` and represents a real Gregorian date.
 */
export function isValidCalendarDay(day: string): boolean {
  if (!CALENDAR_DAY_RE.test(day)) return false
  const year = Number(day.slice(0, 4))
  const month = Number(day.slice(5, 7))
  const date = Number(day.slice(8, 10))
  const check = new Date(Date.UTC(year, month - 1, date))
  return check.getUTCFullYear() === year
    && check.getUTCMonth() === month - 1
    && check.getUTCDate() === date
}

/** Clamp a `Date.getTimezoneOffset()` value safely to valid UTC offsets (`[-840, 840]` minutes). */
export function clampTimezoneOffsetMinutes(offsetMinutes?: number): number | undefined {
  if (typeof offsetMinutes !== 'number' || !Number.isFinite(offsetMinutes)) return undefined
  return Math.max(-840, Math.min(840, Math.trunc(offsetMinutes)))
}

/**
 * Format a Unix millisecond timestamp as a local calendar day (`YYYY-MM-DD`).
 * @param timeMs - Unix epoch timestamp in milliseconds.
 * @param timezoneOffsetMinutes - Optional `Date.getTimezoneOffset()` value in minutes.
 * @returns Formatted `YYYY-MM-DD` calendar day string.
 */
export function formatLocalCalendarDay(timeMs: number, timezoneOffsetMinutes?: number): string {
  const safeMs = Number.isFinite(timeMs) ? timeMs : Date.now()
  const clampedOffset = clampTimezoneOffsetMinutes(timezoneOffsetMinutes)
  if (clampedOffset !== undefined) {
    // getTimezoneOffset() returns UTC - local in minutes (e.g. UTC+8 => -480).
    const shifted = new Date(safeMs - clampedOffset * 60_000)
    const y = shifted.getUTCFullYear()
    const m = String(shifted.getUTCMonth() + 1).padStart(2, '0')
    const d = String(shifted.getUTCDate()).padStart(2, '0')
    return `${y}-${m}-${d}`
  }
  const local = new Date(safeMs)
  const y = local.getFullYear()
  const m = String(local.getMonth() + 1).padStart(2, '0')
  const d = String(local.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/**
 * Add a signed integer number of days to a valid `YYYY-MM-DD` calendar day.
 * @param day - Base `YYYY-MM-DD` calendar day string.
 * @param deltaDays - Signed number of days to shift.
 * @returns Shifted `YYYY-MM-DD` calendar day string.
 */
export function shiftCalendarDay(day: string, deltaDays: number): string {
  const year = Number(day.slice(0, 4))
  const month = Number(day.slice(5, 7))
  const date = Number(day.slice(8, 10))
  const shifted = new Date(Date.UTC(year, month - 1, date + deltaDays))
  const y = shifted.getUTCFullYear()
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0')
  const d = String(shifted.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/**
 * Type guard confirming a runtime value belongs to the closed 5-surface set.
 * @param value - Unknown runtime value to test.
 * @returns `true` if `value` is a valid {@link TokenUsageSource}.
 */
export function isTokenUsageSource(value: unknown): value is TokenUsageSource {
  return typeof value === 'string' && SOURCE_SET.has(value)
}

function toSafeNonNegInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(value))
}

function normalizeIdentifier(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim().slice(0, 128)
  return trimmed.length > 0 ? trimmed : fallback
}

/**
 * Normalize and validate an incoming token usage sample.
 * @param input - Raw token usage record input.
 * @param timezoneOffsetMinutes - Optional caller `Date.getTimezoneOffset()` in minutes for day bucketing.
 * @returns Normalized sample ready for SQLite upsert, or `null` when invalid or zero-usage.
 */
export function normalizeTokenUsageSample(
  input: TokenUsageRecordInput,
  timezoneOffsetMinutes?: number,
): NormalizedTokenUsageSample | null {
  if (!isTokenUsageSource(input.source)) return null
  const inputTokens = toSafeNonNegInt(input.inputTokens)
  const cacheReadTokens = toSafeNonNegInt(input.cacheReadTokens)
  const cacheWriteTokens = toSafeNonNegInt(input.cacheWriteTokens)
  const outputTokens = toSafeNonNegInt(input.outputTokens)
  const reasoningTokens = toSafeNonNegInt(input.reasoningTokens)
  const summed = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens
  const reportedTotal = toSafeNonNegInt(input.totalTokens)
  const totalTokens = Math.max(summed, reportedTotal)
  const callCount = input.callCount === undefined
    ? (totalTokens > 0 ? 1 : 0)
    : toSafeNonNegInt(input.callCount)
  if (totalTokens === 0 && callCount === 0) return null
  const updatedAtMs = typeof input.occurredAtMs === 'number' && Number.isFinite(input.occurredAtMs)
    ? Math.trunc(input.occurredAtMs)
    : Date.now()
  const day = typeof input.day === 'string' && isValidCalendarDay(input.day)
    ? input.day
    : formatLocalCalendarDay(updatedAtMs, timezoneOffsetMinutes)
  return {
    day,
    source: input.source,
    provider: normalizeIdentifier(input.provider, 'unknown'),
    model: normalizeIdentifier(input.model, 'unknown'),
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
    totalTokens,
    callCount,
    estimated: input.estimated === true,
    updatedAtMs,
  }
}

/**
 * Estimate USD / CNY reference spend and KV-cache savings for a single model bucket.
 * @param provider - Provider identifier used alongside `model` for rate matching.
 * @param model - Model identifier matched against the curated reference rate table.
 * @param counts - Token count breakdown for input, cache read/write, and output tokens.
 * @returns Rounded USD/CNY cost and cache-savings estimates, or `null` if the model has no reference rate.
 */
export function estimateModelReferenceCost(
  provider: string,
  model: string,
  counts: {
    readonly inputTokens: number
    readonly cacheReadTokens: number
    readonly cacheWriteTokens: number
    readonly outputTokens: number
  },
): { readonly usd: number; readonly cny: number; readonly cacheSavedUsd: number; readonly cacheSavedCny: number } | null {
  const haystack = `${provider}/${model}`
  const rate = REFERENCE_MODEL_RATES.find(entry => entry.pattern.test(model) || entry.pattern.test(haystack))
  if (rate === undefined) return null
  const perMillion = 1_000_000
  const usd = (
    counts.inputTokens * rate.input
    + counts.cacheReadTokens * rate.cacheRead
    + counts.cacheWriteTokens * rate.cacheWrite
    + counts.outputTokens * rate.output
  ) / perMillion
  const cacheSavedUsd = Math.max(0, counts.cacheReadTokens * (rate.input - rate.cacheRead) / perMillion)
  const round6 = (n: number): number => Math.round(n * 1_000_000) / 1_000_000
  const roundedUsd = round6(usd)
  const roundedSavedUsd = round6(cacheSavedUsd)
  return {
    usd: roundedUsd,
    cny: round6(roundedUsd * TOKEN_USAGE_USD_TO_CNY),
    cacheSavedUsd: roundedSavedUsd,
    cacheSavedCny: round6(roundedSavedUsd * TOKEN_USAGE_USD_TO_CNY),
  }
}
