/** Transparent 7-day local desktop rhythm summary card with inline two-step clear confirmation. */
import type React from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { CompanionUserRhythmSummary } from '@deepseek-ai/dsh-avenlo-companion/types'
import { HomeCard } from './HomeCard.tsx'
import { tp, type PersonaUiLocale } from './companion-persona-locales.ts'
import settings from './CompanionSettings.module.css'
import insights from './CompanionPersonaInsights.module.css'

/** Props for {@link CompanionRhythmCard}. */
export interface CompanionRhythmCardProps {
  readonly active?: boolean
  readonly ready: boolean
  readonly locale: PersonaUiLocale
  readonly getUserRhythmSummary?: ((signal: AbortSignal) => Promise<CompanionUserRhythmSummary>) | undefined
  readonly clearUserRhythm?: ((signal: AbortSignal) => Promise<unknown>) | undefined
}

const EMPTY_RHYTHM_SUMMARY: CompanionUserRhythmSummary = {
  hasSummary: false,
  recordedDays: 0,
  sampleDays: 0,
  totalBuckets: 0,
  activeStartHour: null,
  activeEndHour: null,
  peakFocusHours: [],
  peakRelaxHours: [],
  pacingHint: null,
}

function isAbortError(error: unknown): boolean {
  return (error instanceof Error || (typeof DOMException !== 'undefined' && error instanceof DOMException))
    && error.name === 'AbortError'
}

function formatHour(hour: number): string {
  const clamped = Math.max(0, Math.min(24, Math.trunc(hour)))
  return `${String(clamped).padStart(2, '0')}:00`
}

/**
 * Format an active start/end hour pair as an inclusive-to-exclusive `HH:00–HH:00` range.
 * @param startHour - First active hour bucket (`0..23`), or `null`.
 * @param endHour - Last active hour bucket (`0..23`), or `null`.
 * @returns Formatted range string, or `null` when either endpoint is missing.
 */
export function formatActiveHourWindow(startHour: number | null, endHour: number | null): string | null {
  if (startHour === null || endHour === null) return null
  if (!Number.isFinite(startHour) || !Number.isFinite(endHour)) return null
  const start = Math.max(0, Math.min(23, Math.trunc(startHour)))
  const end = Math.max(start, Math.min(23, Math.trunc(endHour)))
  return `${formatHour(start)}–${formatHour(end + 1)}`
}

/**
 * Collapse sorted hour buckets into readable contiguous `HH:00–HH:00` windows.
 * @param hours - Raw hour buckets (`0..23`).
 * @param separator - Join delimiter between disjoint spans.
 * @returns Formatted span list, or empty string when no valid hours exist.
 */
export function formatRhythmHourSpans(hours: readonly number[], separator: string): string {
  const sorted = [...new Set(hours.filter(h => Number.isInteger(h) && h >= 0 && h <= 23))].sort((a, b) => a - b)
  const first = sorted[0]
  if (first === undefined) return ''
  const ranges: string[] = []
  let start = first
  let prev = first
  for (let i = 1; i < sorted.length; i += 1) {
    const cur = sorted[i]
    if (cur === undefined) continue
    if (cur === prev + 1) {
      prev = cur
      continue
    }
    ranges.push(`${formatHour(start)}–${formatHour(prev + 1)}`)
    start = cur
    prev = cur
  }
  ranges.push(`${formatHour(start)}–${formatHour(prev + 1)}`)
  return ranges.join(separator)
}

function extractRemovedDays(result: unknown): number | undefined {
  if (typeof result === 'number' && Number.isFinite(result) && result >= 0) return Math.trunc(result)
  if (result !== null && typeof result === 'object' && 'removedDays' in result) {
    const raw = result.removedDays
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return Math.trunc(raw)
  }
  return undefined
}

/**
 * Displays the 7-day anonymized local desktop activity rhythm summary and provides inline two-step clearing.
 * @param props - Visibility, readiness, locale, and optional Host read/clear callbacks.
 * @returns Editorial hairline card, or `null` when neither read nor clear action is wired.
 */
