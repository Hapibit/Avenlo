/**
 * Pure formatting and calendar-week alignment helpers for Avenlo's Token Statistics & Heatmap UI.
 */
import type { TokenUsageHeatmapCell, TokenUsageSource } from '@deepseek-ai/dsh-avenlo-companion/types'
import type { TokenUsageKey, TokenUsageTranslate } from './token-usage-locales.ts'

/** One calendar week column (Monday=0 .. Sunday=6) aligned for GitHub-style heatmap rendering. */
export interface HeatmapWeekColumn {
  readonly weekKey: string
  readonly monthLabelKey: TokenUsageKey | null
  readonly slots: readonly (TokenUsageHeatmapCell | null)[]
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
  const rawWeeks: { readonly weekKey: string; readonly slots: readonly (TokenUsageHeatmapCell | null)[] }[] = []
  for (let w = 0; w < padded.length; w += 7) {
    const slots = padded.slice(w, w + 7)
    const firstActive = slots.find((c): c is TokenUsageHeatmapCell => c !== null)
    rawWeeks.push({ weekKey: firstActive?.day ?? `pad-${w}`, slots })
  }

  let lastLabeledMonth = -1
  let lastLabeledWeekIdx = -10
  for (let idx = 0; idx < rawWeeks.length; idx += 1) {
    const entry = rawWeeks[idx]
    if (entry === undefined) continue
    const { slots, weekKey } = entry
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
    weeks.push({ weekKey, monthLabelKey, slots })
  }
  return weeks
}

/** Format a token count compactly (`1.24M`, `48.2K`, `920`) for KPI cards and axis legends. */
export function formatCompactTokens(value: number): string {
  const safe = Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0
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

/** Resolve human-friendly primary & optional secondary labels for a model breakdown row. */
export function formatModelDisplay(
  provider: string,
  model: string,
  t: TokenUsageTranslate,
): { readonly primary: string; readonly secondary: string | null } {
  if (model === 'other' && provider === 'other') {
    return { primary: t('otherModelsLabel'), secondary: null }
  }
  if (provider === 'companion-background' || model.startsWith('companion-')) {
    return { primary: t('syntheticCompanionModel'), secondary: null }
  }
  if (model === 'video-surf' || provider.startsWith('surf-')) {
    return { primary: t('syntheticSurfModel'), secondary: null }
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
