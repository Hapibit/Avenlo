/** Voice controls only. Captions are read-only and never become task input. */
import { memo, useCallback, useEffect, useMemo, useRef } from 'react'
import type * as React from 'react'
import { createPortal } from 'react-dom'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { NS } from './locales.ts'
import { quantizeVoiceLevel, type DesktopState, type SkydiveVoiceLevelChannel, type SkydiveVoicePhase } from './skydive-desktop.ts'
import { VoiceCloud } from './SkydiveCloudGlyph.tsx'
import css from './SkydiveFloatingBar.module.css'

export type { SkydiveVoicePhase } from './skydive-desktop.ts'

export interface SkydiveFloatingBarProps extends PropsLocale<typeof NS> {
  readonly enabled: boolean
  readonly state: DesktopState
  readonly voiceLevelChannel?: SkydiveVoiceLevelChannel | undefined
  readonly onMicrophone: () => void
  readonly onStop: () => void
  readonly onExit: () => void
}

const SkydiveCloudLeaf = memo(function SkydiveCloudLeaf({
  voicePhase,
  fallbackLevel,
  voiceLevelChannel,
  title,
}: {
  readonly voicePhase: SkydiveVoicePhase
  readonly fallbackLevel: number
  readonly voiceLevelChannel?: SkydiveVoiceLevelChannel | undefined
  readonly title: string
}): React.JSX.Element {
  const spanRef = useRef<HTMLSpanElement>(null)
  const phaseRef = useRef(voicePhase)
  phaseRef.current = voicePhase
  const initialLevel = quantizeVoiceLevel(
    voicePhase,
    voiceLevelChannel !== undefined ? voiceLevelChannel.get() : fallbackLevel,
  )

  useEffect(() => {
    spanRef.current?.style.setProperty('--level', String(initialLevel))
  }, [initialLevel])

  useEffect(() => {
    if (voiceLevelChannel === undefined) return
    return voiceLevelChannel.subscribe((nextRaw) => {
      const next = quantizeVoiceLevel(phaseRef.current, nextRaw)
      spanRef.current?.style.setProperty('--level', String(next))
    })
  }, [voiceLevelChannel])

  return (
    <span ref={spanRef} className={css.cloud} aria-hidden="true" title={title}>
      <VoiceCloud phase={voicePhase} level={initialLevel} voiceLevelChannel={voiceLevelChannel} />
    </span>
  )
})

const BAR_TOP_OFFSET_PX = 8
const BAR_BOTTOM_MARGIN_PX = 8
const BAR_HORIZONTAL_MARGIN_PX = 10
const FALLBACK_BAR_HEIGHT_PX = 78
const CAPTION_GAP_PX = 5
const CAPTION_FALLBACK_HEIGHT_PX = 25

function measureFloatingBarExtent(el: HTMLElement): number {
  const barHeight = el.getBoundingClientRect().height || FALLBACK_BAR_HEIGHT_PX
  const captionEl = el.querySelector<HTMLElement>(`.${css.caption}`)
  if (!captionEl) return barHeight
  const captionHeight = captionEl.getBoundingClientRect().height || CAPTION_FALLBACK_HEIGHT_PX
  return barHeight + CAPTION_GAP_PX + captionHeight
}

function computeMaxOffsetY(el: HTMLElement, extent?: number): number {
  const measuredExtent = extent ?? measureFloatingBarExtent(el)
  return Math.max(0, window.innerHeight - BAR_TOP_OFFSET_PX - BAR_BOTTOM_MARGIN_PX - measuredExtent)
}

