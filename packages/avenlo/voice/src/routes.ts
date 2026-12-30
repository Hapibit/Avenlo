import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { WebSocketServer, type WebSocket } from 'ws'
import { generateOrReadVoicePreview, parseVoicePreviewInput, VoicePreviewError } from './aliyun/preview.js'
import { ALIYUN_DEFAULT_MODEL } from './aliyun/protocol.js'
import { canUseSkydiveOmniLlmConfig } from './aliyun/skydive-omni-llm-adapter.js'
import { validateOfferSdp } from './aliyun/webrtc.js'
import {
  ALIYUN_TTS_SYSTEM_VOICES,
  ALIYUN_TTS_VOICE_MODEL,
  createAliyunTtsVoice,
  createAliyunVoice,
  invalidateAliyunTtsVoiceCache,
  queryAliyunTtsVoice,
} from './aliyun/voices.js'
import {
  QWEN_OMNI_DEFAULT_VOICE,
  resolveTtsVoiceInRegion,
} from './aliyun/voices-catalog.js'
import { isBuiltinWhaleBindingCurrent } from './builtin-whale.js'
import { clearDiskVoiceCaches } from './broadcast-cache.js'
import { isCompanionMuted } from './companion-context.js'
import type { LiveCallHandle, LiveCallRegistry, VoiceTransport } from './controller.js'
import { liveFailureBody, liveFailureFromUnknown, LiveVoiceError, voiceConnectionError } from './failure.js'
import { DEFAULT_LIVE_TRANSPORT, type LiveConnectionCode, type VoiceProviderKind } from './kinds.js'
import {
  admissionError,
  errorMessage,
  json,
  readJson,
  rejectUpgrade,
  voiceRequestRejection,
  writeSse,
  type VoiceRequestPeer,
} from './http.js'
import { asPlainRecord, nonEmptyStringField, pickDefined } from './host-utils.js'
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
import { discoverLocalVoiceEndpoints, parseLocalDiscoveryQuery, runLocalVoiceDiscovery } from './local-voice-discovery.js'
import { describeHostMicrophone, openMicrophoneSettings } from './microphone-host.js'
import {
  DEFAULT_OPENAI_PREVIEW_TEXT,
  OPENAI_PREVIEW_MAX_TEXT_CHARS,
  OPENAI_PREVIEW_TIMEOUT_MS,
  synthesizeOpenAiCompatiblePreview,
} from './provider/openai-compatible.js'
import {
  aliyunConfigError,
  isOpenAiCompatibleLoopbackUrl,
  mutateStoredProviderConfig,
  normalizeSpeechRate,
  parseOpenAiCompatibleBaseUrl,
  readStoredProviderConfig,
  resolveAliyunConfigFor,
  resolveAliyunKeyState,
  resolveOpenAiCompatibleConfigFor,
  type StoredProviderConfig,
} from './settings.js'
import { isLiveVoice } from './voices.js'
import {
  aliyunProviderState,
  applySettingsPutMutation,
  failPreview,
  failRoute,
  MAX_OPENAI_MODEL_OR_VOICE_LENGTH,
  openAiCompatibleProviderState,
  readPreviewBoundedString,
  rethrowVoiceStatusError,
  RouteAbort,
  settingsBody,
  type AliyunProviderState,
  type OpenAiCompatibleProviderState,
} from './routes-settings.js'

const MAX_VOICE_BASE64_LENGTH = 14 * 1024 * 1024
/** `/audio` 音频 WebSocket 单帧负载上限（256 KiB），防御恶意超大帧 DoS。 */
export const AUDIO_WS_MAX_PAYLOAD_BYTES = 256 * 1024
/** `/audio` 音频 WebSocket 心跳 ping/pong 巡检周期（20 秒）。 */
export const AUDIO_WS_HEARTBEAT_INTERVAL_MS = 20_000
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

function guardVoiceRoute(
  webCtx: Context,
  req: IncomingMessage,
  res: ServerResponse,
  allowedMethods: string | readonly string[],
  peer?: VoiceRequestPeer,
): boolean {
  const methods = typeof allowedMethods === 'string' ? [allowedMethods] : allowedMethods
  if (!methods.includes(req.method ?? '')) {
    json(res, 405, { error: 'method not allowed' })
    return false
  }
  const rejection = voiceRequestRejection(webCtx, req, peer)
  if (rejection !== undefined) {
    json(res, rejection, { error: admissionError(rejection) })
    return false
  }
  return true
}

