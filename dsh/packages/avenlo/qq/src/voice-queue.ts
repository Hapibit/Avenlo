// Serial QQ voice queue and pure-WASM SILK v3 PTT codec adapted from dsh-pet and dsh-tts-service (MIT).
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import type { LoggerLike, QqTtsBackend, VoiceAsrServiceLike } from './types.ts'
import {
  concatPcm24kSegments,
  encodePcm16LeToWavBase64,
  importDynamicModule,
  isQueueStale,
  MAX_QUEUE,
  PROVIDER_TIMEOUT_MS,
  splitSpeakableReply,
  STALE_WAIT_MS,
  stripWavToPcm16Le,
  TARGET_SILK_SAMPLE_RATE,
  type SaySegment,
} from './voice-dsp.ts'
import {
  decodeMp3ToPcm24k,
  synthesizeBailianPcm24k,
  synthesizeBreezeMp3,
  synthesizeDoubaoSeed2Pcm24k,
  synthesizeEdgeWhalePcm24k,
} from './voice-providers.ts'

export * from './voice-dsp.ts'
export * from './voice-providers.ts'

const MAX_ASR_PCM16_BYTES = 1_920_000
const MAX_RAW_SILK_BYTES = 5_242_880
/** Maximum accepted raw WAV byte size (16 MiB) for inbound QQ voice transcription fallback. */
export const MAX_RAW_WAV_BYTES = 16 * 1024 * 1024

/** Pure-WASM SILK v3 encoder/decoder interface matching `silk-wasm`. */
export interface SilkEncoderLike {
  encode(pcm16le: Uint8Array, sampleRate: number): Promise<{ readonly data: Uint8Array; readonly duration: number }>
  decode(silkBytes: Uint8Array, sampleRate: number): Promise<{ readonly data: Uint8Array; readonly duration: number }>
}

/** Outcome returned by `QqVoiceQueue.synthesizeReply`. */
export type VoiceSynthesisReplyResult =
  | {
    readonly ok: true
    readonly silkBase64Uri: string
    readonly audioFormat: 'silk' | 'wav'
    readonly durationMs: number
    readonly cacheHit: boolean
    readonly textOnlyBlocks: string[]
    readonly stickerQueries: string[]
  }
  | {
    readonly ok: false
    readonly reason: 'empty-speakable' | 'voice-busy' | 'generate-error'
    readonly message: string
    readonly textOnlyBlocks: string[]
    readonly stickerQueries: string[]
  }

/** Serialized QQ voice synthesis queue instance. */
export interface QqVoiceQueue {
  synthesizeReply(rawReply: string, lastUserSentence?: string): Promise<VoiceSynthesisReplyResult>
}

function isSilkCodec(val: unknown): val is SilkEncoderLike {
  return typeof val === 'object'
    && val !== null
    && 'encode' in val
    && typeof val.encode === 'function'
    && 'decode' in val
    && typeof val.decode === 'function'
}

/** Probe whether optional `silk-wasm` native SILK v3 encoding is resolvable in the current runtime.
 * Returns `false` honestly when `silk-wasm` is not installed (WAV fallback remains NapCat-compatible).
 * @returns `true` when `silk-wasm` is installed and resolvable.
 */
export function isNativeSilkAvailable(): boolean {
  try {
    createRequire(import.meta.url).resolve('silk-wasm')
    return true
  } catch {
    return false
  }
}

interface EncodedAudio {
  readonly silkBase64Uri: string
  readonly durationMs: number
  readonly audioFormat: 'silk' | 'wav'
}

interface PcmCacheEntry {
  readonly pcm: Buffer
  wavEncoded: EncodedAudio | null
  silkEncodedByCodec: WeakMap<SilkEncoderLike, EncodedAudio> | null
}

let cachedSilkCodecPromise: Promise<SilkEncoderLike | null> | null = null

function tryLoadSilk(): Promise<SilkEncoderLike | null> {
  if (cachedSilkCodecPromise !== null) return cachedSilkCodecPromise
  cachedSilkCodecPromise = (async (): Promise<SilkEncoderLike | null> => {
    try {
      const mod = await importDynamicModule('silk-wasm')
      return isSilkCodec(mod) ? mod : null
    } catch {
      return null
    }
  })()
  return cachedSilkCodecPromise
}

