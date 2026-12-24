import type { Context } from '@deepseek-ai/cordis'
import { aliyunEndpointRegion, resolveAliyunConfig } from './aliyun/config.js'
import { ALIYUN_DEFAULT_MODEL } from './aliyun/protocol.js'
import {
  ALIYUN_TTS_SYSTEM_VOICES,
  ALIYUN_TTS_VOICE_MODEL,
  queryAliyunTtsVoice,
} from './aliyun/voices.js'
import {
  BUILTIN_WHALE_VOICE_ID,
  isTtsVoiceAvailableInRegion,
  QWEN_OMNI_DEFAULT_VOICE,
  QWEN_OMNI_VOICES,
} from './aliyun/voices-catalog.js'
import { describeBuiltinWhaleTtsState } from './builtin-whale.js'
import { liveFailureBody, liveFailureFromUnknown, LiveVoiceError, voiceConnectionError } from './failure.js'
import { asPlainRecord, pickDefined } from './host-utils.js'
import { errorMessage } from './http.js'
import {
  DEFAULT_LIVE_TRANSPORT,
  DEFAULT_OPENAI_ASR_MODEL,
  DEFAULT_OPENAI_TTS_MODEL,
  DEFAULT_OPENAI_TTS_VOICE,
  type LiveConnectionCode,
  type VoiceProviderKind,
} from './kinds.js'
import {
  aliyunConfigError,
  DEFAULT_SPEECH_RATE,
  deleteOpenAiCompatibleKey,
  normalizeSpeechRate,
  openAiCompatibleConfigError,
  parseBaseUrl,
  parseOpenAiCompatibleBaseUrl,
  resolveAliyunConfigFor,
  resolveAliyunKeyState,
  resolveConfiguredAliyunRegion,
  resolveOpenAiCompatibleConfigFor,
  storeAliyunKey,
  storeOpenAiCompatibleKey,
  type StoredProviderConfig,
} from './settings.js'

