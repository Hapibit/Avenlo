import { createHmac } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import WebSocket from 'ws'
import { aliyunProviderFailure, aliyunSocketFailure, LiveVoiceError } from '../failure.js'
import { ensureHmacCacheKey, isMissingFileError, writeBoundedCacheFile } from '../host-utils.js'
import { closeWebSocket } from '../socket-close.js'
import { dshHomeDir, parseBaseUrl } from '../settings.js'
import { inferenceUrl } from './asr.js'
import { aliyunEndpointRegion, aliyunWorkspaceHeaders, requiresOmniWorkspace, type AliyunConfig } from './config.js'
import {
  ALIYUN_DEFAULT_MODEL,
  aliyunRealtimeUrl,
  buildAliyunResponseCreate,
  buildAliyunSessionUpdate,
  buildAliyunTextMessage,
} from './protocol.js'
import { createAliyunTts } from './tts.js'
import { ALIYUN_TTS_SYSTEM_VOICES, isTtsVoiceAvailableInRegion } from './voices-catalog.js'
import { ALIYUN_TTS_VOICE_MODEL } from './voices.js'

export type PreviewKind = 'tts' | 'omni'

export interface VoicePreviewRequest {
  readonly kind: PreviewKind
  readonly voiceId: string
}

export class VoicePreviewError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly supported = true,
    readonly upstreamStatus?: number,
  ) {
    super(message)
    this.name = 'VoicePreviewError'
  }
}

const PREVIEW_TIMEOUT_MS = 25_000
const MAX_PREVIEW_PCM_BYTES = 10 * 1024 * 1024
export const MAX_PREVIEW_CACHE_FILES = 64
export const MAX_PREVIEW_CACHE_BYTES = 32 * 1024 * 1024
const TTS_PREVIEW_SAMPLE = '你好，我是大肥鱼，今天想一起探索什么呢？'
const OMNI_PREVIEW_INSTRUCTIONS = 'Read the user sentence aloud warmly and naturally in one take. Never call tools.'
const OMNI_PREVIEW_PROMPT = '请直接朗读这句话：你好，我是大肥鱼，很高兴认识你！'
const SAMPLE_RATE = 24_000

/**
 * 校验试听请求参数，防止非法类型或路径穿越进入缓存层。
 * @param kind - 客户端提交的试听类别。
 * @param voiceId - 客户端提交的音色标识。
 * @returns 校验通过的试听参数。
 */
const INVALID_VOICE_ID_RE = /[\u0000-\u001f\u007f/\\]|\.\./u

export function parseVoicePreviewInput(kind: unknown, voiceId: unknown): VoicePreviewRequest {
  if (kind !== 'tts' && kind !== 'omni') {
    throw new VoicePreviewError(400, 'INVALID_PREVIEW_KIND', 'Preview kind must be tts or omni')
  }
  if (typeof voiceId !== 'string') {
    throw new VoicePreviewError(400, 'INVALID_VOICE_ID', 'voiceId must be a string')
  }
  const trimmed = voiceId.trim()
  if (trimmed.length === 0 || trimmed.length > 80 || trimmed === '.' || INVALID_VOICE_ID_RE.test(trimmed)) {
    throw new VoicePreviewError(400, 'INVALID_VOICE_ID', 'voiceId contains unsupported or empty value')
  }
  return { kind, voiceId: trimmed }
}

/**
 * 为 24 kHz 单声道 16 位 PCM 数据封装标准 44 字节 RIFF/WAVE 文件头。
 * @param pcm16 - 原始 s16le PCM 字节流。
 * @param sampleRate - 采样率，默认 24000 Hz。
 * @returns 可由浏览器 `<audio>` 直接播放的完整 WAV 数据。
 */
export function wrapPcm16AsWav(pcm16: Buffer, sampleRate = SAMPLE_RATE): Buffer {
  const channels = 1
  const bitsPerSample = 16
  const byteRate = sampleRate * channels * (bitsPerSample / 8)
  const blockAlign = channels * (bitsPerSample / 8)
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + pcm16.length, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(byteRate, 28)
  header.writeUInt16LE(blockAlign, 32)
  header.writeUInt16LE(bitsPerSample, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(pcm16.length, 40)
  return Buffer.concat([header, pcm16])
}

function createPreviewCollector(
  timeoutMessage: string,
  emptyMessage: string,
  closeTransport: () => void,
  resolveAudio: (audio: Buffer) => void,
  rejectAudio: (error: VoicePreviewError) => void,
) {
  const chunks: Buffer[] = []
  let totalBytes = 0
  let settled = false
  const settle = (error?: VoicePreviewError, shouldClose = false): void => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    if (shouldClose) closeTransport()
    if (error !== undefined) {
      rejectAudio(error)
      return
    }
    const pcm = Buffer.concat(chunks)
    if (pcm.length === 0) rejectAudio(new VoicePreviewError(502, 'PREVIEW_EMPTY', emptyMessage))
    else resolveAudio(wrapPcm16AsWav(pcm))
  }
  const timer = setTimeout(() => {
    settle(new VoicePreviewError(504, 'PREVIEW_TIMEOUT', timeoutMessage), true)
  }, PREVIEW_TIMEOUT_MS)
  return {
    isSettled: (): boolean => settled,
    pushChunk: (chunk: Buffer, shouldClose: boolean): boolean => {
      if (settled) return false
      totalBytes += chunk.length
      if (totalBytes > MAX_PREVIEW_PCM_BYTES) {
        settle(new VoicePreviewError(502, 'PREVIEW_TOO_LARGE', 'Voice preview audio exceeded size limit'), shouldClose)
        return false
      }
      chunks.push(chunk)
      return true
    },
    settle,
  }
}

