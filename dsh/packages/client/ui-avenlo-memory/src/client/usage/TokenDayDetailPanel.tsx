/**
 * Flush hairline-separated day drill-down panel rendered beneath the heatmap when the user clicks
 * or activates a calendar cell (zero nested card cages).
 */
import type React from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TokenUsageDayDetail } from '@deepseek-ai/dsh-avenlo-companion/types'
import {
  formatAccuracyLabel,
  formatFullTokens,
  formatModelDisplay,
  formatPercent,
  formatReferenceCost,
  formatSourceLabel,
} from './format.ts'
import type { TokenUsageTranslate } from './token-usage-locales.ts'
import css from './TokenUsagePage.module.css'

/** Props for {@link TokenDayDetailPanel}. */
export interface TokenDayDetailPanelProps {
  readonly day: string
  readonly detail: TokenUsageDayDetail | null
  readonly loading: boolean
  readonly error: boolean
  readonly showCost: boolean
  readonly onClose: () => void
  readonly onRetry: () => void
  readonly t: TokenUsageTranslate
}

/**
 * Render the clicked-day model & surface breakdown directly inside the heatmap sheet.
 * @param props - Clicked date, loaded detail state, cost visibility toggle, and callbacks.
 * @returns Flush drill-down panel separated by a single hairline divider.
 */
export function TokenDayDetailPanel({
  day,
  detail,
  loading,
  error,
  showCost,
  onClose,
  onRetry,
  t,
}: TokenDayDetailPanelProps): React.JSX.Element {
  const activeSurfaces = detail?.bySource.filter(row => row.totalTokens > 0) ?? []

  return (
    <section className={css.dayDetail} aria-label={t('dayDetailTitle', { day })}>
      <div className={css.dayDetailHeader}>
        <h3 className={css.dayDetailTitle}>{t('dayDetailTitle', { day })}</h3>
        <Button variant="ghost" size="sm" onClick={onClose}>
          {t('dayDetailClose')}
        </Button>
      </div>

      {loading && (
        <p className={css.dayDetailState}>{t('dayDetailLoading')}</p>
      )}

      {!loading && error && (
        <div className={css.dayDetailErrorRow}>
          <p className={css.dayDetailState}>{t('dayDetailError')}</p>
          <Button variant="outline" size="sm" onClick={onRetry}>
            {t('retry')}
          </Button>
        </div>
      )}

      {!loading && !error && detail !== null && detail.totals.totalTokens === 0 && (
        <p className={css.dayDetailState}>{t('dayDetailEmpty')}</p>
      )}

      {!loading && !error && detail !== null && detail.totals.totalTokens > 0 && (
        <div className={css.dayDetailBody}>
          <dl className={css.dayDetailSummary}>
            <div className={css.dayDetailStat}>
              <dt>{t('colTokens')}</dt>
              <dd>{formatFullTokens(detail.totals.totalTokens)}</dd>
            </div>
            <div className={css.dayDetailStat}>
              <dt>{t('compositionCacheRead')}</dt>
              <dd>{formatFullTokens(detail.totals.cacheReadTokens)}</dd>
            </div>
            {detail.totals.cacheWriteTokens > 0 && (
              <div className={css.dayDetailStat}>
                <dt>{t('compositionCacheWrite')}</dt>
                <dd>{formatFullTokens(detail.totals.cacheWriteTokens)}</dd>
              </div>
            )}
            <div className={css.dayDetailStat}>
              <dt>{t('compositionInput')}</dt>
              <dd>{formatFullTokens(detail.totals.inputTokens)}</dd>
            </div>
            <div className={css.dayDetailStat}>
              <dt>{t('compositionOutput')}</dt>
              <dd>{formatFullTokens(detail.totals.outputTokens)}</dd>
            </div>
            <div className={css.dayDetailStat}>
              <dt>{t('colCacheRate')}</dt>
              <dd>{formatPercent(detail.totals.cacheHitRate)}</dd>
            </div>
            {showCost && (
              <div className={css.dayDetailStat}>
                <dt>{t('colCost')}</dt>
                <dd>
                  {detail.totals.cost.pricedCoverage > 0
                    ? formatReferenceCost(detail.totals.cost.usd, detail.totals.cost.cny, t)
                    : t('noValue')}
                </dd>
              </div>
            )}
          </dl>

          <div className={css.dayDetailLists}>
            {detail.byModel.length > 0 && (
              <div className={css.dayDetailGroup}>
                <div className={css.dayDetailListHeader}>
                  <h4 className={css.dayDetailSubheading}>{t('tabModels')}</h4>
                  <span className={css.dayDetailColHead} data-no-cost={!showCost ? 'true' : undefined}>
                    <span>{t('colTokens')}</span>
                    <span>{t('colCacheRate')}</span>
                    {showCost && <span>{t('colCost')}</span>}
                  </span>
                </div>
                <ul className={css.dayDetailList}>
                  {detail.byModel.map((row) => {
                    const display = formatModelDisplay(row.provider, row.model, t)
                    return (
                      <li key={`${row.provider}/${row.model}`} className={css.dayDetailRow}>
                        <span className={css.dayDetailNameStack}>
                          <span className={css.dayDetailName}>{display.primary}</span>
                          {display.secondary !== null && (
                            <span className={css.mutedInline}>{display.secondary}</span>
                          )}
                        </span>
                        <span className={css.dayDetailMetrics} data-no-cost={!showCost ? 'true' : undefined}>
                          <span>{formatFullTokens(row.totalTokens)}</span>
                          <span className={css.mutedInline}>{formatPercent(row.cacheHitRate)}</span>
                          {showCost && (
                            <span className={css.mutedInline}>
                              {formatReferenceCost(row.estimatedUsd, row.estimatedCny, t)}
                            </span>
                          )}
                        </span>
                      </li>
                    )
                  })}
                </ul>
              </div>
            )}

            {activeSurfaces.length > 0 && (
              <div className={css.dayDetailGroup}>
                <div className={css.dayDetailListHeader}>
                  <h4 className={css.dayDetailSubheading}>{t('tabSurfaces')}</h4>
                  <span className={css.dayDetailColHead} data-no-cost="true">
                    <span>{t('colTokens')}</span>
                    <span>{t('colAccuracy')}</span>
                  </span>
                </div>
                <ul className={css.dayDetailList}>
                  {activeSurfaces.map(row => (
                    <li key={row.source} className={css.dayDetailRow}>
                      <span className={css.dayDetailName}>{formatSourceLabel(row.source, t)}</span>
                      <span className={css.dayDetailMetrics} data-no-cost="true">
                        <span>{formatFullTokens(row.totalTokens)}</span>
                        <span className={css.mutedInline}>
                          {formatAccuracyLabel(row.exactTokens, row.estimatedTokens, t)}
                        </span>
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  )
}
