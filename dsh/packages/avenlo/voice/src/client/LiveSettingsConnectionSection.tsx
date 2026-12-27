import { memo, useCallback, type ChangeEvent, type ComponentProps, type ReactNode, type RefObject } from 'react'
import {
  Button,
  Input,
  SegmentedControl,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  SelectMenu,
  isPlainRecord,
  pickDefined,
  type SelectMenuOption,
} from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import {
  ALIYUN_BEIJING_BASE_URL,
  ALIYUN_SINGAPORE_BASE_URL,
  type AliyunRegion,
} from '../aliyun/voices-catalog.js'
import { LIVE_SETTINGS_ROUTE } from '../ids.js'
import {
  isLiveClientErrorCode,
  isLiveConnectionCode,
  isVoiceProviderKind,
  type LiveConnectionCode,
  type VoiceProviderKind,
} from '../kinds.js'
import { fetchWithTimeout as sharedFetchWithTimeout, logAudioFallback } from './audio-utils.js'
import { formatFriendlyLiveError } from './live-error.js'
import {
  LiveLocalDiscoveryBox,
  type LocalVoiceDiscoveryCandidate,
  type LocalVoiceDiscoveryCapabilityTag,
} from './LiveLocalDiscoveryBox.js'
import css from './LiveSettings.module.css'

/** 本地化文案翻译函数类型。 */
export type VoiceTranslateFn = PropsLocale<'liveVoice'>['t']

/** 阿里云百炼接入地域枚举。 */
export type { AliyunRegion }
/** 实时语音传输链路模式。 */
export type TransportMode = 'omni' | 'asr-tts'
/** CosyVoice 自定义音色审核状态。 */
export type TtsReviewStatus = 'OK' | 'DEPLOYING' | 'UNDEPLOYED' | 'UNKNOWN'
/** CosyVoice 声音工坊抽屉页签。 */
export type StudioTab = 'clone' | 'design'

/** 阿里云 CosyVoice v3 Flash 音色目标模型标识。 */
export const ALIYUN_TTS_MODEL = 'cosyvoice-v3-flash'
/** 旧版 TTS 模型标识，用于从 Omni 自定义列表中过滤。 */
export const LEGACY_TTS_MODEL = 'qwen-audio-3.1-tts-flash'
/** 阿里云北京地域默认 API 基址。 */
export const BEIJING_BASE_URL = ALIYUN_BEIJING_BASE_URL
/** 阿里云新加坡地域默认 API 基址。 */
export const SINGAPORE_BASE_URL = ALIYUN_SINGAPORE_BASE_URL
/** 声音设计自定义前缀正则约束（最多 10 位字母或数字）。 */
export const DESIGN_PREFIX_PATTERN = /^[A-Za-z0-9]{0,10}$/u
/** 设置读写及状态查询请求的超时时间（毫秒）。 */
export const SETTINGS_HTTP_TIMEOUT_MS = 15_000
/** 音色复刻与设计请求的超时时间（毫秒）。 */
export const VOICE_ENROLL_TIMEOUT_MS = 60_000

/** 已保存或待同步的自定义音色条目。 */
export interface CustomVoiceEntry {
  id: string
  name: string
  targetModel?: string
  status?: string
}

/** 内置鲸鱼娘云端 CosyVoice 复刻状态。 */
export type BuiltinWhaleTtsState = 'unconfigured' | 'idle' | 'deploying' | 'ready' | 'failed'

/** 从服务端读取并归一化的实时语音提供方配置快照。 */
export interface LiveProviderSettings {
  provider: VoiceProviderKind
  region?: AliyunRegion
  baseUrl: string
  transportMode?: TransportMode
  ttsVoiceId?: string
  speechRate?: number
  voiceId: string
  customVoiceId: string
  voiceName: string
  customVoices?: CustomVoiceEntry[]
  builtinWhaleTtsBound?: boolean
  builtinWhaleTtsState?: BuiltinWhaleTtsState
  workspaceId: string
  hasKey: boolean
  ready?: boolean
  errorCode?: LiveConnectionCode
  keyHint?: string
  aliyunHasKey?: boolean
  aliyunReady?: boolean
  aliyunErrorCode?: LiveConnectionCode
  openaiBaseUrl?: string
  openaiAsrModel?: string
  openaiTtsModel?: string
  openaiTtsVoice?: string
  openaiHasKey?: boolean
  openaiReady?: boolean
  openaiKeyHint?: string
  openaiErrorCode?: LiveConnectionCode
  migrationWarning?: string
}

