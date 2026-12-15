/** This stylesheet scan uses filesystem URLs, like the elevation and corner-shape specs. */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { parseRules } from './stylesheet-scan.ts'

const rules = parseRules(readFileSync(
  fileURLToPath(new URL('../src/styles/design-platform.css', import.meta.url)), 'utf8'))

function luminance(rgb: string): number {
  const channels = /^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/.exec(rgb)
  if (!channels) throw new Error(`Expected an opaque RGB color, received ${rgb}`)
  function linear(channel: string): number {
    const value = Number(channel) / 255
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * linear(channels[1]!) + 0.7152 * linear(channels[2]!) + 0.0722 * linear(channels[3]!)
}

it.each(['light', 'dark'])('keeps %s semantic hues distinct and readable against meter tracks', (mode) => {
  const selectors = mode === 'light' ? [':root', 'body'] : ['body[data-ds-dark-theme]']
  const tokens = new Map(rules.filter(rule => rule.selectors.some(s => selectors.includes(s))).flatMap(rule => rule.declarations))
  const backgrounds = ['--dsw-alias-bg-layer-2', '--avenlo-meter-track', '--dsw-alias-bg-layer-1', '--dsw-alias-bg-document-preview']
  const colors = new Set([tokens.get('--dsw-alias-state-business-primary')])
  for (const hue of ['iris', 'jade', 'coral', 'amber', 'sky', 'violet', 'mint', 'sage', 'blush', 'copper', 'slate', 'tangerine']) {
    const color = tokens.get(`--avenlo-hue-${hue}`)!
    expect(colors.has(color), hue).toBe(false)
    colors.add(color)
    const fill = luminance(color)
    for (const name of backgrounds) {
      const surface = luminance(tokens.get(name)!)
      expect((Math.max(surface, fill) + 0.05) / (Math.min(surface, fill) + 0.05), `${hue} on ${name}`).toBeGreaterThanOrEqual(3)
    }
  }
})

it.each(['light', 'dark'])('keeps %s primary button text readable at rest and on hover', (mode) => {
  const selector = mode === 'light' ? 'body' : 'body[data-ds-dark-theme]'
  const tokens = new Map(rules.filter(rule => rule.selectors.includes(selector)).flatMap(rule => rule.declarations))
  const label = tokens.get('--dsw-alias-label-primary-foreground')!
  const white = label === 'var(--dsw-static-neutral-00)' ? tokens.get('--dsw-static-neutral-00')! : label
  expect(white).toBe('rgb(255, 255, 255)')
  for (const state of ['fill', 'hover']) {
    const fill = luminance(tokens.get(`--dsw-alias-button-primary-${state}`)!)
    expect((luminance(white) + 0.05) / (fill + 0.05), state).toBeGreaterThanOrEqual(4.5)
  }
})
