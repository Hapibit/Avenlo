/** Conversation navigation spacing preserves the right-pane header alignment. */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const css = readFileSync(new URL('../src/client/skeleton/ConversationRoot.module.css', import.meta.url), 'utf8')

describe('conversation header geometry', () => {
  it('keeps the single-line header at the shared 76px height', () => {
    expect(css.match(/\.header\s*\{([^}]*)\}/)?.[1]).toContain('min-height: 76px')
    expect(css.match(/\.viewTabs\s*\{([^}]*)\}/)?.[1]).toContain('min-height: 25px')
    expect(css.match(/\.tab\s*\{([^}]*)\}/)?.[1]).toContain('min-height: 25px')
    expect(css.match(/\.tab\s*\{([^}]*)\}/)?.[1]).toContain('padding: 0 0 9px')
  })

  it('uses 24px between view labels and aligns the tab row column gap', () => {
    expect(css.match(/\.viewTabs\s*\{([^}]*)\}/)?.[1]).toContain('gap: 24px')
    expect(css.match(/\.tabs\s*\{([^}]*)\}/)?.[1]).toContain('gap: 16px 24px')
  })

  it('scopes non-macOS sessionless header collapse to desktop and preserves mobile clearance at <= 688px', () => {
    const desktopBlock = css.match(/@media\s*\(min-width:\s*689px\)\s*\{([\s\S]*?)\n\}/u)?.[1]
    expect(desktopBlock).toBeDefined()
    expect(desktopBlock).toContain(":global(html:not([data-platform='darwin'])) .headerSessionless")
    expect(desktopBlock).toContain('padding-top: 0')
    expect(desktopBlock).toContain('min-height: 0')

    // Ensure no unscoped top-level non-darwin sessionless collapse remains outside the desktop media query
    const withoutDesktopBlock = css.replace(/@media\s*\(min-width:\s*689px\)\s*\{[\s\S]*?\n\}/gu, '')
    expect(withoutDesktopBlock).not.toContain(":global(html:not([data-platform='darwin'])) .headerSessionless")

    const mobileBlock = css.match(/@media\s*\(max-width:\s*688px\)\s*\{([\s\S]*?)\n\}/u)?.[1]
    expect(mobileBlock).toBeDefined()
    const mobileSessionless = mobileBlock?.match(/\.headerSessionless\s*\{([^}]*)\}/u)?.[1]
    expect(mobileSessionless).toContain('min-height: 48px')
    expect(mobileSessionless).toContain('padding-top: 8px')
  })
})
