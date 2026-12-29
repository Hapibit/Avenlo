/**
 * Tactile capsule reasoning-effort slider for the model card.
 *
 * Restores the Avenlo capsule slider: magnetic detent attraction near the
 * discrete stops, rAF-throttled pointer tracking, spring-snap release easing,
 * pulsing stop ticks, clickable tick labels, and the Max burst. An optimistic
 * lock keeps the chosen effort while the selection round-trip is in flight;
 * secondary-button presses, pointer cancel/lost capture, and window blur abort
 * the drag without leaving the card locked open.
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

/** Half the 30px slider thumb diameter; aligns track ends and tick centers. */
const SLIDER_PAD = 15

/** Minimum horizontal movement (px) before a press becomes a live drag. */
const DRAG_THRESHOLD_PX = 2

/**
 * Apply subtle magnetic detent attraction near discrete stops while keeping
 * pointer travel continuous and liquid-smooth (zero abrupt jumps).
 */
function magneticRatio(raw: number, steps: number): number {
  if (steps <= 0) return 1
  const clamped = Math.max(0, Math.min(1, raw))
  const nearest = Math.round(clamped * steps) / steps
  const delta = clamped - nearest
  const half = 0.5 / steps
  const normalized = half > 0 ? Math.max(-1, Math.min(1, delta / half)) : 0
  return Math.max(0, Math.min(1, nearest + delta * (0.76 + 0.24 * normalized * normalized)))
}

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
 * Render the discrete capsule slider with its tick labels.
 * @param props - Stops, committed/pending indices, refs, and callbacks.
 * @returns the slider track, thumb, stop ticks, and clickable tick labels.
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
  const pendingRatioRef = useRef<number | null>(null)
  const rafIdRef = useRef<number | null>(null)
  const pulseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastRevertSeqRef = useRef(revertSeq)
  const wasMaxRef = useRef(false)

  const maxEffortIndex = Math.max(0, choices.length - 1)
  const clampedOptimistic = optimisticIndex !== null && optimisticIndex >= 0 && optimisticIndex < choices.length
    ? optimisticIndex
    : null
  const resolvedCommittedIndex = committedIndex >= 0 && committedIndex < choices.length ? committedIndex : -1
  const liveEffortIndex = dragIndex ?? clampedOptimistic ?? pendingIndex ?? resolvedCommittedIndex
  const hasMatchedStop = liveEffortIndex >= 0 && liveEffortIndex < choices.length
  const visualIndex = hasMatchedStop ? liveEffortIndex : 0
  const liveEffortChoice = hasMatchedStop ? choices[visualIndex] : undefined
  const isAtMax = hasMatchedStop && maxEffortIndex > 0 && visualIndex === maxEffortIndex
  const settledRatio = maxEffortIndex === 0 ? 1 : visualIndex / maxEffortIndex
  const valueText = liveEffortChoice?.label ?? fallbackValueText
  const previewIndex = dragIndex ?? clampedOptimistic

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

  const flushRatioToDom = (ratio: number): void => {
    pendingRatioRef.current = ratio
    if (typeof requestAnimationFrame !== 'function') {
      sliderRef.current?.style.setProperty('--r', ratio.toFixed(4))
      return
    }
    if (rafIdRef.current !== null) return
    rafIdRef.current = requestAnimationFrame(() => {
      rafIdRef.current = null
      const next = pendingRatioRef.current
      if (next !== null) sliderRef.current?.style.setProperty('--r', next.toFixed(4))
    })
  }

  const cancelPendingRatioFrame = (): void => {
    if (rafIdRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafIdRef.current)
      rafIdRef.current = null
    }
    pendingRatioRef.current = null
  }

  const endDrag = (): void => {
    draggingRef.current = false
    dragMovedRef.current = false
    dragIndexRef.current = null
    setDragging(false)
    setDragIndex(null)
  }

  /** Abort an active drag without committing, restoring the settled ratio. */
  const abortDrag = (): void => {
    if (!draggingRef.current) return
    cancelPendingRatioFrame()
    setSnapping(true)
    endDrag()
    sliderRef.current?.style.setProperty('--r', settledRatio.toFixed(4))
  }

  useEffect(() => () => {
    if (pulseTimerRef.current !== null) clearTimeout(pulseTimerRef.current)
    if (rafIdRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafIdRef.current)
    }
    draggingRef.current = false
  }, [draggingRef])

  // Guarantee window blur never leaves an active drag locking outside-click dismissal.
  useEffect(() => {
    if (!dragging) return
    const handleWindowBlur = (): void => {
      abortDrag()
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
    onPreviewChange({ label: stop.label, isMax: maxEffortIndex > 0 && previewIndex === maxEffortIndex })
  }, [previewIndex, choices, maxEffortIndex, onPreviewChange])

  // Trigger the burst whenever the slider enters Max, including on initial open.
  useEffect(() => {
    if (!isAtMax) {
      wasMaxRef.current = false
      return
    }
    if (!wasMaxRef.current) {
      wasMaxRef.current = true
      setMaxBurstSeq(seq => seq + 1)
    }
  }, [isAtMax])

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
    cancelPendingRatioFrame()
    const rawRatio = maxEffortIndex === 0 ? 1 : ratioAt(event.clientX)
    const nextIndex = Math.round(rawRatio * maxEffortIndex)
    const targetRatio = magneticRatio(rawRatio, maxEffortIndex)
    setSnapping(true)
    setDragging(true)
    sliderRef.current?.style.setProperty('--r', targetRatio.toFixed(4))
    dragIndexRef.current = nextIndex
    setDragIndex(nextIndex)
    if (nextIndex !== visualIndex) pulseTick(nextIndex)
  }

  const onPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    if (!draggingRef.current) return
    if (!dragMovedRef.current && Math.abs(event.clientX - pointerDownXRef.current) >= DRAG_THRESHOLD_PX) {
      dragMovedRef.current = true
      setSnapping(false)
    }
    const rawRatio = maxEffortIndex === 0 ? 1 : ratioAt(event.clientX)
    const nextRatio = magneticRatio(rawRatio, maxEffortIndex)
    const nextIndex = Math.round(rawRatio * maxEffortIndex)
    flushRatioToDom(nextRatio)
    if (dragIndexRef.current !== nextIndex) {
      dragIndexRef.current = nextIndex
      pulseTick(nextIndex)
      setDragIndex(nextIndex)
    }
  }

  const finishSliderDrag = (event: PointerEvent<HTMLDivElement>): void => {
    if (!draggingRef.current) return
    cancelPendingRatioFrame()
    draggingRef.current = false
    dragMovedRef.current = false
    const rawRatio = maxEffortIndex === 0 ? 1 : ratioAt(event.clientX)
    const targetIndex = Math.round(rawRatio * maxEffortIndex)
    const snapped = maxEffortIndex === 0 ? 1 : targetIndex / maxEffortIndex
    setSnapping(true)
    setDragging(false)
    sliderRef.current?.style.setProperty('--r', snapped.toFixed(4))
    dragIndexRef.current = null
    setDragIndex(null)
    commitTarget(targetIndex)
  }

  const onPointerCancel = (): void => {
    abortDrag()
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
      End: maxEffortIndex,
    }
    const mapped = keyMap[event.key]
    if (mapped === undefined) return
    event.preventDefault()
    event.stopPropagation()
    const nextIndex = Math.max(0, Math.min(maxEffortIndex, mapped))
    setSnapping(true)
    if (nextIndex !== liveEffortIndex) pulseTick(nextIndex)
    commitTarget(nextIndex)
  }

  return (
    <>
      <div
        ref={sliderRef}
        role="slider"
        tabIndex={0}
        className={clsx(
          css.effortSlider,
          snapping && css.effortSliderSnapping,
          dragging && css.effortSliderDragging,
          busy && css.effortSliderBusy,
        )}
        data-max-effort={isAtMax ? '' : undefined}
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={maxEffortIndex}
        aria-valuenow={visualIndex}
        aria-valuetext={valueText}
        aria-disabled={busy || undefined}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={finishSliderDrag}
        onPointerCancel={onPointerCancel}
        onLostPointerCapture={onPointerCancel}
        onKeyDown={onKeyDown}
      >
        <div className={css.effortSliderInner}>
          <div className={css.effortTrack}>
            <div className={clsx(css.effortFill, isAtMax && css.effortFillMax)} />
          </div>
          {choices.map((choice, index) => {
            const pos = maxEffortIndex === 0 ? 1 : index / maxEffortIndex
            const tickStyle = {
              left: `calc(${SLIDER_PAD}px + (100% - ${SLIDER_PAD * 2}px) * ${pos})`,
              '--tick-i': String(index),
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
      <div className={css.effortTickLabels} aria-hidden="true">
        {choices.map((choice, index) => {
          const pos = maxEffortIndex === 0 ? 0.5 : index / maxEffortIndex
          const isEdgeStart = index === 0 && maxEffortIndex > 0
          const isEdgeEnd = index === maxEffortIndex && maxEffortIndex > 0
          const labelStyle: CSSProperties | undefined = isEdgeStart || isEdgeEnd
            ? undefined
            : maxEffortIndex === 0
              ? { left: '50%' }
              : { left: `calc(${SLIDER_PAD}px + (100% - ${SLIDER_PAD * 2}px) * ${pos})` }
          return (
            <button
              key={choice.key}
              type="button"
              tabIndex={-1}
              disabled={busy}
              className={clsx(
                css.effortTickLabel,
                index === liveEffortIndex && css.effortTickLabelActive,
                isEdgeStart && css.effortTickLabelStart,
                isEdgeEnd && css.effortTickLabelEnd,
              )}
              style={labelStyle}
              onClick={() => {
                if (busy) return
                setSnapping(true)
                if (index !== liveEffortIndex) pulseTick(index)
                commitTarget(index)
                sliderRef.current?.focus({ preventScroll: true })
              }}
            >
              {choice.label}
            </button>
          )
        })}
      </div>
    </>
  )
}
