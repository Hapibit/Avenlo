/** Free Microsoft Edge Neural TTS (`zh-CN-XiaoyiNeural`, Whale Girl / 晓伊) 24 kHz mono PCM16 synthesizer. */
import { cleanSpokenBroadcastText, scrubReminderSecrets } from './reminder-speech.js'

/** Microsoft Edge Neural voice matching the built-in Whale Girl (大肥鱼 / 晓伊) persona. */
export const EDGE_WHALE_VOICE_ID = 'zh-CN-XiaoyiNeural'
/** Default Edge TTS stream output format (24 kHz mono MP3 for crisp 1:1 PCM16 decoding). */
export const EDGE_WHALE_OUTPUT_FORMAT = 'audio-24khz-96kbitrate-mono-mp3'
/** Target PCM16 sample rate expected by `avenloReminderSpeech` and Web Audio playback. */
export const EDGE_WHALE_SAMPLE_RATE = 24_000

const MAX_EDGE_TTS_AUDIO_BYTES = 2_400_000
const DEFAULT_EDGE_TTS_TIMEOUT_MS = 20_000
const DEFAULT_EDGE_TTS_MAX_ATTEMPTS = 2
const RETRY_DELAY_MS = 250
const MIN_RETRY_REMAINING_MS = 3_000
const EDGE_WHALE_DEFAULT_RATE = '+0%'

type EdgeTtsModule = typeof import('@andresaya/edge-tts')
type Mpg123DecoderModule = typeof import('mpg123-decoder')

/** Decoded floating-point PCM frame block produced by an MP3 decoder. */
export interface DecodedMp3Block {
  readonly channelData: readonly Float32Array[]
  readonly samplesDecoded: number
  readonly sampleRate: number
}

/** Streaming MP3 decoder interface used by {@link synthesizeEdgeWhaleSpeechStream} (also mockable in tests). */
export interface StreamingMp3Decoder {
  readonly ready: Promise<void>
  decode(mpegData: Uint8Array): DecodedMp3Block
  free(): void
}

/** Options configuring free Edge Whale Girl synthesis and deterministic test seams. */
export interface EdgeWhaleTtsOptions {
  /** Edge Neural voice short name (defaults to {@link EDGE_WHALE_VOICE_ID}). */
  readonly voice?: string
  /** Prosody rate expression (defaults to `'+0%'`, or derived from `speechRate`). */
  readonly rate?: string
  /** Speech speed multiplier (`0.75`..`1.5`, default `1.0`) converted to Edge prosody percent when `rate` is omitted. */
  readonly speechRate?: number
  /** Edge TTS output format string (defaults to {@link EDGE_WHALE_OUTPUT_FORMAT}). */
  readonly outputFormat?: string
  /** Overall synthesis deadline in milliseconds (defaults to `20000`). */
  readonly timeoutMs?: number
  /** Maximum synthesis attempts before first PCM chunk is emitted (defaults to `2`). */
  readonly maxAttempts?: number
  /** Optional custom MP3 chunk producer used by unit tests. */
  readonly streamMp3?: (input: {
    readonly text: string
    readonly voice: string
    readonly rate: string
    readonly outputFormat: string
    readonly signal: AbortSignal
    readonly timeoutMs: number
  }) => AsyncIterable<Uint8Array>
  /** Optional custom streaming MP3 decoder factory used by unit tests. */
  readonly createDecoder?: () => Promise<StreamingMp3Decoder>
}

/**
 * Determine whether live Edge Whale Girl TTS is enabled in the current runtime.
 * Always enabled in production; under Vitest requires explicit opt-in (`AVENLO_VOICE_TEST_EDGE_TTS=1`)
 * so unit tests remain deterministic and offline by default.
 * @param env - Environment map to inspect (defaults to `process.env`).
 * @returns `true` when Edge Whale Girl synthesis should be attempted.
 */
export function isEdgeWhaleTtsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.VITEST !== 'true' || env.AVENLO_VOICE_TEST_EDGE_TTS === '1'
}

/**
 * 将播报语速倍率（0.75..1.5）转换为 Edge TTS SSML 百分比字符串（如 `+0%`、`+20%`、`-15%`）。
 * @param speechRate - 语速倍率，未传或非法时返回 `'+0%'`。
 * @returns Edge TTS 可接受的 prosody rate 表达式。
 */