/** 从本机环回语音发现接口解析出的可点击候选服务条目。 */
export type { LocalVoiceDiscoveryCandidate, LocalVoiceDiscoveryCapabilityTag }

function optString(raw: Record<string, unknown>, key: string): string | undefined {
  const val = raw[key]
  return typeof val === 'string' ? val : undefined
}

function optTrimmed(raw: Record<string, unknown>, key: string): string | undefined {
  const val = optString(raw, key)?.trim()
  return val !== undefined && val.length > 0 ? val : undefined
}

function optBoolean(raw: Record<string, unknown>, key: string): boolean | undefined {
  const val = raw[key]
  return typeof val === 'boolean' ? val : undefined
}

function parseStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const items: string[] = []
  for (const entry of raw) {
    if (typeof entry !== 'string') continue
    const trimmed = entry.trim()
    if (trimmed.length > 0 && !items.includes(trimmed)) items.push(trimmed)
  }
  return items
}

function parseCapabilityTags(raw: unknown): LocalVoiceDiscoveryCapabilityTag[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const tags: LocalVoiceDiscoveryCapabilityTag[] = []
  for (const entry of raw) {
    if (typeof entry !== 'string') continue
    if ((entry === 'fast-local-asr' || entry === 'natural-local-tts') && !tags.includes(entry)) tags.push(entry)
  }
  return tags.length > 0 ? tags : undefined
}

/**
 * 解析本机语音服务发现响应中的候选列表，过滤非法条目并保留推荐模型与能力标签字段。
 * @param raw - 服务端 `/local-discovery` 返回的 JSON 根对象。
 * @returns 归一化后的候选本机语音服务数组；结构无效时返回 `undefined`。
 */
export function parseLocalVoiceCandidates(raw: Record<string, unknown> | undefined): LocalVoiceDiscoveryCandidate[] | undefined {
  if (raw === undefined || !Array.isArray(raw.candidates)) return undefined
  const seen = new Set<string>()
  const result: LocalVoiceDiscoveryCandidate[] = []
  for (const item of raw.candidates) {
    if (!isPlainRecord(item)) continue
    const baseUrl = optTrimmed(item, 'baseUrl') ?? ''
    if (baseUrl.length === 0 || !isClientLoopbackUrl(baseUrl) || seen.has(baseUrl)) continue
    seen.add(baseUrl)
    const label = optTrimmed(item, 'label') ?? baseUrl
    const asrModels = parseStringList(item.asrModels)
    const ttsModels = parseStringList(item.ttsModels)
    result.push({
      baseUrl,
      label,
      asrModels,
      ttsModels,
      ...pickDefined({
        recommendedAsrModel: optTrimmed(item, 'recommendedAsrModel') ?? asrModels.at(0),
        recommendedTtsModel: optTrimmed(item, 'recommendedTtsModel') ?? ttsModels.at(0),
        capabilityTags: parseCapabilityTags(item.capabilityTags),
      }),
    })
  }
  return result
}

/** 表示服务端已提交但后续配置落盘失败时的凭据变更方向。 */
export interface ProviderKeyChanges {
  readonly aliyun?: 'stored'
  readonly openai?: 'stored' | 'deleted'
}

/** 表示提供方设置保存或读取返回非 2xx 响应的错误。 */
export class ProviderSettingsError extends Error {
  constructor(
    message: string,
    readonly keyUpdated: boolean,
    readonly keyUpdateUnknown: boolean,
    readonly status: number,
    readonly code?: LiveConnectionCode,
    readonly keyChanges: ProviderKeyChanges = {},
  ) {
    super(message)
  }
}

/** 表示服务端返回无法解析为 JSON 对象的设置响应。 */
export class InvalidSettingsResponseError extends Error {}

/** 表示设置相关网络请求超时。 */
export class SettingsTimeoutError extends Error {}

/**
 * 释放并清空暂存的 ObjectURL ref。
 * @param ref - 持有当前 Blob URL 的引用对象。
 */
export function revokeObjectUrlRef(ref: { current: string | undefined }): void {
  if (ref.current !== undefined) {
    URL.revokeObjectURL(ref.current)
    ref.current = undefined
  }
}

/**
 * 根据设置快照推断当前生效的阿里云地域。
 * @param settings - 提供方设置对象。
 * @returns 推断得到的地域（`'beijing'` 或 `'singapore'`）。
 */
export function inferRegion(settings: LiveProviderSettings): AliyunRegion {
  if (settings.region === 'singapore') return 'singapore'
  if (settings.region === 'beijing') return 'beijing'
  if (/intl|ap-southeast-1/iu.test(settings.baseUrl)) return 'singapore'
  return 'beijing'
}

