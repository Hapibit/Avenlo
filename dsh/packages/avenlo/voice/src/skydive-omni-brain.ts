/**
 * Realtime tool-call coordinator for non-Skydive Omni `voice_end_call` and legacy Omni Realtime
 * Skydive tool calls (`desktop_quick_action` / `voice_delegate_task`): admits tool calls only
 * against the verified, non-superseded final user utterance (including merged-segment aliases)
 * and delegates with raw ASR text. Single-model Skydive (`qwen3.8-omni-flash`) routes directly
 * through the HTTP `LlmAdapter` + ASR/TTS loop without Omni Realtime tool calls.
 */
import type { Context } from '@deepseek-ai/cordis'
import { ALIYUN_DESKTOP_ACTION_TOOL, ALIYUN_TOOL_NAME, ALIYUN_VOICE_END_CALL_TOOL } from './aliyun/protocol.js'
import { skydiveToolRejectedJson, type SkydiveToolRejectReason } from './aliyun/skydive-tool-calls.js'
import type { ActiveUtterance } from './controller-helpers.js'
import type { SkydiveToolCallRequest, SkydiveToolCallResult } from './provider/types.js'
import {
  authorizeSkydiveQuickAction,
  executeSkydiveVoiceReflex,
  isExplicitVoiceHangupIntent,
  isNonDestructiveQuickActionTarget,
  isSkydiveControlEpochStale,
  toSkydiveQuickActionReflex,
  type SkydiveVoiceReflexOutcome,
} from './skydive-reflex.js'
import type { UtteranceLifecycleMachine } from './utterance-lifecycle.js'

const DEFAULT_WAIT_FINAL_MS = 1_500
const MAX_VERIFIED_SPEECH_ENTRIES = 64
const DENIAL_EXPLAIN_HINT = 'Explain briefly to the user; do not retry this tool.'
const HANGUP_REJECT_HINT = 'The user did not ask to hang up; keep the call active and respond normally.'

export interface SkydiveOmniBrainHost {
  readonly sessionId: string
  /** True for Skydive screen-control calls; false for regular voice calls (only `voice_end_call` admitted). */
  readonly skydive?: boolean
  readonly hostCtx: Context | undefined
  readonly lifecycle: UtteranceLifecycleMachine
  readonly isTerminated: () => boolean
  readonly isInputInactive: () => boolean
  readonly isHangupPending: () => boolean
  readonly resolveMergedItemId?: (itemId: string) => string | undefined
  readonly bumpSeq: () => number
  readonly dispatchOmniTask: (
    id: string,
    content: string,
    utterance: ActiveUtterance,
    reason: string,
    prefetchAliasIds?: ReadonlySet<string>,
    callSignal?: AbortSignal,
  ) => Promise<void> | void
  readonly requestEndCall?: (callId: string, reason: string) => void
  readonly waitFinalTimeoutMs?: number
}

interface AdmittedUtterance {
  readonly id: string
  readonly aliases: ReadonlySet<string>
  readonly content: string
  readonly utterance: ActiveUtterance
  claimToken?: number
  mutatedOs?: boolean
  executedQuickActionCallIds?: Set<string>
}

interface FinalWaiter {
  readonly targetId: string
  readonly timer: ReturnType<typeof setTimeout>
  readonly cleanup?: () => void
  readonly resolve: (value: AdmittedUtterance | 'timeout' | 'interrupted') => void
}

type SpeechWaitResult =
  | { readonly kind: 'speech'; readonly text: string }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'interrupted' }

interface VerifiedSpeechWaiter {
  readonly targetId: string
  readonly timer: ReturnType<typeof setTimeout>
  readonly cleanup?: () => void
  readonly resolve: (value: SpeechWaitResult) => void
}

function reject(reason: SkydiveToolRejectReason, shouldContinue = false, hint?: string): SkydiveToolCallResult {
  return { output: skydiveToolRejectedJson(reason, hint), continue: shouldContinue }
}

function parseEndCallReason(rawArgs: string): string {
  try {
    const parsed: unknown = JSON.parse(rawArgs)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const reason = (parsed as Record<string, unknown>).reason
      if (typeof reason === 'string' && reason.trim().length > 0) return reason.trim()
    }
  } catch {
    const trimmed = rawArgs.trim()
    if (trimmed.length > 0) return trimmed
  }
  return 'user_requested'
}