export function formatEdgeSpeechRate(speechRate: number | undefined): string {
  if (speechRate === undefined || !Number.isFinite(speechRate)) return EDGE_WHALE_DEFAULT_RATE
  const clamped = Math.max(0.75, Math.min(1.5, speechRate))
  const percent = Math.round((clamped - 1) * 100)
  return percent >= 0 ? `+${String(percent)}%` : `${String(percent)}%`
}

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([0x00ff]).buffer)[0] === 0xff

function clampInt16(sample: number): number {
  if (sample > -1 && sample < 1) {
    return sample < 0 ? Math.round(sample * 32_768) : Math.round(sample * 32_767)
  }
  if (!Number.isFinite(sample)) return 0
  return sample < 0 ? -32_768 : 32_767
}

function allocAlignedPcm16(sampleCount: number): { readonly out: Buffer; readonly view: Int16Array | undefined } {
  if (!IS_LITTLE_ENDIAN) {
    return { out: Buffer.allocUnsafe(sampleCount * 2), view: undefined }
  }
  const out = Buffer.allocUnsafe(sampleCount * 2)
  if ((out.byteOffset & 1) === 0) {
    return { out, view: new Int16Array(out.buffer, out.byteOffset, sampleCount) }
  }
  const view = new Int16Array(sampleCount)
  return { out: Buffer.from(view.buffer, view.byteOffset, view.byteLength), view }
}

function writeDirectMono(c0: Float32Array, usableCount: number, out: Buffer, view: Int16Array | undefined): void {
  if (view !== undefined) {
    for (let i = 0; i < usableCount; i += 1) view[i] = clampInt16(c0[i] ?? 0)
  } else {
    for (let i = 0; i < usableCount; i += 1) out.writeInt16LE(clampInt16(c0[i] ?? 0), i * 2)
  }
}

function writeDirectStereo(
  c0: Float32Array, c1: Float32Array, usableCount: number, out: Buffer, view: Int16Array | undefined,
): void {
  if (view !== undefined) {
    for (let i = 0; i < usableCount; i += 1) view[i] = clampInt16(((c0[i] ?? 0) + (c1[i] ?? 0)) * 0.5)
  } else {
    for (let i = 0; i < usableCount; i += 1) out.writeInt16LE(clampInt16(((c0[i] ?? 0) + (c1[i] ?? 0)) * 0.5), i * 2)
  }
}

function writeResampledMono(
  c0: Float32Array, outLength: number, lastIndex: number, ratio: number, out: Buffer, view: Int16Array | undefined,
): void {
  if (view !== undefined) {
    for (let i = 0; i < outLength; i += 1) {
      const pos = i * ratio
      const left = pos >= lastIndex ? lastIndex : Math.floor(pos)
      const s0 = c0[left] ?? 0
      const frac = pos - left
      view[i] = frac === 0 || left === lastIndex
        ? clampInt16(s0)
        : clampInt16(s0 * (1 - frac) + (c0[left + 1] ?? 0) * frac)
    }
    return
  }
  for (let i = 0; i < outLength; i += 1) {
    const pos = i * ratio
    const left = pos >= lastIndex ? lastIndex : Math.floor(pos)
    const s0 = c0[left] ?? 0
    const frac = pos - left
    const sample = frac === 0 || left === lastIndex ? s0 : s0 * (1 - frac) + (c0[left + 1] ?? 0) * frac
    out.writeInt16LE(clampInt16(sample), i * 2)
  }
}

