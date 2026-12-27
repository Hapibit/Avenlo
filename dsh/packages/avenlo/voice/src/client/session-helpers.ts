import { pickDefined } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { logAudioFallback } from './audio-utils.js'
import { LiveCallError, type LiveCallTransport, type LiveStatus, type LiveVideoTelemetry } from './api.js'
import { shouldGateEcho } from './levels.js'
import type { LiveCallOwner } from './owner.js'
import { isLiveFailureKind, type LiveClientErrorCode, type LiveFailureKind, type VoiceProviderKind } from '../kinds.js'
import type { LivePhase, LiveUsageMetric, LiveUsageSource } from '../protocol.js'
import { stopTrackingLiveTaskReceipts, type LiveTaskReceipt } from '../receipts.js'
import { DEFAULT_LIVE_VOICE, resolveLiveVoice, type LiveVoice } from '../voices.js'

const VOICE_KEY = 'avenlo-voice.voice'
const LEGACY_VOICE_KEY = 'dsh-livevoice.voice'
const AUDIO_RECONNECT_DELAYS_MS = [250, 1_000, 3_000] as const
const AUDIO_RECONNECT_FLAP_WINDOW_MS = 60_000
const AUDIO_RECONNECT_MAX_CYCLES_PER_WINDOW = 5
const ECHO_TAIL_WINDOW_MS = 150
const BARGE_IN_MIN_LEVEL = 0.10
const BARGE_IN_ECHO_RATIO = 0.85
const BARGE_IN_REQUIRED_FRAMES = 2

/** 阿里云实时语音 WebSocket 音频对端公共接口。 */
export interface LiveSessionPeer {
  readonly localStream: MediaStream
  readonly captureLabel: string
  isMicrophoneUsable(): boolean
  isPlayingOutput?(): boolean
  getOutputLatencyMs?(): number
  setMuted(muted: boolean): void
  /** 清空已排队、尚未播放完的下行音频（阿里云 PCM 通道支持）。 */
  clearPlayback?(): void
  /** 向音频 WebSocket 发送指定响应已排空回执。 */
  reportPlaybackDrained?(responseId: string): void
  /** 保留麦克风与 AudioContext 并重建音频 WebSocket 连接。 */
  reconnectSocket?(): Promise<void>
  close(): void
}

/** 客户端实时语音会话的只读状态快照。 */
export interface LiveClientState {
  phase: LivePhase | 'idle'
  stage?: string | undefined
  dialStartedAt?: number | undefined
  connectedAt?: number | undefined
  muted: boolean
  silent?: boolean | undefined
  inputLevel: number
  outputLevel: number
  transcript?: { role: 'user' | 'assistant'; text: string; final: boolean } | undefined
  replyTextOnly?: boolean | undefined
  microphoneBlocked?: boolean | undefined
  error?: string | undefined
  errorKind?: LiveFailureKind | undefined
  errorCode?: LiveClientErrorCode | undefined
  errorOwner?: LiveCallOwner | undefined
  mediaWarning?: string | undefined
  usageSource?: LiveUsageSource | undefined
  usageMetrics?: readonly LiveUsageMetric[] | undefined
  voice: LiveVoice
  provider?: VoiceProviderKind | undefined
  transport?: LiveCallTransport | undefined
  videoTelemetry?: LiveVideoTelemetry | undefined
  status?: LiveStatus
  capture?: string | undefined
  receipts: readonly LiveTaskReceipt[]
}

/** 订阅实时语音客户端状态快照变更的监听回调。 */
export type LiveClientListener = (state: LiveClientState) => void

type StopEntry = {
  action: () => Promise<void>
  state: 'pending' | 'unknown'
  pending: Promise<void> | undefined
}

/** 与同一语音拥有者关联的停止确认状态；unknown 不能用于推断远端已停。 */
export class LiveVoiceStopFence {
  private readonly entries = new Map<object, StopEntry>()
  private readonly listeners = new Set<() => void>()

