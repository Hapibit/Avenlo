import { STATUS_CODES, type IncomingMessage, type ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { WebSocketServer, type WebSocket } from 'ws'
import { aliyunEndpointRegion, resolveAliyunConfig } from './aliyun/config.js'
import { generateOrReadVoicePreview, parseVoicePreviewInput, VoicePreviewError } from './aliyun/preview.js'
import { ALIYUN_DEFAULT_MODEL } from './aliyun/protocol.js'
import {
  ALIYUN_TTS_SYSTEM_VOICES,
  ALIYUN_TTS_VOICE_MODEL,
  createAliyunTtsVoice,
  createAliyunVoice,
  invalidateAliyunTtsVoiceCache,
  queryAliyunTtsVoice,
} from './aliyun/voices.js'
import {
  BUILTIN_WHALE_VOICE_ID,
  isTtsVoiceAvailableInRegion,
  QWEN_OMNI_DEFAULT_VOICE,
  QWEN_OMNI_VOICES,
  resolveTtsVoiceInRegion,
} from './aliyun/voices-catalog.js'
import {
  describeBuiltinWhaleTtsState,
  isBuiltinWhaleBindingCurrent,
} from './builtin-whale.js'
import { clearDiskVoiceCaches } from './broadcast-cache.js'
import { isCompanionMuted } from './companion-context.js'
import type { LiveCallHandle, LiveCallRegistry, VoiceTransport } from './controller.js'
import { liveFailureBody, liveFailureFromUnknown, LiveVoiceError, voiceConnectionError } from './failure.js'
import {
  DEFAULT_LIVE_TRANSPORT,
  DEFAULT_OPENAI_ASR_MODEL,
  DEFAULT_OPENAI_TTS_MODEL,
  DEFAULT_OPENAI_TTS_VOICE,
  type LiveConnectionCode,
  type VoiceProviderKind,
} from './kinds.js'
import { errorMessage, json, readJson, trustedRequest, writeSse } from './http.js'
import {
  LEGACY_ACTION_HEADER,
  LIVE_ACTION_HEADER,
  LIVE_AUDIO_PATH,
  LIVE_AUDIO_ROUTE,
  LIVE_CACHE_CLEAR_PATH,
  LIVE_CALLS_PATH,
  LIVE_CANCEL_PATH,
  LIVE_EVENTS_PATH,
  LIVE_LOCAL_DISCOVERY_PATH,
  LIVE_MICROPHONE_SETTINGS_PATH,
  LIVE_SETTINGS_PATH,
  LIVE_STATUS_PATH,
  LIVE_STOP_PATH,
  LIVE_VOICES_PATH,
  LIVE_VOICES_PREVIEW_PATH,
} from './ids.js'
import { discoverLocalVoiceEndpoints } from './local-voice-discovery.js'
import { describeHostMicrophone, openMicrophoneSettings } from './microphone-host.js'
import {
  DEFAULT_OPENAI_PREVIEW_TEXT,
  OPENAI_PREVIEW_MAX_TEXT_CHARS,
  OPENAI_PREVIEW_TIMEOUT_MS,
  synthesizeOpenAiCompatiblePreview,
} from './provider/openai-compatible.js'
import {
  aliyunConfigError,
  DEFAULT_SPEECH_RATE,
  deleteOpenAiCompatibleKey,
  isOpenAiCompatibleLoopbackUrl,
  mutateStoredProviderConfig,
  normalizeSpeechRate,
  openAiCompatibleConfigError,
  parseBaseUrl,
  parseOpenAiCompatibleBaseUrl,
  readStoredProviderConfig,
  resolveAliyunConfigFor,
  resolveAliyunKeyState,
  resolveConfiguredAliyunRegion,
  resolveOpenAiCompatibleConfigFor,
  storeAliyunKey,
  storeOpenAiCompatibleKey,
  type StoredProviderConfig,
} from './settings.js'
import { isLiveVoice } from './voices.js'

interface AliyunProviderState {
  kind: 'aliyun'
  ready: boolean
  baseUrl: string
  model: string
  workspaceId?: string
  region?: 'beijing' | 'singapore'
  voiceId?: string
  hasKey: boolean
  voices: { value: string; label: string; description?: string }[]
  error?: string
  errorCode?: LiveConnectionCode
  migrationWarning?: string
}

interface OpenAiCompatibleProviderState {
  kind: 'openai-compatible'
  ready: boolean
  baseUrl: string
  model: string
  asrModel: string
  ttsModel: string
  voiceId: string
  hasKey: boolean
  voices: { value: string; label: string; description?: string }[]
  error?: string
  errorCode?: LiveConnectionCode
}

const MAX_VOICE_BASE64_LENGTH = 14 * 1024 * 1024
const OPENAI_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u
const MAX_OPENAI_MODEL_OR_VOICE_LENGTH = 128
const VOICE_MIME_TYPES = new Set([
  'audio/wav',
  'audio/x-wav',
  'audio/mpeg',
  'audio/mp3',
  'audio/mp4',
  'audio/webm',
  'audio/ogg',
])

/** Reply with known provider diagnostics and strip unclassified upstream content. */
export function voiceEnrollmentFailure(error: unknown): { error: string; kind: string; code?: LiveConnectionCode; upstreamCode?: string } {
  if (error instanceof LiveVoiceError && error.code !== undefined) {
    const diagnostic = liveFailureBody(liveFailureFromUnknown(error))
    return { ...diagnostic, kind: 'provider_error' }
  }
  return { error: 'voice enrollment failed', kind: 'provider_error' }
}

function voicePrefix(fields: Record<string, unknown>): string {
  const name = typeof fields.name === 'string' ? fields.name : ''
  const slug = name.replace(/[^a-zA-Z0-9]/gu, '').slice(0, 6)
  return `${slug || 'avenlo'}${Date.now().toString(36).slice(-4)}`
}

function stringField(value: unknown, key: string): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const field = (value as Record<string, unknown>)[key]
  return typeof field === 'string' && field.trim().length > 0 ? field : undefined
}

class SettingsRouteAbort extends Error {
  constructor(readonly status: number, readonly body: Record<string, unknown>) {
    super('settings route aborted')
  }
}

