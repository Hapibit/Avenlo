/**
 * Companion teaching-style synchronization hook for `ExplainWidgetCard`.
 * Manages async initial fetch, focus restoration across disabled transitions, cross-card sync events, and replay offers.
 * @module @deepseek-ai/dsh-client-ui-avenlo-explain/client/useExplainTeachingStyle
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type * as React from 'react'
import { useAbortableResource } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  EXPLAIN_TEACHING_STYLE_CHANGED_EVENT,
  extractTeachingStyleFromEventDetail,
  isExplainTeachingStyle,
  type ExplainTeachingStyle,
  type ExplainTranslate,
} from './explain-card-runtime.ts'
import type { ExplainTeachingStyleSwitcherProps } from './ExplainCardHeader.tsx'

/** Shared active card identity ref used by async hooks to guard against stale unmounted/rekeyed completions. */
export interface ActiveExplainCardRefValue {
  mounted: boolean
  sessionId: SessionId
  callId: string
}

/** Input parameters for {@link useExplainTeachingStyle}. */
export interface UseExplainTeachingStyleParams {
  readonly sessionId: SessionId
  readonly callId: string
  readonly t: ExplainTranslate
  readonly activeCardRef: React.MutableRefObject<ActiveExplainCardRefValue>
  readonly getTeachingStyle?: ((signal?: AbortSignal) => Promise<ExplainTeachingStyle | undefined>) | undefined
  readonly setTeachingStyle?: ((style: ExplainTeachingStyle) => Promise<void> | void) | undefined
}

/** State and handlers returned by {@link useExplainTeachingStyle}. */
export interface ExplainTeachingStyleHandle {
  readonly teachingStyle: ExplainTeachingStyle
  readonly teachingStyleBusy: boolean
  readonly teachingStyleError: string | null
  readonly styleReplayOffer: ExplainTeachingStyle | null
  readonly teachingStyleProps: ExplainTeachingStyleSwitcherProps
  readonly clearStyleReplayOffer: () => void
  readonly dismissStyleReplay: () => void
  readonly dismissTeachingStyleError: () => void
  readonly resetForCardChange: () => void
  readonly resetForWidgetReset: () => void
}

/**
 * Manage companion teaching style state, cross-card event broadcast sync, focus preservation, and replay banner state.
 * @param params - Session/card identity, locale helper, and optional host teaching-style IPC hooks.
 * @returns Normalized switcher props, transient banner/error states, and reset actions.
 */
