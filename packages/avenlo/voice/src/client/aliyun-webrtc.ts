/**
 * Browser / Electron native WebRTC peer for Alibaba Cloud Model Studio (`qwen3.8-omni-flash-realtime`):
 * streams continuous hardware-encoded H.264 desktop video (`getDisplayMedia`) + bidirectional Opus audio
 * over a single `RTCPeerConnection`, bridging `oai-events` DataChannel JSON frames to Avenlo Host.
 * @module @deepseek-ai/dsh-avenlo-voice/src/client/aliyun-webrtc
 */
import { isPlainRecord } from '@deepseek-ai/dsh-client-ui-primitives'
import { LiveCallError, type LiveVideoTelemetry } from './api.js'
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
import { raceWithAbort, throwIfAborted, waitForSocketOpen } from './capture-prepare.js'
import { rmsFromAnalyser, smoothLevel } from './levels.js'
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
const MAX_BUFFERED_INBOUND_EVENTS = 64

/** Minimum screen video capture constraints prioritizing crisp UI text at smooth H.264 cadence. */
export const SKYDIVE_VIDEO_CONSTRAINTS: MediaTrackConstraints = {
  width: { ideal: 1280, max: 1920 },
  height: { ideal: 720, max: 1080 },
  frameRate: { ideal: VIDEO_TARGET_FPS, max: VIDEO_MAX_FPS },
}

/** Return whether this runtime exposes native WebRTC (`RTCPeerConnection`) and screen capture (`getDisplayMedia`). */
export function canUseAliyunWebRtc(): boolean {
  if (typeof globalThis.RTCPeerConnection !== 'function' || typeof navigator === 'undefined') return false
  const devices: unknown = Reflect.get(navigator, 'mediaDevices')
  return typeof devices === 'object' && devices !== null && typeof Reflect.get(devices, 'getDisplayMedia') === 'function'
}

/**
 * Reorder WebRTC video codec capabilities so H.264 profiles (`packetization-mode=1`,
 * Constrained Baseline `42e0` / Main `4d00` / High `6400`) and paired RTX take highest priority.
 * @param codecs - Codec list returned by `RTCRtpSender.getCapabilities('video')?.codecs`.
 * @returns H.264-first ordered codec list suitable for `RTCRtpTransceiver.setCodecPreferences`.
 */
export function prioritizeH264Codecs(codecs: readonly RTCRtpCodec[]): RTCRtpCodec[] {
  if (codecs.length === 0) return []
  const rankH264 = (codec: RTCRtpCodec): number => {
    const fmtp = (codec.sdpFmtpLine ?? '').toLowerCase()
    const hasPacketization1 = fmtp.includes('packetization-mode=1')
    if (hasPacketization1 && fmtp.includes('profile-level-id=42e0')) return 0
    if (hasPacketization1 && fmtp.includes('profile-level-id=4d00')) return 1
    if (hasPacketization1 && fmtp.includes('profile-level-id=6400')) return 2
    if (hasPacketization1) return 3
    return 4
  }
  const h264 = codecs
    .filter(codec => codec.mimeType.toLowerCase() === 'video/h264')
    .sort((a, b) => rankH264(a) - rankH264(b))
  if (h264.length === 0) return [...codecs]
  const rtx = codecs.filter(codec => codec.mimeType.toLowerCase() === 'video/rtx')
  const others = codecs.filter((codec) => {
    const mime = codec.mimeType.toLowerCase()
    return mime !== 'video/h264' && mime !== 'video/rtx'
  })
  return [...h264, ...rtx, ...others]
}

/**
 * Deterministically move all H.264 payload types (and their paired RTX payload types) to the front
 * of the `m=video` media line in an Offer SDP as a belt-and-suspenders guarantee alongside `setCodecPreferences`.
 * @param sdp - Raw Offer SDP string.
 * @returns Offer SDP with H.264 prioritized on `m=video` (or unchanged if no `m=video` / H.264 exists).
 */