function objectBody(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function isAllowedPreviewVoice(
  kind: 'tts' | 'omni',
  voiceId: string,
  stored: StoredProviderConfig,
): boolean {
  const custom = stored.customVoices ?? []
  if (kind === 'omni') {
    return isLiveVoice(voiceId) || custom.some(voice => voice.id === voiceId && voice.targetModel !== ALIYUN_TTS_VOICE_MODEL)
  }
  return ALIYUN_TTS_SYSTEM_VOICES.some(voice => voice === voiceId)
    || custom.some(voice => voice.id === voiceId && (voice.targetModel === undefined || voice.targetModel === ALIYUN_TTS_VOICE_MODEL))
}

function voiceRequestRejection(ctx: Context, req: IncomingMessage): 401 | 403 | undefined {
  if (!trustedRequest(req)) return 403
  const admission = ctx.get('connection')?.admit(req)
  if (admission === undefined) return 401
  if ('rejection' in admission) return admission.rejection
  return ownerPrincipal(admission.peer.principal) ? undefined : 403
}

function ownerPrincipal(principal: { kind: string }): boolean {
  return principal.kind === 'owner'
}

function admissionError(rejection: 401 | 403): string {
  return rejection === 401 ? 'authentication required' : 'forbidden'
}

async function handleOpenAiCompatiblePreview(
  webCtx: Context,
  res: ServerResponse,
  fields: Record<string, unknown>,
  stored: StoredProviderConfig,
): Promise<void> {
  const resolved = await resolveOpenAiCompatibleConfigFor(webCtx, process.env, stored)

  let rawBaseUrl = resolved.baseUrl
  if (Object.hasOwn(fields, 'baseUrl')) {
    if (typeof fields.baseUrl !== 'string') {
      json(res, 400, {
        error: 'INVALID_BASE_URL',
        code: 'INVALID_BASE_URL',
        message: 'OpenAI-compatible voice base URL must be https:// or a local http:// loopback address.',
        supported: true,
      })
      return
    }
    rawBaseUrl = fields.baseUrl
  }
  const baseUrl = parseOpenAiCompatibleBaseUrl(rawBaseUrl)
  if (baseUrl === undefined) {
    json(res, 400, {
      error: 'INVALID_BASE_URL',
      code: 'INVALID_BASE_URL',
      message: 'OpenAI-compatible voice base URL must be https:// or a local http:// loopback address.',
      supported: true,
    })
    return
  }

  let draftApiKey: string | undefined
  if (Object.hasOwn(fields, 'apiKey')) {
    if (typeof fields.apiKey !== 'string') {
      json(res, 400, { error: 'INVALID_REQUEST', message: 'apiKey must be a string', supported: true })
      return
    }
    const trimmedKey = fields.apiKey.trim()
    if (trimmedKey.length > 0) draftApiKey = trimmedKey
  }
  const effectiveApiKey = draftApiKey ?? resolved.apiKey
  if (!isOpenAiCompatibleLoopbackUrl(baseUrl) && !(effectiveApiKey !== undefined && effectiveApiKey.length > 0)) {
    json(res, 400, {
      error: 'API_KEY_REQUIRED',
      code: 'API_KEY_REQUIRED',
      message: 'API key is required for remote OpenAI-compatible voice endpoints.',
      supported: true,
    })
    return
  }

  let ttsModel = resolved.ttsModel
  if (Object.hasOwn(fields, 'ttsModel')) {
    if (typeof fields.ttsModel !== 'string' || OPENAI_CONTROL_CHAR_RE.test(fields.ttsModel)) {
      json(res, 400, { error: 'INVALID_REQUEST', message: 'ttsModel must be a valid string', supported: true })
      return
    }
    const trimmed = fields.ttsModel.trim()
    if (trimmed.length > MAX_OPENAI_MODEL_OR_VOICE_LENGTH) {
      json(res, 400, { error: 'INVALID_REQUEST', message: 'ttsModel is too long', supported: true })
      return
    }
    if (trimmed.length > 0) ttsModel = trimmed
  }

  let ttsVoice = resolved.ttsVoice
  if (Object.hasOwn(fields, 'ttsVoice')) {
    if (typeof fields.ttsVoice !== 'string' || OPENAI_CONTROL_CHAR_RE.test(fields.ttsVoice)) {
      json(res, 400, { error: 'INVALID_REQUEST', message: 'ttsVoice must be a valid string', supported: true })
      return
    }
    const trimmed = fields.ttsVoice.trim()
    if (trimmed.length > MAX_OPENAI_MODEL_OR_VOICE_LENGTH) {
      json(res, 400, { error: 'INVALID_REQUEST', message: 'ttsVoice is too long', supported: true })
      return
    }
    if (trimmed.length > 0) ttsVoice = trimmed
  }

  let speechRate = resolved.speechRate
  if (Object.hasOwn(fields, 'speechRate')) {
    const normalizedRate = normalizeSpeechRate(fields.speechRate)
    if (normalizedRate === undefined) {
      json(res, 400, { error: 'INVALID_REQUEST', message: 'speechRate must be a number between 0.75 and 1.5', supported: true })
      return
    }
    speechRate = normalizedRate
  }

  let previewText = DEFAULT_OPENAI_PREVIEW_TEXT
  if (Object.hasOwn(fields, 'text')) {
    if (typeof fields.text !== 'string' || OPENAI_CONTROL_CHAR_RE.test(fields.text)) {
      json(res, 400, { error: 'INVALID_REQUEST', message: 'text must be a valid string', supported: true })
      return
    }
    const trimmed = fields.text.trim()
    if (trimmed.length > OPENAI_PREVIEW_MAX_TEXT_CHARS) {
      json(res, 400, { error: 'INVALID_REQUEST', message: 'Preview text must be 200 characters or fewer.', supported: true })
      return
    }
    if (trimmed.length > 0) previewText = trimmed
  }

  const abortController = new AbortController()
  const onClose = (): void => {
    if (!res.writableEnded) abortController.abort()
  }
  res.on('close', onClose)
  try {
    const { wav, latencyMs } = await synthesizeOpenAiCompatiblePreview(
      {
        baseUrl,
        ...(effectiveApiKey === undefined ? {} : { apiKey: effectiveApiKey }),
        ttsModel,
        ttsVoice,
        speechRate,
        timeoutMs: OPENAI_PREVIEW_TIMEOUT_MS,
      },
      previewText,
      abortController.signal,
    )
    if (res.writableEnded) return
    res.writeHead(200, {
      'content-type': 'audio/wav',
      'content-length': String(wav.length),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-avenlo-voice-latency-ms': String(latencyMs),
    })
    res.end(wav)
  } catch (error) {
    if (res.writableEnded) return
    if (error instanceof LiveVoiceError) {
      if (error.code === 'INVALID_BASE_URL' || error.code === 'API_KEY_REQUIRED') {
        json(res, 400, {
          error: error.code,
          code: error.code,
          message: error.message,
          supported: true,
        })
        return
      }
      if (error.status === 504) {
        json(res, 504, {
          error: 'PREVIEW_TIMEOUT',
          message: 'OpenAI-compatible voice preview timed out.',
          supported: true,
        })
        return
      }
      const errorCode = error.code ?? (error.kind === 'quota' ? 'PREVIEW_RATE_LIMITED' : 'PREVIEW_FAILED')
      json(res, 502, {
        error: errorCode,
        ...(error.code === undefined ? {} : { code: error.code }),
        message: error.message,
        supported: true,
        ...(error.upstreamStatus === undefined ? {} : { upstreamStatus: error.upstreamStatus }),
      })
      return
    }
    console.error('[avenlo-voice] openai-compatible voice preview failed')
    json(res, 502, {
      error: 'PREVIEW_FAILED',
      message: 'OpenAI-compatible voice preview failed.',
      supported: true,
    })
  } finally {
    res.off('close', onClose)
  }
}

/**
 * 在 DSH Host WebServer 上注册 `avenlo-voice` 控制面、SSE 事件流、PCM 音频升级和音色试听接口。
 * @param ctx - Host Cordis 上下文。
 * @param registry - 独占语音通话注册表。
 */
export function registerLiveVoiceRoutes(
  ctx: Context,
  registry: LiveCallRegistry,
  options?: {
    readonly clearBroadcastCache?: () => void
    readonly discoverLocalVoice?: typeof discoverLocalVoiceEndpoints
  },
): void {
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: LIVE_STATUS_PATH,
      handler: async (req, res) => {
        if (req.method !== 'GET') {  json(res, 405, { error: 'method not allowed' }); return }
        const rejection = voiceRequestRejection(webCtx, req)
        if (rejection !== undefined) {  json(res, rejection, { error: admissionError(rejection) }); return }
        const stored = await readStoredProviderConfig()
        if (stored.provider === 'openai-compatible') {
          const [microphone, openai] = await Promise.all([
            describeHostMicrophone(),
            openAiCompatibleProviderState(webCtx, stored),
          ])
          const effectiveVoice = openai.voiceId
          json(res, 200, {
            microphone,
            provider: openai,
            transport: 'aliyun-websocket',
            ready: openai.ready,
            silent: isCompanionMuted(webCtx),
            voices: openai.voices,
            voiceId: effectiveVoice,
            defaultVoice: effectiveVoice,
          })
          return
        }
        const keyState = await resolveAliyunKeyState(webCtx)
        const resolvedConfig = await resolveAliyunConfigFor(webCtx, process.env, stored, keyState.apiKey ?? null)
        const [microphone, aliyun] = await Promise.all([
          describeHostMicrophone(),
          aliyunProviderState(webCtx, stored, { resolvedConfig, keyState }),
        ])
        const usesOmni = (stored.transportMode ?? DEFAULT_LIVE_TRANSPORT) === 'omni'
        const enrolledWhaleTts = stored.ttsVoiceId === undefined
          && aliyun.region !== 'singapore'
          && isBuiltinWhaleBindingCurrent(stored.builtinWhale, resolvedConfig)
          ? stored.builtinWhale?.ttsVoiceId
          : undefined
        const effectiveVoice = usesOmni
          ? (aliyun.voiceId ?? QWEN_OMNI_DEFAULT_VOICE)
          : (enrolledWhaleTts ?? resolveTtsVoiceInRegion(aliyun.region, stored.ttsVoiceId))
        const defaultVoice = usesOmni ? QWEN_OMNI_DEFAULT_VOICE : effectiveVoice
        const provider: AliyunProviderState = { ...aliyun, voiceId: effectiveVoice }
        json(res, 200, {
          microphone,
          provider,
          transport: 'aliyun-websocket',
          ready: provider.ready,
          silent: isCompanionMuted(webCtx),
          voices: provider.voices,
          voiceId: effectiveVoice,
          defaultVoice,
        })
      },
    }), 'avenlo-voice status')

    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: LIVE_SETTINGS_PATH,
      handler: async (req, res) => {
        if (req.method === 'GET') {
          const rejection = voiceRequestRejection(webCtx, req)
          if (rejection !== undefined) {  json(res, rejection, { error: admissionError(rejection) }); return }
          const stored = await readStoredProviderConfig()
          const keyState = await resolveAliyunKeyState(webCtx)
          const resolvedConfig = await resolveAliyunConfigFor(webCtx, process.env, stored, keyState.apiKey ?? null)
          const [provider, openaiProvider] = await Promise.all([
            aliyunProviderState(webCtx, stored, { resolvedConfig, keyState }),
            openAiCompatibleProviderState(webCtx, stored),
          ])
          json(res, 200, settingsBody(provider, stored, resolvedConfig, openaiProvider))
          return
        }
        if (req.method !== 'PUT') {  json(res, 405, { error: 'method not allowed' }); return }
        const rejection = voiceRequestRejection(webCtx, req)
        if (rejection !== undefined) {  json(res, rejection, { error: admissionError(rejection) }); return }
        let body: unknown
        try {
          body = await readJson(req)
        } catch {
          json(res, 400, { error: 'invalid json' }); return
        }
        const fields = objectBody(body)
        if (fields === undefined) {  json(res, 400, { error: 'json object required' }); return }

        let keyUpdated = false
        let saved: StoredProviderConfig
        try {
          saved = await mutateStoredProviderConfig(async (stored) => {
            const next: StoredProviderConfig = { ...stored }

            if (Object.hasOwn(fields, 'transportMode')) {
              if (fields.transportMode !== 'omni' && fields.transportMode !== 'asr-tts') {
                throw new SettingsRouteAbort(400, { error: 'invalid transport mode' })
              }
              next.transportMode = fields.transportMode
            }
            if (Object.hasOwn(fields, 'ttsVoiceId')) {
              if (typeof fields.ttsVoiceId !== 'string') {
                throw new SettingsRouteAbort(400, { error: 'ttsVoiceId must be a string' })
              }
              const id = fields.ttsVoiceId.trim()
              if (id && id !== BUILTIN_WHALE_VOICE_ID) next.ttsVoiceId = id
              else delete next.ttsVoiceId
            }
            if (Object.hasOwn(fields, 'speechRate')) {
              const rate = normalizeSpeechRate(fields.speechRate)
              if (rate === undefined) {
                throw new SettingsRouteAbort(400, { error: 'speechRate must be a number between 0.75 and 1.5' })
              }
              if (rate === DEFAULT_SPEECH_RATE) delete next.speechRate
              else next.speechRate = rate
            }
            if (Object.hasOwn(fields, 'provider')) {
              if (fields.provider !== 'aliyun' && fields.provider !== 'openai-compatible') {
                throw new SettingsRouteAbort(400, { error: 'provider must be aliyun or openai-compatible' })
              }
              next.provider = fields.provider
            }
            if (Object.hasOwn(fields, 'openaiBaseUrl')) {
              if (typeof fields.openaiBaseUrl !== 'string') {
                throw new SettingsRouteAbort(400, { error: 'openaiBaseUrl must be a string' })
              }
              const trimmedUrl = fields.openaiBaseUrl.trim()
              if (trimmedUrl.length === 0) {
                delete next.openaiBaseUrl
              } else {
                const parsedUrl = parseOpenAiCompatibleBaseUrl(fields.openaiBaseUrl)
                if (parsedUrl === undefined) {
                  throw new SettingsRouteAbort(400, {
                    error: 'OpenAI-compatible base URL must be https:// or a local http:// loopback address without credentials, query, or fragment.',
                    code: 'INVALID_BASE_URL',
                  })
                }
                next.openaiBaseUrl = parsedUrl
              }
            }
            if (Object.hasOwn(fields, 'openaiAsrModel')) {
              if (typeof fields.openaiAsrModel !== 'string' || /[\u0000-\u001f\u007f]/u.test(fields.openaiAsrModel)) {
                throw new SettingsRouteAbort(400, { error: 'openaiAsrModel must be a valid string' })
              }
              const trimmed = fields.openaiAsrModel.trim()
              if (trimmed.length === 0) delete next.openaiAsrModel
              else if (trimmed.length > 128) throw new SettingsRouteAbort(400, { error: 'openaiAsrModel is too long' })
              else next.openaiAsrModel = trimmed
            }
            if (Object.hasOwn(fields, 'openaiTtsModel')) {
              if (typeof fields.openaiTtsModel !== 'string' || /[\u0000-\u001f\u007f]/u.test(fields.openaiTtsModel)) {
                throw new SettingsRouteAbort(400, { error: 'openaiTtsModel must be a valid string' })
              }
              const trimmed = fields.openaiTtsModel.trim()
              if (trimmed.length === 0) delete next.openaiTtsModel
              else if (trimmed.length > 128) throw new SettingsRouteAbort(400, { error: 'openaiTtsModel is too long' })
              else next.openaiTtsModel = trimmed
            }
            if (Object.hasOwn(fields, 'openaiTtsVoice')) {
              if (typeof fields.openaiTtsVoice !== 'string' || /[\u0000-\u001f\u007f]/u.test(fields.openaiTtsVoice)) {
                throw new SettingsRouteAbort(400, { error: 'openaiTtsVoice must be a valid string' })
              }
              const trimmed = fields.openaiTtsVoice.trim()
              if (trimmed.length === 0) delete next.openaiTtsVoice
              else if (trimmed.length > 128) throw new SettingsRouteAbort(400, { error: 'openaiTtsVoice is too long' })
              else next.openaiTtsVoice = trimmed
            }
            const explicitWorkspace = Object.hasOwn(fields, 'workspaceId')
            const explicitRegion = Object.hasOwn(fields, 'region')
            if (explicitWorkspace) {
              if (typeof fields.workspaceId !== 'string') {
                throw new SettingsRouteAbort(400, { error: 'workspaceId must be a string' })
              }
              const workspaceId = fields.workspaceId.trim()
              if (workspaceId.length === 0) delete next.workspaceId
              else if (!/^[A-Za-z0-9-]+$/u.test(workspaceId)) {
                throw new SettingsRouteAbort(400, { error: 'workspaceId may contain only letters, digits, and hyphens' })
              } else next.workspaceId = workspaceId
            }
            if (explicitRegion) {
              if (fields.region !== 'beijing' && fields.region !== 'singapore') {
                throw new SettingsRouteAbort(400, { error: 'region must be beijing or singapore' })
              }
              next.region = fields.region
            }
            if (!Object.hasOwn(fields, 'baseUrl')) {
              const changedRegion = explicitRegion && next.region !== stored.region
              const clearedWorkspace = explicitWorkspace && stored.workspaceId !== undefined && next.workspaceId === undefined
              if (changedRegion || clearedWorkspace) delete next.baseUrl
            }
            if (Object.hasOwn(fields, 'baseUrl')) {
              if (typeof fields.baseUrl !== 'string') {
                throw new SettingsRouteAbort(400, { error: 'baseUrl must be a string' })
              }
              const baseUrl = parseBaseUrl(fields.baseUrl)
              if (baseUrl === undefined) {
                throw new SettingsRouteAbort(400, { error: '地址须为阿里云北京或新加坡的 HTTPS/WSS 官方地址，不能包含凭据或非支持路径。' })
              }
              const host = new URL(baseUrl).hostname
              const match = /^([a-z0-9-]+)\.(cn-beijing|ap-southeast-1)\.maas\.aliyuncs\.com$/u.exec(host)
              const endpointRegion = aliyunEndpointRegion(baseUrl)
              if (explicitRegion && next.region !== endpointRegion && (match !== null || next.workspaceId === undefined)) {
                const issue = voiceConnectionError('REGION_MISMATCH')
                throw new SettingsRouteAbort(issue.status, liveFailureBody(liveFailureFromUnknown(issue)))
              }
              next.baseUrl = baseUrl
              if (match) {
                if (!explicitWorkspace || next.workspaceId === undefined) {
                  next.workspaceId = match[1]
                }
                if (!explicitRegion) {
                  next.region = match[2] === 'ap-southeast-1' ? 'singapore' : 'beijing'
                }
              } else {
                if (!explicitWorkspace) {
                  delete next.workspaceId
                }
                if (!explicitRegion) {
                  next.region = host === 'dashscope-intl.aliyuncs.com' ? 'singapore' : 'beijing'
                }
              }
            }
            if (Object.hasOwn(fields, 'model')) {
              if (typeof fields.model !== 'string' || fields.model.trim().length === 0) {
                throw new SettingsRouteAbort(400, { error: 'model must be a non-empty string' })
              }
            }
            next.model = ALIYUN_DEFAULT_MODEL
            if (Object.hasOwn(fields, 'customVoices')) {
              if (!Array.isArray(fields.customVoices) || fields.customVoices.length > 20) {
                throw new SettingsRouteAbort(400, { error: 'customVoices must be an array of at most 20 entries' })
              }
              const voices: { id: string; name: string; targetModel?: string }[] = []
              for (const entry of fields.customVoices) {
                if (typeof entry !== 'object' || entry === null) {
                  throw new SettingsRouteAbort(400, { error: 'customVoices entries must be objects' })
                }
                const item = entry as Record<string, unknown>
                const id = typeof item.id === 'string' ? item.id.trim() : ''
                if (id.length === 0) {
                  throw new SettingsRouteAbort(400, { error: 'customVoices id must be a non-empty string' })
                }
                const name = typeof item.name === 'string' && item.name.trim().length > 0
                  ? item.name.trim().slice(0, 40)
                  : id
                const targetModel = typeof item.targetModel === 'string' && item.targetModel.trim().length > 0
                  ? item.targetModel.trim()
                  : undefined
                voices.push({ id, name, ...targetModel === undefined ? {} : { targetModel } })
              }
              next.customVoices = voices
            }
            if (Object.hasOwn(fields, 'voiceId')) {
              if (typeof fields.voiceId !== 'string') {
                throw new SettingsRouteAbort(400, { error: 'voiceId must be a string' })
              }
              const voiceId = fields.voiceId.trim()
              const customVoices = next.customVoices ?? stored.customVoices ?? []
              if (customVoices.some(voice => voice.id === voiceId && voice.targetModel === ALIYUN_TTS_VOICE_MODEL)) {
                throw new SettingsRouteAbort(400, { error: 'TTS voice cannot be used by Omni' })
              }
              if (voiceId.length === 0 || voiceId === BUILTIN_WHALE_VOICE_ID) delete next.voiceId
              else next.voiceId = voiceId
            }
            if (Object.hasOwn(fields, 'customVoiceId')) {
              if (typeof fields.customVoiceId !== 'string') {
                throw new SettingsRouteAbort(400, { error: 'customVoiceId must be a string' })
              }
              const customVoiceId = fields.customVoiceId.trim()
              if (customVoiceId.length === 0) delete next.customVoiceId
              else next.customVoiceId = customVoiceId
            }
            if (Object.hasOwn(fields, 'voiceName')) {
              if (typeof fields.voiceName !== 'string') {
                throw new SettingsRouteAbort(400, { error: 'voiceName must be a string' })
              }
              const voiceName = fields.voiceName.trim()
              if (voiceName.length === 0) delete next.voiceName
              else next.voiceName = voiceName.slice(0, 40)
            }
            if (Object.hasOwn(fields, 'customVoices')) {
              const voices = next.customVoices ?? []
              const oldCustomIds = new Set((stored.customVoices ?? []).map(voice => voice.id))
              const nextCustomIds = new Set(voices.map(voice => voice.id))
              if (next.voiceId !== undefined && oldCustomIds.has(next.voiceId) && !nextCustomIds.has(next.voiceId)) {
                delete next.voiceId
              }
              if (next.customVoiceId !== undefined && oldCustomIds.has(next.customVoiceId) && !nextCustomIds.has(next.customVoiceId)) {
                delete next.customVoiceId
              }
              if (next.ttsVoiceId !== undefined
                && !ALIYUN_TTS_SYSTEM_VOICES.some(voice => voice === next.ttsVoiceId)
                && !voices.some(voice => voice.id === next.ttsVoiceId && voice.targetModel === ALIYUN_TTS_VOICE_MODEL)) {
                delete next.ttsVoiceId
              }
            }
            if (Object.hasOwn(fields, 'targetModel') && typeof fields.targetModel !== 'string') {
              throw new SettingsRouteAbort(400, { error: 'targetModel must be a string' })
            }
            next.targetModel = ALIYUN_DEFAULT_MODEL
            let newKey: string | undefined
            if (Object.hasOwn(fields, 'apiKey') && fields.apiKey !== undefined && fields.apiKey !== '') {
              if (typeof fields.apiKey !== 'string') {
                throw new SettingsRouteAbort(400, { error: 'apiKey must be a string' })
              }
              const key = fields.apiKey.trim()
              if (key.length > 8_192) {
                throw new SettingsRouteAbort(400, { error: 'apiKey is too long' })
              }
              if (key) newKey = key
            }
            const candidateVoice = next.ttsVoiceId
            if (Object.hasOwn(fields, 'ttsVoiceId') && candidateVoice !== undefined
              && !isTtsVoiceAvailableInRegion(candidateVoice, resolveConfiguredAliyunRegion(next, resolveAliyunConfig().region))) {
              const issue = voiceConnectionError('VOICE_UNAVAILABLE')
              throw new SettingsRouteAbort(issue.status, liveFailureBody(liveFailureFromUnknown(issue)))
            }
            const mustCheckVoice = Object.hasOwn(fields, 'ttsVoiceId') && candidateVoice !== stored.ttsVoiceId
            if (mustCheckVoice && candidateVoice && !ALIYUN_TTS_SYSTEM_VOICES.some(voice => voice === candidateVoice)) {
              if (!(next.customVoices ?? []).some(voice => voice.id === candidateVoice && voice.targetModel === ALIYUN_TTS_VOICE_MODEL)) {
                throw new SettingsRouteAbort(400, { error: 'TTS voice must belong to the TTS model' })
              }
              try {
                const candidate = await resolveAliyunConfigFor(webCtx, process.env, next)
                if (await queryAliyunTtsVoice({ ...candidate, apiKey: newKey ?? candidate.apiKey }, candidateVoice) !== 'OK') {
                  throw new SettingsRouteAbort(409, { error: 'voice is not ready', code: 'VOICE_UNAVAILABLE' })
                }
              } catch (error) {
                if (error instanceof SettingsRouteAbort) throw error
                if (error instanceof LiveVoiceError && error.code !== undefined) {
                  throw new SettingsRouteAbort(error.status, liveFailureBody(liveFailureFromUnknown(error)))
                }
                throw new SettingsRouteAbort(502, { error: 'voice status unavailable', code: 'VOICE_UNAVAILABLE' })
              }
            }
            let newOpenAiKey: string | undefined
            let clearOpenAiKey = false
            if (Object.hasOwn(fields, 'clearOpenaiApiKey')) {
              if (typeof fields.clearOpenaiApiKey !== 'boolean') {
                throw new SettingsRouteAbort(400, { error: 'clearOpenaiApiKey must be a boolean' })
              }
              clearOpenAiKey = fields.clearOpenaiApiKey
            }
            if (Object.hasOwn(fields, 'openaiApiKey') && fields.openaiApiKey !== undefined) {
              if (fields.openaiApiKey === null) {
                clearOpenAiKey = true
              } else if (typeof fields.openaiApiKey !== 'string') {
                throw new SettingsRouteAbort(400, { error: 'openaiApiKey must be a string' })
              } else if (/[\u0000-\u001f\u007f]/u.test(fields.openaiApiKey)) {
                throw new SettingsRouteAbort(400, { error: 'openaiApiKey contains invalid control characters' })
              } else {
                const key = fields.openaiApiKey.trim()
                if (key.length > 8_192) {
                  throw new SettingsRouteAbort(400, { error: 'openaiApiKey is too long' })
                }
                if (key.length > 0) {
                  newOpenAiKey = key
                  clearOpenAiKey = false
                }
              }
            }
            if (newKey !== undefined) {
              let storedKey = false
              try { storedKey = await storeAliyunKey(webCtx, newKey) }
              catch {
                console.error('[avenlo-voice] failed to store Aliyun API key')
                throw new SettingsRouteAbort(503, { error: 'credential update outcome unknown', keyUpdateUnknown: true, settingsSaved: false })
              }
              if (!storedKey) {
                throw new SettingsRouteAbort(503, { error: 'credential service is unavailable' })
              }
              keyUpdated = true
              delete next.keyHint
            }
            if (newOpenAiKey !== undefined) {
              let storedOpenAiKey = false
              try { storedOpenAiKey = await storeOpenAiCompatibleKey(webCtx, newOpenAiKey) }
              catch {
                console.error('[avenlo-voice] failed to store OpenAI-compatible API key')
                throw new SettingsRouteAbort(503, { error: 'credential update outcome unknown', keyUpdateUnknown: true, settingsSaved: false })
              }
              if (!storedOpenAiKey) {
                throw new SettingsRouteAbort(503, { error: 'credential service is unavailable' })
              }
              keyUpdated = true
              if (newOpenAiKey.length >= 8) next.openaiKeyHint = newOpenAiKey.slice(-4)
              else delete next.openaiKeyHint
            } else if (clearOpenAiKey) {
              let deletedOpenAiKey = false
              try { deletedOpenAiKey = await deleteOpenAiCompatibleKey(webCtx) }
              catch {
                console.error('[avenlo-voice] failed to delete OpenAI-compatible API key')
                throw new SettingsRouteAbort(503, { error: 'credential update outcome unknown', keyUpdateUnknown: true, settingsSaved: false })
              }
              if (!deletedOpenAiKey) {
                throw new SettingsRouteAbort(503, { error: 'credential service is unavailable' })
              }
              keyUpdated = true
              delete next.openaiKeyHint
            }
            return next
          })
        } catch (error) {
          if (error instanceof SettingsRouteAbort) {
            json(res, error.status, error.body)
            return
          }
          console.error('[avenlo-voice] failed to write provider settings')
          json(res, 500, { error: 'failed to write provider settings', keyUpdated, settingsSaved: false }); return
        }
        const keyState = await resolveAliyunKeyState(webCtx)
        const resolvedConfig = await resolveAliyunConfigFor(webCtx, process.env, saved, keyState.apiKey ?? null)
        const [provider, openaiProvider] = await Promise.all([
          aliyunProviderState(webCtx, saved, { resolvedConfig, keyState }),
          openAiCompatibleProviderState(webCtx, saved),
        ])
        invalidateAliyunTtsVoiceCache()
        json(res, 200, settingsBody(provider, saved, resolvedConfig, openaiProvider))
      },
    }), 'avenlo-voice settings')

    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: LIVE_CACHE_CLEAR_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') { json(res, 405, { error: 'method not allowed' }); return }
        const rejection = voiceRequestRejection(webCtx, req)
        if (rejection !== undefined) { json(res, rejection, { error: admissionError(rejection) }); return }
        options?.clearBroadcastCache?.()
        invalidateAliyunTtsVoiceCache()
        try {
          const removed = await clearDiskVoiceCaches()
          json(res, 200, { ok: true, removed })
        } catch {
          json(res, 500, { error: 'failed to clear voice cache' })
        }
      },
    }), 'avenlo-voice cache clear')

    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: LIVE_VOICES_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') {  json(res, 405, { error: 'method not allowed' }); return }
        const rejection = voiceRequestRejection(webCtx, req)
        if (rejection !== undefined) {  json(res, rejection, { error: admissionError(rejection) }); return }
        let body: unknown
        try {
          body = await readJson(req, MAX_VOICE_BASE64_LENGTH + 1_000_000)
        } catch {
          json(res, 400, { error: 'invalid json' }); return
        }
        const fields = objectBody(body)
        if (fields === undefined) {  json(res, 400, { error: 'json object required' }); return }
        if (Object.hasOwn(fields, 'ttsKind') && fields.ttsKind !== 'status' && fields.ttsKind !== 'clone' && fields.ttsKind !== 'design') {
          json(res, 400, { error: 'invalid voice kind' }); return
        }
        if (fields.ttsKind === 'status') {
          const id = stringField(fields, 'voiceId')
          const stored = await readStoredProviderConfig()
          if (!id || !(stored.customVoices ?? []).some(voice => voice.id === id && voice.targetModel === ALIYUN_TTS_VOICE_MODEL)) {
            json(res, 400, { error: 'unknown TTS voice' }); return
          }
          try {
            const status = await queryAliyunTtsVoice(await resolveAliyunConfigFor(webCtx), id)
            if (status !== 'OK') invalidateAliyunTtsVoiceCache(id)
            json(res, 200, { status })
            return
          }
          catch (error) {
            if (error instanceof LiveVoiceError && error.code !== undefined) {
              json(res, error.status, liveFailureBody(liveFailureFromUnknown(error)))
            } else {
              json(res, 502, { error: 'voice status unavailable', code: 'VOICE_UNAVAILABLE' })
            }
            return
          }
        }
        if (fields.consent !== true) {  json(res, 400, { error: 'voice consent is required' }); return }
        if (Object.hasOwn(fields, 'prefix') && fields.prefix !== undefined && typeof fields.prefix !== 'string') {
          json(res, 400, { error: 'prefix must be 1–10 ASCII letters or digits' })
          return
        }
        const rawPrefix = stringField(fields, 'prefix')
        if (rawPrefix !== undefined && !/^[A-Za-z0-9]{1,10}$/u.test(rawPrefix.trim())) {
          json(res, 400, { error: 'prefix must be 1–10 ASCII letters or digits' })
          return
        }
        const prefix = rawPrefix !== undefined ? rawPrefix.trim() : voicePrefix(fields)
        const ttsKind = fields.ttsKind === 'design' || fields.ttsKind === 'clone' ? fields.ttsKind : undefined
        const data = stringField(fields, 'data')
        const mime = stringField(fields, 'mime') ?? 'audio/wav'
        if (ttsKind !== 'design' && data === undefined) {  json(res, 400, { error: 'voice sample data is required' }); return }
        const prompt = stringField(fields, 'prompt')
        const previewText = stringField(fields, 'previewText')
        let designInput: { kind: 'design'; prompt: string; previewText: string; prefix: string } | undefined
        if (ttsKind === 'design') {
          if (
            prompt === undefined
            || previewText === undefined
            || prompt.trim().length === 0
            || prompt.length > 500
            || previewText.trim().length < 15
            || previewText.length > 200
          ) {
            json(res, 400, { error: 'invalid voice description or preview text' })
            return
          }
          designInput = { kind: 'design', prompt, previewText, prefix }
        }
        if (data !== undefined && data.length > MAX_VOICE_BASE64_LENGTH) {  json(res, 413, { error: 'voice sample is too large (max 10 MB)' }); return }
        if (!VOICE_MIME_TYPES.has(mime)) {  json(res, 400, { error: 'unsupported voice sample type' }); return }
        const config = await resolveAliyunConfigFor(webCtx)
        if (config.apiKey.length === 0) {  json(res, 503, { error: 'Aliyun API key is not configured' }); return }
        // Fixed built-in models: Omni realtime uses ALIYUN_DEFAULT_MODEL; TTS uses ALIYUN_TTS_VOICE_MODEL.
        const effectiveTarget = ALIYUN_DEFAULT_MODEL
        try {
          const cloned = designInput !== undefined
            ? await createAliyunTtsVoice(config, designInput)
            : ttsKind === 'clone'
              ? await createAliyunTtsVoice(config, { kind: 'clone', audioDataUri: `data:${mime};base64,${data ?? ''}`, prefix })
              : await createAliyunVoice(config, { audioDataUri: `data:${mime};base64,${data ?? ''}`, targetModel: effectiveTarget, prefix })
          const requestedName = stringField(fields, 'name')?.trim().slice(0, 40)
          const name = requestedName ?? cloned.voiceId
          const entry = { id: cloned.voiceId, name, targetModel: cloned.targetModel }
          try {
            await mutateStoredProviderConfig((stored) => {
              const voices = [...(stored.customVoices ?? [])]
              const existing = voices.findIndex(voice => voice.id === cloned.voiceId)
              if (existing >= 0) voices[existing] = entry
              else voices.push(entry)
              return {
                ...stored,
                ...(cloned.targetModel === ALIYUN_TTS_VOICE_MODEL
                  ? {}
                  : { voiceId: cloned.voiceId, customVoiceId: cloned.voiceId, voiceName: name, targetModel: cloned.targetModel }),
                customVoices: voices.slice(-20),
              }
            })
          } catch {
            json(res, 500, { error: 'voice created but local save failed', voiceId: cloned.voiceId, targetModel: cloned.targetModel }); return
          }
          invalidateAliyunTtsVoiceCache(cloned.voiceId)
          json(res, 200, cloned)
        } catch (error) {
          // Provider messages may echo credentials, samples, or user descriptions.
          json(res, 502, voiceEnrollmentFailure(error))
        }
      },
    }), 'avenlo-voice voices')

    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: LIVE_VOICES_PREVIEW_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') {  json(res, 405, { error: 'method not allowed' }); return }
        const rejection = voiceRequestRejection(webCtx, req)
        if (rejection !== undefined) {  json(res, rejection, { error: admissionError(rejection) }); return }
        let body: unknown
        try {
          body = await readJson(req)
        } catch {
          json(res, 400, { error: 'invalid json' }); return
        }
        const fields = objectBody(body)
        if (fields === undefined) {  json(res, 400, { error: 'json object required' }); return }
        if (Object.hasOwn(fields, 'provider') && fields.provider !== 'aliyun' && fields.provider !== 'openai-compatible') {
          json(res, 400, { error: 'INVALID_PROVIDER', message: 'provider must be aliyun or openai-compatible', supported: true }); return
        }
        const stored = await readStoredProviderConfig()
        const effectiveProvider: VoiceProviderKind = fields.provider === 'openai-compatible' || fields.provider === 'aliyun'
          ? fields.provider
          : (stored.provider === 'openai-compatible' ? 'openai-compatible' : 'aliyun')
        if (effectiveProvider === 'openai-compatible') {
          await handleOpenAiCompatiblePreview(webCtx, res, fields, stored)
          return
        }
        let previewReq: ReturnType<typeof parseVoicePreviewInput>
        try {
          previewReq = parseVoicePreviewInput(fields.kind, fields.voiceId)
        } catch (error) {
          if (error instanceof VoicePreviewError) {
            json(res, error.status, { error: error.code, message: error.message, supported: error.supported }); return
          }
          json(res, 400, { error: 'INVALID_REQUEST', message: 'Invalid voice preview request' }); return
        }
        if (!isAllowedPreviewVoice(previewReq.kind, previewReq.voiceId, stored)) {
          json(res, 400, { error: 'INVALID_VOICE_ID', message: 'Voice is not in the configured voice catalog' }); return
        }
        try {
          const config = await resolveAliyunConfigFor(webCtx)
          const wav = await generateOrReadVoicePreview(config, previewReq)
          res.writeHead(200, {
            'content-type': 'audio/wav',
            'content-length': String(wav.length),
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
          })
          res.end(wav)
        } catch (error) {
          if (error instanceof VoicePreviewError) {
            json(res, error.status, {
              error: error.code, message: error.message, supported: error.supported,
              ...error.upstreamStatus === undefined ? {} : { upstreamStatus: error.upstreamStatus },
            }); return
          }
          console.error('[avenlo-voice] voice preview failed')
          json(res, 502, { error: 'PREVIEW_FAILED', message: 'voice preview failed' })
        }
      },
    }), 'avenlo-voice voices preview')

    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: LIVE_LOCAL_DISCOVERY_PATH,
      handler: async (req, res) => {
        if (req.method !== 'GET') { json(res, 405, { error: 'method not allowed' }); return }
        const rejection = voiceRequestRejection(webCtx, req)
        if (rejection !== undefined) { json(res, rejection, { error: admissionError(rejection) }); return }
        const abortController = new AbortController()
        const onClose = (): void => {
          if (!res.writableEnded) abortController.abort(new Error('Local voice discovery request aborted'))
        }
        req.once('aborted', onClose)
        res.once('close', onClose)
        try {
          const discover = options?.discoverLocalVoice ?? discoverLocalVoiceEndpoints
          const result = await discover({ signal: abortController.signal })
          if (res.writableEnded || abortController.signal.aborted) return
          json(res, 200, {
            candidates: result.candidates,
            outcomes: result.outcomes,
          })
        } catch {
          if (res.writableEnded || abortController.signal.aborted) return
          json(res, 500, { error: 'local voice discovery failed' })
        } finally {
          req.off('aborted', onClose)
          res.off('close', onClose)
        }
      },
    }), 'avenlo-voice local discovery')

    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: LIVE_MICROPHONE_SETTINGS_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') {  json(res, 405, { error: 'method not allowed' }); return }
        const action = req.headers[LIVE_ACTION_HEADER] ?? req.headers[LEGACY_ACTION_HEADER]
        const rejection = voiceRequestRejection(webCtx, req)
        if (rejection !== undefined) {  json(res, rejection, { error: admissionError(rejection) }); return }
        if (action !== 'microphone-settings') {
          json(res, 403, { error: 'forbidden' }); return
        }
        try { await openMicrophoneSettings(); json(res, 200, { opened: true }) }
        catch { json(res, 503, { error: '无法打开系统设置，请手动打开「隐私与安全性 → 麦克风」。' }) }
      },
    }), 'avenlo-voice microphone settings')

    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: LIVE_CALLS_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') {  json(res, 405, { error: 'method not allowed' }); return }
        const rejection = voiceRequestRejection(webCtx, req)
        if (rejection !== undefined) {  json(res, rejection, { error: admissionError(rejection) }); return }
        let body: unknown
        try {
          body = await readJson(req)
        } catch {
          json(res, 400, { error: 'invalid json' }); return
        }
        const sessionId = stringField(body, 'sessionId')
        if (!sessionId) {  json(res, 400, { error: 'sessionId is required' }); return }
        let responseFinished = false
        const requester = { gone: false }
        const dialAbort = new AbortController()
        let startedCall: LiveCallHandle | undefined
        const closeUnclaimedCall = (): void => {
          if (responseFinished) return
          requester.gone = true
          dialAbort.abort(new Error('Live call request aborted'))
          if (startedCall) {
            void startedCall.close().catch(() => {
              // The registry retains a failed close and blocks a later call.
              console.warn('[avenlo-voice] unclaimed call close remains unconfirmed')
            })
          }
        }
        req.once('aborted', closeUnclaimedCall)
        res.once('close', closeUnclaimedCall)
        res.once('finish', () => {
          responseFinished = true
          req.off('aborted', closeUnclaimedCall)
          res.off('close', closeUnclaimedCall)
        })
        try {
          console.log('[avenlo-voice] call start')
          const call = await registry.start({
            sessionId,
            voice: stringField(body, 'voice'),
            canResume: () => voiceRequestRejection(webCtx, req) === undefined,
            signal: dialAbort.signal,
          })
          startedCall = call
          if (requester.gone || dialAbort.signal.aborted) {
            await call.close()
            return
          }
          console.log('[avenlo-voice] call negotiated')
          const payload: Record<string, unknown> = {
            transport: callTransport(call),
            callToken: call.callToken,
            callId: call.callId,
            audioPath: LIVE_AUDIO_ROUTE,
            voice: call.voice,
          }
          json(res, 200, payload)
        } catch (error) {
          if (requester.gone || dialAbort.signal.aborted) return
          const failure = liveFailureFromUnknown(error)
          console.error(`[avenlo-voice] call failed (${failure.kind}): ${failure.message}`)
          json(res, failure.status, liveFailureBody(failure))
        }
      },
    }), 'avenlo-voice calls')

    registerAudioUpgrade(webCtx, registry)

    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: LIVE_EVENTS_PATH,
      handler: (req, res) => {
        if (req.method !== 'GET') {  json(res, 405, { error: 'method not allowed' }); return }
        const rejection = voiceRequestRejection(webCtx, req)
        if (rejection !== undefined) {  json(res, rejection, { error: admissionError(rejection) }); return }
        const url = new URL(req.url ?? '/', 'http://x')
        const callToken = url.searchParams.get('call') ?? ''
        const call = registry.get(callToken)
        if (call === undefined) {  json(res, 404, { error: 'live call not found' }); return }
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          connection: 'keep-alive',
        })
        const sse: { cleanedUp: boolean; unsubscribe?: () => void } = { cleanedUp: false }
        const cleanup = (): void => {
          if (sse.cleanedUp) return
          sse.cleanedUp = true
          req.off('close', cleanup)
          res.off('close', cleanup)
          res.off('error', cleanup)
          sse.unsubscribe?.()
        }
        req.once('close', cleanup)
        res.once('close', cleanup)
        res.once('error', cleanup)
        const unsubscribe = call.subscribe((event) => {
          if (sse.cleanedUp || res.destroyed || res.writableEnded) {
            cleanup()
            return
          }
          writeSse(res, event.type, event)
          if (event.type === 'closed' || event.type === 'error') {
            cleanup()
            res.end()
          }
        })
        sse.unsubscribe = unsubscribe
        if (sse.cleanedUp) unsubscribe()
      },
    }), 'avenlo-voice events')

    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: LIVE_STOP_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') {  json(res, 405, { error: 'method not allowed' }); return }
        const rejection = voiceRequestRejection(webCtx, req)
        if (rejection !== undefined) {  json(res, rejection, { error: admissionError(rejection) }); return }
        let body: unknown
        try {
          body = await readJson(req)
        } catch {
          json(res, 400, { error: 'invalid json' }); return
        }
        const callToken = stringField(body, 'callToken')
        const sessionId = stringField(body, 'sessionId')
        const requireConfirmation = objectBody(body)?.requireConfirmation === true
        const stopped = requireConfirmation
          ? { stopped: true, confirmation: 'provider-close-v1' }
          : { stopped: true }
        if (!callToken) {
          if (!sessionId) { json(res, 400, { error: 'callToken or sessionId is required' }); return }
          await registry.closeSession(sessionId)
          json(res, 200, stopped); return
        }
        const call = registry.get(callToken)
        if (call === undefined) {
          if (requireConfirmation && !registry.isStopConfirmed(callToken)) {
            json(res, 409, { error: 'live call stop unconfirmed', kind: 'session' }); return
          }
          json(res, 200, stopped); return
        }
        await call.close()
        json(res, 200, stopped)
      },
    }), 'avenlo-voice stop')

    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: LIVE_CANCEL_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') {  json(res, 405, { error: 'method not allowed' }); return }
        const rejection = voiceRequestRejection(webCtx, req)
        if (rejection !== undefined) {  json(res, rejection, { error: admissionError(rejection) }); return }
        let body: unknown
        try {
          body = await readJson(req)
        } catch {
          json(res, 400, { error: 'invalid json' }); return
        }
        const callToken = stringField(body, 'callToken')
        if (!callToken) {  json(res, 400, { error: 'callToken is required' }); return }
        const call = registry.get(callToken)
        if (call === undefined) {  json(res, 200, { cancelled: true }); return }
        await call.cancelSpeech()
        json(res, 200, { cancelled: true })
      },
    }), 'avenlo-voice cancel speech')
  })
}