/**
 * 归一化服务端返回的自定义 TTS 音色审核状态。
 * @param raw - 原始状态字段。
 * @returns 标准化的审核状态枚举值。
 */
export function normalizeReviewStatus(raw: unknown): TtsReviewStatus {
  if (raw === 'OK' || raw === 'DEPLOYING' || raw === 'UNDEPLOYED') return raw
  return 'UNKNOWN'
}

/**
 * 安全解析 JSON 字符串为键值对象。
 * @param text - 原始响应文本。
 * @returns 非 null 对象记录；解析失败或非对象时返回 `undefined`。
 */
export function parseJsonRecord(text: string): Record<string, unknown> | undefined {
  if (text.length === 0) return undefined
  try {
    const parsed: unknown = JSON.parse(text)
    return isPlainRecord(parsed) ? parsed : undefined
  } catch (error) {
    if (!(error instanceof SyntaxError)) logAudioFallback('parseJsonRecord fallback', error)
    return undefined
  }
}

/**
 * 读取本地化文案并插值命名占位符。
 * @param t - 槽位注入的翻译函数。
 * @param key - 本地化键名。
 * @param params - 可选占位符键值表。
 * @returns 完成插值后的本地化文本。
 */
export function formatMessage(
  t: VoiceTranslateFn,
  key: Parameters<VoiceTranslateFn>[0],
  params?: Record<string, string | number>,
): string {
  const raw = params === undefined ? t(key) : t(key, params)
  if (params === undefined) return raw
  let result = raw
  for (const [paramKey, paramVal] of Object.entries(params)) {
    result = result.replaceAll(`{${paramKey}}`, String(paramVal))
  }
  return result
}

/**
 * 发起带独立超时与组件卸载信号关联的 `fetch` 请求。
 * @param url - 请求路径。
 * @param init - 可选 fetch 配置。
 * @param timeoutMs - 超时时间（毫秒）。
 * @param unmountSignal - 组件卸载时触发的中止信号。
 * @returns 底层 `Response` 对象。
 */
export function fetchWithTimeout(
  url: string,
  init: RequestInit | undefined,
  timeoutMs: number,
  unmountSignal?: AbortSignal,
): Promise<Response> {
  return sharedFetchWithTimeout(url, init, {
    timeoutMs,
    ...(unmountSignal === undefined ? {} : { secondarySignal: unmountSignal }),
    createTimeoutError: () => new SettingsTimeoutError('Settings request timed out'),
  })
}

function ttsReviewCacheKey(settings: LiveProviderSettings): string {
  return `avenlo:tts-review:${JSON.stringify([settings.baseUrl, settings.region, settings.workspaceId])}`
}

/**
 * 从 `localStorage` 读取当前连接维度的已核验 TTS 音色状态缓存。
 * @param settings - 提供方设置快照。
 * @returns 按音色 ID 索引的缓存状态表。
 */
export function readTtsReviewCache(settings: LiveProviderSettings): Record<string, TtsReviewStatus> {
  try {
    const raw = window.localStorage.getItem(ttsReviewCacheKey(settings))
    const values = raw === null ? undefined : parseJsonRecord(raw)
    if (values === undefined) return {}
    return Object.fromEntries((settings.customVoices ?? [])
      .filter(voice => voice.targetModel === ALIYUN_TTS_MODEL && values[voice.id] === 'OK')
      .map(voice => [voice.id, 'OK']))
  } catch (error) {
    logAudioFallback('readTtsReviewCache storage fallback', error)
    return {}
  }
}

/**
 * 将当前连接维度已通过审核的 TTS 音色状态写入 `localStorage`。
 * @param settings - 提供方设置快照。
 * @param statuses - 待持久化的状态表。
 */
export function writeTtsReviewCache(
  settings: LiveProviderSettings,
  statuses: Readonly<Record<string, TtsReviewStatus>>,
): void {
  try {
    const approved = (settings.customVoices ?? [])
      .filter(voice => voice.targetModel === ALIYUN_TTS_MODEL && statuses[voice.id] === 'OK')
      .map(voice => [voice.id, 'OK'])
    window.localStorage.setItem(ttsReviewCacheKey(settings), JSON.stringify(Object.fromEntries(approved)))
  } catch (error) {
    logAudioFallback('writeTtsReviewCache storage fallback', error)
  }
}

