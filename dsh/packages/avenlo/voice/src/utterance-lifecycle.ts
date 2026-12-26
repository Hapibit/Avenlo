/**
 * Single authoritative utterance lifecycle state machine for Skydive and live voice calls.
 * Consolidates speech-order tracking, pre-final Omni streaming signals,
 * speculative pre-hover tracking, and atomic single-lane dispatch claiming.
 * @module @deepseek-ai/dsh-avenlo-voice/src/utterance-lifecycle
 */
import type { Context } from '@deepseek-ai/cordis'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import { addBoundedSetEntry, asPlainRecord, briefErrorMessage, setBoundedMapEntry } from './host-utils.js'
import { isLikelySkydiveNoiseTranscript } from './transcript-filter.js'

/** Immutable WebRTC desktop stream viewport metadata relayed from Electron main to Host observation. */
export interface VoiceWebRtcStreamViewport {
  readonly displayId: string
  readonly physicalBounds: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
  readonly logicalBounds: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
  readonly dpiScale: number
  readonly captureEpoch: number
  readonly encodedFrameSize?: { readonly width: number; readonly height: number }
  readonly encodedContentRect?: { readonly left: number; readonly top: number; readonly width: number; readonly height: number }
}

interface DuckVoiceViewportPulse {
  setWebRtcViewport?(sessionId: string, viewport: VoiceWebRtcStreamViewport | null): void
}

function readVoicePulseMethod(
  hostCtx: Context | undefined,
  method: keyof DuckVoiceViewportPulse,
): DuckVoiceViewportPulse | undefined {
  if (typeof hostCtx?.get !== 'function') return undefined
  const raw: unknown = hostCtx.get('avenloDesktopPulse')
  if (typeof raw !== 'object' || raw === null || typeof Reflect.get(raw, method) !== 'function') {
    return undefined
  }
  return raw
}

/** Bind or clear the authoritative WebRTC display viewport for coordinate projection in observation. */
export function setWebRtcViewportForVoice(
  hostCtx: Context | undefined,
  sessionId: string,
  viewport: VoiceWebRtcStreamViewport | null,
): void {
  const pulse = readVoicePulseMethod(hostCtx, 'setWebRtcViewport')
  if (pulse?.setWebRtcViewport === undefined) return
  try {
    pulse.setWebRtcViewport(sessionId, viewport)
  } catch (error: unknown) {
    hostCtx?.logger.debug('[avenlo-voice] webrtc viewport sync failed: %s', briefErrorMessage(error))
  }
}

