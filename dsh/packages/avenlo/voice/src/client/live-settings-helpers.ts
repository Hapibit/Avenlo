import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import {
  DEFAULT_OPENAI_ASR_MODEL,
  DEFAULT_OPENAI_TTS_MODEL,
  DEFAULT_OPENAI_TTS_VOICE,
  type VoiceProviderKind,
} from '../kinds.js'
import { LIVE_LOCAL_DISCOVERY_ROUTE, LIVE_VOICES_PREVIEW_ROUTE } from '../ids.js'
import {
  fetchWithTimeout,
  inferRegion,
  parseJsonRecord,
  parseLocalVoiceCandidates,
  SettingsTimeoutError,
  type AliyunRegion,
  type CustomVoiceEntry,
  type LiveProviderSettings,
  type LocalVoiceDiscoveryCandidate,
  type VoiceTranslateFn,
} from './LiveSettingsConnectionSection.js'

/** 语音设置槽位组件属性类型。 */
export type LiveVoiceSettingsProps =
  PropsRuntime<'settings.section'>
  & PropsLocale<'liveVoice'>

/** OpenAI 兼容试听客户端超时（毫秒）。 */
export const OPENAI_PREVIEW_CLIENT_TIMEOUT_MS = 18_000
/** 本地语音服务发现请求客户端超时（毫秒）。 */
export const LOCAL_VOICE_DISCOVERY_CLIENT_TIMEOUT_MS = 10_000

/** 连接配置草稿表单状态。 */
export interface ConnectionDraft {
  provider: VoiceProviderKind
  region: AliyunRegion
  baseUrl: string
  workspaceId: string
  openaiBaseUrl: string
  openaiAsrModel: string
  openaiTtsModel: string
  openaiTtsVoice: string
  voiceName: string
}

/** 连接配置草稿初始默认值。 */
export const DEFAULT_CONNECTION_DRAFT: ConnectionDraft = {
  provider: 'aliyun',
  region: 'beijing',
  baseUrl: '',
  workspaceId: '',
  openaiBaseUrl: '',
  openaiAsrModel: DEFAULT_OPENAI_ASR_MODEL,
  openaiTtsModel: DEFAULT_OPENAI_TTS_MODEL,
  openaiTtsVoice: DEFAULT_OPENAI_TTS_VOICE,
  voiceName: '',
}

/** 阿里云连接设置提交字段列表。 */
export const ALIYUN_SUBMITTED_KEYS: readonly (keyof ConnectionDraft)[] = ['provider', 'region', 'workspaceId', 'baseUrl']
/** OpenAI 兼容连接设置提交字段列表。 */
export const OPENAI_SUBMITTED_KEYS: readonly (keyof ConnectionDraft)[] = [
  'provider',
  'openaiBaseUrl',
  'openaiAsrModel',
  'openaiTtsModel',
  'openaiTtsVoice',
]

/** 判断连接配置草稿（除业务空间 ID 外）是否与已保存快照存在未提交差异。 */
export function hasUnsavedConnectionDraft(
  draft: ConnectionDraft,
  saved: LiveProviderSettings | undefined,
  apiKey: string,
  openaiApiKey: string,
): boolean {
  if (saved === undefined) return false
  if (draft.provider !== saved.provider) return true
  if (draft.provider === 'aliyun') {
    return apiKey.trim().length > 0
      || draft.baseUrl !== saved.baseUrl
      || draft.region !== inferRegion(saved)
  }
  const asrModel = draft.openaiAsrModel.trim() || DEFAULT_OPENAI_ASR_MODEL
  const ttsModel = draft.openaiTtsModel.trim() || DEFAULT_OPENAI_TTS_MODEL
  const ttsVoice = draft.openaiTtsVoice.trim() || DEFAULT_OPENAI_TTS_VOICE
  return openaiApiKey.trim().length > 0
    || draft.openaiBaseUrl.trim() !== (saved.openaiBaseUrl ?? '').trim()
    || asrModel !== (saved.openaiAsrModel ?? DEFAULT_OPENAI_ASR_MODEL)
    || ttsModel !== (saved.openaiTtsModel ?? DEFAULT_OPENAI_TTS_MODEL)
    || ttsVoice !== (saved.openaiTtsVoice ?? DEFAULT_OPENAI_TTS_VOICE)
}

