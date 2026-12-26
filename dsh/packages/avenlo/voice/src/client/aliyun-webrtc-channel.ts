/**
 * Dual WebRTC DataChannel hub supporting both client-created `oai-events` and server-created
 * `txt` channels with single-open notification, outbound buffering, `event_id` deduplication,
 * and Answer SDP H.264 verification.
 * @module @deepseek-ai/dsh-avenlo-voice/src/client/aliyun-webrtc-channel
 */
import { isPlainRecord } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type { LiveVideoTelemetry } from './api.js'
import { logAudioFallback } from './audio-utils.js'

const MAX_BUFFERED_INBOUND_EVENTS = 64
const MAX_BUFFERED_OUTBOUND_EVENTS = 32
const MAX_SEEN_EVENT_IDS = 128

/** Origin of an attached WebRTC DataChannel. */
export type WebRtcChannelOrigin = 'local' | 'remote'

interface TrackedChannel {
  readonly channel: RTCDataChannel
  readonly origin: WebRtcChannelOrigin
  readonly label: string
  readonly onOpen: () => void
  readonly onMessage: (event: MessageEvent) => void
  readonly onClose: () => void
}

/** Callbacks bound once the WebSocket control bridge finishes opening. */
export interface WebRtcDataChannelHandlers {
  readonly onFirstOpen: (label: string, origin: WebRtcChannelOrigin) => void
  readonly onMessage: (rawJson: string) => void
  readonly onAllClosed: (reason: string) => void
}

/** Normalized `[0..1]` active desktop content rect inside an encoded WebRTC frame. */
export interface ClientWebRtcEncodedContentRect {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
}

/** Client-side WebRTC stream viewport metadata queried from the Electron preload bridge. */
export interface ClientWebRtcStreamViewport {
  readonly displayId: string
  readonly physicalBounds: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
  readonly logicalBounds: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
  readonly dpiScale: number
  readonly captureEpoch: number
  readonly encodedFrameSize?: { readonly width: number; readonly height: number }
  readonly encodedContentRect?: ClientWebRtcEncodedContentRect
}

/** Compute aspect-preserving H.264 `MediaTrackConstraints` so 16:10 displays keep native ratio without 16:9 distortion. */
export function computeAspectPreservingVideoConstraints(
  nativeWidth: number,
  nativeHeight: number,
  options: { readonly idealWidth?: number; readonly maxWidth?: number; readonly maxHeight?: number; readonly maxFps?: number } = {},
): MediaTrackConstraints | undefined {
  if (!Number.isFinite(nativeWidth) || nativeWidth <= 0 || !Number.isFinite(nativeHeight) || nativeHeight <= 0) {
    return undefined
  }
  const idealWidth = options.idealWidth ?? 1280
  const maxWidth = options.maxWidth ?? 1920
  const maxHeight = options.maxHeight ?? 1200
  const aspect = nativeWidth / nativeHeight
  let targetW = Math.min(nativeWidth, idealWidth)
  let targetH = targetW / aspect
  if (targetH > maxHeight) {
    targetH = maxHeight
    targetW = targetH * aspect
  }
  const evenW = Math.max(2, Math.min(maxWidth, Math.round(targetW / 2) * 2))
  const evenH = Math.max(2, Math.min(maxHeight, Math.round(targetH / 2) * 2))
  return {
    width: { ideal: evenW, max: maxWidth },
    height: { ideal: evenH, max: maxHeight },
    aspectRatio: { ideal: Number(aspect.toFixed(6)) },
    ...(options.maxFps === undefined ? {} : { frameRate: { ideal: options.maxFps, max: options.maxFps } }),
  }
}