/** Coordinates Omni-driven desktop tool calls with verified-ASR admission and single-owner locking. */
export class SkydiveOmniBrain {
  private admitted: AdmittedUtterance | undefined
  private activeNonSkydiveSpeechId: string | undefined
  private verifiedHangupSpeechId: string | undefined
  private readonly verifiedSpeechById = new Map<string, string>()
  private epoch = 0
  private inFlightQuickActions = 0
  private readonly waiters = new Set<FinalWaiter>()
  private readonly speechWaiters = new Set<VerifiedSpeechWaiter>()
  private readonly serialQueues = new Map<string, Promise<unknown>>()

  constructor(private readonly host: SkydiveOmniBrainHost) {}

  /** Return `true` while a quick desktop action is actively running or waiting on takeover/UIA. */
  hasInFlightQuickAction(): boolean {
    return this.inFlightQuickActions > 0
  }

  /** Bind the active non-Skydive speech item ID (e.g. from `speech_stopped`) so stale utterances cannot spoof it. */
  bindActiveSpeechId(itemId: string | undefined): void {
    const normalizedId = itemId?.trim()
    if (!normalizedId || this.activeNonSkydiveSpeechId === normalizedId) return
    this.activeNonSkydiveSpeechId = normalizedId
    const existing = this.verifiedSpeechById.get(normalizedId)
    this.verifiedHangupSpeechId = existing !== undefined && isExplicitVoiceHangupIntent(existing) ? normalizedId : undefined
  }

  /** Return `true` only when the current active verified final user ASR carries explicit hangup intent. */
  hasVerifiedHangupIntent(itemId?: string): boolean {
    if (this.admitted !== undefined) {
      const id = itemId?.trim()
      if (id !== undefined && id.length > 0 && !this.admitted.aliases.has(id)) return false
      if (this.host.lifecycle.isSupersededForHangup(this.admitted.id)) return false
      return isExplicitVoiceHangupIntent(this.admitted.content)
    }
    const targetId = itemId?.trim() || this.activeNonSkydiveSpeechId || this.verifiedHangupSpeechId
    if (targetId === undefined) return false
    if (this.activeNonSkydiveSpeechId !== undefined && targetId !== this.activeNonSkydiveSpeechId) return false
    const text = this.verifiedSpeechById.get(targetId)
    return text !== undefined && isExplicitVoiceHangupIntent(text)
  }

  /** Record a verified final user ASR transcript bound strictly to `id` and wake only matching waiters. */
  recordVerifiedUserSpeech(id: string, content: string): void {
    const normalizedId = id.trim()
    const trimmed = content.trim()
    if (!normalizedId || !trimmed) return
    if (this.activeNonSkydiveSpeechId !== undefined && normalizedId !== this.activeNonSkydiveSpeechId) return
    if (this.verifiedSpeechById.size >= MAX_VERIFIED_SPEECH_ENTRIES && !this.verifiedSpeechById.has(normalizedId)) {
      const oldest = this.verifiedSpeechById.keys().next().value
      if (oldest !== undefined) this.verifiedSpeechById.delete(oldest)
    }
    this.verifiedSpeechById.set(normalizedId, trimmed)
    let matchedWaiter = false
    for (const waiter of [...this.speechWaiters]) {
      if (waiter.targetId !== normalizedId) continue
      matchedWaiter = true
      clearTimeout(waiter.timer)
      waiter.cleanup?.()
      this.speechWaiters.delete(waiter)
      waiter.resolve({ kind: 'speech', text: trimmed })
    }
    if (this.speechWaiters.size === 0 || matchedWaiter) {
      this.verifiedHangupSpeechId = isExplicitVoiceHangupIntent(trimmed) ? normalizedId : undefined
    }
  }

  /** Record a verified non-noise, non-brake final ASR utterance and wake matching waiters (including merged segment aliases). */
  onVerifiedFinal(id: string, content: string, utterance: ActiveUtterance, aliasIds?: readonly string[]): void {
    const normalizedId = id.trim()
    if (!normalizedId || !content.trim()) return
    const aliases = new Set<string>([normalizedId])
    if (aliasIds !== undefined) {
      for (const alias of aliasIds) {
        const trimmed = alias.trim()
        if (trimmed) aliases.add(trimmed)
      }
    }
    const entry: AdmittedUtterance = { id: normalizedId, aliases, content, utterance }
    this.admitted = entry
    for (const waiter of [...this.waiters]) {
      clearTimeout(waiter.timer)
      waiter.cleanup?.()
      this.waiters.delete(waiter)
      waiter.resolve(aliases.has(waiter.targetId) ? entry : 'interrupted')
    }
  }

