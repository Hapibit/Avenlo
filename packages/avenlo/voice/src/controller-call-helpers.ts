import type { Context } from '@deepseek-ai/cordis'
import type WebSocket from 'ws'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { PluginStateApi } from '@deepseek-ai/dsh-plugin-state'
import type { Duplex } from 'node:stream'
import type { VoiceDomainBinding } from './controller-helpers.js'
import type { LiveUiEvent } from './events.js'
import type { LiveTranscript } from './transcript.js'
import type { VoiceHangupPrecipitationPayload, VoiceSpokenTurn } from './hangup-precipitation.js'
import { briefErrorMessage, pickDefined } from './host-utils.js'
import type { VoiceCallIntent } from './kinds.js'
import type { VoiceProvider, VoiceProviderSession, VoiceTransport } from './provider/types.js'

/** 单路活跃实时语音通话控制句柄。 */
export interface LiveCallHandle {
  readonly callToken: string
  readonly callId: string
  readonly answer?: string
  readonly voice: string
  readonly sessionId: string
  readonly transport?: VoiceTransport
  subscribe(listener: (event: LiveUiEvent) => void): () => void
  /**
   * 挂载非 WebRTC 提供方的 PCM16 音频通道：入站二进制帧为 16 kHz 麦克风音频，
   * 出站二进制帧为提供方返回的 24 kHz 语音。可传 `ws` WebSocket 或 Node 双工流。
   */
  attachAudio?(socket: Duplex | WebSocket): void | Promise<void>
  /** 客户端回报指定响应音频已全部播放排空。 */
  notifyPlaybackDrained?(responseId: string): void
  /** 按住说话（PTT）开麦/松手立即提交控制。 */
  setPushToTalk?(active: boolean): void
  /** Cancel the provider's current spoken response without ending the call. */
  cancelSpeech(): Promise<void>
  close(): Promise<void>
}

/** `LiveCallRegistry` 构造时注入的提供方与会话状态选项。 */
export interface LiveCallProviderOptions {
  readonly aliyun?: VoiceProvider
  readonly env?: NodeJS.ProcessEnv
  /** Resolves the effective Aliyun voice for the call before connecting. */
  readonly resolveVoice?: (requestedVoice?: string) => string | Promise<string>
  /**
   * 可选单次拨号预解析回调，复用单次配置与凭据解析结果并提前判定是否由 Session 独占口播。
   */
  readonly prepareDial?: (input: VoiceCallIntent & {
    readonly sessionId: string
    readonly voice?: string
    readonly signal: AbortSignal
  }) => Promise<{
    readonly voice: string
    readonly sessionOwned?: boolean
    readonly provider?: VoiceProvider
  }>
  /** Builds the voice-model instructions for one session (persona/mood/mode etc.). */
  readonly instructions?: (sessionId: string, options?: VoiceCallIntent & { readonly refresh?: boolean }) => string | Promise<string>
  /** Host context for the call's disposable session-scoped `avenlo-voice` plugin state domain. */
  readonly ctx?: Context
  /** Optional `pluginState` service or accessor for callers without a full Cordis `Context`. */
  readonly pluginState?: PluginStateApi | (() => PluginStateApi | undefined)
  /** Quiet interval after recognition before a complete utterance is admitted. */
  readonly turnSettleMs?: number
  /** Safety timer while a continuation awaits another final transcript. */
  readonly turnContinuationMs?: number
  /** Optional non-blocking observer invoked asynchronously after hangup when meaningful speech was recorded. */
  readonly onCallTranscriptSettled?: (payload: VoiceHangupPrecipitationPayload) => void | Promise<void>
}

/** 启动单次独占实时语音通话的请求输入。 */
export interface LiveCallStart extends VoiceCallIntent {
  readonly sessionId: string
  readonly voice?: string
  readonly transport?: VoiceTransport
  readonly offerSdp?: string
  readonly canResume?: () => boolean
  readonly signal?: AbortSignal
}

/** 单个实时语音通话会话内部装配选项。 */
export interface LiveCallSessionOptions {
  readonly skydive?: true
  callToken: string
  callId: string
  answer?: string
  transport: VoiceTransport
  voice: string
  sessionId: string
  agent: Agent
  provider: VoiceProviderSession
  abort: AbortController
  voiceDomain?: VoiceDomainBinding
  hostCtx?: Context
  buildInstructions?: () => string | Promise<string>
  initialInstructions?: string
  turnSettleMs: number
  turnContinuationMs: number
  onVerifiedAsr?: (sessionId: string, messageId: string, rawAsrText: string) => void
  onDiscardVerifiedAsr?: (sessionId: string, messageId: string) => void
  onRequestHangup?: () => void | Promise<void>
  onCallTranscriptSettled?: (payload: VoiceHangupPrecipitationPayload) => void | Promise<void>
}

