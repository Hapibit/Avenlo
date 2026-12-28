// Cloud TTS provider adapters adapted from dsh-pet, dsh-pet-voice-fishy, and dsh-tts-service (all MIT).
import { safeFetchArbitraryHttpsAudio } from './media-guard.ts'
import { sliceUtf16Safe } from './types.ts'
import {
  DEFAULT_VOICE,
  floatChannelsToPcm16Le,
  isKnownEdgeVoice,
  isMp3Bytes,
  MAX_TEXT_CHARS,
  PROVIDER_TIMEOUT_MS,
  stripWavToPcm16Le,
  TARGET_SILK_SAMPLE_RATE,
} from './voice-dsp.ts'

/** Minimal `mpg123-decoder` instance shape used for pure-WASM MP3 decoding. */
export interface MpegDecoderLike {
  readonly ready: Promise<void>
  decode(d: Uint8Array): { channelData: readonly Float32Array[]; samplesDecoded: number; sampleRate: number }
  free(): void
}

async function readErrorBodySafely(res: Response): Promise<string> {
  try {
    return sliceUtf16Safe(await res.text(), 200)
  } catch (err) {
    return err instanceof Error ? err.message : ''
  }
}

/**
 * Decode MP3 bytes in-memory to 24 kHz mono PCM16LE using pure-WASM `mpg123-decoder`.
 * @param mp3Bytes - Encoded MP3 bytes.
 * @param createDecoder - Optional test decoder factory.
 * @returns 24 kHz mono PCM16LE buffer.
 */
export async function decodeMp3ToPcm24k(
  mp3Bytes: Uint8Array,
  createDecoder?: () => Promise<MpegDecoderLike>,
): Promise<Buffer> {
  const dec = createDecoder
    ? await createDecoder()
    : await import('mpg123-decoder').then((m) => {
      const Ctor = (m as { MPEGDecoder?: new () => MpegDecoderLike }).MPEGDecoder
      if (!Ctor) throw new Error('mpg123-decoder missing MPEGDecoder')
      return new Ctor()
    })
  await dec.ready
  try {
    const d = dec.decode(mp3Bytes)
    return floatChannelsToPcm16Le(d.channelData, d.samplesDecoded, d.sampleRate, TARGET_SILK_SAMPLE_RATE)
  } finally {
    dec.free()
  }
}

const TTS_AUDIO_MAX_BYTES = 16 * 1024 * 1024

interface EdgeTtsSynthesisOptions {
  readonly rate?: string | undefined
  readonly signal?: AbortSignal | undefined
  readonly timeout?: number | undefined
}

interface EdgeTtsInstanceLike {
  synthesize?(text: string, voice: string, options?: EdgeTtsSynthesisOptions): Promise<void>
  generate?(text: string, voice: string, options?: EdgeTtsSynthesisOptions): Promise<{ readonly audio?: Uint8Array | undefined }>
  toBuffer?(): Buffer
}

type EdgeTtsCtor = new () => EdgeTtsInstanceLike