function parseCustomVoiceEntries(raw: unknown): CustomVoiceEntry[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const entries: CustomVoiceEntry[] = []
  for (const item of raw) {
    if (!isPlainRecord(item)) continue
    const id = optString(item, 'id') ?? ''
    if (!id) continue
    entries.push({
      id,
      name: optString(item, 'name') ?? '',
      ...pickDefined({
        targetModel: optString(item, 'targetModel'),
        status: optString(item, 'status'),
      }),
    })
  }
  return entries
}

function parseBuiltinWhaleTtsState(raw: unknown): BuiltinWhaleTtsState | undefined {
  return raw === 'unconfigured' || raw === 'idle' || raw === 'deploying' || raw === 'ready' || raw === 'failed'
    ? raw
    : undefined
}

function toLiveProviderSettings(raw: Record<string, unknown>): LiveProviderSettings {
  const region: AliyunRegion | undefined =
    raw.region === 'beijing' || raw.region === 'singapore' ? raw.region : undefined
  const transportMode: TransportMode | undefined =
    raw.transportMode === 'omni' || raw.transportMode === 'asr-tts' ? raw.transportMode : undefined
  return {
    provider: isVoiceProviderKind(raw.provider) ? raw.provider : 'aliyun',
    baseUrl: optString(raw, 'baseUrl') ?? '',
    voiceId: optString(raw, 'voiceId') ?? '',
    customVoiceId: optString(raw, 'customVoiceId') ?? '',
    voiceName: optString(raw, 'voiceName') ?? '',
    workspaceId: optString(raw, 'workspaceId') ?? '',
    hasKey: raw.hasKey === true,
    ...pickDefined({
      region,
      transportMode,
      ttsVoiceId: optString(raw, 'ttsVoiceId'),
      speechRate: typeof raw.speechRate === 'number' && Number.isFinite(raw.speechRate) ? raw.speechRate : undefined,
      customVoices: parseCustomVoiceEntries(raw.customVoices),
      builtinWhaleTtsBound: optBoolean(raw, 'builtinWhaleTtsBound'),
      builtinWhaleTtsState: parseBuiltinWhaleTtsState(raw.builtinWhaleTtsState),
      ready: optBoolean(raw, 'ready'),
      errorCode: isLiveConnectionCode(raw.errorCode) ? raw.errorCode : undefined,
      keyHint: optString(raw, 'keyHint'),
      aliyunHasKey: optBoolean(raw, 'aliyunHasKey'),
      aliyunReady: optBoolean(raw, 'aliyunReady'),
      aliyunErrorCode: isLiveConnectionCode(raw.aliyunErrorCode) ? raw.aliyunErrorCode : undefined,
      openaiBaseUrl: optString(raw, 'openaiBaseUrl'),
      openaiAsrModel: optString(raw, 'openaiAsrModel'),
      openaiTtsModel: optString(raw, 'openaiTtsModel'),
      openaiTtsVoice: optString(raw, 'openaiTtsVoice'),
      openaiHasKey: optBoolean(raw, 'openaiHasKey'),
      openaiReady: optBoolean(raw, 'openaiReady'),
      openaiKeyHint: optString(raw, 'openaiKeyHint'),
      openaiErrorCode: isLiveConnectionCode(raw.openaiErrorCode) ? raw.openaiErrorCode : undefined,
      migrationWarning: optString(raw, 'migrationWarning'),
    }),
  }
}

/**
 * 请求服务端实时语音设置接口并校验返回结构。
 * @param init - 可选 fetch 请求参数。
 * @param unmountSignal - 组件卸载取消信号。
 * @returns 归一化后的提供方设置快照。
 */
export async function providerSettingsRequest(
  init?: RequestInit,
  unmountSignal?: AbortSignal,
): Promise<LiveProviderSettings> {
  const response = await fetchWithTimeout(LIVE_SETTINGS_ROUTE, init, SETTINGS_HTTP_TIMEOUT_MS, unmountSignal)
  const text = await response.text()
  const parsed = parseJsonRecord(text)
  if (!response.ok) {
    const message = typeof parsed?.error === 'string' ? parsed.error : ''
    const keyUpdated = parsed?.keyUpdated === true
    const keyUpdateUnknown = parsed?.keyUpdateUnknown === true
    const rawChanges = parsed?.keyChanges
    const parsedChanges: { aliyun?: 'stored'; openai?: 'stored' | 'deleted' } = {}
    if (typeof rawChanges === 'object' && rawChanges !== null && !Array.isArray(rawChanges)) {
      const record = rawChanges as Record<string, unknown>
      if (record.aliyun === 'stored') parsedChanges.aliyun = 'stored'
      if (record.openai === 'stored' || record.openai === 'deleted') parsedChanges.openai = record.openai
    }
    throw new ProviderSettingsError(message, keyUpdated, keyUpdateUnknown, response.status,
      isLiveConnectionCode(parsed?.code) ? parsed.code : undefined, parsedChanges)
  }
  if (parsed === undefined) {
    throw new InvalidSettingsResponseError()
  }
  return toLiveProviderSettings(parsed)
}

