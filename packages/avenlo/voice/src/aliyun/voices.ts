import { createHash } from 'node:crypto'
import { aliyunWorkspaceHeaders, type AliyunConfig } from './config.js'
import { aliyunProviderFailure } from '../failure.js'
import { ALIYUN_TTS_DEFAULT_VOICE, ALIYUN_TTS_SYSTEM_VOICES } from './voices-catalog.js'

export { ALIYUN_TTS_DEFAULT_VOICE, ALIYUN_TTS_SYSTEM_VOICES }

const CUSTOMIZATION_PATH = '/services/audio/tts/customization'
const CREATE_TIMEOUT_MS = 120_000
const QUERY_TIMEOUT_MS = 6_000
const CUSTOMIZATION_ORIGIN_RE = new RegExp(
  '^(?:https|wss)://(?:dashscope(?:-intl)?\\.aliyuncs\\.com|[a-z0-9-]+\\.(?:cn-beijing|ap-southeast-1)\\.maas\\.aliyuncs\\.com)'
  + '(?::443)?(?:/|/api/v1/?|/api-ws/v1/(?:realtime|inference)/?)?(?:\\?[^#]*)?$',
  'iu',
)

interface VoiceEnrollmentResponse {
  output?: {
    preview_audio?: { data?: unknown; response_format?: unknown }
    status?: unknown
    voice_id?: unknown
    voice?: unknown
    target_model?: unknown
    voice_list?: unknown
  }
  message?: unknown
  code?: unknown
}

/** Build the voice-enrollment endpoint from an origin or a workspace base URL. */
export function aliyunCustomizationUrl(baseUrl: string): string {
  const raw = baseUrl.trim()
  // Validate the raw authority and path before URL normalization; only port 443 is accepted.
  if (!CUSTOMIZATION_ORIGIN_RE.test(raw)) {
    throw new Error('Invalid Aliyun voice enrollment endpoint')
  }
  const url = new URL(raw)
  const params = [...url.searchParams.entries()]
  if (raw.includes('?') && (url.pathname !== '/api-ws/v1/realtime' || params.length !== 1
    || params[0]?.[0] !== 'model' || !params[0]?.[1].trim())) {
    throw new Error('Invalid Aliyun voice enrollment endpoint')
  }
  return `https://${url.hostname}/api/v1${CUSTOMIZATION_PATH}`
}

async function postJson(
  url: string,
  apiKey: string,
  body: unknown,
  signal: AbortSignal,
  workspaceId?: string,
): Promise<VoiceEnrollmentResponse> {
  let response: Response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        ...aliyunWorkspaceHeaders(workspaceId),
      },
      body: JSON.stringify(body),
      signal,
      redirect: 'error',
    })
  } catch {
    throw new Error('Aliyun voice enrollment request failed')
  }
  let text: string
  try { text = await response.text() }
  catch { throw new Error('Aliyun voice enrollment response failed') }
  let parsed: VoiceEnrollmentResponse = {}
  if (text.trim().length > 0) {
    try {
      parsed = JSON.parse(text) as VoiceEnrollmentResponse
    } catch {
      throw new Error(`Aliyun voice enrollment returned non-JSON (${response.status})`)
    }
  }
  if (!response.ok) {
    throw aliyunProviderFailure(parsed.code, response.status, `Aliyun voice enrollment failed (${response.status})`)
  }
  return parsed
}

export interface CreatedAliyunVoice {
  voiceId: string
  targetModel: string
  previewAudio?: string
}

/** Omni enrollment accepts only letters, digits and underscores, 16 chars max. */
function preferredName(value: string): string {
  const cleaned = value.replaceAll(/[^A-Za-z0-9_]/gu, '').slice(0, 16)
  return cleaned.length > 0 ? cleaned : `avenlo${Date.now().toString(36).slice(-4)}`
}

