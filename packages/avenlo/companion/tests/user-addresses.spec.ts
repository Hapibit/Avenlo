import { describe, expect, it } from 'vitest'
import { renderExpressionContext } from '../src/context.ts'
import { buildExpressionSemanticFingerprint } from '../src/kv-cache-shield.ts'
import { mergeStyle, sanitizeUserAddresses, styleOf } from '../src/model.ts'
import { checkBase, parseStyle } from '../src/store-persistence.ts'
import type { CompanionStyle } from '../src/types.ts'

describe('Companion userAddresses multi-nickname pool', () => {
  it('omits userAddresses by default and sanitizes dedup/length/scene cleanly', () => {
    expect(sanitizeUserAddresses(undefined)).toBeUndefined()
    expect(sanitizeUserAddresses([])).toBeUndefined()
    expect('userAddresses' in styleOf({})).toBe(false)

    const sanitized = sanitizeUserAddresses([
      { name: '  阿杰\t', scene: 'default' },
      { name: '阿杰', scene: 'casual' },
      { name: 'Boss', scene: 'focus' },
      { name: 'boss', scene: 'hype' },
      { name: '夜猫子', scene: 'late_night' },
      { name: 'a'.repeat(33), scene: 'casual' },
      { name: '   ' },
    ])
    expect(sanitized).toEqual([
      { name: '阿杰' },
      { name: 'Boss', scene: 'focus' },
      { name: '夜猫子', scene: 'late_night' },
    ])
  })

  it('caps at 8 entries and preserves or clears on mergeStyle', () => {
    const ten = Array.from({ length: 10 }, (_, idx) => ({ name: `昵称${idx}` }))
    const styled = styleOf({ userAddresses: ten })
    expect(styled.userAddresses).toHaveLength(8)

    const preserved = mergeStyle(styled, { playfulness: 75 })
    expect(preserved.userAddresses).toHaveLength(8)

    const cleared = mergeStyle(styled, { userAddresses: [] })
    expect(cleared.userAddresses).toBeUndefined()
  })

  it('validates parseStyle and checkBase boundaries including credential rejection', () => {
    const parsed = parseStyle({
      length: 'short',
      sass: 1,
      playfulness: 50,
      proactivity: 50,
      cute: 1,
      action: 0,
      swearLevel: 'off',
      swearWords: [],
      filler: true,
      selfMock: true,
      custom: '',
      userAddresses: [{ name: '小陈', scene: 'casual' }, { name: '老大', scene: 'focus' }],
    })
    expect(parsed.userAddresses).toEqual([
      { name: '小陈', scene: 'casual' },
      { name: '老大', scene: 'focus' },
    ])
    expect(() => { checkBase({ name: '大肥鱼', description: '搭子', style: parsed }) }).not.toThrow()

    const credentialStyle: CompanionStyle = {
      ...parsed,
      userAddresses: [{ name: 'sk-1234567890abcdef' }],
    }
    expect(() => { checkBase({ name: '大肥鱼', description: '搭子', style: credentialStyle }) }).toThrow()
  })

  it('keeps default prompt zero-overhead and injects natural low-frequency cue + urgentKey when set', () => {
    const baseStyle = styleOf({ length: 'normal', playfulness: 50, proactivity: 50, cute: 0, action: 0, custom: '' })
    const defaultPrompt = renderExpressionContext({ silent: false, proactivity: 50, persona: { style: baseStyle } })
    expect(defaultPrompt).toBe('')

    const withAddresses = styleOf({
      ...baseStyle,
      userAddresses: [
        { name: '阿林' },
        { name: '夜猫子', scene: 'late_night' },
      ],
    })
    const prompt = renderExpressionContext({ silent: false, proactivity: 50, persona: { style: withAddresses } })
    expect(prompt).toContain('用户自定称呼池')
    expect(prompt).toContain('「阿林」')
    expect(prompt).toContain('「夜猫子」（深夜）')

    const fpDefault = buildExpressionSemanticFingerprint({ silent: false, playfulness: 50, proactivity: 50 })
    const fpWithAddr = buildExpressionSemanticFingerprint({
      silent: false,
      playfulness: 50,
      proactivity: 50,
      userAddresses: withAddresses.userAddresses,
    })
    expect(fpWithAddr.urgentKey).not.toBe(fpDefault.urgentKey)
  })
})
