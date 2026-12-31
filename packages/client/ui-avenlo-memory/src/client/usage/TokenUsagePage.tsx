/**
 * Full-screen Token Statistics & Calendar Heatmap workspace (`main` slot `'avenlo-token-usage'`).
 * Opens directly into live local telemetry following `DESIGN.md` Scheme A without decorative chrome.
 */
import type React from 'react'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  TokenUsageDayDetail,
  TokenUsageOverview,
  TokenUsageOverviewQuery,
  TokenUsageRangeDays,
  TokenUsageSource,
  TokenUsageSourceFilter,
} from '@deepseek-ai/dsh-avenlo-companion/types'
import {
  formatCompactTokens,
  formatFullTokens,
  formatPercent,
  formatReferenceCost,
  formatSourceLabel,
} from './format.ts'
import { TOKEN_USAGE_PANEL_ID, type TOKEN_USAGE_NS } from './token-usage-locales.ts'
import { TokenBreakdownTables } from './TokenBreakdownTables.tsx'
import { TokenDayDetailPanel } from './TokenDayDetailPanel.tsx'
import { TokenHeatmapGrid, type TokenActivityMode } from './TokenHeatmapGrid.tsx'
import css from './TokenUsagePage.module.css'

export { TOKEN_USAGE_PANEL_ID }

const TOKEN_USAGE_PENDING_TIMEOUT_MS = 10_000
const TOKEN_USAGE_DEFAULT_DAYS: TokenUsageRangeDays = 365
const ACTIVITY_MODES: readonly { readonly value: TokenActivityMode; readonly labelKey: 'activityModeDaily' | 'activityModeWeekly' | 'activityModeCumulative' }[] = [
  { value: 'daily', labelKey: 'activityModeDaily' },
  { value: 'weekly', labelKey: 'activityModeWeekly' },
  { value: 'cumulative', labelKey: 'activityModeCumulative' },
] as const
const CORE_SOURCE_FILTER_OPTIONS: readonly TokenUsageSourceFilter[] = [
  'all',
  'chat',
] as const
const OPTIONAL_EXTENSION_SOURCE_ORDER: readonly TokenUsageSource[] = [
  'qq',
  'voice',
  'companion',
] as const

function noopSubscribe(): () => void {
  return () => {}
}

function isAbortErrorLike(error: unknown): boolean {
  return typeof error === 'object' && error !== null && Reflect.get(error, 'name') === 'AbortError'
}

function isTokenUsageOverviewShape(value: unknown): value is TokenUsageOverview {
  return typeof value === 'object' && value !== null && Reflect.get(value, 'totals') !== undefined
}

function isTokenUsageDayDetailShape(value: unknown): value is TokenUsageDayDetail {
  return typeof value === 'object' && value !== null && Reflect.get(value, 'day') !== undefined
}

function formatUsageErrorDetail(error: unknown, t: TokenUsagePageProps['t']): string {
  if (isAbortErrorLike(error)) return t('errorAborted')
  const detail = error instanceof Error ? error.message.trim() : String(error).trim()
  return detail.length > 0 ? detail : t('errorFallback')
}

/** Injected Remote actions supplied by {@link registerTokenUsageUi}. */
export interface TokenUsagePageInjected {
  readonly available: boolean
  readonly getAvailable?: () => boolean
  readonly subscribeAvailable?: (listener: () => void) => () => void
  readonly loadOverview: (
    query: TokenUsageOverviewQuery,
    signal: AbortSignal,
  ) => Promise<TokenUsageOverview>
  readonly loadDayDetail: (
    day: string,
    signal: AbortSignal,
    source?: TokenUsageSourceFilter,
  ) => Promise<TokenUsageDayDetail>
  readonly subscribeChanges: (
    onChanged: () => void,
    signal: AbortSignal,
  ) => void
}

/** Complete props passed to {@link TokenUsagePage}. */
export type TokenUsagePageProps = PropsRuntime<'main'> & PropsLocale<typeof TOKEN_USAGE_NS> & TokenUsagePageInjected

/**
 * Render Avenlo's local Token Statistics & Calendar Heatmap workspace.
 * @param props - Locale binder and owner-authenticated token usage RPC callbacks.
 * @returns Full-page analytics workspace across unavailable, loading, empty, error, and ready states.
 */
