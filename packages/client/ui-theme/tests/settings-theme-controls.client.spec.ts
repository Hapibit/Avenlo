/**
 * Stylesheet contracts for Avenlo settings theme tokens and controls:
 * - Light and dark palettes define `--dsw-alias-settings-canvas-fill`,
 *   `--dsw-alias-settings-well-fill`, and `--avenlo-meter-track`.
 * - `AppearanceRow` keeps three wrapping cubes with a selected blue-rim tint.
 * - `FontSizeRow` renders `.control` as a 36px hairline capsule with `.stepBtn`
 *   steppers and an integrated `.expander`, uplifting touch targets under
 *   `@media (max-width: 688px)`.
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

/** Drop every top-level `@media` block so base declarations can be read alone. */
function withoutMedia(css: string): string {
  let out = css
  for (;;) {
    const opening = out.indexOf('@media')
    if (opening === -1) return out
    const brace = out.indexOf('{', opening)
    let depth = 0
    let end = -1
    for (let index = brace; index < out.length; index += 1) {
      if (out[index] === '{') depth += 1
      else if (out[index] === '}') {
        depth -= 1
        if (depth === 0) { end = index; break }
      }
    }
    out = out.slice(0, opening) + out.slice(end + 1)
  }
}

describe('settings theme tokens and controls', () => {
  it('defines settings canvas, recessed well, and meter track tokens for both light and dark palettes', () => {
    expect(tokenValue(platformCss, 'body', '--dsw-alias-settings-nav-fill'))
      .toBe('var(--dsw-specific-sidebar-fill)')
    expect(tokenValue(platformCss, 'body', '--dsw-alias-settings-canvas-fill'))
      .toBe('var(--dsw-alias-bg-document-preview)')
    expect(tokenValue(platformCss, 'body', '--dsw-alias-settings-well-fill'))
      .toBe('var(--dsw-alias-bg-layer-2)')
    expect(tokenValue(platformCss, 'body', '--dsw-alias-settings-segment-active'))
      .toBe('var(--dsw-alias-bg-layer-3)')
    expect(tokenValue(platformCss, 'body', '--avenlo-meter-track'))
      .toBe('rgb(240, 242, 245)')
    expect(tokenValue(platformCss, 'body[data-ds-dark-theme]', '--dsw-alias-settings-nav-fill'))
      .toBe('var(--dsw-specific-sidebar-fill)')
    expect(tokenValue(platformCss, 'body[data-ds-dark-theme]', '--dsw-alias-settings-canvas-fill'))
      .toBe('var(--dsw-alias-bg-document-preview)')
    expect(tokenValue(platformCss, 'body[data-ds-dark-theme]', '--dsw-alias-settings-well-fill'))
      .toBe('rgb(32, 33, 36)')
    expect(tokenValue(platformCss, 'body[data-ds-dark-theme]', '--avenlo-meter-track'))
      .toBe('rgb(62, 63, 67)')
  })

  it('keeps the pre-upgrade canvas, hero, sidebar, and mesh-stage backgrounds', () => {
    expect(tokenValue(platformCss, 'body', '--dsw-alias-bg-base')).toBe('rgb(255, 255, 255)')
    expect(tokenValue(platformCss, 'body', '--avenlo-bg-canvas-gradient')).toBe('var(--dsw-alias-bg-base)')
    expect(tokenValue(platformCss, 'body', '--avenlo-bg-hero-aurora'))
      .toBe('linear-gradient(180deg, #fafafa 0%, #ffffff 34%, #ffffff 100%)')
    expect(tokenValue(platformCss, 'body', '--dsw-specific-sidebar-bg')).toBe('rgb(248, 249, 251)')
    expect(tokenValue(platformCss, 'body', '--avenlo-bg-sidebar-gradient')).toBe('var(--dsw-specific-sidebar-fill)')

    expect(tokenValue(platformCss, 'body[data-ds-dark-theme]', '--dsw-alias-bg-base')).toBe('rgb(37, 38, 41)')
    expect(tokenValue(platformCss, 'body[data-ds-dark-theme]', '--avenlo-bg-canvas-gradient')).toBe('var(--dsw-alias-bg-base)')
    expect(tokenValue(platformCss, 'body[data-ds-dark-theme]', '--avenlo-bg-hero-aurora'))
      .toBe('linear-gradient(180deg, #28292d 0%, var(--dsw-alias-bg-base) 38%)')
    expect(tokenValue(platformCss, 'body[data-ds-dark-theme]', '--dsw-specific-sidebar-bg')).toBe('rgb(28, 29, 32)')
    expect(tokenValue(platformCss, 'body[data-ds-dark-theme]', '--avenlo-bg-sidebar-gradient')).toBe('var(--dsw-specific-sidebar-fill)')

    expect(platformCss).toContain('--avenlo-mesh-stage')
    expect(platformCss).toContain('radial-gradient(')
  })

  it('keeps AppearanceRow three wrapping cubes with a single selected HIG border', () => {
    const rules = parseRules(withoutMedia(appearanceCss))
    const cubeRow = new Map(rules
      .filter(rule => rule.selectors.includes('.cubeRow'))
      .flatMap(rule => rule.declarations))
    expect(cubeRow.get('display')).toBe('flex')
    expect(cubeRow.get('flex-wrap')).toBe('wrap')

    const cube = new Map(rules
      .filter(rule => rule.selectors.includes('.themeCube'))
      .flatMap(rule => rule.declarations))
    expect(cube.get('flex')).toBe('1 1 180px')
    expect(cube.get('padding')).toBe('20px 32px')
    expect(cube.get('border-radius')).toBe('var(--dsw-radius-xl)')

    const selected = new Map(rules
      .filter(rule => rule.selectors.includes('.selected'))
      .flatMap(rule => rule.declarations))
    expect(selected.get('background')).toBe('var(--dsw-alias-settings-card-fill)')
    expect(selected.get('border')).toBe('1px solid var(--dsw-alias-state-business-primary)')
    expect(selected.get('box-shadow')).toBe('none')
    expect(selected.get('color')).toBe('var(--dsw-alias-state-business-primary)')
    expect(selected.get('font-weight')).toBe('500')

    const narrow = atRuleBlock(appearanceCss, '@media (max-width: 688px)')
    expect(narrow).toBeDefined()
    if (narrow === undefined) throw new Error('Expected @media (max-width: 688px) block')
    const narrowCube = new Map(parseRules(appearanceCss.slice(narrow.start + 1, narrow.end))
      .filter(rule => rule.selectors.includes('.themeCube'))
      .flatMap(rule => rule.declarations))
    expect(narrowCube.get('flex')).toBe('1 1 0')
    expect(narrowCube.get('padding')).toBe('10px 8px')
  })

  it('styles FontSizeRow as a 36px hairline capsule with integrated expander and mobile touch targets', () => {
    const baseRules = parseRules(withoutMedia(fontSizeCss))
    const control = new Map(baseRules
      .filter(rule => rule.selectors.includes('.control'))
      .flatMap(rule => rule.declarations))
    const stepper = new Map(baseRules
      .filter(rule => rule.selectors.includes('.stepper'))
      .flatMap(rule => rule.declarations))
    const stepBtn = new Map(baseRules
      .filter(rule => rule.selectors.includes('.stepBtn'))
      .flatMap(rule => rule.declarations))
    const expander = new Map(baseRules
      .filter(rule => rule.selectors.includes('.expander'))
      .flatMap(rule => rule.declarations))
    expect(control.get('height')).toBe('36px')
    expect(control.get('border')).toBe('0.5px solid var(--dsw-alias-settings-input-stroke, var(--dsw-alias-border-l3))')
    expect(control.get('border-radius')).toBe('var(--dsw-radius-md)')
    expect(control.get('overflow')).toBe('hidden')
    expect(stepper.get('min-width')).toBe('112px')
    expect(stepper.get('height')).toBe('100%')
    expect(stepBtn.get('width')).toBe('28px')
    expect(stepBtn.get('height')).toBe('28px')
    expect(expander.get('width')).toBe('32px')
    expect(expander.get('border-left')).toBe('0.5px solid var(--dsw-alias-border-l2)')

    const narrow = atRuleBlock(fontSizeCss, '@media (max-width: 688px)')
    expect(narrow).toBeDefined()
    if (narrow === undefined) throw new Error('Expected @media (max-width: 688px) block')
    const narrowRules = parseRules(fontSizeCss.slice(narrow.start + 1, narrow.end))
    const narrowRow = new Map(narrowRules
      .filter(rule => rule.selectors.includes('.row'))
      .flatMap(rule => rule.declarations))
    const narrowControl = new Map(narrowRules
      .filter(rule => rule.selectors.includes('.control'))
      .flatMap(rule => rule.declarations))
    const narrowStep = new Map(narrowRules
      .filter(rule => rule.selectors.includes('.stepBtn'))
      .flatMap(rule => rule.declarations))
    const narrowExpander = new Map(narrowRules
      .filter(rule => rule.selectors.includes('.expander'))
      .flatMap(rule => rule.declarations))
    expect(narrowRow.get('flex-direction')).toBe('column')
    expect(narrowControl.get('height')).toBe('44px')
    expect(narrowStep.get('width')).toBe('40px')
    expect(narrowStep.get('height')).toBe('40px')
    expect(narrowExpander.get('width')).toBe('40px')
    expect(narrowExpander.get('min-height')).toBe('40px')
  })
})
