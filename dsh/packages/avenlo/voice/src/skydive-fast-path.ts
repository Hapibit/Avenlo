import type { Context } from '@deepseek-ai/cordis'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import {
  dispatchWithOptionalSkydiveFrame,
  startSkydiveInitialFramePrefetch,
  type ActiveUtterance,
  type SkydiveInitialFramePayload,
  type VoiceTurnTrace,
} from './controller-helpers.js'
import { logOnReject, logVoiceController } from './controller-call-helpers.js'
import { briefErrorMessage } from './host-utils.js'
import type { VoiceProviderSession } from './provider/types.js'
import {
  SKYDIVE_TASK_MAX_STEPS,
  SkydiveTaskScheduler,
  type SkydiveStepObservation,
} from './skydive-task-scheduler.js'
import {
  createSkydiveDirectMessageId,
  executeSkydiveDirectStream,
  executeSkydiveOmniFastAction,
  executeSkydiveVoiceReflex,
  hasSkydiveDirectPulse,
  hasSkydiveDirectStream,
  isAnnotateOnlySkydiveQuestion,
  isDirectStreamDesktopCommand,
  isNegatedSkydiveUtterance,
  isOmniContinuationEligibleCommand,
  prewarmSkydivePerceptionForVoice,
  SkydiveFramePrefetchCache,
  type SkydiveOmniFastAction,
  type SkydiveVoiceReflex,
} from './skydive-reflex.js'

const DIRECT_CONTEXT_SECRET_RE = /(?:密码|口令|验证码|password|passcode|otp|token|secret|api[_-]?key)\s*[:：是为]?\s*\S+/giu
const DIRECT_CONTEXT_SK_KEY_RE = /\bsk-[A-Za-z0-9_-]{8,}\b/g

/**
 * 格式化已定稿口述历史供直连流使用：整行反向裁剪且脱敏敏感凭据，不破坏行首角色或 UTF-16 代理对。
 * @param lines - 已定稿的口述对话行历史。
 * @param maxChars - Unicode 码点上限。
 * @returns 脱敏且按整行拼接的上下文字符串；为空时返回 `undefined`。
 */
export function formatRecentDirectContext(
  lines: readonly Readonly<{ role: string; text: string }>[],
  maxChars = 400,
): string | undefined {
  if (lines.length === 0 || maxChars <= 0) return undefined
  const kept: string[] = []
  let used = 0
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]
    const clean = line.text.trim()
      .replace(DIRECT_CONTEXT_SECRET_RE, '[已脱敏]')
      .replace(DIRECT_CONTEXT_SK_KEY_RE, '[已脱敏]')
    if (!clean) continue
    const entry = `${line.role}: ${clean}`
    const sep = kept.length > 0 ? 1 : 0
    const entryLen = Array.from(entry).length
    if (used + sep + entryLen <= maxChars) {
      kept.push(entry)
      used += sep + entryLen
    } else if (kept.length === 0) {
      kept.push(Array.from(entry).slice(-maxChars).join(''))
      break
    } else {
      break
    }
  }
  return kept.length > 0 ? kept.reverse().join('\n') : undefined
}

/** Host callbacks required by {@link SkydiveFastPathCoordinator}. */
export interface SkydiveFastPathHost {
  readonly skydive: boolean
  readonly transport: string
  readonly sessionId: string
  readonly hostCtx: Context | undefined
  readonly provider: VoiceProviderSession
  readonly sessionSignal: AbortSignal
  isTerminated(): boolean
  isInputInactive(): boolean
  isAgentRunning?(): boolean
  getRecentContext?(): string | undefined
  getActiveUtterance(): ActiveUtterance | undefined
  getActiveCommandId(): MessageId | undefined
  retireSkydiveCommand(): void
  bindDirectCommand(messageId: MessageId, liveId: string, verifiedAsrText: string): void
  clearDirectCommand(messageId: MessageId): void
  discardDirectCommand(messageId: string): void
  recordSpokenUser(content: string): void
  emitWorking(): void
  settleListening(): void
  cancelProviderSpeech?(): Promise<void> | void
  speakOmniAck(trace: VoiceTurnTrace, spokenAck: string | undefined): void
  recordFastActionRequest?(trace: VoiceTurnTrace, path: 'skydive_fast_action' | 'direct_stream', at: number): void
  recordFastActionAck?(trace: VoiceTurnTrace, path: 'skydive_fast_action' | 'direct_stream', at: number, requestAt: number): void
  dispatchDelegation(id: string, content: string, utterance: ActiveUtterance, frame?: SkydiveInitialFramePayload): void
}

/** Initial wait budget (ms) after verified ASR for a WebRTC Omni fast-action tool call over WAN. */
export const OMNI_FAST_ACTION_INITIAL_WAIT_MS = 2_500
/** Extended upper-bound wait budget (ms) once `skydive_fast_action` tool-call streaming has started. */
export const OMNI_FAST_ACTION_EXTENDED_WAIT_MS = 5_000
/** Staggered delay (ms) during `awaiting_omni` before overlapping non-blocking initial-frame prefetch for zero-penalty fallback. */
export const OMNI_FALLBACK_PREFETCH_DELAY_MS = 220
/** Grace window (ms) when Omni starts streaming verbal chatter without a tool call before waking fallback early. */
export const OMNI_CHATTER_NO_TOOL_GRACE_MS = 320
/** Maximum host-driven continuation steps executed by Omni for one verified utterance. */
export const OMNI_MULTI_STEP_MAX_STEPS = SKYDIVE_TASK_MAX_STEPS
/** Maximum wall-clock duration (ms) for one host-driven Omni multi-step task. */
export const OMNI_MULTI_STEP_MAX_DURATION_MS = 25_000
/** Wait budget (ms) for Omni to emit its next tool call after receiving `function_call_output`. */
export const OMNI_CONTINUATION_WAIT_MS = 3_500

