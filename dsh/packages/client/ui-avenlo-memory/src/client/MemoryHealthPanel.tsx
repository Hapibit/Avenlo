/** Architectural Memory Health & Auto-Dream 2.0 surface with native progress ring, borderless hairline KPI ledger, and disclosures. */
import { useRef, useState } from 'react'
import type React from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  ConflictArbitrationAction,
  MemoryContradictionPair,
  MemoryDomain,
  MemoryDuplicateCluster,
  MemoryHealthGrade,
  MemoryHealthReport,
  MemoryId,
  MemoryRotCandidate,
  MemoryTopicBucketSummary,
} from '@deepseek-ai/dsh-avenlo-memory/types'
import type { MemoryKey, NS } from './locales.ts'
import css from './MemoryHealthPanel.module.css'

/** Props for {@link MemoryHealthPanel}. */
export interface MemoryHealthPanelProps {
  readonly t: TranslateNS<typeof NS>
  readonly report: MemoryHealthReport | null
  readonly loading: boolean
  readonly staging: boolean
  readonly busy: boolean
  readonly stagedNotice: string | null
  readonly errorDetail: string | null
  readonly onRefresh: () => void
  readonly onStageHygiene?: () => void
  readonly onReverifyRecord?: (id: MemoryId) => void
  readonly onResolveConflictKeepNewer?: (olderId: MemoryId) => void
  readonly onResolveConflict?: (olderId: MemoryId, newerId: MemoryId, action: ConflictArbitrationAction) => void
  readonly onFilterTopic?: (query: string) => void
  readonly compact?: boolean
}

const GRADE_KEYS: Readonly<Record<MemoryHealthGrade, MemoryKey>> = {
  healthy: 'healthGradeHealthy',
  attention: 'healthGradeAttention',
  rot_risk: 'healthGradeRotRisk',
}

const DUPLICATE_REASON_KEYS: Readonly<Record<MemoryDuplicateCluster['reason'], MemoryKey>> = {
  exact: 'healthDuplicateReasonExact',
  slot: 'healthDuplicateReasonSlot',
  'near-duplicate': 'healthDuplicateReasonNear',
}

const CONTRADICTION_REASON_KEYS: Readonly<Record<MemoryContradictionPair['reason'], MemoryKey>> = {
  'slot-conflict': 'healthContradictionReasonSlot',
  'polarity-conflict': 'healthContradictionReasonPolarity',
}

const ROT_REASON_KEYS: Readonly<Record<MemoryRotCandidate['reason'], MemoryKey>> = {
  'low-retention': 'healthRotReasonLowRetention',
  'stale-session': 'healthRotReasonStaleSession',
}

const DOMAIN_KEYS: Readonly<Record<MemoryDomain, MemoryKey>> = {
  daily: 'domainDaily',
  project: 'domainProject',
  study: 'domainStudy',
}

const TOPIC_SUB_KEYS: Readonly<Record<string, MemoryKey>> = {
  general: 'healthTopicSubGeneral',
  workspace: 'healthTopicSubWorkspace',
  global: 'healthTopicSubGlobal',
  session: 'healthTopicSubSession',
  user_fact: 'user_fact',
  ai_background: 'ai_background',
  shared_experience: 'shared_experience',
  feedback: 'healthTopicSubFeedback',
  profile: 'healthTopicSubProfile',
  promise: 'healthTopicSubPromise',
  life: 'healthTopicSubLife',
  decision: 'healthTopicSubDecision',
  convention: 'healthTopicSubConvention',
  pitfall: 'healthTopicSubPitfall',
  experience: 'healthTopicSubExperience',
  mistake: 'healthTopicSubMistake',
  weak_concept: 'healthTopicSubWeakConcept',
  template: 'healthTopicSubTemplate',
  study_goal: 'healthTopicSubStudyGoal',
  reference: 'healthTopicSubReference',
  background: 'healthTopicSubBackground',
  other: 'healthTopicSubOther',
  misc: 'healthTopicSubOther',
}

