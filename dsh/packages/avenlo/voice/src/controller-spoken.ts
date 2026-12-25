import { createHash, randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { isAliyunSocketCloseTimeoutError } from './aliyun/asr.js'
import { renderAgentFinalMessage, renderSkydiveAgentFinalMessage } from './prompts.js'
import { shouldSpeakSkydiveToolReply } from './skydive-reflex.js'
import type { LiveContextChannel, LivePhase } from './protocol.js'
import type { VoiceProviderSession } from './provider/types.js'
import type { LiveTaskReceipt } from './receipts.js'
import {
  buildSpokenSelectionPrompt,
  extractSpokenSummary,
  resolveSpokenSelection,
  sanitizeSpeechSegment,
  selectSessionSpokenAnswer,
  SentenceChunker,
  SpokenStreamExtractor,
  type SpokenStreamSlice,
} from './text.js'
import {
  buildPlaybackTracePayload,
  hasValidPcmAudio,
  isCommentaryReceiptStatus,
  logVoiceTrace,
  MAX_BLOCKED_RESPONSE_IDS,
  MAX_OMNI_PLAYBACK_GRANTS,
  MAX_SPOKEN_CHARS,
  MAX_SPOKEN_SENTENCES,
  normalizeForCompare,
  trimQueueToCap,
  type AudioSocket,
  type VoiceTurnTrace,
} from './controller-helpers.js'
import { addBoundedSetEntry, briefErrorMessage } from './host-utils.js'

/** `asr-tts` 模式下单步流式 `<spoken>` 切片与语音合成协调状态。 */
export interface OwnedStreamSpeechState {
  readonly turn: number
  readonly step: number
  readonly attemptId: string
  revision: number
  readonly generation: number
  readonly responseId: string
  readonly extractor: SpokenStreamExtractor
  readonly chunker: SentenceChunker
  trace: VoiceTurnTrace | undefined
  sentenceCount: number
  charCount: number
  hasToolCall: boolean
  preparedSpeech: boolean
  startedSpeaking: boolean
  finishedSpeaking: boolean
  abandoned: boolean
}

/** Omni 模式下绑定一代语音与可选响应 ID 的播报授权票据。 */
export interface OmniPlaybackGrant {
  readonly generation: number
  readonly turn: number
  responseId?: string
  readonly trace?: VoiceTurnTrace
  speculative?: boolean
}

/** 播报协调器访问所属 `LiveCallSession` 状态与操作所需的最小宿主接口。 */
export interface SpokenPlaybackHost {
  readonly callId: string
  readonly t0: number
  readonly provider: VoiceProviderSession
  readonly agent: Agent
  isTerminated(): boolean
  syncSilentState(): boolean
  hasActiveWork(): boolean
  hasActiveDelegations(): boolean
  getPhase(): LivePhase
  emitPhase(phase: LivePhase): void
  emitReplyTextOnly(): void
  getAudioSocket(): AudioSocket | undefined
  detachAudio(): void
  fail(message: string): void
  canStreamOwnedTurn(turn: number): { generation: number; trace: VoiceTurnTrace | undefined } | undefined
  markSessionTurnWithTools(turn: number): void
  hasSessionTurnWithTools(turn: number): boolean
  markToolsDone(trace: VoiceTurnTrace | undefined): void
  settleOwnedIdlePhase(): void
  onOralSelectionSettled?(): void
}

/**
 * The voice surface speaks a distilled summary, never raw Markdown or URLs.
 * A shared response keeps its qualification without reading request identifiers.
 * @param text - 委托 Worker 产出的完整回复文本。
 * @param firstParagraphOnly - 本轮是否使用过工具调用并仅提取首段摘要。
 * @returns 适合进入语音摘要通道的精炼文本。
 */
export function spokenResultText(text: string, firstParagraphOnly: boolean): string {
  const trimmed = text.trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('Shared worker response for requests ')) {
    const splitAt = trimmed.indexOf('\n\n')
    if (splitAt > 0) {
      const prefix = 'Shared worker response, individual fulfillment is not verified.'
      const summary = extractSpokenSummary(trimmed.slice(splitAt + 2), {
        maxChars: MAX_SPOKEN_CHARS - prefix.length - 2,
        maxSentences: MAX_SPOKEN_SENTENCES - 1,
        firstParagraphOnly,
      }) || '结果已整理并保留在文字对话里。'
      return `${prefix}\n\n${summary}`
    }
  }
  return extractSpokenSummary(text, { firstParagraphOnly }) || '结果已整理并保留在文字对话里。'
}

/**
 * 协调 `asr-tts` 流式 `<spoken>` 切片、选句预热与 Omni/Session 播报排空状态机。
 */
export class SpokenPlaybackCoordinator {
  private speechGenerationValue = 0
  private speechCancellationGenerationValue = 0
  private activeResponseIdValue: string | undefined
  private activeSpeechTiming: { responseId: string; firstAudioAt?: number; audioBytes: number; finished: boolean } | undefined
  private speechDrainTimer: ReturnType<typeof setTimeout> | undefined
  private speechCancel: Promise<void> = Promise.resolve()
  private providerCancellation: Promise<void> = Promise.resolve()
  private readonly omniPlaybackGrants: OmniPlaybackGrant[] = []
  private activeOmniSpeakTrace: VoiceTurnTrace | undefined
  private cancelledUnauthorizedGeneration = -1
  private blockedUnsolicitedFlag = false
  private readonly blockedResponseIds = new Set<string>()
  private readonly announcedResponseIds = new Set<string>()
  private readonly drainedResponseIds = new Set<string>()
  private readonly traceByResponseId = new Map<string, VoiceTurnTrace>()
  private ownedStreamSpeech: OwnedStreamSpeechState | undefined
  private oralSelection: AbortController | undefined

