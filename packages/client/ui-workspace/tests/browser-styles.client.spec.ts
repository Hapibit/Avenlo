/**
 * WorkspaceBrowser spacing contract, asserted against the CSS text on disk:
 * row fills share the shell's trailing inset, the stable scrollbar counts
 * inside it, and flat, grouped, and search views keep their intended rhythm.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const css = readFileSync(fileURLToPath(new URL('../src/client/rows/WorkspaceBrowser.module.css', import.meta.url)), 'utf8')
const rowsCss = readFileSync(fileURLToPath(new URL('../src/client/rows/Rows.module.css', import.meta.url)), 'utf8')

/**
 * Declarations of one selector rule, keyed by property with whitespace collapsed.
 * Declaration order and trailing semicolons are normalized away.
 * @param selector - one exact selector, including a leading dot for local classes.
 * @returns the rule's declarations, or undefined when no such rule exists.
 */
function declarationsFrom(source: string, selector: string): Map<string, string> | undefined {
  const withoutComments = source.replace(/\/\*[\s\S]*?\*\//g, ' ')
  const found = new Map<string, string>()
  for (const [, selectorList = '', body = ''] of withoutComments.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!selectorList.split(',').map(value => value.trim()).includes(selector)) continue
    for (const part of body.split(';')) {
      const colon = part.indexOf(':')
      if (colon === -1) continue
      found.set(part.slice(0, colon).trim(), part.slice(colon + 1).trim().replace(/\s+/g, ' '))
    }
  }
  return found.size === 0 ? undefined : found
}

const declarations = (selector: string): Map<string, string> | undefined => declarationsFrom(css, selector)
const rowDeclarations = (selector: string): Map<string, string> | undefined => declarationsFrom(rowsCss, selector)