  /** Clear admitted utterance state and reject all pending waiters on brake, invalidation, PTT, or close. */
  reset(activeSpeechId?: string): void {
    this.epoch += 1
    this.admitted = undefined
    this.verifiedSpeechById.clear()
    this.activeNonSkydiveSpeechId = activeSpeechId?.trim() || undefined
    this.verifiedHangupSpeechId = undefined
    for (const waiter of [...this.waiters]) {
      clearTimeout(waiter.timer)
      waiter.cleanup?.()
      this.waiters.delete(waiter)
      waiter.resolve('interrupted')
    }
    for (const waiter of [...this.speechWaiters]) {
      clearTimeout(waiter.timer)
      waiter.cleanup?.()
      this.speechWaiters.delete(waiter)
      waiter.resolve({ kind: 'interrupted' })
    }
  }

  /** Handle one realtime Omni tool call (`voice_end_call`, or Skydive `desktop_quick_action` / `voice_delegate_task`). */
  async handleToolCall(call: SkydiveToolCallRequest): Promise<SkydiveToolCallResult> {
    if (this.host.skydive === false) {
      if (call.name !== ALIYUN_VOICE_END_CALL_TOOL) return reject('unknown_tool', false)
      return this.handleNonSkydiveEndCall(call)
    }
    if (call.signal?.aborted) return { output: '{"status":"cancelled"}', continue: false }
    if (this.isInactive()) return reject('input_inactive')
    const itemId = call.speechItemId?.trim()
    if (!itemId) return reject('no_user_speech')
    const currentAdmitted = this.admitted?.aliases.has(itemId) ? this.admitted : undefined
    const canonicalId = currentAdmitted?.id ?? this.host.resolveMergedItemId?.(itemId) ?? itemId
    if (this.host.lifecycle.isSupersededByVerifiedSpeech(canonicalId)
      || (call.name === ALIYUN_VOICE_END_CALL_TOOL && this.host.lifecycle.isSupersededForHangup(canonicalId))) {
      return reject('superseded')
    }
    if (call.name !== ALIYUN_VOICE_END_CALL_TOOL) {
      const preClaimLane = this.host.lifecycle.getClaimLane(canonicalId)
      if (preClaimLane !== undefined && preClaimLane !== 'omni') {
        return reject('already_claimed')
      }
    }
    const epoch = this.epoch

    let current = currentAdmitted
    if (current === undefined) {
      const waited = await this.waitForVerifiedFinal(itemId, call.signal)
      if (call.signal?.aborted) return { output: '{"status":"cancelled"}', continue: false }
      if (waited === 'interrupted' || this.epoch !== epoch) return reject('interrupted')
      if (waited === 'timeout') return reject('no_verified_speech')
      current = waited
    }

    if (call.signal?.aborted) return { output: '{"status":"cancelled"}', continue: false }
    if (this.isInactive()) return reject('input_inactive')
    if (this.admitted !== current || this.host.lifecycle.isSupersededByVerifiedSpeech(current.id)) return reject('superseded')
    if (call.name === ALIYUN_VOICE_END_CALL_TOOL) {
      if (this.host.lifecycle.isSupersededForHangup(current.id)) return reject('superseded')
      if (!isExplicitVoiceHangupIntent(current.content)) {
        return reject('no_hangup_intent', true, HANGUP_REJECT_HINT)
      }
      this.host.requestEndCall?.(call.callId, parseEndCallReason(call.args))
      return { output: '{"status":"hanging_up"}', continue: false }
    }

    const existingLane = this.host.lifecycle.getClaimLane(current.id)
    if (existingLane !== undefined && existingLane !== 'omni') {
      return reject('already_claimed')
    }
    if (existingLane === undefined) {
      const token = this.host.bumpSeq()
      if (!this.host.lifecycle.claimDispatch(current.id, token, 'omni')) {
        return reject('already_claimed')
      }
      current.claimToken = token
    }

    const admitted = current
    return this.runSerialized(admitted.id, () => this.executeAdmitted(call, admitted, epoch))
  }

