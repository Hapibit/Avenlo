import { pickDefined } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { closeAudioContext, shortTraceCallId } from './audio-utils.js'
import { prepareAliyunCapture, type PreparedCapture } from './capture-prepare.js'
import { MicrophoneAccessError } from './microphone-error.js'
import { DEFAULT_LIVE_VOICE, type LiveVoice, resolveLiveVoice } from '../voices.js'
import { isLiveClientErrorCode, type LiveClientErrorCode, type LiveFailureKind, type VoiceProviderKind } from '../kinds.js'
import { liveFailureKind, LiveVoiceStopFence, loadVoice, statusFetchFailure } from './session-helpers.js'
import {
  callOwnerOf, chooseStoredVoice, isConversationCallOwner, LiveVoiceOwnerBase, storedLiveVoice,
  subscribeStoredVoice, type CallLaunchIntent, type LiveCallOwner, type LiveVoiceActivity,
} from './owner.js'
import type { LiveUsageMetric, LiveUsageSource } from '../protocol.js'
import {
  cancelLiveSpeech, fetchLiveStatus, LiveCallError, startLiveCall, stopLiveCallConfirmed,
  stopLiveSessionConfirmed, subscribeLiveEvents, type LiveCallResponse, type LiveCallTransport,
  type LiveStatus, type LiveUiEvent, type LiveVideoTelemetry,
} from './api.js'
import { createAliyunPeer } from './aliyun.js'
import { canUseAliyunWebRtc } from './aliyun-webrtc.js'
import { dialAliyunWebRtcCall } from './webrtc-dial.js'
import { shouldGateEcho } from './levels.js'
import type { LivePhase } from '../protocol.js'
import {
  mergeLiveTaskReceipt,
  stopTrackingLiveTaskReceipts,
  type LiveTaskReceipt,
} from '../receipts.js'

const AUDIO_RECONNECT_DELAYS_MS = [250, 1_000, 3_000] as const
const AUDIO_RECONNECT_FLAP_WINDOW_MS = 60_000
const AUDIO_RECONNECT_MAX_CYCLES_PER_WINDOW = 5
const ECHO_TAIL_WINDOW_MS = 150
const BARGE_IN_MIN_LEVEL = 0.10
const BARGE_IN_ECHO_RATIO = 0.85
const BARGE_IN_REQUIRED_FRAMES = 2
/** Delay after PTT key/button release before committing buffered speech and muting mic (prevents tail clipping). */
export const PTT_COMMIT_TAIL_MS = 100
/** Warm standby duration in milliseconds after PTT release before auto-closing the idle voice session (3 minutes). */
export const PTT_STANDBY_TIMEOUT_MS = 3 * 60_000
const PTT_COMMIT_FRAME_PREFIX = '__ptt_commit__:'

export {
  chooseStoredVoice,
  LiveVoiceStopFence,
  storedLiveVoice,
  subscribeStoredVoice,
  type CallLaunchIntent,
  type LiveVoiceActivity,
}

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

export type LiveClientListener = (state: LiveClientState) => void