/** Enrich a bound desktop viewport with actual encoded frame dimensions and pillarbox/letterbox un-padding rect. */
export function enrichViewportWithEncodedAspect(
  viewport: ClientWebRtcStreamViewport | undefined,
  encodedWidth: number | undefined,
  encodedHeight: number | undefined,
): ClientWebRtcStreamViewport | undefined {
  if (
    viewport === undefined
    || encodedWidth === undefined || !Number.isFinite(encodedWidth) || encodedWidth <= 0
    || encodedHeight === undefined || !Number.isFinite(encodedHeight) || encodedHeight <= 0
  ) {
    return viewport
  }
  const encW = Math.round(encodedWidth)
  const encH = Math.round(encodedHeight)
  const physAspect = viewport.physicalBounds.width / viewport.physicalBounds.height
  const encAspect = encW / encH
  let rect: ClientWebRtcEncodedContentRect = { left: 0, top: 0, width: 1, height: 1 }
  if (Math.abs(physAspect - encAspect) / Math.max(physAspect, encAspect) > 0.01) {
    if (encAspect > physAspect) {
      const width = physAspect / encAspect
      rect = { left: (1 - width) / 2, top: 0, width, height: 1 }
    } else {
      const height = encAspect / physAspect
      rect = { left: 0, top: (1 - height) / 2, width: 1, height }
    }
  }
  return {
    ...viewport,
    encodedFrameSize: { width: encW, height: encH },
    encodedContentRect: rect,
  }
}

/** Previous outbound video stats sample for delta FPS and bitrate calculation. */
export interface OutboundVideoSample {
  readonly bytesSent: number
  readonly framesSent: number
  readonly timestampMs: number
}

