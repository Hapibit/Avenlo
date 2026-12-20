import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import {
  DEFAULT_OPENAI_ASR_MODEL,
  DEFAULT_OPENAI_TTS_MODEL,
  DEFAULT_OPENAI_TTS_VOICE,
  type VoiceProviderKind,
} from '../kinds.js'
import type { AliyunRegion, CustomVoiceEntry } from './LiveSettingsConnectionSection.js'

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
