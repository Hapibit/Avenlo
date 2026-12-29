/** Sidebar shell style contracts shared with its slot-owned controls. */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const css = readFileSync(fileURLToPath(new URL('../src/client/SidebarRoot.module.css', import.meta.url)), 'utf8')

/**
 * Split a selector list at its top-level commas, keeping commas inside `:is()`, `:where()` and `:not()`.
 * @param list - selector list text.
 * @returns the trimmed complex selectors.
 */
function selectorsOf(list: string): string[] {
  const out: string[] = []
  let depth = 0
  let start = 0
  for (let index = 0; index < list.length; index++) {
    const char = list[index]
    if (char === '(') depth++
    else if (char === ')') depth--
    else if (char === ',' && depth === 0) {
      out.push(list.slice(start, index).trim())
      start = index + 1
    }
  }
  out.push(list.slice(start).trim())
  return out
}

/**
 * Declarations of one exact selector, keyed by property.
 * @param selector - exact selector text.
 * @returns the normalized declarations, or undefined when absent.
 */
function declarations(selector: string): Map<string, string> | undefined {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, ' ')
  for (const [, selectorList = '', body = ''] of withoutComments.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const normalized = selectorsOf(selectorList).map(part => part.slice(part.lastIndexOf('{') + 1).trim())
    if (!normalized.includes(selector)) continue
    const found = new Map<string, string>()
    for (const part of body.split(';')) {
      const colon = part.indexOf(':')
      if (colon === -1) continue
      found.set(part.slice(0, colon).trim(), part.slice(colon + 1).trim().replace(/\s+/g, ' '))
    }
    return found
  }
  return undefined
}

/** Declarations of the reduced-motion block, which disables every sidebar transition. */
function reducedMotion(): string {
  return css.match(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*)\n\}/u)?.[1] ?? ''
}

