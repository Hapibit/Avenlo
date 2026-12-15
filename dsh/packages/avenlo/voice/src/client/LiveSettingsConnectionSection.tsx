import { useState, type RefObject } from 'react'
import {
  Button,
  IconChevronDownOutlineRegular,
  Input,
  Menu,
  SegmentedControl,
  type MenuItem,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { LIVE_SETTINGS_ROUTE } from '../ids.js'
import {
  isLiveConnectionCode,
  isVoiceProviderKind,
  type LiveConnectionCode,
  type VoiceProviderKind,
} from '../kinds.js'
import css from './LiveSettings.module.css'

/** 本地化文案翻译函数类型。 */
export type VoiceTranslateFn = PropsLocale<'liveVoice'>['t']

/** 阿里云百炼接入地域枚举。 */
export type AliyunRegion = 'beijing' | 'singapore'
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
export const BEIJING_BASE_URL = 'https://dashscope.aliyuncs.com'
/** 阿里云新加坡地域默认 API 基址。 */
export const SINGAPORE_BASE_URL = 'https://dashscope-intl.aliyuncs.com'
/** 声音设计自定义前缀正则约束（最多 10 位字母或数字）。 */
export const DESIGN_PREFIX_PATTERN = /^[A-Za-z0-9]{0,10}$/u
/** 设置读写及状态查询请求的超时时间（毫秒）。 */
export const SETTINGS_HTTP_TIMEOUT_MS = 15_000
/** 音色复刻与设计请求的超时时间（毫秒）。 */
export const VOICE_ENROLL_TIMEOUT_MS = 60_000
/** 音色试听请求超时时间（毫秒）。 */
export const VOICE_PREVIEW_TIMEOUT_MS = 30_000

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

/** 地域或通用单选下拉项结构。 */
export interface VoiceSelectOption {
  id: string
  label: string
  disabled?: boolean
}

/** 从本机环回语音发现接口解析出的可点击候选服务条目。 */
export interface LocalVoiceDiscoveryCandidate {
  readonly baseUrl: string
  readonly label: string
  readonly asrModels: readonly string[]
  readonly ttsModels: readonly string[]
  readonly recommendedAsrModel?: string
  readonly recommendedTtsModel?: string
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

/**
 * 解析本机语音服务发现响应中的候选列表，过滤非法条目并保留推荐模型字段。
 * @param raw - 服务端 `/local-discovery` 返回的 JSON 根对象。
 * @returns 归一化后的候选本机语音服务数组；结构无效时返回 `undefined`。
 */
export function parseLocalVoiceCandidates(raw: Record<string, unknown> | undefined): LocalVoiceDiscoveryCandidate[] | undefined {
  if (raw === undefined || !Array.isArray(raw.candidates)) return undefined
  const seen = new Set<string>()
  const result: LocalVoiceDiscoveryCandidate[] = []
  for (const item of raw.candidates) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
    const candidate = item as Record<string, unknown>
    const baseUrl = typeof candidate.baseUrl === 'string' ? candidate.baseUrl.trim() : ''
    if (baseUrl.length === 0 || !isClientLoopbackUrl(baseUrl) || seen.has(baseUrl)) continue
    seen.add(baseUrl)
    const label = typeof candidate.label === 'string' && candidate.label.trim().length > 0
      ? candidate.label.trim()
      : baseUrl
    const asrModels = parseStringList(candidate.asrModels)
    const ttsModels = parseStringList(candidate.ttsModels)
    const recommendedAsrModel = typeof candidate.recommendedAsrModel === 'string' && candidate.recommendedAsrModel.trim().length > 0
      ? candidate.recommendedAsrModel.trim()
      : asrModels.at(0)
    const recommendedTtsModel = typeof candidate.recommendedTtsModel === 'string' && candidate.recommendedTtsModel.trim().length > 0
      ? candidate.recommendedTtsModel.trim()
      : ttsModels.at(0)
    result.push({
      baseUrl,
      label,
      asrModels,
      ttsModels,
      ...(recommendedAsrModel === undefined ? {} : { recommendedAsrModel }),
      ...(recommendedTtsModel === undefined ? {} : { recommendedTtsModel }),
    })
  }
  return result
}

/** 表示提供方设置保存或读取返回非 2xx 响应的错误。 */
export class ProviderSettingsError extends Error {
  constructor(
    message: string,
    readonly keyUpdated: boolean,
    readonly keyUpdateUnknown: boolean,
    readonly status: number,
    readonly code?: LiveConnectionCode,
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
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : undefined
  } catch {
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
export async function fetchWithTimeout(
  url: string,
  init: RequestInit | undefined,
  timeoutMs: number,
  unmountSignal?: AbortSignal,
): Promise<Response> {
  const abort = new AbortController()
  const state = { timedOut: false, abortedByUnmount: false }
  const callerSignal = init?.signal
  const onCallerAbort = (): void => { abort.abort() }
  const onUnmountAbort = (): void => {
    state.abortedByUnmount = true
    abort.abort()
  }
  if (callerSignal !== undefined && callerSignal !== null) {
    if (callerSignal.aborted) abort.abort()
    else callerSignal.addEventListener('abort', onCallerAbort, { once: true })
  }
  if (unmountSignal !== undefined) {
    if (unmountSignal.aborted) {
      state.abortedByUnmount = true
      abort.abort()
    } else {
      unmountSignal.addEventListener('abort', onUnmountAbort, { once: true })
    }
  }
  const timer = globalThis.setTimeout(() => {
    state.timedOut = true
    abort.abort()
  }, timeoutMs)
  try {
    return await fetch(url, { credentials: 'same-origin', ...init, signal: abort.signal })
  } catch (error) {
    if (state.timedOut && !state.abortedByUnmount) {
      throw new SettingsTimeoutError('Settings request timed out')
    }
    throw error
  } finally {
    globalThis.clearTimeout(timer)
    callerSignal?.removeEventListener('abort', onCallerAbort)
    unmountSignal?.removeEventListener('abort', onUnmountAbort)
  }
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
  } catch {
    // Blocked storage leaves the refresh button available.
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
  } catch {
    // The current settings page keeps the result when storage is unavailable.
  }
}

function parseCustomVoiceEntries(raw: unknown): CustomVoiceEntry[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const entries: CustomVoiceEntry[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue
    const candidate = item as Record<string, unknown>
    const id = typeof candidate.id === 'string' ? candidate.id : ''
    const name = typeof candidate.name === 'string' ? candidate.name : ''
    if (!id) continue
    entries.push({
      id,
      name,
      ...(typeof candidate.targetModel === 'string' ? { targetModel: candidate.targetModel } : {}),
      ...(typeof candidate.status === 'string' ? { status: candidate.status } : {}),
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
  const customVoices = parseCustomVoiceEntries(raw.customVoices)
  const whaleTtsState = parseBuiltinWhaleTtsState(raw.builtinWhaleTtsState)
  return {
    provider: isVoiceProviderKind(raw.provider) ? raw.provider : 'aliyun',
    ...(raw.region === 'beijing' || raw.region === 'singapore' ? { region: raw.region } : {}),
    baseUrl: typeof raw.baseUrl === 'string' ? raw.baseUrl : '',
    ...(raw.transportMode === 'omni' || raw.transportMode === 'asr-tts' ? { transportMode: raw.transportMode } : {}),
    ...(typeof raw.ttsVoiceId === 'string' ? { ttsVoiceId: raw.ttsVoiceId } : {}),
    ...(typeof raw.speechRate === 'number' && Number.isFinite(raw.speechRate) ? { speechRate: raw.speechRate } : {}),
    voiceId: typeof raw.voiceId === 'string' ? raw.voiceId : '',
    customVoiceId: typeof raw.customVoiceId === 'string' ? raw.customVoiceId : '',
    voiceName: typeof raw.voiceName === 'string' ? raw.voiceName : '',
    ...(customVoices === undefined ? {} : { customVoices }),
    ...(typeof raw.builtinWhaleTtsBound === 'boolean' ? { builtinWhaleTtsBound: raw.builtinWhaleTtsBound } : {}),
    ...(whaleTtsState === undefined ? {} : { builtinWhaleTtsState: whaleTtsState }),
    workspaceId: typeof raw.workspaceId === 'string' ? raw.workspaceId : '',
    hasKey: raw.hasKey === true,
    ...(typeof raw.ready === 'boolean' ? { ready: raw.ready } : {}),
    ...(isLiveConnectionCode(raw.errorCode) ? { errorCode: raw.errorCode } : {}),
    ...(typeof raw.keyHint === 'string' ? { keyHint: raw.keyHint } : {}),
    ...(typeof raw.aliyunHasKey === 'boolean' ? { aliyunHasKey: raw.aliyunHasKey } : {}),
    ...(typeof raw.aliyunReady === 'boolean' ? { aliyunReady: raw.aliyunReady } : {}),
    ...(isLiveConnectionCode(raw.aliyunErrorCode) ? { aliyunErrorCode: raw.aliyunErrorCode } : {}),
    ...(typeof raw.openaiBaseUrl === 'string' ? { openaiBaseUrl: raw.openaiBaseUrl } : {}),
    ...(typeof raw.openaiAsrModel === 'string' ? { openaiAsrModel: raw.openaiAsrModel } : {}),
    ...(typeof raw.openaiTtsModel === 'string' ? { openaiTtsModel: raw.openaiTtsModel } : {}),
    ...(typeof raw.openaiTtsVoice === 'string' ? { openaiTtsVoice: raw.openaiTtsVoice } : {}),
    ...(typeof raw.openaiHasKey === 'boolean' ? { openaiHasKey: raw.openaiHasKey } : {}),
    ...(typeof raw.openaiReady === 'boolean' ? { openaiReady: raw.openaiReady } : {}),
    ...(typeof raw.openaiKeyHint === 'string' ? { openaiKeyHint: raw.openaiKeyHint } : {}),
    ...(isLiveConnectionCode(raw.openaiErrorCode) ? { openaiErrorCode: raw.openaiErrorCode } : {}),
    ...(typeof raw.migrationWarning === 'string' ? { migrationWarning: raw.migrationWarning } : {}),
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
    throw new ProviderSettingsError(message, keyUpdated, keyUpdateUnknown, response.status,
      isLiveConnectionCode(parsed?.code) ? parsed.code : undefined)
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
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 基于 DSH Menu 原语封装的 32px 单选下拉控件，替代浏览器原生下拉框。 */
function VoiceSelectMenu(props: {
  id?: string
  labelId?: string
  label: string
  value: string
  options: readonly VoiceSelectOption[]
  onChange: (next: string) => void
  disabled?: boolean
}) {
  const [open, setOpen] = useState(false)
  const selectedOption = props.options.find(opt => opt.id === props.value)
  const selectedLabel = selectedOption ? selectedOption.label : props.value
  const items: MenuItem[] = props.options.map(opt => ({
    id: opt.id,
    label: opt.label,
    ...(opt.disabled === true ? { disabled: true } : {}),
  }))

  return (
    <Menu
      open={open}
      portal
      minWidthFromAnchor
      selection="check"
      selectedId={props.value}
      items={items}
      onSelect={(next) => {
        props.onChange(next)
        setOpen(false)
      }}
      onClose={() => { setOpen(false) }}
      className={css.selectMenuWrap}
      anchor={(
        <button
          id={props.id}
          type="button"
          aria-labelledby={props.labelId}
          aria-label={props.labelId === undefined ? props.label : undefined}
          aria-haspopup="menu"
          aria-expanded={open}
          disabled={props.disabled}
          className={css.selectMenuTrigger}
          onClick={() => { setOpen(current => !current) }}
        >
          <span className={css.selectMenuValue}>{selectedLabel}</span>
          <IconChevronDownOutlineRegular className={css.selectMenuChevron} aria-hidden="true" />
        </button>
      )}
    />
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
export function LiveTransportModeControl(props: LiveTransportModeControlProps) {
  const locked = props.disabled === true
  return (
    <div className={css.subBlock}>
      <div className={css.fieldLabelRow}>
        <span className={css.fieldLabel}>{props.t('settings.tts.path')}</span>
      </div>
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
}

function isClientLoopbackUrl(raw: string): boolean {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return false
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    const host = parsed.hostname.toLowerCase()
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]'
  } catch {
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
  readonly apiKeyInputRef?: RefObject<HTMLInputElement>
  readonly providerError: string
  readonly providerNotice: string
  readonly savingProvider: boolean
  readonly testingOpenaiPreview?: boolean
  readonly openaiPreviewBadge?: string
  readonly scanningLocalVoice?: boolean
  readonly localVoiceCandidates?: readonly LocalVoiceDiscoveryCandidate[]
  readonly localVoiceScanDone?: boolean
  readonly localVoiceScanError?: string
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
export function LiveSettingsConnectionSection(props: LiveSettingsConnectionSectionProps) {
  const locked = props.disabled === true
  const isOpenAi = props.provider === 'openai-compatible'
  const regionOptions: VoiceSelectOption[] = [
    { id: 'beijing', label: props.t('settings.connection.regionBeijing') },
    { id: 'singapore', label: props.t('settings.connection.regionSingapore') },
  ]
  const trimmedKeyHint = props.keyHint?.trim() ?? ''
  const trimmedOpenaiKeyHint = props.openaiKeyHint?.trim() ?? ''
  const aliyunKeyBadgeText = props.keyState.length > 0 && props.hasKey && trimmedKeyHint.length > 0
    ? formatMessage(props.t, 'settings.provider.keyConfiguredHint', { hint: trimmedKeyHint })
    : props.keyState
  const openaiLocalNoKey = !props.openaiHasKey && isClientLoopbackUrl(props.openaiBaseUrl)
  const openaiKeyBadgeText = props.openaiHasKey
    ? (trimmedOpenaiKeyHint.length > 0
      ? formatMessage(props.t, 'settings.provider.keyConfiguredHint', { hint: trimmedOpenaiKeyHint })
      : props.t('settings.provider.keyConfigured'))
    : openaiLocalNoKey
      ? props.t('settings.openai.localNoKey')
      : props.t('settings.provider.keyMissing')
  const keyBadgeText = isOpenAi ? openaiKeyBadgeText : aliyunKeyBadgeText
  const keyBadgePositive = isOpenAi ? (props.openaiHasKey || openaiLocalNoKey) : props.hasKey

  const advancedFields = (
    <div className={css.formGrid}>
      <div className={css.field}>
        <span id="live-connection-region-label" className={css.fieldLabel}>
          {props.t('settings.connection.region')}
        </span>
        <VoiceSelectMenu
          id="live-connection-region"
          labelId="live-connection-region-label"
          label={props.t('settings.connection.region')}
          value={props.region}
          options={regionOptions}
          disabled={locked}
          onChange={props.onRegionChange}
        />
      </div>
      <div className={css.field}>
        <label htmlFor="live-connection-url" className={css.fieldLabel}>
          {props.t('settings.tts.apiUrl')}
        </label>
        <Input
          id="live-connection-url"
          aria-label={props.t('settings.tts.apiUrl')}
          type="url"
          spellCheck={false}
          disabled={locked}
          value={props.baseUrl}
          onChange={(event) => { props.onBaseUrlChange(event.target.value) }}
        />
        <p className={css.fieldHint}>{props.t('settings.tts.apiUrlHint')}</p>
      </div>
    </div>
  )

  return (
    <section className={css.section} data-voice-card="connection" aria-busy={props.loading === true ? 'true' : undefined}>
      <div className={css.sectionHead}>
        <div className={css.sectionHeading}>
          <div className={css.sectionTitle}>
            {props.t(isOpenAi ? 'settings.connection.titleOpenai' : 'settings.connection.title')}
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
            <div className={css.fieldLabelRow}>
              <span className={css.fieldLabel}>{props.t('settings.provider.kind')}</span>
            </div>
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
            {isOpenAi && (
              <p className={css.fieldHint}>{props.t('settings.provider.openaiCompatibleHint')}</p>
            )}
          </div>

          {isOpenAi ? (
            <>
              {props.onScanLocalVoice !== undefined && (
                <div className={css.localDiscoveryBox} data-voice-local-discovery="true">
                  <div className={css.localDiscoveryHeader}>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={locked || props.scanningLocalVoice === true}
                      onClick={props.onScanLocalVoice}
                    >
                      {props.t(props.scanningLocalVoice === true ? 'settings.openai.scanningLocal' : 'settings.openai.scanLocal')}
                    </Button>
                    <span className={css.fieldHint}>{props.t('settings.openai.scanHint')}</span>
                  </div>
                  {props.localVoiceScanError !== undefined && props.localVoiceScanError.length > 0 && (
                    <div className={css.formError} role="alert">{props.localVoiceScanError}</div>
                  )}
                  {props.localVoiceCandidates !== undefined && props.localVoiceCandidates.length > 0 && (
                    <div className={css.discoveryPillList}>
                      {props.localVoiceCandidates.map((candidate) => {
                        const asr = candidate.recommendedAsrModel ?? candidate.asrModels.at(0)
                        const tts = candidate.recommendedTtsModel ?? candidate.ttsModels.at(0)
                        const modelSummary = asr !== undefined && tts !== undefined
                          ? formatMessage(props.t, 'settings.openai.scanCandidateModelsBoth', { asr, tts })
                          : asr !== undefined
                            ? formatMessage(props.t, 'settings.openai.scanCandidateModelsAsr', { asr })
                            : tts !== undefined
                              ? formatMessage(props.t, 'settings.openai.scanCandidateModelsTts', { tts })
                              : ''
                        const selected = props.openaiBaseUrl.trim() === candidate.baseUrl
                        return (
                          <button
                            key={candidate.baseUrl}
                            type="button"
                            className={css.discoveryPill}
                            data-selected={selected ? 'true' : undefined}
                            disabled={locked}
                            aria-label={formatMessage(props.t, 'settings.openai.scanCandidateAria', {
                              label: candidate.label,
                              url: candidate.baseUrl,
                            })}
                            onClick={() => { props.onApplyLocalVoiceCandidate?.(candidate) }}
                          >
                            <span className={css.discoveryPillTitle}>{candidate.label}</span>
                            <span className={css.discoveryPillUrl}>{candidate.baseUrl}</span>
                            {modelSummary.length > 0 && (
                              <span className={css.discoveryPillMeta}>{modelSummary}</span>
                            )}
                          </button>
                        )
                      })}
                    </div>
                  )}
                  {props.localVoiceScanDone === true
                    && (props.localVoiceCandidates === undefined || props.localVoiceCandidates.length === 0)
                    && !(props.localVoiceScanError !== undefined && props.localVoiceScanError.length > 0) && (
                    <p className={css.fieldHint} role="status">{props.t('settings.openai.scanEmpty')}</p>
                  )}
                </div>
              )}

              <div className={css.formGrid}>
                <div className={css.field}>
                  <label htmlFor="live-openai-base-url" className={css.fieldLabel}>
                    {props.t('settings.openai.baseUrl')}
                  </label>
                  <Input
                    id="live-openai-base-url"
                    aria-label={props.t('settings.openai.baseUrl')}
                    type="url"
                    placeholder={props.t('settings.openai.baseUrlPlaceholder')}
                    spellCheck={false}
                    disabled={locked}
                    value={props.openaiBaseUrl}
                    onChange={(event) => { props.onOpenaiBaseUrlChange(event.target.value) }}
                  />
                  <p className={css.fieldHint}>{props.t('settings.openai.baseUrlHint')}</p>
                </div>
                <div className={css.field}>
                  <label htmlFor="live-openai-api-key" className={css.fieldLabel}>
                    {props.t('settings.openai.apiKey')}
                  </label>
                  <Input
                    ref={props.apiKeyInputRef}
                    id="live-openai-api-key"
                    aria-label={props.t('settings.openai.apiKey')}
                    autoComplete="new-password"
                    placeholder={props.t('settings.openai.apiKeyPlaceholder')}
                    type="password"
                    disabled={locked}
                    value={props.openaiApiKey}
                    onChange={(event) => { props.onOpenaiApiKeyChange(event.target.value) }}
                  />
                  <p className={css.fieldHint}>{props.t('settings.openai.apiKeyHint')}</p>
                </div>
              </div>

              <div className={css.formGrid}>
                <div className={css.field}>
                  <label htmlFor="live-openai-asr-model" className={css.fieldLabel}>
                    {props.t('settings.openai.asrModel')}
                  </label>
                  <Input
                    id="live-openai-asr-model"
                    aria-label={props.t('settings.openai.asrModel')}
                    placeholder={props.t('settings.openai.asrModelPlaceholder')}
                    spellCheck={false}
                    disabled={locked}
                    value={props.openaiAsrModel}
                    onChange={(event) => { props.onOpenaiAsrModelChange(event.target.value) }}
                  />
                </div>
                <div className={css.field}>
                  <label htmlFor="live-openai-tts-model" className={css.fieldLabel}>
                    {props.t('settings.openai.ttsModel')}
                  </label>
                  <Input
                    id="live-openai-tts-model"
                    aria-label={props.t('settings.openai.ttsModel')}
                    placeholder={props.t('settings.openai.ttsModelPlaceholder')}
                    spellCheck={false}
                    disabled={locked}
                    value={props.openaiTtsModel}
                    onChange={(event) => { props.onOpenaiTtsModelChange(event.target.value) }}
                  />
                </div>
              </div>

              <div className={css.formGrid}>
                <div className={css.field}>
                  <label htmlFor="live-openai-tts-voice" className={css.fieldLabel}>
                    {props.t('settings.openai.ttsVoice')}
                  </label>
                  <Input
                    id="live-openai-tts-voice"
                    aria-label={props.t('settings.openai.ttsVoice')}
                    placeholder={props.t('settings.openai.ttsVoicePlaceholder')}
                    spellCheck={false}
                    disabled={locked}
                    value={props.openaiTtsVoice}
                    onChange={(event) => { props.onOpenaiTtsVoiceChange(event.target.value) }}
                  />
                  <p className={css.fieldHint}>{props.t('settings.openai.ttsVoiceHint')}</p>
                </div>
              </div>
            </>
          ) : (
            <>
              <div className={css.formGrid}>
                <div className={css.field}>
                  <label htmlFor="live-connection-workspace" className={css.fieldLabel}>
                    {props.t('settings.connection.workspace')}
                  </label>
                  <Input
                    id="live-connection-workspace"
                    aria-label={props.t('settings.connection.workspace')}
                    placeholder={props.t('settings.connection.workspacePlaceholder')}
                    spellCheck={false}
                    disabled={locked}
                    value={props.workspaceId}
                    onChange={(event) => { props.onWorkspaceIdChange(event.target.value) }}
                  />
                </div>
                <div className={css.field}>
                  <label htmlFor="live-connection-key" className={css.fieldLabel}>
                    {props.t('settings.provider.apiKey')}
                  </label>
                  <Input
                    ref={props.apiKeyInputRef}
                    id="live-connection-key"
                    aria-label={props.t('settings.provider.apiKey')}
                    autoComplete="new-password"
                    placeholder={props.t(props.hasKey ? 'settings.connection.placeholder' : 'settings.connection.placeholderEmpty')}
                    type="password"
                    disabled={locked}
                    value={props.apiKey}
                    onChange={(event) => { props.onApiKeyChange(event.target.value) }}
                  />
                </div>
              </div>
              {props.hasKey ? advancedFields : (
                <details className={css.studioDrawer}>
                  <summary>{props.t('settings.provider.advanced')}</summary>
                  {advancedFields}
                </details>
              )}
            </>
          )}

          {props.providerError.length > 0 && <div className={css.formError} role="alert">{props.providerError}</div>}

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
            {isOpenAi && props.onTestOpenaiPreview !== undefined && (
              <Button
                variant="outline"
                size="md"
                disabled={locked || props.savingProvider || props.testingOpenaiPreview === true}
                onClick={props.onTestOpenaiPreview}
              >
                {props.t(props.testingOpenaiPreview === true ? 'settings.openai.testingPreview' : 'settings.openai.testPreview')}
              </Button>
            )}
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
}
