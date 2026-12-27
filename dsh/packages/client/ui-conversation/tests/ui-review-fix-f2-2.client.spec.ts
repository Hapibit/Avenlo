import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

function readCss(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
}

function declarationsOf(css: string, selector: string): Record<string, string> {
  const escaped = selector.replace(/[.[\]():*+^$\\'=]/g, '\\$&')
  const match = new RegExp(`(?:^|[{}])\\s*${escaped}\\s*\\{([^{}]*)\\}`).exec(css)
  if (match === null) throw new Error(`Missing rule \`${selector}\``)
  return Object.fromEntries(
    (match[1] ?? '')
      .split(';')
      .map(part => part.trim())
      .filter(Boolean)
      .map((part): [string, string] => {
        const colon = part.indexOf(':')
        return [
          part.slice(0, colon).trim(),
          part.slice(colon + 1).replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/ \)/g, ')').trim(),
        ]
      }),
  )
}

describe('F2-2 V-02: dual-sidebar narrow conversation width and InputBar wrapping', () => {
  const rootCss = readCss('../src/client/skeleton/ConversationRoot.module.css')
  const inputCss = readCss('../src/client/skeleton/InputBar.module.css')

  it('shrinks ConversationRoot content width floor adaptively on narrow columns without using percentages in a <length> property', () => {
    const body = declarationsOf(rootCss, '.body')
    const expr = body['--dsh-chat-content-width-resolved'] ?? ''
    expect(expr).toContain('min(680px, max(320px, calc(var(--dsh-conversation-column-width) - 32px)))')
    // Must stay pure <length> so @property --dsh-chat-content-width-resolved (syntax: '<length>') never invalidates to 0px.
    expect(expr).not.toContain('%')

    const evalWidth = (columnWidth: number): number => {
      const floor = Math.min(680, Math.max(320, columnWidth - 32))
      return Math.min(880, Math.max(floor, columnWidth * 0.64))
    }
    expect(evalWidth(520)).toBe(488)
    expect(evalWidth(640)).toBe(608)
    expect(evalWidth(1000)).toBe(680)
    expect(evalWidth(1400)).toBe(880)

    for (const selector of ['.viewArea', '.scrollBody', '.composerStack', '.composerSeat']) {
      expect(declarationsOf(rootCss, selector)['min-width'], selector).toBe('0')
    }
  })

  it('removes nowrap hard clipping on InputBar placeholder and prevents narrow-column overflow on notice, controls, and dock', () => {
    const placeholder = declarationsOf(inputCss, '.placeholder')
    expect(placeholder['white-space']).toBe('normal')
    expect(placeholder['overflow-wrap']).toBe('anywhere')
    expect(placeholder['min-width']).toBe('0')
    expect(placeholder['grid-area']).toBe('1 / 1')

    const grow = declarationsOf(inputCss, '.grow')
    expect(grow['display']).toBe('grid')
    expect(grow['min-width']).toBe('0')

    const notice = declarationsOf(inputCss, '.notice')
    expect(notice['min-width']).toBe('0')
    expect(notice['overflow-wrap']).toBe('anywhere')
    expect(notice['box-sizing']).toBe('border-box')

    expect(declarationsOf(inputCss, '.root')['min-width']).toBe('0')
    expect(declarationsOf(inputCss, '.card')['min-width']).toBe('0')
    expect(declarationsOf(inputCss, '.dock')['flex-wrap']).toBe('wrap')
    expect(declarationsOf(inputCss, '.dock')['min-width']).toBe('0')
    expect(declarationsOf(inputCss, '.tools')['flex-wrap']).toBe('wrap')
    expect(declarationsOf(inputCss, '.modes')['flex-wrap']).toBe('wrap')
    expect(declarationsOf(inputCss, '.trailing')['flex-wrap']).toBe('wrap')
    expect(declarationsOf(inputCss, '.select')['max-width']).toBe('min(220px, 100%)')
  })
})
