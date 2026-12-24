// Leaf PCM/WAV DSP, constants, and reply text splitter breaking ESM circular dependencies across voice modules.
import { sliceUtf16Safe } from './types.ts'

/** Canonical 24 kHz mono PCM16LE sample rate fed into `silk-wasm` for QQ native voice bars. */
export const TARGET_SILK_SAMPLE_RATE = 24_000
/** Maximum UTF-16 code units synthesized per TTS segment. */
export const MAX_TEXT_CHARS = 500
/** Maximum concurrent/queued voice synthesis jobs (`dsh-pet` backpressure limit). */
export const MAX_QUEUE = 3
/** Per-provider HTTP synthesis timeout in milliseconds. */
export const PROVIDER_TIMEOUT_MS = 20_000
/** Maximum queue wait duration in milliseconds before dropping stale speech. */
export const STALE_WAIT_MS = 28_000
const INTER_SEGMENT_SILENCE_BYTES = 12_000

/** Built-in zero-key Edge neural voice presets (`晓伊` default). */
export const VOICES = [
  { id: 'zh-CN-XiaoxiaoNeural', name: '晓晓', tag: '女 · 通用', default: false },
  { id: 'zh-CN-XiaoyiNeural', name: '晓伊', tag: '女 · 活泼', default: true },
  { id: 'zh-CN-YunxiNeural', name: '云希', tag: '男 · 年轻', default: false },
  { id: 'zh-CN-YunjianNeural', name: '云健', tag: '男 · 沉稳', default: false },
] as const

/** Default zero-key Edge TTS voice identifier. */
export const DEFAULT_VOICE = 'zh-CN-XiaoyiNeural'
/** Supported cloud TTS backend identifiers. */
export type CloudTtsBackend = 'edge-whale' | 'breeze' | 'bailian' | 'doubao-seed-2'

/** Speakable text span carrying an optional `[tone:...]` emotion directive. */
export interface SaySegment {
  readonly text: string
  readonly tone?: string | undefined
}

/**
 * Dynamically import an optional or runtime-resolved package without unguarded `any` leakage.
 * @param specifier - Module specifier to load dynamically.
 * @returns Loaded module namespace as `unknown`.
 */
export async function importDynamicModule(specifier: string): Promise<unknown> {
  const mod: unknown = await import(specifier)
  return mod
}

/**
 * Check whether `id` matches one of the built-in Edge neural voices.
 * @param id - Voice identifier.
 * @returns `true` if `id` is in `VOICES`.
 */
export function isKnownEdgeVoice(id: string): boolean {
  return VOICES.some(v => v.id === id)
}

/**
 * Check whether a queued synthesis job has exceeded `waitMs`.
 * @param queuedMs - Enqueue timestamp in milliseconds.
 * @param nowMs - Current timestamp in milliseconds.
 * @param waitMs - Stale wait threshold in milliseconds.
 * @returns `true` when the job should be dropped.
 */
export function isQueueStale(queuedMs: number, nowMs: number, waitMs = STALE_WAIT_MS): boolean {
  return nowMs - queuedMs > waitMs
}

/**
 * Separate `[sticker:...]`/`<sticker:...>` directives, `<voice>` wrappers, code/table/URL blocks, and `[tone:...]` spans.
 * @param rawReply - Raw assistant reply text.
 * @returns Speakable voice segments, text-only blocks, and sticker queries.
 */
