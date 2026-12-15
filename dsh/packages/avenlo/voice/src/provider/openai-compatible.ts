import { floatChannelsToPcm16Le } from '../edge-whale-tts.js'
import { LiveVoiceError } from '../failure.js'
import {
  DEFAULT_OPENAI_ASR_MODEL,
  DEFAULT_OPENAI_TTS_MODEL,
  DEFAULT_OPENAI_TTS_VOICE,
} from '../kinds.js'
import { scrubReminderSecrets } from '../reminder-speech.js'
import {
  DEFAULT_SPEECH_RATE,
  isOpenAiCompatibleLoopbackUrl,
  openAiCompatibleConfigError,
  parseOpenAiCompatibleBaseUrl,
  type OpenAiCompatibleConfig,
} from '../settings.js'
import type {
  VoiceProvider,
  VoiceProviderEvents,
  VoiceProviderSession,
  VoiceProviderStart,
  VoiceProviderStatus,
} from './types.js'

/** 16 kHz 单声道 PCM16 输入采样率。 */
const ASR_INPUT_SAMPLE_RATE = 16_000
/** 24 kHz 单声道 PCM16 输出采样率（对齐浏览器播放管线）。 */
const TTS_OUTPUT_SAMPLE_RATE = 24_000
/** 单句 ASR 音频上限（约 60 秒 16 kHz 单声道 PCM16）。 */
const DEFAULT_MAX_ASR_PCM_BYTES = 1_920_000
/** ASR HTTP 响应体读取上限（256 KB）。 */
const MAX_ASR_RESPONSE_BYTES = 256 * 1024
/** 单次 TTS 输出 PCM16 上限（约 50 秒 24 kHz 单声道 PCM16）。 */
const DEFAULT_MAX_TTS_AUDIO_BYTES = 2_400_000
/** 单次 ASR 请求默认超时（毫秒）。 */
const DEFAULT_ASR_TIMEOUT_MS = 25_000
/** 单次 TTS 请求默认超时（毫秒）。 */
const DEFAULT_TTS_TIMEOUT_MS = 30_000
/** OpenAI 兼容 / 本机语音试听默认短句。 */
export const DEFAULT_OPENAI_PREVIEW_TEXT = '你好，这是本机兼容语音测试。'
/** OpenAI 兼容 / 本机语音试听最大请求超时（毫秒）。 */
export const OPENAI_PREVIEW_TIMEOUT_MS = 15_000
/** OpenAI 兼容 / 本机语音试听文本字符上限。 */
export const OPENAI_PREVIEW_MAX_TEXT_CHARS = 200
/** OpenAI 兼容 / 本机语音试听输出 WAV 采样率（Hz）。 */
export const OPENAI_PREVIEW_SAMPLE_RATE = TTS_OUTPUT_SAMPLE_RATE
/** OpenAI 兼容文本合成最大字符数。 */
const MAX_TTS_INPUT_CHARS = 2_000
/** OpenAI `/audio/speech` 语速允许范围。 */
const MIN_OPENAI_TTS_SPEED = 0.25
const MAX_OPENAI_TTS_SPEED = 4.0

/** 40 ms 16 kHz PCM16 帧字节数（640 样本）。 */
const VAD_FRAME_BYTES = 1_280
/** 人声起音前保留的 240 ms 预缓冲上限。 */
const VAD_PRE_ROLL_MAX_BYTES = 7_680
/** 默认判定为人声的 Int16 RMS 阈值（约 1.5% 满量程）。 */
const DEFAULT_SPEECH_RMS_THRESHOLD = 500
/** 默认触发停顿提交的静音时长（毫秒）。 */
const DEFAULT_SILENCE_COMMIT_MS = 640
/** 默认触发转写的最小人声字节数（约 10 ms）。 */
const DEFAULT_MIN_SPEECH_BYTES = 320
/** 客户端 PTT 松手后控制器注入的 320 ms 全零静音提交帧阈值。 */
const PTT_SILENCE_FLUSH_BYTES = 10_240
/** 默认下行 24 kHz PCM16 分片大小（约 400 ms）。 */
const DEFAULT_TTS_CHUNK_BYTES = 19_200

/** OpenAI 兼容 ASR 转写请求配置。 */
export interface OpenAiCompatibleAsrConfig {
  /** OpenAI 兼容服务基础地址（如 `http://127.0.0.1:8000/v1` 或 `https://api.openai.com/v1`）。 */
  readonly baseUrl: string
  /** 可选 Bearer API Key（本机回环地址可省略，远端 HTTPS 地址必填）。 */
  readonly apiKey?: string
  /** ASR 模型名（默认 `whisper-1`）。 */
  readonly asrModel?: string
  /** 可选识别语种提示（如 `zh`、`en`）。 */
  readonly language?: string
  /** 请求超时时间（毫秒，默认 `25000`）。 */
  readonly timeoutMs?: number
  /** 允许输入的最大 PCM16 字节数（默认 `1920000`）。 */
  readonly maxAudioBytes?: number
  /** 可选自定义 `fetch` 实现（供单元测试注入）。 */
  readonly fetchImpl?: typeof fetch
}

/** OpenAI 兼容 TTS 合成请求配置。 */
export interface OpenAiCompatibleTtsConfig {
  /** OpenAI 兼容服务基础地址（如 `http://127.0.0.1:8000/v1` 或 `https://api.openai.com/v1`）。 */
  readonly baseUrl: string
  /** 可选 Bearer API Key（本机回环地址可省略，远端 HTTPS 地址必填）。 */
  readonly apiKey?: string
  /** TTS 模型名（默认 `tts-1`）。 */
  readonly ttsModel?: string
  /** TTS 音色名（默认 `alloy`）。 */
  readonly ttsVoice?: string
  /** 语速倍率（默认 `1.0`，自动钳位至 OpenAI 允许范围 `0.25..4.0`）。 */
  readonly speechRate?: number
  /** 请求超时时间（毫秒，默认 `30000`）。 */
  readonly timeoutMs?: number
  /** 允许输出的最大 24 kHz PCM16 字节数（默认 `2400000`）。 */
  readonly maxAudioBytes?: number
  /** 可选自定义 `fetch` 实现（供单元测试注入）。 */
  readonly fetchImpl?: typeof fetch
}

