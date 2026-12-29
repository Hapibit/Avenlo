/** Avenlo frame material, narrow overlay drawer, and mobile rail contracts. */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const css = readFileSync(fileURLToPath(new URL('../src/client/AppFrame.module.css', import.meta.url)), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, ' ')

/**
 * Read the first rule for an exact selector, independently of CSS-module names.
 * @param selector - Selector whose declarations are inspected.
 * @param declaration - Optional declaration fragment for selectors with multiple rules.
 * @returns Whitespace-normalized declarations, or undefined when absent.
 */
function rule(selector: string, declaration = ''): string | undefined {
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .map(([, selectors = '', body = '']) => [selectors, body.trim().replace(/\s+/g, ' ')] as const)
    .find(([selectors, body]) => body.includes(declaration) && selectors.split(',').some(value => value.trim() === selector))?.[1]
}

/**
 * The body of every block of one at-rule.
 * @param prelude - The at-rule text before its block.
 * @returns The concatenated block bodies.
 */
function atRule(prelude: string): string {
  return [...css.matchAll(new RegExp(`${prelude.replace(/[()]/g, '\\$&')} \\{([\\s\\S]*?)\\n\\}`, 'gu'))].map(([, body]) => body).join(' ')
}

describe('AppFrame.module.css', () => {
  it('keeps the opaque base frame, sidebar fill, and centre seam', () => {
    expect(rule('.frame')).toContain('background: var(--dsw-alias-bg-base);')
    expect(rule('.sidebarCol')).toContain('background: var(--dsw-specific-sidebar-fill);')
    expect(rule('.centerCol')).toContain('background: var(--dsw-alias-bg-base);')
    expect(rule('.centerCol')).toContain('border-left: 0.5px solid var(--dsw-alias-border-l3);')
  })

  it('keeps the macOS translucent sidebar washes and reduced-transparency backing', () => {
    const material = rule(":global([data-platform='darwin']) .sidebarCol", 'background:')
    expect(material).toContain('linear-gradient(')
    expect(material).toContain('var(--dsw-specific-sidebar-wash-top)')
    expect(material).toContain('var(--dsw-specific-sidebar-wash-bottom)')
    expect(material).toContain('var(--dsw-specific-sidebar-tint)')
    expect(material).toContain('border-right: none;')
    const reduced = atRule('@media (prefers-reduced-transparency: reduce)')
    expect(reduced.replace(/\s+/g, ' ')).toContain('color-mix(in srgb, var(--dsw-specific-sidebar-fill) 90%, transparent)')
  })

  it('fades the overlay drawer backdrop and slides the sidebar drawer in', () => {
    expect(rule('.sidebarBackdrop')).toContain('background: var(--dsw-alias-bg-mask-1);')
    expect(rule('.sidebarBackdrop')).toContain('animation: sidebarBackdropIn 180ms ease-out;')
    expect(rule('.sidebarColOverlay')).toContain('box-shadow: var(--dsw-elevation-prominent);')
    expect(rule('.sidebarColOverlay')).toContain('animation: sidebarDrawerIn 220ms cubic-bezier(0.22, 1, 0.36, 1);')
    expect(css).toMatch(/@keyframes sidebarBackdropIn\s*\{\s*from\s*\{\s*opacity: 0;\s*\}\s*to\s*\{\s*opacity: 1;\s*\}\s*}/)
    expect(css).toMatch(
      /@keyframes sidebarDrawerIn\s*\{\s*from\s*\{\s*transform: translateX\(-100%\);\s*\}\s*to\s*\{\s*transform: translateX\(0\);\s*\}\s*}/,
    )
    expect(atRule('@media (prefers-reduced-motion: reduce)').replace(/\s+/g, ' '))
      .toContain('animation: sidebarBackdropIn 120ms ease-out;')
  })

  it('hides the mobile rail column and positions the leading seat flush at the top-left', () => {
    expect(rule('.frame[data-mobile-rail-hidden][data-sidebar-collapsed] .sidebarCol')).toContain('display: none;')
    expect(rule('.frame[data-mobile-rail-hidden] .centerCol')).toContain('border-left: none;')
    expect(rule('.frame[data-mobile-rail-hidden][data-sidebar-collapsed]'))
      .toContain('--dsh-frame-leading-clearance: 108px;')
    expect(rule('.frame[data-mobile-rail-hidden] .leadingSeat')).toContain('top: 8px;')
    expect(rule('.frame[data-mobile-rail-hidden] .leadingSeat')).toContain('left: 12px;')
    expect(rule('.leadingSeat')).toContain('top: 11px;')
    expect(rule('.leadingSeat')).toContain('left: 88px;')
  })

  it('eases tracks only while animating and pauses them during a drag', () => {
    expect(rule('.frame[data-animating]')).toContain('transition: grid-template-columns var(--ds-transition-duration-slow) var(--ds-ease-in-out);')
    expect(rule('.frame[data-dragging]')).toContain('transition: none;')
    expect(rule('.frame[data-animating] .handle')).toContain('transition: left var(--ds-transition-duration-slow) var(--ds-ease-in-out);')
    expect(rule('.frame[data-rightbar-fullscreen]')).toContain('transition: none;')
  })
})
