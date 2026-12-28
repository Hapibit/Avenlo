import {
  ALIYUN_BEIJING_BASE_URL,
  ALIYUN_DEFAULT_MODEL,
  ALIYUN_SINGAPORE_BASE_URL,
  aliyunWorkspaceBaseUrl,
  type AliyunRegion,
} from './protocol.js'

export interface AliyunConfig {
  baseUrl: string
  inferenceBaseUrl?: string
  apiKey: string
  model: string
  voiceId?: string
  targetModel?: string
  workspaceId?: string
  region?: AliyunRegion
}

/** Find the documented region for a validated DashScope URL. */
export function aliyunEndpointRegion(value: string): AliyunRegion | undefined {
  let hostname: string
  try {
    hostname = new URL(value).hostname
  } catch {
    return undefined
  }
  if (hostname === 'dashscope-intl.aliyuncs.com' || hostname.endsWith('.ap-southeast-1.maas.aliyuncs.com')) return 'singapore'
  if (hostname === 'dashscope.aliyuncs.com' || hostname.endsWith('.cn-beijing.maas.aliyuncs.com')) return 'beijing'
  return undefined
}

/** ASR and CosyVoice inference can use the shared endpoint for their region. */
export function aliyunInferenceBaseUrl(region: AliyunRegion | undefined): string {
  return region === 'singapore' ? ALIYUN_SINGAPORE_BASE_URL : ALIYUN_BEIJING_BASE_URL
}

/** Retain only an optional, header-safe business workspace selector. */
export function aliyunWorkspaceHeaders(workspaceId: string | undefined): Record<string, string> {
  return workspaceId !== undefined && /^[A-Za-z0-9-]+$/u.test(workspaceId)
    ? { 'X-DashScope-WorkSpace': workspaceId }
    : {}
}

/** Qwen 3.8 Omni requires a Model Studio workspace, including migrated workspace URLs. */
export function requiresOmniWorkspace(config: AliyunConfig): boolean {
  return (config.model || ALIYUN_DEFAULT_MODEL).includes('qwen3.8')
    && !config.workspaceId?.trim()
    && !/^(?:https|wss):\/\/[a-z0-9-]+\.(?:cn-beijing|ap-southeast-1)\.maas\.aliyuncs\.com(?:[:/?#]|$)/iu.test(config.baseUrl)
}

function regionFrom(value: string | undefined): AliyunRegion | undefined {
  const region = value?.trim().toLowerCase()
  if (region === 'singapore' || region === 'ap-southeast-1') return 'singapore'
  if (region === 'beijing' || region === 'cn-beijing') return 'beijing'
  return undefined
}

/** Environment fallback used until the settings page persists values. */
export function resolveAliyunConfig(env: NodeJS.ProcessEnv = process.env): AliyunConfig {
  const workspaceId = env.DASHSCOPE_WORKSPACE_ID?.trim() || env.ALIYUN_WORKSPACE_ID?.trim() || undefined
  const configuredBase = env.DASHSCOPE_BASE_URL?.trim() || env.ALIYUN_BASE_URL?.trim()
  const region = regionFrom(env.DASHSCOPE_REGION ?? env.ALIYUN_REGION)
    ?? (configuredBase === undefined ? undefined : aliyunEndpointRegion(configuredBase))
  return {
    baseUrl: workspaceId !== undefined
      ? aliyunWorkspaceBaseUrl(workspaceId, region)
      : configuredBase || aliyunInferenceBaseUrl(region),
    inferenceBaseUrl: aliyunInferenceBaseUrl(region),
    apiKey: env.DASHSCOPE_API_KEY?.trim() || env.AI_DASHSCOPE_API_KEY?.trim() || env.QWEN_API_KEY?.trim() || '',
    model: env.ALIYUN_REALTIME_MODEL?.trim() || ALIYUN_DEFAULT_MODEL,
    voiceId: env.ALIYUN_VOICE_ID?.trim() || undefined,
    targetModel: env.ALIYUN_TARGET_MODEL?.trim() || undefined,
    ...workspaceId === undefined ? {} : { workspaceId },
    ...region === undefined ? {} : { region },
  }
}
