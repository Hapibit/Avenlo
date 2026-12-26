/** Session-scoped live R2 confirmation modal host mounted in the conversation header utilities slot. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type * as React from 'react'
import type { R2ConfirmationPreview } from '@deepseek-ai/dsh-avenlo-observation/types'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import { Button, Modal, StateDot, Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { NS } from './locales.ts'
import css from './ObservationCapsule.module.css'
import type { ObservationCapsuleInjected } from './remote.ts'

/** Decision choices emitted by the live session R2 confirmation modal. */
export type ObservationR2Decision = 'allow-once' | 'allow-session' | 'deny'

export type SkydiveApproval = { readonly sessionId: SessionId; readonly token: string }

/** Only the actual control question owns this modal. An unsolicited preview cannot open it. */
export function SkydiveApprovalHost(props: Omit<ObservationCapsuleProps, 'sessionId'> & InjectFace<{
  hooks: { skydiveApproval: HostObservable<SkydiveApproval | undefined> }
}>) {
  const pending = props.useSkydiveApproval(value => value)
  return pending ? <ObservationCapsule {...props} key={pending.token} sessionId={pending.sessionId} r2PreviewToken={pending.token} /> : null
}

function logOptionalR2Error(signal: AbortSignal, scope: string, error: unknown): void {
  if (signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) return
  console.debug(`[ui-avenlo-observation] ${scope}:`, error)
}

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

/**
 * Host the session-scoped live R2 high-risk action confirmation modal without rendering any
 * status pill into the conversation header utility bar.
 * @param props - Session identity, localized dictionary, and injected `avenloObservation` R2 callbacks.
 * @returns High-risk R2 confirmation modal portal when an active prompt exists, otherwise `null`.
 */
export function ObservationCapsule({
  sessionId,
  t,
  watchR2Prompt,
  getR2Preview,
  r2PreviewToken,
  subscribeR2Token,
  onR2Decision,
  subscribeReset,
}: ObservationCapsuleProps): React.JSX.Element | null {
  const [r2Preview, setR2Preview] = useState<R2ConfirmationPreview | null>(null)
  const [subscribedR2Token, setSubscribedR2Token] = useState<string | undefined>(undefined)
  const [r2Busy, setR2Busy] = useState(false)
  const [r2DecisionFailed, setR2DecisionFailed] = useState(false)
  const [r2StreamEpoch, setR2StreamEpoch] = useState(0)
  const r2BusyRef = useRef(false)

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
          if (frame === null || frame.expiresAt <= Date.now() || frame.sessionId !== sessionId
            || (r2PreviewToken && frame.token !== r2PreviewToken)) {
            setR2Preview(null)
          } else {
            setR2Preview(frame)
            setR2DecisionFailed(false)
          }
        }
      } catch (error) {
        logOptionalR2Error(controller.signal, 'optional R2 stream degraded to token lookup', error)
      }
    })()

    return () => {
      controller.abort()
      r2Handle?.dispose?.()
    }
  }, [sessionId, watchR2Prompt, r2StreamEpoch, r2PreviewToken])

  const effectiveR2Token = r2PreviewToken?.trim() || subscribedR2Token?.trim() || ''

  useEffect(() => {
    if (getR2Preview === undefined || effectiveR2Token.length === 0) return
    const controller = new AbortController()
    void getR2Preview(sessionId, effectiveR2Token, controller.signal)
      .then((fetched) => {
        if (controller.signal.aborted) return
        if (fetched === null || fetched.expiresAt <= Date.now() || fetched.sessionId !== sessionId || fetched.token !== effectiveR2Token) {
          setR2Preview(prev => (prev?.token === effectiveR2Token ? null : prev))
        } else {
          setR2Preview(fetched)
          setR2DecisionFailed(false)
        }
      })
      .catch((error: unknown) => {
        logOptionalR2Error(controller.signal, 'R2 preview fetch unavailable', error)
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

  const handleR2Decision = useCallback(async (decision: ObservationR2Decision, preview: R2ConfirmationPreview): Promise<void> => {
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
  }, [onR2Decision])

  const handleCloseR2Modal = useCallback(() => {
    if (!r2Busy && onR2Decision !== undefined && r2Preview !== null) {
      void handleR2Decision('deny', r2Preview)
    }
  }, [handleR2Decision, onR2Decision, r2Busy, r2Preview])

  const handleDenyR2 = useCallback(() => {
    if (r2Preview !== null) void handleR2Decision('deny', r2Preview)
  }, [handleR2Decision, r2Preview])

  const handleAllowSessionR2 = useCallback(() => {
    if (r2Preview !== null) void handleR2Decision('allow-session', r2Preview)
  }, [handleR2Decision, r2Preview])

  const handleAllowOnceR2 = useCallback(() => {
    if (r2Preview !== null) void handleR2Decision('allow-once', r2Preview)
  }, [handleR2Decision, r2Preview])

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
        closeLabel={t('modalClose')}
        className={css.r2Modal ?? ''}
        onClose={handleCloseR2Modal}
        footer={onR2Decision === undefined ? undefined : (
          <div className={css.r2FooterActions}>
            <Button
              variant="outline"
              size="sm"
              disabled={r2Busy}
              data-avenlo-r2-deny=""
              onClick={handleDenyR2}
            >
              {t('r2Deny')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={r2Busy}
              data-avenlo-r2-allow-session=""
              onClick={handleAllowSessionR2}
            >
              {t('r2AllowSession')}
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={r2Busy}
              data-avenlo-r2-allow-once=""
              onClick={handleAllowOnceR2}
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

  return r2ModalNode === null ? null : <>{r2ModalNode}</>
}
