/**
 * Cohesive WebRTC H.264 dial orchestration for `LiveClientSession`, kept separate to preserve
 * session state-machine clarity and automatic graceful fallback to `aliyun-websocket`.
 * @module @deepseek-ai/dsh-avenlo-voice/src/client/webrtc-dial
 */
import { shortTraceCallId } from './audio-utils.js'
import { MicrophoneAccessError } from './microphone-error.js'
import type { CallLaunchIntent } from './owner.js'
import {
  LiveCallError,
  startLiveCall,
  type LiveCallResponse,
  type LiveVideoTelemetry,
} from './api.js'
import {
  prepareAliyunWebRtcOffer,
  type AliyunWebRtcPeer,
  type PreparedAliyunWebRtcOffer,
} from './aliyun-webrtc.js'
import type { LiveVoice } from '../voices.js'

/** Result of attempting a continuous H.264 / WebRTC dial before falling back to WebSocket. */
export type WebRtcDialOutcome =
  | { readonly status: 'connected'; readonly call: LiveCallResponse; readonly peer: AliyunWebRtcPeer; readonly dialStart: number }
  | { readonly status: 'stale' }
  | { readonly status: 'fallback' }
  | { readonly status: 'fallback-audio-only'; readonly reason: 'screen-share-denied' }

function isScreenShareDeniedError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('name' in error)) return false
  const { name } = error
  return name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'AbortError'
}

/** Host callbacks required by {@link dialAliyunWebRtcCall} without exposing `LiveClientSession` internals. */
export interface WebRtcDialCallbacks {
  readonly sessionId: string
  readonly intent: CallLaunchIntent
  readonly voice: LiveVoice
  readonly abort: AbortController
  readonly context: AudioContext
  readonly dialStart: number
  readonly isCurrent: () => boolean
  readonly onStage: (stage: 'dial.mic' | 'dial.offer') => void
  readonly receiveCall: (request: Promise<LiveCallResponse>) => Promise<LiveCallResponse>
  readonly closeLateCall: (callToken: string) => Promise<void>
  readonly bindLiveCall: (call: LiveCallResponse) => void
  readonly cleanupBoundCall: () => Promise<void>
  readonly onInputLevel: (level: number) => void
  readonly onOutputLevel: (level: number) => void
  readonly onPlaybackIdle?: () => void
  readonly onVideoTelemetry?: (telemetry: LiveVideoTelemetry) => void
  readonly onMicrophoneEnded: (reason: string) => void
  readonly onMicrophoneMuted: (muted: boolean) => void
  readonly onScreenShareEnded: (reason: string) => void
  readonly onClose: (reason: string) => void
}

/**
 * Attempt to establish a continuous H.264 / WebRTC desktop video + bidirectional audio call.
 * Cleans up all captured media tracks and server call state on failure so the caller can fall back cleanly.
 */
export async function dialAliyunWebRtcCall(cb: WebRtcDialCallbacks): Promise<WebRtcDialOutcome> {
  let prepared: PreparedAliyunWebRtcOffer | undefined
  let handedToPeer = false
  try {
    cb.onStage('dial.mic')
    try {
      prepared = await prepareAliyunWebRtcOffer(cb.abort.signal)
    } catch (error) {
      if (error instanceof MicrophoneAccessError) throw error
      if (cb.abort.signal.aborted || !cb.isCurrent()) throw error
      if (isScreenShareDeniedError(error)) {
        console.warn('[avenlo-voice] Screen share denied, falling back to audio-only WebSocket:', error instanceof Error ? error.message : String(error))
        return { status: 'fallback-audio-only', reason: 'screen-share-denied' }
      }
      throw error
    }
    if (!cb.isCurrent() || cb.abort.signal.aborted) return { status: 'stale' }
    cb.onStage('dial.offer')
    const request = startLiveCall({
      ...cb.intent,
      sessionId: cb.sessionId,
      voice: cb.voice,
      transport: 'aliyun-webrtc',
      offerSdp: prepared.offerSdp,
      signal: cb.abort.signal,
    })
    const call = await cb.receiveCall(request)
    if (!cb.isCurrent()) {
      try {
        await cb.closeLateCall(call.callToken)
      } catch (error) {
        console.debug('[avenlo-voice] closeLateCall retained by stopFence:', error)
      }
      return { status: 'stale' }
    }
    if (call.transport !== 'aliyun-webrtc' || !call.answer || (cb.intent.skydive && (call.skydive !== true || call.shareScreen !== true))) {
      await cb.closeLateCall(call.callToken).catch((closeErr: unknown) => {
        console.debug('[avenlo-voice] non-webrtc call cleanup skipped:', closeErr)
      })
      return { status: 'fallback' }
    }
    cb.bindLiveCall(call)
    const traceCall = shortTraceCallId(call.callId)
    console.info(
      `[avenlo-voice] trace call=${traceCall} turn=0 mode=webrtc stage=dial_click ts=${cb.dialStart} offerH264=${prepared.hasH264Video}`,
    )
    handedToPeer = true
    const peer = await prepared.complete({
      context: cb.context,
      callToken: call.callToken,
      callId: call.callId,
      answerSdp: call.answer,
      audioPath: call.audioPath,
      startMuted: true,
      skydive: true,
      signal: cb.abort.signal,
      onInputLevel: cb.onInputLevel,
      onOutputLevel: cb.onOutputLevel,
      ...(cb.onPlaybackIdle ? { onPlaybackIdle: cb.onPlaybackIdle } : {}),
      ...(cb.onVideoTelemetry ? { onVideoTelemetry: cb.onVideoTelemetry } : {}),
      onMicrophoneEnded: cb.onMicrophoneEnded,
      onMicrophoneMuted: cb.onMicrophoneMuted,
      onScreenShareEnded: cb.onScreenShareEnded,
      onClose: cb.onClose,
    })
    if (!cb.isCurrent()) {
      peer.close()
      return { status: 'stale' }
    }
    return { status: 'connected', call, peer, dialStart: cb.dialStart }
  } catch (error) {
    if (error instanceof MicrophoneAccessError) throw error
    if (cb.abort.signal.aborted || !cb.isCurrent()) throw error
    if (error instanceof LiveCallError && (
      error.kind === 'auth' || error.kind === 'quota' || error.kind === 'forbidden'
      || error.code === 'CALL_BUSY' || error.code === 'CALL_STOP_UNCONFIRMED'
    )) {
      throw error
    }
    await cb.cleanupBoundCall()
    console.warn('[avenlo-voice] WebRTC H.264 stream unavailable, falling back to WebSocket:', error instanceof Error ? error.message : String(error))
    return { status: 'fallback' }
  } finally {
    if (!handedToPeer) prepared?.dispose()
  }
}
