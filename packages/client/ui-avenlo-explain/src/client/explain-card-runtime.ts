/** Shared runtime singletons, types, pure guards/helpers, and modal/prompt controllers for `ExplainWidgetCard`. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type * as React from 'react'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import {
  AVENLO_EXPLAIN_REACTION_EVENT,
  isImeComposing,
  pickDefined,
  type StudyReactionOutcome,
  type StudySourceRef,
} from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type { MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ToolCallViewProps } from '@deepseek-ai/dsh-client-ui-tool/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  applyPromptToSessionDraft,
  PromptRateGate,
  ReactionRateGate,
  sanitizeExplainStateSnapshot,
  sanitizeFollowUpPrompt,
  validateExplainFrameMessage,
} from './bridge.ts'
import type { ExplainComposerTarget, ExplainRuntimeError, ExplainSendResult } from './bridge.ts'
import type { ExplainChatCallStage } from './explain-definition.ts'
import type { ExplainFrameLruPool } from './frame-pool.ts'
import {
  createExplainRestoreMessage,
  EXPLAIN_STATE_THROTTLE_MS,
  isExplainRecord,
  MAX_EXPLAIN_ERROR_REPORTS,
  MAX_EXPLAIN_REACTION_TOPIC_CHARS,
} from './frame.ts'
import type { ExplainReactionKind, ExplainStateSnapshot } from './frame.ts'
import {
  ExplainFrameMessageRouter,
  explainFrameMessageRouter,
  HostThemeStore,
  HostThemeStoreImpl,
} from './explain-card-stores.ts'
import type { SharedHostThemeSnapshot } from './explain-card-stores.ts'
export {
  ExplainFrameMessageRouter,
  explainFrameMessageRouter,
  HostThemeStore,
  HostThemeStoreImpl,
}
export type { SharedHostThemeSnapshot }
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

/** Auto-clear duration in milliseconds for transient export/copy footer receipts. */
export const TRANSIENT_RECEIPT_MS = 3500

/** Quick-breakdown follow-up prompt mode supported by the inline quick-ask bar. */
export type ExplainQuickBreakdownMode = 'counterexample' | 'trace' | 'analogy'

/** Ordered companion teaching-style options and their locale keys. */
export const TEACHING_STYLE_OPTIONS: readonly { readonly style: ExplainTeachingStyle; readonly key: ExplainUiKey }[] = [
  { style: 'balanced', key: 'teachingStyleBalanced' },
  { style: 'analogy-first', key: 'teachingStyleAnalogy' },
  { style: 'hands-on-lab', key: 'teachingStyleHandsOn' },
  { style: 'concise-direct', key: 'teachingStyleConcise' },
]

/**
 * Type guard verifying whether an unknown value is a supported {@link ExplainTeachingStyle}.
 * @param value - Candidate value from remote snapshots or browser events.
 * @returns `true` when `value` matches one of the four companion teaching styles.
 */
export function isExplainTeachingStyle(value: unknown): value is ExplainTeachingStyle {
  return value === 'balanced'
    || value === 'analogy-first'
    || value === 'hands-on-lab'
    || value === 'concise-direct'
}

/** Validated user exploration reaction broadcast from an `avenlo_explain_widget` card. */
export interface ExplainReactionEvent {
  readonly sessionId: SessionId
  readonly callId: string
  readonly title?: string
  readonly kind: ExplainReactionKind
  readonly topic: string
  readonly detail?: string
  readonly outcome?: StudyReactionOutcome
  readonly errorTag?: string
  readonly conceptId?: string
  readonly escapeHatch?: boolean
  readonly sourceRef?: StudySourceRef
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
  /** Optional LRU frame pool override (defaults to singleton {@link import('./frame-pool.ts').explainFramePool}). */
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

/** Complete props passed to {@link import('./ExplainWidgetCard.tsx').ExplainWidgetCard}. */
export type ExplainWidgetCardProps = ExplainChatNodeCardProps | ExplainToolViewCardProps

/** Localized translate function signature owned by `avenloExplain`. */
export type ExplainTranslate = PropsLocale<typeof NS>['t']

/** Maximum number of widget state snapshots retained across LRU sleep cycles. */
export const MAX_EXPLAIN_STATE_SNAPSHOTS = 64

/** Bounded LRU store preserving interactive widget state snapshots across offscreen sleep and remounts. */
export class ExplainStateSnapshotStore {
  private readonly entries = new Map<string, ExplainStateSnapshot>()

