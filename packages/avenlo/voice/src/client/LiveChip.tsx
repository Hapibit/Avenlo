import type * as React from 'react'
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { isLiveFailureKind } from '../kinds.js'
import { FluidVoiceOrb } from './FluidVoiceOrb.js'
import { localizeConnectionError } from './LiveSettingsConnectionSection.js'
import { isLiveVoiceKey, type LiveVoiceKey } from './locales.js'
import { MicrophoneRecovery } from './MicrophoneRecovery.js'
import { isConversationCallOwner } from './owner.js'
import type { LiveClientSession, LiveClientState } from './session.js'
import css from './LivePanel.module.css'

export type LiveChipSession = Pick<
  LiveClientSession,
  | 'snapshot'
  | 'subscribe'
  | 'refreshStatus'
  | 'retryPlayback'
  | 'toggleMute'
  | 'interrupt'
  | 'start'
  | 'stop'
  | 'retryStop'
  | 'dismissError'
> & Partial<Pick<LiveClientSession, 'callOwner'>>

export interface LiveChipBaseProps extends PropsLocale<'liveVoice'> {
  sessionId: string
  liveOf: (sessionId: string) => LiveChipSession
  subscribeActivity?: (listener: () => void) => () => void
  isSkydiveActive?: () => boolean
}

const noopSubscribe = (): (() => void) => () => {}
const falseSnapshot = (): boolean => false

interface LiveChipDiscreteState {
  readonly phase: LiveClientState['phase']
  readonly muted: boolean
  readonly silent: boolean | undefined
  readonly stage: string | undefined
  readonly replyTextOnly: boolean | undefined
  readonly mediaWarning: string | undefined
  readonly error: string | undefined
  readonly errorKind: LiveClientState['errorKind']
  readonly errorCode: LiveClientState['errorCode']
  readonly errorOwner: LiveClientState['errorOwner']
  readonly microphoneBlocked: boolean | undefined
  readonly provider: LiveClientState['provider']
  readonly status: LiveClientState['status']
}

function selectDiscreteChipState(raw: LiveClientState, prev: LiveChipDiscreteState | null): LiveChipDiscreteState {
  if (
    prev !== null
    && prev.phase === raw.phase
    && prev.muted === raw.muted
    && prev.silent === raw.silent
    && prev.stage === raw.stage
    && prev.replyTextOnly === raw.replyTextOnly
    && prev.mediaWarning === raw.mediaWarning
    && prev.error === raw.error
    && prev.errorKind === raw.errorKind
    && prev.errorCode === raw.errorCode
    && prev.errorOwner === raw.errorOwner
    && prev.microphoneBlocked === raw.microphoneBlocked
    && prev.provider === raw.provider
    && prev.status === raw.status
  ) {
    return prev
  }
  return {
    phase: raw.phase,
    muted: raw.muted,
    silent: raw.silent,
    stage: raw.stage,
    replyTextOnly: raw.replyTextOnly,
    mediaWarning: raw.mediaWarning,
    error: raw.error,
    errorKind: raw.errorKind,
    errorCode: raw.errorCode,
    errorOwner: raw.errorOwner,
    microphoneBlocked: raw.microphoneBlocked,
    provider: raw.provider,
    status: raw.status,
  }
}

/**
 * Renders call actions and status for the Session owning the Composer.
 * @param props - Owning Session, its voice provider, and localized labels.
 * @returns The Composer's inline voice controls.
 */
