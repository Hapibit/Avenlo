import type { RealtimeFrame } from '../realtime-frame.js'
import type { VoiceProviderKind } from '../kinds.js'
import type { LiveClientMessage, LiveServerEvent } from '../protocol.js'
import type { SkydiveOmniFastAction } from '../skydive-reflex.js'

export type { SkydiveOmniFastAction }

/** 支持的实时语音底层服务提供方类型。 */
export type { VoiceProviderKind }
/** 实时语音会话底层传输通道类型。 */
export type VoiceTransport = 'aliyun-websocket' | 'aliyun-webrtc'

export interface VoiceProviderStatus {
  kind: VoiceProviderKind
  ready: boolean
  baseUrl?: string
  model?: string
  voiceId?: string
  hasKey: boolean
  voices: readonly { value: string; label: string }[]
  error?: string
}

export interface VoiceProviderStart {
  skydive?: true
  /** Preferred upstream transport; `'aliyun-webrtc'` requires a valid client `offerSdp`. */
  transport?: VoiceTransport
  /** Client-generated WebRTC Offer SDP (with H.264 screen video + Opus audio + `oai-events` DataChannel). */
  offerSdp?: string
  /** Installed only for a Skydive call with explicit visual sharing consent. */
  readScreenFrame?: () => Promise<RealtimeFrame | undefined>
  sessionId: string
  realtimeSessionId: string
  voice: string
  instructions: string
  signal: AbortSignal
}

export interface VoiceProviderEvents {
  onEvent(event: LiveServerEvent): void
  onClose(reason: string): void
  onAudio?(pcm16: Buffer, responseId?: string): void
  /** Synthesis completed on the provider side for the given response. */
  onSpeechFinished?(responseId: string): void
  /** User speech endpoint detected by VAD/ASR. The provider item ID may also identify its final transcript. */
  onSpeechStopped?(itemId?: string): void
  /** Recognition of a still-open speech segment has advanced. */
  onSpeechProgress?(itemId: string): void
  /** Final recognition result with provider-assigned unique identity. */
  onFinalTranscript?(id: string, text: string): void
  /** A failed recognition or disconnected input stream invalidated pending desktop commands. */
  onInputInvalidated?(itemId?: string): void
  /** Single-brain realtime video+audio model started streaming a Skydive visual fast action. */
  onSkydiveFastActionStarted?(itemId: string): void
  /** Single-brain realtime video+audio model proposed a direct Skydive visual fast action. */
  onSkydiveFastAction?(itemId: string, callId: string, action: SkydiveOmniFastAction): void
  /** Realtime model explicitly requested escalating a Skydive task to the backend planner via `voice_delegate_task`. */
  onSkydiveEscalationRequested?(itemId: string, callId: string, text: string): void
  /** Realtime voice model requested ending the active call after a brief spoken farewell. */
  onEndCallRequested?(callId: string, reason?: string): void
  /** Provider finished a response turn (allows fast-action waiters to fall back immediately when unused). */
  onProviderResponseEnded?(hadFastAction: boolean, itemId?: string, cancelled?: boolean): void
}

export interface VoiceProviderSession {
  readonly kind: VoiceProviderKind
  readonly callId: string
  readonly transport: VoiceTransport
  readonly answer?: string
  /** When true, only the bound Session supplies content for speech. */
  readonly sessionOwned?: boolean
  /**
   * 异步预热指定 `responseId` 的流式 TTS 连接与 `run-task` 握手，不阻塞当前流式解析。
   * @param responseId - 本轮语音合成响应的唯一标识。
   */
  prepareSpeech?(responseId: string): void | Promise<void>
  speak?(text: string, responseId: string): Promise<void>
  /** Push one incremental sentence into the TTS stream for `responseId`, reusing the open task. */
  speakSegment?(text: string, responseId: string, options?: { finish?: boolean }): Promise<void>
  /** Finish the streaming TTS input for `responseId` once no more text remains. */
  finishSpeech?(responseId: string): Promise<void>
  connect(): Promise<void>
  send(message: LiveClientMessage): Promise<void>
  sendAudio(pcm16: Buffer): Promise<void>
  /** Invalidate uncommitted Skydive audio and any screen frame being encoded for that input. */
  discardInputAudio?(): Promise<void>
  /** Clear any pending input-audio discard barrier when Skydive microphone input resumes. */
  resumeInputAudio?(): void
  /** Attach the client `oai-events` DataChannel relay sender for WebRTC sessions. */
  attachWebRtcSender?(send: (payload: Record<string, unknown>) => void): () => void
  /** Notify a WebRTC session that the client's `oai-events` DataChannel is open. */
  handleWebRtcOpen?(): void
  /** Deliver an inbound JSON event received on the client's `oai-events` DataChannel. */
  handleWebRtcEvent?(payload: Record<string, unknown>): void
  /** Notify a WebRTC session that the client's `oai-events` DataChannel closed unexpectedly. */
  notifyWebRtcClosed?(reason: string): void
  /** Send a deferred `function_call_output` receipt for a host-handled realtime tool call. */
  respondToFunctionCall?(callId: string, output: string): void
  /** Reply with `function_call_output` and request one host-attributed continuation response for an active Skydive task. */
  requestToolContinuation?(
    callId: string,
    output: string,
    attribution: { readonly itemId: string; readonly taskId: string },
  ): boolean
  cancelSpeech(): Promise<void>
  close(): Promise<void>
}

export interface VoiceProvider {
  readonly kind: VoiceProviderKind
  /** 为 `true` 时表示仅由绑定的 Session 产出语音，拨号阶段无需构造 Omni 对话指令。 */
  readonly sessionOwned?: boolean
  status(): Promise<VoiceProviderStatus>
  start(input: VoiceProviderStart, events: VoiceProviderEvents): Promise<VoiceProviderSession>
}