  /** @param listener 停止确认状态改变时调用。 @returns 解除监听函数。 */
  subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  private notify(): void { for (const listener of this.listeners) listener() }

  /** 当前停止是否仍需确认。 */
  get state(): 'clear' | 'pending' | 'unknown' {
    if ([...this.entries.values()].some(entry => entry.state === 'unknown')) return 'unknown'
    return this.entries.size === 0 ? 'clear' : 'pending'
  }

  /** @param owner 原语音会话。 @param action 可重试的关闭对账操作（不立即执行）。 */
  markUnknown(owner: object, action: () => Promise<void>): void {
    this.entries.set(owner, { action, state: 'unknown', pending: undefined })
    this.notify()
  }

  /** @param owner 原语音会话。 @param action 可重试的原关闭操作。 @returns 同一停止尝试。 */
  track(owner: object, action: () => Promise<void>): Promise<void> {
    const entry: StopEntry = this.entries.get(owner) ?? { action, state: 'pending', pending: undefined }
    if (entry.pending !== undefined) return entry.pending
    entry.action = action
    entry.state = 'pending'
    this.entries.set(owner, entry)
    this.notify()
    const operation = Promise.resolve().then(action)
    const tracked = operation.then(() => {
      if (this.entries.get(owner) === entry && entry.pending === tracked) { this.entries.delete(owner); this.notify() }
    }, (error: unknown) => {
      if (this.entries.get(owner) === entry && entry.pending === tracked) { entry.state = 'unknown'; entry.pending = undefined; this.notify() }
      throw error
    })
    entry.pending = tracked
    return tracked
  }

  /** @param target 受同一拥有者管理的语音会话。 @returns 确认关闭后的完成信号。 */
  stop(target: { stopConfirmed?(): Promise<void> }): Promise<void> {
    if (target.stopConfirmed === undefined) return Promise.reject(new Error('voice stop confirmation unavailable'))
    return target.stopConfirmed()
  }

  /** @returns 对未确认的原操作重试，或等待同一在途操作。 */
  retry(): Promise<void> {
    return Promise.all([...this.entries].map(([owner, entry]) => this.track(owner, entry.action))).then(() => undefined)
  }
}

/** 将 `/live/status` 请求抛出的网络、超时或 5xx 异常归纳为可诊断的失败类别与文案（不误判为 auth 未配置）。 */
export function statusFetchFailure(error: unknown): {
  readonly message: string
  readonly kind: LiveFailureKind
  readonly code?: LiveClientErrorCode
} {
  const detail = error instanceof Error && error.message.trim().length > 0
    ? error.message
    : 'Unable to reach local voice service.'
  if (error instanceof LiveCallError) {
    const kind = error.kind !== 'unknown' ? error.kind : 'network'
    return { message: detail, kind, ...pickDefined({ code: error.code }) }
  }
  return { message: detail, kind: 'network' }
}

/** 提取结构化异常上的有效语音失败分类。 */
export function liveFailureKind(error: unknown): LiveFailureKind {
  if (typeof error !== 'object' || error === null || !('kind' in error)) return 'unknown'
  const kind = error.kind
  return typeof kind === 'string' && isLiveFailureKind(kind) ? kind : 'unknown'
}

/** 从浏览器存储读取并迁移上次选中的实时语音音色。 */
export function loadVoice(): LiveVoice {
  try {
    const current = window.localStorage.getItem(VOICE_KEY)
    if (current !== null && current.trim().length > 0) {
      return resolveLiveVoice(current)
    }
    const legacy = window.localStorage.getItem(LEGACY_VOICE_KEY)
    if (legacy !== null) {
      const migrated = resolveLiveVoice(legacy)
      try {
        window.localStorage.setItem(VOICE_KEY, migrated)
        window.localStorage.removeItem(LEGACY_VOICE_KEY)
      } catch (error) {
        // Ignore storage write refusal; return the migrated value anyway.
        logAudioFallback('voice preference migration write fallback', error)
      }
      return migrated
    }
    return DEFAULT_LIVE_VOICE
  } catch (error) {
    logAudioFallback('loadVoice storage read fallback', error)
    return DEFAULT_LIVE_VOICE
  }
}