export function useExplainTeachingStyle(params: UseExplainTeachingStyleParams): ExplainTeachingStyleHandle {
  const { sessionId, callId, t, activeCardRef, getTeachingStyle, setTeachingStyle } = params
  const [teachingStyle, setTeachingStyleState] = useState<ExplainTeachingStyle>('balanced')
  const [teachingStyleBusy, setTeachingStyleBusy] = useState(false)
  const [teachingStyleError, setTeachingStyleError] = useState<string | null>(null)
  const [styleReplayOffer, setStyleReplayOffer] = useState<ExplainTeachingStyle | null>(null)

  const pendingFocusRef = useRef<{ readonly group: HTMLElement; readonly style: ExplainTeachingStyle } | null>(null)
  const requestSeqRef = useRef(0)
  const styleSelectionSeqRef = useRef(0)
  const prevSessionIdRef = useRef(sessionId)
  if (prevSessionIdRef.current !== sessionId) {
    prevSessionIdRef.current = sessionId
    styleSelectionSeqRef.current = 0
  }
  const lockRef = useRef(false)
  const getTeachingStyleRef = useRef(getTeachingStyle)
  getTeachingStyleRef.current = getTeachingStyle
  const hasGetTeachingStyle = getTeachingStyle !== undefined

  useEffect(() => {
    if (teachingStyleBusy) return
    const pending = pendingFocusRef.current
    if (pending === null) return
    pendingFocusRef.current = null
    if (!pending.group.isConnected) return
    const targetButton = pending.group.querySelector<HTMLButtonElement>(
      `button[role="radio"][data-avenlo-explain-style="${pending.style}"]`,
    )
    targetButton?.focus()
  }, [teachingStyleBusy])

  useAbortableResource<ExplainTeachingStyle | undefined>(
    (signal) => {
      const fetchTeachingStyle = getTeachingStyleRef.current
      return fetchTeachingStyle === undefined ? Promise.resolve(undefined) : fetchTeachingStyle(signal)
    },
    [hasGetTeachingStyle, sessionId],
    {
      enabled: hasGetTeachingStyle,
      onSuccess: (next) => {
        if (
          activeCardRef.current.mounted
          && styleSelectionSeqRef.current === 0
          && !lockRef.current
          && isExplainTeachingStyle(next)
        ) {
          setTeachingStyleState(next)
        }
      },
      onError: (error) => {
        console.debug('[ui-avenlo-explain] companion teaching style probe failed:', error)
      },
    },
  )

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onStyleChanged = (event: Event): void => {
      const next = extractTeachingStyleFromEventDetail((event as CustomEvent<unknown>).detail)
      if (next !== undefined) {
        styleSelectionSeqRef.current += 1
        setTeachingStyleState(next)
      }
    }
    window.addEventListener(EXPLAIN_TEACHING_STYLE_CHANGED_EVENT, onStyleChanged)
    return () => {
      window.removeEventListener(EXPLAIN_TEACHING_STYLE_CHANGED_EVENT, onStyleChanged)
    }
  }, [])

  const handleSelectTeachingStyle = useCallback((nextStyle: ExplainTeachingStyle): void => {
    if (setTeachingStyle === undefined || teachingStyleBusy || lockRef.current || nextStyle === teachingStyle) return
    lockRef.current = true
    const startSessionId = sessionId
    const startCallId = callId
    const guardCard = (): boolean => (
      activeCardRef.current.mounted
      && activeCardRef.current.sessionId === startSessionId
      && activeCardRef.current.callId === startCallId
    )
    const requestSeq = requestSeqRef.current + 1
    requestSeqRef.current = requestSeq
    styleSelectionSeqRef.current += 1
    setTeachingStyleBusy(true)
    setTeachingStyleError(null)
    void (async () => {
      try {
        await setTeachingStyle(nextStyle)
        if (!guardCard() || requestSeqRef.current !== requestSeq) return
        setTeachingStyleState(nextStyle)
        setStyleReplayOffer(nextStyle)
        if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
          window.dispatchEvent(new CustomEvent(EXPLAIN_TEACHING_STYLE_CHANGED_EVENT, {
            detail: { style: nextStyle },
          }))
        }
      } catch (error: unknown) {
        if (!guardCard() || requestSeqRef.current !== requestSeq) return
        const reason = error instanceof Error && error.message.trim().length > 0
          ? error.message.trim()
          : t('unknownFailure')
        setTeachingStyleError(t('sendFailed', { reason }))
      } finally {
        if (requestSeqRef.current === requestSeq) {
          lockRef.current = false
        }
        if (guardCard() && requestSeqRef.current === requestSeq) {
          setTeachingStyleBusy(false)
        }
      }
    })()
  }, [activeCardRef, callId, sessionId, setTeachingStyle, t, teachingStyle, teachingStyleBusy])

  const queueStyleFocus = useCallback((group: HTMLElement, style: ExplainTeachingStyle): void => {
    pendingFocusRef.current = { group, style }
  }, [])

  const clearStyleReplayOffer = useCallback((): void => { setStyleReplayOffer(null) }, [])
  const dismissTeachingStyleError = useCallback((): void => { setTeachingStyleError(null) }, [])

  const resetForCardChange = useCallback((): void => {
    lockRef.current = false
    requestSeqRef.current += 1
    setStyleReplayOffer(null)
    setTeachingStyleBusy(false)
    setTeachingStyleError(null)
  }, [])

  const resetForWidgetReset = useCallback((): void => {
    setStyleReplayOffer(null)
    setTeachingStyleError(null)
  }, [])

  const teachingStyleProps = useMemo<ExplainTeachingStyleSwitcherProps>(() => ({
    t,
    enabled: setTeachingStyle !== undefined,
    teachingStyle,
    teachingStyleBusy,
    onSelectStyle: handleSelectTeachingStyle,
    onQueueStyleFocus: queueStyleFocus,
  }), [t, setTeachingStyle, teachingStyle, teachingStyleBusy, handleSelectTeachingStyle, queueStyleFocus])

  return {
    teachingStyle,
    teachingStyleBusy,
    teachingStyleError,
    styleReplayOffer,
    teachingStyleProps,
    clearStyleReplayOffer,
    dismissStyleReplay: clearStyleReplayOffer,
    dismissTeachingStyleError,
    resetForCardChange,
    resetForWidgetReset,
  }
}