  /**
   * @param maxEntries - Maximum snapshots retained in memory (default `64`).
   */
  constructor(private readonly maxEntries: number = MAX_EXPLAIN_STATE_SNAPSHOTS) {}

  /**
   * Read the most recently saved snapshot for a card key.
   * @param key - Card pool key (`${sessionId}:${callId}`).
   * @returns Cloned {@link ExplainStateSnapshot} when present, otherwise `null`.
   */
  getSnapshot(key: string): ExplainStateSnapshot | null {
    const existing = this.entries.get(key)
    if (existing === undefined) return null
    return {
      summary: existing.summary,
      ...(existing.step === undefined ? {} : { step: existing.step }),
      ...(existing.params === undefined
        ? {}
        : {
          params: typeof existing.params === 'string' ? existing.params : { ...existing.params },
        }),
      ...(existing.controls === undefined ? {} : { controls: { ...existing.controls } }),
    }
  }

  /**
   * Save or refresh a sanitized snapshot for a card key, evicting the oldest entry if over capacity.
   * @param key - Card pool key (`${sessionId}:${callId}`).
   * @param snapshot - Sanitized snapshot to retain.
   */
  setSnapshot(key: string, snapshot: ExplainStateSnapshot): void {
    const clean = sanitizeExplainStateSnapshot(snapshot)
    if (clean === null) return
    if (this.entries.has(key)) {
      this.entries.delete(key)
    }
    this.entries.set(key, clean)
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      this.entries.delete(oldestKey)
    }
  }

  /**
   * Remove a single card's retained snapshot (called on explicit user Reset).
   * @param key - Card pool key (`${sessionId}:${callId}`).
   */
  deleteSnapshot(key: string): void {
    this.entries.delete(key)
  }

  /**
   * Remove all retained snapshots (for diagnostics and isolated test resets).
   */
  clear(): void {
    this.entries.clear()
  }
}

/** Shared singleton retaining interactive widget state snapshots across sleep/wake cycles. */
export const explainStateSnapshotStore = new ExplainStateSnapshotStore()

/**
 * Compute a stable deduplication key for a captured iframe runtime error.
 * @param item - Captured runtime error entry.
 * @returns Composite source/message/location key.
 */
export function runtimeErrorDedupKey(item: ExplainRuntimeError): string {
  return `${item.sourceKind}|${item.message}|${String(item.line ?? 0)}|${String(item.col ?? 0)}`
}

/**
 * Subscribe to the singleton {@link HostThemeStore} revision counter.
 * @returns Current monotonic theme revision integer.
 */
export function useHostThemeVersion(): number {
  return useSyncExternalStore(
    HostThemeStore.subscribe,
    HostThemeStore.getSnapshot,
    HostThemeStore.getSnapshot,
  )
}

/** Clear and reset a nullable `setTimeout` ref handle. */
export function clearTimerRef(timerRef: React.RefObject<ReturnType<typeof setTimeout> | null>): void {
  if (timerRef.current !== null) {
    clearTimeout(timerRef.current)
    timerRef.current = null
  }
}

/** Composer target and fallback draft callbacks shared between {@link writeExplainDraftToSession} and {@link dispatchExplainPromptText}. */
export interface ExplainComposerDraftBindings {
  readonly resolveConversationTarget: () => ExplainComposerTarget | null
  readonly readFallbackDraft: () => { readonly draft: string; readonly phase?: string }
  readonly setFallbackDraft: (text: string) => void
  readonly submitFallbackDraft: () => void
}

/**
 * Normalize either promoted Chat node props or direct Tool view props into a unified call stage descriptor.
 * @param props - Raw {@link ExplainWidgetCardProps}.
 * @returns Unified `{ call, callId, inspect }` descriptor.
 */