async function synthesizeTtsPreview(config: AliyunConfig, voiceId: string): Promise<Buffer> {
  return new Promise<Buffer>((resolveAudio, rejectAudio) => {
    const collector = createPreviewCollector(
      'TTS preview timed out',
      'TTS preview returned empty audio',
      () => { void tts.close().catch(reportPreviewCloseFailure) },
      resolveAudio,
      rejectAudio,
    )
    const tts = createAliyunTts({
      baseUrl: config.inferenceBaseUrl ?? config.baseUrl,
      apiKey: config.apiKey,
      voice: voiceId,
      ...(ALIYUN_TTS_SYSTEM_VOICES.some(voice => voice === voiceId) ? {} : { workspaceId: config.workspaceId }),
      onAudio: (chunk) => { collector.pushChunk(chunk, true) },
      onFinished: () => { collector.settle() },
      onError: (error) => { collector.settle(previewProviderFailure(error, 'TTS preview failed')) },
    })
    try {
      tts.speak(TTS_PREVIEW_SAMPLE)
      tts.finish()
    } catch {
      collector.settle(new VoicePreviewError(502, 'PREVIEW_FAILED', 'Could not start TTS preview'), true)
    }
  })
}

async function synthesizeOmniPreview(config: AliyunConfig, voiceId: string): Promise<Buffer> {
  const model = config.model || ALIYUN_DEFAULT_MODEL
  const socket = new WebSocket(aliyunRealtimeUrl(config.baseUrl, model), {
    headers: { Authorization: `Bearer ${config.apiKey}`, ...aliyunWorkspaceHeaders(config.workspaceId) },
  })
  let configurationSent = false
  let prompted = false

  return new Promise<Buffer>((resolveAudio, rejectAudio) => {
    const collector = createPreviewCollector(
      'Omni voice preview timed out',
      'Omni preview returned empty audio',
      () => { void closeWebSocket(socket).catch(reportPreviewCloseFailure) },
      resolveAudio,
      rejectAudio,
    )
    const finish = (error?: VoicePreviewError): void => { collector.settle(error, true) }

    socket.on('message', (data) => {
      if (collector.isSettled()) return
      let raw: unknown
      try {
        const text = typeof data === 'string'
          ? data
          : Buffer.isBuffer(data)
            ? data.toString('utf8')
            : Buffer.concat(Array.isArray(data) ? data : [Buffer.from(data)]).toString('utf8')
        raw = JSON.parse(text)
      } catch {
        return
      }
      if (typeof raw !== 'object' || raw === null) return
      const payload = raw as { type?: unknown; delta?: unknown; error?: { code?: unknown } }
      if (payload.type === 'session.created' && !configurationSent) {
        configurationSent = true
        try {
          socket.send(JSON.stringify(buildAliyunSessionUpdate({
            instructions: OMNI_PREVIEW_INSTRUCTIONS,
            voice: voiceId,
            preview: true,
          })))
        } catch {
          finish(new VoicePreviewError(502, 'PREVIEW_FAILED', 'Could not send Omni preview session configuration'))
        }
        return
      }
      if (payload.type === 'session.updated' && configurationSent && !prompted) {
        prompted = true
        try {
          socket.send(JSON.stringify(buildAliyunTextMessage(OMNI_PREVIEW_PROMPT)))
          socket.send(JSON.stringify(buildAliyunResponseCreate()))
        } catch {
          finish(new VoicePreviewError(502, 'PREVIEW_FAILED', 'Could not request Omni preview audio'))
        }
        return
      }
      if (prompted && (payload.type === 'response.audio.delta' || payload.type === 'response.output_audio.delta')
        && typeof payload.delta === 'string' && payload.delta.length > 0) {
        collector.pushChunk(Buffer.from(payload.delta, 'base64'), true)
        return
      }
      if (payload.type === 'response.done' && prompted) {
        finish()
        return
      }
      if (payload.type === 'error') {
        const failure = aliyunProviderFailure(payload.error?.code, undefined, 'Omni preview rejected by provider')
        finish(previewProviderFailure(failure, failure.message))
      }
    })

    socket.on('error', (error) => {
      const fallback = 'Omni preview connection failed'
      finish(previewProviderFailure(aliyunSocketFailure(error, fallback), fallback))
    })
    socket.on('close', () => {
      if (!collector.isSettled()) finish(new VoicePreviewError(502, 'PREVIEW_FAILED', 'Omni preview closed before completion'))
    })
  })
}