function registerGuardedVoiceRoute(
  webCtx: Context,
  path: string,
  label: string,
  allowedMethods: string | readonly string[],
  handler: (req: IncomingMessage, res: ServerResponse, peer?: VoiceRequestPeer) => Promise<void> | void,
): void {
  webCtx.effect(() => webCtx.webServer.register({
    kind: 'exact',
    path,
    handler: async (req, res, peer) => {
      if (!guardVoiceRoute(webCtx, req, res, allowedMethods, peer)) return
      try {
        await handler(req, res, peer)
      } catch (error) {
        if (error instanceof RouteAbort) {
          json(res, error.status, error.body)
          return
        }
        throw error
      }
    },
  }), label)
}

async function readRouteJson(req: IncomingMessage, res: ServerResponse, maxBytes?: number): Promise<unknown> {
  try {
    return await readJson(req, maxBytes)
  } catch {
    json(res, 400, { error: 'invalid json' })
    return undefined
  }
}

async function readRouteJsonObject(
  req: IncomingMessage,
  res: ServerResponse,
  maxBytes?: number,
): Promise<Record<string, unknown> | undefined> {
  const body = await readRouteJson(req, res, maxBytes)
  if (body === undefined) return undefined
  const fields = asPlainRecord(body)
  if (fields === undefined) { json(res, 400, { error: 'json object required' }); return undefined }
  return fields
}

function sendWavAudio(res: ServerResponse, wav: Buffer, latencyMs?: number): void {
  res.writeHead(200, {
    'content-type': 'audio/wav',
    'content-length': String(wav.length),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...(latencyMs === undefined ? {} : { 'x-avenlo-voice-latency-ms': String(latencyMs) }),
  })
  res.end(wav)
}

async function withResponseAbort<T>(
  req: IncomingMessage | undefined,
  res: ServerResponse,
  abortMessage: string | undefined,
  task: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const ac = new AbortController()
  const onClose = (): void => { if (!res.writableEnded) ac.abort(abortMessage === undefined ? undefined : new Error(abortMessage)) }
  req?.once('aborted', onClose)
  res.once('close', onClose)
  try {
    return await task(ac.signal)
  } finally {
    req?.off('aborted', onClose)
    res.off('close', onClose)
  }
}

