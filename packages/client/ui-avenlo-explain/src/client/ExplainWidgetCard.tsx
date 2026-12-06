/**
 * Sandboxed promoted Chat card (`'conversation.chat.node'`, key `'avenlo-explain'`) rendering `avenlo_explain_widget`
 * results from durable `meta`. Enforces `<iframe sandbox="allow-scripts">` (no `allow-same-origin`), strict offline CSP,
 * reference-counted singleton host theme sync and `frameToken` message routing, `ExplainFrameLruPool` keep-alive eviction,
 * single-iframe lossless fullscreen lab with Top-Layer-visible confirmation and inline quick-ask bar,
 * zero-quiz exploration footer, live state capture (`setState` + DOM fallback), and reaction broadcasts.
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import type * as React from 'react'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { IconEllipsisOutlineRegular, Menu, type MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { ToolCallViewProps } from '@deepseek-ai/dsh-client-ui-tool/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  applyPromptToSessionDraft,
  buildExplainFixPrompt,
  PromptRateGate,
  ReactionRateGate,
  sanitizeFollowUpPrompt,
  validateExplainFrameMessage,
} from './bridge.ts'
import type { ExplainComposerTarget, ExplainRuntimeError, ExplainSendResult } from './bridge.ts'
import type { ExplainChatCallStage } from './explain-definition.ts'
import css from './ExplainWidgetCard.module.css'
import {
  canExportExplainWidgetHtml,
  copyExplainWidgetSource,
  downloadStandaloneExplainHtml,
} from './export-standalone.ts'
import { explainFramePool } from './frame-pool.ts'
import type { ExplainFrameLruPool } from './frame-pool.ts'
import {
  buildExplainFrameDoc,
  buildExplainShellDoc,
  clampFrameHeight,
  createExplainThemeMessage,
  DEFAULT_FRAME_HEIGHT_PX,
  EXPLAIN_EXPAND_WIRE_KIND,
  EXPLAIN_FRAME_SANDBOX,
  EXPLAIN_MEASURE_WIRE_KIND,
  EXPLAIN_REACTION_WIRE_KIND,
  EXPLAIN_STATE_THROTTLE_MS,
  MAX_EXPLAIN_ERROR_REPORTS,
  MAX_EXPLAIN_REACTION_DETAIL_CHARS,
  MAX_EXPLAIN_REACTION_TOPIC_CHARS,
  parseExplainWidgetMeta,
  readStreamedWidgetTitle,
  resolveHostExplainTheme,
} from './frame.ts'
import type { ExplainReactionKind } from './frame.ts'
import type { ExplainUiKey, NS } from './locales.ts'

/** Viewport margin pre-mounting explanation widget iframes before scrolling into view. */
export const EXPLAIN_VIEWPORT_ROOT_MARGIN = '400px 0px'

/** Companion teaching-style preset shared with `ui-avenlo-memory`. */
export type ExplainTeachingStyle = 'balanced' | 'analogy-first' | 'hands-on-lab' | 'concise-direct'

/** Browser event emitted when a user switches the companion teaching style from an explanation card. */
export const EXPLAIN_TEACHING_STYLE_CHANGED_EVENT = 'avenlo-companion:teaching-style-changed'

/** Browser event emitted when a user requests distilling an explanation widget into the right-side graph. */
export const EXPLAIN_DISTILL_GRAPH_EVENT = 'avenlo-explain:distill-graph'

/** Browser event emitted when a pending distillation prompt is handled, dismissed, or superseded. */
export const EXPLAIN_DISTILL_GRAPH_CLEAR_EVENT = 'avenlo-explain:distill-graph-clear'

const TRANSIENT_RECEIPT_MS = 3500

const TEACHING_STYLE_OPTIONS: readonly { readonly style: ExplainTeachingStyle; readonly key: ExplainUiKey }[] = [
  { style: 'balanced', key: 'teachingStyleBalanced' },
  { style: 'analogy-first', key: 'teachingStyleAnalogy' },
  { style: 'hands-on-lab', key: 'teachingStyleHandsOn' },
  { style: 'concise-direct', key: 'teachingStyleConcise' },
]

function isExplainTeachingStyle(value: unknown): value is ExplainTeachingStyle {
  return value === 'balanced'
    || value === 'analogy-first'
    || value === 'hands-on-lab'
    || value === 'concise-direct'
}

/** Validated user exploration reaction broadcast from an `avenlo_explain_widget` card. */
export interface ExplainReactionEvent {
  /** Session owning the explanation widget card. */
  readonly sessionId: SessionId
  /** Tool call identifier of the explanation widget. */
  readonly callId: string
  /** Optional normalized widget card title. */
  readonly title?: string
  /** Semantic reaction kind (`'explored' | 'aha' | 'confused'`). */
  readonly kind: ExplainReactionKind
  /** Sanitized short topic identifier (`1..32` chars). */
  readonly topic: string
  /** Optional sanitized reaction context (`<= 160` chars). */
  readonly detail?: string
  /** Epoch millisecond timestamp when the parent card accepted the reaction. */
  readonly timestamp: number
}

/** Injected session-scoped composer resolver, prompt sender, reaction broadcaster, and optional pool override. */
export interface ExplainCardInjected {
  /** Resolve the owning Session's `conversation` composer target when available. */
  readonly resolveConversationTarget: () => ExplainComposerTarget | null
  /** Send a user-confirmed follow-up prompt directly into the owning Session when `sessions` is available. */
  readonly sendPrompt?: (text: string) => Promise<ExplainSendResult>
  /** Broadcast a validated, rate-limited user exploration reaction to decoupled listeners. */
  readonly onReaction?: (event: ExplainReactionEvent) => void
  /** Read the current companion teaching style preference when companion remote is available. */
  readonly getTeachingStyle?: (signal?: AbortSignal) => Promise<ExplainTeachingStyle | undefined>
  /** Persist a new companion teaching style preference when companion remote is available. */
  readonly setTeachingStyle?: (style: ExplainTeachingStyle, signal?: AbortSignal) => Promise<void>
  /** Optional LRU frame pool override (defaults to singleton {@link explainFramePool}). */
  readonly pool?: ExplainFrameLruPool
}

/** Keyed Chat node props passed when mounted on `'conversation.chat.node'` (`'avenlo-explain'`). */
export type ExplainChatNodeCardProps =
  PropsRuntime<'conversation.chat.node', 'avenlo-explain'>
  & PropsLocale<typeof NS>
  & InjectFace<ExplainCardInjected>

/** Direct atomic Tool view props retained for standalone component harnesses and tests. */
export type ExplainToolViewCardProps =
  ToolCallViewProps
  & PropsLocale<typeof NS>
  & InjectFace<ExplainCardInjected>

/** Complete props passed to {@link ExplainWidgetCard}. */
export type ExplainWidgetCardProps = ExplainChatNodeCardProps | ExplainToolViewCardProps

class HostThemeStoreImpl {
  private version = 0
  private readonly listeners = new Set<() => void>()
  private observer: MutationObserver | null = null
  private media: MediaQueryList | null = null

  private readonly bump = (): void => {
    this.version += 1
    for (const listener of this.listeners) {
      listener()
    }
  }

  private start(): void {
    if (typeof document !== 'undefined' && typeof MutationObserver === 'function') {
      const themeAttributeFilter = ['data-ds-dark-theme', 'data-theme', 'class', 'style']
      const obs = new MutationObserver(this.bump)
      obs.observe(document.documentElement, { attributes: true, attributeFilter: themeAttributeFilter })
      const bodyEl = document.querySelector('body')
      if (bodyEl !== null) {
        obs.observe(bodyEl, { attributes: true, attributeFilter: themeAttributeFilter })
      }
      this.observer = obs
    }
    if (typeof matchMedia === 'function') {
      const mq = matchMedia('(prefers-color-scheme: dark)')
      mq.addEventListener('change', this.bump)
      this.media = mq
    }
  }

