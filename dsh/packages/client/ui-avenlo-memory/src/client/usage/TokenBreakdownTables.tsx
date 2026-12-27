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

  const compositionTotal = Math.max(
    1,
    totals.cacheReadTokens + totals.inputTokens + totals.cacheWriteTokens + totals.outputTokens,
  )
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
    '--col-label-5': JSON.stringify(t('colAccuracy')),
    '--col-label-6': JSON.stringify(t('colCost')),
  } as React.CSSProperties

  const activeSurfaceRows = bySource.filter(row => row.totalTokens > 0)
  const displayedSurfaces = activeSurfaceRows.length > 0 ? activeSurfaceRows : bySource

  return (
    <section className={css.sheet} aria-label={t('breakdownHeading')}>
      <div className={css.compositionBlock}>
        <div className={css.sectionHeaderRow}>
          <h2 className={css.sectionHeading}>{t('compositionHeading')}</h2>
          {totals.reasoningTokens > 0 && (
            <span className={css.sectionMeta}>
              {t('compositionReasoning', { tokens: formatCompactTokens(totals.reasoningTokens) })}
            </span>
          )}
        </div>

        <div className={css.compositionBar} aria-hidden="true">
          {segments.map((seg) => {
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
                <span>{formatCompactTokens(seg.tokens)}</span>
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
              <th scope="col" className={css.accuracyCell}>{t('colAccuracy')}</th>
              {showCost && <th scope="col" className={css.numCell}>{t('colCost')}</th>}
            </tr>
          </thead>
          <tbody>
            {tab === 'models'
              ? byModel.map((row) => {
                const display = formatModelDisplay(row.provider, row.model, t)
                return (
                  <tr key={`${row.provider}/${row.model}`}>
                    <th scope="row" className={css.nameCell}>
                      <span className={css.primaryRowLabel}>{display.primary}</span>
                      {display.secondary !== null && (
                        <span className={css.secondaryRowLabel}>{display.secondary}</span>
                      )}
                    </th>
                    <td className={css.numCell}>{formatFullTokens(row.callCount)}</td>
                    <td className={css.numCell}>{formatFullTokens(row.totalTokens)}</td>
                    <td className={css.numCell}>{formatPercent(row.cacheHitRate)}</td>
                    <td className={css.accuracyCell}>{formatAccuracyLabel(row.exactTokens, row.estimatedTokens, t)}</td>
                    {showCost && (
                      <td className={css.numCell}>
                        {formatReferenceCost(row.estimatedUsd, row.estimatedCny, t)}
                      </td>
                    )}
                  </tr>
                )
              })
              : displayedSurfaces.map(row => (
                <tr key={row.source}>
                  <th scope="row" className={css.nameCell}>
                    <span className={css.primaryRowLabel}>{formatSourceLabel(row.source, t)}</span>
                  </th>
                  <td className={css.numCell}>{formatFullTokens(row.callCount)}</td>
                  <td className={css.numCell}>{formatFullTokens(row.totalTokens)}</td>
                  <td className={css.numCell}>{formatPercent(row.cacheHitRate)}</td>
                  <td className={css.accuracyCell}>{formatAccuracyLabel(row.exactTokens, row.estimatedTokens, t)}</td>
                  {showCost && (
                    <td className={css.numCell}>
                      {formatReferenceCost(row.estimatedUsd, row.estimatedCny, t)}
                    </td>
                  )}
                </tr>
              ))}
          </tbody>
        </table>
      </div>

      {showCost && (
        <p className={css.costDisclaimer} title={pricingTableVersion}>
          {t('costDisclaimer')}
        </p>
      )}
    </section>
  )
}