/**
 * Clone a voice with the Qwen-Omni enrollment API. Unlike the legacy
 * qwen-audio/CosyVoice enrollment, this call returns the usable voice
 * immediately and never needs query polling.
 */
export async function createAliyunVoice(
  config: AliyunConfig,
  input: {
    audioDataUri: string
    targetModel: string
    prefix: string
  },
): Promise<CreatedAliyunVoice> {
  if (config.apiKey.length === 0) throw new Error('Aliyun API key is required for voice cloning')
  if (input.targetModel.trim().length === 0) throw new Error('target_model is required for voice cloning')
  const url = aliyunCustomizationUrl(config.baseUrl)
  const signal = AbortSignal.timeout(CREATE_TIMEOUT_MS)
  const created = await postJson(url, config.apiKey, {
    model: 'qwen-voice-enrollment',
    input: {
      action: 'create',
      target_model: input.targetModel,
      preferred_name: preferredName(input.prefix),
      audio: { data: input.audioDataUri },
    },
    parameters: { voice_clone_mode: 'normal' },
  }, signal, config.workspaceId)
  const voiceId = created.output?.voice
  if (typeof voiceId !== 'string' || voiceId.length === 0) {
    throw new Error('Aliyun voice enrollment returned no voice')
  }
  const targetModel = typeof created.output?.target_model === 'string' && created.output.target_model.length > 0
    ? created.output.target_model
    : input.targetModel
  return { voiceId, targetModel }
}

/** Dedicated speech synthesis model; never pass these voices to Omni. */
export const ALIYUN_TTS_VOICE_MODEL = 'cosyvoice-v3-flash'

type TtsVoiceInput = { kind: 'clone'; audioDataUri: string; prefix: string; languageHints?: readonly string[] }
  | { kind: 'design'; prompt: string; previewText: string; prefix: string }

/** 已列出的一条 CosyVoice 定制音色摘要。 */
export interface ListedAliyunTtsVoice {
  readonly voiceId: string
  readonly targetModel: string
  readonly status: TtsVoiceReviewStatus
}

function customizationCandidateUrls(config: AliyunConfig): { primaryUrl: string; fallbackUrl?: string } {
  const inferenceUrlCandidate = config.inferenceBaseUrl === undefined
    ? undefined
    : aliyunCustomizationUrl(config.inferenceBaseUrl)
  const configuredUrl = aliyunCustomizationUrl(config.baseUrl)
  const primaryUrl = inferenceUrlCandidate ?? configuredUrl
  const fallbackUrl = primaryUrl === configuredUrl ? undefined : configuredUrl
  return fallbackUrl === undefined ? { primaryUrl } : { primaryUrl, fallbackUrl }
}