async function withHardTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} timed out after ${timeoutMs} ms`))
        }, timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function readBoundedResponseBytes(res: Response, maxBytes: number, label = 'Bailian audio'): Promise<Uint8Array> {
  if (Number(res.headers.get('content-length') ?? 0) > maxBytes) {
    throw Object.assign(new Error(`${label} content-length exceeded ${maxBytes} bytes`), { retryable: false })
  }
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer())
    if (buf.byteLength > maxBytes) {
      throw Object.assign(new Error(`${label} exceeded ${maxBytes} bytes`), { retryable: false })
    }
    return buf
  }
  const reader = res.body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  try {
    for (;;) {
      const step = await reader.read()
      if (step.done) break
      total += step.value.byteLength
      if (total > maxBytes) {
        await reader.cancel('maxBytes')
        throw Object.assign(new Error(`${label} stream exceeded ${maxBytes} bytes`), { retryable: false })
      }
      chunks.push(Buffer.from(step.value))
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks)
}

/**
 * Synthesize speech via zero-key `@andresaya/edge-tts` (`晓伊` default) and transcode to 24 kHz PCM16LE.
 * @param input - Text, optional Edge voice id, and numeric speech rate multiplier.
 * @returns 24 kHz mono PCM16LE buffer.
 */
export async function synthesizeEdgeWhalePcm24k(input: {
  text: string
  voice?: string | undefined
  speechRate?: number | undefined
}): Promise<Buffer> {
  const voice = input.voice && isKnownEdgeVoice(input.voice) ? input.voice : DEFAULT_VOICE
  const pct = Math.round(((input.speechRate ?? 1.0) - 1.0) * 100)
  const text = sliceUtf16Safe(input.text, MAX_TEXT_CHARS)
  const rateOpt = `${pct >= 0 ? '+' : ''}${pct}%`
  let lastError: unknown
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const mp3 = await withHardTimeout(
        (async () => {
          const mod = (await import('@andresaya/edge-tts')) as {
            EdgeTTS?: EdgeTtsCtor
            default?: { EdgeTTS?: EdgeTtsCtor }
          }
          const Ctor = mod.EdgeTTS ?? mod.default?.EdgeTTS
          if (!Ctor) throw new Error('@andresaya/edge-tts missing EdgeTTS')
          const tts = new Ctor()
          const synthOpts: EdgeTtsSynthesisOptions = {
            rate: rateOpt,
            signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
            timeout: PROVIDER_TIMEOUT_MS,
          }
          if (typeof tts.synthesize === 'function') {
            await tts.synthesize(text, voice, synthOpts)
            return tts.toBuffer?.() ?? Buffer.alloc(0)
          }
          if (typeof tts.generate === 'function') {
            const res = await tts.generate(text, voice, synthOpts)
            if (res.audio) return Buffer.from(res.audio)
            return tts.toBuffer?.() ?? Buffer.alloc(0)
          }
          throw new Error('@andresaya/edge-tts instance missing synthesize/generate')
        })(),
        PROVIDER_TIMEOUT_MS,
        'EdgeTTS synthesis',
      )
      if (!mp3.byteLength) throw new Error('EdgeTTS returned empty MP3')
      return await decodeMp3ToPcm24k(mp3)
    } catch (err) {
      lastError = err
      const code = err instanceof Error && 'code' in err ? String(err.code) : ''
      if (code === 'MODULE_NOT_FOUND' || code === 'ERR_MODULE_NOT_FOUND' || attempt === 3) throw err
      await new Promise(r => setTimeout(r, 300 * attempt))
    }
  }
  throw lastError instanceof Error ? lastError : new Error('EdgeTTS synthesis failed')
}

/**
 * Synthesize MP3 audio via Breeze (`api.breezeblue.ai`, `breeze-tts-2`) with 3-attempt transient retry.
 * @param input - Breeze API key, voice id, text, and optional transport overrides.
 * @returns MP3 byte buffer.
 */
export async function synthesizeBreezeMp3(input: {
  apiKey: string
  voice: string
  text: string
  speed?: number | undefined
  model?: string | undefined
  timeoutMs?: number | undefined
  baseUrl?: string | undefined
  fetchImpl?: typeof fetch | undefined
}): Promise<Buffer> {
  if (!input.apiKey.trim()) throw Object.assign(new Error('未配置 Breeze API Key'), { status: 409, retryable: false })
  const fetchFn = input.fetchImpl ?? fetch
  const base = (input.baseUrl ?? 'https://api.breezeblue.ai').replace(/\/+$/u, '')
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const res = await fetchFn(`${base}/v1/text-to-speech/${encodeURIComponent(input.voice)}`, {
        method: 'POST',
        headers: { 'xi-api-key': input.apiKey, 'content-type': 'application/json', accept: 'audio/mpeg, application/json' },
        body: JSON.stringify({
          text: sliceUtf16Safe(input.text, MAX_TEXT_CHARS),
          language_code: 'zh',
          model_id: input.model ?? 'breeze-tts-2',
          voice_settings: { speed: input.speed ?? 1.25 },
        }),
        signal: AbortSignal.timeout(input.timeoutMs ?? 30_000),
      })
      if (res.status === 401 || res.status === 403) {
        throw Object.assign(new Error('Breeze API Key 无效或已重置'), { status: 409, retryable: false })
      }
      if (!res.ok) {
        const retryable = res.status === 429 || res.status >= 500
        const detail = await readErrorBodySafely(res)
        throw Object.assign(new Error(`Breeze API ${res.status}: ${detail}`), { status: retryable ? 502 : 400, retryable })
      }
      const ct = (res.headers.get('content-type') ?? '').toLowerCase()
      if (ct.includes('application/json')) {
        const jsonBytes = await readBoundedResponseBytes(res, TTS_AUDIO_MAX_BYTES, 'Breeze JSON')
        const parsed = JSON.parse(Buffer.from(jsonBytes).toString('utf8')) as {
          url?: string
          audio_url?: string
          data?: { url?: string; audio_url?: string }
        }
        const audioUrl = parsed.url ?? parsed.audio_url ?? parsed.data?.url ?? parsed.data?.audio_url ?? ''
        if (!audioUrl.startsWith('https://')) {
          throw Object.assign(new Error('Breeze API 返回 JSON 缺少安全音频地址'), { retryable: false })
        }
        if (!input.fetchImpl) {
          const fetched = await safeFetchArbitraryHttpsAudio(audioUrl, {
            maxBytes: TTS_AUDIO_MAX_BYTES,
            timeoutMs: input.timeoutMs ?? 30_000,
          })
          return fetched.buffer
        }
        const parsedUrl = new URL(audioUrl)
        if (parsedUrl.protocol !== 'https:' || parsedUrl.username || parsedUrl.password || (parsedUrl.port !== '' && parsedUrl.port !== '443')) {
          throw Object.assign(new Error(`Blocked unsafe Breeze audio URL: ${parsedUrl.origin}`), { retryable: false })
        }
        const dl = await input.fetchImpl(parsedUrl.toString(), { signal: AbortSignal.timeout(input.timeoutMs ?? 30_000) })
        if (!dl.ok) throw Object.assign(new Error(`Breeze audio HTTP ${dl.status}`), { retryable: dl.status >= 500 })
        const buf = Buffer.from(await readBoundedResponseBytes(dl, TTS_AUDIO_MAX_BYTES, 'Breeze audio'))
        if (!buf.byteLength) throw Object.assign(new Error('Breeze API 返回空音频'), { retryable: true })
        return buf
      }
      const buf = Buffer.from(await readBoundedResponseBytes(res, TTS_AUDIO_MAX_BYTES, 'Breeze audio'))
      if (!buf.byteLength) throw Object.assign(new Error('Breeze API 返回空音频'), { retryable: true })
      return buf
    } catch (err) {
      const m = err as { status?: number; retryable?: boolean }
      if (m.retryable === false || m.status === 409 || m.status === 400 || attempt === 3) throw err
      await new Promise(r => setTimeout(r, 150 * attempt))
    }
  }
  throw new Error('Breeze 合成失败')
}

/**
 * Format a Doubao Seed-TTS 2.0 `context_texts` emotion/context prompt string.
 * @param tone - Optional `[tone:...]` emotion label.
 * @param context - Optional preceding user utterance.
 * @returns Combined instruction string or `undefined`.
 */
export function buildDoubaoInstruction(tone?: string, context?: string): string | undefined {
  const t = tone?.trim() ?? ''
  const c = context ? sliceUtf16Safe(context.trim(), 60) : ''
  return c && t ? `对方刚说：“${c}”。用${t}回答。` : c || t || undefined
}

/**
 * Parse Doubao's unidirectional concatenated JSON response stream into 24 kHz PCM16LE.
 * @param streamText - Concatenated JSON objects returned by Doubao v3 TTS.
 * @returns Stripped 24 kHz PCM16LE buffer.
 */
export function parseDoubaoConcatenatedJsonPcm(streamText: string): Buffer {
  const chunks: Buffer[] = []
  let depth = 0
  let start = -1
  let inStr = false
  let esc = false
  let consumed = 0
  for (let i = 0; i < streamText.length; i += 1) {
    const ch = streamText[i]
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') {
      inStr = true
    } else if (ch === '{') {
      if (depth++ === 0) start = i
    } else if (ch === '}' && --depth === 0 && start >= 0) {
      const p = JSON.parse(streamText.slice(start, i + 1)) as { code?: number; message?: string; data?: string }
      if (p.code !== 0 && p.code !== 20_000_000) {
        throw new Error(`Doubao TTS failed: ${p.code ?? ''} ${p.message ?? ''}`.trim())
      }
      if (p.data) chunks.push(Buffer.from(p.data, 'base64'))
      consumed = i + 1
    }
  }
  if (streamText.slice(consumed).trim()) throw new Error('Doubao TTS stream truncated')
  const pcm = Buffer.concat(chunks)
  if (!pcm.byteLength) throw new Error('Doubao TTS returned empty audio')
  return stripWavToPcm16Le(pcm)
}

/**
 * Synthesize 24 kHz PCM16LE via Doubao Seed-TTS 2.0 (`seed-icl-2.0` for `S_*` cloned voices, `seed-tts-2.0` otherwise).
 * @param input - AppID, AccessToken, speaker id, text, and optional tone/context.
 * @returns 24 kHz mono PCM16LE buffer.
 */
export async function synthesizeDoubaoSeed2Pcm24k(input: {
  appId: string
  accessToken: string
  speaker: string
  text: string
  tone?: string | undefined
  context?: string | undefined
  endpoint?: string | undefined
  fetchImpl?: typeof fetch | undefined
}): Promise<Buffer> {
  if (!input.appId.trim() || !input.accessToken.trim()) throw new Error('未配置豆包 AppID / AccessToken')
  const icl = input.speaker.startsWith('S_')
  const inst = buildDoubaoInstruction(input.tone, input.context)
  const url = input.endpoint ?? 'https://openspeech.bytedance.com/api/v3/tts/unidirectional'
  const res = await (input.fetchImpl ?? fetch)(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Api-App-Id': input.appId,
      'X-Api-Access-Key': input.accessToken,
      'X-Api-Resource-Id': icl ? 'seed-icl-2.0' : 'seed-tts-2.0',
    },
    body: JSON.stringify({
      req_params: {
        text: sliceUtf16Safe(input.text, MAX_TEXT_CHARS),
        speaker: input.speaker,
        audio_params: { format: 'pcm', sample_rate: TARGET_SILK_SAMPLE_RATE },
        ...(icl ? { model_type: 4 } : {}),
        ...(inst ? { additions: JSON.stringify({ context_texts: [inst] }) } : {}),
      },
    }),
    signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`Doubao Seed-TTS HTTP ${res.status}`)
  const raw = await readBoundedResponseBytes(res, TTS_AUDIO_MAX_BYTES * 2, 'Doubao TTS response')
  return parseDoubaoConcatenatedJsonPcm(Buffer.from(raw).toString('utf8'))
}

/**
 * Synthesize 24 kHz PCM16LE via Alibaba Bailian (`cosyvoice-v3.5-flash` or `qwen3-tts-*`).
 * @param input - DashScope API key, text, voice id, and optional model/instruction.
 * @returns 24 kHz mono PCM16LE buffer.
 */
export async function synthesizeBailianPcm24k(input: {
  apiKey: string
  text: string
  voice: string
  model?: string | undefined
  instruction?: string | undefined
  regionHost?: string | undefined
  fetchImpl?: typeof fetch | undefined
}): Promise<Buffer> {
  if (!input.apiKey.trim()) throw new Error('未配置 DASHSCOPE_API_KEY')
  const fetchFn = input.fetchImpl ?? fetch
  const model = input.model ?? 'cosyvoice-v3.5-flash'
  const qwen3 = model.startsWith('qwen3-tts')
  const host = input.regionHost ?? 'https://dashscope.aliyuncs.com'
  const path = qwen3 ? '/api/v1/services/aigc/multimodal-generation/generation' : '/api/v1/services/audio/tts/SpeechSynthesizer'
  const instKey = qwen3 ? 'instructions' : 'instruction'
  const instPatch = input.instruction?.trim() ? { [instKey]: sliceUtf16Safe(input.instruction.trim(), 80) } : {}
  const res = await fetchFn(`${host}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${input.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      input: { text: sliceUtf16Safe(input.text, MAX_TEXT_CHARS) },
      parameters: { voice: input.voice, format: 'wav', sample_rate: TARGET_SILK_SAMPLE_RATE, ...instPatch },
    }),
    signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`Bailian TTS HTTP ${res.status}`)
  if (!(res.headers.get('content-type') ?? '').includes('json')) {
    const raw = await readBoundedResponseBytes(res, TTS_AUDIO_MAX_BYTES, 'Bailian audio')
    return isMp3Bytes(raw) ? decodeMp3ToPcm24k(raw) : stripWavToPcm16Le(raw)
  }
  const jsonBytes = await readBoundedResponseBytes(res, TTS_AUDIO_MAX_BYTES * 2, 'Bailian TTS JSON')
  const p = JSON.parse(Buffer.from(jsonBytes).toString('utf8')) as { output?: { audio?: { url?: string; data?: string }; audio_url?: string } }
  if (p.output?.audio?.data) return stripWavToPcm16Le(Buffer.from(p.output.audio.data, 'base64'))
  const url = p.output?.audio?.url ?? p.output?.audio_url
  if (!url?.startsWith('https://')) throw new Error('Bailian TTS missing audio URL')
  let raw: Uint8Array
  if (!input.fetchImpl) {
    const fetched = await safeFetchArbitraryHttpsAudio(url, {
      maxBytes: TTS_AUDIO_MAX_BYTES,
      timeoutMs: PROVIDER_TIMEOUT_MS,
    })
    raw = fetched.buffer
  } else {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || (parsed.port !== '' && parsed.port !== '443')) {
      throw new Error(`Blocked unsafe Bailian audio URL: ${parsed.origin}`)
    }
    const dl = await input.fetchImpl(parsed.toString(), { signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS) })
    if (!dl.ok) throw new Error(`Bailian audio HTTP ${dl.status}`)
    raw = await readBoundedResponseBytes(dl, TTS_AUDIO_MAX_BYTES)
  }
  return isMp3Bytes(raw) ? decodeMp3ToPcm24k(raw) : stripWavToPcm16Le(raw)
}
