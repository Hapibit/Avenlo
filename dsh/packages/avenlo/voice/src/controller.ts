import type WebSocket from 'ws'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Duplex } from 'node:stream'
import type { LlmCallConfig, MessageId } from '@deepseek-ai/dsh-llm'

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

import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { presentFinalTranscript, presentRecognizedTranscript } from './conversation.js'
import { LiveDelegations } from './live-delegations.js'
import {
  armSkydiveContinuousPlayIfRequested,
  classifySkydiveVoiceReflex,
  clearSkydiveSpeculationForVoice,
  extractSpeculativeClickTarget,
  isAnnotateOnlySkydiveQuestion,
  isNegatedSkydiveUtterance,
  isSkydiveTerseSpeechActive,
  prewarmSkydivePerceptionForVoice,
  releaseSkydiveLeaseForVoice,
  speculateSkydiveTargetForVoice,
  type SkydiveOmniFastAction,
  type SkydiveVoiceReflex,
} from './skydive-reflex.js'
import { formatRecentDirectContext, SkydiveFastPathCoordinator } from './skydive-fast-path.js'
import { precipitateVoiceCallOnHangup, type VoiceSpokenTurn } from './hangup-precipitation.js'
import { registerVoiceHangupTool, VoiceHangupCoordinator } from './hangup-tool.js'
import { briefLiveDelegation, renderWorkerHandoff } from './handoff.js'
import { renderAgentFinalMessage } from './prompts.js'
import { PLUGIN_ID } from './ids.js'
import type { LiveConnectionCode } from './kinds.js'
import { livePhaseForSpeech, liveWorkRoute } from './work.js'
import { type LiveUiEvent } from './events.js'
import {
  buildDelegationContextAppend,
  chunkLiveContext,
  PTT_RELEASE_SILENCE_BYTES,
  type LiveClientMessage,
  type LiveContextChannel,
  type LivePhase,
  type LiveServerEvent,
  type LiveUsageMetric,
  type LiveUsageSource,
} from './protocol.js'
import {
  emptyTranscriptState,
  ingestLiveEvent,
  type LiveTranscript,
  type TranscriptState,
} from './transcript.js'
import type { VoiceTransport } from './provider/types.js'
import { hasToolCalls, textFromBlocks } from './text.js'
import { LiveTaskReceiptLog, type LiveTaskReceipt } from './receipts.js'
import {
  addToBoundedSet, admitAndEnqueueVoiceMessage, attachAudioSocketBridge, attachWebRtcControlBridge,
  attachConsentedWatchFramesAsync, buildSkydiveDelegationContent, buildVoiceDomainState, buildVoiceUserMessage,
  classifyVoiceUtterance, CompanionSilenceTracker, drainWithTimeout,
  formatReceiptStatusMessage, hasMicSpeechEnergy, InstructionRefreshCoordinator, interruptDesktopControlForVoice,
  isCommentaryReceiptStatus, joinVoiceSegments, PTT_COMMIT_FRAME_PREFIX, readOpenTurnNumber, readSafePulseTag,
  recentTranscript, replayLiveUiSnapshot, SEND_CHAIN_CLOSE_TIMEOUT_MS, setInBoundedMap, shouldAttachLiveWatchFrames,
  stripSpokenEnvelopeForDisplay, taskReceiptOutcome, VoiceInputBuffer, VoiceTraceTracker,
  type AudioSocket, type ActiveUtterance, type PendingVoiceInput, type SkydiveInitialFramePayload, type VoiceTurnTrace,
} from './controller-helpers.js'
import { SpokenPlaybackCoordinator } from './controller-spoken.js'
import {
  installPendingReasoningRestore,
  matchesBaselineHeader,
  pendingReasoningRestores,
  readRequestHeader,
  resolveCallReasoningDowngrade,
  trackCallReasoningSessionEvent,
  type DowngradedReasoningBaseline,
} from './controller-reasoning.js'
import { isLikelySkydiveNoiseTranscript } from './transcript-filter.js'
import { BoundedAsyncQueue, briefErrorMessage, pickDefined } from './host-utils.js'
import {
  appendBoundedSpokenTurn,
  closeIncomingAudioSocket,
  logOnReject,
  logVoiceController,
  resolveNextUserCaption,
  type LiveCallProviderOptions,
  type LiveCallSessionOptions,
} from './controller-call-helpers.js'
import { LiveCallRegistryBase, type LiveCallSessionControl } from './controller-registry.js'
import { LiveVoiceError } from './failure.js'

export type { LiveTranscript }
export type { LiveUiEvent }
export type { VoiceProviderKind, VoiceTransport } from './provider/types.js'
export type { LiveCallHandle, LiveCallProviderOptions } from './controller-call-helpers.js'
export { isLikelySkydiveNoiseTranscript } from './transcript-filter.js'
export { hasVisualDeixis, interruptDesktopControlForVoice, shouldAttachLiveWatchFrames } from './controller-helpers.js'

/** 串行托管本进程活跃实时语音通话、会话级 `pluginState` 域与委托核验状态。 */
export class LiveCallRegistry extends LiveCallRegistryBase {
  constructor(
    resolveAgent: (sessionId: string) => Agent | undefined,
    opts: LiveCallProviderOptions = {},
  ) {
    super(resolveAgent, opts, options => new LiveCallSession(options))
  }
}

class LiveCallSession implements LiveCallSessionControl {
  readonly callToken: string
  readonly callId: string
  private readonly initialAnswer: string | undefined
  readonly transport: VoiceTransport
  readonly voice: string
  readonly sessionId: string

  get answer(): string | undefined {
    return this.cfg.provider.answer ?? this.initialAnswer
  }

  private readonly cfg: LiveCallSessionOptions
  private readonly listeners = new Set<(event: LiveUiEvent) => void>()
  private readonly offAgent: () => void
  private readonly sendQueue: BoundedAsyncQueue<LiveClientMessage>
  private readonly instructionRefresher: InstructionRefreshCoordinator
  private lastDomainJson: string | undefined
  private readonly audioQueue: BoundedAsyncQueue<Buffer>
  private audioSocket: AudioSocket | undefined
  private detachAudioSocket: (() => void) | undefined
  private closed = false
  private closing = false
  private closeAttempt: Promise<void> | undefined
  private terminalError: Error | undefined
  private terminalClose: Promise<void> | undefined
  private ready = false
  private phase: LivePhase = 'connecting'
  private readonly delegations = new LiveDelegations()
  private transcripts: TranscriptState = emptyTranscriptState()
  private lastTranscript: LiveTranscript | undefined
  private captionStream: { generation: number; responseId: string | undefined } | undefined
  private lastReplyTextOnly = false
  private lastUsage: { source: LiveUsageSource; metrics: readonly LiveUsageMetric[] } | undefined
  private spoken: VoiceSpokenTurn[] = []
  private precipitatedOnClose = false
  private readonly receiptLog = new LiveTaskReceiptLog()
  private readonly seenDelegationIds = new Set<string>()
  private readonly dispatchedAsrIds = new Set<string>()
  private readonly speechOrder = new Map<string, number>()
  private readonly unresolvedSpeechOrders = new Map<string, number>()
  private speechOrderSeq = 0
  private lastVerifiedSpeechOrder = 0
  private requireFreshSpeech = false
  private skydiveInputMuted = false
  private skydiveCommand: { readonly messageId: MessageId; readonly liveId: string } | undefined
  private lastSpeculatedKey: string | undefined
  private hasActiveSpeculation = false
  private readonly fastPath: SkydiveFastPathCoordinator
  private pairSpeechAfterReset = false
  private readonly fallbackVoiceItems = new Set<string>()
  private readonly fallbackDelegationMessageBySegment = new Map<string, string>()
  private readonly verifiedAsrByMessageId = new Map<string, string>()
  private readonly delegationPlaybackGenerations = new Map<string, number>()
  private readonly sessionTurnsWithTools = new Set<number>()
  private readonly spokenLogicalResults = new Set<string>()
  private readonly traces: VoiceTraceTracker
  private readonly inputBuffer: VoiceInputBuffer
  private readonly t0 = Date.now()
  private markedFirstFrame = false
  private ownedUserTurn = 0
  private ownedAssistantTurn = 0
  private readonly recognized = new Set<string>()
  private readonly sessionRequests = new Map<
    string, { generation: number; turn?: number; question: string; text: string; seq: number; trace?: VoiceTurnTrace }
  >()
  private readonly claimedInputs = new Map<number, Set<string>>()
  private readonly attachedWatchMessageIds = new Set<string>()
  private readonly preexistingTurn: number | undefined
  private readonly silence: CompanionSilenceTracker
  private readonly playback: SpokenPlaybackCoordinator
  private readonly hangup: VoiceHangupCoordinator
  private downgradedReasoningBaseline: DowngradedReasoningBaseline | undefined
  private userChangedModelSelectionDuringCall = false