  constructor(private readonly host: SpokenPlaybackHost) {}

  /** 当前播报代数，打断或静默时递增。 */
  get speechGeneration(): number { return this.speechGenerationValue }
  /** 当前主动语音取消代数，用于抑制迟到委托回复播报。 */
  get speechCancellationGeneration(): number { return this.speechCancellationGenerationValue }
  /** 是否存在尚未排空结束的活动响应 ID。 */
  get hasActiveResponse(): boolean { return this.activeResponseIdValue !== undefined }
  /** 是否存在待触发的播报排空定时器。 */
  get hasActiveDrainTimer(): boolean { return this.speechDrainTimer !== undefined }
  /** 是否正在执行异步口播摘录选句（尚未进入 TTS 合成）。 */
  get hasPendingOralSelection(): boolean { return this.oralSelection !== undefined }
  /** 是否存在仍在运行中的 `asr-tts` 流式播报切片会话。 */
  get hasActiveOwnedStream(): boolean { return this.ownedStreamSpeech !== undefined && !this.ownedStreamSpeech.abandoned }
  /** 本轮用户发言期间是否曾拦截未授权的 Omni 主动播报。 */
  get blockedUnsolicitedThisTurn(): boolean { return this.blockedUnsolicitedFlag }
  /** 清除本轮未授权播报拦截标记。 */
  clearBlockedUnsolicited(): void { this.blockedUnsolicitedFlag = false }
  /** 递增主动语音取消代数。 */
  bumpCancellationGeneration(): void { this.speechCancellationGenerationValue++ }
  /** 递增播报代数。 */
  bumpSpeechGeneration(): void { this.speechGenerationValue++ }
  /** 中止在途的选句模型请求。 */
  abortOralSelection(): void { this.oralSelection?.abort() }
  /** 重置已向当前音频 socket 宣告的 `responseId` 去重集合。 */
  resetAnnouncedResponses(): void { this.announcedResponseIds.clear() }

  /** 清除播报排空安全定时器。 */
  clearSpeechDrainTimer(): void {
    if (this.speechDrainTimer === undefined) return
    clearTimeout(this.speechDrainTimer)
    this.speechDrainTimer = undefined
  }

  /** 重置活动响应、播报计时与排空定时器。 */
  resetSpeechPlayback(): void {
    if (this.activeResponseIdValue !== undefined) this.traceByResponseId.delete(this.activeResponseIdValue)
    this.activeResponseIdValue = undefined
    this.activeSpeechTiming = undefined
    this.clearSpeechDrainTimer()
  }

  private rememberBlockedResponseId(responseId: string | undefined): void {
    if (responseId) addBoundedSetEntry(this.blockedResponseIds, responseId, MAX_BLOCKED_RESPONSE_IDS)
  }

  private clearUnheardTraceSummary(trace: VoiceTurnTrace | undefined): void {
    if (trace !== undefined && trace.firstPcmAt === undefined) trace.summaryReadyAt = undefined
  }

  private emitIdleOrWorkingPhase(useActiveDelegations = false): void {
    if (this.host.isTerminated()) return
    const working = useActiveDelegations ? this.host.hasActiveDelegations() : this.host.hasActiveWork()
    this.host.emitPhase(working ? 'working' : 'listening')
  }

  private traceCall(
    trace: VoiceTurnTrace | undefined,
    stage: Parameters<typeof logVoiceTrace>[0]['stage'],
    extras?: readonly string[],
    at?: number,
  ): void {
    if (trace === undefined) return
    logVoiceTrace({
      callId: this.host.callId,
      mode: this.host.provider.sessionOwned ? 'session' : 'omni',
      t0: this.host.t0,
      trace, stage,
      ...(extras === undefined ? {} : { extras }),
      ...(at === undefined ? {} : { at }),
    })
  }

  private sendSocketJson(socket: ReturnType<SpokenPlaybackHost['getAudioSocket']>, payload: unknown): boolean {
    if (!socket || typeof socket.send !== 'function') return false
    try { socket.send(JSON.stringify(payload)); return true } catch { this.host.detachAudio(); return false }
  }

  /**
   * 判断当前 Omni 播报队列中是否仍存在匹配当前代数的授权票据。
   * @returns 存在有效授权票据时返回 `true`。
   */
  hasValidOmniGrant(): boolean {
    return this.omniPlaybackGrants.some(grant => grant.generation === this.speechGenerationValue)
  }

  /** Bind captions and audio to the same response, even when text arrives before its first sample. */
  admitOmniCaption(responseId?: string): boolean {
    if (this.host.isTerminated() || this.host.syncSilentState()) return false
    const normalizedId = responseId !== undefined && responseId.length > 0 ? responseId : undefined
    if (!this.hasValidOmniGrant()) {
      const alreadyBlocked = normalizedId !== undefined && this.blockedResponseIds.has(normalizedId)
      this.blockedUnsolicitedFlag = true
      this.rememberBlockedResponseId(normalizedId)
      // WebRTC audio travels directly over RTP without passing through handleProviderAudio;
      // cancel rejected unsolicited responses immediately so unauthorized audio never leaks to speakers.
      if (this.host.provider.transport === 'aliyun-webrtc' && !alreadyBlocked) {
        if (normalizedId !== undefined) {
          this.cancelSpeechInBackground()
        } else if (this.cancelledUnauthorizedGeneration !== this.speechGenerationValue) {
          this.cancelledUnauthorizedGeneration = this.speechGenerationValue
          this.cancelSpeechInBackground()
        }
      }
      return false
    }
    return this.resolveOmniPlaybackTarget(normalizedId) !== undefined
  }