/** 结合保存态、报错态与草稿差异计算连接区域的状态提示文案。 */
export function resolveConnectionNotice(input: {
  readonly t: VoiceTranslateFn
  readonly workspacePending: boolean
  readonly connectionDraftPending: boolean
  readonly savingProvider: boolean
  readonly providerError: string
  readonly providerNotice: string
}): string {
  if (input.workspacePending) {
    return input.savingProvider || input.providerError.length > 0
      ? ''
      : input.t('settings.connection.workspacePending')
  }
  if (input.providerNotice.length > 0) return input.providerNotice
  if (input.connectionDraftPending && !input.savingProvider && input.providerError.length === 0) {
    return input.t('settings.connection.unsavedChanges')
  }
  return ''
}

/** 合并服务端返回的自定义音色与尚未保存的本地重命名草稿。 */
export function mergeCustomVoiceDrafts(
  saved: readonly CustomVoiceEntry[],
  drafts: readonly CustomVoiceEntry[],
): CustomVoiceEntry[] {
  return saved.map((entry) => {
    const draft = drafts.find(item => item.id === entry.id)
    return draft !== undefined && draft.name !== entry.name ? { ...entry, name: draft.name } : entry
  })
}

/** 请求 OpenAI 兼容语音试听接口并返回延迟与音频 Blob，或返回本地化错误码。 */
export async function requestOpenaiPreviewAudio(input: {
  readonly baseUrl: string
  readonly ttsModel: string
  readonly ttsVoice: string
  readonly apiKey: string
  readonly requestSignal: AbortSignal
  readonly unmountSignal?: AbortSignal
}): Promise<
  | { readonly ok: true; readonly blob: Blob; readonly latencyMs: number }
  | { readonly ok: false; readonly timedOut: boolean; readonly errorCode?: string }
> {
  const startedAt = performance.now()
  try {
    const response = await fetchWithTimeout(LIVE_VOICES_PREVIEW_ROUTE, {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'openai-compatible',
        baseUrl: input.baseUrl.trim(),
        ttsModel: input.ttsModel.trim() || DEFAULT_OPENAI_TTS_MODEL,
        ttsVoice: input.ttsVoice.trim() || DEFAULT_OPENAI_TTS_VOICE,
        ...(input.apiKey.length > 0 ? { apiKey: input.apiKey } : {}),
      }),
      signal: input.requestSignal,
    }, OPENAI_PREVIEW_CLIENT_TIMEOUT_MS, input.unmountSignal)
    if (!response.ok) {
      const parsed = parseJsonRecord(await response.text())
      const errorCode = typeof parsed?.code === 'string'
        ? parsed.code
        : typeof parsed?.error === 'string'
          ? parsed.error
          : undefined
      return {
        ok: false,
        timedOut: errorCode === 'PREVIEW_TIMEOUT',
        ...(errorCode === undefined ? {} : { errorCode }),
      }
    }
    const latencyHeader = response.headers.get('x-avenlo-voice-latency-ms')
    const parsedLatency = latencyHeader !== null && latencyHeader.trim().length > 0 ? Number(latencyHeader) : Number.NaN
    const latencyMs = Number.isFinite(parsedLatency) && parsedLatency >= 0
      ? Math.round(parsedLatency)
      : Math.max(0, Math.round(performance.now() - startedAt))
    const blob = await response.blob()
    return { ok: true, blob, latencyMs }
  } catch (error) {
    return { ok: false, timedOut: error instanceof SettingsTimeoutError }
  }
}

/** 扫描本机运行的 OpenAI 兼容语音服务候选列表。 */
export async function requestLocalVoiceDiscovery(input: {
  readonly includeOnnxPresets: boolean
  readonly requestSignal: AbortSignal
  readonly unmountSignal?: AbortSignal
}): Promise<
  | { readonly ok: true; readonly candidates: readonly LocalVoiceDiscoveryCandidate[] }
  | { readonly ok: false; readonly timedOut: boolean }
> {
  try {
    const discoveryUrl = input.includeOnnxPresets ? `${LIVE_LOCAL_DISCOVERY_ROUTE}?includeOnnx=1` : LIVE_LOCAL_DISCOVERY_ROUTE
    const response = await fetchWithTimeout(discoveryUrl, {
      method: 'GET',
      cache: 'no-store',
      signal: input.requestSignal,
    }, LOCAL_VOICE_DISCOVERY_CLIENT_TIMEOUT_MS, input.unmountSignal)
    const parsed = parseJsonRecord(await response.text())
    const candidates = response.ok ? parseLocalVoiceCandidates(parsed) : undefined
    return candidates === undefined ? { ok: false, timedOut: false } : { ok: true, candidates }
  } catch (error) {
    return { ok: false, timedOut: error instanceof SettingsTimeoutError }
  }
}
