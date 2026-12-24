/** First-screen latest diary preview card and honest nightly scheduler status readout. */
import type React from 'react'
import type {
  CompanionHeroLatestDiary,
  CompanionLifeSchedulerStatus,
} from '@deepseek-ai/dsh-avenlo-companion/types'
import {
  SCHEDULER_REASON_KEYS,
  SCHEDULER_REASON_TONES,
  formatSchedulerNextWakeup,
  translateDiary,
  truncateSurrogateSafe,
  type DiaryLocale,
  type SchedulerStatusTone,
} from './companion-diary-locales.ts'
import { emotionTone } from './lifestyle-helpers.ts'
import type { CompanionLifeHeroSnapshot } from './types.ts'
import css from './CompanionLatestDiaryCard.module.css'
import lifeCss from './LifestylePanels.module.css'

/** Structural hero snapshot type compatible both before and after shared `types.ts` adds diary telemetry fields. */
export type CompanionHeroSnapshotWithDiary = CompanionLifeHeroSnapshot & {
  readonly diaryCount?: number | undefined
  readonly latestDiary?: CompanionHeroLatestDiary | undefined
  readonly lifeSchedulerStatus?: CompanionLifeSchedulerStatus | undefined
}

/** Props for the inline honest nightly scheduler status readout. */
export interface SchedulerStatusReadoutProps {
  readonly status: CompanionLifeSchedulerStatus
  readonly locale: DiaryLocale
  readonly compact?: boolean | undefined
}

/**
 * Render an honest, fill-free readout of the nightly auto-diary scheduler state, last diary date,
 * next planned wakeup, and bounded error summary when present.
 * @param props - Backend scheduler telemetry and resolved UI locale.
 * @returns Concise semantic status readout line.
 */
export function SchedulerStatusReadout({
  status,
  locale,
  compact = false,
}: SchedulerStatusReadoutProps): React.JSX.Element {
  const reason = status.lastSkipReason
  const statusLabel = reason !== null
    ? translateDiary(locale, SCHEDULER_REASON_KEYS[reason])
    : translateDiary(locale, status.autoEnabled ? 'schedulerReady' : 'schedulerReasonDisabled')
  const tone: SchedulerStatusTone = reason !== null
    ? SCHEDULER_REASON_TONES[reason]
    : (status.autoEnabled ? 'success' : 'muted')
  const nextRunText = status.autoEnabled ? formatSchedulerNextWakeup(status.nextWakeupAt, locale) : null
  const errorText = status.lastError !== null && status.lastError.trim().length > 0
    ? truncateSurrogateSafe(status.lastError, 72)
    : null

  return (
    <div
      className={css.schedulerLine}
      data-avenlo-scheduler-status=""
      data-reason={reason ?? (status.autoEnabled ? 'ready' : 'disabled')}
      data-compact={compact ? 'true' : undefined}
    >
      <span className={css.schedulerStatus} data-tone={tone}>
        {statusLabel}
      </span>
      {status.lastDiaryDate !== null && status.lastDiaryDate.trim().length > 0 && (
        <span className={css.schedulerMeta}>
          {translateDiary(locale, 'schedulerLastDiary', { date: status.lastDiaryDate.trim() })}
        </span>
      )}
      {nextRunText !== null && (
        <span className={css.schedulerMeta}>
          {translateDiary(locale, 'schedulerNextRun', { time: nextRunText })}
        </span>
      )}
      {errorText !== null && (
        <span className={css.schedulerError}>
          {errorText}
        </span>
      )}
    </div>
  )
}

/** Props for the visible-by-default {@link CompanionLatestDiaryCard} in the Companion Hero. */
export interface CompanionLatestDiaryCardProps {
  readonly locale: DiaryLocale
  readonly snapshotLoaded: boolean
  readonly diaryCount: number
  readonly latestDiary?: CompanionHeroLatestDiary | undefined
  readonly schedulerStatus?: CompanionLifeSchedulerStatus | undefined
  readonly canGenerate: boolean
  readonly generatingDiary: boolean
  readonly busy: boolean
  readonly onWriteDiary?: (() => void) | undefined
  readonly onOpenLife?: (() => void) | undefined
}