/** Creates a TTS voice. The provider can require further review before use. */
export async function createAliyunTtsVoice(config: AliyunConfig, input: TtsVoiceInput): Promise<CreatedAliyunVoice> {
  if (!config.apiKey) throw new Error('Aliyun API key is required')
  const prefix = input.prefix.replaceAll(/[^A-Za-z0-9]/gu, '').slice(0, 10) || 'avenlo'
  if (input.kind === 'design' && (input.prompt.trim().length === 0 || input.prompt.length > 500
    || input.previewText.trim().length < 15 || input.previewText.length > 200)) {
    throw new Error('Voice description or preview text has invalid length')
  }
  const languageHints = input.kind === 'clone' && input.languageHints !== undefined && input.languageHints.length > 0
    ? [...input.languageHints]
    : undefined
  const body = {
    model: 'voice-enrollment',
    input: {
      action: 'create_voice', target_model: ALIYUN_TTS_VOICE_MODEL, prefix,
      ...(input.kind === 'clone'
        ? { audio: input.audioDataUri, ...(languageHints === undefined ? {} : { language_hints: languageHints }) }
        : { voice_prompt: input.prompt, preview_text: input.previewText }),
    },
    ...(input.kind === 'design' ? { parameters: { sample_rate: 24000, response_format: 'wav' } } : {}),
  }
  const primaryUrl = aliyunCustomizationUrl(config.baseUrl)
  const inferenceCandidate = config.inferenceBaseUrl === undefined
    ? undefined
    : aliyunCustomizationUrl(config.inferenceBaseUrl)
  const fallbackUrl = inferenceCandidate !== undefined && inferenceCandidate !== primaryUrl ? inferenceCandidate : undefined
  let response: VoiceEnrollmentResponse
  try {
    response = await postJson(primaryUrl, config.apiKey, body, AbortSignal.timeout(CREATE_TIMEOUT_MS), config.workspaceId)
  } catch (error) {
    if (fallbackUrl === undefined) throw error
    response = await postJson(fallbackUrl, config.apiKey, body, AbortSignal.timeout(CREATE_TIMEOUT_MS), config.workspaceId)
  }
  const voiceId = response.output?.voice_id
  if (typeof voiceId !== 'string' || !voiceId) throw new Error('Aliyun voice enrollment returned no voice ID')
  if (response.output?.target_model !== undefined && response.output.target_model !== ALIYUN_TTS_VOICE_MODEL) {
    throw new Error('Aliyun voice enrollment returned a different target model')
  }
  const preview = response.output?.preview_audio
  const previewAudio = input.kind === 'design' && preview?.response_format === 'wav' && typeof preview.data === 'string'
    && preview.data.length <= 4 * 1024 * 1024 && /^[A-Za-z0-9+/=]+$/u.test(preview.data) ? preview.data : undefined
  return { voiceId, targetModel: ALIYUN_TTS_VOICE_MODEL, ...previewAudio === undefined ? {} : { previewAudio } }
}

/**
 * 列出账号下匹配前缀的 CosyVoice v3 Flash 定制音色（用于复用已复刻音色并避免重复配额消耗）。
 * @param config - 已解析的阿里云配置。
 * @param options - 可选前缀过滤与取消信号。
 * @returns 当前地域下匹配 `cosyvoice-v3-flash` 的音色列表。
 */
export async function listAliyunTtsVoices(
  config: AliyunConfig,
  options?: { readonly prefix?: string; readonly pageSize?: number; readonly signal?: AbortSignal },
): Promise<ListedAliyunTtsVoice[]> {
  if (!config.apiKey) return []
  const { primaryUrl, fallbackUrl } = customizationCandidateUrls(config)
  const prefix = options?.prefix?.replaceAll(/[^A-Za-z0-9]/gu, '').slice(0, 10)
  const body = {
    model: 'voice-enrollment',
    input: {
      action: 'list_voice',
      ...(prefix ? { prefix } : {}),
      page_index: 0,
      page_size: options?.pageSize ?? 20,
    },
  }
  const runList = async (url: string): Promise<VoiceEnrollmentResponse> => {
    const timeout = AbortSignal.timeout(QUERY_TIMEOUT_MS)
    const requestSignal = options?.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout])
    return postJson(url, config.apiKey, body, requestSignal, config.workspaceId)
  }
  let result: VoiceEnrollmentResponse
  try {
    result = await runList(primaryUrl)
  } catch (error) {
    if (options?.signal?.aborted || fallbackUrl === undefined) throw error
    result = await runList(fallbackUrl)
  }
  const rawList = result.output?.voice_list
  if (!Array.isArray(rawList)) return []
  const voices: ListedAliyunTtsVoice[] = []
  for (const item of rawList) {
    if (typeof item !== 'object' || item === null) continue
    const entry = item as Record<string, unknown>
    const voiceId = typeof entry.voice_id === 'string' ? entry.voice_id.trim() : ''
    const targetModel = typeof entry.target_model === 'string' ? entry.target_model.trim() : ''
    if (!voiceId) continue
    if (targetModel !== '' && targetModel !== ALIYUN_TTS_VOICE_MODEL) continue
    if (targetModel === '' && !voiceId.startsWith(`${ALIYUN_TTS_VOICE_MODEL}-`)) continue
    voices.push({
      voiceId,
      targetModel: targetModel || ALIYUN_TTS_VOICE_MODEL,
      status: toVoiceReviewStatus(entry.status),
    })
  }
  return voices
}

