// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import type { CompanionStyle } from '@deepseek-ai/dsh-avenlo-companion/types'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { buildLiveTonePreview, type LiveTonePreviewInput } from '../src/client/live-tone-preview.ts'
import { en, NS, zh } from '../src/client/locales.ts'

function makeTranslator(dict: Readonly<Record<string, string>>): TranslateNS<typeof NS> {
  return (key, params) => {
    let text = dict[key] ?? key
    if (params !== undefined) {
      for (const [k, v] of Object.entries(params)) {
        text = text.replaceAll(`{${k}}`, String(v))
      }
    }
    return text
  }
}

const tZh = makeTranslator(zh)
const tEn = makeTranslator(en)

const baseStyle: CompanionStyle = {
  length: 'normal',
  sass: 1,
  playfulness: 50,
  proactivity: 50,
  cute: 0,
  action: 0,
  swearLevel: 'off',
  swearWords: [],
  filler: false,
  selfMock: false,
  custom: '',
}

function makeInput(patch?: Partial<LiveTonePreviewInput>): LiveTonePreviewInput {
  return {
    companionName: '大肥鱼',
    style: baseStyle,
    playfulness: 50,
    proactivity: 50,
    swearWords: [],
    addresses: [],
    ...patch,
  }
}

describe('buildLiveTonePreview', () => {
  it('reacts deterministically to all 11 expression controls with unique fingerprints in zh and en', () => {
    const baseline = buildLiveTonePreview(makeInput(), tZh)
    expect(baseline.speaker).toBe('大肥鱼')
    expect(baseline.message.length).toBeGreaterThan(8)
    expect(baseline.message).not.toContain('很毒')
    expect(baseline.message).not.toContain('毒舌')

    const variants: readonly LiveTonePreviewInput[] = [
      makeInput({ companionName: '星海搭子' }),
      makeInput({ playfulness: 10 }),
      makeInput({ playfulness: 90 }),
      makeInput({ proactivity: 15 }),
      makeInput({ proactivity: 88 }),
      makeInput({ style: { ...baseStyle, length: 'short' } }),
      makeInput({ style: { ...baseStyle, length: 'long' } }),
      makeInput({ style: { ...baseStyle, cute: 2 } }),
      makeInput({ style: { ...baseStyle, action: 2 } }),
      makeInput({ style: { ...baseStyle, filler: true } }),
      makeInput({ style: { ...baseStyle, selfMock: true } }),
      makeInput({ style: { ...baseStyle, swearLevel: 'custom' }, swearWords: ['绝了'] }),
      makeInput({ addresses: [{ name: '阿陈', scene: 'late_night' }], previewScene: 'late_night' }),
      makeInput({ style: { ...baseStyle, custom: '先画结构再讲代码' } }),
    ]

    const fingerprints = new Set([baseline.fingerprint])
    for (const variant of variants) {
      const zhOut = buildLiveTonePreview(variant, tZh)
      const enOut = buildLiveTonePreview(variant, tEn)
      expect(fingerprints.has(zhOut.fingerprint)).toBe(false)
      fingerprints.add(zhOut.fingerprint)
      expect(zhOut.message).not.toContain('很毒')
      expect(zhOut.message).not.toContain('毒舌')
      expect(enOut.message.length).toBeGreaterThan(8)
    }

    const withNickname = buildLiveTonePreview(
      makeInput({
        addresses: [
          { name: '阿陈', scene: 'default' },
          { name: '夜猫子', scene: 'late_night' },
        ],
        previewScene: 'late_night',
      }),
      tZh,
    )
    expect(withNickname.activeAddress).toBe('夜猫子')
    expect(withNickname.message).toContain('夜猫子')

    const withCustom = buildLiveTonePreview(
      makeInput({ style: { ...baseStyle, custom: '先给直观类比，再写代码验证' } }),
      tZh,
    )
    expect(withCustom.customExcerpt).toBe('先给直观类比，再写代码验证')
  })

  it('scales waveform bars monotonically with playfulness and proactivity', () => {
    const calm = buildLiveTonePreview(makeInput({ playfulness: 5, proactivity: 10 }), tZh)
    const hyped = buildLiveTonePreview(makeInput({ playfulness: 95, proactivity: 92 }), tZh)
    expect(hyped.waveBars[0]).toBeGreaterThan(calm.waveBars[0])
    expect(hyped.waveBars[1]).toBeGreaterThan(calm.waveBars[1])
    expect(hyped.waveBars[2]).toBeGreaterThan(calm.waveBars[2])
  })
})
