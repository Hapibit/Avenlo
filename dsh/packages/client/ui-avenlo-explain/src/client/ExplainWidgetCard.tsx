/**
 * Sandboxed promoted Chat card (`'conversation.chat.node'`, key `'avenlo-explain'`) rendering `avenlo_explain_widget`
 * results from durable `meta`. Enforces `<iframe sandbox="allow-scripts">` (no `allow-same-origin`), strict offline CSP,
 * reference-counted singleton host theme sync and `frameToken` message routing, `ExplainFrameLruPool` keep-alive eviction,
 * single-iframe lossless fullscreen lab with Top-Layer-visible confirmation and inline quick-ask bar,
 * zero-quiz exploration footer, live state capture (`setState` + DOM fallback), and reaction broadcasts.
 */

import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type * as React from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  buildExplainFixPrompt,
  sanitizeFollowUpPrompt,
} from './bridge.ts'
import type { ExplainRuntimeError } from './bridge.ts'
import {
  appendUniqueExplainRuntimeError,
  buildExplainDevMenuItems,
  deriveReactionTopic,
  dispatchExplainPromptText,
  emitExplainReactionEvent,
  EXPLAIN_DISTILL_GRAPH_CLEAR_EVENT,
  EXPLAIN_DISTILL_GRAPH_EVENT,
  EXPLAIN_TEACHING_STYLE_CHANGED_EVENT,
  EXPLAIN_VIEWPORT_ROOT_MARGIN,
  explainFrameMessageRouter,
  explainStateSnapshotStore,
  extractTeachingStyleFromEventDetail,
  HostThemeStore,
  isExplainTeachingStyle,
  normalizeCardInput,
  resolveCompanionPillKey,
  resolveQuickBreakdownPromptKey,
  TRANSIENT_RECEIPT_MS,
  useExplainFrameBridge,
  useExplainFrameLifecycle,
  useExplainLabModal,
  useHostThemeVersion,
  writeExplainDraftToSession,
  type ExplainCardInjected,
  type ExplainChatNodeCardProps,
  type ExplainQuickBreakdownMode,
  type ExplainReactionEvent,
  type ExplainTeachingStyle,
  type ExplainToolViewCardProps,
  type ExplainWidgetCardProps,
} from './explain-card-runtime.ts'
import {
  ExplainCardStage,
  ExplainConfirmRegion,
  ExplainExploreBar,
  ExplainInlineAskBar,
  ExplainPhaseStatusCard,
  ExplainSourcePane,
  type ExplainConfirmRegionProps,
  type ExplainExploreBarProps,
  type ExplainInlineAskBarProps,
} from './ExplainCardBody.tsx'
import {
  ExplainCardHeader,
  ExplainRuntimeErrorBanner,
  ExplainStyleReplayBanner,
  type ExplainTeachingStyleSwitcherProps,
} from './ExplainCardHeader.tsx'
import css from './ExplainWidgetCard.module.css'
import {
  canExportExplainWidgetHtml,
  copyExplainWidgetSource,
  downloadStandaloneExplainHtml,
} from './export-standalone.ts'
import { explainFramePool } from './frame-pool.ts'
import {
  buildExplainFrameDoc,
  buildExplainShellDoc,
  clampFrameHeight,
  createExplainThemeMessage,
  DEFAULT_FRAME_HEIGHT_PX,
  EXPLAIN_EXPAND_WIRE_KIND,
  EXPLAIN_MEASURE_WIRE_KIND,
  MAX_EXPLAIN_REACTION_DETAIL_CHARS,
  parseExplainWidgetMeta,
  resolveHostExplainTheme,
} from './frame.ts'
import type { ExplainReactionKind } from './frame.ts'
import type { ExplainUiKey } from './locales.ts'

export {
  EXPLAIN_DISTILL_GRAPH_CLEAR_EVENT,
  EXPLAIN_DISTILL_GRAPH_EVENT,
  EXPLAIN_TEACHING_STYLE_CHANGED_EVENT,
  EXPLAIN_VIEWPORT_ROOT_MARGIN,
  explainFrameMessageRouter,
  HostThemeStore,
}
export type {
  ExplainCardInjected,
  ExplainChatNodeCardProps,
  ExplainReactionEvent,
  ExplainTeachingStyle,
  ExplainToolViewCardProps,
  ExplainWidgetCardProps,
}

/**
 * Render an `avenlo_explain_widget` call across `preparing`, `start`, and settled `result` phases.
 * @param props - Keyed Chat node or Tool view props, Session input hooks/actions, localized copy, and injected handlers.
 * @returns Sandboxed explanation widget card.
 */