  private async handleNonSkydiveEndCall(call: SkydiveToolCallRequest): Promise<SkydiveToolCallResult> {
    if (call.signal?.aborted) return { output: '{"status":"cancelled"}', continue: false }
    if (this.isInactive()) return reject('input_inactive')
    const itemId = call.speechItemId?.trim()
    if (!itemId) return reject('no_user_speech', true, HANGUP_REJECT_HINT)
    if (this.activeNonSkydiveSpeechId !== undefined && itemId !== this.activeNonSkydiveSpeechId) {
      return reject('superseded', true, HANGUP_REJECT_HINT)
    }
    const epoch = this.epoch
    let verifiedText = this.verifiedSpeechById.get(itemId)
    if (verifiedText === undefined) {
      const waited = await this.waitForVerifiedSpeech(itemId, call.signal)
      if (call.signal?.aborted) return { output: '{"status":"cancelled"}', continue: false }
      if (waited.kind === 'interrupted' || this.epoch !== epoch) return reject('interrupted')
      if (waited.kind === 'speech') verifiedText = waited.text
    }
    if (call.signal?.aborted) return { output: '{"status":"cancelled"}', continue: false }
    if (this.isInactive()) return reject('input_inactive')
    if (this.activeNonSkydiveSpeechId !== undefined && itemId !== this.activeNonSkydiveSpeechId) {
      return reject('superseded', true, HANGUP_REJECT_HINT)
    }
    if (verifiedText === undefined || !isExplicitVoiceHangupIntent(verifiedText)) {
      return reject('no_hangup_intent', true, HANGUP_REJECT_HINT)
    }
    this.verifiedHangupSpeechId = itemId
    this.host.requestEndCall?.(call.callId, parseEndCallReason(call.args))
    return { output: '{"status":"hanging_up"}', continue: false }
  }

  private waitForVerifiedSpeech(targetId: string, signal?: AbortSignal): Promise<SpeechWaitResult> {
    if (signal?.aborted) return Promise.resolve({ kind: 'interrupted' })
    const existing = this.verifiedSpeechById.get(targetId)
    if (existing !== undefined) return Promise.resolve({ kind: 'speech', text: existing })
    const timeoutMs = this.host.waitFinalTimeoutMs ?? DEFAULT_WAIT_FINAL_MS
    return new Promise((resolve) => {
      const onAbort = (): void => {
        clearTimeout(waiter.timer)
        this.speechWaiters.delete(waiter)
        resolve({ kind: 'interrupted' })
      }
      const waiter: VerifiedSpeechWaiter = {
        targetId,
        timer: setTimeout(() => {
          signal?.removeEventListener('abort', onAbort)
          this.speechWaiters.delete(waiter)
          resolve({ kind: 'timeout' })
        }, timeoutMs),
        ...(signal === undefined ? {} : { cleanup: () => { signal.removeEventListener('abort', onAbort) } }),
        resolve,
      }
      waiter.timer.unref()
      signal?.addEventListener('abort', onAbort, { once: true })
      this.speechWaiters.add(waiter)
    })
  }

  private isInactive(): boolean {
    return this.host.isTerminated() || this.host.isInputInactive() || this.host.isHangupPending()
  }

  private isControlEpochStale(utterance: ActiveUtterance): boolean {
    return isSkydiveControlEpochStale(this.host.hostCtx, this.host.sessionId, utterance.trace.controlEpoch)
  }

  private waitForVerifiedFinal(
    targetId: string,
    signal?: AbortSignal,
  ): Promise<AdmittedUtterance | 'timeout' | 'interrupted'> {
    if (signal?.aborted) return Promise.resolve('interrupted')
    if (this.admitted?.aliases.has(targetId)) return Promise.resolve(this.admitted)
    const timeoutMs = this.host.waitFinalTimeoutMs ?? DEFAULT_WAIT_FINAL_MS
    return new Promise((resolve) => {
      const onAbort = (): void => {
        clearTimeout(waiter.timer)
        this.waiters.delete(waiter)
        resolve('interrupted')
      }
      const waiter: FinalWaiter = {
        targetId,
        timer: setTimeout(() => {
          signal?.removeEventListener('abort', onAbort)
          this.waiters.delete(waiter)
          resolve('timeout')
        }, timeoutMs),
        ...(signal === undefined ? {} : { cleanup: () => { signal.removeEventListener('abort', onAbort) } }),
        resolve,
      }
      waiter.timer.unref()
      signal?.addEventListener('abort', onAbort, { once: true })
      this.waiters.add(waiter)
    })
  }

  private runSerialized(itemId: string, fn: () => Promise<SkydiveToolCallResult>): Promise<SkydiveToolCallResult> {
    const prior = this.serialQueues.get(itemId) ?? Promise.resolve()
    const next = prior.then(fn, fn)
    this.serialQueues.set(itemId, next)
    const cleanup = (): void => {
      if (this.serialQueues.get(itemId) === next) this.serialQueues.delete(itemId)
    }
    next.then(cleanup, cleanup)
    return next
  }

