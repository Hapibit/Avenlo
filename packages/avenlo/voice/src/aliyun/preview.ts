import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { link, mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import WebSocket from 'ws'
import { aliyunProviderFailure, aliyunSocketFailure, LiveVoiceError } from '../failure.js'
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
const PREVIEW_CACHE_KEY_BYTES = 32

/**
 * 校验试听请求参数，防止非法类型或路径穿越进入缓存层。
 * @param kind - 客户端提交的试听类别。
 * @param voiceId - 客户端提交的音色标识。
 * @returns 校验通过的试听参数。
 */
export function parseVoicePreviewInput(kind: unknown, voiceId: unknown): VoicePreviewRequest {
  if (kind !== 'tts' && kind !== 'omni') {
    throw new VoicePreviewError(400, 'INVALID_PREVIEW_KIND', 'Preview kind must be tts or omni')
  }
  if (typeof voiceId !== 'string') {
    throw new VoicePreviewError(400, 'INVALID_VOICE_ID', 'voiceId must be a string')
  }
  const trimmed = voiceId.trim()
  if (
    trimmed.length === 0
    || trimmed.length > 80
    || trimmed === '.'
    || trimmed === '..'
    || trimmed.includes('/')
    || trimmed.includes('\\')
    || trimmed.includes('..')
    || Array.from(trimmed).some((ch) => {
      const code = ch.charCodeAt(0)
      return code < 0x20 || code === 0x7f
    })
  ) {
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

async function synthesizeTtsPreview(config: AliyunConfig, voiceId: string): Promise<Buffer> {
  return new Promise<Buffer>((resolveAudio, rejectAudio) => {
    const chunks: Buffer[] = []
    let totalBytes = 0
    let settled = false
    const tts = createAliyunTts({
      baseUrl: config.inferenceBaseUrl ?? config.baseUrl,
      apiKey: config.apiKey,
      voice: voiceId,
      ...(ALIYUN_TTS_SYSTEM_VOICES.some(voice => voice === voiceId) ? {} : { workspaceId: config.workspaceId }),
      onAudio: (chunk) => {
        if (settled) return
        totalBytes += chunk.length
        if (totalBytes > MAX_PREVIEW_PCM_BYTES) {
          settled = true
          clearTimeout(timer)
          void tts.close().catch(reportPreviewCloseFailure)
          rejectAudio(new VoicePreviewError(502, 'PREVIEW_TOO_LARGE', 'Voice preview audio exceeded size limit'))
          return
        }
        chunks.push(chunk)
      },
      onFinished: () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        const pcm = Buffer.concat(chunks)
        if (pcm.length === 0) rejectAudio(new VoicePreviewError(502, 'PREVIEW_EMPTY', 'TTS preview returned empty audio'))
        else resolveAudio(wrapPcm16AsWav(pcm))
      },
      onError: (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        rejectAudio(previewProviderFailure(error, 'TTS preview failed'))
      },
    })
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      void tts.close().catch(reportPreviewCloseFailure)
      rejectAudio(new VoicePreviewError(504, 'PREVIEW_TIMEOUT', 'TTS preview timed out'))
    }, PREVIEW_TIMEOUT_MS)
    try {
      tts.speak(TTS_PREVIEW_SAMPLE)
      tts.finish()
    } catch {
      settled = true
      clearTimeout(timer)
      void tts.close().catch(reportPreviewCloseFailure)
      rejectAudio(new VoicePreviewError(502, 'PREVIEW_FAILED', 'Could not start TTS preview'))
    }
  })
}