export function CompanionRhythmCard({
  active = true,
  ready,
  locale,
  getUserRhythmSummary,
  clearUserRhythm,
}: CompanionRhythmCardProps): React.JSX.Element | null {
  const [summary, setSummary] = useState<CompanionUserRhythmSummary | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [confirmClear, setConfirmClear] = useState(false)
  const [clearing, setClearing] = useState(false)
  const [clearError, setClearError] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<string | null>(null)
  const [reloadNonce, setReloadNonce] = useState(0)
  const clearControllerRef = useRef<AbortController | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      clearControllerRef.current?.abort()
      clearControllerRef.current = null
    }
  }, [])

  useEffect(() => {
    if (!active || getUserRhythmSummary === undefined) return undefined
    const controller = new AbortController()
    setLoading(true)
    setLoadError(null)
    void getUserRhythmSummary(controller.signal).then(
      (data) => {
        if (controller.signal.aborted || !mountedRef.current) return
        setSummary(data)
        setLoading(false)
      },
      (cause: unknown) => {
        if (controller.signal.aborted || !mountedRef.current || isAbortError(cause)) return
        setLoadError(cause instanceof Error && cause.message.trim().length > 0
          ? cause.message
          : tp(locale, 'rhythmLoadFailed'))
        setLoading(false)
      },
    )
    return () => { controller.abort() }
  }, [active, getUserRhythmSummary, reloadNonce, locale])

  const handleRetryLoad = useCallback(() => {
    setReloadNonce(n => n + 1)
  }, [])

  const handleCancelClear = useCallback(() => {
    setConfirmClear(false)
  }, [])

  const handleRefresh = useCallback(() => {
    setFeedback(null)
    setClearError(null)
    setReloadNonce(n => n + 1)
  }, [])

  const handleStartClear = useCallback(() => {
    setFeedback(null)
    setClearError(null)
    setConfirmClear(true)
  }, [])

  const handleConfirmClear = useCallback((): void => {
    if (clearUserRhythm === undefined || clearing || !ready) return
    clearControllerRef.current?.abort()
    const controller = new AbortController()
    clearControllerRef.current = controller
    setClearing(true)
    setClearError(null)
    setFeedback(null)

    void clearUserRhythm(controller.signal).then(
      (result) => {
        if (clearControllerRef.current === controller) clearControllerRef.current = null
        if (controller.signal.aborted || !mountedRef.current) return
        const removedDays = extractRemovedDays(result)
        setSummary(EMPTY_RHYTHM_SUMMARY)
        setConfirmClear(false)
        setClearing(false)
        setFeedback(
          removedDays !== undefined && removedDays > 0
            ? tp(locale, 'rhythmClearedDoneWithDays', { days: removedDays })
            : tp(locale, 'rhythmClearedDone'),
        )
      },
      (cause: unknown) => {
        if (clearControllerRef.current === controller) clearControllerRef.current = null
        if (controller.signal.aborted || !mountedRef.current || isAbortError(cause)) return
        setClearing(false)
        setConfirmClear(false)
        setClearError(cause instanceof Error && cause.message.trim().length > 0
          ? cause.message
          : tp(locale, 'rhythmClearFailed'))
      },
    )
  }, [clearUserRhythm, clearing, locale, ready])

  if (getUserRhythmSummary === undefined && clearUserRhythm === undefined) return null

  const recordedDays = summary?.recordedDays ?? 0
  const hasStoredData = summary === null
    ? getUserRhythmSummary === undefined
    : (summary.recordedDays > 0 || summary.totalBuckets > 0 || summary.hasSummary)

  const separator = locale === 'zh' ? '、' : ', '
  const activeWindow = summary === null ? null : formatActiveHourWindow(summary.activeStartHour, summary.activeEndHour)
  const focusSpans = summary === null ? '' : formatRhythmHourSpans(summary.peakFocusHours, separator)
  const relaxSpans = summary === null ? '' : formatRhythmHourSpans(summary.peakRelaxHours, separator)
  const headerStatus = recordedDays > 0
    ? tp(locale, 'rhythmRecordedSummary', { days: recordedDays })
    : tp(locale, 'rhythmZeroBadge')

  return (
    <HomeCard
      title={tp(locale, 'rhythmCardTitle')}
      subtitle={tp(locale, 'rhythmCardSubtitle')}
      className={settings.editorCard ?? ''}
      extra={
        <span className={insights.rhythmHeaderReadout} data-rhythm-days={recordedDays} data-active={recordedDays > 0 ? 'true' : undefined}>
          <span>{headerStatus}</span>
        </span>
      }
    >
      <div className={insights.rhythmBody}>
        {feedback !== null && <p className={insights.inlineNotice} role="status">{feedback}</p>}
        {clearError !== null && <p className={insights.inlineAlert} role="alert">{clearError}</p>}

        {loading && summary === null && (
          <p className={insights.mutedLine} role="status">{tp(locale, 'rhythmLoading')}</p>
        )}

        {loadError !== null && summary === null && (
          <div className={insights.inlineAlert} role="alert">
            <span>{loadError}</span>
            <Button size="sm" variant="outline" disabled={!ready} onClick={handleRetryLoad}>
              {tp(locale, 'rhythmRetry')}
            </Button>
          </div>
        )}

        {summary !== null && summary.hasSummary && (
          <>
            <dl className={insights.rhythmMetrics}>
              <div className={insights.rhythmMetricCell}>
                <dt>{tp(locale, 'rhythmActiveHoursLabel')}</dt>
                <dd>{activeWindow ?? '—'}</dd>
              </div>
              <div className={insights.rhythmMetricCell}>
                <dt>{tp(locale, 'rhythmPeakFocusLabel')}</dt>
                <dd>{focusSpans || tp(locale, 'rhythmWindowNone')}</dd>
              </div>
              <div className={insights.rhythmMetricCell}>
                <dt>{tp(locale, 'rhythmPeakRelaxLabel')}</dt>
                <dd>{relaxSpans || tp(locale, 'rhythmWindowNone')}</dd>
              </div>
            </dl>
            {summary.pacingHint !== null && summary.pacingHint.trim().length > 0 && (
              <p className={insights.rhythmPacingHint}>{summary.pacingHint}</p>
            )}
            <p className={insights.mutedLine}>
              {tp(locale, 'rhythmSampleMeta', { days: summary.sampleDays, buckets: summary.totalBuckets })}
            </p>
          </>
        )}

        {summary !== null && !summary.hasSummary && (
          <div className={insights.rhythmEmptyBlock} data-rhythm-empty="true">
            <p className={insights.rhythmEmptyTitle}>{tp(locale, 'rhythmEmptyTitle')}</p>
            <p className={insights.mutedLine}>
              {summary.recordedDays > 0
                ? tp(locale, 'rhythmPartialHint', { days: summary.recordedDays, buckets: summary.totalBuckets })
                : tp(locale, 'rhythmEmptyHint')}
            </p>
          </div>
        )}

        {confirmClear ? (
          <div className={insights.inlineConfirmBar} role="region" aria-label={tp(locale, 'rhythmClearAction')}>
            <p className={insights.inlineConfirmText}>{tp(locale, 'rhythmClearConfirmPrompt')}</p>
            <div className={insights.inlineConfirmActions}>
              <Button
                size="sm"
                variant="outline"
                disabled={clearing}
                onClick={handleCancelClear}
              >
                {tp(locale, 'rhythmClearCancelBtn')}
              </Button>
              <Button
                size="sm"
                variant="outline"
                className={insights.dangerSolidBtn}
                disabled={!ready || clearing}
                onClick={handleConfirmClear}
              >
                {clearing ? tp(locale, 'rhythmClearingBtn') : tp(locale, 'rhythmClearConfirmBtn')}
              </Button>
            </div>
          </div>
        ) : (
          <div className={insights.rhythmFooter}>
            <div className={insights.rhythmFooterActions}>
              {getUserRhythmSummary !== undefined && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!ready || loading || clearing}
                  onClick={handleRefresh}
                >
                  {tp(locale, 'rhythmRefresh')}
                </Button>
              )}
              {clearUserRhythm !== undefined && (
                <Button
                  size="sm"
                  variant="ghost"
                  className={insights.dangerGhostBtn}
                  disabled={!ready || loading || clearing || !hasStoredData}
                  title={!hasStoredData ? tp(locale, 'rhythmClearEmptyHint') : undefined}
                  onClick={handleStartClear}
                >
                  {tp(locale, 'rhythmClearAction')}
                </Button>
              )}
            </div>
          </div>
        )}
      </div>
    </HomeCard>
  )
}