/** OpenAI 兼容会话级语音提供方初始化选项。 */
export interface OpenAiCompatibleSessionVoiceProviderOptions {
  /** 解析当前生效的 OpenAI 兼容语音服务配置。 */
  readonly resolveConfig: () => OpenAiCompatibleConfig | Promise<OpenAiCompatibleConfig>
  /** 可选自定义 ASR 转写实现，默认使用 {@link transcribeOpenAiCompatible}。 */
  readonly transcribe?: typeof transcribeOpenAiCompatible
  /** 可选自定义 TTS 合成实现，默认使用 {@link synthesizeOpenAiCompatibleSpeech}。 */
  readonly synthesize?: typeof synthesizeOpenAiCompatibleSpeech
  /** 可选自定义 `fetch` 实现。 */
  readonly fetchImpl?: typeof fetch
  /** 判定为人声的 Int16 RMS 阈值（默认 `500`）。 */
  readonly speechRmsThreshold?: number
  /** 说话后触发自动提交的静音时长（毫秒，默认 `640`）。 */
  readonly silenceCommitMs?: number
  /** 触发转写的最小人声字节数（默认 `320`）。 */
  readonly minSpeechBytes?: number
  /** 下行 24 kHz PCM16 音频分片大小（字节，默认 `19200`）。 */
  readonly ttsChunkBytes?: number
}

function redactText(text: string, secret: string | undefined): string {
  let sanitized = text
  if (secret !== undefined && secret.length > 0) {
    sanitized = sanitized.replaceAll(secret, '[REDACTED]')
  }
  return sanitized
    .replace(/Bearer\s+\S+/giu, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/gu, '[REDACTED]')
}

function makeAbortError(signal: AbortSignal, secret: string | undefined, fallback: string): Error {
  const reason: unknown = signal.reason
  if (reason instanceof Error) {
    const safeMessage = redactText(reason.message || fallback, secret)
    const err = new Error(safeMessage)
    err.name = reason.name || 'AbortError'
    return err
  }
  const err = new Error(fallback)
  err.name = 'AbortError'
  return err
}

function classifyHttpError(status: number, operation: 'ASR' | 'TTS'): LiveVoiceError {
  if (status === 401 || status === 403) {
    return new LiveVoiceError(
      'auth',
      401,
      `OpenAI-compatible voice ${operation} rejected the API key.`,
      status,
      'API_KEY_INVALID',
    )
  }
  if (status === 429) {
    return new LiveVoiceError(
      'quota',
      429,
      `OpenAI-compatible voice ${operation} rate limit exceeded.`,
      status,
    )
  }
  return new LiveVoiceError(
    'signaling',
    502,
    `OpenAI-compatible voice ${operation} request failed (${String(status)}).`,
    status,
  )
}

function resolveValidatedEndpoint(
  baseUrlRaw: string,
  apiKeyRaw: string | undefined,
): { readonly baseUrl: string; readonly apiKey: string | undefined } {
  const baseUrl = parseOpenAiCompatibleBaseUrl(baseUrlRaw)
  if (baseUrl === undefined) {
    throw new LiveVoiceError(
      'signaling',
      400,
      'OpenAI-compatible voice base URL must be https:// or a local http:// loopback address.',
      undefined,
      'INVALID_BASE_URL',
    )
  }
  const trimmedKey = apiKeyRaw?.trim()
  const apiKey = trimmedKey !== undefined && trimmedKey.length > 0 ? trimmedKey : undefined
  if (!isOpenAiCompatibleLoopbackUrl(baseUrl) && apiKey === undefined) {
    throw new LiveVoiceError(
      'auth',
      401,
      'API key is required for remote OpenAI-compatible voice endpoints.',
      undefined,
      'API_KEY_REQUIRED',
    )
  }
  return { baseUrl, apiKey }
}

/** OpenAI 兼容 / 本机语音试听合成结果。 */
export interface OpenAiCompatiblePreviewResult {
  /** 24 kHz 单声道 16-bit RIFF/WAVE 完整音频字节。 */
  readonly wav: Buffer
  /** 服务端实测合成耗时（毫秒）。 */
  readonly latencyMs: number
}

function positiveIntOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : fallback
}

function isAborted(signal: AbortSignal): boolean {
  return signal.aborted
}

async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
  sizeErrorMessage: string,
): Promise<Buffer> {
  const contentLengthHeader = response.headers.get('content-length')
  if (contentLengthHeader !== null) {
    const declaredLength = Number(contentLengthHeader)
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      await response.body?.cancel().catch(() => {})
      throw new LiveVoiceError('signaling', 502, sizeErrorMessage)
    }
  }
  if (response.body === null || typeof response.body.getReader !== 'function') {
    const raw = Buffer.from(await response.arrayBuffer())
    if (raw.length > maxBytes) {
      throw new LiveVoiceError('signaling', 502, sizeErrorMessage)
    }
    return raw
  }
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  try {
    for (;;) {
      signal.throwIfAborted()
      const step = await reader.read()
      if (step.done) break
      const value = step.value
      if (value.byteLength === 0) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new LiveVoiceError('signaling', 502, sizeErrorMessage)
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {
      // Lock may already be released after cancel.
    }
  }
  return Buffer.concat(chunks, total)
}

