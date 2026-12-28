/**
 * Tactile capsule reasoning-effort slider for the model card.
 *
 * Uses strict 1:1 linear pointer tracking while dragging (zero magnetic warp
 * or rAF delay), an optimistic lock across release-to-commit so the thumb and
 * caption never snap back, crisp zero-overshoot snap easing on tap/release/key,
 * and full keyboard stepping (`ArrowLeft`/`ArrowRight`/`ArrowUp`/`ArrowDown`/`Home`/`End`).
 */
import {
  useEffect, useLayoutEffect, useRef, useState,
  type CSSProperties, type KeyboardEvent, type PointerEvent, type RefObject,
} from 'react'
import clsx from 'clsx'
import css from './ModelSelect.module.css'

/** One selectable effort stop; undefined preserves the provider default. */
export interface EffortChoice {
  key: string
  effort: string | undefined
  label: string
}

/** Center inset (3px track bezel + 12px half-thumb) aligning track ends, ticks, and 24px thumb. */
const SLIDER_PAD = 15

/** Minimum horizontal movement (px) before a press becomes a live drag. */
const DRAG_THRESHOLD_PX = 2

interface EffortSliderProps {
  /** Localized accessible label for the slider. */
  label: string
  /** Ordered stops offered for the active model. */
  choices: readonly EffortChoice[]
  /** Index of the committed effort, or -1 when a saved effort is unlisted. */
  committedIndex: number
  /** Index of an in-flight effort selection, or null when idle. */
  pendingIndex: number | null
  /** Incremented when an effort selection fails or returns undefined, releasing any optimistic lock. */
  revertSeq?: number
  /** Fallback value text when the saved effort is unlisted. */
  fallbackValueText: string
  /** Whether a model or effort selection is currently saving. */
  busy: boolean
  /** Shared ref so the parent card can manage keyboard focus restoration. */
  sliderRef: RefObject<HTMLDivElement | null>
  /** Shared drag flag so outside-click handlers ignore active pointer drags. */
  draggingRef: RefObject<boolean>
  /** Submit the chosen effort stop without closing the card. */
  onChoose: (effort: string | undefined) => void
  /** Confirm current effort and dismiss the card (Enter). */
  onConfirmClose: () => void
  /** Notify the parent of the live preview label while dragging or optimistically locked. */
  onPreviewChange?: (preview: { label: string; isMax: boolean } | null) => void
}

/**
 * Render the discrete capsule slider.
 * The active stop name is shown in the card headline above, so the slider stays
 * visually clean with tactile stop dots on the track and zero duplicate labels below.
 * @param props - Stops, committed/pending indices, refs, and callbacks.
 * @returns the slider track, thumb, and stop dots.
 */
