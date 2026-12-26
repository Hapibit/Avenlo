import type { Context } from '@deepseek-ai/cordis'
import type WebSocket from 'ws'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'avenlo-voice': {
      kind: 'avenlo-voice'
      skydive?: true
    }
    /** Read-only legacy voice handoff marker kept for pre-rename session logs. */
    'dsh-livevoice': {
      kind: 'dsh-livevoice'
    }
    /** Final ASR text attributed to the owner; distinct from internal voice handoffs. */
    'user-voice': {
      kind: 'user'
      form: 'voice-final'
      skydive?: true
      callToken: string
      transcriptId: string
    }
  }
}
import type { PluginStateApi } from '@deepseek-ai/dsh-plugin-state'
import type { Duplex } from 'node:stream'
import { presentFinalTranscript } from './conversation.js'
import {
  attachAudioSocketBridge,
  attachWebRtcControlBridge,
  buildVoiceDomainState,
  drainWithTimeout,
  recentTranscript,
  SEND_CHAIN_CLOSE_TIMEOUT_MS,
  shouldAttachLiveWatchFrames,
  type AudioSocket,
  type VoiceDomainBinding,
} from './controller-helpers.js'
import { briefLiveDelegation, renderWorkerHandoff, type TranscriptLine } from './handoff.js'
import { setWebRtcViewportForVoice } from './utterance-lifecycle.js'
import {
  installPendingReasoningRestore,
  matchesBaselineHeader,
  readRequestHeader,
  type DowngradedReasoningBaseline,
} from './controller-reasoning.js'
import type { LiveUiEvent } from './events.js'
import {
  precipitateVoiceCallOnHangup,
  type VoiceHangupPrecipitationPayload,
  type VoiceSpokenTurn,
} from './hangup-precipitation.js'
import { briefErrorMessage, pickDefined } from './host-utils.js'
import type { VoiceCallIntent } from './kinds.js'
import type { LivePhase, LiveServerEvent } from './protocol.js'
import type { VoiceProvider, VoiceProviderSession, VoiceTransport } from './provider/types.js'
import { ingestLiveEvent, type LiveTranscript, type TranscriptState } from './transcript.js'
import { livePhaseForSpeech } from './work.js'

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

/** 恢复通话期间临时降级的 Skydive 模型选择或推理档位基线。 */
export function restoreCallModelAndReasoning(input: {
  readonly agent: Agent
  readonly hostCtx?: Context
  readonly skydive?: true
  readonly sessionOwned?: boolean
  readonly skydiveBaseline?: ModelSelection
  readonly downgradedBaseline?: DowngradedReasoningBaseline
  readonly userChangedSelection: boolean
  readonly setSwitchingSkydiveModel: (switching: boolean) => void
}): void {
  const modelHandle = input.agent.model as {
    select?: (route: ModelSelection) => void
  } | undefined
  if (input.skydiveBaseline !== undefined && !input.userChangedSelection && typeof modelHandle?.select === 'function') {
    input.setSwitchingSkydiveModel(true)
    try {
      modelHandle.select(input.skydiveBaseline)
    } catch (error) {
      logVoiceController(input.hostCtx, 'debug', '[avenlo-voice] skydive model restore skipped', error)
    } finally {
      input.setSwitchingSkydiveModel(false)
    }
  }
  const baseline = input.downgradedBaseline
  if ((!input.sessionOwned && input.skydive !== true) || baseline === undefined
    || !baseline.headerRewritten || input.userChangedSelection) return
  if (!matchesBaselineHeader(readRequestHeader(input.agent), baseline)) return
  installPendingReasoningRestore(input.agent, baseline)
}

