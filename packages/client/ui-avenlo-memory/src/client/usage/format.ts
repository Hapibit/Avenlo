/**
 * Pure formatting and calendar-week alignment helpers for Avenlo's Token Statistics & Heatmap UI.
 */
import type { TokenUsageHeatmapCell, TokenUsageSource } from '@deepseek-ai/dsh-avenlo-companion/types'
import type { TokenUsageKey, TokenUsageTranslate } from './token-usage-locales.ts'

/** One calendar week column (Monday=0 .. Sunday=6) aligned for 3-mode dot matrix rendering. */
export interface HeatmapWeekColumn {
  readonly weekKey: string
  readonly weekStartDay: string
  readonly monthLabelKey: TokenUsageKey | null
  readonly slots: readonly (TokenUsageHeatmapCell | null)[]
  readonly weekTotalTokens: number
}

/** One week's vertical dot-stack metrics for Weekly or Cumulative modes. */
export interface WeeklyBarMetric {
  readonly weekKey: string
  readonly weekStartDay: string
  readonly totalTokens: number
  readonly filledDots: number
}

const MONTH_KEYS: readonly TokenUsageKey[] = [
  'month1', 'month2', 'month3', 'month4', 'month5', 'month6',
  'month7', 'month8', 'month9', 'month10', 'month11', 'month12',
] as const

const SOURCE_KEYS: Readonly<Record<TokenUsageSource, TokenUsageKey>> = {
  chat: 'sourceChat',
  qq: 'sourceQq',
  voice: 'sourceVoice',
  surf: 'sourceSurf',
  companion: 'sourceCompanion',
}

/** Return the Monday-indexed weekday (`0 = Mon .. 6 = Sun`) for a `YYYY-MM-DD` date string. */
export function mondayWeekdayIndex(day: string): number {
  const year = Number(day.slice(0, 4))
  const month = Number(day.slice(5, 7))
  const date = Number(day.slice(8, 10))
  const utcDay = new Date(Date.UTC(year, month - 1, date)).getUTCDay()
  return (utcDay + 6) % 7
}