/**
 * Extract real negotiated video codec, FPS, resolution, and bitrate telemetry from an `RTCStatsReport`.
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

type ClientViewportRect = {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

function readViewportRect(raw: unknown): ClientViewportRect | undefined {
  if (!isPlainRecord(raw)) return undefined
  const { x, y, width, height } = raw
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

function parseClientWebRtcViewport(raw: unknown): ClientWebRtcStreamViewport | undefined {
  if (!isPlainRecord(raw)) return undefined
  const displayId = typeof raw.displayId === 'string' && raw.displayId.trim().length > 0 ? raw.displayId.trim() : undefined
  const physicalBounds = readViewportRect(raw.physicalBounds)
  const logicalBounds = readViewportRect(raw.logicalBounds)
  const dpiScale = typeof raw.dpiScale === 'number' && Number.isFinite(raw.dpiScale) && raw.dpiScale > 0 ? raw.dpiScale : undefined
  const captureEpoch = typeof raw.captureEpoch === 'number' && Number.isFinite(raw.captureEpoch) && raw.captureEpoch >= 1
    ? Math.trunc(raw.captureEpoch)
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
  return { displayId, physicalBounds, logicalBounds, dpiScale, captureEpoch }
}

/** Query the bound WebRTC display viewport from the Electron preload bridge when running on Desktop. */
export async function queryBoundDesktopViewport(): Promise<ClientWebRtcStreamViewport | undefined> {
  const desktopBridge: unknown = Reflect.get(globalThis, 'dshDesktop')
  if (!isPlainRecord(desktopBridge)) return undefined
  const reader = (desktopBridge as { readonly displayMediaViewport?: () => Promise<unknown> }).displayMediaViewport
  if (typeof reader !== 'function') return undefined
  try {
    const raw: unknown = await reader.call(desktopBridge)
    return parseClientWebRtcViewport(raw)
  } catch (error) {
    logAudioFallback('WebRTC displayMediaViewport query skipped', error)
    return undefined
  }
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

/**
 * Verify whether a WebRTC Answer SDP actually negotiated an active H.264 `m=video` media section.
 * @param answerSdp - Remote Answer SDP string returned by the gateway.
 * @returns `true` when `m=video` is active (non-zero port, not `a=inactive`) and advertises H.264.
 */
export function answerSdpHasH264Video(answerSdp: string): boolean {
  const sections = answerSdp.split(/\r?\n(?=m=)/u)
  const videoSection = sections.find(section => section.startsWith('m=video '))
  if (videoSection === undefined) return false
  const firstLine = videoSection.split(/\r?\n/u, 1)[0] ?? ''
  const port = Number(firstLine.trim().split(/\s+/u)[1])
  if (!Number.isFinite(port) || port <= 0) return false
  if (/^a=inactive\b/imu.test(videoSection)) return false
  return /\ba=rtpmap:\d+\s+H264\/\d+/iu.test(videoSection)
}

/**
 * Multiplex client-created `oai-events` and server-created `txt` WebRTC DataChannels behind
 * a single idempotent event stream so duplicate channel arrival or ordering never duplicates
 * `session.update`, transcripts, or desktop control calls.
 */
export class WebRtcDataChannelHub {
  private readonly channels: TrackedChannel[] = []
  private readonly bufferedInbound: string[] = []
  private readonly bufferedOutbound: string[] = []
  private readonly seenEventIds = new Set<string>()
  private handlers: WebRtcDataChannelHandlers | undefined
  private openedOnce = false
  private firstOpenedLabel: string | undefined
  private firstOpenedOrigin: WebRtcChannelOrigin | undefined
  private closed = false

  /**
   * Attach a local or server-created DataChannel to the hub.
   * @param channel - Browser/Electron `RTCDataChannel` instance.
   * @param origin - Whether the channel was created locally (`'local'`) or received via `datachannel` (`'remote'`).
   */
  attachChannel(channel: RTCDataChannel, origin: WebRtcChannelOrigin): void {
    if (this.closed) return
    if (this.channels.some(entry => entry.channel === channel)) return
    const channelName = channel.label || (origin === 'remote' ? 'remote' : 'oai-events')

    const onOpen = (): void => {
      if (this.closed) return
      console.info(`[avenlo-voice] webrtc datachannel open label=${channelName} origin=${origin}`)
      this.flushOutbound()
      if (!this.openedOnce) {
        this.openedOnce = true
        this.firstOpenedLabel = channelName
        this.firstOpenedOrigin = origin
        this.handlers?.onFirstOpen(channelName, origin)
      }
    }

    const onMessage = (event: MessageEvent): void => {
      if (this.closed || typeof event.data !== 'string') return
      const raw = event.data
      if (!raw.startsWith('{') || !raw.endsWith('}')) return
      if (this.isDuplicateEvent(raw)) return
      if (this.handlers !== undefined) {
        this.handlers.onMessage(raw)
      } else {
        if (this.bufferedInbound.length >= MAX_BUFFERED_INBOUND_EVENTS) this.bufferedInbound.shift()
        this.bufferedInbound.push(raw)
      }
    }

    const onClose = (): void => {
      if (this.closed) return
      const hasLiveChannel = this.channels.some(
        entry => entry.channel !== channel && (entry.channel.readyState === 'connecting' || entry.channel.readyState === 'open'),
      )
      if (hasLiveChannel) {
        console.info(`[avenlo-voice] webrtc datachannel closed label=${channelName} origin=${origin}; peer keeps live channel open`)
        return
      }
      this.handlers?.onAllClosed(`WebRTC ${channelName} DataChannel closed.`)
    }

    const entry: TrackedChannel = { channel, origin, label: channelName, onOpen, onMessage, onClose }
    this.channels.push(entry)
    channel.addEventListener('open', onOpen)
    channel.addEventListener('message', onMessage)
    channel.addEventListener('close', onClose)

    if (channel.readyState === 'open') {
      onOpen()
    }
  }

  /**
   * Bind inbound/lifecycle handlers once the Host control socket is ready and replay buffered events.
   * @param handlers - Downstream relay callbacks.
   */
  bindHandlers(handlers: WebRtcDataChannelHandlers): void {
    if (this.closed) return
    this.handlers = handlers
    if (this.openedOnce && this.firstOpenedLabel !== undefined && this.firstOpenedOrigin !== undefined) {
      handlers.onFirstOpen(this.firstOpenedLabel, this.firstOpenedOrigin)
    } else {
      const openEntry = this.pickOpenChannel()
      if (openEntry !== undefined) {
        this.openedOnce = true
        this.firstOpenedLabel = openEntry.label
        this.firstOpenedOrigin = openEntry.origin
        handlers.onFirstOpen(openEntry.label, openEntry.origin)
      }
    }
    this.flushOutbound()
    while (this.bufferedInbound.length > 0) {
      const buffered = this.bufferedInbound.shift()
      if (buffered === undefined) break
      try {
        handlers.onMessage(buffered)
      } catch (error) {
        logAudioFallback('WebRTC buffered inbound message handler skipped', error)
      }
    }
  }

  /**
   * Send one JSON string over the preferred open DataChannel (`txt` > `oai-events` > any open channel),
   * buffering briefly in FIFO order when no channel has reached `'open'` yet.
   * @param rawJson - Serialized JSON protocol frame.
   * @returns `true` if sent immediately, `false` if buffered or dropped.
   */
  send(rawJson: string): boolean {
    if (this.closed) return false
    const target = this.pickOpenChannel()
    if (target === undefined) {
      if (this.bufferedOutbound.length >= MAX_BUFFERED_OUTBOUND_EVENTS) this.bufferedOutbound.shift()
      this.bufferedOutbound.push(rawJson)
      return false
    }
    try {
      target.channel.send(rawJson)
      return true
    } catch (error) {
      logAudioFallback(`WebRTC ${target.label} DataChannel send skipped`, error)
      return false
    }
  }

  /** Close every attached DataChannel and clear all queues and deduplication state. */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.handlers = undefined
    this.bufferedInbound.length = 0
    this.bufferedOutbound.length = 0
    this.seenEventIds.clear()
    for (const entry of this.channels) {
      if (typeof entry.channel.removeEventListener === 'function') {
        entry.channel.removeEventListener('open', entry.onOpen)
        entry.channel.removeEventListener('message', entry.onMessage)
        entry.channel.removeEventListener('close', entry.onClose)
      }
      try {
        entry.channel.close()
      } catch (error) {
        logAudioFallback(`WebRTC ${entry.label} DataChannel close skipped`, error)
      }
    }
    this.channels.length = 0
  }

  private pickOpenChannel(): TrackedChannel | undefined {
    let localOpen: TrackedChannel | undefined
    let anyOpen: TrackedChannel | undefined
    for (const entry of this.channels) {
      if (entry.channel.readyState !== 'open') continue
      if (entry.origin === 'remote' && entry.label === 'txt') return entry
      if (entry.label === 'oai-events' && localOpen === undefined) localOpen = entry
      anyOpen ??= entry
    }
    return localOpen ?? anyOpen
  }

  private flushOutbound(): void {
    if (this.closed || this.bufferedOutbound.length === 0) return
    const target = this.pickOpenChannel()
    if (target === undefined) return
    for (const payload of this.bufferedOutbound.splice(0)) {
      try {
        target.channel.send(payload)
      } catch (error) {
        logAudioFallback(`WebRTC ${target.label} buffered DataChannel send skipped`, error)
      }
    }
  }

  private isDuplicateEvent(rawJson: string): boolean {
    if (!rawJson.includes('"event_id"')) return false
    try {
      const parsed: unknown = JSON.parse(rawJson)
      if (!isPlainRecord(parsed) || typeof parsed.event_id !== 'string' || parsed.event_id.length === 0) return false
      if (this.seenEventIds.has(parsed.event_id)) return true
      if (this.seenEventIds.size >= MAX_SEEN_EVENT_IDS) {
        const oldest = this.seenEventIds.values().next().value
        if (oldest !== undefined) this.seenEventIds.delete(oldest)
      }
      this.seenEventIds.add(parsed.event_id)
      return false
    } catch {
      return false
    }
  }
}
