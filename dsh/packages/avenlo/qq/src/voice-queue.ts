// Serial QQ voice queue and pure-WASM SILK v3 PTT codec adapted from dsh-pet and dsh-tts-service (MIT).
import { createHash } from 'node:crypto'
import type { LoggerLike, VoiceAsrServiceLike } from './types.ts'
import {
  concatPcm24kSegments,
  importDynamicModule,
  isQueueStale,
  MAX_QUEUE,
  PROVIDER_TIMEOUT_MS,
  splitSpeakableReply,
  STALE_WAIT_MS,
  TARGET_SILK_SAMPLE_RATE,
  type SaySegment,
} from './voice-dsp.ts'

export * from './voice-dsp.ts'
export * from './voice-providers.ts'

/** Pure-WASM SILK v3 encoder/decoder interface matching `silk-wasm`. */
export interface SilkEncoderLike {
  encode(pcm16le: Uint8Array, sampleRate: number): Promise<{ readonly data: Uint8Array; readonly duration: number }>
  decode(silkBytes: Uint8Array, sampleRate: number): Promise<{ readonly data: Uint8Array; readonly duration: number }>
}

/** Outcome returned by `QqVoiceQueue.synthesizeReply`. */
export type VoiceSynthesisReplyResult =
  | { readonly ok: true; readonly silkBase64Uri: string; readonly durationMs: number; readonly cacheHit: boolean; readonly textOnlyBlocks: string[]; readonly stickerQueries: string[] }
  | { readonly ok: false; readonly reason: 'empty-speakable' | 'voice-busy' | 'generate-error'; readonly message: string; readonly textOnlyBlocks: string[]; readonly stickerQueries: string[] }

/** Serialized QQ voice synthesis queue instance. */
export interface QqVoiceQueue {
  synthesizeReply(rawReply: string, lastUserSentence?: string): Promise<VoiceSynthesisReplyResult>
}

function isSilkCodec(val: unknown): val is SilkEncoderLike {
  return typeof val === 'object' && val !== null && 'encode' in val && typeof val.encode === 'function' && 'decode' in val && typeof val.decode === 'function'
}

async function loadSilk(): Promise<SilkEncoderLike> {
  const mod = await importDynamicModule('silk-wasm')
  if (!isSilkCodec(mod)) throw new Error('silk-wasm does not export encode/decode')
  return mod
}

/**
 * Create a bounded 3-slot serial TTS + `silk-wasm` encoding queue with voice-signature-scoped true LRU PCM caching.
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
  const pcmCache = new Map<string, Buffer>()
  let queueUsed = 0
  let chain: Promise<void> = Promise.resolve()

  return {
    async synthesizeReply(rawReply: string, lastUserSentence?: string): Promise<VoiceSynthesisReplyResult> {
      const split = splitSpeakableReply(rawReply)
      const base = { textOnlyBlocks: split.textOnlyBlocks, stickerQueries: split.stickerQueries }
      if (!split.voiceSegments.length) return { ok: false, reason: 'empty-speakable', message: 'No speakable prose', ...base }

      const key = createHash('sha256').update(JSON.stringify({ v: options.voiceSignature?.() ?? 'default', s: split.voiceSegments, c: lastUserSentence ?? '' })).digest('hex')
      let codec: SilkEncoderLike
      try {
        codec = options.silkCodec ?? (await loadSilk())
      } catch (err) {
        return { ok: false, reason: 'generate-error', message: err instanceof Error ? err.message : String(err), ...base }
      }

      const hit = pcmCache.get(key)
      if (hit) {
        pcmCache.delete(key)
        pcmCache.set(key, hit)
        try {
          const enc = await codec.encode(hit, TARGET_SILK_SAMPLE_RATE)
          return { ok: true, silkBase64Uri: `base64://${Buffer.from(enc.data).toString('base64')}`, durationMs: enc.duration, cacheHit: true, ...base }
        } catch (err) {
          return { ok: false, reason: 'generate-error', message: err instanceof Error ? err.message : String(err), ...base }
        }
      }
      if (queueUsed >= MAX_QUEUE) {
        options.log?.warn?.(`[avenlo-qq] voice queue full (${MAX_QUEUE})`)
        return { ok: false, reason: 'voice-busy', message: 'voice queue full', ...base }
      }

      const queuedMs = now()
      let stale = false
      let merged: Buffer = Buffer.alloc(0)
      queueUsed += 1
      const run = chain.then(async () => {
        if (isQueueStale(queuedMs, now(), staleWaitMs)) { stale = true; return }
        const bufs: Buffer[] = []
        for (const seg of split.voiceSegments) {
          const b = await options.synthesizeSegmentToPcm24k(seg, lastUserSentence)
          if (!b.byteLength) throw new Error('TTS returned empty PCM')
          bufs.push(b)
        }
        merged = concatPcm24kSegments(bufs)
        if (pcmCache.size >= maxCache) {
          const oldest = pcmCache.keys().next().value
          if (oldest !== undefined) pcmCache.delete(oldest)
        }
        pcmCache.set(key, merged)
      })
      chain = run.then(() => undefined, () => undefined)
      try {
        await run
        if (stale) return { ok: false, reason: 'voice-busy', message: 'queued too long, dropped', ...base }
        const enc = await codec.encode(merged, TARGET_SILK_SAMPLE_RATE)
        return { ok: true, silkBase64Uri: `base64://${Buffer.from(enc.data).toString('base64')}`, durationMs: enc.duration, cacheHit: false, ...base }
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

/**
 * Transcribe an inbound QQ PTT voice segment, falling back to `silk-wasm.decode` + `avenloVoiceAsr` for `< 2.5s` clips (NapCatQQ#2162).
 * @param input - Message id, clip duration, native `fetch_ptt_text` hook, and ASR fallback services.
 * @returns Transcript and engine source or failure reason.
 */
export async function transcribeInboundQqPtt(input: {
  messageId: string
  durationSec?: number | undefined
  fetchNativePttText?: ((messageId: string) => Promise<string | null>) | undefined
  loadRawSilkBytes?: (() => Promise<Uint8Array>) | undefined
  silkCodec?: SilkEncoderLike | undefined
  voiceAsr?: VoiceAsrServiceLike | undefined
  log?: LoggerLike | undefined
}): Promise<{ readonly ok: true; readonly text: string; readonly engine: 'napcat_ptt' | 'avenlo_asr' } | { readonly ok: false; readonly reason: string }> {
  if (input.fetchNativePttText && (input.durationSec === undefined || input.durationSec >= 2.5)) {
    try {
      const text = (await input.fetchNativePttText(input.messageId))?.trim() ?? ''
      if (text) return { ok: true, text, engine: 'napcat_ptt' }
    } catch (err) {
      input.log?.warn?.(`[avenlo-qq] fetch_ptt_text fallback: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  if (!input.voiceAsr || !input.loadRawSilkBytes) return { ok: false, reason: 'asr_fallback_unavailable' }
  const raw = await input.loadRawSilkBytes()
  if (!raw.byteLength || raw.byteLength > 5_242_880) return { ok: false, reason: 'voice_payload_out_of_bounds' }
  const codec = input.silkCodec ?? (await loadSilk())
  const dec = await codec.decode(raw, 16_000)
  const pcm16 = Buffer.from(dec.data.buffer, dec.data.byteOffset, dec.data.byteLength)
  const text = (await input.voiceAsr.transcribe(pcm16, AbortSignal.timeout(PROVIDER_TIMEOUT_MS))).trim()
  return text ? { ok: true, text, engine: 'avenlo_asr' } : { ok: false, reason: 'empty_transcript' }
}
