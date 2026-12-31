/**
 * Token composition stacked bar and responsive Model / Surface breakdown tables
 * following Chrome Modern Web Guidance (`responsive-table` + `@container` stacked mobile layout).
 */
import type React from 'react'
import { useId, useState } from 'react'
import { SegmentedControl } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  TokenUsageModelRow,
  TokenUsageSourceRow,
  TokenUsageTotals,
} from '@deepseek-ai/dsh-avenlo-companion/types'
import {
  formatAccuracyLabel,
  formatCompactTokens,
  formatFullTokens,
  formatModelDisplay,
  formatPercent,
  formatReferenceCost,
  formatSourceLabel,
} from './format.ts'
import type { TokenUsageTranslate } from './token-usage-locales.ts'
import css from './TokenUsagePage.module.css'

/** Props for {@link TokenBreakdownTables}. */
export interface TokenBreakdownTablesProps {
  readonly totals: TokenUsageTotals
  readonly byModel: readonly TokenUsageModelRow[]
  readonly bySource: readonly TokenUsageSourceRow[]
  readonly showCost: boolean
  readonly pricingTableVersion: string
  readonly t: TokenUsageTranslate
}

type BreakdownTab = 'models' | 'surfaces'

/**
 * Render the token composition meter and switchable Model / Surface responsive tables.
 * @param props - Aggregated totals, per-model rows, per-surface rows, cost toggle, and translator.
 * @returns Composition bar and responsive semantic breakdown table.
 */