/**
 * 将未知错误值提取为可读字符串。
 * @param error - 捕获到的异常值。
 * @returns 错误消息文本。
 */
export function errorText(error: unknown, fallback = ''): string {
  return formatFriendlyLiveError(error, fallback)
}

/** 将连接校验错误码按当前语音提供方映射为本地化提示文案。 */
export function localizeConnectionError(
  t: VoiceTranslateFn,
  code: unknown,
  provider?: VoiceProviderKind,
): string | undefined {
  if (!isLiveClientErrorCode(code)) return undefined
  if (provider === 'openai-compatible') {
    if (code === 'API_KEY_REQUIRED') return t('settings.openai.errorApiKeyRequired')
    if (code === 'INVALID_BASE_URL') return t('settings.openai.errorInvalidBaseUrl')
    if (code === 'API_KEY_INVALID') return t('settings.openai.errorApiKeyInvalid')
  }
  return t(`connection.error.${code}`)
}

/** 语音设置表单单行输入域（标签 + Input + 可选提示或校验错文案）。 */
export function VoiceTextField(props: {
  readonly id: string
  readonly label: string
  readonly hint?: string | undefined
  readonly error?: string | undefined
  readonly inputRef?: RefObject<HTMLInputElement | null>
  readonly value: string
  readonly onValueChange: (next: string) => void
} & Omit<ComponentProps<typeof Input>, 'id' | 'aria-label' | 'value' | 'onChange' | 'ref'>) {
  const { id, label, hint, error, inputRef, value, onValueChange, ...inputProps } = props
  const handleChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    onValueChange(event.target.value)
  }, [onValueChange])
  return (
    <div className={css.field}>
      <label htmlFor={id} className={css.fieldLabel}>{label}</label>
      <Input
        ref={inputRef}
        id={id}
        aria-label={label}
        value={value}
        onChange={handleChange}
        {...inputProps}
      />
      {error !== undefined && error.length > 0
        ? <p className={css.fieldErrorHint} role="alert">{error}</p>
        : hint !== undefined && hint.length > 0 && <p className={css.fieldHint}>{hint}</p>}
    </div>
  )
}

/** 语音设置区块内共用的状态提示条与告警横幅。 */
export function VoiceFeedback(props: {
  readonly notice?: string | undefined
  readonly error?: string | undefined
  readonly wrappedNotice?: boolean
  readonly errorAction?: ReactNode
}) {
  const hasNotice = props.notice !== undefined && props.notice.length > 0
  const hasError = props.error !== undefined && props.error.length > 0
  return (
    <>
      {hasNotice && (props.wrappedNotice === true ? (
        <div className={css.ttsFeedback}>
          <span className={css.statusText} role="status">{props.notice}</span>
        </div>
      ) : (
        <span className={css.statusText} role="status">{props.notice}</span>
      ))}
      {hasError && (props.errorAction !== undefined ? (
        <div className={css.formErrorRow} role="alert">
          <span>{props.error}</span>
          {props.errorAction}
        </div>
      ) : (
        <div className={css.formError} role="alert">{props.error}</div>
      ))}
    </>
  )
}

/** `LiveTransportModeControl` 组件入参。 */
export interface LiveTransportModeControlProps {
  readonly t: VoiceTranslateFn
  readonly transportMode: TransportMode
  readonly disabled?: boolean
  readonly onSelectTransportMode: (next: TransportMode) => void
}

/**
 * 渲染实时语音传输路径（Omni 对话 vs. 流式 ASR+TTS）切换分段控件。
 * @param props - 本地化函数、当前传输模式与切换回调。
 * @returns 传输模式配置块。
 */
export const LiveTransportModeControl = memo(function LiveTransportModeControl(props: LiveTransportModeControlProps) {
  const locked = props.disabled === true
  return (
    <div className={css.subBlock}>
      <SegmentedControl
        id="live-transport-mode"
        className={css.transportControl}
        label={props.t('settings.tts.path')}
        value={props.transportMode}
        onChange={props.onSelectTransportMode}
        options={[
          { value: 'omni', label: props.t('settings.tts.omni'), disabled: locked },
          { value: 'asr-tts', label: props.t('settings.tts.separate'), disabled: locked },
        ]}
      />
      <p className={css.fieldHint}>
        {props.t(props.transportMode === 'asr-tts' ? 'settings.tts.separateHint' : 'settings.tts.omniHint')}
      </p>
    </div>
  )
})

