/**
 * Dual WebRTC DataChannel hub supporting both client-created `oai-events` and server-created
 * `txt` channels with single-open notification, outbound buffering, `event_id` deduplication,
 * and Answer SDP H.264 verification.
 * @module @deepseek-ai/dsh-avenlo-voice/src/client/aliyun-webrtc-channel
 */
import { isPlainRecord } from '@deepseek-ai/dsh-client-ui-primitives'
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