type ViewportBoundsRect = {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

function parseViewportBounds(raw: unknown): ViewportBoundsRect | undefined {
  const rec = asPlainRecord(raw)
  if (rec === undefined) return undefined
  const { x, y, width, height } = rec
  if (
    typeof x !== 'number' || !Number.isFinite(x)
    || typeof y !== 'number' || !Number.isFinite(y)
    || typeof width !== 'number' || !Number.isFinite(width) || width <= 0
    || typeof height !== 'number' || !Number.isFinite(height) || height <= 0
  ) {
    return undefined
  }
  return { x, y, width, height }
}

/** Validate an untrusted JSON payload representing a {@link VoiceWebRtcStreamViewport}. */
export function parseVoiceWebRtcStreamViewport(raw: unknown): VoiceWebRtcStreamViewport | undefined {
  const rec = asPlainRecord(raw)
  if (rec === undefined) return undefined
  const displayId = typeof rec.displayId === 'string' && rec.displayId.trim().length > 0 ? rec.displayId.trim() : undefined
  const physicalBounds = parseViewportBounds(rec.physicalBounds)
  const logicalBounds = parseViewportBounds(rec.logicalBounds)
  const dpiScale = typeof rec.dpiScale === 'number' && Number.isFinite(rec.dpiScale) && rec.dpiScale > 0 ? rec.dpiScale : undefined
  const captureEpoch = typeof rec.captureEpoch === 'number' && Number.isFinite(rec.captureEpoch) && rec.captureEpoch >= 1
    ? Math.trunc(rec.captureEpoch)
    : undefined
  if (
    displayId === undefined
    || physicalBounds === undefined
    || logicalBounds === undefined
    || dpiScale === undefined
    || captureEpoch === undefined
  ) {
    return undefined
  }
  const rawSize = asPlainRecord(rec.encodedFrameSize)
  const encodedFrameSize = rawSize !== undefined
    && typeof rawSize.width === 'number' && Number.isFinite(rawSize.width) && rawSize.width > 0
    && typeof rawSize.height === 'number' && Number.isFinite(rawSize.height) && rawSize.height > 0
    ? { width: Math.round(rawSize.width), height: Math.round(rawSize.height) }
    : undefined
  const rawRect = asPlainRecord(rec.encodedContentRect)
  const encodedContentRect = rawRect !== undefined
    && typeof rawRect.left === 'number' && Number.isFinite(rawRect.left) && rawRect.left >= 0 && rawRect.left < 1
    && typeof rawRect.top === 'number' && Number.isFinite(rawRect.top) && rawRect.top >= 0 && rawRect.top < 1
    && typeof rawRect.width === 'number' && Number.isFinite(rawRect.width) && rawRect.width > 0 && rawRect.width <= 1
    && typeof rawRect.height === 'number' && Number.isFinite(rawRect.height) && rawRect.height > 0 && rawRect.height <= 1
    ? { left: rawRect.left, top: rawRect.top, width: rawRect.width, height: rawRect.height }
    : undefined
  return {
    displayId,
    physicalBounds,
    logicalBounds,
    dpiScale,
    captureEpoch,
    ...(encodedFrameSize === undefined ? {} : { encodedFrameSize }),
    ...(encodedContentRect === undefined ? {} : { encodedContentRect }),
  }
}

/** Mutually exclusive execution lanes that may claim a verified utterance. */
export type UtteranceClaimLane =
  | 'local_reflex'
  | 'agent'
  | 'omni'
  | 'session_owned'
  | 'greeting'

/** Explicit discriminated lifecycle state of the active voice utterance. */
export type UtteranceLifecycleState =
  | { readonly phase: 'idle' }
  | {
    readonly phase: 'asr_partial'
    readonly utteranceId: string
    readonly order: number
    readonly text: string
  }
  | {
    readonly phase: 'dispatched'
    readonly utteranceId: string
    readonly token: number
    readonly lane: UtteranceClaimLane
    readonly claimedAt: number
  }
  | {
    readonly phase: 'settled'
    readonly utteranceId: string
    readonly reason: string
    readonly settledAt: number
  }

/** Active Skydive command bound to the live call. */
export interface ActiveSkydiveCommand {
  readonly messageId: MessageId
  readonly liveId: string
}

/**
 * Owns utterance lifecycle, speech ordering, and atomic single-winner dispatch claiming.
 */
export class UtteranceLifecycleMachine {
  private _state: UtteranceLifecycleState = { phase: 'idle' }
  private speechOrderSeq = 0
  private lastVerifiedSpeechOrder = 0
  private lastVerifiedCommandOrder = 0
  private readonly speechOrder = new Map<string, number>()
  private readonly unresolvedSpeechOrders = new Map<string, number>()
  private readonly claimedDispatches = new Map<string, { readonly token: number; readonly lane: UtteranceClaimLane }>()

  /** Whether input must observe fresh speech after invalidation before accepting finals. */
  requireFreshSpeech = false
  /** Whether the next verified final after a reset must pair with the active segment ID. */
  pairSpeechAfterReset = false
  /** Currently bound live Skydive command awaiting execution or turn completion. */
  skydiveCommand: ActiveSkydiveCommand | undefined
  /** Utterance IDs already admitted/dispatched on the Omni path. */
  readonly dispatchedAsrIds = new Set<string>()
  /** Utterance IDs already recognized on the session-owned path. */
  readonly recognizedAsrIds = new Set<string>()
  /** Segment IDs quarantined for fallback or invalidated after transport reset. */
  readonly fallbackVoiceItems = new Set<string>()
  /** Fallback delegation message IDs keyed by segment ID. */
  readonly fallbackDelegationMessageBySegment = new Map<string, string>()

  /** Current discriminated lifecycle state snapshot. */
  get state(): UtteranceLifecycleState {
    return this._state
  }

  /** Allocate and record a monotonically increasing speech order for `utteranceId`. */
  recordSpeechOrder(utteranceId: string | undefined): number {
    const order = ++this.speechOrderSeq
    if (utteranceId !== undefined && utteranceId.length > 0) {
      setBoundedMapEntry(this.speechOrder, utteranceId, order, 64)
      setBoundedMapEntry(this.unresolvedSpeechOrders, utteranceId, order, 64)
    }
    return order
  }

  /** Return `true` when `utteranceId` has been superseded by a newer verified or unresolved utterance. */
  isSupersededSpeech(utteranceId: string): boolean {
    const idOrder = this.speechOrder.get(utteranceId)
    if (idOrder === undefined) return false
    if (this.lastVerifiedSpeechOrder > 0 && idOrder < this.lastVerifiedSpeechOrder) return true
    for (const order of this.unresolvedSpeechOrders.values()) {
      if (order > idOrder) return true
    }
    return false
  }

  /** Return `true` only when a newer *verified command* utterance has superseded `utteranceId` (unresolved noise and greetings do not). */
  isSupersededByVerifiedSpeech(utteranceId: string): boolean {
    const idOrder = this.speechOrder.get(utteranceId)
    return idOrder !== undefined && this.lastVerifiedCommandOrder > idOrder
  }

  /**
   * Return `true` when `utteranceId` should NOT execute an irreversible hangup because either a newer
   * verified command superseded it or a newer utterance is still in-flight (ASR unresolved).
   * Resolved noise (`dropUnresolvedSpeech`) and non-command greetings (`markVerifiedSpeech(id, false)`)
   * do not permanently suppress a valid hangup.
   */
  isSupersededForHangup(utteranceId: string): boolean {
    const idOrder = this.speechOrder.get(utteranceId)
    if (idOrder === undefined) return false
    if (this.lastVerifiedCommandOrder > idOrder) return true
    for (const order of this.unresolvedSpeechOrders.values()) {
      if (order > idOrder) return true
    }
    return false
  }

  /** Mark `utteranceId` as resolved without verifying it (e.g. noise, muted, or superseded). */
  dropUnresolvedSpeech(utteranceId: string): void {
    this.unresolvedSpeechOrders.delete(utteranceId)
  }

  /** Mark `utteranceId` as verified non-noise speech and advance speech/command high-water orders. */
  markVerifiedSpeech(utteranceId: string, supersedesCommand = true): void {
    const idOrder = this.speechOrder.get(utteranceId)
    this.unresolvedSpeechOrders.delete(utteranceId)
    if (idOrder !== undefined) {
      this.lastVerifiedSpeechOrder = Math.max(this.lastVerifiedSpeechOrder, idOrder)
      if (supersedesCommand) {
        this.lastVerifiedCommandOrder = Math.max(this.lastVerifiedCommandOrder, idOrder)
      }
    }
    this.pairSpeechAfterReset = false
  }

  /** Promote a non-noise utterance into `asr_partial` (never freezes or interrupts desktop control). */
  promoteToAsrPartial(utteranceId: string, text: string): void {
    const trimmed = text.trim()
    if (trimmed.length === 0 || isLikelySkydiveNoiseTranscript(trimmed)) return
    if (this._state.phase === 'dispatched' && this._state.utteranceId === utteranceId) return
    const order = this.speechOrder.get(utteranceId) ?? this.speechOrderSeq
    this._state = { phase: 'asr_partial', utteranceId, order, text: trimmed }
  }

  /**
   * Atomically claim exclusive execution ownership for `utteranceId` on `lane`.
   * Returns `false` if another lane already claimed `utteranceId`.
   */
  claimDispatch(utteranceId: string, token: number, lane: UtteranceClaimLane): boolean {
    const normalizedId = utteranceId.trim()
    if (normalizedId.length === 0) return false
    if (this.claimedDispatches.has(normalizedId)) return false
    setBoundedMapEntry(this.claimedDispatches, normalizedId, { token, lane }, 64)
    this._state = {
      phase: 'dispatched',
      utteranceId: normalizedId,
      token,
      lane,
      claimedAt: Date.now(),
    }
    return true
  }

  /**
   * Release a dispatch claim strictly when a lane explicitly returned `{ delegate: true }`
   * confirming zero OS input was delivered, allowing fallback to claim cleanly.
   */
  releaseClaimForFallback(utteranceId: string, token: number): void {
    const normalizedId = utteranceId.trim()
    const current = this.claimedDispatches.get(normalizedId)
    if (current === undefined || current.token !== token) return
    this.claimedDispatches.delete(normalizedId)
    if (this._state.phase === 'dispatched' && this._state.utteranceId === normalizedId && this._state.token === token) {
      this._state = { phase: 'idle' }
    }
  }

  /** Return whether `utteranceId` currently holds an active or completed dispatch claim. */
  isDispatchClaimed(utteranceId: string): boolean {
    return this.claimedDispatches.has(utteranceId.trim())
  }

  /** Return the lane currently holding the dispatch claim for `utteranceId`, if any. */
  getClaimLane(utteranceId: string): UtteranceClaimLane | undefined {
    return this.claimedDispatches.get(utteranceId.trim())?.lane
  }

  /** Atomically transfer an active claim to `'agent'` once handed off, blocking further Omni calls. */
  transferClaimToAgent(utteranceId: string, token: number): boolean {
    const normalizedId = utteranceId.trim()
    const current = this.claimedDispatches.get(normalizedId)
    if (current === undefined || current.token !== token) return false
    setBoundedMapEntry(this.claimedDispatches, normalizedId, { token, lane: 'agent' }, 64)
    this._state = { phase: 'dispatched', utteranceId: normalizedId, token, lane: 'agent', claimedAt: Date.now() }
    return true
  }

  /** Transition `utteranceId` to `settled` once execution finishes or is discarded. */
  settle(utteranceId: string, reason: string): void {
    this._state = {
      phase: 'settled',
      utteranceId,
      reason,
      settledAt: Date.now(),
    }
  }

  /** Mark `utteranceId` as seen on the appropriate path (`sessionOwned` vs Omni). */
  markAsrSeen(utteranceId: string, sessionOwned: boolean): void {
    addBoundedSetEntry(sessionOwned ? this.recognizedAsrIds : this.dispatchedAsrIds, utteranceId, 256)
  }

  /** Quarantine a stale or invalidated segment ID. */
  markFallbackItem(itemId: string): void {
    addBoundedSetEntry(this.fallbackVoiceItems, itemId, 256)
  }

  /** Reset transient state when input is invalidated (transport reset, mute, PTT). */
  resetForInvalidation(itemId?: string, staleId?: string): void {
    this.requireFreshSpeech = true
    this.pairSpeechAfterReset = true
    if (staleId) this.markFallbackItem(staleId)
    if (itemId) this.unresolvedSpeechOrders.delete(itemId)
    else this.unresolvedSpeechOrders.clear()
    this._state = { phase: 'idle' }
  }

  /** Reset all lifecycle state on call teardown. */
  resetForClose(): void {
    this._state = { phase: 'idle' }
    this.speechOrderSeq = 0
    this.lastVerifiedSpeechOrder = 0
    this.lastVerifiedCommandOrder = 0
    this.requireFreshSpeech = false
    this.pairSpeechAfterReset = false
    this.skydiveCommand = undefined
    this.speechOrder.clear()
    this.unresolvedSpeechOrders.clear()
    this.claimedDispatches.clear()
    this.fallbackVoiceItems.clear()
    this.fallbackDelegationMessageBySegment.clear()
  }
}
