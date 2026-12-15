/** Session-header privacy indicator capsule, live R2 confirmation modal, and one-click revocation. */
import { useEffect, useRef, useState } from 'react'
import type * as React from 'react'
import type { R2ConfirmationPreview } from '@deepseek-ai/dsh-avenlo-observation/types'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { Button, Modal, StateDot, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { NS } from './locales.ts'
import css from './ObservationCapsule.module.css'
import type { ObservationCapsuleInjected, ObservationCapsuleStatus } from './remote.ts'

/** Decision choices emitted by the live session R2 confirmation modal. */
export type ObservationR2Decision = 'allow-once' | 'allow-session' | 'deny'

/** Optional callbacks wiring live session R2 highlighted PNG previews and settlement into {@link ObservationCapsule}. */
export interface ObservationCapsuleR2Callbacks {
  /** Stream live R2 confirmation prompts and highlighted PNG previews for `sessionId`. */
  readonly watchR2Prompt?: (
    sessionId: string,
    signal?: AbortSignal,
  ) => AsyncIterable<R2ConfirmationPreview | null> & { dispose?(): void }
  /** Fetch an active ephemeral R2 confirmation preview by `sessionId` and `token`. */
  readonly getR2Preview?: (
    sessionId: string,
    token: string,
    signal?: AbortSignal,
  ) => Promise<R2ConfirmationPreview | null>
  /** Optional explicit R2 preview token (e.g. parsed from `[r2-preview:<token>]`) for fallback lookup. */
  readonly r2PreviewToken?: string
  /** Subscribe to live active R2 preview token updates for `sessionId`. */
  readonly subscribeR2Token?: (
    sessionId: string,
    listener: (token: string | undefined) => void,
  ) => () => void
  /** Decision handler invoked when the user clicks Allow Once / Allow Session / Deny in the R2 modal. */
  readonly onR2Decision?: (
    decision: ObservationR2Decision,
    preview: R2ConfirmationPreview,
  ) => void | Promise<void>
  /** Optional listener invoked when the Host connection resets so active R2 streams refresh. */
  readonly subscribeReset?: (listener: () => void) => () => void
}

/** Props supplied to {@link ObservationCapsule} by `conversation.session.header.utilities`. */
export type ObservationCapsuleProps =
  Pick<PropsRuntime<'conversation.session.header.utilities'>, 'sessionId'>
  & PropsLocale<typeof NS>
  & InjectFace<ObservationCapsuleInjected>
  & ObservationCapsuleR2Callbacks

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
  watchR2Prompt,
  getR2Preview,
  r2PreviewToken,
  subscribeR2Token,
  onR2Decision,
  subscribeReset,
}: ObservationCapsuleProps): React.JSX.Element | null {
  const [uiState, setUiState] = useState<ObservationCapsuleStatus>(INACTIVE_STATUS)
  const [hasConfirmedState, setHasConfirmedState] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [revokeFailed, setRevokeFailed] = useState(false)
  const [connectionLost, setConnectionLost] = useState(false)
  const [retryNonce, setRetryNonce] = useState(0)
  const [r2Preview, setR2Preview] = useState<R2ConfirmationPreview | null>(null)
  const [subscribedR2Token, setSubscribedR2Token] = useState<string | undefined>(undefined)
  const [r2Busy, setR2Busy] = useState(false)
  const [r2DecisionFailed, setR2DecisionFailed] = useState(false)
  const [r2StreamEpoch, setR2StreamEpoch] = useState(0)
  const lifetime = useRef<AbortController | null>(null)
  const stoppingRef = useRef(false)
  const r2BusyRef = useRef(false)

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

  useEffect(() => subscribeReset?.(() => {
    setR2StreamEpoch(value => value + 1)
  }), [subscribeReset])

  useEffect(() => {
    setSubscribedR2Token(undefined)
    if (subscribeR2Token === undefined) return
    return subscribeR2Token(sessionId, (token) => {
      setSubscribedR2Token(token)
    })
  }, [sessionId, subscribeR2Token])

  useEffect(() => {
    setR2Preview(null)
    setR2Busy(false)
    r2BusyRef.current = false
    setR2DecisionFailed(false)
    if (watchR2Prompt === undefined) return

    const controller = new AbortController()
    let r2Handle: ReturnType<NonNullable<typeof watchR2Prompt>> | undefined
    void (async () => {
      try {
        r2Handle = watchR2Prompt(sessionId, controller.signal)
        for await (const frame of r2Handle) {
          if (controller.signal.aborted) return
          if (frame === null || frame.expiresAt <= Date.now()) {
            setR2Preview(null)
          } else {
            setR2Preview(frame)
            setR2DecisionFailed(false)
          }
        }
      } catch {
        // Optional R2 stream errors degrade cleanly to explicit token lookup via getR2Preview.
      }
    })()

    return () => {
      controller.abort()
      r2Handle?.dispose?.()
    }
  }, [sessionId, watchR2Prompt, r2StreamEpoch])

  const effectiveR2Token = r2PreviewToken?.trim() || subscribedR2Token?.trim() || ''

  useEffect(() => {
    if (getR2Preview === undefined || effectiveR2Token.length === 0) return
    const controller = new AbortController()
    void getR2Preview(sessionId, effectiveR2Token, controller.signal)
      .then((fetched) => {
        if (controller.signal.aborted) return
        if (fetched === null || fetched.expiresAt <= Date.now()) {
          setR2Preview(prev => (prev?.token === effectiveR2Token ? null : prev))
        } else {
          setR2Preview(fetched)
          setR2DecisionFailed(false)
        }
      })
      .catch(() => {
        // Keep current stream state when preview fetch fails or token already purged.
      })
    return () => {
      controller.abort()
    }
  }, [sessionId, effectiveR2Token, getR2Preview, r2StreamEpoch])

  useEffect(() => {
    if (r2Preview === null) return
    const remainingMs = r2Preview.expiresAt - Date.now()
    if (remainingMs <= 0) {
      setR2Preview(null)
      return
    }
    const timer = setTimeout(() => {
      setR2Preview(prev => (prev?.token === r2Preview.token && prev.expiresAt <= Date.now() ? null : prev))
    }, remainingMs)
    return () => {
      clearTimeout(timer)
    }
  }, [r2Preview])

  const handleR2Decision = async (decision: ObservationR2Decision, preview: R2ConfirmationPreview): Promise<void> => {
    if (onR2Decision === undefined || r2BusyRef.current) return
    r2BusyRef.current = true
    setR2Busy(true)
    setR2DecisionFailed(false)
    try {
      await onR2Decision(decision, preview)
      setR2Preview(prev => (prev?.token === preview.token ? null : prev))
    } catch {
      setR2DecisionFailed(true)
    } finally {
      r2BusyRef.current = false
      setR2Busy(false)
    }
  }

  const validR2PngBase64 = r2Preview?.pngBase64 !== undefined
    && r2Preview.pngBase64.length > 0
    && /^[A-Za-z0-9+/=]+$/u.test(r2Preview.pngBase64)
    ? r2Preview.pngBase64
    : undefined

  const r2TechMeta = r2Preview === null
    ? ''
    : [
      r2Preview.windowId !== undefined ? `windowId=${r2Preview.windowId}` : '',
      r2Preview.pid !== undefined ? `pid=${String(r2Preview.pid)}` : '',
      r2Preview.exePath !== undefined ? `exe=${r2Preview.exePath}` : '',
    ].filter(Boolean).join(' · ')

  const r2ModalNode = r2Preview === null
    ? null
    : (
      <Modal
        open
        title={t('r2ConfirmTitle')}
        description={t('r2ConfirmDesc')}
        closeLabel={t('practiceClose')}
        className={css.r2Modal ?? ''}
        onClose={() => {
          if (!r2Busy && onR2Decision !== undefined) {
            void handleR2Decision('deny', r2Preview)
          }
        }}
        footer={onR2Decision === undefined ? undefined : (
          <div className={css.r2FooterActions}>
            <Button
              variant="outline"
              size="sm"
              disabled={r2Busy}
              data-avenlo-r2-deny=""
              onClick={() => { void handleR2Decision('deny', r2Preview) }}
            >
              {t('r2Deny')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={r2Busy}
              data-avenlo-r2-allow-session=""
              onClick={() => { void handleR2Decision('allow-session', r2Preview) }}
            >
              {t('r2AllowSession')}
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={r2Busy}
              data-avenlo-r2-allow-once=""
              onClick={() => { void handleR2Decision('allow-once', r2Preview) }}
            >
              {t('r2AllowOnce')}
            </Button>
          </div>
        )}
      >
        <div className={css.r2Body} data-avenlo-r2-modal="">
          <div className={css.r2TargetRow}>
            <Tag tone="warning">
              <span className={css.r2TargetTag}>
                <StateDot state="warning" />
                <span>{r2Preview.targetLabel}</span>
              </span>
            </Tag>
            {r2Preview.controlName !== undefined && (
              <span className={css.r2ControlName}>{t('r2TargetControl', { name: r2Preview.controlName })}</span>
            )}
          </div>
          <p className={css.r2Summary} data-avenlo-r2-summary="">
            {r2Preview.actionSummary}
          </p>
          {r2Preview.ocrOrUiaSnippet !== undefined && r2Preview.ocrOrUiaSnippet.length > 0 && (
            <p className={css.r2Snippet}>{r2Preview.ocrOrUiaSnippet}</p>
          )}
          {validR2PngBase64 !== undefined && (
            <img
              src={`data:image/png;base64,${validR2PngBase64}`}
              alt={r2Preview.actionSummary}
              data-avenlo-r2-preview-img=""
              className={css.r2PreviewImg}
            />
          )}
          {r2TechMeta.length > 0 && (
            <details className={css.r2Details}>
              <summary>{t('r2DetailsSummary')}</summary>
              <p className={css.r2Identity} data-avenlo-r2-identity="">{r2TechMeta}</p>
            </details>
          )}
          {r2DecisionFailed && (
            <p role="alert" className={css.r2Error}>{t('revokeFailed')}</p>
          )}
        </div>
      </Modal>
    )

  if (!uiState.active) {
    if (!hasConfirmedState && connectionLost) {
      return (
        <>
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
          {r2ModalNode}
        </>
      )
    }
    return r2ModalNode === null ? null : <>{r2ModalNode}</>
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
    <>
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
      {r2ModalNode}
    </>
  )
}
