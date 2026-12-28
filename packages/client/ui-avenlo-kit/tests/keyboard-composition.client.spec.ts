// @vitest-environment jsdom
/** Unit tests for IME composition helpers in {@link keyboard-composition}. */
import { describe, expect, it } from 'vitest'
import { isImeComposing, observeComposition } from '../src/client/keyboard-composition.ts'

describe('keyboard-composition', () => {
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

  it('guards keydown during and immediately after compositionend, and releases on blur or dispose', () => {
    const observer = observeComposition(document)
    const enter = new KeyboardEvent('keydown', { key: 'Enter', isComposing: false })
    expect(observer.guards(enter)).toBe(false)

    document.dispatchEvent(new Event('compositionstart'))
    expect(observer.guards(enter)).toBe(true)

    document.dispatchEvent(new Event('compositionend'))
    expect(observer.guards(enter)).toBe(true)
    expect(observer.guards(enter)).toBe(false)

    document.dispatchEvent(new Event('compositionstart'))
    window.dispatchEvent(new Event('blur'))
    expect(observer.guards(enter)).toBe(false)

    observer.dispose()
    document.dispatchEvent(new Event('compositionstart'))
    expect(observer.guards(enter)).toBe(false)
  })
})
