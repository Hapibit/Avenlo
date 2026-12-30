/**
 * Dynamic bubble TTL and TTS-aligned hold/expiry controller extracted from `pet-document.ts`.
 */

/**
 * Compute reading-time-adaptive bubble lifetime:
 * longer replies stay readable up to 22s, short replies clear smoothly, and explicit long timers (e.g. 55s voice capture) are preserved.
 */
export function computeBubbleTtlMs(text: string, interactive: boolean, explicitMinMs?: number): number {
  const chars = Array.from(text.trim()).length
  const dynamic = Math.min(22_000, Math.max(interactive ? 8_000 : 5_000, 4_200 + chars * 140))
  return explicitMinMs !== undefined && explicitMinMs > dynamic ? explicitMinMs : dynamic
}

export interface PetBubbleTimerController {
  readonly isHovered: () => boolean
  readonly isSpeakingHold: () => boolean
  readonly isInteractiveLock: () => boolean
  readonly getDeadlineAt: () => number
  readonly getTimer: () => ReturnType<typeof setTimeout> | undefined
  readonly clearTimer: () => void
  readonly armExpiry: (ttlMs: number) => void
  readonly onShown: (ttlMs: number, interactive: boolean) => void
  readonly onCleared: () => void
  readonly setHovered: (hovered: boolean, canResume: boolean) => void
  readonly onSpeakingChanged: (speaking: boolean, hasCaption: boolean, isBubbleVisible: boolean) => void
  readonly releaseSpeakingHold: (isBubbleVisible: boolean) => void
}

export function createPetBubbleTimerController(
  onExpire: () => void,
  onArmExpiry?: (ttlMs: number) => void,
): PetBubbleTimerController {
  let timer: ReturnType<typeof setTimeout> | undefined
  let hovered = false
  let speakingHold = false
  let interactiveLock = false
  let deadlineAt = 0

  const clearTimer = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  const armExpiry = (ttlMs: number, notifyProgress = false): void => {
    clearTimer()
    deadlineAt = Date.now() + ttlMs
    if (hovered || speakingHold) return
    if (notifyProgress) onArmExpiry?.(ttlMs)
    timer = setTimeout(() => {
      timer = undefined
      onExpire()
    }, ttlMs)
  }

  const onShown = (ttlMs: number, interactive: boolean): void => {
    interactiveLock = interactive
    armExpiry(ttlMs, false)
  }

  const onCleared = (): void => {
    clearTimer()
    hovered = false
    speakingHold = false
    interactiveLock = false
    deadlineAt = 0
  }

  const setHovered = (nextHovered: boolean, canResume: boolean): void => {
    const wasHovered = hovered
    hovered = nextHovered
    if (nextHovered) {
      clearTimer()
      return
    }
    if (wasHovered && canResume && timer === undefined && deadlineAt > 0 && !speakingHold) {
      const remaining = deadlineAt - Date.now()
      const nextTtl = interactiveLock ? Math.max(remaining, 8_000) : Math.max(2_500, remaining)
      armExpiry(nextTtl, true)
    }
  }

  const releaseSpeakingHold = (isBubbleVisible: boolean): void => {
    const wasHeld = speakingHold
    speakingHold = false
    if (wasHeld && isBubbleVisible) {
      armExpiry(interactiveLock ? 8_000 : 4_000, true)
    }
  }

  const onSpeakingChanged = (speaking: boolean, hasCaption: boolean, isBubbleVisible: boolean): void => {
    if (speaking && !hasCaption) {
      speakingHold = true
      if (isBubbleVisible) clearTimer()
      return
    }
    if (!speaking && !hasCaption) {
      releaseSpeakingHold(isBubbleVisible)
      return
    }
    if (!speaking && hasCaption) {
      speakingHold = false
      if (isBubbleVisible) {
        armExpiry(2_500, true)
      }
    }
  }

  return {
    isHovered: () => hovered,
    isSpeakingHold: () => speakingHold,
    isInteractiveLock: () => interactiveLock,
    getDeadlineAt: () => deadlineAt,
    getTimer: () => timer,
    clearTimer,
    armExpiry,
    onShown,
    onCleared,
    setHovered,
    onSpeakingChanged,
    releaseSpeakingHold,
  }
}
