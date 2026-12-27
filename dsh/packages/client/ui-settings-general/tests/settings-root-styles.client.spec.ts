/** Settings carrier geometry is independent of contributed launcher markup. */
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const css = readFileSync(new URL('../src/client/SettingsRoot.module.css', import.meta.url), 'utf8')

it('keeps the indicator carrier full-width without inspecting account state', () => {
  expect(css).toMatch(/\.triggerRow\s*\{[^}]*width: 100%;[^}]*margin: 4px 0;/)
  expect(css).not.toContain('data-signed-out')
  expect(css).toMatch(/\.triggerRow\.railRow\s*\{[^}]*width: 36px;/)
})

it('preserves dark-mode surface hierarchy and non-inverted nav hover/active styling', () => {
  expect(css).toMatch(/\.panel\s*\{[^}]*background:\s*var\(--dsw-alias-settings-canvas-fill,\s*var\(--dsw-alias-bg-document-preview\)\);/)
  expect(css).toMatch(/\.nav\s*\{[^}]*background:\s*var\(--dsw-specific-sidebar-bg\);/)
  expect(css).toMatch(
    /@media \(hover: hover\)\s*\{\s*\.navCell:not\(\.active\):hover\s*\{[^}]*background:\s*var\(--dsw-specific-sidebar-nav-item-hover\);/,
  )
  expect(css).toMatch(
    /\.navCell\.active\s*\{[^}]*background:\s*var\(--dsw-specific-sidebar-nav-item-active\);/,
  )
  expect(css).toMatch(
    /\.navCell\.active\s*\{[^}]*color:\s*var\(--dsw-alias-label-primary\);[^}]*font-weight:\s*500;/,
  )
})

it('matches the <= 688px mobile sheet contract with 40px targets and scroll fades', () => {
  expect(css).toContain('@media (max-width: 688px)')
  expect(css).not.toContain('@media (max-width: 767px)')
  expect(css).toMatch(/\.close\s*\{[^}]*min-width:\s*40px;[^}]*min-height:\s*40px;/)
  expect(css).toMatch(/\.actions button\s*\{[^}]*min-width:\s*40px;[^}]*min-height:\s*40px;/)
  expect(css).toMatch(/\.navList\s*\{[^}]*scroll-padding-inline:\s*16px;/)
  expect(css).toMatch(/\.options\s*\{[^}]*padding:\s*0 16px 32px;/)
  expect(css).toMatch(
    /\.options\s*\{[^}]*mask-image:\s*linear-gradient\(to bottom, #000 0%, #000 calc\(100% - 28px\), transparent 100%\);/,
  )
})