/** 将一条实时语音事件合入字幕状态、发射去重 UI 事件并按需沉淀至主会话。 */
export function applyLiveTranscriptEvent(input: {
  readonly event: LiveServerEvent
  readonly skydive?: true
  readonly transcripts: TranscriptState
  readonly lastTranscript: LiveTranscript | undefined
  readonly captionStream: { readonly generation: number; readonly responseId: string | undefined } | undefined
  readonly speechGeneration: number
  readonly delegationsActive: boolean
  readonly agent: Agent
  readonly hostCtx?: Context
  readonly admitOmniCaption: (responseId: string | undefined) => boolean
  readonly hasValidOmniGrant: () => boolean
  readonly syncSilentState: () => boolean
  readonly emit: (event: LiveUiEvent) => void
  readonly emitPhase: (phase: LivePhase) => void
  readonly recordSpoken: (role: 'user' | 'assistant', text: string) => void
}): {
  readonly transcripts: TranscriptState
  readonly lastTranscript: LiveTranscript | undefined
  readonly captionStream: { readonly generation: number; readonly responseId: string | undefined } | undefined
} {
  let captionStream = input.captionStream
  const { event } = input
  if (input.skydive && (event.type === 'output_transcript.added' || event.type === 'turn.delta'
    || ((event.type === 'turn.created' || event.type === 'turn.done') && event.turn.role === 'assistant'))) {
    const responseId = 'responseId' in event ? event.responseId : undefined
    if (event.type === 'turn.delta' || event.type === 'turn.done') {
      if (captionStream?.generation !== input.speechGeneration || captionStream.responseId !== responseId) {
        return { transcripts: input.transcripts, lastTranscript: input.lastTranscript, captionStream }
      }
    }
    if (!input.admitOmniCaption(responseId)) {
      return { transcripts: input.transcripts, lastTranscript: input.lastTranscript, captionStream }
    }
    if (event.type === 'turn.created') captionStream = { generation: input.speechGeneration, responseId }
    if (event.type === 'turn.done') captionStream = undefined
  }
  const result = ingestLiveEvent(input.transcripts, event, input.skydive)
  if (result === null) {
    return { transcripts: input.transcripts, lastTranscript: input.lastTranscript, captionStream }
  }
  let transcripts = input.transcripts
  let lastTranscript = input.lastTranscript
  for (const update of Array.isArray(result) ? result : [result]) {
    transcripts = update.state
    const duplicate = lastTranscript?.role === update.emit.role && lastTranscript.turn === update.emit.turn
      && lastTranscript.text === update.emit.text && lastTranscript.final === update.emit.final
    if (!duplicate) {
      lastTranscript = update.emit
      input.emit({ type: 'transcript', transcript: update.emit })
      const phase = livePhaseForSpeech({ backendWorking: input.delegationsActive, role: update.emit.role, final: update.emit.final })
      if (phase !== undefined && !(phase === 'speaking' && input.syncSilentState())) input.emitPhase(phase)
    }
    if (!update.present || (update.present.role === 'assistant' && !input.hasValidOmniGrant())) continue
    input.recordSpoken(update.present.role, update.present.text)
    try {
      presentFinalTranscript(input.agent.session, {
        role: update.present.role, text: update.present.text, backendWorking: input.delegationsActive,
      })
    } catch (error) {
      logVoiceController(input.hostCtx, 'debug', '[avenlo-voice] conversation transcript present skipped', error)
    }
  }
  return { transcripts, lastTranscript, captionStream }
}

/** 挂断后通过微任务触发非阻塞口语沉淀，屏蔽内部失败以免影响收尾。 */
export function dispatchHangupPrecipitation(input: {
  readonly hostCtx?: Context
  readonly sessionId: string
  readonly callId: string
  readonly spoken: readonly VoiceSpokenTurn[]
  readonly onSettled?: (payload: VoiceHangupPrecipitationPayload) => void | Promise<void>
}): void {
  if (input.spoken.length === 0) return
  const snapshot = input.spoken.slice()
  queueMicrotask(() => {
    void precipitateVoiceCallOnHangup({
      ctx: input.hostCtx, sessionId: input.sessionId, callId: input.callId, spoken: snapshot,
      ...(input.onSettled === undefined ? {} : { onSettled: input.onSettled }),
    }).catch((error: unknown) => { logVoiceController(input.hostCtx, 'debug', '[avenlo-voice] hangup precipitation deferred', error) })
  })
}