export function normalizeCardInput(props: ExplainWidgetCardProps): {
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
      content: props.block.content,
      isError: props.block.isError,
      ...pickDefined({
        argsRaw: props.block.call?.argsRaw,
        error: props.block.error,
        meta: props.block.meta,
      }),
    },
    callId: props.callId,
    inspect: props.inspect,
  }
}

/**
 * Derive a compact sanitized reaction topic from live widget state or card title.
 * @param liveState - Latest captured live state summary string.
 * @param widgetTitle - Settled explanation widget title.
 * @returns Sanitized short topic string (`1..32` chars).
 */
export function deriveReactionTopic(liveState: string, widgetTitle: string): string {
  const raw = liveState.length > 0 ? liveState.split('·')[0] ?? liveState : widgetTitle
  const cleaned = raw.replace(/\s+/gu, ' ').trim().slice(0, MAX_EXPLAIN_REACTION_TOPIC_CHARS).trim()
  return cleaned.length > 0 ? cleaned : widgetTitle.slice(0, MAX_EXPLAIN_REACTION_TOPIC_CHARS).trim() || 'explain'
}

/**
 * Extract a validated {@link ExplainTeachingStyle} from a `CustomEvent` detail payload.
 * @param detail - Raw event detail value.
 * @returns Valid teaching style or `undefined`.
 */
export function extractTeachingStyleFromEventDetail(detail: unknown): ExplainTeachingStyle | undefined {
  if (detail === null || typeof detail !== 'object') return undefined
  const next = 'style' in detail
    ? Reflect.get(detail, 'style')
    : 'teachingStyle' in detail
      ? Reflect.get(detail, 'teachingStyle')
      : undefined
  return isExplainTeachingStyle(next) ? next : undefined
}

/**
 * Resolve the primary error description for a failed or malformed settled `avenlo_explain_widget` call.
 * @param call - Settled result stage call descriptor.
 * @param unknownFailure - Localized fallback message when no text or error metadata exists.
 * @returns Human-readable failure reason string.
 */
export function extractExplainErrorReason(
  call: Extract<ExplainChatCallStage, { readonly phase: 'result' }>,
  unknownFailure: string,
): string {
  const firstTextBlock = call.content.find(
    (item): item is { readonly type: 'text'; readonly text: string } =>
      item.type === 'text' && typeof item.text === 'string' && item.text.trim().length > 0,
  )
  return firstTextBlock?.text ?? call.error?.reason ?? call.error?.code ?? unknownFailure
}

/**
 * Map the latest reaction kind to its companion pill locale key.
 * @param recentReaction - Latest recorded reaction kind or `null`.
 * @returns Matching `ExplainUiKey`.
 */
export function resolveCompanionPillKey(recentReaction: ExplainReactionKind | null): ExplainUiKey {
  if (recentReaction === 'aha') return 'companionPillAha'
  if (recentReaction === 'confused') return 'companionPillConfused'
  if (recentReaction === 'explored') return 'companionPillExplored'
  return 'companionPillIdle'
}

/**
 * Resolve the localized prompt template key for a quick-breakdown chip based on live state presence.
 * @param mode - Selected breakdown mode (`counterexample`, `trace`, or `analogy`).
 * @param hasLiveState - Whether live widget state is currently populated.
 * @returns Matching `ExplainUiKey`.
 */
export function resolveQuickBreakdownPromptKey(
  mode: ExplainQuickBreakdownMode,
  hasLiveState: boolean,
): ExplainUiKey {
  if (mode === 'counterexample') {
    return hasLiveState ? 'quickBreakCounterexampleWithStatePrompt' : 'quickBreakCounterexamplePrompt'
  }
  if (mode === 'trace') {
    return hasLiveState ? 'quickBreakTraceWithStatePrompt' : 'quickBreakTracePrompt'
  }
  return hasLiveState ? 'quickBreakAnalogyWithStatePrompt' : 'quickBreakAnalogyPrompt'
}

/**
 * Build the overflow action menu entries for an explanation widget card header.
 * @param params - Locale function, export availability, source pane toggle state, and optional inspect callback.
 * @returns Ordered `MenuEntry[]` array ready for `@deepseek-ai/dsh-client-ui-primitives` `Menu`.
 */
