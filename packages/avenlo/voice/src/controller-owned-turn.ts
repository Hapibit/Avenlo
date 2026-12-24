/**
 * Session-owned (`asr-tts` / non-Omni) voice turn attribution and playback coordinator,
 * extracted from `LiveCallSession` so `controller.ts` stays focused and readable.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { addBoundedSetEntry, pickDefined } from './host-utils.js'
import { logOnReject } from './controller-call-helpers.js'
import {
  admitAndEnqueueVoiceMessage,
  buildVoiceUserMessage,
  interruptDesktopControlForVoice,
  readOpenTurnNumber,
  shouldAttachLiveWatchFrames,
  stripSpokenEnvelopeForDisplay,
  type ActiveUtterance,
  type VoiceTurnTrace,
  type VoiceTraceTracker,
} from './controller-helpers.js'
import { hasToolCalls, textFromBlocks } from './text.js'
import { trackCallReasoningSessionEvent, type DowngradedReasoningBaseline } from './controller-reasoning.js'
import type { SpokenPlaybackCoordinator } from './controller-spoken.js'
import type { LiveUiEvent } from './events.js'
import type { VoiceHangupCoordinator } from './hangup-tool.js'
import type { LivePhase } from './protocol.js'
import type { VoiceProviderSession } from './provider/types.js'
import {
  isSkydiveTerseSpeechActive,
  shouldSpeakSkydiveToolReply,
  type SkydiveVoiceReflex,
} from './skydive-reflex.js'
import type { SkydiveRouter } from './skydive-router.js'
import type { LiveTranscript } from './transcript.js'
import { liveWorkRoute } from './work.js'

export interface SessionOwnedRequest {
  readonly generation: number
  turn?: number
  readonly question: string
  text: string
  seq: number
  readonly trace?: VoiceTurnTrace
}

export interface OwnedTurnHost {
  readonly callToken: string
  readonly sessionId: string
  readonly skydive: boolean
  readonly hostCtx: Context | undefined
  readonly agent: Agent
  readonly provider: VoiceProviderSession
  readonly playback: SpokenPlaybackCoordinator
  readonly router: SkydiveRouter
  readonly traces: VoiceTraceTracker
  readonly hangup: VoiceHangupCoordinator
  readonly sessionTurnsWithTools: Set<number>
  readonly attachedWatchMessageIds: ReadonlySet<string>
  readonly isTerminated: () => boolean
  readonly syncSilentState: () => boolean
  readonly hasActiveDelegations: () => boolean
  readonly hasActivePlaybackOrDrain: () => boolean
  readonly getDowngradedReasoningBaseline: () => DowngradedReasoningBaseline | undefined
  readonly onUserChangedModelSelection: () => void
  readonly clearDowngradedReasoningBaseline: () => void
  readonly recordToolTurnEvent: (turn: number) => void
  readonly nextOwnedUserTurn: () => number
  readonly setLastTranscript: (transcript: LiveTranscript, resetTextOnly?: boolean) => void
  readonly recordSpoken: (role: 'user' | 'assistant', text: string, emittedToSession?: boolean, transcriptId?: string) => void
  readonly withOptionalPulseTag: (request: string, includeLiveWatch: boolean) => { readonly text: string }
  readonly attachWatchFrames: () => void
  readonly emit: (event: LiveUiEvent) => void
  readonly emitPhase: (phase: LivePhase) => void
  readonly fail: (message: string) => void
}

/** Manages session-owned turn requests, inbox claim attribution, and spoken completion playback. */
export class OwnedTurnCoordinator {
  private ownedAssistantTurn = 0
  private readonly sessionRequests = new Map<string, SessionOwnedRequest>()
  private readonly claimedInputs = new Map<number, Set<string>>()
  private readonly preexistingTurn: number | undefined

  constructor(private readonly host: OwnedTurnHost) {
    this.preexistingTurn = host.provider.sessionOwned
      ? readOpenTurnNumber(host.hostCtx, host.agent)
      : undefined
  }

  get activeRequestCount(): number {
    return this.sessionRequests.size
  }

  recordClaimedMessage(messageId: string, turn: number): SessionOwnedRequest | undefined {
    if (this.host.provider.sessionOwned && !this.host.attachedWatchMessageIds.has(messageId)) {
      const claimed = this.claimedInputs.get(turn) ?? new Set<string>()
      claimed.add(messageId)
      this.claimedInputs.set(turn, claimed)
    }
    const request = this.sessionRequests.get(messageId)
    if (request && request.turn === undefined) request.turn = turn
    return request
  }