function writeResampledStereo(
  c0: Float32Array, c1: Float32Array, outLength: number, lastIndex: number, ratio: number, out: Buffer, view: Int16Array | undefined,
): void {
  if (view !== undefined) {
    for (let i = 0; i < outLength; i += 1) {
      const pos = i * ratio
      const left = pos >= lastIndex ? lastIndex : Math.floor(pos)
      const s0 = ((c0[left] ?? 0) + (c1[left] ?? 0)) * 0.5
      const frac = pos - left
      if (frac === 0 || left === lastIndex) {
        view[i] = clampInt16(s0)
      } else {
        const right = left + 1
        const s1 = ((c0[right] ?? 0) + (c1[right] ?? 0)) * 0.5
        view[i] = clampInt16(s0 * (1 - frac) + s1 * frac)
      }
    }
    return
  }
  for (let i = 0; i < outLength; i += 1) {
    const pos = i * ratio
    const left = pos >= lastIndex ? lastIndex : Math.floor(pos)
    const s0 = ((c0[left] ?? 0) + (c1[left] ?? 0)) * 0.5
    const frac = pos - left
    let sample = s0
    if (frac !== 0 && left < lastIndex) {
      const right = left + 1
      const s1 = ((c0[right] ?? 0) + (c1[right] ?? 0)) * 0.5
      sample = s0 * (1 - frac) + s1 * frac
    }
    out.writeInt16LE(clampInt16(sample), i * 2)
  }
}

/**
 * Convert decoded mono/multi-channel `Float32Array` samples into 24 kHz mono little-endian PCM16 bytes.
 * Downmixes multi-channel frames by averaging and linearly resamples if the decoded sample rate differs from 24 kHz.
 * @param channelData - Per-channel floating-point PCM arrays (`[-1, 1]`).
 * @param samplesDecoded - Valid sample count in each channel array.
 * @param sampleRate - Source sample rate in Hz.
 * @param targetSampleRate - Output sample rate in Hz (defaults to `24000`).
 * @returns Even-length PCM16LE audio buffer (empty buffer if `samplesDecoded <= 0`).
 */
export function floatChannelsToPcm16Le(
  channelData: readonly Float32Array[],
  samplesDecoded: number,
  sampleRate: number,
  targetSampleRate = EDGE_WHALE_SAMPLE_RATE,
): Buffer {
  const count = Math.max(0, Math.trunc(samplesDecoded))
  const firstChannel = channelData.at(0)
  if (count === 0 || firstChannel === undefined || firstChannel.length === 0) {
    return Buffer.alloc(0)
  }
  const usableCount = Math.min(count, firstChannel.length)
  const channels: Float32Array[] = []
  for (let c = 0; c < channelData.length; c += 1) {
    const ch = channelData[c]
    if (ch.length >= usableCount) channels.push(ch)
  }
  const channelCount = channels.length
  if (channelCount === 0) return Buffer.alloc(0)
  const c0 = channels[0]

  const effectiveRate = Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : targetSampleRate
  if (effectiveRate === targetSampleRate) {
    const { out, view } = allocAlignedPcm16(usableCount)
    if (channelCount === 1) {
      writeDirectMono(c0, usableCount, out, view)
    } else if (channelCount === 2) {
      writeDirectStereo(c0, channels[1], usableCount, out, view)
    } else {
      for (let i = 0; i < usableCount; i += 1) {
        let sum = 0
        for (let c = 0; c < channelCount; c += 1) sum += channels[c][i]
        const value = clampInt16(sum / channelCount)
        if (view !== undefined) view[i] = value
        else out.writeInt16LE(value, i * 2)
      }
    }
    return out
  }

  const outLength = Math.max(1, Math.round((usableCount * targetSampleRate) / effectiveRate))
  const { out, view } = allocAlignedPcm16(outLength)
  const ratio = effectiveRate / targetSampleRate
  const lastIndex = usableCount - 1
  if (channelCount === 1) {
    writeResampledMono(c0, outLength, lastIndex, ratio, out, view)
  } else if (channelCount === 2) {
    writeResampledStereo(c0, channels[1], outLength, lastIndex, ratio, out, view)
  } else {
    for (let i = 0; i < outLength; i += 1) {
      const pos = i * ratio
      const left = pos >= lastIndex ? lastIndex : Math.floor(pos)
      let sum0 = 0
      for (let c = 0; c < channelCount; c += 1) sum0 += channels[c][left]
      const s0 = sum0 / channelCount
      const frac = pos - left
      let sample = s0
      if (frac !== 0 && left < lastIndex) {
        const right = left + 1
        let sum1 = 0
        for (let c = 0; c < channelCount; c += 1) sum1 += channels[c][right]
        sample = s0 * (1 - frac) + (sum1 / channelCount) * frac
      }
      const value = clampInt16(sample)
      if (view !== undefined) view[i] = value
      else out.writeInt16LE(value, i * 2)
    }
  }
  return out
}