export function buildExplainDevMenuItems(params: {
  readonly t: ExplainTranslate
  readonly hasExportableHtml: boolean
  readonly showSource: boolean
  readonly hasInspect: boolean
  readonly resetConfirming?: boolean
}): readonly MenuEntry[] {
  const { t, hasExportableHtml, showSource, hasInspect, resetConfirming = false } = params
  const items: MenuEntry[] = [
    { id: 'reset', label: resetConfirming ? t('resetWidgetConfirm') : t('resetWidget'), ...(resetConfirming ? { danger: true } : {}) },
    { type: 'separator', id: 'reset-sep' },
    { id: 'export-html', label: t('exportStandaloneHtml'), ...(hasExportableHtml ? {} : { disabled: true }) },
    { id: 'copy-source', label: t('copyWidgetSource'), ...(hasExportableHtml ? {} : { disabled: true }) },
    { type: 'separator', id: 'export-sep' },
    { id: 'source', label: showSource ? t('hideSource') : t('showSource') },
  ]
  if (hasInspect) items.push({ id: 'inspect', label: t('inspectCall') })
  return items
}

/**
 * Broadcast a validated reaction payload either through the injected callback or the `window` CustomEvent bus.
 * @param payload - Validated reaction event payload.
 * @param onReaction - Optional injected reaction handler.
 */
export function emitExplainReactionEvent(
  payload: ExplainReactionEvent,
  onReaction?: (event: ExplainReactionEvent) => void,
): void {
  if (onReaction !== undefined) {
    onReaction(payload)
  } else if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent(AVENLO_EXPLAIN_REACTION_EVENT, { detail: payload }))
  }
}

/**
 * Write a sanitized prompt into the Session composer draft, optionally suppressing host focus theft.
 * @param params - Prompt text, focus suppression flag, conversation resolver, latest draft snapshot, and slot actions.
 */
export function writeExplainDraftToSession(params: Omit<ExplainComposerDraftBindings, 'submitFallbackDraft'> & {
  readonly promptText: string
  readonly suppressHostFocus: boolean
}): void {
  const { promptText, suppressHostFocus, resolveConversationTarget, readFallbackDraft, setFallbackDraft } = params
  const conversationTarget = resolveConversationTarget()
  const fallbackTarget: ExplainComposerTarget = {
    readState: readFallbackDraft,
    setDraft: setFallbackDraft,
  }
  const chosen = conversationTarget ?? fallbackTarget
  const target: ExplainComposerTarget = suppressHostFocus
    ? { readState: () => chosen.readState(), setDraft: (text) => { chosen.setDraft(text) } }
    : chosen
  applyPromptToSessionDraft(target, promptText)
}

/**
 * Send a user-confirmed follow-up prompt via `sendPrompt` with clean fallback to the Session input composer.
 * @param params - Raw prompt, localized translator, sender/composer adapters, staleness guard, and outcome callbacks.
 */
export async function dispatchExplainPromptText(params: ExplainComposerDraftBindings & {
  readonly rawPrompt: string
  readonly t: ExplainTranslate
  readonly sendPrompt?: ((text: string) => Promise<ExplainSendResult>) | undefined
  readonly onSuccess: () => void
  readonly onError: (msg: string) => void
  readonly isStillCurrent: () => boolean
}): Promise<void> {
  const {
    rawPrompt,
    t,
    sendPrompt,
    resolveConversationTarget,
    readFallbackDraft,
    setFallbackDraft,
    submitFallbackDraft,
    onSuccess,
    onError,
    isStillCurrent,
  } = params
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
  const composer = resolveConversationTarget()?.readState() ?? readFallbackDraft()
  if (composer.draft.trim() !== '' || (composer.phase !== undefined && composer.phase !== 'plain')) {
    onError(t('draftBlocksFallback'))
    return
  }
  setFallbackDraft(cleaned)
  submitFallbackDraft()
  onSuccess()
}

/** Parameters required by {@link useExplainLabModal}. */
export interface UseExplainLabModalParams {
  readonly isMounted: boolean
  readonly isLabExpanded: boolean
  readonly labModalTitle: string
  readonly t: ExplainTranslate
  readonly stagePopoverRef: React.RefObject<HTMLDivElement | null>
  readonly labDialogRef: React.RefObject<HTMLDivElement | null>
  readonly expandBtnRef: React.RefObject<HTMLButtonElement | null>
  readonly postExpandToFrame: (expanded: boolean) => void
  readonly postMeasureToFrame: () => void
  readonly dismissLabLayer: () => void
  readonly onCloseLab: () => void
}

