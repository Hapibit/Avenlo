/** Source-line helpers shared by the plain renderer and the document scroller. */
import type { DocumentTextPage } from '../document/contract.ts'
import type { TextPage } from '../store.ts'

/**
 * Split a loaded page into its source lines.
 * @param page - source page.
 * @returns its lines, preserving one empty line but excluding a zero-line page.
 */
export function linesOf(page: TextPage): string[] {
  return page.lines === 0 ? [] : page.text.split('\n')
}

/** Loaded source page with its 1-based start position. */
export type LoadedPage = DocumentTextPage

/**
 * Order loaded pages by source position.
 * @param pages - stored page table.
 * @returns pages in source order.
 */
export function loadedPages(pages: Readonly<Record<number, TextPage>>): LoadedPage[] {
  return Object.entries(pages)
    .map(([offset, page]) => ({ offset: Number(offset), ...page }))
    .sort((left, right) => left.offset - right.offset)
}

/**
 * Find the end of the loaded source prefix.
 * @param pages - ordered pages.
 * @returns the last loaded source line, or zero.
 */
export function lastLineLoaded(pages: readonly LoadedPage[]): number {
  const last = pages.at(-1)
  return last === undefined ? 0 : last.offset + last.lines - 1
}

/**
 * Reveal a source line rendered as a DOM row.
 * @param body - scrolling document body.
 * @param line - 1-based source line to reveal.
 * @returns The revealed line element, or undefined when the current renderer does not expose that line.
 */
export function scrollToLine(body: HTMLElement, line: number): HTMLElement | undefined {
  const row = body.querySelector<HTMLElement>(`[data-textpreview-line="${line}"]`)
  if (row === null) return undefined
  body.scrollTop = Math.max(0, row.offsetTop)
  return row
}
