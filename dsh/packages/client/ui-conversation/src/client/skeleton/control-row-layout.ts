/** Content-sized model collapse for the composer's two control groups. */

/**
 * Collapse the model text only when the expanded controls cannot share a line.
 * The model seat consumes the row's inherited display variables; wrapping remains
 * available when even the icon cannot fit. Each notification is measured synchronously.
 * @param row - Composer control row with its leading and trailing groups.
 * @returns Disconnect the layout observers and font listener.
 */
export function observeControlRow(row: HTMLElement): () => void {
  const measure = (): void => {
    // Always measure single-line expanded demand before flex-wrap shrinks group rects.
    row.removeAttribute('data-model-compact')
    row.setAttribute('data-measuring-row', '')
    let needed = 0
    let available = 0
    try {
      const style = getComputedStyle(row)
      available = row.getBoundingClientRect().width
        - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
      const widths = Array.from(row.children, (child) => {
        const rectWidth = child.getBoundingClientRect().width
        if (rectWidth <= 0) return 0
        return Math.max(rectWidth, child instanceof HTMLElement ? child.scrollWidth : 0)
      }).filter(width => width > 0)
      needed = widths.reduce((sum, width) => sum + width, 0)
        + Math.max(0, widths.length - 1) * parseFloat(style.columnGap)
    } finally {
      row.removeAttribute('data-measuring-row')
    }
    row.toggleAttribute('data-model-compact', needed > available)
  }
  const resize = new ResizeObserver(measure)
  resize.observe(row)
  for (const child of row.children) resize.observe(child)
  const mutation = new MutationObserver(measure)
  mutation.observe(row, {
    subtree: true, childList: true, characterData: true,
    attributes: true, attributeFilter: ['hidden'],
  })
  const fonts = document.fonts
  fonts.addEventListener('loadingdone', measure)
  measure()
  return () => {
    resize.disconnect()
    mutation.disconnect()
    fonts.removeEventListener('loadingdone', measure)
  }
}