/** 将用户当前选择的实时语音音色持久化到 `localStorage`。 */
export function saveVoice(voice: LiveVoice): void {
  try {
    window.localStorage.setItem(VOICE_KEY, voice)
  } catch (error) {
    // Private mode can refuse localStorage.
    logAudioFallback('saveVoice storage write fallback', error)
  }
}

/** Output meter evaluation result carrying optional state patch and echo-tail tracking metadata. */
export interface OutputLevelEvalResult {
  readonly nextOutputLevel?: number
  readonly activeOutputAt?: number
  readonly activeOutputLevel?: number
}

/**
 * Evaluate a new playback output meter sample for UI update throttling and echo-tail tracking.
 * @param currentOutputLevel - Current rendered output level in `LiveClientState`.
 * @param level - Raw playback output meter sample.
 * @param mutedWithoutStandby - Whether the session is muted outside PTT warm-standby.
 * @param now - Current wall-clock timestamp in milliseconds.
 * @returns Optional next output level and updated echo-tail sample metadata.
 */
export function evaluateOutputLevelUpdate(
  currentOutputLevel: number,
  level: number,
  mutedWithoutStandby: boolean,
  now: number,
): OutputLevelEvalResult {
  if (mutedWithoutStandby) {
    return currentOutputLevel !== 0 ? { nextOutputLevel: 0 } : {}
  }
  const clamped = level < 0.005 ? 0 : Math.min(1, level)
  const active = clamped > 0.015 ? { activeOutputAt: now, activeOutputLevel: clamped } : {}
  const crossedThreshold = (currentOutputLevel > 0.01) !== (clamped > 0.01)
  if (
    (clamped === 0 && currentOutputLevel !== 0)
    || crossedThreshold
    || Math.abs(clamped - currentOutputLevel) >= 0.015
  ) {
    return { ...active, nextOutputLevel: clamped }
  }
  return active
}

/**
 * Compute effective playback output level including the acoustic echo-tail window.
 * @param outputLevel - Current output level in `LiveClientState`.
 * @param lastActiveOutputAt - Timestamp of the most recent active output sample.
 * @param lastActiveOutputLevel - Level of the most recent active output sample.
 * @param outputLatencyMs - Peer-reported playback latency in milliseconds.
 * @param now - Current wall-clock timestamp in milliseconds.
 * @returns Effective output level used for barge-in and echo gating.
 */
export function computeEffectiveOutputLevel(
  outputLevel: number,
  lastActiveOutputAt: number,
  lastActiveOutputLevel: number,
  outputLatencyMs: number,
  now: number,
): number {
  if (outputLevel > 0.015) return outputLevel
  const echoTailWindowMs = ECHO_TAIL_WINDOW_MS + outputLatencyMs
  if (lastActiveOutputAt > 0 && now - lastActiveOutputAt < echoTailWindowMs) {
    return Math.max(outputLevel, lastActiveOutputLevel)
  }
  return outputLevel
}

/** Pure decision returned when evaluating one microphone input level sample. */
export type InputLevelDecision =
  | { readonly kind: 'interrupt'; readonly bargeInStreak: number }
  | { readonly kind: 'patch'; readonly bargeInStreak: number; readonly inputLevel: number }
  | { readonly kind: 'noop'; readonly bargeInStreak: number }

/**
 * Evaluate an unmuted microphone input meter sample for barge-in interruption, echo gating, and UI smoothing.
 * @param params - Current session audio level, phase, and barge-in streak context.
 * @returns Next barge-in streak and whether to interrupt, patch `inputLevel`, or ignore.
 */