/** 根据通话传输模式挂载 WebRTC 控制桥或 PCM16 音频桥，并返回 transport 与统一解绑函数。 */
export function attachCallAudioTransport(input: {
  readonly socket: Duplex | WebSocket
  readonly transport: VoiceTransport
  readonly hostCtx?: Context
  readonly sessionId: string
  readonly provider: VoiceProviderSession
  readonly isTerminated: () => boolean
  readonly getCurrentSocket: () => AudioSocket | undefined
  readonly detachAudio: () => void
  readonly setSkydiveInputMuted: (muted: boolean) => void
  readonly handlePlaybackDrained: (drainedId: string) => void
  readonly handlePcmFrame: (pcm16: Buffer) => void
}): { readonly transport: AudioSocket; readonly detach: () => void } {
  if (input.transport === 'aliyun-webrtc') {
    const bridge = attachWebRtcControlBridge({
      socket: input.socket,
      onOpen: () => { input.provider.handleWebRtcOpen?.() },
      onEvent: (payload) => { input.provider.handleWebRtcEvent?.(payload) },
      onSkydiveInput: (muted) => { input.setSkydiveInputMuted(muted) },
      onWebRtcViewport: (viewport) => { setWebRtcViewportForVoice(input.hostCtx, input.sessionId, viewport) },
      onBridgeClosed: (reason) => { input.provider.notifyWebRtcClosed?.(reason) },
      onClose: (transport) => {
        if (input.getCurrentSocket() !== transport) return
        input.detachAudio()
        if (!input.isTerminated()) {
          input.provider.notifyWebRtcClosed?.('WebRTC control socket disconnected.')
        }
      },
    })
    const detachSender = input.provider.attachWebRtcSender?.((payload) => { bridge.send(payload) })
    return {
      transport: bridge.transport,
      detach: () => {
        detachSender?.()
        bridge.detach()
      },
    }
  }
  const bridge = attachAudioSocketBridge({
    socket: input.socket,
    onDrainedFrame: (drainedId) => { input.handlePlaybackDrained(drainedId) },
    onSkydiveInput: (muted) => { input.setSkydiveInputMuted(muted) },
    onPcmFrame: input.handlePcmFrame,
    onClose: (transport) => { if (input.getCurrentSocket() === transport) input.detachAudio() },
  })
  return {
    transport: bridge.transport,
    detach: () => { bridge.detach() },
  }
}

/** 结合当前会话状态、视觉帧与可选脉冲标签构建委托 handoff 消息内容与路由元数据。 */
export function buildDelegationHandoffEnvelope(input: {
  readonly request: string
  readonly skydive: boolean
  readonly spoken: readonly VoiceSpokenTurn[]
  readonly userText: string
  readonly hostCtx?: Context
  readonly sessionId: string
  readonly withOptionalPulseTag: (request: string, shouldAttachFrames: boolean) => { readonly pulseTag?: string }
}): {
  readonly taskInput: string
  readonly context: readonly TranscriptLine[]
  readonly handoff: string
  readonly shouldAttachFrames: boolean
} | undefined {
  const taskInput = briefLiveDelegation({ liveText: input.request })
  if (taskInput === undefined) return undefined
  const context = input.skydive
    ? recentTranscript(input.spoken, input.userText, 6, 1_200)
    : recentTranscript(input.spoken, input.userText)
  const handoffBase = renderWorkerHandoff({ input: taskInput, transcriptDelta: context }, { skydive: input.skydive })
  if (handoffBase === undefined) return undefined
  const shouldAttachFrames = !input.skydive && shouldAttachLiveWatchFrames(input.hostCtx, input.sessionId, input.request)
  const pulse = input.withOptionalPulseTag(input.request, shouldAttachFrames)
  const handoff = pulse.pulseTag !== undefined && !handoffBase.includes(pulse.pulseTag)
    ? `${handoffBase}\n\n${pulse.pulseTag}`
    : handoffBase
  return { taskInput, context, handoff, shouldAttachFrames }
}

