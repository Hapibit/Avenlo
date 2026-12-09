import { MicrophoneAccessError } from './microphone-error.js'
import { DEFAULT_LIVE_VOICE, type LiveVoice, resolveLiveVoice } from '../voices.js'
import {
  isLiveClientErrorCode,
  isLiveFailureKind,
  type LiveClientErrorCode,
  type LiveFailureKind,
  type VoiceProviderKind,
} from '../kinds.js'
import type { LiveUsageMetric, LiveUsageSource } from '../protocol.js'
import {
  cancelLiveSpeech,
  fetchLiveStatus,
  LiveCallError,
  startLiveCall,
  stopLiveCallConfirmed,
  stopLiveSessionConfirmed,
  subscribeLiveEvents,
  type LiveCallResponse,
  type LiveStatus,
  type LiveUiEvent,
} from './api.js'
import { createAliyunPeer } from './aliyun.js'
import { shouldGateEcho } from './levels.js'
import {
  startSingleUtteranceRecorder,
  type SingleUtteranceRecorder,
  type SingleUtteranceRecorderOptions,
} from './ptt-recorder.js'
import type { LivePhase } from '../protocol.js'
import {
  mergeLiveTaskReceipt,
  stopTrackingLiveTaskReceipts,
  type LiveTaskReceipt,
} from '../receipts.js'

const VOICE_KEY = 'avenlo-voice.voice'
const LEGACY_VOICE_KEY = 'dsh-livevoice.voice'
const AUDIO_RECONNECT_DELAYS_MS = [250, 1_000, 3_000] as const
const ECHO_TAIL_WINDOW_MS = 150
const BARGE_IN_MIN_LEVEL = 0.10
const BARGE_IN_ECHO_RATIO = 0.85
const BARGE_IN_REQUIRED_FRAMES = 2
/** Delay after PTT key/button release before committing buffered speech and muting mic (prevents tail clipping). */
export const PTT_COMMIT_TAIL_MS = 200
/** Warm standby duration in milliseconds after PTT release before auto-closing the idle voice session (3 minutes). */
export const PTT_STANDBY_TIMEOUT_MS = 3 * 60_000
const PTT_COMMIT_FRAME_PREFIX = '__ptt_commit__:'
const voiceHub = new Set<() => void>()

/** 阿里云实时语音 WebSocket 音频对端公共接口。 */
interface LiveSessionPeer {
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

export function storedLiveVoice(): LiveVoice {
  return loadVoice()
}

export function subscribeStoredVoice(listener: () => void): () => void {
  voiceHub.add(listener)
  return () => { voiceHub.delete(listener) }
}

export function chooseStoredVoice(voice: LiveVoice): void {
  saveVoice(voice)
  for (const listener of voiceHub) listener()
}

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
  mediaWarning?: string | undefined
  usageSource?: LiveUsageSource | undefined
  usageMetrics?: readonly LiveUsageMetric[] | undefined
  voice: LiveVoice
  provider?: VoiceProviderKind | undefined
  status?: LiveStatus
  capture?: string | undefined
  receipts: readonly LiveTaskReceipt[]
}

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

/** 同一 Client 所有实时语音会话的只读活动状态。 */
export interface LiveVoiceActivity {
  /** 所有会话均 idle 且关闭已确认；销毁后为 false。 */
  idle: boolean
  /** 是否有会话处于通话静音。不是全局持久静音设置。 */
  muted: boolean
  stopState: 'clear' | 'pending' | 'unknown'
}

/** 拥有同一 Client 中按 Session 唯一的语音会话及其停止门槛。 */
export class LiveVoiceOwner {
  private readonly sessions = new Map<string, LiveClientSession>()
  readonly stopFence = new LiveVoiceStopFence()
  private readonly listeners = new Set<(activity: LiveVoiceActivity) => void>()
  private readonly sessionUnsubscribers = new Map<string, () => void>()
  private readonly unsubscribeFence = this.stopFence.subscribe(() => { this.notifyActivity() })
  private disposed = false

  /** @returns 此 Client 的所有会话及停止确认状态。 */
  get activity(): LiveVoiceActivity {
    const snapshots = [...this.sessions.values()].map(session => session.snapshot)
    const stopState = this.stopFence.state
    return { idle: !this.disposed && stopState === 'clear' && snapshots.every(state => state.phase === 'idle'),
      muted: snapshots.some(state => state.muted), stopState }
  }

  /** @param listener 同步接收当前状态和后续变化。 @returns 解除监听函数。 */
  subscribeActivity(listener: (activity: LiveVoiceActivity) => void): () => void {
    if (this.disposed) { listener(this.activity); return () => {} }
    this.listeners.add(listener); listener(this.activity)
    return () => { this.listeners.delete(listener) }
  }
  private notifyActivity(): void {
    const state = this.activity
    for (const listener of this.listeners) {
      try { listener(state) } catch (error) { console.warn('voice: activity observer failed', error instanceof Error ? error.name : typeof error) }
    }
  }

