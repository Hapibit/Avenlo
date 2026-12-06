import type { VoiceProviderKind } from '../kinds.js'
import type { LiveClientMessage, LiveServerEvent } from '../protocol.js'

/** 支持的实时语音底层服务提供方类型。 */
export type { VoiceProviderKind }
/** 实时语音会话底层传输通道类型。 */
export type VoiceTransport = 'aliyun-websocket'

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