async function encodePcmForQq(
  pcm: Buffer,
  codec: SilkEncoderLike | null,
): Promise<EncodedAudio> {
  if (codec) {
    const enc = await codec.encode(pcm, TARGET_SILK_SAMPLE_RATE)
    return {
      silkBase64Uri: `base64://${Buffer.from(enc.data).toString('base64')}`,
      durationMs: enc.duration,
      audioFormat: 'silk',
    }
  }
  const durationMs = Math.max(120, Math.round(((pcm.byteLength / 2) / TARGET_SILK_SAMPLE_RATE) * 1_000))
  return {
    silkBase64Uri: `base64://${encodePcm16LeToWavBase64(pcm, TARGET_SILK_SAMPLE_RATE)}`,
    durationMs,
    audioFormat: 'wav',
  }
}

async function encodeOrReadCached(
  entry: PcmCacheEntry,
  codec: SilkEncoderLike | null,
): Promise<EncodedAudio> {
  if (codec) {
    const cached = entry.silkEncodedByCodec?.get(codec)
    if (cached) return cached
    const encoded = await encodePcmForQq(entry.pcm, codec)
    entry.silkEncodedByCodec ??= new WeakMap<SilkEncoderLike, EncodedAudio>()
    entry.silkEncodedByCodec.set(codec, encoded)
    return encoded
  }
  if (entry.wavEncoded) return entry.wavEncoded
  const encoded = await encodePcmForQq(entry.pcm, null)
  entry.wavEncoded = encoded
  return encoded
}

type QueueJobOutcome = { readonly status: 'stale' } | { readonly status: 'ready'; readonly entry: PcmCacheEntry }

/**
 * Create a bounded 3-slot serial TTS + SILK/WAV encoding queue with voice-signature-scoped true LRU PCM caching.
 * @param options - Segment synthesizer, voice signature provider, optional SILK codec, and limits.
 * @returns Serialized `QqVoiceQueue`.
 */
export function createQqVoiceQueue(options: {
  synthesizeSegmentToPcm24k: (seg: SaySegment, context?: string) => Promise<Buffer>
  voiceSignature?: (() => string) | undefined
  silkCodec?: SilkEncoderLike | undefined
  staleWaitMs?: number | undefined
  maxCacheEntries?: number | undefined
  now?: (() => number) | undefined
  log?: LoggerLike | undefined
}): QqVoiceQueue {
  const staleWaitMs = options.staleWaitMs ?? STALE_WAIT_MS
  const maxCache = options.maxCacheEntries ?? 32
  const now = options.now ?? Date.now
  const pcmCache = new Map<string, PcmCacheEntry>()
  let queueUsed = 0
  let chain: Promise<void> = Promise.resolve()

  return {
    async synthesizeReply(rawReply: string, lastUserSentence?: string): Promise<VoiceSynthesisReplyResult> {
      const split = splitSpeakableReply(rawReply)
      const base = { textOnlyBlocks: split.textOnlyBlocks, stickerQueries: split.stickerQueries }
      if (!split.voiceSegments.length) return { ok: false, reason: 'empty-speakable', message: 'No speakable prose', ...base }

      const key = createHash('sha256')
        .update(JSON.stringify({ v: options.voiceSignature?.() ?? 'default', s: split.voiceSegments, c: lastUserSentence ?? '' }))
        .digest('hex')
      const codec = options.silkCodec ?? (await tryLoadSilk())

      const hit = pcmCache.get(key)
      if (hit) {
        pcmCache.delete(key)
        pcmCache.set(key, hit)
        try {
          const encoded = await encodeOrReadCached(hit, codec)
          return { ok: true, ...encoded, cacheHit: true, ...base }
        } catch (err) {
          return { ok: false, reason: 'generate-error', message: err instanceof Error ? err.message : String(err), ...base }
        }
      }
      if (queueUsed >= MAX_QUEUE) {
        options.log?.warn?.(`[avenlo-qq] voice queue full (${MAX_QUEUE})`)
        return { ok: false, reason: 'voice-busy', message: 'voice queue full', ...base }
      }

      const queuedMs = now()
      queueUsed += 1
      const run: Promise<QueueJobOutcome> = chain.then(async () => {
        if (isQueueStale(queuedMs, now(), staleWaitMs)) return { status: 'stale' as const }
        const bufs: Buffer[] = []
        for (const seg of split.voiceSegments) {
          const b = await options.synthesizeSegmentToPcm24k(seg, lastUserSentence)
          if (!b.byteLength) throw new Error('TTS returned empty PCM')
          bufs.push(b)
        }
        const merged = concatPcm24kSegments(bufs)
        const entry: PcmCacheEntry = { pcm: merged, wavEncoded: null, silkEncodedByCodec: null }
        pcmCache.delete(key)
        if (maxCache > 0) {
          if (pcmCache.size >= maxCache) {
            const oldest = pcmCache.keys().next().value
            if (oldest !== undefined) pcmCache.delete(oldest)
          }
          pcmCache.set(key, entry)
        }
        return { status: 'ready' as const, entry }
      })
      chain = run.then(() => undefined, () => undefined)
      try {
        const outcome = await run
        if (outcome.status === 'stale') return { ok: false, reason: 'voice-busy', message: 'queued too long, dropped', ...base }
        const encoded = await encodeOrReadCached(outcome.entry, codec)
        return { ok: true, ...encoded, cacheHit: false, ...base }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        options.log?.warn?.(`[avenlo-qq] voice synthesis failed: ${msg}`)
        return { ok: false, reason: 'generate-error', message: msg, ...base }
      } finally {
        queueUsed -= 1
      }
    },
  }
}

