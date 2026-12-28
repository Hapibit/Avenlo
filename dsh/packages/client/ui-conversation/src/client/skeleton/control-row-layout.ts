/** Content-sized model collapse for the composer's two control groups. */

/** Minimum available width (px) to keep a condensed model label visible instead of icon-only. */
const CONDENSED_LABEL_MIN_WIDTH = 88

/** Minimum available width (px) to keep both model label and effort caption visible. */
const CONDENSED_CAPTION_MIN_WIDTH = 128

/**
 * Collapse the model trigger progressively when expanded controls cannot share a line:
 * keep a condensed truncated label whenever enough width remains (e.g. 390px mobile),
 * hide the effort caption first when tight, and fall back to icon-only only when the
 * remaining budget cannot fit a readable short label.
 * @param row - Composer control row with its leading and trailing groups.
 * @returns Disconnect the layout observers and font listener.
 */
export function observeControlRow(row: HTMLElement): () => void {
  const measure = (): void => {
    // Always measure expanded demand, including text changed while collapsed.
    row.removeAttribute('data-model-compact')
    row.removeAttribute('data-model-hide-caption')
    row.style.removeProperty('--dsh-composer-model-max-width')
    const style = getComputedStyle(row)
    const available = row.getBoundingClientRect().width
      - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
    const rowGap = parseFloat(style.columnGap) || 0
    const children = Array.from(row.children)
    const widths = children.map(child => child.getBoundingClientRect().width).filter(width => width > 0)
    const needed = widths.reduce((sum, width) => sum + width, 0)
      + Math.max(0, widths.length - 1) * rowGap
    if (needed <= available) return
    const modelSlot = row.querySelector<HTMLElement>('[data-composer-model-slot]')
    const trailingGroup = modelSlot?.parentElement
    if (modelSlot === null || trailingGroup == null || trailingGroup.parentElement !== row) {
      row.setAttribute('data-model-compact', 'icon')
      return
    }
    const trailingStyle = getComputedStyle(trailingGroup)
    const trailingGap = parseFloat(trailingStyle.columnGap) || 0
    const otherRowWidths = children
      .filter(child => child !== trailingGroup)
      .map(child => child.getBoundingClientRect().width)
      .filter(width => width > 0)
    const otherTrailingWidths = Array.from(trailingGroup.children)
      .filter(child => child !== modelSlot)
      .map(child => child.getBoundingClientRect().width)
      .filter(width => width > 0)
    const nonModelRowWidth = otherRowWidths.reduce((sum, width) => sum + width, 0)
      + otherRowWidths.length * rowGap
    const nonModelTrailingWidth = otherTrailingWidths.reduce((sum, width) => sum + width, 0)
      + otherTrailingWidths.length * trailingGap
    const modelBudget = Math.floor(available - nonModelRowWidth - nonModelTrailingWidth)
    if (modelBudget >= CONDENSED_LABEL_MIN_WIDTH) {
      row.setAttribute('data-model-compact', 'condensed')
      row.style.setProperty('--dsh-composer-model-max-width', `${modelBudget}px`)
      row.toggleAttribute('data-model-hide-caption', modelBudget < CONDENSED_CAPTION_MIN_WIDTH)
    } else {
      row.setAttribute('data-model-compact', 'icon')
    }
  }
  let frame: number | undefined
  const resize = new ResizeObserver(() => {
    frame ??= requestAnimationFrame(() => {
      frame = undefined
      measure()
    })
  })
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
    if (frame !== undefined) cancelAnimationFrame(frame)
    resize.disconnect()
    mutation.disconnect()
    fonts.removeEventListener('loadingdone', measure)
  }
}