export const ExplainWidgetCard = memo(function ExplainWidgetCard(props: ExplainWidgetCardProps): React.JSX.Element {
  const {
    sessionId,
    t,
    useInput,
    inputActions,
    resolveConversationTarget,
    sendPrompt,
    onReaction,
    getTeachingStyle,
    setTeachingStyle,
    pool = explainFramePool,
  } = props
  const { call, callId, inspect } = normalizeCardInput(props)
  const themeVersion = useHostThemeVersion()

  const [showSource, setShowSource] = useState(false)
  const [devMenuOpen, setDevMenuOpen] = useState(false)
  const [resetNonce, setResetNonce] = useState(0)
  const [measuredHeight, setMeasuredHeight] = useState<number | null>(null)
  const [overflowClipped, setOverflowClipped] = useState(false)
  const [isLabExpanded, setIsLabExpanded] = useState(false)
  const [runtimeErrors, setRuntimeErrors] = useState<readonly ExplainRuntimeError[]>([])
  const [pendingSend, setPendingSend] = useState<string | null>(null)
  const [sendBusy, setSendBusy] = useState(false)
  const [sendError, setSendError] = useState<string | null>(null)
  const poolKey = `${String(sessionId)}:${callId}`
  const [liveState, setLiveState] = useState(() => explainStateSnapshotStore.getSnapshot(poolKey)?.summary ?? '')
  const [recentReaction, setRecentReaction] = useState<ExplainReactionKind | null>(null)
  const [footerReceipt, setFooterReceipt] = useState<ExplainUiKey | null>(null)
  const [inlineAskOpen, setInlineAskOpen] = useState(false)
  const [inlineAskText, setInlineAskText] = useState('')
  const [inlineAskBusy, setInlineAskBusy] = useState(false)
  const [inlineAskError, setInlineAskError] = useState<string | null>(null)
  const [teachingStyle, setTeachingStyleState] = useState<ExplainTeachingStyle>('balanced')
  const [teachingStyleBusy, setTeachingStyleBusy] = useState(false)
  const [teachingStyleError, setTeachingStyleError] = useState<string | null>(null)
  const [styleReplayOffer, setStyleReplayOffer] = useState<ExplainTeachingStyle | null>(null)

  const cardRef = useRef<HTMLDivElement | null>(null)
  const stagePopoverRef = useRef<HTMLDivElement | null>(null)
  const labDialogRef = useRef<HTMLDivElement | null>(null)
  const expandBtnRef = useRef<HTMLButtonElement | null>(null)
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const inlineAskInputRef = useRef<HTMLInputElement | null>(null)
  const lastAskTriggerRef = useRef<HTMLElement | null>(null)
  const inlineAskDraftSeqRef = useRef(0)
  const confirmSendLockRef = useRef(false)
  const inlineAskSendLockRef = useRef(false)
  const teachingStyleLockRef = useRef(false)
  const pendingWakeMeasureRef = useRef(false)
  const pendingLoadMeasureRef = useRef(false)
  const pendingWakeRestoreRef = useRef(false)
  const preserveBeforeEvictRef = useRef<() => void>(() => {})
  const pendingSendIsDistillRef = useRef(false)
  const sendBusyRef = useRef(sendBusy)
  sendBusyRef.current = sendBusy
  const isLabExpandedRef = useRef(isLabExpanded)
  isLabExpandedRef.current = isLabExpanded
  const subPanelStateRef = useRef({ devMenuOpen, inlineAskOpen, showSource })
  subPanelStateRef.current = { devMenuOpen, inlineAskOpen, showSource }

  const dismissLabLayer = useCallback((): void => {
    const { devMenuOpen: devOpen, inlineAskOpen: askOpen, showSource: srcOpen } = subPanelStateRef.current
    if (devOpen) {
      setDevMenuOpen(false)
      return
    }
    if (askOpen) {
      setInlineAskOpen(false)
      return
    }
    if (srcOpen) {
      setShowSource(false)
      return
    }
    setIsLabExpanded(false)
  }, [])

  const closeLab = useCallback((): void => {
    setIsLabExpanded(false)
  }, [])

  const transientReceiptTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const resetConfirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [resetConfirming, setResetConfirming] = useState(false)

  const clearResetConfirmTimer = useCallback((): void => {
    if (resetConfirmTimerRef.current !== null) {
      clearTimeout(resetConfirmTimerRef.current)
      resetConfirmTimerRef.current = null
    }
  }, [])

  const clearTransientReceiptTimer = useCallback((): void => {
    if (transientReceiptTimerRef.current !== null) {
      clearTimeout(transientReceiptTimerRef.current)
      transientReceiptTimerRef.current = null
    }
  }, [])

  const showTransientReceipt = useCallback((receiptKey: ExplainUiKey): void => {
    clearTransientReceiptTimer()
    setFooterReceipt(receiptKey)
    transientReceiptTimerRef.current = setTimeout(() => {
      transientReceiptTimerRef.current = null
      setFooterReceipt(prev => (prev === receiptKey ? null : prev))
    }, TRANSIENT_RECEIPT_MS)
  }, [clearTransientReceiptTimer])

  const latestDraftRef = useRef<{ readonly draft: string; readonly phase?: string }>({ draft: '' })
  const latestActionsRef = useRef({ inputActions, resolveConversationTarget, onReaction })
  latestActionsRef.current = { inputActions, resolveConversationTarget, onReaction }
  const srcDocThemeJsonRef = useRef('')
  const lastSyncedThemeJsonRef = useRef('')

  const slotDraft = useInput(state => state.draft)
  const slotPhase = useInput(state => state.phase)
  latestDraftRef.current = { draft: slotDraft, phase: slotPhase }

  const blockMeta = call.phase === 'result' && !call.isError ? call.meta : undefined
  const settledMeta = useMemo(
    () => (blockMeta === undefined ? null : parseExplainWidgetMeta(blockMeta)),
    [blockMeta],
  )
  const settledNameRef = useRef('')
  settledNameRef.current = settledMeta?.title ?? ''
  const activeCardRef = useRef<{ mounted: boolean; sessionId: SessionId; callId: string }>({
    mounted: true,
    sessionId,
    callId,
  })
  const pendingTeachingStyleFocusRef = useRef<{ readonly group: HTMLElement; readonly style: ExplainTeachingStyle } | null>(null)
  const teachingStyleSeqRef = useRef(0)
  activeCardRef.current.sessionId = sessionId
  activeCardRef.current.callId = callId

  useEffect(() => {
    activeCardRef.current.mounted = true
    return () => {
      activeCardRef.current.mounted = false
      clearResetConfirmTimer()
    }
  }, [clearResetConfirmTimer])

  useEffect(() => {
    if (teachingStyleBusy) return
    const pending = pendingTeachingStyleFocusRef.current
    if (pending === null) return
    pendingTeachingStyleFocusRef.current = null
    if (!pending.group.isConnected) return
    const targetButton = pending.group.querySelector<HTMLButtonElement>(
      `button[role="radio"][data-avenlo-explain-style="${pending.style}"]`,
    )
    targetButton?.focus()
  }, [teachingStyleBusy])

  useEffect(() => {
    if (getTeachingStyle === undefined) return
    const controller = new AbortController()
    void getTeachingStyle(controller.signal)
      .then((next) => {
        if (!controller.signal.aborted && activeCardRef.current.mounted && isExplainTeachingStyle(next)) {
          setTeachingStyleState(next)
        }
      })
      .catch(() => {
        // Companion teaching style degrades silently when unavailable.
      })
    return () => { controller.abort() }
  }, [getTeachingStyle, sessionId])

  const notifyDistillCleared = useCallback((targetSessionId: SessionId): void => {
    if (!pendingSendIsDistillRef.current) return
    pendingSendIsDistillRef.current = false
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent(EXPLAIN_DISTILL_GRAPH_CLEAR_EVENT, {
        detail: { sessionId: targetSessionId },
      }))
    }
  }, [])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onStyleChanged = (event: Event): void => {
      const next = extractTeachingStyleFromEventDetail((event as CustomEvent<unknown>).detail)
      if (next !== undefined) {
        setTeachingStyleState(next)
      }
    }
    window.addEventListener(EXPLAIN_TEACHING_STYLE_CHANGED_EVENT, onStyleChanged)
    return () => {
      window.removeEventListener(EXPLAIN_TEACHING_STYLE_CHANGED_EVENT, onStyleChanged)
    }
  }, [])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onDistillCleared = (event: Event): void => {
      if (!pendingSendIsDistillRef.current || sendBusyRef.current) return
      const detail = (event as CustomEvent<unknown>).detail
      const clearedSessionId = detail !== null && typeof detail === 'object' && 'sessionId' in detail
        ? Reflect.get(detail, 'sessionId')
        : undefined
      if (clearedSessionId !== sessionId) return
      pendingSendIsDistillRef.current = false
      setPendingSend(null)
      setSendError(null)
    }
    window.addEventListener(EXPLAIN_DISTILL_GRAPH_CLEAR_EVENT, onDistillCleared)
    return () => {
      window.removeEventListener(EXPLAIN_DISTILL_GRAPH_CLEAR_EVENT, onDistillCleared)
    }
  }, [sessionId])

  useEffect(() => {
    confirmSendLockRef.current = false
    inlineAskSendLockRef.current = false
    teachingStyleLockRef.current = false
    setSendBusy(false)
    setInlineAskBusy(false)
    setPendingSend(null)
    setSendError(null)
    setInlineAskError(null)
    setStyleReplayOffer(null)
    setTeachingStyleBusy(false)
    setTeachingStyleError(null)
    setLiveState(explainStateSnapshotStore.getSnapshot(`${String(sessionId)}:${callId}`)?.summary ?? '')
    clearTransientReceiptTimer()
    teachingStyleSeqRef.current += 1
    return () => {
      clearTransientReceiptTimer()
      notifyDistillCleared(sessionId)
    }
  }, [sessionId, callId, notifyDistillCleared, clearTransientReceiptTimer])

  const frameToken = `${callId}:${String(resetNonce)}`
  const resolvedTheme = useMemo(() => {
    void themeVersion
    return resolveHostExplainTheme()
  }, [themeVersion])
  const latestThemeRef = useRef(resolvedTheme)
  latestThemeRef.current = resolvedTheme

  const themePayload = useMemo(() => createExplainThemeMessage(resolvedTheme), [resolvedTheme])
  const themePayloadJson = useMemo(() => JSON.stringify(themePayload), [themePayload])

  const settledHtml = settledMeta?.html
  const srcDoc = useMemo(() => {
    if (settledHtml === undefined) return null
    const initialTheme = latestThemeRef.current
    const initialJson = JSON.stringify(createExplainThemeMessage(initialTheme))
    srcDocThemeJsonRef.current = initialJson
    lastSyncedThemeJsonRef.current = initialJson
    const innerDoc = buildExplainFrameDoc({
      html: settledHtml,
      token: frameToken,
      theme: initialTheme,
    })
    return buildExplainShellDoc({
      innerDoc,
      token: frameToken,
      colorScheme: initialTheme.colorScheme,
    })
  }, [settledHtml, frameToken])

  const postMeasureToFrame = useCallback((): void => {
    iframeRef.current?.contentWindow?.postMessage({ type: EXPLAIN_MEASURE_WIRE_KIND }, '*')
  }, [])

  const postExpandToFrame = useCallback((expanded: boolean): void => {
    iframeRef.current?.contentWindow?.postMessage({ type: EXPLAIN_EXPAND_WIRE_KIND, expanded }, '*')
  }, [])

  const handleBeforePoolEvict = useCallback((): void => {
    preserveBeforeEvictRef.current()
  }, [])

  const { inViewport, isMounted, isSlept, activateFrame } = useExplainFrameLifecycle({
    enabled: settledMeta !== null,
    pool,
    poolKey,
    sessionId,
    cardRef,
    isLabExpanded,
    onBeforeEvict: handleBeforePoolEvict,
    onEvictedCollapse: closeLab,
  })

  useEffect(() => () => {
    clearTransientReceiptTimer()
  }, [poolKey, clearTransientReceiptTimer])

  useExplainLabModal({
    isMounted,
    isLabExpanded,
    labModalTitle: settledMeta?.title ?? '',
    t,
    stagePopoverRef,
    labDialogRef,
    expandBtnRef,
    postExpandToFrame,
    postMeasureToFrame,
    dismissLabLayer,
    onCloseLab: closeLab,
  })

  useEffect(() => {
    if (!isMounted || !pendingWakeMeasureRef.current) return
    pendingWakeMeasureRef.current = false
    postMeasureToFrame()
  }, [isMounted, postMeasureToFrame])

  useEffect(() => {
    if (!inlineAskOpen) return
    inlineAskInputRef.current?.focus({ preventScroll: true })
  }, [isLabExpanded, inlineAskOpen])

  useEffect(() => {
    if (!isMounted) {
      lastSyncedThemeJsonRef.current = srcDocThemeJsonRef.current
    }
  }, [isMounted])

  useEffect(() => {
    if (settledMeta === null || !isMounted) return
    const win = iframeRef.current?.contentWindow
    if (win === null || win === undefined) return
    if (themePayloadJson === lastSyncedThemeJsonRef.current) return
    lastSyncedThemeJsonRef.current = themePayloadJson
    win.postMessage(themePayload, '*')
  }, [settledMeta, isMounted, themePayload, themePayloadJson])

  const frameBridge = useExplainFrameBridge({
    enabled: settledMeta !== null,
    isMounted,
    poolKey,
    frameToken,
    sessionId,
    callId,
    iframeRef,
    isLabExpandedRef,
    settledNameRef,
    latestDraftRef,
    latestActionsRef,
    inlineAskDraftSeqRef,
    dismissLabLayer,
    notifyDistillCleared,
    onHeightUpdate: (height, clipped) => {
      setMeasuredHeight(height)
      setOverflowClipped(clipped)
    },
    onLiveStateChange: setLiveState,
    onResetRuntimeErrors: () => { setRuntimeErrors([]) },
    onAppendRuntimeError: (error) => {
      setRuntimeErrors(prev => appendUniqueExplainRuntimeError(prev, error))
    },
    onRecentReaction: setRecentReaction,
    onPendingSend: (text) => {
      setSendError(null)
      setPendingSend(text)
    },
    onAppendInlineAsk: (text) => {
      setInlineAskError(null)
      setInlineAskOpen(true)
      setInlineAskText(prev => (prev.trim().length === 0 ? text : `${prev.trim()}\n\n${text}`))
    },
  })
  preserveBeforeEvictRef.current = frameBridge.preserveSnapshotBeforeEvict

  useEffect(() => {
    if (!isMounted || !pendingWakeRestoreRef.current) return
    const saved = frameBridge.getSnapshot()
    if (saved !== null) {
      frameBridge.restoreSnapshot(saved)
    }
  }, [frameBridge, isMounted])

  const hasSettledCard = call.phase === 'result' && !call.isError && settledMeta !== null && srcDoc !== null

  const createCurrentCardGuard = useCallback((
    startSessionId: SessionId,
    startCallId: string,
  ): (() => boolean) => () => (
    activeCardRef.current.mounted
    && activeCardRef.current.sessionId === startSessionId
    && activeCardRef.current.callId === startCallId
  ), [])

  const handleOpenLab = useCallback((): void => {
    activateFrame(true)
    setIsLabExpanded(true)
  }, [activateFrame])

  const handleResumeSlept = useCallback((): void => {
    pendingWakeMeasureRef.current = true
    pendingLoadMeasureRef.current = true
    pendingWakeRestoreRef.current = true
    activateFrame(isLabExpandedRef.current)
  }, [activateFrame])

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
    pendingLoadMeasureRef.current = false
    pendingWakeRestoreRef.current = false
    frameBridge.clearSnapshot()
    activateFrame(isLabExpandedRef.current)
    notifyDistillCleared(sessionId)
    setRuntimeErrors([])
    setMeasuredHeight(null)
    setOverflowClipped(false)
    setLiveState('')
    setRecentReaction(null)
    setStyleReplayOffer(null)
    setTeachingStyleError(null)
    setPendingSend(null)
    setSendBusy(false)
    setSendError(null)
    setInlineAskError(null)
    setResetNonce(n => n + 1)
    showTransientReceipt('receiptResetWidget')
  }, [
    resetConfirming, clearResetConfirmTimer, frameBridge, activateFrame,
    notifyDistillCleared, sessionId, showTransientReceipt,
  ])

  const handleRequestFix = useCallback((): void => {
    if (settledMeta === null) return
    notifyDistillCleared(sessionId)
    setSendError(null)
    setPendingSend(buildExplainFixPrompt(settledMeta, runtimeErrors))
  }, [notifyDistillCleared, runtimeErrors, sessionId, settledMeta])

  const handleFrameLoad = useCallback((): void => {
    const latestMsg = createExplainThemeMessage(latestThemeRef.current)
    const latestJson = JSON.stringify(latestMsg)
    if (latestJson !== lastSyncedThemeJsonRef.current) {
      lastSyncedThemeJsonRef.current = latestJson
      iframeRef.current?.contentWindow?.postMessage(latestMsg, '*')
    }
    postExpandToFrame(isLabExpandedRef.current)
    const savedSnapshot = frameBridge.getSnapshot()
    if (savedSnapshot !== null) {
      frameBridge.restoreSnapshot(savedSnapshot)
    }
    pendingWakeRestoreRef.current = false
    postMeasureToFrame()
    pendingLoadMeasureRef.current = false
  }, [frameBridge, postExpandToFrame, postMeasureToFrame])

  const writeDraftToSession = useCallback((promptText: string, suppressHostFocus: boolean): void => {
    writeExplainDraftToSession({
      promptText,
      suppressHostFocus,
      resolveConversationTarget: latestActionsRef.current.resolveConversationTarget,
      readFallbackDraft: () => latestDraftRef.current,
      setFallbackDraft: (text) => { latestActionsRef.current.inputActions.setDraft(text) },
    })
  }, [])

  const handleConfirmSend = useCallback(async (): Promise<void> => {
    if (pendingSend === null || sendBusy || confirmSendLockRef.current) return
    confirmSendLockRef.current = true
    const promptText = pendingSend
    const isStillCurrent = createCurrentCardGuard(sessionId, callId)
    setSendBusy(true)
    setSendError(null)
    try {
      await dispatchExplainPromptText({
        rawPrompt: promptText,
        t,
        sendPrompt,
        resolveConversationTarget: latestActionsRef.current.resolveConversationTarget,
        readFallbackDraft: () => latestDraftRef.current,
        setFallbackDraft: (text) => { latestActionsRef.current.inputActions.setDraft(text) },
        submitFallbackDraft: () => { latestActionsRef.current.inputActions.submit() },
        onSuccess: () => {
          setPendingSend(null)
          notifyDistillCleared(sessionId)
        },
        onError: (err) => { setSendError(err) },
        isStillCurrent,
      })
    } finally {
      confirmSendLockRef.current = false
      if (isStillCurrent()) {
        setSendBusy(false)
      }
    }
  }, [pendingSend, sendBusy, createCurrentCardGuard, sessionId, callId, t, sendPrompt, notifyDistillCleared])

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
  }, [pendingSend, sendBusy, isLabExpanded, writeDraftToSession, notifyDistillCleared, sessionId])

  const handleCancelSend = useCallback((): void => {
    if (sendBusy) return
    setPendingSend(null)
    setSendError(null)
    notifyDistillCleared(sessionId)
  }, [sendBusy, notifyDistillCleared, sessionId])

  const emitHostReaction = useCallback((kind: ExplainReactionKind): void => {
    if (settledMeta === null) return
    const now = Date.now()
    const detailText = liveState.length > 0
      ? liveState.slice(0, MAX_EXPLAIN_REACTION_DETAIL_CHARS).trim()
      : undefined
    const payload: ExplainReactionEvent = {
      sessionId,
      callId,
      title: settledMeta.title,
      kind,
      topic: deriveReactionTopic(liveState, settledMeta.title),
      ...(detailText !== undefined && detailText.length > 0 ? { detail: detailText } : {}),
      timestamp: now,
    }
    setRecentReaction(kind)
    emitExplainReactionEvent(payload, latestActionsRef.current.onReaction)
  }, [callId, liveState, sessionId, settledMeta])

  const prefillFollowUpDraft = useCallback((promptText: string, receipt: ExplainUiKey): void => {
    if (isLabExpanded) {
      setInlineAskError(null)
      setInlineAskOpen(true)
      inlineAskDraftSeqRef.current += 1
      setInlineAskText(promptText)
      setFooterReceipt(receipt)
      return
    }
    writeDraftToSession(promptText, false)
    setFooterReceipt(receipt)
  }, [isLabExpanded, writeDraftToSession])

  const handleActionAha = useCallback((): void => {
    emitHostReaction('aha')
    setFooterReceipt('receiptAha')
  }, [emitHostReaction])

  const handleActionBoundaryVariant = useCallback((): void => {
    if (settledMeta === null) return
    const variantPrompt = liveState.length > 0
      ? t('ahaBoundaryVariantWithStatePrompt', { title: settledMeta.title, state: liveState })
      : t('ahaBoundaryVariantPrompt', { title: settledMeta.title })
    prefillFollowUpDraft(variantPrompt, 'receiptBoundaryVariant')
  }, [liveState, prefillFollowUpDraft, settledMeta, t])

  const handleActionRememberBreakthrough = useCallback((): void => {
    if (settledMeta === null) return
    const rememberPrompt = liveState.length > 0
      ? t('ahaRememberBreakthroughWithStatePrompt', { title: settledMeta.title, state: liveState })
      : t('ahaRememberBreakthroughPrompt', { title: settledMeta.title })
    prefillFollowUpDraft(rememberPrompt, 'receiptRememberBreakthrough')
  }, [liveState, prefillFollowUpDraft, settledMeta, t])

  const handleActionPractice = useCallback((): void => {
    if (settledMeta === null) return
    const practicePrompt = liveState.length > 0
      ? t('practiceWithStatePrompt', { title: settledMeta.title, state: liveState })
      : t('practicePrompt', { title: settledMeta.title })
    prefillFollowUpDraft(practicePrompt, 'receiptPractice')
  }, [liveState, prefillFollowUpDraft, settledMeta, t])

  const handleReplayWithTeachingStyle = useCallback((styleLabel: string): void => {
    if (settledMeta === null) return
    const replayPrompt = liveState.length > 0
      ? t('styleReplayWithStatePrompt', { title: settledMeta.title, state: liveState, style: styleLabel })
      : t('styleReplayPrompt', { title: settledMeta.title, style: styleLabel })
    setStyleReplayOffer(null)
    prefillFollowUpDraft(replayPrompt, 'receiptStyleReplay')
  }, [liveState, prefillFollowUpDraft, settledMeta, t])

  const handleSelectTeachingStyle = useCallback((nextStyle: ExplainTeachingStyle): void => {
    if (setTeachingStyle === undefined || teachingStyleBusy || teachingStyleLockRef.current || nextStyle === teachingStyle) return
    teachingStyleLockRef.current = true
    const guardCard = createCurrentCardGuard(sessionId, callId)
    const requestSeq = teachingStyleSeqRef.current + 1
    teachingStyleSeqRef.current = requestSeq
    setTeachingStyleBusy(true)
    setTeachingStyleError(null)
    void Promise.resolve(setTeachingStyle(nextStyle))
      .then(() => {
        if (!guardCard() || teachingStyleSeqRef.current !== requestSeq) return
        setTeachingStyleState(nextStyle)
        setStyleReplayOffer(nextStyle)
        if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
          window.dispatchEvent(new CustomEvent(EXPLAIN_TEACHING_STYLE_CHANGED_EVENT, {
            detail: { style: nextStyle },
          }))
        }
      })
      .catch((error: unknown) => {
        if (!guardCard() || teachingStyleSeqRef.current !== requestSeq) return
        const reason = error instanceof Error && error.message.trim().length > 0
          ? error.message.trim()
          : t('unknownFailure')
        setTeachingStyleError(t('sendFailed', { reason }))
      })
      .finally(() => {
        if (teachingStyleSeqRef.current === requestSeq) {
          teachingStyleLockRef.current = false
        }
        if (guardCard() && teachingStyleSeqRef.current === requestSeq) {
          setTeachingStyleBusy(false)
        }
      })
  }, [callId, createCurrentCardGuard, sessionId, setTeachingStyle, t, teachingStyle, teachingStyleBusy])

  const handleActionConfused = useCallback((triggerEl?: HTMLElement | null): void => {
    if (settledMeta === null) return
    if (triggerEl !== undefined && triggerEl !== null) {
      lastAskTriggerRef.current = triggerEl
    }
    emitHostReaction('confused')
    const followUp = liveState.length > 0
      ? t('confusedWithStatePrompt', { title: settledMeta.title, state: liveState })
      : t('confusedPlainPrompt', { title: settledMeta.title })
    setInlineAskError(null)
    setInlineAskOpen(true)
    inlineAskDraftSeqRef.current += 1
    setInlineAskText(followUp)
    setFooterReceipt('receiptConfused')
  }, [emitHostReaction, liveState, settledMeta, t])

  const handleActionAskState = useCallback((triggerEl?: HTMLElement | null): void => {
    if (settledMeta === null) return
    if (triggerEl !== undefined && triggerEl !== null) {
      lastAskTriggerRef.current = triggerEl
    }
    const askPrefix = liveState.length > 0
      ? t('askWithStatePrompt', { title: settledMeta.title, state: liveState })
      : t('askPlainPrompt', { title: settledMeta.title })
    setInlineAskError(null)
    setInlineAskOpen(true)
    inlineAskDraftSeqRef.current += 1
    setInlineAskText(askPrefix)
    setFooterReceipt('receiptAsk')
  }, [liveState, settledMeta, t])

  const handleActionDistillGraph = useCallback((): void => {
    if (settledMeta === null) return
    const distillPrompt = liveState.length > 0
      ? t('distillWithStatePrompt', { title: settledMeta.title, state: liveState })
      : t('distillPlainPrompt', { title: settledMeta.title })
    pendingSendIsDistillRef.current = true
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent(EXPLAIN_DISTILL_GRAPH_EVENT, {
        detail: {
          sessionId,
          title: settledMeta.title,
          ...(liveState.length > 0 ? { state: liveState } : {}),
        },
      }))
    }
    setSendError(null)
    setPendingSend(distillPrompt)
  }, [liveState, sessionId, settledMeta, t])

  const applyQuickBreakdownPrompt = useCallback((mode: ExplainQuickBreakdownMode): void => {
    if (settledMeta === null) return
    const templateKey = resolveQuickBreakdownPromptKey(mode, liveState.length > 0)
    const nextPrompt = t(templateKey, {
      title: settledMeta.title,
      ...(liveState.length > 0 ? { state: liveState } : {}),
    })
    setInlineAskError(null)
    setInlineAskOpen(true)
    inlineAskDraftSeqRef.current += 1
    setInlineAskText(nextPrompt)
    inlineAskInputRef.current?.focus()
  }, [liveState, settledMeta, t])

  const handleInlineAskSend = useCallback(async (): Promise<void> => {
    if (inlineAskBusy || inlineAskSendLockRef.current || sanitizeFollowUpPrompt(inlineAskText) === null) return
    inlineAskSendLockRef.current = true
    const isStillCurrent = createCurrentCardGuard(sessionId, callId)
    const sentSeq = inlineAskDraftSeqRef.current
    const textToSend = inlineAskText
    setInlineAskBusy(true)
    setInlineAskError(null)
    try {
      await dispatchExplainPromptText({
        rawPrompt: textToSend,
        t,
        sendPrompt,
        resolveConversationTarget: latestActionsRef.current.resolveConversationTarget,
        readFallbackDraft: () => latestDraftRef.current,
        setFallbackDraft: (text) => { latestActionsRef.current.inputActions.setDraft(text) },
        submitFallbackDraft: () => { latestActionsRef.current.inputActions.submit() },
        onSuccess: () => {
          if (inlineAskDraftSeqRef.current === sentSeq) {
            setInlineAskText('')
            setInlineAskOpen(false)
          }
          setFooterReceipt('inlineAskSent')
        },
        onError: (err) => { setInlineAskError(err) },
        isStillCurrent,
      })
    } finally {
      inlineAskSendLockRef.current = false
      if (isStillCurrent()) {
        setInlineAskBusy(false)
      }
    }
  }, [callId, createCurrentCardGuard, inlineAskBusy, inlineAskText, sendPrompt, sessionId, t])

  const handleInlineAskPutDraft = useCallback((): void => {
    const cleaned = sanitizeFollowUpPrompt(inlineAskText)
    if (inlineAskBusy || cleaned === null) return
    writeDraftToSession(cleaned, isLabExpanded)
    setInlineAskOpen(false)
    setInlineAskError(null)
    setFooterReceipt('receiptAsk')
  }, [inlineAskBusy, inlineAskText, isLabExpanded, writeDraftToSession])

  const handleCloseInlineAsk = useCallback((): void => {
    if (inlineAskBusy) return
    setInlineAskOpen(false)
    setInlineAskError(null)
    const trigger = lastAskTriggerRef.current
    if (trigger !== null && trigger.isConnected) {
      trigger.focus({ preventScroll: true })
    }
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
  }, [inlineAskOpen, inlineAskText, liveState, settledMeta, t])

  const hasExportableHtml = useMemo(
    () => (settledMeta === null ? false : canExportExplainWidgetHtml(settledMeta.html)),
    [settledMeta],
  )

  const handleExportStandaloneHtml = useCallback((): void => {
    if (!hasExportableHtml || settledMeta === null) return
    const currentSnapshot = frameBridge.getSnapshot()
    const outcome = downloadStandaloneExplainHtml({
      title: settledMeta.title,
      html: settledMeta.html,
      theme: latestThemeRef.current,
      ...(currentSnapshot === null ? {} : { initialSnapshot: currentSnapshot }),
    })
    showTransientReceipt(outcome.status === 'downloaded' ? 'receiptExportHtml' : 'receiptExportFailed')
  }, [frameBridge, hasExportableHtml, settledMeta, showTransientReceipt])

  const handleCopyWidgetSource = useCallback(async (): Promise<void> => {
    if (!hasExportableHtml || settledMeta === null) return
    const isStillCurrent = createCurrentCardGuard(sessionId, callId)
    const outcome = await copyExplainWidgetSource(settledMeta.html)
    if (!isStillCurrent()) return
    showTransientReceipt(outcome.status === 'copied' ? 'receiptCopySource' : 'receiptCopyFailed')
  }, [callId, createCurrentCardGuard, hasExportableHtml, sessionId, settledMeta, showTransientReceipt])

  const handleSelectDevMenuItem = useCallback((id: string): void => {
    setDevMenuOpen(false)
    switch (id) {
      case 'export-html':
        handleExportStandaloneHtml()
        break
      case 'copy-source':
        void handleCopyWidgetSource()
        break
      case 'source':
        setShowSource(open => !open)
        break
      case 'inspect':
        inspect?.()
        break
    }
  }, [handleCopyWidgetSource, handleExportStandaloneHtml, inspect])

  const devMenuItems = useMemo(() => buildExplainDevMenuItems({
    t,
    hasExportableHtml,
    showSource,
    hasInspect: inspect !== undefined,
  }), [t, hasExportableHtml, showSource, inspect])

  const companionPillLabel = t(resolveCompanionPillKey(recentReaction))

  const stageThemeVars = useMemo<React.CSSProperties | undefined>(() => (isLabExpanded
    ? ({
      '--avenlo-explain-bg': themePayload.tokens['--avenlo-explain-bg'],
      '--avenlo-explain-fg': themePayload.tokens['--avenlo-explain-fg'],
      '--avenlo-explain-border': themePayload.tokens['--avenlo-explain-border'],
    } as React.CSSProperties)
    : undefined), [isLabExpanded, themePayload])

  const teachingStyleProps = useMemo<ExplainTeachingStyleSwitcherProps>(() => ({
    t,
    enabled: setTeachingStyle !== undefined,
    teachingStyle,
    teachingStyleBusy,
    onSelectStyle: handleSelectTeachingStyle,
    onQueueStyleFocus: (group, style) => {
      pendingTeachingStyleFocusRef.current = { group, style }
    },
  }), [t, setTeachingStyle, teachingStyle, teachingStyleBusy, handleSelectTeachingStyle])

  const exploreBarProps = useMemo<ExplainExploreBarProps>(() => ({
    t,
    recentReaction,
    liveState,
    footerReceipt,
    onActionAha: handleActionAha,
    onActionConfused: handleActionConfused,
    onActionAskState: handleActionAskState,
    onActionDistillGraph: handleActionDistillGraph,
    onActionPractice: handleActionPractice,
    onActionBoundaryVariant: handleActionBoundaryVariant,
    onActionRememberBreakthrough: handleActionRememberBreakthrough,
  }), [
    t, recentReaction, liveState, footerReceipt, handleActionAha, handleActionConfused,
    handleActionAskState, handleActionDistillGraph, handleActionPractice,
    handleActionBoundaryVariant, handleActionRememberBreakthrough,
  ])

  const inlineAskBarProps = useMemo<ExplainInlineAskBarProps>(() => ({
    t,
    inlineAskInputRef,
    inlineAskText,
    inlineAskBusy,
    inlineAskError,
    onApplyQuickBreakdown: applyQuickBreakdownPrompt,
    onTextChange: (value) => {
      inlineAskDraftSeqRef.current += 1
      setInlineAskText(value)
    },
    onSend: () => { void handleInlineAskSend() },
    onPutDraft: handleInlineAskPutDraft,
    onClose: handleCloseInlineAsk,
  }), [
    t, inlineAskText, inlineAskBusy, inlineAskError, applyQuickBreakdownPrompt,
    handleInlineAskSend, handleInlineAskPutDraft, handleCloseInlineAsk,
  ])

  const confirmRegionProps = useMemo<ExplainConfirmRegionProps>(() => ({
    t,
    pendingSend,
    sendBusy,
    sendError,
    onConfirmSend: () => { void handleConfirmSend() },
    onFillDraftInstead: handleFillDraftInstead,
    onCancelSend: handleCancelSend,
  }), [t, pendingSend, sendBusy, sendError, handleConfirmSend, handleFillDraftInstead, handleCancelSend])

  const toggleDevMenu = useCallback((): void => { setDevMenuOpen(open => !open) }, [])
  const closeDevMenu = useCallback((): void => { setDevMenuOpen(false) }, [])
  const dismissStyleReplay = useCallback((): void => { setStyleReplayOffer(null) }, [])
  const dismissRuntimeErrors = useCallback((): void => { setRuntimeErrors([]) }, [])
  const dismissTeachingStyleError = useCallback((): void => { setTeachingStyleError(null) }, [])

  if (!hasSettledCard) {
    return <ExplainPhaseStatusCard call={call} t={t} />
  }

  const effectiveHeight = measuredHeight ?? clampFrameHeight(settledMeta.preferredHeight ?? DEFAULT_FRAME_HEIGHT_PX)

  return (
    <div ref={cardRef} className={css.card} data-avenlo-explain-card="ready">
      <ExplainCardHeader
        t={t}
        title={settledMeta.title}
        summary={settledMeta.summary}
        teachingStyleProps={teachingStyleProps}
        expandBtnRef={expandBtnRef}
        isLabExpanded={isLabExpanded}
        onOpenLab={handleOpenLab}
        onCloseLab={closeLab}
        resetConfirming={resetConfirming}
        onReset={handleReset}
        devMenuOpen={devMenuOpen}
        onToggleDevMenu={toggleDevMenu}
        onCloseDevMenu={closeDevMenu}
        devMenuItems={devMenuItems}
        onSelectDevMenuItem={handleSelectDevMenuItem}
      />

      {teachingStyleError !== null && (
        <div className={css.runtimeErrorBar} role="alert" data-avenlo-explain-style-error="">
          <span className={css.runtimeErrorDetail} title={teachingStyleError}>
            {teachingStyleError}
          </span>
          <button
            type="button"
            className={css.iconActionBtn}
            aria-label={t('dismissError')}
            onClick={dismissTeachingStyleError}
            data-avenlo-explain-style-error-dismiss=""
          >
            ×
          </button>
        </div>
      )}

      {!isLabExpanded && (
        <ExplainStyleReplayBanner
          t={t}
          styleReplayOffer={styleReplayOffer}
          onReplayWithStyle={handleReplayWithTeachingStyle}
          onDismiss={dismissStyleReplay}
        />
      )}

      {!isLabExpanded && (
        <ExplainRuntimeErrorBanner
          t={t}
          runtimeErrors={runtimeErrors}
          onRequestFix={handleRequestFix}
          onDismissErrors={dismissRuntimeErrors}
        />
      )}

      <ExplainCardStage
        t={t}
        title={settledMeta.title}
        summary={settledMeta.summary}
        effectiveHeight={effectiveHeight}
        isMounted={isMounted}
        isSlept={isSlept}
        isLabExpanded={isLabExpanded}
        inViewport={inViewport}
        overflowClipped={overflowClipped}
        stageThemeVars={stageThemeVars}
        stagePopoverRef={stagePopoverRef}
        labDialogRef={labDialogRef}
        iframeRef={iframeRef}
        frameToken={frameToken}
        srcDoc={srcDoc}
        colorScheme={resolvedTheme.colorScheme}
        onFrameLoad={handleFrameLoad}
        onResumeSlept={handleResumeSlept}
        onOpenLab={handleOpenLab}
        teachingStyleProps={teachingStyleProps}
        recentReaction={recentReaction}
        companionPillLabel={companionPillLabel}
        hasRuntimeError={runtimeErrors.length > 0}
        onToggleCompanionAsk={handleToggleCompanionAsk}
        onRequestFix={handleRequestFix}
        resetConfirming={resetConfirming}
        onReset={handleReset}
        onCloseLab={closeLab}
        styleReplayOffer={styleReplayOffer}
        onReplayWithStyle={handleReplayWithTeachingStyle}
        onDismissStyleReplay={dismissStyleReplay}
        exploreBarProps={exploreBarProps}
        inlineAskOpen={inlineAskOpen}
        inlineAskBarProps={inlineAskBarProps}
        confirmRegionProps={confirmRegionProps}
      />

      {!isLabExpanded && <ExplainExploreBar {...exploreBarProps} />}
      {!isLabExpanded && inlineAskOpen && <ExplainInlineAskBar {...inlineAskBarProps} />}
      {!isLabExpanded && <ExplainConfirmRegion {...confirmRegionProps} />}

      {showSource && <ExplainSourcePane t={t} html={settledMeta.html} />}
    </div>
  )
})