export function preferH264InSdp(sdp: string): string {
  const eol = sdp.includes('\r\n') ? '\r\n' : '\n'
  const lines = sdp.split(/\r?\n/u)
  const videoStart = lines.findIndex(line => line.startsWith('m=video '))
  if (videoStart < 0) return sdp
  let videoEnd = lines.length
  for (let i = videoStart + 1; i < lines.length; i += 1) {
    if (lines[i]?.startsWith('m=')) {
      videoEnd = i
      break
    }
  }
  const h264Pts = new Set<string>()
  const rtxByApt = new Map<string, string[]>()
  for (let i = videoStart + 1; i < videoEnd; i += 1) {
    const line = lines[i] ?? ''
    const rtpmap = /^a=rtpmap:(\d+)\s+H264\/\d+/iu.exec(line)
    if (rtpmap?.[1]) {
      h264Pts.add(rtpmap[1])
      continue
    }
    const apt = /^a=fmtp:(\d+)\s+.*\bapt=(\d+)\b/iu.exec(line)
    if (apt?.[1] && apt[2]) {
      const list = rtxByApt.get(apt[2]) ?? []
      list.push(apt[1])
      rtxByApt.set(apt[2], list)
    }
  }
  if (h264Pts.size === 0) return sdp
  const mParts = (lines[videoStart] ?? '').trim().split(/\s+/u)
  if (mParts.length < 4) return sdp
  const header = mParts.slice(0, 3)
  const payloadTypes = mParts.slice(3)
  const prioritized: string[] = []
  const seen = new Set<string>()
  for (const pt of payloadTypes) {
    if (!h264Pts.has(pt) || seen.has(pt)) continue
    seen.add(pt)
    prioritized.push(pt)
    for (const rtxPt of rtxByApt.get(pt) ?? []) {
      if (payloadTypes.includes(rtxPt) && !seen.has(rtxPt)) {
        seen.add(rtxPt)
        prioritized.push(rtxPt)
      }
    }
  }
  for (const pt of payloadTypes) {
    if (!seen.has(pt)) {
      seen.add(pt)
      prioritized.push(pt)
    }
  }
  lines[videoStart] = [...header, ...prioritized].join(' ')
  return lines.join(eol)
}

interface OutboundVideoSample {
  readonly bytesSent: number
  readonly framesSent: number
  readonly timestampMs: number
}

/**
 * Extract real negotiated video codec, FPS, resolution, and bitrate telemetry from an `RTCStatsReport`.
 * @param stats - Live WebRTC stats map returned by `RTCPeerConnection.getStats()`.
 * @param previous - Optional previous outbound video sample for delta bitrate/FPS calculation.
 * @returns Parsed {@link LiveVideoTelemetry} and sample state, or `undefined` if no outbound video report exists.
 */