/** 构造带可选脉冲标签的语音文本片段（不重复附加已包含的标签）。 */
export function appendOptionalPulseTag(
  text: string,
  includePulseTag: boolean,
  readPulseTag: () => string | undefined,
): { readonly text: string; readonly pulseTag: string | undefined } {
  const pulseTag = includePulseTag ? readPulseTag() : undefined
  return {
    text: pulseTag !== undefined && !text.includes(pulseTag) ? `${text}\n${pulseTag}` : text,
    pulseTag,
  }
}

/** 判断语音通话在 Skydive 场景下的静音切换并清理在途输入音频。 */
export function applySkydiveInputMuteTransition(input: {
  readonly muted: boolean
  readonly resumeInputAudio?: (() => void) | undefined
  readonly discardInputAudio?: (() => Promise<void> | undefined) | undefined
  readonly onInputInvalidated: () => void
  readonly isTerminated: () => boolean
  readonly onFail: (message: string) => void
}): void {
  if (!input.muted) {
    input.resumeInputAudio?.()
    return
  }
  input.onInputInvalidated()
  const clearing = input.discardInputAudio?.()
  if (clearing) {
    void clearing.catch((error: unknown) => {
      if (!input.isTerminated()) input.onFail(briefErrorMessage(error))
    })
  }
}

/** 排空发送队列、关闭底层音频 socket 与提供方会话，并清理会话级语音状态域与监听器。 */
export async function teardownCallSessionTransport(input: {
  readonly hostCtx?: Context
  readonly provider: VoiceProviderSession
  readonly voiceDomain?: VoiceDomainBinding
  readonly abort: AbortController
  readonly drainSendQueue: () => Promise<void>
  readonly clearQueues: () => void
  readonly getAudioSocket: () => AudioSocket | undefined
  readonly detachAudio: () => void
  readonly markClosed: () => void
  readonly emitClosedAndClearListeners: () => void
}): Promise<void> {
  await drainWithTimeout(input.drainSendQueue(), SEND_CHAIN_CLOSE_TIMEOUT_MS)
  input.clearQueues()
  input.abort.abort()
  const socket = input.getAudioSocket()
  input.detachAudio()
  if (socket && typeof socket.send === 'function' && typeof socket.close === 'function') {
    try { socket.close(1000, 'call closed') }
    catch (error) { logVoiceController(input.hostCtx, 'debug', '[avenlo-voice] audio socket close skipped', error) }
  }
  try {
    await input.provider.close()
    input.markClosed()
  } finally {
    try { await input.voiceDomain?.clearAndDispose() }
    catch (error) { logVoiceController(input.hostCtx, 'debug', '[avenlo-voice] voice domain dispose skipped', error) }
    input.emitClosedAndClearListeners()
  }
}

/** 仅在序列化负载发生变化时写入会话级语音 `pluginState` 域，返回最新 JSON 快照。 */
export function writeVoiceDomainIfChanged(input: {
  readonly terminated: boolean
  readonly voiceDomain?: VoiceDomainBinding
  readonly provider: VoiceProviderSession['kind']
  readonly phase: LivePhase
  readonly sessionId: string
  readonly sessionOwned: boolean
  readonly skydive: boolean
  readonly lastDomainJson: string | undefined
}): string | undefined {
  if (input.terminated || input.voiceDomain === undefined) return input.lastDomainJson
  const payload = buildVoiceDomainState({
    provider: input.provider,
    phase: input.phase,
    sessionId: input.sessionId,
    sessionOwned: input.sessionOwned,
    skydive: input.skydive,
  })
  const nextJson = JSON.stringify(payload)
  if (nextJson === input.lastDomainJson) return input.lastDomainJson
  input.voiceDomain.write(payload)
  return nextJson
}

/** 将一条 UI 事件安全广播给所有活跃订阅者，隔离单个监听器的异常。 */
export function emitUiEventSafely(
  listeners: ReadonlySet<(event: LiveUiEvent) => void>,
  event: LiveUiEvent,
  hostCtx?: Context,
): void {
  for (const listener of listeners) {
    try { listener(event) }
    catch (error) {
      logVoiceController(hostCtx, 'debug', '[avenlo-voice] UI event listener failed', error)
    }
  }
}