  deleteRequest(messageId: string): void {
    this.sessionRequests.delete(messageId)
  }

  settleIdlePhase(currentPhase: LivePhase): void {
    if (
      this.host.provider.sessionOwned
      && this.sessionRequests.size === 0
      && !this.host.hasActiveDelegations()
      && currentPhase === 'working'
      && !this.host.playback.hasActiveResponse
    ) {
      this.host.emitPhase('listening')
    }
  }

  acceptFinalTranscript(id: string, content: string, utterance: ActiveUtterance, reflex?: SkydiveVoiceReflex): void {
    utterance.dispatched = true
    utterance.text = content
    const trace = utterance.trace
    const transcript: LiveTranscript = { role: 'user', text: content, turn: this.host.nextOwnedUserTurn(), final: true }
    this.host.setLastTranscript(transcript, true)
    this.host.recordSpoken('user', content, false, id)
    this.host.emit({ type: 'transcript', transcript })
    this.host.playback.revokeOmniGrant()
    this.host.playback.discardOwnedStreamState()
    this.host.playback.resetSpeechPlayback()
    this.host.playback.clearAudio()
    this.host.playback.cancelSpeechInBackground()

    const enqueueOwned = (): void => {
      const generation = this.host.playback.speechGeneration
      const shouldAttachFrames = !this.host.skydive && shouldAttachLiveWatchFrames(this.host.hostCtx, this.host.sessionId, content)
      const pulse = this.host.withOptionalPulseTag(content, shouldAttachFrames)
      const message = buildVoiceUserMessage({
        content: [{ type: 'text', text: pulse.text }],
        source: {
          kind: 'user',
          form: 'voice-final',
          callToken: this.host.callToken,
          transcriptId: id,
          ...pickDefined({
            skydive: this.host.skydive ? true : undefined,
            createdAtMs: this.host.skydive ? trace.createdAt : undefined,
          }),
        },
      })
      const messageId = String(message.id)
      this.sessionRequests.set(messageId, { generation, question: content, text: '', seq: -1, trace })
      this.host.traces.byMessageId.set(messageId, trace)
      if (liveWorkRoute(this.host.agent.status) === 'steer') {
        interruptDesktopControlForVoice(this.host.hostCtx, this.host.sessionId)
      }
      const ok = admitAndEnqueueVoiceMessage({
        hostCtx: this.host.hostCtx,
        agent: this.host.agent,
        sessionId: this.host.sessionId,
        message,
        onError: (errorMessage) => {
          this.sessionRequests.delete(messageId)
          this.host.traces.byMessageId.delete(messageId)
          this.host.fail(errorMessage)
        },
      })
      if (ok) {
        this.host.recordSpoken('user', content, true, id)
        if (shouldAttachFrames) this.host.attachWatchFrames()
        this.host.emitPhase('working')
      }
    }

    if (!reflex) {
      this.host.router.bumpSeq()
      enqueueOwned()
      return
    }
    this.host.router.dispatchSessionOwnedReflex(reflex, enqueueOwned, (spokenAck) => {
      const ackTranscript: LiveTranscript = { role: 'assistant', text: spokenAck, turn: ++this.ownedAssistantTurn, final: true }
      this.host.setLastTranscript(ackTranscript)
      this.host.recordSpoken('assistant', spokenAck)
      this.host.emit({ type: 'transcript', transcript: ackTranscript })
      if (!this.host.syncSilentState()) {
        this.host.playback.speakCompletedOwnedTurn({
          generation: this.host.playback.speechGeneration,
          streamState: undefined,
          questions: [content],
          finalText: spokenAck,
          trace,
        })
      }
    })
  }

  resolveAttributedTurn(turn: number, consumeClaimed = false) {
    const claimed = this.claimedInputs.get(turn)
    if (consumeClaimed) this.claimedInputs.delete(turn)
    const matches = [...this.sessionRequests.entries()].filter(([, request]) => request.turn === turn)
    if (consumeClaimed) {
      for (const [id] of matches) {
        this.sessionRequests.delete(id)
        this.host.traces.byMessageId.delete(id)
      }
    }
    const valid = turn !== this.preexistingTurn
      && claimed !== undefined
      && claimed.size > 0
      && claimed.size === matches.length
      && matches.every(([id]) => claimed.has(id))
    const current = matches.find(([, request]) => request.generation === this.host.playback.speechGeneration)
    return { valid, matches, current }
  }

