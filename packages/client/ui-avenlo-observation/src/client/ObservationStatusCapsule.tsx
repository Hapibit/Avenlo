/** On-demand Session header capsule showing active screen view/control grants with one-click revoke. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type * as React from 'react'
import { createPortal } from 'react-dom'
import { isImeComposing, useAnchoredPosition } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import {
  Button,
  IconCloseOutlineRegular,
  StateDot,
  Tag,
  useDismissOnOutsidePointer,
  type StateDotState,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { NS } from './locales.ts'
import type { ObservationSessionActions, ObservationSessionStatus } from './remote.ts'
import css from './ObservationStatusCapsule.module.css'

/** Injected Remote callbacks consumed by {@link ObservationStatusCapsule}. */
export type ObservationStatusCapsuleInjected = Pick<ObservationSessionActions, 'status' | 'watch' | 'revoke'> & {
  /** Optional listener invoked when the Host connection resets so status re-subscribes. */
  readonly subscribeReset?: ((listener: () => void) => () => void) | undefined
}

/** Props supplied to {@link ObservationStatusCapsule} by `conversation.session.header.utilities`. */
export type ObservationStatusCapsuleProps =
  Pick<PropsRuntime<'conversation.session.header.utilities'>, 'sessionId'>
  & PropsLocale<typeof NS>
  & InjectFace<ObservationStatusCapsuleInjected>

function hasActiveObservationState(status: ObservationSessionStatus | null): status is ObservationSessionStatus {
  if (status === null) return false
  return (
    status.observeTargets.length > 0
    || status.controlTargets.length > 0
    || status.liveVisionActive === true
    || status.inFlightControl === true
  )
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError'
}

/**
 * Render the lightweight session observation status capsule in `conversation.session.header.utilities`.
 * Hidden (`null`) whenever the current session holds no active observe/control grant and no live vision or input action.
 * @param props - Session identity, localized copy helper, and injected session observation callbacks.
 * @returns Status capsule button with anchored revocation popover, or `null` when idle.
 */
export function ObservationStatusCapsule(props: ObservationStatusCapsuleProps): React.JSX.Element | null {
  return <SessionObservationStatusCapsule key={props.sessionId} {...props} />
}