  private stop(): void {
    this.observer?.disconnect()
    this.observer = null
    this.media?.removeEventListener('change', this.bump)
    this.media = null
  }

  /**
   * Subscribe to host theme mutations with reference-counted `MutationObserver` and `matchMedia` listeners.
   * @param listener - External store change callback.
   * @returns Cleanup callback detaching the listener and disconnecting observers when count drops to zero.
   */
  readonly subscribe = (listener: () => void): (() => void) => {
    const wasEmpty = this.listeners.size === 0
    this.listeners.add(listener)
    if (wasEmpty) {
      this.start()
    }
    let active = true
    return () => {
      if (!active) return
      active = false
      this.listeners.delete(listener)
      if (this.listeners.size === 0) {
        this.stop()
      }
    }
  }

  /**
   * Read the monotonic theme revision counter for `useSyncExternalStore`.
   * @returns Monotonic theme version integer.
   */
  readonly getSnapshot = (): number => this.version

  /**
   * Read the active subscriber count for diagnostics and tests.
   * @returns Number of mounted subscribers sharing the singleton theme observer.
   */
  subscriberCount(): number {
    return this.listeners.size
  }
}

/** Reference-counted module singleton tracking host theme attribute and `prefers-color-scheme` changes. */
export const HostThemeStore = new HostThemeStoreImpl()

class ExplainFrameMessageRouter {
  private readonly routes = new Map<string, Set<(event: MessageEvent) => void>>()
  private totalSubscribers = 0

  private readonly handleWindowMessage = (event: MessageEvent): void => {
    const rawData: unknown = event.data
    if (rawData === null || typeof rawData !== 'object' || Array.isArray(rawData)) return
    const token = 'token' in rawData && typeof rawData.token === 'string' ? rawData.token : null
    if (token === null || token.length === 0) return
    const bucket = this.routes.get(token)
    if (bucket === undefined) return
    for (const callback of [...bucket]) {
      callback(event)
    }
  }

  /**
   * Subscribe a card callback to `window` `'message'` events routed in O(1) by `frameToken`.
   * @param frameToken - Exact per-card correlation token embedded in the iframe `srcDoc`.
   * @param handler - Callback invoked only when `event.data.token === frameToken`.
   * @returns Cleanup callback removing the route and detaching the single `window` listener when empty.
   */
  subscribe(frameToken: string, handler: (event: MessageEvent) => void): () => void {
    const wasEmpty = this.totalSubscribers === 0
    let bucket = this.routes.get(frameToken)
    if (bucket === undefined) {
      bucket = new Set()
      this.routes.set(frameToken, bucket)
    }
    let active = true
    if (!bucket.has(handler)) {
      bucket.add(handler)
      this.totalSubscribers += 1
      if (wasEmpty && typeof window !== 'undefined') {
        window.addEventListener('message', this.handleWindowMessage)
      }
    }
    return () => {
      if (!active) return
      active = false
      const currentBucket = this.routes.get(frameToken)
      if (currentBucket?.delete(handler) === true) {
        this.totalSubscribers -= 1
        if (currentBucket.size === 0) {
          this.routes.delete(frameToken)
        }
        if (this.totalSubscribers === 0 && typeof window !== 'undefined') {
          window.removeEventListener('message', this.handleWindowMessage)
        }
      }
    }
  }

  /**
   * Read the active routed subscriber count for diagnostics and tests.
   * @returns Number of active `frameToken` subscriptions.
   */
  subscriberCount(): number {
    return this.totalSubscribers
  }
}

/** Reference-counted singleton routing widget `postMessage` frames by `frameToken`. */
export const explainFrameMessageRouter = new ExplainFrameMessageRouter()

function runtimeErrorDedupKey(item: ExplainRuntimeError): string {
  return `${item.sourceKind}|${item.message}|${String(item.line ?? 0)}|${String(item.col ?? 0)}`
}

function useHostThemeVersion(): number {
  return useSyncExternalStore(
    HostThemeStore.subscribe,
    HostThemeStore.getSnapshot,
    HostThemeStore.getSnapshot,
  )
}

function normalizeCardInput(props: ExplainWidgetCardProps): {
  readonly call: ExplainChatCallStage
  readonly callId: string
  readonly inspect: (() => void) | undefined
} {
  if ('node' in props) {
    const { call } = props.node.data
    const inspectCall = props.inspectCall
    return {
      call,
      callId: call.callId,
      inspect: inspectCall === undefined ? undefined : () => { inspectCall(call.callId) },
    }
  }
  if (props.phase === 'preparing') {
    return {
      call: { phase: 'preparing', callId: props.callId },
      callId: props.callId,
      inspect: props.inspect,
    }
  }
  if (props.phase === 'start') {
    return {
      call: { phase: 'start', callId: props.callId, argsRaw: props.block.argsRaw },
      callId: props.callId,
      inspect: props.inspect,
    }
  }
  return {
    call: {
      phase: 'result',
      callId: props.callId,
      ...(props.block.call?.argsRaw === undefined ? {} : { argsRaw: props.block.call.argsRaw }),
      content: props.block.content,
      isError: props.block.isError,
      ...(props.block.error === undefined ? {} : { error: props.block.error }),
      ...(props.block.meta === undefined ? {} : { meta: props.block.meta }),
    },
    callId: props.callId,
    inspect: props.inspect,
  }
}

function deriveReactionTopic(liveState: string, widgetTitle: string): string {
  const raw = liveState.length > 0 ? liveState.split('·')[0] ?? liveState : widgetTitle
  const cleaned = raw.replace(/\s+/gu, ' ').trim().slice(0, MAX_EXPLAIN_REACTION_TOPIC_CHARS).trim()
  return cleaned.length > 0 ? cleaned : widgetTitle.slice(0, MAX_EXPLAIN_REACTION_TOPIC_CHARS).trim() || 'explain'
}

/**
 * Render an `avenlo_explain_widget` call across `preparing`, `start`, and settled `result` phases.
 * @param props - Keyed Chat node or Tool view props, Session input hooks/actions, localized copy, and injected handlers.
 * @returns Sandboxed explanation widget card.
 */