export function LiveChip({
  sessionId,
  liveOf,
  subscribeActivity,
  isSkydiveActive,
  t,
}: LiveChipBaseProps): React.JSX.Element {
  const live = liveOf(sessionId)
  const discreteSnapshotRef = useRef<LiveChipDiscreteState | null>(null)
  const subscribe = useCallback((listener: () => void) => live.subscribe(listener), [live])
  const getSnapshot = useCallback((): LiveChipDiscreteState => {
    const next = selectDiscreteChipState(live.snapshot, discreteSnapshotRef.current)
    discreteSnapshotRef.current = next
    return next
  }, [live])
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const globalSkydiveActive = useSyncExternalStore(
    subscribeActivity ?? noopSubscribe,
    isSkydiveActive ?? falseSnapshot,
    isSkydiveActive ?? falseSnapshot,
  )
  useEffect(() => { void live.refreshStatus() }, [live])

  const [retryingStop, setRetryingStop] = useState(false)
  const [retryStopError, setRetryStopError] = useState<string | undefined>()
  const activeLiveRef = useRef(live)
  activeLiveRef.current = live
  const retryingSessionRef = useRef<LiveChipSession | null>(null)
  const startingSessionRef = useRef<LiveChipSession | null>(null)

  const rootRef = useRef<HTMLDivElement>(null)
  const [hostHandlesHangUp, setHostHandlesHangUp] = useState(false)
  const active = state.phase !== 'idle'
  const isSkydiveSessionCall = active && !isConversationCallOwner(live.callOwner)
  const skydiveLocked = isSkydiveSessionCall || (!active && globalSkydiveActive)
  useLayoutEffect(() => {
    const seat = rootRef.current?.closest('[data-voice-seat]')
    if (seat == null) {
      setHostHandlesHangUp(false)
      return
    }
    const sync = (): void => { setHostHandlesHangUp(seat.hasAttribute('data-primary-hangs-up')) }
    sync()
    if (typeof MutationObserver === 'undefined') return
    const observer = new MutationObserver(sync)
    observer.observe(seat, { attributes: true, attributeFilter: ['data-primary-hangs-up'] })
    return () => { observer.disconnect() }
  }, [skydiveLocked])
  const errorVisible = state.errorOwner === undefined || isConversationCallOwner(state.errorOwner)
  const label = t(active ? 'chip.ariaActive' : 'chip.aria')
  const baseError = !isSkydiveSessionCall && errorVisible && (state.error || state.phase === 'error') ? errorLine(state, t) : undefined
  const error = retryStopError ?? baseError

  useEffect(() => {
    setRetryStopError(undefined)
    setRetryingStop(false)
    retryingSessionRef.current = null
    startingSessionRef.current = null
  }, [sessionId])

  useEffect(() => {
    if (active && retryStopError !== undefined) setRetryStopError(undefined)
  }, [active, retryStopError])

  const startCall = async (targetLive: LiveChipSession): Promise<void> => {
    if (startingSessionRef.current === targetLive) return
    startingSessionRef.current = targetLive
    try {
      await targetLive.start()
    } finally {
      if (startingSessionRef.current === targetLive) {
        startingSessionRef.current = null
      }
    }
  }

  const onRetry = async (): Promise<void> => {
    const targetLive = live
    if (retryingSessionRef.current === targetLive || startingSessionRef.current === targetLive) return
    setRetryStopError(undefined)
    if (state.errorCode === 'CALL_STOP_UNCONFIRMED') {
      retryingSessionRef.current = targetLive
      setRetryingStop(true)
      try {
        await targetLive.retryStop()
      } catch (err) {
        if (activeLiveRef.current !== targetLive) return
        const message = err instanceof Error ? err.message : String(err)
        const rawKind = typeof err === 'object' && err !== null && 'kind' in err ? err.kind : undefined
        const nextKind = typeof rawKind === 'string' && isLiveFailureKind(rawKind) ? rawKind : state.errorKind
        setRetryStopError(errorLine({
          ...state,
          error: message,
          errorKind: nextKind,
          errorCode: 'CALL_STOP_UNCONFIRMED',
        }, t))
        return
      } finally {
        if (retryingSessionRef.current === targetLive) {
          retryingSessionRef.current = null
        }
        if (activeLiveRef.current === targetLive) {
          setRetryingStop(false)
        }
      }
      if (activeLiveRef.current !== targetLive) return
    }
    await startCall(targetLive)
  }
  const phase = t(`phase.${state.phase}`)
  const mediaWarning = state.mediaWarning ?? ''
  const warning = isLiveVoiceKey(mediaWarning) ? t(mediaWarning) : mediaWarning
  const textOnlyNotice = active && state.replyTextOnly === true ? t('status.replyTextOnly') : undefined
  const status = [phase, state.silent ? t('status.silent') : undefined, warning, textOnlyNotice].filter(Boolean).join(' · ')
  const stage = state.stage ?? ''
  const dialDetail = state.phase === 'connecting' && isLiveVoiceKey(stage) ? t(stage) : undefined
  const tooltip = active ? [label, status, dialDetail, t('hint')].filter(Boolean).join('\n') : label
  const muteLabel = t(state.muted ? 'action.unmute' : 'action.mute')
  const playbackBlocked = active && state.mediaWarning === 'media.playbackBlocked'

  if (skydiveLocked) {
    const skydiveLabel = t('chip.skydiveActive')
    return (
      <div className={css.root} data-live-voice-chip="">
        <Tooltip label={skydiveLabel} side="top" portal>
          <button
            type="button"
            className={css.trigger}
            disabled
            data-live-skydive=""
            aria-label={skydiveLabel}
            title={skydiveLabel}
          >
            <IdleGlyph />
          </button>
        </Tooltip>
        <span className={css.announcedStatus} role="status">{skydiveLabel}</span>
      </div>
    )
  }
  return (
    <div ref={rootRef} className={css.root} data-live-voice-chip="">
      <Tooltip label={tooltip} side="top" portal>
        {active && hostHandlesHangUp ? (
          <span
            className={`${css.trigger} ${css.orbIndicator}`}
            data-live=""
            data-error={error === undefined ? undefined : ''}
            role="img"
            aria-label={status || label}
            title={tooltip}
          >
            <LiveChipOrb live={live} phase={state.phase} />
          </span>
        ) : (
          <button
            type="button"
            className={css.trigger}
            data-live={active ? '' : undefined}
            data-live-voice-trigger={active ? sessionId : undefined}
            data-error={error === undefined ? undefined : ''}
            aria-pressed={active}
            aria-label={label}
            title={label}
            aria-keyshortcuts={active ? 'Escape' : undefined}
            onClick={() => { void (active ? live.stop() : startCall(live)) }}
          >
            {active ? <LiveChipOrb live={live} phase={state.phase} /> : <IdleGlyph />}
          </button>
        )}
      </Tooltip>

      <span className={css.announcedStatus} role="status">{active && error === undefined ? status : ''}</span>
      {textOnlyNotice !== undefined && error === undefined && (
        <span className={css.replyNoticeMessage} aria-hidden="true">{textOnlyNotice}</span>
      )}
      {active && (
        <Tooltip label={muteLabel} side="top" portal>
          <button
            type="button"
            className={css.callAction}
            data-live-voice-mute={sessionId}
            aria-label={muteLabel}
            title={muteLabel}
            aria-pressed={state.muted}
            onClick={() => { live.toggleMute() }}
          >
            <MicrophoneGlyph muted={state.muted} />
          </button>
        </Tooltip>
      )}
      {state.phase === 'speaking' && (
        <Tooltip label={t('action.interrupt')} side="top" portal>
          <button
            type="button"
            className={css.callAction}
            aria-label={t('action.interrupt')}
            title={t('action.interrupt')}
            onClick={() => { live.interrupt() }}
          >
            <svg viewBox="0 0 20 20" width="16" height="16" fill="currentColor" aria-hidden="true">
              <rect x="5.5" y="5.5" width="9" height="9" rx="2.2" />
            </svg>
          </button>
        </Tooltip>
      )}
      {playbackBlocked && (
        <button type="button" className={css.callAction} onClick={() => { live.retryPlayback() }}>
          {t('action.resumeAudio')}
        </button>
      )}
      {error !== undefined && (
        <div className={css.errorPopover} data-live-voice-error-popover="">
          <span className={css.errorNoticeMessage} role="alert">{error}</span>
          {(!active || state.microphoneBlocked) && (
            <div className={css.errorPopoverActions}>
              {!active && (
                <>
                  <button type="button" className={css.callAction} disabled={retryingStop} onClick={() => { void onRetry() }}>
                    {t('action.retry')}
                  </button>
                  <button
                    type="button"
                    className={css.callAction}
                    onClick={() => { setRetryStopError(undefined); live.dismissError() }}
                  >
                    {t('action.dismiss')}
                  </button>
                </>
              )}
              {state.microphoneBlocked && (
                <details className={css.microphoneDetails}>
                  <summary className={css.callAction} tabIndex={0}>{t('recovery.help')}</summary>
                  <MicrophoneRecovery hostIssue={state.status?.microphone} t={t} />
                </details>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

const LiveChipOrb = memo(function LiveChipOrb({
  live,
  phase,
}: {
  readonly live: LiveChipSession
  readonly phase: LiveClientState['phase']
}): React.JSX.Element {
  const subscribe = useCallback((listener: () => void) => live.subscribe(listener), [live])
  const getEnergy = useCallback((): number => {
    const snap = live.snapshot
    const raw = snap.phase === 'speaking' ? snap.outputLevel : snap.inputLevel
    return Math.min(1, Math.max(0, Number.isFinite(raw) ? raw : 0))
  }, [live])
  const energy = useSyncExternalStore(subscribe, getEnergy, getEnergy)
  const style: React.CSSProperties & { '--orb-energy': string } = { '--orb-energy': energy.toFixed(3) }
  return (
    <span className={css.inlineOrb} data-live-voice-orb="" data-phase={phase} aria-hidden="true" style={style}>
      <FluidVoiceOrb phase={phase} energy={energy} size={20} />
    </span>
  )
})

function IdleGlyph(): React.JSX.Element {
  return (
    <svg className={css.icon} viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="12" fill="currentColor" />
      <path
        d="M6.9 10.5v3M10.3 7.5v9M13.7 9v6M17.1 11v2"
        fill="none"
        stroke="var(--live-idle-glyph-stroke, var(--dsw-alias-label-on-color))"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  )
}

function MicrophoneGlyph({ muted }: { muted: boolean }): React.JSX.Element {
  return muted ? (
    <svg viewBox="0 0 20 20" width="16" height="16" fill="none" aria-hidden="true">
      <path d="M10 3.2a2.4 2.4 0 0 0-2.4 2.4v3.6a2.4 2.4 0 0 0 4.1 1.7M5.6 9.5a4.4 4.4 0 0 0 7.25 3.35M10 14.2v2.6M7.5 16.8h5M3.5 3.5l13 13" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  ) : (
    <svg viewBox="0 0 20 20" width="16" height="16" fill="none" aria-hidden="true">
      <rect x="7.6" y="3.2" width="4.8" height="8.2" rx="2.4" stroke="currentColor" strokeWidth="1.6" />
      <path d="M5.4 9.4a4.6 4.6 0 0 0 9.2 0M10 14v2.8M7.5 16.8h5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  )
}

const ERROR_MESSAGE_PATTERNS: readonly (readonly [RegExp, LiveVoiceKey])[] = [
  [/api key|credential|auth|workspace/i, 'error.friendly.auth'],
  [/network|fetch|econn|timeout|disconnect|socket/i, 'error.friendly.network'],
  [/microphone|audio|media/i, 'error.friendly.media'],
]

function errorLine(
  state: Pick<LiveClientState, 'error' | 'errorKind' | 'errorCode' | 'provider' | 'status'>,
  t: LiveChipBaseProps['t'],
): string {
  const message = state.error ?? ''
  const provider = state.provider ?? state.status?.provider?.kind
  if (state.errorCode !== undefined) {
    const codeMessage = localizeConnectionError(t, state.errorCode, provider)
    if (codeMessage !== undefined) return codeMessage
  }
  if (provider === 'openai-compatible' && state.errorKind === 'quota') {
    return t('settings.openai.errorQuota')
  }
  if (state.errorKind !== undefined) {
    const key = `error.friendly.${state.errorKind}`
    if (isLiveVoiceKey(key)) return t(key)
  }
  if (/quota|limit/i.test(message)) {
    return t(provider === 'openai-compatible' ? 'settings.openai.errorQuota' : 'error.friendly.quota')
  }
  for (const [pattern, key] of ERROR_MESSAGE_PATTERNS) {
    if (pattern.test(message)) return t(key)
  }
  return t('error.friendly.unknown')
}
