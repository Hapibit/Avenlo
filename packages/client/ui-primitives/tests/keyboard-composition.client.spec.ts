// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { isImeComposing } from '@deepseek-ai/dsh-client-ui-primitives'

describe('isImeComposing', () => {
  it('detects direct and nativeEvent IME composition signals and ignores normal keys', () => {
    expect(isImeComposing({})).toBe(false)
    expect(isImeComposing({ isComposing: false, keyCode: 13 })).toBe(false)
    expect(isImeComposing({ isComposing: undefined, keyCode: undefined, nativeEvent: undefined })).toBe(false)
    expect(isImeComposing({ isComposing: true })).toBe(true)
    expect(isImeComposing({ keyCode: 229 })).toBe(true)
    expect(isImeComposing({ nativeEvent: { isComposing: true } })).toBe(true)
    expect(isImeComposing({ nativeEvent: { keyCode: 229 } })).toBe(true)
    expect(isImeComposing({ nativeEvent: { isComposing: false, keyCode: 13 } })).toBe(false)
    expect(isImeComposing(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true }))).toBe(true)
    expect(isImeComposing(new KeyboardEvent('keydown', { key: 'Enter', isComposing: false }))).toBe(false)
  })
})
