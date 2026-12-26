/** Deterministic zero-latency local preview synthesizer for Companion expression & nickname settings. */
import type { CompanionStyle, UserAddressEntry, UserAddressScene } from '@deepseek-ai/dsh-avenlo-companion/types'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { MemoryKey, NS } from './locales.ts'

/** Input state captured from editable companion drafts for instant local tone preview. */
export interface LiveTonePreviewInput {
  readonly companionName: string
  readonly style: CompanionStyle
  readonly playfulness: number
  readonly proactivity: number
  readonly swearWords: readonly string[]
  readonly addresses: readonly UserAddressEntry[]
  readonly previewScene?: UserAddressScene | undefined
}

/** Deterministic synthesized line and visual telemetry for the Live Reactive Preview card. */
export interface LiveTonePreviewResult {
  readonly speaker: string
  readonly message: string
  readonly fingerprint: string
  readonly activeAddress?: string | undefined
  readonly activeScene?: UserAddressScene | undefined
  readonly customExcerpt?: string | undefined
  readonly moodWordKey: MemoryKey
  readonly waveBars: readonly [number, number, number]
}

function clamp100(value: number): number {
  if (!Number.isFinite(value)) return 50
  return Math.max(0, Math.min(100, Math.round(value)))
}

function resolvePreviewAddress(
  addresses: readonly UserAddressEntry[],
  preferredScene: UserAddressScene | undefined,
): { readonly name: string; readonly scene: UserAddressScene } | undefined {
  if (addresses.length === 0) return undefined
  if (preferredScene !== undefined) {
    const matched = addresses.find(entry => (entry.scene ?? 'default') === preferredScene)
    if (matched !== undefined) {
      return { name: matched.name, scene: matched.scene ?? 'default' }
    }
  }
  const first = addresses[0]
  return first === undefined ? undefined : { name: first.name, scene: first.scene ?? 'default' }
}

/**
 * Synthesize an instant, zero-token live sample line reflecting all 11 expression controls and active nickname.
 * @param input - Current draft name, expression style, sliders, custom words, and nickname pool.
 * @param t - Active bilingual locale translator.
 * @returns Synthesized message, stable animation fingerprint, and waveform telemetry.
 */
export function buildLiveTonePreview(
  input: LiveTonePreviewInput,
  t: TranslateNS<typeof NS>,
): LiveTonePreviewResult {
  const playfulness = clamp100(input.playfulness)
  const proactivity = clamp100(input.proactivity)
  const playBand: 'gentle' | 'balanced' | 'lively' = playfulness < 33
    ? 'gentle'
    : playfulness < 67
      ? 'balanced'
      : 'lively'
  const proBand: 'quiet' | 'normal' | 'active' = proactivity < 33
    ? 'quiet'
    : proactivity < 67
      ? 'normal'
      : 'active'

  const speaker = input.companionName.trim() || t('capsuleCompanionDefault')
  const resolvedAddr = resolvePreviewAddress(input.addresses, input.previewScene)
  const userLabel = resolvedAddr?.name ?? t('livePreviewDefaultUser')

  const parts: string[] = []

  if (input.style.action === 1) {
    parts.push(t('livePreviewActionLight'))
  } else if (input.style.action >= 2) {
    parts.push(t('livePreviewActionRich'))
  }

  if (input.style.filler) {
    const fillerKey: MemoryKey = playBand === 'gentle'
      ? 'livePreviewFillerGentle'
      : playBand === 'balanced'
        ? 'livePreviewFillerBalanced'
        : 'livePreviewFillerLively'
    parts.push(t(fillerKey))
  }

  const greetKey: MemoryKey = playBand === 'gentle'
    ? 'livePreviewGreetGentle'
    : playBand === 'balanced'
      ? 'livePreviewGreetBalanced'
      : 'livePreviewGreetLively'
  parts.push(t(greetKey, { user: userLabel }))

  const bodyKey: MemoryKey = input.style.length === 'short'
    ? playBand === 'gentle'
      ? 'livePreviewBodyShortGentle'
      : playBand === 'balanced'
        ? 'livePreviewBodyShortBalanced'
        : 'livePreviewBodyShortLively'
    : input.style.length === 'long'
      ? playBand === 'gentle'
        ? 'livePreviewBodyLongGentle'
        : playBand === 'balanced'
          ? 'livePreviewBodyLongBalanced'
          : 'livePreviewBodyLongLively'
      : playBand === 'gentle'
        ? 'livePreviewBodyNormalGentle'
        : playBand === 'balanced'
          ? 'livePreviewBodyNormalBalanced'
          : 'livePreviewBodyNormalLively'
  parts.push(t(bodyKey))

  if (input.style.swearLevel === 'light') {
    parts.push(t('livePreviewSwearLight'))
  } else if (input.style.swearLevel === 'mid') {
    parts.push(t('livePreviewSwearMid'))
  } else if (input.style.swearLevel === 'custom') {
    const firstWord = input.swearWords.find(word => word.trim().length > 0)?.trim()
    parts.push(firstWord === undefined
      ? t('livePreviewSwearLight')
      : t('livePreviewSwearCustom', { word: firstWord }))
  }

  if (input.style.selfMock) {
    parts.push(t('livePreviewSelfMock'))
  }

  if (input.style.cute === 1) {
    parts.push(t('livePreviewCuteLight'))
  } else if (input.style.cute >= 2) {
    parts.push(t('livePreviewCuteMore'))
  }

  const closingKey: MemoryKey = proBand === 'quiet'
    ? 'livePreviewProactiveQuiet'
    : proBand === 'normal'
      ? 'livePreviewProactiveNormal'
      : 'livePreviewProactiveActive'
  parts.push(t(closingKey))

  const trimmedCustom = input.style.custom.trim()
  const customExcerpt = trimmedCustom.length === 0
    ? undefined
    : trimmedCustom.length > 22
      ? `${trimmedCustom.slice(0, 22)}…`
      : trimmedCustom

  const moodWordKey: MemoryKey = playBand === 'gentle'
    ? 'styleGentle'
    : playBand === 'balanced'
      ? 'normal'
      : 'styleSassy'

  const bar1 = Number((0.28 + (playfulness / 100) * 0.62).toFixed(2))
  const bar2 = Number((0.35 + ((playfulness + proactivity) / 200) * 0.65).toFixed(2))
  const bar3 = Number((0.25 + (proactivity / 100) * 0.68).toFixed(2))

  const fingerprint = [
    speaker,
    String(playfulness),
    String(proactivity),
    input.style.length,
    String(input.style.cute),
    String(input.style.action),
    input.style.filler ? '1' : '0',
    input.style.selfMock ? '1' : '0',
    input.style.swearLevel,
    input.swearWords[0] ?? '',
    resolvedAddr?.name ?? '',
    resolvedAddr?.scene ?? '',
    customExcerpt ?? '',
  ].join('|')

  return {
    speaker,
    message: parts.join(''),
    fingerprint,
    ...(resolvedAddr === undefined ? {} : { activeAddress: resolvedAddr.name, activeScene: resolvedAddr.scene }),
    ...(customExcerpt === undefined ? {} : { customExcerpt }),
    moodWordKey,
    waveBars: [bar1, bar2, bar3],
  }
}
