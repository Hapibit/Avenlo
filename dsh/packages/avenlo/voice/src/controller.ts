import type WebSocket from 'ws'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Duplex } from 'node:stream'
import type { LlmCallConfig } from '@deepseek-ai/dsh-llm'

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
  beginSkydiveCallForVoice, isSkydiveControlEpochStale, isSkydiveTerseSpeechActive, prewarmSkydivePerceptionForVoice,
  readSkydiveControlEpoch, releaseSkydiveLeaseForVoice, resolveSkydiveAsrReflex, type SkydiveVoiceReflex,
} from './skydive-reflex.js'
import { OwnedTurnCoordinator } from './controller-owned-turn.js'
import { SkydiveOmniBrain } from './skydive-omni-brain.js'
import { SkydiveRouter } from './skydive-router.js'
import { setWebRtcViewportForVoice, UtteranceLifecycleMachine } from './utterance-lifecycle.js'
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
  attachAudioSocketBridge, attachWebRtcControlBridge,
  attachConsentedWatchFramesAsync, buildSkydiveDelegationContent, buildVoiceDomainState, buildVoiceUserMessage,
  classifyVoiceUtterance, CompanionSilenceTracker, drainWithTimeout,
  formatReceiptStatusMessage, hasMicSpeechEnergy, InstructionRefreshCoordinator, interruptDesktopControlForVoice,
  isCommentaryReceiptStatus, isLikelyDanglingVoiceFragment, joinVoiceSegments, PTT_COMMIT_FRAME_PREFIX, readOpenTurnNumber,
  readSafePulseTag, recentTranscript, replayLiveUiSnapshot, SEND_CHAIN_CLOSE_TIMEOUT_MS, shouldAttachLiveWatchFrames,
  taskReceiptOutcome, VoiceInputBuffer, VoiceTraceTracker,
  type AudioSocket, type ActiveUtterance, type PendingVoiceInput, type SkydiveInitialFramePayload, type VoiceTurnTrace,
} from './controller-helpers.js'
import { SpokenPlaybackCoordinator } from './controller-spoken.js'; import { VoiceTokenUsageTracker } from './voice-usage-emitter.js'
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
import { addBoundedSetEntry, BoundedAsyncQueue, briefErrorMessage, pickDefined, setBoundedMapEntry } from './host-utils.js'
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

  get answer(): string | undefined { return this.cfg.provider.answer ?? this.initialAnswer }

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
  private lastReplyTextOnly = false; private readonly usageTracker = new VoiceTokenUsageTracker()
  private lastUsage: { source: LiveUsageSource; metrics: readonly LiveUsageMetric[] } | undefined
  private spoken: VoiceSpokenTurn[] = []
  private precipitatedOnClose = false
  private readonly receiptLog = new LiveTaskReceiptLog()
  private readonly seenDelegationIds = new Set<string>()
  private readonly lifecycle = new UtteranceLifecycleMachine()
  private skydiveInputMuted = false
  private unfinalizedPendingSegmentId: string | undefined
  private readonly router: SkydiveRouter
  private readonly verifiedAsrByMessageId = new Map<string, string>()
  private readonly delegationPlaybackGenerations = new Map<string, number>()
  private readonly sessionTurnsWithTools = new Set<number>()
  private readonly spokenLogicalResults = new Set<string>()
  private readonly traces: VoiceTraceTracker
  private readonly inputBuffer: VoiceInputBuffer
  private readonly t0 = Date.now()
  private markedFirstFrame = false
  private ownedUserTurn = 0
  private readonly attachedWatchMessageIds = new Set<string>()
  private readonly silence: CompanionSilenceTracker
  private readonly playback: SpokenPlaybackCoordinator
  private readonly hangup: VoiceHangupCoordinator
  private readonly omniBrain: SkydiveOmniBrain
  private readonly ownedTurn: OwnedTurnCoordinator
  private downgradedReasoningBaseline: DowngradedReasoningBaseline | undefined
  private userChangedModelSelectionDuringCall = false

  constructor(options: LiveCallSessionOptions) {
    this.cfg = options
    this.callToken = options.callToken; this.callId = options.callId; this.initialAnswer = options.answer
    this.transport = options.transport; this.voice = options.voice; this.sessionId = options.sessionId
    this.sendQueue = new BoundedAsyncQueue({
      isClosed: () => this.closed, send: message => this.cfg.provider.send(message),
      onError: (error) => { this.fail(briefErrorMessage(error)) },
    })
    this.audioQueue = new BoundedAsyncQueue({
      maxSize: 512, isClosed: () => this.isTerminated(), send: pcm16 => this.cfg.provider.sendAudio(pcm16),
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
      emit: (ev) => { (this.cfg.hostCtx ?? this.cfg.agent.ctx).emit('avenlo/skydive-trace', { ...ev, sessionId: this.sessionId }) },
    })
    this.inputBuffer = new VoiceInputBuffer({
      t0: this.t0, turnContinuationMs: this.cfg.turnContinuationMs, isTerminated: () => this.isTerminated(),
      getSpeechStoppedAt: () => this.traces.activeUtterance?.trace.speechStoppedAt,
      onCommit: (pending) => { this.commitPendingVoiceInput(pending) },
    })
    this.playback = new SpokenPlaybackCoordinator({
      callId: this.callId, t0: this.t0, provider: this.cfg.provider, agent: this.cfg.agent,
      isTerminated: () => this.isTerminated(), syncSilentState: () => this.syncSilentState(),
      hasActiveWork: () => this.delegations.active || this.ownedTurn.activeRequestCount > 0,
      hasActiveDelegations: () => this.delegations.active,
      getPhase: () => this.phase, emitPhase: (phase) => { this.emitPhase(phase) },
      emitReplyTextOnly: () => { this.lastReplyTextOnly = true; this.emit({ type: 'reply-text-only' }) },
      getAudioSocket: () => this.audioSocket, detachAudio: () => { this.detachAudio() },
      fail: (message) => { this.fail(message) }, canStreamOwnedTurn: turn => this.ownedTurn.canStreamTurn(turn),
      markSessionTurnWithTools: (turn) => { this.sessionTurnsWithTools.add(turn) },
      hasSessionTurnWithTools: turn => this.sessionTurnsWithTools.has(turn),
      markToolsDone: (trace) => { this.traces.markToolsDone(trace) },
      settleOwnedIdlePhase: () => { this.ownedTurn.settleIdlePhase(this.phase) },
      onOralSelectionSettled: () => { this.hangup.onPlaybackDrained(this.hasActivePlaybackOrDrain()) },
    })
    this.hangup = new VoiceHangupCoordinator({ onHangup: () => (this.cfg.onRequestHangup ? this.cfg.onRequestHangup() : this.close()) })
    const isInactive = (): boolean => this.skydiveInputMuted || this.lifecycle.requireFreshSpeech
    this.router = new SkydiveRouter({
      skydive: this.cfg.skydive === true, sessionId: this.sessionId, hostCtx: this.cfg.hostCtx,
      sessionSignal: this.cfg.abort.signal, lifecycle: this.lifecycle,
      isTerminated: () => this.isTerminated(), isInputInactive: isInactive,
      isAgentRunning: () => this.cfg.agent.status === 'running',
      hasOpenSpeechOtherThan: id => this.inputBuffer.speechItem != null && this.inputBuffer.speechItem !== id,
      clearStaleOpenSpeech: (id, staleBeforeMs) => this.clearStaleOpenSpeech(id, staleBeforeMs),
      emitRoute: (trace, route, reason) => { this.traces.emitRoute(trace, route, reason) },
      recordReflexRequest: (trace, at) => { this.traces.recordActionRequest(trace, 'local_reflex', at) },
      recordReflexAck: (trace, at, requestAt) => { this.traces.recordActionAck(trace, 'local_reflex', at, requestAt) },
      speakAck: (trace, ack) => { this.speakOmniAck(trace, ack) },
      dispatchDelegation: (id, text, utterance, frame) => {
        const messageId = this.dispatchDelegation(`asr:${id}`, text, utterance.trace, text, frame)
        if (messageId !== undefined) utterance.dispatchedMessageId = messageId
      },
    })
    this.omniBrain = new SkydiveOmniBrain({
      sessionId: this.sessionId, skydive: this.cfg.skydive === true, hostCtx: this.cfg.hostCtx, lifecycle: this.lifecycle,
      isTerminated: () => this.isTerminated(), isInputInactive: isInactive, isHangupPending: () => this.hangup.isPending(),
      resolveMergedItemId: itemId => this.inputBuffer.resolvePendingMergedId(itemId),
      bumpSeq: () => this.router.bumpSeq(),
      dispatchOmniTask: (id, content, utterance, reason, prefetchAliasIds, callSignal) =>
        this.router.dispatchOmniTask(id, content, utterance, reason, prefetchAliasIds, callSignal),
      requestEndCall: (callId, reason) => { this.handleEndCallRequested(callId, reason) },
    })
    this.ownedTurn = new OwnedTurnCoordinator({
      callToken: this.callToken, sessionId: this.sessionId, skydive: this.cfg.skydive === true,
      hostCtx: this.cfg.hostCtx, agent: this.cfg.agent, provider: this.cfg.provider,
      playback: this.playback, router: this.router, traces: this.traces, hangup: this.hangup,
      sessionTurnsWithTools: this.sessionTurnsWithTools, attachedWatchMessageIds: this.attachedWatchMessageIds,
      isTerminated: () => this.isTerminated(), isInputInactive: isInactive, syncSilentState: () => this.syncSilentState(),
      hasActiveDelegations: () => this.delegations.active, hasActivePlaybackOrDrain: () => this.hasActivePlaybackOrDrain(),
      getDowngradedReasoningBaseline: () => this.downgradedReasoningBaseline,
      onUserChangedModelSelection: () => { this.userChangedModelSelectionDuringCall = true },
      clearDowngradedReasoningBaseline: () => { this.downgradedReasoningBaseline = undefined },
      recordToolTurnEvent: (turn) => { this.recordToolTurnEvent(turn) }, nextOwnedUserTurn: () => ++this.ownedUserTurn,
      setLastTranscript: (t, reset) => { this.lastTranscript = t; if (reset) this.lastReplyTextOnly = false },
      recordSpoken: (role, text, emitted, transcriptId) => { this.recordSpoken(role, text, emitted, transcriptId) },
      rememberVerifiedAsrMessage: (messageId, rawAsrText) => { this.rememberVerifiedAsrMessage(messageId, rawAsrText) },
      bindSkydiveCommand: (messageId, liveId) => { this.lifecycle.skydiveCommand = { messageId, liveId } },
      hasActiveSkydiveCommand: () => this.lifecycle.skydiveCommand !== undefined,
      retireSkydiveCommand: () => { this.retireSkydiveCommand() },
      clearSkydiveCommandOnTurnEnd: (ids) => {
        const cmd = this.lifecycle.skydiveCommand
        if (!cmd || !ids.has(cmd.messageId)) return
        queueMicrotask(() => { if (this.lifecycle.skydiveCommand === cmd) this.lifecycle.skydiveCommand = undefined })
      },
      discardDelegationMessage: (messageId) => { this.discardDelegationMessage(messageId) },
      withOptionalPulseTag: (request, includeLiveWatch) => this.withOptionalPulseTag(request, includeLiveWatch),
      attachWatchFrames: () => { this.attachWatchFrames() }, emit: (event) => { this.emit(event) },
      emitPhase: (phase) => { this.emitPhase(phase) }, fail: (message) => { this.fail(message) },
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
    const ctx = this.cfg.agent.ctx
    const offs = [
      registerVoiceHangupTool({
        agent: this.cfg.agent, isCallActive: () => !this.isTerminated(),
        isSkydiveCall: () => this.cfg.skydive === true, requestHangup: (p) => { this.hangup.requestFromTool(p) },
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
        if (sessionId === this.sessionId && this.lifecycle.skydiveCommand && !this.isTerminated()) {
          this.traces.ackSkydiveInput(callId, at, timings, requestId)
        }
      })] : []),
      ctx.on('agent/inbox/inserted', ({ agent }) => { if (agent === this.cfg.agent) this.playback.abortOralSelection() }),
      ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
        if (agent !== this.cfg.agent || this.isTerminated()) return
        const messageId = String(message.id)
        const request = this.ownedTurn.recordClaimedMessage(messageId, turn)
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
        if (!this.delegations.active && this.ownedTurn.activeRequestCount === 0 && this.phase === 'working') {
          this.emitPhase('listening')
        }
      }),
      ...(this.cfg.provider.sessionOwned || this.cfg.skydive === true
        ? [ctx.on('agent/request', async ({ agent, signal }, next): Promise<LlmCallConfig> => resolveCallReasoningDowngrade({
          hostCtx: this.cfg.hostCtx, agent: this.cfg.agent, sessionId: this.sessionId, skydive: this.cfg.skydive === true,
          isClosed: () => this.isTerminated() || agent !== this.cfg.agent,
          userChanged: () => this.userChangedModelSelectionDuringCall,
          getBaseline: () => this.downgradedReasoningBaseline,
          setBaseline: (nextBaseline) => { this.downgradedReasoningBaseline = nextBaseline },
          signal, config: await next(),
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
    if (!this.cfg.skydive || this.skydiveInputMuted || this.lifecycle.requireFreshSpeech
      || this.lifecycle.skydiveCommand?.messageId !== messageId) return undefined
    return this.verifiedAsrTextForMessage(messageId)
  }

  private speakOmniAck(trace: VoiceTurnTrace, spokenAck: string | undefined): void {
    if (!spokenAck) return
    this.playback.grantOmniPlayback(trace)
    const wrapped = spokenAck.trimStart().startsWith('"Agent Final Message"')
      ? spokenAck
      : renderAgentFinalMessage(spokenAck, { skydive: this.cfg.skydive === true })
    this.sendQueue.enqueue({ type: 'session.context.append', channel: 'speakable', content: [{ type: 'input_text', text: wrapped }] })
  }

  /** Remove the live route before notifying handlers. Keep the independent historical ASR record. */
  private retireSkydiveCommand(): void {
    const command = this.lifecycle.skydiveCommand
    if (!command) return
    this.lifecycle.skydiveCommand = undefined
    this.cfg.agent.inbox.remove(command.messageId)
    this.ownedTurn.deleteRequest(command.messageId)
    this.traces.byMessageId.delete(command.messageId)
    this.delegations.discard(command.messageId)
    this.delegationPlaybackGenerations.delete(command.liveId)
    this.emitReceipt(this.receiptLog.discarded(command.messageId), 'commentary')
    if (!this.delegations.active && this.ownedTurn.activeRequestCount === 0 && this.phase === 'working') this.emitPhase('listening')
  }

  private rememberVerifiedAsrMessage(messageId: string, rawAsrText: string): void {
    const trimmed = rawAsrText.trim()
    if (!messageId || !trimmed || this.isTerminated()) return
    setBoundedMapEntry(this.verifiedAsrByMessageId, messageId, trimmed, 128)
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
    this.unfinalizedPendingSegmentId = undefined
    if (this.cfg.skydive && !this.closing) this.retireSkydiveCommand()
    this.lifecycle.resetForClose(); this.ownedTurn.reset()
    this.verifiedAsrByMessageId.clear()
    this.delegationPlaybackGenerations.clear()
    this.attachedWatchMessageIds.clear()
    if (this.closed) return Promise.resolve()
    if (this.closeAttempt !== undefined) return this.closeAttempt
    if (!this.closing) {
      this.closing = true
      this.router.resetForInterruption(); this.omniBrain.reset()
      if (this.cfg.skydive) {
        setWebRtcViewportForVoice(this.cfg.hostCtx, this.sessionId, null)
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
      try { await this.cfg.provider.close(); this.closed = true } finally {
        try { await this.cfg.voiceDomain?.clearAndDispose() }
        catch (error) { logVoiceController(this.cfg.hostCtx, 'debug', '[avenlo-voice] voice domain dispose skipped', error) }
        if (this.listeners.size > 0) { this.emit({ type: 'closed' }); this.listeners.clear() }
      }
    })()
    this.closeAttempt = attempt
    const clearAttempt = (): void => { if (this.closeAttempt === attempt) this.closeAttempt = undefined }
    void attempt.then(clearAttempt, clearAttempt); return attempt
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
        onWebRtcViewport: (viewport) => { setWebRtcViewportForVoice(this.cfg.hostCtx, this.sessionId, viewport) },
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
    if (
      this.inputBuffer.speechItem === null
      && !this.lifecycle.recognizedAsrIds.has(itemId)
      && !this.inputBuffer.hasClosedSegment(itemId)
    ) {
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
    if (this.isTerminated() || this.hangup.isPending()) return
    if (this.cfg.skydive && (this.lifecycle.requireFreshSpeech || this.skydiveInputMuted
      || (itemId && (this.lifecycle.fallbackVoiceItems.has(itemId)
        || (this.inputBuffer.lastSegmentId && this.inputBuffer.lastSegmentId !== itemId))))) return
    const currentItem = this.inputBuffer.speechItem
    const sameOrUnspecified = itemId === undefined || currentItem === null || currentItem === itemId
    const segmentStopped = currentItem !== undefined && sameOrUnspecified
    if (itemId !== undefined) this.inputBuffer.markClosedSegment(itemId)
    if (itemId !== undefined && (currentItem === undefined || sameOrUnspecified)) {
      this.inputBuffer.lastSegmentId = itemId; if (!this.cfg.skydive) this.omniBrain.bindActiveSpeechId(itemId)
    }
    if (sameOrUnspecified) this.inputBuffer.speechItem = undefined
    if (this.cfg.skydive && !this.lifecycle.requireFreshSpeech && !this.skydiveInputMuted) {
      this.router.scheduleDeferredFlush(350)
      this.router.prefetchFrame(itemId, 800)
    }
    const now = Date.now()
    let utterance = this.traces.activeUtterance
    if (this.inputBuffer.pending !== undefined) {
      const finalTargetId = this.inputBuffer.pending.final?.latestId ?? this.inputBuffer.pending.final?.id
      if (this.cfg.skydive && segmentStopped && this.inputBuffer.pending.final !== undefined
        && itemId !== undefined && finalTargetId !== itemId) {
        this.unfinalizedPendingSegmentId = itemId
      }
      if (segmentStopped && finalTargetId !== itemId) {
        const asrFinalizationGraceMs = this.cfg.turnSettleMs > 0
          ? Math.min(this.cfg.turnContinuationMs, Math.max(this.cfg.turnSettleMs, 500))
          : 0
        this.inputBuffer.settleWithoutSemanticShortening(asrFinalizationGraceMs)
      }
      if (utterance !== undefined) {
        if (this.cfg.skydive && segmentStopped && !this.syncSilentState()) {
          this.playback.clearBlockedUnsolicited()
          this.playback.grantOmniPlayback(utterance.trace, undefined, true)
        }
        this.stampSpeechStopped(utterance, now)
        return
      }
    }
    const sameFinal = !this.cfg.provider.sessionOwned && utterance?.hasAsrFinal === true
      && (itemId !== undefined ? itemId === utterance.providerItemId : utterance.trace.speechStoppedAt === undefined)
    if (!sameFinal) {
      if (itemId !== undefined && (this.lifecycle.dispatchedAsrIds.has(itemId) || this.lifecycle.recognizedAsrIds.has(itemId))) return
      if (!this.cfg.provider.sessionOwned && !this.cfg.skydive) {
        this.playback.clearBlockedUnsolicited()
        this.playback.revokeOmniGrant()
      }
      if (utterance === undefined || utterance.dispatched || utterance.hasAsrFinal) {
        utterance = this.traces.createUtterance(this.traces.resolveSpeechOnset([itemId])?.startedAt ?? now)
      }
      this.traces.stampOnset(utterance, [itemId])
      if (this.cfg.skydive) { this.playback.clearBlockedUnsolicited(); this.playback.grantOmniPlayback(utterance.trace, undefined, true) }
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
      this.inputBuffer.cancelTimer()
      this.playback.clearAudio()
      if (this.cfg.skydive) {
        this.handleInputInvalidated()
      } else {
        this.router.resetForInterruption()
        interruptDesktopControlForVoice(this.cfg.hostCtx, this.sessionId)
      }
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
      const unfinalizedId = this.unfinalizedPendingSegmentId
      this.unfinalizedPendingSegmentId = undefined
      const targetId = final?.latestId ?? final?.id
      const activeId = this.inputBuffer.lastSegmentId
      const staleUnfinalizedOwned = this.cfg.provider.sessionOwned === true && final !== undefined
        && targetId !== undefined && activeId !== undefined && targetId !== activeId
        && !this.lifecycle.recognizedAsrIds.has(activeId)
      const matchesSegment = targetId === activeId
        || (unfinalizedId !== undefined && activeId === unfinalizedId)
        || staleUnfinalizedOwned
      if (final && !this.lifecycle.requireFreshSpeech && !this.skydiveInputMuted && matchesSegment) {
        if (staleUnfinalizedOwned) {
          this.inputBuffer.speechItem = undefined
          this.inputBuffer.lastSegmentId = targetId
          this.lifecycle.dropUnresolvedSpeech(activeId)
        }
        const primaryId = final.latestId ?? final.id
        const aliasIds = final.mergedIds ?? (final.latestId !== undefined ? [final.id] : undefined)
        this.acceptFinalTranscript(primaryId, final.text, final.observedAt, undefined, aliasIds)
      }
      return
    }
    if (pending.final !== undefined) {
      if (classifyVoiceUtterance(pending.final.text) !== 'delegation' && pending.delegation !== undefined) {
        if (!this.cfg.provider.sessionOwned) this.recordOmniTranscript(pending.final.text)
        if (pending.delegation.segmentId !== undefined && pending.delegation.segmentId !== pending.final.id) {
          this.lifecycle.markFallbackItem(pending.delegation.segmentId)
        }
        this.acceptDelegation(pending.delegation.id, pending.delegation.text, pending.delegation.segmentId)
      } else {
        this.acceptFinalTranscript(pending.final.id, pending.final.text, pending.final.observedAt)
      }
    } else if (pending.delegation !== undefined) {
      if (pending.delegation.segmentId !== undefined) this.lifecycle.markFallbackItem(pending.delegation.segmentId)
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
      onAttached: (messageId) => { addBoundedSetEntry(this.attachedWatchMessageIds, messageId, 64) },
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
        if (this.cfg.skydive) {
          this.traces.clearSpeechOnsets()
          beginSkydiveCallForVoice(this.cfg.hostCtx, this.sessionId, this.t0)
        }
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
        if (this.cfg.skydive && partialText.trim().length > 0) {
          this.lifecycle.promoteToAsrPartial(event.item.itemId ?? this.inputBuffer.lastSegmentId ?? 'partial', partialText)
        }
        break
      }
      case 'user.speech.started': {
        if (this.cfg.skydive && event.itemId && (this.lifecycle.fallbackVoiceItems.has(event.itemId)
          || this.inputBuffer.lastSegmentId === event.itemId)) return
        if (event.itemId !== undefined && (this.cfg.provider.sessionOwned || this.cfg.skydive) && (
          this.lifecycle.recognizedAsrIds.has(event.itemId)
          || this.lifecycle.dispatchedAsrIds.has(event.itemId)
          || this.inputBuffer.speechItem === event.itemId
        )) return
        if (this.cfg.skydive) {
          // Speech onset only prewarms perception; never freeze or interrupt desktop control on raw VAD.
          this.traces.recordSpeechOnset(event.itemId, Date.now(), readSkydiveControlEpoch(this.cfg.hostCtx, this.sessionId))
          prewarmSkydivePerceptionForVoice(this.cfg.hostCtx, this.sessionId)
          this.router.prefetchFrame(event.itemId)
          this.lifecycle.requireFreshSpeech = false
          this.lifecycle.pairSpeechAfterReset = false
          this.lifecycle.recordSpeechOrder(event.itemId)
          this.captionStream = undefined
          if (this.lastTranscript && (!this.lastTranscript.final || this.lastTranscript.role === 'assistant')) {
            this.lastTranscript = undefined
            this.emit({ type: 'transcript', transcript: undefined })
          }
        } else {
          interruptDesktopControlForVoice(this.cfg.hostCtx, this.sessionId); this.omniBrain.reset(event.itemId)
        }
        this.inputBuffer.speechItem = event.itemId ?? null
        this.inputBuffer.speechActivityAt = undefined
        this.inputBuffer.lastSegmentId = event.itemId
        if (this.inputBuffer.pending !== undefined) {
          if (this.traces.activeUtterance !== undefined) this.traces.activeUtterance.trace.speechStoppedAt = undefined
          this.inputBuffer.settle(this.cfg.turnContinuationMs)
        }
        const hasActiveOwnedPlayback = this.playback.hasActiveResponse
          || this.playback.hasActiveOwnedStream
          || this.playback.hasPendingOralSelection
        if (this.cfg.provider.sessionOwned && (this.cfg.skydive
          ? hasActiveOwnedPlayback
          : !(this.sessionTurnsWithTools.size > 0 && !hasActiveOwnedPlayback))) {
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
      case 'turn.delta':
        this.applyTranscript(event); break
      case 'turn.done':
        this.applyTranscript(event)
        if (event.turn.role === 'assistant') this.hangup.onOmniResponseDone(this.hasActivePlaybackOrDrain())
        break
      case 'delegation.created':
        this.traces.mark('delegation'); this.handleDelegation(event); break
      case 'session.usage.updated':
      case 'rate_limits.updated':
        this.lastUsage = { source: event.type, metrics: event.metrics }
        this.usageTracker.record(this.cfg.hostCtx, event.type, event.metrics, this.transport, this.voice)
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
    addBoundedSetEntry(this.seenDelegationIds, event.item.id, 256)
    const request = event.item.content.map(c => c.text).join('\n')
    if (classifyVoiceUtterance(request) !== 'delegation') return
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
      if (segmentId !== undefined) setBoundedMapEntry(this.lifecycle.fallbackDelegationMessageBySegment, segmentId, messageId, 256)
    }
  }

  private dispatchDelegation(
    id: string, request: string, existingTrace?: VoiceTurnTrace, verifiedAsrText?: string, initialFrame?: SkydiveInitialFramePayload,
  ): string | undefined {
    if (this.cfg.skydive && (this.isTerminated() || this.skydiveInputMuted || this.lifecycle.requireFreshSpeech
      || !verifiedAsrText || request !== verifiedAsrText || !existingTrace)) return undefined
    if (this.cfg.skydive && this.lifecycle.skydiveCommand !== undefined) this.retireSkydiveCommand()
    const input = briefLiveDelegation({ liveText: request })
    if (input === undefined) return undefined
    const context = this.cfg.skydive
      ? recentTranscript(this.spoken, this.transcripts.user.text, 6, 1_200)
      : recentTranscript(this.spoken, this.transcripts.user.text)
    const handoffBase = renderWorkerHandoff({ input, transcriptDelta: context }, { skydive: this.cfg.skydive === true })
    if (handoffBase === undefined) return undefined
    const shouldAttachFrames = !this.cfg.skydive && shouldAttachLiveWatchFrames(this.cfg.hostCtx, this.sessionId, request)
    const pulse = this.withOptionalPulseTag(request, shouldAttachFrames)
    const handoff = pulse.pulseTag !== undefined && !handoffBase.includes(pulse.pulseTag)
      ? `${handoffBase}\n\n${pulse.pulseTag}`
      : handoffBase
    this.playback.revokeOmniGrant()
    const trace = existingTrace ?? this.traces.createTrace()
    const message = buildVoiceUserMessage({
      content: buildSkydiveDelegationContent(handoff, initialFrame),
      source: {
        kind: PLUGIN_ID,
        ...pickDefined({
          skydive: this.cfg.skydive,
          traceId: this.cfg.skydive ? trace.traceId : undefined,
          createdAtMs: this.cfg.skydive ? trace.createdAt : undefined,
          controlEpoch: this.cfg.skydive ? trace.controlEpoch : undefined,
        }),
      },
    })
    const messageId = String(message.id)
    if (verifiedAsrText !== undefined) this.rememberVerifiedAsrMessage(messageId, verifiedAsrText)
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
    if (this.cfg.skydive) this.lifecycle.skydiveCommand = { messageId: message.id, liveId: id }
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
    if (this.lifecycle.skydiveCommand?.messageId === messageId) this.lifecycle.skydiveCommand = undefined
    this.ownedTurn.deleteRequest(messageId)
    this.traces.byMessageId.delete(messageId)
    this.verifiedAsrByMessageId.delete(messageId)
    this.cfg.onDiscardVerifiedAsr?.(this.sessionId, messageId)
  }

  private recordToolTurnEvent(turn: number): void {
    addBoundedSetEntry(this.sessionTurnsWithTools, turn, 256)
    const trace = this.traces.bySessionTurn.get(turn)
    if (trace !== undefined) trace.lastToolEndAt = Date.now()
  }

  private hasActiveDelegations(): boolean { return this.delegations.active }

  private handleSessionEvent(event: SessionEvent): void {
    if (this.cfg.provider.sessionOwned) {
      this.ownedTurn.handleSessionEvent(event, () => { this.ownedTurn.settleIdlePhase(this.phase) })
      return
    }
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
        addBoundedSetEntry(this.sessionTurnsWithTools, event.data.turn, 256)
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
      const command = this.lifecycle.skydiveCommand
      if (command && results.some(result => result.liveId === command.liveId)) {
        // All synchronous turn/end listeners must see the same owner, regardless of plugin order.
        queueMicrotask(() => { if (this.lifecycle.skydiveCommand === command) this.lifecycle.skydiveCommand = undefined })
      }
      const receipts = results.flatMap(result => this.receiptLog.ended({
        id: result.liveId, turn: event.data.turn, ...taskReceiptOutcome(event.data.reason, result.text),
      }))
      this.playback.coordinateDelegationTurnEnd({
        turn: event.data.turn, reasonKind: event.data.reason.kind, usedTools, skydive: this.cfg.skydive === true, trace, results, receipts,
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

  handleEndCallRequested(_callId: string, _reason?: string): void {
    if (!this.isTerminated() && this.omniBrain.hasVerifiedHangupIntent()) this.hangup.requestFromOmni()
  }

  async handleSkydiveToolCall(
    call: Parameters<SkydiveOmniBrain['handleToolCall']>[0],
  ): ReturnType<SkydiveOmniBrain['handleToolCall']> {
    const result = await this.omniBrain.handleToolCall(call)
    if (result.continue && !this.isTerminated() && !this.syncSilentState()) {
      this.playback.ensureUnboundOmniGrant(this.traces.activeUtterance?.trace)
    }
    return result
  }

  /** Discard incomplete desktop commands across a failed ASR item or transport reset. */
  handleInputInvalidated(itemId?: string): void {
    if (!this.cfg.skydive || this.isTerminated()) return
    const activeId = this.inputBuffer.lastSegmentId
    if (itemId && activeId && activeId !== itemId) return
    const stale = itemId ?? activeId
    this.lifecycle.resetForInvalidation(itemId, stale)
    this.router.resetForInterruption(); this.omniBrain.reset()
    this.retireSkydiveCommand()
    // Stop both pending planning reads and input already waiting on a policy check.
    interruptDesktopControlForVoice(this.cfg.hostCtx, this.sessionId)
    this.audioQueue.clear()
    this.inputBuffer.clear()
    this.unfinalizedPendingSegmentId = undefined
    this.traces.activeUtterance = undefined
    this.traces.clearSpeechOnsets()
    this.captionStream = undefined
    this.playback.revokeOmniGrant()
    this.publishUserCaption(undefined, '', false)
  }

  private clearStaleOpenSpeech(excludeId: string, staleBeforeMs: number): boolean {
    const open = this.inputBuffer.speechItem
    if (open == null || open === excludeId) return true
    const lastActivity = this.inputBuffer.speechActivityAt ?? this.traces.resolveSpeechOnset([open])?.startedAt
    if (lastActivity !== undefined && lastActivity > staleBeforeMs) return false
    this.inputBuffer.speechItem = undefined; this.inputBuffer.speechActivityAt = undefined
    if (this.inputBuffer.lastSegmentId === open) this.inputBuffer.lastSegmentId = excludeId
    this.lifecycle.dropUnresolvedSpeech(open)
    return true
  }

  private closeSpeechSegment(id: string): boolean {
    const resolves = this.inputBuffer.speechItem === null && !this.inputBuffer.hasClosedSegment(id)
    this.inputBuffer.markClosedSegment(id)
    const cleared = this.inputBuffer.speechItem === id || resolves
    if (cleared) this.inputBuffer.speechItem = undefined
    return cleared
  }

  handleFinalTranscript(id: string, text: string): void {
    if (this.isTerminated()) return
    const sessionOwned = this.cfg.provider.sessionOwned === true
    const seen = sessionOwned ? this.lifecycle.recognizedAsrIds : this.lifecycle.dispatchedAsrIds
    if (seen.has(id)) return
    const content = text.trim()
    const asrReflex = this.cfg.skydive ? resolveSkydiveAsrReflex(content, this.inputBuffer.pending !== undefined) : undefined
    const reflex = asrReflex?.reflex
    let keepActiveCommand = false
    if (this.cfg.skydive) {
      const active = this.inputBuffer.lastSegmentId
      const newerSpeech = this.lifecycle.isSupersededSpeech(id)
      if (sessionOwned && this.lifecycle.requireFreshSpeech && !this.skydiveInputMuted
        && id.trim().length > 0 && !this.lifecycle.fallbackVoiceItems.has(id) && !newerSpeech) {
        this.lifecycle.requireFreshSpeech = false
        this.lifecycle.pairSpeechAfterReset = false
        this.lifecycle.recordSpeechOrder(id)
      }
      if (this.skydiveInputMuted || this.lifecycle.requireFreshSpeech || newerSpeech
        || (this.lifecycle.pairSpeechAfterReset && active !== id) || this.lifecycle.fallbackVoiceItems.has(id)) {
        this.lifecycle.dropUnresolvedSpeech(id)
        this.lifecycle.markAsrSeen(id, sessionOwned)
        return
      }
      if (!id.trim()) {
        if (!this.lifecycle.skydiveCommand) this.handleInputInvalidated(id)
        return
      }
      if (!content || isLikelySkydiveNoiseTranscript(content)) {
        this.lifecycle.dropUnresolvedSpeech(id)
        this.lifecycle.markAsrSeen(id, sessionOwned)
        this.closeSpeechSegment(id)
        if (this.unfinalizedPendingSegmentId === id) this.unfinalizedPendingSegmentId = undefined
        if (this.inputBuffer.lastSegmentId === id) {
          this.inputBuffer.lastSegmentId = this.inputBuffer.pending?.final?.latestId ?? this.inputBuffer.pending?.final?.id
        }
        if (this.inputBuffer.pending !== undefined && this.inputBuffer.speechItem === undefined) {
          this.inputBuffer.settle(this.cfg.turnSettleMs)
        }
        if (this.inputBuffer.pending === undefined
          && this.traces.activeUtterance !== undefined
          && !this.traces.activeUtterance.dispatched
          && !this.traces.activeUtterance.hasAsrFinal) {
          this.traces.activeUtterance = undefined
        }
        if (!content && this.lastTranscript?.role === 'user' && !this.lastTranscript.final) this.publishUserCaption(undefined, '', false)
        if (!this.hangup.isPending() && this.inputBuffer.pending === undefined && !this.delegations.active
          && this.playback.revokeSpeculativeOmniGrant()) {
          this.playback.cancelSpeechInBackground()
        }
        this.router.flushDeferredAgentDispatch()
        return
      }
      const isGreeting = classifyVoiceUtterance(content) === 'greeting'
      keepActiveCommand = isGreeting || asrReflex?.isInline === true
      if (!keepActiveCommand) {
        if (asrReflex?.isStopOrPause === true) {
          this.omniBrain.reset()
          this.router.resetForInterruption(id)
          this.retireSkydiveCommand()
          interruptDesktopControlForVoice(this.cfg.hostCtx, this.sessionId)
          if (this.cfg.agent.status === 'running' && typeof this.cfg.agent.cancel === 'function') this.cfg.agent.cancel({ kind: 'user' })
          this.inputBuffer.discardPending()
          this.unfinalizedPendingSegmentId = undefined
          this.traces.clearSpeechOnsets()
        } else {
          if (this.omniBrain.hasInFlightQuickAction()) {
            interruptDesktopControlForVoice(this.cfg.hostCtx, this.sessionId)
          }
          const pendingFinal = this.inputBuffer.pending?.final
          const preserveIds = pendingFinal === undefined
            ? id
            : new Set<string>([id, pendingFinal.id, ...(pendingFinal.mergedIds ?? [])])
          this.router.resetForInterruption(preserveIds)
        }
        if (this.traces.activeUtterance?.hasAsrFinal) this.traces.activeUtterance = undefined
      }
      if (active !== id || this.lifecycle.skydiveCommand !== undefined) {
        this.inputBuffer.lastSegmentId = id
      }
      this.lifecycle.markVerifiedSpeech(id, !isGreeting)
      this.traces.mark('first-asr')
      this.publishUserCaption(id, content, true)
      // Caption listeners can synchronously mute or replace the command.
      if (this.isTerminated() || this.inputBuffer.lastSegmentId !== id) return
    }
    if (!content) {
      if (!this.lifecycle.fallbackVoiceItems.has(id) && this.closeSpeechSegment(id) && this.inputBuffer.pending !== undefined) {
        this.inputBuffer.settle(this.cfg.turnSettleMs)
      }
      return
    }
    this.lifecycle.markAsrSeen(id, sessionOwned)
    if (!this.cfg.skydive && !sessionOwned) this.omniBrain.recordVerifiedUserSpeech(id, content)
    if (this.lifecycle.fallbackVoiceItems.delete(id)) {
      const fallbackMessageId = this.lifecycle.fallbackDelegationMessageBySegment.get(id)
      this.lifecycle.fallbackDelegationMessageBySegment.delete(id)
      if (fallbackMessageId !== undefined) this.rememberVerifiedAsrMessage(fallbackMessageId, content)
      this.recordOmniTranscript(content, fallbackMessageId !== undefined)
      return
    }
    this.router.bumpSeq()
    const observedAt = Date.now()
    this.closeSpeechSegment(id)
    if (keepActiveCommand) this.router.flushDeferredAgentDispatch()
    const skipWebRtcPostVadSettle = this.cfg.skydive
      && this.transport === 'aliyun-webrtc'
      && this.inputBuffer.pending === undefined
      && this.inputBuffer.speechItem === undefined
      && !isLikelyDanglingVoiceFragment(content)
    if (this.cfg.turnSettleMs === 0 || reflex || skipWebRtcPostVadSettle) {
      // Claim the segment before any asynchronous key dispatch.
      if (reflex) {
        this.inputBuffer.discardPending()
        this.unfinalizedPendingSegmentId = undefined
      }
      this.acceptFinalTranscript(id, content, observedAt, reflex)
      return
    }
    const pending = (this.inputBuffer.pending ??= {})
    const previous = pending.final
    if (this.unfinalizedPendingSegmentId === id) this.unfinalizedPendingSegmentId = undefined
    pending.final = previous === undefined
      ? { id, text: content, observedAt }
      : {
        id: previous.id,
        latestId: id,
        mergedIds: [...(previous.mergedIds ?? [previous.id]), id],
        text: joinVoiceSegments(previous.text, content),
        observedAt,
      }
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
      requireFreshSpeech: this.lifecycle.requireFreshSpeech,
      activeSegmentId: this.cfg.skydive ? this.inputBuffer.lastSegmentId : (this.inputBuffer.speechItem ?? undefined),
      dispatchedAsrIds: this.cfg.provider.sessionOwned ? this.lifecycle.recognizedAsrIds : this.lifecycle.dispatchedAsrIds,
      previous: this.lastTranscript, ownedUserTurn: this.ownedUserTurn, itemId, text, final,
    })
    if (next.action === 'ignore') return
    if (next.action === 'clear') { this.lastTranscript = undefined; this.emit({ type: 'transcript', transcript: undefined }); return }
    this.ownedUserTurn = next.nextOwnedUserTurn
    this.lastTranscript = next.transcript
    if (final) this.lastReplyTextOnly = false
    this.emit({ type: 'transcript', transcript: next.transcript })
  }

  private acceptFinalTranscript(
    id: string,
    content: string,
    now: number,
    reflex?: SkydiveVoiceReflex,
    aliasIds?: readonly string[],
  ): void {
    if (this.hangup.isPending()) return
    const onsetIds = [id, ...(aliasIds ?? [])]
    const active = this.traces.activeUtterance
    const utterance = active === undefined || active.hasAsrFinal
      ? this.traces.createUtterance(this.traces.resolveSpeechOnset(onsetIds)?.startedAt ?? now)
      : active
    this.traces.stampOnset(utterance, onsetIds)
    utterance.trace.asrFinalAt = now
    this.traces.logTrace(utterance.trace, 'asr_final', now, utterance.trace.speechStoppedAt === undefined ? ['missing=speech_stopped'] : [])
    utterance.hasAsrFinal = true
    if (!this.cfg.provider.sessionOwned) {
      utterance.providerItemId = id
      this.recordOmniTranscript(content)
      const utteranceKind = classifyVoiceUtterance(content)
      if (utteranceKind === 'greeting' || (utteranceKind === 'farewell' && !this.cfg.skydive)) {
        if (!this.delegations.active) {
          const wasBlocked = this.playback.blockedUnsolicitedThisTurn
          this.playback.revokeOmniGrant()
          this.playback.grantOmniPlayback(utterance.trace)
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
      if (this.cfg.skydive && (reflex === undefined
        || (reflex.kind !== 'play_control' && isSkydiveControlEpochStale(this.cfg.hostCtx, this.sessionId, utterance.trace.controlEpoch)))) {
        this.playback.confirmSpeculativeOmniGrant()
        this.omniBrain.onVerifiedFinal(id, content, utterance, aliasIds)
        return
      }
      utterance.dispatched = true
      utterance.text = content
      if (reflex?.kind === 'play_control') this.omniBrain.reset()
      this.playback.revokeOmniGrant()
      this.playback.clearAudio()
      if (this.cfg.skydive) this.playback.cancelSpeechInBackground()
      this.router.dispatchVerifiedUtterance(id, content, utterance, reflex)
      if (this.cfg.skydive && reflex !== undefined && reflex.kind !== 'play_control') this.omniBrain.onVerifiedFinal(id, content, utterance, aliasIds)
      return
    }
    this.ownedTurn.acceptFinalTranscript(id, content, utterance, reflex, aliasIds)
  }

  private restoreDowngradedReasoningIfNeeded(): void {
    const baseline = this.downgradedReasoningBaseline
    this.downgradedReasoningBaseline = undefined
    if ((!this.cfg.provider.sessionOwned && this.cfg.skydive !== true) || baseline === undefined
      || !baseline.headerRewritten || this.userChangedModelSelectionDuringCall) return
    if (!matchesBaselineHeader(readRequestHeader(this.cfg.agent), baseline)) return
    installPendingReasoningRestore(this.cfg.agent, baseline)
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

  private hasActivePlaybackOrDrain(): boolean {
    return this.playback.hasActiveDrainTimer || this.playback.hasActiveResponse
      || this.playback.hasPendingOralSelection || this.phase === 'speaking'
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
      sessionOwned: this.cfg.provider.sessionOwned === true, skydive: this.cfg.skydive === true,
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