  /** 释放聚合监听并关闭所有活跃语音会话，销毁后的状态保持不可用。 */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const unsubscribe of this.sessionUnsubscribers.values()) unsubscribe()
    this.sessionUnsubscribers.clear()
    for (const session of this.sessions.values()) session.dispose()
    this.sessions.clear()
    this.notifyActivity()
    this.listeners.clear()
    this.unsubscribeFence()
  }

  /** @param sessionId 原 Session 身份。 @returns 此拥有者为该 Session 保留的唯一客户端实例。 */
  sessionOf(sessionId: string): LiveClientSession {
    if (this.disposed) throw new Error('Live voice owner disposed')
    const existing = this.sessions.get(sessionId)
    if (existing !== undefined) return existing
    const created = new LiveClientSession(sessionId, this.stopFence)
    this.sessions.set(sessionId, created)
    this.sessionUnsubscribers.set(sessionId, created.subscribe(() => { this.notifyActivity() }))
    return created
  }

  /** @param sessionId 原 Session 身份。 @returns 已创建的语音客户端会话，不会惰性插入 idle 项。 */
  get(sessionId: string): LiveClientSession | undefined { return this.sessions.get(sessionId) }

  /** @returns 当前处于非 idle 通话状态的首个 Session 身份；全部 idle 时返回 undefined。 */
  activeSessionId(): string | undefined {
    for (const [sessionId, session] of this.sessions) {
      if (session.snapshot.phase !== 'idle') return sessionId
    }
    return undefined
  }

  /** @returns 当前可见的语音客户端会话。 */
  values(): IterableIterator<LiveClientSession> { return this.sessions.values() }

  /** @returns 第一个已建立的 Session 身份。 */
  firstSessionId(): string | undefined { return this.sessions.keys().next().value }

  /**
   * 立即挂断当前全部语音通话会话，停止本地播放队列与麦克风采样（全局防社死总闸使用）。
   * @returns 所有会话挂断流程结束时完成。
   */
  async stopAllSessions(): Promise<void> {
    await Promise.allSettled([...this.sessions.values()].map(session => session.stop()))
  }

  /**
   * 按住说话（PTT）：按住立即开麦（若尚未建连则自动拨号并就绪后开麦），松手延迟 200ms 提交并保持 3 分钟静音热待命。
   * @param active - `true` 表示按住开麦，`false` 表示松手收尾待命。
   * @param sessionId - 可选目标 Session 身份；省略时取当前活跃或首个已建会话。
   * @returns 是否成功调度到目标会话的 PTT 状态切换。
   */
  async setPushToTalk(active: boolean, sessionId?: string): Promise<boolean> {
    if (this.disposed) return false
    const targetId = sessionId ?? this.activeSessionId() ?? this.firstSessionId()
    if (!targetId) return false
    await this.sessionOf(targetId).setPushToTalk(active)
    return true
  }

  /**
   * Capture a single local 16 kHz mono PCM16 utterance without opening a live voice call.
   * @param options - Optional maximum recording duration and auto-stop hook.
   * @returns Single-utterance recorder handle.
   */
  recordUtterance(options?: SingleUtteranceRecorderOptions): Promise<SingleUtteranceRecorder> {
    if (this.disposed) return Promise.reject(new Error('语音模块尚未就绪，请稍后重试~'))
    return startSingleUtteranceRecorder(options)
  }

  /**
   * 同步 `<5ms` 本地紧急秒停：立即清空播放缓冲、闭麦、关闭全部会话的本地 `AudioContext` 并异步归档远端关闭。
   * @param sessionId - 可选目标 Session 身份；省略时立即秒停全部会话。
   */
  panicStopLocal(sessionId?: string): void {
    if (sessionId !== undefined) {
      this.sessions.get(sessionId)?.panicStopLocal()
      return
    }
    for (const session of this.sessions.values()) {
      session.panicStopLocal()
    }
  }
}

export class LiveClientSession {
  private readonly listeners = new Set<LiveClientListener>()
  private peer: LiveSessionPeer | undefined
  private callAudio: { context: AudioContext; syncState: () => void } | undefined
  private stopEvents: (() => void) | undefined
  private callToken: string | undefined
  private unconfirmedToken: string | undefined
  private pendingCall: Promise<LiveCallResponse> | undefined
  private stopAction: (() => Promise<void>) | undefined
  private dialStopMarkedUnknown = false
  private lastConfirmedToken: string | undefined
  private phaseBeforeMute: LivePhase | undefined
  private startAbort: AbortController | undefined
  private starting = false
  private startGen = 0
  private sessionProofReady = false
  private pendingPhase: LivePhase | undefined
  private deferredListening = false
  private audioReconnectTimer: ReturnType<typeof setTimeout> | undefined
  private audioReconnecting = false
  private pttHolding = false
  private pttStandby = false
  private pttStandbyOnReady = false
  private pttCommitSeq = 0
  private pttCommitTimer: ReturnType<typeof setTimeout> | undefined
  private pttStandbyTimer: ReturnType<typeof setTimeout> | undefined
  private bargeInStreak = 0
  private lastActiveOutputAt = 0
  private lastActiveOutputLevel = 0
  private firstInputLevelLogged = false
  private sessionProofWaiter: {
    resolve(): void
    reject(error: Error): void
    timer: number
  } | undefined
  private readonly unsubscribeVoice: () => void
  private disposed = false
  private state: LiveClientState = {
    phase: 'idle',
    muted: false,
    inputLevel: 0,
    outputLevel: 0,
    voice: loadVoice(),
    receipts: [],
  }

  constructor(private readonly sessionId: string, private readonly stopFence = new LiveVoiceStopFence()) {
    this.unsubscribeVoice = subscribeStoredVoice(() => {
      const next = loadVoice()
      if (next === this.state.voice) return
      if (this.state.phase !== 'idle' || this.starting) return
      this.patch({ voice: next })
    })
  }

