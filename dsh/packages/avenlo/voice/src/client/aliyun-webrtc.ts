/**
 * Browser / Electron native WebRTC peer for Alibaba Cloud Model Studio (`qwen3.8-omni-flash-realtime`):
 * streams continuous hardware-encoded H.264 desktop video (`getDisplayMedia`) + bidirectional Opus audio
 * over a single `RTCPeerConnection`, bridging `oai-events` DataChannel JSON frames to Avenlo Host.
 * @module @deepseek-ai/dsh-avenlo-voice/src/client/aliyun-webrtc
 */
import { isPlainRecord } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { LiveCallError, type LiveVideoMediaState, type LiveVideoTelemetry } from './api.js'
import { liveAudioSocketUrl } from './aliyun.js'
import {
  closeSocketQuietly,
  createWebRtcMicDenoiserGraph,
  disconnectAudioNode,
  linkAbortSignal,
  logAudioFallback,
  stopMediaStream,
  type WebRtcMicDenoiserGraph,
} from './audio-utils.js'
import {
  answerSdpHasH264Video,
  computeAspectPreservingVideoConstraints,
  enrichViewportWithEncodedAspect,
  extractVideoTelemetryFromStats,
  preferH264InSdp,
  prioritizeH264Codecs,
  queryBoundDesktopViewport,
  WebRtcDataChannelHub,
  type OutboundVideoSample,
} from './aliyun-webrtc-channel.js'
export {
  computeAspectPreservingVideoConstraints,
  enrichViewportWithEncodedAspect,
  extractVideoTelemetryFromStats,
  preferH264InSdp,
  prioritizeH264Codecs,
  type ClientWebRtcEncodedContentRect,
  type ClientWebRtcStreamViewport,
} from './aliyun-webrtc-channel.js'
import { raceWithAbort, throwIfAborted, waitForSocketOpen } from './capture-prepare.js'
import { quantizeLevel, rmsFromAnalyser, smoothLevel } from './levels.js'
import { captureMicrophone } from './microphone.js'
import {
  AdaptiveWebRtcVideoQos,
  estimateWebRtcSavingsPct,
  type WebRtcVideoQosPreset,
} from './webrtc-qos.js'

const ICE_GATHER_TIMEOUT_MS = 450
const ICE_HOST_SETTLE_MS = 80
const DISCONNECTED_GRACE_MS = 3_500
const STATS_POLL_INTERVAL_MS = 1_500
const LEVEL_POLL_INTERVAL_MS = 80
const VIDEO_MAX_BITRATE_BPS = 2_200_000
const VIDEO_TARGET_FPS = 30
const VIDEO_MAX_FPS = 30
const ZERO_FRAME_STALL_POLLS = 3

/** Minimum screen video capture constraints prioritizing crisp UI text at smooth H.264 cadence (supports 16:10 up to 1920x1200). */
export const SKYDIVE_VIDEO_CONSTRAINTS: MediaTrackConstraints = {
  width: { ideal: 1280, max: 1920 },
  height: { ideal: 800, max: 1200 },
  frameRate: { ideal: VIDEO_TARGET_FPS, max: VIDEO_MAX_FPS },
}

/** Return whether this runtime exposes native WebRTC (`RTCPeerConnection`) and screen capture (`getDisplayMedia`). */
export function canUseAliyunWebRtc(): boolean {
  if (typeof globalThis.RTCPeerConnection !== 'function' || typeof navigator === 'undefined') return false
  const devices: unknown = Reflect.get(navigator, 'mediaDevices')
  return typeof devices === 'object' && devices !== null && typeof Reflect.get(devices, 'getDisplayMedia') === 'function'
}

/** Active WebRTC media peer conforming to `LiveClientSession`'s peer contract. */
export interface AliyunWebRtcPeer {
  readonly localStream: MediaStream
  readonly screenStream: MediaStream
  readonly captureLabel: string
  isMicrophoneUsable(): boolean
  isPlayingOutput(): boolean
  setMuted(muted: boolean): void
  clearPlayback(): void
  close(): void
}

/** Options supplied when finalizing a prepared WebRTC Offer with the Host Answer SDP. */
export interface CompleteAliyunWebRtcOptions {
  readonly context: AudioContext
  readonly callToken: string
  readonly callId?: string | undefined
  readonly answerSdp: string
  readonly audioPath?: string | undefined
  readonly signal?: AbortSignal
  readonly startMuted?: boolean
  readonly skydive?: boolean
  readonly onInputLevel?: (level: number) => void
  readonly onOutputLevel?: (level: number) => void
  readonly onPlaybackIdle?: () => void
  readonly onVideoTelemetry?: (telemetry: LiveVideoTelemetry) => void
  readonly onMicrophoneEnded?: (reason: string) => void
  readonly onMicrophoneMuted?: (muted: boolean) => void
  readonly onScreenShareEnded?: (reason: string) => void
  readonly onClose?: (reason: string, detail?: { readonly code?: number; readonly serverClosed?: boolean }) => void
}