export function ExplainWidgetCard(props: ExplainWidgetCardProps): React.JSX.Element {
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
  const [inViewport, setInViewport] = useState(() => typeof IntersectionObserver !== 'function')
  const [isLabExpanded, setIsLabExpanded] = useState(false)
  const [isMounted, setIsMounted] = useState(false)
  const [isSlept, setIsSlept] = useState(false)
  const [runtimeErrors, setRuntimeErrors] = useState<readonly ExplainRuntimeError[]>([])
  const [pendingSend, setPendingSend] = useState<string | null>(null)
  const [sendBusy, setSendBusy] = useState(false)
  const [sendError, setSendError] = useState<string | null>(null)
  const [liveState, setLiveState] = useState('')
  const [recentReaction, setRecentReaction] = useState<ExplainReactionKind | null>(null)
  const [footerReceipt, setFooterReceipt] = useState<ExplainUiKey | null>(null)
  const [inlineAskOpen, setInlineAskOpen] = useState(false)
  const [inlineAskText, setInlineAskText] = useState('')
  const [inlineAskBusy, setInlineAskBusy] = useState(false)
  const [inlineAskError, setInlineAskError] = useState<string | null>(null)
  const [teachingStyle, setTeachingStyleState] = useState<ExplainTeachingStyle>('balanced')
  const [teachingStyleBusy, setTeachingStyleBusy] = useState(false)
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
  const hasActivatedRef = useRef(false)
  const wasLabExpandedRef = useRef(false)
  const pendingWakeMeasureRef = useRef(false)
  const pendingLoadMeasureRef = useRef(false)
  const pendingSendIsDistillRef = useRef(false)
  const sendBusyRef = useRef(sendBusy)
  sendBusyRef.current = sendBusy
  const inViewportRef = useRef(inViewport)
  inViewportRef.current = inViewport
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

  const rateGateRef = useRef<PromptRateGate | null>(null)
  rateGateRef.current ??= new PromptRateGate()
  const reactionGateRef = useRef<ReactionRateGate | null>(null)
  reactionGateRef.current ??= new ReactionRateGate()

  const lastStateAtRef = useRef(-Infinity)
  const pendingStateValRef = useRef<string | null>(null)
  const stateTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const transientReceiptTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearTransientReceiptTimer = useCallback((): void => {
    if (transientReceiptTimerRef.current !== null) {
      clearTimeout(transientReceiptTimerRef.current)
      transientReceiptTimerRef.current = null
    }
  }, [])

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
    }
  }, [])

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
      const detail = (event as CustomEvent<unknown>).detail
      const next = detail !== null && typeof detail === 'object'
        ? ('style' in detail
          ? Reflect.get(detail, 'style')
          : 'teachingStyle' in detail
            ? Reflect.get(detail, 'teachingStyle')
            : undefined)
        : undefined
      if (isExplainTeachingStyle(next)) {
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
    clearTransientReceiptTimer()
    teachingStyleSeqRef.current += 1
    return () => {
      clearTransientReceiptTimer()
      notifyDistillCleared(sessionId)
    }
  }, [sessionId, callId, notifyDistillCleared, clearTransientReceiptTimer])

  const poolKey = `${String(sessionId)}:${callId}`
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

  const handlePoolEvict = useCallback((): void => {
    setIsMounted(false)
    setIsSlept(true)
    setIsLabExpanded(false)
  }, [])

  useEffect(() => () => {
    hasActivatedRef.current = false
    if (stateTimerRef.current !== null) {
      clearTimeout(stateTimerRef.current)
      stateTimerRef.current = null
    }
    clearTransientReceiptTimer()
    pool.release(poolKey)
  }, [pool, poolKey, clearTransientReceiptTimer])

  useEffect(() => {
    void frameToken
    rateGateRef.current = new PromptRateGate()
    reactionGateRef.current = new ReactionRateGate()
    lastStateAtRef.current = -Infinity
    pendingStateValRef.current = null
    if (stateTimerRef.current !== null) {
      clearTimeout(stateTimerRef.current)
      stateTimerRef.current = null
    }
    setRuntimeErrors([])
  }, [frameToken])

  useEffect(() => {
    if (settledMeta === null) return
    if (typeof IntersectionObserver !== 'function') {
      setInViewport(true)
      return
    }
    const target = cardRef.current
    if (target === null) return
    const observer = new IntersectionObserver(
      (entries) => {
        const latest = entries[entries.length - 1]
        if (latest !== undefined) {
          setInViewport(latest.isIntersecting)
        }
      },
      { rootMargin: EXPLAIN_VIEWPORT_ROOT_MARGIN },
    )
    observer.observe(target)
    return () => {
      observer.disconnect()
    }
  }, [settledMeta])

  useEffect(() => {
    if (settledMeta === null) return
    if (!hasActivatedRef.current) {
      if (!inViewport && !isLabExpanded) return
      hasActivatedRef.current = true
      pool.touch({
        key: poolKey,
        sessionId: String(sessionId),
        inViewport,
        pinned: isLabExpanded,
        onEvict: handlePoolEvict,
      })
      setIsSlept(false)
      setIsMounted(true)
      return
    }
    pool.syncState(poolKey, {
      inViewport,
      pinned: isLabExpanded,
      onEvict: handlePoolEvict,
    })
  }, [settledMeta, pool, poolKey, sessionId, inViewport, isLabExpanded, handlePoolEvict])

  useLayoutEffect(() => {
    if (!isLabExpanded) {
      if (wasLabExpandedRef.current) {
        wasLabExpandedRef.current = false
        expandBtnRef.current?.focus()
        postExpandToFrame(false)
        postMeasureToFrame()
      }
      return
    }
    wasLabExpandedRef.current = true
    postExpandToFrame(true)
    const stageEl = stagePopoverRef.current
    if (stageEl !== null && typeof stageEl.showPopover === 'function') {
      try {
        stageEl.setAttribute('popover', 'manual')
        stageEl.showPopover()
      } catch {
        stageEl.removeAttribute('popover')
        // Fixed-overlay CSS fallback handles environments rejecting showPopover().
      }
    }
    return () => {
      if (stageEl !== null && typeof stageEl.hidePopover === 'function') {
        try {
          stageEl.hidePopover()
        } catch {
          // Already hidden or detached.
        }
        stageEl.removeAttribute('popover')
      }
    }
  }, [isLabExpanded, postExpandToFrame, postMeasureToFrame])

  useEffect(() => {
    if (!isMounted || !pendingWakeMeasureRef.current) return
    pendingWakeMeasureRef.current = false
    postMeasureToFrame()
  }, [isMounted, postMeasureToFrame])

  useEffect(() => {
    if (!inlineAskOpen) return
    inlineAskInputRef.current?.focus({ preventScroll: true })
  }, [isLabExpanded, inlineAskOpen])

  const labModalTitle = settledMeta?.title ?? ''
  useLayoutEffect(() => {
    if (!isMounted) return
    const dialogEl = labDialogRef.current
    if (dialogEl === null) return
    if (isLabExpanded) {
      dialogEl.setAttribute('role', 'dialog')
      dialogEl.setAttribute('aria-modal', 'true')
      dialogEl.setAttribute('aria-label', t('labModalLabel', { name: labModalTitle }))
    } else {
      dialogEl.removeAttribute('role')
      dialogEl.removeAttribute('aria-modal')
      dialogEl.removeAttribute('aria-label')
    }
  }, [isLabExpanded, isMounted, labModalTitle, t])

  const isExplainImeComposing = (event: {
    readonly isComposing?: boolean
    readonly keyCode?: number
    readonly nativeEvent?: { readonly isComposing?: boolean; readonly keyCode?: number }
  }): boolean =>
    event.isComposing === true
    || event.keyCode === 229
    || event.nativeEvent?.isComposing === true
    || event.nativeEvent?.keyCode === 229

  useEffect(() => {
    if (!isMounted || !isLabExpanded || typeof window === 'undefined') return
    const stageEl = stagePopoverRef.current
    const onBackdropClick = (event: MouseEvent): void => {
      if (event.target === stageEl) {
        setIsLabExpanded(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || isExplainImeComposing(event)) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        dismissLabLayer()
        return
      }
      if (event.key === 'Tab') {
        const dialogEl = labDialogRef.current
        if (dialogEl === null) return
        const targets = Array.from(dialogEl.querySelectorAll<HTMLElement>(
          'button:not([disabled]):not([tabindex="-1"]), a[href]:not([tabindex="-1"]), input:not([disabled]):not([tabindex="-1"]), textarea:not([disabled]):not([tabindex="-1"]), select:not([disabled]):not([tabindex="-1"]), iframe:not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])',
        )).filter(element => !element.closest('[hidden]'))
        const first = targets[0]
        const last = targets[targets.length - 1]
        if (first === undefined || last === undefined) return
        const active = document.activeElement
        if (event.shiftKey) {
          if (active === first || !(active instanceof Node) || !dialogEl.contains(active)) {
            event.preventDefault()
            last.focus()
          }
        } else if (active === last || !(active instanceof Node) || !dialogEl.contains(active)) {
          event.preventDefault()
          first.focus()
        }
      }
    }
    stageEl?.addEventListener('click', onBackdropClick)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      stageEl?.removeEventListener('click', onBackdropClick)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [dismissLabLayer, isLabExpanded, isMounted])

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

  useEffect(() => {
    if (settledMeta === null || !isMounted) return
    return explainFrameMessageRouter.subscribe(frameToken, (event: MessageEvent): void => {
      const validated = validateExplainFrameMessage(
        event,
        iframeRef.current?.contentWindow,
        frameToken,
      )
      if (validated === null) return
      if (validated.kind === 'escape') {
        if (isLabExpandedRef.current) {
          dismissLabLayer()
        }
        return
      }
      if (validated.kind === 'height') {
        if (!isLabExpandedRef.current) {
          setMeasuredHeight(validated.height)
          const rawData: unknown = event.data
          const candidateHeight: unknown = typeof rawData === 'object' && rawData !== null && 'height' in rawData
            ? Reflect.get(rawData, 'height')
            : undefined
          const rawHeight = typeof candidateHeight === 'number' ? candidateHeight : validated.height
          setOverflowClipped(rawHeight > validated.height)
        }
        return
      }
      if (validated.kind === 'state') {
        const now = Date.now()
        const elapsed = now - lastStateAtRef.current
        if (elapsed >= EXPLAIN_STATE_THROTTLE_MS) {
          if (stateTimerRef.current !== null) {
            clearTimeout(stateTimerRef.current)
            stateTimerRef.current = null
          }
          pendingStateValRef.current = null
          lastStateAtRef.current = now
          setLiveState(validated.summary)
          return
        }
        pendingStateValRef.current = validated.summary
        if (stateTimerRef.current === null) {
          stateTimerRef.current = setTimeout(() => {
            stateTimerRef.current = null
            const nextState = pendingStateValRef.current
            pendingStateValRef.current = null
            if (nextState !== null) {
              lastStateAtRef.current = Date.now()
              setLiveState(nextState)
            }
          }, Math.max(0, EXPLAIN_STATE_THROTTLE_MS - elapsed))
        }
        return
      }
      if (validated.kind === 'error') {
        setRuntimeErrors((prev) => {
          if (prev.length >= MAX_EXPLAIN_ERROR_REPORTS) return prev
          const candidate: ExplainRuntimeError = {
            sourceKind: validated.sourceKind,
            message: validated.message,
            ...(validated.line === undefined ? {} : { line: validated.line }),
            ...(validated.col === undefined ? {} : { col: validated.col }),
            ...(validated.stack === undefined ? {} : { stack: validated.stack }),
          }
          const candidateKey = runtimeErrorDedupKey(candidate)
          if (prev.some(existing => runtimeErrorDedupKey(existing) === candidateKey)) {
            return prev
          }
          return [...prev, candidate]
        })
        return
      }
      if (validated.kind === 'reaction') {
        let reactionGate = reactionGateRef.current
        if (reactionGate === null) {
          reactionGate = new ReactionRateGate()
          reactionGateRef.current = reactionGate
        }
        const now = Date.now()
        if (!reactionGate.tryAcquire(validated.reactionKind, validated.topic, now)) {
          return
        }
        setRecentReaction(validated.reactionKind)
        const reactionPayload: ExplainReactionEvent = {
          sessionId,
          callId,
          ...(settledNameRef.current.length > 0 ? { title: settledNameRef.current } : {}),
          kind: validated.reactionKind,
          topic: validated.topic,
          ...(validated.detail === undefined ? {} : { detail: validated.detail }),
          timestamp: now,
        }
        const { onReaction: emitReaction } = latestActionsRef.current
        if (emitReaction !== undefined) {
          emitReaction(reactionPayload)
        } else if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
          window.dispatchEvent(new CustomEvent(EXPLAIN_REACTION_WIRE_KIND, { detail: reactionPayload }))
        }
        return
      }
      let rateGate = rateGateRef.current
      if (rateGate === null) {
        rateGate = new PromptRateGate()
        rateGateRef.current = rateGate
      }
      if (!rateGate.tryAcquire()) {
        return
      }
      if (validated.mode === 'send') {
        notifyDistillCleared(sessionId)
        setSendError(null)
        setPendingSend(validated.text)
        return
      }
      const { inputActions: actions, resolveConversationTarget: resolveTarget } = latestActionsRef.current
      if (isLabExpandedRef.current) {
        setInlineAskError(null)
        setInlineAskOpen(true)
        inlineAskDraftSeqRef.current += 1
        setInlineAskText(prev => (prev.trim().length === 0 ? validated.text : `${prev.trim()}\n\n${validated.text}`))
        return
      }
      const conversationTarget = resolveTarget()
      const targetForDraft: ExplainComposerTarget = conversationTarget === null
        ? {
          readState: () => latestDraftRef.current,
          setDraft: (text) => { actions.setDraft(text) },
        }
        : conversationTarget
      applyPromptToSessionDraft(targetForDraft, validated.text)
    })
  }, [settledMeta, isMounted, frameToken, sessionId, callId, notifyDistillCleared, dismissLabLayer])

  if (call.phase === 'preparing') {
    return (
      <div className={css.card} data-avenlo-explain-card="preparing">
        <div className={css.statusRow} role="status">{t('preparingStatus')}</div>
      </div>
    )
  }

  if (call.phase === 'start') {
    const runningName = readStreamedWidgetTitle(call.argsRaw, t('fallbackTitle'))
    return (
      <div className={css.card} data-avenlo-explain-card="running">
        <div className={css.statusRow} role="status">{t('runningStatus', { name: runningName })}</div>
      </div>
    )
  }

  if (call.isError || settledMeta === null || srcDoc === null) {
    const firstTextBlock = call.content.find(
      (item): item is { readonly type: 'text'; readonly text: string } =>
        item.type === 'text' && typeof item.text === 'string' && item.text.trim().length > 0,
    )
    const reason = firstTextBlock?.text ?? call.error?.reason ?? call.error?.code ?? t('unknownFailure')
    return (
      <div className={css.card} data-avenlo-explain-card="error">
        <div className={css.errorRow} role="alert">{t('errorStatus', { reason })}</div>
      </div>
    )
  }

  const effectiveHeight = measuredHeight ?? clampFrameHeight(settledMeta.preferredHeight ?? DEFAULT_FRAME_HEIGHT_PX)

  const activateFrame = (pinned: boolean): void => {
    hasActivatedRef.current = true
    pool.touch({
      key: poolKey,
      sessionId: String(sessionId),
      inViewport: inViewportRef.current,
      pinned,
      onEvict: handlePoolEvict,
    })
    setIsSlept(false)
    setIsMounted(true)
  }

  const handleOpenLab = (): void => {
    activateFrame(true)
    setIsLabExpanded(true)
  }

  const handleCloseLab = (): void => {
    setIsLabExpanded(false)
  }

  const handleResumeSlept = (): void => {
    pendingWakeMeasureRef.current = true
    pendingLoadMeasureRef.current = true
    activateFrame(isLabExpandedRef.current)
  }

  const handleReset = (): void => {
    pendingLoadMeasureRef.current = false
    activateFrame(isLabExpandedRef.current)
    notifyDistillCleared(sessionId)
    setRuntimeErrors([])
    setMeasuredHeight(null)
    setOverflowClipped(false)
    setLiveState('')
    clearTransientReceiptTimer()
    setFooterReceipt(null)
    setStyleReplayOffer(null)
    setPendingSend(null)
    setSendBusy(false)
    setSendError(null)
    setInlineAskError(null)
    setResetNonce(n => n + 1)
  }

  const handleRequestFix = (): void => {
    notifyDistillCleared(sessionId)
    setSendError(null)
    setPendingSend(buildExplainFixPrompt(settledMeta, runtimeErrors))
  }

  const handleFrameLoad = (): void => {
    const latestMsg = createExplainThemeMessage(latestThemeRef.current)
    const latestJson = JSON.stringify(latestMsg)
    if (latestJson !== lastSyncedThemeJsonRef.current) {
      lastSyncedThemeJsonRef.current = latestJson
      iframeRef.current?.contentWindow?.postMessage(latestMsg, '*')
    }
    postExpandToFrame(isLabExpandedRef.current)
    postMeasureToFrame()
    pendingLoadMeasureRef.current = false
  }

  const dispatchPromptText = async (
    rawPrompt: string,
    onSuccess: () => void,
    onError: (msg: string) => void,
    isStillCurrent: () => boolean,
  ): Promise<void> => {
    const cleaned = sanitizeFollowUpPrompt(rawPrompt)
    if (cleaned === null) return
    if (sendPrompt !== undefined) {
      const result = await sendPrompt(cleaned)
      if (!isStillCurrent()) return
      if (result.ok) {
        onSuccess()
        return
      }
      if (result.unavailable !== true) {
        onError(t('sendFailed', { reason: result.reason }))
        return
      }
    }
    if (!isStillCurrent()) return
    const composer = resolveConversationTarget()?.readState() ?? latestDraftRef.current
    if (composer.draft.trim() !== '' || (composer.phase !== undefined && composer.phase !== 'plain')) {
      onError(t('draftBlocksFallback'))
      return
    }
    inputActions.setDraft(cleaned)
    inputActions.submit()
    onSuccess()
  }

  const createCurrentCardGuard = (
    startSessionId: SessionId,
    startCallId: string,
  ): (() => boolean) => () => (
    activeCardRef.current.mounted
    && activeCardRef.current.sessionId === startSessionId
    && activeCardRef.current.callId === startCallId
  )

  const handleConfirmSend = async (): Promise<void> => {
    if (pendingSend === null || sendBusy || confirmSendLockRef.current) return
    confirmSendLockRef.current = true
    const promptText = pendingSend
    const isStillCurrent = createCurrentCardGuard(sessionId, callId)
    setSendBusy(true)
    setSendError(null)
    try {
      await dispatchPromptText(
        promptText,
        () => {
          setPendingSend(null)
          notifyDistillCleared(sessionId)
        },
        (err) => { setSendError(err) },
        isStillCurrent,
      )
    } finally {
      confirmSendLockRef.current = false
      if (isStillCurrent()) {
        setSendBusy(false)
      }
    }
  }

  const writeDraftToSession = (promptText: string, suppressHostFocus: boolean): void => {
    const conversationTarget = resolveConversationTarget()
    const fallbackTarget: ExplainComposerTarget = {
      readState: () => latestDraftRef.current,
      setDraft: (text) => { inputActions.setDraft(text) },
    }
    const chosen = conversationTarget ?? fallbackTarget
    const target: ExplainComposerTarget = suppressHostFocus
      ? { readState: () => chosen.readState(), setDraft: (text) => { chosen.setDraft(text) } }
      : chosen
    applyPromptToSessionDraft(target, promptText)
  }

  const handleFillDraftInstead = (): void => {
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
  }

  const handleCancelSend = (): void => {
    if (sendBusy) return
    setPendingSend(null)
    setSendError(null)
    notifyDistillCleared(sessionId)
  }

  const emitHostReaction = (kind: ExplainReactionKind): void => {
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
    if (onReaction !== undefined) {
      onReaction(payload)
    } else if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent(EXPLAIN_REACTION_WIRE_KIND, { detail: payload }))
    }
  }

  const prefillFollowUpDraft = (promptText: string, receipt: ExplainUiKey): void => {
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
  }

  const handleActionAha = (): void => {
    emitHostReaction('aha')
    setFooterReceipt('receiptAha')
  }

  const handleActionBoundaryVariant = (): void => {
    const variantPrompt = liveState.length > 0
      ? t('ahaBoundaryVariantWithStatePrompt', { title: settledMeta.title, state: liveState })
      : t('ahaBoundaryVariantPrompt', { title: settledMeta.title })
    prefillFollowUpDraft(variantPrompt, 'receiptBoundaryVariant')
  }

  const handleActionRememberBreakthrough = (): void => {
    const rememberPrompt = liveState.length > 0
      ? t('ahaRememberBreakthroughWithStatePrompt', { title: settledMeta.title, state: liveState })
      : t('ahaRememberBreakthroughPrompt', { title: settledMeta.title })
    prefillFollowUpDraft(rememberPrompt, 'receiptRememberBreakthrough')
  }

  const handleActionPractice = (): void => {
    const practicePrompt = liveState.length > 0
      ? t('practiceWithStatePrompt', { title: settledMeta.title, state: liveState })
      : t('practicePrompt', { title: settledMeta.title })
    prefillFollowUpDraft(practicePrompt, 'receiptPractice')
  }

  const handleReplayWithTeachingStyle = (styleLabel: string): void => {
    const replayPrompt = liveState.length > 0
      ? t('styleReplayWithStatePrompt', { title: settledMeta.title, state: liveState, style: styleLabel })
      : t('styleReplayPrompt', { title: settledMeta.title, style: styleLabel })
    setStyleReplayOffer(null)
    prefillFollowUpDraft(replayPrompt, 'receiptStyleReplay')
  }

  const handleSelectTeachingStyle = (nextStyle: ExplainTeachingStyle): void => {
    if (setTeachingStyle === undefined || teachingStyleBusy || teachingStyleLockRef.current || nextStyle === teachingStyle) return
    teachingStyleLockRef.current = true
    const guardCard = createCurrentCardGuard(sessionId, callId)
    const requestSeq = teachingStyleSeqRef.current + 1
    teachingStyleSeqRef.current = requestSeq
    setTeachingStyleBusy(true)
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
      .catch(() => {
        // Switching teaching style degrades silently when companion remote is unavailable.
      })
      .finally(() => {
        if (teachingStyleSeqRef.current === requestSeq) {
          teachingStyleLockRef.current = false
        }
        if (guardCard() && teachingStyleSeqRef.current === requestSeq) {
          setTeachingStyleBusy(false)
        }
      })
  }

  const handleActionConfused = (triggerEl?: HTMLElement | null): void => {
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
  }

  const handleActionAskState = (triggerEl?: HTMLElement | null): void => {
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
  }

  const handleActionDistillGraph = (): void => {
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
  }

  const applyQuickBreakdownPrompt = (mode: 'counterexample' | 'trace' | 'analogy'): void => {
    const templateKey: ExplainUiKey = mode === 'counterexample'
      ? (liveState.length > 0 ? 'quickBreakCounterexampleWithStatePrompt' : 'quickBreakCounterexamplePrompt')
      : mode === 'trace'
        ? (liveState.length > 0 ? 'quickBreakTraceWithStatePrompt' : 'quickBreakTracePrompt')
        : (liveState.length > 0 ? 'quickBreakAnalogyWithStatePrompt' : 'quickBreakAnalogyPrompt')
    const nextPrompt = t(templateKey, {
      title: settledMeta.title,
      ...(liveState.length > 0 ? { state: liveState } : {}),
    })
    setInlineAskError(null)
    setInlineAskOpen(true)
    inlineAskDraftSeqRef.current += 1
    setInlineAskText(nextPrompt)
    inlineAskInputRef.current?.focus()
  }

  const handleInlineAskSend = async (): Promise<void> => {
    if (inlineAskBusy || inlineAskSendLockRef.current || sanitizeFollowUpPrompt(inlineAskText) === null) return
    inlineAskSendLockRef.current = true
    const isStillCurrent = createCurrentCardGuard(sessionId, callId)
    const sentSeq = inlineAskDraftSeqRef.current
    const textToSend = inlineAskText
    setInlineAskBusy(true)
    setInlineAskError(null)
    try {
      await dispatchPromptText(
        textToSend,
        () => {
          if (inlineAskDraftSeqRef.current === sentSeq) {
            setInlineAskText('')
            setInlineAskOpen(false)
          }
          setFooterReceipt('inlineAskSent')
        },
        (err) => { setInlineAskError(err) },
        isStillCurrent,
      )
    } finally {
      inlineAskSendLockRef.current = false
      if (isStillCurrent()) {
        setInlineAskBusy(false)
      }
    }
  }

  const handleInlineAskPutDraft = (): void => {
    const cleaned = sanitizeFollowUpPrompt(inlineAskText)
    if (inlineAskBusy || cleaned === null) return
    writeDraftToSession(cleaned, isLabExpanded)
    setInlineAskOpen(false)
    setInlineAskError(null)
    setFooterReceipt('receiptAsk')
  }

  const handleCloseInlineAsk = (): void => {
    if (inlineAskBusy) return
    setInlineAskOpen(false)
    setInlineAskError(null)
    const trigger = lastAskTriggerRef.current
    if (trigger !== null && trigger.isConnected) {
      trigger.focus({ preventScroll: true })
    }
  }

  const hasExportableHtml = canExportExplainWidgetHtml(settledMeta.html)

  const showTransientReceipt = (receiptKey: ExplainUiKey): void => {
    clearTransientReceiptTimer()
    setFooterReceipt(receiptKey)
    transientReceiptTimerRef.current = setTimeout(() => {
      transientReceiptTimerRef.current = null
      setFooterReceipt(prev => (prev === receiptKey ? null : prev))
    }, TRANSIENT_RECEIPT_MS)
  }

  const handleExportStandaloneHtml = (): void => {
    if (!hasExportableHtml) return
    const outcome = downloadStandaloneExplainHtml({
      title: settledMeta.title,
      html: settledMeta.html,
      theme: latestThemeRef.current,
    })
    showTransientReceipt(outcome.status === 'downloaded' ? 'receiptExportHtml' : 'receiptExportFailed')
  }

  const handleCopyWidgetSource = async (): Promise<void> => {
    if (!hasExportableHtml) return
    const isStillCurrent = createCurrentCardGuard(sessionId, callId)
    const outcome = await copyExplainWidgetSource(settledMeta.html)
    if (!isStillCurrent()) return
    showTransientReceipt(outcome.status === 'copied' ? 'receiptCopySource' : 'receiptCopyFailed')
  }

  const devMenuItems: readonly MenuEntry[] = [
    {
      id: 'export-html',
      label: t('exportStandaloneHtml'),
      ...(hasExportableHtml ? {} : { disabled: true }),
    },
    {
      id: 'copy-source',
      label: t('copyWidgetSource'),
      ...(hasExportableHtml ? {} : { disabled: true }),
    },
    {
      type: 'separator',
      id: 'export-sep',
    },
    {
      id: 'source',
      label: showSource ? t('hideSource') : t('showSource'),
    },
    ...(inspect === undefined
      ? []
      : [{
        id: 'inspect',
        label: t('inspectCall'),
      }]),
  ]

  const companionPillLabel = recentReaction === 'aha'
    ? t('companionPillAha')
    : recentReaction === 'confused'
      ? t('companionPillConfused')
      : recentReaction === 'explored'
        ? t('companionPillExplored')
        : t('companionPillIdle')

  const stageThemeVars = isLabExpanded
    ? ({
      '--avenlo-explain-bg': themePayload.tokens['--avenlo-explain-bg'],
      '--avenlo-explain-fg': themePayload.tokens['--avenlo-explain-fg'],
      '--avenlo-explain-border': themePayload.tokens['--avenlo-explain-border'],
    } as React.CSSProperties)
    : undefined

  const firstRuntimeError = runtimeErrors[0]

  const renderInlineAskBar = (): React.JSX.Element => (
    <section
      className={css.inlineAskBar}
      aria-label={t('inlineAskLabel')}
      data-avenlo-explain-inline-ask=""
    >
      <div className={css.quickBreakRow} data-avenlo-explain-quick-breaks="">
        <button
          type="button"
          className={css.quickBreakChip}
          disabled={inlineAskBusy}
          data-avenlo-explain-break="counterexample"
          onClick={() => { applyQuickBreakdownPrompt('counterexample') }}
        >
          {t('quickBreakCounterexample')}
        </button>
        <button
          type="button"
          className={css.quickBreakChip}
          disabled={inlineAskBusy}
          data-avenlo-explain-break="trace"
          onClick={() => { applyQuickBreakdownPrompt('trace') }}
        >
          {t('quickBreakTrace')}
        </button>
        <button
          type="button"
          className={css.quickBreakChip}
          disabled={inlineAskBusy}
          data-avenlo-explain-break="analogy"
          onClick={() => { applyQuickBreakdownPrompt('analogy') }}
        >
          {t('quickBreakAnalogy')}
        </button>
      </div>
      <div className={css.inlineAskRow}>
        <input
          ref={inlineAskInputRef}
          type="text"
          className={css.inlineAskInput}
          value={inlineAskText}
          aria-label={t('inlineAskLabel')}
          placeholder={t('inlineAskPlaceholder')}
          disabled={inlineAskBusy}
          onChange={(ev) => {
            inlineAskDraftSeqRef.current += 1
            setInlineAskText(ev.target.value)
          }}
          onKeyDown={(ev) => {
            if (isExplainImeComposing(ev)) return
            if (ev.key === 'Escape') {
              ev.preventDefault()
              ev.stopPropagation()
              handleCloseInlineAsk()
              return
            }
            if (ev.key === 'Enter' && !ev.shiftKey) {
              ev.preventDefault()
              void handleInlineAskSend()
            }
          }}
        />
        <button
          type="button"
          className={`${css.confirmBtn} ${css.confirmBtnPrimary}`}
          disabled={inlineAskBusy || sanitizeFollowUpPrompt(inlineAskText) === null}
          onClick={() => { void handleInlineAskSend() }}
        >
          {inlineAskBusy ? t('sendingStatus') : t('confirmSend')}
        </button>
        <button
          type="button"
          className={css.confirmBtn}
          disabled={inlineAskBusy || sanitizeFollowUpPrompt(inlineAskText) === null}
          onClick={handleInlineAskPutDraft}
        >
          {t('fillDraftInstead')}
        </button>
        <button
          type="button"
          className={css.confirmBtn}
          disabled={inlineAskBusy}
          onClick={handleCloseInlineAsk}
        >
          {t('inlineAskClose')}
        </button>
      </div>
      {inlineAskError !== null && (
        <div className={css.confirmError} role="alert">{inlineAskError}</div>
      )}
    </section>
  )

  const renderConfirmRegion = (): React.JSX.Element | null => {
    if (pendingSend === null) return null
    return (
      <section className={css.confirmBar} aria-label={t('sendConfirmTitle')} data-avenlo-explain-confirm="">
        <div className={css.confirmHeader}>
          <span className={css.confirmTitle}>{t('sendConfirmTitle')}</span>
          <div className={css.confirmActions}>
            <button
              type="button"
              className={`${css.confirmBtn} ${css.confirmBtnPrimary}`}
              disabled={sendBusy}
              onClick={() => { void handleConfirmSend() }}
            >
              {sendBusy ? t('sendingStatus') : t('confirmSend')}
            </button>
            <button
              type="button"
              className={css.confirmBtn}
              disabled={sendBusy}
              onClick={handleFillDraftInstead}
            >
              {t('fillDraftInstead')}
            </button>
            <button
              type="button"
              className={css.confirmBtn}
              disabled={sendBusy}
              onClick={handleCancelSend}
            >
              {t('cancelSend')}
            </button>
          </div>
        </div>
        <div className={css.confirmPreview} title={pendingSend}>{pendingSend}</div>
        {sendError !== null && (
          <div className={css.confirmError} role="alert">{sendError}</div>
        )}
      </section>
    )
  }

  const renderExploreBar = (): React.JSX.Element => (
    <section className={css.exploreBar} aria-label={t('exploreBarLabel')} data-avenlo-explain-footer="">
      <div className={css.exploreActions}>
        <button
          type="button"
          className={css.exploreChip}
          data-avenlo-explain-action="aha"
          data-active={recentReaction === 'aha' ? 'true' : undefined}
          onClick={handleActionAha}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
            <path d="M9 18h6" />
            <path d="M10 22h4" />
            <path d="M15.09 14c.18-.98.65-1.74 1.41-2.5A4.65 4.65 0 0 0 18 8 6 6 0 0 0 6 8c0 1 .23 2.23 1.5 3.5A4.61 4.61 0 0 1 8.91 14" />
          </svg>
          {t('actionAha')}
        </button>
        <button
          type="button"
          className={css.exploreChip}
          data-avenlo-explain-action="confused"
          data-active={recentReaction === 'confused' ? 'true' : undefined}
          onClick={(ev) => { handleActionConfused(ev.currentTarget) }}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
            <circle cx="12" cy="12" r="10" />
            <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />
            <path d="M12 17h.01" />
          </svg>
          {t('actionConfused')}
        </button>
        <button
          type="button"
          className={css.exploreChip}
          data-avenlo-explain-action="ask"
          onClick={(ev) => { handleActionAskState(ev.currentTarget) }}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
            <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
          </svg>
          {t('actionAskState')}
        </button>
        <button
          type="button"
          className={css.exploreChip}
          data-avenlo-explain-action="graph"
          onClick={handleActionDistillGraph}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
            <rect x="3" y="3" width="7" height="7" rx="1.5" />
            <rect x="14" y="14" width="7" height="7" rx="1.5" />
            <path d="M10 6.5h4a2 2 0 0 1 2 2V14" />
          </svg>
          {t('actionDistillGraph')}
        </button>
        <button
          type="button"
          className={css.exploreChip}
          data-avenlo-explain-action="practice"
          onClick={handleActionPractice}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
            <path d="m14.7 6.3 3 3L8 19l-4 1 1-4Z" />
            <path d="m12.5 8.5 3 3" />
          </svg>
          {t('actionPractice')}
        </button>
      </div>
      {(liveState.length > 0 || footerReceipt !== null) && (
        <div className={css.exploreMeta}>
          {liveState.length > 0 && (
            <span className={css.liveStateChip} title={liveState} data-avenlo-explain-live-state="">
              {t('liveStateBadge', { state: liveState })}
            </span>
          )}
          {footerReceipt !== null && (
            <span className={css.receiptNote} role="status" data-avenlo-explain-receipt="">
              {t(footerReceipt)}
            </span>
          )}
          {footerReceipt === 'receiptAha' && (
            <span className={css.ahaNextActions} data-avenlo-explain-aha-next="">
              <button
                type="button"
                className={css.ahaNextBtn}
                data-avenlo-explain-aha-action="distill"
                onClick={handleActionDistillGraph}
              >
                {t('ahaNextDistillGraph')}
              </button>
              <button
                type="button"
                className={css.ahaNextBtn}
                data-avenlo-explain-aha-action="boundary"
                onClick={handleActionBoundaryVariant}
              >
                {t('ahaNextBoundaryVariant')}
              </button>
              <button
                type="button"
                className={css.ahaNextBtn}
                data-avenlo-explain-aha-action="remember"
                onClick={handleActionRememberBreakthrough}
              >
                {t('ahaNextRememberBreakthrough')}
              </button>
            </span>
          )}
        </div>
      )}
    </section>
  )

  const handleTeachingStyleKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    currentIndex: number,
  ): void => {
    if (teachingStyleBusy) return
    const total = TEACHING_STYLE_OPTIONS.length
    let nextIndex: number | null = null
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextIndex = (currentIndex + 1) % total
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextIndex = (currentIndex - 1 + total) % total
    } else if (event.key === 'Home') {
      nextIndex = 0
    } else if (event.key === 'End') {
      nextIndex = total - 1
    }
    if (nextIndex === null) return
    const nextOption = TEACHING_STYLE_OPTIONS[nextIndex]
    if (nextOption === undefined) return
    event.preventDefault()
    const group = event.currentTarget.closest<HTMLElement>('[role="radiogroup"]')
    const targetButton = group?.querySelector<HTMLButtonElement>(
      `button[role="radio"][data-avenlo-explain-style="${nextOption.style}"]`,
    )
    if (nextOption.style !== teachingStyle && group !== null) {
      pendingTeachingStyleFocusRef.current = { group, style: nextOption.style }
    }
    targetButton?.focus()
    handleSelectTeachingStyle(nextOption.style)
  }

  const renderTeachingStyleSwitcher = (): React.JSX.Element | null => {
    if (setTeachingStyle === undefined) return null
    return (
      <div
        className={css.teachingStyleGroup}
        role="radiogroup"
        aria-label={t('teachingStyleGroup')}
        data-avenlo-explain-teaching-style=""
      >
        {TEACHING_STYLE_OPTIONS.map(({ style, key }, index) => (
          <button
            key={style}
            type="button"
            role="radio"
            className={css.teachingStyleBtn}
            aria-checked={teachingStyle === style}
            tabIndex={teachingStyle === style ? 0 : -1}
            disabled={teachingStyleBusy}
            data-avenlo-explain-style={style}
            onClick={() => { handleSelectTeachingStyle(style) }}
            onKeyDown={(event) => { handleTeachingStyleKeyDown(event, index) }}
          >
            {t(key)}
          </button>
        ))}
      </div>
    )
  }

  const renderStyleReplayBanner = (): React.JSX.Element | null => {
    if (styleReplayOffer === null) return null
    const option = TEACHING_STYLE_OPTIONS.find(item => item.style === styleReplayOffer)
    if (option === undefined) return null
    const styleLabel = t(option.key)
    return (
      <div
        className={css.styleReplayBar}
        role="status"
        data-avenlo-explain-style-replay={styleReplayOffer}
      >
        <button
          type="button"
          className={css.styleReplayBtn}
          data-avenlo-explain-style-replay-action=""
          onClick={() => { handleReplayWithTeachingStyle(styleLabel) }}
        >
          {t('styleReplayAction', { style: styleLabel })}
        </button>
        <button
          type="button"
          className={css.styleReplayDismissBtn}
          aria-label={t('styleReplayDismiss')}
          data-avenlo-explain-style-replay-dismiss=""
          onClick={() => { setStyleReplayOffer(null) }}
        >
          {t('styleReplayDismiss')}
        </button>
      </div>
    )
  }

  return (
    <div ref={cardRef} className={css.card} data-avenlo-explain-card="ready">
      <div className={css.header}>
        <div className={css.titleGroup}>
          <span className={css.cardHeading}>{settledMeta.title}</span>
          {settledMeta.summary !== undefined && (
            <span className={css.cardCaption}>{settledMeta.summary}</span>
          )}
        </div>
        <div className={css.actions}>
          {renderTeachingStyleSwitcher()}
          <button
            ref={expandBtnRef}
            type="button"
            className={css.actionBtn}
            aria-expanded={isLabExpanded}
            onClick={isLabExpanded ? handleCloseLab : handleOpenLab}
            data-avenlo-explain-expand=""
          >
            {isLabExpanded ? t('collapseLab') : t('expandLab')}
          </button>
          <button
            type="button"
            className={css.actionBtn}
            onClick={handleReset}
          >
            {t('resetWidget')}
          </button>
          <Menu
            open={devMenuOpen}
            onClose={() => { setDevMenuOpen(false) }}
            align="end"
            portal
            compact
            items={devMenuItems}
            onSelect={(id) => {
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
            }}
            anchor={(
              <button
                type="button"
                className={css.iconActionBtn}
                aria-label={t('moreActions')}
                aria-haspopup="menu"
                aria-expanded={devMenuOpen}
                onClick={() => { setDevMenuOpen(open => !open) }}
                data-avenlo-explain-more=""
              >
                <IconEllipsisOutlineRegular size={14} />
              </button>
            )}
          />
        </div>
      </div>

      {!isLabExpanded && renderStyleReplayBanner()}

      {!isLabExpanded && firstRuntimeError !== undefined && (
        <div className={css.runtimeErrorBar} role="alert" data-avenlo-explain-error-banner="">
          <span className={css.runtimeErrorDetail}>
            {runtimeErrors.length > 1
              ? t('runtimeErrorBannerCount', {
                count: runtimeErrors.length,
                message: firstRuntimeError.message,
              })
              : t('runtimeErrorBanner', { message: firstRuntimeError.message })}
          </span>
          <div className={css.runtimeErrorActions}>
            <button
              type="button"
              className={css.actionBtn}
              onClick={handleRequestFix}
              data-avenlo-explain-fix=""
            >
              {t('fixWithCompanion')}
            </button>
            <button
              type="button"
              className={css.iconActionBtn}
              aria-label={t('dismissError')}
              onClick={() => { setRuntimeErrors([]) }}
              data-avenlo-explain-error-dismiss=""
            >
              ×
            </button>
          </div>
        </div>
      )}

      <div
        className={css.stageSlot}
        style={{ height: `${String(effectiveHeight)}px` }}
      >
        {isMounted ? (
          <div
            ref={stagePopoverRef}
            className={isLabExpanded ? `${css.labStage} ${css.labStageExpanded}` : css.labStage}
            style={stageThemeVars}
            data-avenlo-explain-stage={isLabExpanded ? 'expanded' : 'inline'}
          >
            <div
              ref={labDialogRef}
              className={isLabExpanded ? `${css.labDialog} ${css.labDialogExpanded}` : css.labDialog}
            >
              {isLabExpanded && (
                <div className={css.labToolbar}>
                  <div className={css.titleGroup}>
                    <span className={css.cardHeading}>{settledMeta.title}</span>
                    {settledMeta.summary !== undefined && (
                      <span className={css.cardCaption}>{settledMeta.summary}</span>
                    )}
                  </div>
                  <div className={css.actions}>
                    {renderTeachingStyleSwitcher()}
                    <button
                      type="button"
                      className={css.companionPill}
                      data-tone={recentReaction ?? 'idle'}
                      data-avenlo-explain-companion-pill={recentReaction ?? 'idle'}
                      onClick={(ev) => {
                        lastAskTriggerRef.current = ev.currentTarget
                        if (!inlineAskOpen && inlineAskText.trim().length === 0) {
                          const prefix = liveState.length > 0
                            ? t('askWithStatePrompt', { title: settledMeta.title, state: liveState })
                            : t('askPlainPrompt', { title: settledMeta.title })
                          inlineAskDraftSeqRef.current += 1
                          setInlineAskText(prefix)
                        }
                        setInlineAskError(null)
                        setInlineAskOpen(open => !open)
                      }}
                    >
                      {companionPillLabel}
                    </button>
                    {firstRuntimeError !== undefined && (
                      <button
                        type="button"
                        className={css.actionBtn}
                        onClick={handleRequestFix}
                        data-avenlo-explain-fix=""
                      >
                        {t('fixWithCompanion')}
                      </button>
                    )}
                    <button
                      type="button"
                      className={css.actionBtn}
                      onClick={handleReset}
                    >
                      {t('resetWidget')}
                    </button>
                    <button
                      type="button"
                      className={css.actionBtn}
                      onClick={handleCloseLab}
                      data-avenlo-explain-collapse=""
                    >
                      {t('collapseLab')}
                    </button>
                  </div>
                </div>
              )}
              {isLabExpanded && renderStyleReplayBanner()}
              <iframe
                key={frameToken}
                ref={iframeRef}
                className={
                  isLabExpanded
                    ? `${css.frame} ${css.frameExpanded}`
                    : !inViewport
                      ? `${css.frame} ${css.frameOffscreen}`
                      : css.frame
                }
                sandbox={EXPLAIN_FRAME_SANDBOX}
                srcDoc={srcDoc}
                onLoad={handleFrameLoad}
                style={{
                  height: isLabExpanded ? undefined : `${String(effectiveHeight)}px`,
                  colorScheme: resolvedTheme.colorScheme,
                }}
                title={t('iframeLabel', { name: settledMeta.title })}
                aria-label={t('iframeLabel', { name: settledMeta.title })}
              />
              {isLabExpanded && (
                <>
                  {renderExploreBar()}
                  {inlineAskOpen && renderInlineAskBar()}
                  {renderConfirmRegion()}
                </>
              )}
            </div>
          </div>
        ) : isSlept ? (
          <div
            className={css.sleepPlaceholder}
            style={{ height: `${String(effectiveHeight)}px` }}
            data-avenlo-explain-slept=""
          >
            <button
              type="button"
              className={css.sleepResumeBtn}
              onClick={handleResumeSlept}
            >
              {t('sleptResume')}
            </button>
          </div>
        ) : (
          <div
            className={css.frame}
            style={{ height: `${String(effectiveHeight)}px` }}
            data-avenlo-explain-placeholder=""
            aria-hidden="true"
          />
        )}
        {!isLabExpanded && overflowClipped && isMounted && (
          <div className={css.overflowFade}>
            <button
              type="button"
              className={css.overflowExpandBtn}
              onClick={handleOpenLab}
              data-avenlo-explain-overflow-expand=""
            >
              {t('expandForFullContent')}
            </button>
          </div>
        )}
      </div>

      {!isLabExpanded && renderExploreBar()}
      {!isLabExpanded && inlineAskOpen && renderInlineAskBar()}
      {!isLabExpanded && renderConfirmRegion()}

      {showSource && (
        <section aria-label={t('sourceRegionLabel')}>
          <pre className={css.sourcePane}>
            <code>{settledMeta.html}</code>
          </pre>
        </section>
      )}
    </div>
  )
}