async function* defaultStreamEdgeMp3(input: {
  readonly text: string
  readonly voice: string
  readonly rate: string
  readonly outputFormat: string
  readonly signal: AbortSignal
  readonly timeoutMs: number
}): AsyncIterable<Uint8Array> {
  const mod = (await import('@andresaya/edge-tts')) as Partial<EdgeTtsModule> & { default?: Partial<EdgeTtsModule> }
  const EdgeTTS = mod.EdgeTTS ?? mod.default?.EdgeTTS
  if (typeof EdgeTTS !== 'function') {
    throw new Error('Edge TTS dependency did not export EdgeTTS')
  }
  const tts = new EdgeTTS({ timeout: input.timeoutMs })
  for await (const chunk of tts.synthesizeStream(input.text, input.voice, {
    rate: input.rate,
    outputFormat: input.outputFormat,
    signal: input.signal,
    timeout: input.timeoutMs,
  })) {
    input.signal.throwIfAborted()
    if (chunk.byteLength > 0) yield chunk
  }
}

async function defaultCreateMp3Decoder(): Promise<StreamingMp3Decoder> {
  const mod = (await import('mpg123-decoder')) as Partial<Mpg123DecoderModule> & { default?: Partial<Mpg123DecoderModule> }
  const MPEGDecoder = mod.MPEGDecoder ?? mod.default?.MPEGDecoder
  if (typeof MPEGDecoder !== 'function') {
    throw new Error('MP3 decoder dependency did not export MPEGDecoder')
  }
  const decoder = new MPEGDecoder({ enableGapless: true })
  await decoder.ready
  return decoder
}

function normalizeAbortError(signal: AbortSignal, timedOut: boolean): Error {
  if (timedOut) return new Error('Edge Whale Girl TTS timed out')
  return signal.reason instanceof Error ? signal.reason : new Error('Reminder speech cancelled')
}

function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref()
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Stream free Microsoft Edge Neural TTS (`zh-CN-XiaoyiNeural`, Whale Girl / 晓伊) audio
 * decoded in-process via WebAssembly into even-length 24 kHz mono PCM16LE chunks.
 * Scrubs secret tokens before transmitting text and enforces hard timeout, abort, and byte bounds.
 * Automatically retries once before emitting the first PCM chunk if the upstream WebSocket drops cleanly with zero audio.
 * @param text - Non-empty broadcast text up to 500 characters.
 * @param signal - Cancellation signal aborting synthesis immediately.
 * @param options - Optional voice, rate, timeout, retry count, and deterministic test hooks.
 * @returns Incremental stream of even-length 24 kHz mono PCM16LE audio chunks.
 */
function readBoundedInt(value: number | undefined, fallback: number, min: number, max?: number): number {
  if (value === undefined || !Number.isFinite(value) || value < min) return fallback
  const truncated = Math.trunc(value)
  return max === undefined ? truncated : Math.min(max, truncated)
}