type TtsVoiceReviewStatus = 'OK' | 'DEPLOYING' | 'UNDEPLOYED' | 'UNKNOWN'

const TTS_VOICE_OK_CACHE_TTL_MS = 5 * 60_000
const MAX_TTS_VOICE_OK_CACHE_ENTRIES = 64
const ttsVoiceOkCache = new Map<string, { readonly voiceId: string; readonly expiresAt: number }>()

function ttsVoiceCacheKey(config: AliyunConfig, voiceId: string): string {
  const keyDigest = createHash('sha256').update(config.apiKey).digest('hex').slice(0, 16)
  return JSON.stringify([
    config.region ?? '',
    config.baseUrl,
    config.inferenceBaseUrl ?? '',
    config.workspaceId ?? '',
    keyDigest,
    voiceId,
  ])
}

/**
 * 清理进程内已缓存的自定义 TTS 音色 `'OK'` 审核状态，供设置保存或音色库变更时立即失效。
 * @param voiceId - 可选目标音色标识；省略时清空全部音色状态缓存。
 */
export function invalidateAliyunTtsVoiceCache(voiceId?: string): void {
  if (voiceId === undefined) {
    ttsVoiceOkCache.clear()
    return
  }
  for (const [key, entry] of ttsVoiceOkCache) {
    if (entry.voiceId === voiceId) ttsVoiceOkCache.delete(key)
  }
}

/**
 * 查询自定义 TTS 音色审核状态，并对 `'OK'` 结果应用 5 分钟内存短 TTL 缓存以加速重复拨号。
 * @param config - 已解析的阿里云配置。
 * @param voiceId - 待核验的自定义 TTS 音色标识。
 * @param signal - 可选调用方取消信号。
 * @returns 当前或缓存有效期内已确认的音色审核状态。
 */
export async function queryAliyunTtsVoiceCached(
  config: AliyunConfig,
  voiceId: string,
  signal?: AbortSignal,
): Promise<TtsVoiceReviewStatus> {
  signal?.throwIfAborted()
  const key = ttsVoiceCacheKey(config, voiceId)
  const cached = ttsVoiceOkCache.get(key)
  if (cached !== undefined) {
    if (cached.expiresAt > Date.now()) return 'OK'
    ttsVoiceOkCache.delete(key)
  }
  const status = await queryAliyunTtsVoice(config, voiceId, signal)
  if (status === 'OK') {
    while (ttsVoiceOkCache.size >= MAX_TTS_VOICE_OK_CACHE_ENTRIES) {
      const oldest = ttsVoiceOkCache.keys().next().value
      if (oldest === undefined) break
      ttsVoiceOkCache.delete(oldest)
    }
    ttsVoiceOkCache.set(key, { voiceId, expiresAt: Date.now() + TTS_VOICE_OK_CACHE_TTL_MS })
  }
  return status
}

/**
 * 同步读取内存短 TTL 缓存，判断指定自定义 TTS 音色在当前账号配置下是否已确认审核通过（`'OK'`）。
 * @param config - 已解析的阿里云配置。
 * @param voiceId - 待检查的自定义 TTS 音色标识。
 * @returns 缓存有效且已确认可用时返回 `true`。
 */
export function isAliyunTtsVoiceKnownReady(config: AliyunConfig, voiceId: string): boolean {
  if (!config.apiKey || !voiceId.trim()) return false
  const cached = ttsVoiceOkCache.get(ttsVoiceCacheKey(config, voiceId))
  if (cached === undefined) return false
  if (cached.expiresAt > Date.now()) return true
  ttsVoiceOkCache.delete(ttsVoiceCacheKey(config, voiceId))
  return false
}