  /**
   * 授予一笔与当前代数绑定的 Omni 播报票据。
   * @param trace - 可选的轮次时延追踪记录。
   * @param turn - 关联的回合编号。
   * @param speculative - 是否为停声阶段提前授予、尚未经 ASR 验证的投机票据。
   */
  grantOmniPlayback(trace?: VoiceTurnTrace, turn = trace?.turn ?? 0, speculative = false): void {
    this.blockedUnsolicitedFlag = false
    for (let i = this.omniPlaybackGrants.length - 1; i >= 0; i -= 1) {
      if (this.omniPlaybackGrants[i]?.generation !== this.speechGenerationValue) this.omniPlaybackGrants.splice(i, 1)
    }
    if (this.omniPlaybackGrants.length === 0) this.activeOmniSpeakTrace = trace
    this.omniPlaybackGrants.push({
      generation: this.speechGenerationValue,
      turn,
      ...(trace === undefined ? {} : { trace }),
      ...(speculative ? { speculative: true } : {}),
    })
    trimQueueToCap(this.omniPlaybackGrants, MAX_OMNI_PLAYBACK_GRANTS, (evicted) => { this.rememberBlockedResponseId(evicted.responseId) })
  }

  /** 仅当当前代数内尚无未绑定 `responseId` 的活跃票据时才补授一笔非投机票据，避免多发闲置票据。 */
  ensureUnboundOmniGrant(trace?: VoiceTurnTrace): void {
    const existing = this.omniPlaybackGrants.find(
      grant => grant.generation === this.speechGenerationValue && grant.responseId === undefined,
    )
    if (existing !== undefined) {
      existing.speculative = false
      return
    }
    this.grantOmniPlayback(trace)
  }

  /** 将当前代数内尚未验证的投机播报票据转正，防止迟到噪声误撤。 */
  confirmSpeculativeOmniGrant(): void {
    for (const grant of this.omniPlaybackGrants) {
      if (grant.generation === this.speechGenerationValue) grant.speculative = false
    }
  }

  /** 仅当当前代数内所有活跃票据均为未验证投机票据时才撤销，绝不影响委托结论、确认播报或已验证话语。 */
  revokeSpeculativeOmniGrant(): boolean {
    const active = this.omniPlaybackGrants.filter(grant => grant.generation === this.speechGenerationValue)
    if (active.length === 0 || active.some(grant => grant.speculative !== true)) return false
    this.revokeOmniGrant()
    return true
  }

  /** 撤销所有既有 Omni 播报授权并递增代数。 */
  revokeOmniGrant(): void {
    this.speechGenerationValue++
    this.oralSelection?.abort()
    for (const grant of this.omniPlaybackGrants.splice(0)) this.rememberBlockedResponseId(grant.responseId)
    this.activeOmniSpeakTrace = undefined
  }

  /**
   * 中止当前在途 TTS 播报与预热流式切片并恢复空闲或工作状态。
   * @returns 提供方取消操作完成后兑现的 Promise。
   */
  async cancelSpeech(): Promise<void> {
    if (this.host.isTerminated()) return
    this.speechCancellationGenerationValue++
    await this.cancelCurrentPlayback()
  }

  private clearPlaybackForInterrupt(acceptNewAudioImmediately: boolean): void {
    this.discardOwnedStreamState(); this.revokeOmniGrant(); this.resetSpeechPlayback(); this.clearAudio(acceptNewAudioImmediately)
  }

  /**
   * 清理流式状态、撤销授权、清空浏览器端队列并向提供方发送取消指令。
   * @returns 提供方取消操作完成后兑现的 Promise。
   */
  async cancelCurrentPlayback(): Promise<void> {
    this.clearPlaybackForInterrupt(true)
    try { await this.queueSpeechCancellation() } finally { this.emitIdleOrWorkingPhase() }
  }

  /** 静默切换生效时立即中断所有活动播报并禁止浏览器端接收新音频。 */
  handleSilentBecameActive(): void {
    this.speechGenerationValue++
    this.clearPlaybackForInterrupt(false)
    this.cancelSpeechInBackground()
    if (this.host.getPhase() === 'speaking') this.emitIdleOrWorkingPhase()
  }

  /** 废弃当前未完成的 `asr-tts` 流式播报状态。 */
  discardOwnedStreamState(): void {
    const current = this.ownedStreamSpeech
    if (current === undefined) return
    current.abandoned = true; current.chunker.reset(); this.ownedStreamSpeech = undefined
  }

  /** 在通话关闭阶段释放全部播报缓存与定时器。 */
  close(): void {
    this.clearSpeechDrainTimer(); this.discardOwnedStreamState(); this.revokeOmniGrant()
    this.activeResponseIdValue = undefined
    this.blockedResponseIds.clear(); this.announcedResponseIds.clear(); this.drainedResponseIds.clear(); this.traceByResponseId.clear()
    this.resetSpeechPlayback()
  }

