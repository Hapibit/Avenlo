import { PANIC_HIDE_PET_EVENT, PANIC_TOGGLE_EVENT } from '../PanicSwitch.tsx'
import { translateQqErrorCode, type QqLocale, type QqTranslator } from './locales.ts'
import { createQqSurfTranslator } from './locales/surf.ts'
import type { QqSurfRuntimeStatus } from './qq-contract.ts'

function startOfLocalDayMs(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

/**
 * Format a Bilibili cooldown deadline with day context (`HH:MM`, `明日 HH:MM` / `Tomorrow HH:MM`, or `MM-DD HH:MM`).
 * @param timestampMs - Future cooldown expiry epoch in milliseconds.
 * @param locale - Active UI locale.
 * @param nowMs - Reference current time in milliseconds.
 * @returns Localized human-readable deadline text.
 */
export function formatSurfCooldownTime(
  timestampMs: number,
  locale: QqLocale,
  nowMs = Date.now(),
): string {
  const target = new Date(timestampMs)
  const now = new Date(nowMs)
  const hh = String(target.getHours()).padStart(2, '0')
  const mm = String(target.getMinutes()).padStart(2, '0')
  const hhmm = `${hh}:${mm}`
  const dayDiff = Math.round((startOfLocalDayMs(target) - startOfLocalDayMs(now)) / 86_400_000)
  if (dayDiff <= 0) return hhmm
  if (dayDiff === 1) return locale === 'en' ? `Tomorrow ${hhmm}` : `明日 ${hhmm}`
  const mo = String(target.getMonth() + 1).padStart(2, '0')
  const dy = String(target.getDate()).padStart(2, '0')
  return `${mo}-${dy} ${hhmm}`
}

/** Return `true` when Bilibili surfing is currently inside an active risk-control cooldown window. */
export function isSurfCoolingDown(
  surfStatus: QqSurfRuntimeStatus | undefined,
  nowMs = Date.now(),
): boolean {
  return surfStatus?.pausedUntilMs !== null
    && surfStatus?.pausedUntilMs !== undefined
    && surfStatus.pausedUntilMs > nowMs
}

function readDouyinPausedUntilMs(surfStatus: QqSurfRuntimeStatus | undefined): number | null {
  if (!surfStatus || !('douyinPausedUntilMs' in surfStatus)) return null
  const raw: unknown = Reflect.get(surfStatus, 'douyinPausedUntilMs')
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : null
}

/** Resolve the fill-free status tone and label for the Bilibili surf status readout. */
export function resolveSurfPillMeta(
  surfStatus: QqSurfRuntimeStatus | undefined,
  triggering: boolean,
  locale: QqLocale,
  t: QqTranslator,
  nowMs = Date.now(),
): { readonly tone: 'neutral' | 'info' | 'warning' | 'success'; readonly label: string } {
  if (triggering || surfStatus?.running) {
    return { tone: 'info', label: t.surfStatusRunning }
  }
  if (isSurfCoolingDown(surfStatus, nowMs) && surfStatus?.pausedUntilMs !== null && surfStatus?.pausedUntilMs !== undefined) {
    return {
      tone: 'warning',
      label: t.surfStatusCooldown(formatSurfCooldownTime(surfStatus.pausedUntilMs, locale, nowMs)),
    }
  }
  if (!surfStatus?.enabled) {
    return { tone: 'neutral', label: t.surfStatusDisabled }
  }
  return { tone: 'success', label: t.surfStatusWaitingIdle }
}

/** Return a descriptive tooltip title explaining why the manual surf button is disabled, or `undefined` when enabled. */
export function resolveSurfTriggerDisabledTitle(opts: {
  readonly triggering: boolean
  readonly surfStatus: QqSurfRuntimeStatus | undefined
  readonly silentLatchActive: boolean
  readonly locale: QqLocale
  readonly t: QqTranslator
  readonly nowMs?: number | undefined
}): string | undefined {
  const { triggering, surfStatus, silentLatchActive, locale, t } = opts
  const nowMs = opts.nowMs ?? Date.now()
  if (triggering || surfStatus?.running) return t.surfStatusRunning
  if (silentLatchActive) return translateQqErrorCode('qq.err.surf_silent_active', locale)
  if (surfStatus?.enabled === false) return translateQqErrorCode('qq.err.surf_disabled', locale)
  if (isSurfCoolingDown(surfStatus, nowMs) && surfStatus?.pausedUntilMs !== null && surfStatus?.pausedUntilMs !== undefined) {
    return t.surfStatusCooldown(formatSurfCooldownTime(surfStatus.pausedUntilMs, locale, nowMs))
  }
  return undefined
}

const SURF_NON_SKIP_REASONS: ReadonlySet<string> = new Set([
  'surfed_popular_bilibili',
  'surfed_trending_douyin',
  'surfed_popular_douyin',
  'surfed_douyin_hot',
  'surfed_douyin',
  'idle_window_open',
])

/** Return `true` when `reason` represents a normal surf completion or open idle window rather than a skip. */
export function isSurfNonSkipReason(reason: string): boolean {
  return SURF_NON_SKIP_REASONS.has(reason)
}

/**
 * Validate and normalize an external video URL, accepting ONLY strict `https:` origins with a non-empty host.
 * Rejects `javascript:`, `data:`, `http:`, `file:`, and malformed strings.
 * @param raw - Optional untrusted URL string from surf history.
 * @returns Safe normalized `https://` URL string, or `null` if invalid/unsafe.
 */
export function toSafeHttpsUrl(raw: string | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:' || !parsed.hostname) return null
    return parsed.toString()
  } catch {
    return null
  }
}

