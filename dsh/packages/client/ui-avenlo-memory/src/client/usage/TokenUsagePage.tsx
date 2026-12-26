/**
 * Full-screen Token Statistics & Calendar Heatmap workspace (`main` slot `'avenlo-token-usage'`).
 * Opens directly into live local telemetry following `DESIGN.md` Scheme A without decorative chrome.
 */
import type React from 'react'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { Button, Pill, SegmentedControl, Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  TokenUsageDayDetail,
  TokenUsageOverview,
  TokenUsageOverviewQuery,
  TokenUsageRangeDays,
  TokenUsageSourceFilter,
} from '@deepseek-ai/dsh-avenlo-companion/types'
import {
  formatCompactTokens,
  formatFullTokens,
  formatPercent,
  formatReferenceCost,
  formatSourceLabel,
} from './format.ts'
import type { TOKEN_USAGE_NS } from './locales.ts'
import { TokenBreakdownTables } from './TokenBreakdownTables.tsx'
import { TokenDayDetailPanel } from './TokenDayDetailPanel.tsx'
import { TokenHeatmapGrid } from './TokenHeatmapGrid.tsx'
import css from './TokenUsagePage.module.css'

/** Shared navigation and `main` slot identity for the Token Statistics & Heatmap workspace. */
export const TOKEN_USAGE_PANEL_ID = 'avenlo-token-usage' as MainPanelId

const SHOW_COST_STORAGE_KEY = 'avenlo:token-usage:show-cost'
const SOURCE_FILTER_OPTIONS: readonly TokenUsageSourceFilter[] = [
  'all',
  'chat',
  'qq',
  'voice',
  'surf',
  'companion',
] as const

/** Injected Remote actions supplied by {@link registerTokenUsageUi}. */
export interface TokenUsagePageInjected {
  readonly available: boolean
  readonly loadOverview: (
    query: TokenUsageOverviewQuery,
    signal: AbortSignal,
  ) => Promise<TokenUsageOverview>
  readonly loadDayDetail: (
    day: string,
    signal: AbortSignal,
  ) => Promise<TokenUsageDayDetail>
  readonly subscribeChanges: (
    onChanged: () => void,
    signal: AbortSignal,
  ) => void
}

/** Complete props passed to {@link TokenUsagePage}. */
export type TokenUsagePageProps = PropsRuntime<'main'> & PropsLocale<typeof TOKEN_USAGE_NS> & TokenUsagePageInjected

function readStoredShowCost(): boolean {
  try {
    if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') return true
    const raw = window.localStorage.getItem(SHOW_COST_STORAGE_KEY)
    return raw === 'false' ? false : true
  } catch {
    return true
  }
}

function writeStoredShowCost(enabled: boolean): boolean {
  try {
    if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') return false
    window.localStorage.setItem(SHOW_COST_STORAGE_KEY, enabled ? 'true' : 'false')
    return true
  } catch (error: unknown) {
    if (error instanceof DOMException && (error.name === 'QuotaExceededError' || error.name === 'SecurityError')) {
      return false
    }
    console.warn('[avenlo-token-usage] failed to persist show-cost toggle:', error)
    return false
  }
}

/**
 * Render Avenlo's local Token Statistics & Calendar Heatmap workspace.
 * @param props - Locale binder and owner-authenticated token usage RPC callbacks.
 * @returns Full-page analytics workspace across unavailable, loading, empty, error, and ready states.
 */