async function decodePttToPcm16k(input: {
  loadRawSilkBytes?: ((signal?: AbortSignal) => Promise<Uint8Array>) | undefined
  loadDecodedWavBytes?: ((signal?: AbortSignal) => Promise<Uint8Array>) | undefined
  silkCodec?: SilkEncoderLike | undefined
  signal?: AbortSignal | undefined
  log?: LoggerLike | undefined
}): Promise<{ readonly ok: true; readonly pcm16: Buffer } | { readonly ok: false; readonly reason: string }> {
  let sawOutOfBounds = false
  let lastError: string | undefined

  if (input.loadRawSilkBytes) {
    input.signal?.throwIfAborted()
    try {
      const codec = input.silkCodec ?? (await tryLoadSilk())
      if (codec) {
        const raw = await input.loadRawSilkBytes(input.signal)
        if (!raw.byteLength || raw.byteLength > MAX_RAW_SILK_BYTES) {
          sawOutOfBounds = true
        } else {
          const dec = await codec.decode(raw, 16_000)
          const pcm16 = Buffer.from(dec.data.buffer, dec.data.byteOffset, dec.data.byteLength)
          if (pcm16.byteLength > 0 && pcm16.byteLength <= MAX_ASR_PCM16_BYTES) {
            return { ok: true, pcm16 }
          }
          sawOutOfBounds = true
        }
      }
    } catch (err) {
      if (input.signal?.aborted) throw err
      lastError = err instanceof Error ? err.message : String(err)
      input.log?.warn?.(`[avenlo-qq] silk decode failed: ${lastError}`)
    }
  }

  if (input.loadDecodedWavBytes) {
    input.signal?.throwIfAborted()
    try {
      const wav = await input.loadDecodedWavBytes(input.signal)
      if (!wav.byteLength || wav.byteLength > MAX_RAW_WAV_BYTES) {
        return { ok: false, reason: 'voice_payload_out_of_bounds' }
      }
      const pcm16 = stripWavToPcm16Le(wav, 16_000)
      if (!pcm16.byteLength || pcm16.byteLength > MAX_ASR_PCM16_BYTES) {
        return { ok: false, reason: 'voice_pcm_out_of_bounds' }
      }
      return { ok: true, pcm16 }
    } catch (err) {
      if (input.signal?.aborted) throw err
      const msg = err instanceof Error ? err.message : String(err)
      input.log?.warn?.(`[avenlo-qq] wav decode failed: ${msg}`)
      return { ok: false, reason: `wav_decode_failed:${msg}` }
    }
  }

  if (sawOutOfBounds) return { ok: false, reason: 'voice_payload_out_of_bounds' }
  if (lastError) return { ok: false, reason: `silk_decode_failed:${lastError}` }
  return { ok: false, reason: 'asr_fallback_unavailable' }
}