  /**
   * 处理提供方返回的 24 kHz PCM16 音频帧并转发至浏览器音频 socket。
   * @param pcm16 - 提供方下发的音频字节缓冲。
   * @param responseId - 关联的 TTS/Omni 响应标识。
   */
  private resolveOmniPlaybackTarget(
    responseId?: string,
  ): { trace: VoiceTurnTrace | undefined; effectiveResponseId: string | undefined } | undefined {
    const normalizedId = responseId !== undefined && responseId.length > 0 ? responseId : undefined
    if (normalizedId !== undefined && this.blockedResponseIds.has(normalizedId)) return undefined
    while (this.omniPlaybackGrants.length > 0 && this.omniPlaybackGrants[0]?.generation !== this.speechGenerationValue) {
      this.rememberBlockedResponseId(this.omniPlaybackGrants.shift()?.responseId)
    }
    let grant = this.omniPlaybackGrants.at(0)
    if (grant === undefined) {
      this.blockedUnsolicitedFlag = true
      if (normalizedId !== undefined) {
        this.rememberBlockedResponseId(normalizedId); this.cancelSpeechInBackground()
      } else if (this.cancelledUnauthorizedGeneration !== this.speechGenerationValue) {
        this.cancelledUnauthorizedGeneration = this.speechGenerationValue; this.cancelSpeechInBackground()
      }
      return undefined
    }
    if (normalizedId !== undefined) {
      if (grant.responseId === undefined) grant.responseId = normalizedId
      else if (grant.responseId !== normalizedId) {
        const nextIndex = this.omniPlaybackGrants.findIndex(
          (candidate, index) => index > 0 && candidate.generation === this.speechGenerationValue && candidate.responseId === undefined,
        )
        const nextGrant = nextIndex > 0 ? this.omniPlaybackGrants.at(nextIndex) : undefined
        if (nextGrant === undefined) {
          this.rememberBlockedResponseId(normalizedId)
          this.cancelSpeechInBackground(false)
          return undefined
        }
        for (const prior of this.omniPlaybackGrants.splice(0, nextIndex)) this.rememberBlockedResponseId(prior.responseId)
        grant = nextGrant; grant.responseId = normalizedId; this.activeOmniSpeakTrace = grant.trace
      }
    }
    return { trace: grant.trace ?? this.activeOmniSpeakTrace, effectiveResponseId: grant.responseId }
  }

  handleProviderAudio(pcm16: Buffer, responseId?: string): void {
    if (this.host.isTerminated() || this.host.syncSilentState()) return
    const mode: 'session' | 'omni' = this.host.provider.sessionOwned ? 'session' : 'omni'
    let trace: VoiceTurnTrace | undefined
    let effectiveResponseId: string | undefined
    if (this.host.provider.sessionOwned) {
      if (!responseId || responseId !== this.activeResponseIdValue) return
      trace = this.traceByResponseId.get(responseId)
      effectiveResponseId = this.activeResponseIdValue
      if (pcm16.length > 0) {
        if (!this.activeSpeechTiming || this.activeSpeechTiming.responseId !== responseId) {
          this.activeSpeechTiming = { responseId, firstAudioAt: Date.now(), audioBytes: pcm16.length, finished: false }
        } else {
          this.activeSpeechTiming.firstAudioAt ??= Date.now()
          this.activeSpeechTiming.audioBytes += pcm16.length
        }
        this.host.emitPhase('speaking')
      }
    } else {
      const target = this.resolveOmniPlaybackTarget(responseId)
      if (target === undefined) return
      trace = target.trace; effectiveResponseId = target.effectiveResponseId
    }
    const socket = this.host.getAudioSocket()
    if (socket === undefined) return
    try {
      if (trace !== undefined && hasValidPcmAudio(pcm16) && trace.firstPcmAt === undefined) {
        const now = Date.now()
        trace.firstPcmAt = now
        this.traceCall(trace, 'first_pcm', undefined, now)
        if (!trace.playbackTraceSent && typeof socket.send === 'function') {
          trace.playbackTraceSent = true
          if (effectiveResponseId !== undefined) addBoundedSetEntry(this.announcedResponseIds, effectiveResponseId, 16)
          const payload = buildPlaybackTracePayload({ callId: this.host.callId, mode, trace, effectiveResponseId, firstPcmTs: now })
          socket.send(JSON.stringify(payload))
        }
      }
      if (effectiveResponseId !== undefined && !this.announcedResponseIds.has(effectiveResponseId) && typeof socket.send === 'function') {
        addBoundedSetEntry(this.announcedResponseIds, effectiveResponseId, 16)
        socket.send(JSON.stringify({ type: 'playback-response', responseId: effectiveResponseId }))
      }
      if (typeof socket.send === 'function') socket.send(pcm16)
      else socket.write?.(pcm16)
    } catch {
      this.host.detachAudio()
    }
  }

  /**
   * 提供方完成一轮 TTS 合成后，等待客户端回执或安全上限计时器排空再恢复 listening。
   * @param responseId - 合成结束的响应标识。
   */
  handleSpeechFinished(responseId: string): void {
    if (this.host.isTerminated() || !this.host.provider.sessionOwned || responseId !== this.activeResponseIdValue) return
    const timing = this.activeSpeechTiming?.responseId === responseId ? this.activeSpeechTiming : undefined
    if (timing !== undefined) timing.finished = true
    this.sendSocketJson(this.host.getAudioSocket(), { type: 'speech-finished', responseId })
    this.clearSpeechDrainTimer()
    const settle = (): void => {
      if (this.host.isTerminated() || this.activeResponseIdValue !== responseId) return
      this.resetSpeechPlayback(); this.emitIdleOrWorkingPhase()
    }
    if (this.drainedResponseIds.delete(responseId)) { settle(); return }
    const totalMs = timing !== undefined ? Math.floor(timing.audioBytes / 48) : 0
    const elapsedMs = timing?.firstAudioAt !== undefined ? Math.max(0, Date.now() - timing.firstAudioAt) : 0
    const remainingMs = Math.min(30_000, Math.max(0, totalMs - elapsedMs))
    if (remainingMs <= 5) { settle(); return }
    this.speechDrainTimer = setTimeout(() => { this.speechDrainTimer = undefined; settle() }, remainingMs)
    this.speechDrainTimer.unref()
  }