function callTransport(call: LiveCallHandle): VoiceTransport {
  return call.transport ?? 'aliyun-websocket'
}

/**
 * Register the exact-path audio upgrade. The browser connects to
 * `LIVE_AUDIO_PATH?call=<callToken>` after an Aliyun call starts; the
 * controller's optional `attachAudio` owns the upgraded socket from there.
 */
function registerAudioUpgrade(webCtx: Context, registry: LiveCallRegistry): void {
  if (typeof webCtx.webServer.registerUpgrade !== 'function') return
  webCtx.effect(() => {
    const sockets = new WebSocketServer({ noServer: true })
    const dispose = webCtx.webServer.registerUpgrade({
      path: LIVE_AUDIO_PATH,
      handler: (req, socket, head) => {
        const rejection = voiceRequestRejection(webCtx, req)
        if (rejection !== undefined) {
          rejectUpgrade(socket, rejection, admissionError(rejection))
          return
        }
        let url: URL
        try {
          url = new URL(req.url ?? '/', 'http://x')
        } catch {
          rejectUpgrade(socket, 400, 'invalid request URL')
          return
        }
        const callToken = url.searchParams.get('call') ?? url.searchParams.get('callToken') ?? ''
        if (callToken.length === 0) {
          rejectUpgrade(socket, 400, 'callToken is required')
          return
        }
        const calls = registry as { get?: (callToken: string) => LiveCallHandle | undefined }
        if (typeof calls.get !== 'function') {
          rejectUpgrade(socket, 501, 'live calls are not available in this controller build')
          return
        }
        const call = calls.get(callToken)
        if (call === undefined) {
          rejectUpgrade(socket, 404, 'live call not found')
          return
        }
        const transport: string = callTransport(call)
        if (transport !== 'aliyun-websocket') {
          rejectUpgrade(socket, 400, 'unsupported voice transport for audio websocket')
          return
        }
        if (typeof call.attachAudio !== 'function') {
          rejectUpgrade(socket, 501, 'this live controller does not support attaching an audio websocket')
          return
        }
        sockets.handleUpgrade(req, socket, head, (ws) => {
          ws.on('error', (error) => {
            console.error(`[avenlo-voice] audio websocket error: ${errorMessage(error)}`)
          })
          try {
            if (typeof call.attachAudio !== 'function') {
              closeQuietly(ws, 1011, 'audio attachment unavailable')
              return
            }
            const attached = call.attachAudio(ws)
            if (attached instanceof Promise) {
              void attached.catch((error: unknown) => {
                console.error(`[avenlo-voice] audio attachment failed: ${errorMessage(error)}`)
                closeQuietly(ws, 1011, 'audio attachment failed')
              })
            }
          } catch (error) {
            console.error(`[avenlo-voice] audio attachment failed: ${errorMessage(error)}`)
            closeQuietly(ws, 1011, 'audio attachment failed')
          }
        })
      },
    })
    return () => {
      dispose()
      for (const client of sockets.clients) {
        try { client.terminate() } catch { /* the socket may already be gone */ }
      }
      sockets.close()
    }
  }, 'avenlo-voice audio upgrade')
}