/**
 * 将单声道 16-bit 小端 PCM 字节流封装为标准 RIFF/WAVE 音频缓冲。
 * @param pcm16 - 单声道小端 16-bit PCM 数据（字节长度须为偶数）。
 * @param sampleRate - 采样率（Hz，默认 `16000`）。
 * @returns 含 44 字节规范 WAV 文件头与 PCM 载荷的完整缓冲。
 */
export function encodePcm16ToWav(pcm16: Buffer, sampleRate = ASR_INPUT_SAMPLE_RATE): Buffer {
  if (!Buffer.isBuffer(pcm16) || pcm16.length % 2 !== 0) {
    throw new Error('PCM16 audio must be an even-length Buffer')
  }
  if (!Number.isInteger(sampleRate) || sampleRate <= 0 || sampleRate > 192_000) {
    throw new Error('Invalid WAV sample rate')
  }
  const dataLength = pcm16.length
  const wav = Buffer.allocUnsafe(44 + dataLength)
  wav.write('RIFF', 0, 'ascii')
  wav.writeUInt32LE(36 + dataLength, 4)
  wav.write('WAVE', 8, 'ascii')
  wav.write('fmt ', 12, 'ascii')
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(sampleRate, 24)
  wav.writeUInt32LE(sampleRate * 2, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36, 'ascii')
  wav.writeUInt32LE(dataLength, 40)
  pcm16.copy(wav, 44)
  return wav
}

function isRiffWav(buffer: Buffer): boolean {
  return buffer.length >= 12
    && buffer.subarray(0, 4).toString('ascii') === 'RIFF'
    && buffer.subarray(8, 12).toString('ascii') === 'WAVE'
}

function decodeWavToPcm24k(buffer: Buffer, maxAudioBytes: number): Buffer {
  let offset = 12
  let audioFormat: number | undefined
  let channels: number | undefined
  let sampleRate: number | undefined
  let bitsPerSample: number | undefined
  let dataSlice: Buffer | undefined

  while (offset + 8 <= buffer.length) {
    const chunkId = buffer.subarray(offset, offset + 4).toString('ascii')
    const chunkSize = buffer.readUInt32LE(offset + 4)
    const chunkStart = offset + 8
    if (chunkId === 'fmt ' && chunkSize >= 16 && chunkStart + 16 <= buffer.length) {
      audioFormat = buffer.readUInt16LE(chunkStart)
      channels = buffer.readUInt16LE(chunkStart + 2)
      sampleRate = buffer.readUInt32LE(chunkStart + 4)
      bitsPerSample = buffer.readUInt16LE(chunkStart + 14)
      if (audioFormat === 0xfffe && chunkSize >= 40 && chunkStart + 26 <= buffer.length) {
        audioFormat = buffer.readUInt16LE(chunkStart + 24)
      }
    } else if (chunkId === 'data') {
      const available = buffer.length - chunkStart
      const effectiveSize = (chunkSize === 0 || chunkSize === 0xffffffff || chunkSize > available)
        ? available
        : chunkSize
      dataSlice = buffer.subarray(chunkStart, chunkStart + effectiveSize)
      break
    }
    const paddedSize = chunkSize + (chunkSize % 2)
    const nextOffset = chunkStart + paddedSize
    if (nextOffset <= offset || nextOffset > buffer.length) break
    offset = nextOffset
  }

  if (
    dataSlice === undefined
    || dataSlice.length === 0
    || (audioFormat !== 1 && audioFormat !== 3)
    || channels === undefined
    || channels < 1
    || channels > 8
    || sampleRate === undefined
    || sampleRate < 8_000
    || sampleRate > 192_000
    || bitsPerSample === undefined
  ) {
    throw new LiveVoiceError('signaling', 502, 'OpenAI-compatible TTS returned an unsupported WAV header.')
  }

  if (audioFormat === 1 && channels === 1 && sampleRate === TTS_OUTPUT_SAMPLE_RATE && bitsPerSample === 16) {
    const evenLen = dataSlice.length - (dataSlice.length % 2)
    if (evenLen === 0 || evenLen > maxAudioBytes) {
      throw new LiveVoiceError('signaling', 502, 'OpenAI-compatible TTS returned empty or oversized audio.')
    }
    return Buffer.from(dataSlice.subarray(0, evenLen))
  }

  const bytesPerSample = bitsPerSample / 8
  const validFormat = (audioFormat === 1 && (bitsPerSample === 8 || bitsPerSample === 16 || bitsPerSample === 24 || bitsPerSample === 32))
    || (audioFormat === 3 && bitsPerSample === 32)
  if (!validFormat || !Number.isInteger(bytesPerSample)) {
    throw new LiveVoiceError('signaling', 502, 'OpenAI-compatible TTS returned an unsupported WAV sample format.')
  }

  const frameBytes = channels * bytesPerSample
  const frameCount = Math.floor(dataSlice.length / frameBytes)
  if (frameCount <= 0) {
    throw new LiveVoiceError('signaling', 502, 'OpenAI-compatible TTS returned empty WAV audio.')
  }

  const mono = new Float32Array(frameCount)
  for (let frame = 0; frame < frameCount; frame += 1) {
    let sum = 0
    for (let ch = 0; ch < channels; ch += 1) {
      const sampleOffset = frame * frameBytes + ch * bytesPerSample
      let sample = 0
      if (audioFormat === 3) {
        sample = dataSlice.readFloatLE(sampleOffset)
      } else if (bitsPerSample === 8) {
        sample = (dataSlice.readUInt8(sampleOffset) - 128) / 128
      } else if (bitsPerSample === 16) {
        sample = dataSlice.readInt16LE(sampleOffset) / 32_768
      } else if (bitsPerSample === 24) {
        const b0 = dataSlice[sampleOffset] ?? 0
        const b1 = dataSlice[sampleOffset + 1] ?? 0
        const b2 = dataSlice[sampleOffset + 2] ?? 0
        const raw24 = b0 | (b1 << 8) | (b2 << 16)
        const signed24 = (raw24 & 0x800000) !== 0 ? raw24 | ~0xffffff : raw24
        sample = signed24 / 8_388_608
      } else {
        sample = dataSlice.readInt32LE(sampleOffset) / 2_147_483_648
      }
      sum += sample
    }
    mono[frame] = sum / channels
  }

  const pcm24k = floatChannelsToPcm16Le([mono], frameCount, sampleRate, TTS_OUTPUT_SAMPLE_RATE)
  if (pcm24k.length === 0 || pcm24k.length % 2 !== 0 || pcm24k.length > maxAudioBytes) {
    throw new LiveVoiceError('signaling', 502, 'OpenAI-compatible TTS returned empty or oversized audio.')
  }
  return pcm24k
}