  /**
   * 客户端确认指定 `responseId` 音频队列已播完时，立即停止排空计时器并恢复监听态。
   * @param responseId - 已排空的响应标识。
   */
  handlePlaybackDrained(responseId: string): void {
    if (this.host.provider.sessionOwned) {
      if (responseId !== this.activeResponseIdValue) { addBoundedSetEntry(this.drainedResponseIds, responseId, 16); return }
      if (this.ownedStreamSpeech?.responseId === responseId && !this.ownedStreamSpeech.finishedSpeaking) return
      this.drainedResponseIds.delete(responseId); this.clearSpeechDrainTimer(); this.resetSpeechPlayback(); this.emitIdleOrWorkingPhase()
      return
    }
    if (this.omniPlaybackGrants[0]?.responseId === responseId && this.host.getPhase() === 'speaking') {
      this.clearSpeechDrainTimer(); this.emitIdleOrWorkingPhase(true)
    }
  }

  private authStreamTurn(state: OwnedStreamSpeechState): { generation: number; trace: VoiceTurnTrace | undefined } | undefined {
    const turnAuth = this.host.canStreamOwnedTurn(state.turn)
    if (turnAuth === undefined || state.generation !== this.speechGenerationValue) { this.abortStepStreamSpeech(state); return undefined }
    state.trace ??= turnAuth.trace
    return turnAuth
  }

  /**
   * 处理 `agent/assistant-stream` 增量帧，对最终纯文本步骤流式切片并触发 CosyVoice 合成。
   * @param frame - Agent 循环发出的助手流式帧。
   */
  handleAssistantStream(frame: AssistantStreamFrame): void {
    if (this.host.isTerminated() || !this.host.provider.sessionOwned || typeof this.host.provider.speakSegment !== 'function') return
    if (frame.type === 'start') {
      const turnAuth = this.host.canStreamOwnedTurn(frame.turn)
      if (turnAuth === undefined) {
        if (this.ownedStreamSpeech?.turn === frame.turn) this.abortStepStreamSpeech(this.ownedStreamSpeech)
        return
      }
      const prev = this.ownedStreamSpeech
      if (prev && !prev.abandoned && (prev.startedSpeaking || prev.preparedSpeech) && !prev.finishedSpeaking) {
        this.abortStepStreamSpeech(prev)
      }
      this.ownedStreamSpeech = {
        turn: frame.turn, step: frame.step, attemptId: String(frame.attemptId), revision: frame.revision,
        generation: turnAuth.generation, responseId: randomUUID(), extractor: new SpokenStreamExtractor(),
        chunker: new SentenceChunker(), trace: turnAuth.trace, sentenceCount: 0, charCount: 0,
        hasToolCall: false, preparedSpeech: false, startedSpeaking: false, finishedSpeaking: false, abandoned: false,
      }
      return
    }
    const state = this.ownedStreamSpeech
    if (state === undefined || state.attemptId !== String(frame.attemptId) || frame.revision < state.revision) return
    state.revision = frame.revision
    if (frame.type === 'end') {
      if (frame.outcome.kind === 'abandoned' || frame.outcome.eventType !== 'assistant/message') { this.abortStepStreamSpeech(state); return }
      if (!state.abandoned && !state.hasToolCall && (state.startedSpeaking || state.preparedSpeech) && !state.finishedSpeaking) {
        const turnAuth = this.authStreamTurn(state)
        if (turnAuth !== undefined) this.feedOwnedStreamSlice(state, state.extractor.finish(), turnAuth.trace)
      }
      return
    }
    if (state.abandoned || state.hasToolCall) return
    const turnAuth = this.authStreamTurn(state)
    if (turnAuth === undefined) return
    if ((frame.chunk.type === 'block-start' && frame.chunk.blockType === 'tool-call')
      || (frame.chunk.type === 'block-end' && frame.chunk.block.type === 'tool-call')) {
      state.hasToolCall = true; this.host.markSessionTurnWithTools(state.turn); this.abortStepStreamSpeech(state); return
    }
    if (frame.chunk.type === 'text-delta' && !state.finishedSpeaking) {
      this.feedOwnedStreamSlice(state, state.extractor.push(frame.chunk.text), turnAuth.trace)
    }
  }

  /**
   * 提取并清除指定回合的在途流式播报状态（仅当未废弃且未含工具调用时返回该状态）。
   * @param turn - 结束的 Session 回合编号。
   * @returns 可继续收口的有效流式状态；不适用时返回 `undefined`。
   */
  takeOwnedStreamForTurn(turn: number): OwnedStreamSpeechState | undefined {
    const current = this.ownedStreamSpeech
    const valid = current?.turn === turn && !current.abandoned && !current.hasToolCall ? current : undefined
    if (current?.turn === turn) this.ownedStreamSpeech = undefined
    return valid
  }

  /**
   * 在非正常结束回合时废弃流式切片状态并返回是否已预热或开播。
   * @param state - 待废弃的流式状态。
   * @returns 此前是否已进入 TTS 预热或音频播放阶段。
   */
  abandonStreamOnIncompleteTurn(state: OwnedStreamSpeechState | undefined): boolean {
    if (state === undefined) return false
    const hadPrewarmedOrActiveStream = state.startedSpeaking || state.preparedSpeech
    state.abandoned = true; state.chunker.reset(); this.clearUnheardTraceSummary(state.trace)
    return hadPrewarmedOrActiveStream
  }

  /**
   * 中止指定步骤的流式播报，并在已开播或预热时清理播放队列与取消提供方合成。
   * @param state - 待中止的步骤流式状态。
   */
  abortStepStreamSpeech(state: OwnedStreamSpeechState): void {
    const hadSpeechOrPrewarm = this.abandonStreamOnIncompleteTurn(state)
    state.preparedSpeech = false
    if (this.ownedStreamSpeech === state) this.ownedStreamSpeech = undefined
    if (!hadSpeechOrPrewarm) return
    if (this.activeResponseIdValue === state.responseId) { this.resetSpeechPlayback(); this.clearAudio(true) }
    this.cancelSpeechInBackground()
    if (this.host.getPhase() === 'speaking') this.emitIdleOrWorkingPhase()
  }