function isClientLoopbackUrl(raw: string): boolean {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return false
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    const host = parsed.hostname.toLowerCase()
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]'
  } catch (error) {
    if (!(error instanceof TypeError)) logAudioFallback('isClientLoopbackUrl parse fallback', error)
    return false
  }
}

/** `LiveSettingsConnectionSection` 组件入参。 */
export interface LiveSettingsConnectionSectionProps {
  readonly t: VoiceTranslateFn
  readonly provider: VoiceProviderKind
  readonly loading?: boolean
  readonly disabled?: boolean
  readonly keyState: string
  readonly hasKey: boolean
  readonly keyHint?: string | undefined
  readonly region: AliyunRegion
  readonly workspaceId: string
  readonly baseUrl: string
  readonly apiKey: string
  readonly openaiBaseUrl: string
  readonly openaiAsrModel: string
  readonly openaiTtsModel: string
  readonly openaiTtsVoice: string
  readonly openaiApiKey: string
  readonly openaiHasKey: boolean
  readonly openaiKeyHint?: string | undefined
  readonly apiKeyInputRef?: RefObject<HTMLInputElement | null>
  readonly providerError: string
  readonly providerNotice: string
  readonly dirty?: boolean
  readonly savingProvider: boolean
  readonly testingOpenaiPreview?: boolean
  readonly openaiPreviewBadge?: string
  readonly scanningLocalVoice?: boolean
  readonly includeOnnxPresets?: boolean
  readonly localVoiceCandidates?: readonly LocalVoiceDiscoveryCandidate[]
  readonly localVoiceScanDone?: boolean
  readonly localVoiceScanError?: string
  readonly onIncludeOnnxPresetsChange?: (next: boolean) => void
  readonly onProviderChange: (next: VoiceProviderKind) => void
  readonly onRegionChange: (next: string) => void
  readonly onWorkspaceIdChange: (next: string) => void
  readonly onBaseUrlChange: (next: string) => void
  readonly onApiKeyChange: (next: string) => void
  readonly onOpenaiBaseUrlChange: (next: string) => void
  readonly onOpenaiAsrModelChange: (next: string) => void
  readonly onOpenaiTtsModelChange: (next: string) => void
  readonly onOpenaiTtsVoiceChange: (next: string) => void
  readonly onOpenaiApiKeyChange: (next: string) => void
  readonly onScanLocalVoice?: () => void
  readonly onApplyLocalVoiceCandidate?: (candidate: LocalVoiceDiscoveryCandidate) => void
  readonly onClearOpenaiApiKey?: () => void
  readonly onTestOpenaiPreview?: () => void
  readonly onSaveProvider: () => void
}

/**
 * 渲染语音服务提供方切换（阿里云百炼 / OpenAI 兼容与本机语音）、连接参数表单与保存操作区。
 * @param props - 提供方选择、连接字段状态、校验报错及变更与保存回调。
 * @returns 语音连接配置卡片。
 */
