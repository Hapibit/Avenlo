/**
 * Consolidated user interaction, reaction broadcast, source/export menu, and reset controller for `ExplainWidgetCard`.
 * Delegates inline quick-ask and send confirmation mechanics to {@link useExplainFollowUp}.
 * @module @deepseek-ai/dsh-client-ui-avenlo-explain/client/useExplainCardActions
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type * as React from 'react'
import type { ExplainWidgetMeta } from '@deepseek-ai/dsh-avenlo-explain/types'
import type { StudyReactionOutcome, StudySourceRef } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  applyPromptToSessionDraft,
  buildExplainFixPrompt,
  sanitizeFollowUpPrompt,
  sliceSafeUtf16,
  type ExplainComposerTarget,
  type ExplainRuntimeError,
  type ExplainSendResult,
} from './bridge.ts'
import {
  buildExplainDevMenuItems,
  clearTimerRef,
  deriveReactionTopic,
  emitExplainReactionEvent,
  EXPLAIN_DISTILL_GRAPH_CLEAR_EVENT,
  EXPLAIN_DISTILL_GRAPH_EVENT,
  explainStateSnapshotStore,
  resolveCompanionPillKey,
  TRANSIENT_RECEIPT_MS,
  type ExplainReactionEvent,
  type ExplainTranslate,
} from './explain-card-runtime.ts'
import type { ExplainExploreBarProps } from './ExplainCardBody.tsx'
import {
  canExportExplainWidgetHtml,
  copyExplainWidgetSource,
  downloadStandaloneExplainHtml,
} from './export-standalone.ts'
import {
  MAX_EXPLAIN_REACTION_DETAIL_CHARS,
  type ExplainReactionKind,
  type ExplainResolvedTheme,
  type ExplainStateSnapshot,
} from './frame.ts'
import type { ExplainUiKey } from './locales.ts'
import { useExplainFollowUp } from './useExplainFollowUp.ts'
import type { ActiveExplainCardRefValue } from './useExplainTeachingStyle.ts'

/** Input parameters for {@link useExplainCardActions}. */
export interface UseExplainCardActionsParams {
  readonly sessionId: SessionId
  readonly callId: string
  readonly poolKey: string
  readonly t: ExplainTranslate
  readonly isLabExpanded: boolean
  readonly settledMeta: ExplainWidgetMeta | null
  readonly runtimeErrors: readonly ExplainRuntimeError[]
  readonly activeCardRef: React.RefObject<ActiveExplainCardRefValue>
  readonly latestThemeRef: React.RefObject<ExplainResolvedTheme>
  readonly latestDraftRef: React.RefObject<{ readonly draft: string; readonly phase?: string }>
  readonly latestActionsRef: React.RefObject<{
    readonly inputActions: { readonly setDraft: (text: string) => void; readonly submit: () => void }
    readonly resolveConversationTarget: () => ExplainComposerTarget | null
    readonly onReaction?: ((event: ExplainReactionEvent) => void) | undefined
  }>
  readonly inlineAskDraftSeqRef: React.RefObject<number>
  readonly sendPrompt?: ((text: string) => Promise<ExplainSendResult>) | undefined
  readonly inspect?: (() => void) | undefined
  readonly getSnapshot: () => ExplainStateSnapshot | null
  readonly resetSnapshotAndFrame: () => void
  readonly clearTeachingStyleOnCardChange: () => void
  readonly clearTeachingStyleOnWidgetReset: () => void
  readonly clearRuntimeErrors: () => void
  readonly clearFrameLayout: () => void
}

/**
 * Manage card-level follow-up actions, reactions, transient receipts, standalone HTML export,
 * source viewer toggle, and session-scoped cleanup for `ExplainWidgetCard`.
 */