/** 拥有同一 Client 中按 Session 唯一的语音会话及其停止门槛。 */
export class LiveVoiceOwner extends LiveVoiceOwnerBase<LiveClientSession> {
  constructor() {
    super((sessionId, stopFence, canDial, prepareDial, releaseDial) =>
      new LiveClientSession(sessionId, stopFence, canDial, prepareDial, releaseDial))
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
  private readonly lateStops = new Map<string, object>()
  private dialStopMarkedUnknown = false
  private callIntent: CallLaunchIntent = {}
  private lastConfirmedToken: string | undefined
  private phaseBeforeMute: LivePhase | undefined
  private startAbort: AbortController | undefined
  private starting = false
  private preparingDial = false
  private startGen = 0
  private sessionProofReady = false
  private pendingPhase: LivePhase | undefined
  private deferredListening = false
  private audioReconnectTimer: ReturnType<typeof setTimeout> | undefined
  private audioReconnecting = false
  private audioReconnectTimestamps: number[] = []
  private statusFetchError: { readonly message: string; readonly kind: LiveFailureKind; readonly code?: LiveClientErrorCode } | undefined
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
    timer: ReturnType<typeof setTimeout>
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

  constructor(
    private readonly sessionId: string,
    private readonly stopFence = new LiveVoiceStopFence(),
    private readonly canDial: (intent: CallLaunchIntent) => boolean = () => true,
    private readonly prepareDial: (intent: CallLaunchIntent) => Promise<boolean | void> | undefined = () => undefined,
    private readonly releaseDial: () => void = () => {},
  ) {
    this.unsubscribeVoice = subscribeStoredVoice(() => {
      const next = loadVoice()
      if (next === this.state.voice) return
      if (this.state.phase !== 'idle' || this.starting || this.preparingDial) return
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

  get callOwner(): 'chat' | 'skydive' | 'pet' { return callOwnerOf(this.callIntent) }
  get petCallId(): string | undefined { return this.callOwner === 'pet' ? this.callIntent.petId : undefined }
  ownedBy(intent: CallLaunchIntent): boolean {
    return this.callOwner === callOwnerOf(intent) && (this.callOwner !== 'pet' || this.petCallId === intent.petId)
  }

  /** The control bar may subscribe to this call's captions even when visual sharing is off. */
  get skydiveActive(): boolean {
    return this.callIntent.skydive === true && !this.disposed && this.state.phase !== 'idle' && this.state.phase !== 'error'
  }

  /** Per-call consent to share approved windows. No frame is available until the desktop grants access. */
  get skydiveShareEnabled(): boolean {
    return this.skydiveActive && this.callIntent.shareScreen === true
  }

  get snapshot(): LiveClientState {
    return this.state
  }

  subscribe(listener: LiveClientListener): () => void {
    this.listeners.add(listener)
    listener(this.state)
    return () => { this.listeners.delete(listener) }
  }

  async refreshStatus(expectedGen?: number, dial = false): Promise<void> {
    try {
      const status = dial ? await fetchLiveStatus(this.startAbort?.signal, false, true) : await fetchLiveStatus()
      if (expectedGen !== undefined && expectedGen !== this.startGen) return
      this.statusFetchError = undefined
      const effectiveVoice = resolveLiveVoice(
        status.voiceId ?? status.provider?.voiceId ?? status.defaultVoice,
        { fallback: status.defaultVoice },
      )
      this.patch({
        status,
        provider: status.provider?.kind,
        ...pickDefined({ silent: status.silent }),
        ...(!this.starting && this.state.phase === 'idle' ? { voice: effectiveVoice } : {}),
      })
    } catch (error) {
      if (expectedGen !== undefined && expectedGen !== this.startGen) return
      const failure = statusFetchFailure(error)
      this.statusFetchError = failure
      this.patch({
        status: {
          ready: false,
          voices: [],
          defaultVoice: DEFAULT_LIVE_VOICE,
        },
        error: failure.message,
        errorKind: failure.kind,
        errorCode: failure.code,
        errorOwner: undefined,
      })
    }
  }

  setVoice(voice: LiveVoice): void {
    chooseStoredVoice(voice)
    if (this.state.voice !== voice) this.patch({ voice })
  }

  async switchVoice(voice: LiveVoice): Promise<void> {
    const previous = this.state.voice
    this.setVoice(voice)
    if (voice === previous) return
    if (this.state.phase === 'idle' && !this.starting) return
    const intent = this.callIntent
    await this.stop()
    await this.start(intent)
  }

  async toggle(intent: CallLaunchIntent = {}): Promise<void> {
    if (this.state.phase !== 'idle') {
      const shared = isConversationCallOwner(this.callOwner) && isConversationCallOwner(callOwnerOf(intent))
      if (!this.ownedBy(intent) && !shared) return
      await this.stop()
      return
    }
    await this.start(intent)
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
      errorOwner: undefined,
      microphoneBlocked: undefined,
    })
  }

  /** Stop accepting new desktop commands while keeping this real-time call connected. */
  muteSkydiveInput(): void {
    if (this.skydiveActive && !this.state.muted) this.toggleMute()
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
      ...(muted && this.callIntent.skydive ? { transcript: undefined } : {}),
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
   * - `active = false`: waits 100ms to capture trailing syllables, sends an immediate PTT commit frame, mutes the mic,
   *   and keeps the session warm in standby for 3 minutes (`PTT_STANDBY_TIMEOUT_MS`) while allowing assistant replies to play.
   * @param active - Whether the PTT trigger is currently held down.
   */
  async setPushToTalk(active: boolean, intent: CallLaunchIntent = {}): Promise<void> {
    if (this.disposed || (this.state.phase !== 'idle' && !this.ownedBy(intent))) return
    this.clearPttTimers()
    if (active) {
      this.pttHolding = true
      this.pttStandby = false
      this.pttStandbyOnReady = false
      if (this.state.phase === 'idle' && !this.starting) {
        if (this.state.muted) this.patch({ muted: false })
        await this.start(intent)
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
    void stopping.catch((error: unknown) => {
      console.debug('[avenlo-voice] panicStopLocal remote stop deferred:', error)
    })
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
    void cancelLiveSpeech(token).catch((error: unknown) => {
      // A call that ended between the click and the request needs no retry.
      console.debug('[avenlo-voice] cancelLiveSpeech skipped after call close:', error)
    })
  }

  private resetTurnState(): void {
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
    this.sessionProofReady = false
    this.pendingPhase = undefined
    this.deferredListening = false
  }

  private peerOptionsFor(
    gen: number,
    call: LiveCallResponse,
    abort: AbortController,
    context: AudioContext,
    dialStart: number,
    startMuted: boolean,
    onClose: (reason: string, detail?: { readonly code?: number; readonly serverClosed?: boolean }) => void,
    preparedCapture?: PreparedCapture,
  ) {
    return {
      context,
      callToken: call.callToken,
      callId: call.callId,
      audioPath: call.audioPath,
      startMuted,
      skydive: this.callIntent.skydive === true,
      signal: abort.signal,
      ...(preparedCapture === undefined ? {} : { preparedCapture }),
      onInputLevel: (level: number) => { this.handleInputLevel(gen, dialStart, level) },
      onOutputLevel: (level: number) => { this.updateOutputLevel(gen, level) },
      onPlaybackIdle: (responseId?: string) => { this.handlePlaybackIdle(gen, responseId) },
      onMicrophoneEnded: (reason: string) => {
        if (gen === this.startGen && this.state.phase !== 'idle') void this.stop(reason, 'media')
      },
      onMicrophoneMuted: (micMuted: boolean) => {
        if (gen !== this.startGen || this.state.phase === 'idle') return
        if (micMuted) {
          this.patch({ mediaWarning: 'media.microphoneMuted' })
        } else if (this.state.mediaWarning === 'media.microphoneMuted') {
          this.patch({ mediaWarning: context.state === 'running' ? undefined : 'media.playbackBlocked' })
        }
      },
      onClose,
    }
  }

  private openCallAudio(): AudioContext {
    const context = new AudioContext({ latencyHint: 'interactive' })
    const syncState = (): void => {
      if (this.callAudio?.context !== context) return
      this.patch({ mediaWarning: context.state === 'running' ? undefined : 'media.playbackBlocked' })
    }
    this.callAudio = { context, syncState }
    context.addEventListener('statechange', syncState)
    this.retryPlayback()
    return context
  }

  private canStillStartAfterAwait(): boolean {
    return !this.disposed && this.state.phase === 'idle'
  }

  async start(intent: CallLaunchIntent = {}): Promise<void> {
    if (this.disposed || this.starting || this.preparingDial || this.state.phase !== 'idle') return
    const requestedOwner = callOwnerOf(intent)
    if (!this.canDial(intent)) {
      this.patch({
        error: '已有通话正在进行，请先在原入口结束通话。', errorKind: 'session', errorCode: 'CALL_BUSY', errorOwner: requestedOwner,
      })
      return
    }
    const prepGen = this.startGen
    const stopPeerPromise = this.prepareDial(intent)
    if (stopPeerPromise !== undefined) {
      this.preparingDial = true
      let admitted: boolean | void
      try {
        admitted = await stopPeerPromise
      } finally {
        this.preparingDial = false
      }
      if (admitted === false || prepGen !== this.startGen || !this.canStillStartAfterAwait()) {
        this.releaseDial()
        return
      }
      if (!this.canDial(intent)) {
        this.releaseDial()
        this.patch({
          error: '已有通话正在进行，请先在原入口结束通话。', errorKind: 'session', errorCode: 'CALL_BUSY', errorOwner: requestedOwner,
        })
        return
      }
    }
    if (this.stopFence.state !== 'clear') {
      this.releaseDial()
      this.patch({
        error: '上次语音启动或停止结果未确认，暂不能重拨。',
        errorKind: 'network',
        errorCode: 'CALL_STOP_UNCONFIRMED',
        errorOwner: requestedOwner,
      })
      return
    }
    this.audioReconnectTimestamps = []
    this.callIntent = intent
    const gen = ++this.startGen
    const abort = new AbortController()
    this.startAbort = abort
    this.starting = true
    this.dialStopMarkedUnknown = false
    this.statusFetchError = undefined
    this.resetTurnState()
    this.patch({
      phase: 'connecting',
      stage: intent.skydive ? 'dial.offer' : 'dial.mic',
      dialStartedAt: Date.now(),
      error: undefined,
      errorKind: undefined,
      errorCode: undefined,
      errorOwner: undefined,
      microphoneBlocked: false,
      transcript: undefined,
      voice: loadVoice(),
    })
    try {
      // Ordinary calls unlock playback on the user gesture. Skydive checks Omni before any audio access.
      const context = intent.skydive ? undefined : this.openCallAudio()
      let status: LiveStatus | undefined
      if (intent.skydive) {
        status = await fetchLiveStatus(abort.signal, true)
        if (gen !== this.startGen) return
        if (status.skydive !== true || status.provider?.kind !== 'aliyun') {
          throw new LiveCallError('Skydive requires Bailian realtime voice.', 'signaling', undefined, 'SKYDIVE_REALTIME_REQUIRED')
        }
        this.patch({ provider: status.provider.kind })
      } else {
        await this.refreshStatus(gen, true)
        if (gen !== this.startGen) return
        const fetchError = this.getStatusFetchError()
        if (fetchError !== undefined) {
          throw new LiveCallError(fetchError.message, fetchError.kind, undefined, fetchError.code)
        }
        status = this.state.status
      }
      if (status?.ready !== true) {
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
      const aligned = status.voiceId ?? status.provider?.voiceId ?? status.defaultVoice
      if (aligned) {
        this.patch({ voice: resolveLiveVoice(aligned, { fallback: status.defaultVoice }) })
      }
      const allowWebRtc = intent.skydive === true && intent.shareScreen === true && status.webrtc === true && canUseAliyunWebRtc()
      await this.startAliyun(gen, abort, context ?? this.openCallAudio(), allowWebRtc)
    } catch (error) {
      if (!this.isDialCurrent(gen)) return
      this.patch({ microphoneBlocked: error instanceof MicrophoneAccessError })
      await this.stop(
        error instanceof Error ? error.message : String(error),
        liveFailureKind(error),
        error instanceof LiveCallError && isLiveClientErrorCode(error.code)
          ? error.code
          : intent.skydive ? undefined : this.state.status?.provider?.errorCode,
      )
    } finally {
      this.releaseDial()
      if (this.startAbort === abort) this.startAbort = undefined
      if (gen === this.startGen) this.starting = false
    }
  }

  /** 阿里云拨号：Skydive 共享屏幕且工作空间支持时优先走 H.264/WebRTC 视频流，否则自动回落 WebSocket。 */
  private async startAliyun(gen: number, abort: AbortController, context: AudioContext, allowWebRtc = false): Promise<void> {
    if (allowWebRtc) {
      const connected = await this.tryStartAliyunWebRtc(gen, abort, context)
      if (connected || gen !== this.startGen || abort.signal.aborted) return
    }
    this.patch({ stage: 'dial.offer', transport: 'aliyun-websocket', videoTelemetry: undefined })
    const preparedCapture = this.callIntent.skydive ? undefined : prepareAliyunCapture(context, abort.signal)
    const request = startLiveCall({
      ...this.callIntent,
      sessionId: this.sessionId,
      voice: this.state.voice,
      signal: abort.signal,
    })
    let handedToDial = false
    try {
      const call = await this.receiveCall(request, gen)
      if (gen !== this.startGen) {
        try {
          await this.closeLateCall(call.callToken)
        } catch (error) {
          console.debug('[avenlo-voice] closeLateCall retained by stopFence:', error)
        }
        return
      }
      this.callToken = call.callToken
      if (this.callIntent.skydive && (call.skydive !== true || call.shareScreen !== (this.callIntent.shareScreen === true))) {
        throw new LiveCallError('Host did not confirm Skydive realtime voice.', 'signaling', undefined, 'SKYDIVE_REALTIME_REQUIRED')
      }
      this.stopEvents = subscribeLiveEvents(call.callToken, (event) => {
        if (gen === this.startGen) this.handleEvent(event)
      })
      const dialStart = this.state.dialStartedAt ?? Date.now()
      const traceCall = shortTraceCallId(call.callId)
      console.info(`[avenlo-voice] trace call=${traceCall} turn=0 mode=dial stage=dial_click ts=${dialStart} elapsedMs=0`)
      this.patch({ stage: 'dial.mic', transport: call.transport })
      handedToDial = true
      await this.completeAliyunDial(gen, call, abort, context, preparedCapture)
    } finally {
      if (!handedToDial) preparedCapture?.dispose()
    }
  }

  /**
   * 尝试建立连续 H.264 / WebRTC 桌面视频 + 双向音频直连。
   * 若用户取消屏幕共享或上游 SDP 协商不可用，自动清理并返回 `false` 回落 WebSocket。
   */
  private async tryStartAliyunWebRtc(gen: number, abort: AbortController, context: AudioContext): Promise<boolean> {
    const dialStart = this.state.dialStartedAt ?? Date.now()
    const outcome = await dialAliyunWebRtcCall({
      sessionId: this.sessionId,
      intent: this.callIntent,
      voice: this.state.voice,
      abort,
      context,
      dialStart,
      isCurrent: () => gen === this.startGen,
      onStage: (stage) => { this.patch({ stage, transport: 'aliyun-webrtc', videoTelemetry: undefined }) },
      receiveCall: request => this.receiveCall(request, gen),
      closeLateCall: token => this.closeLateCall(token),
      bindLiveCall: (call) => {
        this.callToken = call.callToken
        this.stopEvents = subscribeLiveEvents(call.callToken, (event) => {
          if (gen === this.startGen) this.handleEvent(event)
        })
      },
      cleanupBoundCall: async () => {
        if (this.callToken === undefined) return
        const failedToken = this.callToken
        this.callToken = undefined
        this.stopEvents?.()
        this.stopEvents = undefined
        await this.closeLateCall(failedToken).catch((closeErr: unknown) => {
          console.debug('[avenlo-voice] failed webrtc call cleanup skipped:', closeErr)
        })
        if (this.unconfirmedToken === failedToken) this.unconfirmedToken = undefined
      },
      onInputLevel: (level) => { this.handleInputLevel(gen, dialStart, level) },
      onOutputLevel: (level) => { this.updateOutputLevel(gen, level) },
      onPlaybackIdle: () => { this.handlePlaybackIdle(gen) },
      onVideoTelemetry: (telemetry) => {
        if (gen === this.startGen && this.state.phase !== 'idle') this.patch({ videoTelemetry: telemetry })
      },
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
      onScreenShareEnded: (reason) => {
        if (gen === this.startGen && this.state.phase !== 'idle') void this.stop(reason, 'media')
      },
      onClose: (reason) => {
        if (gen === this.startGen && this.state.phase !== 'idle') void this.stop(reason, 'media')
      },
    })
    if (outcome.status === 'fallback') return false
    if (outcome.status === 'stale') return true
    this.peer = outcome.peer
    outcome.peer.setMuted(true)
    this.patch({ capture: outcome.peer.captureLabel, transport: 'aliyun-webrtc', stage: 'dial.ear' })
    await this.finalizeDialReady(gen, outcome.peer, outcome.call, outcome.dialStart, 'WebRTC live session')
    return true
  }

  /** 建立阿里云 WebSocket 音频对端，并等待 SSE ready 证明后宣布就绪。 */
  private async completeAliyunDial(
    gen: number,
    call: LiveCallResponse,
    abort: AbortController,
    context: AudioContext,
    preparedCapture?: PreparedCapture,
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
    const peer = await createAliyunPeer(
      this.peerOptionsFor(gen, call, abort, context, dialStart, true, handlePeerClose, preparedCapture),
    )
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
    await this.finalizeDialReady(gen, peer, call, dialStart, 'Live session')
  }

  /** 等待 Host `session.updated` 证明、解除拨号静音并切换至监听或 PTT 待机态。 */
  private async finalizeDialReady(
    gen: number,
    peer: { isMicrophoneUsable(): boolean; setMuted(muted: boolean): void },
    call: LiveCallResponse,
    dialStart: number,
    label: string,
  ): Promise<void> {
    await this.waitForSessionProof(20_000, label)
    if (gen !== this.startGen || !this.hasPeer()) return
    console.info(`[avenlo-voice] +${Date.now() - dialStart}ms session proof`)
    if (!peer.isMicrophoneUsable()) {
      throw new Error(`Microphone capture ended before the ${label.toLowerCase()} became ready.`)
    }
    const enterStandby = this.pttStandbyOnReady && !this.pttHolding
    this.pttStandbyOnReady = false
    const finalMuted = this.state.muted || enterStandby
    peer.setMuted(finalMuted)
    console.info(`[avenlo-voice] +${Date.now() - dialStart}ms microphone ${finalMuted ? 'muted' : 'live'}`)
    const traceCall = shortTraceCallId(call.callId)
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
    if (attempt === 1) {
      if (this.audioReconnecting) return
      const now = Date.now()
      this.audioReconnectTimestamps = this.audioReconnectTimestamps.filter(ts => now - ts < AUDIO_RECONNECT_FLAP_WINDOW_MS)
      if (this.audioReconnectTimestamps.length >= AUDIO_RECONNECT_MAX_CYCLES_PER_WINDOW) {
        this.audioReconnecting = false
        this.clearAudioReconnectTimer()
        void this.stop(lastReason, 'media')
        return
      }
      this.audioReconnectTimestamps.push(now)
    }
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
        const nextPeer = await createAliyunPeer(
          this.peerOptionsFor(gen, call, abort, context, dialStart, this.starting || this.state.muted, onClose),
        )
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
      const traceCall = shortTraceCallId(call.callId)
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
    if (this.unconfirmedToken === token && this.stopAction !== undefined) return this.stopFence.track(this, this.stopAction)
    const owner = this.lateStops.get(token) ?? {}
    this.lateStops.set(token, owner)
    return this.stopFence.track(owner, async () => {
      await stopLiveCallConfirmed(token)
      this.lastConfirmedToken = token
      if (this.unconfirmedToken === token) this.unconfirmedToken = undefined
      if (this.lateStops.get(token) === owner) this.lateStops.delete(token)
    })
  }

  private initiateStop(error?: string, kind?: LiveFailureKind, code?: LiveClientErrorCode): Promise<void> {
    const activeToken = this.callToken
    const token = activeToken ?? this.unconfirmedToken
    const pendingCall = this.pendingCall
    const skipTrack = this.dialStopMarkedUnknown && code === 'CALL_STOP_UNCONFIRMED'
    this.dialStopMarkedUnknown = false
    this.callToken = undefined
    if (activeToken !== undefined || this.stopAction === undefined || this.stopFence.state === 'clear') {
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
    this.preparingDial = false
    this.releaseDial()
    this.resetTurnState()
    this.startAbort?.abort()
    this.startAbort = undefined
    this.rejectSessionProof(new Error('Live voice start was cancelled'))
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
      closeAudioContext(audio.context, 'call audio context close failed')
    }
    const lastOwner = this.callOwner
    this.callIntent = {}
    this.patch({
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
      receipts: stopTrackingLiveTaskReceipts(this.state.receipts),
      ...error === undefined
        ? { error: this.state.error, errorKind: this.state.errorKind, errorCode: this.state.errorCode, errorOwner: this.state.errorOwner }
        : { error, errorKind: kind, errorCode: code, errorOwner: lastOwner },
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
        this.patch({ error: undefined, errorKind: undefined, errorCode: undefined, errorOwner: undefined })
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

  /** 结束本地音画；关闭失败由拥有者门槛保留。 */
  async stop(error?: string, kind?: LiveFailureKind, code?: LiveClientErrorCode): Promise<void> {
    const awaitingDial = this.callToken === undefined && this.unconfirmedToken === undefined && this.pendingCall !== undefined
    const stopping = this.initiateStop(error, kind, code)
    if (awaitingDial) {
      void stopping.catch((stopErr: unknown) => { console.warn('[avenlo-voice] pending call stop remains unconfirmed:', stopErr) })
      return
    }
    try {
      await stopping
    } catch (stopErr) {
      console.debug('[avenlo-voice] stop retained by stopFence:', stopErr)
    }
  }

  private handlePhaseEvent(phase: LivePhase): void {
    if (this.starting) {
      this.pendingPhase = phase
      return
    }
    if (this.state.muted) {
      if (this.pttStandby && (phase === 'working' || phase === 'speaking')) {
        this.deferredListening = false
        this.patch({
          phase,
          ...(phase === 'working' ? { outputLevel: 0 } : {}),
          stage: undefined,
          dialStartedAt: undefined,
        })
        return
      }
      if (this.pttStandby && phase === 'listening') {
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
      this.phaseBeforeMute = phase
      return
    }
    if (phase === 'listening' && this.state.phase === 'speaking' && this.peer?.isPlayingOutput?.() === true) {
      this.deferredListening = true
      return
    }
    this.deferredListening = false
    this.patch({
      phase,
      ...(phase === 'listening' || phase === 'working' ? { outputLevel: 0 } : {}),
      ...(phase === 'listening' || phase === 'speaking' || phase === 'working' || phase === 'error'
        ? { stage: undefined, dialStartedAt: undefined }
        : {}),
    })
  }

  private handleEvent(event: LiveUiEvent): void {
    switch (event.type) {
      case 'ready': {
        const dialStart = this.state.dialStartedAt ?? Date.now()
        console.info(`[avenlo-voice] +${Date.now() - dialStart}ms ready event`)
        this.markSessionProofReady()
        return
      }
      case 'silent':
        this.patch({ silent: event.silent })
        return
      case 'phase':
        this.handlePhaseEvent(event.phase)
        return
      case 'transcript':
        this.patch({
          transcript: event.transcript
            ? { role: event.transcript.role, text: event.transcript.text, final: event.transcript.final }
            : undefined,
          ...(event.transcript?.role === 'user' && event.transcript.final ? { replyTextOnly: undefined } : {}),
          ...(this.starting ? {} : { stage: undefined }),
        })
        return
      case 'reply-text-only':
        this.patch({ replyTextOnly: true })
        return
      case 'task-receipt':
        this.patch({ receipts: mergeLiveTaskReceipt(this.state.receipts, event.receipt) })
        return
      case 'usage':
        this.patch({ usageSource: event.source, usageMetrics: event.metrics })
        return
      case 'error':
        void this.stop(event.message, event.kind, event.code)
        return
      default:
        void this.stop()
    }
  }

  private isDialCurrent(gen: number): boolean { return gen === this.startGen && this.state.phase !== 'idle' }

  private getStatusFetchError() { return this.statusFetchError }

  private hasPeer(): boolean { return this.peer !== undefined }

  private waitForSessionProof(ms: number, subject = 'Live voice session'): Promise<void> {
    if (this.sessionProofReady) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const timer = globalThis.setTimeout(() => {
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
    globalThis.clearTimeout(waiter.timer)
    this.sessionProofWaiter = undefined
    waiter.resolve()
  }

  private rejectSessionProof(error: Error): void {
    const waiter = this.sessionProofWaiter
    if (!waiter) return
    globalThis.clearTimeout(waiter.timer)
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