function formatTopicDisplayLabel(bucket: MemoryTopicBucketSummary, t: TranslateNS<typeof NS>): string {
  const slashIndex = bucket.bucket.indexOf('/')
  const rawDomain = slashIndex >= 0 ? bucket.bucket.slice(0, slashIndex).trim().toLowerCase() : bucket.domain
  const rawSub = slashIndex >= 0 ? bucket.bucket.slice(slashIndex + 1).trim() : ''
  const domainKey = rawDomain === 'daily' || rawDomain === 'project' || rawDomain === 'study'
    ? DOMAIN_KEYS[rawDomain]
    : DOMAIN_KEYS[bucket.domain]
  const domainLabel = t(domainKey)
  if (rawSub.length === 0) return domainLabel
  const subKey = TOPIC_SUB_KEYS[rawSub.toLowerCase()]
  const subLabel = subKey === undefined ? rawSub : t(subKey)
  return `${domainLabel} · ${subLabel}`
}

const GENERIC_SUB_TOPICS = new Set([
  'general',
  'workspace',
  'global',
  'session',
  'user_fact',
  'ai_background',
  'shared_experience',
  'feedback',
  'profile',
  'promise',
  'life',
  'decision',
  'convention',
  'pitfall',
  'experience',
  'mistake',
  'weak_concept',
  'template',
  'study_goal',
  'reference',
  'background',
  'other',
  'misc',
])

type HealthSectionKey = 'duplicates' | 'contradictions' | 'attention' | 'flaky-procedures' | 'rot' | 'topics'