/** 百炼服务商状态响应视图。 */
export interface AliyunProviderState {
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

/** OpenAI 兼容服务商状态响应视图。 */
export interface OpenAiCompatibleProviderState {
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

/** HTTP 字符串控制字符校验正则。 */
export const OPENAI_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u
/** OpenAI 兼容模型与音色字段最大长度。 */
export const MAX_OPENAI_MODEL_OR_VOICE_LENGTH = 128

/** 路由层用于中断并返回结构化 HTTP 状态体控制流异常。 */
export class RouteAbort extends Error {
  constructor(readonly status: number, readonly body: Record<string, unknown>) {
    super('voice route aborted')
  }
}

/** 抛出结构化错误并中止当前语音 HTTP 路由处理。 */
export function failRoute(status: number, error: string, extra?: Record<string, unknown>): never {
  throw new RouteAbort(status, { error, ...extra })
}

/** 以结构化连接错误中止路由响应。 */
export function failConnectionIssue(issue: LiveVoiceError): never {
  throw new RouteAbort(issue.status, liveFailureBody(liveFailureFromUnknown(issue)))
}

/** 以统一音色试听错误格式中止请求并返回 HTTP 400。 */
export function failPreview(message: string, error = 'INVALID_REQUEST', includeCode = false): never {
  throw new RouteAbort(400, { error, ...(includeCode ? { code: error } : {}), message, supported: true })
}

/** 读取并规范化试听请求中的受限字符串字段。 */
export function readPreviewBoundedString(
  fields: Record<string, unknown>,
  key: 'ttsModel' | 'ttsVoice' | 'text',
  fallback: string,
  maxLength: number,
  tooLongMessage: string,
): string {
  if (!Object.hasOwn(fields, key)) return fallback
  const value = fields[key]
  if (typeof value !== 'string' || OPENAI_CONTROL_CHAR_RE.test(value)) failPreview(`${key} must be a valid string`)
  const trimmed = value.trim()
  if (trimmed.length > maxLength) failPreview(tooLongMessage)
  return trimmed.length > 0 ? trimmed : fallback
}

interface StringSettingRule {
  readonly key: 'openaiAsrModel' | 'openaiTtsModel' | 'openaiTtsVoice' | 'ttsVoiceId' | 'customVoiceId' | 'voiceName' | 'workspaceId'
  readonly typeErr?: string
  readonly rejectControl?: boolean
  readonly maxLength?: number
  readonly tooLongAction?: 'reject' | 'slice'
  readonly clearValue?: string
  readonly pattern?: RegExp
  readonly patternErr?: string
}

const STRING_SETTING_RULES: readonly StringSettingRule[] = [
  { key: 'openaiAsrModel', rejectControl: true, maxLength: MAX_OPENAI_MODEL_OR_VOICE_LENGTH, tooLongAction: 'reject' },
  { key: 'openaiTtsModel', rejectControl: true, maxLength: MAX_OPENAI_MODEL_OR_VOICE_LENGTH, tooLongAction: 'reject' },
  { key: 'openaiTtsVoice', rejectControl: true, maxLength: MAX_OPENAI_MODEL_OR_VOICE_LENGTH, tooLongAction: 'reject' },
  { key: 'ttsVoiceId', clearValue: BUILTIN_WHALE_VOICE_ID },
  { key: 'customVoiceId' },
  { key: 'voiceName', maxLength: 40, tooLongAction: 'slice' },
  { key: 'workspaceId', pattern: /^[A-Za-z0-9-]+$/u, patternErr: 'workspaceId may contain only letters, digits, and hyphens' },
]

function applyStringSettingRule(fields: Record<string, unknown>, next: StoredProviderConfig, rule: StringSettingRule): void {
  if (!Object.hasOwn(fields, rule.key)) return
  const raw = fields[rule.key]
  if (typeof raw !== 'string' || (rule.rejectControl === true && OPENAI_CONTROL_CHAR_RE.test(raw))) {
    failRoute(400, rule.typeErr ?? (rule.rejectControl === true ? `${rule.key} must be a valid string` : `${rule.key} must be a string`))
  }
  let trimmed = raw.trim()
  if (rule.maxLength !== undefined && trimmed.length > rule.maxLength) {
    if (rule.tooLongAction === 'reject') failRoute(400, `${rule.key} is too long`)
    trimmed = trimmed.slice(0, rule.maxLength)
  }
  if (trimmed.length === 0 || (rule.clearValue !== undefined && trimmed === rule.clearValue)) {
    Reflect.deleteProperty(next, rule.key); return
  }
  if (rule.pattern !== undefined && !rule.pattern.test(trimmed)) failRoute(400, rule.patternErr ?? `${rule.key} is invalid`)
  next[rule.key] = trimmed
}

function parseCustomVoicesSetting(rawVoices: unknown): StoredProviderConfig['customVoices'] {
  if (!Array.isArray(rawVoices) || rawVoices.length > 20) failRoute(400, 'customVoices must be an array of at most 20 entries')
  return rawVoices.map((entry) => {
    const item = asPlainRecord(entry)
    if (item === undefined) failRoute(400, 'customVoices entries must be objects')
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    if (id.length === 0) failRoute(400, 'customVoices id must be a non-empty string')
    const name = typeof item.name === 'string' && item.name.trim().length > 0 ? item.name.trim().slice(0, 40) : id
    const targetModel = typeof item.targetModel === 'string' && item.targetModel.trim().length > 0 ? item.targetModel.trim() : undefined
    return { id, name, ...pickDefined({ targetModel }) }
  })
}

/** Directional credential mutations committed before a downstream settings failure. */
export type VoiceCredentialChanges = {
  aliyun?: 'stored'
  openai?: 'stored' | 'deleted'
}

async function commitCredentialOp(
  webCtx: Context,
  action: () => Promise<boolean>,
  failureLog: string,
  keyChanges: Readonly<VoiceCredentialChanges> = {},
): Promise<void> {
  let ok = false
  const hasPartial = keyChanges.aliyun !== undefined || keyChanges.openai !== undefined
  const partialFlag = hasPartial ? { keyUpdated: true, keyChanges: { ...keyChanges } } : {}
  try { ok = await action() } catch (error) {
    webCtx.logger.error(failureLog, errorMessage(error))
    throw new RouteAbort(503, { error: 'credential update outcome unknown', keyUpdateUnknown: true, ...partialFlag, settingsSaved: false })
  }
  if (!ok) failRoute(503, 'credential service is unavailable', { ...partialFlag, settingsSaved: false })
}

function readEnumField<T extends string>(
  fields: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
  error: string,
): T | undefined {
  if (!Object.hasOwn(fields, key)) return undefined
  const value = fields[key]
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) failRoute(400, error)
  return value as T
}

function applyEndpointSettings(fields: Record<string, unknown>, next: StoredProviderConfig, stored: StoredProviderConfig): void {
  const explicitWorkspace = Object.hasOwn(fields, 'workspaceId')
  const explicitRegion = Object.hasOwn(fields, 'region')
  const region = readEnumField(fields, 'region', ['beijing', 'singapore'], 'region must be beijing or singapore')
  if (region !== undefined) next.region = region
  if (!Object.hasOwn(fields, 'baseUrl')) {
    const clearedWorkspace = explicitWorkspace && stored.workspaceId !== undefined && next.workspaceId === undefined
    if ((explicitRegion && next.region !== stored.region) || clearedWorkspace) delete next.baseUrl
    return
  }
  if (typeof fields.baseUrl !== 'string') failRoute(400, 'baseUrl must be a string')
  const baseUrl = parseBaseUrl(fields.baseUrl)
  if (baseUrl === undefined) failRoute(400, '地址须为阿里云北京或新加坡的 HTTPS/WSS 官方地址，不能包含凭据或非支持路径。')
  const host = new URL(baseUrl).hostname
  const match = /^([a-z0-9-]+)\.(cn-beijing|ap-southeast-1)\.maas\.aliyuncs\.com$/u.exec(host)
  if (explicitRegion && next.region !== aliyunEndpointRegion(baseUrl) && (match !== null || next.workspaceId === undefined)) {
    failConnectionIssue(voiceConnectionError('REGION_MISMATCH'))
  }
  next.baseUrl = baseUrl
  if (match) {
    if (!explicitWorkspace || next.workspaceId === undefined) next.workspaceId = match[1]
    if (!explicitRegion) next.region = match[2] === 'ap-southeast-1' ? 'singapore' : 'beijing'
  } else {
    if (!explicitWorkspace) delete next.workspaceId
    if (!explicitRegion) next.region = host === 'dashscope-intl.aliyuncs.com' ? 'singapore' : 'beijing'
  }
}

/** 统一重新抛出音色审核状态查询异常。 */
export function rethrowVoiceStatusError(error: unknown): never {
  if (error instanceof RouteAbort) throw error
  if (error instanceof LiveVoiceError && error.code !== undefined) failConnectionIssue(error)
  failRoute(502, 'voice status unavailable', { code: 'VOICE_UNAVAILABLE' })
}

function readOptionalApiKeyInput(
  fields: Record<string, unknown>,
  key: 'apiKey' | 'openaiApiKey',
  rejectControl: boolean,
): { readonly nextKey?: string; readonly clearRequested: boolean } {
  if (!Object.hasOwn(fields, key) || fields[key] === undefined) return { clearRequested: false }
  const raw = fields[key]
  if (raw === null && key === 'openaiApiKey') return { clearRequested: true }
  if (typeof raw !== 'string') failRoute(400, `${key} must be a string`)
  if (rejectControl && OPENAI_CONTROL_CHAR_RE.test(raw)) failRoute(400, `${key} contains invalid control characters`)
  const trimmed = raw.trim()
  if (trimmed.length > 8_192) failRoute(400, `${key} is too long`)
  return trimmed.length > 0 ? { nextKey: trimmed, clearRequested: false } : { clearRequested: false }
}

/** 验证、标准化并提交 PUT /live/settings 写入的提供方配置与凭据。 */
export async function applySettingsPutMutation(
  webCtx: Context,
  fields: Record<string, unknown>,
  stored: StoredProviderConfig,
): Promise<{
  readonly next: StoredProviderConfig
  readonly keyUpdated: boolean
  readonly keyChanges: Readonly<VoiceCredentialChanges>
}> {
  const next: StoredProviderConfig = { ...stored }
  const keyChanges: VoiceCredentialChanges = {}

  const transportMode = readEnumField(fields, 'transportMode', ['omni', 'asr-tts'], 'invalid transport mode')
  if (transportMode !== undefined) next.transportMode = transportMode
  if (Object.hasOwn(fields, 'speechRate')) {
    const rate = normalizeSpeechRate(fields.speechRate)
    if (rate === undefined) failRoute(400, 'speechRate must be a number between 0.75 and 1.5')
    if (rate === DEFAULT_SPEECH_RATE) delete next.speechRate
    else next.speechRate = rate
  }
  const provider = readEnumField(fields, 'provider', ['aliyun', 'openai-compatible'], 'provider must be aliyun or openai-compatible')
  if (provider !== undefined) next.provider = provider
  if (Object.hasOwn(fields, 'openaiBaseUrl')) {
    if (typeof fields.openaiBaseUrl !== 'string') failRoute(400, 'openaiBaseUrl must be a string')
    if (fields.openaiBaseUrl.trim().length === 0) delete next.openaiBaseUrl
    else {
      const parsedUrl = parseOpenAiCompatibleBaseUrl(fields.openaiBaseUrl)
      if (parsedUrl === undefined) {
        failRoute(
          400,
          'OpenAI-compatible base URL must be https:// or a local http:// loopback address without credentials, query, or fragment.',
          { code: 'INVALID_BASE_URL' },
        )
      }
      next.openaiBaseUrl = parsedUrl
    }
  }
  for (const rule of STRING_SETTING_RULES) applyStringSettingRule(fields, next, rule)
  applyEndpointSettings(fields, next, stored)
  if (Object.hasOwn(fields, 'model') && (typeof fields.model !== 'string' || fields.model.trim().length === 0)) {
    failRoute(400, 'model must be a non-empty string')
  }
  next.model = ALIYUN_DEFAULT_MODEL
  if (Object.hasOwn(fields, 'customVoices')) next.customVoices = parseCustomVoicesSetting(fields.customVoices)
  if (Object.hasOwn(fields, 'voiceId')) {
    if (typeof fields.voiceId !== 'string') failRoute(400, 'voiceId must be a string')
    const voiceId = fields.voiceId.trim()
    const ttsVoice = (next.customVoices ?? stored.customVoices ?? []).some(
      voice => voice.id === voiceId && voice.targetModel === ALIYUN_TTS_VOICE_MODEL,
    )
    if (ttsVoice) failRoute(400, 'TTS voice cannot be used by Omni')
    if (voiceId.length === 0 || voiceId === BUILTIN_WHALE_VOICE_ID) delete next.voiceId
    else next.voiceId = voiceId
  }
  if (Object.hasOwn(fields, 'customVoices')) {
    const voices = next.customVoices ?? []
    const oldIds = new Set((stored.customVoices ?? []).map(voice => voice.id))
    const nextIds = new Set(voices.map(voice => voice.id))
    if (next.voiceId !== undefined && oldIds.has(next.voiceId) && !nextIds.has(next.voiceId)) delete next.voiceId
    if (next.customVoiceId !== undefined && oldIds.has(next.customVoiceId) && !nextIds.has(next.customVoiceId)) delete next.customVoiceId
    if (
      next.ttsVoiceId !== undefined
      && !ALIYUN_TTS_SYSTEM_VOICES.some(voice => voice === next.ttsVoiceId)
      && !voices.some(voice => voice.id === next.ttsVoiceId && voice.targetModel === ALIYUN_TTS_VOICE_MODEL)
    ) delete next.ttsVoiceId
  }
  if (Object.hasOwn(fields, 'targetModel') && typeof fields.targetModel !== 'string') failRoute(400, 'targetModel must be a string')
  next.targetModel = ALIYUN_DEFAULT_MODEL
  const { nextKey: newKey } = readOptionalApiKeyInput(fields, 'apiKey', false)
  const candidateVoice = next.ttsVoiceId
  if (Object.hasOwn(fields, 'ttsVoiceId') && candidateVoice !== undefined
    && !isTtsVoiceAvailableInRegion(candidateVoice, resolveConfiguredAliyunRegion(next, resolveAliyunConfig().region))) {
    failConnectionIssue(voiceConnectionError('VOICE_UNAVAILABLE'))
  }
  if (Object.hasOwn(fields, 'ttsVoiceId') && candidateVoice !== stored.ttsVoiceId && candidateVoice
    && !ALIYUN_TTS_SYSTEM_VOICES.some(voice => voice === candidateVoice)) {
    if (!(next.customVoices ?? []).some(voice => voice.id === candidateVoice && voice.targetModel === ALIYUN_TTS_VOICE_MODEL)) {
      failRoute(400, 'TTS voice must belong to the TTS model')
    }
    try {
      const candidate = await resolveAliyunConfigFor(webCtx, process.env, next)
      if (await queryAliyunTtsVoice({ ...candidate, apiKey: newKey ?? candidate.apiKey }, candidateVoice) !== 'OK') {
        failRoute(409, 'voice is not ready', { code: 'VOICE_UNAVAILABLE' })
      }
    } catch (error) { rethrowVoiceStatusError(error) }
  }
  let clearOpenAiKey = false
  if (Object.hasOwn(fields, 'clearOpenaiApiKey')) {
    if (typeof fields.clearOpenaiApiKey !== 'boolean') failRoute(400, 'clearOpenaiApiKey must be a boolean')
    clearOpenAiKey = fields.clearOpenaiApiKey
  }
  const openAiKeyInput = readOptionalApiKeyInput(fields, 'openaiApiKey', true)
  const newOpenAiKey = openAiKeyInput.nextKey
  if (openAiKeyInput.clearRequested) clearOpenAiKey = true
  else if (newOpenAiKey !== undefined) clearOpenAiKey = false
  if (newKey !== undefined) {
    await commitCredentialOp(webCtx, () => storeAliyunKey(webCtx, newKey), '[avenlo-voice] failed to store Aliyun API key: %s', keyChanges)
    keyChanges.aliyun = 'stored'
    delete next.keyHint
  }
  if (newOpenAiKey !== undefined) {
    await commitCredentialOp(
      webCtx, () => storeOpenAiCompatibleKey(webCtx, newOpenAiKey), '[avenlo-voice] failed to store OpenAI-compatible API key: %s', keyChanges,
    )
    keyChanges.openai = 'stored'
    if (newOpenAiKey.length >= 8) next.openaiKeyHint = newOpenAiKey.slice(-4)
    else delete next.openaiKeyHint
  } else if (clearOpenAiKey) {
    await commitCredentialOp(
      webCtx, () => deleteOpenAiCompatibleKey(webCtx), '[avenlo-voice] failed to delete OpenAI-compatible API key: %s', keyChanges,
    )
    keyChanges.openai = 'deleted'
    delete next.openaiKeyHint
  }
  const keyUpdated = keyChanges.aliyun !== undefined || keyChanges.openai !== undefined
  return { next, keyUpdated, keyChanges }
}

/** 构造返回前端设置的语音配置与就绪状态响应体。 */
export function settingsBody(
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
    hasKey: isOpenAi ? (openaiProvider?.hasKey ?? false) : provider.hasKey,
    ready: isOpenAi ? (openaiProvider?.ready ?? false) : provider.ready,
    aliyunHasKey: provider.hasKey,
    aliyunReady: provider.ready,
    openaiBaseUrl: stored.openaiBaseUrl ?? '',
    openaiAsrModel: stored.openaiAsrModel ?? DEFAULT_OPENAI_ASR_MODEL,
    openaiTtsModel: stored.openaiTtsModel ?? DEFAULT_OPENAI_TTS_MODEL,
    openaiTtsVoice: stored.openaiTtsVoice ?? DEFAULT_OPENAI_TTS_VOICE,
    openaiHasKey: openaiProvider?.hasKey ?? false,
    openaiReady: openaiProvider?.ready ?? false,
    voices: provider.voices,
    omniVoices: provider.voices,
    ...pickDefined({
      errorCode: isOpenAi ? openaiProvider?.errorCode : provider.errorCode,
      aliyunErrorCode: provider.errorCode,
      openaiKeyHint: stored.openaiKeyHint,
      openaiErrorCode: openaiProvider?.errorCode,
      migrationWarning: provider.migrationWarning,
    }),
  }
}