async function handleOpenAiCompatiblePreview(
  webCtx: Context,
  res: ServerResponse,
  fields: Record<string, unknown>,
  stored: StoredProviderConfig,
): Promise<void> {
  const resolved = await resolveOpenAiCompatibleConfigFor(webCtx, process.env, stored)
  const rawBaseUrl = Object.hasOwn(fields, 'baseUrl') ? fields.baseUrl : resolved.baseUrl
  const baseUrl = typeof rawBaseUrl === 'string' ? parseOpenAiCompatibleBaseUrl(rawBaseUrl) : undefined
  if (baseUrl === undefined) {
    failPreview('OpenAI-compatible voice base URL must be https:// or a local http:// loopback address.', 'INVALID_BASE_URL', true)
  }
  let draftApiKey: string | undefined
  if (Object.hasOwn(fields, 'apiKey')) {
    if (typeof fields.apiKey !== 'string') failPreview('apiKey must be a string')
    const trimmedKey = fields.apiKey.trim()
    if (trimmedKey.length > 0) draftApiKey = trimmedKey
  }
  const effectiveApiKey = draftApiKey ?? resolved.apiKey
  if (!isOpenAiCompatibleLoopbackUrl(baseUrl) && !(effectiveApiKey !== undefined && effectiveApiKey.length > 0)) {
    failPreview('API key is required for remote OpenAI-compatible voice endpoints.', 'API_KEY_REQUIRED', true)
  }
  const ttsModel = readPreviewBoundedString(fields, 'ttsModel', resolved.ttsModel, MAX_OPENAI_MODEL_OR_VOICE_LENGTH, 'ttsModel is too long')
  const ttsVoice = readPreviewBoundedString(fields, 'ttsVoice', resolved.ttsVoice, MAX_OPENAI_MODEL_OR_VOICE_LENGTH, 'ttsVoice is too long')
  const previewText = readPreviewBoundedString(
    fields, 'text', DEFAULT_OPENAI_PREVIEW_TEXT, OPENAI_PREVIEW_MAX_TEXT_CHARS, 'Preview text must be 200 characters or fewer.',
  )
  let speechRate = resolved.speechRate
  if (Object.hasOwn(fields, 'speechRate')) {
    const rate = normalizeSpeechRate(fields.speechRate)
    if (rate === undefined) failPreview('speechRate must be a number between 0.75 and 1.5')
    speechRate = rate
  }
  try {
    await withResponseAbort(undefined, res, undefined, async (signal) => {
      const { wav, latencyMs } = await synthesizeOpenAiCompatiblePreview(
        { baseUrl, ...pickDefined({ apiKey: effectiveApiKey }), ttsModel, ttsVoice, speechRate, timeoutMs: OPENAI_PREVIEW_TIMEOUT_MS },
        previewText,
        signal,
      )
      if (!res.writableEnded) sendWavAudio(res, wav, latencyMs)
    })
  } catch (error) {
    if (res.writableEnded) return
    if (error instanceof LiveVoiceError) {
      if (error.code === 'INVALID_BASE_URL' || error.code === 'API_KEY_REQUIRED') failPreview(error.message, error.code, true)
      if (error.status === 504) {
        json(res, 504, { error: 'PREVIEW_TIMEOUT', message: 'OpenAI-compatible voice preview timed out.', supported: true }); return
      }
      const errorCode = error.code ?? (error.kind === 'quota' ? 'PREVIEW_RATE_LIMITED' : 'PREVIEW_FAILED')
      json(res, 502, {
        error: errorCode,
        message: error.message,
        supported: true,
        ...pickDefined({ code: error.code, upstreamStatus: error.upstreamStatus }),
      })
      return
    }
    webCtx.logger.error('[avenlo-voice] openai-compatible voice preview failed: %s', errorMessage(error))
    json(res, 502, { error: 'PREVIEW_FAILED', message: 'OpenAI-compatible voice preview failed.', supported: true })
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
    const sendLiveStatus = (
      res: ServerResponse,
      microphone: Awaited<ReturnType<typeof describeHostMicrophone>> | undefined,
      provider: AliyunProviderState | OpenAiCompatibleProviderState,
      voiceId: string,
      defaultVoice: string,
    ): void => {
      json(res, 200, {
        ...(microphone === undefined ? {} : { microphone }),
        provider, transport: 'aliyun-websocket', ready: provider.ready,
        silent: isCompanionMuted(webCtx), voices: provider.voices, voiceId, defaultVoice,
      })
    }

    const resolveAliyunSnapshot = async (stored: StoredProviderConfig) => {
      const keyState = await resolveAliyunKeyState(webCtx)
      const resolvedConfig = await resolveAliyunConfigFor(webCtx, process.env, stored, keyState.apiKey ?? null)
      const aliyun = await aliyunProviderState(webCtx, stored, { resolvedConfig, keyState })
      return { keyState, resolvedConfig, aliyun }
    }

    registerGuardedVoiceRoute(webCtx, LIVE_STATUS_PATH, 'avenlo-voice status', 'GET', async (req, res) => {
      const stored = await readStoredProviderConfig()
      const searchParams = new URL(req.url ?? '/', 'http://x').searchParams
      if (searchParams.get('skydive') === '1') {
        // Check configured voice provider prerequisites locally without hard-locking Skydive to a single vendor.
        const kind = stored.provider ?? 'aliyun'
        if (kind === 'openai-compatible') {
          const openai = await openAiCompatibleProviderState(webCtx, stored)
          json(res, 200, {
            skydive: true,
            ready: openai.ready,
            webrtc: false,
            voices: [],
            defaultVoice: openai.voiceId,
            provider: {
              kind,
              ready: openai.ready,
              ...(openai.error !== undefined ? { error: openai.error } : {}),
              ...(openai.errorCode !== undefined ? { errorCode: openai.errorCode } : {}),
            },
          })
          return
        }
        const resolvedAliyun = await resolveAliyunConfigFor(webCtx, process.env, stored)
        const issue = aliyunConfigError(resolvedAliyun, 'omni')
          ?? (canUseSkydiveOmniLlmConfig(resolvedAliyun) ? undefined : voiceConnectionError('WORKSPACE_ID_REQUIRED'))
        const ready = issue === undefined
        const webrtc = false
        json(res, 200, {
          skydive: true, ready, webrtc, voices: [], defaultVoice: QWEN_OMNI_DEFAULT_VOICE,
          provider: { kind, ready, error: issue?.message, errorCode: issue?.code },
        })
        return
      }
      const skipMicrophone = searchParams.get('dial') === '1'
      const readMicrophone = skipMicrophone ? Promise.resolve(undefined) : describeHostMicrophone()
      if (stored.provider === 'openai-compatible') {
        const [microphone, openai] = await Promise.all([readMicrophone, openAiCompatibleProviderState(webCtx, stored)])
        sendLiveStatus(res, microphone, openai, openai.voiceId, openai.voiceId)
        return
      }
      const [microphone, { resolvedConfig, aliyun }] = await Promise.all([readMicrophone, resolveAliyunSnapshot(stored)])
      const usesOmni = (stored.transportMode ?? DEFAULT_LIVE_TRANSPORT) === 'omni'
      const enrolledWhaleTts = stored.ttsVoiceId === undefined && aliyun.region !== 'singapore'
        && isBuiltinWhaleBindingCurrent(stored.builtinWhale, resolvedConfig) ? stored.builtinWhale?.ttsVoiceId : undefined
      const voiceId = usesOmni ? (aliyun.voiceId ?? QWEN_OMNI_DEFAULT_VOICE)
        : (enrolledWhaleTts ?? resolveTtsVoiceInRegion(aliyun.region, stored.ttsVoiceId))
      sendLiveStatus(res, microphone, { ...aliyun, voiceId }, voiceId, usesOmni ? QWEN_OMNI_DEFAULT_VOICE : voiceId)
    })

    const respondSettingsSnapshot = async (res: ServerResponse, stored: StoredProviderConfig): Promise<void> => {
      const [{ resolvedConfig, aliyun }, openaiProvider] = await Promise.all([
        resolveAliyunSnapshot(stored), openAiCompatibleProviderState(webCtx, stored),
      ])
      json(res, 200, settingsBody(aliyun, stored, resolvedConfig, openaiProvider))
    }

    registerGuardedVoiceRoute(webCtx, LIVE_SETTINGS_PATH, 'avenlo-voice settings', ['GET', 'PUT'], async (req, res) => {
      if (req.method === 'GET') { await respondSettingsSnapshot(res, await readStoredProviderConfig()); return }
      const fields = await readRouteJsonObject(req, res)
      if (fields === undefined) return
      const partial: {
        keyUpdated: boolean
        keyChanges: Readonly<{ aliyun?: 'stored'; openai?: 'stored' | 'deleted' }>
      } = { keyUpdated: false, keyChanges: {} }
      let saved: StoredProviderConfig
      try {
        saved = await mutateStoredProviderConfig(async (stored) => {
          const outcome = await applySettingsPutMutation(webCtx, fields, stored)
          partial.keyUpdated = outcome.keyUpdated
          partial.keyChanges = outcome.keyChanges
          return outcome.next
        })
      } catch (error) {
        if (error instanceof RouteAbort) throw error
        webCtx.logger.error('[avenlo-voice] failed to write provider settings: %s', errorMessage(error))
        json(res, 500, {
          error: 'failed to write provider settings',
          keyUpdated: partial.keyUpdated,
          ...(partial.keyUpdated ? { keyChanges: partial.keyChanges } : {}),
          settingsSaved: false,
        })
        return
      }
      invalidateAliyunTtsVoiceCache()
      await respondSettingsSnapshot(res, saved)
    })

    registerGuardedVoiceRoute(webCtx, LIVE_CACHE_CLEAR_PATH, 'avenlo-voice cache clear', 'POST', async (_req, res) => {
      options?.clearBroadcastCache?.()
      invalidateAliyunTtsVoiceCache()
      try { json(res, 200, { ok: true, removed: await clearDiskVoiceCaches() }) }
      catch { failRoute(500, 'failed to clear voice cache') }
    })

    registerGuardedVoiceRoute(webCtx, LIVE_VOICES_PATH, 'avenlo-voice voices', 'POST', async (req, res) => {
      const fields = await readRouteJsonObject(req, res, MAX_VOICE_BASE64_LENGTH + 1_000_000)
      if (fields === undefined) return
      if (Object.hasOwn(fields, 'ttsKind') && fields.ttsKind !== 'status' && fields.ttsKind !== 'clone' && fields.ttsKind !== 'design') {
        failRoute(400, 'invalid voice kind')
      }
      if (fields.ttsKind === 'status') {
        const id = nonEmptyStringField(fields, 'voiceId')
        const stored = await readStoredProviderConfig()
        if (!id || !(stored.customVoices ?? []).some(voice => voice.id === id && voice.targetModel === ALIYUN_TTS_VOICE_MODEL)) {
          failRoute(400, 'unknown TTS voice')
        }
        try {
          const status = await queryAliyunTtsVoice(await resolveAliyunConfigFor(webCtx), id)
          if (status !== 'OK') invalidateAliyunTtsVoiceCache(id)
          json(res, 200, { status })
        } catch (error) { rethrowVoiceStatusError(error) }
        return
      }
      if (fields.consent !== true) failRoute(400, 'voice consent is required')
      if (Object.hasOwn(fields, 'prefix') && fields.prefix !== undefined && typeof fields.prefix !== 'string') {
        failRoute(400, 'prefix must be 1–10 ASCII letters or digits')
      }
      const rawPrefix = nonEmptyStringField(fields, 'prefix')
      if (rawPrefix !== undefined && !/^[A-Za-z0-9]{1,10}$/u.test(rawPrefix.trim())) {
        failRoute(400, 'prefix must be 1–10 ASCII letters or digits')
      }
      const prefix = rawPrefix !== undefined ? rawPrefix.trim() : voicePrefix(fields)
      const ttsKind = fields.ttsKind === 'design' || fields.ttsKind === 'clone' ? fields.ttsKind : undefined
      const data = nonEmptyStringField(fields, 'data')
      const mime = nonEmptyStringField(fields, 'mime') ?? 'audio/wav'
      if (ttsKind !== 'design' && data === undefined) failRoute(400, 'voice sample data is required')
      const prompt = nonEmptyStringField(fields, 'prompt')
      const previewText = nonEmptyStringField(fields, 'previewText')
      if (ttsKind === 'design' && (
        prompt === undefined || previewText === undefined
        || !prompt.trim() || prompt.length > 500 || previewText.trim().length < 15 || previewText.length > 200
      )) failRoute(400, 'invalid voice description or preview text')
      if (data !== undefined && data.length > MAX_VOICE_BASE64_LENGTH) failRoute(413, 'voice sample is too large (max 10 MB)')
      if (!VOICE_MIME_TYPES.has(mime)) failRoute(400, 'unsupported voice sample type')
      const config = await resolveAliyunConfigFor(webCtx)
      if (config.apiKey.length === 0) failRoute(503, 'Aliyun API key is not configured')
      try {
        const audioDataUri = `data:${mime};base64,${data ?? ''}`
        const cloned = ttsKind === 'design'
          ? await createAliyunTtsVoice(config, { kind: 'design', prompt: prompt ?? '', previewText: previewText ?? '', prefix })
          : ttsKind === 'clone'
            ? await createAliyunTtsVoice(config, { kind: 'clone', audioDataUri, prefix })
            : await createAliyunVoice(config, { audioDataUri, targetModel: ALIYUN_DEFAULT_MODEL, prefix })
        const name = nonEmptyStringField(fields, 'name')?.trim().slice(0, 40) ?? cloned.voiceId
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
        } catch { failRoute(500, 'voice created but local save failed', { voiceId: cloned.voiceId, targetModel: cloned.targetModel }) }
        invalidateAliyunTtsVoiceCache(cloned.voiceId)
        json(res, 200, cloned)
      } catch (error) {
        if (error instanceof RouteAbort) throw error
        // Provider messages may echo credentials, samples, or user descriptions.
        json(res, 502, voiceEnrollmentFailure(error))
      }
    })

    registerGuardedVoiceRoute(webCtx, LIVE_VOICES_PREVIEW_PATH, 'avenlo-voice voices preview', 'POST', async (req, res) => {
      const fields = await readRouteJsonObject(req, res)
      if (fields === undefined) return
      if (Object.hasOwn(fields, 'provider') && fields.provider !== 'aliyun' && fields.provider !== 'openai-compatible') {
        failPreview('provider must be aliyun or openai-compatible', 'INVALID_PROVIDER')
      }
      const stored = await readStoredProviderConfig()
      const effectiveProvider: VoiceProviderKind = fields.provider === 'openai-compatible' || fields.provider === 'aliyun'
        ? fields.provider : (stored.provider === 'openai-compatible' ? 'openai-compatible' : 'aliyun')
      if (effectiveProvider === 'openai-compatible') { await handleOpenAiCompatiblePreview(webCtx, res, fields, stored); return }
      const sendPreviewErr = (error: VoicePreviewError): void => {
        json(res, error.status, {
          error: error.code, message: error.message, supported: error.supported, ...pickDefined({ upstreamStatus: error.upstreamStatus }),
        })
      }
      let previewReq: ReturnType<typeof parseVoicePreviewInput>
      try { previewReq = parseVoicePreviewInput(fields.kind, fields.voiceId) } catch (error) {
        if (error instanceof VoicePreviewError) { sendPreviewErr(error); return }
        json(res, 400, { error: 'INVALID_REQUEST', message: 'Invalid voice preview request' }); return
      }
      if (!isAllowedPreviewVoice(previewReq.kind, previewReq.voiceId, stored)) {
        json(res, 400, { error: 'INVALID_VOICE_ID', message: 'Voice is not in the configured voice catalog' }); return
      }
      try { sendWavAudio(res, await generateOrReadVoicePreview(await resolveAliyunConfigFor(webCtx), previewReq)) } catch (error) {
        if (error instanceof VoicePreviewError) { sendPreviewErr(error); return }
        webCtx.logger.error('[avenlo-voice] voice preview failed: %s', errorMessage(error))
        json(res, 502, { error: 'PREVIEW_FAILED', message: 'voice preview failed' })
      }
    })

    registerGuardedVoiceRoute(webCtx, LIVE_LOCAL_DISCOVERY_PATH, 'avenlo-voice local discovery', 'GET', async (req, res) => {
      const query = parseLocalDiscoveryQuery(req.url)
      if (!query.ok) { json(res, 400, { error: 'INVALID_QUERY', message: query.error }); return }
      const state = { aborted: false }
      try { await withResponseAbort(req, res, 'Local voice discovery request aborted', async (signal) => {
        try {
          const payload = await runLocalVoiceDiscovery(query, signal, options?.discoverLocalVoice)
          if (!res.writableEnded && !signal.aborted) json(res, 200, payload)
        } finally { state.aborted = signal.aborted }
      }) } catch { if (!state.aborted && !res.writableEnded) json(res, 500, { error: 'local voice discovery failed' }) }
    })

    registerGuardedVoiceRoute(webCtx, LIVE_MICROPHONE_SETTINGS_PATH, 'avenlo-voice microphone settings', 'POST', async (req, res) => {
      const action = req.headers[LIVE_ACTION_HEADER] ?? req.headers[LEGACY_ACTION_HEADER]
      if (action !== 'microphone-settings') { json(res, 403, { error: 'forbidden' }); return }
      try { await openMicrophoneSettings(); json(res, 200, { opened: true }) }
      catch { json(res, 503, { error: '无法打开系统设置，请手动打开「隐私与安全性 → 麦克风」。' }) }
    })

    registerGuardedVoiceRoute(webCtx, LIVE_CALLS_PATH, 'avenlo-voice calls', 'POST', async (req, res, peer) => {
      const body = await readRouteJsonObject(req, res)
      if (body === undefined) return
      const sessionId = nonEmptyStringField(body, 'sessionId')
      if (!sessionId) { json(res, 400, { error: 'sessionId is required' }); return }
      if ((body.skydive !== undefined && typeof body.skydive !== 'boolean')
        || (body.shareScreen !== undefined && typeof body.shareScreen !== 'boolean')
        || (body.shareScreen === true && body.skydive !== true)
        || (body.transport !== undefined && body.transport !== 'aliyun-websocket' && body.transport !== 'aliyun-webrtc')
        || (body.offerSdp !== undefined && typeof body.offerSdp !== 'string')) {
        json(res, 400, { error: 'Invalid realtime call options' })
        return
      }
      const requestedTransport: VoiceTransport | undefined = body.transport === 'aliyun-webrtc' || body.transport === 'aliyun-websocket'
        ? body.transport
        : undefined
      const offerSdp = body.offerSdp === undefined ? undefined : validateOfferSdp(body.offerSdp)
      if (requestedTransport === 'aliyun-webrtc') {
        if (body.skydive !== true || body.shareScreen !== true || offerSdp === undefined) {
          json(res, 400, { error: 'WebRTC realtime requires Skydive screen sharing and a valid Offer SDP' })
          return
        }
      } else if (body.offerSdp !== undefined) {
        json(res, 400, { error: 'offerSdp is only accepted for aliyun-webrtc transport' })
        return
      }
      const intent = body.skydive === true ? { skydive: true as const, shareScreen: body.shareScreen === true } : {}
      let responseFinished = false
      const requester = { gone: false }
      const dialAbort = new AbortController()
      let startedCall: LiveCallHandle | undefined
      const closeUnclaimedCall = (): void => {
        if (responseFinished) return
        requester.gone = true
        dialAbort.abort(new Error('Live call request aborted'))
        if (startedCall) {
          void startedCall.close().catch((error: unknown) => {
            // The registry retains a failed close and blocks a later call.
            webCtx.logger.warn('[avenlo-voice] unclaimed call close remains unconfirmed: %s', errorMessage(error))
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
        webCtx.logger.info('[avenlo-voice] call start')
        const call = await registry.start({
          ...intent,
          ...pickDefined({ transport: requestedTransport, offerSdp }),
          sessionId,
          voice: nonEmptyStringField(body, 'voice'),
          canResume: () => voiceRequestRejection(webCtx, req, peer) === undefined,
          signal: dialAbort.signal,
        })
        startedCall = call
        if (requester.gone || dialAbort.signal.aborted) {
          await call.close()
          return
        }
        webCtx.logger.info('[avenlo-voice] call negotiated')
        json(res, 200, {
          ...intent,
          transport: callTransport(call),
          callToken: call.callToken,
          callId: call.callId,
          ...pickDefined({ answer: call.answer }),
          audioPath: LIVE_AUDIO_ROUTE,
          voice: call.voice,
        })
      } catch (error) {
        if (requester.gone || dialAbort.signal.aborted) return
        const failure = liveFailureFromUnknown(error)
        webCtx.logger.error(`[avenlo-voice] call failed (${failure.kind}): ${failure.message}`)
        json(res, failure.status, liveFailureBody(failure))
      }
    })

    registerAudioUpgrade(webCtx, registry)

    registerGuardedVoiceRoute(webCtx, LIVE_EVENTS_PATH, 'avenlo-voice events', 'GET', (req, res) => {
      const url = new URL(req.url ?? '/', 'http://x')
      const callToken = url.searchParams.get('call') ?? ''
      const call = registry.get(callToken)
      if (call === undefined) { json(res, 404, { error: 'live call not found' }); return }
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      })
      const sse: { cleanedUp: boolean; unsubscribe?: () => void } = { cleanedUp: false }
      const cleanup = (): void => {
        if (sse.cleanedUp) return
        sse.cleanedUp = true
        req.off('close', cleanup); res.off('close', cleanup); res.off('error', cleanup)
        sse.unsubscribe?.()
      }
      req.once('close', cleanup); res.once('close', cleanup); res.once('error', cleanup)
      const unsubscribe = call.subscribe((event) => {
        if (sse.cleanedUp || res.destroyed || res.writableEnded) { cleanup(); return }
        writeSse(res, event.type, event)
        if (event.type === 'closed' || event.type === 'error') { cleanup(); res.end() }
      })
      sse.unsubscribe = unsubscribe
      if (sse.cleanedUp) unsubscribe()
    })

    registerGuardedVoiceRoute(webCtx, LIVE_STOP_PATH, 'avenlo-voice stop', 'POST', async (req, res) => {
      const body = await readRouteJson(req, res)
      if (body === undefined) return
      const callToken = nonEmptyStringField(body, 'callToken')
      const sessionId = nonEmptyStringField(body, 'sessionId')
      const requireConfirmation = asPlainRecord(body)?.requireConfirmation === true
      const stopped = requireConfirmation ? { stopped: true, confirmation: 'provider-close-v1' } : { stopped: true }
      if (!callToken) {
        if (!sessionId) { json(res, 400, { error: 'callToken or sessionId is required' }); return }
        await registry.closeSession(sessionId); json(res, 200, stopped); return
      }
      const call = registry.get(callToken)
      if (call === undefined) {
        if (requireConfirmation && !registry.isStopConfirmed(callToken)) {
          json(res, 409, { error: 'live call stop unconfirmed', kind: 'session' }); return
        }
        json(res, 200, stopped); return
      }
      await call.close(); json(res, 200, stopped)
    })

    registerGuardedVoiceRoute(webCtx, LIVE_CANCEL_PATH, 'avenlo-voice cancel speech', 'POST', async (req, res) => {
      const body = await readRouteJson(req, res)
      if (body === undefined) return
      const callToken = nonEmptyStringField(body, 'callToken')
      if (!callToken) { json(res, 400, { error: 'callToken is required' }); return }
      const call = registry.get(callToken)
      if (call !== undefined) await call.cancelSpeech()
      json(res, 200, { cancelled: true })
    })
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
function resolveUpgradeCall(
  webCtx: Context,
  req: IncomingMessage,
  registry: LiveCallRegistry,
  peer?: VoiceRequestPeer,
): LiveCallHandle | { status: number; message: string } {
  const rejection = voiceRequestRejection(webCtx, req, peer)
  if (rejection !== undefined) return { status: rejection, message: admissionError(rejection) }
  let url: URL
  try { url = new URL(req.url ?? '/', 'http://x') } catch { return { status: 400, message: 'invalid request URL' } }
  const callToken = url.searchParams.get('call') ?? url.searchParams.get('callToken') ?? ''
  if (!callToken) return { status: 400, message: 'callToken is required' }
  const calls = registry as { get?: (callToken: string) => LiveCallHandle | undefined }
  if (typeof calls.get !== 'function') return { status: 501, message: 'live calls are not available in this controller build' }
  const call = calls.get(callToken)
  if (call === undefined) return { status: 404, message: 'live call not found' }
  const transport: string = callTransport(call)
  if (transport !== 'aliyun-websocket' && transport !== 'aliyun-webrtc') {
    return { status: 400, message: 'unsupported voice transport for audio websocket' }
  }
  if (typeof call.attachAudio !== 'function') {
    return { status: 501, message: 'this live controller does not support attaching an audio websocket' }
  }
  return call
}

function registerAudioUpgrade(webCtx: Context, registry: LiveCallRegistry): void {
  if (typeof webCtx.webServer.registerUpgrade !== 'function') return
  webCtx.effect(() => {
    const sockets = new WebSocketServer({ noServer: true, maxPayload: AUDIO_WS_MAX_PAYLOAD_BYTES })
    const aliveClients = new WeakSet<WebSocket>()
    const heartbeatTimer = setInterval(() => {
      for (const client of sockets.clients) {
        if (client.readyState !== client.OPEN) continue
        if (!aliveClients.has(client)) {
          terminateQuietly(client, webCtx.logger)
          continue
        }
        aliveClients.delete(client)
        try {
          client.ping()
        } catch (error) {
          webCtx.logger.debug('[avenlo-voice] audio client ping failed: %s', errorMessage(error))
          terminateQuietly(client, webCtx.logger)
        }
      }
    }, AUDIO_WS_HEARTBEAT_INTERVAL_MS)
    heartbeatTimer.unref()
    const dispose = webCtx.webServer.registerUpgrade({
      path: LIVE_AUDIO_PATH,
      handler: (req, socket, head, peer) => {
        const resolved = resolveUpgradeCall(webCtx, req, registry, peer)
        if ('status' in resolved) { rejectUpgrade(socket, resolved.status, resolved.message); return }
        sockets.handleUpgrade(req, socket, head, (ws) => {
          aliveClients.add(ws)
          ws.on('pong', () => { aliveClients.add(ws) })
          ws.on('error', (error) => { webCtx.logger.error(`[avenlo-voice] audio websocket error: ${errorMessage(error)}`) })
          const failAttachment = (error: unknown): void => {
            webCtx.logger.error(`[avenlo-voice] audio attachment failed: ${errorMessage(error)}`)
            closeQuietly(ws, 1011, 'audio attachment failed', webCtx.logger)
          }
          try {
            if (typeof resolved.attachAudio !== 'function') { closeQuietly(ws, 1011, 'audio attachment unavailable', webCtx.logger); return }
            const attached = resolved.attachAudio(ws)
            if (attached instanceof Promise) void attached.catch(failAttachment)
          } catch (error) {
            failAttachment(error)
          }
        })
      },
    })
    return () => {
      clearInterval(heartbeatTimer)
      dispose()
      for (const client of sockets.clients) terminateQuietly(client, webCtx.logger)
      sockets.close()
    }
  }, 'avenlo-voice audio upgrade')
}

function terminateQuietly(ws: WebSocket, logger?: Context['logger']): void {
  try { ws.terminate() } catch (error) { logger?.debug('[avenlo-voice] audio client terminate skipped: %s', errorMessage(error)) }
}

function closeQuietly(ws: WebSocket, code: number, reason: string, logger?: Context['logger']): void {
  try { ws.close(code, reason) } catch (error) { logger?.debug('[avenlo-voice] audio websocket close skipped: %s', errorMessage(error)) }
}