  constructor(options: LiveCallSessionOptions) {
    this.cfg = options
    this.callToken = options.callToken; this.callId = options.callId; this.initialAnswer = options.answer
    this.transport = options.transport; this.voice = options.voice; this.sessionId = options.sessionId
    this.sendQueue = new BoundedAsyncQueue({
      isClosed: () => this.closed,
      send: message => this.cfg.provider.send(message),
      onError: (error) => { this.fail(briefErrorMessage(error)) },
    })
    this.audioQueue = new BoundedAsyncQueue({
      maxSize: 512,
      isClosed: () => this.isTerminated(),
      send: pcm16 => this.cfg.provider.sendAudio(pcm16),
      onError: (error) => { this.fail(briefErrorMessage(error)) },
    })
    this.silence = new CompanionSilenceTracker(this.cfg.hostCtx, this.sessionId)
    this.instructionRefresher = new InstructionRefreshCoordinator({
      initialInstructions: options.initialInstructions,
      canSend: () => !this.isTerminated() && !this.cfg.provider.sessionOwned && this.ready,
      build: options.buildInstructions,
      sendUpdate: (instructions) => { this.sendQueue.enqueue({ type: 'session.update', session: { instructions } }) },
    })
    this.traces = new VoiceTraceTracker({
      callId: this.callId, t0: this.t0, mode: () => (this.cfg.provider.sessionOwned ? 'session' : 'omni'),
    })
    this.inputBuffer = new VoiceInputBuffer({
      t0: this.t0,
      turnContinuationMs: this.cfg.turnContinuationMs,
      isTerminated: () => this.isTerminated(),
      getSpeechStoppedAt: () => this.traces.activeUtterance?.trace.speechStoppedAt,
      onCommit: (pending) => { this.commitPendingVoiceInput(pending) },
    })
    this.playback = new SpokenPlaybackCoordinator({
      callId: this.callId, t0: this.t0, provider: this.cfg.provider, agent: this.cfg.agent,
      isTerminated: () => this.isTerminated(), syncSilentState: () => this.syncSilentState(),
      hasActiveWork: () => this.delegations.active || this.sessionRequests.size > 0,
      hasActiveDelegations: () => this.delegations.active,
      getPhase: () => this.phase, emitPhase: (phase) => { this.emitPhase(phase) },
      emitReplyTextOnly: () => { this.lastReplyTextOnly = true; this.emit({ type: 'reply-text-only' }) },
      getAudioSocket: () => this.audioSocket, detachAudio: () => { this.detachAudio() },
      fail: (message) => { this.fail(message) }, canStreamOwnedTurn: turn => this.canStreamOwnedTurn(turn),
      markSessionTurnWithTools: (turn) => { this.sessionTurnsWithTools.add(turn) },
      hasSessionTurnWithTools: turn => this.sessionTurnsWithTools.has(turn),
      markToolsDone: (trace) => { this.traces.markToolsDone(trace) },
      settleOwnedIdlePhase: () => { this.settleOwnedIdlePhase() },
      onOralSelectionSettled: () => { this.hangup.onPlaybackDrained(this.hasActivePlaybackOrDrain()) },
    })
    this.hangup = new VoiceHangupCoordinator({ onHangup: () => (this.cfg.onRequestHangup ? this.cfg.onRequestHangup() : this.close()) })
    this.fastPath = new SkydiveFastPathCoordinator({
      skydive: this.cfg.skydive === true, transport: this.transport, sessionId: this.sessionId,
      hostCtx: this.cfg.hostCtx, provider: this.cfg.provider, sessionSignal: this.cfg.abort.signal,
      isTerminated: () => this.isTerminated(),
      isInputInactive: () => this.skydiveInputMuted || this.requireFreshSpeech,
      isAgentRunning: () => this.cfg.agent.status === 'running',
      getRecentContext: () => formatRecentDirectContext(this.spoken, 400),
      getActiveUtterance: () => this.traces.activeUtterance,
      getActiveCommandId: () => this.skydiveCommand?.messageId,
      retireSkydiveCommand: () => { this.retireSkydiveCommand() },
      bindDirectCommand: (messageId, liveId, verifiedAsrText) => {
        this.rememberVerifiedAsrMessage(String(messageId), verifiedAsrText)
        this.skydiveCommand = { messageId, liveId }
      },
      clearDirectCommand: (messageId) => { if (this.skydiveCommand?.messageId === messageId) this.skydiveCommand = undefined },
      discardDirectCommand: (messageId) => { this.discardDelegationMessage(messageId) },
      recordSpokenUser: (text) => { this.recordSpoken('user', text, true) },
      emitWorking: () => { this.emitPhase('working') },
      settleListening: () => { if (!this.delegations.active && this.phase === 'working') this.emitPhase('listening') },
      cancelProviderSpeech: () => this.playback.queueSpeechCancellation(),
      speakOmniAck: (trace, ack) => { this.speakOmniAck(trace, ack) },
      recordFastActionRequest: (trace, path, at) => { this.traces.recordActionRequest(trace, path, at) },
      recordFastActionAck: (trace, path, at, requestAt) => { this.traces.recordActionAck(trace, path, at, requestAt) },
      dispatchDelegation: (id, text, utterance, frame) => {
        const messageId = this.dispatchDelegation(`asr:${id}`, text, utterance.trace, text, frame)
        if (messageId !== undefined) utterance.dispatchedMessageId = messageId
      },
    })
    this.syncSilentState()
    this.syncVoiceDomain()
    if (this.cfg.provider.sessionOwned || this.cfg.skydive === true) {
      const inherited = pendingReasoningRestores.get(this.cfg.agent)
      if (inherited !== undefined) {
        inherited.dispose()
        if (matchesBaselineHeader(readRequestHeader(this.cfg.agent), inherited.baseline)) {
          this.downgradedReasoningBaseline = { ...inherited.baseline, headerRewritten: true }
        }
      }
    }
    this.preexistingTurn = this.cfg.provider.sessionOwned ? readOpenTurnNumber(this.cfg.hostCtx, this.cfg.agent) : undefined
    const ctx = this.cfg.agent.ctx
    const offs = [
      registerVoiceHangupTool({
        agent: this.cfg.agent, isCallActive: () => !this.isTerminated(), requestHangup: (p) => { this.hangup.requestFromTool(p) },
      }),
      ctx.on('session/event', (session: Session, event: SessionEvent) => {
        if (session.id === this.cfg.agent.session.id) this.handleSessionEvent(event)
      }),
      ctx.on('agent/assistant-stream', ({ agent, frame }) => {
        if (agent !== this.cfg.agent || this.isTerminated()) return
        if (this.cfg.skydive) this.traces.trackSkydiveStream(frame)
        this.playback.handleAssistantStream(frame)
      }),
      ...(this.cfg.skydive ? [ctx.on('avenlo/skydive-input-ack', ({ sessionId, callId, at, timings, requestId }) => {
        if (sessionId === this.sessionId && this.skydiveCommand && !this.isTerminated()) {
          this.traces.ackSkydiveInput(callId, at, timings, requestId)
        }
      })] : []),
      ctx.on('agent/inbox/inserted', ({ agent }) => { if (agent === this.cfg.agent) this.playback.abortOralSelection() }),
      ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
        if (agent !== this.cfg.agent || this.isTerminated()) return
        const messageId = String(message.id)
        if (this.cfg.provider.sessionOwned && !this.attachedWatchMessageIds.has(messageId)) {
          const claimed = this.claimedInputs.get(turn) ?? new Set<string>()
          claimed.add(messageId)
          this.claimedInputs.set(turn, claimed)
        }
        const request = this.sessionRequests.get(messageId)
        if (request && request.turn === undefined) request.turn = turn
        const trace = request?.trace ?? this.traces.byMessageId.get(messageId)
        if (trace !== undefined) {
          this.traces.byMessageId.delete(messageId)
          this.traces.bySessionTurn.set(turn, trace)
          if (trace.claimedAt === undefined) {
            const now = Date.now()
            trace.claimedAt = now
            this.traces.logTrace(trace, 'session_claimed', now)
          }
        }
        this.delegations.claim(message.id, turn)
        this.emitReceipt(this.receiptLog.claimed(messageId, turn))
      }),
      ctx.on('agent/inbox/discarded', ({ agent, message }) => {
        if (agent !== this.cfg.agent || this.isTerminated()) return
        const messageId = String(message.id)
        this.discardDelegationMessage(messageId)
        this.delegations.discard(message.id)
        this.emitReceipt(this.receiptLog.discarded(messageId))
        if (!this.delegations.active && this.sessionRequests.size === 0 && this.phase === 'working') this.emitPhase('listening')
      }),
      ...(this.cfg.provider.sessionOwned || this.cfg.skydive === true
        ? [ctx.on('agent/request', async ({ agent, signal }, next): Promise<LlmCallConfig> => resolveCallReasoningDowngrade({
          hostCtx: this.cfg.hostCtx,
          agent: this.cfg.agent,
          sessionId: this.sessionId,
          skydive: this.cfg.skydive === true,
          isClosed: () => this.isTerminated() || agent !== this.cfg.agent,
          userChanged: () => this.userChangedModelSelectionDuringCall,
          getBaseline: () => this.downgradedReasoningBaseline,
          setBaseline: (nextBaseline) => { this.downgradedReasoningBaseline = nextBaseline },
          signal,
          config: await next(),
        }), { prepend: true })]
        : []),
    ]
    this.offAgent = () => { for (const off of offs) off() }
  }

  private isTerminated(): boolean { return this.closed || this.closing }

  /** Muting retains the call. Only an actual hangup lets another session/surface take its place. */
  blocksReplacement(incomingSessionId: string, incomingSkydive: boolean): boolean {
    return !this.isTerminated() && this.sessionId !== incomingSessionId && (incomingSkydive || this.cfg.skydive === true)
  }

  async connect(): Promise<void> {
    await this.cfg.provider.connect()
    // session.started rides the provider transport after this connect. Waiting for it here deadlocks signaling against ICE.
    this.traces.mark('sideband')
  }

  refreshInstructions(): Promise<void> { return this.instructionRefresher.refresh() }

  verifiedAsrTextForMessage(messageId: string): string | undefined {
    return this.isTerminated() || messageId.length === 0 ? undefined : this.verifiedAsrByMessageId.get(messageId)
  }

  currentSkydiveInstruction(messageId: string): string | undefined {
    if (!this.cfg.skydive || this.skydiveInputMuted || this.requireFreshSpeech
      || this.skydiveCommand?.messageId !== messageId) return undefined
    return this.verifiedAsrTextForMessage(messageId)
  }

  private speakOmniAck(trace: VoiceTurnTrace, spokenAck: string | undefined): void {
    if (!spokenAck) return
    this.playback.grantOmniPlayback(trace)
    const wrapped = spokenAck.trimStart().startsWith('"Agent Final Message"') ? spokenAck : renderAgentFinalMessage(spokenAck)
    this.sendQueue.enqueue({ type: 'session.context.append', channel: 'speakable', content: [{ type: 'input_text', text: wrapped }] })
  }

  /** Remove the live route before notifying handlers. Keep the independent historical ASR record. */
  private retireSkydiveCommand(): void {
    this.fastPath.abortDirectStream()
    const command = this.skydiveCommand
    if (!command) return
    this.skydiveCommand = undefined
    this.cfg.agent.inbox.remove(command.messageId)
    this.traces.byMessageId.delete(command.messageId)
    this.delegations.discard(command.messageId)
    this.delegationPlaybackGenerations.delete(command.liveId)
    this.emitReceipt(this.receiptLog.discarded(command.messageId), 'commentary')
    if (!this.delegations.active && this.phase === 'working') this.emitPhase('listening')
  }

  private rememberVerifiedAsrMessage(messageId: string, rawAsrText: string): void {
    const trimmed = rawAsrText.trim()
    if (!messageId || !trimmed || this.isTerminated()) return
    setInBoundedMap(this.verifiedAsrByMessageId, messageId, trimmed, 128)
    this.cfg.onVerifiedAsr?.(this.sessionId, messageId, trimmed)
  }

  throwIfTerminated(): void {
    if (this.terminalError !== undefined) throw this.terminalError
    if (this.isTerminated()) throw new LiveVoiceError('session-unavailable', 409, 'Live voice call closed.')
  }
  async waitForTerminalClose(): Promise<void> { await this.terminalClose }

  subscribe(listener: (event: LiveUiEvent) => void): () => void {
    const silent = this.syncSilentState()
    this.listeners.add(listener)
    replayLiveUiSnapshot(listener, {
      ready: this.ready, silent, phase: this.phase,
      lastTranscript: this.lastTranscript, lastReplyTextOnly: this.lastReplyTextOnly,
      lastUsage: this.lastUsage, receipts: this.receiptLog.snapshot(),
    })
    return () => { this.listeners.delete(listener) }
  }

  cancelSpeech(): Promise<void> { return this.playback.cancelSpeech() }
  close(): Promise<void> {
    this.hangup.dispose()
    this.playback.clearSpeechDrainTimer()
    this.instructionRefresher.clear()
    this.inputBuffer.clear()
    this.fallbackVoiceItems.clear()
    this.speechOrder.clear()
    this.unresolvedSpeechOrders.clear()
    this.speechOrderSeq = 0
    this.lastVerifiedSpeechOrder = 0
    this.fallbackDelegationMessageBySegment.clear()
    this.verifiedAsrByMessageId.clear()
    this.delegationPlaybackGenerations.clear()
    this.attachedWatchMessageIds.clear()
    if (this.closed) return Promise.resolve()
    if (this.closeAttempt !== undefined) return this.closeAttempt
    if (!this.closing) {
      this.closing = true
      this.lastSpeculatedKey = undefined
      this.hasActiveSpeculation = false
      this.fastPath.resetForInterruption('cancelled', true)
      this.skydiveCommand = undefined
      if (this.cfg.skydive) {
        interruptDesktopControlForVoice(this.cfg.hostCtx, this.sessionId)
        releaseSkydiveLeaseForVoice(this.cfg.hostCtx, this.sessionId)
      }
      this.scheduleHangupPrecipitation()
      this.playback.close()
      this.sessionTurnsWithTools.clear()
      this.spokenLogicalResults.clear()
      this.traces.clear()
      for (const receipt of this.receiptLog.stopTracking()) this.emitReceipt(receipt)
      this.offAgent()
      this.restoreDowngradedReasoningIfNeeded()
    }
    const attempt = (async () => {
      await drainWithTimeout(this.sendQueue.pending(), SEND_CHAIN_CLOSE_TIMEOUT_MS)
      this.sendQueue.clear(); this.audioQueue.clear()
      this.cfg.abort.abort()
      const socket = this.audioSocket
      this.detachAudio()
      if (socket && typeof socket.send === 'function' && typeof socket.close === 'function') {
        try { socket.close(1000, 'call closed') }
        catch (error) { logVoiceController(this.cfg.hostCtx, 'debug', '[avenlo-voice] audio socket close skipped', error) }
      }
      await this.cfg.provider.close()
      await this.cfg.voiceDomain?.clearAndDispose()
      this.closed = true
      this.emit({ type: 'closed' })
      this.listeners.clear()
    })()
    this.closeAttempt = attempt
    const clearAttempt = (): void => { if (this.closeAttempt === attempt) this.closeAttempt = undefined }
    void attempt.then(clearAttempt, clearAttempt)
    return attempt
  }

  /**
   * 挂载提供方的 PCM16 音频 socket：socket 入站帧按 16 kHz 麦克风音频处理，
   * 提供方音频按 24 kHz PCM16 二进制帧写回。
   * @param socket - 升级后的 WebSocket 或 Node 双工音频流。
   */
  attachAudio(socket: Duplex | WebSocket): void {
    if (this.isTerminated()) { closeIncomingAudioSocket(socket, this.cfg.hostCtx); return }
    this.detachAudio()
    if (this.transport === 'aliyun-webrtc') {
      const bridge = attachWebRtcControlBridge({
        socket,
        onOpen: () => { this.cfg.provider.handleWebRtcOpen?.() },
        onEvent: (payload) => { this.cfg.provider.handleWebRtcEvent?.(payload) },
        onSkydiveInput: (muted) => { this.setSkydiveInputMuted(muted) },
        onBridgeClosed: (reason) => { this.cfg.provider.notifyWebRtcClosed?.(reason) },
        onClose: (transport) => {
          if (this.audioSocket !== transport) return
          this.detachAudio()
          if (!this.isTerminated()) {
            this.cfg.provider.notifyWebRtcClosed?.('WebRTC control socket disconnected.')
          }
        },
      })
      const detachSender = this.cfg.provider.attachWebRtcSender?.((payload) => { bridge.send(payload) })
      this.audioSocket = bridge.transport
      this.playback.resetAnnouncedResponses()
      this.detachAudioSocket = () => {
        detachSender?.()
        bridge.detach()
      }
      return
    }
    const bridge = attachAudioSocketBridge({
      socket,
      onDrainedFrame: (drainedId) => { this.handlePlaybackDrained(drainedId) },
      onSkydiveInput: (muted) => { this.setSkydiveInputMuted(muted) },
      onPcmFrame: (pcm16) => {
        if (this.skydiveInputMuted) return
        const activeUtterance = this.traces.activeUtterance
        const waitingForNext = this.inputBuffer.pending?.final !== undefined && this.inputBuffer.speechItem !== undefined
        const recentlyStopped = activeUtterance?.dispatched === false && activeUtterance.trace.speechStoppedAt !== undefined
        if (this.cfg.provider.sessionOwned && (waitingForNext || recentlyStopped) && hasMicSpeechEnergy(pcm16)) {
          this.inputBuffer.speechActivityAt = Date.now()
        }
        if (!this.markedFirstFrame) {
          this.markedFirstFrame = true
          logVoiceController(this.cfg.hostCtx, 'info', `[avenlo-voice] +${Date.now() - this.t0}ms first browser audio frame`)
        }
        this.audioQueue.enqueue(pcm16)
      },
      onClose: (transport) => { if (this.audioSocket === transport) this.detachAudio() },
    })
    this.audioSocket = bridge.transport
    this.playback.resetAnnouncedResponses()
    this.detachAudioSocket = () => { bridge.detach() }
  }

  /** Refresh the continuation deadline for a still-open ASR segment. */
  handleSpeechProgress(itemId: string): void {
    if (this.isTerminated() || !this.cfg.provider.sessionOwned) return
    if (this.inputBuffer.speechItem === null && !this.recognized.has(itemId) && !this.inputBuffer.hasClosedSegment(itemId)) {
      this.inputBuffer.speechItem = itemId; this.inputBuffer.lastSegmentId = itemId
    }
    if (this.inputBuffer.speechItem === itemId) this.inputBuffer.speechActivityAt = Date.now()
  }

  /** 记录用户停止说话时刻，按提供方事件身份关联最终转写。 */
  private stampSpeechStopped(utterance: ActiveUtterance | undefined, now: number): void {
    if (utterance === undefined || utterance.trace.speechStoppedAt !== undefined) return
    utterance.trace.speechStoppedAt = now; this.traces.logTrace(utterance.trace, 'speech_stopped', now)
  }

  handleSpeechStopped(itemId?: string): void {
    if (this.isTerminated()) return
    if (this.cfg.skydive && (this.requireFreshSpeech || this.skydiveInputMuted
      || (itemId && (this.fallbackVoiceItems.has(itemId)
        || (this.inputBuffer.lastSegmentId && this.inputBuffer.lastSegmentId !== itemId))))) return
    const currentItem = this.inputBuffer.speechItem
    const sameOrUnspecified = itemId === undefined || currentItem === null || currentItem === itemId
    const segmentStopped = currentItem !== undefined && sameOrUnspecified
    if (itemId !== undefined) this.inputBuffer.markClosedSegment(itemId)
    if (itemId !== undefined && (currentItem === undefined || sameOrUnspecified)) {
      this.inputBuffer.lastSegmentId = itemId
    }
    if (sameOrUnspecified) this.inputBuffer.speechItem = undefined
    if (this.cfg.skydive && this.transport !== 'aliyun-webrtc') this.fastPath.prefetchFrame(itemId, 800)
    const now = Date.now()
    let utterance = this.traces.activeUtterance
    if (this.inputBuffer.pending !== undefined) {
      if (segmentStopped && this.inputBuffer.pending.final?.id !== itemId) {
        const asrFinalizationGraceMs = this.cfg.turnSettleMs > 0
          ? Math.min(this.cfg.turnContinuationMs, Math.max(this.cfg.turnSettleMs, 500))
          : 0
        this.inputBuffer.settleWithoutSemanticShortening(asrFinalizationGraceMs)
      }
      if (utterance !== undefined) {
        this.stampSpeechStopped(utterance, now)
        return
      }
    }
    const sameFinal = !this.cfg.provider.sessionOwned && utterance?.hasAsrFinal === true
      && (itemId !== undefined ? itemId === utterance.providerItemId : utterance.trace.speechStoppedAt === undefined)
    if (!sameFinal) {
      if (itemId !== undefined && (this.dispatchedAsrIds.has(itemId) || this.recognized.has(itemId))) return
      if (!this.cfg.provider.sessionOwned) {
        this.playback.clearBlockedUnsolicited()
        this.playback.revokeOmniGrant()
      }
      if (utterance === undefined || utterance.dispatched || utterance.hasAsrFinal) {
        utterance = this.traces.createUtterance(now)
      }
    }
    this.stampSpeechStopped(utterance, now)
  }

  /** 把提供方返回的 PCM16 音频转发到已挂载的传输 socket。 */
  handleProviderAudio(pcm16: Buffer, responseId?: string): void { this.playback.handleProviderAudio(pcm16, responseId) }

  /** 提供方完成一轮 TTS 合成后，等待客户端回执或安全上限计时器排空再恢复 listening。 */
  handleSpeechFinished(responseId: string): void {
    this.playback.handleSpeechFinished(responseId); this.hangup.onPlaybackDrained(this.hasActivePlaybackOrDrain())
  }

  /** 客户端确认指定 `responseId` 音频队列已播完时，立即停止排空计时器并恢复监听态。 */
  handlePlaybackDrained(responseId: string): void {
    if (this.isTerminated() || responseId.length === 0) return
    if (responseId.startsWith(PTT_COMMIT_FRAME_PREFIX)) { this.setPushToTalk(false); return }
    this.playback.handlePlaybackDrained(responseId); this.hangup.onPlaybackDrained(this.hasActivePlaybackOrDrain())
  }

  /**
   * Handle push-to-talk (PTT) press/release transitions: pressing interrupts ongoing TTS;
   * releasing commits buffered audio immediately without waiting for VAD silence tail.
   */
  setPushToTalk(active: boolean): void {
    if (this.isTerminated()) return
    if (active) {
      this.fastPath.resetForInterruption('cancelled', true)
      this.inputBuffer.cancelTimer()
      this.playback.clearAudio()
      if (this.cfg.skydive) this.handleInputInvalidated()
      else interruptDesktopControlForVoice(this.cfg.hostCtx, this.sessionId)
      if (this.cfg.provider.sessionOwned) {
        logOnReject(this.cfg.hostCtx, this.cancelSpeech(), 'debug', '[avenlo-voice] speech cancellation skipped on PTT start')
      } else {
        this.playback.revokeOmniGrant()
        this.playback.cancelSpeechInBackground()
      }
      return
    }
    // PTT released after client's 100ms audio tail: feed a 320ms silence tail matching OpenAI-compatible VAD flush threshold.
    this.audioQueue.enqueue(Buffer.alloc(PTT_RELEASE_SILENCE_BYTES))
    this.inputBuffer.flushNow()
    this.handleSpeechStopped()
  }

  private commitPendingVoiceInput(pending: PendingVoiceInput): void {
    if (this.cfg.skydive) {
      const final = pending.final
      if (final && !this.requireFreshSpeech && !this.skydiveInputMuted && final.id === this.inputBuffer.lastSegmentId) {
        this.acceptFinalTranscript(final.id, final.text, final.observedAt)
      }
      return
    }
    if (pending.final !== undefined) {
      if (classifyVoiceUtterance(pending.final.text) === 'greeting' && pending.delegation !== undefined) {
        if (!this.cfg.provider.sessionOwned) this.recordOmniTranscript(pending.final.text)
        if (pending.delegation.segmentId !== undefined && pending.delegation.segmentId !== pending.final.id) {
          addToBoundedSet(this.fallbackVoiceItems, pending.delegation.segmentId, 256)
        }
        this.acceptDelegation(pending.delegation.id, pending.delegation.text, pending.delegation.segmentId)
      } else {
        this.acceptFinalTranscript(pending.final.id, pending.final.text, pending.final.observedAt)
      }
    } else if (pending.delegation !== undefined) {
      if (pending.delegation.segmentId !== undefined) addToBoundedSet(this.fallbackVoiceItems, pending.delegation.segmentId, 256)
      this.acceptDelegation(pending.delegation.id, pending.delegation.text, pending.delegation.segmentId)
    }
  }

  private withOptionalPulseTag(text: string, includePulseTag: boolean): { readonly text: string; readonly pulseTag: string | undefined } {
    const pulseTag = includePulseTag ? readSafePulseTag(this.cfg.hostCtx) : undefined
    return {
      text: pulseTag !== undefined && !text.includes(pulseTag) ? `${text}\n${pulseTag}` : text,
      pulseTag,
    }
  }

  private attachWatchFrames(): void {
    attachConsentedWatchFramesAsync({
      hostCtx: this.cfg.hostCtx,
      sessionId: this.sessionId,
      signal: this.cfg.abort.signal,
      agent: this.cfg.agent,
      isAttachable: () => !this.isTerminated(),
      onAttached: (messageId) => { addToBoundedSet(this.attachedWatchMessageIds, messageId, 64) },
    })
  }

  /** A transport interruption or mute invalidates the current command, but keeps the call alive. */
  private setSkydiveInputMuted(muted: boolean): void {
    if (!this.cfg.skydive || this.isTerminated() || this.skydiveInputMuted === muted) return
    this.skydiveInputMuted = muted
    if (!muted) {
      this.cfg.provider.resumeInputAudio?.()
      return
    }
    this.handleInputInvalidated()
    const clearing = this.cfg.provider.discardInputAudio?.()
    if (clearing) void clearing.catch((error: unknown) => {
      if (!this.isTerminated()) this.fail(briefErrorMessage(error))
    })
  }

  private detachAudio(): void {
    const detach = this.detachAudioSocket
    this.detachAudioSocket = undefined
    this.audioSocket = undefined
    detach?.()
    if (detach) this.setSkydiveInputMuted(true)
  }

  handleLiveEvent(event: LiveServerEvent): void {
    if (this.isTerminated()) return
    if (this.skydiveInputMuted && (event.type === 'user.speech.started' || event.type === 'input_transcript.added')) return
    this.syncSilentState()
    const allowOwnedCaption = this.cfg.provider.sessionOwned && event.type === 'input_transcript.added' && event.item.snapshot === true
    if (this.cfg.provider.sessionOwned && !allowOwnedCaption && !['session.started', 'session.updated', 'user.speech.started', 'error'].includes(event.type)) return
    switch (event.type) {
      case 'session.started':
        if (this.cfg.skydive) prewarmSkydivePerceptionForVoice(this.cfg.hostCtx, this.sessionId)
        this.traces.mark(event.type); this.markReady(); break
      case 'session.updated':
        this.traces.mark(event.type); this.markReady(); break
      case 'input_transcript.added': {
        this.traces.mark('first-asr')
        let partialText: string
        if ((this.cfg.skydive || this.cfg.provider.sessionOwned) && event.item.snapshot) {
          this.publishUserCaption(event.item.itemId, event.item.text, false)
          partialText = event.item.text
        } else {
          this.applyTranscript(event)
          partialText = this.transcripts.user.text
        }
        this.handleSpeculativePartialTranscript(event.item.itemId, partialText)
        break
      }
      case 'user.speech.started': {
        if (this.cfg.skydive && event.itemId && (this.fallbackVoiceItems.has(event.itemId)
          || this.inputBuffer.lastSegmentId === event.itemId)) return
        if (event.itemId !== undefined && (this.cfg.provider.sessionOwned || this.cfg.skydive) && (
          this.recognized.has(event.itemId) || this.dispatchedAsrIds.has(event.itemId) || this.inputBuffer.speechItem === event.itemId
        )) return
        if (this.cfg.skydive) {
          // Supersede any in-flight reflex on fresh speech_started, but do NOT retire the active skydiveCommand
          // or blacklist a still-transcribing prior utterance until verified non-noise speech arrives.
          this.clearSpeculativeHover()
          this.fastPath.resetForInterruption('cancelled')
          prewarmSkydivePerceptionForVoice(this.cfg.hostCtx, this.sessionId)
          if (this.transport !== 'aliyun-webrtc') this.fastPath.prefetchFrame(event.itemId)
          if (event.itemId) {
            const order = ++this.speechOrderSeq
            setInBoundedMap(this.speechOrder, event.itemId, order, 64)
            setInBoundedMap(this.unresolvedSpeechOrders, event.itemId, order, 64)
          }
          this.requireFreshSpeech = false
          this.pairSpeechAfterReset = false
          this.captionStream = undefined
          if (this.lastTranscript && (!this.lastTranscript.final || this.lastTranscript.role === 'assistant')) {
            this.lastTranscript = undefined
            this.emit({ type: 'transcript', transcript: undefined })
          }
          this.inputBuffer.discardPending()
          this.traces.activeUtterance = undefined
        }
        interruptDesktopControlForVoice(this.cfg.hostCtx, this.sessionId)
        this.inputBuffer.speechItem = event.itemId ?? null
        this.inputBuffer.speechActivityAt = undefined
        this.inputBuffer.lastSegmentId = event.itemId
        if (this.inputBuffer.pending !== undefined) {
          if (this.traces.activeUtterance !== undefined) this.traces.activeUtterance.trace.speechStoppedAt = undefined
          this.inputBuffer.settle(this.cfg.turnContinuationMs)
        }
        if (this.cfg.provider.sessionOwned && !(this.sessionTurnsWithTools.size > 0
          && !this.playback.hasActiveResponse && !this.playback.hasActiveOwnedStream && !this.playback.hasPendingOralSelection)) {
          logOnReject(this.cfg.hostCtx, this.cancelSpeech(), 'warn', '[avenlo-voice] speech cancellation failed during barge-in')
        } else if (!this.cfg.provider.sessionOwned) {
          this.playback.bumpCancellationGeneration(); this.playback.clearBlockedUnsolicited(); this.playback.revokeOmniGrant()
        }
        if (this.traces.activeUtterance?.dispatched === true || this.traces.activeUtterance?.hasAsrFinal === true) {
          this.traces.activeUtterance = undefined
        }
        // Barge-in control frame: the browser drops its queued playback tail immediately, even when the user speaks quietly.
        this.playback.clearAudio(); this.traces.mark('speech-started'); break
      }
      case 'output_transcript.added':
        this.traces.mark('first-tts'); this.applyTranscript(event); break
      case 'turn.created':
        if (this.cfg.skydive && event.turn.role === 'assistant') {
          this.fastPath.handleProviderChatterStarted(this.inputBuffer.lastSegmentId)
        }
        this.applyTranscript(event); break
      case 'turn.delta':
      case 'turn.done':
        this.applyTranscript(event); break
      case 'delegation.created':
        this.traces.mark('delegation'); this.handleDelegation(event); break
      case 'session.usage.updated':
      case 'rate_limits.updated':
        this.lastUsage = { source: event.type, metrics: event.metrics }
        this.emit({ type: 'usage', source: event.type, metrics: event.metrics }); break
      case 'output_audio.delta': break
      case 'error': this.fail(event.message, event.code); break
      case 'unknown': logVoiceController(this.cfg.hostCtx, 'info', `[avenlo-voice] unknown live event ${event.wireType}`); break
      default: { const _exhaustive: never = event; void _exhaustive; break }
    }
  }

  private handleDelegation(event: Extract<LiveServerEvent, { type: 'delegation.created' }>): void {
    // Also enforce final-ASR-only admission for alternate providers and buffered events.
    if (this.cfg.skydive || this.seenDelegationIds.has(event.item.id)) return
    addToBoundedSet(this.seenDelegationIds, event.item.id, 256)
    const request = event.item.content.map(c => c.text).join('\n')
    if (classifyVoiceUtterance(request) === 'greeting') return
    const current = this.traces.activeUtterance
    const segmentId = this.inputBuffer.lastSegmentId
    if (current?.dispatched && (this.cfg.turnSettleMs > 0 || current.hasAsrFinal || !current.hasToolDelegation)) {
      current.hasToolDelegation = true; return
    }
    if (this.cfg.turnSettleMs > 0) {
      const pending = (this.inputBuffer.pending ??= {})
      if (pending.delegation !== undefined || (pending.final !== undefined && classifyVoiceUtterance(pending.final.text) === 'delegation')) return
      pending.delegation = { id: event.item.id, text: request, ...(segmentId === undefined ? {} : { segmentId }) }
      this.inputBuffer.settle(this.inputBuffer.speechItem === undefined ? this.cfg.turnSettleMs : this.cfg.turnContinuationMs)
      return
    }
    this.acceptDelegation(event.item.id, request)
  }

  private acceptDelegation(id: string, request: string, segmentId?: string): void {
    const current = this.traces.activeUtterance
    const utterance = current !== undefined && !current.dispatched && !current.hasToolDelegation && !current.hasAsrFinal
      ? current : this.traces.createUtterance()
    utterance.hasToolDelegation = true; utterance.dispatched = true; utterance.text = request
    const messageId = this.dispatchDelegation(id, request, utterance.trace)
    if (messageId !== undefined) {
      utterance.dispatchedMessageId = messageId
      if (segmentId !== undefined) setInBoundedMap(this.fallbackDelegationMessageBySegment, segmentId, messageId, 256)
    }
  }

  private dispatchDelegation(
    id: string, request: string, existingTrace?: VoiceTurnTrace, verifiedAsrText?: string, initialFrame?: SkydiveInitialFramePayload,
  ): string | undefined {
    if (this.cfg.skydive && (this.isTerminated() || this.skydiveInputMuted || this.requireFreshSpeech
      || !verifiedAsrText || request !== verifiedAsrText || !existingTrace)) return undefined
    if (this.cfg.skydive && this.skydiveCommand !== undefined) this.retireSkydiveCommand()
    const input = briefLiveDelegation({ liveText: request })
    if (input === undefined) return undefined
    const context = recentTranscript(this.spoken, this.transcripts.user.text)
    const handoffBase = renderWorkerHandoff({ input, transcriptDelta: context }, { skydive: this.cfg.skydive === true })
    if (handoffBase === undefined) return undefined
    const shouldAttachFrames = !this.cfg.skydive && shouldAttachLiveWatchFrames(this.cfg.hostCtx, this.sessionId, request)
    const pulse = this.withOptionalPulseTag(request, shouldAttachFrames)
    const handoff = pulse.pulseTag !== undefined && !handoffBase.includes(pulse.pulseTag)
      ? `${handoffBase}\n\n${pulse.pulseTag}`
      : handoffBase
    this.playback.revokeOmniGrant()
    const message = buildVoiceUserMessage({
      content: buildSkydiveDelegationContent(handoff, initialFrame),
      source: { kind: PLUGIN_ID, ...pickDefined({ skydive: this.cfg.skydive }) },
    })
    const messageId = String(message.id)
    if (verifiedAsrText !== undefined) this.rememberVerifiedAsrMessage(messageId, verifiedAsrText)
    const trace = existingTrace ?? this.traces.createTrace()
    this.traces.byMessageId.set(messageId, trace)
    const route = liveWorkRoute(this.cfg.agent.status) === 'steer'
      && readOpenTurnNumber(this.cfg.hostCtx, this.cfg.agent) !== undefined ? 'steer' : 'followup'
    const receipt = this.receiptLog.create({
      id, messageId, taskInput: input, handoff, context,
      requestKind: this.delegations.active ? 'additional' : 'new', route,
    })
    this.delegationPlaybackGenerations.set(id, this.playback.speechCancellationGeneration)
    this.delegations.create(id, message.id)
    // steer/followup may synchronously claim the message. Bind it before any callbacks.
    if (this.cfg.skydive) this.skydiveCommand = { messageId: message.id, liveId: id }
    this.emitReceipt(receipt)
    try {
      if (liveWorkRoute(this.cfg.agent.status) === 'steer') {
        interruptDesktopControlForVoice(this.cfg.hostCtx, this.sessionId)
      }
      if (this.cfg.skydive && !this.currentSkydiveInstruction(messageId)) {
        this.discardDelegationMessage(messageId)
        this.delegationPlaybackGenerations.delete(id)
        this.delegations.discard(message.id)
        return undefined
      }
      if (route === 'steer') this.cfg.agent.steer(message)
      else this.cfg.agent.followup(message)
      if (this.currentSkydiveInstruction(messageId)) armSkydiveContinuousPlayIfRequested(this.cfg.hostCtx, this.sessionId, request)
      if (shouldAttachFrames) this.attachWatchFrames()
      if (this.delegations.active) this.emitPhase('working')
      if (verifiedAsrText !== undefined) this.recordSpoken('user', verifiedAsrText, true)
      return messageId
    } catch (error) {
      const messageText = briefErrorMessage(error)
      this.discardDelegationMessage(messageId)
      this.delegationPlaybackGenerations.delete(id)
      this.delegations.discard(message.id)
      this.emitReceipt(this.receiptLog.failed(receipt.id, messageText))
      this.fail(messageText)
      return undefined
    }
  }

  private discardDelegationMessage(messageId: string): void {
    if (this.skydiveCommand?.messageId === messageId) this.skydiveCommand = undefined
    this.sessionRequests.delete(messageId)
    this.traces.byMessageId.delete(messageId)
    this.verifiedAsrByMessageId.delete(messageId)
    this.cfg.onDiscardVerifiedAsr?.(this.sessionId, messageId)
  }

  private recordToolTurnEvent(turn: number): void {
    addToBoundedSet(this.sessionTurnsWithTools, turn, 256)
    const trace = this.traces.bySessionTurn.get(turn)
    if (trace !== undefined) trace.lastToolEndAt = Date.now()
  }

  private hasActiveDelegations(): boolean { return this.delegations.active }

  private handleSessionEvent(event: SessionEvent): void {
    if (this.cfg.provider.sessionOwned) { this.handleOwnedSessionEvent(event); return }
    if (this.isTerminated()) return
    if (this.cfg.skydive === true && trackCallReasoningSessionEvent(
      event, this.downgradedReasoningBaseline,
      () => { this.userChangedModelSelectionDuringCall = true },
      () => { this.downgradedReasoningBaseline = undefined },
    )) return
    this.syncSilentState()
    if (this.cfg.skydive) this.traces.trackSkydiveEvent(event)
    if (event.type === 'tool/result') {
      if (this.delegations.active || this.traces.bySessionTurn.has(event.data.turn)) this.recordToolTurnEvent(event.data.turn)
      return
    }
    if (event.type === 'turn/end' && event.data.reason.kind !== 'completed') {
      logOnReject(this.cfg.hostCtx, this.playback.cancelCurrentPlayback(), 'warn',
        '[avenlo-voice] speech cancellation failed after interrupted turn')
    }
    if (!this.delegations.active) {
      if (event.type === 'turn/end') {
        // A superseded command may already be discarded. Release its reply deduplication state too.
        this.delegations.end(event.data.turn)
        this.sessionTurnsWithTools.delete(event.data.turn)
        this.traces.bySessionTurn.delete(event.data.turn)
      }
      return
    }
    if (event.type === 'assistant/message') {
      const text = textFromBlocks(event.data.message.content)
      if (hasToolCalls(event.data.message.content)) {
        addToBoundedSet(this.sessionTurnsWithTools, event.data.turn, 256)
        this.fanout(this.delegations.commentaryAudience(event.data.turn), text, 'commentary')
      } else {
        if (this.sessionTurnsWithTools.has(event.data.turn)) this.traces.markToolsDone(this.traces.bySessionTurn.get(event.data.turn))
        this.delegations.reply(event.data.turn, event.seq, text)
      }
      return
    }
    if (event.type === 'turn/end') {
      const trace = this.traces.bySessionTurn.get(event.data.turn)
      const usedTools = this.sessionTurnsWithTools.delete(event.data.turn)
      if (usedTools) this.traces.markToolsDone(trace)
      const results = this.delegations.end(event.data.turn)
      const command = this.skydiveCommand
      if (command && results.some(result => result.liveId === command.liveId)) {
        // All synchronous turn/end listeners must see the same owner, regardless of plugin order.
        queueMicrotask(() => { if (this.skydiveCommand === command) this.skydiveCommand = undefined })
      }
      const receipts = results.flatMap(result => this.receiptLog.ended({
        id: result.liveId, turn: event.data.turn, ...taskReceiptOutcome(event.data.reason, result.text),
      }))
      this.playback.coordinateDelegationTurnEnd({
        turn: event.data.turn, reasonKind: event.data.reason.kind, usedTools, trace, results, receipts,
        suppressRoutineSpeech: this.cfg.skydive === true && usedTools && event.data.reason.kind === 'completed'
          && isSkydiveTerseSpeechActive(this.cfg.hostCtx, this.sessionId),
        spokenLogicalResults: this.spokenLogicalResults,
        getDelegationGeneration: id => this.delegationPlaybackGenerations.get(id),
        emitReceipt: (receipt, channel) => { this.emitReceipt(receipt, channel) },
        fanout: (liveIds, text, channel) => { this.fanout(liveIds, text, channel) },
      })
      for (const result of results) this.delegationPlaybackGenerations.delete(result.liveId)
      this.traces.bySessionTurn.delete(event.data.turn)
      if (!this.hasActiveDelegations() && results.length > 0) this.emitPhase('listening')
      const hasSpokenOutput = !this.syncSilentState() && results.some(r => r.text.trim().length > 0)
      this.hangup.onTurnCompleted(this.hasActivePlaybackOrDrain() || hasSpokenOutput)
    }
  }

  handleSkydiveFastActionStarted(itemId: string): void {
    this.fastPath.handleSkydiveFastActionStarted(itemId)
  }

  handleSkydiveFastAction(itemId: string, callId: string, action: SkydiveOmniFastAction): void {
    this.fastPath.handleSkydiveFastAction(itemId, callId, action)
  }

  handleSkydiveEscalationRequested(itemId: string, callId: string, text: string): void {
    this.fastPath.handleSkydiveEscalationRequested(itemId, callId, text)
  }

  handleEndCallRequested(_callId: string, _reason?: string): void { if (!this.isTerminated()) this.hangup.requestFromOmni() }

  handleProviderResponseEnded(hadFastAction: boolean, itemId?: string, cancelled = false): void {
    if (!cancelled) this.hangup.onOmniResponseDone(this.hasActivePlaybackOrDrain())
    this.fastPath.handleProviderResponseEnded(hadFastAction, itemId, cancelled)
  }

  /** Discard incomplete desktop commands across a failed ASR item or transport reset. */
  handleInputInvalidated(itemId?: string): void {
    if (!this.cfg.skydive || this.isTerminated()) return
    const activeId = this.inputBuffer.lastSegmentId
    if (itemId && activeId && activeId !== itemId) return
    this.requireFreshSpeech = true
    this.clearSpeculativeHover(true)
    this.fastPath.resetForInterruption('cancelled', true)
    this.retireSkydiveCommand()
    // Stop both pending planning reads and input already waiting on a policy check.
    interruptDesktopControlForVoice(this.cfg.hostCtx, this.sessionId)
    const stale = itemId ?? activeId
    if (stale) addToBoundedSet(this.fallbackVoiceItems, stale, 256)
    if (itemId) this.unresolvedSpeechOrders.delete(itemId)
    else this.unresolvedSpeechOrders.clear()
    this.pairSpeechAfterReset = true
    this.audioQueue.clear()
    this.inputBuffer.clear()
    this.traces.activeUtterance = undefined
    this.captionStream = undefined
    this.playback.revokeOmniGrant()
    this.publishUserCaption(undefined, '', false)
  }

  private clearSpeculativeHover(force = false): void {
    const shouldClear = force || this.hasActiveSpeculation || this.lastSpeculatedKey !== undefined
    this.lastSpeculatedKey = undefined
    this.hasActiveSpeculation = false
    if (this.cfg.skydive && shouldClear) {
      clearSkydiveSpeculationForVoice(this.cfg.hostCtx, this.sessionId)
    }
  }

  private handleSpeculativePartialTranscript(itemId: string | undefined, partialText: string): void {
    if (!this.cfg.skydive || this.isTerminated() || this.skydiveInputMuted || this.requireFreshSpeech) return
    const activeSegmentId = this.inputBuffer.lastSegmentId
    const seen = this.cfg.provider.sessionOwned ? this.recognized : this.dispatchedAsrIds
    if (itemId !== undefined && (
      this.fallbackVoiceItems.has(itemId)
      || seen.has(itemId)
      || (activeSegmentId !== undefined && itemId !== activeSegmentId)
    )) {
      return
    }
    const spec = extractSpeculativeClickTarget(partialText)
    if (spec === undefined) {
      if (this.hasActiveSpeculation && isAnnotateOnlySkydiveQuestion(partialText)) {
        this.clearSpeculativeHover(true)
      }
      return
    }
    if (spec.kind === 'abort') {
      this.clearSpeculativeHover(true)
      return
    }
    const utteranceId = itemId ?? activeSegmentId ?? 'partial'
    const key = `${utteranceId}:${spec.targetLabel}:${spec.button}:${String(spec.doubleClick)}`
    if (this.lastSpeculatedKey === key) return
    this.lastSpeculatedKey = key
    this.hasActiveSpeculation = true
    speculateSkydiveTargetForVoice(this.cfg.hostCtx, this.sessionId, {
      utteranceId,
      targetLabel: spec.targetLabel,
      button: spec.button,
      doubleClick: spec.doubleClick,
    })
  }

  handleFinalTranscript(id: string, text: string): void {
    if (this.isTerminated()) return
    const seen = this.cfg.provider.sessionOwned ? this.recognized : this.dispatchedAsrIds
    if (seen.has(id)) return
    const content = text.trim()
    const reflex = this.cfg.skydive
      ? classifySkydiveVoiceReflex(content, { allowNamedClick: this.transport !== 'aliyun-webrtc' })
      : undefined
    if (this.cfg.skydive) {
      const active = this.inputBuffer.lastSegmentId
      const idOrder = this.speechOrder.get(id)
      let hasNewerUnresolved = false
      if (idOrder !== undefined) {
        for (const order of this.unresolvedSpeechOrders.values()) {
          if (order > idOrder) { hasNewerUnresolved = true; break }
        }
      }
      const newerSpeech = idOrder !== undefined && (
        (this.lastVerifiedSpeechOrder > 0 && idOrder < this.lastVerifiedSpeechOrder)
        || hasNewerUnresolved
      )
      if (this.skydiveInputMuted || this.requireFreshSpeech || newerSpeech
        || (this.pairSpeechAfterReset && active !== id) || this.fallbackVoiceItems.has(id)) {
        this.unresolvedSpeechOrders.delete(id)
        addToBoundedSet(seen, id, 256)
        return
      }
      if (!id.trim()) {
        if (!this.skydiveCommand) this.handleInputInvalidated(id)
        return
      }
      const hasOmniForId = this.fastPath.hasOmniForItem(id)
      if (!content || isLikelySkydiveNoiseTranscript(content)) {
        this.clearSpeculativeHover()
        this.unresolvedSpeechOrders.delete(id)
        addToBoundedSet(seen, id, 256)
        if (this.inputBuffer.speechItem === id) this.inputBuffer.speechItem = undefined
        if (this.inputBuffer.lastSegmentId === id) this.inputBuffer.lastSegmentId = undefined
        if (hasOmniForId) this.fastPath.clearPendingOmniFastAction('discarded')
        if (!content && this.lastTranscript?.role === 'user' && !this.lastTranscript.final) this.publishUserCaption(undefined, '', false)
        return
      }
      if (
        isNegatedSkydiveUtterance(content)
        || isAnnotateOnlySkydiveQuestion(content)
        || extractSpeculativeClickTarget(content)?.kind === 'abort'
      ) {
        this.clearSpeculativeHover(true)
      } else {
        this.lastSpeculatedKey = undefined
      }
      // Replace any prior active command atomically once a verified non-noise final transcript arrives.
      if (active !== id || this.skydiveCommand !== undefined || this.fastPath.isAwaitingOmniFastAction) {
        this.fastPath.resetForInterruption('superseded', false, id)
        this.retireSkydiveCommand()
        this.inputBuffer.discardPending()
        if (this.traces.activeUtterance?.hasAsrFinal) this.traces.activeUtterance = undefined
        this.inputBuffer.lastSegmentId = id
      }
      this.unresolvedSpeechOrders.delete(id)
      if (idOrder !== undefined) this.lastVerifiedSpeechOrder = Math.max(this.lastVerifiedSpeechOrder, idOrder)
      this.pairSpeechAfterReset = false
      this.traces.mark('first-asr')
      this.publishUserCaption(id, content, true)
      // Caption listeners can synchronously mute or replace the command.
      if (this.isTerminated() || this.inputBuffer.lastSegmentId !== id) return
    }
    if (!content) {
      if (!this.fallbackVoiceItems.has(id)) {
        const resolves = this.inputBuffer.speechItem === null && !this.inputBuffer.hasClosedSegment(id)
        this.inputBuffer.markClosedSegment(id)
        const clearedOpenSpeech = this.inputBuffer.speechItem === id || resolves
        if (clearedOpenSpeech) this.inputBuffer.speechItem = undefined
        if (clearedOpenSpeech && this.inputBuffer.pending !== undefined) {
          this.inputBuffer.settle(this.cfg.turnSettleMs)
        }
      }
      return
    }
    addToBoundedSet(seen, id, 256)
    if (this.fallbackVoiceItems.delete(id)) {
      const fallbackMessageId = this.fallbackDelegationMessageBySegment.get(id)
      this.fallbackDelegationMessageBySegment.delete(id)
      if (fallbackMessageId !== undefined) this.rememberVerifiedAsrMessage(fallbackMessageId, content)
      this.recordOmniTranscript(content, fallbackMessageId !== undefined)
      return
    }
    this.fastPath.bumpSeq()
    const observedAt = Date.now()
    const resolves = this.inputBuffer.speechItem === null && !this.inputBuffer.hasClosedSegment(id)
    this.inputBuffer.markClosedSegment(id)
    if (this.inputBuffer.speechItem === id || resolves) this.inputBuffer.speechItem = undefined
    const skipWebRtcPostVadSettle = this.cfg.skydive
      && this.transport === 'aliyun-webrtc'
      && this.inputBuffer.pending === undefined
      && this.inputBuffer.speechItem === undefined
    if (this.cfg.turnSettleMs === 0 || reflex || skipWebRtcPostVadSettle) {
      // Claim the segment before any asynchronous key dispatch.
      if (reflex) this.inputBuffer.discardPending()
      this.acceptFinalTranscript(id, content, observedAt, reflex)
      return
    }
    const pending = (this.inputBuffer.pending ??= {})
    const previous = pending.final
    pending.final = previous === undefined
      ? { id, text: content, observedAt }
      : { id: previous.id, text: joinVoiceSegments(previous.text, content), observedAt }
    this.inputBuffer.firstObservedAt ??= observedAt
    this.inputBuffer.settle(
      this.inputBuffer.speechItem === undefined ? this.cfg.turnSettleMs : this.cfg.turnContinuationMs,
      this.cfg.skydive && !previous && this.inputBuffer.lastSegmentId === id,
    )
  }

  private recordOmniTranscript(content: string, emittedToSession = false): void {
    this.recordSpoken('user', content, emittedToSession)
    try { presentRecognizedTranscript(this.cfg.agent.session, content) }
    catch (error: unknown) {
      logVoiceController(this.cfg.hostCtx, 'warn', '[avenlo-voice] could not record final transcript in the Session',
        error instanceof Error ? error.name : typeof error)
    }
  }

  /** Never feed a mutable recognition preview into the delegation envelope or durable transcript. */
  private publishUserCaption(itemId: string | undefined, text: string, final: boolean): void {
    const next = resolveNextUserCaption({
      requireFreshSpeech: this.requireFreshSpeech,
      activeSegmentId: this.cfg.skydive ? this.inputBuffer.lastSegmentId : (this.inputBuffer.speechItem ?? undefined),
      dispatchedAsrIds: this.cfg.provider.sessionOwned ? this.recognized : this.dispatchedAsrIds,
      previous: this.lastTranscript, ownedUserTurn: this.ownedUserTurn, itemId, text, final,
    })
    if (next.action === 'ignore') return
    if (next.action === 'clear') { this.lastTranscript = undefined; this.emit({ type: 'transcript', transcript: undefined }); return }
    this.ownedUserTurn = next.nextOwnedUserTurn
    this.lastTranscript = next.transcript
    if (final) this.lastReplyTextOnly = false
    this.emit({ type: 'transcript', transcript: next.transcript })
  }

  private acceptFinalTranscript(id: string, content: string, now: number, reflex?: SkydiveVoiceReflex): void {
    if (this.hangup.isPending()) return
    if (reflex !== undefined && reflex.kind !== 'click_target') this.clearSpeculativeHover()
    const active = this.traces.activeUtterance
    const utterance = active === undefined || active.hasAsrFinal ? this.traces.createUtterance(now) : active
    utterance.trace.asrFinalAt = now
    this.traces.logTrace(utterance.trace, 'asr_final', now, utterance.trace.speechStoppedAt === undefined ? ['missing=speech_stopped'] : [])
    utterance.hasAsrFinal = true
    if (!this.cfg.provider.sessionOwned) {
      utterance.providerItemId = id
      this.recordOmniTranscript(content)
      if (classifyVoiceUtterance(content) === 'greeting') {
        this.clearSpeculativeHover()
        this.fastPath.clearPendingOmniFastAction('greeting_ignored')
        if (!this.delegations.active) {
          const wasBlocked = this.playback.blockedUnsolicitedThisTurn
          this.playback.revokeOmniGrant(); this.playback.grantOmniPlayback(utterance.trace)
          if (wasBlocked) {
            this.sendQueue.enqueue({ type: 'session.context.append', channel: 'speakable', content: [{ type: 'input_text', text: content }] })
          }
        }
        return
      }
      if (utterance.dispatched) {
        utterance.text ??= content
        if (utterance.dispatchedMessageId !== undefined) {
          this.rememberVerifiedAsrMessage(utterance.dispatchedMessageId, content)
          this.recordSpoken('user', content, true)
        }
        return
      }
      utterance.dispatched = true; utterance.text = content
      this.playback.revokeOmniGrant(); this.playback.clearAudio()
      this.fastPath.dispatchVerifiedOmniUtterance(id, content, utterance, reflex)
      return
    }
    utterance.dispatched = true; utterance.text = content
    const trace = utterance.trace
    const transcript: LiveTranscript = { role: 'user', text: content, turn: ++this.ownedUserTurn, final: true }
    this.lastTranscript = transcript; this.lastReplyTextOnly = false
    this.recordSpoken('user', content, false, id)
    this.emit({ type: 'transcript', transcript })
    this.playback.revokeOmniGrant(); this.playback.discardOwnedStreamState()
    this.playback.resetSpeechPlayback(); this.playback.clearAudio(); this.playback.cancelSpeechInBackground()
    const enqueueOwned = (): void => {
      const generation = this.playback.speechGeneration
      const shouldAttachFrames = !this.cfg.skydive && shouldAttachLiveWatchFrames(this.cfg.hostCtx, this.sessionId, content)
      const pulse = this.withOptionalPulseTag(content, shouldAttachFrames)
      const message = buildVoiceUserMessage({
        content: [{ type: 'text', text: pulse.text }],
        source: { kind: 'user', form: 'voice-final', callToken: this.callToken, transcriptId: id, ...pickDefined({ skydive: this.cfg.skydive }) },
      })
      const messageId = String(message.id)
      this.sessionRequests.set(messageId, { generation, question: content, text: '', seq: -1, trace })
      this.traces.byMessageId.set(messageId, trace)
      if (liveWorkRoute(this.cfg.agent.status) === 'steer') {
        interruptDesktopControlForVoice(this.cfg.hostCtx, this.sessionId)
      }
      const ok = admitAndEnqueueVoiceMessage({
        hostCtx: this.cfg.hostCtx,
        agent: this.cfg.agent,
        sessionId: this.sessionId,
        message,
        onError: (errorMessage) => {
          this.sessionRequests.delete(messageId); this.traces.byMessageId.delete(messageId); this.fail(errorMessage)
        },
      })
      if (ok) {
        this.recordSpoken('user', content, true, id)
        if (this.cfg.skydive === true) armSkydiveContinuousPlayIfRequested(this.cfg.hostCtx, this.sessionId, content)
        if (shouldAttachFrames) this.attachWatchFrames()
        this.emitPhase('working')
      }
    }
    if (!reflex) { this.fastPath.bumpSeq(); enqueueOwned(); return }
    this.fastPath.dispatchSessionOwnedReflex(reflex, enqueueOwned, (spokenAck) => {
      const ackTranscript: LiveTranscript = { role: 'assistant', text: spokenAck, turn: ++this.ownedAssistantTurn, final: true }
      this.lastTranscript = ackTranscript
      this.recordSpoken('assistant', spokenAck)
      this.emit({ type: 'transcript', transcript: ackTranscript })
      if (!this.syncSilentState()) {
        this.playback.speakCompletedOwnedTurn({
          generation: this.playback.speechGeneration, streamState: undefined, questions: [content], finalText: spokenAck, trace,
        })
      }
    })
  }

  private restoreDowngradedReasoningIfNeeded(): void {
    const baseline = this.downgradedReasoningBaseline
    this.downgradedReasoningBaseline = undefined
    if ((!this.cfg.provider.sessionOwned && this.cfg.skydive !== true) || baseline === undefined
      || !baseline.headerRewritten || this.userChangedModelSelectionDuringCall) return
    if (!matchesBaselineHeader(readRequestHeader(this.cfg.agent), baseline)) return
    installPendingReasoningRestore(this.cfg.agent, baseline)
  }

  private resolveOwnedAttributedTurn(turn: number, consumeClaimed = false) {
    const claimed = this.claimedInputs.get(turn)
    if (consumeClaimed) this.claimedInputs.delete(turn)
    const matches = [...this.sessionRequests.entries()].filter(([, request]) => request.turn === turn)
    if (consumeClaimed) {
      for (const [id] of matches) { this.sessionRequests.delete(id); this.traces.byMessageId.delete(id) }
    }
    const valid = turn !== this.preexistingTurn && claimed !== undefined && claimed.size > 0
      && claimed.size === matches.length && matches.every(([id]) => claimed.has(id))
    const current = matches.find(([, request]) => request.generation === this.playback.speechGeneration)
    return { valid, matches, current }
  }

  private handleOwnedSessionEvent(event: SessionEvent): void {
    if (this.isTerminated()) return
    if (trackCallReasoningSessionEvent(
      event, this.downgradedReasoningBaseline,
      () => { this.userChangedModelSelectionDuringCall = true },
      () => { this.downgradedReasoningBaseline = undefined },
    )) return
    if (event.type === 'tool/result') { this.recordToolTurnEvent(event.data.turn); return }
    if (event.type === 'assistant/message') {
      const toolCalls = hasToolCalls(event.data.message.content)
      if (toolCalls) addToBoundedSet(this.sessionTurnsWithTools, event.data.turn, 256)
      const text = toolCalls ? '' : textFromBlocks(event.data.message.content).trim()
      if (!toolCalls && text && this.sessionTurnsWithTools.has(event.data.turn)) {
        this.traces.markToolsDone(this.traces.bySessionTurn.get(event.data.turn))
      }
      for (const request of this.sessionRequests.values()) {
        if (request.turn === event.data.turn && event.seq > request.seq) { request.text = text; request.seq = event.seq }
      }
    } else if (event.type === 'turn/end') {
      const trace = this.traces.bySessionTurn.get(event.data.turn)
      this.traces.bySessionTurn.delete(event.data.turn)
      const turnUsedTools = this.sessionTurnsWithTools.delete(event.data.turn)
      const { valid, matches, current } = this.resolveOwnedAttributedTurn(event.data.turn, true)
      const streamState = this.playback.takeOwnedStreamForTurn(event.data.turn)
      if (event.data.reason.kind !== 'completed') {
        const hadPrewarmedOrActiveStream = this.playback.abandonStreamOnIncompleteTurn(streamState)
        if (turnUsedTools) this.traces.markToolsDone(trace)
        if (current !== undefined) {
          logOnReject(this.cfg.hostCtx, this.playback.cancelCurrentPlayback(), 'warn',
            '[avenlo-voice] speech cancellation failed after aborted turn')
        } else {
          if (hadPrewarmedOrActiveStream) this.playback.cancelSpeechInBackground()
          this.settleOwnedIdlePhase()
        }
        return
      }
      // Every claimed input must belong to this call; mixed turns cannot be attributed safely.
      const finalText = valid && current !== undefined ? current[1].text : ''
      if (!finalText || current === undefined) {
        if (streamState !== undefined) this.playback.abortStepStreamSpeech(streamState)
        this.settleOwnedIdlePhase(); this.hangup.onTurnCompleted(false); return
      }
      const displayText = stripSpokenEnvelopeForDisplay(finalText) || finalText
      const transcript: LiveTranscript = { role: 'assistant', text: displayText, turn: ++this.ownedAssistantTurn, final: true }
      this.lastTranscript = transcript; this.recordSpoken('assistant', displayText)
      this.emit({ type: 'transcript', transcript })
      if (this.syncSilentState()) { this.settleOwnedIdlePhase(); this.hangup.onTurnCompleted(false); return }
      if (turnUsedTools) this.traces.markToolsDone(trace)
      this.playback.speakCompletedOwnedTurn({
        generation: current[1].generation, streamState,
        questions: matches.map(([, request]) => request.question), finalText, trace,
      })
      this.hangup.onTurnCompleted(this.hasActivePlaybackOrDrain())
    }
  }

  private canStreamOwnedTurn(turn: number): { generation: number; trace: VoiceTurnTrace | undefined } | undefined {
    if (this.isTerminated() || !this.cfg.provider.sessionOwned || typeof this.cfg.provider.speakSegment !== 'function') return undefined
    if (this.syncSilentState()) return undefined
    const { valid, current } = this.resolveOwnedAttributedTurn(turn)
    if (!valid || current === undefined) return undefined
    return { generation: current[1].generation, trace: this.traces.bySessionTurn.get(turn) ?? current[1].trace }
  }

  private fanout(liveIds: readonly string[], text: string, channel: LiveContextChannel = 'speakable'): void {
    if (this.syncSilentState()) return
    const trimmed = text.trim()
    if (!trimmed || liveIds.length === 0) return
    const chunks = chunkLiveContext(trimmed)
    for (const liveId of liveIds) {
      for (const [index, chunk] of chunks.entries()) {
        this.sendQueue.enqueue(buildDelegationContextAppend(liveId, chunk, index < chunks.length - 1 ? 'commentary' : channel))
      }
    }
  }

  private applyTranscript(event: LiveServerEvent): void {
    if (this.cfg.skydive && (event.type === 'output_transcript.added' || event.type === 'turn.delta'
      || ((event.type === 'turn.created' || event.type === 'turn.done') && event.turn.role === 'assistant'))) {
      const generation = this.playback.speechGeneration
      const responseId = 'responseId' in event ? event.responseId : undefined
      if (event.type === 'turn.delta' || event.type === 'turn.done') {
        if (this.captionStream?.generation !== generation || this.captionStream.responseId !== responseId) return
      }
      if (!this.playback.admitOmniCaption(responseId)) return
      if (event.type === 'turn.created') this.captionStream = { generation, responseId }
      if (event.type === 'turn.done') this.captionStream = undefined
    }
    const result = ingestLiveEvent(this.transcripts, event, this.cfg.skydive)
    if (result === null) return
    for (const update of Array.isArray(result) ? result : [result]) {
      this.transcripts = update.state
      const duplicate = this.lastTranscript?.role === update.emit.role && this.lastTranscript.turn === update.emit.turn
        && this.lastTranscript.text === update.emit.text && this.lastTranscript.final === update.emit.final
      if (!duplicate) {
        this.lastTranscript = update.emit
        this.emit({ type: 'transcript', transcript: update.emit })
        const phase = livePhaseForSpeech({ backendWorking: this.delegations.active, role: update.emit.role, final: update.emit.final })
        if (phase !== undefined && !(phase === 'speaking' && this.syncSilentState())) this.emitPhase(phase)
      }
      if (!update.present || (update.present.role === 'assistant' && !this.playback.hasValidOmniGrant())) continue
      this.recordSpoken(update.present.role, update.present.text)
      try {
        presentFinalTranscript(this.cfg.agent.session, {
          role: update.present.role, text: update.present.text, backendWorking: this.delegations.active,
        })
      } catch (error) {
        // Conversation present must not take down the live call.
        logVoiceController(this.cfg.hostCtx, 'debug', '[avenlo-voice] conversation transcript present skipped', error)
      }
    }
  }

  private recordSpoken(role: 'user' | 'assistant', rawText: string, emittedToSession?: boolean, utteranceId?: string): void {
    appendBoundedSpokenTurn(this.spoken, role, rawText, emittedToSession, utteranceId)
  }

  private scheduleHangupPrecipitation(): void {
    if (this.precipitatedOnClose) return
    this.precipitatedOnClose = true
    if (this.spoken.length === 0) return
    const snapshot = this.spoken.slice()
    const { hostCtx, onCallTranscriptSettled: onSettled } = this.cfg
    queueMicrotask(() => {
      void precipitateVoiceCallOnHangup({
        ctx: hostCtx, sessionId: this.sessionId, callId: this.callId, spoken: snapshot,
        ...(onSettled === undefined ? {} : { onSettled }),
      }).catch((error: unknown) => { logVoiceController(hostCtx, 'debug', '[avenlo-voice] hangup precipitation deferred', error) })
    })
  }

  private settleOwnedIdlePhase(): void {
    if (this.cfg.provider.sessionOwned && this.sessionRequests.size === 0
      && !this.delegations.active && this.phase === 'working' && !this.playback.hasActiveResponse) {
      this.emitPhase('listening')
    }
  }

  private hasActivePlaybackOrDrain(): boolean {
    return this.playback.hasActiveDrainTimer || this.playback.hasActiveResponse || this.playback.hasPendingOralSelection || this.phase === 'speaking'
  }

  private silenceCallbacks(): [() => boolean, () => void, (next: boolean) => void] {
    return [
      () => this.hasActivePlaybackOrDrain(),
      () => { this.playback.handleSilentBecameActive() },
      (next) => { this.emit({ type: 'silent', silent: next }) },
    ]
  }

  handleSilentChanged(silent: boolean): void {
    if (!this.isTerminated()) this.silence.applySilentEvent(silent, ...this.silenceCallbacks())
  }

  private syncSilentState(): boolean { return this.silence.sync(...this.silenceCallbacks()) }

  private emitPhase(phase: LivePhase): void {
    if (this.phase === phase) return
    this.phase = phase
    this.syncVoiceDomain()
    this.emit({ type: 'phase', phase })
  }

  private syncVoiceDomain(): void {
    if (this.isTerminated() || this.cfg.voiceDomain === undefined) return
    const payload = buildVoiceDomainState({
      provider: this.cfg.provider.kind, phase: this.phase, sessionId: this.sessionId,
      sessionOwned: this.cfg.provider.sessionOwned === true,
      hasActiveWork: this.delegations.active || this.sessionRequests.size > 0,
    })
    const nextJson = JSON.stringify(payload)
    if (nextJson === this.lastDomainJson) return
    this.lastDomainJson = nextJson
    this.cfg.voiceDomain.write(payload)
  }

  private emitReceipt(receipt: LiveTaskReceipt | undefined, channel?: LiveContextChannel): void {
    if (!receipt) return
    this.emit({ type: 'task-receipt', receipt })
    const active = this.receiptLog.snapshot().filter(item => item.status === 'queued' || item.status === 'running')
    const status = formatReceiptStatusMessage(receipt, active)
    this.fanout([receipt.id], status, channel ?? (isCommentaryReceiptStatus(receipt.status) ? 'commentary' : 'speakable'))
  }

  private markReady(): void {
    if (this.ready) return
    this.ready = true
    this.emit({ type: 'ready' })
    if (this.phase === 'connecting') this.emitPhase('listening')
  }

  fail(message: string, code?: LiveConnectionCode): void {
    if (this.isTerminated()) return
    this.terminalError = new Error(message)
    this.phase = 'error'
    for (const receipt of this.receiptLog.stopTracking()) this.emitReceipt(receipt)
    this.emit({ type: 'error', message, ...(code === undefined ? {} : { code }) })
    this.terminalClose = this.close()
    void this.terminalClose.catch((error: unknown) => {
      // The registry retains the call for an explicit retry if teardown failed.
      logVoiceController(this.cfg.hostCtx, 'warn', '[avenlo-voice] provider close remains unconfirmed', error)
    })
  }

  private emit(event: LiveUiEvent): void {
    for (const listener of this.listeners) {
      try { listener(event) }
      catch (error) {
        // UI listeners must not take down the live call.
        logVoiceController(this.cfg.hostCtx, 'debug', '[avenlo-voice] UI event listener failed', error)
      }
    }
  }
}