type PendingOmniFastAction = {
  readonly itemId: string
  readonly callId: string
  readonly action: SkydiveOmniFastAction
}

type PendingOmniEscalation = {
  readonly itemId: string
  readonly callId: string
  readonly text: string
}

type AwaitingOmniFastAction = {
  readonly itemId: string
  readonly reflexToken: number
  readonly utterance: ActiveUtterance
  readonly startedAt: number
  readonly extended: boolean
  readonly timer: ReturnType<typeof setTimeout>
  readonly prefetchTimer?: ReturnType<typeof setTimeout>
  readonly onTimeout: () => void
  readonly fallback: () => void
  readonly allowContinuation: boolean
  readonly actionableDesktopCmd: boolean
  readonly isContinuation: boolean
  readonly chatterSeen: boolean
}

type UtteranceDispatchLane =
  | { readonly kind: 'idle' }
  | { readonly kind: 'tier1_reflex'; readonly itemId: string; readonly token: number }
  | { readonly kind: 'awaiting_omni'; readonly waiter: AwaitingOmniFastAction }
  | { readonly kind: 'omni_running'; readonly itemId: string | undefined; readonly token: number }
  | { readonly kind: 'omni_completed'; readonly itemId: string }
  | { readonly kind: 'direct_stream'; readonly itemId: string; readonly abort: AbortController; readonly directId: MessageId }

/**
 * Coordinates Skydive execution lanes with a single host-owned {@link SkydiveTaskScheduler}:
 * WebRTC Omni drives both single-step and multi-step visible GUI tasks, with explicit-only
 * escalation and zero dual-model race clicking.
 */
export class SkydiveFastPathCoordinator {
  private activeReflexSeq = 0
  private lane: UtteranceDispatchLane = { kind: 'idle' }
  private queuedOmni: PendingOmniFastAction | undefined
  private queuedEscalation: PendingOmniEscalation | undefined
  private earlyOmniStarted: { readonly itemId: string; readonly startedAt: number } | undefined
  private earlyOmniChatterStarted: { readonly itemId: string; readonly startedAt: number } | undefined
  private earlyOmniNoActionItemId: string | undefined
  private readonly framePrefetch = new SkydiveFramePrefetchCache()
  private readonly taskScheduler = new SkydiveTaskScheduler()

  constructor(private readonly host: SkydiveFastPathHost) {}

  private transitionLane(next: UtteranceDispatchLane): void {
    const prev = this.lane
    this.lane = next
    if (prev.kind === 'awaiting_omni' && (next.kind !== 'awaiting_omni' || next.waiter !== prev.waiter)) {
      clearTimeout(prev.waiter.timer)
      if (prev.waiter.prefetchTimer !== undefined) clearTimeout(prev.waiter.prefetchTimer)
    } else if (prev.kind === 'direct_stream' && (next.kind !== 'direct_stream' || next.abort !== prev.abort)) {
      prev.abort.abort()
      if (this.host.getActiveCommandId() === prev.directId) {
        this.host.discardDirectCommand(String(prev.directId))
      }
      this.host.settleListening()
    }
  }

  private completeDirectStreamLane(abort: AbortController): void {
    if (this.lane.kind === 'direct_stream' && this.lane.abort === abort) {
      this.lane = { kind: 'idle' }
    }
  }

  /** Increment the reflex sequence token to supersede any in-flight asynchronous fast-path work. */
  bumpSeq(): number {
    this.activeReflexSeq += 1
    return this.activeReflexSeq
  }

  /** Abort any active single-brain direct-stream dispatch immediately. */
  abortDirectStream(): void {
    if (this.lane.kind === 'direct_stream') this.transitionLane({ kind: 'idle' })
  }

  /** Clear in-flight reflex, direct-stream, and Omni fast-action state on barge-in, PTT, or teardown. */
  resetForInterruption(replyStatus?: string, clearPrefetch = false, preserveItemId?: string): void {
    this.activeReflexSeq += 1
    this.taskScheduler.cancel(replyStatus ?? 'interrupted')
    this.transitionLane({ kind: 'idle' })
    if (clearPrefetch) this.framePrefetch.clear()
    if (preserveItemId === undefined) {
      this.earlyOmniNoActionItemId = undefined
      this.earlyOmniChatterStarted = undefined
      this.clearPendingOmniFastAction(replyStatus)
      return
    }
    if (this.earlyOmniNoActionItemId !== preserveItemId) this.earlyOmniNoActionItemId = undefined
    if (this.earlyOmniChatterStarted?.itemId !== preserveItemId) this.earlyOmniChatterStarted = undefined
    if (this.earlyOmniStarted?.itemId !== preserveItemId) this.earlyOmniStarted = undefined
    if (this.queuedOmni !== undefined && this.queuedOmni.itemId !== preserveItemId) {
      const stale = this.queuedOmni
      this.queuedOmni = undefined
      if (replyStatus !== undefined) {
        this.host.provider.respondToFunctionCall?.(stale.callId, JSON.stringify({ status: replyStatus }))
      }
    }
    if (this.queuedEscalation !== undefined && this.queuedEscalation.itemId !== preserveItemId) {
      const staleEsc = this.queuedEscalation
      this.queuedEscalation = undefined
      if (replyStatus !== undefined) {
        this.host.provider.respondToFunctionCall?.(staleEsc.callId, JSON.stringify({ status: replyStatus }))
      }
    }
  }