export function splitSpeakableReply(
  rawReply: string,
): { voiceSegments: SaySegment[]; textOnlyBlocks: string[]; stickerQueries: string[] } {
  const textOnlyBlocks: string[] = []
  const stickerQueries: string[] = []
  const working = rawReply
    .replace(
      /\[sticker:([^\]]{1,24})\]|<sticker:([^>]{1,24})>(?:\s*<\/sticker>)?/giu,
      (_m, bracketTag: string | undefined, angleTag: string | undefined) => {
        const tag = (bracketTag ?? angleTag ?? '').trim()
        if (tag) stickerQueries.push(tag)
        return ''
      },
    )
    .replace(/<\/?voice>/giu, '')
    .replace(/\[voice:((?:\[tone:[^\]\r\n]{1,24}\]|[^[\]\r\n]|\[(?!tone:[^\]\r\n]{1,24}\]))+)\]/giu, '$1')
    .replace(/```[\s\S]*?```/gu, (b) => {
      textOnlyBlocks.push(b.trim())
      return ' '
    })
    .replace(/(?:^\|.+\|\r?\n){2,}/gmu, (t) => {
      textOnlyBlocks.push(t.trim())
      return ' '
    })
    .replace(/https?:\/\/[^\s)>"'\]]+/giu, (u) => {
      textOnlyBlocks.push(u)
      return ''
    })
    .replace(/`([^`]+)`/gu, '$1')
    .replace(/\*\*([^*]+)\*\*/gu, '$1')
    .replace(/\*([^*]+)\*/gu, '$1')
    .replace(/^#{1,6}\s+/gmu, '')
    .trim()
  const voiceSegments: SaySegment[] = []
  if (!working) return { voiceSegments, textOnlyBlocks, stickerQueries }
  const pushSpan = (raw: string, tone?: string): void => {
    const text = sliceUtf16Safe(raw.trim(), MAX_TEXT_CHARS).trim()
    if (text) voiceSegments.push(tone ? { text, tone } : { text })
  }
  let cursor = 0
  let tone: string | undefined
  for (const m of working.matchAll(/\[tone:([^\]]{1,24})\]/giu)) {
    const idx = m.index
    if (idx > cursor) pushSpan(working.slice(cursor, idx), tone)
    tone = m[1]?.trim() || undefined
    cursor = idx + m[0].length
  }
  if (cursor < working.length) pushSpan(working.slice(cursor), tone)
  return { voiceSegments, textOnlyBlocks, stickerQueries }
}

const clamp16 = (s: number): number => (
  !Number.isFinite(s)
    ? 0
    : s <= -1
      ? -32_768
      : s >= 1
        ? 32_767
        : Math.round(s * (s < 0 ? 32_768 : 32_767))
)

/**
 * Downmix float32 PCM channels to mono and linearly resample to `targetRate` signed 16-bit little-endian PCM.
 * @param channelData - Decoded float32 channel buffers.
 * @param samplesDecoded - Valid frame count per channel.
 * @param sampleRate - Source sample rate in Hz.
 * @param targetRate - Target sample rate in Hz (defaults to 24 kHz).
 * @returns Mono PCM16LE buffer.
 */
export function floatChannelsToPcm16Le(
  channelData: readonly Float32Array[],
  samplesDecoded: number,
  sampleRate: number,
  targetRate = TARGET_SILK_SAMPLE_RATE,
): Buffer {
  const usable = Math.min(Math.max(0, Math.trunc(samplesDecoded)), channelData[0]?.length ?? 0)
  const chans = channelData.filter(c => c.length >= usable)
  const firstChan = chans[0]
  if (!usable || !firstChan) return Buffer.alloc(0)
  const mono = (i: number): number => {
    if (chans.length === 1) return firstChan[i] ?? 0
    let sum = 0
    for (const ch of chans) sum += ch[i] ?? 0
    return sum / chans.length
  }
  const rate = Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : targetRate
  if (rate === targetRate) {
    const out = Buffer.allocUnsafe(usable * 2)
    for (let i = 0; i < usable; i += 1) out.writeInt16LE(clamp16(mono(i)), i * 2)
    return out
  }
  const outLen = Math.max(1, Math.round((usable * targetRate) / rate))
  const out = Buffer.allocUnsafe(outLen * 2)
  const ratio = rate / targetRate
  for (let i = 0; i < outLen; i += 1) {
    const pos = i * ratio
    const l = Math.min(usable - 1, Math.floor(pos))
    const r = Math.min(usable - 1, l + 1)
    const f = pos - l
    out.writeInt16LE(clamp16(l === r ? mono(l) : mono(l) * (1 - f) + mono(r) * f), i * 2)
  }
  return out
}

/**
 * Check whether an audio buffer starts with an ID3v2 header or MPEG frame sync word.
 * @param b - Raw audio bytes.
 * @returns `true` when `b` looks like an MP3 stream.
 */
export function isMp3Bytes(b: Uint8Array): boolean {
  const hasId3 = b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33
  const hasSync = b[0] === 0xff && ((b[1] ?? 0) & 0xe0) === 0xe0
  return b.byteLength >= 4 && (hasId3 || hasSync)
}

/**
 * Parse a RIFF/WAVE container (`fmt ` + `data`), downmixing multi-channel and resampling to 24 kHz mono PCM16LE.
 * @param raw - WAV container or raw 24 kHz mono PCM16LE bytes.
 * @param targetRate - Target sample rate in Hz (defaults to 24 kHz).
 * @returns Even-aligned mono PCM16LE buffer at `targetRate`.
 */
export function stripWavToPcm16Le(raw: Uint8Array, targetRate = TARGET_SILK_SAMPLE_RATE): Buffer {
  const buf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)
  if (buf.length >= 20 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE') {
    let audioFmt = 1
    let channels = 1
    let sampleRate = targetRate
    let bitsPerSample = 16
    let dataSlice: Buffer | null = null
    for (let off = 12; off + 8 <= buf.length;) {
      const id = buf.toString('ascii', off, off + 4)
      const sz = buf.readUInt32LE(off + 4)
      const start = off + 8
      if (id === 'fmt ' && sz >= 16 && start + 16 <= buf.length) {
        audioFmt = buf.readUInt16LE(start)
        channels = Math.max(1, buf.readUInt16LE(start + 2))
        sampleRate = buf.readUInt32LE(start + 4) || targetRate
        bitsPerSample = buf.readUInt16LE(start + 14) || 16
      } else if (id === 'data') {
        dataSlice = buf.subarray(start, Math.min(buf.length, start + sz))
      }
      if (sz > buf.length - start) break
      off = start + sz + (sz & 1)
    }
    if (dataSlice) {
      if (audioFmt === 1 && bitsPerSample === 16 && channels === 1 && sampleRate === targetRate) {
        return Buffer.from(dataSlice.subarray(0, dataSlice.length - (dataSlice.length & 1)))
      }
      const bytesPerSample = bitsPerSample === 32 && audioFmt === 3 ? 4 : bitsPerSample === 16 && audioFmt === 1 ? 2 : 0
      if (bytesPerSample === 0) throw new Error(`Unsupported WAV encoding fmt=${audioFmt} bits=${bitsPerSample}`)
      const frameBytes = bytesPerSample * channels
      const frames = Math.floor(dataSlice.length / frameBytes)
      const chData = Array.from({ length: channels }, () => new Float32Array(frames))
      for (let f = 0; f < frames; f += 1) {
        for (let c = 0; c < channels; c += 1) {
          const p = f * frameBytes + c * bytesPerSample
          const sample = bytesPerSample === 4 ? dataSlice.readFloatLE(p) : dataSlice.readInt16LE(p) / 32_768
          const target = chData[c]
          if (target) target[f] = sample
        }
      }
      return floatChannelsToPcm16Le(chData, frames, sampleRate, targetRate)
    }
  }
  return Buffer.from(buf.subarray(0, buf.length - (buf.length & 1)))
}

/**
 * Wrap mono PCM16LE samples in a standard 44-byte RIFF/WAVE header encoded as Base64 for browser audition.
 * @param pcm - Mono PCM16LE bytes.
 * @param sampleRate - Sample rate in Hz (defaults to 24 kHz).
 * @returns Base64-encoded `audio/wav` payload.
 */
export function encodePcm16LeToWavBase64(pcm: Uint8Array, sampleRate = TARGET_SILK_SAMPLE_RATE): string {
  const evenLen = pcm.byteLength - (pcm.byteLength & 1)
  const buf = Buffer.allocUnsafe(44 + evenLen)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + evenLen, 4)
  buf.write('WAVEfmt ', 8)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(evenLen, 40)
  Buffer.from(pcm.buffer, pcm.byteOffset, evenLen).copy(buf, 44)
  return buf.toString('base64')
}

/**
 * Concatenate 24 kHz mono PCM16LE segments with 250 ms inter-segment silence padding.
 * @param segments - Ordered PCM16LE buffers.
 * @returns Combined PCM16LE buffer.
 */
export function concatPcm24kSegments(segments: readonly Buffer[]): Buffer {
  if (segments.length <= 1) return segments[0] ?? Buffer.alloc(0)
  const silence = Buffer.alloc(INTER_SEGMENT_SILENCE_BYTES, 0)
  return Buffer.concat(segments.flatMap((seg, idx) => (idx === 0 ? [seg] : [silence, seg])))
}