export function evaluateInputLevelSample(params: {
  readonly phase: LivePhase | 'idle'
  readonly currentInputLevel: number
  readonly level: number
  readonly effectiveOutput: number
  readonly bargeInStreak: number
}): InputLevelDecision {
  let nextStreak = 0
  if (params.phase === 'speaking') {
    // Barge-in requires consecutive frames above the dynamic echo floor to resist single-frame transients.
    const threshold = Math.max(BARGE_IN_MIN_LEVEL, params.effectiveOutput * BARGE_IN_ECHO_RATIO)
    if (params.level > threshold) {
      nextStreak = params.bargeInStreak + 1
      if (nextStreak >= BARGE_IN_REQUIRED_FRAMES) {
        return { kind: 'interrupt', bargeInStreak: nextStreak }
      }
    }
  }
  if (shouldGateEcho(params.level, params.effectiveOutput)) {
    return params.currentInputLevel !== 0
      ? { kind: 'patch', bargeInStreak: nextStreak, inputLevel: 0 }
      : { kind: 'noop', bargeInStreak: nextStreak }
  }
  if (Math.abs(params.level - params.currentInputLevel) < 0.02) {
    return { kind: 'noop', bargeInStreak: nextStreak }
  }
  return { kind: 'patch', bargeInStreak: nextStreak, inputLevel: params.level }
}

/** Pure reconnect policy outcome for an active audio WebSocket close. */
export type AudioReconnectPlan =
  | { readonly action: 'ignore' }
  | { readonly action: 'stop'; readonly nextTimestamps: number[] }
  | { readonly action: 'schedule'; readonly delayMs: number; readonly nextTimestamps: number[] }

/**
 * Decide whether an audio WebSocket disconnect should be ignored, stopped for flapping/exhaustion, or retried.
 * @param timestamps - Recent reconnect cycle timestamps recorded within the active call.
 * @param attempt - One-based reconnect attempt index.
 * @param alreadyReconnecting - Whether a reconnect cycle is already in progress.
 * @param now - Current wall-clock timestamp in milliseconds.
 * @returns Reconnect plan with updated timestamp window and retry delay when scheduled.
 */
export function planAudioReconnectAttempt(
  timestamps: readonly number[],
  attempt: number,
  alreadyReconnecting: boolean,
  now: number,
): AudioReconnectPlan {
  let nextTimestamps = [...timestamps]
  if (attempt === 1) {
    if (alreadyReconnecting) return { action: 'ignore' }
    nextTimestamps = nextTimestamps.filter(ts => now - ts < AUDIO_RECONNECT_FLAP_WINDOW_MS)
    if (nextTimestamps.length >= AUDIO_RECONNECT_MAX_CYCLES_PER_WINDOW) {
      return { action: 'stop', nextTimestamps }
    }
    nextTimestamps.push(now)
  }
  if (attempt > AUDIO_RECONNECT_DELAYS_MS.length) {
    return { action: 'stop', nextTimestamps }
  }
  return {
    action: 'schedule',
    delayMs: AUDIO_RECONNECT_DELAYS_MS[attempt - 1] ?? 3_000,
    nextTimestamps,
  }
}

/** Pure state transition emitted when processing a host `phase` SSE event. */
export type PhaseEventTransition =
  | { readonly kind: 'pending'; readonly pendingPhase: LivePhase }
  | { readonly kind: 'defer-listening' }
  | { readonly kind: 'remember-muted'; readonly phaseBeforeMute: LivePhase }
  | { readonly kind: 'patch'; readonly patch: Partial<LiveClientState> }

/**
 * Resolve how an incoming host `phase` event updates session phase, mute memory, or deferred listening.
 * @param params - Incoming phase and relevant local session flags.
 * @returns Pure transition action to apply on `LiveClientSession`.
 */