  /** Start and cache non-blocking initial-frame pre-capture during Skydive speech or VAD tail. */
  prefetchFrame(itemId?: string, refreshIfStaleMs?: number): void {
    if (!this.host.skydive || this.host.transport === 'aliyun-webrtc' || this.host.isAgentRunning?.() === true) return
    this.framePrefetch.prefetch(
      itemId,
      () => startSkydiveInitialFramePrefetch({
        skydive: true,
        hostCtx: this.host.hostCtx,
        sessionId: this.host.sessionId,
        signal: this.host.sessionSignal,
      }),
      refreshIfStaleMs,
    )
  }

  /** Return `true` when an Omni fast action or escalation is pending, started, or awaited for `itemId`. */
  hasOmniForItem(itemId: string): boolean {
    return (this.lane.kind === 'awaiting_omni' && this.lane.waiter.itemId === itemId)
      || this.queuedOmni?.itemId === itemId
      || this.queuedEscalation?.itemId === itemId
      || this.earlyOmniStarted?.itemId === itemId
  }

  /** Return `true` when a waiter is currently holding for a WebRTC Omni fast action. */
  get isAwaitingOmniFastAction(): boolean {
    return this.lane.kind === 'awaiting_omni'
  }

  /** Cancel any queued or awaited Omni fast-action call and optionally respond to the provider. */
  clearPendingOmniFastAction(replyStatus?: string): void {
    if (this.lane.kind === 'awaiting_omni') {
      this.transitionLane({ kind: 'idle' })
    }
    this.earlyOmniStarted = undefined
    this.earlyOmniChatterStarted = undefined
    const pending = this.queuedOmni
    this.queuedOmni = undefined
    if (pending !== undefined && replyStatus !== undefined) {
      this.host.provider.respondToFunctionCall?.(pending.callId, JSON.stringify({ status: replyStatus }))
    }
    const pendingEsc = this.queuedEscalation
    this.queuedEscalation = undefined
    if (pendingEsc !== undefined && replyStatus !== undefined) {
      this.host.provider.respondToFunctionCall?.(pendingEsc.callId, JSON.stringify({ status: replyStatus }))
    }
  }

  private isItemAlreadyDispatched(itemId: string): boolean {
    if (
      (this.lane.kind === 'omni_running' || this.lane.kind === 'omni_completed' || this.lane.kind === 'direct_stream')
      && this.lane.itemId === itemId
    ) {
      return true
    }
    const active = this.host.getActiveUtterance()
    return Boolean(active?.dispatched && active.hasAsrFinal && active.providerItemId === itemId)
  }

  /** Extend the active Omni fast-action wait budget once when tool-call streaming begins mid-flight. */
  handleSkydiveFastActionStarted(itemId: string): void {
    if (!this.host.skydive || this.host.isTerminated() || this.host.isInputInactive()) return
    const normalizedItemId = itemId.trim()
    if (normalizedItemId.length === 0) return
    if (this.earlyOmniNoActionItemId === normalizedItemId) this.earlyOmniNoActionItemId = undefined
    if (this.earlyOmniChatterStarted?.itemId === normalizedItemId) this.earlyOmniChatterStarted = undefined
    if (this.lane.kind === 'awaiting_omni' && this.lane.waiter.itemId === normalizedItemId) {
      const { waiter } = this.lane
      if (waiter.extended) return
      const elapsedMs = Math.max(0, Date.now() - waiter.startedAt)
      const remainingMs = OMNI_FAST_ACTION_EXTENDED_WAIT_MS - elapsedMs
      if (remainingMs <= 0) {
        waiter.onTimeout()
        return
      }
      clearTimeout(waiter.timer)
      if (waiter.prefetchTimer !== undefined) clearTimeout(waiter.prefetchTimer)
      const { prefetchTimer: _droppedPrefetch, ...restWaiter } = waiter
      const timer = setTimeout(waiter.onTimeout, remainingMs)
      timer.unref()
      this.lane = { kind: 'awaiting_omni', waiter: { ...restWaiter, timer, extended: true, chatterSeen: false } }
      return
    }
    if (this.isItemAlreadyDispatched(normalizedItemId)) return
    if (this.earlyOmniStarted?.itemId !== normalizedItemId) {
      this.earlyOmniStarted = { itemId: normalizedItemId, startedAt: Date.now() }
    }
  }