function previewProviderFailure(error: Error, fallback: string): VoicePreviewError {
  const failure = error instanceof LiveVoiceError ? error : undefined
  return new VoicePreviewError(502, failure?.code ?? 'PREVIEW_FAILED',
    failure?.code === undefined ? fallback : failure.message, true, failure?.upstreamStatus)
}

function reportPreviewCloseFailure(): void {
  console.warn('[avenlo-voice] preview connection close remains unconfirmed')
}

async function scopedPreviewCacheFile(config: AliyunConfig, request: VoicePreviewRequest): Promise<string> {
  const model = request.kind === 'tts' ? ALIYUN_TTS_VOICE_MODEL : config.model || ALIYUN_DEFAULT_MODEL
  const endpoint = request.kind === 'tts'
    ? inferenceUrl(config.inferenceBaseUrl ?? config.baseUrl)
    : aliyunRealtimeUrl(config.baseUrl, model)
  const region = config.region ?? aliyunEndpointRegion(endpoint)
  const dir = join(dshHomeDir(), 'avenlo-voice', 'previews')
  const key = await ensureHmacCacheKey(dir, 'preview')
  const digest = createHmac('sha256', key)
    .update(JSON.stringify(['aliyun-v1', request.kind, endpoint, region, config.workspaceId, model, request.voiceId]))
    .update(config.apiKey)
    .digest('hex')
  return join(dir, request.kind, `${digest}.wav`)
}

/**
 * 合成或命中磁盘缓存返回 WAV 试听音频；未配置 API Key 时明确拒止。
 * @param config - 已解析的阿里云配置（必须含有效 apiKey）。
 * @param request - 已校验的试听参数。
 * @param synth - 可注入的合成实现，便于测试注入假传输。
 * @returns 完整的 WAV 音频字节流。
 */
export async function generateOrReadVoicePreview(
  config: AliyunConfig,
  request: VoicePreviewRequest,
  synth?: {
    tts?: (config: AliyunConfig, voiceId: string) => Promise<Buffer>
    omni?: (config: AliyunConfig, voiceId: string) => Promise<Buffer>
  },
): Promise<Buffer> {
  if (config.apiKey.trim().length === 0) {
    throw new VoicePreviewError(400, 'API_KEY_REQUIRED', 'Aliyun API key is required for voice preview')
  }
  if (parseBaseUrl(config.baseUrl) === undefined) {
    throw new VoicePreviewError(400, 'INVALID_BASE_URL', 'Aliyun API base URL is invalid')
  }
  if (request.kind === 'omni' && requiresOmniWorkspace(config)) {
    throw new VoicePreviewError(400, 'WORKSPACE_ID_REQUIRED', 'Qwen 3.8 Omni preview requires the Model Studio workspace ID')
  }
  if (request.kind === 'tts'
    && !isTtsVoiceAvailableInRegion(request.voiceId, config.region ?? aliyunEndpointRegion(config.inferenceBaseUrl ?? config.baseUrl))) {
    throw new VoicePreviewError(400, 'VOICE_UNAVAILABLE', 'The selected voice is unavailable in this region')
  }
  const cacheFile = await scopedPreviewCacheFile(config, request).catch(() => {
    console.warn('[avenlo-voice] preview cache unavailable')
    return undefined
  })
  if (cacheFile !== undefined) {
    try {
      const cached = await readFile(cacheFile)
      if (cached.length > 44) return cached
    } catch (error) {
      if (!isMissingFileError(error)) throw error
    }
  }

  const wav = request.kind === 'tts'
    ? await (synth?.tts ?? synthesizeTtsPreview)(config, request.voiceId)
    : await (synth?.omni ?? synthesizeOmniPreview)(config, request.voiceId)
  if (cacheFile !== undefined) {
    await writeBoundedCacheFile({
      file: cacheFile,
      data: wav,
      extension: '.wav',
      maxFiles: MAX_PREVIEW_CACHE_FILES,
      maxBytes: MAX_PREVIEW_CACHE_BYTES,
      scopeLabel: 'preview',
    })
  }
  return wav
}