/**
 * Manage the Top-Layer manual popover promotion, dialog ARIA attributes, backdrop dismissal,
 * `Escape` layer unwinding, focus restoration, and `Tab` focus trap for the fullscreen lab modal.
 * @param params - Modal visibility state, stage/dialog/button refs, and iframe/dismiss callbacks.
 */
export function useExplainLabModal(params: UseExplainLabModalParams): void {
  const {
    isMounted,
    isLabExpanded,
    labModalTitle,
    t,
    stagePopoverRef,
    labDialogRef,
    expandBtnRef,
    postExpandToFrame,
    postMeasureToFrame,
    dismissLabLayer,
    onCloseLab,
  } = params
  const wasLabExpandedRef = useRef(false)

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
        } catch (error) {
          // Fixed-overlay CSS environments or already-hidden popovers throw InvalidStateError/DOMException.
          if (!(error instanceof DOMException)) {
            console.debug('[ui-avenlo-explain] hidePopover cleanup failed:', error)
          }
        }
        stageEl.removeAttribute('popover')
      }
    }
  }, [expandBtnRef, isLabExpanded, postExpandToFrame, postMeasureToFrame, stagePopoverRef])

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
  }, [isLabExpanded, isMounted, labDialogRef, labModalTitle, t])

  useEffect(() => {
    if (!isMounted || !isLabExpanded || typeof window === 'undefined') return
    const stageEl = stagePopoverRef.current
    const onBackdropClick = (event: MouseEvent): void => {
      if (event.target === stageEl) {
        onCloseLab()
      }
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || isImeComposing(event)) return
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
  }, [dismissLabLayer, isLabExpanded, isMounted, labDialogRef, onCloseLab, stagePopoverRef])
}

/** Parameters required by {@link useExplainFrameLifecycle}. */
export interface UseExplainFrameLifecycleParams {
  readonly enabled: boolean
  readonly pool: ExplainFrameLruPool
  readonly poolKey: string
  readonly sessionId: SessionId
  readonly cardRef: React.RefObject<HTMLDivElement | null>
  readonly isLabExpanded: boolean
  readonly onBeforeEvict?: () => void
  readonly onEvictedCollapse: () => void
}

/** Viewport observation, LRU frame pool activation, and sleep state returned by {@link useExplainFrameLifecycle}. */
export interface ExplainFrameLifecycleState {
  readonly inViewport: boolean
  readonly isMounted: boolean
  readonly isSlept: boolean
  readonly activateFrame: (pinned: boolean) => void
}

/**
 * Observe card viewport visibility (`IntersectionObserver`) and synchronize active/pinned state with {@link ExplainFrameLruPool}.
 * @param params - Pool instance, keys, card container ref, fullscreen flag, and eviction callback.
 * @returns Viewport/mount/sleep flags and an imperative `activateFrame` helper.
 */