export function resolvePhaseEventTransition(params: {
  readonly phase: LivePhase
  readonly starting: boolean
  readonly muted: boolean
  readonly pttStandby: boolean
  readonly currentPhase: LivePhase | 'idle'
  readonly isPlayingOutput: () => boolean
}): PhaseEventTransition {
  const { phase, starting, muted, pttStandby, currentPhase, isPlayingOutput } = params
  if (starting) return { kind: 'pending', pendingPhase: phase }
  if (muted) {
    if (pttStandby && (phase === 'working' || phase === 'speaking')) {
      return {
        kind: 'patch',
        patch: {
          phase,
          ...(phase === 'working' ? { outputLevel: 0 } : {}),
          stage: undefined,
          dialStartedAt: undefined,
        },
      }
    }
    if (pttStandby && phase === 'listening') {
      if (currentPhase === 'speaking' && isPlayingOutput()) return { kind: 'defer-listening' }
      return { kind: 'patch', patch: { phase: 'muted', outputLevel: 0 } }
    }
    // Keep the real phase so unmuting does not resurrect a finished task.
    return { kind: 'remember-muted', phaseBeforeMute: phase }
  }
  if (phase === 'listening' && currentPhase === 'speaking' && isPlayingOutput()) {
    return { kind: 'defer-listening' }
  }
  return {
    kind: 'patch',
    patch: {
      phase,
      ...(phase === 'listening' || phase === 'working' ? { outputLevel: 0 } : {}),
      ...(phase === 'listening' || phase === 'speaking' || phase === 'working' || phase === 'error'
        ? { stage: undefined, dialStartedAt: undefined }
        : {}),
    },
  }
}

/**
 * Build the state patch applied when transitioning a live voice session back to `idle`.
 * @param state - Current session state prior to teardown.
 * @param lastOwner - Call owner active before clearing `callIntent`.
 * @param error - Optional error message recorded on abnormal teardown.
 * @param kind - Optional structured failure kind accompanying `error`.
 * @param code - Optional structured client error code accompanying `error`.
 * @returns Partial `LiveClientState` resetting active call fields while preserving or recording errors.
 */
export function buildIdleResetPatch(
  state: LiveClientState,
  lastOwner: LiveCallOwner,
  error?: string,
  kind?: LiveFailureKind,
  code?: LiveClientErrorCode,
): Partial<LiveClientState> {
  return {
    phase: 'idle',
    stage: undefined,
    dialStartedAt: undefined,
    connectedAt: undefined,
    muted: false,
    silent: undefined,
    inputLevel: 0,
    outputLevel: 0,
    transport: undefined,
    videoTelemetry: undefined,
    capture: undefined,
    mediaWarning: undefined,
    replyTextOnly: undefined,
    usageSource: undefined,
    usageMetrics: undefined,
    receipts: stopTrackingLiveTaskReceipts(state.receipts),
    ...error === undefined
      ? { error: state.error, errorKind: state.errorKind, errorCode: state.errorCode, errorOwner: state.errorOwner }
      : { error, errorKind: kind, errorCode: code, errorOwner: lastOwner },
  }
}

/**
 * Construct a structured `LiveCallError` explaining why the host live-voice status is not ready for dialing.
 * @param status - Latest status snapshot returned by the host, if reachable.
 * @param providerKind - Resolved voice provider kind for fallback copy selection.
 * @returns Classified `LiveCallError` with provider diagnostics.
 */
export function createNotReadyVoiceError(
  status: LiveStatus | undefined,
  providerKind: VoiceProviderKind | undefined,
): LiveCallError {
  return new LiveCallError(
    status?.provider?.error ?? (status
      ? (providerKind === 'openai-compatible'
        ? 'OpenAI-compatible voice is not configured.'
        : 'Aliyun realtime voice is not configured.')
      : 'Live voice status is unavailable.'),
    status?.provider?.errorCode === 'INVALID_BASE_URL' ? 'signaling' : 'auth',
    undefined,
    status?.provider?.errorCode,
  )
}