export function EffortSlider({
  label,
  choices,
  committedIndex,
  pendingIndex,
  revertSeq = 0,
  fallbackValueText,
  busy,
  sliderRef,
  draggingRef,
  onChoose,
  onConfirmClose,
  onPreviewChange,
}: EffortSliderProps) {
  const [dragging, setDragging] = useState(false)
  const [dragIndex, setDragIndex] = useState<number | null>(null)
  const [optimisticIndex, setOptimisticIndex] = useState<number | null>(null)
  const [snapping, setSnapping] = useState(false)
  const [pulsedTick, setPulsedTick] = useState<number | null>(null)
  const [maxBurstSeq, setMaxBurstSeq] = useState(0)

  const dragMovedRef = useRef(false)
  const pointerDownXRef = useRef(0)
  const dragIndexRef = useRef<number | null>(null)
  const pulseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastRevertSeqRef = useRef(revertSeq)
  const wasMaxRef = useRef<boolean | null>(null)

  const maxIndex = Math.max(0, choices.length - 1)
  const clampedOptimistic = optimisticIndex !== null && optimisticIndex >= 0 && optimisticIndex < choices.length
    ? optimisticIndex
    : null
  const rawLiveIndex = dragIndex ?? clampedOptimistic ?? pendingIndex ?? committedIndex
  const hasMatchedStop = rawLiveIndex >= 0 && rawLiveIndex < choices.length
  const visualIndex = hasMatchedStop ? rawLiveIndex : 0
  const liveChoice = hasMatchedStop ? choices[visualIndex] : undefined
  const isAtMax = hasMatchedStop && maxIndex > 0 && visualIndex === maxIndex
  const settledRatio = maxIndex === 0 ? 1 : visualIndex / maxIndex
  const valueText = liveChoice?.label ?? fallbackValueText
  const previewIndex = dragIndex ?? clampedOptimistic

  useEffect(() => () => {
    if (pulseTimerRef.current !== null) clearTimeout(pulseTimerRef.current)
    draggingRef.current = false
  }, [draggingRef])

  // Guarantee window blur never leaves an active drag locking outside-click dismissal.
  useEffect(() => {
    if (!dragging) return
    const handleWindowBlur = (): void => {
      if (!draggingRef.current) return
      setSnapping(true)
      draggingRef.current = false
      dragMovedRef.current = false
      dragIndexRef.current = null
      setDragging(false)
      setDragIndex(null)
      sliderRef.current?.style.setProperty('--r', settledRatio.toFixed(4))
    }
    window.addEventListener('blur', handleWindowBlur)
    return () => { window.removeEventListener('blur', handleWindowBlur) }
  }, [dragging, draggingRef, sliderRef, settledRatio])

  // Release the optimistic lock once the committed store catches up.
  useEffect(() => {
    if (optimisticIndex !== null && committedIndex === optimisticIndex) {
      setOptimisticIndex(null)
    }
  }, [optimisticIndex, committedIndex])

  // Release the optimistic lock when the parent reports a rejected/no-op selection.
  useEffect(() => {
    if (revertSeq === lastRevertSeqRef.current) return
    lastRevertSeqRef.current = revertSeq
    setSnapping(true)
    setOptimisticIndex(null)
  }, [revertSeq])

  // Keep imperative `--r` synced outside active drags so React never clobbers live pointer motion.
  useLayoutEffect(() => {
    if (draggingRef.current) return
    sliderRef.current?.style.setProperty('--r', settledRatio.toFixed(4))
  }, [settledRatio, draggingRef, sliderRef])

  // Keep the parent headline and trigger caption aligned with active drag or optimistic selection.
  useEffect(() => {
    if (onPreviewChange === undefined) return
    if (previewIndex === null || previewIndex < 0 || previewIndex >= choices.length) {
      onPreviewChange(null)
      return
    }
    const stop = choices[previewIndex]
    if (stop === undefined) {
      onPreviewChange(null)
      return
    }
    onPreviewChange({ label: stop.label, isMax: maxIndex > 0 && previewIndex === maxIndex })
  }, [previewIndex, choices, maxIndex, onPreviewChange])

  // Trigger the burst only when transitioning into Max after initial mount.
  useEffect(() => {
    if (wasMaxRef.current === null) {
      wasMaxRef.current = isAtMax
      return
    }
    if (isAtMax && !wasMaxRef.current) {
      setMaxBurstSeq(seq => seq + 1)
    }
    wasMaxRef.current = isAtMax
  }, [isAtMax])

  const pulseTick = (index: number): void => {
    if (pulseTimerRef.current !== null) clearTimeout(pulseTimerRef.current)
    setPulsedTick(index)
    pulseTimerRef.current = setTimeout(() => {
      setPulsedTick(null)
      pulseTimerRef.current = null
    }, 180)
  }

  const ratioAt = (clientX: number): number => {
    const rect = sliderRef.current?.getBoundingClientRect()
    if (rect === undefined) return settledRatio
    const usable = rect.width - SLIDER_PAD * 2
    if (usable <= 0) return settledRatio
    return Math.max(0, Math.min(1, (clientX - rect.left - SLIDER_PAD) / usable))
  }

  const commitTarget = (targetIndex: number): void => {
    const target = choices[targetIndex]
    if (target === undefined) return
    if (targetIndex !== visualIndex) pulseTick(targetIndex)
    setSnapping(true)
    setOptimisticIndex(targetIndex === committedIndex ? null : targetIndex)
    onChoose(target.effort)
  }

  const onPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    if (busy || choices.length === 0 || (event.pointerType === 'mouse' && event.button !== 0)) return
    event.preventDefault()
    sliderRef.current?.focus({ preventScroll: true })
    draggingRef.current = true
    dragMovedRef.current = false
    pointerDownXRef.current = event.clientX
    dragIndexRef.current = null
    if (event.nativeEvent.isTrusted && typeof event.currentTarget.setPointerCapture === 'function') {
      try {
        event.currentTarget.setPointerCapture(event.pointerId)
      } catch (error: unknown) {
        // Synthetic or already-released pointers reject capture with InvalidPointerId / NotFoundError.
        if (!(error instanceof DOMException && (error.name === 'InvalidPointerId' || error.name === 'NotFoundError'))) {
          console.warn('[EffortSlider] setPointerCapture failed:', error)
        }
      }
    }
    setSnapping(false)
    setDragging(true)
  }

  const onPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    if (!draggingRef.current) return
    if (!dragMovedRef.current) {
      if (Math.abs(event.clientX - pointerDownXRef.current) < DRAG_THRESHOLD_PX) return
      dragMovedRef.current = true
      setSnapping(false)
    }
    const rawRatio = maxIndex === 0 ? 1 : ratioAt(event.clientX)
    const nextIndex = Math.round(rawRatio * maxIndex)
    sliderRef.current?.style.setProperty('--r', rawRatio.toFixed(4))
    if (dragIndexRef.current !== nextIndex) {
      dragIndexRef.current = nextIndex
      pulseTick(nextIndex)
      setDragIndex(nextIndex)
    }
  }

  const endDrag = (): void => {
    draggingRef.current = false
    dragMovedRef.current = false
    dragIndexRef.current = null
    setDragging(false)
    setDragIndex(null)
  }

  const onPointerUp = (event: PointerEvent<HTMLDivElement>): void => {
    if (!draggingRef.current) return
    const rawRatio = maxIndex === 0 ? 1 : ratioAt(event.clientX)
    const targetIndex = Math.round(rawRatio * maxIndex)
    const snapped = maxIndex === 0 ? 1 : targetIndex / maxIndex
    endDrag()
    sliderRef.current?.style.setProperty('--r', snapped.toFixed(4))
    commitTarget(targetIndex)
  }

  const onPointerCancel = (): void => {
    if (!draggingRef.current) return
    setSnapping(true)
    endDrag()
    sliderRef.current?.style.setProperty('--r', settledRatio.toFixed(4))
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (busy || choices.length === 0) return
    if (event.key === 'Enter') {
      event.preventDefault()
      event.stopPropagation()
      onConfirmClose()
      return
    }
    const baseIndex = hasMatchedStop ? visualIndex : 0
    const keyMap: Partial<Record<string, number>> = {
      ArrowLeft: baseIndex - 1,
      ArrowDown: baseIndex - 1,
      ArrowRight: baseIndex + 1,
      ArrowUp: baseIndex + 1,
      Home: 0,
      End: maxIndex,
    }
    const mapped = keyMap[event.key]
    if (mapped === undefined) return
    event.preventDefault()
    event.stopPropagation()
    const nextIndex = Math.max(0, Math.min(maxIndex, mapped))
    commitTarget(nextIndex)
  }

  return (
    <div className={css.effortControl}>
      <div
        ref={sliderRef}
        role="slider"
        tabIndex={0}
        className={clsx(
          css.effortSlider,
          snapping && !dragging && css.effortSliderSnapping,
          dragging && css.effortSliderDragging,
          isAtMax && css.effortSliderMax,
          busy && css.effortSliderBusy,
        )}
        data-max-effort={isAtMax ? '' : undefined}
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={maxIndex}
        aria-valuenow={visualIndex}
        aria-valuetext={valueText}
        aria-disabled={busy || undefined}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onLostPointerCapture={onPointerCancel}
        onKeyDown={onKeyDown}
      >
        <div className={css.effortSliderInner}>
          <div className={css.effortTrack}>
            <div className={clsx(css.effortFill, isAtMax && css.effortFillMax)} />
          </div>
          {choices.map((choice, index) => {
            const pos = maxIndex === 0 ? 1 : index / maxIndex
            const tickStyle = {
              left: `calc(${SLIDER_PAD}px + (100% - ${SLIDER_PAD * 2}px) * ${pos})`,
            } as CSSProperties
            return (
              <i
                key={choice.key}
                aria-hidden="true"
                className={clsx(
                  css.effortTick,
                  hasMatchedStop && index <= visualIndex && css.effortTickOn,
                  pulsedTick === index && css.effortTickPulse,
                )}
                style={tickStyle}
              />
            )
          })}
          {isAtMax && maxBurstSeq > 0 && (
            <div key={`burst-${maxBurstSeq}`} className={css.maxBurst} aria-hidden="true">
              <span className={css.maxShockwave} />
              <span className={css.maxShockwaveOuter} />
              <span className={clsx(css.maxSpark, css.maxSpark1)} />
              <span className={clsx(css.maxSpark, css.maxSpark2)} />
              <span className={clsx(css.maxSpark, css.maxSpark3)} />
              <span className={clsx(css.maxSpark, css.maxSpark4)} />
              <span className={clsx(css.maxSpark, css.maxSpark5)} />
              <span className={clsx(css.maxSpark, css.maxSpark6)} />
            </div>
          )}
          <div className={clsx(css.effortThumb, dragging && css.effortThumbActive, isAtMax && css.effortThumbMax)} />
        </div>
      </div>
    </div>
  )
}