export function TokenBreakdownTables({
  totals,
  byModel,
  bySource,
  showCost,
  pricingTableVersion,
  t,
}: TokenBreakdownTablesProps): React.JSX.Element {
  const [tab, setTab] = useState<BreakdownTab>('models')
  const tabsId = useId()
  const captionId = useId()

  const compositionSum = totals.cacheReadTokens + totals.inputTokens + totals.cacheWriteTokens + totals.outputTokens
  const hasCompositionData = totals.totalTokens > 0 && compositionSum > 0
  const compositionTotal = Math.max(1, compositionSum)
  const segments = [
    { key: 'cacheRead', label: t('compositionCacheRead'), tokens: totals.cacheReadTokens, tone: 'cacheRead' },
    { key: 'input', label: t('compositionInput'), tokens: totals.inputTokens, tone: 'input' },
    { key: 'cacheWrite', label: t('compositionCacheWrite'), tokens: totals.cacheWriteTokens, tone: 'cacheWrite' },
    { key: 'output', label: t('compositionOutput'), tokens: totals.outputTokens, tone: 'output' },
  ] as const

  const tableLabelStyle = {
    '--col-label-2': JSON.stringify(t('colCalls')),
    '--col-label-3': JSON.stringify(t('colTokens')),
    '--col-label-4': JSON.stringify(t('colCacheRate')),
    '--col-label-5': JSON.stringify(t('colCost')),
  } as React.CSSProperties

  const activeSurfaceRows = bySource.filter(row => row.totalTokens > 0)
  const displayedSurfaces = activeSurfaceRows.length > 0 ? activeSurfaceRows : bySource
  const hasModelCost = showCost && byModel.some(row => row.estimatedUsd !== null && row.estimatedCny !== null)
  const hasSurfaceCost = showCost && displayedSurfaces.some(row => row.estimatedUsd !== null && row.estimatedCny !== null)
  const activeCostColumn = tab === 'models' ? hasModelCost : hasSurfaceCost
  const activeRows = tab === 'models' ? byModel : displayedSurfaces
  const hasMixedAccuracy = activeRows.some(row => row.exactTokens > 0) && activeRows.some(row => row.estimatedTokens > 0)

  return (
    <section className={css.sheet} aria-label={t('breakdownHeading')}>
      <div className={css.compositionBlock}>
        <div className={css.sectionHeaderRow}>
          <h2 className={css.sectionHeading}>{t('compositionHeading')}</h2>
          {totals.reasoningTokens > 0 && (
            <span className={css.sectionMeta}>
              {t('compositionReasoning', { tokens: formatCompactTokens(totals.reasoningTokens, t) })}
            </span>
          )}
        </div>

        <div
          className={css.compositionBar}
          data-empty={!hasCompositionData ? 'true' : undefined}
          aria-hidden="true"
        >
          {hasCompositionData && segments.map((seg) => {
            if (seg.tokens <= 0) return null
            const widthPct = Math.max(0.8, (seg.tokens / compositionTotal) * 100)
            return (
              <span
                key={seg.key}
                className={css.compositionSegment}
                data-tone={seg.tone}
                style={{ width: `${widthPct.toFixed(2)}%` }}
              />
            )
          })}
        </div>

        <dl className={css.compositionLegend}>
          {segments.map(seg => (
            <div key={seg.key} className={css.compositionItem}>
              <dt className={css.compositionTerm}>
                <span className={css.compositionSwatch} data-tone={seg.tone} aria-hidden="true" />
                <span>{seg.label}</span>
              </dt>
              <dd className={css.compositionValue}>
                <span>{formatCompactTokens(seg.tokens, t)}</span>
                <span className={css.mutedInline}>
                  {formatPercent(seg.tokens / compositionTotal)}
                </span>
              </dd>
            </div>
          ))}
        </dl>
      </div>

      <div className={css.breakdownDivider} />

      <div className={css.sectionHeaderRow}>
        <h2 id={captionId} className={css.sectionHeading}>{t('breakdownHeading')}</h2>
        <SegmentedControl
          id={tabsId}
          className={css.breakdownTabs}
          label={t('breakdownHeading')}
          value={tab}
          onChange={setTab}
          options={[
            { value: 'models', label: t('tabModels') },
            { value: 'surfaces', label: t('tabSurfaces') },
          ]}
        />
      </div>

      <div
        id={`${tabsId}-${tab}-panel`}
        role="region"
        aria-labelledby={captionId}
        tabIndex={0}
        className={css.tableWrap}
      >
        <table className={css.table} style={tableLabelStyle}>
          <thead>
            <tr>
              <th scope="col">{tab === 'models' ? t('colModel') : t('colSurface')}</th>
              <th scope="col" className={css.numCell}>{t('colCalls')}</th>
              <th scope="col" className={css.numCell}>{t('colTokens')}</th>
              <th scope="col" className={css.numCell}>{t('colCacheRate')}</th>
              {activeCostColumn && (
                <th scope="col" className={css.numCell} title={`${t('costDisclaimer')} (${pricingTableVersion})`}>
                  {t('colCost')}
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {tab === 'models'
              ? byModel.map((row) => {
                const display = formatModelDisplay(row.provider, row.model, t)
                const estimateTag = t('companionTaskEstimate')
                const alreadyAnnotatedEstimate = display.secondary === estimateTag
                  || (display.secondary?.endsWith(` · ${estimateTag}`) ?? false)
                const basisNote = hasMixedAccuracy && row.estimatedTokens > 0 && !alreadyAnnotatedEstimate
                  ? formatAccuracyLabel(row.exactTokens, row.estimatedTokens, t)
                  : null
                const secondary = [display.secondary, basisNote].filter(Boolean).join(' · ')
                return (
                  <tr key={`${row.provider}/${row.model}`}>
                    <th scope="row" className={css.nameCell}>
                      <span className={css.primaryRowLabel}>{display.primary}</span>
                      {secondary.length > 0 && (
                        <span className={css.secondaryRowLabel}>{secondary}</span>
                      )}
                    </th>
                    <td className={css.numCell}>{formatFullTokens(row.callCount)}</td>
                    <td className={css.numCell}>{formatCompactTokens(row.totalTokens, t)}</td>
                    <td className={css.numCell}>{formatPercent(row.cacheHitRate)}</td>
                    {activeCostColumn && (
                      <td className={css.numCell}>
                        {formatReferenceCost(row.estimatedUsd, row.estimatedCny, t)}
                      </td>
                    )}
                  </tr>
                )
              })
              : displayedSurfaces.map((row) => {
                const basisNote = hasMixedAccuracy && row.estimatedTokens > 0
                  ? formatAccuracyLabel(row.exactTokens, row.estimatedTokens, t)
                  : null
                return (
                  <tr key={row.source}>
                    <th scope="row" className={css.nameCell}>
                      <span className={css.primaryRowLabel}>{formatSourceLabel(row.source, t)}</span>
                      {basisNote !== null && (
                        <span className={css.secondaryRowLabel}>{basisNote}</span>
                      )}
                    </th>
                    <td className={css.numCell}>{formatFullTokens(row.callCount)}</td>
                    <td className={css.numCell}>{formatCompactTokens(row.totalTokens, t)}</td>
                    <td className={css.numCell}>{formatPercent(row.cacheHitRate)}</td>
                    {activeCostColumn && (
                      <td className={css.numCell}>
                        {formatReferenceCost(row.estimatedUsd, row.estimatedCny, t)}
                      </td>
                    )}
                  </tr>
                )
              })}
          </tbody>
        </table>
      </div>
    </section>
  )
}