  /** Accept a WebRTC Omni single-step visual fast-action proposal and pair it with verified speech. */
  handleSkydiveFastAction(itemId: string, callId: string, action: SkydiveOmniFastAction): void {
    if (!this.host.skydive || this.host.isTerminated() || this.host.isInputInactive()) {
      this.host.provider.respondToFunctionCall?.(callId, JSON.stringify({ status: 'rejected', reason: 'input_inactive' }))
      return
    }
    const normalizedItemId = itemId.trim()
    if (normalizedItemId.length === 0) {
      this.host.provider.respondToFunctionCall?.(callId, JSON.stringify({ status: 'rejected', reason: 'unattributed_utterance' }))
      return
    }
    if (this.earlyOmniStarted?.itemId === normalizedItemId) this.earlyOmniStarted = undefined
    if (this.earlyOmniChatterStarted?.itemId === normalizedItemId) this.earlyOmniChatterStarted = undefined
    if (this.lane.kind === 'awaiting_omni' && normalizedItemId === this.lane.waiter.itemId) {
      const { waiter } = this.lane
      this.transitionLane({ kind: 'idle' })
      this.dispatchVerifiedOmniFastAction(
        callId, action, waiter.reflexToken, waiter.utterance, waiter.fallback, normalizedItemId, waiter.allowContinuation, waiter.startedAt,
      )
      return
    }
    if (this.lane.kind === 'tier1_reflex' && this.lane.itemId === normalizedItemId) {
      if (this.queuedOmni !== undefined) {
        this.host.provider.respondToFunctionCall?.(this.queuedOmni.callId, JSON.stringify({ status: 'superseded' }))
      }
      this.queuedOmni = { itemId: normalizedItemId, callId, action }
      return
    }
    if (this.isItemAlreadyDispatched(normalizedItemId)) {
      this.host.provider.respondToFunctionCall?.(callId, JSON.stringify({ status: 'already_dispatched' }))
      return
    }
    if (this.queuedOmni !== undefined) {
      this.host.provider.respondToFunctionCall?.(this.queuedOmni.callId, JSON.stringify({ status: 'superseded' }))
    }
    this.queuedOmni = { itemId: normalizedItemId, callId, action }
  }

  /** Handle explicit escalation when Omni calls `voice_delegate_task` during an active Skydive utterance. */
  handleSkydiveEscalationRequested(itemId: string, callId: string, text: string): void {
    if (!this.host.skydive || this.host.isTerminated() || this.host.isInputInactive()) {
      this.host.provider.respondToFunctionCall?.(callId, JSON.stringify({ status: 'rejected', reason: 'input_inactive' }))
      return
    }
    const normalizedItemId = itemId.trim()
    if (normalizedItemId.length === 0) {
      this.host.provider.respondToFunctionCall?.(callId, JSON.stringify({ status: 'rejected', reason: 'unattributed_utterance' }))
      return
    }
    if (this.taskScheduler.isActiveForItem(normalizedItemId) && !this.taskScheduler.canEscalateToPlanner()) {
      this.host.provider.respondToFunctionCall?.(
        callId,
        JSON.stringify({ status: 'rejected', reason: 'post_input_escalation_blocked' }),
      )
      return
    }
    if (this.lane.kind === 'awaiting_omni' && this.lane.waiter.itemId === normalizedItemId) {
      const { waiter } = this.lane
      if (waiter.isContinuation) {
        this.host.provider.respondToFunctionCall?.(
          callId,
          JSON.stringify({ status: 'rejected', reason: 'post_input_escalation_blocked' }),
        )
        return
      }
      this.transitionLane({ kind: 'idle' })
      this.taskScheduler.markEscalated('omni_requested_delegation')
      this.host.provider.respondToFunctionCall?.(callId, JSON.stringify({ status: 'escalated' }))
      if (!this.host.isTerminated() && this.activeReflexSeq === waiter.reflexToken) waiter.fallback()
      return
    }
    if (this.isItemAlreadyDispatched(normalizedItemId)) {
      this.host.provider.respondToFunctionCall?.(
        callId,
        JSON.stringify({ status: 'rejected', reason: 'post_input_escalation_blocked' }),
      )
      return
    }
    if (this.queuedEscalation !== undefined) {
      this.host.provider.respondToFunctionCall?.(this.queuedEscalation.callId, JSON.stringify({ status: 'superseded' }))
    }
    this.queuedEscalation = { itemId: normalizedItemId, callId, text }
  }

  /** Shorten the active `awaiting_omni` timer (or record pre-ASR chatter onset) when Omni streams speech without a tool call. */
  handleProviderChatterStarted(itemId?: string): void {
    const normalizedItemId = itemId?.trim()
    if (this.lane.kind !== 'awaiting_omni') {
      if (
        normalizedItemId
        && this.earlyOmniStarted?.itemId !== normalizedItemId
        && this.queuedOmni?.itemId !== normalizedItemId
        && this.earlyOmniChatterStarted?.itemId !== normalizedItemId
      ) {
        this.earlyOmniChatterStarted = { itemId: normalizedItemId, startedAt: Date.now() }
      }
      return
    }
    const { waiter } = this.lane
    if (waiter.isContinuation || waiter.extended || !waiter.actionableDesktopCmd) return
    if (normalizedItemId && normalizedItemId !== waiter.itemId) return
    if (this.earlyOmniStarted?.itemId === waiter.itemId || this.queuedOmni?.itemId === waiter.itemId) return
    const elapsedMs = Math.max(0, Date.now() - waiter.startedAt)
    const remainingNow = OMNI_FAST_ACTION_INITIAL_WAIT_MS - elapsedMs
    if (remainingNow <= OMNI_CHATTER_NO_TOOL_GRACE_MS) {
      if (!waiter.chatterSeen) {
        this.lane = { kind: 'awaiting_omni', waiter: { ...waiter, chatterSeen: true } }
      }
      return
    }
    clearTimeout(waiter.timer)
    const timer = setTimeout(waiter.onTimeout, OMNI_CHATTER_NO_TOOL_GRACE_MS)
    timer.unref()
    this.lane = { kind: 'awaiting_omni', waiter: { ...waiter, chatterSeen: true, timer } }
  }

