/**
 * Stateful action choreography layer extracted from `pet-document.ts`.
 * Coordinates non-repeating speaking rotation, notice `actionHint` cues,
 * 5-clip anti-repeat ring buffer, and schedule/mood wake-ups on idle.
 */
import type { PetNoticeActionHint } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { PetActionMeta, PetCompanionState } from '@deepseek-ai/dsh-avenlo-pet/types'
import { chooseContextualCueAction, pickNonRepeating } from '@deepseek-ai/dsh-client-ui-avenlo-pet/src/client/schedule.ts'

const RECENT_HISTORY_LIMIT = 5
const AMBIENT_CUE_COOLDOWN_MS = 2_000
const SPEAKING_FALLBACK_NAMES = [
  '碎碎念-对屏碎碎念',
  '深度思考碎碎念',
  '碎碎念-发呆碎碎念',
  '工作状态-思考冒泡',
] as const

export interface PetActionChoreographer {
  readonly recordPlayed: (name: string) => void
  readonly recentNames: () => readonly string[]
  readonly pickSpeakingClip: (
    actions: readonly PetActionMeta[],
    failedLocals: ReadonlySet<string>,
    facing: 'left' | 'right',
  ) => { readonly action: PetActionMeta; readonly loop: boolean } | undefined
  readonly chooseNoticeCueClip: (
    actions: readonly PetActionMeta[],
    failedLocals: ReadonlySet<string>,
    facing: 'left' | 'right',
    cue: PetNoticeActionHint,
    companionState: PetCompanionState | undefined,
    nowMs: number,
  ) => PetActionMeta | undefined
  readonly shouldRefreshIdleOnCompanionChange: (
    prev: PetCompanionState | undefined,
    next: PetCompanionState,
  ) => boolean
  readonly reset: () => void
}

export function createPetActionChoreographer(rng: () => number = Math.random): PetActionChoreographer {
  const recent: string[] = []
  let lastAmbientCueAt = Number.NEGATIVE_INFINITY

  const recordPlayed = (name: string): void => {
    if (!name) return
    if (recent[recent.length - 1] === name) return
    recent.push(name)
    while (recent.length > RECENT_HISTORY_LIMIT) {
      recent.shift()
    }
  }

  const recentNames = (): readonly string[] => recent

  const pickSpeakingClip = (
    actions: readonly PetActionMeta[],
    failedLocals: ReadonlySet<string>,
    facing: 'left' | 'right',
  ): { readonly action: PetActionMeta; readonly loop: boolean } | undefined => {
    const dedicated = actions.find(
      action => action.role === 'speaking' && !failedLocals.has(action.name),
    )
    if (dedicated !== undefined) return { action: dedicated, loop: true }

    const candidates = SPEAKING_FALLBACK_NAMES
      .map(name => actions.find(item => item.name === name))
      .filter((item): item is PetActionMeta =>
        item !== undefined
        && !failedLocals.has(item.name)
        && (facing === 'left' || item.noMirror !== true))
    if (candidates.length === 0) return undefined
    const chosen = pickNonRepeating(candidates, recent, rng) ?? candidates[0]
    return chosen === undefined ? undefined : { action: chosen, loop: false }
  }

  const chooseNoticeCueClip = (
    actions: readonly PetActionMeta[],
    failedLocals: ReadonlySet<string>,
    facing: 'left' | 'right',
    cue: PetNoticeActionHint,
    companionState: PetCompanionState | undefined,
    nowMs: number,
  ): PetActionMeta | undefined => {
    if (
      companionState?.silent === true
      || companionState?.vibePreset === 'focus-silent'
      || companionState?.fullscreenSuppressed === true
    ) {
      return undefined
    }
    const isUrgentCue = cue === 'listen' || cue === 'think'
    if (!isUrgentCue && nowMs - lastAmbientCueAt < AMBIENT_CUE_COOLDOWN_MS) {
      return undefined
    }
    const playable = actions.filter(
      action => !failedLocals.has(action.name) && (facing === 'left' || action.noMirror !== true),
    )
    const fallbackPool = playable.length > 0
      ? playable
      : actions.filter(action => !failedLocals.has(action.name))
    const selected = chooseContextualCueAction(fallbackPool, cue, recent, rng)
    if (selected !== undefined && !isUrgentCue) {
      lastAmbientCueAt = nowMs
    }
    return selected
  }

  const shouldRefreshIdleOnCompanionChange = (
    prev: PetCompanionState | undefined,
    next: PetCompanionState,
  ): boolean => {
    if (
      next.silent === true
      || next.vibePreset === 'focus-silent'
      || next.fullscreenSuppressed === true
      || next.resting === 'sleep'
    ) {
      return false
    }
    return prev?.activity !== next.activity
      || prev?.resting !== next.resting
      || prev?.moodLabel !== next.moodLabel
  }

  const reset = (): void => {
    recent.length = 0
    lastAmbientCueAt = Number.NEGATIVE_INFINITY
  }

  return {
    recordPlayed,
    recentNames,
    pickSpeakingClip,
    chooseNoticeCueClip,
    shouldRefreshIdleOnCompanionChange,
    reset,
  }
}