  canStreamTurn(turn: number): { generation: number; trace: VoiceTurnTrace | undefined } | undefined {
    if (this.host.isTerminated() || !this.host.provider.sessionOwned || typeof this.host.provider.speakSegment !== 'function') {
      return undefined
    }
    if (this.host.syncSilentState()) return undefined
    const { valid, current } = this.resolveAttributedTurn(turn)
    if (!valid || current === undefined) return undefined
    return { generation: current[1].generation, trace: this.host.traces.bySessionTurn.get(turn) ?? current[1].trace }
  }

  handleSessionEvent(event: SessionEvent, settleIdlePhase: () => void): void {
    if (this.host.isTerminated()) return
    if (trackCallReasoningSessionEvent(
      event,
      this.host.getDowngradedReasoningBaseline(),
      this.host.onUserChangedModelSelection,
      this.host.clearDowngradedReasoningBaseline,
    )) return
    if (event.type === 'tool/result') {
      this.host.recordToolTurnEvent(event.data.turn)
      return
    }
    if (event.type === 'assistant/message') {
      const toolCalls = hasToolCalls(event.data.message.content)
      if (toolCalls) addBoundedSetEntry(this.host.sessionTurnsWithTools, event.data.turn, 256)
      const text = toolCalls ? '' : textFromBlocks(event.data.message.content).trim()
      if (!toolCalls && text && this.host.sessionTurnsWithTools.has(event.data.turn)) {
        this.host.traces.markToolsDone(this.host.traces.bySessionTurn.get(event.data.turn))
      }
      for (const request of this.sessionRequests.values()) {
        if (request.turn === event.data.turn && event.seq > request.seq) {
          request.text = text
          request.seq = event.seq
        }
      }
      return
    }
    if (event.type !== 'turn/end') return
    const trace = this.host.traces.bySessionTurn.get(event.data.turn)
    this.host.traces.bySessionTurn.delete(event.data.turn)
    const turnUsedTools = this.host.sessionTurnsWithTools.delete(event.data.turn)
    const { valid, matches, current } = this.resolveAttributedTurn(event.data.turn, true)
    const streamState = this.host.playback.takeOwnedStreamForTurn(event.data.turn)
    if (event.data.reason.kind !== 'completed') {
      const hadPrewarmedOrActiveStream = this.host.playback.abandonStreamOnIncompleteTurn(streamState)
      if (turnUsedTools) this.host.traces.markToolsDone(trace)
      if (current !== undefined) {
        logOnReject(
          this.host.hostCtx,
          this.host.playback.cancelCurrentPlayback(),
          'warn',
          '[avenlo-voice] speech cancellation failed after aborted turn',
        )
      } else {
        if (hadPrewarmedOrActiveStream) this.host.playback.cancelSpeechInBackground()
        settleIdlePhase()
      }
      return
    }
    // Every claimed input must belong to this call; mixed turns cannot be attributed safely.
    const finalText = valid && current !== undefined ? current[1].text : ''
    if (!finalText || current === undefined) {
      if (streamState !== undefined) this.host.playback.abortStepStreamSpeech(streamState)
      settleIdlePhase()
      this.host.hangup.onTurnCompleted(false)
      return
    }
    const displayText = stripSpokenEnvelopeForDisplay(finalText) || finalText
    const transcript: LiveTranscript = { role: 'assistant', text: displayText, turn: ++this.ownedAssistantTurn, final: true }
    this.host.setLastTranscript(transcript)
    this.host.recordSpoken('assistant', displayText)
    this.host.emit({ type: 'transcript', transcript })
    const suppressRoutineOwned = this.host.skydive
      && turnUsedTools
      && isSkydiveTerseSpeechActive(this.host.hostCtx, this.host.sessionId)
      && !shouldSpeakSkydiveToolReply(displayText)
    if (this.host.syncSilentState() || suppressRoutineOwned) {
      if (streamState !== undefined) this.host.playback.abortStepStreamSpeech(streamState)
      settleIdlePhase()
      this.host.hangup.onTurnCompleted(false)
      return
    }
    if (turnUsedTools) this.host.traces.markToolsDone(trace)
    this.host.playback.speakCompletedOwnedTurn({
      generation: current[1].generation,
      streamState,
      questions: matches.map(([, request]) => request.question),
      finalText,
      trace,
    })
    this.host.hangup.onTurnCompleted(this.host.hasActivePlaybackOrDrain())
  }
}
