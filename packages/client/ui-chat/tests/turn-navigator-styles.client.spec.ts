/**
 * The turn rail as CSS text. The rail is a sibling of the transcript and
 * anchors to the scrollport's end edge; jsdom has no layout, so this reads
 * the declarations that place it and bound its visibility.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const css = readFileSync(fileURLToPath(new URL('../src/client/chat/TurnNavigator.module.css', import.meta.url)), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, ' ')

/** Declarations of the rule with exactly this selector, with whitespace collapsed. */
function declarationsOf(selector: string): string[] {
  const rule = new RegExp(`(?:^|[{}])\\s*${selector.replace(/[.[\]():*+^$\\]/g, '\\$&')}\\s*\\{([^{}]*)\\}`).exec(css)
  if (rule === null) throw new Error(`no \`${selector}\` rule`)
  return (rule[1] ?? '').split(';').map(part => part.replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/ \)/g, ')').trim()).filter(Boolean)
}

describe('Turn rail placement', () => {
  it('anchors the rail to the end edge of the transcript padding', () => {
    expect(declarationsOf('.slot')).toEqual(expect.arrayContaining([
      'position: absolute', 'right: 0', 'left: 0',
      'padding-inline: calc(var(--dsh-composer-side-clearance) + 16px)',
    ]))
    expect(declarationsOf('.frame')).toContain('right: 12px')
  })

  it('stays sticky inside the shared Conversation scrollport', () => {
    expect(css).toContain(':global([data-conversation-scroll]) .slot')
  })

  it('queries the transcript width and hides itself on narrow columns', () => {
    expect(declarationsOf('.slot')).toContain('container-type: inline-size')
    expect(css).toMatch(/@container \(max-width: 900px\) \{\s*\.frame \{\s*display: none;/)
  })
})