  /** Wake any waiting Omni fast-action timer early when the provider finishes responding without a fast action. */
  handleProviderResponseEnded(hadFastAction: boolean, itemId?: string, cancelled = false): void {
    const normalizedItemId = itemId?.trim()
    if (normalizedItemId && this.earlyOmniStarted?.itemId === normalizedItemId) this.earlyOmniStarted = undefined
    if (cancelled) {
      if (hadFastAction || this.lane.kind !== 'awaiting_omni') return
      const { waiter } = this.lane
      if (waiter.isContinuation || waiter.extended || !waiter.chatterSeen) return
      if (!normalizedItemId || normalizedItemId !== waiter.itemId) return
      this.transitionLane({ kind: 'idle' })
      if (!this.host.isTerminated() && this.activeReflexSeq === waiter.reflexToken && waiter.actionableDesktopCmd) {
        waiter.fallback()
      }
      return
    }
    if (!hadFastAction && normalizedItemId) this.earlyOmniNoActionItemId = normalizedItemId
    if (hadFastAction) return
    if (this.lane.kind !== 'awaiting_omni') return
    const { waiter } = this.lane
    if (!normalizedItemId || normalizedItemId !== waiter.itemId) return
    if (waiter.isContinuation) {
      this.taskScheduler.complete('provider_response_ended')
      this.transitionLane({ kind: 'omni_completed', itemId: waiter.itemId })
      return
    }
    this.transitionLane({ kind: 'idle' })
    if (!this.host.isTerminated() && this.activeReflexSeq === waiter.reflexToken && waiter.actionableDesktopCmd) {
      waiter.fallback()
    }
  }

