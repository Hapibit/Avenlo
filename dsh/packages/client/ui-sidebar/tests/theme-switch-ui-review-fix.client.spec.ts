/** Sidebar transition suppression during palette switches (V-03). */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const css = readFileSync(
  fileURLToPath(new URL('../src/client/SidebarRoot.module.css', import.meta.url)),
  'utf8',
)

const GUARD_PATTERN = new RegExp([
  String.raw`:global\(html\[data-theme-switching\]\)\s+\.panelRow,`,
  String.raw`[\s\S]*?:global\(html\[data-theme-switching\]\)\s+\.companionRow,`,
  String.raw`[\s\S]*?:global\(html\[data-theme-switching\]\)\s+\.fading\s*>\s*\*\s*\{\s*transition:\s*none;\s*\}`,
].join(''))

describe('SidebarRoot theme-switching transition guard (V-03)', () => {
  it('suppresses transitions on sidebar rows, companion row, and fading children during data-theme-switching', () => {
    expect(css).toMatch(GUARD_PATTERN)
    expect(css).not.toContain('data-ds-dark-theme')
  })
})