describe('SidebarRoot.module.css', () => {
  it('uses a compact expanded navigation gap without shrinking the collapsed rail spacing', () => {
    expect(declarations('.panelList')?.get('gap')).toBe('2px')
    expect(declarations('.collapsed .panelList')?.get('gap')).toBe('12px')
  })

  it('fits expanded navigation into 30px rows with 8px horizontal padding and 36px collapsed controls', () => {
    const row = declarations('.panelRow')
    expect(row?.get('min-height')).toBe('30px')
    expect(row?.get('padding')).toBe('0 8px')
    expect(row?.get('line-height')).toBe('20px')
    expect(row?.get('box-sizing')).toBe('border-box')
    expect(row?.get('border')).toBe('none')
    expect(row?.get('border-radius')).toBe('var(--dsw-radius-sm)')
    expect(declarations('.collapsed .panelRow')?.get('width')).toBe('36px')
    expect(declarations('.collapsed .panelRow')?.get('height')).toBe('36px')
    expect(declarations('.collapsed .panelRow')?.get('padding')).toBe('0')
  })

  it('owns a shared scrollport with the old 12px shell inset and container-query hooks for the section', () => {
    const root = declarations('.root')
    const scrollport = declarations('.scrollArea')
    expect(root?.get('--dsh-sidebar-inline-padding')).toBe('12px')
    expect(root?.get('padding')).toBe('6px var(--dsh-sidebar-inline-padding)')
    expect(declarations('.scrollRegion')?.get('flex')).toBe('1')
    expect(declarations('.scrollRegion')?.get('min-height')).toBe('0')
    expect(declarations('.root:not(.collapsed) .scrollRegion')?.get('container-type')).toBe('size')
    expect(declarations('.scrollRegion')?.get('container-type')).toBeUndefined()
    expect(scrollport?.get('display')).toBe('flex')
    expect(scrollport?.get('flex-direction')).toBe('column')
    expect(scrollport?.get('overflow-y')).toBe('auto')
    expect(scrollport?.get('overflow-x')).toBe('hidden')
    expect(scrollport?.get('margin-left')).toBe('-4px')
    expect(scrollport?.get('margin-right')).toBe('calc(-1 * var(--dsh-sidebar-inline-padding))')
    expect(scrollport?.get('padding-left')).toBe('4px')
    expect(declarations('.regionArea')?.get('flex')).toBe('1')
    expect(declarations('.regionArea')?.get('min-height')).toBe('0')
    expect(declarations('.regionArea')?.get('overflow')).toBe('hidden')
  })

  it('hides the expanded viewport scrollbar and publishes its scroll state to the section', () => {
    const expanded = declarations('.root:not(.collapsed) .scrollArea')
    expect(expanded?.get('container-type')).toBe('scroll-state')
    expect(expanded?.get('scrollbar-width')).toBe('none')
    expect(declarations('.root:not(.collapsed) .scrollArea::-webkit-scrollbar')?.get('display')).toBe('none')
  })

  it('keeps the old expanded spacing separate from rail and caption controls', () => {
    expect(declarations('.logoRow')?.get('padding')).toBe('8px 0 8px 4px')
    expect(declarations('.logoRow')?.get('margin-bottom')).toBe('4px')
    expect(declarations('.twoPane .logoRow')?.get('height')).toBe('34px')
    expect(declarations('.twoPane .logoRow')?.get('padding')).toBe('0 2px 0 8px')
    expect(declarations('.twoPane .logoRow')?.get('margin-bottom')).toBe('6px')
    expect(declarations('.newSession')?.get('height')).toBe('34px')
    expect(declarations('.newSession')?.get('padding')).toBe('6px 12px')
    expect(declarations('.newSession')?.get('margin')).toBe('0 2px 10px')
    expect(declarations('.twoPane .newSession')?.get('height')).toBe('30px')
    expect(declarations('.twoPane .newSession')?.get('padding')).toBe('0 8px')
    expect(declarations('.newSessionContent')?.get('justify-content')).toBe('center')
    expect(declarations('.twoPane .newSessionContent')?.get('justify-content')).toBe('flex-start')
    expect(declarations('.twoPane .newSessionContent')?.get('gap')).toBe('8px')
    expect(declarations('.topStrip')?.get('height')).toBe('52px')
    expect(declarations('.root.collapsed')?.get('padding')).toBe('18px 10px 6px')
    expect(css).not.toContain(':not(.fading)')
  })

  it('uses the darwin glass tokens for New Session colors and fades between palettes', () => {
    const darwin = ":global([data-platform='darwin'])"
    expect(declarations(`${darwin} .newSession`)?.get('background')).toBe('var(--dsw-specific-sidebar-glass-fill)')
    expect(declarations(`${darwin} .newSession`)?.get('transition')).toBe('background-color var(--ds-transition-duration) var(--ds-ease-in-out)')
    expect(declarations(`${darwin} .newSession:hover`)?.get('background')).toBe('var(--dsw-specific-sidebar-glass-hover)')
    expect(declarations(`${darwin} .collapsed .newSession`)?.get('background')).toBe('var(--dsw-specific-sidebar-glass-collapsed-fill)')
    expect(declarations(`${darwin} .collapsed .newSession:hover`)?.get('background')).toBe('var(--dsw-specific-sidebar-glass-collapsed-hover)')
    expect(css).not.toContain('data-ds-dark-theme')
  })

  it('moves the upper controls while the settings seat only fades', () => {
    const animation = 'rail-in 150ms var(--ds-ease-in-out) backwards'
    for (const selector of ['.railIn .iconButton', '.railIn .newSession', '.railIn .regionArea']) {
      expect(declarations(selector)?.get('animation')).toBe(animation)
    }
    expect(declarations('.railIn .footArea')?.get('animation')).toBe(
      'rail-fade-in 150ms var(--ds-ease-in-out) backwards',
    )
    expect(css).toMatch(
      /@keyframes rail-in\s*\{\s*from\s*\{\s*opacity: 0;\s*transform: translateX\(49px\);\s*}\s*}/,
    )
    expect(css).toMatch(/@keyframes rail-fade-in\s*\{\s*from\s*\{\s*opacity: 0;\s*}\s*}/)
  })

  it('gives shell rail controls the same base anchor for their shared translation', () => {
    expect(declarations('.collapsed .logoRow')?.get('justify-content')).toBe('flex-start')
    expect(declarations('.collapsed .newSession')?.get('align-self')).toBe('flex-start')
    expect(declarations('.collapsed .newSession')?.get('width')).toBe('36px')
  })

  it('keeps full-size brand artwork', () => {
    expect(declarations('.brandIdentity')?.get('gap')).toBe('8px')
    expect(declarations('.brandIdentity')?.get('height')).toBe('24px')
    expect(declarations('.brandName')?.get('height')).toBe('24px')
    expect(declarations('.brandName')?.get('line-height')).toBe('24px')
    expect(declarations('.brandName')?.get('font-size')).toBe('18px')
    expect(declarations('.fallbackBrandName')?.get('font-size')).toBe('17px')
    expect(declarations('.fallbackBrandName')?.get('white-space')).toBe('nowrap')
  })

  it('lays panel trailing content after the title and reserves room for the unpin action', () => {
    const trailing = declarations('.panelTrailing')
    expect(trailing?.get('flex')).toBe('none')
    expect(trailing?.get('margin-left')).toBe('auto')
    expect(trailing?.has('position')).toBe(false)
    expect(declarations(".panelEntry[data-unpinnable='true'] .panelRow")?.get('padding-right')).toBe('32px')
    expect(declarations('.panelUnpin')?.get('position')).toBe('absolute')
    expect(declarations('.panelUnpin')?.get('opacity')).toBeUndefined()
  })

  it('swaps panel trailing content for the unpin action on hover or keyboard focus', () => {
    const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, ' ')
    expect(withoutComments.replace(/\s+/g, ' ')).toContain(
      '.panelEntry:has(.panelUnpin):hover .panelTrailing, .panelEntry:has(.panelUnpin):has(:focus-visible) .panelTrailing { opacity: 0; }',
    )
    expect(withoutComments).toContain('.panelEntry:hover .panelUnpin,')
    expect(withoutComments).toContain('.panelEntry:has(:focus-visible) .panelUnpin { opacity: 1; }')
  })

  it('pins panel trailing content over the collapsed rail icon top trailing corner', () => {
    const collapsed = declarations('.collapsed .panelTrailing')
    expect(collapsed?.get('position')).toBe('absolute')
    expect(collapsed?.get('right')).toBe('4px')
    expect(collapsed?.get('top')).toBe('4px')
  })

  it('keeps the persistent 56px rail geometry and macOS top strip', () => {
    expect(declarations('.twoPane .iconRail .railBtn')?.get('width')).toBe('34px')
    expect(declarations('.twoPane .iconRail .railBtn')?.get('height')).toBe('34px')
    expect(declarations('.twoPane .iconRail .railBtn')?.get('border-radius')).toBe('var(--dsw-radius-sm)')
    expect(declarations('.twoPane .iconRail .railToggle')?.get('width')).toBe('34px')
    expect(declarations('.twoPane .iconRail .railPanelList')?.get('gap')).toBe('6px')
    expect(declarations('.twoPane .iconRail .railPanelList')?.get('margin-bottom')).toBe('0')
    expect(declarations('.topStrip + .logoRow')?.get('margin-top')).toBe('-12px')
    expect(css).not.toContain('data-sidebar-drawer')
  })

  it('keeps reduced-motion overrides for collapse animations and the scrollbar fade delay', () => {
    const reduced = reducedMotion()
    for (const selector of ['.wide', '.fading > *', '.railIn .iconButton', '.railIn .regionArea']) {
      expect(reduced).toContain(selector)
    }
    expect(reduced).toContain('transition: none;')
    expect(reduced).toContain('animation: none;')
    expect(reduced).toMatch(/\.root\.quietBars\s*\{\s*transition-duration:\s*0s;\s*\}/)
  })

  it('supports width easing while tracks animate', () => {
    expect(declarations('.root[data-sidebar-animating]')?.get('transition'))
      .toBe('width var(--dsw-duration-fast, 150ms) var(--ds-ease-in-out)')
    expect(reducedMotion()).toContain('.root[data-sidebar-animating]')
  })

  it('fades column transitions during the single palette-switch frame', () => {
    expect(css).toMatch(/:global\(html\[data-theme-switching\]\)\s+\.panelRow,/)
    expect(css).toContain(':global(html[data-theme-switching]) .companionRow,')
    expect(css).toMatch(/:global\(html\[data-theme-switching\]\)\s+\.fading\s*>\s*\*\s*\{\s*transition:\s*none;\s*\}/)
  })
})