/**
 * Transcribe an inbound QQ PTT voice segment, falling back to `silk-wasm.decode` or NapCat WAV + `avenloVoiceAsr` (NapCatQQ#2162).
 * @param input - Message id, clip duration, native `fetch_ptt_text` hook, and ASR fallback services.
 * @returns Transcript and engine source or failure reason.
 */
export async function transcribeInboundQqPtt(input: {
  messageId: string
  durationSec?: number | undefined
  fetchNativePttText?: ((messageId: string, signal?: AbortSignal) => Promise<string | null>) | undefined
  loadRawSilkBytes?: ((signal?: AbortSignal) => Promise<Uint8Array>) | undefined
  loadDecodedWavBytes?: ((signal?: AbortSignal) => Promise<Uint8Array>) | undefined
  silkCodec?: SilkEncoderLike | undefined
  voiceAsr?: VoiceAsrServiceLike | undefined
  signal?: AbortSignal | undefined
  log?: LoggerLike | undefined
}): Promise<{ readonly ok: true; readonly text: string; readonly engine: 'napcat_ptt' | 'avenlo_asr' } | { readonly ok: false; readonly reason: string }> {
  input.signal?.throwIfAborted()
  if (input.fetchNativePttText && (input.durationSec === undefined || input.durationSec >= 2.5)) {
    try {
      const text = (await input.fetchNativePttText(input.messageId, input.signal))?.trim() ?? ''
      if (text) return { ok: true, text, engine: 'napcat_ptt' }
    } catch (err) {
      if (input.signal?.aborted) throw err
      input.log?.warn?.(`[avenlo-qq] fetch_ptt_text fallback: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  input.signal?.throwIfAborted()
  if (!input.voiceAsr) return { ok: false, reason: 'asr_fallback_unavailable' }
  const decoded = await decodePttToPcm16k(input)
  if (!decoded.ok) return decoded
  input.signal?.throwIfAborted()
  try {
    const asrSignal = input.signal
      ? AbortSignal.any([input.signal, AbortSignal.timeout(PROVIDER_TIMEOUT_MS)])
      : AbortSignal.timeout(PROVIDER_TIMEOUT_MS)
    const text = (await input.voiceAsr.transcribe(decoded.pcm16, asrSignal)).trim()
    return text ? { ok: true, text, engine: 'avenlo_asr' } : { ok: false, reason: 'empty_transcript' }
  } catch (err) {
    if (input.signal?.aborted) throw err
    const msg = err instanceof Error ? err.message : String(err)
    input.log?.warn?.(`[avenlo-qq] voiceAsr transcribe failed: ${msg}`)
    return { ok: false, reason: `asr_error:${msg}` }
  }
}

/** Synthesize a 24 kHz PCM16 voice segment across the configured QQ TTS backend. */
export async function synthesizeQqTtsPcm(req: {
  readonly backend: QqTtsBackend
  readonly voiceId: string
  readonly speechRate: number
  readonly seg: SaySegment
  readonly apiKey: string | null
  readonly doubaoAppId?: string | null | undefined
  readonly context?: string | undefined
}): Promise<Buffer> {
  if (req.backend === 'breeze') {
    const mp3 = await synthesizeBreezeMp3({
      apiKey: req.apiKey ?? '',
      voice: req.voiceId,
      text: req.seg.text,
      speed: req.speechRate,
    })
    return decodeMp3ToPcm24k(mp3)
  }
  if (req.backend === 'bailian') {
    return synthesizeBailianPcm24k({
      apiKey: req.apiKey ?? '',
      voice: req.voiceId,
      text: req.seg.text,
      instruction: req.seg.tone,
    })
  }
  if (req.backend === 'doubao-seed-2') {
    const rawKey = req.apiKey ?? ''
    const colonIdx = rawKey.indexOf(':')
    const appId = req.doubaoAppId?.trim() || (colonIdx > 0 ? rawKey.slice(0, colonIdx) : '')
    const accessToken = colonIdx > 0 ? rawKey.slice(colonIdx + 1) : rawKey
    return synthesizeDoubaoSeed2Pcm24k({
      appId,
      accessToken,
      speaker: req.voiceId,
      text: req.seg.text,
      tone: req.seg.tone,
      context: req.context,
    })
  }
  return synthesizeEdgeWhalePcm24k({ text: req.seg.text, voice: req.voiceId, speechRate: req.speechRate })
}