/**
 * Surface the companion's latest diary (or warm empty-state CTA) directly on Companion Home,
 * visible by default without requiring users to expand a disclosure or hunt inside tabs.
 * @param props - Loaded diary summary, scheduler telemetry, and navigation/write callbacks.
 * @returns Flush hairline section, or `null` before the initial hero snapshot has settled.
 */
export function CompanionLatestDiaryCard({
  locale,
  snapshotLoaded,
  diaryCount,
  latestDiary,
  schedulerStatus,
  canGenerate,
  generatingDiary,
  busy,
  onWriteDiary,
  onOpenLife,
}: CompanionLatestDiaryCardProps): React.JSX.Element | null {
  if (!snapshotLoaded) return null
  const safeCount = Math.max(0, Math.trunc(diaryCount))
  const heading = translateDiary(locale, 'latestDiaryHeading')

  if (latestDiary !== undefined) {
    const displayCount = Math.max(1, safeCount)
    const moodText = latestDiary.moodLabel.trim()
    const moodToneClass = moodText.length > 0 ? lifeCss[emotionTone(moodText).mood] : undefined
    return (
      <section className={css.card} aria-label={heading} data-avenlo-latest-diary="populated">
        <div className={css.header}>
          <div className={css.titleGroup}>
            <h3 className={css.heading}>{heading}</h3>
            <span className={css.countMeta}>
              {translateDiary(locale, 'latestDiaryCount', { count: displayCount })}
            </span>
          </div>
          {onOpenLife !== undefined && (
            <button type="button" className={css.readAllBtn} onClick={onOpenLife}>
              {translateDiary(locale, 'latestDiaryReadAll')}
            </button>
          )}
        </div>
        <div className={css.metaRow}>
          <time className={css.date} dateTime={latestDiary.date}>{latestDiary.date}</time>
          {moodText.length > 0 && (
            <span className={`${css.moodReadout} ${moodToneClass ?? ''}`} data-avenlo-diary-mood="">
              {moodText}
            </span>
          )}
        </div>
        <p className={css.snippet}>{latestDiary.snippet}</p>
        {schedulerStatus !== undefined && (
          <SchedulerStatusReadout status={schedulerStatus} locale={locale} compact />
        )}
      </section>
    )
  }

  if (safeCount > 0) {
    return (
      <section className={css.card} aria-label={heading} data-avenlo-latest-diary="count-only">
        <div className={css.header}>
          <div className={css.titleGroup}>
            <h3 className={css.heading}>{heading}</h3>
            <span className={css.countMeta}>
              {translateDiary(locale, 'latestDiaryCount', { count: safeCount })}
            </span>
          </div>
          {onOpenLife !== undefined && (
            <button type="button" className={css.readAllBtn} onClick={onOpenLife}>
              {translateDiary(locale, 'latestDiaryReadAll')}
            </button>
          )}
        </div>
        <p className={css.emptyHint}>
          {translateDiary(locale, 'latestDiaryStoredSummary', { count: safeCount })}
        </p>
        {schedulerStatus !== undefined && (
          <SchedulerStatusReadout status={schedulerStatus} locale={locale} compact />
        )}
      </section>
    )
  }

  return (
    <section className={css.card} aria-label={heading} data-avenlo-latest-diary="empty">
      <div className={css.emptyRow}>
        <div className={css.emptyCopy}>
          <p className={css.emptyTitle}>{translateDiary(locale, 'latestDiaryEmptyTitle')}</p>
          <p className={css.emptyHint}>{translateDiary(locale, 'latestDiaryEmptyHint')}</p>
        </div>
        {canGenerate && onWriteDiary !== undefined ? (
          <button
            type="button"
            className={css.emptyActionBtn}
            disabled={busy}
            onClick={onWriteDiary}
          >
            {translateDiary(locale, generatingDiary ? 'latestDiaryWriting' : 'latestDiaryWriteFirst')}
          </button>
        ) : onOpenLife !== undefined ? (
          <button type="button" className={css.emptyActionBtn} onClick={onOpenLife}>
            {translateDiary(locale, 'latestDiaryOpenLife')}
          </button>
        ) : null}
      </div>
      {schedulerStatus !== undefined && (
        <SchedulerStatusReadout status={schedulerStatus} locale={locale} compact />
      )}
    </section>
  )
}
