/**
 * SDP validation and server-side Bearer-authenticated Offer/Answer exchange helpers for
 * Alibaba Cloud Model Studio WebRTC realtime sessions.
 * @module @deepseek-ai/dsh-avenlo-voice/src/aliyun/webrtc-sdp
 */
import { aliyunProviderFailure, LiveVoiceError } from '../failure.js'
import { briefErrorMessage } from '../host-utils.js'
import { aliyunWorkspaceHeaders } from './config.js'
import { abortError } from './client-wire-helpers.js'

const SDP_EXCHANGE_TIMEOUT_MS = 10_000
const MAX_OFFER_SDP_BYTES = 64 * 1024
const MAX_ANSWER_SDP_BYTES = 128 * 1024

/**
 * Validate a client-submitted WebRTC Offer SDP string before proxying to Model Studio.
 * @param raw - Untrusted `offerSdp` input from the HTTP route.
 * @returns Sanitized Offer SDP string, or `undefined` when malformed or oversized.
 */
export function validateOfferSdp(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0 || Buffer.byteLength(trimmed, 'utf8') > MAX_OFFER_SDP_BYTES) return undefined
  if (trimmed.includes('\0') || !trimmed.startsWith('v=0')) return undefined
  if (!/\r?\nm=(?:audio|video)\s+/u.test(trimmed)) return undefined
  return `${trimmed}\r\n`
}

/**
 * Check whether an SDP document advertises an H.264 video codec inside an `m=video` media section.
 * @param sdp - Offer or Answer SDP string.
 * @returns `true` when an `m=video` section contains an `H264` `a=rtpmap` entry.
 */
export function sdpContainsVideoH264(sdp: string): boolean {
  const sections = sdp.split(/\r?\n(?=m=)/u)
  const videoSection = sections.find(section => section.startsWith('m=video '))
  return videoSection !== undefined && /\ba=rtpmap:\d+\s+H264\/\d+/iu.test(videoSection)
}

/** Negotiated media summary extracted from a remote WebRTC Answer SDP. */
export interface AnswerSdpInspection {
  readonly hasVideo: boolean
  readonly hasH264Video: boolean
  readonly hasDataChannel: boolean
  readonly videoDirection: 'sendonly' | 'recvonly' | 'sendrecv' | 'inactive' | 'none'
}

/**
 * Inspect a remote WebRTC Answer SDP to verify actual video, H.264, and DataChannel negotiation.
 * @param answerSdp - Remote Answer SDP string.
 * @returns Negotiated media capabilities reported by the Answer SDP.
 */
export function inspectAnswerSdp(answerSdp: string): AnswerSdpInspection {
  const sections = answerSdp.split(/\r?\n(?=m=)/u)
  const videoSection = sections.find(section => section.startsWith('m=video '))
  const hasVideo = videoSection !== undefined
  const hasH264Video = sdpContainsVideoH264(answerSdp)
  const hasDataChannel = sections.some(section => section.startsWith('m=application '))
  let videoDirection: AnswerSdpInspection['videoDirection'] = 'none'
  if (videoSection !== undefined) {
    if (/^a=inactive\b/imu.test(videoSection)) videoDirection = 'inactive'
    else if (/^a=sendonly\b/imu.test(videoSection)) videoDirection = 'sendonly'
    else if (/^a=recvonly\b/imu.test(videoSection)) videoDirection = 'recvonly'
    else videoDirection = 'sendrecv'
  }
  return { hasVideo, hasH264Video, hasDataChannel, videoDirection }
}

/** Options for server-side Alibaba Cloud Model Studio WebRTC SDP exchange. */
export interface AliyunWebRtcSdpExchangeInput {
  readonly url: string
  readonly apiKey: string
  readonly workspaceId?: string
  readonly offerSdp: string
  readonly signal: AbortSignal
  readonly fetchImpl?: typeof fetch
  readonly timeoutMs?: number
}

/**
 * Proxy a client WebRTC Offer SDP to Alibaba Cloud Model Studio `/api/v1/webrtc/realtime`
 * with server-side Bearer authentication so API keys never reach browser/Electron code.
 * @param input - Validated endpoint URL, server credentials, Offer SDP, and abort signal.
 * @returns Server Answer SDP string ready for `RTCPeerConnection.setRemoteDescription`.
 */
export async function exchangeAliyunWebRtcSdp(input: AliyunWebRtcSdpExchangeInput): Promise<string> {
  input.signal.throwIfAborted()
  const fetchFn = input.fetchImpl ?? globalThis.fetch
  const timeoutMs = input.timeoutMs ?? SDP_EXCHANGE_TIMEOUT_MS
  const controller = new AbortController()
  const onAbort = (): void => { controller.abort(input.signal.reason) }
  input.signal.addEventListener('abort', onAbort, { once: true })
  const timeoutState = { timedOut: false }
  const timer = setTimeout(() => {
    timeoutState.timedOut = true
    controller.abort(new Error('Aliyun WebRTC SDP negotiation timed out'))
  }, timeoutMs)
  timer.unref()
  try {
    const response = await fetchFn(input.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${input.apiKey}`,
        'Content-Type': 'application/sdp',
        Accept: 'application/sdp',
        ...aliyunWorkspaceHeaders(input.workspaceId),
      },
      body: input.offerSdp,
      signal: controller.signal,
    })
    const bodyText = await response.text()
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        throw aliyunProviderFailure(undefined, response.status, 'Aliyun rejected WebRTC realtime authentication.')
      }
      if (response.status === 429) {
        throw new LiveVoiceError('quota', 429, 'Aliyun WebRTC realtime rate limit reached.', response.status)
      }
      throw new LiveVoiceError(
        response.status >= 500 ? 'network' : 'signaling',
        response.status >= 500 ? 502 : 400,
        `Aliyun WebRTC SDP negotiation failed (HTTP ${response.status}).`,
        response.status,
      )
    }
    const answer = bodyText.trim()
    if (!answer.startsWith('v=0') || Buffer.byteLength(answer, 'utf8') > MAX_ANSWER_SDP_BYTES) {
      throw new LiveVoiceError('signaling', 502, 'Aliyun returned an invalid WebRTC Answer SDP.')
    }
    const inspected = inspectAnswerSdp(answer)
    console.info(
      `[avenlo-voice] webrtc answer video=${inspected.hasVideo} h264=${inspected.hasH264Video} `
      + `dir=${inspected.videoDirection} dc=${inspected.hasDataChannel}`,
    )
    return `${answer}\r\n`
  } catch (error) {
    if (error instanceof LiveVoiceError) throw error
    if (input.signal.aborted) throw abortError(input.signal)
    if (timeoutState.timedOut) {
      throw new LiveVoiceError('network', 504, 'Aliyun WebRTC SDP negotiation timed out.')
    }
    throw new LiveVoiceError('network', 502, `Aliyun WebRTC SDP request failed: ${briefErrorMessage(error)}`)
  } finally {
    clearTimeout(timer)
    input.signal.removeEventListener('abort', onAbort)
  }
}