/** Prepared WebRTC Offer ready to be sent to Host `POST /plugins/avenlo-voice/calls`. */
export interface PreparedAliyunWebRtcOffer {
  readonly offerSdp: string
  readonly hasH264Video: boolean
  complete(options: CompleteAliyunWebRtcOptions): Promise<AliyunWebRtcPeer>
  dispose(): void
}

const WEBRTC_SEND_PREFIX = '{"type":"webrtc-send","payload":'
const TRIGGER_TYPES = [
  'session.updated', 'response.created', 'response.done', 'response.cancelled',
  'output_audio_buffer.started', 'input_audio_buffer.speech_started', 'input_audio_buffer.speech_stopped',
  'response.function_call_arguments.done', 'error',
] as const

function extractWebRtcSendPayloadRaw(raw: string): string | undefined {
  if (!raw.startsWith(WEBRTC_SEND_PREFIX) || raw.charCodeAt(WEBRTC_SEND_PREFIX.length) !== 0x7b) return undefined
  let depth = 0, inStr = false, escaped = false
  for (let i = WEBRTC_SEND_PREFIX.length; i < raw.length; i += 1) {
    const ch = raw.charCodeAt(i)
    if (inStr) {
      if (escaped) escaped = false
      else if (ch === 0x5c) escaped = true
      else if (ch === 0x22) inStr = false
      continue
    }
    if (ch === 0x22) inStr = true
    else if (ch === 0x7b) depth += 1
    else if (ch === 0x7d && --depth === 0) {
      return i === raw.length - 2 && raw.charCodeAt(i + 1) === 0x7d ? raw.slice(WEBRTC_SEND_PREFIX.length, i + 1) : undefined
    }
  }
  return undefined
}

async function waitForIceGathering(pc: RTCPeerConnection, signal: AbortSignal, hasIceServers = true): Promise<void> {
  if (pc.iceGatheringState === 'complete') return
  await raceWithAbort(
    new Promise<void>((resolve) => {
      let done = false
      let hostSettleTimer: ReturnType<typeof setTimeout> | undefined
      const finish = (): void => {
        if (done) return
        done = true
        globalThis.clearTimeout(timer)
        if (hostSettleTimer !== undefined) globalThis.clearTimeout(hostSettleTimer)
        pc.removeEventListener('icegatheringstatechange', onState)
        pc.removeEventListener('icecandidate', onCandidate)
        resolve()
      }
      const onState = (): void => {
        if (pc.iceGatheringState === 'complete') finish()
      }
      const onCandidate = (event: RTCPeerConnectionIceEvent): void => {
        if (event.candidate === null || !hasIceServers) {
          finish()
          return
        }
        if (hostSettleTimer === undefined) {
          hostSettleTimer = globalThis.setTimeout(finish, ICE_HOST_SETTLE_MS)
        }
      }
      const timer = globalThis.setTimeout(finish, ICE_GATHER_TIMEOUT_MS)
      pc.addEventListener('icegatheringstatechange', onState)
      pc.addEventListener('icecandidate', onCandidate)
    }),
    signal,
  )
}

/**
 * Capture microphone + continuous screen video, construct an H.264-prioritized WebRTC Offer SDP
 * with the `oai-events` DataChannel, and return a two-phase handle to finish handshake with Host's Answer SDP.
 * @param signal - Optional abort signal cancelling dial/capture.
 * @returns Prepared Offer handle (caller MUST either `complete()` or `dispose()`).
 */