export const LiveSettingsConnectionSection = memo(function LiveSettingsConnectionSection(props: LiveSettingsConnectionSectionProps) {
  const { t } = props
  const formatLocalDiscovery = useCallback(
    (key: Parameters<VoiceTranslateFn>[0], params?: Record<string, string | number>) => formatMessage(t, key, params),
    [t],
  )
  const locked = props.disabled === true
  const isOpenAi = props.provider === 'openai-compatible'
  const regionOptions: readonly SelectMenuOption<AliyunRegion>[] = [
    { value: 'beijing', label: props.t('settings.connection.regionBeijing') },
    { value: 'singapore', label: props.t('settings.connection.regionSingapore') },
  ]
  const trimmedKeyHint = props.keyHint?.trim() ?? ''
  const trimmedOpenaiKeyHint = props.openaiKeyHint?.trim() ?? ''
  const aliyunKeyBadgeText = props.keyState.length > 0 && props.hasKey && trimmedKeyHint.length > 0
    ? formatMessage(props.t, 'settings.provider.keyConfiguredHint', { hint: trimmedKeyHint })
    : props.keyState
  const openaiLocalNoKey = !props.openaiHasKey && isClientLoopbackUrl(props.openaiBaseUrl)
  const openaiEmptyUrl = !props.openaiHasKey && props.openaiBaseUrl.trim().length === 0
  const openaiKeyBadgeText = props.openaiHasKey
    ? (trimmedOpenaiKeyHint.length > 0
      ? formatMessage(props.t, 'settings.provider.keyConfiguredHint', { hint: trimmedOpenaiKeyHint })
      : props.t('settings.provider.keyConfigured'))
    : openaiLocalNoKey
      ? props.t('settings.openai.localNoKey')
      : openaiEmptyUrl
        ? props.t('settings.openai.urlNeeded')
        : props.t('settings.provider.keyMissing')
  const keyBadgeText = isOpenAi ? openaiKeyBadgeText : aliyunKeyBadgeText
  const keyBadgePositive = isOpenAi ? (props.openaiHasKey || openaiLocalNoKey) : props.hasKey

  const advancedFields = (
    <div className={css.formGrid}>
      <div className={css.field}>
        <span id="live-connection-region-label" className={css.fieldLabel}>
          {props.t('settings.connection.region')}
        </span>
        <SelectMenu
          id="live-connection-region"
          ariaLabelledBy="live-connection-region-label"
          value={props.region}
          options={regionOptions}
          disabled={locked}
          onChange={props.onRegionChange}
        />
      </div>
      <VoiceTextField
        id="live-connection-url"
        label={props.t('settings.tts.apiUrl')}
        hint={props.t('settings.tts.apiUrlHint')}
        type="url"
        spellCheck={false}
        disabled={locked}
        value={props.baseUrl}
        onValueChange={props.onBaseUrlChange}
      />
    </div>
  )

  return (
    <section
      className={css.section}
      data-voice-card="connection"
      data-connection-dirty={props.dirty === true ? 'true' : undefined}
      aria-busy={props.loading === true ? 'true' : undefined}
    >
      <div className={css.sectionHead}>
        <div className={css.sectionHeading}>
          <div className={css.sectionTitle}>
            {props.t('settings.connection.title')}
          </div>
        </div>
        {props.loading !== true && keyBadgeText.length > 0 && (
          <span
            className={css.badge}
            data-tone={keyBadgePositive ? 'success' : 'neutral'}
            role="status"
          >
            {keyBadgeText}
          </span>
        )}
      </div>

      {props.loading === true ? (
        <div className={css.skeletonBlock} aria-hidden="true" />
      ) : (
        <>
          <div className={css.subBlock}>
            <SegmentedControl
              id="live-voice-provider"
              className={css.transportControl}
              label={props.t('settings.provider.kind')}
              value={props.provider}
              onChange={props.onProviderChange}
              options={[
                { value: 'aliyun', label: props.t('settings.provider.aliyunShort'), disabled: locked },
                { value: 'openai-compatible', label: props.t('settings.provider.openaiCompatible'), disabled: locked },
              ]}
            />
          </div>

          {isOpenAi ? (
            <>
              <div className={css.formGrid}>
                <VoiceTextField
                  id="live-openai-base-url"
                  label={props.t('settings.openai.baseUrl')}
                  hint={props.t('settings.openai.baseUrlHint')}
                  type="url"
                  placeholder={props.t('settings.openai.baseUrlPlaceholder')}
                  spellCheck={false}
                  disabled={locked}
                  value={props.openaiBaseUrl}
                  onValueChange={props.onOpenaiBaseUrlChange}
                />
                <VoiceTextField
                  inputRef={props.apiKeyInputRef}
                  id="live-openai-api-key"
                  label={props.t('settings.openai.apiKey')}
                  hint={props.t('settings.openai.apiKeyHint')}
                  autoComplete="new-password"
                  placeholder={props.t(props.openaiHasKey ? 'settings.openai.apiKeyPlaceholderSaved' : 'settings.openai.apiKeyPlaceholder')}
                  type="password"
                  disabled={locked}
                  value={props.openaiApiKey}
                  onValueChange={props.onOpenaiApiKeyChange}
                />
              </div>

              <details className={css.studioDrawer}>
                <summary>{props.t('settings.openai.advanced')}</summary>
                <div className={css.formGridThree}>
                  <VoiceTextField
                    id="live-openai-asr-model"
                    label={props.t('settings.openai.asrModel')}
                    placeholder={props.t('settings.openai.asrModelPlaceholder')}
                    spellCheck={false}
                    disabled={locked}
                    value={props.openaiAsrModel}
                    onValueChange={props.onOpenaiAsrModelChange}
                  />
                  <VoiceTextField
                    id="live-openai-tts-model"
                    label={props.t('settings.openai.ttsModel')}
                    placeholder={props.t('settings.openai.ttsModelPlaceholder')}
                    spellCheck={false}
                    disabled={locked}
                    value={props.openaiTtsModel}
                    onValueChange={props.onOpenaiTtsModelChange}
                  />
                  <VoiceTextField
                    id="live-openai-tts-voice"
                    label={props.t('settings.openai.ttsVoice')}
                    placeholder={props.t('settings.openai.ttsVoicePlaceholder')}
                    spellCheck={false}
                    disabled={locked}
                    value={props.openaiTtsVoice}
                    onValueChange={props.onOpenaiTtsVoiceChange}
                  />
                </div>
                <div className={css.actionRow}>
                  <p className={css.fieldHint}>{props.t('settings.openai.ttsVoiceHint')}</p>
                  {props.onTestOpenaiPreview !== undefined && (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={locked || props.savingProvider || props.testingOpenaiPreview === true}
                      onClick={props.onTestOpenaiPreview}
                    >
                      {props.t(props.testingOpenaiPreview === true ? 'settings.openai.testingPreview' : 'settings.openai.testPreview')}
                    </Button>
                  )}
                </div>
              </details>

              {props.onScanLocalVoice !== undefined && (
                <LiveLocalDiscoveryBox
                  locked={locked}
                  scanning={props.scanningLocalVoice === true}
                  includeOnnxPresets={props.includeOnnxPresets === true}
                  {...pickDefined({
                    onIncludeOnnxPresetsChange: props.onIncludeOnnxPresetsChange,
                    scanError: props.localVoiceScanError,
                    onApplyCandidate: props.onApplyLocalVoiceCandidate,
                  })}
                  scanDone={props.localVoiceScanDone === true}
                  candidates={props.localVoiceCandidates ?? []}
                  selectedBaseUrl={props.openaiBaseUrl}
                  onScan={props.onScanLocalVoice}
                  t={props.t}
                  format={formatLocalDiscovery}
                />
              )}
            </>
          ) : (
            <>
              <div className={css.formGrid}>
                <VoiceTextField
                  id="live-connection-workspace"
                  label={props.t('settings.connection.workspace')}
                  hint={props.t('settings.connection.workspaceHint')}
                  placeholder={props.t('settings.connection.workspacePlaceholder')}
                  spellCheck={false}
                  disabled={locked}
                  value={props.workspaceId}
                  onValueChange={props.onWorkspaceIdChange}
                />
                <VoiceTextField
                  inputRef={props.apiKeyInputRef}
                  id="live-connection-key"
                  label={props.t('settings.provider.apiKey')}
                  autoComplete="new-password"
                  placeholder={props.t(props.hasKey ? 'settings.connection.placeholder' : 'settings.connection.placeholderEmpty')}
                  type="password"
                  disabled={locked}
                  value={props.apiKey}
                  onValueChange={props.onApiKeyChange}
                />
              </div>
              <details className={css.studioDrawer}>
                <summary>{props.t('settings.provider.advanced')}</summary>
                {advancedFields}
              </details>
            </>
          )}

          <VoiceFeedback error={props.providerError} />

          <div className={css.actionRow}>
            <Button
              variant="primary"
              size="md"
              className={css.submitBtn}
              disabled={locked || props.savingProvider}
              onClick={props.onSaveProvider}
            >
              {props.t(props.savingProvider ? 'settings.connection.saving' : 'settings.connection.save')}
            </Button>
            {isOpenAi && props.openaiHasKey && props.onClearOpenaiApiKey !== undefined && (
              <Button
                variant="outline"
                size="md"
                disabled={locked || props.savingProvider || props.testingOpenaiPreview === true}
                onClick={props.onClearOpenaiApiKey}
              >
                {props.t('settings.openai.clearKey')}
              </Button>
            )}
            {isOpenAi && props.openaiPreviewBadge !== undefined && props.openaiPreviewBadge.length > 0 && (
              <span className={css.badge} data-tone="success" role="status">
                {props.openaiPreviewBadge}
              </span>
            )}
            {props.providerNotice.length > 0 && <span className={css.statusText} role="status">{props.providerNotice}</span>}
            {!isOpenAi && (
              <a
                className={css.inlineLink}
                href="https://bailian.console.aliyun.com"
                target="_blank"
                rel="noreferrer"
              >{props.t('settings.connection.openConsole')}</a>
            )}
          </div>
        </>
      )}
    </section>
  )
})