async function synthesizeOmniPreview(config: AliyunConfig, voiceId: string): Promise<Buffer> {
  const model = config.model || ALIYUN_DEFAULT_MODEL
  const url = aliyunRealtimeUrl(config.baseUrl, model)
  const socket = new WebSocket(url, {
    headers: { Authorization: `Bearer ${config.apiKey}`, ...aliyunWorkspaceHeaders(config.workspaceId) },
  })
  const chunks: Buffer[] = []
  let totalBytes = 0
  let configurationSent = false
  let prompted = false

  return new Promise<Buffer>((resolveAudio, rejectAudio) => {
    let settled = false
    const finish = (error?: VoicePreviewError): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      void closeWebSocket(socket).catch(reportPreviewCloseFailure)
      if (error !== undefined) {
        rejectAudio(error)
        return
      }
      const pcm = Buffer.concat(chunks)
      if (pcm.length === 0) rejectAudio(new VoicePreviewError(502, 'PREVIEW_EMPTY', 'Omni preview returned empty audio'))
      else resolveAudio(wrapPcm16AsWav(pcm))
    }

    const timer = setTimeout(() => {
      finish(new VoicePreviewError(504, 'PREVIEW_TIMEOUT', 'Omni voice preview timed out'))
    }, PREVIEW_TIMEOUT_MS)

    socket.on('message', (data) => {
      if (settled) return
      let raw: unknown
      try {
        const text = typeof data === 'string'
          ? data
          : Buffer.isBuffer(data)
            ? data.toString('utf8')
            : Array.isArray(data)
              ? Buffer.concat(data).toString('utf8')
              : Buffer.from(data).toString('utf8')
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
        const chunk = Buffer.from(payload.delta, 'base64')
        totalBytes += chunk.length
        if (totalBytes > MAX_PREVIEW_PCM_BYTES) {
          finish(new VoicePreviewError(502, 'PREVIEW_TOO_LARGE', 'Voice preview audio exceeded size limit'))
          return
        }
        chunks.push(chunk)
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
      if (!settled) finish(new VoicePreviewError(502, 'PREVIEW_FAILED', 'Omni preview closed before completion'))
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

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

async function unlinkIfPresent(path: string): Promise<void> {
  try {
    await unlink(path)
  } catch (error) {
    if (!isMissingFile(error)) throw error
  }
}

async function readPreviewCacheKey(file: string): Promise<Buffer> {
  const handle = await open(file, 'r')
  try {
    const key = Buffer.alloc(PREVIEW_CACHE_KEY_BYTES + 1)
    const { bytesRead } = await handle.read(key)
    if (bytesRead !== PREVIEW_CACHE_KEY_BYTES) throw new Error('Invalid preview cache key length')
    return key.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}

async function previewCacheKey(dir: string): Promise<Buffer> {
  const file = join(dir, '.cache-key-v1')
  try {
    return await readPreviewCacheKey(file)
  } catch (error) {
    if (!isMissingFile(error)) throw error
  }
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, randomBytes(PREVIEW_CACHE_KEY_BYTES), { flag: 'wx', mode: 0o600 })
    try {
      // Publish the complete key without replacing a key another Host may have created.
      await link(temp, file)
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
    }
    return await readPreviewCacheKey(file)
  } finally {
    await unlinkIfPresent(temp).catch(() => { console.warn('[avenlo-voice] unable to remove temporary preview key') })
  }
}

async function scopedPreviewCacheFile(config: AliyunConfig, request: VoicePreviewRequest): Promise<string> {
  const model = request.kind === 'tts' ? ALIYUN_TTS_VOICE_MODEL : config.model || ALIYUN_DEFAULT_MODEL
  const endpoint = request.kind === 'tts'
    ? inferenceUrl(config.inferenceBaseUrl ?? config.baseUrl)
    : aliyunRealtimeUrl(config.baseUrl, model)
  const region = config.region ?? aliyunEndpointRegion(endpoint)
  const dir = join(dshHomeDir(), 'avenlo-voice', 'previews')
  const key = await previewCacheKey(dir)
  const digest = createHmac('sha256', key)
    .update(JSON.stringify(['aliyun-v1', request.kind, endpoint, region, config.workspaceId, model, request.voiceId]))
    .update(config.apiKey)
    .digest('hex')
  return join(dir, request.kind, `${digest}.wav`)
}

async function enforcePreviewCacheQuota(dir: string, incomingBytes: number, incomingPath: string): Promise<void> {
  const names = await readdir(dir)
  const entries: Array<{ path: string; size: number; mtimeMs: number }> = []
  let totalBytes = incomingBytes
  for (const name of names) {
    if (!name.endsWith('.wav')) continue
    const candidate = join(dir, name)
    if (candidate === incomingPath) continue
    try {
      const info = await stat(candidate)
      if (!info.isFile()) continue
      entries.push({ path: candidate, size: info.size, mtimeMs: info.mtimeMs })
      totalBytes += info.size
    } catch (error) {
      if (!isMissingFile(error)) throw error
    }
  }
  if (entries.length + 1 <= MAX_PREVIEW_CACHE_FILES && totalBytes <= MAX_PREVIEW_CACHE_BYTES) {
    return
  }
  entries.sort((left, right) => left.mtimeMs - right.mtimeMs)
  let remainingCount = entries.length + 1
  for (const entry of entries) {
    if (remainingCount <= MAX_PREVIEW_CACHE_FILES && totalBytes <= MAX_PREVIEW_CACHE_BYTES) break
    await unlinkIfPresent(entry.path)
    remainingCount -= 1
    totalBytes -= entry.size
  }
}

async function writeCacheAtomically(file: string, wav: Buffer): Promise<void> {
  const dir = dirname(file)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await enforcePreviewCacheQuota(dir, wav.length, file)
  const temp = `${file}.${String(process.pid)}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, wav, { mode: 0o600 })
    await rename(temp, file)
  } catch (error) {
    await unlinkIfPresent(temp).catch(() => { console.warn('[avenlo-voice] unable to remove temporary preview file') })
    throw error
  }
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
      if (!isMissingFile(error)) throw error
    }
  }

  const wav = request.kind === 'tts'
    ? await (synth?.tts ?? synthesizeTtsPreview)(config, request.voiceId)
    : await (synth?.omni ?? synthesizeOmniPreview)(config, request.voiceId)
  if (cacheFile !== undefined) await writeCacheAtomically(cacheFile, wav)
  return wav
}