export function TokenUsagePage({
  t,
  available,
  loadOverview,
  loadDayDetail,
  subscribeChanges,
}: TokenUsagePageProps): React.JSX.Element {
  const rangeId = useId()
  const [days, setDays] = useState<TokenUsageRangeDays>(365)
  const [sourceFilter, setSourceFilter] = useState<TokenUsageSourceFilter>('all')
  const [showCost, setShowCost] = useState<boolean>(() => readStoredShowCost())
  const [overview, setOverview] = useState<TokenUsageOverview | null>(null)
  const [loading, setLoading] = useState<boolean>(available)
  const [refreshing, setRefreshing] = useState<boolean>(false)
  const [loadFailed, setLoadFailed] = useState<boolean>(false)
  const [selectedDay, setSelectedDay] = useState<string | null>(null)
  const [dayDetail, setDayDetail] = useState<TokenUsageDayDetail | null>(null)
  const [dayLoading, setDayLoading] = useState<boolean>(false)
  const [dayError, setDayError] = useState<boolean>(false)
  const [reloadNonce, setReloadNonce] = useState<number>(0)
  const [dayReloadNonce, setDayReloadNonce] = useState<number>(0)
  const overviewRef = useRef<TokenUsageOverview | null>(null)
  overviewRef.current = overview

  const timezoneOffsetMinutes = useMemo(() => new Date().getTimezoneOffset(), [])

  const triggerRefresh = useCallback((): void => {
    setReloadNonce(n => n + 1)
  }, [])

  const handleToggleCost = useCallback((checked: boolean): void => {
    setShowCost(checked)
    writeStoredShowCost(checked)
  }, [])

  // Subscribe to coalesced live token usage updates while this workspace is mounted.
  useEffect(() => {
    if (!available) return
    const ctrl = new AbortController()
    subscribeChanges(() => {
      if (!ctrl.signal.aborted) {
        setReloadNonce(n => n + 1)
      }
    }, ctrl.signal)
    return () => { ctrl.abort() }
  }, [available, subscribeChanges])

  // Load overview whenever range, source filter, or revision changes.
  useEffect(() => {
    if (!available) {
      setLoading(false)
      return
    }
    const ctrl = new AbortController()
    const isInitial = overviewRef.current === null
    if (isInitial) setLoading(true)
    else setRefreshing(true)
    setLoadFailed(false)

    void loadOverview({ days, source: sourceFilter, timezoneOffsetMinutes }, ctrl.signal)
      .then((next) => {
        if (ctrl.signal.aborted) return
        setOverview(next)
        setLoading(false)
        setRefreshing(false)
      })
      .catch(() => {
        if (ctrl.signal.aborted) return
        setLoading(false)
        setRefreshing(false)
        setLoadFailed(true)
      })

    return () => { ctrl.abort() }
  }, [available, days, sourceFilter, timezoneOffsetMinutes, reloadNonce, loadOverview])

  // Load single-day drill-down when the user clicks or activates a calendar cell.
  useEffect(() => {
    if (!available || selectedDay === null) {
      setDayDetail(null)
      setDayLoading(false)
      setDayError(false)
      return
    }
    const ctrl = new AbortController()
    setDayLoading(true)
    setDayError(false)
    void loadDayDetail(selectedDay, ctrl.signal)
      .then((detail) => {
        if (ctrl.signal.aborted) return
        setDayDetail(detail)
        setDayLoading(false)
      })
      .catch(() => {
        if (ctrl.signal.aborted) return
        setDayLoading(false)
        setDayError(true)
      })
    return () => { ctrl.abort() }
  }, [available, selectedDay, reloadNonce, dayReloadNonce, loadDayDetail])

  const rangeOptions = useMemo(() => ([
    { value: '90' as const, label: t('range90') },
    { value: '180' as const, label: t('range180') },
    { value: '365' as const, label: t('range365') },
  ]), [t])

  const handleRangeChange = useCallback((value: '90' | '180' | '365'): void => {
    setDays(Number(value) as TokenUsageRangeDays)
    setSelectedDay(null)
  }, [])

  const handleSelectDay = useCallback((day: string): void => {
    setSelectedDay(prev => (prev === day ? null : day))
  }, [])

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

  const sourceOptions = SOURCE_FILTER_OPTIONS

  const renderFourthKpi = (): React.JSX.Element => {
    if (overview === null) return <></>
    if (showCost) {
      const { cost } = overview.totals
      const hasPriced = cost.pricedCoverage > 0
      const savedText = formatReferenceCost(cost.cacheSavedUsd, cost.cacheSavedCny, t)
      const sub = !hasPriced
        ? t('kpiCostUnmatched')
        : cost.pricedCoverage < 0.99
          ? t('kpiCostPartial', { coverage: formatPercent(cost.pricedCoverage), saved: savedText })
          : t('kpiCostSub', { saved: savedText })
      return (
        <div className={css.kpiCell}>
          <span className={css.kpiLabel}>{t('kpiCost')}</span>
          <strong className={css.kpiValue}>
            {hasPriced ? formatReferenceCost(cost.usd, cost.cny, t) : t('noValue')}
          </strong>
          <span className={css.kpiSub}>{sub}</span>
        </div>
      )
    }
    const activeDays = Math.max(1, overview.streaks.activeDays)
    const dailyAvg = overview.streaks.activeDays > 0
      ? Math.round(overview.totals.totalTokens / activeDays)
      : 0
    const peakText = overview.streaks.peakDay !== null
      ? formatCompactTokens(overview.streaks.peakDay.totalTokens)
      : t('noValue')
    return (
      <div className={css.kpiCell}>
        <span className={css.kpiLabel}>{t('kpiDailyAvg')}</span>
        <strong className={css.kpiValue}>{formatCompactTokens(dailyAvg)}</strong>
        <span className={css.kpiSub}>
          {t('kpiDailyAvgSub', { calls: formatFullTokens(overview.totals.callCount), peak: peakText })}
        </span>
      </div>
    )
  }

  return (
    <div className={css.pageHost} data-avenlo-token-usage-page="">
      <div className={css.mobileTopBar}>
        <h1 className={css.mobileTitle}>{t('pageTitle')}</h1>
      </div>
      <main className={css.container}>
        <header className={css.header}>
          <div className={css.titleGroup}>
            <h1 className={css.title}>{t('pageTitle')}</h1>
            <p className={css.subtitle}>{t('pageSubtitle')}</p>
          </div>

          {available && (
            <div className={css.headerActions}>
              <div className={css.rangeControlWrap}>
                <SegmentedControl
                  id={rangeId}
                  label={t('rangeLabel')}
                  value={String(days) as '90' | '180' | '365'}
                  onChange={handleRangeChange}
                  options={rangeOptions}
                />
              </div>
              <div className={css.secondaryActions}>
                <label className={css.costSwitchWrap}>
                  <Switch
                    checked={showCost}
                    onChange={handleToggleCost}
                    label={t('showCostToggle')}
                  />
                  <span className={css.costSwitchText} aria-hidden="true">{t('showCostToggle')}</span>
                </label>
                <Button
                  variant="outline"
                  size="sm"
                  className={css.refreshButton}
                  onClick={triggerRefresh}
                  disabled={loading || refreshing}
                >
                  {refreshing ? t('refreshing') : t('refresh')}
                </Button>
              </div>
            </div>
          )}
        </header>

        {!available && (
          <section className={css.stateSheet} aria-live="polite">
            <h2 className={css.stateTitle}>{t('unavailableTitle')}</h2>
            <p className={css.stateDesc}>{t('unavailableDescription')}</p>
          </section>
        )}

        {available && loading && overview === null && (
          <section className={css.skeletonStack} aria-live="polite" aria-label={t('loadingTitle')}>
            <div className={css.kpiStrip}>
              {[0, 1, 2, 3].map(idx => (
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
        )}

        {available && !loading && loadFailed && overview === null && (
          <section className={css.stateSheet} role="alert">
            <h2 className={css.stateTitle}>{t('errorTitle')}</h2>
            <p className={css.stateDesc}>{t('errorFallback')}</p>
            <div className={css.stateActions}>
              <Button variant="primary" size="sm" onClick={triggerRefresh}>{t('retry')}</Button>
            </div>
          </section>
        )}

        {available && overview !== null && (
          <>
            {loadFailed && (
              <div className={css.inlineErrorBanner} role="alert">
                <span>{t('refreshErrorBanner')}</span>
                <Button variant="outline" size="sm" onClick={triggerRefresh}>{t('retry')}</Button>
              </div>
            )}
            <div className={css.filterRow} role="group" aria-label={t('surfaceFilterLabel')}>
              {sourceOptions.map((src) => {
                const label = src === 'all' ? t('sourceAll') : formatSourceLabel(src, t)
                return (
                  <Pill
                    key={src}
                    active={sourceFilter === src}
                    data-source={src}
                    onClick={handleSourceFilterClick}
                  >
                    {label}
                  </Pill>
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
                <section className={css.kpiStrip} aria-label={t('pageTitle')}>
                  <div className={css.kpiCell}>
                    <span className={css.kpiLabel}>{t('kpiTotalTokens')}</span>
                    <strong className={css.kpiValue}>{formatCompactTokens(overview.totals.totalTokens)}</strong>
                    <span className={css.kpiSub}>
                      {overview.totals.estimatedTokens > 0
                        ? t('kpiTotalSub', {
                          exact: formatCompactTokens(overview.totals.exactTokens),
                          estimated: formatCompactTokens(overview.totals.estimatedTokens),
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
                          read: formatCompactTokens(overview.totals.cacheReadTokens),
                          write: formatCompactTokens(overview.totals.cacheWriteTokens),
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
                          tokens: formatCompactTokens(overview.streaks.peakDay.totalTokens),
                        })
                        : t('kpiStreakSub', {
                          longest: overview.streaks.longestStreakDays,
                          active: overview.streaks.activeDays,
                        })}
                    </span>
                  </div>

                  {renderFourthKpi()}
                </section>

                <section className={css.sheet} aria-label={t('heatmapHeading')}>
                  <div className={css.sectionHeaderRow}>
                    <h2 className={css.sectionHeading}>{t('heatmapHeading')}</h2>
                    <span className={css.sectionMeta}>
                      {t('kpiStreakSub', {
                        longest: overview.streaks.longestStreakDays,
                        active: overview.streaks.activeDays,
                      })}
                    </span>
                  </div>

                  <TokenHeatmapGrid
                    cells={overview.heatmap}
                    selectedDay={selectedDay}
                    onSelectDay={handleSelectDay}
                    t={t}
                  />

                  {selectedDay !== null && (
                    <TokenDayDetailPanel
                      day={selectedDay}
                      detail={dayDetail}
                      loading={dayLoading}
                      error={dayError}
                      showCost={showCost}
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
                  showCost={showCost}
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
