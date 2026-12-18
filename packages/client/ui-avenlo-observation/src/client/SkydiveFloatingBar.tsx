/** Voice controls only. Captions are read-only and never become task input. */
import { useRef, useState } from 'react'
import type * as React from 'react'
import { createPortal } from 'react-dom'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { NS } from './locales.ts'
import type { DesktopState } from './skydive-desktop.ts'
import { VoiceCloud } from './SkydiveCloudGlyph.tsx'
import css from './SkydiveFloatingBar.module.css'

export type { SkydiveVoicePhase } from './skydive-desktop.ts'

export interface SkydiveFloatingBarProps extends PropsLocale<typeof NS> {
  readonly enabled: boolean
  readonly state: DesktopState
  readonly onMicrophone: () => void
  readonly onStop: () => void
  readonly onExit: () => void
}

/** Keep the call, mute and task states independent when rendering the web fallback. */
export function SkydiveFloatingBar({
  enabled, state, onMicrophone, onStop, onExit, t,
}: SkydiveFloatingBarProps): React.JSX.Element | null {
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const origin = useRef<{ x: number; y: number; pointerId: number } | null>(null)
  if (!enabled || typeof document === 'undefined') return null

  const { voicePhase, running, controlling, questionPending, voiceLevel, feedback, feedbackKind, busy } = state
  const muted = voicePhase === 'muted'
  const offline = voicePhase === 'idle' || voicePhase === 'error'
  const active = running || controlling || questionPending || voicePhase === 'working'
  const micLabel = t(offline ? 'skydiveRetryCall' : muted ? 'skydiveUnmute' : 'skydiveMute')
  const status = offline ? t('skydiveReconnect') : muted ? t('skydiveMuted')
    : questionPending ? t('skydiveReview') : controlling ? t('skydiveOperating')
      : active ? t('skydiveVoiceWorking') : voicePhase === 'speaking' ? t('skydiveSpeaking')
        : voicePhase === 'connecting' ? t('skydiveConnecting') : t('skydiveStatusVoiceActive')
  const phase = t('skydiveCallStatus', { phase: status })
  const caption = !busy && !questionPending && !offline && !muted && feedbackKind !== 'error' ? state.caption : undefined
  const level = voicePhase === 'listening' || voicePhase === 'speaking' ? voiceLevel : 0
  const style = { '--dx': `${offset.x}px`, '--dy': `${offset.y}px`, '--level': level } as React.CSSProperties

  const startDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || (event.target instanceof Element && event.target.closest('button'))) return
    const rect = event.currentTarget.getBoundingClientRect()
    origin.current = { x: event.clientX - rect.left - rect.width / 2, y: event.clientY - rect.top, pointerId: event.pointerId }
    event.currentTarget.setPointerCapture(event.pointerId)
  }
  const drag = (event: React.PointerEvent<HTMLDivElement>) => {
    const from = origin.current
    if (!from || from.pointerId !== event.pointerId) return
    const limit = Math.max(0, (window.innerWidth - event.currentTarget.offsetWidth) / 2 - 10)
    setOffset({
      x: Math.round(Math.max(-limit, Math.min(limit, event.clientX - from.x - window.innerWidth / 2))),
      y: Math.round(Math.max(0, Math.min(window.innerHeight - 116, event.clientY - from.y - 8))),
    })
  }
  const resetDrag = () => { origin.current = null }

  return createPortal(
    <div className={css.pill} style={style} role="region" aria-label={t('skydiveBarAria')}
      data-avenlo-skydive-bar="" data-voice-phase={voicePhase}
      onPointerDown={startDrag} onPointerMove={drag} onPointerUp={resetDrag}
      onPointerCancel={resetDrag} onLostPointerCapture={resetDrag}
      onDoubleClick={(event) => {
        if (!(event.target instanceof Element && event.target.closest('button'))) setOffset({ x: 0, y: 0 })
      }}>
      <span className={css.cloud} aria-hidden="true" title={t('skydiveMoveBar')}>
        <VoiceCloud phase={voicePhase} level={level} />
      </span>
      <div className={css.controls}>
        <span className={css.phase} role="status" title={phase}>{phase}</span>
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
}