  private escalateToAgent(
    admitted: AdmittedUtterance,
    reason: string,
    status: 'accepted' | 'escalated',
    callSignal?: AbortSignal,
  ): SkydiveToolCallResult {
    const token = admitted.claimToken
    if (token === undefined || !this.host.lifecycle.transferClaimToAgent(admitted.id, token)) {
      return reject('already_claimed')
    }
    admitted.claimToken = undefined
    const settled = callSignal === undefined
      ? this.host.dispatchOmniTask(admitted.id, admitted.content, admitted.utterance, reason, admitted.aliases)
      : this.host.dispatchOmniTask(admitted.id, admitted.content, admitted.utterance, reason, admitted.aliases, callSignal)
    return {
      output: JSON.stringify({ status }),
      continue: false,
      ...(settled === undefined ? {} : { holdSignalUntil: settled }),
    }
  }

  private async executeAdmitted(
    call: SkydiveToolCallRequest,
    admitted: AdmittedUtterance,
    epoch: number,
  ): Promise<SkydiveToolCallResult> {
    if (call.signal?.aborted) return { output: '{"status":"cancelled"}', continue: false }
    if (this.isInactive()) return reject('input_inactive')
    if (this.epoch !== epoch || this.admitted !== admitted || this.host.lifecycle.isSupersededByVerifiedSpeech(admitted.id)) {
      return reject('superseded')
    }
    if (this.isControlEpochStale(admitted.utterance)) return reject('interrupted')
    if (this.host.lifecycle.getClaimLane(admitted.id) !== 'omni') return reject('already_claimed')
    if (call.name === ALIYUN_TOOL_NAME) {
      if (admitted.mutatedOs === true) {
        return reject('already_executed', false, 'Desktop input already ran for this utterance; do not re-delegate.')
      }
      return this.escalateToAgent(admitted, 'omni_delegated', 'accepted', call.signal)
    }
    if (call.name !== ALIYUN_DESKTOP_ACTION_TOOL) {
      return reject('unknown_tool', true, DENIAL_EXPLAIN_HINT)
    }
    const reflex = toSkydiveQuickActionReflex(call.args)
    if (reflex === undefined) {
      if (admitted.mutatedOs !== true && isNonDestructiveQuickActionTarget(call.args)) {
        return this.escalateToAgent(admitted, 'omni_quick_action_fallback', 'escalated', call.signal)
      }
      return reject('unsafe_or_invalid', true, DENIAL_EXPLAIN_HINT)
    }
    const auth = authorizeSkydiveQuickAction(admitted.content, reflex)
    if (!auth.allowed) {
      if (auth.reason === 'user_negated_action') {
        return reject(
          'user_negated_action',
          true,
          'The user explicitly asked NOT to perform this quick action; answer verbally without desktop input unless they requested a separate task.',
        )
      }
      return reject(
        'read_only_query',
        true,
        'The user asked a read-only visual question or did not authorize desktop input; answer verbally without touching the desktop.',
      )
    }
    if (call.callId && admitted.executedQuickActionCallIds?.has(call.callId)) {
      return reject('already_executed', false, 'Desktop input already ran for this tool call; do not re-execute quick actions.')
    }
    this.inFlightQuickActions += 1
    let outcome: SkydiveVoiceReflexOutcome
    try {
      outcome = await executeSkydiveVoiceReflex(
        this.host.hostCtx,
        this.host.sessionId,
        reflex,
        admitted.utterance.trace.traceId,
        call.signal,
      )
    } finally {
      this.inFlightQuickActions -= 1
    }
    if (outcome.kind === 'done' || (outcome.kind === 'denied' && outcome.mutatedOs === true)) {
      admitted.mutatedOs = true
      if (call.callId) {
        admitted.executedQuickActionCallIds ??= new Set<string>()
        admitted.executedQuickActionCallIds.add(call.callId)
      }
    }
    if (call.signal?.aborted || this.epoch !== epoch || this.admitted !== admitted || this.isInactive()
      || this.host.lifecycle.isSupersededByVerifiedSpeech(admitted.id)) {
      return { output: '{"status":"cancelled"}', continue: false }
    }
    if (outcome.kind === 'escalated') {
      if (admitted.mutatedOs === true) {
        return {
          output: JSON.stringify({ status: 'partial_done', reason: 'already_executed', hint: DENIAL_EXPLAIN_HINT }),
          continue: true,
        }
      }
      return this.escalateToAgent(admitted, 'omni_escalated', 'escalated', call.signal)
    }
    if (outcome.kind === 'denied') {
      return {
        output: JSON.stringify({ status: 'denied', message: outcome.spokenAck, hint: DENIAL_EXPLAIN_HINT }),
        continue: true,
      }
    }
    return { output: JSON.stringify({ status: outcome.verified ? 'verified' : 'input_sent' }), continue: false }
  }
}
