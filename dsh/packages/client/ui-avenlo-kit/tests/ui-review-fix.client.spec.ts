import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

describe('F-19 UI review fix: stopped status uses semantic amber warning dot', () => {
  it('shows the warning StateDot on stopped statusPill with semantic warning token and no data-ds-dark-theme', () => {
    const css = readFileSync(
      resolve(import.meta.dirname, '../src/client/tool-cards/AvenloToolCard.module.css'),
      'utf8',
    )
    expect(css).not.toContain('data-ds-dark-theme')
    expect(css).not.toMatch(/\.statusPill\[data-status=['"]stopped['"]\]\s*>\s*:first-child\s*\{[^}]*display:\s*none/su)
    const stoppedRule = /\.statusPill\[data-status=['"]stopped['"]\]\s*\{([^}]*)\}/u.exec(css)?.[1] ?? ''
    expect(stoppedRule).toContain('--dsw-alias-state-warn-primary')
  })
})