  /**
   * 收口并播报已完成回合的最终助手答复：优先延续流式 `<spoken>`，否则提取标签/短句或调用模型选句。
   * @param input - 当前代数、流式状态、用户原问题列表、完整回复文本及追踪记录。
   */
  speakCompletedOwnedTurn(input: {
    readonly generation: number
    readonly streamState: OwnedStreamSpeechState | undefined
    readonly questions: readonly string[]
    readonly finalText: string
    readonly trace: VoiceTurnTrace | undefined
  }): void {
    const { generation, streamState, questions, finalText, trace } = input
    if (streamState !== undefined && streamState.generation === generation) {
      const finalSlice = streamState.extractor.finish()
      if (finalSlice.matched) {
        this.feedOwnedStreamSlice(streamState, finalSlice, trace)
        if (streamState.startedSpeaking) {
          if (!streamState.finishedSpeaking) { streamState.finishedSpeaking = true; this.enqueueOwnedFinishSpeech(streamState) }
          return
        }
        this.noteTextOnlyReply(trace, 'no-candidates'); return
      }
    }
    const spoken = selectSessionSpokenAnswer(finalText)
    if (spoken !== undefined) this.speakOwnedAnswer(generation, spoken.text, spoken.source, trace)
    else void this.selectOwnedSpokenExcerpt(generation, questions, finalText, trace)
  }

  /**
   * 处理 Omni 模式委托回合结束后的回执发放、摘要提取、防重复播报授权与上下文注入。
   * @param input - 回合号、结束原因、工具使用标记、委托结果、回执列表、生成代数查询及投递回调。
   */
  coordinateDelegationTurnEnd(input: {
    readonly turn: number
    readonly reasonKind: Extract<SessionEvent, { type: 'turn/end' }>['data']['reason']['kind']
    readonly usedTools: boolean
    readonly skydive?: boolean
    readonly suppressRoutineSpeech?: boolean
    readonly trace: VoiceTurnTrace | undefined
    readonly results: readonly { readonly liveId: string; readonly text: string }[]
    readonly receipts: readonly LiveTaskReceipt[]
    readonly spokenLogicalResults: Set<string>
    readonly getDelegationGeneration: (id: string) => number | undefined
    readonly emitReceipt: (receipt: LiveTaskReceipt, channel: LiveContextChannel) => void
    readonly fanout: (liveIds: readonly string[], text: string, channel: LiveContextChannel) => void
  }): void {
    const canSpeak = input.reasonKind !== 'aborted'
    const hasPlayback = (id: string) => input.getDelegationGeneration(id) === this.speechCancellationGenerationValue
    let canSpeakReceipt = canSpeak && input.suppressRoutineSpeech !== true
      && !input.results.some(result => hasPlayback(result.liveId) && result.text.trim())
    for (const receipt of input.receipts) {
      const speakReceipt = canSpeakReceipt && hasPlayback(receipt.id) && !isCommentaryReceiptStatus(receipt.status)
      if (speakReceipt) { this.grantOmniPlayback(input.trace, input.turn); canSpeakReceipt = false }
      input.emitReceipt(receipt, speakReceipt ? 'speakable' : 'commentary')
    }
    if (!canSpeak) return
    const useSkydiveFinalPrompt = input.skydive === true || input.suppressRoutineSpeech === true
    for (const result of input.results) {
      const distilled = result.text ? spokenResultText(result.text, input.usedTools && input.suppressRoutineSpeech !== true) : ''
      if (!distilled) continue
      const text = input.reasonKind === 'completed'
        ? (useSkydiveFinalPrompt ? renderSkydiveAgentFinalMessage(distilled) : renderAgentFinalMessage(distilled))
        : `Partial worker response; turn ended ${input.reasonKind}, not successfully completed.\n\n${distilled}`
      const logicalKey = `${input.turn}:${normalizeForCompare(result.text)}`
      const shouldSpeakNow = input.suppressRoutineSpeech !== true || shouldSpeakSkydiveToolReply(distilled)
      if (shouldSpeakNow && hasPlayback(result.liveId) && !input.spokenLogicalResults.has(logicalKey)) {
        addBoundedSetEntry(input.spokenLogicalResults, logicalKey, 256)
        this.markSummaryReady(input.trace); this.grantOmniPlayback(input.trace, input.turn)
        input.fanout([result.liveId], text, 'speakable')
      } else {
        input.fanout([result.liveId], text, 'commentary')
      }
    }
  }

  /**
   * 向客户端音频通道发送 `clear-audio` 控制帧，清掉浏览器排队中的音频尾音。
   * @param acceptNewAudioImmediately - 为 `false` 时禁止在静音期间继续接收后续帧。
   */
  clearAudio(acceptNewAudioImmediately = true): void {
    this.sendSocketJson(this.host.getAudioSocket(),
      this.host.provider.sessionOwned ? { type: 'clear-audio', acceptNewAudioImmediately } : { type: 'clear-audio' })
  }

  /**
   * 串行排队向提供方发送 `cancelSpeech()`，释放尚未就绪或进行中的 TTS 合成。
   * @param guard - 可选背景取消守卫：若执行时已切代或重新获得合法播报票据，则跳过过期的取消请求。
   * @returns 提供方取消操作完成后兑现的 Promise。
   */
  queueSpeechCancellation(guard?: { readonly generation: number; readonly skipIfGranted?: boolean }): Promise<void> {
    // Provider cancellation releases synthesis that is still waiting for readiness.
    const attempt = this.providerCancellation.then(() => {
      if (guard !== undefined && (this.speechGenerationValue !== guard.generation
        || (guard.skipIfGranted === true && this.hasValidOmniGrant()))) {
        return
      }
      return this.host.provider.cancelSpeech()
    }).catch((error: unknown) => {
      if (isAliyunSocketCloseTimeoutError(error)) {
        console.warn('[avenlo-voice] old TTS stream close timed out during cancellation', briefErrorMessage(error))
        return
      }
      throw error
    })
    this.providerCancellation = attempt.catch((error: unknown) => {
      console.warn('[avenlo-voice] provider speech cancellation failed', briefErrorMessage(error))
    })
    this.speechCancel = Promise.all([this.speechCancel, this.providerCancellation]).then(() => undefined)
    return attempt
  }