  /** 解除全局音色订阅并关闭任何活跃通话、媒体对端与事件流。 */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.unsubscribeVoice()
    void this.stop()
    this.listeners.clear()
  }

  get snapshot(): LiveClientState {
    return this.state
  }

  subscribe(listener: LiveClientListener): () => void {
    this.listeners.add(listener)
    listener(this.state)
    return () => { this.listeners.delete(listener) }
  }

  async refreshStatus(expectedGen?: number): Promise<void> {
    try {
      const status = await fetchLiveStatus()
      if (expectedGen !== undefined && expectedGen !== this.startGen) return
      const effectiveVoice = resolveLiveVoice(
        status.voiceId ?? status.provider?.voiceId ?? status.defaultVoice,
        { fallback: status.defaultVoice },
      )
      this.patch({
        status,
        provider: status.provider?.kind,
        ...(status.silent === undefined ? {} : { silent: status.silent }),
        ...(!this.starting && this.state.phase === 'idle' ? { voice: effectiveVoice } : {}),
      })
    } catch (error) {
      if (expectedGen !== undefined && expectedGen !== this.startGen) return
      this.patch({
        status: {
          ready: false,
          voices: [],
          defaultVoice: DEFAULT_LIVE_VOICE,
        },
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  setVoice(voice: LiveVoice): void {
    saveVoice(voice)
    this.patch({ voice })
  }

  async switchVoice(voice: LiveVoice): Promise<void> {
    const previous = this.state.voice
    this.setVoice(voice)
    if (voice === previous) return
    if (this.state.phase === 'idle' && !this.starting) return
    await this.stop()
    await this.start()
  }

  async toggle(): Promise<void> {
    if (this.state.phase !== 'idle') {
      await this.stop()
      return
    }
    await this.start()
  }

  retryPlayback(): void {
    const audio = this.callAudio
    if (audio === undefined || audio.context.state === 'closed') return
    audio.syncState()
    if (audio.context.state === 'running') return
    // A suspended resume may hang until activation, so it must never block dialing.
    void audio.context.resume().then(audio.syncState, audio.syncState)
  }

  /** 用户主动关闭错误提示卡片时清除残留错误状态，恢复按钮常态。 */
  dismissError(): void {
    if (this.state.phase !== 'idle' && this.state.phase !== 'error') return
    this.patch({
      phase: 'idle',
      error: undefined,
      errorKind: undefined,
      errorCode: undefined,
      microphoneBlocked: undefined,
    })
  }

  toggleMute(): void {
    if (this.state.phase === 'idle') return
    this.retryPlayback()
    const muted = !this.state.muted
    // Keep RTP disabled throughout dialing; this records the user's eventual
    // mute choice without turning a mute toggle into a readiness transition.
    this.peer?.setMuted(this.starting ? true : muted)
    if (muted) {
      this.bargeInStreak = 0
      this.phaseBeforeMute = this.state.phase
      this.deferredListening = false
      // Muting also silences the assistant, which is what a user expects from
      // the one button in a voice call.
      this.peer?.clearPlayback?.()
      this.cancelSpokenResponse()
    }
    const restored = this.phaseBeforeMute
    this.patch({
      muted,
      phase: this.state.phase === 'connecting'
        ? 'connecting'
        : muted
          ? 'muted'
          : restored === 'working' ? 'working' : 'listening',
      inputLevel: muted ? 0 : this.state.inputLevel,
      ...(muted ? { outputLevel: 0 } : {}),
    })
    if (!muted) this.phaseBeforeMute = undefined
  }

  /** Stop the current spoken answer now; keep the call and microphone state. */
  interrupt(): void {
    if (this.state.phase === 'idle') return
    this.retryPlayback()
    this.bargeInStreak = 0
    this.deferredListening = false
    this.peer?.clearPlayback?.()
    this.cancelSpokenResponse()
    this.patch({
      phase: this.state.muted ? 'muted' : 'listening',
      outputLevel: 0,
    })
  }

  private clearPttTimers(): void {
    if (this.pttCommitTimer !== undefined) {
      globalThis.clearTimeout(this.pttCommitTimer)
      this.pttCommitTimer = undefined
    }
    if (this.pttStandbyTimer !== undefined) {
      globalThis.clearTimeout(this.pttStandbyTimer)
      this.pttStandbyTimer = undefined
    }
  }

  private canUnmuteAfterDial(): boolean {
    return this.pttHolding && this.state.phase !== 'idle' && !this.starting
  }

  /**
   * Push-to-talk (PTT) control:
   * - `active = true`: cancels standby/commit timers, interrupts ongoing TTS, and opens the mic with 0ms dial latency
   *   when warm-standby is active (or dials once if currently `idle`).
   * - `active = false`: waits 200ms to capture trailing syllables, sends an immediate PTT commit frame, mutes the mic,
   *   and keeps the session warm in standby for 3 minutes (`PTT_STANDBY_TIMEOUT_MS`) while allowing assistant replies to play.
   * @param active - Whether the PTT trigger is currently held down.
   */
  async setPushToTalk(active: boolean): Promise<void> {
    if (this.disposed) return
    this.clearPttTimers()
    if (active) {
      this.pttHolding = true
      this.pttStandby = false
      this.pttStandbyOnReady = false
      if (this.state.phase === 'idle' && !this.starting) {
        if (this.state.muted) this.patch({ muted: false })
        await this.start()
        if (this.canUnmuteAfterDial()) {
          this.peer?.setMuted(false)
          if (this.snapshot.muted || this.snapshot.phase === 'muted') {
            this.patch({ muted: false, phase: 'listening' })
          }
        }
        return
      }
      this.retryPlayback()
      if (this.starting) {
        if (this.state.muted) this.patch({ muted: false })
        return
      }
      this.bargeInStreak = 0
      this.deferredListening = false
      this.peer?.clearPlayback?.()
      this.cancelSpokenResponse()
      this.peer?.setMuted(false)
      this.phaseBeforeMute = undefined
      this.patch({
        muted: false,
        phase: 'listening',
        outputLevel: 0,
      })
      return
    }

    this.pttHolding = false
    if (this.state.phase === 'idle' && !this.starting) return
    if (this.starting) {
      this.pttStandbyOnReady = true
      if (!this.state.muted) this.patch({ muted: true, inputLevel: 0 })
      return
    }
    const expectedGen = this.startGen
    this.pttCommitTimer = globalThis.setTimeout(() => {
      this.pttCommitTimer = undefined
      if (this.disposed || this.pttHolding || expectedGen !== this.startGen || this.state.phase === 'idle') return
      this.pttStandby = true
      this.bargeInStreak = 0
      this.peer?.reportPlaybackDrained?.(`${PTT_COMMIT_FRAME_PREFIX}${++this.pttCommitSeq}`)
      this.peer?.setMuted(true)
      const isAssistantBusy = this.state.phase === 'working' || this.state.phase === 'speaking'
      this.patch({
        muted: true,
        inputLevel: 0,
        ...(isAssistantBusy ? {} : { phase: 'muted' }),
      })
      this.armPttStandbyTimer(expectedGen)
    }, PTT_COMMIT_TAIL_MS)
  }

  private armPttStandbyTimer(expectedGen: number): void {
    if (this.pttStandbyTimer !== undefined) {
      globalThis.clearTimeout(this.pttStandbyTimer)
    }
    this.pttStandbyTimer = globalThis.setTimeout(() => {
      this.pttStandbyTimer = undefined
      if (this.disposed || this.pttHolding || expectedGen !== this.startGen || this.state.phase === 'idle') return
      this.pttStandby = false
      void this.stop()
    }, PTT_STANDBY_TIMEOUT_MS)
  }

  /**
   * Synchronous `<5ms` emergency local audio cutoff: immediately flushes WebAudio playback queue,
   * mutes microphone capture, resets/closes `AudioContext`, updates state to `idle`, and schedules remote stop.
   */
  panicStopLocal(): void {
    this.pttHolding = false
    this.pttStandby = false
    this.clearPttTimers()
    this.peer?.clearPlayback?.()
    this.peer?.setMuted(true)
    const stopping = this.initiateStop()
    void stopping.catch(() => { /* Unconfirmed remote stop stays tracked in stopFence. */ })
  }

  private updateOutputLevel(expectedGen: number, level: number): void {
    if (expectedGen !== this.startGen || this.state.phase === 'idle') return
    if (this.state.muted && !this.pttStandby) {
      if (this.state.outputLevel !== 0) this.patch({ outputLevel: 0 })
      return
    }
    const clamped = level < 0.005 ? 0 : Math.min(1, level)
    if (clamped > 0.015) {
      this.lastActiveOutputAt = Date.now()
      this.lastActiveOutputLevel = clamped
    }
    const crossedThreshold = (this.state.outputLevel > 0.01) !== (clamped > 0.01)
    if ((clamped === 0 && this.state.outputLevel !== 0)
      || crossedThreshold
      || Math.abs(clamped - this.state.outputLevel) >= 0.015) {
      this.patch({ outputLevel: clamped })
    }
  }

  private effectiveOutputLevel(now: number): number {
    if (this.state.outputLevel > 0.015) return this.state.outputLevel
    const echoTailWindowMs = ECHO_TAIL_WINDOW_MS + (this.peer?.getOutputLatencyMs?.() ?? 0)
    if (this.lastActiveOutputAt > 0 && now - this.lastActiveOutputAt < echoTailWindowMs) {
      return Math.max(this.state.outputLevel, this.lastActiveOutputLevel)
    }
    return this.state.outputLevel
  }

  private handlePlaybackIdle(expectedGen: number, responseId?: string): void {
    if (expectedGen !== this.startGen || this.state.phase === 'idle') return
    if (responseId !== undefined) this.peer?.reportPlaybackDrained?.(responseId)
    if (this.deferredListening) {
      this.deferredListening = false
      this.patch({
        outputLevel: 0,
        phase: this.state.muted ? 'muted' : 'listening',
      })
      return
    }
    if (this.state.outputLevel !== 0) this.patch({ outputLevel: 0 })
  }

  private clearAudioReconnectTimer(): void {
    if (this.audioReconnectTimer !== undefined) {
      globalThis.clearTimeout(this.audioReconnectTimer)
      this.audioReconnectTimer = undefined
    }
  }

  private cancelSpokenResponse(): void {
    const token = this.callToken
    if (token === undefined) return
    void cancelLiveSpeech(token).catch(() => {
      // A call that ended between the click and the request needs no retry.
    })
  }

  async start(): Promise<void> {
    if (this.disposed || this.state.phase !== 'idle') return
    if (this.stopFence.state !== 'clear') {
      this.patch({
        error: '上次语音启动或停止结果未确认，暂不能重拨。',
        errorKind: 'network',
        errorCode: 'CALL_STOP_UNCONFIRMED',
      })
      return
    }
    const gen = ++this.startGen
    const abort = new AbortController()
    this.startAbort = abort
    this.starting = true
    this.dialStopMarkedUnknown = false
    this.pttStandbyOnReady = false
    this.bargeInStreak = 0
    this.lastActiveOutputAt = 0
    this.lastActiveOutputLevel = 0
    this.firstInputLevelLogged = false
    this.sessionProofReady = false
    this.pendingPhase = undefined
    this.deferredListening = false
    this.patch({
      phase: 'connecting',
      stage: 'dial.mic',
      dialStartedAt: Date.now(),
      error: undefined,
      errorCode: undefined,
      microphoneBlocked: false,
      transcript: undefined,
      voice: loadVoice(),
    })
    try {
      const context = new AudioContext({ latencyHint: 'interactive' })
      const syncState = (): void => {
        if (this.callAudio?.context !== context) return
        this.patch({ mediaWarning: context.state === 'running' ? undefined : 'media.playbackBlocked' })
      }
      this.callAudio = { context, syncState }
      context.addEventListener('statechange', syncState)
      this.retryPlayback()
      // Settings can change between calls; always re-read the active provider
      // before choosing the transport instead of trusting a stale mount-time status.
      await this.refreshStatus(gen)
      if (gen !== this.startGen) return
      if (this.state.status?.ready !== true) {
        const status = this.state.status
        const providerKind = status?.provider?.kind ?? this.state.provider
        if (providerKind !== undefined && providerKind !== this.state.provider) {
          this.patch({ provider: providerKind })
        }
        throw new LiveCallError(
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
      const aligned = this.state.status.voiceId ?? this.state.status.provider?.voiceId ?? this.state.status.defaultVoice
      if (aligned) {
        this.patch({ voice: resolveLiveVoice(aligned, { fallback: this.state.status.defaultVoice }) })
      }
      await this.startAliyun(gen, abort, context)
    } catch (error) {
      if (!this.isDialCurrent(gen)) return
      this.patch({ microphoneBlocked: error instanceof MicrophoneAccessError })
      await this.stop(
        error instanceof Error ? error.message : String(error),
        liveFailureKind(error),
        error instanceof LiveCallError && isLiveClientErrorCode(error.code) ? error.code : this.state.status?.provider?.errorCode,
      )
    } finally {
      if (this.startAbort === abort) this.startAbort = undefined
      if (gen === this.startGen) this.starting = false
    }
  }

  /** 阿里云拨号：由 Host 创建实时会话并下发音频通道路径。 */
  private async startAliyun(gen: number, abort: AbortController, context: AudioContext): Promise<void> {
    this.patch({ stage: 'dial.offer' })
    const request = startLiveCall({
      sessionId: this.sessionId,
      voice: this.state.voice,
      signal: abort.signal,
    })
    const call = await this.receiveCall(request, gen)
    if (gen !== this.startGen) {
      try { await this.closeLateCall(call.callToken) } catch { /* 停止门槛保留未确认状态。 */ }
      return
    }
    this.callToken = call.callToken
    this.stopEvents = subscribeLiveEvents(call.callToken, (event) => {
      if (gen === this.startGen) this.handleEvent(event)
    })
    const dialStart = this.state.dialStartedAt ?? Date.now()
    const traceCall = call.callId.replace(/[^a-zA-Z0-9_-]/gu, '').slice(0, 12) || 'unknown'
    console.info(`[avenlo-voice] trace call=${traceCall} turn=0 mode=dial stage=dial_click ts=${dialStart} elapsedMs=0`)
    this.patch({ stage: 'dial.mic' })
    await this.completeAliyunDial(gen, call, abort, context)
  }

  /** 建立阿里云 WebSocket 音频对端，并等待 SSE ready 证明后宣布就绪。 */
  private async completeAliyunDial(
    gen: number,
    call: LiveCallResponse,
    abort: AbortController,
    context: AudioContext,
  ): Promise<void> {
    const dialStart = this.state.dialStartedAt ?? Date.now()
    const handlePeerClose = (
      reason: string,
      detail?: { readonly code?: number; readonly serverClosed?: boolean },
    ): void => {
      if (gen !== this.startGen) return
      if (this.canReconnectActiveAudio(gen, call.callToken, detail)) {
        this.scheduleAudioReconnect(gen, call, abort, context, handlePeerClose, reason, 1)
        return
      }
      void this.stop(reason, 'media')
    }
    const handleMicEnded = (reason: string): void => {
      if (gen !== this.startGen || this.state.phase === 'idle') return
      void this.stop(reason, 'media')
    }
    const handleMicMuted = (micMuted: boolean): void => {
      if (gen !== this.startGen || this.state.phase === 'idle') return
      if (micMuted) {
        this.patch({ mediaWarning: 'media.microphoneMuted' })
        return
      }
      if (this.state.mediaWarning === 'media.microphoneMuted') {
        this.patch({ mediaWarning: context.state === 'running' ? undefined : 'media.playbackBlocked' })
      }
    }
    const peer = await createAliyunPeer({
      context,
      callToken: call.callToken,
      callId: call.callId,
      audioPath: call.audioPath,
      startMuted: true,
      signal: abort.signal,
      onInputLevel: (level) => {
        this.handleInputLevel(gen, dialStart, level)
      },
      onOutputLevel: (level) => {
        this.updateOutputLevel(gen, level)
      },
      onPlaybackIdle: (responseId) => {
        this.handlePlaybackIdle(gen, responseId)
      },
      onMicrophoneEnded: handleMicEnded,
      onMicrophoneMuted: handleMicMuted,
      onClose: handlePeerClose,
    })
    if (gen !== this.startGen) {
      peer.close()
      return
    }
    this.peer = peer
    peer.setMuted(true)
    console.info(`[avenlo-voice] +${Date.now() - dialStart}ms aliyun-peer ready`)
    this.patch({ capture: peer.captureLabel })
    this.patch({ stage: 'dial.media' })
    this.trace('aliyun-audio')
    this.patch({ stage: 'dial.ear' })
    await this.waitForSessionProof(20_000, 'Live session')
    if (gen !== this.startGen || !this.hasPeer()) return
    console.info(`[avenlo-voice] +${Date.now() - dialStart}ms session proof`)
    if (!peer.isMicrophoneUsable()) {
      throw new Error('Microphone capture ended before the live session became ready.')
    }
    const enterStandby = this.pttStandbyOnReady && !this.pttHolding
    this.pttStandbyOnReady = false
    const finalMuted = this.state.muted || enterStandby
    peer.setMuted(finalMuted)
    console.info(`[avenlo-voice] +${Date.now() - dialStart}ms microphone ${finalMuted ? 'muted' : 'live'}`)
    const traceCall = call.callId.replace(/[^a-zA-Z0-9_-]/gu, '').slice(0, 12) || 'unknown'
    const readyAt = Date.now()
    console.info(
      `[avenlo-voice] trace call=${traceCall} turn=0 mode=dial stage=dial_ready ts=${readyAt} elapsedMs=${readyAt - dialStart}`,
    )
    const pendingPhase = this.pendingPhase
    this.pendingPhase = undefined
    if (enterStandby) {
      this.pttStandby = true
      const standbyPhase = pendingPhase === 'working' || pendingPhase === 'speaking' ? pendingPhase : 'muted'
      this.patch({
        phase: standbyPhase,
        muted: true,
        inputLevel: 0,
        stage: undefined,
        dialStartedAt: undefined,
        connectedAt: Date.now(),
      })
      this.armPttStandbyTimer(gen)
      return
    }
    this.patch({
      phase: finalMuted
        ? 'muted'
        : pendingPhase && pendingPhase !== 'connecting' ? pendingPhase : 'listening',
      stage: undefined,
      dialStartedAt: undefined,
      connectedAt: Date.now(),
    })
  }

  private handleInputLevel(gen: number, dialStart: number, level: number): void {
    if (gen !== this.startGen || this.state.phase === 'idle') return
    if (!this.firstInputLevelLogged && level > 0.03) {
      this.firstInputLevelLogged = true
      console.info(`[avenlo-voice] +${Date.now() - dialStart}ms first-input-level`)
    }
    if (this.state.muted) {
      this.bargeInStreak = 0
      if (this.state.inputLevel !== 0) this.patch({ inputLevel: 0 })
      return
    }
    const effectiveOutput = this.effectiveOutputLevel(Date.now())
    if (this.state.phase === 'speaking') {
      // Barge-in requires consecutive frames above the dynamic echo floor to resist single-frame transients.
      const threshold = Math.max(BARGE_IN_MIN_LEVEL, effectiveOutput * BARGE_IN_ECHO_RATIO)
      if (level > threshold) {
        this.bargeInStreak += 1
        if (this.bargeInStreak >= BARGE_IN_REQUIRED_FRAMES) {
          this.interrupt()
          return
        }
      } else {
        this.bargeInStreak = 0
      }
    } else {
      this.bargeInStreak = 0
    }
    if (shouldGateEcho(level, effectiveOutput)) {
      if (this.state.inputLevel !== 0) this.patch({ inputLevel: 0 })
      return
    }
    if (Math.abs(level - this.state.inputLevel) < 0.02) return
    this.patch({ inputLevel: level })
  }

  private canReconnectActiveAudio(
    gen: number,
    callToken: string,
    detail?: { readonly code?: number; readonly serverClosed?: boolean },
  ): boolean {
    if (this.disposed || gen !== this.startGen) return false
    if (this.state.phase === 'idle' || this.state.phase === 'error' || this.callToken !== callToken) return false
    if (this.peer === undefined) return false
    return detail?.serverClosed !== true
  }

  private scheduleAudioReconnect(
    gen: number,
    call: LiveCallResponse,
    abort: AbortController,
    context: AudioContext,
    onClose: (reason: string, detail?: { readonly code?: number; readonly serverClosed?: boolean }) => void,
    lastReason: string,
    attempt: number,
  ): void {
    if (attempt === 1 && this.audioReconnecting) return
    if (attempt > AUDIO_RECONNECT_DELAYS_MS.length) {
      this.audioReconnecting = false
      this.clearAudioReconnectTimer()
      void this.stop(lastReason, 'media')
      return
    }
    this.audioReconnecting = true
    const delayMs = AUDIO_RECONNECT_DELAYS_MS[attempt - 1] ?? 3_000
    this.clearAudioReconnectTimer()
    this.audioReconnectTimer = globalThis.setTimeout(() => {
      this.audioReconnectTimer = undefined
      void this.runAudioReconnectAttempt(gen, call, abort, context, onClose, lastReason, attempt)
    }, delayMs)
  }

  private async runAudioReconnectAttempt(
    gen: number,
    call: LiveCallResponse,
    abort: AbortController,
    context: AudioContext,
    onClose: (reason: string, detail?: { readonly code?: number; readonly serverClosed?: boolean }) => void,
    lastReason: string,
    attempt: number,
  ): Promise<void> {
    if (!this.canReconnectActiveAudio(gen, call.callToken)) {
      this.audioReconnecting = false
      return
    }
    try {
      const currentPeer = this.peer
      if (currentPeer?.reconnectSocket !== undefined) {
        await currentPeer.reconnectSocket()
      } else {
        currentPeer?.close()
        const dialStart = this.state.connectedAt ?? this.state.dialStartedAt ?? Date.now()
        const nextPeer = await createAliyunPeer({
          context,
          callToken: call.callToken,
          callId: call.callId,
          audioPath: call.audioPath,
          startMuted: this.starting || this.state.muted,
          signal: abort.signal,
          onInputLevel: (level) => { this.handleInputLevel(gen, dialStart, level) },
          onOutputLevel: (level) => { this.updateOutputLevel(gen, level) },
          onPlaybackIdle: (responseId) => { this.handlePlaybackIdle(gen, responseId) },
          onMicrophoneEnded: (reason) => {
            if (gen === this.startGen && this.state.phase !== 'idle') void this.stop(reason, 'media')
          },
          onMicrophoneMuted: (micMuted) => {
            if (gen !== this.startGen || this.state.phase === 'idle') return
            if (micMuted) {
              this.patch({ mediaWarning: 'media.microphoneMuted' })
            } else if (this.state.mediaWarning === 'media.microphoneMuted') {
              this.patch({ mediaWarning: context.state === 'running' ? undefined : 'media.playbackBlocked' })
            }
          },
          onClose,
        })
        if (!this.canReconnectActiveAudio(gen, call.callToken)) {
          nextPeer.close()
          this.audioReconnecting = false
          return
        }
        this.peer = nextPeer
        nextPeer.setMuted(this.starting || this.state.muted)
      }
      if (!this.canReconnectActiveAudio(gen, call.callToken)) {
        this.audioReconnecting = false
        return
      }
      this.audioReconnecting = false
      const traceCall = call.callId.replace(/[^a-zA-Z0-9_-]/gu, '').slice(0, 12) || 'unknown'
      console.info(
        `[avenlo-voice] trace call=${traceCall} mode=client stage=audio_ws_reconnected attempt=${attempt} ts=${Date.now()}`,
      )
    } catch (error) {
      if (!this.canReconnectActiveAudio(gen, call.callToken)) {
        this.audioReconnecting = false
        return
      }
      const nextReason = error instanceof Error ? error.message : lastReason
      this.scheduleAudioReconnect(gen, call, abort, context, onClose, nextReason, attempt + 1)
    }
  }

  private async receiveCall(request: Promise<LiveCallResponse>, gen: number): Promise<LiveCallResponse> {
    this.pendingCall = request
    try {
      return await request
    } catch (error) {
      if (gen !== this.startGen) throw error
      if (error instanceof LiveCallError && (error.status !== undefined || error.cancelled === true)) {
        throw error
      }
      // Without a returned token, reconcile by sessionId when the user retries.
      const action = this.sessionStop()
      this.stopAction = action
      this.dialStopMarkedUnknown = true
      this.stopFence.markUnknown(this, action)
      const detail = error instanceof Error ? error.message : String(error)
      throw new LiveCallError(`语音启动结果未确认，暂不能重拨。${detail}`, 'network', undefined, 'CALL_STOP_UNCONFIRMED')
    } finally {
      if (this.pendingCall === request) this.pendingCall = undefined
    }
  }

  private sessionStop(): () => Promise<void> {
    const action = async (): Promise<void> => {
      await stopLiveSessionConfirmed(this.sessionId)
      if (this.stopAction === action) this.stopAction = undefined
    }
    return action
  }

  private tokenStop(token: string): () => Promise<void> {
    const action = async (): Promise<void> => {
      this.unconfirmedToken = token
      await stopLiveCallConfirmed(token)
      this.lastConfirmedToken = token
      if (this.unconfirmedToken === token) this.unconfirmedToken = undefined
      if (this.stopAction === action) this.stopAction = undefined
    }
    return action
  }

  private closeLateCall(token: string): Promise<void> {
    if (this.lastConfirmedToken === token) return Promise.resolve()
    const action = this.stopAction ?? this.tokenStop(token)
    this.stopAction = action
    return this.stopFence.track(this, action)
  }

  private initiateStop(error?: string, kind?: LiveFailureKind, code?: LiveClientErrorCode): Promise<void> {
    const token = this.callToken ?? this.unconfirmedToken
    const pendingCall = this.pendingCall
    const skipTrack = this.dialStopMarkedUnknown && code === 'CALL_STOP_UNCONFIRMED'
    this.dialStopMarkedUnknown = false
    this.callToken = undefined
    if (this.stopAction === undefined || this.stopFence.state === 'clear') {
      if (token !== undefined) this.stopAction = this.tokenStop(token)
      else if (pendingCall !== undefined) {
        const action = async (): Promise<void> => {
          let call: LiveCallResponse
          try {
            call = await pendingCall
          } catch (error) {
            if (error instanceof LiveCallError && (error.status !== undefined || error.cancelled === true)) {
              if (this.stopAction === action) this.stopAction = undefined
              return
            }
            const sessionAction = this.sessionStop()
            if (this.stopAction === action) this.stopAction = sessionAction
            this.stopFence.markUnknown(this, sessionAction)
            throw error
          }
          const tokenAction = this.tokenStop(call.callToken)
          if (this.stopAction === action) this.stopAction = tokenAction
          try {
            await tokenAction()
          } catch (error) {
            this.stopFence.markUnknown(this, tokenAction)
            throw error
          }
        }
        this.stopAction = action
      }
    }
    const stopping = this.stopAction === undefined || skipTrack
      ? Promise.resolve()
      : this.stopFence.track(this, this.stopAction)
    this.startGen += 1
    this.starting = false
    this.pttHolding = false
    this.pttStandby = false
    this.pttStandbyOnReady = false
    this.bargeInStreak = 0
    this.lastActiveOutputAt = 0
    this.lastActiveOutputLevel = 0
    this.firstInputLevelLogged = false
    this.clearPttTimers()
    this.audioReconnecting = false
    this.clearAudioReconnectTimer()
    this.startAbort?.abort()
    this.startAbort = undefined
    this.rejectSessionProof(new Error('Live voice start was cancelled'))
    this.sessionProofReady = false
    this.pendingPhase = undefined
    this.deferredListening = false
    this.stopEvents?.()
    this.stopEvents = undefined
    this.peer?.clearPlayback?.()
    this.peer?.setMuted(true)
    this.peer?.close()
    this.peer = undefined
    const audio = this.callAudio
    this.callAudio = undefined
    if (audio !== undefined) {
      audio.context.removeEventListener('statechange', audio.syncState)
      if (audio.context.state !== 'closed') {
        void audio.context.close().catch(() => { console.warn('[avenlo-voice] call audio context close failed') })
      }
    }
    this.patch({
      phase: 'idle',
      stage: undefined,
      dialStartedAt: undefined,
      connectedAt: undefined,
      muted: false,
      silent: undefined,
      inputLevel: 0,
      outputLevel: 0,
      capture: undefined,
      mediaWarning: undefined,
      replyTextOnly: undefined,
      usageSource: undefined,
      usageMetrics: undefined,
      receipts: stopTrackingLiveTaskReceipts(this.state.receipts),
      ...error === undefined
        ? { error: this.state.error, errorKind: this.state.errorKind, errorCode: this.state.errorCode }
        : { error, errorKind: kind, errorCode: code },
    })
    return stopping
  }

  /** @returns 确认 Host 已处理原通话关闭；未知或失败会拒绝。 */
  stopConfirmed(): Promise<void> { return this.initiateStop() }

  /** 对未确认的停止或拨号结果向 Host 发起对账关闭，并在成功后清除未确认错误。 */
  async retryStop(): Promise<void> {
    try {
      await this.stopFence.retry()
      if (!this.disposed && this.state.phase === 'idle' && this.state.errorCode === 'CALL_STOP_UNCONFIRMED') {
        this.patch({ error: undefined, errorKind: undefined, errorCode: undefined })
      }
    } catch (error) {
      if (!this.disposed && this.state.phase === 'idle') {
        const kind = liveFailureKind(error)
        this.patch({
          error: error instanceof Error ? error.message : String(error),
          errorKind: kind === 'unknown' ? 'network' : kind,
          errorCode: 'CALL_STOP_UNCONFIRMED',
        })
      }
      throw error
    }
  }

  /** 结束本地音画；关闭失败由拥有者门槛保留，不改变旧调用方的返回语义。 */
  async stop(error?: string, kind?: LiveFailureKind, code?: LiveClientErrorCode): Promise<void> {
    const awaitingDial = this.callToken === undefined && this.unconfirmedToken === undefined && this.pendingCall !== undefined
    const stopping = this.initiateStop(error, kind, code)
    if (awaitingDial) {
      void stopping.catch(() => { console.warn('[avenlo-voice] pending call stop remains unconfirmed') })
      return
    }
    try { await stopping } catch { /* 未确认状态由 stopFence 保存并阻止后续启动。 */ }
  }

  private handleEvent(event: LiveUiEvent): void {
    if (event.type === 'ready') {
      const dialStart = this.state.dialStartedAt ?? Date.now()
      console.info(`[avenlo-voice] +${Date.now() - dialStart}ms ready event`)
      this.markSessionProofReady()
      return
    }
    if (event.type === 'silent') {
      this.patch({ silent: event.silent })
      return
    }
    if (event.type === 'phase') {
      if (this.starting) {
        this.pendingPhase = event.phase
        return
      }
      if (this.state.muted) {
        if (this.pttStandby && (event.phase === 'working' || event.phase === 'speaking')) {
          this.deferredListening = false
          this.patch({
            phase: event.phase,
            ...(event.phase === 'working' ? { outputLevel: 0 } : {}),
            stage: undefined,
            dialStartedAt: undefined,
          })
          return
        }
        if (this.pttStandby && event.phase === 'listening') {
          if (this.state.phase === 'speaking' && this.peer?.isPlayingOutput?.() === true) {
            this.deferredListening = true
            return
          }
          this.deferredListening = false
          this.patch({ phase: 'muted', outputLevel: 0 })
          return
        }
        // Keep the real phase so unmuting does not resurrect a finished task.
        this.deferredListening = false
        this.phaseBeforeMute = event.phase
        return
      }
      if (event.phase === 'listening' && this.state.phase === 'speaking' && this.peer?.isPlayingOutput?.() === true) {
        this.deferredListening = true
        return
      }
      this.deferredListening = false
      const phase = event.phase
      this.patch({
        phase,
        ...(phase === 'listening' || phase === 'working' ? { outputLevel: 0 } : {}),
        ...event.phase === 'listening' || event.phase === 'speaking' || event.phase === 'working' || event.phase === 'error'
          ? { stage: undefined, dialStartedAt: undefined }
          : {},
      })
      return
    }
    if (event.type === 'transcript') {
      this.patch({
        transcript: event.transcript
          ? { role: event.transcript.role, text: event.transcript.text, final: event.transcript.final }
          : undefined,
        ...(event.transcript?.role === 'user' && event.transcript.final ? { replyTextOnly: undefined } : {}),
        ...this.starting ? {} : { stage: undefined },
      })
      return
    }
    if (event.type === 'reply-text-only') {
      this.patch({ replyTextOnly: true })
      return
    }
    if (event.type === 'task-receipt') {
      this.patch({ receipts: mergeLiveTaskReceipt(this.state.receipts, event.receipt) })
      return
    }
    if (event.type === 'usage') {
      this.patch({ usageSource: event.source, usageMetrics: event.metrics })
      return
    }
    if (event.type === 'error') {
      void this.stop(event.message, event.kind, event.code)
      return
    }
    void this.stop()
  }

  private isDialCurrent(gen: number): boolean { return gen === this.startGen && this.state.phase !== 'idle' }

  private hasPeer(): boolean { return this.peer !== undefined }

  private waitForSessionProof(ms: number, subject = 'Live voice session'): Promise<void> {
    if (this.sessionProofReady) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.sessionProofWaiter = undefined
        reject(new Error(`${subject} did not become ready within 20 seconds.`))
      }, ms)
      this.sessionProofWaiter = { resolve, reject, timer }
    })
  }

  private markSessionProofReady(): void {
    if (!this.sessionProofReady) this.trace('session-proof')
    this.sessionProofReady = true
    const waiter = this.sessionProofWaiter
    if (!waiter) return
    window.clearTimeout(waiter.timer)
    this.sessionProofWaiter = undefined
    waiter.resolve()
  }

  private rejectSessionProof(error: Error): void {
    const waiter = this.sessionProofWaiter
    if (!waiter) return
    window.clearTimeout(waiter.timer)
    this.sessionProofWaiter = undefined
    waiter.reject(error)
  }

  private trace(label: string): void {
    const started = this.state.dialStartedAt
    const elapsed = started === undefined ? 0 : Date.now() - started
    console.log(`[avenlo-voice] +${elapsed}ms ${label}`)
  }

  private patch(patch: Partial<LiveClientState>): void {
    this.state = { ...this.state, ...patch }
    for (const listener of this.listeners) listener(this.state)
  }
}

function liveFailureKind(error: unknown): LiveFailureKind {
  if (typeof error !== 'object' || error === null || !('kind' in error)) return 'unknown'
  const kind = error.kind
  return typeof kind === 'string' && isLiveFailureKind(kind) ? kind : 'unknown'
}

function loadVoice(): LiveVoice {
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
      } catch {
        // Ignore storage write refusal; return the migrated value anyway.
      }
      return migrated
    }
    return DEFAULT_LIVE_VOICE
  } catch {
    return DEFAULT_LIVE_VOICE
  }
}

function saveVoice(voice: LiveVoice): void {
  try {
    window.localStorage.setItem(VOICE_KEY, voice)
  } catch {
    // Private mode can refuse localStorage.
  }
}