  /** Run Tier-1 reflex -> WebRTC Omni primary controller -> explicit-escalation fallback. */
  dispatchVerifiedOmniUtterance(
    id: string,
    content: string,
    utterance: ActiveUtterance,
    reflex: SkydiveVoiceReflex | undefined,
  ): void {
    const cachedFrame = this.host.skydive ? this.framePrefetch.take(id) : undefined
    const negated = isNegatedSkydiveUtterance(content)
    const annotateOnly = isAnnotateOnlySkydiveQuestion(content)
    const actionableDesktopCmd = isOmniContinuationEligibleCommand(content)
    const allowContinuation = !annotateOnly
    const canUseWebRtcOmni = this.host.skydive
      && this.host.transport === 'aliyun-webrtc'
      && hasSkydiveDirectPulse(this.host.hostCtx)
      && !negated
    let cancelledSpeech = false
    const cancelProviderSpeech = (): Promise<void> => {
      if (cancelledSpeech) return Promise.resolve()
      cancelledSpeech = true
      try {
        const pending = this.host.cancelProviderSpeech?.()
        return pending
          ? pending.catch((error: unknown) => {
            logVoiceController(this.host.hostCtx, 'warn', '[avenlo-voice] cancelProviderSpeech failed', briefErrorMessage(error))
          })
          : Promise.resolve()
      } catch (error: unknown) {
        logVoiceController(this.host.hostCtx, 'warn', '[avenlo-voice] cancelProviderSpeech failed', briefErrorMessage(error))
        return Promise.resolve()
      }
    }
    const delegate = (reflexToken: number, prefetchedFrame = cachedFrame): void => {
      void cancelProviderSpeech()
      const stillCurrent = () =>
        !this.host.isTerminated() && !this.host.isInputInactive() && this.activeReflexSeq === reflexToken
      if (this.host.isAgentRunning?.() === true) {
        if (stillCurrent()) this.host.dispatchDelegation(id, content, utterance, undefined)
        return
      }
      dispatchWithOptionalSkydiveFrame({
        skydive: this.host.skydive,
        hostCtx: this.host.hostCtx,
        sessionId: this.host.sessionId,
        signal: this.host.sessionSignal,
        isStillCurrent: stillCurrent,
        ...(prefetchedFrame === undefined ? {} : { prefetchedFrame }),
        dispatch: (frame) => {
          this.dispatchDirectOrDelegate(id, content, utterance, stillCurrent, frame)
        },
      })
    }

    if (this.queuedOmni !== undefined && this.queuedOmni.itemId !== id) {
      const stale = this.queuedOmni
      this.queuedOmni = undefined
      this.host.provider.respondToFunctionCall?.(stale.callId, JSON.stringify({ status: 'stale' }))
    }
    if (this.queuedEscalation !== undefined && this.queuedEscalation.itemId !== id) {
      const staleEsc = this.queuedEscalation
      this.queuedEscalation = undefined
      this.host.provider.respondToFunctionCall?.(staleEsc.callId, JSON.stringify({ status: 'stale' }))
    }
    if (this.earlyOmniStarted !== undefined && this.earlyOmniStarted.itemId !== id) {
      this.earlyOmniStarted = undefined
    }
    if (this.earlyOmniChatterStarted !== undefined && this.earlyOmniChatterStarted.itemId !== id) {
      this.earlyOmniChatterStarted = undefined
    }

    const tryOmniOrDelegate = (reflexToken: number): void => {
      let speculativeFallbackFrame = cachedFrame
      const fallback = (): void => { delegate(reflexToken, speculativeFallbackFrame) }
      if ((this.lane.kind === 'omni_running' || this.lane.kind === 'omni_completed') && this.lane.itemId === id) return
      const pendingEsc = this.queuedEscalation?.itemId === id ? this.queuedEscalation : undefined
      if (pendingEsc !== undefined) {
        this.queuedEscalation = undefined
        if (this.earlyOmniStarted?.itemId === id) this.earlyOmniStarted = undefined
        this.host.provider.respondToFunctionCall?.(pendingEsc.callId, JSON.stringify({ status: 'escalated' }))
        this.taskScheduler.markEscalated('omni_requested_delegation')
        delegate(reflexToken, speculativeFallbackFrame)
        return
      }
      const currentPending = this.queuedOmni
      if (currentPending !== undefined && currentPending.itemId === id) {
        this.queuedOmni = undefined
        if (this.earlyOmniStarted?.itemId === id) this.earlyOmniStarted = undefined
        if (!canUseWebRtcOmni) {
          this.host.provider.respondToFunctionCall?.(
            currentPending.callId,
            JSON.stringify({ status: 'rejected', reason: negated ? 'negated_utterance' : 'not_single_step_candidate' }),
          )
          delegate(reflexToken, speculativeFallbackFrame)
          return
        }
        this.dispatchVerifiedOmniFastAction(
          currentPending.callId, currentPending.action, reflexToken, utterance, fallback, id, allowContinuation, Date.now(),
        )
        return
      }
      if (this.earlyOmniNoActionItemId === id) {
        this.earlyOmniNoActionItemId = undefined
        if (this.earlyOmniStarted?.itemId === id) this.earlyOmniStarted = undefined
        if (actionableDesktopCmd) delegate(reflexToken, speculativeFallbackFrame)
        return
      }
      if (canUseWebRtcOmni) {
        prewarmSkydivePerceptionForVoice(this.host.hostCtx, this.host.sessionId)
        const earlyStart = this.earlyOmniStarted?.itemId === id ? this.earlyOmniStarted : undefined
        if (earlyStart !== undefined) this.earlyOmniStarted = undefined
        const earlyChatter = this.earlyOmniChatterStarted?.itemId === id ? this.earlyOmniChatterStarted : undefined
        if (earlyChatter !== undefined) this.earlyOmniChatterStarted = undefined
        const now = Date.now()
        const waitMs = earlyStart !== undefined
          ? Math.max(0, OMNI_FAST_ACTION_EXTENDED_WAIT_MS - Math.max(0, now - earlyStart.startedAt))
          : earlyChatter !== undefined && actionableDesktopCmd
            ? Math.max(120, OMNI_CHATTER_NO_TOOL_GRACE_MS - Math.max(0, now - earlyChatter.startedAt))
            : OMNI_FAST_ACTION_INITIAL_WAIT_MS
        const onTimeout = (): void => {
          if (this.lane.kind !== 'awaiting_omni' || this.lane.waiter.reflexToken !== reflexToken) return
          this.transitionLane({ kind: 'idle' })
          if (!this.host.isTerminated() && this.activeReflexSeq === reflexToken && actionableDesktopCmd) {
            delegate(reflexToken, speculativeFallbackFrame)
          }
        }
        const timer = setTimeout(onTimeout, waitMs)
        timer.unref()
        let prefetchTimer: ReturnType<typeof setTimeout> | undefined
        if (
          actionableDesktopCmd
          && earlyStart === undefined
          && speculativeFallbackFrame === undefined
          && this.host.isAgentRunning?.() !== true
        ) {
          const prefetchDelayMs = earlyChatter !== undefined ? 0 : OMNI_FALLBACK_PREFETCH_DELAY_MS
          prefetchTimer = setTimeout(() => {
            if (this.lane.kind !== 'awaiting_omni' || this.lane.waiter.reflexToken !== reflexToken || this.lane.waiter.extended) {
              return
            }
            speculativeFallbackFrame ??= startSkydiveInitialFramePrefetch({
              skydive: true,
              hostCtx: this.host.hostCtx,
              sessionId: this.host.sessionId,
              signal: this.host.sessionSignal,
            })
          }, prefetchDelayMs)
          prefetchTimer.unref()
        }
        this.transitionLane({
          kind: 'awaiting_omni',
          waiter: {
            itemId: id,
            reflexToken,
            utterance,
            startedAt: now,
            extended: earlyStart !== undefined,
            timer,
            ...(prefetchTimer === undefined ? {} : { prefetchTimer }),
            onTimeout,
            fallback,
            allowContinuation,
            actionableDesktopCmd,
            isContinuation: false,
            chatterSeen: earlyChatter !== undefined,
          },
        })
        return
      }
      if (this.earlyOmniStarted?.itemId === id) this.earlyOmniStarted = undefined
      delegate(reflexToken)
    }

    if (!reflex) {
      tryOmniOrDelegate(this.bumpSeq())
      return
    }
    if (this.host.isTerminated() || this.host.isInputInactive() || this.host.getActiveUtterance() !== utterance) return
    if (!canUseWebRtcOmni) void cancelProviderSpeech()
    const reflexToken = this.bumpSeq()
    this.transitionLane({ kind: 'tier1_reflex', itemId: id, token: reflexToken })
    const action = executeSkydiveVoiceReflex(this.host.hostCtx, this.host.sessionId, reflex).then(async (result) => {
      if (this.lane.kind === 'tier1_reflex' && this.lane.token === reflexToken) this.transitionLane({ kind: 'idle' })
      if (this.host.isTerminated() || this.activeReflexSeq !== reflexToken) return
      if (result.delegate) { tryOmniOrDelegate(reflexToken); return }
      if (this.queuedOmni?.itemId === id || this.queuedEscalation?.itemId === id || this.earlyOmniStarted?.itemId === id) {
        this.clearPendingOmniFastAction('handled_locally')
      }
      if (result.spokenAck) {
        await cancelProviderSpeech()
        if (this.host.isTerminated() || this.activeReflexSeq !== reflexToken) return
      } else {
        void cancelProviderSpeech()
      }
      this.host.speakOmniAck(utterance.trace, result.spokenAck)
    }).finally(() => {
      if (this.lane.kind === 'tier1_reflex' && this.lane.token === reflexToken) this.transitionLane({ kind: 'idle' })
    })
    logOnReject(this.host.hostCtx, action, 'warn', '[avenlo-voice] Skydive reflex response failed')
  }

