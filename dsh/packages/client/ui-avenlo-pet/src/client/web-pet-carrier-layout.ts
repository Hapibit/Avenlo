/** Viewport bounds clamping and sidebar/composer avoidance tracking for the Web pet carrier. */
import type { PetDesktopBounds, PetDesktopHome } from '@deepseek-ai/dsh-avenlo-pet/desktop'

/** Default anchor corner and margins when the host omits `home`. */
export const DEFAULT_HOME: PetDesktopHome = { anchor: 'bottom-right', offsetX: 24, offsetY: 44 }

/** Horizontal footprint width reserved for the hover dock. */
export const DOCK_FOOTPRINT_WIDTH = 260

const RIGHTBAR_AVOID_GAP = 12
const LEFTBAR_AVOID_GAP = 16
const COMPOSER_AVOID_MARGIN = 16
const SIDE_BUBBLE_GAP = 14

/** Resolved bubble placement relative to the pet wrapper and visible sprite bounds. */
export interface BubblePlacementResult {
  readonly placement: 'below' | 'side-left' | 'side-right' | undefined
  readonly align: 'left' | 'right' | undefined
  readonly sideRightPx: number | undefined
  readonly sideLeftPx: number | undefined
}

/**
 * Compute bubble placement (`above` default, `below` near top edge, or `side-left`/`side-right`
 * anchored tightly to the visible pet sprite edge) while keeping a 16px buffer from the composer.
 * @param params Measured wrapper, visible sprite, optional composer, bubble, and viewport bounds.
 * @returns Placement, horizontal alignment, and sprite-anchored side offsets in CSS pixels.
 */
export function resolveBubblePlacement(params: {
  readonly rootRect: DOMRect
  readonly spriteRect: DOMRect | undefined
  readonly composerRect: DOMRect | undefined
  readonly bubbleWidth: number
  readonly bubbleHeight: number
  readonly viewportWidth: number
}): BubblePlacementResult {
  const { rootRect, spriteRect, composerRect, bubbleWidth, bubbleHeight, viewportWidth } = params
  if (rootRect.height <= 0 || rootRect.width <= 0) {
    return { placement: undefined, align: undefined, sideRightPx: undefined, sideLeftPx: undefined }
  }
  const anchorRect = spriteRect !== undefined && spriteRect.width > 0 && spriteRect.height > 0
    ? spriteRect
    : rootRect
  const centerX = rootRect.left + rootRect.width / 2
  let align: 'left' | 'right' | undefined
  if (centerX + bubbleWidth / 2 > viewportWidth - 12) {
    align = 'right'
  } else if (centerX - bubbleWidth / 2 < 12) {
    align = 'left'
  }
  if (rootRect.top < 120) {
    return { placement: 'below', align, sideRightPx: undefined, sideLeftPx: undefined }
  }
  if (viewportWidth > 640 && composerRect !== undefined && composerRect.width > 0 && composerRect.height > 0) {
    const aboveLeft = align === 'right'
      ? rootRect.right - bubbleWidth
      : align === 'left'
        ? rootRect.left
        : centerX - bubbleWidth / 2
    const aboveRight = aboveLeft + bubbleWidth
    const aboveBottom = rootRect.top - 10
    const aboveTop = aboveBottom - bubbleHeight
    const hitsComposerAbove = aboveLeft < composerRect.right + COMPOSER_AVOID_MARGIN
      && aboveRight > composerRect.left - COMPOSER_AVOID_MARGIN
      && aboveTop < composerRect.bottom + COMPOSER_AVOID_MARGIN
      && aboveBottom > composerRect.top - COMPOSER_AVOID_MARGIN
    if (hitsComposerAbove) {
      const sideTop = rootRect.top + 12
      const sideBottom = sideTop + bubbleHeight
      const sideLeftRightEdge = anchorRect.left - SIDE_BUBBLE_GAP
      const sideLeftLeftEdge = sideLeftRightEdge - bubbleWidth
      const sideRightLeftEdge = anchorRect.right + SIDE_BUBBLE_GAP
      const sideRightRightEdge = sideRightLeftEdge + bubbleWidth
      const roomLeft = sideLeftLeftEdge >= 12
      const roomRight = sideRightRightEdge <= viewportWidth - 12
      const leftHitsComposer = sideLeftRightEdge > composerRect.left - COMPOSER_AVOID_MARGIN
        && sideLeftLeftEdge < composerRect.right + COMPOSER_AVOID_MARGIN
        && sideTop < composerRect.bottom + COMPOSER_AVOID_MARGIN
        && sideBottom > composerRect.top - COMPOSER_AVOID_MARGIN
      const rightHitsComposer = sideRightRightEdge > composerRect.left - COMPOSER_AVOID_MARGIN
        && sideRightLeftEdge < composerRect.right + COMPOSER_AVOID_MARGIN
        && sideTop < composerRect.bottom + COMPOSER_AVOID_MARGIN
        && sideBottom > composerRect.top - COMPOSER_AVOID_MARGIN
      const preferLeft = centerX >= viewportWidth / 2
      let sidePlacement: 'side-left' | 'side-right' | undefined
      if (preferLeft && roomLeft && !leftHitsComposer) {
        sidePlacement = 'side-left'
      } else if (!preferLeft && roomRight && !rightHitsComposer) {
        sidePlacement = 'side-right'
      } else if (roomLeft && !leftHitsComposer) {
        sidePlacement = 'side-left'
      } else if (roomRight && !rightHitsComposer) {
        sidePlacement = 'side-right'
      }
      if (sidePlacement === 'side-left') {
        return {
          placement: 'side-left',
          align: undefined,
          sideRightPx: Math.max(0, Math.round(rootRect.right - anchorRect.left + SIDE_BUBBLE_GAP)),
          sideLeftPx: undefined,
        }
      }
      if (sidePlacement === 'side-right') {
        return {
          placement: 'side-right',
          align: undefined,
          sideRightPx: undefined,
          sideLeftPx: Math.max(0, Math.round(anchorRect.right - rootRect.left + SIDE_BUBBLE_GAP)),
        }
      }
    }
  }
  return { placement: undefined, align, sideRightPx: undefined, sideLeftPx: undefined }
}