export function TokenUsagePage({
  t,
  available: availableProp,
  getAvailable,
  subscribeAvailable,
  loadOverview,
  loadDayDetail,
  subscribeChanges,
}: TokenUsagePageProps): React.JSX.Element {
  const readAvailable = useCallback(
    () => (getAvailable !== undefined ? getAvailable() : availableProp),
    [getAvailable, availableProp],
  )
  const available = useSyncExternalStore(
    subscribeAvailable ?? noopSubscribe,
    readAvailable,
    readAvailable,
  )
  const [sourceFilter, setSourceFilter] = useState<TokenUsageSourceFilter>('all')
  const [activityMode, setActivityMode] = useState<TokenActivityMode>('daily')
  const [overview, setOverview] = useState<TokenUsageOverview | null>(null)
  const [refreshing, setRefreshing] = useState<boolean>(false)
  const [pendingTimedOut, setPendingTimedOut] = useState<boolean>(false)
  const [loadFailed, setLoadFailed] = useState<boolean>(false)
  const [loadErrorDetail, setLoadErrorDetail] = useState<string | null>(null)
  const [selectedDay, setSelectedDay] = useState<string | null>(null)
  const [dayDetail, setDayDetail] = useState<TokenUsageDayDetail | null>(null)
  const [dayLoading, setDayLoading] = useState<boolean>(false)
  const [dayError, setDayError] = useState<boolean>(false)
  const [dayErrorDetail, setDayErrorDetail] = useState<string | null>(null)
  const [reloadNonce, setReloadNonce] = useState<number>(0)
  const [dayReloadNonce, setDayReloadNonce] = useState<number>(0)
  const overviewRef = useRef<TokenUsageOverview | null>(null)
  overviewRef.current = overview
  const tRef = useRef(t)
  tRef.current = t

  const timezoneOffsetMinutes = useMemo(() => new Date().getTimezoneOffset(), [])

  const triggerRefresh = useCallback((): void => {
    setReloadNonce(n => n + 1)
  }, [])

  // Subscribe to coalesced live token usage updates while this workspace is mounted.
  useEffect(() => {
    if (!available) return
    const ctrl = new AbortController()
    try {
      subscribeChanges(() => {
        if (!ctrl.signal.aborted) {
          setReloadNonce(n => n + 1)
        }
      }, ctrl.signal)
    } catch (error: unknown) {
      console.warn('[avenlo-token-usage] failed to subscribe to live updates:', error)
    }
    return () => { ctrl.abort() }
  }, [available, subscribeChanges])

  useEffect(() => {
    if (!available) {
      setPendingTimedOut(false)
      setRefreshing(false)
      return
    }
    const ctrl = new AbortController()
    const isInitial = overviewRef.current === null
    setLoadFailed(false)
    setLoadErrorDetail(null)
    setPendingTimedOut(false)
    setRefreshing(!isInitial)

    const timeoutId = isInitial
      ? window.setTimeout(() => {
        if (!ctrl.signal.aborted) setPendingTimedOut(true)
      }, TOKEN_USAGE_PENDING_TIMEOUT_MS)
      : undefined

    const clearPendingTimer = (): void => {
      if (timeoutId !== undefined) window.clearTimeout(timeoutId)
    }

    const handleOverviewFailure = (error: unknown): void => {
      clearPendingTimer()
      if (ctrl.signal.aborted) return
      setPendingTimedOut(false)
      setRefreshing(false)
      setLoadErrorDetail(formatUsageErrorDetail(error, tRef.current))
      setLoadFailed(true)
    }

    let request: Promise<TokenUsageOverview>
    try {
      request = Promise.resolve(loadOverview({ days: TOKEN_USAGE_DEFAULT_DAYS, source: sourceFilter, timezoneOffsetMinutes }, ctrl.signal))
    } catch (error: unknown) {
      handleOverviewFailure(error)
      return () => {
        clearPendingTimer()
        ctrl.abort()
      }
    }

    void request
      .then((next: unknown) => {
        clearPendingTimer()
        if (ctrl.signal.aborted) return
        if (!isTokenUsageOverviewShape(next)) {
          handleOverviewFailure(new Error(tRef.current('errorFallback')))
          return
        }
        setPendingTimedOut(false)
        setRefreshing(false)
        setOverview(next)
      })
      .catch(handleOverviewFailure)

    return () => {
      clearPendingTimer()
      ctrl.abort()
    }
  }, [available, sourceFilter, timezoneOffsetMinutes, reloadNonce, loadOverview])

  // Load single-day drill-down when the user clicks or activates a calendar cell.
  useEffect(() => {
    if (!available || selectedDay === null) {
      setDayDetail(null)
      setDayLoading(false)
      setDayError(false)
      setDayErrorDetail(null)
      return
    }
    const ctrl = new AbortController()
    setDayLoading(true)
    setDayError(false)
    setDayErrorDetail(null)

    const handleDayFailure = (error: unknown): void => {
      if (ctrl.signal.aborted) return
      setDayErrorDetail(formatUsageErrorDetail(error, tRef.current))
      setDayLoading(false)
      setDayError(true)
    }

    let request: Promise<TokenUsageDayDetail>
    try {
      request = Promise.resolve(
        sourceFilter === 'all'
          ? loadDayDetail(selectedDay, ctrl.signal)
          : loadDayDetail(selectedDay, ctrl.signal, sourceFilter),
      )
    } catch (error: unknown) {
      handleDayFailure(error)
      return () => { ctrl.abort() }
    }

    void request
      .then((detail: unknown) => {
        if (ctrl.signal.aborted) return
        if (!isTokenUsageDayDetailShape(detail)) {
          handleDayFailure(new Error(tRef.current('dayDetailError')))
          return
        }
        setDayDetail(detail)
        setDayLoading(false)
      })
      .catch(handleDayFailure)
    return () => { ctrl.abort() }
  }, [available, selectedDay, sourceFilter, reloadNonce, dayReloadNonce, loadDayDetail])

  const handleSelectDay = useCallback((day: string): void => {
    setSelectedDay(prev => (prev === day ? null : day))
  }, [])

  const handleActivityModeChange = useCallback((nextMode: TokenActivityMode): void => {
    setActivityMode(nextMode)
    if (nextMode !== 'daily') setSelectedDay(null)
  }, [])

  const handleActivityModeKeyDown = useCallback((idx: number, event: React.KeyboardEvent<HTMLButtonElement>): void => {
    let nextIdx: number | null = null
    if (event.key === 'ArrowRight') nextIdx = (idx + 1) % ACTIVITY_MODES.length
    else if (event.key === 'ArrowLeft') nextIdx = (idx - 1 + ACTIVITY_MODES.length) % ACTIVITY_MODES.length
    else if (event.key === 'Home') nextIdx = 0
    else if (event.key === 'End') nextIdx = ACTIVITY_MODES.length - 1
    if (nextIdx === null) return
    const next = ACTIVITY_MODES[nextIdx]
    if (next === undefined) return
    event.preventDefault()
    handleActivityModeChange(next.value)
    event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[nextIdx]?.focus()
  }, [handleActivityModeChange])

  const handleCloseDayDetail = useCallback((): void => {
    setSelectedDay(null)
  }, [])

  const handleRetryDayDetail = useCallback((): void => {
    setDayReloadNonce(n => n + 1)
  }, [])

  const handleSourceFilterClick = useCallback((event: React.MouseEvent<HTMLButtonElement>): void => {
    const src = event.currentTarget.dataset.source as TokenUsageSourceFilter | undefined
    if (src !== undefined) setSourceFilter(src)
  }, [])

  const sourceOptions = useMemo<readonly TokenUsageSourceFilter[]>(() => {
    if (overview === null) return CORE_SOURCE_FILTER_OPTIONS
    const present = new Set<TokenUsageSource>()
    for (const src of overview.availableSources) {
      present.add(src)
    }
    for (const row of overview.bySource) {
      if (row.totalTokens > 0 || row.callCount > 0) present.add(row.source)
    }
    return [
      ...CORE_SOURCE_FILTER_OPTIONS,
      ...OPTIONAL_EXTENSION_SOURCE_ORDER.filter(src => present.has(src) || sourceFilter === src),
    ]
  }, [overview, sourceFilter])
  const hasPricedCost = overview !== null && overview.totals.cost.pricedCoverage > 0

  const renderCostKpi = (): React.JSX.Element | null => {
    if (overview === null || !hasPricedCost) return null
    const { cost } = overview.totals
    const savedText = formatReferenceCost(cost.cacheSavedUsd, cost.cacheSavedCny, t)
    const sub = cost.pricedCoverage < 0.99
      ? t('kpiCostPartial', { coverage: formatPercent(cost.pricedCoverage), saved: savedText })
      : t('kpiCostSub', { saved: savedText })
    return (
      <div className={css.kpiCell}>
        <span className={css.kpiLabel} title={t('costDisclaimer')}>{t('kpiCost')}</span>
        <strong className={css.kpiValue}>{formatReferenceCost(cost.usd, cost.cny, t)}</strong>
        <span className={css.kpiSub}>{sub}</span>
      </div>
    )
  }

  return (
    <div className={css.pageHost} data-avenlo-token-usage-page="">
      <header className={css.header}>
        <h1 className={css.title}>{t('pageTitle')}</h1>
      </header>
      <main className={css.container} aria-busy={refreshing || undefined}>

        {!available ? (
          <section className={css.stateSheet} aria-live="polite">
            <h2 className={css.stateTitle}>{t('unavailableTitle')}</h2>
            <p className={css.stateDesc}>{t('unavailableDescription')}</p>
          </section>
        ) : overview === null && loadFailed ? (
          <section className={css.stateSheet} role="alert">
            <h2 className={css.stateTitle}>{t('errorTitle')}</h2>
            <p className={css.stateDesc}>{loadErrorDetail ?? t('errorFallback')}</p>
            <div className={css.stateActions}>
              <Button variant="primary" size="sm" onClick={triggerRefresh}>{t('retry')}</Button>
            </div>
          </section>
        ) : overview === null && pendingTimedOut ? (
          <section className={css.stateSheet} role="status" aria-live="polite">
            <h2 className={css.stateTitle}>{t('pendingTimeoutTitle')}</h2>
            <p className={css.stateDesc}>{t('pendingTimeoutDescription')}</p>
            <div className={css.stateActions}>
              <Button variant="primary" size="sm" onClick={triggerRefresh}>{t('retry')}</Button>
            </div>
          </section>
        ) : overview === null ? (
          <section className={css.skeletonStack} role="status" aria-live="polite" aria-label={t('loadingTitle')}>
            <p className={css.skeletonStatus}>{t('loadingTitle')}</p>
            <div className={css.kpiStrip} data-cols="3">
              {[0, 1, 2].map(idx => (
                <div key={idx} className={css.kpiCell}>
                  <span className={css.skeletonLabel} />
                  <span className={css.skeletonValue} />
                  <span className={css.skeletonSub} />
                </div>
              ))}
            </div>
            <div className={css.sheet}>
              <span className={css.skeletonLabel} />
              <div className={css.skeletonHeatmap} />
            </div>
          </section>
        ) : (
          <>
            {loadFailed && (
              <div className={css.inlineErrorBanner} role="alert">
                <span>
                  {loadErrorDetail === null
                    ? t('refreshErrorBanner')
                    : `${t('refreshErrorBanner')} (${loadErrorDetail})`}
                </span>
                <Button variant="outline" size="sm" onClick={triggerRefresh}>{t('retry')}</Button>
              </div>
            )}
            <div className={css.filterRow} role="group" aria-label={t('surfaceFilterLabel')}>
              {sourceOptions.map((src) => {
                const label = src === 'all' ? t('sourceAll') : formatSourceLabel(src, t)
                const selected = sourceFilter === src
                return (
                  <button
                    key={src}
                    type="button"
                    className={css.filterTab}
                    aria-pressed={selected}
                    data-source={src}
                    onClick={handleSourceFilterClick}
                  >
                    {label}
                  </button>
                )
              })}
            </div>

            {overview.backfilling && (
              <p className={css.backfillNotice} role="status">{t('backfillingNotice')}</p>
            )}

            {overview.totals.totalTokens === 0 && sourceFilter === 'all' ? (
              <section className={css.stateSheet}>
                <h2 className={css.stateTitle}>{t('emptyTitle')}</h2>
                <p className={css.stateDesc}>{t('emptyDescription')}</p>
              </section>
            ) : (
              <>
                <section className={css.kpiStrip} data-cols={hasPricedCost ? '4' : '3'} aria-label={t('pageTitle')}>
                  <div className={css.kpiCell}>
                    <span className={css.kpiLabel}>{t('kpiTotalTokens')}</span>
                    <strong className={css.kpiValue}>{formatCompactTokens(overview.totals.totalTokens, t)}</strong>
                    <span className={css.kpiSub}>
                      {overview.totals.estimatedTokens > 0
                        ? t('kpiTotalSub', {
                          exact: formatCompactTokens(overview.totals.exactTokens, t),
                          estimated: formatCompactTokens(overview.totals.estimatedTokens, t),
                        })
                        : t('kpiTotalExactOnly', { calls: formatFullTokens(overview.totals.callCount) })}
                    </span>
                  </div>

                  <div className={css.kpiCell}>
                    <span className={css.kpiLabel}>{t('kpiCacheHitRate')}</span>
                    <strong className={css.kpiValue}>{formatPercent(overview.totals.cacheHitRate)}</strong>
                    <span className={css.kpiSub}>
                      {overview.totals.cacheDenominator > 0
                        ? t('kpiCacheSub', {
                          read: formatCompactTokens(overview.totals.cacheReadTokens, t),
                          write: formatCompactTokens(overview.totals.cacheWriteTokens, t),
                        })
                        : t('kpiCacheNone')}
                    </span>
                  </div>

                  <div className={css.kpiCell}>
                    <span className={css.kpiLabel}>{t('kpiStreak')}</span>
                    <strong className={css.kpiValue}>
                      {t('kpiStreakValue', { current: overview.streaks.currentStreakDays })}
                    </strong>
                    <span className={css.kpiSub}>
                      {overview.streaks.peakDay !== null
                        ? t('kpiPeakSub', {
                          day: overview.streaks.peakDay.day,
                          tokens: formatCompactTokens(overview.streaks.peakDay.totalTokens, t),
                        })
                        : t('kpiStreakSub', {
                          longest: overview.streaks.longestStreakDays,
                          active: overview.streaks.activeDays,
                        })}
                    </span>
                  </div>

                  {renderCostKpi()}
                </section>

                <section className={css.sheet} aria-label={t('heatmapHeading')}>
                  <div className={css.sectionHeaderRow}>
                    <h2 className={css.activityHeading}>{t('heatmapHeading')}</h2>
                    <div
                      className={css.activityModeTabs}
                      role="tablist"
                      aria-label={t('activityModeLabel')}
                    >
                      {ACTIVITY_MODES.map((item, idx) => {
                        const selected = activityMode === item.value
                        return (
                          <button
                            key={item.value}
                            type="button"
                            role="tab"
                            className={css.activityModeTab}
                            aria-selected={selected}
                            tabIndex={selected ? 0 : -1}
                            onClick={() => { handleActivityModeChange(item.value) }}
                            onKeyDown={(e) => { handleActivityModeKeyDown(idx, e) }}
                          >
                            {t(item.labelKey)}
                          </button>
                        )
                      })}
                    </div>
                  </div>

                  <TokenHeatmapGrid
                    mode={activityMode}
                    cells={overview.heatmap}
                    selectedDay={selectedDay}
                    onSelectDay={handleSelectDay}
                    t={t}
                  />

                  {activityMode === 'daily' && selectedDay !== null && (
                    <TokenDayDetailPanel
                      day={selectedDay}
                      detail={dayDetail}
                      loading={dayLoading}
                      error={dayError}
                      errorDetail={dayErrorDetail}
                      showCost={hasPricedCost}
                      onClose={handleCloseDayDetail}
                      onRetry={handleRetryDayDetail}
                      t={t}
                    />
                  )}
                </section>

                <TokenBreakdownTables
                  totals={overview.totals}
                  byModel={overview.byModel}
                  bySource={overview.bySource}
                  showCost={hasPricedCost}
                  pricingTableVersion={overview.pricingTableVersion}
                  t={t}
                />
              </>
            )}
          </>
        )}
      </main>
    </div>
  )
}