export async function* synthesizeEdgeWhaleSpeechStream(
  text: string,
  signal: AbortSignal,
  options: EdgeWhaleTtsOptions = {},
): AsyncIterable<Buffer> {
  if (signal.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('Reminder speech cancelled')
  }
  if (typeof text !== 'string' || !text.trim() || text.length > 500) {
    throw new Error('Invalid reminder text')
  }
  const speakText = cleanSpokenBroadcastText(scrubReminderSecrets(text))
  const timeoutMs = readBoundedInt(options.timeoutMs, DEFAULT_EDGE_TTS_TIMEOUT_MS, 1)
  const maxAttempts = readBoundedInt(options.maxAttempts, DEFAULT_EDGE_TTS_MAX_ATTEMPTS, 1, 3)

  const deadline = Date.now() + timeoutMs
  const timeoutController = new AbortController()
  const timeoutState = { timedOut: false }
  const timer = setTimeout(() => {
    timeoutState.timedOut = true
    timeoutController.abort(new Error('Edge Whale Girl TTS timed out'))
  }, timeoutMs)
  timer.unref()

  const combinedSignal = AbortSignal.any([signal, timeoutController.signal])
  const throwIfAborted = (): void => {
    if (combinedSignal.aborted) {
      throw normalizeAbortError(combinedSignal, timeoutState.timedOut)
    }
  }
  const voice = options.voice ?? EDGE_WHALE_VOICE_ID
  const rate = options.rate ?? formatEdgeSpeechRate(options.speechRate)
  const outputFormat = options.outputFormat ?? EDGE_WHALE_OUTPUT_FORMAT
  const mp3StreamFactory = options.streamMp3 ?? defaultStreamEdgeMp3
  const decoderFactory = options.createDecoder ?? defaultCreateMp3Decoder

  try {
    let lastError: Error | undefined
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      throwIfAborted()
      let decoder: StreamingMp3Decoder | undefined
      let totalPcmBytes = 0
      let emittedAny = false
      try {
        decoder = await decoderFactory()
        await decoder.ready
        throwIfAborted()

        const remainingMs = Math.max(1_000, deadline - Date.now())
        const mp3Stream = mp3StreamFactory({
          text: speakText,
          voice,
          rate,
          outputFormat,
          signal: combinedSignal,
          timeoutMs: remainingMs,
        })

        for await (const rawChunk of mp3Stream) {
          throwIfAborted()
          if (rawChunk.byteLength === 0) continue
          const mp3Bytes = rawChunk instanceof Uint8Array ? rawChunk : new Uint8Array(rawChunk)
          const decoded = decoder.decode(mp3Bytes)
          if (decoded.samplesDecoded <= 0) continue
          const pcmChunk = floatChannelsToPcm16Le(decoded.channelData, decoded.samplesDecoded, decoded.sampleRate)
          if (pcmChunk.length === 0) continue
          totalPcmBytes += pcmChunk.length
          if (totalPcmBytes > MAX_EDGE_TTS_AUDIO_BYTES) {
            throw new Error('Reminder audio too large')
          }
          emittedAny = true
          yield pcmChunk
        }

        throwIfAborted()
        if (totalPcmBytes === 0 || totalPcmBytes % 2 !== 0) {
          throw new Error('Edge Whale Girl TTS returned empty or invalid audio')
        }
        return
      } catch (error) {
        throwIfAborted()
        const normalized = error instanceof Error ? error : new Error(String(error))
        if (emittedAny || normalized.message === 'Reminder audio too large') {
          throw normalized
        }
        lastError = normalized
        if (attempt >= maxAttempts || deadline - Date.now() < MIN_RETRY_REMAINING_MS) {
          throw normalized
        }
        await waitAbortable(RETRY_DELAY_MS, combinedSignal)
      } finally {
        try {
          decoder?.free()
        } catch (error) {
          // Best-effort WASM heap release.
          if (error instanceof TypeError || error instanceof ReferenceError) {
            console.warn('[avenlo-voice] Edge Whale WASM decoder.free failed:', error)
          }
        }
      }
    }
    throw lastError ?? new Error('Edge Whale Girl TTS failed')
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Synthesize complete 24 kHz mono PCM16LE audio using free Microsoft Edge Neural TTS (`zh-CN-XiaoyiNeural`).
 * @param text - Non-empty broadcast text up to 500 characters.
 * @param signal - Cancellation signal aborting synthesis immediately.
 * @param options - Optional voice, rate, timeout, and deterministic test hooks.
 * @returns Validated even-length 24 kHz mono PCM16LE audio buffer.
 */
export async function synthesizeEdgeWhaleSpeech(
  text: string,
  signal: AbortSignal,
  options: EdgeWhaleTtsOptions = {},
): Promise<Buffer> {
  const chunks: Buffer[] = []
  let totalBytes = 0
  for await (const chunk of synthesizeEdgeWhaleSpeechStream(text, signal, options)) {
    totalBytes += chunk.length
    if (totalBytes > MAX_EDGE_TTS_AUDIO_BYTES) {
      throw new Error('Reminder audio too large')
    }
    chunks.push(chunk)
  }
  const pcm = Buffer.concat(chunks, totalBytes)
  if (pcm.length === 0 || pcm.length > MAX_EDGE_TTS_AUDIO_BYTES || pcm.length % 2 !== 0) {
    throw new Error('Edge Whale Girl TTS returned empty or invalid audio')
  }
  return pcm
}