export function useExplainFrameLifecycle(params: UseExplainFrameLifecycleParams): ExplainFrameLifecycleState {
  const {
    enabled,
    pool,
    poolKey,
    sessionId,
    cardRef,
    isLabExpanded,
    onBeforeEvict,
    onEvictedCollapse,
  } = params
  const [inViewport, setInViewport] = useState(() => typeof IntersectionObserver !== 'function')
  const [isMounted, setIsMounted] = useState(false)
  const [isSlept, setIsSlept] = useState(false)
  const hasActivatedRef = useRef(false)
  const inViewportRef = useRef(inViewport)
  inViewportRef.current = inViewport
  const onBeforeEvictRef = useRef(onBeforeEvict)
  onBeforeEvictRef.current = onBeforeEvict

  const handlePoolEvict = useCallback((): void => {
    onBeforeEvictRef.current?.()
    setIsMounted(false)
    setIsSlept(true)
    onEvictedCollapse()
  }, [onEvictedCollapse])

  useEffect(() => () => {
    hasActivatedRef.current = false
    pool.release(poolKey)
  }, [pool, poolKey])

  useEffect(() => {
    if (!enabled) return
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
  }, [cardRef, enabled])

  const touchAndMount = useCallback((pinned: boolean, syncInViewport: boolean): void => {
    hasActivatedRef.current = true
    pool.touch({
      key: poolKey,
      sessionId: String(sessionId),
      inViewport: syncInViewport,
      pinned,
      onEvict: handlePoolEvict,
    })
    setIsSlept(false)
    setIsMounted(true)
  }, [handlePoolEvict, pool, poolKey, sessionId])

  useEffect(() => {
    if (!enabled) return
    if (!hasActivatedRef.current) {
      if (!inViewport && !isLabExpanded) return
      touchAndMount(isLabExpanded, inViewport)
      return
    }
    pool.syncState(poolKey, {
      inViewport,
      pinned: isLabExpanded,
      onEvict: handlePoolEvict,
    })
  }, [enabled, pool, poolKey, inViewport, isLabExpanded, handlePoolEvict, touchAndMount])

  const activateFrame = useCallback((pinned: boolean): void => {
    touchAndMount(pinned, inViewportRef.current)
  }, [touchAndMount])

  return {
    inViewport,
    isMounted,
    isSlept,
    activateFrame,
  }
}

/** Parameters required by {@link useExplainFrameBridge}. */
export interface UseExplainFrameBridgeParams {
  readonly enabled: boolean
  readonly isMounted: boolean
  readonly poolKey: string
  readonly frameToken: string
  readonly sessionId: SessionId
  readonly callId: string
  readonly iframeRef: React.RefObject<HTMLIFrameElement | null>
  readonly isLabExpandedRef: React.RefObject<boolean>
  readonly settledNameRef: React.RefObject<string>
  readonly latestDraftRef: React.RefObject<{ readonly draft: string; readonly phase?: string }>
  readonly latestActionsRef: React.RefObject<{
    readonly inputActions: { readonly setDraft: (text: string) => void }
    readonly resolveConversationTarget: () => ExplainComposerTarget | null
    readonly onReaction?: ((event: ExplainReactionEvent) => void) | undefined
  }>
  readonly inlineAskDraftSeqRef: React.RefObject<number>
  readonly dismissLabLayer: () => void
  readonly notifyDistillCleared: (targetSessionId: SessionId) => void
  readonly onHeightUpdate: (height: number, overflowClipped: boolean) => void
  readonly onLiveStateChange: (summary: string) => void
  readonly onResetRuntimeErrors: () => void
  readonly onAppendRuntimeError: (error: ExplainRuntimeError) => void
  readonly onRecentReaction: (kind: ExplainReactionKind) => void
  readonly onPendingSend: (text: string) => void
  readonly onAppendInlineAsk: (text: string) => void
  readonly snapshotStore?: ExplainStateSnapshotStore
}

/** Imperative snapshot access and restoration handle returned by {@link useExplainFrameBridge}. */
export interface ExplainFrameBridgeHandle {
  /** Read the most recent captured widget state snapshot for this card, or `null` when none exists. */
  readonly getSnapshot: () => ExplainStateSnapshot | null
  /** Push a state snapshot into the active widget iframe via `avenlo-explain:restore`. */
  readonly restoreSnapshot: (snapshot?: ExplainStateSnapshot | null) => boolean
  /** Flush pending throttled state updates and preserve the latest snapshot before sleep eviction. */
  readonly preserveSnapshotBeforeEvict: () => void
  /** Clear any retained snapshot for this card (used on explicit user Reset). */
  readonly clearSnapshot: () => void
}

/**
 * Subscribe to `frameToken`-routed iframe messages, enforcing rate gates, throttled live-state updates,
 * snapshot capture/restoration across sleep eviction, deduplicated runtime error capture, escape dismissal, and draft/send routing.
 * @param params - Active frame metadata, refs, and state update callbacks.
 * @returns Snapshot inspection and restoration handle ({@link ExplainFrameBridgeHandle}).
 */