/** 按宿主 logger 可用性安全输出语音控制器日志。 */
export function logVoiceController(ctx: Context | undefined, level: 'info' | 'warn' | 'debug', message: string, detail?: unknown): void {
  if (ctx !== undefined) {
    if (detail === undefined) ctx.logger[level](message)
    else ctx.logger[level](`${message} %s`, detail)
    return
  }
  const args = detail === undefined ? [] : [detail]
  if (level === 'warn' || level === 'info') console.warn(message, ...args)
}

/** 挂接后台异步任务并在拒绝时记录简要错误信息。 */
export function logOnReject(ctx: Context | undefined, promise: Promise<unknown>, level: 'warn' | 'debug', message: string): void {
  void promise.catch((error: unknown) => { logVoiceController(ctx, level, message, briefErrorMessage(error)) })
}

/** 尽力关闭接管失败或超时的入站 WebSocket/Duplex 音频流。 */
export function closeIncomingAudioSocket(socket: Duplex | WebSocket, ctx?: Context): void {
  const record = socket as Partial<{ readyState: number; close(code?: number, reason?: string): void }>
    & Partial<Record<'terminate' | 'destroy' | 'end', () => void>>
  const steps: readonly [string, (() => void) | undefined][] = [
    ...(record.readyState === 0 ? [['early terminate', record.terminate?.bind(record)] as [string, (() => void) | undefined]] : []),
    ['close fallback', record.close ? () => record.close?.(1000, 'call closed') : undefined],
    ['terminate', record.terminate?.bind(record)],
    ['destroy', record.destroy?.bind(record)],
    ['end', record.end?.bind(record)],
  ]
  for (const [label, fn] of steps) {
    if (typeof fn !== 'function') continue
    try { fn(); return }
    catch (error) { logVoiceController(ctx, 'debug', `[avenlo-voice] incoming socket ${label} skipped`, error) }
  }
}

/** 计算实时语音用户字幕的下一状态；对重复草稿或过时片段返回 `ignore`。 */
export function resolveNextUserCaption(input: {
  readonly requireFreshSpeech: boolean
  readonly activeSegmentId: string | undefined
  readonly dispatchedAsrIds: ReadonlySet<string>
  readonly previous: LiveTranscript | undefined
  readonly ownedUserTurn: number
  readonly itemId: string | undefined
  readonly text: string
  readonly final: boolean
}):
  | { readonly action: 'ignore' }
  | { readonly action: 'clear' }
  | { readonly action: 'emit'; readonly transcript: LiveTranscript; readonly nextOwnedUserTurn: number } {
  if (input.requireFreshSpeech && input.text) return { action: 'ignore' }
  const { itemId, activeSegmentId, previous, final } = input
  if (itemId && ((activeSegmentId && itemId !== activeSegmentId) || input.dispatchedAsrIds.has(itemId))) {
    return { action: 'ignore' }
  }
  const cleaned = input.text.trim()
  if (!cleaned) {
    return previous?.role === 'user' && !previous.final ? { action: 'clear' } : { action: 'ignore' }
  }
  if (!final && previous?.role === 'user' && !previous.final && previous.text === cleaned) {
    return { action: 'ignore' }
  }
  const nextOwnedUserTurn = final ? input.ownedUserTurn + 1 : input.ownedUserTurn
  const turn = final ? nextOwnedUserTurn : input.ownedUserTurn + 1
  return { action: 'emit', transcript: { role: 'user', text: cleaned, turn, final }, nextOwnedUserTurn }
}

/** 将最新一条口语转写写入有界历史缓冲，并对已入主会话的重复项原地升级去重标记。 */
export function appendBoundedSpokenTurn(
  spoken: VoiceSpokenTurn[],
  role: 'user' | 'assistant',
  rawText: string,
  emittedToSession?: boolean,
  utteranceId?: string,
  maxTurns = 64,
): void {
  const text = rawText.trim()
  if (!text) return
  const matchIdx = emittedToSession === true ? spoken.findLastIndex(i => i.role === role && i.text === text) : -1
  const prev = matchIdx >= 0 ? spoken.at(matchIdx) : undefined
  if (prev !== undefined) {
    spoken[matchIdx] = { ...prev, emittedToSession: true, ...pickDefined({ utteranceId: utteranceId ?? prev.utteranceId }) }
    return
  }
  const last = spoken.at(-1)
  if (last?.role === role && last.text === text) return
  spoken.push({ role, text, ...pickDefined({ emittedToSession: emittedToSession === true ? true : undefined, utteranceId }) })
  if (spoken.length > maxTurns) spoken.splice(0, spoken.length - maxTurns)
}