export function extractVideoTelemetryFromStats(
  stats: Iterable<Record<string, unknown>>,
  previous?: OutboundVideoSample,
): { readonly telemetry: LiveVideoTelemetry; readonly sample: OutboundVideoSample } | undefined {
  const codecs = new Map<string, string>()
  let outbound: Record<string, unknown> | undefined
  for (const report of stats) {
    if (report.type === 'codec' && typeof report.id === 'string' && typeof report.mimeType === 'string') {
      codecs.set(report.id, report.mimeType)
    } else if (report.type === 'outbound-rtp' && (report.kind === 'video' || report.mediaType === 'video')) {
      outbound = report
    }
  }
  if (outbound === undefined) return undefined
  const bytesSent = typeof outbound.bytesSent === 'number' && Number.isFinite(outbound.bytesSent) ? outbound.bytesSent : 0
  const framesSent = typeof outbound.framesSent === 'number' && Number.isFinite(outbound.framesSent) ? outbound.framesSent : 0
  const timestampMs = typeof outbound.timestamp === 'number' && Number.isFinite(outbound.timestamp) ? outbound.timestamp : Date.now()
  const dtMs = previous !== undefined && timestampMs > previous.timestampMs ? timestampMs - previous.timestampMs : 0
  const reportedFps = typeof outbound.framesPerSecond === 'number' && Number.isFinite(outbound.framesPerSecond)
    ? outbound.framesPerSecond
    : undefined
  const derivedFps = dtMs > 0 && framesSent >= (previous?.framesSent ?? 0)
    ? ((framesSent - (previous?.framesSent ?? 0)) * 1000) / dtMs
    : 0
  const fps = Math.round((reportedFps ?? derivedFps) * 10) / 10
  const bitrateKbps = dtMs > 0 && bytesSent >= (previous?.bytesSent ?? 0)
    ? Math.round(((bytesSent - (previous?.bytesSent ?? 0)) * 8) / dtMs)
    : 0
  const rawMime = typeof outbound.codecId === 'string' ? codecs.get(outbound.codecId) : undefined
  const codec = rawMime ? rawMime.replace(/^video\//iu, '').toUpperCase() : 'UNKNOWN'
  const width = typeof outbound.frameWidth === 'number' && Number.isFinite(outbound.frameWidth) ? Math.round(outbound.frameWidth) : 0
  const height = typeof outbound.frameHeight === 'number' && Number.isFinite(outbound.frameHeight) ? Math.round(outbound.frameHeight) : 0
  return {
    telemetry: {
      transport: 'aliyun-webrtc',
      codec,
      fps,
      width,
      height,
      bitrateKbps,
      framesSent,
      capturedAt: Date.now(),
    },
    sample: { bytesSent, framesSent, timestampMs },
  }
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

async function waitForIceGathering(pc: RTCPeerConnection, signal: AbortSignal): Promise<void> {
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
        if (event.candidate === null) {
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
  const [micStream, screenStream] = await (async (): Promise<[MediaStream, MediaStream]> => {
    let mic: MediaStream | undefined
    let screen: MediaStream | undefined
    let settledFailed = false
    try {
      const screenPromise = raceWithAbort(
        navigator.mediaDevices.getDisplayMedia({ video: SKYDIVE_VIDEO_CONSTRAINTS, audio: false }),
        signal,
      ).then((stream) => {
        if (settledFailed) {
          stopMediaStream(stream)
          return stream
        }
        screen = stream
        return stream
      })
      const micPromise = captureMicrophone(signal).then((stream) => {
        if (settledFailed) {
          stopMediaStream(stream)
          return stream
        }
        mic = stream
        return stream
      })
      return await Promise.all([micPromise, screenPromise])
    } catch (error) {
      settledFailed = true
      stopMediaStream(mic)
      stopMediaStream(screen)
      throw error
    }
  })()

  const audioTracks = micStream.getAudioTracks()
  const videoTracks = screenStream.getVideoTracks()
  if (audioTracks.length === 0 || videoTracks.length === 0) {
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

  let dspGraph: WebRtcMicDenoiserGraph | undefined
  try {
    dspGraph = await createWebRtcMicDenoiserGraph(micStream, signal)
    throwIfAborted(signal)
  } catch (error) {
    dspGraph?.dispose()
    stopMediaStream(micStream)
    stopMediaStream(screenStream)
    throw error
  }
  const processedAudioTrack = dspGraph?.processedTrack ?? rawAudioTrack
  const outboundMicStream = dspGraph?.processedStream ?? micStream
  const setMicTracksEnabled = (enabled: boolean): void => {
    rawAudioTrack.enabled = enabled
    if (processedAudioTrack !== rawAudioTrack) {
      processedAudioTrack.enabled = enabled
    }
  }
  setMicTracksEnabled(false)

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
  let dataChannelOpened = false
  let onDataChannelOpen: (() => void) | undefined
  let onDataChannelMessage: ((payload: Record<string, unknown>) => void) | undefined
  let onDataChannelClosed: ((reason: string) => void) | undefined
  const bufferedInbound: Record<string, unknown>[] = []

  const disposePrepared = (): void => {
    if (disposed) return
    disposed = true
    try { dataChannel.close() } catch (error) { logAudioFallback('WebRTC oai-events DataChannel close skipped', error) }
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
  const videoTransceiver = pc.addTransceiver(videoTrack, { direction: 'sendonly', streams: [screenStream] })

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

  const dataChannel = pc.createDataChannel('oai-events')
  dataChannel.addEventListener('open', () => {
    if (disposed) return
    dataChannelOpened = true
    onDataChannelOpen?.()
  })
  dataChannel.addEventListener('message', (event: MessageEvent) => {
    if (disposed || typeof event.data !== 'string') return
    let parsed: unknown
    try {
      parsed = JSON.parse(event.data)
    } catch {
      return
    }
    if (!isPlainRecord(parsed)) return
    if (onDataChannelMessage !== undefined) {
      onDataChannelMessage(parsed)
    } else {
      if (bufferedInbound.length >= MAX_BUFFERED_INBOUND_EVENTS) bufferedInbound.shift()
      bufferedInbound.push(parsed)
    }
  })
  dataChannel.addEventListener('close', () => {
    if (!disposed) onDataChannelClosed?.('WebRTC oai-events DataChannel closed.')
  })

  let offerSdp: string
  try {
    const offer = await raceWithAbort(pc.createOffer(), signal)
    const prioritizedSdp = preferH264InSdp(offer.sdp ?? '')
    await raceWithAbort(pc.setLocalDescription({ type: 'offer', sdp: prioritizedSdp }), signal)
    await waitForIceGathering(pc, signal)
    const gathered = pc.localDescription?.sdp ?? prioritizedSdp
    offerSdp = preferH264InSdp(gathered)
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
      let playingOutput = false
      let playbackSuppressed = muted
      let previousVideoSample: OutboundVideoSample | undefined
      let loggedCodec = false
      let closeNotified = false
      const qos = new AdaptiveWebRtcVideoQos(undefined, { speedPriority: options.skydive !== false })

      const applyQosPreset = (preset: WebRtcVideoQosPreset | undefined): void => {
        if (closedByUs || preset === undefined) return
        if (typeof videoTransceiver.sender.getParameters !== 'function'
          || typeof videoTransceiver.sender.setParameters !== 'function') return
        try {
          const params = videoTransceiver.sender.getParameters()
          const encodings = params.encodings.length > 0 ? params.encodings : [{}]
          encodings[0] = {
            ...encodings[0],
            maxBitrate: preset.maxBitrateBps,
            maxFramerate: preset.maxFramerate,
          }
          void videoTransceiver.sender.setParameters({
            ...params,
            encodings,
            degradationPreference: preset.degradationPreference,
          }).catch((error: unknown) => {
            logAudioFallback(`WebRTC adaptive QoS(${preset.profile}) skipped`, error)
          })
        } catch (error) {
          logAudioFallback(`WebRTC adaptive QoS(${preset.profile}) read skipped`, error)
        }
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
        options.onOutputLevel?.(0)
        if (wasPlaying) options.onPlaybackIdle?.()
      }

      const sendControl = (msg: Record<string, unknown>): void => {
        if (closedByUs || socket === undefined || socket.readyState !== WebSocket.OPEN) return
        try {
          socket.send(JSON.stringify(msg))
        } catch (error) {
          logAudioFallback('WebRTC control socket send skipped', error)
        }
      }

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

        await raceWithAbort(
          pc.setRemoteDescription({ type: 'answer', sdp: options.answerSdp }),
          peerAbort.signal,
        )

        const controlSocket = new WebSocket(socketUrl)
        socket = controlSocket
        controlSocket.addEventListener('message', (event: MessageEvent) => {
          if (closedByUs || typeof event.data !== 'string') return
          let parsed: unknown
          try {
            parsed = JSON.parse(event.data)
          } catch {
            return
          }
          if (!isPlainRecord(parsed)) return
          if (parsed.type === 'clear-audio') {
            clearPlayback()
            return
          }
          if (parsed.type !== 'webrtc-send' || !isPlainRecord(parsed.payload)) return
          if (parsed.payload.type === 'response.create') unmutePlaybackIfAllowed()
          if (dataChannel.readyState === 'open') {
            try {
              dataChannel.send(JSON.stringify(parsed.payload))
            } catch (error) {
              logAudioFallback('WebRTC oai-events DataChannel send skipped', error)
            }
          }
        })
        controlSocket.addEventListener('close', (event: CloseEvent) => {
          notifyClosed(event.reason || 'WebRTC control channel closed.', { code: event.code, serverClosed: true })
        })
        await waitForSocketOpen(controlSocket, peerAbort.signal)

        if (options.skydive) {
          sendControl({ type: 'skydive-input', muted })
        }

        const relayInbound = (payload: Record<string, unknown>): void => {
          const eventType = typeof payload.type === 'string' ? payload.type : ''
          if (eventType === 'response.created' || eventType === 'output_audio_buffer.started') {
            unmutePlaybackIfAllowed()
          }
          if (eventType === 'input_audio_buffer.speech_started' || eventType === 'response.function_call_arguments.done') {
            applyQosPreset(qos.boost(eventType === 'response.function_call_arguments.done' ? 'turbo' : 'speech'))
          }
          sendControl({ type: 'webrtc-event', payload })
        }
        onDataChannelMessage = relayInbound
        onDataChannelOpen = (): void => {
          sendControl({ type: 'webrtc-open' })
        }
        onDataChannelClosed = (reason: string): void => {
          sendControl({ type: 'webrtc-closed', reason })
          notifyClosed(reason)
        }
        if (dataChannelOpened || dataChannel.readyState === 'open') {
          sendControl({ type: 'webrtc-open' })
        }
        for (const buffered of bufferedInbound.splice(0)) {
          relayInbound(buffered)
        }

        // Real-time input/output RMS metering for orb visuals and barge-in echo gating.
        const micBuf = micAnalyser ? new Uint8Array(new ArrayBuffer(micAnalyser.fftSize)) : undefined
        const remoteBuf = remoteAnalyser ? new Uint8Array(new ArrayBuffer(remoteAnalyser.fftSize)) : undefined
        levelTimer = globalThis.setInterval(() => {
          if (closedByUs) return
          if (!muted && micAnalyser && micBuf && options.onInputLevel) {
            smoothedInput = smoothLevel(smoothedInput, rmsFromAnalyser(micAnalyser, micBuf))
            if (smoothedInput >= 0.04) applyQosPreset(qos.boost('speech'))
            options.onInputLevel(smoothedInput < 0.004 ? 0 : smoothedInput)
          }
          if (remoteAnalyser && remoteBuf && (options.onOutputLevel || options.onPlaybackIdle)) {
            const rms = audioElement?.muted ? 0 : rmsFromAnalyser(remoteAnalyser, remoteBuf)
            smoothedOutput = smoothLevel(smoothedOutput, rms, 0.55, 0.25)
            const wasPlaying = playingOutput
            playingOutput = smoothedOutput >= 0.008
            options.onOutputLevel?.(smoothedOutput < 0.004 ? 0 : smoothedOutput)
            if (wasPlaying && !playingOutput) options.onPlaybackIdle?.()
          }
        }, LEVEL_POLL_INTERVAL_MS)

        // Real-time H.264 outbound-rtp stats telemetry (skipped in speed-priority mode when no listener consumes it).
        const needsStatsPoll = options.onVideoTelemetry !== undefined || options.skydive === false
        if (needsStatsPoll && typeof pc.getStats === 'function') {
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
              applyQosPreset(qos.observeStats({
                bitrateKbps: extracted.telemetry.bitrateKbps,
                framesSent: extracted.telemetry.framesSent,
              }))
              const qosProfile = qos.currentProfile
              const telemetry: LiveVideoTelemetry = {
                ...extracted.telemetry,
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

        peerReturned = true
        return {
          localStream: micStream,
          screenStream,
          captureLabel: `webrtc-h264:${videoTrack.label || 'screen'}`,
          isMicrophoneUsable: () => !closedByUs
            && rawAudioTrack.readyState === 'live'
            && processedAudioTrack.readyState === 'live',
          isPlayingOutput: () => playingOutput,
          setMuted(nextMuted: boolean): void {
            if (closedByUs) return
            const changed = muted !== nextMuted
            muted = nextMuted
            setMicTracksEnabled(!nextMuted)
            if (nextMuted) {
              playbackSuppressed = true
              if (audioElement !== undefined) audioElement.muted = true
              smoothedInput = 0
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