/**
 * Whether the current window viewport matches compact mobile layout rules.
 * @returns True on narrow viewports (`<= 640px`).
 */
export function isCompactMobileViewport(): boolean {
  return typeof window !== 'undefined' && window.innerWidth <= 640
}

/**
 * Clamp requested stage width to the Web carrier's desktop or mobile visual envelope.
 * @param requestedWidth Desired width from profile/open request, or `undefined` for default.
 * @returns Clamped stage width in CSS pixels.
 */
export function clampWebSize(requestedWidth: number | undefined): number {
  const raw = requestedWidth ?? 220
  if (isCompactMobileViewport()) {
    return Math.max(76, Math.min(128, Math.round(raw * 0.3)))
  }
  const vw = typeof window !== 'undefined' && Number.isFinite(window.innerWidth) && window.innerWidth > 0
    ? window.innerWidth
    : 1280
  const maxDesktop = Math.max(220, Math.min(320, Math.floor(vw * 0.34)))
  return Math.max(108, Math.min(maxDesktop, Math.round(raw * 0.46)))
}

/**
 * Serialize a `PetDesktopHome` config to detect actual anchor/offset changes.
 * @param home Anchor placement settings.
 * @returns Stable comparison key.
 */
export function serializeHome(home: PetDesktopHome): string {
  return `${home.anchor}:${String(home.offsetX)}:${String(home.offsetY)}`
}

function isTruthyAttr(element: Element | null, name: string): boolean {
  if (element === null) return false
  const value = element.getAttribute(name)
  return value !== null && value !== 'false'
}

