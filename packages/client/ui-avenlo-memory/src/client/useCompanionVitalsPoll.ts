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

function sameMilestones(
  a: CompanionHeroSnapshotWithDiary['relationship']['milestones'],
  b: CompanionHeroSnapshotWithDiary['relationship']['milestones'],
): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]
    const right = b[i]
    if (left === undefined || right === undefined) return false
    if (left.id !== right.id || left.achieved !== right.achieved || left.achievedAt !== right.achievedAt) {
      return false
    }
  }
  return true
}

function sameRelationship(
  a: CompanionHeroSnapshotWithDiary['relationship'],
  b: CompanionHeroSnapshotWithDiary['relationship'],
): boolean {
  return a.stageId === b.stageId && a.stageLabel === b.stageLabel
    && a.score === b.score && a.progressPercent === b.progressPercent
    && a.companionDays === b.companionDays && a.promisesKept === b.promisesKept
    && sameMilestones(a.milestones, b.milestones)
}

function sameRecentPetMoment(
  a: CompanionHeroSnapshotWithDiary['recentPetMoment'],
  b: CompanionHeroSnapshotWithDiary['recentPetMoment'],
): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  return a.kind === b.kind && a.at === b.at && a.expiresAt === b.expiresAt && a.summary === b.summary
}

function sameAmbientNow(
  a: CompanionHeroSnapshotWithDiary['ambientNow'],
  b: CompanionHeroSnapshotWithDiary['ambientNow'],
): boolean {
  if (a === b) return true
  if (
    a.activity !== b.activity
    || a.location !== b.location
    || a.start !== b.start
    || a.end !== b.end
    || a.resting !== b.resting
    || a.summary !== b.summary
    || a.duePromises.length !== b.duePromises.length
    || a.timeline.length !== b.timeline.length
  ) return false
  for (let i = 0; i < a.duePromises.length; i += 1) {
    const left = a.duePromises[i]
    const right = b.duePromises[i]
    if (left === undefined || right === undefined) return false
    if (left.id !== right.id || left.text !== right.text || left.targetDate !== right.targetDate || left.dueAt !== right.dueAt) {
      return false
    }
  }
  for (let i = 0; i < a.timeline.length; i += 1) {
    const left = a.timeline[i]
    const right = b.timeline[i]
    if (left === undefined || right === undefined) return false
    if (
      left.title !== right.title
      || left.location !== right.location
      || left.start !== right.start
      || left.end !== right.end
      || left.kind !== right.kind
      || left.active !== right.active
    ) return false
  }
  return true
}

function sameLearningHighlights(
  a: CompanionHeroSnapshotWithDiary['recentLearningHighlights'],
  b: CompanionHeroSnapshotWithDiary['recentLearningHighlights'],
): boolean {
  if (a === b) return true
  const leftList = a ?? []
  const rightList = b ?? []
  if (leftList.length !== rightList.length) return false
  for (let i = 0; i < leftList.length; i += 1) {
    const left = leftList[i]
    const right = rightList[i]
    if (left === undefined || right === undefined) return false
    if (
      left.topic !== right.topic
      || left.title !== right.title
      || left.kind !== right.kind
      || left.at !== right.at
      || left.sessionId !== right.sessionId
      || left.graphFilePath !== right.graphFilePath
      || left.sourceDoc?.path !== right.sourceDoc?.path
      || left.sourceDoc?.page !== right.sourceDoc?.page
    ) return false
  }
  return true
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
  const nextLatestDiary = next.latestDiary !== undefined
    ? next.latestDiary
    : (next.diaryCount === 0 ? undefined : previous.latestDiary)
  const nextDiaryCount = next.diaryCount !== undefined ? next.diaryCount : previous.diaryCount
  const nextScheduler = next.lifeSchedulerStatus !== undefined ? next.lifeSchedulerStatus : previous.lifeSchedulerStatus
  const nextBodyEnabled = next.bodyEnabled !== undefined ? next.bodyEnabled : previous.bodyEnabled
  const nextMoodEnabled = next.moodEnabled !== undefined ? next.moodEnabled : previous.moodEnabled
  const unchanged = previous.name === next.name
    && previous.diaryHour === next.diaryHour
    && previous.vitals.hunger === next.vitals.hunger
    && previous.vitals.thirst === next.vitals.thirst
    && previous.vitals.sleepiness === next.vitals.sleepiness
    && previous.vitals.label === next.vitals.label
    && previous.moodLabel === next.moodLabel
    && sameAmbientNow(previous.ambientNow, next.ambientNow)
    && sameRecentPetMoment(previous.recentPetMoment, next.recentPetMoment)
    && sameLearningHighlights(previous.recentLearningHighlights, next.recentLearningHighlights)
    && sameLatestDiary(previous.latestDiary, nextLatestDiary)
    && previous.diaryCount === nextDiaryCount
    && sameRelationship(previous.relationship, next.relationship)
    && sameSchedulerStatus(previous.lifeSchedulerStatus, nextScheduler)
    && previous.bodyEnabled === nextBodyEnabled
    && previous.moodEnabled === nextMoodEnabled
  if (unchanged) return previous
  const {
    recentPetMoment: _prevMoment,
    recentLearningHighlights: _prevHighlights,
    latestDiary: _prevLatestDiary,
    ...restPrevious
  } = previous
  return {
    ...restPrevious,
    name: next.name,
    diaryHour: next.diaryHour,
    vitals: next.vitals,
    moodLabel: next.moodLabel,
    ambientNow: next.ambientNow,
    relationship: next.relationship,
    ...(next.recentPetMoment !== undefined ? { recentPetMoment: next.recentPetMoment } : {}),
    ...(next.recentLearningHighlights !== undefined ? { recentLearningHighlights: next.recentLearningHighlights } : {}),
    ...(nextLatestDiary !== undefined ? { latestDiary: nextLatestDiary } : {}),
    ...(nextDiaryCount !== undefined ? { diaryCount: nextDiaryCount } : {}),
    ...(nextScheduler !== undefined ? { lifeSchedulerStatus: nextScheduler } : {}),
    ...(nextBodyEnabled !== undefined ? { bodyEnabled: nextBodyEnabled } : {}),
    ...(nextMoodEnabled !== undefined ? { moodEnabled: nextMoodEnabled } : {}),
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