  private logDebug(message: string, detail: string): void {
    const logger = ((this.host.agent as Partial<Agent>).ctx as Partial<Context> | undefined)?.logger
    if (logger !== undefined) logger.debug(`${message} %s`, detail)
    else console.warn(message, detail)
  }

  /** 在后台排队取消提供方播报，吸收超时或旧流关闭异常以免触发未处理拒绝。 */
  cancelSpeechInBackground(skipIfGranted = true): void {
    const generation = this.speechGenerationValue
    void this.queueSpeechCancellation({ generation, skipIfGranted }).catch((error: unknown) => {
      this.logDebug('[avenlo-voice] background speech cancellation settled:', briefErrorMessage(error))
    })
  }

  private markSummaryReady(trace: VoiceTurnTrace | undefined): void {
    if (trace === undefined || trace.summaryReadyAt !== undefined) return
    const now = Date.now()
    trace.summaryReadyAt = now
    this.traceCall(trace, 'summary_ready', undefined, now)
  }

  private logTtsInput(trace: VoiceTurnTrace | undefined, text: string, source: string): void {
    if (trace === undefined) return
    this.traceCall(trace, 'tts_input', [`source=${source}`, `sha256=${createHash('sha256').update(text).digest('hex')}`, `chars=${text.length}`])
  }

  private beginSpeechResponse(responseId: string, trace: VoiceTurnTrace | undefined): void {
    this.activeResponseIdValue = responseId
    this.activeSpeechTiming = { responseId, audioBytes: 0, finished: false }
    this.clearSpeechDrainTimer()
    if (trace !== undefined) { this.traceByResponseId.set(responseId, trace); this.markSummaryReady(trace) }
    this.host.emitPhase('speaking')
  }

  private isOwnedStreamActive(state: OwnedStreamSpeechState, requireActiveResponse: boolean): boolean {
    return !(this.host.isTerminated() || state.abandoned || state.hasToolCall
      || state.generation !== this.speechGenerationValue
      || (requireActiveResponse && this.activeResponseIdValue !== state.responseId)
      || this.host.syncSilentState())
  }

  private enqueueOwnedSpeechTask(state: OwnedStreamSpeechState, requireActiveResponse: boolean, task: () => void | Promise<void>): void {
    const responseId = state.responseId
    this.speechCancel = this.speechCancel.then(async () => {
      if (this.isOwnedStreamActive(state, requireActiveResponse)) await task()
    }).catch((error: unknown) => {
      if (requireActiveResponse && this.activeResponseIdValue === responseId && !state.abandoned) this.host.fail(briefErrorMessage(error))
    })
  }

  private enqueueOwnedPrepareSpeech(state: OwnedStreamSpeechState): void {
    if (typeof this.host.provider.prepareSpeech === 'function') {
      this.enqueueOwnedSpeechTask(state, false, () => this.host.provider.prepareSpeech?.(state.responseId))
    }
  }

  private feedOwnedStreamSlice(state: OwnedStreamSpeechState, slice: SpokenStreamSlice, trace: VoiceTurnTrace | undefined): void {
    if (!slice.matched || !this.isOwnedStreamActive(state, false)) return
    state.trace ??= trace
    if (slice.delta.length > 0 && this.host.hasSessionTurnWithTools(state.turn)) this.host.markToolsDone(trace)
    const candidates: Array<{ readonly text: string; readonly sentenceEnd: boolean }> = []
    const pushSpeakable = (raw: { readonly text: string; readonly sentenceEnd: boolean }): void => {
      const cleaned = sanitizeSpeechSegment(raw.text)
      if (/[\p{L}\p{N}]/u.test(cleaned)) candidates.push({ text: cleaned, sentenceEnd: raw.sentenceEnd })
    }
    if (slice.delta.length > 0) for (const chunk of state.chunker.pushChunks(slice.delta)) pushSpeakable(chunk)
    if (slice.closed) { const tailChunk = state.chunker.flushChunk(); if (tailChunk !== undefined) pushSpeakable(tailChunk) }
    const accepted: string[] = []
    let budgetReached = false
    for (const candidate of candidates) {
      if (state.sentenceCount >= MAX_SPOKEN_SENTENCES || state.charCount >= MAX_SPOKEN_CHARS) { budgetReached = true; break }
      const remaining = MAX_SPOKEN_CHARS - state.charCount
      const trimmed = candidate.text.length <= remaining ? candidate.text : candidate.text.slice(0, remaining).trimEnd()
      if (!/[\p{L}\p{N}]/u.test(trimmed)) continue
      accepted.push(trimmed)
      if (candidate.sentenceEnd || trimmed.length < candidate.text.length) state.sentenceCount += 1
      state.charCount += trimmed.length
      if (state.sentenceCount >= MAX_SPOKEN_SENTENCES || state.charCount >= MAX_SPOKEN_CHARS) { budgetReached = true; break }
    }
    const shouldFinish = slice.closed || budgetReached
    if (accepted.length > 0) {
      state.preparedSpeech = true
      if (!state.startedSpeaking) { state.startedSpeaking = true; this.beginSpeechResponse(state.responseId, trace) }
      for (const [index, sentence] of accepted.entries()) {
        const isFinalSegment = shouldFinish && index === accepted.length - 1
        if (isFinalSegment) state.finishedSpeaking = true
        this.enqueueOwnedSpeakSegment(state, sentence, isFinalSegment, trace)
      }
      return
    }
    if (!shouldFinish && !state.preparedSpeech && !state.startedSpeaking) {
      state.preparedSpeech = true; this.enqueueOwnedPrepareSpeech(state); return
    }
    if (shouldFinish && state.startedSpeaking && !state.finishedSpeaking) {
      state.finishedSpeaking = true; this.enqueueOwnedFinishSpeech(state); return
    }
    if (shouldFinish && !state.startedSpeaking && state.preparedSpeech) {
      state.preparedSpeech = false; this.clearUnheardTraceSummary(trace); this.cancelSpeechInBackground()
    }
  }