function rejectUpgrade(socket: Duplex, status: number, message: string): void {
  if (socket.destroyed) return
  const body = JSON.stringify({ error: message })
  const reason = STATUS_CODES[status] ?? 'Error'
  socket.end(
    `HTTP/1.1 ${status} ${reason}\r\n`
    + 'content-type: application/json; charset=utf-8\r\n'
    + `content-length: ${Buffer.byteLength(body)}\r\n`
    + 'cache-control: no-store\r\n'
    + 'connection: close\r\n\r\n'
    + body,
  )
}

function closeQuietly(ws: WebSocket, code: number, reason: string): void {
  try { ws.close(code, reason) } catch { /* the peer may have closed first */ }
}

function settingsBody(
  provider: AliyunProviderState,
  stored: StoredProviderConfig,
  resolvedConfig?: Awaited<ReturnType<typeof resolveAliyunConfigFor>>,
  openaiProvider?: OpenAiCompatibleProviderState,
): Record<string, unknown> {
  const whaleStatus = resolvedConfig !== undefined
    ? describeBuiltinWhaleTtsState(resolvedConfig, stored)
    : { bound: Boolean(stored.builtinWhale?.ttsVoiceId), state: provider.hasKey ? (stored.builtinWhale?.ttsVoiceId ? 'ready' : 'idle') : 'unconfigured' }
  const activeProvider: VoiceProviderKind = stored.provider ?? 'aliyun'
  const isOpenAi = activeProvider === 'openai-compatible'
  const activeHasKey = isOpenAi ? (openaiProvider?.hasKey ?? false) : provider.hasKey
  const activeReady = isOpenAi ? (openaiProvider?.ready ?? false) : provider.ready
  const activeErrorCode = isOpenAi ? openaiProvider?.errorCode : provider.errorCode
  return {
    provider: activeProvider,
    transportMode: stored.transportMode ?? DEFAULT_LIVE_TRANSPORT,
    ttsModel: ALIYUN_TTS_VOICE_MODEL,
    ttsVoiceId: stored.ttsVoiceId ?? '',
    speechRate: stored.speechRate ?? DEFAULT_SPEECH_RATE,
    baseUrl: provider.baseUrl,
    model: ALIYUN_DEFAULT_MODEL,
    workspaceId: provider.workspaceId ?? '',
    region: provider.region ?? 'beijing',
    targetModel: ALIYUN_DEFAULT_MODEL,
    voiceId: provider.voiceId ?? '',
    defaultVoice: QWEN_OMNI_DEFAULT_VOICE,
    customVoiceId: stored.customVoiceId ?? '',
    voiceName: stored.voiceName ?? '',
    customVoices: stored.customVoices ?? [],
    builtinWhaleTtsBound: whaleStatus.bound,
    builtinWhaleTtsState: whaleStatus.state,
    hasKey: activeHasKey,
    ready: activeReady,
    ...(activeErrorCode === undefined ? {} : { errorCode: activeErrorCode }),
    aliyunHasKey: provider.hasKey,
    aliyunReady: provider.ready,
    ...(provider.errorCode === undefined ? {} : { aliyunErrorCode: provider.errorCode }),
    openaiBaseUrl: stored.openaiBaseUrl ?? '',
    openaiAsrModel: stored.openaiAsrModel ?? DEFAULT_OPENAI_ASR_MODEL,
    openaiTtsModel: stored.openaiTtsModel ?? DEFAULT_OPENAI_TTS_MODEL,
    openaiTtsVoice: stored.openaiTtsVoice ?? DEFAULT_OPENAI_TTS_VOICE,
    openaiHasKey: openaiProvider?.hasKey ?? false,
    openaiReady: openaiProvider?.ready ?? false,
    ...(stored.openaiKeyHint === undefined ? {} : { openaiKeyHint: stored.openaiKeyHint }),
    ...(openaiProvider?.errorCode === undefined ? {} : { openaiErrorCode: openaiProvider.errorCode }),
    voices: provider.voices,
    omniVoices: provider.voices,
    ...(provider.migrationWarning === undefined ? {} : { migrationWarning: provider.migrationWarning }),
  }
}

