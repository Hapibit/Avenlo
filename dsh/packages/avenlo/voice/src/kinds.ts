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

const CONNECTION_CODES = [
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
