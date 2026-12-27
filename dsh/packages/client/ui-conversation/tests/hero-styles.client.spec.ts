/** Hero chrome omits the preview badge and restores the static aurora backdrop token. */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const heroCss = readFileSync(fileURLToPath(new URL('../src/client/skeleton/HeroShell.module.css', import.meta.url)), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, ' ')
const rootCss = readFileSync(fileURLToPath(new URL('../src/client/skeleton/ConversationRoot.module.css', import.meta.url)), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, ' ')
const inputCss = readFileSync(fileURLToPath(new URL('../src/client/skeleton/InputBar.module.css', import.meta.url)), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, ' ')

describe('Hero and composer visual restoration styles', () => {
  it('omits .previewBadge from HeroShell.module.css', () => {
    expect(heroCss).not.toContain('.previewBadge')
  })

  it('restores the hero aurora background token in ConversationRoot.module.css', () => {
    expect(rootCss).toContain('background: var(--avenlo-bg-hero-aurora, var(--dsw-alias-bg-base))')
  })

  it('restores the primary gradient token on the InputBar send control', () => {
    expect(inputCss).toContain('var(--avenlo-gradient-primary, var(--dsw-alias-button-primary-fill))')
    expect(inputCss).toContain('var(--avenlo-gradient-primary-hover, var(--dsw-alias-button-primary-hover))')
  })
})
