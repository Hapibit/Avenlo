import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

describe('voice composer stylesheet and client session regressions', () => {
  it('aligns desktop trigger diameter, coarse touch targets, error hover contrast, floating error popover, and drops dead dot CSS', async () => {
    const css = await readFile(resolve(import.meta.dirname, '../src/client/LivePanel.module.css'), 'utf8')
    const coarseTrigger = new RegExp(
      '@media \\(max-width: 640px\\), \\(pointer: coarse\\)\\s*\\{[\\s\\S]*?\\.trigger\\s*\\{[^}]*width:\\s*40px;[^}]*height:\\s*40px;',
    )
    const errorHover = new RegExp([
      '\\.trigger\\[data-error\\]:hover:not\\(:disabled\\):not\\(\\[data-live\\]\\)\\s+\\.icon\\s*\\{[^}]*',
      'color-mix\\(in srgb, var\\(--dsw-alias-state-error-primary\\) 86%, var\\(--dsw-alias-ink-black\\)\\);',
    ].join(''))
    const errorPopover = new RegExp([
      '\\.errorPopover\\s*\\{[^}]*position:\\s*absolute;[^}]*right:\\s*0;',
      '[^}]*bottom:\\s*calc\\(100% \\+ 10px\\);[^}]*z-index:\\s*900;',
    ].join(''))
    expect(css).toMatch(/\.trigger\s*\{[^}]*width:\s*30px;[^}]*height:\s*30px;/)
    expect(css).toMatch(coarseTrigger)
    expect(css).toMatch(errorHover)
    expect(css).toMatch(errorPopover)
    expect(css).not.toContain('.errorDot')
  })

  it('routes session timing traces through console.debug instead of console.log', async () => {
    const source = await readFile(resolve(import.meta.dirname, '../src/client/session.ts'), 'utf8')
    expect(source).toContain('console.debug(`[avenlo-voice] +${elapsed}ms ${label}`)')
    expect(source).not.toContain('console.log(`[avenlo-voice]')
  })
})