  /** Run Tier-1 reflex for session-owned calls and invoke `enqueueOwned` when delegated. */
  dispatchSessionOwnedReflex(
    reflex: SkydiveVoiceReflex,
    onDelegate: () => void,
    onAck: (spokenAck: string) => void,
  ): void {
    const reflexToken = this.bumpSeq()
    const action = executeSkydiveVoiceReflex(this.host.hostCtx, this.host.sessionId, reflex).then((result) => {
      if (this.host.isTerminated() || this.activeReflexSeq !== reflexToken) return
      if (result.delegate) { onDelegate(); return }
      if (result.spokenAck) onAck(result.spokenAck)
    })
    logOnReject(this.host.hostCtx, action, 'warn', '[avenlo-voice] Skydive reflex response failed')
  }

  private dispatchDirectOrDelegate(
    id: string,
    content: string,
    utterance: ActiveUtterance,
    stillCurrent: () => boolean,
    frame?: SkydiveInitialFramePayload,
  ): void {
    if (
      !this.host.skydive
      || this.host.isAgentRunning?.() === true
      || !hasSkydiveDirectStream(this.host.hostCtx)
      || !isDirectStreamDesktopCommand(content)
    ) {
      this.host.dispatchDelegation(id, content, utterance, frame)
      return
    }
    this.host.retireSkydiveCommand()
    const directId = createSkydiveDirectMessageId()
    this.host.bindDirectCommand(directId, `asr:${id}`, content)
    const directAbort = new AbortController()
    this.transitionLane({ kind: 'direct_stream', itemId: id, abort: directAbort, directId })
    const combinedSignal = AbortSignal.any([this.host.sessionSignal, directAbort.signal])
    this.host.emitWorking()
    const recentContext = this.host.getRecentContext?.()
    const requestAt = Date.now()
    const run = executeSkydiveDirectStream(
      this.host.hostCtx,
      this.host.sessionId,
      {
        utterance: content,
        messageId: String(directId),
        ...(frame === undefined ? {} : { initialFrame: frame }),
        ...(recentContext ? { recentContext } : {}),
      },
      combinedSignal,
    ).then((outcome) => {
      this.completeDirectStreamLane(directAbort)
      if (!stillCurrent() || this.host.getActiveCommandId() !== directId) {
        if (this.host.getActiveCommandId() === directId) {
          this.host.discardDirectCommand(String(directId))
          this.host.settleListening()
        }
        return
      }
      if (outcome.outcome === 'handled') {
        this.host.recordFastActionRequest?.(utterance.trace, 'direct_stream', requestAt)
        if (outcome.verified) {
          this.host.recordFastActionAck?.(utterance.trace, 'direct_stream', Date.now(), requestAt)
        }
        this.host.clearDirectCommand(directId)
        this.host.recordSpokenUser(content)
        this.host.settleListening()
        this.host.speakOmniAck(utterance.trace, outcome.spokenAck)
        return
      }
      this.host.discardDirectCommand(String(directId))
      if (outcome.outcome === 'fallback') {
        this.host.dispatchDelegation(id, content, utterance, frame)
        return
      }
      this.host.settleListening()
      if (!combinedSignal.aborted) {
        logVoiceController(this.host.hostCtx, 'warn', '[avenlo-voice] Skydive direct stream failed', briefErrorMessage(outcome.error))
      }
    }).finally(() => {
      if (this.lane.kind === 'direct_stream' && this.lane.abort === directAbort) {
        this.transitionLane({ kind: 'idle' })
      }
    })
    logOnReject(this.host.hostCtx, run, 'warn', '[avenlo-voice] Skydive direct stream dispatch failed')
  }

