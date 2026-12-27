/**
 * Stylesheet contracts for Avenlo settings theme tokens and controls:
 * - Light and dark palettes define `--dsw-alias-settings-canvas-fill`,
 *   `--dsw-alias-settings-well-fill`, and `--avenlo-meter-track`.
 * - `AppearanceRow` keeps a 3-column segmented control in narrow containers and
 *   elevates `.selected` on `--dsw-alias-bg-layer-3`.
 * - `FontSizeRow` renders `.control` as one unified `0.5px`-bordered composite stepper using settings input tokens
 *   and uplifts touch targets under `@media (max-width: 688px), (pointer: coarse)`.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { atRuleBlock, parseRules } from './stylesheet-scan.ts'

const read = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')

const platformCss = read('../src/styles/design-platform.css')
const appearanceCss = read('../src/client/AppearanceRow.module.css')
const fontSizeCss = read('../src/client/FontSizeRow.module.css')

function tokenValue(css: string, selector: string, token: string): string | undefined {
  return parseRules(css)
    .filter(rule => rule.selectors.includes(selector))
    .flatMap(rule => rule.declarations)
    .findLast(([property]) => property === token)?.[1]
}

describe('settings theme tokens and controls', () => {
  it('defines settings canvas, recessed well, and meter track tokens for both light and dark palettes', () => {
    expect(tokenValue(platformCss, 'body', '--dsw-alias-settings-canvas-fill'))
      .toBe('var(--dsw-alias-bg-document-preview)')
    expect(tokenValue(platformCss, 'body', '--dsw-alias-settings-well-fill'))
      .toBe('rgb(240, 242, 245)')
    expect(tokenValue(platformCss, 'body', '--avenlo-meter-track'))
      .toBe('rgb(232, 235, 240)')
    expect(tokenValue(platformCss, 'body[data-ds-dark-theme]', '--dsw-alias-settings-canvas-fill'))
      .toBe('var(--dsw-alias-bg-document-preview)')
    expect(tokenValue(platformCss, 'body[data-ds-dark-theme]', '--dsw-alias-settings-well-fill'))
      .toBe('rgb(32, 33, 36)')
    expect(tokenValue(platformCss, 'body[data-ds-dark-theme]', '--avenlo-meter-track'))
      .toBe('rgb(62, 63, 67)')
  })

  it('keeps AppearanceRow compact 3-column on narrow containers and elevates selected pill on bg-layer-3', () => {
    const rules = parseRules(appearanceCss)
    const selected = new Map(rules
      .filter(rule => rule.selectors.includes('.selected'))
      .flatMap(rule => rule.declarations))
    expect(selected.get('background')).toBe('var(--dsw-alias-bg-layer-3)')
    expect(selected.get('border-color')).toBe('var(--dsw-alias-border-l2)')

    const narrow = atRuleBlock(appearanceCss, '@container appearance (max-width: 359px)')
    expect(narrow).toBeDefined()
    if (narrow === undefined) {
      throw new Error('Expected @container appearance (max-width: 359px) block')
    }
    const narrowRules = parseRules(appearanceCss.slice(narrow.start + 1, narrow.end))
    const narrowRow = new Map(narrowRules
      .filter(rule => rule.selectors.includes('.cubeRow'))
      .flatMap(rule => rule.declarations))
    const narrowCube = new Map(narrowRules
      .filter(rule => rule.selectors.includes('.themeCube'))
      .flatMap(rule => rule.declarations))
    expect(narrowRow.get('grid-template-columns')).toBe('repeat(3, minmax(0, 1fr))')
    expect(narrowCube.get('padding')).toBe('10px 6px')
  })

  it('styles FontSizeRow .control as a unified 0.5px bordered composite stepper with mobile touch targets', () => {
    const touchPrelude = '@media (max-width: 688px), (pointer: coarse)'
    const touch = atRuleBlock(fontSizeCss, touchPrelude)
    expect(touch).toBeDefined()
    if (touch === undefined) {
      throw new Error(`Expected ${touchPrelude} block`)
    }

    const baseCss = `${fontSizeCss.slice(0, fontSizeCss.indexOf(touchPrelude))}${fontSizeCss.slice(touch.end + 1)}`
    const control = new Map(parseRules(baseCss)
      .filter(rule => rule.selectors.includes('.control'))
      .flatMap(rule => rule.declarations))
    expect(control.get('border')).toBe('0.5px solid var(--dsw-alias-settings-input-stroke)')
    expect(control.get('background')).toBe('var(--dsw-alias-settings-input-fill)')
    expect(control.get('min-height')).toBe('34px')
    expect(control.get('border-radius')).toBe('var(--dsw-radius-sm)')

    const touchRules = parseRules(fontSizeCss.slice(touch.start + 1, touch.end))
    const touchControl = new Map(touchRules
      .filter(rule => rule.selectors.includes('.control'))
      .flatMap(rule => rule.declarations))
    const touchArrow = new Map(touchRules
      .filter(rule => rule.selectors.includes('.arrow'))
      .flatMap(rule => rule.declarations))
    const touchExpander = new Map(touchRules
      .filter(rule => rule.selectors.includes('.expander'))
      .flatMap(rule => rule.declarations))
    expect(touchControl.get('min-height')).toBe('40px')
    expect(touchArrow.get('min-width')).toBe('28px')
    expect(touchArrow.get('min-height')).toBe('20px')
    expect(touchExpander.get('min-width')).toBe('36px')
    expect(touchExpander.get('min-height')).toBe('36px')
  })
})