/**
 * 将 OpenAI 兼容 `/audio/speech` 返回的原始音频字节规范化为 24 kHz 单声道 PCM16LE。
 * 同时兼容原始 24 kHz PCM 与回退返回的 RIFF WAV 容器（支持自动去头、单声道混音与重采样）。
 * @param raw - 服务端返回的音频字节缓冲。
 * @param contentType - 可选 HTTP `Content-Type` 响应头，用于拦截非音频文本/JSON 错误体。
 * @param maxAudioBytes - 允许产出的最大 PCM16 字节数（默认 `2400000`）。
 * @returns 校验通过的偶数长度 24 kHz 单声道 PCM16LE 缓冲。
 */
export function decodeOpenAiSpeechAudio(
  raw: Buffer,
  contentType?: string,
  maxAudioBytes = DEFAULT_MAX_TTS_AUDIO_BYTES,
): Buffer {
  const normalizedType = contentType?.split(';')[0]?.trim().toLowerCase() ?? ''
  if (
    normalizedType.startsWith('text/')
    || normalizedType === 'application/json'
    || normalizedType === 'application/problem+json'
  ) {
    throw new LiveVoiceError('signaling', 502, 'OpenAI-compatible TTS returned a non-audio response.')
  }
  if (raw.length === 0) {
    throw new LiveVoiceError('signaling', 502, 'OpenAI-compatible TTS returned empty audio.')
  }
  if (isRiffWav(raw)) {
    return decodeWavToPcm24k(raw, maxAudioBytes)
  }
  if (raw.length > maxAudioBytes || raw.length % 2 !== 0) {
    throw new LiveVoiceError('signaling', 502, 'OpenAI-compatible TTS returned malformed or oversized PCM16 audio.')
  }
  return raw
}

/**
 * 调用 OpenAI 兼容 `POST <baseUrl>/audio/transcriptions` 接口转写 16 kHz 单声道 PCM16 音频。
 * 强制端点安全校验、`redirect: 'error'`、大小与超时上限以及错误密钥脱敏。
 * @param config - 端点地址、可选密钥、ASR 模型与超时配置。
 * @param pcm16 - 16 kHz 单声道 PCM16 音频缓冲。
 * @param signal - 调用方取消信号。
 * @returns 去除首尾空白后的转写文本。
 */
