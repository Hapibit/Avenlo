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
import type { ExplainRuntimeError } from './bridge.ts'
import {
  appendUniqueExplainRuntimeError,
  HostThemeStore,
  normalizeCardInput,
  useExplainFrameBridge,
  useExplainFrameLifecycle,
  useExplainLabModal,
  useHostThemeVersion,
  type ExplainWidgetCardProps,
} from './explain-card-runtime.ts'
import {
  ExplainCardStage,
  ExplainConfirmRegion,
  ExplainExploreBar,
  ExplainInlineAskBar,
  ExplainPhaseStatusCard,
  ExplainSourcePane,
} from './ExplainCardBody.tsx'
import {
  ExplainCardHeader,
  ExplainRuntimeErrorBanner,
  ExplainStyleReplayBanner,
} from './ExplainCardHeader.tsx'
import { ExplainStreamingPreview } from './ExplainStreamingPreview.tsx'
import css from './ExplainWidgetCard.module.css'
import { explainFramePool } from './frame-pool.ts'
import {
  buildExplainFrameDoc,
  buildExplainShellDoc,
  clampFrameHeight,
  DEFAULT_FRAME_HEIGHT_PX,
  EXPLAIN_EXPAND_WIRE_KIND,
  EXPLAIN_MEASURE_WIRE_KIND,
  parseExplainWidgetMeta,
  type ExplainStateSnapshot,
} from './frame.ts'
import {
  extractPartialExplainArgs,
  prepareStreamingPreviewHtml,
  readPartialArgsFromPreparingBlock,
  type PartialExplainArgs,
} from './streaming-preview.ts'
import { useExplainCardActions } from './useExplainCardActions.ts'
import { useExplainTeachingStyle, type ActiveExplainCardRefValue } from './useExplainTeachingStyle.ts'

/**
 * Isolated zero-DOM subscriber mirroring composer draft/phase into a ref so keystrokes never re-render the heavy iframe card.
 */