export async function prepareAliyunWebRtcOffer(signal: AbortSignal): Promise<PreparedAliyunWebRtcOffer> {
  throwIfAborted(signal)
  if (!canUseAliyunWebRtc()) {
    throw new LiveCallError('Browser WebRTC screen sharing is unavailable.', 'media')
  }
  const [micStream, screenStream, dspGraph] = await (async (): Promise<[MediaStream, MediaStream, WebRtcMicDenoiserGraph | undefined]> => {
    let mic: MediaStream | undefined
    let screen: MediaStream | undefined
    let dsp: WebRtcMicDenoiserGraph | undefined
    let settledFailed = false
    const hasFailed = (): boolean => settledFailed
    try {
      const screenPromise = raceWithAbort(
        navigator.mediaDevices.getDisplayMedia({ video: SKYDIVE_VIDEO_CONSTRAINTS, audio: false }),
        signal,
      ).then((stream) => {
        if (hasFailed()) { stopMediaStream(stream); return stream }
        screen = stream
        return stream
      })
      const micAndDspPromise = captureMicrophone(signal).then(async (stream) => {
        if (hasFailed()) { stopMediaStream(stream); return [stream, undefined] as const }
        mic = stream
        for (const track of stream.getAudioTracks()) track.enabled = false
        const graph = await createWebRtcMicDenoiserGraph(stream, signal)
        if (hasFailed()) { graph?.dispose(); return [stream, undefined] as const }
        dsp = graph
        return [stream, graph] as const
      })
      const [[capturedMic, capturedDsp], capturedScreen] = await Promise.all([micAndDspPromise, screenPromise])
      throwIfAborted(signal)
      return [capturedMic, capturedScreen, capturedDsp]
    } catch (error) {
      settledFailed = true
      dsp?.dispose()
      stopMediaStream(mic)
      stopMediaStream(screen)
      throw error
    }
  })()

  let boundViewport: Awaited<ReturnType<typeof queryBoundDesktopViewport>>
  try {
    boundViewport = await queryBoundDesktopViewport()
    throwIfAborted(signal)
  } catch (error) {
    dspGraph?.dispose()
    stopMediaStream(micStream)
    stopMediaStream(screenStream)
    throw error
  }

  const audioTracks = micStream.getAudioTracks()
  const videoTracks = screenStream.getVideoTracks()
  if (audioTracks.length === 0 || videoTracks.length === 0) {
    dspGraph?.dispose()
    stopMediaStream(micStream)
    stopMediaStream(screenStream)
    throw new LiveCallError('WebRTC screen or microphone track unavailable.', 'media')
  }
  const rawAudioTrack = audioTracks[0]
  const videoTrack = videoTracks[0]

  // Keep mic muted while negotiating so ambient noise cannot trigger VAD before session.updated.
  rawAudioTrack.enabled = false
  try {
    if ('contentHint' in videoTrack) {
      videoTrack.contentHint = 'detail'
    }
  } catch (error) {
    logAudioFallback('videoTrack.contentHint assignment skipped', error)
  }
  if (typeof videoTrack.getSettings === 'function') {
    const nativeW = boundViewport?.physicalBounds.width ?? videoTrack.getSettings().width
    const nativeH = boundViewport?.physicalBounds.height ?? videoTrack.getSettings().height
    const aspectConstraints = nativeW !== undefined && nativeH !== undefined
      ? computeAspectPreservingVideoConstraints(nativeW, nativeH, { maxFps: VIDEO_MAX_FPS })
      : undefined
    if (aspectConstraints !== undefined && typeof videoTrack.applyConstraints === 'function') {
      await videoTrack.applyConstraints(aspectConstraints).catch((error: unknown) => {
        logAudioFallback('WebRTC videoTrack aspect-preserving applyConstraints skipped', error)
      })
    }
    const postSettings = videoTrack.getSettings()
    boundViewport = enrichViewportWithEncodedAspect(boundViewport, postSettings.width, postSettings.height)
  }
  const processedAudioTrack = dspGraph?.processedTrack ?? rawAudioTrack
  const outboundMicStream = dspGraph?.processedStream ?? micStream
  if (dspGraph !== undefined && typeof rawAudioTrack.applyConstraints === 'function') {
    void rawAudioTrack.applyConstraints({ echoCancellation: true, noiseSuppression: false }).catch((error: unknown) => {
      logAudioFallback('WebRTC rawAudioTrack noiseSuppression handoff skipped', error)
    })
  }
  const setMicTracksEnabled = (enabled: boolean): void => {
    rawAudioTrack.enabled = enabled
    if (processedAudioTrack !== rawAudioTrack) {
      processedAudioTrack.enabled = enabled
    }
  }
  setMicTracksEnabled(false)
  videoTrack.enabled = false

  let pc: RTCPeerConnection
  try {
    pc = new RTCPeerConnection({ iceServers: [] })
  } catch (error) {
    dspGraph?.dispose()
    stopMediaStream(micStream)
    if (outboundMicStream !== micStream) stopMediaStream(outboundMicStream)
    stopMediaStream(screenStream)
    throw new LiveCallError(`Could not create RTCPeerConnection: ${error instanceof Error ? error.message : String(error)}`, 'media')
  }

  let disposed = false
  let completed = false
  let remoteAudioStream: MediaStream | undefined
  let onRemoteStreamReady: ((stream: MediaStream) => void) | undefined
  const channelHub = new WebRtcDataChannelHub()

  const onRemoteDataChannel = (event: RTCDataChannelEvent): void => {
    if (!disposed) channelHub.attachChannel(event.channel, 'remote')
  }

  const disposePrepared = (): void => {
    if (disposed) return
    disposed = true
    pc.removeEventListener('datachannel', onRemoteDataChannel)
    channelHub.close()
    try { pc.close() } catch (error) { logAudioFallback('WebRTC RTCPeerConnection close skipped', error) }
    dspGraph?.dispose()
    stopMediaStream(micStream)
    if (outboundMicStream !== micStream) stopMediaStream(outboundMicStream)
    stopMediaStream(screenStream)
  }

  pc.addEventListener('track', (event: RTCTrackEvent) => {
    if (disposed || event.track.kind !== 'audio') return
    remoteAudioStream = event.streams[0] ?? new MediaStream([event.track])
    onRemoteStreamReady?.(remoteAudioStream)
  })

  pc.addTransceiver(processedAudioTrack, { direction: 'sendrecv', streams: [outboundMicStream] })
  const videoTransceiver = pc.addTransceiver('video', { direction: 'sendonly' })

  if (typeof videoTransceiver.setCodecPreferences === 'function') {
    const capabilities = typeof RTCRtpSender !== 'undefined' && typeof RTCRtpSender.getCapabilities === 'function'
      ? RTCRtpSender.getCapabilities('video')
      : typeof RTCRtpReceiver !== 'undefined' && typeof RTCRtpReceiver.getCapabilities === 'function'
        ? RTCRtpReceiver.getCapabilities('video')
        : null
    if (capabilities !== null && capabilities.codecs.length > 0) {
      try {
        videoTransceiver.setCodecPreferences(prioritizeH264Codecs(capabilities.codecs))
      } catch (error) {
        logAudioFallback('WebRTC setCodecPreferences(H264) skipped', error)
      }
    }
  }

  if (typeof videoTransceiver.sender.getParameters === 'function' && typeof videoTransceiver.sender.setParameters === 'function') {
    try {
      const params = videoTransceiver.sender.getParameters()
      const encodings = params.encodings.length > 0 ? params.encodings : [{}]
      encodings[0] = {
        ...encodings[0],
        maxBitrate: VIDEO_MAX_BITRATE_BPS,
        maxFramerate: VIDEO_MAX_FPS,
      }
      void videoTransceiver.sender.setParameters({
        ...params,
        encodings,
        degradationPreference: 'maintain-resolution',
      }).catch((error: unknown) => {
        logAudioFallback('WebRTC video sender setParameters skipped', error)
      })
    } catch (error) {
      logAudioFallback('WebRTC video sender setParameters skipped', error)
    }
  }

  pc.addEventListener('datachannel', onRemoteDataChannel)
  const dataChannel = pc.createDataChannel('oai-events')
  channelHub.attachChannel(dataChannel, 'local')

  let offerSdp: string
  try {
    const offer = await raceWithAbort(pc.createOffer(), signal)
    const prioritizedSdp = preferH264InSdp(offer.sdp ?? '')
    await raceWithAbort(pc.setLocalDescription({ type: 'offer', sdp: prioritizedSdp }), signal)
    await waitForIceGathering(pc, signal, false)
    offerSdp = pc.localDescription?.sdp ?? prioritizedSdp
    if (!offerSdp.startsWith('v=0')) {
      throw new LiveCallError('Could not generate a valid WebRTC Offer SDP.', 'signaling')
    }
  } catch (error) {
    disposePrepared()
    throw error
  }

  const hasH264Video = /\ba=rtpmap:\d+\s+H264\/\d+/iu.test(offerSdp)

  return {
    offerSdp,
    hasH264Video,
    dispose: disposePrepared,
    async complete(options: CompleteAliyunWebRtcOptions): Promise<AliyunWebRtcPeer> {
      if (disposed || completed) {
        throw new LiveCallError('Prepared WebRTC offer is no longer valid.', 'signaling')
      }
      completed = true
      const { context } = options
      const socketUrl = liveAudioSocketUrl(options.audioPath, options.callToken)
      let closedByUs = false
      let peerReturned = false
      let muted = options.startMuted ?? true
      let sessionReady = false
      let speechActive = false
      let responseActive = false
      const isTurnBusy = (): boolean => speechActive || responseActive
      let pendingVideoSync = false
      let awaitingKeyframeBarrier = false
      let keyframeBaselineFramesSent = 0
      let attachedVideo = false
      let desiredVideo: boolean | undefined
      let videoAttachSeq = 0
      const readSenderAttached = (): boolean | undefined =>
        'track' in videoTransceiver.sender ? videoTransceiver.sender.track !== null : undefined
      const syncVideoUplink = (): void => {
        const shouldStream = !closedByUs && sessionReady && (!options.skydive || !muted)
        videoTrack.enabled = shouldStream
        const liveAttached = readSenderAttached()
        if (liveAttached !== undefined && desiredVideo === undefined) attachedVideo = liveAttached
        const activeTarget = desiredVideo ?? attachedVideo
        if (typeof videoTransceiver.sender.replaceTrack === 'function' && activeTarget !== shouldStream) {
          // Never swap/detach the video sender mid-flight during an active model turn; defer until idle.
          if (isTurnBusy()) {
            pendingVideoSync = true
            return
          }
          pendingVideoSync = false
          const seq = ++videoAttachSeq
          desiredVideo = shouldStream
          void videoTransceiver.sender.replaceTrack(shouldStream ? videoTrack : null).then(
            () => {
              const observed = readSenderAttached()
              if (seq !== videoAttachSeq) {
                if (observed !== undefined) attachedVideo = observed
                return
              }
              attachedVideo = observed ?? shouldStream
              desiredVideo = undefined
              if (shouldStream && attachedVideo) {
                awaitingKeyframeBarrier = true
                keyframeBaselineFramesSent = previousVideoSample?.framesSent ?? 0
              } else {
                awaitingKeyframeBarrier = false
              }
            },
            (error: unknown) => {
              const observed = readSenderAttached()
              if (observed !== undefined) attachedVideo = observed
              else if (!shouldStream) attachedVideo = true
              if (seq === videoAttachSeq) desiredVideo = undefined
              awaitingKeyframeBarrier = false
              logAudioFallback('WebRTC video replaceTrack skipped', error)
            },
          )
        }
      }
      setMicTracksEnabled(!muted)
      let socket: WebSocket | undefined
      let audioElement: HTMLAudioElement | undefined
      let micSource: MediaStreamAudioSourceNode | undefined
      let micAnalyser: AnalyserNode | undefined
      let remoteSource: MediaStreamAudioSourceNode | undefined
      let remoteAnalyser: AnalyserNode | undefined
      let levelTimer: ReturnType<typeof setInterval> | undefined
      let statsTimer: ReturnType<typeof setInterval> | undefined
      let disconnectGraceTimer: ReturnType<typeof setTimeout> | undefined
      let smoothedInput = 0
      let smoothedOutput = 0
      let lastEmittedInput = -1
      let lastEmittedOutput = -1
      let playingOutput = false
      let playbackSuppressed = muted
      let previousVideoSample: OutboundVideoSample | undefined
      let loggedCodec = false
      let loggedVideoStall = false
      let zeroFramePolls = 0
      let closeNotified = false
      const qos = new AdaptiveWebRtcVideoQos(undefined, { speedPriority: false })

      const applyQosPreset = (preset: WebRtcVideoQosPreset | undefined): void => {
        if (closedByUs || preset === undefined) return
        const { sender } = videoTransceiver
        if (typeof sender.getParameters !== 'function' || typeof sender.setParameters !== 'function') return
        try {
          const params = sender.getParameters()
          const encodings = params.encodings.length > 0 ? params.encodings : [{}]
          encodings[0] = { ...encodings[0], maxBitrate: preset.maxBitrateBps, maxFramerate: preset.maxFramerate }
          void sender.setParameters({ ...params, encodings, degradationPreference: preset.degradationPreference })
            .catch((error: unknown) => { logAudioFallback(`WebRTC adaptive QoS(${preset.profile}) skipped`, error) })
        } catch (error) { logAudioFallback(`WebRTC adaptive QoS(${preset.profile}) read skipped`, error) }
      }

      const peerAbort = new AbortController()
      const detachOuterAbort = linkAbortSignal(options.signal, () => { peerAbort.abort() })

      const unmutePlaybackIfAllowed = (): void => {
        if (closedByUs || muted || !playbackSuppressed) return
        playbackSuppressed = false
        if (audioElement !== undefined) audioElement.muted = false
      }

      const clearPlayback = (): void => {
        if (closedByUs) return
        playbackSuppressed = true
        if (audioElement === undefined) return
        const wasPlaying = playingOutput
        audioElement.muted = true
        playingOutput = false
        smoothedOutput = 0
        lastEmittedOutput = 0
        options.onOutputLevel?.(0)
        if (wasPlaying) options.onPlaybackIdle?.()
      }

      const sendControlRaw = (rawJson: string): void => {
        if (closedByUs || socket === undefined || socket.readyState !== WebSocket.OPEN) return
        try {
          socket.send(rawJson)
        } catch (error) {
          logAudioFallback('WebRTC control socket send skipped', error)
        }
      }
      const sendControl = (msg: Record<string, unknown>): void => { sendControlRaw(JSON.stringify(msg)) }

      const mountRemoteAudio = (stream: MediaStream): void => {
        if (closedByUs) return
        if (typeof document !== 'undefined') {
          try {
            const el = document.createElement('audio')
            el.autoplay = true
            el.muted = muted || playbackSuppressed
            el.srcObject = stream
            audioElement = el
            void Promise.resolve(el.play()).catch((error: unknown) => {
              logAudioFallback('WebRTC remote audio autoplay deferred', error)
            })
          } catch (error) {
            logAudioFallback('WebRTC remote audio element setup skipped', error)
          }
        }
        if (typeof context.createMediaStreamSource === 'function' && typeof context.createAnalyser === 'function') {
          try {
            remoteSource = context.createMediaStreamSource(stream)
            remoteAnalyser = context.createAnalyser()
            remoteAnalyser.fftSize = 256
            remoteAnalyser.smoothingTimeConstant = 0.5
            remoteSource.connect(remoteAnalyser)
          } catch (error) {
            logAudioFallback('WebRTC remote audio analyser setup skipped', error)
          }
        }
      }

      if (typeof context.createMediaStreamSource === 'function' && typeof context.createAnalyser === 'function') {
        try {
          micSource = context.createMediaStreamSource(outboundMicStream)
          micAnalyser = context.createAnalyser()
          micAnalyser.fftSize = 256
          micAnalyser.smoothingTimeConstant = 0.5
          micSource.connect(micAnalyser)
        } catch (error) {
          logAudioFallback('WebRTC mic analyser setup skipped', error)
        }
      }

      const notifyClosed = (reason: string, detail?: { readonly code?: number; readonly serverClosed?: boolean }): void => {
        if (closedByUs || closeNotified) return
        closeNotified = true
        if (peerReturned) options.onClose?.(reason, detail)
      }

      const onMicEnded = (): void => {
        if (!closedByUs && peerReturned) options.onMicrophoneEnded?.('麦克风连接已断开，通话已结束。')
      }
      const onMicMute = (): void => {
        if (!closedByUs && peerReturned) options.onMicrophoneMuted?.(true)
      }
      const onMicUnmute = (): void => {
        if (!closedByUs && peerReturned) options.onMicrophoneMuted?.(false)
      }
      const onVideoEnded = (): void => {
        if (!closedByUs && peerReturned) {
          options.onScreenShareEnded?.('屏幕共享已停止，实时视频流已结束。')
          notifyClosed('屏幕共享已停止。')
        }
      }
      const clearDisconnectGrace = (): void => {
        if (disconnectGraceTimer !== undefined) {
          globalThis.clearTimeout(disconnectGraceTimer)
          disconnectGraceTimer = undefined
        }
      }
      const onConnectionStateChange = (): void => {
        if (closedByUs) return
        const state = pc.connectionState
        if (state === 'connected' || state === 'connecting') {
          clearDisconnectGrace()
          return
        }
        if (state === 'failed' || state === 'closed') {
          clearDisconnectGrace()
          sendControl({ type: 'webrtc-closed', reason: `WebRTC peer ${state}` })
          notifyClosed(`WebRTC 连接已断开（${state}）。`)
          return
        }
        if (state === 'disconnected' && disconnectGraceTimer === undefined) {
          disconnectGraceTimer = globalThis.setTimeout(() => {
            disconnectGraceTimer = undefined
            if (closedByUs || pc.connectionState !== 'disconnected') return
            sendControl({ type: 'webrtc-closed', reason: 'WebRTC peer disconnected' })
            notifyClosed('WebRTC 连接已断开（disconnected）。')
          }, DISCONNECTED_GRACE_MS)
        }
      }

      const close = (): void => {
        if (closedByUs) return
        closedByUs = true
        peerAbort.abort()
        detachOuterAbort()
        clearDisconnectGrace()
        if (levelTimer !== undefined) { globalThis.clearInterval(levelTimer); levelTimer = undefined }
        if (statsTimer !== undefined) { globalThis.clearInterval(statsTimer); statsTimer = undefined }
        rawAudioTrack.removeEventListener('ended', onMicEnded)
        rawAudioTrack.removeEventListener('mute', onMicMute)
        rawAudioTrack.removeEventListener('unmute', onMicUnmute)
        videoTrack.removeEventListener('ended', onVideoEnded)
        pc.removeEventListener('connectionstatechange', onConnectionStateChange)
        disconnectAudioNode(micSource, 'webrtc micSource disconnect skipped')
        disconnectAudioNode(micAnalyser, 'webrtc micAnalyser disconnect skipped')
        disconnectAudioNode(remoteSource, 'webrtc remoteSource disconnect skipped')
        disconnectAudioNode(remoteAnalyser, 'webrtc remoteAnalyser disconnect skipped')
        if (audioElement !== undefined) {
          audioElement.pause()
          audioElement.srcObject = null
          audioElement = undefined
        }
        closeSocketQuietly(socket, 'webrtc control socket close skipped', 1000)
        socket = undefined
        disposePrepared()
      }

      rawAudioTrack.addEventListener('ended', onMicEnded)
      rawAudioTrack.addEventListener('mute', onMicMute)
      rawAudioTrack.addEventListener('unmute', onMicUnmute)
      videoTrack.addEventListener('ended', onVideoEnded)
      pc.addEventListener('connectionstatechange', onConnectionStateChange)

      try {
        onRemoteStreamReady = mountRemoteAudio
        if (remoteAudioStream !== undefined) mountRemoteAudio(remoteAudioStream)

        const controlSocket = new WebSocket(socketUrl)
        socket = controlSocket
        controlSocket.addEventListener('message', (event: MessageEvent) => {
          if (closedByUs || typeof event.data !== 'string') return
          const raw = event.data
          const payloadRaw = extractWebRtcSendPayloadRaw(raw)
          if (payloadRaw !== undefined) {
            if (payloadRaw.includes('response.create')) {
              try {
                const p: unknown = JSON.parse(payloadRaw)
                if (isPlainRecord(p) && p.type === 'response.create') unmutePlaybackIfAllowed()
              } catch { return }
            }
            channelHub.send(payloadRaw)
            return
          }
          let parsed: unknown
          try { parsed = JSON.parse(raw) } catch { return }
          if (!isPlainRecord(parsed)) return
          if (parsed.type === 'clear-audio') { clearPlayback(); return }
          if (parsed.type !== 'webrtc-send' || !isPlainRecord(parsed.payload)) return
          if (parsed.payload.type === 'response.create') unmutePlaybackIfAllowed()
          channelHub.send(JSON.stringify(parsed.payload))
        })
        controlSocket.addEventListener('close', (event: CloseEvent) => {
          notifyClosed(event.reason || 'WebRTC control channel closed.', { code: event.code, serverClosed: true })
        })
        await Promise.all([
          raceWithAbort(pc.setRemoteDescription({ type: 'answer', sdp: options.answerSdp }), peerAbort.signal),
          waitForSocketOpen(controlSocket, peerAbort.signal),
        ])

        if (options.skydive) {
          sendControl({ type: 'skydive-input', muted })
          if (boundViewport !== undefined) {
            sendControl({ type: 'webrtc-viewport', viewport: boundViewport })
          }
        }

        const relayInbound = (rawJson: string): void => {
          if (TRIGGER_TYPES.some(tag => rawJson.includes(tag))) {
            let parsed: unknown
            try { parsed = JSON.parse(rawJson) } catch { return }
            if (!isPlainRecord(parsed)) return
            const eventType = typeof parsed.type === 'string' ? parsed.type : ''
            if (eventType === 'session.updated') {
              sessionReady = true
              speechActive = false
              responseActive = false
              syncVideoUplink()
            }
            if (eventType === 'input_audio_buffer.speech_started') {
              speechActive = true
            }
            if (eventType === 'input_audio_buffer.speech_stopped') {
              speechActive = false
              if (!isTurnBusy() && pendingVideoSync) syncVideoUplink()
            }
            if (eventType === 'response.created' || eventType === 'response.function_call_arguments.done') {
              responseActive = true
            }
            if (eventType === 'response.done' || eventType === 'response.cancelled' || eventType === 'error') {
              speechActive = false
              responseActive = false
              if (pendingVideoSync) syncVideoUplink()
            }
            if (eventType === 'response.created' || eventType === 'output_audio_buffer.started') {
              unmutePlaybackIfAllowed()
            }
            if (eventType === 'input_audio_buffer.speech_started' || eventType === 'response.function_call_arguments.done') {
              applyQosPreset(qos.boost('turbo'))
            }
          }
          sendControlRaw(`{"type":"webrtc-event","payload":${rawJson}}`)
        }
        channelHub.bindHandlers({
          onFirstOpen: () => {
            sendControl({ type: 'webrtc-open' })
          },
          onMessage: relayInbound,
          onAllClosed: (reason: string) => {
            sendControl({ type: 'webrtc-closed', reason })
            notifyClosed(reason)
          },
        })

        // Real-time input/output RMS metering for orb visuals and barge-in echo gating.
        const micBuf = micAnalyser ? new Uint8Array(new ArrayBuffer(micAnalyser.fftSize)) : undefined
        const remoteBuf = remoteAnalyser ? new Uint8Array(new ArrayBuffer(remoteAnalyser.fftSize)) : undefined
        levelTimer = globalThis.setInterval(() => {
          if (closedByUs) return
          if (!muted && micAnalyser && micBuf && options.onInputLevel) {
            smoothedInput = smoothLevel(smoothedInput, rmsFromAnalyser(micAnalyser, micBuf))
            if (smoothedInput >= 0.04) applyQosPreset(qos.boost('speech'))
            const quantized = smoothedInput < 0.004 ? 0 : quantizeLevel(smoothedInput)
            if (quantized !== lastEmittedInput) {
              lastEmittedInput = quantized
              options.onInputLevel(quantized)
            }
          }
          if (remoteAnalyser && remoteBuf && (options.onOutputLevel || options.onPlaybackIdle)) {
            const rms = audioElement?.muted ? 0 : rmsFromAnalyser(remoteAnalyser, remoteBuf)
            smoothedOutput = smoothLevel(smoothedOutput, rms, 0.55, 0.25)
            const wasPlaying = playingOutput
            playingOutput = smoothedOutput >= 0.008
            if (options.onOutputLevel) {
              const quantized = smoothedOutput < 0.004 ? 0 : quantizeLevel(smoothedOutput)
              if (quantized !== lastEmittedOutput) {
                lastEmittedOutput = quantized
                options.onOutputLevel(quantized)
              }
            }
            if (wasPlaying && !playingOutput) options.onPlaybackIdle?.()
          }
        }, LEVEL_POLL_INTERVAL_MS)

        // Real-time outbound-rtp stats telemetry powering adaptive QoS and zero-frame stall detection.
        if (typeof pc.getStats === 'function') {
          statsTimer = globalThis.setInterval(() => {
            if (closedByUs) return
            void pc.getStats().then((report) => {
              if (closedByUs) return
              const items: Record<string, unknown>[] = []
              report.forEach((value: unknown) => {
                if (isPlainRecord(value)) items.push(value)
              })
              const extracted = extractVideoTelemetryFromStats(items, previousVideoSample)
              if (extracted === undefined) return
              previousVideoSample = extracted.sample
              if (options.skydive && boundViewport !== undefined && extracted.telemetry.width > 0 && extracted.telemetry.height > 0) {
                const prevSize = boundViewport.encodedFrameSize
                const sizeChanged = prevSize === undefined
                  || prevSize.width !== extracted.telemetry.width
                  || prevSize.height !== extracted.telemetry.height
                if (sizeChanged) {
                  boundViewport = enrichViewportWithEncodedAspect(boundViewport, extracted.telemetry.width, extracted.telemetry.height)
                  if (boundViewport !== undefined) sendControl({ type: 'webrtc-viewport', viewport: boundViewport })
                }
              }
              if (awaitingKeyframeBarrier && extracted.telemetry.framesSent > keyframeBaselineFramesSent) {
                awaitingKeyframeBarrier = false
                if (options.skydive && boundViewport !== undefined) {
                  sendControl({ type: 'webrtc-viewport', viewport: boundViewport })
                }
              }
              if (muted || extracted.telemetry.framesSent > 0) {
                zeroFramePolls = 0
                if (extracted.telemetry.framesSent > 0) loggedVideoStall = false
              } else if (++zeroFramePolls >= ZERO_FRAME_STALL_POLLS && !loggedVideoStall) {
                loggedVideoStall = true
                console.warn('[avenlo-voice] webrtc-video stalled: 0 framesSent across 3 polls while unmuted')
              }
              applyQosPreset(qos.observeStats({
                bitrateKbps: extracted.telemetry.bitrateKbps,
                framesSent: extracted.telemetry.framesSent,
              }))
              const qosProfile = qos.currentProfile
              const mediaState: LiveVideoMediaState = muted || videoTrack.readyState !== 'live' || zeroFramePolls >= ZERO_FRAME_STALL_POLLS
                ? 'video_unavailable'
                : extracted.telemetry.fps > 0 && extracted.telemetry.fps <= 5
                  ? 'low_fps_video'
                  : extracted.telemetry.framesSent > 0 ? 'live_video' : 'video_unavailable'
              const telemetry: LiveVideoTelemetry = {
                ...extracted.telemetry,
                mediaState,
                qosProfile,
                estimatedSavingsPct: estimateWebRtcSavingsPct(qosProfile),
              }
              if (!loggedCodec && telemetry.framesSent > 0) {
                loggedCodec = true
                console.info(
                  `[avenlo-voice] webrtc-video codec=${telemetry.codec} `
                  + `${telemetry.width}x${telemetry.height}@${telemetry.fps}fps `
                  + `bitrate=${telemetry.bitrateKbps}kbps qos=${qosProfile}`,
                )
              }
              options.onVideoTelemetry?.(telemetry)
            }).catch((error: unknown) => {
              logAudioFallback('WebRTC getStats poll skipped', error)
            })
          }, STATS_POLL_INTERVAL_MS)
        }

        const negotiatedH264 = answerSdpHasH264Video(options.answerSdp)
        peerReturned = true
        return {
          localStream: micStream,
          screenStream,
          captureLabel: `webrtc-${negotiatedH264 ? 'h264' : 'video'}:${videoTrack.label || 'screen'}`,
          isMicrophoneUsable: () => !closedByUs
            && rawAudioTrack.readyState === 'live'
            && processedAudioTrack.readyState === 'live',
          isPlayingOutput: () => playingOutput,
          setMuted(nextMuted: boolean): void {
            if (closedByUs) return
            const changed = muted !== nextMuted
            muted = nextMuted
            if (nextMuted) speechActive = false
            setMicTracksEnabled(!nextMuted)
            syncVideoUplink()
            if (nextMuted) {
              playbackSuppressed = true
              if (audioElement !== undefined) audioElement.muted = true
              smoothedInput = 0
              lastEmittedInput = 0
              options.onInputLevel?.(0)
            }
            if (options.skydive && changed) {
              sendControl({ type: 'skydive-input', muted: nextMuted })
            }
          },
          clearPlayback,
          close,
        }
      } catch (error) {
        close()
        throw error
      }
    },
  }
}