  private enqueueOwnedSpeakSegment(
    state: OwnedStreamSpeechState, sentence: string, finish: boolean, trace: VoiceTurnTrace | undefined,
  ): void {
    this.enqueueOwnedSpeechTask(state, true, async () => {
      this.logTtsInput(trace, sentence, 'spoken-stream')
      await this.host.provider.speakSegment?.(sentence, state.responseId, { finish })
    })
  }

  private enqueueOwnedFinishSpeech(state: OwnedStreamSpeechState): void {
    this.enqueueOwnedSpeechTask(state, true, async () => {
      if (typeof this.host.provider.finishSpeech === 'function') await this.host.provider.finishSpeech(state.responseId)
      else await this.host.provider.speakSegment?.('', state.responseId, { finish: true })
    })
  }

  private async selectOwnedSpokenExcerpt(
    generation: number,
    questions: readonly string[],
    finalText: string,
    trace: VoiceTurnTrace | undefined,
  ): Promise<void> {
    const input = buildSpokenSelectionPrompt(questions, finalText)
    if (input === undefined || (this.host.provider.speak === undefined && this.host.provider.speakSegment === undefined)) {
      this.noteTextOnlyReply(trace, input === undefined ? 'no-candidates' : 'no-speech-provider')
      return
    }
    const operation = new AbortController()
    this.oralSelection?.abort()
    this.oralSelection = operation
    const valid = () => !operation.signal.aborted && !this.host.isTerminated() && generation === this.speechGenerationValue
    let spoken: string | undefined
    let reason = 'model-unavailable'
    let prewarmed = false
    try {
      // turn/end is durable before the AgentLoop releases its foreground slot.
      await this.host.agent.whenIdle()
      if (!valid() || this.host.syncSilentState()) return
      const prewarmResponseId = randomUUID()
      if (typeof this.host.provider.prepareSpeech === 'function') {
        prewarmed = true
        this.speechCancel = this.speechCancel.then(() => {
          if (!valid() || this.host.syncSilentState()) return
          return this.host.provider.prepareSpeech?.(prewarmResponseId)
        }).catch((error: unknown) => {
          this.logDebug('[avenlo-voice] speech pre-warm skipped:', briefErrorMessage(error))
        })
      }
      const selection = await this.host.agent.tryGenerateEphemeral({
        prompt: input.prompt,
        signal: operation.signal,
        maxOutputTokens: 1024,
        preferLowReasoning: true,
      })
      if (!valid() || this.host.syncSilentState() || selection.kind !== 'text') return
      reason = 'invalid-selection'
      spoken = resolveSpokenSelection(selection.text, input.candidates, finalText)
      if (spoken !== undefined) {
        prewarmed = false
        this.speakOwnedAnswer(generation, spoken, 'excerpt', trace, prewarmResponseId)
      }
    } catch (error: unknown) {
      reason = 'model-error'
      if (valid()) console.warn('[avenlo-voice] oral selection unavailable', error instanceof Error ? error.name : typeof error)
    } finally {
      if (prewarmed && spoken === undefined && !this.host.isTerminated() && generation === this.speechGenerationValue) {
        this.cancelSpeechInBackground()
      }
      if (this.oralSelection === operation) {
        this.oralSelection = undefined
        if (spoken === undefined && valid() && !this.host.syncSilentState()) this.noteTextOnlyReply(trace, reason)
        else this.host.settleOwnedIdlePhase()
        if (spoken === undefined) this.host.onOralSelectionSettled?.()
      }
    }
  }

  private noteTextOnlyReply(trace: VoiceTurnTrace | undefined, reason: string): void {
    this.traceCall(trace, 'tts_selection_unavailable', [`reason=${reason}`])
    this.host.emitReplyTextOnly()
    this.host.settleOwnedIdlePhase()
    this.host.onOralSelectionSettled?.()
  }

  private speakOwnedAnswer(
    generation: number,
    summary: string,
    source: 'label' | 'short' | 'excerpt',
    trace: VoiceTurnTrace | undefined,
    prewarmedResponseId?: string,
  ): void {
    const canSpeak = typeof this.host.provider.speak === 'function'
    const canSpeakSegment = typeof this.host.provider.speakSegment === 'function'
    if (!canSpeak && !canSpeakSegment) { this.noteTextOnlyReply(trace, 'no-speech-provider'); return }
    const responseId = prewarmedResponseId ?? randomUUID()
    this.beginSpeechResponse(responseId, trace)
    this.speechCancel = this.speechCancel.then(async () => {
      if (this.host.isTerminated() || generation !== this.speechGenerationValue
        || this.activeResponseIdValue !== responseId || this.host.syncSilentState()) return
      this.logTtsInput(trace, summary, source)
      if (canSpeak) await this.host.provider.speak?.(summary, responseId)
      else await this.host.provider.speakSegment?.(summary, responseId, { finish: true })
    }).catch((error: unknown) => {
      if (this.activeResponseIdValue === responseId) this.host.fail(briefErrorMessage(error))
    })
  }
}