/** Return a descriptive tooltip explaining why the Douyin manual surf button is disabled, or `undefined` when enabled. */
export function resolveDouyinTriggerDisabledTitle(opts: {
  readonly triggering: boolean
  readonly surfStatus: QqSurfRuntimeStatus | undefined
  readonly silentLatchActive: boolean
  readonly locale: QqLocale
  readonly t: QqTranslator
  readonly nowMs?: number | undefined
}): string | undefined {
  const { triggering, surfStatus, silentLatchActive, locale, t } = opts
  const nowMs = opts.nowMs ?? Date.now()
  if (triggering || surfStatus?.running) return t.surfStatusRunning
  if (silentLatchActive) return translateQqErrorCode('qq.err.surf_silent_active', locale)
  if (surfStatus?.enabled === false) return translateQqErrorCode('qq.err.surf_disabled', locale)
  const douyinPaused = readDouyinPausedUntilMs(surfStatus)
  if (douyinPaused !== null && douyinPaused > nowMs) {
    return t.surfStatusCooldown(formatSurfCooldownTime(douyinPaused, locale, nowMs))
  }
  return undefined
}

/** Derived surf status, skip readout, and platform trigger button guards for `QqLedgerPanel`. */
export interface QqSurfControlsView {
  readonly pillMeta: { readonly tone: 'neutral' | 'info' | 'warning' | 'success'; readonly label: string }
  readonly douyinCooldownLabel: string | null
  readonly skipReason: string | null
  readonly biliDisabled: boolean
  readonly biliTitle: string | undefined
  readonly douyinDisabled: boolean
  readonly douyinTitle: string | undefined
}

/** Resolve all surf status & trigger-button disable guards in one pure pass. */
export function resolveSurfControlsView(opts: {
  readonly surfStatus: QqSurfRuntimeStatus | undefined
  readonly silentLatchActive: boolean
  readonly triggering: boolean
  readonly saving: boolean
  readonly locale: QqLocale
  readonly t: QqTranslator
  readonly nowMs?: number | undefined
}): QqSurfControlsView {
  const { surfStatus, silentLatchActive, triggering, saving, locale, t } = opts
  const nowMs = opts.nowMs ?? Date.now()
  const baseDisabled = triggering || saving || surfStatus?.running === true || silentLatchActive || surfStatus?.enabled === false
  const douyinPaused = readDouyinPausedUntilMs(surfStatus)
  const surfT = createQqSurfTranslator(locale)
  return {
    pillMeta: resolveSurfPillMeta(surfStatus, triggering, locale, t, nowMs),
    douyinCooldownLabel: douyinPaused !== null && douyinPaused > nowMs
      ? `${surfT.douyinCooldownPrefix}${t.surfStatusCooldown(formatSurfCooldownTime(douyinPaused, locale, nowMs))}`
      : null,
    skipReason: surfStatus?.lastReason && !isSurfNonSkipReason(surfStatus.lastReason)
      ? translateQqErrorCode(surfStatus.lastReason, locale)
      : null,
    biliDisabled: baseDisabled || isSurfCoolingDown(surfStatus, nowMs),
    biliTitle: resolveSurfTriggerDisabledTitle({ triggering, surfStatus, silentLatchActive, locale, t, nowMs }),
    douyinDisabled: baseDisabled || (douyinPaused !== null && douyinPaused > nowMs),
    douyinTitle: resolveDouyinTriggerDisabledTitle({ triggering, surfStatus, silentLatchActive, locale, t, nowMs }),
  }
}

/** Extract the intended silence target boolean from a `PANIC_TOGGLE_EVENT` or `PANIC_HIDE_PET_EVENT`. */
export function readEventSilenceTarget(event: Event): boolean | undefined {
  const detail: unknown = Reflect.get(event, 'detail')
  if (typeof detail !== 'object' || detail === null) return undefined
  if (event.type === PANIC_TOGGLE_EVENT) {
    const rawMuted: unknown = Reflect.get(detail, 'muted')
    return typeof rawMuted === 'boolean' ? rawMuted : undefined
  }
  if (event.type === PANIC_HIDE_PET_EVENT) {
    const rawHidden: unknown = Reflect.get(detail, 'hidden')
    return typeof rawHidden === 'boolean' ? rawHidden : undefined
  }
  return undefined
}

/** Narrow an unknown value attached via `PANIC_TOGGLE_RESULT_SYMBOL` to a `PromiseLike<boolean>`. */
export function isPromiseLikeBoolean(value: unknown): value is PromiseLike<boolean> {
  return (typeof value === 'object' || typeof value === 'function')
    && value !== null
    && typeof Reflect.get(value, 'then') === 'function'
}
