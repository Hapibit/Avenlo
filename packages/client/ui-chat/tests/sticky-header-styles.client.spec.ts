/**
 * Pinned collapsible headers as CSS text. jsdom has no layout, so the
 * rendering specs pin which DOM anchors the selectors key on but cannot show
 * whether the pinning declarations resolve; these read the declarations the
 * pinning and the stacking rank depend on.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const read = (name: string): string =>
  readFileSync(fileURLToPath(new URL(`../src/client/chat/${name}`, import.meta.url)), 'utf8')

function declarationsFrom(source: string, selector: string): string[] {
  const declarationText = source.replace(/\/\*[\s\S]*?\*\//g, ' ')
  const rule = new RegExp(`(?:^|[{}])\\s*${selector.replace(/[.[\]():*+^$\\]/g, '\\$&')}\\s*\\{([^{}]*)\\}`).exec(declarationText)
  if (rule === null) throw new Error(`no \`${selector}\` rule`)
  return (rule[1] ?? '').split(';').map(part => part.trim()).filter(Boolean)
}

describe('pinned collapsible headers', () => {
  it('pins an open Think header to the scrollport top and masks the prose under it', () => {
    expect(
      declarationsFrom(read('ReasoningRow.module.css'), '.root[data-expanded] [data-open] [data-disclosure-header]'),
    ).toEqual(expect.arrayContaining([
      'position: sticky',
      'top: 0',
      'z-index: 1',
      'background: var(--dsw-alias-bg-base)',
    ]))
  })

  it('pins an expanded compaction header to the scrollport top above its inline summary', () => {
    const css = read('MessageItem.module.css')
    expect(declarationsFrom(css, '.compactionRow')).toEqual(expect.arrayContaining([
      '--dsh-compaction-header-height: calc(24px + var(--dsh-content-font-delta, 0px))',
    ]))
    expect(declarationsFrom(css, '.compactionButton')).toEqual(expect.arrayContaining([
      'height: var(--dsh-compaction-header-height)',
    ]))
    expect(declarationsFrom(css, '.compactionRow[data-expanded] .compactionHeader')).toEqual(expect.arrayContaining([
      'position: sticky',
      'top: 0',
      'z-index: 7',
      'background: var(--dsw-alias-bg-base)',
    ]))
    expect(css).toMatch(/\.compactionBody\s*\{/)
  })
})