  private dispatchVerifiedOmniFastAction(
    callId: string,
    action: SkydiveOmniFastAction,
    reflexToken: number,
    utterance: ActiveUtterance,
    fallback: () => void,
    itemId?: string,
    allowContinuation = true,
    startedAt?: number,
  ): void {
    if (isAnnotateOnlySkydiveQuestion(utterance.text ?? '') && action.action !== 'annotate') {
      this.host.provider.respondToFunctionCall?.(
        callId,
        JSON.stringify({ status: 'rejected', reason: 'annotate_only_question' }),
      )
      this.host.speakOmniAck(utterance.trace, '这个问题只适合标注位置，我不会替你点击。')
      return
    }
    const activeTask = itemId !== undefined && this.taskScheduler.isActiveForItem(itemId) && this.taskScheduler.current !== undefined
      ? this.taskScheduler.current
      : this.taskScheduler.beginTask({
        sessionId: this.host.sessionId,
        callGeneration: reflexToken,
        utteranceId: itemId ?? callId,
        utteranceText: utterance.text ?? '',
        sourceId: this.host.transport === 'aliyun-webrtc' ? 'webrtc_video' : 'ws_frames',
        allowContinuation,
        startedAt: startedAt ?? Date.now(),
      })
    this.taskScheduler.markExecuting(callId, action.action)
    this.transitionLane({ kind: 'omni_running', itemId, token: reflexToken })
    const requestAt = Date.now()
    const run = executeSkydiveOmniFastAction(
      this.host.hostCtx,
      this.host.sessionId,
      action,
      { awaitObservation: action.action !== 'annotate' },
    ).then((result) => {
      if (this.host.isTerminated() || this.activeReflexSeq !== reflexToken) {
        if (this.taskScheduler.current?.taskId === activeTask.taskId) {
          this.taskScheduler.cancel('cancelled')
        }
        if (this.lane.kind === 'omni_running' && this.lane.token === reflexToken) this.transitionLane({ kind: 'idle' })
        this.host.provider.respondToFunctionCall?.(callId, JSON.stringify({ status: 'cancelled' }))
        return
      }
      const obs: SkydiveStepObservation = {
        inputDelivered: result.inputDelivered ?? (result.observeOnly === true ? false : result.executed === true),
        ...(result.observeOnly === undefined ? {} : { observeOnly: result.observeOnly }),
        ...(result.performed === undefined ? {} : { performed: result.performed }),
        ...(result.snappedTo === undefined ? {} : { snappedTo: result.snappedTo }),
        ...(result.observedCursor === undefined ? {} : { observedCursor: result.observedCursor }),
        ...(result.uiChanged === undefined ? {} : { uiChanged: result.uiChanged }),
        ...(result.verificationSource === undefined ? {} : { verificationSource: result.verificationSource }),
        ...(result.activeWindow === undefined ? {} : { activeWindow: result.activeWindow }),
        ...(result.focusChanged === undefined ? {} : { focusChanged: result.focusChanged }),
        ...(result.reason === undefined ? {} : { reason: result.reason }),
      }
      if (result.delegate) {
        if (!this.taskScheduler.canEscalateToPlanner() || activeTask.stepCount > 1) {
          this.taskScheduler.markUncertain(result.reason ?? 'post_input_delegate_blocked')
          this.transitionLane({ kind: 'omni_completed', itemId: activeTask.utteranceId })
          this.host.provider.respondToFunctionCall?.(callId, result.toolOutput)
          return
        }
        this.taskScheduler.markEscalated(result.reason ?? 'requires_full_planner')
        if (this.lane.kind === 'omni_running' && this.lane.token === reflexToken) this.transitionLane({ kind: 'idle' })
        this.host.provider.respondToFunctionCall?.(callId, result.toolOutput)
        fallback()
        return
      }
      if (result.executed && result.observeOnly !== true) {
        this.host.recordFastActionRequest?.(utterance.trace, 'skydive_fast_action', requestAt)
        this.host.recordFastActionAck?.(utterance.trace, 'skydive_fast_action', Date.now(), requestAt)
      }
      const decision = this.taskScheduler.recordStepOutcome(obs)
      const structuredOutput = this.taskScheduler.buildToolObservationOutput(obs, decision)
      const canContinue = decision === 'continue'
        && itemId !== undefined
        && typeof this.host.provider.requestToolContinuation === 'function'
      if (canContinue && this.host.provider.requestToolContinuation !== undefined) {
        const onContTimeout = (): void => {
          if (this.lane.kind !== 'awaiting_omni' || this.lane.waiter.reflexToken !== reflexToken) return
          this.taskScheduler.complete('continuation_timeout')
          this.transitionLane({ kind: 'omni_completed', itemId })
        }
        const timer = setTimeout(onContTimeout, OMNI_CONTINUATION_WAIT_MS)
        timer.unref()
        this.transitionLane({
          kind: 'awaiting_omni',
          waiter: {
            itemId,
            reflexToken,
            utterance,
            startedAt: Date.now(),
            extended: true,
            timer,
            onTimeout: onContTimeout,
            fallback,
            allowContinuation: activeTask.allowContinuation,
            actionableDesktopCmd: true,
            isContinuation: true,
            chatterSeen: false,
          },
        })
        const requested = this.host.provider.requestToolContinuation(
          callId,
          structuredOutput,
          { itemId, taskId: activeTask.taskId },
        )
        if (!requested) {
          const completedOutput = this.taskScheduler.buildToolObservationOutput(obs, 'complete')
          this.taskScheduler.complete('continuation_declined')
          this.transitionLane({ kind: 'omni_completed', itemId })
          this.host.provider.respondToFunctionCall?.(callId, completedOutput)
        }
        return
      }
      this.taskScheduler.complete(decision)
      if (itemId !== undefined) {
        this.transitionLane({ kind: 'omni_completed', itemId })
      } else if (this.lane.kind === 'omni_running' && this.lane.token === reflexToken) {
        this.transitionLane({ kind: 'idle' })
      }
      this.host.provider.respondToFunctionCall?.(callId, structuredOutput)
      this.host.speakOmniAck(utterance.trace, result.spokenAck)
    }).finally(() => {
      if (this.lane.kind === 'omni_running' && this.lane.token === reflexToken) this.transitionLane({ kind: 'idle' })
    })
    logOnReject(this.host.hostCtx, run, 'warn', '[avenlo-voice] Skydive Omni fast action failed')
  }
}