const SIGNAL_BOUNDARY_RE = /[,，。；;！!？?、/\\|()（）「」『』《》"':：]+|(?:以及|还有|或者|平时|最近|已经|喜欢|习惯|医生建议|不喝|不吃|戒掉|不再|[和与及跟或的了着过在把被给向对从喝吃])/gu

function formatDisplayConflictSignal(pair: MemoryContradictionPair): string {
  const raw = pair.signal.trim()
  if (pair.reason !== 'polarity-conflict' || raw.length === 0) return raw
  const rawParts = raw.split(/[,，、\s]+/u).filter(Boolean)
  const hasConnectiveFragment = rawParts.some(part => /^[和与及跟或的了着过]|^[一-龥][和与及跟或的了]$/u.test(part))
  const looksFragmented = hasConnectiveFragment && rawParts.length >= 2
  if (!looksFragmented) return raw
  const segsA = pair.olderText.split(SIGNAL_BOUNDARY_RE).map(s => s.trim()).filter(s => s.length >= 2)
  const segsB = pair.newerText.split(SIGNAL_BOUNDARY_RE).map(s => s.trim()).filter(s => s.length >= 2)
  const matches: string[] = []
  for (const a of segsA) {
    for (const b of segsB) {
      let bestLen = 0
      let bestEnd = 0
      const prev = new Int32Array(b.length + 1)
      for (let i = 1; i <= a.length; i++) {
        let diag = 0
        for (let j = 1; j <= b.length; j++) {
          const saved = prev[j] ?? 0
          if (a.charCodeAt(i - 1) === b.charCodeAt(j - 1)) {
            const next = diag + 1
            prev[j] = next
            if (next > bestLen) { bestLen = next; bestEnd = i }
          } else {
            prev[j] = 0
          }
          diag = saved
        }
      }
      if (bestLen >= 2) matches.push(a.slice(bestEnd - bestLen, bestEnd).trim())
    }
  }
  const unique = [...new Set(matches)].sort((x, y) => y.length - x.length || x.localeCompare(y))
  const maximal: string[] = []
  for (const item of unique) {
    if (item.length >= 2 && !maximal.some(longer => longer.includes(item))) maximal.push(item)
  }
  return maximal.length > 0 ? maximal.slice(0, 3).join(', ') : raw
}

function clampScore(score: number): number {
  if (!Number.isFinite(score)) return 0
  return Math.max(0, Math.min(100, Math.round(score)))
}

function topicFilterQuery(bucket: MemoryTopicBucketSummary): string {
  const slashIndex = bucket.bucket.indexOf('/')
  const subTopic = slashIndex >= 0 ? bucket.bucket.slice(slashIndex + 1).trim() : bucket.bucket.trim()
  if (subTopic.length > 0 && !GENERIC_SUB_TOPICS.has(subTopic.toLowerCase())) {
    return subTopic
  }
  const firstHint = bucket.hint.split(/[,，、/]/u)[0]?.trim() ?? ''
  if (firstHint.length > 0) return firstHint
  return subTopic.length > 0 ? subTopic : bucket.bucket
}

function extractLocateExcerpt(text: string): string {
  const firstClause = text
    .split(/[，,。；;！!？?\n]+/u)
    .map(part => part.trim())
    .find(part => part.length > 0) ?? text.trim()
  return firstClause.slice(0, 16).trim()
}

function contradictionLocateQuery(pair: MemoryContradictionPair): string {
  const signal = formatDisplayConflictSignal(pair)
  if (pair.reason !== 'slot-conflict' && signal.length > 0 && !signal.includes(':')) {
    const firstToken = signal
      .split(/[,，、\s]+/u)
      .map(part => part.trim())
      .find(part => part.length > 0)
    if (firstToken !== undefined) return firstToken
  }
  return extractLocateExcerpt(pair.newerText)
}

/**
 * Architectural memory health telemetry strip with 42×42px conic-gradient progress ring,
 * interactive KPI drill-down, hairline diagnostic disclosures, and safe merge staging.
 * @param props - Health audit snapshot, loading state, and user-initiated callbacks.
 * @returns The health control surface section.
 */
export function MemoryHealthPanel({
  t,
  report,
  loading,
  staging,
  busy,
  stagedNotice,
  errorDetail,
  onRefresh,
  onStageHygiene,
  onReverifyRecord,
  onResolveConflictKeepNewer,
  onResolveConflict,
  onFilterTopic,
  compact = false,
}: MemoryHealthPanelProps): React.JSX.Element {
  const duplicatesRef = useRef<HTMLDetailsElement>(null)
  const contradictionsRef = useRef<HTMLDetailsElement>(null)
  const attentionRef = useRef<HTMLDetailsElement>(null)
  const flakyRef = useRef<HTMLDetailsElement>(null)
  const rotRef = useRef<HTMLDetailsElement>(null)
  const topicsRef = useRef<HTMLDetailsElement>(null)
  const [openSections, setOpenSections] = useState<ReadonlySet<HealthSectionKey>>(() => new Set())
  const [confirmingConflictKey, setConfirmingConflictKey] = useState<string | null>(null)

  const syncSectionOpen = (key: HealthSectionKey, isOpen: boolean): void => {
    setOpenSections((prev) => {
      if (prev.has(key) === isOpen) return prev
      const next = new Set(prev)
      if (isOpen) next.add(key)
      else next.delete(key)
      return next
    })
  }

  const openSection = (key: HealthSectionKey, target: React.RefObject<HTMLDetailsElement | null>): void => {
    const el = target.current
    if (el === null) return
    el.open = true
    syncSectionOpen(key, true)
    if (typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    }
  }

  const empty = report?.summary.activeCount === 0
  const score = report === null ? 0 : clampScore(report.score)
  const controlsDisabled = loading || staging || busy
  const flakyProcedures = report?.flakyProcedures ?? []
  const attentionAndRotTotal = report === null
    ? 0
    : report.summary.attentionCount + report.summary.rotCandidateCount + flakyProcedures.length
  const canStageHygiene = !empty && report !== null
    && report.summary.duplicateClusterCount > 0
    && onStageHygiene !== undefined
  const hasDiagnostics = !empty && report !== null && (
    report.duplicates.length > 0
    || report.contradictions.length > 0
    || report.needsAttention.length > 0
    || flakyProcedures.length > 0
    || report.rotCandidates.length > 0
    || report.topicBuckets.length > 0
  )
  const allClear = report !== null
    && report.summary.activeCount > 0
    && report.duplicates.length === 0
    && report.contradictions.length === 0
    && report.needsAttention.length === 0
    && flakyProcedures.length === 0
    && report.rotCandidates.length === 0

  return (
    <section
      className={css.healthPanel}
      data-avenlo-memory-health=""
      data-grade={empty ? undefined : report?.grade}
      data-compact={compact ? 'true' : undefined}
      aria-label={t('healthPanelAria')}
    >
      <div className={css.heroBar} data-multi-action={canStageHygiene ? 'true' : undefined}>
        <div className={css.scoreCluster}>
          {report !== null && !empty && (
            <div className={css.ringWrap} data-grade={report.grade}>
              <progress
                className={css.healthMeter}
                max={100}
                value={score}
                data-grade={report.grade}
                aria-label={t('healthProgressAria', { score, grade: t(GRADE_KEYS[report.grade]) })}
                aria-valuetext={t('healthScoreReadout', { score })}
                style={{ '--health-ring-value': score } as React.CSSProperties}
              />
              <span className={css.ringCenter} aria-hidden="true">{score}</span>
            </div>
          )}
          <div className={css.scoreMeta}>
            <h3 className={css.title}>{t('healthPanelTitle')}</h3>
            {empty && <span className={css.emptyHint}>{t('healthEmpty')}</span>}
            {report !== null && !empty && (
              <div className={css.subMetaRow}>
                <span className={css.gradeBadge} data-grade={report.grade}>
                  <span className={css.gradeDot} aria-hidden="true" />
                  {t(GRADE_KEYS[report.grade])}
                </span>
                <span className={css.subMetaDivider} aria-hidden="true">·</span>
                <span className={css.scoreValue} data-grade={report.grade}>
                  {t('healthScoreReadout', { score })}
                </span>
              </div>
            )}
          </div>
        </div>

        {report !== null && !empty && (
          <dl className={css.kpiStrip}>
            <div
              className={css.kpiItem}
              data-interactive={report.topicBuckets.length > 0 ? 'true' : undefined}
              data-active={openSections.has('topics') ? 'true' : undefined}
            >
              <dt className={css.kpiLabel}>{t('healthKpiCoverage')}</dt>
              <dd
                className={css.kpiValue}
                data-muted={report.summary.activeCount === 0 ? 'true' : undefined}
              >
                {report.topicBuckets.length > 0 ? (
                  <button
                    type="button"
                    className={css.kpiTrigger}
                    onClick={() => { openSection('topics', topicsRef) }}
                  >
                    {t('healthKpiCoverageValue', {
                      core: report.summary.coreCoveredCount,
                      active: report.summary.activeCount,
                    })}
                  </button>
                ) : (
                  t('healthKpiCoverageValue', {
                    core: report.summary.coreCoveredCount,
                    active: report.summary.activeCount,
                  })
                )}
              </dd>
            </div>
            <div
              className={css.kpiItem}
              data-interactive={report.duplicates.length > 0 ? 'true' : undefined}
              data-active={openSections.has('duplicates') ? 'true' : undefined}
              data-tone={report.summary.duplicateClusterCount > 0 ? 'warn' : undefined}
            >
              <dt className={css.kpiLabel}>{t('healthKpiDuplicates')}</dt>
              <dd
                className={css.kpiValue}
                data-tone={report.summary.duplicateClusterCount > 0 ? 'warn' : undefined}
                data-muted={report.summary.duplicateClusterCount === 0 ? 'true' : undefined}
              >
                {report.duplicates.length > 0 ? (
                  <button
                    type="button"
                    className={css.kpiTrigger}
                    onClick={() => { openSection('duplicates', duplicatesRef) }}
                  >
                    <span className={css.kpiDot} data-tone="warn" aria-hidden="true" />
                    {String(report.summary.duplicateClusterCount)}
                  </button>
                ) : (
                  <>
                    {report.summary.duplicateClusterCount > 0 && (
                      <span className={css.kpiDot} data-tone="warn" aria-hidden="true" />
                    )}
                    {String(report.summary.duplicateClusterCount)}
                  </>
                )}
              </dd>
            </div>
            <div
              className={css.kpiItem}
              data-interactive={report.contradictions.length > 0 ? 'true' : undefined}
              data-active={openSections.has('contradictions') ? 'true' : undefined}
              data-tone={report.summary.contradictionCount > 0 ? 'error' : undefined}
            >
              <dt className={css.kpiLabel}>{t('healthKpiContradictions')}</dt>
              <dd
                className={css.kpiValue}
                data-tone={report.summary.contradictionCount > 0 ? 'error' : undefined}
                data-muted={report.summary.contradictionCount === 0 ? 'true' : undefined}
              >
                {report.contradictions.length > 0 ? (
                  <button
                    type="button"
                    className={css.kpiTrigger}
                    onClick={() => { openSection('contradictions', contradictionsRef) }}
                  >
                    <span className={css.kpiDot} data-tone="error" aria-hidden="true" />
                    {String(report.summary.contradictionCount)}
                  </button>
                ) : (
                  <>
                    {report.summary.contradictionCount > 0 && (
                      <span className={css.kpiDot} data-tone="error" aria-hidden="true" />
                    )}
                    {String(report.summary.contradictionCount)}
                  </>
                )}
              </dd>
            </div>
            <div
              className={css.kpiItem}
              data-interactive={report.needsAttention.length > 0 || flakyProcedures.length > 0 || report.rotCandidates.length > 0 ? 'true' : undefined}
              data-active={openSections.has('attention') || openSections.has('flaky-procedures') || openSections.has('rot') ? 'true' : undefined}
              data-tone={attentionAndRotTotal > 0 ? 'warn' : undefined}
            >
              <dt className={css.kpiLabel}>{t('healthKpiAttentionAndRot')}</dt>
              <dd
                className={css.kpiValue}
                data-tone={attentionAndRotTotal > 0 ? 'warn' : undefined}
                data-muted={attentionAndRotTotal === 0 ? 'true' : undefined}
              >
                {report.needsAttention.length > 0 || flakyProcedures.length > 0 || report.rotCandidates.length > 0 ? (
                  <button
                    type="button"
                    className={css.kpiTrigger}
                    onClick={() => {
                      if (report.needsAttention.length > 0) openSection('attention', attentionRef)
                      else if (flakyProcedures.length > 0) openSection('flaky-procedures', flakyRef)
                      else openSection('rot', rotRef)
                    }}
                  >
                    {attentionAndRotTotal > 0 && <span className={css.kpiDot} data-tone="warn" aria-hidden="true" />}
                    {String(attentionAndRotTotal)}
                  </button>
                ) : (
                  String(attentionAndRotTotal)
                )}
              </dd>
            </div>
          </dl>
        )}

        <div className={css.headerActions}>
          <button
            type="button"
            className={css.refreshAction}
            data-loading={loading ? 'true' : undefined}
            disabled={controlsDisabled}
            onClick={onRefresh}
          >
            <svg
              className={css.refreshIcon}
              viewBox="0 0 16 16"
              fill="none"
              aria-hidden="true"
            >
              <path
                d="M13.25 8a5.25 5.25 0 1 1-1.3-3.46M13.25 2.75v2.75h-2.75"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            <span>{t(loading ? 'healthRefreshingAction' : 'healthRefreshAction')}</span>
          </button>
          {canStageHygiene && (
            <Button
              size="sm"
              variant="outline"
              className={css.hygieneCta}
              title={t('healthStageHygieneHint')}
              disabled={controlsDisabled}
              onClick={onStageHygiene}
            >
              {t(staging ? 'healthStagingHygieneAction' : 'healthStageHygieneAction')}
            </Button>
          )}
        </div>
      </div>

      {report === null && loading && (
        <p className={css.loadingLine} role="status">
          {t('healthLoading')}
        </p>
      )}

      {errorDetail !== null && (
        <p className={css.errorBanner} role="alert">
          {errorDetail}
        </p>
      )}

      {stagedNotice !== null && (
        <p className={css.statusBanner} role="status" aria-live="polite">
          {stagedNotice}
        </p>
      )}

      {allClear && (
        <p className={css.allClearNote}>{t('healthAllClearHint')}</p>
      )}

      {report !== null && hasDiagnostics && (
        <div className={css.accordionStack}>
          {report.duplicates.length > 0 && (
            <details
              ref={duplicatesRef}
              className={css.accordion}
              data-health-section="duplicates"
              onToggle={(event) => { syncSectionOpen('duplicates', event.currentTarget.open) }}
            >
              <summary className={css.accordionSummary}>
                <span className={css.accordionLabel}>{t('healthSectionDuplicates')}</span>
                <span className={css.accordionCount} data-tone="warn">
                  {t('healthSectionCount', { count: report.duplicates.length })}
                </span>
              </summary>
              <div className={css.accordionBody}>
                <ul className={css.itemList}>
                  {report.duplicates.map(cluster => (
                    <li key={cluster.key} className={css.itemRow}>
                      <div className={css.itemMeta}>
                        <span className={css.metaTone} data-tone="warn">
                          {t(DUPLICATE_REASON_KEYS[cluster.reason])}
                        </span>
                        <span className={css.metaDivider} aria-hidden="true">·</span>
                        <span className={css.metaText}>
                          {t('healthDuplicateSimilarity', {
                            percent: Math.max(0, Math.min(100, Math.round(cluster.similarity * 100))),
                          })}
                        </span>
                      </div>
                      <ul className={css.previewList}>
                        {cluster.previews.map(preview => (
                          <li key={preview.id} className={css.previewRow}>{preview.text}</li>
                        ))}
                      </ul>
                      <div className={css.mergedPreview}>
                        <span className={css.mergedPreviewLabel}>{t('healthDuplicateMergedPreview')}</span>
                        <p className={css.mergedPreviewText}>{cluster.suggestedMergedText}</p>
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            </details>
          )}

          {report.contradictions.length > 0 && (
            <details
              ref={contradictionsRef}
              className={css.accordion}
              data-health-section="contradictions"
              onToggle={(event) => { syncSectionOpen('contradictions', event.currentTarget.open) }}
            >
              <summary className={css.accordionSummary}>
                <span className={css.accordionLabel}>{t('healthSectionContradictions')}</span>
                <span className={css.accordionCount} data-tone="error">
                  {t('healthSectionCount', { count: report.contradictions.length })}
                </span>
              </summary>
              <div className={css.accordionBody}>
                <ul className={css.itemList}>
                  {report.contradictions.map((pair) => {
                    const locateQuery = contradictionLocateQuery(pair)
                    const displaySignal = formatDisplayConflictSignal(pair)
                    return (
                      <li key={pair.key} className={css.itemRow}>
                        <div className={css.itemHeader}>
                          <div className={css.itemMeta}>
                            <span className={css.metaTone} data-tone="error">
                              {t(CONTRADICTION_REASON_KEYS[pair.reason])}
                            </span>
                            {displaySignal.length > 0 && (
                              <>
                                <span className={css.metaDivider} aria-hidden="true">·</span>
                                <span className={css.metaSignal}>{displaySignal}</span>
                              </>
                            )}
                          </div>
                          {(
                            (onFilterTopic !== undefined && locateQuery.length > 0)
                            || onResolveConflictKeepNewer !== undefined
                            || onResolveConflict !== undefined
                          ) && (
                            <div className={css.itemActions}>
                              {onResolveConflict !== undefined ? (
                                <>
                                  <button
                                    type="button"
                                    className={`${css.inlineAction} ${css.inlineActionPrimary}`}
                                    disabled={controlsDisabled}
                                    onClick={() => { onResolveConflict(pair.olderId, pair.newerId, 'keep_newer') }}
                                  >
                                    {t('conflictKeepNewerBtn')}
                                  </button>
                                  <button
                                    type="button"
                                    className={css.inlineAction}
                                    disabled={controlsDisabled}
                                    onClick={() => { onResolveConflict(pair.olderId, pair.newerId, 'keep_older') }}
                                  >
                                    {t('conflictKeepOlderBtn')}
                                  </button>
                                  <button
                                    type="button"
                                    className={css.inlineAction}
                                    disabled={controlsDisabled}
                                    onClick={() => { onResolveConflict(pair.olderId, pair.newerId, 'coexist_evolved') }}
                                  >
                                    {t('conflictCoexistBtn')}
                                  </button>
                                </>
                              ) : onResolveConflictKeepNewer !== undefined && (confirmingConflictKey === pair.key ? (
                                <>
                                  <button
                                    type="button"
                                    className={`${css.inlineAction} ${css.inlineActionDanger}`}
                                    disabled={controlsDisabled}
                                    onClick={() => {
                                      setConfirmingConflictKey(null)
                                      onResolveConflictKeepNewer(pair.olderId)
                                    }}
                                  >
                                    {t('healthContradictionConfirmForgetOlder')}
                                  </button>
                                  <button
                                    type="button"
                                    className={css.inlineAction}
                                    disabled={controlsDisabled}
                                    onClick={() => { setConfirmingConflictKey(null) }}
                                  >
                                    {t('cancelSettings')}
                                  </button>
                                </>
                              ) : (
                                <button
                                  type="button"
                                  className={`${css.inlineAction} ${css.inlineActionPrimary}`}
                                  disabled={controlsDisabled}
                                  onClick={() => { setConfirmingConflictKey(pair.key) }}
                                >
                                  {t('healthContradictionKeepNewer')}
                                </button>
                              ))}
                              {onFilterTopic !== undefined && locateQuery.length > 0 && (
                                <button
                                  type="button"
                                  className={css.inlineAction}
                                  onClick={() => { onFilterTopic(locateQuery) }}
                                >
                                  {t('healthContradictionLocate')}
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                        <div className={css.compareGrid}>
                          <div className={`${css.compareCell} ${css.compareCellOlder}`}>
                            <span className={css.compareLabel}>{t('healthContradictionOlder')}</span>
                            <p className={css.compareText}>{pair.olderText}</p>
                          </div>
                          <div className={`${css.compareCell} ${css.compareCellNewer}`}>
                            <span className={css.compareLabel}>{t('healthContradictionNewer')}</span>
                            <p className={css.compareText}>{pair.newerText}</p>
                          </div>
                        </div>
                      </li>
                    )
                  })}
                </ul>
              </div>
            </details>
          )}

          {report.needsAttention.length > 0 && (
            <details
              ref={attentionRef}
              className={css.accordion}
              data-health-section="attention"
              onToggle={(event) => { syncSectionOpen('attention', event.currentTarget.open) }}
            >
              <summary className={css.accordionSummary}>
                <span className={css.accordionLabel}>{t('healthSectionAttention')}</span>
                <span className={css.accordionCount} data-tone="warn">
                  {t('healthSectionCount', { count: report.needsAttention.length })}
                </span>
              </summary>
              <div className={css.accordionBody}>
                <ul className={css.itemList}>
                  {report.needsAttention.map(item => (
                    <li key={item.id} className={css.itemRow}>
                      <div className={css.itemHeader}>
                        <div className={css.itemMeta}>
                          <span className={css.metaTone} data-tone="warn">{t(item.status)}</span>
                          <span className={css.metaDivider} aria-hidden="true">·</span>
                          <span className={css.metaText}>{t(DOMAIN_KEYS[item.domain])}</span>
                        </div>
                        {onReverifyRecord !== undefined && (
                          <button
                            type="button"
                            className={css.inlineAction}
                            disabled={controlsDisabled}
                            onClick={() => { onReverifyRecord(item.id) }}
                          >
                            {t('healthAttentionReverifyAction')}
                          </button>
                        )}
                      </div>
                      <p className={css.itemText}>{item.text}</p>
                    </li>
                  ))}
                </ul>
              </div>
            </details>
          )}

          {flakyProcedures.length > 0 && (
            <details
              ref={flakyRef}
              className={css.accordion}
              data-health-section="flaky-procedures"
              onToggle={(event) => { syncSectionOpen('flaky-procedures', event.currentTarget.open) }}
            >
              <summary className={css.accordionSummary}>
                <span className={css.accordionLabel}>{t('healthSectionFlakyProcedures')}</span>
                <span className={css.accordionCount} data-tone="warn">
                  {t('healthSectionCount', { count: flakyProcedures.length })}
                </span>
              </summary>
              <div className={css.accordionBody}>
                <p className={css.advisoryNote}>{t('healthFlakyAdvisory')}</p>
                <ul className={css.itemList}>
                  {flakyProcedures.map((item) => {
                    const locateQuery = extractLocateExcerpt(item.text)
                    return (
                      <li key={item.id} className={css.itemRow}>
                        <div className={css.itemHeader}>
                          <div className={css.itemMeta}>
                            <span className={css.metaTone} data-tone="warn">{t('healthFlakyBadge')}</span>
                            <span className={css.metaDivider} aria-hidden="true">·</span>
                            <span className={css.metaText}>{t(DOMAIN_KEYS[item.domain])}</span>
                            <span className={css.metaDivider} aria-hidden="true">·</span>
                            <span className={css.metaText}>
                              {t('healthFlakyScoreMeta', { score: item.utilityScore })}
                            </span>
                          </div>
                          {onFilterTopic !== undefined && locateQuery.length > 0 && (
                            <button
                              type="button"
                              className={css.inlineAction}
                              onClick={() => { onFilterTopic(locateQuery) }}
                            >
                              {t('healthContradictionLocate')}
                            </button>
                          )}
                        </div>
                        <p className={css.itemText}>{item.text}</p>
                      </li>
                    )
                  })}
                </ul>
              </div>
            </details>
          )}

          {report.rotCandidates.length > 0 && (
            <details
              ref={rotRef}
              className={css.accordion}
              data-health-section="rot"
              onToggle={(event) => { syncSectionOpen('rot', event.currentTarget.open) }}
            >
              <summary className={css.accordionSummary}>
                <span className={css.accordionLabel}>{t('healthSectionRot')}</span>
                <span className={css.accordionCount}>
                  {t('healthSectionCount', { count: report.rotCandidates.length })}
                </span>
              </summary>
              <div className={css.accordionBody}>
                <p className={css.advisoryNote}>{t('healthRotAdvisory')}</p>
                <ul className={css.itemList}>
                  {report.rotCandidates.map(candidate => (
                    <li key={candidate.id} className={css.itemRow}>
                      <p className={css.itemText}>{candidate.text}</p>
                      <div className={css.itemMeta}>
                        <span className={css.metaText}>{t(ROT_REASON_KEYS[candidate.reason])}</span>
                        <span className={css.metaDivider} aria-hidden="true">·</span>
                        <span className={css.metaText}>{t(DOMAIN_KEYS[candidate.domain])}</span>
                        <span className={css.metaDivider} aria-hidden="true">·</span>
                        <span className={css.metaText}>{t(candidate.scopeKind)}</span>
                        <span className={css.metaDivider} aria-hidden="true">·</span>
                        <span className={css.metaText}>
                          {t('healthRotMeta', {
                            days: Math.max(0, Math.round(candidate.idleDays)),
                            uses: candidate.useCount,
                            percent: Math.max(0, Math.min(100, Math.round(candidate.retention * 100))),
                          })}
                        </span>
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            </details>
          )}

          {report.topicBuckets.length > 0 && (
            <details
              ref={topicsRef}
              className={css.accordion}
              data-health-section="topics"
              onToggle={(event) => { syncSectionOpen('topics', event.currentTarget.open) }}
            >
              <summary className={css.accordionSummary}>
                <span className={css.accordionLabel}>{t('healthSectionTopics')}</span>
                <span className={css.accordionCount}>
                  {t('healthSectionCount', { count: report.topicBuckets.length })}
                </span>
              </summary>
              <div className={css.accordionBody}>
                <div className={css.topicGrid}>
                  {report.topicBuckets.map((bucket) => {
                    const query = topicFilterQuery(bucket)
                    const displayLabel = formatTopicDisplayLabel(bucket, t)
                    const chipTitle = bucket.hint.trim().length > 0 ? bucket.hint : undefined
                    return onFilterTopic !== undefined ? (
                      <button
                        key={bucket.bucket}
                        type="button"
                        className={css.topicChip}
                        data-domain={bucket.domain}
                        aria-label={t('healthTopicChipAria', { topic: bucket.bucket, count: bucket.count })}
                        {...(chipTitle === undefined ? {} : { title: chipTitle })}
                        onClick={() => { onFilterTopic(query) }}
                      >
                        <span className={css.topicDot} data-domain={bucket.domain} aria-hidden="true" />
                        <span className={css.topicName}>{displayLabel}</span>
                        <span className={css.topicCount}>
                          {t('healthTopicChipMeta', { count: bucket.count })}
                        </span>
                      </button>
                    ) : (
                      <span
                        key={bucket.bucket}
                        className={`${css.topicChip} ${css.topicChipStatic}`}
                        data-domain={bucket.domain}
                        {...(chipTitle === undefined ? {} : { title: chipTitle })}
                      >
                        <span className={css.topicDot} data-domain={bucket.domain} aria-hidden="true" />
                        <span className={css.topicName}>{displayLabel}</span>
                        <span className={css.topicCount}>
                          {t('healthTopicChipMeta', { count: bucket.count })}
                        </span>
                      </span>
                    )
                  })}
                </div>
              </div>
            </details>
          )}
        </div>
      )}
    </section>
  )
}