async function openAiCompatibleProviderState(
  ctx: Context,
  stored: StoredProviderConfig,
): Promise<OpenAiCompatibleProviderState> {
  const config = await resolveOpenAiCompatibleConfigFor(ctx, process.env, stored)
  const issue = openAiCompatibleConfigError(config)
  const hasKey = Boolean(config.apiKey && config.apiKey.trim().length > 0)
  return {
    kind: 'openai-compatible',
    ready: issue === undefined,
    baseUrl: parseOpenAiCompatibleBaseUrl(config.baseUrl) ?? '',
    model: config.asrModel,
    asrModel: config.asrModel,
    ttsModel: config.ttsModel,
    voiceId: config.ttsVoice,
    hasKey,
    voices: [],
    ...(issue === undefined
      ? {}
      : {
        error: issue.message,
        ...(issue.code === undefined ? {} : { errorCode: issue.code }),
      }),
  }
}

async function aliyunProviderState(
  ctx: Context,
  stored: StoredProviderConfig,
  preResolved?: {
    readonly resolvedConfig?: Awaited<ReturnType<typeof resolveAliyunConfigFor>>
    readonly keyState?: Awaited<ReturnType<typeof resolveAliyunKeyState>>
  },
): Promise<AliyunProviderState> {
  const keyState = preResolved?.keyState ?? await resolveAliyunKeyState(ctx)
  const config = preResolved?.resolvedConfig
    ?? await resolveAliyunConfigFor(ctx, process.env, stored, keyState.apiKey ?? null)
  const usesOmni = (stored.transportMode ?? DEFAULT_LIVE_TRANSPORT) === 'omni'
  const model = usesOmni ? config.model : ALIYUN_TTS_VOICE_MODEL
  const hasKey = config.apiKey.length > 0
  const issue = aliyunConfigError(config, usesOmni ? 'omni' : 'asr-tts')
  return {
    kind: 'aliyun',
    ready: issue === undefined,
    baseUrl: parseBaseUrl(config.baseUrl) ?? '',
    model,
    ...config.workspaceId === undefined ? {} : { workspaceId: config.workspaceId },
    ...config.region === undefined ? {} : { region: config.region },
    ...config.voiceId === undefined ? {} : { voiceId: config.voiceId },
    hasKey,
    voices: QWEN_OMNI_VOICES.map(voice => ({
      value: voice.value,
      label: `${voice.name}（${voice.value}）`,
      description: voice.description,
    })),
    ...issue === undefined ? {} : { error: issue.message, errorCode: issue.code },
    ...keyState.migrationWarning === undefined ? {} : { migrationWarning: keyState.migrationWarning },
  }
}
