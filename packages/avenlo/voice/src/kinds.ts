/** 支持的实时语音底层服务提供方类型。 */
export type VoiceProviderKind = 'aliyun' | 'openai-compatible'

/** OpenAI 兼容语音模式默认 ASR 转写模型。 */
export const DEFAULT_OPENAI_ASR_MODEL = 'whisper-1'
/** OpenAI 兼容语音模式默认 TTS 合成模型。 */
export const DEFAULT_OPENAI_TTS_MODEL = 'tts-1'
/** OpenAI 兼容语音模式默认 TTS 音色。 */
export const DEFAULT_OPENAI_TTS_VOICE = 'alloy'

/**
 * 判断给定值是否为受支持的语音服务提供方类型。
 * @param value - 待校验的提供方标识。
 * @returns 为 `'aliyun'` 或 `'openai-compatible'` 时返回 `true`。
 */
export function isVoiceProviderKind(value: unknown): value is VoiceProviderKind {
  return value === 'aliyun' || value === 'openai-compatible'
}

export const LIVE_FAILURE_KINDS = [
  'auth',
  'quota',
  'forbidden',
  'signaling',
  'network',
  'session',
  'session-unavailable',
  'media',
  'unknown',
] as const

export type LiveFailureKind = (typeof LIVE_FAILURE_KINDS)[number]

export function isLiveFailureKind(value: string): value is LiveFailureKind {
  return (LIVE_FAILURE_KINDS as readonly string[]).includes(value)
}
/** Session-owned ASR+TTS is the default for an unconfigured installation. */
export const DEFAULT_LIVE_TRANSPORT = 'asr-tts'

/** Per-call intent. Screen sharing is opt-in and only applies to Skydive. */
export interface VoiceCallIntent {
  readonly skydive?: true
  readonly shareScreen?: boolean
}

const CONNECTION_CODES = [
  'CALL_BUSY',
  'SKYDIVE_REALTIME_REQUIRED',
  'API_KEY_REQUIRED',
  'API_KEY_INVALID',
  'WORKSPACE_ID_REQUIRED',
  'REGION_MISMATCH',
  'VOICE_UNAVAILABLE',
  'INVALID_BASE_URL',
] as const

export type LiveConnectionCode = (typeof CONNECTION_CODES)[number]

/** @param value - Untrusted connection error code. @returns Whether the voice client recognizes it. */
export function isLiveConnectionCode(value: unknown): value is LiveConnectionCode {
  return CONNECTION_CODES.some(code => code === value)
}

const CLIENT_ERROR_CODES = [
  'CALL_STOP_UNCONFIRMED',
] as const

export type LiveClientErrorCode = LiveConnectionCode | (typeof CLIENT_ERROR_CODES)[number]

/** @param value - Untrusted client or connection error code. @returns Whether the voice client recognizes it. */
export function isLiveClientErrorCode(value: unknown): value is LiveClientErrorCode {
  return isLiveConnectionCode(value) || CLIENT_ERROR_CODES.some(code => code === value)
}
