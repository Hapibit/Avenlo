/**
 * Inline quick-ask, confirmation prompt bar, and composer draft/submit dispatch hook for `useExplainCardActions`.
 * @module @deepseek-ai/dsh-client-ui-avenlo-explain/client/useExplainFollowUp
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type * as React from 'react'
import type { ExplainWidgetMeta } from '@deepseek-ai/dsh-avenlo-explain/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  sanitizeFollowUpPrompt,
  type ExplainComposerTarget,
  type ExplainSendResult,
} from './bridge.ts'
import {
  dispatchExplainPromptText,
  resolveQuickBreakdownPromptKey,
  writeExplainDraftToSession,
  type ExplainComposerDraftBindings,
  type ExplainQuickBreakdownMode,
  type ExplainTranslate,
} from './explain-card-runtime.ts'
import type {
  ExplainConfirmRegionProps,
  ExplainInlineAskBarProps,
} from './ExplainCardBody.tsx'
import type { ExplainUiKey } from './locales.ts'

/** Input parameters for {@link useExplainFollowUp}. */
export interface UseExplainFollowUpParams {
  readonly sessionId: SessionId
  readonly callId: string
  readonly t: ExplainTranslate
  readonly isLabExpanded: boolean
  readonly settledMeta: ExplainWidgetMeta | null
  readonly liveState: string
  readonly inlineAskDraftSeqRef: React.RefObject<number>
  readonly latestDraftRef: React.RefObject<{ readonly draft: string; readonly phase?: string }>
  readonly latestActionsRef: React.RefObject<{
    readonly inputActions: { readonly setDraft: (text: string) => void; readonly submit: () => void }
    readonly resolveConversationTarget: () => ExplainComposerTarget | null
  }>
  readonly sendPrompt?: ((text: string) => Promise<ExplainSendResult>) | undefined
  readonly createCurrentCardGuard: (startSessionId: SessionId, startCallId: string) => () => boolean
  readonly notifyDistillCleared: (targetSessionId: SessionId) => void
  readonly pendingSendIsDistillRef: React.RefObject<boolean>
  readonly onReceipt: (key: ExplainUiKey) => void
}

/**
 * Manage pending send confirmations, inline quick-ask drawer state, and draft prefill dispatch for `ExplainWidgetCard`.
 * @param params - Card identity, settled meta, composer bindings, and callback hooks.
 * @returns Props, state flags, and imperative helpers consumed by `useExplainCardActions`.
 */