/** Shift a `YYYY-MM-DD` date string by `deltaDays` in UTC without local-DST drift. */
function shiftUtcDay(day: string, deltaDays: number): string {
  const year = Number(day.slice(0, 4))
  const month = Number(day.slice(5, 7))
  const date = Number(day.slice(8, 10))
  const shifted = new Date(Date.UTC(year, month - 1, date + deltaDays))
  const y = shifted.getUTCFullYear()
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0')
  const d = String(shifted.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/** Parse numeric year/month/day parts from `YYYY-MM-DD`. */
function parseIsoDayParts(day: string): { readonly year: number; readonly monthKey: TokenUsageKey; readonly date: number } {
  const year = Number(day.slice(0, 4))
  const monthNum = Number(day.slice(5, 7))
  const date = Number(day.slice(8, 10))
  const monthKey = MONTH_KEYS[Math.max(0, Math.min(11, monthNum - 1))] ?? 'month1'
  return { year, monthKey, date }
}

/** Format the 1st line of the Daily activity tooltip (e.g. `12月27日` / `Dec 27`). */
export function formatActivityDailyDate(day: string, t: TokenUsageTranslate): string {
  const { monthKey, date } = parseIsoDayParts(day)
  return t('tooltipDailyDate', { month: t(monthKey), day: date })
}

/** Format the 1st line of the Weekly activity tooltip (e.g. `2026年10月26日起的一周`). */
export function formatActivityWeeklyDate(weekStartDay: string, t: TokenUsageTranslate): string {
  const { year, monthKey, date } = parseIsoDayParts(weekStartDay)
  return t('tooltipWeeklyDate', { year, month: t(monthKey), day: date })
}

/** Format the 1st line of the Cumulative activity tooltip (e.g. `累计至 2026年10月11日起的一周`). */
export function formatActivityCumulativeDate(weekStartDay: string, t: TokenUsageTranslate): string {
  const { year, monthKey, date } = parseIsoDayParts(weekStartDay)
  return t('tooltipCumulativeDate', { year, month: t(monthKey), day: date })
}

/** Map a non-negative value against a positive peak into `0..7` bottom-up filled dots (`> 0` always maps to `1..7`). */
function mapTokensToDots(tokens: number, maxTokens: number): number {
  if (!Number.isFinite(tokens) || tokens <= 0 || !Number.isFinite(maxTokens) || maxTokens <= 0) {
    return 0
  }
  return Math.max(1, Math.min(7, Math.round((tokens / maxTokens) * 7)))
}

/** Compute weekly (`1..7` dots) or monotonic cumulative (`1..7` dots) stack heights for every week column. */
export function buildWeeklyBarMetrics(
  weeks: readonly HeatmapWeekColumn[],
  mode: 'weekly' | 'cumulative',
): readonly WeeklyBarMetric[] {
  if (mode === 'weekly') {
    let maxWeek = 0
    for (const w of weeks) {
      if (w.weekTotalTokens > maxWeek) maxWeek = w.weekTotalTokens
    }
    return weeks.map(w => ({
      weekKey: w.weekKey,
      weekStartDay: w.weekStartDay,
      totalTokens: w.weekTotalTokens,
      filledDots: mapTokensToDots(w.weekTotalTokens, maxWeek),
    }))
  }

  let running = 0
  const runningTotals = weeks.map((w) => {
    running += w.weekTotalTokens
    return running
  })
  const finalTotal = runningTotals[runningTotals.length - 1] ?? 0
  return weeks.map((w, idx) => {
    const cumTotal = runningTotals[idx] ?? 0
    return {
      weekKey: w.weekKey,
      weekStartDay: w.weekStartDay,
      totalTokens: cumTotal,
      filledDots: mapTokensToDots(cumTotal, finalTotal),
    }
  })
}

/**
 * Group contiguous daily heatmap cells into Monday-to-Sunday columns with non-overlapping month labels.
 * @param cells - Ordered contiguous daily cells (`oldest -> newest`).
 * @returns Week columns ready for CSS Grid rendering.
 */
export function buildHeatmapWeeks(cells: readonly TokenUsageHeatmapCell[]): readonly HeatmapWeekColumn[] {
  if (cells.length === 0) return []
  const firstCell = cells[0]
  if (firstCell === undefined) return []
  const leadingPad = mondayWeekdayIndex(firstCell.day)
  const padded: (TokenUsageHeatmapCell | null)[] = [
    ...Array.from<null>({ length: leadingPad }).fill(null),
    ...cells,
  ]
  while (padded.length % 7 !== 0) padded.push(null)

  const weeks: HeatmapWeekColumn[] = []
  const rawWeeks: {
    readonly weekKey: string
    readonly weekStartDay: string
    readonly slots: readonly (TokenUsageHeatmapCell | null)[]
    readonly weekTotalTokens: number
  }[] = []
  for (let w = 0; w < padded.length; w += 7) {
    const slots = padded.slice(w, w + 7)
    const firstActiveIdx = slots.findIndex(c => c !== null)
    const firstActive = firstActiveIdx >= 0 ? slots[firstActiveIdx] : null
    const weekStartDay = firstActive !== undefined && firstActive !== null
      ? (firstActiveIdx === 0 ? firstActive.day : shiftUtcDay(firstActive.day, -firstActiveIdx))
      : `pad-${w}`
    let weekTotalTokens = 0
    for (const slot of slots) {
      if (slot !== null && Number.isFinite(slot.totalTokens) && slot.totalTokens > 0) {
        weekTotalTokens += slot.totalTokens
      }
    }
    rawWeeks.push({
      weekKey: firstActive?.day ?? `pad-${w}`,
      weekStartDay,
      slots,
      weekTotalTokens,
    })
  }

  let lastLabeledMonth = -1
  let lastLabeledWeekIdx = -10
  for (let idx = 0; idx < rawWeeks.length; idx += 1) {
    const entry = rawWeeks[idx]
    if (entry === undefined) continue
    const { slots, weekKey, weekStartDay, weekTotalTokens } = entry
    const firstActive = slots.find((c): c is TokenUsageHeatmapCell => c !== null)
    let monthLabelKey: TokenUsageKey | null = null
    if (firstActive !== undefined) {
      const monthStart = slots.find(c => c !== null && c.day.endsWith('-01'))
      // Only label the leading partial week if no month-start falls within the next 3 columns (prevents 12月/1月 overlap).
      const upcomingMonthStart = idx === 0
        && rawWeeks.slice(1, 4).some(next => next.slots.some(c => c !== null && c.day.endsWith('-01')))
      const anchor = monthStart ?? (idx === 0 && !upcomingMonthStart ? firstActive : undefined)
      if (anchor !== undefined && idx - lastLabeledWeekIdx >= 3) {
        const monthNum = Number(anchor.day.slice(5, 7))
        if (monthNum >= 1 && monthNum <= 12 && monthNum !== lastLabeledMonth) {
          monthLabelKey = MONTH_KEYS[monthNum - 1] ?? null
          lastLabeledMonth = monthNum
          lastLabeledWeekIdx = idx
        }
      }
    }
    weeks.push({ weekKey, weekStartDay, monthLabelKey, slots, weekTotalTokens })
  }
  return weeks
}

function trimUnitDecimal(num: number, digits: number): string {
  return num.toFixed(digits).replace(/\.?0+$/u, '')
}

/**
 * Format a token count compactly using locale-appropriate units:
 * Chinese uses strictly two units (`万` for >=10^4, `亿` for >=10^8, exact integer below 10^4);
 * English uses `K` / `M` / `B`.
 */
export function formatCompactTokens(value: number, t?: TokenUsageTranslate): string {
  const safe = Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0
  if (t !== undefined && t('tokenUnitWan') === '万' && t('tokenUnitYi') === '亿') {
    if (safe >= 100_000_000) {
      return `${trimUnitDecimal(safe / 100_000_000, safe >= 10_000_000_000 ? 1 : 2)} ${t('tokenUnitYi')}`
    }
    if (safe >= 10_000) {
      return `${trimUnitDecimal(safe / 10_000, safe >= 1_000_000 ? 1 : 2)} ${t('tokenUnitWan')}`
    }
    return safe.toLocaleString('en-US')
  }
  if (safe >= 1_000_000_000) return `${(safe / 1_000_000_000).toFixed(2)}B`
  if (safe >= 1_000_000) return `${(safe / 1_000_000).toFixed(safe >= 100_000_000 ? 1 : 2)}M`
  if (safe >= 10_000) return `${(safe / 1_000).toFixed(1)}K`
  if (safe >= 1_000) return `${(safe / 1_000).toFixed(2)}K`
  return String(safe)
}

/** Format an exact integer token count with thousands separators for tables and detail readouts. */
export function formatFullTokens(value: number): string {
  const safe = Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0
  return safe.toLocaleString('en-US')
}

/** Format a ratio in `0..1` as a uniform 1-decimal percentage (`68.4%`, `0.0%`). */
export function formatPercent(ratio: number): string {
  if (!Number.isFinite(ratio) || ratio <= 0) return '0.0%'
  const pct = Math.min(100, Math.max(0, ratio * 100))
  return `${pct.toFixed(1)}%`
}

/** Format a local reference spend amount with uniform 2-decimal precision (`¥` for zh, `$` for en). */
export function formatReferenceCost(
  usd: number | null,
  cny: number | null,
  t: TokenUsageTranslate,
): string {
  if (usd === null || cny === null) return t('noValue')
  const prefix = t('currencyPrefix')
  const amount = prefix === '¥' ? cny : usd
  if (!Number.isFinite(amount) || amount <= 0) return `${prefix}0.00`
  if (amount < 0.01) return `${prefix}<0.01`
  return `${prefix}${amount.toFixed(2)}`
}

/** Resolve the localized label for one of Avenlo's 5 tracked execution surfaces. */
export function formatSourceLabel(source: TokenUsageSource, t: TokenUsageTranslate): string {
  return t(SOURCE_KEYS[source])
}

/** Resolve the localized measurement-basis label (`Exact` / `Estimated` / `Mixed`). */
export function formatAccuracyLabel(
  exactTokens: number,
  estimatedTokens: number,
  t: TokenUsageTranslate,
): string {
  if (exactTokens > 0 && estimatedTokens > 0) return t('accuracyMixed')
  if (estimatedTokens > 0) return t('accuracyEstimated')
  return t('accuracyExact')
}

const COMPANION_MODEL_KEYS: Readonly<Record<string, TokenUsageKey>> = {
  'companion-diary': 'companionModelDiary',
  'companion-daily': 'companionModelDaily',
  'companion-weekly': 'companionModelWeekly',
  'companion-monthly': 'companionModelMonthly',
  'companion-dayplan': 'companionModelDayplan',
  'companion-tomorrow': 'companionModelTomorrow',
  'companion-schedule': 'companionModelSchedule',
}

/** Resolve human-friendly primary & optional secondary labels for a model breakdown row. */
export function formatModelDisplay(
  provider: string,
  model: string,
  t: TokenUsageTranslate,
): { readonly primary: string; readonly secondary: string | null } {
  if (model === 'other' && provider === 'other') {
    return { primary: t('otherModelsLabel'), secondary: null }
  }
  const companionKey = COMPANION_MODEL_KEYS[model]
  if (companionKey !== undefined) {
    return { primary: t(companionKey), secondary: t('companionTaskEstimate') }
  }
  if (provider === 'companion-background' || model.startsWith('companion-')) {
    const suffix = model.startsWith('companion-') ? model.slice('companion-'.length) : model
    return {
      primary: t('syntheticCompanionModel'),
      secondary: suffix.length > 0 && suffix !== 'background'
        ? `${suffix} · ${t('companionTaskEstimate')}`
        : t('companionTaskEstimate'),
    }
  }
  if (model === 'video-surf' || provider.startsWith('surf-')) {
    const surfPlatform = provider.startsWith('surf-') ? provider.slice('surf-'.length) : ''
    const secondary = model !== 'video-surf' && model.length > 0
      ? model
      : surfPlatform.length > 0 && surfPlatform !== 'surf'
        ? surfPlatform
        : null
    return {
      primary: t('syntheticSurfModel'),
      secondary,
    }
  }
  return {
    primary: model,
    secondary: provider.length > 0 && provider !== 'unknown' ? provider : null,
  }
}

/** Compute cache hit ratio for a single heatmap cell. */
export function cellCacheHitRate(cell: TokenUsageHeatmapCell): number {
  const denom = cell.inputTokens + cell.cacheReadTokens + cell.cacheWriteTokens
  return denom > 0 ? Math.min(1, cell.cacheReadTokens / denom) : 0
}
