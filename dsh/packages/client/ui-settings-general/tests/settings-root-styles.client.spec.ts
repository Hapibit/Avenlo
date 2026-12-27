/** Settings carrier geometry is independent of contributed launcher markup. */
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const css = readFileSync(new URL('../src/client/SettingsRoot.module.css', import.meta.url), 'utf8')
const generalCss = readFileSync(new URL('../src/client/GeneralSection.module.css', import.meta.url), 'utf8')
const documentActionCss = readFileSync(new URL('../src/client/SettingsDocumentAction.module.css', import.meta.url), 'utf8')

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
  expect(css).toMatch(/\.header\s*\{[^}]*border-bottom:\s*0\.5px solid var\(--dsw-alias-border-l1\);/)
  expect(css).toContain('@media (max-width: 688px)')
  expect(css).not.toContain('@media (max-width: 767px)')
  expect(css).toMatch(/\.close\s*\{[^}]*min-width:\s*40px;[^}]*min-height:\s*40px;/)
  expect(css).toMatch(/\.actions button\s*\{[^}]*min-width:\s*40px;[^}]*min-height:\s*40px;/)
  expect(css).toMatch(/\.navList\s*\{[^}]*scroll-padding-inline:\s*16px;/)
  expect(css).toMatch(/\.options\s*\{[^}]*padding:\s*20px 24px 32px;/)
  expect(css).toMatch(/\.options\s*\{[^}]*padding:\s*12px 16px 48px;/)
  expect(css).toMatch(/\.options\s*\{[^}]*mask-image:\s*none;/)
})

it('hides the redundant GeneralSection title on mobile <= 688px and keeps Open configuration file quiet', () => {
  expect(generalCss).toMatch(/@media \(max-width: 688px\)\s*\{[\s\S]*\.title\s*\{[^}]*display:\s*none;/)
  expect(documentActionCss).toMatch(/\.trigger\s*\{[^}]*height:\s*32px;[^}]*border:\s*0;[^}]*background:\s*transparent;/)
  expect(documentActionCss).toMatch(/\.trigger\s*\{[^}]*color:\s*var\(--dsw-alias-label-secondary\);/)
  expect(documentActionCss).toMatch(
    /@media \(hover: hover\)\s*\{\s*\.trigger:hover:not\(:disabled\)\s*\{[^}]*background:\s*var\(--dsw-alias-interactive-bg-hover\);/,
  )
  expect(documentActionCss).toMatch(/@media \(max-width: 688px\), \(pointer: coarse\)\s*\{\s*\.trigger\s*\{[^}]*min-height:\s*40px;/)
})