function parsePx(raw: string): number {
  if (!raw.endsWith('px')) return 0
  const parsed = Number.parseFloat(raw)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

function clampHorizontalOffset(offsetX: number | undefined): number {
  if (isCompactMobileViewport()) {
    return Math.max(12, Math.min(16, Math.round(offsetX ?? 16)))
  }
  return Math.max(16, Math.min(160, Math.round(offsetX ?? DEFAULT_HOME.offsetX)))
}

function clampBottomOffset(offsetY: number | undefined): number {
  if (isCompactMobileViewport()) {
    return Math.max(76, Math.min(84, Math.round(offsetY ?? 76)))
  }
  return Math.max(44, Math.min(48, Math.round(offsetY ?? DEFAULT_HOME.offsetY)))
}

function clampTopOffset(offsetY: number | undefined): number {
  return Math.max(16, Math.min(96, Math.round(offsetY ?? DEFAULT_HOME.offsetY)))
}

function resolveLeftEdgeOffset(size: number, offsetX: number | undefined, leftSidebarWidth: number): number {
  const baseLeft = clampHorizontalOffset(offsetX)
  if (isCompactMobileViewport() || leftSidebarWidth <= 0) return baseLeft
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
  const footprintW = Math.max(size, DOCK_FOOTPRINT_WIDTH)
  const minSafeLeft = Math.round(leftSidebarWidth) + LEFTBAR_AVOID_GAP
  const maxSafeLeft = Math.max(12, vw - footprintW - 12)
  return Math.min(maxSafeLeft, Math.max(baseLeft, minSafeLeft))
}

function resolveRightEdgeOffset(
  size: number,
  offsetX: number | undefined,
  rightbarWidth: number,
  leftSidebarWidth = 0,
): number {
  const baseRight = clampHorizontalOffset(offsetX)
  if (isCompactMobileViewport() || rightbarWidth <= 0) return baseRight
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
  const footprintW = Math.max(size, DOCK_FOOTPRINT_WIDTH)
  const minSafeLeft = leftSidebarWidth > 0 ? Math.round(leftSidebarWidth) + LEFTBAR_AVOID_GAP : 12
  const maxSafeRight = Math.max(12, vw - footprintW - minSafeLeft)
  const desired = baseRight + Math.round(rightbarWidth) + RIGHTBAR_AVOID_GAP
  return Math.min(desired, maxSafeRight)
}

/**
 * Compute viewport-clamped anchor bounds for a pet stage.
 * @param size Stage size in CSS pixels.
 * @param home Anchor corner and offset preference.
 * @param rightbarWidth Current right sidebar width to dodge when anchored right.
 * @param leftSidebarWidth Current left sidebar/navigation width to stay clear of.
 * @returns Screen-relative `PetDesktopBounds`.
 */
export function computeAnchorBounds(
  size: number,
  home: PetDesktopHome = DEFAULT_HOME,
  rightbarWidth = 0,
  leftSidebarWidth = 0,
): PetDesktopBounds {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800
  const footprintW = isCompactMobileViewport() ? size : Math.max(size, DOCK_FOOTPRINT_WIDTH)
  const footprintH = size + 44
  const anchor = home.anchor
  const isLeft = anchor === 'top-left' || anchor === 'bottom-left'
  const ox = isLeft
    ? resolveLeftEdgeOffset(size, home.offsetX, leftSidebarWidth)
    : resolveRightEdgeOffset(size, home.offsetX, rightbarWidth, leftSidebarWidth)
  const oy = anchor === 'top-left' || anchor === 'top-right'
    ? clampTopOffset(home.offsetY)
    : clampBottomOffset(home.offsetY)
  const rawX = isLeft ? ox : vw - footprintW - ox
  const rawY = anchor === 'top-left' || anchor === 'top-right' ? oy : vh - footprintH - oy
  const minX = !isCompactMobileViewport() && leftSidebarWidth > 0
    ? Math.min(Math.max(12, vw - footprintW - 12), Math.round(leftSidebarWidth) + LEFTBAR_AVOID_GAP)
    : 12
  const maxX = Math.max(minX, vw - footprintW - 12)
  const maxY = Math.max(12, vh - footprintH - 12)
  return {
    x: Math.max(minX, Math.min(maxX, rawX)),
    y: Math.max(12, Math.min(maxY, rawY)),
    width: size,
    height: size,
  }
}

/**
 * Clamp user-dragged pixel coordinates within the safe viewport region.
 * @param size Stage size in CSS pixels.
 * @param x Raw dragged left coordinate.
 * @param y Raw dragged top coordinate.
 * @returns Clamped bounds within the viewport.
 */
export function clampDraggedBounds(size: number, x: number, y: number): PetDesktopBounds {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800
  const footprintW = isCompactMobileViewport() ? size : Math.max(size, DOCK_FOOTPRINT_WIDTH)
  const bottomClearance = isCompactMobileViewport() ? 104 : 44
  const maxX = Math.max(12, vw - footprintW - 12)
  const maxY = Math.max(12, vh - size - bottomClearance)
  return {
    x: Math.max(12, Math.min(maxX, Math.round(x))),
    y: Math.max(12, Math.min(maxY, Math.round(y))),
    width: size,
    height: size,
  }
}

/** Slot surface fields manipulated by layout anchoring and drag positioning. */
export interface WebPetLayoutTarget {
  root: HTMLDivElement
  home: PetDesktopHome
  bounds: PetDesktopBounds
  requestedWidth: number | undefined
  userDragged: boolean
}

/** Rightbar/composer observer controller and slot layout applier. */
export interface WebPetLayoutController {
  getLeftSidebarAvoidanceWidth(): number
  getRightbarAvoidanceWidth(): number
  applyAnchorPosition(slot: WebPetLayoutTarget, size?: number): void
  applyDraggedPosition(slot: WebPetLayoutTarget, x: number, y: number, size?: number): void
  applyFreePosition(slot: WebPetLayoutTarget, x: number, y: number, size?: number): void
  syncSlotLayout(slot: WebPetLayoutTarget, size?: number): void
  syncRightbarObservers(): void
  dispose(): void
}

/**
 * Track right sidebar and composer cards to keep anchored Web pets clear of overlapping panels.
 * @param isDisposed Predicate returning true once the owning carrier is disposed.
 * @param onLayoutChange Callback invoked whenever observed layout dimensions or attributes change.
 * @returns Layout positioning helpers and observer cleanup.
 */
export function createWebPetLayoutController(
  isDisposed: () => boolean,
  onLayoutChange: () => void,
): WebPetLayoutController {
  const observedWidths = new WeakMap<Element, number>()
  const observedTargets = new Set<Element>()
  let rightbarResizeObserver: ResizeObserver | undefined
  let domMutationObserver: MutationObserver | undefined
  let attrMutationObserver: MutationObserver | undefined
  let observedRightbarCol: Element | null = null
  let observedShallowSignature = ''

  const findRightbarElements = (): {
    frame: HTMLElement | null
    col: HTMLElement | null
    activePanel: HTMLElement | null
  } => {
    const col = document.querySelector<HTMLElement>('[data-rightbar-col]')
    const panels = [...document.querySelectorAll<HTMLElement>('[data-sidebar-right-panel]')]
    const visiblePanels = panels.filter(
      panel => !panel.hasAttribute('hidden') && panel.closest('[data-sidebar-right-session][hidden]') === null,
    )
    const activePanel = visiblePanels.find(panel => isTruthyAttr(panel, 'data-sidebar-right-open'))
      ?? visiblePanels[0]
      ?? null
    const frame = col?.closest<HTMLElement>(
      '[data-rightbar-collapsed], [data-rightbar-fullscreen], [data-dragging], [data-animating]',
    ) ?? document.querySelector<HTMLElement>('[data-rightbar-collapsed], [data-rightbar-fullscreen]')
    return { frame, col, activePanel }
  }

  const readElementWidth = (element: HTMLElement | null): number => {
    if (element === null || element.hasAttribute('hidden')) return 0
    if (typeof window.getComputedStyle === 'function') {
      const computed = window.getComputedStyle(element)
      if (computed.display === 'none' || computed.visibility === 'hidden') return 0
    }
    const rectWidth = element.getBoundingClientRect().width
    if (rectWidth > 0) return rectWidth
    if (observedWidths.has(element)) return observedWidths.get(element) ?? 0
    if (element.offsetWidth > 0) return element.offsetWidth
    return parsePx(element.style.width)
  }

  const findLeftSidebarElements = (): {
    frame: HTMLElement | null
    sidebar: HTMLElement | null
  } => {
    const explicit = document.querySelector<HTMLElement>('[data-sidebar-col]')
    const frame = explicit?.closest<HTMLElement>(
      '[data-sidebar-collapsed], [data-sidebar-overlay], [data-rightbar-collapsed], [data-rightbar-fullscreen]',
    ) ?? document.querySelector<HTMLElement>(
      '[data-sidebar-collapsed], [data-sidebar-overlay], [data-rightbar-collapsed], [data-rightbar-fullscreen]',
    )
    if (explicit !== null) return { frame, sidebar: explicit }
    const drawer = document.querySelector<HTMLElement>('[data-sidebar-drawer]')
    if (drawer !== null) return { frame, sidebar: drawer }
    const rightbarCol = document.querySelector<HTMLElement>('[data-rightbar-col]')
    const appFrame = frame ?? rightbarCol?.parentElement ?? null
    if (appFrame !== null && appFrame.firstElementChild instanceof HTMLElement && appFrame.firstElementChild !== rightbarCol) {
      const firstChild = appFrame.firstElementChild
      if (firstChild.querySelector('nav, [role="navigation"]') !== null || parsePx(appFrame.style.gridTemplateColumns.split(' ')[0] ?? '') > 0) {
        return { frame: appFrame, sidebar: firstChild }
      }
    }
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
    const vh = typeof window !== 'undefined' ? window.innerHeight : 800
    const candidates = document.querySelectorAll<HTMLElement>('aside, nav[aria-label], [role="navigation"]')
    for (const candidate of candidates) {
      if (candidate.closest('.avenlo-web-pet-root') !== null) continue
      const rect = candidate.getBoundingClientRect()
      if (rect.left <= 24 && rect.width >= 40 && rect.width <= Math.floor(vw * 0.45) && rect.height >= Math.min(200, vh * 0.35)) {
        return { frame, sidebar: candidate }
      }
    }
    return { frame, sidebar: null }
  }

  const getLeftSidebarAvoidanceWidth = (): number => {
    if (isCompactMobileViewport()) return 0
    const { frame, sidebar } = findLeftSidebarElements()
    if (isTruthyAttr(frame, 'data-sidebar-overlay') && sidebar !== null && isTruthyAttr(sidebar, 'data-sidebar-drawer')) {
      return 0
    }
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
    const maxAllowed = Math.floor(vw * 0.45)
    const directWidth = readElementWidth(sidebar)
    if (directWidth > 0 && directWidth <= maxAllowed) return Math.round(directWidth)
    if (frame !== null) {
      const firstTrack = frame.style.gridTemplateColumns.trim().split(/\s+/u)[0] ?? ''
      const trackPx = parsePx(firstTrack)
      if (trackPx > 0 && trackPx <= maxAllowed) return Math.round(trackPx)
    }
    return 0
  }

  const getRightbarAvoidanceWidth = (): number => {
    if (isCompactMobileViewport()) return 0
    const { frame, col, activePanel } = findRightbarElements()
    if (isTruthyAttr(frame, 'data-rightbar-fullscreen')) return 0
    if (activePanel !== null) {
      if (activePanel.getAttribute('data-sidebar-right-panel') === 'fullscreen') return 0
      if (!isTruthyAttr(activePanel, 'data-sidebar-right-open')) return 0
    } else if (isTruthyAttr(frame, 'data-rightbar-collapsed') || isTruthyAttr(col, 'data-rightbar-collapsed')) {
      return 0
    }
    const colWidth = readElementWidth(col)
    if (colWidth > 0) return colWidth
    if (activePanel !== null) return readElementWidth(activePanel)
    return 0
  }

  const resolveBottomAvoidanceOffset = (
    size: number,
    home: PetDesktopHome,
    isLeft: boolean,
    anchorXOffset: number,
  ): number => {
    const baseBottom = clampBottomOffset(home.offsetY)
    if (typeof window === 'undefined') return baseBottom
    const composer = document.querySelector<HTMLElement>('[data-composer-card]')
    if (composer === null) return baseBottom
    const rect = composer.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return baseBottom
    const vw = window.innerWidth
    const vh = window.innerHeight
    const footprintW = isCompactMobileViewport() ? size : Math.max(size, DOCK_FOOTPRINT_WIDTH)
    const footprintH = size + 44
    const petLeft = isLeft ? anchorXOffset : vw - anchorXOffset - footprintW
    const petRight = petLeft + footprintW
    if (petRight <= rect.left - COMPOSER_AVOID_MARGIN || petLeft >= rect.right + COMPOSER_AVOID_MARGIN) return baseBottom
    const baseTop = vh - footprintH - baseBottom
    const baseBottomEdge = vh - baseBottom
    if (baseBottomEdge <= rect.top - COMPOSER_AVOID_MARGIN || baseTop >= rect.bottom + COMPOSER_AVOID_MARGIN) return baseBottom
    if (rect.bottom < vh - 120) {
      const belowStageFit = Math.floor(vh - rect.bottom - size - 12)
      if (belowStageFit >= 16) return Math.min(baseBottom, belowStageFit)
    }
    const aboveGap = isCompactMobileViewport() ? 12 : 52
    const aboveBottom = Math.round(vh - rect.top + aboveGap)
    const maxSafeBottom = Math.max(16, vh - footprintH - 72)
    if (aboveBottom <= maxSafeBottom) return Math.max(baseBottom, aboveBottom)
    return baseBottom
  }

  const applyAnchorPosition = (slot: WebPetLayoutTarget, size: number = slot.bounds.width): void => {
    const leftSidebarWidth = getLeftSidebarAvoidanceWidth()
    const rightbarWidth = getRightbarAvoidanceWidth()
    slot.bounds = computeAnchorBounds(size, slot.home, rightbarWidth, leftSidebarWidth)
    slot.root.style.setProperty('--avenlo-pet-size', `${String(size)}px`)
    const isLeft = slot.home.anchor === 'top-left' || slot.home.anchor === 'bottom-left'
    const isTop = slot.home.anchor === 'top-left' || slot.home.anchor === 'top-right'
    const baseRight = clampHorizontalOffset(slot.home.offsetX)
    const effectiveLeft = resolveLeftEdgeOffset(size, slot.home.offsetX, leftSidebarWidth)
    const effectiveRight = isLeft
      ? baseRight
      : resolveRightEdgeOffset(size, slot.home.offsetX, rightbarWidth, leftSidebarWidth)
    const dodgeOffset = isLeft ? 0 : Math.max(0, effectiveRight - baseRight)
    let squeezedByRightbar = false
    let splitCompact = false
    if (!isLeft && !isTop && rightbarWidth > 0 && typeof document !== 'undefined' && typeof window !== 'undefined') {
      const composer = document.querySelector<HTMLElement>('[data-composer-card]')
      if (composer !== null) {
        const rect = composer.getBoundingClientRect()
        if (rect.width > 0 && rect.height > 0) {
          const footprintW = isCompactMobileViewport() ? size : Math.max(size, DOCK_FOOTPRINT_WIDTH)
          const petLeft = window.innerWidth - effectiveRight - footprintW
          const petRight = petLeft + footprintW
          const overlapsComposer = petLeft < rect.right + COMPOSER_AVOID_MARGIN && petRight > rect.left - COMPOSER_AVOID_MARGIN
          const canRelocateLeftCleanly = leftSidebarWidth <= 0 || effectiveLeft + footprintW <= rect.left - COMPOSER_AVOID_MARGIN
          if (overlapsComposer && canRelocateLeftCleanly) {
            squeezedByRightbar = true
          } else if (overlapsComposer) {
            splitCompact = true
          }
        }
      }
    }
    const effectiveIsLeft = isLeft || squeezedByRightbar
    if (squeezedByRightbar) {
      slot.root.dataset.rightbarRelocated = 'true'
    } else {
      delete slot.root.dataset.rightbarRelocated
    }
    if (splitCompact) {
      slot.root.dataset.splitCompact = 'true'
    } else {
      delete slot.root.dataset.splitCompact
    }
    delete slot.root.dataset.rightbarSqueezed
    const compactRight = splitCompact ? Math.min(effectiveRight, Math.round(rightbarWidth) + 16) : effectiveRight
    const effectiveHorizontal = effectiveIsLeft ? effectiveLeft : compactRight
    const effectiveHome = squeezedByRightbar ? { ...slot.home, anchor: 'bottom-left' as const } : slot.home
    const effectiveBottom = isTop ? 0 : resolveBottomAvoidanceOffset(size, effectiveHome, effectiveIsLeft, effectiveHorizontal)
    if (!isTop) {
      const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
      const vh = typeof window !== 'undefined' ? window.innerHeight : 800
      const footprintW = isCompactMobileViewport() ? size : Math.max(size, DOCK_FOOTPRINT_WIDTH)
      slot.bounds = {
        ...slot.bounds,
        x: effectiveIsLeft ? effectiveLeft : vw - footprintW - compactRight,
        y: Math.max(12, vh - (size + 44) - effectiveBottom),
      }
    }
    slot.root.style.setProperty('--avenlo-pet-rightbar-offset', `${String(squeezedByRightbar ? 0 : dodgeOffset)}px`)
    slot.root.dataset.anchorX = effectiveIsLeft ? 'left' : 'right'
    slot.root.dataset.anchorY = isTop ? 'top' : 'bottom'
    slot.root.style.left = effectiveIsLeft ? `${String(effectiveLeft)}px` : 'auto'
    slot.root.style.right = effectiveIsLeft ? 'auto' : `${String(compactRight)}px`
    slot.root.style.top = isTop ? `${String(clampTopOffset(slot.home.offsetY))}px` : 'auto'
    slot.root.style.bottom = isTop ? 'auto' : `${String(effectiveBottom)}px`
  }

  const applyDraggedPosition = (
    slot: WebPetLayoutTarget,
    x: number,
    y: number,
    size: number = slot.bounds.width,
  ): void => {
    const clamped = clampDraggedBounds(size, x, y)
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
    slot.bounds = clamped
    slot.root.dataset.anchorX = clamped.x + clamped.width / 2 < vw / 2 ? 'left' : 'right'
    delete slot.root.dataset.anchorY
    delete slot.root.dataset.rightbarSqueezed
    delete slot.root.dataset.rightbarRelocated
    slot.root.style.setProperty('--avenlo-pet-size', `${String(clamped.width)}px`)
    slot.root.style.setProperty('--avenlo-pet-rightbar-offset', '0px')
    slot.root.style.left = `${String(clamped.x)}px`
    slot.root.style.top = `${String(clamped.y)}px`
    slot.root.style.right = 'auto'
    slot.root.style.bottom = 'auto'
  }

  const applyFreePosition = (
    slot: WebPetLayoutTarget,
    x: number,
    y: number,
    size: number = slot.bounds.width,
  ): void => {
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
    const rx = Math.round(x)
    const ry = Math.round(y)
    slot.bounds = { x: rx, y: ry, width: size, height: size }
    slot.root.dataset.anchorX = rx + size / 2 < vw / 2 ? 'left' : 'right'
    delete slot.root.dataset.anchorY
    delete slot.root.dataset.rightbarSqueezed
    delete slot.root.dataset.rightbarRelocated
    slot.root.style.setProperty('--avenlo-pet-size', `${String(size)}px`)
    slot.root.style.setProperty('--avenlo-pet-rightbar-offset', '0px')
    slot.root.style.left = `${String(rx)}px`
    slot.root.style.top = `${String(ry)}px`
    slot.root.style.right = 'auto'
    slot.root.style.bottom = 'auto'
  }

  const syncSlotLayout = (slot: WebPetLayoutTarget, size: number = clampWebSize(slot.requestedWidth)): void => {
    if (slot.userDragged) applyDraggedPosition(slot, slot.bounds.x, slot.bounds.y, size)
    else applyAnchorPosition(slot, size)
  }

  const syncRightbarObservers = (): void => {
    if (isDisposed()) return
    const { frame, col, activePanel } = findRightbarElements()
    const { frame: leftFrame, sidebar: leftSidebar } = findLeftSidebarElements()
    const composer = document.querySelector<HTMLElement>('[data-composer-card]')
    const desired = new Set<Element>()
    if (col !== null) desired.add(col)
    if (activePanel !== null) desired.add(activePanel)
    if (leftSidebar !== null) desired.add(leftSidebar)
    if (composer !== null) desired.add(composer)

    if (rightbarResizeObserver !== undefined) {
      for (const target of observedTargets) {
        if (!desired.has(target)) {
          rightbarResizeObserver.unobserve(target)
          observedTargets.delete(target)
        }
      }
      for (const target of desired) {
        if (!observedTargets.has(target)) {
          observedTargets.add(target)
          rightbarResizeObserver.observe(target)
        }
      }
    }

    if (attrMutationObserver !== undefined) {
      attrMutationObserver.disconnect()
      const attrFilter = [
        'style',
        'hidden',
        'data-sidebar-collapsed',
        'data-sidebar-overlay',
        'data-rightbar-collapsed',
        'data-rightbar-fullscreen',
        'data-sidebar-right-open',
        'data-sidebar-right-panel',
      ]
      for (const target of new Set([frame, leftFrame, leftSidebar, col, activePanel])) {
        if (target !== null) {
          attrMutationObserver.observe(target, { attributes: true, attributeFilter: attrFilter })
        }
      }
    }

    if (domMutationObserver !== undefined && typeof document !== 'undefined') {
      const shallowContainers = new Set<Element>([document.body])
      const firstRoot = document.body.firstElementChild
      if (firstRoot !== null) shallowContainers.add(firstRoot)
      if (frame !== null) shallowContainers.add(frame)
      if (leftFrame !== null) shallowContainers.add(leftFrame)
      const nextSig = `${String(shallowContainers.size)}:${col === null ? '0' : '1'}`
      if (observedRightbarCol !== col || observedShallowSignature !== nextSig) {
        observedRightbarCol = col
        observedShallowSignature = nextSig
        domMutationObserver.disconnect()
        for (const container of shallowContainers) {
          domMutationObserver.observe(container, { childList: true, subtree: false })
        }
        if (col !== null) {
          domMutationObserver.observe(col, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['data-sidebar-right-open', 'data-sidebar-right-panel', 'hidden'],
          })
        }
      }
    }
  }

  if (typeof window.ResizeObserver === 'function') {
    rightbarResizeObserver = new window.ResizeObserver((entries) => {
      if (isDisposed()) return
      for (const entry of entries) {
        observedWidths.set(entry.target, entry.contentRect.width)
      }
      onLayoutChange()
    })
  }

  if (typeof MutationObserver === 'function') {
    attrMutationObserver = new MutationObserver(() => {
      if (isDisposed()) return
      syncRightbarObservers()
      onLayoutChange()
    })
    domMutationObserver = new MutationObserver((mutations) => {
      if (isDisposed()) return
      const isPetElement = (node: Node): boolean =>
        node instanceof Element && (
          node.classList.contains('avenlo-web-pet-root')
          || node.closest('.avenlo-web-pet-root') !== null
          || node.getAttribute('data-avenlo-pet-fx') === 'true'
          || node.closest('[data-avenlo-pet-fx="true"]') !== null
        )
      const relevant = mutations.some((mutation) => {
        if (isPetElement(mutation.target)) return false
        if (mutation.type === 'childList') {
          const nodes = [...mutation.addedNodes, ...mutation.removedNodes]
          if (nodes.length > 0 && nodes.every(isPetElement)) return false
        }
        return true
      })
      if (!relevant) return
      syncRightbarObservers()
      onLayoutChange()
    })
  }
  syncRightbarObservers()

  return {
    getLeftSidebarAvoidanceWidth,
    getRightbarAvoidanceWidth,
    applyAnchorPosition,
    applyDraggedPosition,
    applyFreePosition,
    syncSlotLayout,
    syncRightbarObservers,
    dispose() {
      rightbarResizeObserver?.disconnect()
      domMutationObserver?.disconnect()
      attrMutationObserver?.disconnect()
      observedTargets.clear()
    },
  }
}
