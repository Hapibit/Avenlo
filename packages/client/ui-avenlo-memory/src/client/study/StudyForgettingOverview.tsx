/**
 * 4-column hairline telemetry strip and accessible 4-segment retention distribution bar
 * for the Study Workbench (Editorial Hairline Studio, WCAG 1.4.1 text-paired states).
 */
import type React from 'react'
import type { StudyWorkbenchOverview } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { StudyRetentionBand } from './study-helpers.ts'
import type { StudyWorkbenchKey, StudyWorkbenchTranslate } from './study-locales.ts'
import css from './StudyWorkbench.module.css'

/** Props accepted by {@link StudyForgettingOverview}. */
export interface StudyForgettingOverviewProps {
  readonly counts: StudyWorkbenchOverview['counts']
  readonly buckets: StudyWorkbenchOverview['buckets']
  readonly t: StudyWorkbenchTranslate
}

interface RetentionSegmentSpec {
  readonly band: StudyRetentionBand
  readonly labelKey: StudyWorkbenchKey
  readonly count: number
  readonly percent: number
}

/**
 * Render the 4 KPI telemetry cells and 4-segment retention breakdown bar.
 * @param props - Aggregated counts, retention buckets, and locale translator.
 * @returns Telemetry strip and retention sheet.
 */
export function StudyForgettingOverview({
  counts,
  buckets,
  t,
}: StudyForgettingOverviewProps): React.JSX.Element {
  const bucketTotal = buckets.critical + buckets.fading + buckets.consolidating + buckets.strong
  const toPercent = (count: number): number => (
    bucketTotal > 0 ? Math.round((count / bucketTotal) * 100) : 0
  )

  const segments: readonly RetentionSegmentSpec[] = [
    { band: 'critical', labelKey: 'bucketCritical', count: buckets.critical, percent: toPercent(buckets.critical) },
    { band: 'fading', labelKey: 'bucketFading', count: buckets.fading, percent: toPercent(buckets.fading) },
    { band: 'consolidating', labelKey: 'bucketConsolidating', count: buckets.consolidating, percent: toPercent(buckets.consolidating) },
    { band: 'strong', labelKey: 'bucketStrong', count: buckets.strong, percent: toPercent(buckets.strong) },
  ]
  const retentionSummary = segments
    .map(seg => `${t(seg.labelKey)} ${t('bucketCountUnit', { count: seg.count })} (${seg.percent}%)`)
    .join(t('retentionListSeparator'))
  const retentionAriaLabel = t('retentionBarAriaSummary', { summary: retentionSummary })

  return (
    <>
      <section
        className={css.kpiStrip}
        aria-label={t('kpiRegionLabel')}
        data-avenlo-study-kpis=""
      >
        <div className={css.kpiCell}>
          <span className={css.kpiLabel}>{t('kpiDueNow')}</span>
          <strong
            className={css.kpiValue}
            data-tone={counts.dueNow > 0 ? 'critical' : 'neutral'}
          >
            {counts.dueNow}
          </strong>
          <span className={css.kpiSub}>
            {counts.dueNow > 0 ? t('kpiDueNowSub') : t('kpiDueNowClear')}
          </span>
        </div>

        <div className={css.kpiCell}>
          <span className={css.kpiLabel}>{t('kpiFadingSoon')}</span>
          <strong
            className={css.kpiValue}
            data-tone={counts.fadingSoon > 0 ? 'fading' : 'neutral'}
          >
            {counts.fadingSoon}
          </strong>
          <span className={css.kpiSub}>{t('kpiFadingSoonSub')}</span>
        </div>

        <div className={css.kpiCell}>
          <span className={css.kpiLabel}>{t('kpiMisconceptions')}</span>
          <strong
            className={css.kpiValue}
            data-tone={counts.weakOrMisconception > 0 ? 'fading' : 'neutral'}
          >
            {counts.weakOrMisconception}
          </strong>
          <span className={css.kpiSub}>{t('kpiMisconceptionsSub')}</span>
        </div>

        <div className={css.kpiCell}>
          <span className={css.kpiLabel}>{t('kpiMastered')}</span>
          <strong
            className={css.kpiValue}
            data-tone={counts.mastered > 0 ? 'strong' : 'neutral'}
          >
            {counts.mastered}
          </strong>
          <span className={css.kpiSub}>
            {t('kpiMasteredSub', { total: counts.totalTracked })}
          </span>
        </div>
      </section>

      <section className={css.sheet} aria-label={t('retentionHeading')} data-avenlo-study-retention="">
        <div className={css.sectionHeaderRow}>
          <h2 className={css.sectionHeading}>{t('retentionHeading')}</h2>
          <span className={css.sectionMeta}>
            {t('kpiMasteredSub', { total: counts.totalTracked })}
          </span>
        </div>

        <div
          className={css.retentionBar}
          role="img"
          aria-label={retentionAriaLabel}
          data-empty={bucketTotal === 0 ? 'true' : undefined}
        >
          {segments.map(seg => (
            seg.count > 0 ? (
              <span
                key={seg.band}
                className={css.retentionSegment}
                data-band={seg.band}
                style={{ flexGrow: seg.count }}
                title={`${t(seg.labelKey)} · ${t('bucketCountUnit', { count: seg.count })} (${seg.percent}%)`}
              />
            ) : null
          ))}
        </div>

        <dl className={css.retentionLegend}>
          {segments.map(seg => (
            <div key={seg.band} className={css.retentionLegendItem}>
              <dt className={css.retentionLegendTerm}>
                <span className={css.retentionSwatch} data-band={seg.band} aria-hidden="true" />
                <span>{t(seg.labelKey)}</span>
              </dt>
              <dd className={css.retentionLegendValue}>
                <span>{t('bucketCountUnit', { count: seg.count })}</span>
                <span className={css.mutedInline}>{`${seg.percent}%`}</span>
              </dd>
            </div>
          ))}
        </dl>

        <p className={css.retentionNote}>{t('retentionBucketsNote')}</p>
      </section>
    </>
  )
}
