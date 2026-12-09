/** Session-header privacy indicator capsule and one-click revocation button for active observation/control grants. */
import { useEffect, useRef, useState } from 'react'
import type * as React from 'react'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { NS } from './locales.ts'
import css from './ObservationCapsule.module.css'
import type { ObservationCapsuleInjected, ObservationCapsuleStatus } from './remote.ts'

/** Props supplied to {@link ObservationCapsule} by `conversation.session.header.utilities`. */
export type ObservationCapsuleProps =
  Pick<PropsRuntime<'conversation.session.header.utilities'>, 'sessionId'>
  & PropsLocale<typeof NS>
  & InjectFace<ObservationCapsuleInjected>

const INACTIVE_STATUS: ObservationCapsuleStatus = {
  active: false,
  observeTargets: [],
  controlTargets: [],
  lastTarget: null,
  updatedAt: null,
}
const RETRY_DELAYS = [250, 1000, 4000, 15_000] as const

/**
 * Render a privacy indicator capsule with a one-click Stop button only when the Session holds
 * active Tier-1 `observe` or Tier-2 `control` grants.
 * @param props - Session identity, localized dictionary, and injected `avenloObservation` Remote actions.
 * @returns Privacy capsule element when active, or `null` when observation/control grants are inactive.
 */
export function ObservationCapsule({
  sessionId,
  t,
  status,
  watch,
  revoke,
}: ObservationCapsuleProps): React.JSX.Element | null {
  const [uiState, setUiState] = useState<ObservationCapsuleStatus>(INACTIVE_STATUS)
  const [hasConfirmedState, setHasConfirmedState] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [revokeFailed, setRevokeFailed] = useState(false)
  const [connectionLost, setConnectionLost] = useState(false)
  const [retryNonce, setRetryNonce] = useState(0)
  const lifetime = useRef<AbortController | null>(null)
  const stoppingRef = useRef(false)

  useEffect(() => {
    setUiState(INACTIVE_STATUS)
    setHasConfirmedState(false)
    setStopping(false)
    stoppingRef.current = false
    setRevokeFailed(false)
    setConnectionLost(false)
    const controller = new AbortController()
    lifetime.current = controller
    const stopped = () => controller.signal.aborted
    let sawFrame = false
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    let stream: ReturnType<typeof watch> | undefined
    let observing = false

    void status(sessionId, controller.signal)
      .then((initial) => {
        if (!stopped() && !sawFrame) {
          setUiState(initial)
          setHasConfirmedState(true)
          setConnectionLost(false)
        }
      })
      .catch(() => {
        if (!stopped() && !sawFrame) setConnectionLost(true)
      })

    const observe = async (attempt: number): Promise<void> => {
      if (stopped() || observing) return
      observing = true
      const startedAt = performance.now()
      try {
        stream = watch(sessionId, controller.signal)
        for await (const frame of stream) {
          if (stopped()) return
          sawFrame = true
          setUiState(frame)
          setHasConfirmedState(true)
          setConnectionLost(false)
          if (!frame.active) setRevokeFailed(false)
        }
      } catch {
        if (!stopped()) setConnectionLost(true)
      } finally {
        observing = false
        stream?.dispose()
        stream = undefined
      }
      if (stopped()) return
      setConnectionLost(true)
      const next = performance.now() - startedAt >= 15_000 ? 0 : attempt
      const delay = RETRY_DELAYS[Math.min(next, RETRY_DELAYS.length - 1)]
      if (delay !== undefined) {
        clearTimeout(retryTimer)
        retryTimer = setTimeout(() => {
          retryTimer = undefined
          void observe(next + 1)
        }, delay)
      }
    }

    const handleOnline = (): void => {
      if (stopped() || retryTimer === undefined) return
      clearTimeout(retryTimer)
      retryTimer = undefined
      void observe(0)
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('online', handleOnline)
    }
    void observe(0)

    return () => {
      controller.abort()
      lifetime.current = null
      stoppingRef.current = false
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', handleOnline)
      }
      clearTimeout(retryTimer)
      retryTimer = undefined
      stream?.dispose()
      stream = undefined
    }
  }, [retryNonce, sessionId, status, watch])

  if (!uiState.active) {
    if (!hasConfirmedState && connectionLost) {
      return (
        <div
          className={`${css.capsule} ${css.unavailableTier}`}
          role="alert"
          aria-label={t('capsuleAriaLabel')}
          data-avenlo-observation-capsule="unavailable"
        >
          <span className={css.pulseDot} aria-hidden="true" />
          <span className={css.statusText} title={t('statusUnavailable')}>{t('statusUnavailable')}</span>
          <button
            type="button"
            className={css.stopBtn}
            title={t('settingsRetryButton')}
            aria-label={t('settingsRetryButton')}
            onClick={() => { setRetryNonce(current => current + 1) }}
          >
            {t('settingsRetryButton')}
          </button>
        </div>
      )
    }
    return null
  }

  const handleStop = async (): Promise<void> => {
    const controller = lifetime.current
    if (stoppingRef.current || stopping || controller === null || controller.signal.aborted) return
    stoppingRef.current = true
    setStopping(true)
    setRevokeFailed(false)
    try {
      const next = await revoke(sessionId, controller.signal)
      if (lifetime.current === controller) {
        setUiState(next)
        setHasConfirmedState(true)
      }
    } catch {
      if (lifetime.current === controller) setRevokeFailed(true)
    } finally {
      if (lifetime.current === controller) {
        stoppingRef.current = false
        setStopping(false)
      }
    }
  }

  const hasControl = uiState.controlTargets.length > 0
  const targets = hasControl ? uiState.controlTargets : uiState.observeTargets
  const lastTarget = uiState.lastTarget
  const target = targets.includes('screen:all')
    ? 'screen:all'
    : lastTarget !== null && targets.includes(lastTarget)
      ? lastTarget
      : targets[0] ?? lastTarget ?? 'screen'
  const displayNumber = /^screen:([1-9][0-9]*)$/u.exec(target)?.[1]
  const displayTarget = target === 'screen'
    ? t('screenTarget')
    : target === 'screen:all'
      ? t('allScreensTarget')
      : displayNumber === undefined ? target : t('numberedScreenTarget', { number: displayNumber })
  const tierLabel = hasControl
    ? t('controlStatus', { target: displayTarget })
    : t('observingStatus', { target: displayTarget })

  return (
    <div className={css.wrapper}>
      <div
        className={`${css.capsule} ${hasControl ? css.controlTier : css.observeTier}`}
        role="status"
        aria-label={t('capsuleAriaLabel')}
        data-avenlo-observation-capsule={hasControl ? 'control' : 'observe'}
        data-ambient-state={uiState.ambientEnabled ? (uiState.ambientPaused ? 'paused' : 'active') : 'off'}
      >
        <span className={css.pulseDot} aria-hidden="true" />
        <span className={css.statusText} title={tierLabel}>{tierLabel}</span>
        <button
          type="button"
          className={css.stopBtn}
          title={t('stopTitle')}
          disabled={stopping}
          onClick={() => { void handleStop() }}
        >
          {stopping ? t('stoppingButton') : t('stopButton')}
        </button>
      </div>
      {(revokeFailed || connectionLost) && (
        <div className={css.alertBubble} data-avenlo-observation-alert="">
          {revokeFailed && <span role="alert" className={css.alertText}>{t('revokeFailed')}</span>}
          {connectionLost && <span role="status" className={css.noticeText}>{t('statusUnavailable')}</span>}
        </div>
      )}
    </div>
  )
}