export function useExplainFollowUp(params: UseExplainFollowUpParams) {
  const {
    sessionId,
    callId,
    t,
    isLabExpanded,
    settledMeta,
    liveState,
    inlineAskDraftSeqRef,
    latestDraftRef,
    latestActionsRef,
    sendPrompt,
    createCurrentCardGuard,
    notifyDistillCleared,
    pendingSendIsDistillRef,
    onReceipt,
  } = params

  const [pendingSend, setPendingSend] = useState<string | null>(null)
  const [sendBusy, setSendBusy] = useState(false)
  const [sendError, setSendError] = useState<string | null>(null)
  const [inlineAskOpen, setInlineAskOpen] = useState(false)
  const [inlineAskText, setInlineAskText] = useState('')
  const [inlineAskBusy, setInlineAskBusy] = useState(false)
  const [inlineAskError, setInlineAskError] = useState<string | null>(null)
  const [escapeHatchBusy, setEscapeHatchBusy] = useState(false)

  const inlineAskInputRef = useRef<HTMLInputElement | null>(null)
  const lastAskTriggerRef = useRef<HTMLElement | null>(null)
  const confirmSendLockRef = useRef(false)
  const inlineAskSendLockRef = useRef(false)
  const escapeHatchSendLockRef = useRef(false)
  const sendBusyRef = useRef(sendBusy)
  sendBusyRef.current = sendBusy

  useEffect(() => {
    if (!inlineAskOpen) return
    inlineAskInputRef.current?.focus({ preventScroll: true })
  }, [isLabExpanded, inlineAskOpen])

  const resetFollowUpOnCardChange = useCallback((): void => {
    confirmSendLockRef.current = false
    inlineAskSendLockRef.current = false
    escapeHatchSendLockRef.current = false
    setSendBusy(false)
    setInlineAskBusy(false)
    setEscapeHatchBusy(false)
    setPendingSend(null)
    setSendError(null)
    setInlineAskError(null)
  }, [])

  const clearPendingAndErrorsForReset = useCallback((): void => {
    setPendingSend(null)
    setSendBusy(false)
    setSendError(null)
    setInlineAskError(null)
  }, [])

  const createComposerBindings = useCallback((): ExplainComposerDraftBindings => ({
    resolveConversationTarget: latestActionsRef.current.resolveConversationTarget,
    readFallbackDraft: () => latestDraftRef.current,
    setFallbackDraft: (text) => { latestActionsRef.current.inputActions.setDraft(text) },
    submitFallbackDraft: () => { latestActionsRef.current.inputActions.submit() },
  }), [latestActionsRef, latestDraftRef])

  const writeDraftToSession = useCallback((promptText: string, suppressHostFocus: boolean): void => {
    writeExplainDraftToSession({ promptText, suppressHostFocus, ...createComposerBindings() })
  }, [createComposerBindings])

  const runPromptSend = useCallback(async ({
    rawPrompt,
    lockRef,
    setBusy,
    setError,
    onSuccess,
  }: {
    readonly rawPrompt: string
    readonly lockRef: React.RefObject<boolean>
    readonly setBusy: (busy: boolean) => void
    readonly setError: (msg: string | null) => void
    readonly onSuccess: () => void
  }): Promise<void> => {
    lockRef.current = true
    const isStillCurrent = createCurrentCardGuard(sessionId, callId)
    setBusy(true)
    setError(null)
    try {
      await dispatchExplainPromptText({
        rawPrompt,
        t,
        sendPrompt,
        ...createComposerBindings(),
        onSuccess,
        onError: (err) => { setError(err) },
        isStillCurrent,
      })
    } finally {
      lockRef.current = false
      if (isStillCurrent()) setBusy(false)
    }
  }, [callId, createComposerBindings, createCurrentCardGuard, sendPrompt, sessionId, t])

  const handleConfirmSend = useCallback((): Promise<void> => {
    if (pendingSend === null || sendBusy || confirmSendLockRef.current) return Promise.resolve()
    return runPromptSend({
      rawPrompt: pendingSend,
      lockRef: confirmSendLockRef,
      setBusy: setSendBusy,
      setError: setSendError,
      onSuccess: () => {
        setPendingSend(null)
        notifyDistillCleared(sessionId)
      },
    })
  }, [notifyDistillCleared, pendingSend, runPromptSend, sendBusy, sessionId])

  const handleFillDraftInstead = useCallback((): void => {
    if (pendingSend === null || sendBusy) return
    if (isLabExpanded) {
      setInlineAskError(null)
      setInlineAskOpen(true)
      inlineAskDraftSeqRef.current += 1
      setInlineAskText(pendingSend)
    }
    writeDraftToSession(pendingSend, isLabExpanded)
    setPendingSend(null)
    setSendError(null)
    notifyDistillCleared(sessionId)
  }, [pendingSend, sendBusy, isLabExpanded, inlineAskDraftSeqRef, writeDraftToSession, notifyDistillCleared, sessionId])

  const handleCancelSend = useCallback((): void => {
    if (sendBusy) return
    setPendingSend(null)
    setSendError(null)
    notifyDistillCleared(sessionId)
  }, [sendBusy, notifyDistillCleared, sessionId])

  const openInlineAskWithDraft = useCallback((
    promptText: string,
    receipt?: ExplainUiKey,
    triggerEl?: HTMLElement | null,
  ): void => {
    if (triggerEl !== undefined && triggerEl !== null) lastAskTriggerRef.current = triggerEl
    setInlineAskError(null)
    setInlineAskOpen(true)
    inlineAskDraftSeqRef.current += 1
    setInlineAskText(promptText)
    if (receipt !== undefined) onReceipt(receipt)
  }, [inlineAskDraftSeqRef, onReceipt])

  const prefillFollowUpDraft = useCallback((promptText: string, receipt: ExplainUiKey): void => {
    if (isLabExpanded) {
      openInlineAskWithDraft(promptText, receipt)
      return
    }
    writeDraftToSession(promptText, false)
    onReceipt(receipt)
  }, [isLabExpanded, onReceipt, openInlineAskWithDraft, writeDraftToSession])

  const sendOrPrefillFollowUp = useCallback(async (rawPrompt: string): Promise<void> => {
    const cleaned = sanitizeFollowUpPrompt(rawPrompt)
    if (cleaned === null || escapeHatchSendLockRef.current) return
    const fallbackToDraft = (): void => {
      writeDraftToSession(cleaned, isLabExpanded)
      if (isLabExpanded) openInlineAskWithDraft(cleaned)
    }
    if (sendPrompt === undefined) {
      fallbackToDraft()
      return
    }
    escapeHatchSendLockRef.current = true
    const isStillCurrent = createCurrentCardGuard(sessionId, callId)
    setEscapeHatchBusy(true)
    try {
      const result = await sendPrompt(cleaned)
      if (!isStillCurrent()) return
      if (!result.ok) {
        if (result.unavailable !== true) {
          console.debug('[ui-avenlo-explain] escape-hatch sendPrompt declined, falling back to draft:', result.reason)
        }
        fallbackToDraft()
      }
    } catch (error: unknown) {
      console.debug('[ui-avenlo-explain] escape-hatch sendPrompt threw, falling back to draft:', error)
      if (!isStillCurrent()) return
      fallbackToDraft()
    } finally {
      escapeHatchSendLockRef.current = false
      if (isStillCurrent()) setEscapeHatchBusy(false)
    }
  }, [callId, createCurrentCardGuard, isLabExpanded, openInlineAskWithDraft, sendPrompt, sessionId, writeDraftToSession])

  const applyQuickBreakdownPrompt = useCallback((mode: ExplainQuickBreakdownMode): void => {
    if (settledMeta === null) return
    const templateKey = resolveQuickBreakdownPromptKey(mode, liveState.length > 0)
    const nextPrompt = t(templateKey, {
      title: settledMeta.title,
      ...(liveState.length > 0 ? { state: liveState } : {}),
    })
    openInlineAskWithDraft(nextPrompt)
    inlineAskInputRef.current?.focus()
  }, [liveState, openInlineAskWithDraft, settledMeta, t])

  const handleInlineAskSend = useCallback((): Promise<void> => {
    if (inlineAskBusy || inlineAskSendLockRef.current || sanitizeFollowUpPrompt(inlineAskText) === null) {
      return Promise.resolve()
    }
    const sentSeq = inlineAskDraftSeqRef.current
    return runPromptSend({
      rawPrompt: inlineAskText,
      lockRef: inlineAskSendLockRef,
      setBusy: setInlineAskBusy,
      setError: setInlineAskError,
      onSuccess: () => {
        if (inlineAskDraftSeqRef.current === sentSeq) {
          setInlineAskText('')
          setInlineAskOpen(false)
        }
        onReceipt('inlineAskSent')
      },
    })
  }, [inlineAskBusy, inlineAskDraftSeqRef, inlineAskText, onReceipt, runPromptSend])

  const handleInlineAskPutDraft = useCallback((): void => {
    const cleaned = sanitizeFollowUpPrompt(inlineAskText)
    if (inlineAskBusy || cleaned === null) return
    writeDraftToSession(cleaned, isLabExpanded)
    setInlineAskOpen(false)
    setInlineAskError(null)
    onReceipt('receiptAsk')
  }, [inlineAskBusy, inlineAskText, isLabExpanded, onReceipt, writeDraftToSession])

  const handleCloseInlineAsk = useCallback((): void => {
    if (inlineAskBusy) return
    setInlineAskOpen(false)
    setInlineAskError(null)
    const trigger = lastAskTriggerRef.current
    if (trigger !== null && trigger.isConnected) trigger.focus({ preventScroll: true })
  }, [inlineAskBusy])

  const handleToggleCompanionAsk = useCallback((triggerEl: HTMLButtonElement): void => {
    if (settledMeta === null) return
    lastAskTriggerRef.current = triggerEl
    if (!inlineAskOpen && inlineAskText.trim().length === 0) {
      const prefix = liveState.length > 0
        ? t('askWithStatePrompt', { title: settledMeta.title, state: liveState })
        : t('askPlainPrompt', { title: settledMeta.title })
      inlineAskDraftSeqRef.current += 1
      setInlineAskText(prefix)
    }
    setInlineAskError(null)
    setInlineAskOpen(open => !open)
  }, [inlineAskDraftSeqRef, inlineAskOpen, inlineAskText, liveState, settledMeta, t])

  const queuePendingSend = useCallback((text: string): void => {
    setSendError(null)
    setPendingSend(text)
  }, [])

  const appendInlineAskText = useCallback((text: string): void => {
    setInlineAskError(null)
    setInlineAskOpen(true)
    setInlineAskText(prev => (prev.trim().length === 0 ? text : `${prev.trim()}\n\n${text}`))
  }, [])

  const closeInlineAskFromEscape = useCallback((): void => { setInlineAskOpen(false) }, [])
  const handleInlineAskTextChange = useCallback((value: string): void => {
    inlineAskDraftSeqRef.current += 1
    setInlineAskText(value)
  }, [inlineAskDraftSeqRef])
  const handleInlineAskSendSync = useCallback((): void => { void handleInlineAskSend() }, [handleInlineAskSend])
  const handleConfirmSendSync = useCallback((): void => { void handleConfirmSend() }, [handleConfirmSend])

  const clearPendingIfDistill = useCallback((): void => {
    if (!pendingSendIsDistillRef.current || sendBusyRef.current) return
    pendingSendIsDistillRef.current = false
    setPendingSend(null)
    setSendError(null)
  }, [pendingSendIsDistillRef])

  const inlineAskBarProps = useMemo<ExplainInlineAskBarProps>(() => ({
    t,
    inlineAskInputRef,
    inlineAskText,
    inlineAskBusy,
    inlineAskError,
    onApplyQuickBreakdown: applyQuickBreakdownPrompt,
    onTextChange: handleInlineAskTextChange,
    onSend: handleInlineAskSendSync,
    onPutDraft: handleInlineAskPutDraft,
    onClose: handleCloseInlineAsk,
  }), [
    t, inlineAskText, inlineAskBusy, inlineAskError, applyQuickBreakdownPrompt,
    handleInlineAskTextChange, handleInlineAskSendSync, handleInlineAskPutDraft, handleCloseInlineAsk,
  ])

  const confirmRegionProps = useMemo<ExplainConfirmRegionProps>(() => ({
    t,
    pendingSend,
    sendBusy,
    sendError,
    onConfirmSend: handleConfirmSendSync,
    onFillDraftInstead: handleFillDraftInstead,
    onCancelSend: handleCancelSend,
  }), [t, pendingSend, sendBusy, sendError, handleConfirmSendSync, handleFillDraftInstead, handleCancelSend])

  return {
    inlineAskOpen,
    escapeHatchBusy,
    inlineAskBarProps,
    confirmRegionProps,
    resetFollowUpOnCardChange,
    clearPendingAndErrorsForReset,
    openInlineAskWithDraft,
    prefillFollowUpDraft,
    sendOrPrefillFollowUp,
    handleToggleCompanionAsk,
    queuePendingSend,
    appendInlineAskText,
    closeInlineAskFromEscape,
    clearPendingIfDistill,
  }
}
