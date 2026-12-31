/** Inline diary preview and scheduler status, opened from the companion overview. */
import type React from 'react'
import { Button, IconListPenOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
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
import type { CompanionLifeHeroSnapshot } from './types.ts'
import css from './CompanionLatestDiaryCard.module.css'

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
  readonly displayedDate?: string | undefined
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
  displayedDate,
}: SchedulerStatusReadoutProps): React.JSX.Element | null {
  const reason = status.lastSkipReason
  const showStatus = displayedDate === undefined || reason !== 'already_ran_today'
  const lastDiary = status.lastDiaryDate?.trim()
  const showDate = lastDiary && lastDiary !== displayedDate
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
  if (!showStatus && !showDate && !nextRunText && !errorText) return null

  return (
    <div
      className={css.schedulerLine}
      data-avenlo-scheduler-status=""
      data-reason={reason ?? (status.autoEnabled ? 'ready' : 'disabled')}
      data-compact={compact ? 'true' : undefined}
    >
      {showStatus && <span className={css.schedulerStatus} data-tone={tone}>{statusLabel}</span>}
      {showDate && (
        <span className={css.schedulerMeta}>
          {translateDiary(locale, 'schedulerLastDiary', { date: lastDiary })}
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

/** The overview supplies its own localized quick-write label when available. */
export interface CompanionLatestDiaryCardProps {
  readonly locale: DiaryLocale
  readonly snapshotLoaded: boolean
  readonly diaryCount: number
  readonly latestDiary?: CompanionHeroLatestDiary | undefined
  readonly schedulerStatus?: CompanionLifeSchedulerStatus | undefined
  readonly canGenerate: boolean
  readonly generatingDiary: boolean
  readonly writeLabel?: string | undefined
  readonly busy: boolean
  readonly onWriteDiary?: (() => void) | undefined
  readonly onOpenLife?: (() => void) | undefined
}

/** Keep reading and writing available while the snapshot loads, without claiming the diary is empty. */
export function CompanionLatestDiaryCard({
  locale, snapshotLoaded, diaryCount, latestDiary, schedulerStatus,
  canGenerate, generatingDiary, writeLabel, busy, onWriteDiary, onOpenLife,
}: CompanionLatestDiaryCardProps): React.JSX.Element | null {
  const count = Math.max(latestDiary ? 1 : 0, Math.trunc(diaryCount))
  const empty = snapshotLoaded && count === 0
  const mood = latestDiary?.moodLabel.trim()
  const title = translateDiary(locale, 'latestDiaryHeading')
  const write = generatingDiary ? translateDiary(locale, 'latestDiaryWriting')
    : empty ? translateDiary(locale, 'latestDiaryWriteFirst') : writeLabel
  const canWrite = canGenerate && onWriteDiary && write
  if (!snapshotLoaded && !canWrite && !onOpenLife) return null
  if (empty && !latestDiary) {
    return (
      <section className={`${css.card} ${css.emptyRow}`} aria-label={title} data-avenlo-latest-diary="empty">
        <div className={css.emptyMeta}>
          <p className={css.emptyHint}>{translateDiary(locale, 'latestDiaryEmptyTitle')}</p>
          {schedulerStatus && <SchedulerStatusReadout
            status={schedulerStatus} locale={locale} compact
          />}
        </div>
        <div className={css.actions}>
          {canWrite && (
            <Button size="sm" variant="outline" icon={<IconListPenOutlineRegular size={16} />} disabled={busy} onClick={onWriteDiary}>
              {write}
            </Button>
          )}
          {onOpenLife && (
            <button type="button" className={css.lifeLink} onClick={onOpenLife}>
              {translateDiary(locale, 'latestDiaryOpenLife')}
            </button>
          )}
        </div>
      </section>
    )
  }
  return (
    <section className={css.card} aria-label={title}
      data-avenlo-latest-diary={!snapshotLoaded ? 'loading' : latestDiary ? 'populated' : 'count-only'}>
      {latestDiary && (
        <>
          <header className={css.header}>
            <h3 className={css.heading}>{mood || title}</h3>
            <time className={css.date} dateTime={latestDiary.date}>{latestDiary.date}</time>
          </header>
          <p className={css.snippet}>{latestDiary.snippet}</p>
        </>
      )}
      {snapshotLoaded && !latestDiary && (
        <p className={css.emptyHint}>
          {translateDiary(locale, 'latestDiaryStoredSummary', { count })}
        </p>
      )}
      {schedulerStatus && <SchedulerStatusReadout
        status={schedulerStatus} locale={locale} displayedDate={latestDiary?.date} compact
      />}
      <div className={css.actions}>
        {canWrite && (
          <Button size="sm" variant="outline" icon={<IconListPenOutlineRegular size={16} />} disabled={busy} onClick={onWriteDiary}>
            {write}
          </Button>
        )}
        {count > 0 && <span className={css.countMeta}>{translateDiary(locale, 'latestDiaryCount', { count })}</span>}
        {onOpenLife && (
          <Button size="sm" variant="ghost" onClick={onOpenLife}>
            {translateDiary(locale, 'latestDiaryReadAll')}
          </Button>
        )}
      </div>
    </section>
  )
}