function ExplainDraftMirror({
  useInput,
  latestDraftRef,
}: {
  readonly useInput: ExplainWidgetCardProps['useInput']
  readonly latestDraftRef: React.RefObject<{ readonly draft: string; readonly phase?: string }>
}): null {
  useInput((state) => {
    latestDraftRef.current = { draft: state.draft, phase: state.phase }
    return state.phase
  })
  return null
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
  const poolKey = `${String(sessionId)}:${callId}`

  const [resetNonce, setResetNonce] = useState(0)
  const [layoutSize, setLayoutSize] = useState<{ readonly height: number | null; readonly clipped: boolean }>({
    height: null,
    clipped: false,
  })
  const [isLabExpanded, setIsLabExpanded] = useState(false)
  const [runtimeErrors, setRuntimeErrors] = useState<readonly ExplainRuntimeError[]>([])

  const cardRef = useRef<HTMLDivElement | null>(null)
  const stagePopoverRef = useRef<HTMLDivElement | null>(null)
  const labDialogRef = useRef<HTMLDivElement | null>(null)
  const expandBtnRef = useRef<HTMLButtonElement | null>(null)
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const inlineAskDraftSeqRef = useRef(0)
  const pendingWakeMeasureRef = useRef(false)
  const pendingLoadMeasureRef = useRef(false)
  const pendingWakeRestoreRef = useRef(false)
  const preserveBeforeEvictRef = useRef<() => void>(() => {})
  const getSnapshotRef = useRef<() => ExplainStateSnapshot | null>(() => null)
  const clearSnapshotRef = useRef<() => void>(() => {})

  const latestDraftRef = useRef<{ readonly draft: string; readonly phase?: string }>({ draft: '' })
  const latestActionsRef = useRef({ inputActions, resolveConversationTarget, onReaction })
  latestActionsRef.current = { inputActions, resolveConversationTarget, onReaction }

  const activeCardRef = useRef<ActiveExplainCardRefValue>({ mounted: true, sessionId, callId })
  activeCardRef.current.sessionId = sessionId
  activeCardRef.current.callId = callId

  const blockMeta = call.phase === 'result' && !call.isError ? call.meta : undefined
  const settledMeta = useMemo(
    () => (blockMeta === undefined ? null : parseExplainWidgetMeta(blockMeta)),
    [blockMeta],
  )
  const settledNameRef = useRef('')
  settledNameRef.current = settledMeta?.title ?? ''

  const frameToken = `${callId}:${String(resetNonce)}`
  const themeBundle = useMemo(() => {
    void themeVersion
    return HostThemeStore.getSharedSnapshot(themeVersion)
  }, [themeVersion])
  const latestThemeRef = useRef(themeBundle.theme)
  latestThemeRef.current = themeBundle.theme
  const srcDocThemeJsonRef = useRef('')
  const lastSyncedThemeJsonRef = useRef('')
  const frameLoadedRef = useRef(false)

  const settledHtml = settledMeta?.html
  const srcDoc = useMemo(() => {
    if (settledHtml === undefined) return null
    const initialTheme = latestThemeRef.current
    const initialJson = themeBundle.payloadJson
    srcDocThemeJsonRef.current = initialJson
    lastSyncedThemeJsonRef.current = initialJson
    frameLoadedRef.current = false
    const innerDoc = buildExplainFrameDoc({
      html: settledHtml,
      theme: initialTheme,
    })
    return buildExplainShellDoc({
      innerDoc,
      token: frameToken,
      colorScheme: initialTheme.colorScheme,
    })
  }, [settledHtml, frameToken])

  const isLabExpandedRef = useRef(isLabExpanded)
  isLabExpandedRef.current = isLabExpanded
  const closeLab = useCallback((): void => { setIsLabExpanded(false) }, [])
  const postMeasureToFrame = useCallback((): void => {
    iframeRef.current?.contentWindow?.postMessage({ type: EXPLAIN_MEASURE_WIRE_KIND }, '*')
  }, [])
  const postExpandToFrame = useCallback((expanded: boolean): void => {
    iframeRef.current?.contentWindow?.postMessage({ type: EXPLAIN_EXPAND_WIRE_KIND, expanded }, '*')
  }, [])
  const handleBeforePoolEvict = useCallback((): void => { preserveBeforeEvictRef.current() }, [])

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

  const styleHandle = useExplainTeachingStyle({
    sessionId,
    callId,
    t,
    activeCardRef,
    getTeachingStyle,
    setTeachingStyle,
  })

  const clearRuntimeErrors = useCallback((): void => { setRuntimeErrors([]) }, [])
  const clearFrameLayout = useCallback((): void => {
    setLayoutSize(prev => (prev.height === null && !prev.clipped ? prev : { height: null, clipped: false }))
  }, [])
  const getSnapshotStable = useCallback((): ExplainStateSnapshot | null => getSnapshotRef.current(), [])
  const resetSnapshotAndFrame = useCallback((): void => {
    pendingLoadMeasureRef.current = false
    pendingWakeRestoreRef.current = false
    clearSnapshotRef.current()
    activateFrame(isLabExpandedRef.current)
    setResetNonce(n => n + 1)
  }, [activateFrame])

  const actions = useExplainCardActions({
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
    getSnapshot: getSnapshotStable,
    resetSnapshotAndFrame,
    clearTeachingStyleOnCardChange: styleHandle.resetForCardChange,
    clearTeachingStyleOnWidgetReset: styleHandle.resetForWidgetReset,
    clearRuntimeErrors,
    clearFrameLayout,
  })

  const subPanelStateRef = useRef({
    devMenuOpen: actions.devMenuOpen,
    inlineAskOpen: actions.inlineAskOpen,
    showSource: actions.showSource,
  })
  subPanelStateRef.current = {
    devMenuOpen: actions.devMenuOpen,
    inlineAskOpen: actions.inlineAskOpen,
    showSource: actions.showSource,
  }

  const dismissLabLayer = useCallback((): void => {
    const { devMenuOpen: devOpen, inlineAskOpen: askOpen, showSource: srcOpen } = subPanelStateRef.current
    if (devOpen) { actions.closeDevMenu(); return }
    if (askOpen) { actions.closeInlineAskFromEscape(); return }
    if (srcOpen) { actions.closeSource(); return }
    setIsLabExpanded(false)
  }, [actions.closeDevMenu, actions.closeInlineAskFromEscape, actions.closeSource])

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

  const handleHeightUpdate = useCallback((height: number, clipped: boolean): void => {
    setLayoutSize(prev => (prev.height === height && prev.clipped === clipped ? prev : { height, clipped }))
  }, [])
  const handleAppendRuntimeError = useCallback((error: ExplainRuntimeError): void => {
    setRuntimeErrors(prev => appendUniqueExplainRuntimeError(prev, error))
  }, [])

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
    notifyDistillCleared: actions.notifyDistillCleared,
    onHeightUpdate: handleHeightUpdate,
    onLiveStateChange: actions.setLiveStateDedup,
    onResetRuntimeErrors: clearRuntimeErrors,
    onAppendRuntimeError: handleAppendRuntimeError,
    onRecentReaction: actions.setRecentReactionDedup,
    onPendingSend: actions.onPendingSendFromBridge,
    onAppendInlineAsk: actions.onAppendInlineAskFromBridge,
  })
  preserveBeforeEvictRef.current = frameBridge.preserveSnapshotBeforeEvict
  getSnapshotRef.current = frameBridge.getSnapshot
  clearSnapshotRef.current = frameBridge.clearSnapshot

  useEffect(() => {
    activeCardRef.current.mounted = true
    return () => {
      activeCardRef.current.mounted = false
    }
  }, [])

  useEffect(() => {
    if (!isMounted) {
      frameLoadedRef.current = false
      lastSyncedThemeJsonRef.current = srcDocThemeJsonRef.current
      return
    }
    if (pendingWakeMeasureRef.current) {
      pendingWakeMeasureRef.current = false
      postMeasureToFrame()
    }
    if (pendingWakeRestoreRef.current) {
      const saved = frameBridge.getSnapshot()
      if (saved !== null) frameBridge.restoreSnapshot(saved)
    }
  }, [frameBridge, isMounted, postMeasureToFrame])

  useEffect(() => {
    if (settledMeta === null || !isMounted || !frameLoadedRef.current) return
    const win = iframeRef.current?.contentWindow
    if (win === null || win === undefined) return
    if (themeBundle.payloadJson === lastSyncedThemeJsonRef.current) return
    lastSyncedThemeJsonRef.current = themeBundle.payloadJson
    win.postMessage(themeBundle.payload, '*')
  }, [settledMeta, isMounted, themeBundle])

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

  const handleFrameLoad = useCallback((): void => {
    frameLoadedRef.current = true
    const snapshot = HostThemeStore.getSharedSnapshot(themeVersion)
    if (snapshot.payloadJson !== lastSyncedThemeJsonRef.current) {
      lastSyncedThemeJsonRef.current = snapshot.payloadJson
      iframeRef.current?.contentWindow?.postMessage(snapshot.payload, '*')
    }
    postExpandToFrame(isLabExpandedRef.current)
    const savedSnapshot = frameBridge.getSnapshot()
    if (savedSnapshot !== null) {
      frameBridge.restoreSnapshot(savedSnapshot)
    }
    pendingWakeRestoreRef.current = false
    postMeasureToFrame()
    pendingLoadMeasureRef.current = false
  }, [frameBridge, postExpandToFrame, postMeasureToFrame, themeVersion])

  const stageThemeVars = useMemo<React.CSSProperties | undefined>(() => (isLabExpanded
    ? ({
      '--avenlo-explain-bg': themeBundle.payload.tokens['--avenlo-explain-bg'],
      '--avenlo-explain-fg': themeBundle.payload.tokens['--avenlo-explain-fg'],
      '--avenlo-explain-border': themeBundle.payload.tokens['--avenlo-explain-border'],
    } as React.CSSProperties)
    : undefined), [isLabExpanded, themeBundle.payload.tokens])

  const hasSettledCard = call.phase === 'result' && !call.isError && settledMeta !== null && srcDoc !== null
  const isStreamingPhase = !hasSettledCard && (call.phase === 'preparing' || call.phase === 'start')
  const preparingArgsReader = !('node' in props) && props.phase === 'preparing' ? props.block.args : undefined
  const rawArgsPartial = useMemo<PartialExplainArgs | null>(() => {
    if (!isStreamingPhase || call.argsRaw === undefined || call.argsRaw.length === 0) return null
    return extractPartialExplainArgs(call.argsRaw)
  }, [call.argsRaw, isStreamingPhase])
  const streamingPartialArgs: PartialExplainArgs = !isStreamingPhase
    ? {}
    : rawArgsPartial ?? readPartialArgsFromPreparingBlock(preparingArgsReader)

  const streamingPreviewHtml = useMemo(() => {
    if (!isStreamingPhase || streamingPartialArgs.action === 'update') return ''
    if (streamingPartialArgs.html === undefined || streamingPartialArgs.html.length === 0) return ''
    return prepareStreamingPreviewHtml(streamingPartialArgs.html)
  }, [isStreamingPhase, streamingPartialArgs.action, streamingPartialArgs.html])

  if (!hasSettledCard) {
    if (isStreamingPhase && streamingPreviewHtml.trim().length > 0) {
      return (
        <ExplainStreamingPreview
          callId={callId}
          title={streamingPartialArgs.title}
          summary={streamingPartialArgs.summary}
          previewHtml={streamingPreviewHtml}
          themeBundle={themeBundle}
          t={t}
        />
      )
    }
    return <ExplainPhaseStatusCard call={call} partialArgs={streamingPartialArgs} t={t} />
  }

  const effectiveHeight = layoutSize.height ?? clampFrameHeight(settledMeta.preferredHeight ?? DEFAULT_FRAME_HEIGHT_PX)

  return (
    <div ref={cardRef} className={css.card} data-avenlo-explain-card="ready">
      <ExplainDraftMirror useInput={useInput} latestDraftRef={latestDraftRef} />
      <ExplainCardHeader
        t={t}
        title={settledMeta.title}
        summary={settledMeta.summary}
        teachingStyleProps={styleHandle.teachingStyleProps}
        expandBtnRef={expandBtnRef}
        isLabExpanded={isLabExpanded}
        onOpenLab={handleOpenLab}
        onCloseLab={closeLab}
        devMenuOpen={actions.devMenuOpen}
        onToggleDevMenu={actions.toggleDevMenu}
        onCloseDevMenu={actions.closeDevMenu}
        devMenuItems={actions.devMenuItems}
        onSelectDevMenuItem={actions.handleSelectDevMenuItem}
      />

      {styleHandle.teachingStyleError !== null && (
        <div className={css.runtimeErrorBar} role="alert" data-avenlo-explain-style-error="">
          <span className={css.runtimeErrorDetail} title={styleHandle.teachingStyleError}>
            {styleHandle.teachingStyleError}
          </span>
          <button
            type="button"
            className={css.iconActionBtn}
            aria-label={t('dismissError')}
            onClick={styleHandle.dismissTeachingStyleError}
            data-avenlo-explain-style-error-dismiss=""
          >
            ×
          </button>
        </div>
      )}

      {!isLabExpanded && (
        <ExplainStyleReplayBanner
          t={t}
          styleReplayOffer={styleHandle.styleReplayOffer}
          onReplayWithStyle={actions.handleReplayWithTeachingStyle}
          onDismiss={styleHandle.dismissStyleReplay}
        />
      )}

      {!isLabExpanded && (
        <ExplainRuntimeErrorBanner
          t={t}
          runtimeErrors={runtimeErrors}
          onRequestFix={actions.handleRequestFix}
          onDismissErrors={clearRuntimeErrors}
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
        overflowClipped={layoutSize.clipped}
        stageThemeVars={stageThemeVars}
        stagePopoverRef={stagePopoverRef}
        labDialogRef={labDialogRef}
        iframeRef={iframeRef}
        frameToken={frameToken}
        srcDoc={srcDoc}
        colorScheme={themeBundle.theme.colorScheme}
        onFrameLoad={handleFrameLoad}
        onResumeSlept={handleResumeSlept}
        onOpenLab={handleOpenLab}
        teachingStyleProps={styleHandle.teachingStyleProps}
        recentReaction={actions.recentReaction}
        companionPillLabel={actions.companionPillLabel}
        hasRuntimeError={runtimeErrors.length > 0}
        onToggleCompanionAsk={actions.handleToggleCompanionAsk}
        onRequestFix={actions.handleRequestFix}
        onCloseLab={closeLab}
        devMenuOpen={isLabExpanded && actions.devMenuOpen}
        onToggleDevMenu={actions.toggleDevMenu}
        onCloseDevMenu={actions.closeDevMenu}
        devMenuItems={actions.devMenuItems}
        onSelectDevMenuItem={actions.handleSelectDevMenuItem}
        styleReplayOffer={styleHandle.styleReplayOffer}
        onReplayWithStyle={actions.handleReplayWithTeachingStyle}
        onDismissStyleReplay={styleHandle.dismissStyleReplay}
        exploreBarProps={actions.exploreBarProps}
        inlineAskOpen={actions.inlineAskOpen}
        inlineAskBarProps={actions.inlineAskBarProps}
        confirmRegionProps={actions.confirmRegionProps}
      />

      {!isLabExpanded && <ExplainExploreBar {...actions.exploreBarProps} />}
      {!isLabExpanded && actions.inlineAskOpen && <ExplainInlineAskBar {...actions.inlineAskBarProps} />}
      {!isLabExpanded && <ExplainConfirmRegion {...actions.confirmRegionProps} />}

      {actions.showSource && <ExplainSourcePane t={t} html={settledMeta.html} />}
    </div>
  )
})
