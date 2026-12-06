import {
  ALIYUN_TTS_SYSTEM_VOICES,
  QWEN_OMNI_DEFAULT_VOICE,
  QWEN_OMNI_VOICES,
} from './aliyun/voices-catalog.js'

/** 所有内置阿里云 Omni 实时语音音色选项。 */
export const LIVE_VOICE_OPTIONS = QWEN_OMNI_VOICES.map(({ value, name }) => ({
  value,
  label: `${name}（${value}）`,
}))

export type LiveVoice = string

export const LIVE_VOICE_VALUES = LIVE_VOICE_OPTIONS.map(({ value }) => value)

export const DEFAULT_LIVE_VOICE: LiveVoice = QWEN_OMNI_DEFAULT_VOICE

const LEGACY_CODEX_VOICE_VALUES = new Set([
  'arbor',
  'breeze',
  'cove',
  'ember',
  'juniper',
  'maple',
  'sol',
  'spruce',
  'vale',
])

/**
 * 判断音色是否为官方 Qwen Omni 音色目录项。
 * @param value - 候选音色标识。
 * @returns 若属于官方 Omni 音色目录则为 `true`。
 */
export function isLiveVoice(value: string): boolean {
  return (LIVE_VOICE_VALUES as readonly string[]).includes(value)
}

/**
 * 解析有效阿里云实时/TTS 音色；拒绝历史 Codex 音色并回退至当前生效默认值。
 * @param value - 候选音色标识。
 * @param options - 可选的自定义音色清单与回退音色。
 * @returns 对齐后的有效阿里云音色标识。
 */
export function resolveLiveVoice(
  value: string | undefined,
  options?: {
    fallback?: string
    customVoiceIds?: readonly string[]
  },
): LiveVoice {
  const fallback = options?.fallback?.trim()
  const safeFallback = fallback !== undefined && fallback.length > 0 && !LEGACY_CODEX_VOICE_VALUES.has(fallback)
    ? fallback
    : DEFAULT_LIVE_VOICE
  const trimmed = value?.trim() ?? ''
  if (trimmed.length === 0 || LEGACY_CODEX_VOICE_VALUES.has(trimmed)) return safeFallback
  if (isLiveVoice(trimmed)) return trimmed
  if ((ALIYUN_TTS_SYSTEM_VOICES as readonly string[]).includes(trimmed)) return trimmed
  if (options?.customVoiceIds?.includes(trimmed) === true) return trimmed
  if (/^(?:cosyvoice|qwen)[-_][A-Za-z0-9_-]+$/u.test(trimmed)) return trimmed
  return safeFallback
}