function SessionObservationStatusCapsule({
  sessionId,
  t,
  status: readStatus,
  watch,
  revoke,
  subscribeReset,
}: ObservationStatusCapsuleProps): React.JSX.Element | null {
  const [snapshot, setSnapshot] = useState<ObservationSessionStatus | null>(null)
  const [epoch, setEpoch] = useState(0)
  const [open, setOpen] = useState(false)
  const [revoking, setRevoking] = useState(false)
  const [revokeError, setRevokeError] = useState<string | null>(null)
  const wrapperRef = useRef<HTMLDivElement | null>(null)
  const buttonRef = useRef<HTMLButtonElement | null>(null)
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const revokeControllerRef = useRef<AbortController | null>(null)

  const isActive = hasActiveObservationState(snapshot)

  useDismissOnOutsidePointer(wrapperRef, open, setOpen, popoverRef)

  const anchoredStyle = useAnchoredPosition({
    open: open && isActive,
    anchorRef: buttonRef,
    panelRef: popoverRef,
    side: 'bottom',
    align: 'end',
    gap: 6,
    margin: 12,
  })

  useEffect(() => subscribeReset?.(() => {
    setEpoch(prev => prev + 1)
  }), [subscribeReset])

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let sawStreamFrame = false
    let streamHandle: ReturnType<typeof watch> | undefined

    void readStatus(sessionId, signal)
      .then((next) => {
        if (signal.aborted || sawStreamFrame) return
        setSnapshot(next)
      })
      .catch((error: unknown) => {
        if (!signal.aborted && !isAbortError(error)) {
          console.warn('[ui-avenlo-observation] observation status query failed:', error)
        }
      })

    void (async () => {
      try {
        streamHandle = watch(sessionId, signal)
        for await (const frame of streamHandle) {
          if (signal.aborted) return
          sawStreamFrame = true
          setSnapshot(frame)
        }
      } catch (error) {
        if (!signal.aborted && !isAbortError(error)) {
          console.warn('[ui-avenlo-observation] observation status stream failed:', error)
        }
      } finally {
        streamHandle?.dispose()
        streamHandle = undefined
      }
    })()

    return () => {
      controller.abort()
      streamHandle?.dispose()
      streamHandle = undefined
    }
  }, [epoch, readStatus, sessionId, watch])

  useEffect(() => () => {
    revokeControllerRef.current?.abort()
    revokeControllerRef.current = null
  }, [])

  useEffect(() => {
    if (!isActive && open) {
      setOpen(false)
    }
  }, [isActive, open])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.key !== 'Escape' || isImeComposing(event)) return
      if (document.querySelector('dialog[open]') !== null) return
      event.preventDefault()
      event.stopPropagation()
      setOpen(false)
      buttonRef.current?.focus({ preventScroll: true })
    }
    document.addEventListener('keydown', onKeyDown)
    return () => { document.removeEventListener('keydown', onKeyDown) }
  }, [open])

  const handleToggle = useCallback((): void => {
    setRevokeError(null)
    setOpen(prev => !prev)
  }, [])

  const handleClose = useCallback((): void => {
    setOpen(false)
    buttonRef.current?.focus({ preventScroll: true })
  }, [])

  const handleRevoke = useCallback(async (): Promise<void> => {
    if (revokeControllerRef.current !== null) return
    const controller = new AbortController()
    revokeControllerRef.current = controller
    setRevoking(true)
    setRevokeError(null)
    try {
      const updated = await revoke(sessionId, controller.signal)
      if (controller.signal.aborted) return
      setSnapshot(updated)
      if (!hasActiveObservationState(updated)) {
        setOpen(false)
      }
    } catch (error) {
      if (!controller.signal.aborted && !isAbortError(error)) {
        setRevokeError(t('revokeFailed'))
      }
    } finally {
      if (revokeControllerRef.current === controller) {
        revokeControllerRef.current = null
        setRevoking(false)
      }
    }
  }, [revoke, sessionId, t])

  const handleRevokeClick = useCallback((): void => {
    void handleRevoke()
  }, [handleRevoke])

  if (!isActive) return null

  const isControlActive = snapshot.controlTargets.length > 0 || snapshot.inFlightControl === true
  const mode = isControlActive ? 'control' : 'observe'
  const dotState: StateDotState = snapshot.inFlightControl === true
    ? 'ongoing'
    : isControlActive
      ? 'warning'
      : snapshot.liveVisionActive === true
        ? 'ongoing'
        : 'done'
  const label = snapshot.inFlightControl === true
    ? t('capsuleControlInFlight')
    : isControlActive
      ? t('capsuleControlGranted')
      : snapshot.liveVisionActive === true
        ? t('capsuleLiveViewing')
        : t('capsuleObserveGranted')
  const title = t('capsulePopoverTitle')

  const popover = open && typeof document !== 'undefined'
    ? createPortal(
      <div
        ref={popoverRef}
        className={css.popover}
        style={anchoredStyle ?? { visibility: 'hidden', left: 0, top: 0 }}
        role="dialog"
        aria-label={title}
        data-avenlo-observation-popover=""
      >
        <div className={css.headerRow}>
          <h2 className={css.heading}>{title}</h2>
          <Button
            variant="ghost"
            size="sm"
            className={css.closeBtn}
            aria-label={t('capsuleCloseAria')}
            icon={<IconCloseOutlineRegular size={14} />}
            onClick={handleClose}
          />
        </div>

        <dl className={css.details}>
          <div className={css.detailRow}>
            <dt className={css.detailLabel}>{t('capsuleObserveLabel')}</dt>
            <dd className={css.detailValue}>
              {snapshot.liveVisionActive === true && (
                <Tag tone="info">{t('capsuleLiveVisionTag')}</Tag>
              )}
              {snapshot.observeTargets.length > 0
                ? snapshot.observeTargets.map(target => <Tag key={target} tone="outline">{target}</Tag>)
                : snapshot.liveVisionActive !== true && <span className={css.mutedValue}>{t('capsuleNone')}</span>}
            </dd>
          </div>
          <div className={css.detailRow}>
            <dt className={css.detailLabel}>{t('capsuleControlLabel')}</dt>
            <dd className={css.detailValue}>
              {snapshot.inFlightControl === true && (
                <Tag tone="warning">{t('capsuleInFlightTag')}</Tag>
              )}
              {snapshot.controlTargets.length > 0
                ? snapshot.controlTargets.map(target => <Tag key={target} tone="warning">{target}</Tag>)
                : snapshot.inFlightControl !== true && <span className={css.mutedValue}>{t('capsuleNone')}</span>}
            </dd>
          </div>
          {snapshot.lastTarget !== null && snapshot.lastTarget.trim().length > 0 && (
            <div className={css.detailRow}>
              <dt className={css.detailLabel}>{t('capsuleLastTargetLabel')}</dt>
              <dd className={css.detailValue}>{snapshot.lastTarget}</dd>
            </div>
          )}
        </dl>

        {revokeError !== null && (
          <p role="alert" className={css.error}>{revokeError}</p>
        )}

        <div className={css.footerRow}>
          <Button
            variant="outline"
            size="sm"
            className={css.revokeBtn}
            disabled={revoking}
            data-avenlo-observation-revoke=""
            onClick={handleRevokeClick}
          >
            {revoking ? t('capsuleRevokingButton') : t('capsuleRevokeButton')}
          </Button>
        </div>
      </div>,
      document.body,
    )
    : null

  return (
    <div ref={wrapperRef} className={css.wrapper}>
      <button
        ref={buttonRef}
        type="button"
        className={css.capsule}
        data-avenlo-observation-status=""
        data-mode={mode}
        data-live-vision={snapshot.liveVisionActive === true ? 'true' : undefined}
        data-in-flight-control={snapshot.inFlightControl === true ? 'true' : undefined}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={t('capsuleAriaLabel', { state: label })}
        onClick={handleToggle}
      >
        <StateDot state={dotState} size={dotState === 'ongoing' ? 12 : 8} />
        <span className={css.capsuleText}>{label}</span>
      </button>
      {popover}
    </div>
  )
}
