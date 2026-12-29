/** 60-second companion vitals refresh while the companion hero stays mounted. */
import { useEffect, type Dispatch, type SetStateAction } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { CompanionHeroSnapshotWithDiary } from './CompanionLatestDiaryCard.tsx'
import type { CompanionHumanActions } from './types.ts'

const VITALS_POLL_INTERVAL_MS = 60_000

function sameLatestDiary(
  a: CompanionHeroSnapshotWithDiary['latestDiary'],
  b: CompanionHeroSnapshotWithDiary['latestDiary'],
): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  return a.id === b.id && a.date === b.date && a.moodLabel === b.moodLabel
    && a.snippet === b.snippet && a.createdAt === b.createdAt
}

function sameSchedulerStatus(
  a: CompanionHeroSnapshotWithDiary['lifeSchedulerStatus'],
  b: CompanionHeroSnapshotWithDiary['lifeSchedulerStatus'],
): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  return a.autoEnabled === b.autoEnabled && a.lastRunAt === b.lastRunAt
    && a.lastDiaryDate === b.lastDiaryDate && a.lastDreamDate === b.lastDreamDate
    && a.lastSkipReason === b.lastSkipReason && a.lastError === b.lastError
    && a.nextWakeupAt === b.nextWakeupAt
}

function sameRelationship(
  a: CompanionHeroSnapshotWithDiary['relationship'],
  b: CompanionHeroSnapshotWithDiary['relationship'],
): boolean {
  return a.stageId === b.stageId && a.stageLabel === b.stageLabel
    && a.score === b.score && a.progressPercent === b.progressPercent
    && a.companionDays === b.companionDays && a.promisesKept === b.promisesKept
    && a.milestones.length === b.milestones.length
}

/**
 * Merge refreshed live telemetry fields from a background Hero fetch without clobbering
 * in-flight local user edits to vibe/silent/teachingStyle/autoSchedule.
 * @param previous - Previously rendered hero snapshot, or `null` when initial hydration failed.
 * @param next - Newly fetched hero snapshot from the Host.
 * @returns Merged snapshot, or `previous` unchanged when no live field differed.
 */
export function mergeLiveHeroTelemetry(
  previous: CompanionHeroSnapshotWithDiary | null,
  next: CompanionHeroSnapshotWithDiary,
): CompanionHeroSnapshotWithDiary {
  if (previous === null) return next
  const nextLatestDiary = next.latestDiary !== undefined ? next.latestDiary : previous.latestDiary
  const nextDiaryCount = next.diaryCount !== undefined ? next.diaryCount : previous.diaryCount
  const nextScheduler = next.lifeSchedulerStatus !== undefined ? next.lifeSchedulerStatus : previous.lifeSchedulerStatus
  const unchanged = previous.vitals.hunger === next.vitals.hunger
    && previous.vitals.thirst === next.vitals.thirst
    && previous.vitals.sleepiness === next.vitals.sleepiness
    && previous.vitals.label === next.vitals.label
    && previous.moodLabel === next.moodLabel
    && sameLatestDiary(previous.latestDiary, nextLatestDiary)
    && previous.diaryCount === nextDiaryCount
    && sameRelationship(previous.relationship, next.relationship)
    && sameSchedulerStatus(previous.lifeSchedulerStatus, nextScheduler)
  if (unchanged) return previous
  return {
    ...previous,
    vitals: next.vitals,
    moodLabel: next.moodLabel,
    relationship: next.relationship,
    ...(nextLatestDiary !== undefined ? { latestDiary: nextLatestDiary } : {}),
    ...(nextDiaryCount !== undefined ? { diaryCount: nextDiaryCount } : {}),
    ...(nextScheduler !== undefined ? { lifeSchedulerStatus: nextScheduler } : {}),
  }
}

/**
 * Poll `getLifeHeroSnapshot` every 60 seconds, recovering from an initial `null` snapshot
 * and patching vitals, mood, diary summary, relationship, and scheduler status in place.
 * @param readVitals - Hero snapshot reader; polling stays off when undefined.
 * @param sessionId - Active root session forwarded to the reader.
 * @param setSnapshot - Hero snapshot state setter.
 */
export function useCompanionVitalsPoll(
  readVitals: CompanionHumanActions['getLifeHeroSnapshot'],
  sessionId: SessionId | undefined,
  setSnapshot: Dispatch<SetStateAction<CompanionHeroSnapshotWithDiary | null>>,
): void {
  useEffect(() => {
    if (readVitals === undefined) return
    const controller = new AbortController()
    let timer: number | undefined
    const poll = async (): Promise<void> => {
      try {
        const next = await readVitals(controller.signal, sessionId)
        if (controller.signal.aborted) return
        setSnapshot(previous => mergeLiveHeroTelemetry(previous, next))
      } catch (error) {
        if (controller.signal.aborted) return
        console.warn('[avenlo-memory] Failed to refresh companion vitals', error instanceof Error ? error.name : 'unknown')
      } finally {
        if (!controller.signal.aborted) timer = window.setTimeout(() => { void poll() }, VITALS_POLL_INTERVAL_MS)
      }
    }
    timer = window.setTimeout(() => { void poll() }, VITALS_POLL_INTERVAL_MS)
    return () => {
      controller.abort()
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [readVitals, sessionId, setSnapshot])
}
