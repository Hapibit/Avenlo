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

it('restores the pre-0.4 flex panel, 204px nav rail, and 48px header', () => {
  expect(css).toMatch(
    /\.panel\s*\{[^}]*display:\s*flex;[^}]*width:\s*min\(880px, calc\(100vw - 48px\)\);[^}]*background:\s*var\(--dsw-alias-bg-layer-2\);/,
  )
  const desktopPanel = css.match(/\.panel\s*\{([^}]*)\}/)?.[1] ?? ''
  expect(desktopPanel).not.toContain('grid-template')
  expect(css).not.toContain('grid-template-areas')
  expect(css).toMatch(
    /\.nav\s*\{[^}]*width:\s*204px;[^}]*padding:\s*0 10px 14px;[^}]*background:\s*var\(--dsw-alias-settings-nav-fill\);/,
  )
  expect(css).toMatch(/\.navTitle\s*\{[^}]*height:\s*48px;[^}]*padding:\s*0 10px;[^}]*font-size:\s*15px;/)
  expect(css).toMatch(/\.navCell\s*\{[^}]*height:\s*34px;[^}]*font-size:\s*13px;/)
  expect(css).toMatch(/\.header\s*\{[^}]*height:\s*48px;[^}]*padding:\s*8px 16px 8px 28px;/)
  expect(css).toMatch(/\.options\s*\{[^}]*padding:\s*16px 28px 36px;/)
  expect(css).not.toContain('.sectionStage')
  expect(css).not.toContain('settingsSectionIn')
  const desktopOptions = css.match(/\.options\s*\{([^}]*)\}/)?.[1] ?? ''
  expect(desktopOptions).not.toContain('mask-image')
})

it('restores the old nav hover/active typography and icon coloring rules', () => {
  expect(css).toContain('@media (hover: hover) and (pointer: fine)')
  expect(css).toMatch(
    /\.navCell:hover:not\(\.active\)\s*\{[^}]*background:\s*var\(--dsw-specific-sidebar-nav-item-hover\);/,
  )
  expect(css).toMatch(
    /\.navCell\.active\s*\{[^}]*background:\s*var\(--dsw-specific-sidebar-nav-item-active\);[^}]*font-weight:\s*600;/,
  )
  expect(css).toMatch(/\.navIcon\s*\{[^}]*color:\s*var\(--dsw-alias-label-tertiary\);/)
  expect(css).toMatch(/\.navCell:hover \.navIcon\s*\{[^}]*color:\s*var\(--dsw-alias-label-secondary\);/)
  expect(css).toMatch(/\.navCell\.active \.navIcon\s*\{[^}]*color:\s*var\(--dsw-alias-state-business-primary\);/)
})

it('matches the <= 688px mobile sheet contract with 40px targets and scroll fades', () => {
  expect(css).toContain('@media (max-width: 688px)')
  expect(css).not.toContain('@media (max-width: 767px)')
  expect(css).toMatch(/@media \(max-width: 688px\)\s*\{[\s\S]*?\.close\s*\{[^}]*width:\s*40px;[^}]*height:\s*40px;/)
  expect(css).toMatch(/\.actions button\s*\{[^}]*min-height:\s*40px;/)
  expect(css).toMatch(/\.options\s*\{[^}]*padding:\s*12px 16px 56px;/)
  expect(css).toContain('mask-image: linear-gradient(to right, #000 calc(100% - 48px), transparent 100%);')
  expect(css).not.toContain('mask-image: linear-gradient(to bottom,')
  expect(css).not.toContain('padding: 0 160px 0 0;')
})

it('renders General as one flat item column without page headings or cards', () => {
  expect(generalCss).toMatch(
    /\.section\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*width:\s*100%;/,
  )
  expect(generalCss).toContain(".section > :global([data-slot='settings.general.item']) > :last-child")
  expect(generalCss).toContain(".section > :global([data-slot='settings.general.item']) > :last-child > :last-child")
  expect(generalCss).toContain('border-bottom: none;')
  expect(generalCss).not.toContain('.card')
  expect(generalCss).not.toContain('.title')
  expect(generalCss).not.toContain('@media (max-width: 688px)')
})

it('keeps Open configuration file as the old outline button without custom trigger chrome', () => {
  expect(documentActionCss).toMatch(/\.action\s*\{[^}]*gap:\s*8px;/)
  expect(documentActionCss).not.toContain('.trigger')
  expect(documentActionCss).not.toContain('@media (max-width: 688px)')
})
