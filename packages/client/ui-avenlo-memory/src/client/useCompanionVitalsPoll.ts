/** 60-second companion vitals refresh while the companion hero stays mounted. */
import { useEffect, type Dispatch, type SetStateAction } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { CompanionHeroSnapshotWithDiary } from './CompanionLatestDiaryCard.tsx'
import type { CompanionHumanActions } from './types.ts'

const VITALS_POLL_INTERVAL_MS = 60_000

/**
 * Poll `getLifeHeroSnapshot` every 60 seconds and patch only the hero's vitals and mood
 * label, leaving the snapshot reference untouched when those fields did not change.
 * @param readVitals - Hero snapshot reader; polling stays off when undefined.
 * @param sessionId - Active root session forwarded to the reader.
 * @param setSnapshot - Hero snapshot state setter; a `null` snapshot is left untouched.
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
        setSnapshot((previous) => {
          if (previous === null) return previous
          const unchanged = previous.vitals.hunger === next.vitals.hunger
            && previous.vitals.thirst === next.vitals.thirst
            && previous.vitals.sleepiness === next.vitals.sleepiness
            && previous.vitals.label === next.vitals.label
            && previous.moodLabel === next.moodLabel
          return unchanged ? previous : { ...previous, vitals: next.vitals, moodLabel: next.moodLabel }
        })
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