describe('WorkspaceBrowser.module.css list', () => {
  it('hides touch timestamps without hiding pending-interaction labels', () => {
    const touch = /@media \(hover: none\) \{([\s\S]*?)\n\}/.exec(rowsCss)?.[1]
    expect(touch).toContain('.sessionRow .timestamp')
    expect(touch).not.toMatch(/\.sessionRow(?:\.selected)? \.time[\s,{]/)
    expect(rowDeclarations('.sessionRow .pinnedAction')?.get('order')).toBe('-1')
  })

  const root = declarations('.root')
  const listArea = declarations('.listArea')
  const list = declarations('.list')

  it('is the scrolling region', () => {
    expect(list).toBeDefined()
    expect(list!.get('overflow-y')).toBe('auto')
  })

  it('counts the themed scrollbar inside the shell trailing inset', () => {
    expect(root?.get('--dsh-session-list-edge-inset')).toBe('var(--dsh-sidebar-inline-padding)')
    expect(root?.get('--dsh-session-list-scrollbar-width')).toBe('5px')
    expect(root?.get('--dsh-session-list-scrollbar-offset')).toBe('2px')
    expect(root?.get('padding-right')).toBe('var(--dsh-session-list-edge-inset)')
    expect(listArea?.get('margin-left')).toBe('-4px')
    expect(listArea?.get('padding-left')).toBe('4px')
    expect(listArea?.get('margin-right')).toBe('calc(-1 * var(--dsh-session-list-edge-inset))')
    expect(declarations('.fade')?.get('right')).toBe('var(--dsh-session-list-edge-inset)')
    expect(list?.get('margin-right')).toBe('var(--dsh-session-list-scrollbar-offset)')
    expect(list?.get('margin-left')).toBe('-4px')
    expect(list?.get('padding-left')).toBe('4px')
    expect(list?.get('padding-right')).toBe([
      'calc(',
      'var(--dsh-session-list-edge-inset)',
      '- var(--dsh-session-list-scrollbar-width)',
      '- var(--dsh-session-list-scrollbar-offset)',
      ')',
    ].join(' '))
    expect(declarations('.list::-webkit-scrollbar')).toBeUndefined()
  })

  it('reserves the scrollbar whether or not the list overflows', () => {
    expect(list!.get('scrollbar-gutter')).toBe('stable')
  })

  it('keeps 2px between rows and 4px between workspace groups', () => {
    expect(declarations('.flatList > * + *')?.get('margin-top')).toBe('2px')
    expect(declarations(".searchTree > [role='treeitem'] + [role='treeitem']")?.get('margin-top')).toBe('2px')
    expect(declarations('.groupSection > * + *')?.get('margin-top')).toBe('2px')
    expect(declarations('.groupSection + .groupSection')?.get('margin-top')).toBe('4px')
  })

  it('draws drag targets as a leading chevron joined to the insertion line', () => {
    const listTopMarker = declarations('.listTopDropIndicator')
    const workspaceMarker = declarations('.workspaceDropBefore::before')
    const sessionMarker = rowDeclarations('.sessionRow.dropBefore::before')
    expect(listTopMarker?.get('top')).toBe('-8px')
    expect(listTopMarker?.get('left')).toBe('0')
    expect(workspaceMarker?.get('left')).toBe('0')
    expect(sessionMarker?.get('left')).toBe('0')
    for (const marker of [listTopMarker, workspaceMarker, sessionMarker]) {
      expect(marker?.get('height')).toBe('12px')
      expect(marker?.get('background')).not.toContain('radial-gradient')
      expect(marker?.get('background')).toContain('55deg')
      expect(marker?.get('background')).toContain('125deg')
      expect(marker?.get('background')).toContain('calc(50% - 1px) calc(50% + 1px)')
      expect(marker?.get('background')).toContain('0 0 / 5px 7px')
      expect(marker?.get('background')).toContain('0 5px / 5px 7px')
      expect(marker?.get('background')).toContain('4px 5px / calc(100% - 4px) 2px')
    }
  })

  it('keeps the compact fade, overflow control, search field, and row heights', () => {
    expect(declarations('.fade')?.get('height')).toBe('24px')
    expect(declarations('.sessionOverflowButton')?.get('height')).toBe('28px')
    expect(declarations('.searchExpanded')?.get('height')).toBe('30px')
    expect(rowDeclarations('.projectRow')?.get('height')).toBe('30px')
    expect(rowDeclarations('.sessionRow')?.get('height')).toBe('29px')
    // One leading status cell for every session row, grouped or flat: the cell
    // hosts either the row's status dot or the leading seat, and it reserves its
    // own box, so the title's one shared margin below needs no per-view override.
    expect(rowDeclarations('.slot')?.get('width')).toBe('16px')
    expect(rowDeclarations('.slot')?.get('height')).toBe('20px')
    expect(rowDeclarations('.sessionRow .title')?.get('margin')).toBe('0 6px 0 4px')
    expect(rowDeclarations('.searchResultRow')?.get('min-height')).toBe('48px')
  })

  it('keeps idle folders neutral and marks the current workspace and selected rows', () => {
    expect(rowDeclarations('.folder')?.get('color')).toBe('var(--dsw-alias-menu-icon)')
    const activeFolder = ':global(:root[data-avenlo-active-panel="conversation"]) .folderActive'
    expect(rowDeclarations(activeFolder)?.get('color')).toBe('var(--dsw-alias-state-business-primary)')
    expect(rowDeclarations('.projectRow:hover .chevron')?.get('color')).toBe('var(--dsw-alias-state-business-primary)')
    for (const selector of ['.sessionRow.selected', '.searchResultRow.selected']) {
      expect(rowDeclarations(selector)?.get('background')).toBe('var(--dsw-specific-sidebar-nav-item-active)')
    }
  })

  it('marquees a clipped session title on row hover', () => {
    // The shared MarqueeText animates the travel and fades the clipping
    // edges; the row's stylesheet sizes the cell and keeps it unclipped on hover.
    expect(rowDeclarations('.sessionRow .title')?.get('flex')).toBe('1')
    expect(rowDeclarations('.sessionRow .title')?.get('scroll-behavior')).toBeUndefined()
    expect(rowDeclarations('.sessionRow:hover .title')?.get('text-overflow')).toBe('clip')
    expect(rowDeclarations('.sessionRow .title[data-scrolled]')).toBeUndefined()
  })

  it('keeps the row action glyphs compact and the time label at its old weight', () => {
    expect(rowDeclarations('.rowActions')?.get('gap')).toBe('15px')
    expect(rowDeclarations('.time')?.get('font-size')).toBe('11.5px')
    expect(rowDeclarations('.time')?.get('color')).toBe('var(--dsw-alias-label-secondary)')
    expect(rowDeclarations('.sessionRow.selected .time')?.get('color')).toBe('var(--dsw-alias-label-primary)')
  })

  it('sizes the registered header actions by their count and leaves the header\'s own cluster as it is', () => {
    // The view-options and add buttons: two 28px buttons and their 4px gap.
    expect(declarations('.headerActions')?.get('max-width')).toBe('60px')
    expect(declarations('.headerActions')?.get('gap')).toBe('4px')
    expect(declarations('.sectionHeader')?.get('gap')).toBe('4px')
    // One 28px button for each registered action, 4px apart; the header's own gap separates them from the add button.
    expect(declarations('.headerActionList')?.get('max-width')).toBe('calc(var(--workspace-header-action-count) * 32px - 4px)')
    // The expanded search collapses both clusters.
    expect(declarations('.headerActionsHidden')?.get('max-width')).toBe('0')
  })

  it('gives the action list a box, and the label\'s room to the actions, only while an entry renders content', () => {
    const shown = '[data-slot-item]:not(:empty)'
    // The list joins the header's row once an entry renders something; until then it takes no gap of the row.
    expect(declarations('.headerActionList')?.get('display')).toBe('none')
    expect(declarations(`.headerActionList:has(${shown})`)?.get('display')).toBe('flex')
    // Without a shown action the label keeps its width and the search seat is the one that gives way.
    expect(declarations('.sectionLabel')?.get('flex')).toBe('none')
    expect(declarations('.sectionLabel')?.get('text-overflow')).toBeUndefined()
    expect(declarations('.searchSlot')?.get('min-width')).toBe('0')
    // With one, the label gives way to an ellipsis and the search control keeps its 28px.
    const label = declarations(`.sectionLabel:has(~ .headerActionList ${shown})`)
    expect(label?.get('flex-shrink')).toBe('1')
    expect(label?.get('text-overflow')).toBe('ellipsis')
    expect(declarations(`.searchSlot:has(~ .headerActionList ${shown})`)?.get('min-width')).toBe('28px')
  })

  it('gives a button of the action list the form of the header\'s own buttons', () => {
    const own = declarations('.iconButton')
    expect(own?.get('width')).toBe('28px')
    // The same rules name the header's buttons and any button of the list, so the two cannot differ.
    expect(declarations('.headerActionList button')).toEqual(own)
    expect(declarations('.headerActionList button:focus-visible')).toEqual(declarations('.iconButton:focus-visible'))
    expect(declarations('.headerActionList button:focus-visible')?.get('outline-offset')).toBe('-2px')
    expect(declarations('.headerActionList button:hover:not(:disabled)')?.get('background')).toBe('var(--dsw-alias-interactive-bg-hover)')
  })

  it('pins both rail controls to the shared left anchor during the column slide', () => {
    expect(declarations('.rail .sectionHeader')?.get('justify-content')).toBe('flex-start')
    expect(declarations('.rail .iconButton')?.get('width')).toBe('36px')
    expect(declarations('.rail .search')?.get('width')).toBe('36px')
  })
})