export async function transcribeOpenAiCompatible(
  config: OpenAiCompatibleAsrConfig,
  pcm16: Buffer,
  signal: AbortSignal,
): Promise<string> {
  if (isAborted(signal)) throw makeAbortError(signal, config.apiKey, 'Voice transcription cancelled')
  const { baseUrl, apiKey } = resolveValidatedEndpoint(config.baseUrl, config.apiKey)
  const maxAudioBytes = positiveIntOr(config.maxAudioBytes, DEFAULT_MAX_ASR_PCM_BYTES)
  if (!Buffer.isBuffer(pcm16) || pcm16.length === 0 || pcm16.length % 2 !== 0 || pcm16.length > maxAudioBytes) {
    throw new Error('voice: invalid single-utterance PCM16 audio')
  }

  const wav = encodePcm16ToWav(pcm16, ASR_INPUT_SAMPLE_RATE)
  const wavCopy = new Uint8Array(wav.byteLength)
  wavCopy.set(wav)
  const form = new FormData()
  form.append('file', new Blob([wavCopy], { type: 'audio/wav' }), 'speech.wav')
  form.append('model', config.asrModel?.trim() || DEFAULT_OPENAI_ASR_MODEL)
  if (config.language !== undefined && config.language.trim().length > 0) {
    form.append('language', config.language.trim())
  }

  const timeoutMs = positiveIntOr(config.timeoutMs, DEFAULT_ASR_TIMEOUT_MS)
  const timeoutController = new AbortController()
  const timer = setTimeout(() => {
    timeoutController.abort(new Error('OpenAI-compatible ASR timed out'))
  }, timeoutMs)
  timer.unref()

  const combinedSignal = AbortSignal.any([signal, timeoutController.signal])
  const fetchFn = config.fetchImpl ?? fetch

  try {
    const response = await fetchFn(`${baseUrl}/audio/transcriptions`, {
      method: 'POST',
      headers: apiKey === undefined ? {} : { authorization: `Bearer ${apiKey}` },
      body: form,
      redirect: 'error',
      signal: combinedSignal,
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw classifyHttpError(response.status, 'ASR')
    }
    const rawBytes = await readBoundedResponseBytes(
      response,
      MAX_ASR_RESPONSE_BYTES,
      combinedSignal,
      'OpenAI-compatible ASR response too large.',
    )
    const rawText = rawBytes.toString('utf8')
    const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? ''
    if (contentType === 'text/plain') {
      return rawText.trim()
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(rawText)
    } catch {
      throw new LiveVoiceError('signaling', 502, 'OpenAI-compatible ASR returned invalid JSON.')
    }
    if (typeof parsed !== 'object' || parsed === null || !('text' in parsed) || typeof parsed.text !== 'string') {
      throw new LiveVoiceError('signaling', 502, 'OpenAI-compatible ASR response is missing transcript text.')
    }
    return parsed.text.trim()
  } catch (error) {
    if (error instanceof LiveVoiceError) throw error
    if (isAborted(timeoutController.signal)) {
      throw new LiveVoiceError('network', 504, 'OpenAI-compatible voice ASR request timed out.')
    }
    if (isAborted(signal)) {
      throw makeAbortError(signal, apiKey, 'Voice transcription cancelled')
    }
    throw new LiveVoiceError('network', 502, 'OpenAI-compatible voice ASR request failed.')
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 调用 OpenAI 兼容 `POST <baseUrl>/audio/speech` 接口将文本合成为 24 kHz 单声道 PCM16LE 音频。
 * 请求 `response_format: 'pcm'` 并在上游返回 RIFF WAV 时自动解析归一化为 24 kHz PCM16。
 * @param config - 端点地址、可选密钥、TTS 模型/音色、语速与超时配置。
 * @param text - 待合成的非空语音文本。
 * @param signal - 调用方取消信号。
 * @returns 校验通过的 24 kHz 单声道 PCM16LE 音频缓冲。
 */
export async function synthesizeOpenAiCompatibleSpeech(
  config: OpenAiCompatibleTtsConfig,
  text: string,
  signal: AbortSignal,
): Promise<Buffer> {
  if (isAborted(signal)) throw makeAbortError(signal, config.apiKey, 'Voice synthesis cancelled')
  const { baseUrl, apiKey } = resolveValidatedEndpoint(config.baseUrl, config.apiKey)
  if (typeof text !== 'string' || text.trim().length === 0 || text.length > MAX_TTS_INPUT_CHARS) {
    throw new Error('Invalid speech synthesis text')
  }
  const speakText = scrubReminderSecrets(text)

  const maxAudioBytes = positiveIntOr(config.maxAudioBytes, DEFAULT_MAX_TTS_AUDIO_BYTES)
  const maxRawResponseBytes = maxAudioBytes * 2 + 65_536
  const rawSpeed = config.speechRate ?? DEFAULT_SPEECH_RATE
  const speed = Number.isFinite(rawSpeed)
    ? Math.max(MIN_OPENAI_TTS_SPEED, Math.min(MAX_OPENAI_TTS_SPEED, Math.round(rawSpeed * 100) / 100))
    : DEFAULT_SPEECH_RATE

  const timeoutMs = positiveIntOr(config.timeoutMs, DEFAULT_TTS_TIMEOUT_MS)
  const timeoutController = new AbortController()
  const timer = setTimeout(() => {
    timeoutController.abort(new Error('OpenAI-compatible TTS timed out'))
  }, timeoutMs)
  timer.unref()

  const combinedSignal = AbortSignal.any([signal, timeoutController.signal])
  const fetchFn = config.fetchImpl ?? fetch

  try {
    const response = await fetchFn(`${baseUrl}/audio/speech`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(apiKey === undefined ? {} : { authorization: `Bearer ${apiKey}` }),
      },
      body: JSON.stringify({
        model: config.ttsModel?.trim() || DEFAULT_OPENAI_TTS_MODEL,
        input: speakText,
        voice: config.ttsVoice?.trim() || DEFAULT_OPENAI_TTS_VOICE,
        response_format: 'pcm',
        speed,
      }),
      redirect: 'error',
      signal: combinedSignal,
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw classifyHttpError(response.status, 'TTS')
    }
    const rawAudio = await readBoundedResponseBytes(
      response,
      maxRawResponseBytes,
      combinedSignal,
      'OpenAI-compatible TTS audio too large.',
    )
    const contentType = response.headers.get('content-type') ?? undefined
    return decodeOpenAiSpeechAudio(rawAudio, contentType, maxAudioBytes)
  } catch (error) {
    if (error instanceof LiveVoiceError) throw error
    if (isAborted(timeoutController.signal)) {
      throw new LiveVoiceError('network', 504, 'OpenAI-compatible voice TTS request timed out.')
    }
    if (isAborted(signal)) {
      throw makeAbortError(signal, apiKey, 'Voice synthesis cancelled')
    }
    throw new LiveVoiceError('network', 502, 'OpenAI-compatible voice TTS request failed.')
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 调用 OpenAI 兼容 / 本机 `/audio/speech` 合成短试听音频并封装为 24 kHz 单声道 RIFF/WAVE。
 * 强制端点安全校验、15 秒以内有界超时及错误脱敏。
 * @param config - 端点地址、可选密钥、TTS 模型/音色、语速与超时配置。
 * @param text - 可选试听短句（留空时使用默认测试句，上限 200 字）。
 * @param signal - 调用方取消信号。
 * @returns 包含标准 WAV 字节与耗时（毫秒）的试听结果。
 */
export async function synthesizeOpenAiCompatiblePreview(
  config: OpenAiCompatibleTtsConfig,
  text: string | undefined,
  signal: AbortSignal,
): Promise<OpenAiCompatiblePreviewResult> {
  const trimmed = text?.trim() ?? ''
  const previewText = trimmed.length > 0 ? trimmed : DEFAULT_OPENAI_PREVIEW_TEXT
  if (previewText.length > OPENAI_PREVIEW_MAX_TEXT_CHARS) {
    throw new LiveVoiceError('signaling', 400, 'Preview text must be 200 characters or fewer.')
  }
  const requestedTimeout = positiveIntOr(config.timeoutMs, OPENAI_PREVIEW_TIMEOUT_MS)
  const boundedTimeoutMs = Math.min(requestedTimeout, OPENAI_PREVIEW_TIMEOUT_MS)
  const startedAt = performance.now()
  const pcm = await synthesizeOpenAiCompatibleSpeech(
    {
      ...config,
      timeoutMs: boundedTimeoutMs,
    },
    previewText,
    signal,
  )
  const wav = encodePcm16ToWav(pcm, OPENAI_PREVIEW_SAMPLE_RATE)
  const latencyMs = Math.max(0, Math.round(performance.now() - startedAt))
  return { wav, latencyMs }
}

function pcm16Rms(chunk: Buffer): number {
  const sampleCount = Math.floor(chunk.length / 2)
  if (sampleCount === 0) return 0
  let sumSquares = 0
  for (let index = 0; index < sampleCount; index += 1) {
    const sample = chunk.readInt16LE(index * 2)
    sumSquares += sample * sample
  }
  return Math.sqrt(sumSquares / sampleCount)
}

interface ActiveHttpTts {
  readonly responseId: string
  readonly generation: number
  readonly controller: AbortController
  finished: boolean
}

/**
 * OpenAI 兼容 / 本机 HTTP 实时语音会话提供方。
 * 复用现有 `aliyun-websocket` PCM 音频通道与 `sessionOwned: true` 对话模式：
 * 入站 16 kHz PCM16 经本地 RMS VAD / PTT 提交调用 `/audio/transcriptions`，
 * 出站回复经 `/audio/speech` 合成 24 kHz PCM16 分片下发，支持随时取消与关闭中止在途请求。
 */
export class OpenAiCompatibleSessionVoiceProvider implements VoiceProvider {
  readonly kind = 'openai-compatible' as const
  readonly sessionOwned = true as const

  constructor(private readonly options: OpenAiCompatibleSessionVoiceProviderOptions) {}

  /**
   * 查询当前 OpenAI 兼容语音配置的本地就绪状态。
   * @returns 提供方就绪状态、地址、模型与音色摘要。
   */
  async status(): Promise<VoiceProviderStatus> {
    const config = await this.options.resolveConfig()
    const issue = openAiCompatibleConfigError(config)
    const normalizedBaseUrl = parseOpenAiCompatibleBaseUrl(config.baseUrl)
    return {
      kind: this.kind,
      ready: issue === undefined,
      ...(normalizedBaseUrl === undefined ? {} : { baseUrl: normalizedBaseUrl }),
      model: config.asrModel,
      voiceId: config.ttsVoice,
      hasKey: Boolean(config.apiKey && config.apiKey.trim().length > 0),
      voices: [],
      ...(issue === undefined ? {} : { error: issue.message }),
    }
  }

  /**
   * 解析配置并启动绑定主会话的 OpenAI 兼容实时语音通话实例。
   * @param input - 通话身份、目标音色与取消信号。
   * @param events - 通话事件与音频帧回调集合。
   * @returns 支持 VAD/PTT 转写、分句合成与即时取消的语音会话。
   */
  async start(input: VoiceProviderStart, events: VoiceProviderEvents): Promise<VoiceProviderSession> {
    input.signal.throwIfAborted()
    const config = await this.options.resolveConfig()
    return this.startWithResolved(config, input, events)
  }

  /**
   * 使用已解析并校验的配置直接启动 OpenAI 兼容通话会话，避免拨号阶段重复读盘。
   * @param config - 已解析的 OpenAI 兼容语音配置。
   * @param input - 通话身份、目标音色与取消信号。
   * @param events - 通话事件与音频帧回调集合。
   * @returns 可直接连接与收发音频的会话实例。
   */
  startWithResolved(
    config: OpenAiCompatibleConfig,
    input: VoiceProviderStart,
    events: VoiceProviderEvents,
  ): Promise<VoiceProviderSession> {
    try {
      input.signal.throwIfAborted()
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)))
    }
    const issue = openAiCompatibleConfigError(config)
    if (issue !== undefined) return Promise.reject(issue)

    const transcribeFn = this.options.transcribe ?? transcribeOpenAiCompatible
    const synthesizeFn = this.options.synthesize ?? synthesizeOpenAiCompatibleSpeech
    const fetchImpl = this.options.fetchImpl
    const speechRmsThreshold = positiveIntOr(this.options.speechRmsThreshold, DEFAULT_SPEECH_RMS_THRESHOLD)
    const silenceCommitMs = positiveIntOr(this.options.silenceCommitMs, DEFAULT_SILENCE_COMMIT_MS)
    const silenceCommitBytes = Math.max(VAD_FRAME_BYTES, Math.round((silenceCommitMs / 1000) * ASR_INPUT_SAMPLE_RATE * 2))
    const minSpeechBytes = positiveIntOr(this.options.minSpeechBytes, DEFAULT_MIN_SPEECH_BYTES)
    const rawChunkBytes = positiveIntOr(this.options.ttsChunkBytes, DEFAULT_TTS_CHUNK_BYTES)
    const ttsChunkBytes = Math.max(2, rawChunkBytes - (rawChunkBytes % 2))
    const effectiveVoice = input.voice.trim().length > 0 ? input.voice.trim() : config.ttsVoice

    let closed = false
    const isClosed = (): boolean => closed
    let connected = false
    let closePromise: Promise<void> | undefined
    const sessionAbort = new AbortController()
    const inFlightAsrControllers = new Set<AbortController>()
    let asrChain: Promise<void> = Promise.resolve()

    let speaking = false
    let segmentSeq = 0
    let activeSegmentId = ''
    const preRollChunks: Buffer[] = []
    let preRollBytes = 0
    const speechChunks: Buffer[] = []
    let speechBytes = 0
    let voicedBytes = 0
    let trailingSilenceBytes = 0
    let lastProgressAt = 0
    let idleCommitTimer: ReturnType<typeof setTimeout> | undefined

    let speechGeneration = 0
    let activeTts: ActiveHttpTts | undefined
    const inFlightTtsTasks = new Set<Promise<void>>()
    const finishedResponseIds = new Set<string>()

    const rememberFinishedResponseId = (responseId: string): void => {
      if (responseId.length === 0) return
      finishedResponseIds.add(responseId)
      while (finishedResponseIds.size > 512) {
        const oldest = finishedResponseIds.values().next().value
        if (oldest === undefined) break
        finishedResponseIds.delete(oldest)
      }
    }

    const clearIdleCommitTimer = (): void => {
      if (idleCommitTimer !== undefined) {
        clearTimeout(idleCommitTimer)
        idleCommitTimer = undefined
      }
    }

    const resetSpeechBuffers = (): void => {
      speaking = false
      activeSegmentId = ''
      speechChunks.length = 0
      speechBytes = 0
      voicedBytes = 0
      trailingSilenceBytes = 0
      preRollChunks.length = 0
      preRollBytes = 0
      clearIdleCommitTimer()
    }

    const pushPreRoll = (frame: Buffer): void => {
      const copy = Buffer.from(frame)
      preRollChunks.push(copy)
      preRollBytes += copy.length
      while (preRollChunks.length > 0 && preRollBytes > VAD_PRE_ROLL_MAX_BYTES) {
        const dropped = preRollChunks.shift()
        if (dropped !== undefined) preRollBytes -= dropped.length
      }
    }

    const commitSpeech = (): void => {
      clearIdleCommitTimer()
      if (!speaking) return
      const segmentId = activeSegmentId
      const hadVoiced = voicedBytes >= minSpeechBytes
      const pcm = speechBytes > 0 ? Buffer.concat(speechChunks, speechBytes) : Buffer.alloc(0)
      resetSpeechBuffers()
      if (!hadVoiced || pcm.length < 2 || isClosed()) return

      events.onSpeechStopped?.(segmentId)
      const requestAbort = new AbortController()
      inFlightAsrControllers.add(requestAbort)
      const combinedSignal = AbortSignal.any([sessionAbort.signal, requestAbort.signal])
      const task = asrChain.then(async () => {
        if (isClosed() || isAborted(combinedSignal)) return
        try {
          const transcript = await transcribeFn(
            {
              baseUrl: config.baseUrl,
              ...(config.apiKey === undefined ? {} : { apiKey: config.apiKey }),
              asrModel: config.asrModel,
              ...(fetchImpl === undefined ? {} : { fetchImpl }),
            },
            pcm,
            combinedSignal,
          )
          if (isClosed() || isAborted(combinedSignal)) return
          const trimmed = transcript.trim()
          if (trimmed.length > 0) {
            events.onFinalTranscript?.(segmentId, trimmed)
          }
        } catch (error) {
          if (isClosed() || isAborted(combinedSignal)) return
          const code = error instanceof LiveVoiceError ? error.code : undefined
          events.onEvent({
            type: 'error',
            message: error instanceof LiveVoiceError ? error.message : 'OpenAI-compatible ASR failed',
            ...(code === undefined ? {} : { code }),
          })
        }
      }).finally(() => {
        inFlightAsrControllers.delete(requestAbort)
      })
      asrChain = task.then(() => undefined, () => undefined)
    }

    const armIdleCommitTimer = (): void => {
      clearIdleCommitTimer()
      if (isClosed() || !speaking) return
      idleCommitTimer = setTimeout(() => {
        idleCommitTimer = undefined
        if (!isClosed() && speaking) commitSpeech()
      }, silenceCommitMs)
      idleCommitTimer.unref()
    }

    const completeSpeechEntry = (entry: ActiveHttpTts): void => {
      if (entry.finished) return
      entry.finished = true
      rememberFinishedResponseId(entry.responseId)
      if (activeTts === entry) activeTts = undefined
      if (!isClosed() && entry.generation === speechGeneration) {
        events.onSpeechFinished?.(entry.responseId)
      }
    }

    const cancelSpeech = async (): Promise<void> => {
      speechGeneration += 1
      const current = activeTts
      activeTts = undefined
      if (current !== undefined) {
        current.controller.abort(new Error('Speech cancelled'))
      }
      if (inFlightTtsTasks.size > 0) {
        await Promise.allSettled([...inFlightTtsTasks])
      }
    }

    const close = (): Promise<void> => {
      if (closePromise !== undefined) return closePromise
      closed = true
      resetSpeechBuffers()
      input.signal.removeEventListener('abort', onOuterAbort)
      sessionAbort.abort(new Error('Voice session closed'))
      for (const controller of inFlightAsrControllers) {
        controller.abort(new Error('Voice session closed'))
      }
      closePromise = Promise.allSettled([cancelSpeech(), asrChain]).then(() => undefined)
      return closePromise
    }

    const onOuterAbort = (): void => {
      void close()
    }
    input.signal.addEventListener('abort', onOuterAbort, { once: true })

    const speakSegment = async (
      text: string,
      responseId: string,
      options?: { finish?: boolean },
    ): Promise<void> => {
      if (isClosed()) throw new Error('Voice session is closed')
      if (finishedResponseIds.has(responseId)) throw new Error('Speech already finished')
      if (activeTts !== undefined && activeTts.responseId !== responseId) {
        await cancelSpeech()
      }
      if (isClosed()) throw new Error('Voice session is closed')
      if (finishedResponseIds.has(responseId)) throw new Error('Speech already finished')
      if (activeTts === undefined) {
        activeTts = {
          responseId,
          generation: ++speechGeneration,
          controller: new AbortController(),
          finished: false,
        }
      }
      const entry = activeTts
      const isCurrent = (): boolean =>
        !isClosed()
        && activeTts === entry
        && entry.generation === speechGeneration
        && !entry.finished
        && !entry.controller.signal.aborted

      const trimmedText = text.trim()
      if (trimmedText.length > 0) {
        const combinedSignal = AbortSignal.any([sessionAbort.signal, entry.controller.signal])
        const synthPromise = (async (): Promise<void> => {
          const pcm = await synthesizeFn(
            {
              baseUrl: config.baseUrl,
              ...(config.apiKey === undefined ? {} : { apiKey: config.apiKey }),
              ttsModel: config.ttsModel,
              ttsVoice: effectiveVoice,
              speechRate: config.speechRate,
              ...(fetchImpl === undefined ? {} : { fetchImpl }),
            },
            trimmedText,
            combinedSignal,
          )
          if (!isCurrent()) throw new Error('Speech cancelled')
          for (let offset = 0; offset < pcm.length; offset += ttsChunkBytes) {
            if (!isCurrent()) throw new Error('Speech cancelled')
            const end = Math.min(offset + ttsChunkBytes, pcm.length)
            events.onAudio?.(pcm.subarray(offset, end), responseId)
          }
          if (!isCurrent()) throw new Error('Speech cancelled')
        })()
        const tracked = synthPromise.then(() => undefined, () => undefined)
        inFlightTtsTasks.add(tracked)
        void tracked.finally(() => { inFlightTtsTasks.delete(tracked) })
        try {
          await synthPromise
        } catch (error) {
          if (activeTts === entry) activeTts = undefined
          if (!isCurrent()) throw new Error('Speech cancelled')
          throw error
        }
      }

      if (options?.finish === true && isCurrent()) {
        completeSpeechEntry(entry)
      }
    }

    const finishSpeech = (responseId: string): Promise<void> => {
      if (isClosed() || activeTts === undefined || activeTts.responseId !== responseId || activeTts.finished) {
        return Promise.resolve()
      }
      completeSpeechEntry(activeTts)
      return Promise.resolve()
    }

    return Promise.resolve({
      kind: 'openai-compatible',
      callId: input.realtimeSessionId,
      transport: 'aliyun-websocket',
      sessionOwned: true,
      connect: (): Promise<void> => {
        if (isClosed() || connected) {
          return Promise.reject(new Error('Voice session is closed or already connected'))
        }
        connected = true
        events.onEvent({ type: 'session.started', session: { id: input.realtimeSessionId } })
        return Promise.resolve()
      },
      send: async (message) => {
        if (message.type === 'session.close') await close()
      },
      sendAudio: (pcm16): Promise<void> => {
        if (isClosed() || !connected) return Promise.reject(new Error('ASR is not connected'))
        const evenLength = pcm16.length - (pcm16.length % 2)
        if (evenLength === 0) return Promise.resolve()
        const aligned = evenLength === pcm16.length ? pcm16 : pcm16.subarray(0, evenLength)

        // Controller injects a 320 ms all-zero frame on PTT release to commit buffered speech immediately.
        if (speaking && aligned.length >= PTT_SILENCE_FLUSH_BYTES && pcm16Rms(aligned) === 0) {
          const room = Math.max(0, DEFAULT_MAX_ASR_PCM_BYTES - speechBytes)
          const tailLen = Math.min(aligned.length, room)
          if (tailLen >= 2) {
            speechChunks.push(Buffer.from(aligned.subarray(0, tailLen - (tailLen % 2))))
            speechBytes += tailLen - (tailLen % 2)
          }
          commitSpeech()
          return Promise.resolve()
        }

        for (let offset = 0; offset < aligned.length; offset += VAD_FRAME_BYTES) {
          const frame = aligned.subarray(offset, Math.min(offset + VAD_FRAME_BYTES, aligned.length))
          if (frame.length < 2) continue
          const rms = pcm16Rms(frame)
          if (rms >= speechRmsThreshold) {
            if (!speaking) {
              speaking = true
              activeSegmentId = `oai-asr-${String(++segmentSeq)}`
              for (const preChunk of preRollChunks.splice(0)) {
                speechChunks.push(preChunk)
                speechBytes += preChunk.length
              }
              preRollBytes = 0
              lastProgressAt = Date.now()
              events.onEvent({ type: 'user.speech.started', itemId: activeSegmentId })
            } else {
              const now = Date.now()
              if (now - lastProgressAt >= 200) {
                lastProgressAt = now
                events.onSpeechProgress?.(activeSegmentId)
              }
            }
            const room = Math.max(0, DEFAULT_MAX_ASR_PCM_BYTES - speechBytes)
            const takeLen = Math.min(frame.length, room)
            const alignedTake = takeLen - (takeLen % 2)
            if (alignedTake >= 2) {
              const copy = Buffer.from(frame.subarray(0, alignedTake))
              speechChunks.push(copy)
              speechBytes += copy.length
              voicedBytes += copy.length
            }
            trailingSilenceBytes = 0
            if (speechBytes >= DEFAULT_MAX_ASR_PCM_BYTES) {
              commitSpeech()
            }
          } else if (speaking) {
            const room = Math.max(0, DEFAULT_MAX_ASR_PCM_BYTES - speechBytes)
            const takeLen = Math.min(frame.length, room)
            const alignedTake = takeLen - (takeLen % 2)
            if (alignedTake >= 2) {
              const copy = Buffer.from(frame.subarray(0, alignedTake))
              speechChunks.push(copy)
              speechBytes += copy.length
              trailingSilenceBytes += copy.length
            }
            if (trailingSilenceBytes >= silenceCommitBytes || speechBytes >= DEFAULT_MAX_ASR_PCM_BYTES) {
              commitSpeech()
            }
          } else {
            pushPreRoll(frame)
          }
        }

        if (speaking) armIdleCommitTimer()
        return Promise.resolve()
      },
      speak: (text, responseId) => speakSegment(text, responseId, { finish: true }),
      speakSegment,
      finishSpeech,
      cancelSpeech,
      close,
    })
  }
}