/** 计算 OpenAI 兼容语音服务当前就绪与密钥状态。 */
export async function openAiCompatibleProviderState(ctx: Context, stored: StoredProviderConfig): Promise<OpenAiCompatibleProviderState> {
  const config = await resolveOpenAiCompatibleConfigFor(ctx, process.env, stored)
  const issue = openAiCompatibleConfigError(config)
  return {
    kind: 'openai-compatible',
    ready: issue === undefined,
    baseUrl: parseOpenAiCompatibleBaseUrl(config.baseUrl) ?? '',
    model: config.asrModel,
    asrModel: config.asrModel,
    ttsModel: config.ttsModel,
    voiceId: config.ttsVoice,
    hasKey: Boolean(config.apiKey && config.apiKey.trim().length > 0),
    voices: [],
    ...pickDefined({ error: issue?.message, errorCode: issue?.code }),
  }
}

/** 计算阿里云实时语音服务当前区域、工作区与配置校验状态。 */
export async function aliyunProviderState(
  ctx: Context,
  stored: StoredProviderConfig,
  preResolved?: {
    readonly resolvedConfig?: Awaited<ReturnType<typeof resolveAliyunConfigFor>>
    readonly keyState?: Awaited<ReturnType<typeof resolveAliyunKeyState>>
  },
): Promise<AliyunProviderState> {
  const keyState = preResolved?.keyState ?? await resolveAliyunKeyState(ctx)
  const config = preResolved?.resolvedConfig ?? await resolveAliyunConfigFor(ctx, process.env, stored, keyState.apiKey ?? null)
  const usesOmni = (stored.transportMode ?? DEFAULT_LIVE_TRANSPORT) === 'omni'
  const issue = aliyunConfigError(config, usesOmni ? 'omni' : 'asr-tts')
  return {
    kind: 'aliyun',
    ready: issue === undefined,
    baseUrl: parseBaseUrl(config.baseUrl) ?? '',
    model: usesOmni ? config.model : ALIYUN_TTS_VOICE_MODEL,
    ...pickDefined({
      workspaceId: config.workspaceId,
      region: config.region,
      voiceId: config.voiceId,
      error: issue?.message,
      errorCode: issue?.code,
      migrationWarning: keyState.migrationWarning,
    }),
    hasKey: config.apiKey.length > 0,
    voices: QWEN_OMNI_VOICES.map(voice => ({ value: voice.value, label: `${voice.name}（${voice.value}）`, description: voice.description })),
  }
}