/**
 * 写入指定自定义 TTS 音色的 `'OK'` 审核状态短缓存（供 `list_voice` 已确认可用时直接预热）。
 * @param config - 已解析的阿里云配置。
 * @param voiceId - 已确认 `'OK'` 的自定义音色标识。
 */
export function markAliyunTtsVoiceReady(config: AliyunConfig, voiceId: string): void {
  if (!config.apiKey || !voiceId.trim()) return
  const key = ttsVoiceCacheKey(config, voiceId)
  while (ttsVoiceOkCache.size >= MAX_TTS_VOICE_OK_CACHE_ENTRIES) {
    const oldest = ttsVoiceOkCache.keys().next().value
    if (oldest === undefined) break
    ttsVoiceOkCache.delete(oldest)
  }
  ttsVoiceOkCache.set(key, { voiceId, expiresAt: Date.now() + TTS_VOICE_OK_CACHE_TTL_MS })
}

function toVoiceReviewStatus(status: unknown): TtsVoiceReviewStatus {
  return status === 'OK' || status === 'DEPLOYING' || status === 'UNDEPLOYED' ? status : 'UNKNOWN'
}

function parseVoiceStatus(result: VoiceEnrollmentResponse, voiceId: string): TtsVoiceReviewStatus {
  const output = result.output
  if (output !== undefined && output.voice_id === undefined && output.target_model === undefined && Array.isArray(output.voice_list)) {
    const matched = output.voice_list.find((entry): entry is Record<string, unknown> =>
      typeof entry === 'object' && entry !== null && (entry as { voice_id?: unknown }).voice_id === voiceId)
    if (matched === undefined || (matched.target_model !== undefined && matched.target_model !== ALIYUN_TTS_VOICE_MODEL)) {
      throw new Error('Voice status model or identity mismatch')
    }
    return toVoiceReviewStatus(matched.status)
  }
  if (output === undefined || (output.voice_id === undefined && output.target_model === undefined && output.status === undefined)) {
    throw new Error('Voice status model or identity mismatch')
  }
  if (output.voice_id !== undefined && output.voice_id !== voiceId) {
    throw new Error('Voice status model or identity mismatch')
  }
  if (output.target_model !== undefined && output.target_model !== ALIYUN_TTS_VOICE_MODEL) {
    throw new Error('Voice status model or identity mismatch')
  }
  return toVoiceReviewStatus(output.status)
}

/** Query current provider review status; never infer readiness from creation alone. */
export async function queryAliyunTtsVoice(config: AliyunConfig, voiceId: string, signal?: AbortSignal): Promise<TtsVoiceReviewStatus> {
  if (!config.apiKey || !voiceId.trim()) throw new Error('Voice status configuration is incomplete')
  const inferenceUrlCandidate = config.inferenceBaseUrl === undefined
    ? undefined
    : aliyunCustomizationUrl(config.inferenceBaseUrl)
  const configuredUrl = aliyunCustomizationUrl(config.baseUrl)
  const primaryUrl = inferenceUrlCandidate ?? configuredUrl
  const fallbackUrl = primaryUrl === configuredUrl ? undefined : configuredUrl
  const body = { model: 'voice-enrollment', input: { action: 'query_voice', voice_id: voiceId } }
  const runQuery = async (url: string): Promise<VoiceEnrollmentResponse> => {
    const timeout = AbortSignal.timeout(QUERY_TIMEOUT_MS)
    const requestSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
    return postJson(url, config.apiKey, body, requestSignal, config.workspaceId)
  }
  let result: VoiceEnrollmentResponse
  try {
    result = await runQuery(primaryUrl)
  } catch (error) {
    if (signal?.aborted || fallbackUrl === undefined || fallbackUrl === primaryUrl) throw error
    result = await runQuery(fallbackUrl)
  }
  return parseVoiceStatus(result, voiceId)
}