export function useExplainFrameBridge(params: UseExplainFrameBridgeParams): ExplainFrameBridgeHandle {
  const {
    enabled,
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
    onHeightUpdate,
    onLiveStateChange,
    onResetRuntimeErrors,
    onAppendRuntimeError,
    onRecentReaction,
    onPendingSend,
    onAppendInlineAsk,
    snapshotStore = explainStateSnapshotStore,
  } = params
  const rateGateRef = useRef<PromptRateGate | null>(null)
  rateGateRef.current ??= new PromptRateGate()
  const reactionGateRef = useRef<ReactionRateGate | null>(null)
  reactionGateRef.current ??= new ReactionRateGate()
  const lastStateAtRef = useRef(-Infinity)
  const pendingStateValRef = useRef<string | null>(null)
  const stateTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const latestSnapshotRef = useRef<ExplainStateSnapshot | null>(snapshotStore.getSnapshot(poolKey))
  const snapshotPoolKeyRef = useRef(poolKey)
  if (snapshotPoolKeyRef.current !== poolKey) {
    snapshotPoolKeyRef.current = poolKey
    latestSnapshotRef.current = snapshotStore.getSnapshot(poolKey)
  }

  const callbacksRef = useRef({
    onHeightUpdate,
    onLiveStateChange,
    onResetRuntimeErrors,
    onAppendRuntimeError,
    onRecentReaction,
    onPendingSend,
    onAppendInlineAsk,
  })
  callbacksRef.current = {
    onHeightUpdate,
    onLiveStateChange,
    onResetRuntimeErrors,
    onAppendRuntimeError,
    onRecentReaction,
    onPendingSend,
    onAppendInlineAsk,
  }

  useEffect(() => () => {
    clearTimerRef(stateTimerRef)
  }, [poolKey])

  useEffect(() => {
    void frameToken
    rateGateRef.current = new PromptRateGate()
    reactionGateRef.current = new ReactionRateGate()
    lastStateAtRef.current = -Infinity
    pendingStateValRef.current = null
    clearTimerRef(stateTimerRef)
    callbacksRef.current.onResetRuntimeErrors()
  }, [frameToken])

  useEffect(() => {
    if (!enabled || !isMounted) return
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
          const rawHeight = isExplainRecord(event.data) && typeof event.data.height === 'number'
            ? event.data.height
            : validated.height
          callbacksRef.current.onHeightUpdate(validated.height, rawHeight > validated.height)
        }
        return
      }
      if (validated.kind === 'state') {
        const capturedSnapshot: ExplainStateSnapshot = validated.snapshot ?? { summary: validated.summary }
        latestSnapshotRef.current = capturedSnapshot
        snapshotStore.setSnapshot(poolKey, capturedSnapshot)
        const now = Date.now()
        const elapsed = now - lastStateAtRef.current
        if (elapsed >= EXPLAIN_STATE_THROTTLE_MS) {
          clearTimerRef(stateTimerRef)
          pendingStateValRef.current = null
          lastStateAtRef.current = now
          callbacksRef.current.onLiveStateChange(validated.summary)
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
              callbacksRef.current.onLiveStateChange(nextState)
            }
          }, Math.max(0, EXPLAIN_STATE_THROTTLE_MS - elapsed))
        }
        return
      }
      if (validated.kind === 'error') {
        const candidate: ExplainRuntimeError = {
          sourceKind: validated.sourceKind,
          message: validated.message,
          ...pickDefined({
            line: validated.line,
            col: validated.col,
            stack: validated.stack,
          }),
        }
        callbacksRef.current.onAppendRuntimeError(candidate)
        return
      }
      if (validated.kind === 'reaction') {
        reactionGateRef.current ??= new ReactionRateGate()
        const now = Date.now()
        if (!reactionGateRef.current.tryAcquire(validated.reactionKind, validated.topic, now)) {
          return
        }
        callbacksRef.current.onRecentReaction(validated.reactionKind)
        const reactionPayload: ExplainReactionEvent = {
          sessionId,
          callId,
          kind: validated.reactionKind,
          topic: validated.topic,
          timestamp: now,
          ...pickDefined({
            title: settledNameRef.current.length > 0 ? settledNameRef.current : undefined,
            detail: validated.detail,
            outcome: validated.outcome,
            errorTag: validated.errorTag,
            conceptId: validated.conceptId,
            escapeHatch: validated.escapeHatch,
            sourceRef: validated.sourceRef,
          }),
        }
        emitExplainReactionEvent(reactionPayload, latestActionsRef.current.onReaction)
        return
      }
      rateGateRef.current ??= new PromptRateGate()
      if (!rateGateRef.current.tryAcquire()) {
        return
      }
      if (validated.mode === 'send') {
        notifyDistillCleared(sessionId)
        callbacksRef.current.onPendingSend(validated.text)
        return
      }
      const { inputActions: actions, resolveConversationTarget: resolveTarget } = latestActionsRef.current
      if (isLabExpandedRef.current) {
        inlineAskDraftSeqRef.current += 1
        callbacksRef.current.onAppendInlineAsk(validated.text)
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
  }, [
    callId,
    dismissLabLayer,
    enabled,
    frameToken,
    iframeRef,
    inlineAskDraftSeqRef,
    isLabExpandedRef,
    isMounted,
    latestActionsRef,
    latestDraftRef,
    notifyDistillCleared,
    poolKey,
    sessionId,
    settledNameRef,
    snapshotStore,
  ])

  const getSnapshot = useCallback((): ExplainStateSnapshot | null => {
    const current = latestSnapshotRef.current ?? snapshotStore.getSnapshot(poolKey)
    if (current === null) return null
    return sanitizeExplainStateSnapshot(current)
  }, [poolKey, snapshotStore])

  const restoreSnapshot = useCallback((snapshot?: ExplainStateSnapshot | null): boolean => {
    const candidate = snapshot === undefined ? getSnapshot() : snapshot
    if (candidate === null) return false
    const clean = sanitizeExplainStateSnapshot(candidate)
    if (clean === null) return false
    latestSnapshotRef.current = clean
    snapshotStore.setSnapshot(poolKey, clean)
    if (clean.summary.length > 0) {
      callbacksRef.current.onLiveStateChange(clean.summary)
    }
    const targetWindow = iframeRef.current?.contentWindow
    if (targetWindow === null || targetWindow === undefined) {
      return false
    }
    targetWindow.postMessage(createExplainRestoreMessage(clean), '*')
    return true
  }, [getSnapshot, iframeRef, poolKey, snapshotStore])

  const preserveSnapshotBeforeEvict = useCallback((): void => {
    clearTimerRef(stateTimerRef)
    const pendingSummary = pendingStateValRef.current
    pendingStateValRef.current = null
    if (pendingSummary !== null) {
      lastStateAtRef.current = Date.now()
      callbacksRef.current.onLiveStateChange(pendingSummary)
    }
    const snap = latestSnapshotRef.current ?? (pendingSummary !== null ? { summary: pendingSummary } : null)
    if (snap !== null) {
      latestSnapshotRef.current = snap
      snapshotStore.setSnapshot(poolKey, snap)
    }
  }, [poolKey, snapshotStore])

  const clearSnapshot = useCallback((): void => {
    clearTimerRef(stateTimerRef)
    pendingStateValRef.current = null
    latestSnapshotRef.current = null
    snapshotStore.deleteSnapshot(poolKey)
  }, [poolKey, snapshotStore])

  return {
    getSnapshot,
    restoreSnapshot,
    preserveSnapshotBeforeEvict,
    clearSnapshot,
  }
}

/**
 * Append a captured runtime error into a bounded deduplicated list (up to {@link MAX_EXPLAIN_ERROR_REPORTS}).
 * @param prev - Previously recorded runtime errors.
 * @param candidate - Newly captured error entry.
 * @returns Same array reference if full or duplicate, otherwise a new array with `candidate` appended.
 */
export function appendUniqueExplainRuntimeError(
  prev: readonly ExplainRuntimeError[],
  candidate: ExplainRuntimeError,
): readonly ExplainRuntimeError[] {
  if (prev.length >= MAX_EXPLAIN_ERROR_REPORTS) return prev
  const candidateKey = runtimeErrorDedupKey(candidate)
  if (prev.some(existing => runtimeErrorDedupKey(existing) === candidateKey)) {
    return prev
  }
  return [...prev, candidate]
}