/** Keep the call, mute and task states independent when rendering the web fallback. */
export const SkydiveFloatingBar = memo(function SkydiveFloatingBar({
  enabled, state, voiceLevelChannel, onMicrophone, onStop, onExit, t,
}: SkydiveFloatingBarProps): React.JSX.Element | null {
  const pillRef = useRef<HTMLDivElement>(null)
  const offsetRef = useRef({ x: 0, y: 0 })
  const pendingOffsetRef = useRef<{ x: number; y: number } | null>(null)
  const dragRafRef = useRef(0)
  const origin = useRef<{ x: number; y: number; width: number; height: number; pointerId: number } | null>(null)
  const {
    voicePhase,
    running,
    controlling,
    questionPending,
    voiceLevel,
    liveVision,
    mediaState,
    feedback,
    feedbackKind,
    busy,
  } = state
  const muted = voicePhase === 'muted'
  const offline = voicePhase === 'idle' || voicePhase === 'error'
  const active = running || controlling || questionPending || voicePhase === 'working'
  const caption = !busy && !questionPending && !offline && !muted && feedbackKind !== 'error' ? state.caption : undefined
  const hasCaption = Boolean(feedback || caption)
  const applyOffset = useCallback((next: { x: number; y: number }): void => {
    offsetRef.current = next
    const el = pillRef.current
    if (!el) return
    el.style.setProperty('--dx', `${next.x}px`)
    el.style.setProperty('--dy', `${next.y}px`)
  }, [])
  const flushDrag = useCallback((): void => {
    dragRafRef.current = 0
    const next = pendingOffsetRef.current
    if (!next) return
    pendingOffsetRef.current = null
    applyOffset(next)
  }, [applyOffset])
  useEffect(() => () => {
    if (dragRafRef.current) cancelAnimationFrame(dragRafRef.current)
    dragRafRef.current = 0
  }, [])
  useEffect(() => {
    if (!enabled) return
    const syncMaxDy = (): void => {
      const el = pillRef.current
      if (!el) return
      el.style.setProperty('--max-dy', `${computeMaxOffsetY(el)}px`)
    }
    syncMaxDy()
    window.addEventListener('resize', syncMaxDy)
    return () => { window.removeEventListener('resize', syncMaxDy) }
  }, [enabled, hasCaption])
  const pillStyle = useMemo(
    () => (enabled ? { '--dx': `${offsetRef.current.x}px`, '--dy': `${offsetRef.current.y}px` } as React.CSSProperties : undefined),
    [enabled],
  )
  const startDrag = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || (event.target instanceof Element && event.target.closest('button'))) return
    const el = event.currentTarget
    const rect = el.getBoundingClientRect()
    const extent = measureFloatingBarExtent(el)
    origin.current = {
      x: event.clientX - rect.left - rect.width / 2,
      y: event.clientY - rect.top,
      width: rect.width,
      height: extent,
      pointerId: event.pointerId,
    }
    el.style.setProperty('--max-dy', `${computeMaxOffsetY(el, extent)}px`)
    el.setPointerCapture(event.pointerId)
  }, [])
  const drag = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const from = origin.current
    if (!from || from.pointerId !== event.pointerId) return
    const limit = Math.max(0, (window.innerWidth - from.width) / 2 - BAR_HORIZONTAL_MARGIN_PX)
    const maxDy = computeMaxOffsetY(event.currentTarget, from.height)
    pendingOffsetRef.current = {
      x: Math.round(Math.max(-limit, Math.min(limit, event.clientX - from.x - window.innerWidth / 2))),
      y: Math.round(Math.max(0, Math.min(maxDy, event.clientY - from.y - BAR_TOP_OFFSET_PX))),
    }
    if (!dragRafRef.current) dragRafRef.current = requestAnimationFrame(flushDrag)
  }, [flushDrag])
  const resetDrag = useCallback(() => {
    if (dragRafRef.current) {
      cancelAnimationFrame(dragRafRef.current)
      dragRafRef.current = 0
    }
    if (pendingOffsetRef.current) flushDrag()
    origin.current = null
  }, [flushDrag])
  const handleDoubleClick = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    if (event.target instanceof Element && event.target.closest('button')) return
    if (dragRafRef.current) {
      cancelAnimationFrame(dragRafRef.current)
      dragRafRef.current = 0
    }
    pendingOffsetRef.current = null
    applyOffset({ x: 0, y: 0 })
  }, [applyOffset])
  if (!enabled || typeof document === 'undefined') return null

  const micLabel = t(offline ? 'skydiveRetryCall' : muted ? 'skydiveUnmute' : 'skydiveMute')
  const status = offline ? t('skydiveReconnect') : muted ? t('skydiveMuted')
    : questionPending ? t('skydiveReview') : controlling ? t('skydiveOperating')
      : active ? t('skydiveVoiceWorking') : voicePhase === 'speaking' ? t('skydiveSpeaking')
        : voicePhase === 'connecting' ? t('skydiveConnecting') : t('skydiveStatusVoiceActive')
  const phase = t('skydiveCallStatus', { phase: status })
  const mediaLabel = mediaState === 'live_video'
    ? t('skydiveMediaLiveVideo')
    : mediaState === 'low_fps_video'
      ? t('skydiveMediaLowFps')
      : mediaState === 'audio_only'
        ? t('skydiveMediaAudioOnly')
        : mediaState === 'video_unavailable'
          ? t('skydiveMediaUnavailable')
          : liveVision
            ? t('skydiveMediaLiveVideo')
            : undefined
  const resolvedMediaState = mediaState ?? (liveVision ? 'live_video' : undefined)
  const phaseTitle = mediaLabel === undefined ? phase : `${phase} · ${mediaLabel}`

  return createPortal(
    <div ref={pillRef} className={css.pill} style={pillStyle} role="region" aria-label={t('skydiveBarAria')}
      data-avenlo-skydive-bar="" data-voice-phase={voicePhase} data-media-state={resolvedMediaState}
      data-live-vision={liveVision ? 'true' : undefined}
      onPointerDown={startDrag} onPointerMove={drag} onPointerUp={resetDrag}
      onPointerCancel={resetDrag} onLostPointerCapture={resetDrag}
      onDoubleClick={handleDoubleClick}>
      <SkydiveCloudLeaf
        voicePhase={voicePhase}
        fallbackLevel={voiceLevel}
        voiceLevelChannel={voiceLevelChannel}
        title={t('skydiveMoveBar')}
      />
      <div className={css.controls}>
        <span className={css.phase} role="status" title={phaseTitle}>{phase}</span>
        {mediaLabel !== undefined && (
          <span
            className={css.mediaBadge}
            data-avenlo-skydive-media=""
            data-media-state={resolvedMediaState}
            data-live-vision={liveVision ? 'true' : undefined}
          >
            {mediaLabel}
          </span>
        )}
        <button type="button" data-avenlo-skydive-primary="" title={micLabel} aria-label={micLabel}
          aria-pressed={offline ? undefined : muted} disabled={busy || voicePhase === 'connecting'} onClick={onMicrophone}>
          <svg viewBox="0 0 24 24" width="18" height="18" stroke="currentColor" strokeWidth="1.9"
            strokeLinecap="round" strokeLinejoin="round" fill="none" aria-hidden="true">
            {offline ? <path d="M20 10a8 8 0 1 1-2.35-4.15L20 8M20 3v5h-5" /> : <>
              <rect x="9" y="2.5" width="6" height="12" rx="3" />
              <path d="M5 10.5a7 7 0 0 0 14 0M12 17.5v4" />
              {muted && <path d="M3 3l18 18" />}
            </>}
          </svg>
        </button>
        {active && (
          <button type="button" className={css.stop} data-avenlo-skydive-stop="" disabled={busy}
            title={t('skydiveStopCurrent')} aria-label={t('skydiveStopCurrent')} onClick={onStop}>
            <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
              <rect x="3" y="3" width="10" height="10" rx="2" fill="currentColor" />
            </svg>
          </button>
        )}
        <button type="button" className={css.exit} data-avenlo-skydive-exit=""
          title={t('skydiveStopAndExit')} aria-label={t('skydiveStopAndExit')} onClick={onExit}>
          <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8"
            strokeLinecap="round" aria-hidden="true"><path d="M3 3l10 10M3 13 13 3" /></svg>
        </button>
      </div>
      {(feedback || caption) && (
        <div className={css.caption} data-error={feedbackKind === 'error' ? '' : undefined}>
          {feedback && <span role={feedbackKind === 'error' ? 'alert' : 'status'}>{feedback}</span>}
          {caption && <span dir="rtl" aria-live="off" data-avenlo-skydive-caption=""><bdi dir="auto">{caption}</bdi></span>}
        </div>
      )}
    </div>,
    document.body,
  )
})
