import { sliceUtf16Safe } from './types.ts'
import { encodePcm16LeToWavBase64, TARGET_SILK_SAMPLE_RATE } from './voice-dsp.ts'

/** Masked secret placeholder rendered in UI password fields without echoing real credentials. */
export const SECRET_MASK = '••••••••' as const
/** Minimum permitted TTS speech rate multiplier. */
export const MIN_SPEECH_RATE = 0.75 as const
/** Maximum permitted TTS speech rate multiplier. */
export const MAX_SPEECH_RATE = 1.5 as const

/** Mask a QQ user or group identifier for safe display (`12****56`).
 * @param raw - Unmasked identifier string.
 * @returns Masked display identifier.
 */
export const maskIdentifier = (raw: string): string => {
  const s = raw.trim()
  return !s ? '' : s.length <= 4 ? '****' : `${s.slice(0, 2)}****${s.slice(-2)}`
}

/** Check whether an input string is a masked secret placeholder (`••••••••` or `****`).
 * @param v - Candidate field value.
 * @returns `true` when `v` is a mask placeholder.
 */
export const isMaskPlaceholder = (v?: string): boolean => (
  typeof v === 'string' && (v.trim() === SECRET_MASK || /^[•*]+$/u.test(v.trim()))
)

/** Validate a numeric QQ identifier (`5..18` digits).
 * @param v - Candidate QQ id string.
 * @returns `true` when valid.
 */
export const isValidQqId = (v: string): boolean => /^\d{5,18}$/u.test(v.trim())

/** Validate that a speech rate multiplier falls within `[0.75, 1.5]`.
 * @param r - Speech rate multiplier.
 * @returns `true` when finite and in range.
 */
export const isValidSpeechRate = (r: number): boolean => (
  Number.isFinite(r) && r >= MIN_SPEECH_RATE && r <= MAX_SPEECH_RATE
)

/** Verify that `k` names an isolated `social_dm:*` or `social_group:*` partition (never `owner_main`).
 * @param k - Scope key string.
 * @returns `true` when isolated from `owner_main`.
 */
export const isIsolatedSocialScopeKey = (k: string): boolean => (
  k.startsWith('social_dm:') || k.startsWith('social_group:')
)

/** Parse a strictly positive decimal SQLite row primary key, rejecting empty, float, exponential, or unsafe integers.
 * @param raw - Candidate sticker id string.
 * @returns Positive safe integer row id or `null`.
 */
export function parsePositiveRowId(raw: string): number | null {
  const s = raw.trim()
  if (!/^[1-9]\d*$/u.test(s)) return null
  const n = Number(s)
  return Number.isSafeInteger(n) ? n : null
}

/** Validate an OneBot v11 `ws://` or `wss://` endpoint URL.
 * @param url - Candidate WebSocket URL.
 * @returns `true` when well-formed with `ws:` or `wss:` protocol.
 */
export function isValidWsUrl(url: string): boolean {
  try {
    const p = new URL(url.trim())
    return (p.protocol === 'ws:' || p.protocol === 'wss:') && p.hostname.length > 0
  } catch {
    return false
  }
}

/** Synthesize a deterministic 24 kHz sine-tone audition WAV when no live TTS synthesizer is wired.
 * @param durationMs - Requested duration in milliseconds.
 * @returns Base64-encoded `audio/wav` string.
 */
export function synthesizeFallbackToneWavBase64(durationMs: number): string {
  const clamped = Math.max(120, Math.min(durationMs, 1_500))
  const samples = Math.floor((TARGET_SILK_SAMPLE_RATE * clamped) / 1_000)
  const pcm = Buffer.allocUnsafe(samples * 2)
  for (let i = 0; i < samples; i += 1) {
    const env = Math.min(1, i / 480, (samples - i) / 480)
    const sample = Math.round(Math.sin((2 * Math.PI * 523.25 * i) / TARGET_SILK_SAMPLE_RATE) * 4_200 * env)
    pcm.writeInt16LE(sample, i * 2)
  }
  return encodePcm16LeToWavBase64(pcm, TARGET_SILK_SAMPLE_RATE)
}

/** Normalize a trimmed voice identifier capped to 64 UTF-16 code units.
 * @param raw - Raw voice identifier.
 * @returns Trimmed and bounded voice identifier.
 */
export function normalizeVoiceIdInput(raw: string): string {
  return sliceUtf16Safe(raw.trim(), 64)
}