export function useExplainCardActions(params: UseExplainCardActionsParams) {
  const {
    sessionId,
    callId,
    poolKey,
    t,
    isLabExpanded,
    settledMeta,
    runtimeErrors,
    activeCardRef,
    latestThemeRef,
    latestDraftRef,
    latestActionsRef,
    inlineAskDraftSeqRef,
    sendPrompt,
    inspect,
    getSnapshot,
    resetSnapshotAndFrame,
    clearTeachingStyleOnCardChange,
    clearTeachingStyleOnWidgetReset,
    clearRuntimeErrors,
    clearFrameLayout,
  } = params

  const [showSource, setShowSource] = useState(false)
  const [devMenuOpen, setDevMenuOpen] = useState(false)
  const [resetConfirming, setResetConfirming] = useState(false)
  const [liveState, setLiveState] = useState(() => explainStateSnapshotStore.getSnapshot(poolKey)?.summary ?? '')
  const [recentReaction, setRecentReaction] = useState<ExplainReactionKind | null>(null)
  const [footerReceipt, setFooterReceipt] = useState<ExplainUiKey | null>(null)
  const [escapeHatchSending, setEscapeHatchSending] = useState(false)

  const pendingSendIsDistillRef = useRef(false)
  const escapeHatchLockRef = useRef(false)
  const transientReceiptTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const resetConfirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearResetConfirmTimer = useCallback((): void => { clearTimerRef(resetConfirmTimerRef) }, [])
  const clearTransientReceiptTimer = useCallback((): void => { clearTimerRef(transientReceiptTimerRef) }, [])

  const showTransientReceipt = useCallback((receiptKey: ExplainUiKey): void => {
    clearTransientReceiptTimer()
    setFooterReceipt(receiptKey)
    transientReceiptTimerRef.current = setTimeout(() => {
      transientReceiptTimerRef.current = null
      setFooterReceipt(prev => (prev === receiptKey ? null : prev))
    }, TRANSIENT_RECEIPT_MS)
  }, [clearTransientReceiptTimer])

  const notifyDistillCleared = useCallback((targetSessionId: SessionId): void => {
    if (!pendingSendIsDistillRef.current) return
    pendingSendIsDistillRef.current = false
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent(EXPLAIN_DISTILL_GRAPH_CLEAR_EVENT, {
        detail: { sessionId: targetSessionId, distillId: callId },
      }))
    }
  }, [callId])

  const createCurrentCardGuard = useCallback((
    startSessionId: SessionId,
    startCallId: string,
  ): (() => boolean) => () => (
    activeCardRef.current.mounted
    && activeCardRef.current.sessionId === startSessionId
    && activeCardRef.current.callId === startCallId
  ), [activeCardRef])

  const followUp = useExplainFollowUp({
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
    onReceipt: setFooterReceipt,
  })

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onDistillCleared = (event: Event): void => {
      const detail = (event as CustomEvent<unknown>).detail
      const clearedSessionId = detail !== null && typeof detail === 'object' && 'sessionId' in detail
        ? Reflect.get(detail, 'sessionId')
        : undefined
      if (clearedSessionId !== sessionId) return
      const clearedDistillId = detail !== null && typeof detail === 'object' && 'distillId' in detail
        ? Reflect.get(detail, 'distillId')
        : undefined
      if (typeof clearedDistillId === 'string' && clearedDistillId.length > 0 && clearedDistillId !== callId) return
      followUp.clearPendingIfDistill()
    }
    window.addEventListener(EXPLAIN_DISTILL_GRAPH_CLEAR_EVENT, onDistillCleared)
    return () => { window.removeEventListener(EXPLAIN_DISTILL_GRAPH_CLEAR_EVENT, onDistillCleared) }
  }, [callId, followUp.clearPendingIfDistill, sessionId])

  useEffect(() => {
    escapeHatchLockRef.current = false
    setEscapeHatchSending(false)
    followUp.resetFollowUpOnCardChange()
    setLiveState(explainStateSnapshotStore.getSnapshot(poolKey)?.summary ?? '')
    clearTransientReceiptTimer()
    clearResetConfirmTimer()
    clearTeachingStyleOnCardChange()
    return () => {
      clearTransientReceiptTimer()
      clearResetConfirmTimer()
      notifyDistillCleared(sessionId)
    }
  }, [
    sessionId, callId, poolKey, notifyDistillCleared, clearTransientReceiptTimer,
    clearResetConfirmTimer, clearTeachingStyleOnCardChange, followUp.resetFollowUpOnCardChange,
  ])

  const emitHostReaction = useCallback((
    kind: ExplainReactionKind,
    options?: {
      readonly outcome?: StudyReactionOutcome
      readonly errorTag?: string
      readonly conceptId?: string
      readonly escapeHatch?: boolean
      readonly sourceRef?: StudySourceRef
      readonly fallbackDetail?: string
    },
  ): void => {
    if (settledMeta === null) return
    const now = Date.now()
    const rawDetail = liveState.length > 0 ? liveState : options?.fallbackDetail
    const detailText = rawDetail !== undefined && rawDetail.length > 0
      ? sliceSafeUtf16(rawDetail, MAX_EXPLAIN_REACTION_DETAIL_CHARS).trim()
      : undefined
    const payload: ExplainReactionEvent = {
      sessionId,
      callId,
      title: settledMeta.title,
      kind,
      topic: deriveReactionTopic(liveState, settledMeta.title),
      ...(detailText !== undefined && detailText.length > 0 ? { detail: detailText } : {}),
      ...(options?.outcome === undefined ? {} : { outcome: options.outcome }),
      ...(options?.errorTag === undefined ? {} : { errorTag: options.errorTag }),
      ...(options?.conceptId === undefined ? {} : { conceptId: options.conceptId }),
      ...(options?.escapeHatch === undefined ? {} : { escapeHatch: options.escapeHatch }),
      ...(options?.sourceRef === undefined ? {} : { sourceRef: options.sourceRef }),
      timestamp: now,
    }
    setRecentReaction(prev => (prev === kind ? prev : kind))
    emitExplainReactionEvent(payload, latestActionsRef.current.onReaction)
  }, [callId, latestActionsRef, liveState, sessionId, settledMeta])

  const formatSettledPrompt = useCallback((
    plainKey: ExplainUiKey,
    withStateKey: ExplainUiKey,
    extraParams?: Record<string, string>,
  ): string | null => {
    if (settledMeta === null) return null
    return t(liveState.length > 0 ? withStateKey : plainKey, {
      title: settledMeta.title,
      ...extraParams,
      ...(liveState.length > 0 ? { state: liveState } : {}),
    })
  }, [liveState, settledMeta, t])

  const handleActionAha = useCallback((): void => {
    emitHostReaction('aha')
    setFooterReceipt('receiptAha')
  }, [emitHostReaction])

  const handleActionBoundaryVariant = useCallback((): void => {
    const prompt = formatSettledPrompt('ahaBoundaryVariantPrompt', 'ahaBoundaryVariantWithStatePrompt')
    if (prompt !== null) followUp.prefillFollowUpDraft(prompt, 'receiptBoundaryVariant')
  }, [followUp.prefillFollowUpDraft, formatSettledPrompt])

  const handleActionRememberBreakthrough = useCallback((): void => {
    const prompt = formatSettledPrompt('ahaRememberBreakthroughPrompt', 'ahaRememberBreakthroughWithStatePrompt')
    if (prompt !== null) followUp.prefillFollowUpDraft(prompt, 'receiptRememberBreakthrough')
  }, [followUp.prefillFollowUpDraft, formatSettledPrompt])

  const handleReplayWithTeachingStyle = useCallback((styleLabel: string): void => {
    const prompt = formatSettledPrompt('styleReplayPrompt', 'styleReplayWithStatePrompt', { style: styleLabel })
    if (prompt === null) return
    clearTeachingStyleOnWidgetReset()
    followUp.prefillFollowUpDraft(prompt, 'receiptStyleReplay')
  }, [clearTeachingStyleOnWidgetReset, followUp.prefillFollowUpDraft, formatSettledPrompt])

  const handleActionConfused = useCallback((triggerEl?: HTMLElement | null): void => {
    const followUpPrompt = formatSettledPrompt('confusedPlainPrompt', 'confusedWithStatePrompt')
    if (followUpPrompt === null) return
    emitHostReaction('confused')
    followUp.openInlineAskWithDraft(followUpPrompt, 'receiptConfused', triggerEl)
  }, [emitHostReaction, followUp.openInlineAskWithDraft, formatSettledPrompt])

  const handleActionAskState = useCallback((triggerEl?: HTMLElement | null): void => {
    const askPrefix = formatSettledPrompt('askPlainPrompt', 'askWithStatePrompt')
    if (askPrefix !== null) followUp.openInlineAskWithDraft(askPrefix, 'receiptAsk', triggerEl)
  }, [followUp.openInlineAskWithDraft, formatSettledPrompt])

  const dispatchEscapeHatchFollowUp = useCallback(async (
    rawPrompt: string,
  ): Promise<'sent' | 'drafted' | 'failed'> => {
    const cleaned = sanitizeFollowUpPrompt(rawPrompt)
    if (cleaned === null || escapeHatchLockRef.current) return 'failed'
    const fallbackToDraft = (): 'drafted' | 'failed' => {
      const conversationTarget = latestActionsRef.current.resolveConversationTarget()
      const fallbackTarget: ExplainComposerTarget = {
        readState: () => latestDraftRef.current,
        setDraft: (text) => { latestActionsRef.current.inputActions.setDraft(text) },
      }
      const chosen = conversationTarget ?? fallbackTarget
      const target: ExplainComposerTarget = isLabExpanded
        ? { readState: () => chosen.readState(), setDraft: (text) => { chosen.setDraft(text) } }
        : chosen
      const status = applyPromptToSessionDraft(target, cleaned)
      if (isLabExpanded) {
        followUp.openInlineAskWithDraft(cleaned)
        return 'drafted'
      }
      return status === 'applied' ? 'drafted' : 'failed'
    }
    if (sendPrompt === undefined) {
      return fallbackToDraft()
    }
    escapeHatchLockRef.current = true
    const isStillCurrent = createCurrentCardGuard(sessionId, callId)
    setEscapeHatchSending(true)
    try {
      const result = await sendPrompt(cleaned)
      if (!isStillCurrent()) return 'failed'
      if (result.ok) return 'sent'
      if (result.unavailable !== true) {
        console.warn('[ui-avenlo-explain] escape-hatch sendPrompt declined, falling back to draft:', result.reason)
      }
      return fallbackToDraft()
    } catch (error: unknown) {
      console.warn('[ui-avenlo-explain] escape-hatch sendPrompt threw, falling back to draft:', error)
      if (!isStillCurrent()) return 'failed'
      return fallbackToDraft()
    } finally {
      escapeHatchLockRef.current = false
      if (isStillCurrent()) setEscapeHatchSending(false)
    }
  }, [
    callId,
    createCurrentCardGuard,
    followUp.openInlineAskWithDraft,
    isLabExpanded,
    latestActionsRef,
    latestDraftRef,
    sendPrompt,
    sessionId,
  ])

  const handleActionEscapeHatch = useCallback(async (): Promise<void> => {
    if (settledMeta === null || escapeHatchSending || followUp.escapeHatchBusy || escapeHatchLockRef.current) return
    const escapePrompt = formatSettledPrompt('escapeHatchPlainPrompt', 'escapeHatchWithStatePrompt')
    if (escapePrompt === null || sanitizeFollowUpPrompt(escapePrompt) === null) return
    const fallbackDetail = settledMeta.summary?.trim() || t('escapeHatchDetail')
    const isStillCurrent = createCurrentCardGuard(sessionId, callId)
    // Single-path FSRS-6 write invariant: emit one structured ExplainReactionEvent
    // (`kind: 'confused'`, `outcome: 'skipped'`, `escapeHatch: true`) and let
    // `ui-avenlo-memory`'s mount bridge perform the single `recordExplainReaction`
    // RPC call so tomorrow's review is never double-written.
    emitHostReaction('confused', {
      outcome: 'skipped',
      escapeHatch: true,
      fallbackDetail,
    })
    const outcome = await dispatchEscapeHatchFollowUp(escapePrompt)
    if (!isStillCurrent()) return
    if (outcome === 'sent') {
      showTransientReceipt('receiptEscapeHatch')
    } else if (outcome === 'drafted') {
      showTransientReceipt('receiptEscapeHatchDrafted')
    } else {
      showTransientReceipt('draftBlocksFallback')
    }
  }, [
    callId,
    createCurrentCardGuard,
    dispatchEscapeHatchFollowUp,
    emitHostReaction,
    escapeHatchSending,
    followUp.escapeHatchBusy,
    formatSettledPrompt,
    sessionId,
    settledMeta,
    showTransientReceipt,
    t,
  ])

  const handleActionEscapeHatchSync = useCallback((): void => {
    void handleActionEscapeHatch()
  }, [handleActionEscapeHatch])

  const handleActionDistillGraph = useCallback((): void => {
    if (settledMeta === null) return
    const distillPrompt = formatSettledPrompt('distillPlainPrompt', 'distillWithStatePrompt')
    if (distillPrompt === null) return
    pendingSendIsDistillRef.current = true
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent(EXPLAIN_DISTILL_GRAPH_EVENT, {
        detail: {
          sessionId,
          distillId: callId,
          title: settledMeta.title,
          ...(liveState.length > 0 ? { state: liveState } : {}),
        },
      }))
    }
    followUp.queuePendingSend(distillPrompt)
  }, [callId, followUp.queuePendingSend, formatSettledPrompt, liveState, sessionId, settledMeta])

  const hasExportableHtml = useMemo(
    () => (settledMeta === null ? false : canExportExplainWidgetHtml(settledMeta.html)),
    [settledMeta],
  )

  const handleExportStandaloneHtml = useCallback((): void => {
    if (!hasExportableHtml || settledMeta === null) return
    const currentSnapshot = getSnapshot()
    const outcome = downloadStandaloneExplainHtml({
      title: settledMeta.title,
      html: settledMeta.html,
      theme: latestThemeRef.current,
      ...(currentSnapshot === null ? {} : { initialSnapshot: currentSnapshot }),
    })
    showTransientReceipt(outcome.status === 'downloaded' ? 'receiptExportHtml' : 'receiptExportFailed')
  }, [getSnapshot, hasExportableHtml, latestThemeRef, settledMeta, showTransientReceipt])

  const handleCopyWidgetSource = useCallback(async (): Promise<void> => {
    if (!hasExportableHtml || settledMeta === null) return
    const isStillCurrent = createCurrentCardGuard(sessionId, callId)
    const outcome = await copyExplainWidgetSource(settledMeta.html)
    if (!isStillCurrent()) return
    showTransientReceipt(outcome.status === 'copied' ? 'receiptCopySource' : 'receiptCopyFailed')
  }, [callId, createCurrentCardGuard, hasExportableHtml, sessionId, settledMeta, showTransientReceipt])

  const handleRequestFix = useCallback((): void => {
    if (settledMeta === null) return
    notifyDistillCleared(sessionId)
    followUp.queuePendingSend(buildExplainFixPrompt(settledMeta, runtimeErrors))
  }, [followUp.queuePendingSend, notifyDistillCleared, runtimeErrors, sessionId, settledMeta])

  const handleReset = useCallback((): void => {
    if (!resetConfirming) {
      clearResetConfirmTimer()
      setResetConfirming(true)
      resetConfirmTimerRef.current = setTimeout(() => {
        resetConfirmTimerRef.current = null
        setResetConfirming(false)
      }, 4000)
      return
    }
    clearResetConfirmTimer()
    setResetConfirming(false)
    resetSnapshotAndFrame()
    notifyDistillCleared(sessionId)
    clearRuntimeErrors()
    clearFrameLayout()
    setLiveState('')
    setRecentReaction(null)
    clearTeachingStyleOnWidgetReset()
    followUp.clearPendingAndErrorsForReset()
    showTransientReceipt('receiptResetWidget')
  }, [
    resetConfirming, clearResetConfirmTimer, resetSnapshotAndFrame, notifyDistillCleared,
    sessionId, clearRuntimeErrors, clearFrameLayout, clearTeachingStyleOnWidgetReset,
    followUp.clearPendingAndErrorsForReset, showTransientReceipt,
  ])

  const handleSelectDevMenuItem = useCallback((id: string): void => {
    if (id === 'reset') {
      const confirmingNow = resetConfirming
      handleReset()
      if (confirmingNow) setDevMenuOpen(false)
      return
    }
    clearResetConfirmTimer()
    setResetConfirming(false)
    setDevMenuOpen(false)
    switch (id) {
      case 'export-html': handleExportStandaloneHtml(); break
      case 'copy-source': void handleCopyWidgetSource(); break
      case 'source': setShowSource(open => !open); break
      case 'inspect': inspect?.(); break
    }
  }, [clearResetConfirmTimer, handleCopyWidgetSource, handleExportStandaloneHtml, handleReset, inspect, resetConfirming])

  const devMenuItems = useMemo(() => buildExplainDevMenuItems({
    t, hasExportableHtml, showSource, hasInspect: inspect !== undefined, resetConfirming,
  }), [t, hasExportableHtml, showSource, inspect, resetConfirming])

  const companionPillLabel = t(resolveCompanionPillKey(recentReaction))
  const toggleDevMenu = useCallback((): void => {
    setDevMenuOpen((open) => {
      if (open) {
        clearResetConfirmTimer()
        setResetConfirming(false)
      }
      return !open
    })
  }, [clearResetConfirmTimer])
  const closeDevMenu = useCallback((): void => {
    clearResetConfirmTimer()
    setResetConfirming(false)
    setDevMenuOpen(false)
  }, [clearResetConfirmTimer])
  const closeSource = useCallback((): void => { setShowSource(false) }, [])
  const setLiveStateDedup = useCallback((next: string): void => { setLiveState(prev => (prev === next ? prev : next)) }, [])
  const setRecentReactionDedup = useCallback((next: ExplainReactionKind): void => {
    setRecentReaction(prev => (prev === next ? prev : next))
  }, [])

  const exploreBarProps = useMemo<ExplainExploreBarProps>(() => ({
    t,
    recentReaction,
    liveState,
    footerReceipt,
    escapeHatchBusy: escapeHatchSending || followUp.escapeHatchBusy,
    onActionAha: handleActionAha,
    onActionConfused: handleActionConfused,
    onActionAskState: handleActionAskState,
    onActionEscapeHatch: handleActionEscapeHatchSync,
    onActionDistillGraph: handleActionDistillGraph,
    onActionBoundaryVariant: handleActionBoundaryVariant,
    onActionRememberBreakthrough: handleActionRememberBreakthrough,
  }), [
    t, recentReaction, liveState, footerReceipt, escapeHatchSending, followUp.escapeHatchBusy,
    handleActionAha, handleActionConfused, handleActionAskState, handleActionEscapeHatchSync,
    handleActionDistillGraph, handleActionBoundaryVariant, handleActionRememberBreakthrough,
  ])

  return {
    showSource,
    devMenuOpen,
    inlineAskOpen: followUp.inlineAskOpen,
    resetConfirming,
    recentReaction,
    companionPillLabel,
    devMenuItems,
    exploreBarProps,
    inlineAskBarProps: followUp.inlineAskBarProps,
    confirmRegionProps: followUp.confirmRegionProps,
    notifyDistillCleared,
    toggleDevMenu,
    closeDevMenu,
    closeSource,
    closeInlineAskFromEscape: followUp.closeInlineAskFromEscape,
    handleSelectDevMenuItem,
    handleRequestFix,
    handleReset,
    handleReplayWithTeachingStyle,
    handleToggleCompanionAsk: followUp.handleToggleCompanionAsk,
    onPendingSendFromBridge: followUp.queuePendingSend,
    onAppendInlineAskFromBridge: followUp.appendInlineAskText,
    setLiveStateDedup,
    setRecentReactionDedup,
  }
}
