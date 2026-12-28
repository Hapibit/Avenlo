/** Pure viewport geometry, Hero/composer rect measurements, bubble placement, and drag/anchor clamping for the Web pet carrier. */
import type { PetDesktopBounds, PetDesktopHome } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import { computeWebThrowBounds } from './web-pet-physics.ts'

/** Default anchor corner and margins when the host omits `home`. */
export const DEFAULT_HOME: PetDesktopHome = { anchor: 'bottom-right', offsetX: 24, offsetY: 44 }

/** Horizontal footprint width reserved for the hover dock. */
export const DOCK_FOOTPRINT_WIDTH = 260

/** Shared margin (px) kept between pet/bubble bounds and the composer or Hero headline. */
export const COMPOSER_AVOID_MARGIN = 16

/** Minimum viewport edge padding (px) enforced for clamped pet containers and expanded docks. */
export const VIEWPORT_EDGE_PAD = 12

/** Estimated two-row action dock height (px) when live DOM measurement is unavailable. */
export const DOCK_ESTIMATED_HEIGHT = 76

/** Gap (px) between the pet stage and a floating/flipped action dock. */
export const DOCK_GAP = 6

/** Usable main conversation column width (px) below which open right split-panes trigger avoidance. */
export const SPLIT_PANE_MAIN_WIDTH_THRESHOLD = 880

const RIGHTBAR_AVOID_GAP = 12
const LEFTBAR_AVOID_GAP = 16
const SIDE_BUBBLE_GAP = 14

function isTruthyDomAttr(element: Element | null, name: string): boolean {
  if (element === null) return false
  const value = element.getAttribute(name)
  return value !== null && value !== 'false'
}

function parsePxValue(raw: string): number {
  if (!raw.endsWith('px')) return 0
  const parsed = Number.parseFloat(raw)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

function readDomElementWidth(element: HTMLElement | null): number {
  if (element === null || element.hasAttribute('hidden')) return 0
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const computed = window.getComputedStyle(element)
    if (computed.display === 'none' || computed.visibility === 'hidden') return 0
  }
  const rectWidth = element.getBoundingClientRect().width
  if (rectWidth > 0) return rectWidth
  if (element.offsetWidth > 0) return element.offsetWidth
  return parsePxValue(element.style.width)
}

/** Whether a visible Execution Graph workbench pane is mounted in the DOM. */
export function hasOpenGraphWorkbenchFromDom(): boolean {
  if (typeof document === 'undefined' || isCompactMobileViewport()) return false
  const graphs = document.querySelectorAll<HTMLElement>('[data-avenlo-execution-graph]')
  for (const graph of graphs) {
    if (graph.hasAttribute('hidden') || graph.closest('[hidden]') !== null) continue
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const computed = window.getComputedStyle(graph)
      if (computed.display === 'none' || computed.visibility === 'hidden') continue
    }
    const rightPanel = graph.closest<HTMLElement>('[data-sidebar-right-panel]')
    if (rightPanel !== null) {
      if (rightPanel.getAttribute('data-sidebar-right-panel') === 'fullscreen') continue
      if (!isTruthyDomAttr(rightPanel, 'data-sidebar-right-open')) continue
      return true
    }
    if (readDomElementWidth(graph) > 0) return true
  }
  return false
}

/** Measure the currently visible non-fullscreen right sidebar width from the DOM. */
export function getRightbarAvoidanceWidthFromDom(): number {
  if (typeof document === 'undefined' || isCompactMobileViewport()) return 0
  const col = document.querySelector<HTMLElement>('[data-rightbar-col]')
  const panels = [...document.querySelectorAll<HTMLElement>('[data-sidebar-right-panel]')]
  const visiblePanels = panels.filter(
    panel => !panel.hasAttribute('hidden') && panel.closest('[data-sidebar-right-session][hidden]') === null,
  )
  const activePanel = visiblePanels.find(panel => isTruthyDomAttr(panel, 'data-sidebar-right-open'))
    ?? visiblePanels[0]
    ?? null
  const frame = col?.closest<HTMLElement>(
    '[data-rightbar-collapsed], [data-rightbar-fullscreen], [data-dragging], [data-animating]',
  ) ?? document.querySelector<HTMLElement>('[data-rightbar-collapsed], [data-rightbar-fullscreen]')
  if (isTruthyDomAttr(frame, 'data-rightbar-fullscreen')) return 0
  if (activePanel !== null) {
    if (activePanel.getAttribute('data-sidebar-right-panel') === 'fullscreen') return 0
    if (!isTruthyDomAttr(activePanel, 'data-sidebar-right-open')) return 0
  } else if (isTruthyDomAttr(frame, 'data-rightbar-collapsed') || isTruthyDomAttr(col, 'data-rightbar-collapsed')) {
    return 0
  }
  const colWidth = readDomElementWidth(col)
  if (colWidth > 0) return Math.round(colWidth)
  if (activePanel !== null) return Math.round(readDomElementWidth(activePanel))
  const graph = document.querySelector<HTMLElement>('[data-avenlo-execution-graph]')
  if (graph !== null && graph.closest('[hidden]') === null) {
    const graphWidth = readDomElementWidth(graph)
    const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1280
    if (graphWidth > 0 && graphWidth < vw * 0.85) return Math.round(graphWidth)
  }
  return 0
}

/**
 * Whether split-pane avoidance should suppress passive bubbles and keep the pet tucked to a safe edge.
 * Triggers when a right split-pane/drawer narrows the main conversation column or hosts the graph workbench.
 */
export function isSplitPaneAvoidanceActive(params: {
  readonly rightbarWidth: number
  readonly leftSidebarWidth: number
  readonly viewportWidth: number
  readonly splitCompact?: boolean | undefined
  readonly hasOpenGraphWorkbench?: boolean | undefined
}): boolean {
  if (isCompactMobileViewport()) return false
  const rightW = Number.isFinite(params.rightbarWidth) ? Math.max(0, params.rightbarWidth) : 0
  if (rightW <= 0) return false
  if (params.splitCompact === true || params.hasOpenGraphWorkbench === true) return true
  const leftW = Number.isFinite(params.leftSidebarWidth) ? Math.max(0, params.leftSidebarWidth) : 0
  const vw = Number.isFinite(params.viewportWidth) && params.viewportWidth > 0 ? params.viewportWidth : 1280
  return vw - leftW - rightW < SPLIT_PANE_MAIN_WIDTH_THRESHOLD
}

/** Resolved action dock placement and horizontal clamping relative to the pet stage and viewport. */
export interface DockPlacementResult {
  readonly placement: 'above' | 'below'
  readonly align: 'left' | 'right' | 'center'
  readonly shiftX: number
  readonly dockHeight: number
  readonly projectedTop: number
  readonly projectedBottom: number
  readonly projectedLeft: number
  readonly projectedRight: number
}

/**
 * Resolve action dock vertical flip (`above` when close to the bottom viewport edge) and horizontal
 * alignment/shift so the expanded dock stays strictly within `[pad, vw - pad]` and `[pad, vh - pad]`.
 */
export function resolveDockPlacement(params: {
  readonly stageLeft: number
  readonly stageTop: number
  readonly stageWidth: number
  readonly stageHeight: number
  readonly dockWidth?: number | undefined
  readonly dockHeight?: number | undefined
  readonly viewportWidth: number
  readonly viewportHeight: number
  readonly anchorX?: 'left' | 'right' | undefined
  readonly pad?: number | undefined
}): DockPlacementResult {
  const pad = params.pad ?? VIEWPORT_EDGE_PAD
  const vw = Number.isFinite(params.viewportWidth) && params.viewportWidth > 0 ? params.viewportWidth : 1280
  const vh = Number.isFinite(params.viewportHeight) && params.viewportHeight > 0 ? params.viewportHeight : 800
  const dockH = params.dockHeight !== undefined && Number.isFinite(params.dockHeight) && params.dockHeight > 0
    ? Math.round(params.dockHeight)
    : DOCK_ESTIMATED_HEIGHT
  const rawDockW = params.dockWidth !== undefined && Number.isFinite(params.dockWidth) && params.dockWidth > 0
    ? Math.round(params.dockWidth)
    : DOCK_FOOTPRINT_WIDTH
  const dockW = Math.min(rawDockW, Math.max(0, vw - pad * 2))
  const stageLeft = Number.isFinite(params.stageLeft) ? params.stageLeft : pad
  const stageTop = Number.isFinite(params.stageTop) ? params.stageTop : pad
  const stageW = Number.isFinite(params.stageWidth) && params.stageWidth > 0 ? params.stageWidth : 120
  const stageH = Number.isFinite(params.stageHeight) && params.stageHeight > 0 ? params.stageHeight : 120
  const stageRight = stageLeft + stageW
  const stageBottom = stageTop + stageH

  const spaceBelow = vh - stageBottom - pad
  const spaceAbove = stageTop - pad
  const needed = dockH + DOCK_GAP
  const placement: 'above' | 'below' = spaceBelow < needed && (spaceAbove >= needed || spaceAbove >= spaceBelow)
    ? 'above'
    : 'below'

  let align: 'left' | 'right' | 'center' = params.anchorX === 'right'
    ? 'right'
    : params.anchorX === 'left'
      ? 'left'
      : 'center'
  let baseLeft = align === 'right'
    ? stageRight - dockW
    : align === 'left'
      ? stageLeft
      : stageLeft + (stageW - dockW) / 2
  if (align === 'right' && baseLeft < pad && stageLeft + dockW <= vw - pad) {
    align = 'left'
    baseLeft = stageLeft
  } else if (align === 'left' && baseLeft + dockW > vw - pad && stageRight - dockW >= pad) {
    align = 'right'
    baseLeft = stageRight - dockW
  }

  let shiftX = 0
  if (baseLeft < pad) {
    shiftX = Math.ceil(pad - baseLeft)
  } else if (baseLeft + dockW > vw - pad) {
    shiftX = Math.floor((vw - pad) - (baseLeft + dockW))
  }
  const projectedLeft = Math.round(baseLeft + shiftX)
  const projectedRight = Math.round(projectedLeft + dockW)
  const projectedTop = placement === 'above'
    ? Math.round(stageTop - DOCK_GAP - dockH)
    : Math.round(stageBottom + DOCK_GAP)
  const projectedBottom = projectedTop + dockH

  return {
    placement,
    align,
    shiftX,
    dockHeight: dockH,
    projectedTop,
    projectedBottom,
    projectedLeft,
    projectedRight,
  }
}

/** Resolved bubble placement relative to the pet wrapper and visible sprite bounds. */
export interface BubblePlacementResult {
  readonly placement: 'below' | 'side-left' | 'side-right' | undefined
  readonly align: 'left' | 'right' | undefined
  readonly sideRightPx: number | undefined
  readonly sideLeftPx: number | undefined
  readonly collapsed?: boolean | undefined
}

/** Narrow viewport breakpoint (px) below which the floating pet defaults to a collapsed badge. */
export const NARROW_COLLAPSE_BREAKPOINT = 768

/** Whether the current window viewport width is below the narrow collapse breakpoint (`< 768px`). */
export function isNarrowViewport(): boolean {
  return typeof window !== 'undefined' && Number.isFinite(window.innerWidth) && window.innerWidth < NARROW_COLLAPSE_BREAKPOINT
}

/** Measure the composer card unioned with any visible composer dock immediately beneath it. */
export function getComposerAvoidanceRect(): DOMRect | undefined {
  if (typeof document === 'undefined') return undefined
  const card = document.querySelector<HTMLElement>('[data-composer-card]')
  if (card === null) return undefined
  const cardRect = card.getBoundingClientRect()
  if (cardRect.width <= 0 || cardRect.height <= 0) return undefined
  const dock = document.querySelector<HTMLElement>('[data-composer-dock]')
  const dockRect = dock?.getBoundingClientRect()
  if (dockRect === undefined || dockRect.width <= 0 || dockRect.height <= 0) return cardRect
  const left = Math.min(cardRect.left, dockRect.left)
  const top = Math.min(cardRect.top, dockRect.top)
  const right = Math.max(cardRect.right, dockRect.right)
  const bottom = Math.max(cardRect.bottom, dockRect.bottom)
  return {
    x: left,
    y: top,
    left,
    top,
    right,
    bottom,
    width: right - left,
    height: bottom - top,
    toJSON: () => ({ x: left, y: top, left, top, right, bottom, width: right - left, height: bottom - top }),
  }
}

/** Measure the centered Hero headline region so anchored/walking pets never cover it. */
export function getHeroHeadlineRect(): DOMRect | undefined {
  if (typeof document === 'undefined') return undefined
  const candidates = document.querySelectorAll<HTMLElement>(
    '[data-phase="hero"] h1, [data-content-phase="hero"] h1, [data-phase="hero"] [class*="headline"], [data-content-phase="hero"] [class*="headline"]',
  )
  for (const el of candidates) {
    const rect = el.getBoundingClientRect()
    if (rect.width > 0 && rect.height > 0) return rect
  }
  const heroScope = document.querySelector<HTMLElement>('[data-phase="hero"], [data-content-phase="hero"]')
  const card = heroScope?.querySelector<HTMLElement>('[data-composer-card]')
  const seat = card?.closest<HTMLElement>('[data-composer-seat]')
  const stack = seat?.firstElementChild
  if (card !== null && card !== undefined && stack instanceof HTMLElement) {
    const cardTop = card.getBoundingClientRect().top
    for (const child of stack.children) {
      if (!(child instanceof HTMLElement) || child.contains(card)) continue
      const rect = child.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0 && rect.bottom <= cardTop + 8) {
        return rect
      }
    }
  }
  return undefined
}

/** Whether a candidate box overlaps a target DOMRect expanded by `margin` pixels on each edge. */
export function rectsOverlapWithMargin(
  left: number,
  top: number,
  right: number,
  bottom: number,
  target: DOMRect,
  margin: number,
): boolean {
  return left < target.right + margin
    && right > target.left - margin
    && top < target.bottom + margin
    && bottom > target.top - margin
}

/**
 * Compute bubble placement (`above` default, `below` near top edge, or `side-left`/`side-right`
 * anchored tightly to the visible pet sprite edge) while keeping a 16px buffer from the composer
 * and keeping bubbles below a Hero composer aligned within `composerRect.left`.
 * @param params Measured wrapper, visible sprite, optional composer/Hero, bubble, and viewport bounds.
 * @returns Placement, horizontal alignment, and sprite-anchored side offsets in CSS pixels.
 */
export function resolveBubblePlacement(params: {
  readonly rootRect: DOMRect
  readonly spriteRect: DOMRect | undefined
  readonly composerRect: DOMRect | undefined
  readonly heroRect?: DOMRect | undefined
  readonly bubbleRect?: DOMRect | undefined
  readonly bubbleWidth: number
  readonly bubbleHeight: number
  readonly viewportWidth: number
  readonly viewportHeight?: number | undefined
  readonly rightbarWidth?: number | undefined
  readonly leftSidebarWidth?: number | undefined
}): BubblePlacementResult {
  const { rootRect, spriteRect, composerRect, bubbleRect, viewportWidth } = params
  const bubbleWidth = bubbleRect !== undefined && bubbleRect.width > 0 ? bubbleRect.width : params.bubbleWidth
  const bubbleHeight = bubbleRect !== undefined && bubbleRect.height > 0 ? bubbleRect.height : params.bubbleHeight
  const viewportHeight = params.viewportHeight
    ?? (typeof window !== 'undefined' && Number.isFinite(window.innerHeight) && window.innerHeight > 0
      ? window.innerHeight
      : 800)
  const rawRightbarWidth = 'rightbarWidth' in params
    ? (params.rightbarWidth ?? 0)
    : getRightbarAvoidanceWidthFromDom()
  const safeRightbarWidth = Number.isFinite(rawRightbarWidth) && rawRightbarWidth > 0
    ? Math.min(Math.max(0, viewportWidth - 24), Math.round(rawRightbarWidth))
    : 0
  const rawLeftSidebarWidth = params.leftSidebarWidth ?? 0
  const safeLeftSidebarWidth = Number.isFinite(rawLeftSidebarWidth) && rawLeftSidebarWidth > 0
    ? Math.min(Math.max(0, viewportWidth - safeRightbarWidth - 48), Math.round(rawLeftSidebarWidth))
    : 0
  const minLeft = safeLeftSidebarWidth + 12
  const effectiveViewportWidth = Math.max(24, viewportWidth - safeRightbarWidth)
  const maxRight = effectiveViewportWidth - RIGHTBAR_AVOID_GAP
  if (rootRect.height <= 0 || rootRect.width <= 0) {
    return { placement: undefined, align: undefined, sideRightPx: undefined, sideLeftPx: undefined }
  }
  const anchorRect = spriteRect !== undefined && spriteRect.width > 0 && spriteRect.height > 0
    ? spriteRect
    : rootRect
  const hasComposer = composerRect !== undefined && composerRect.width > 0 && composerRect.height > 0
  const heroRect = 'heroRect' in params ? params.heroRect : getHeroHeadlineRect()
  const hasHero = heroRect !== undefined && heroRect.width > 0 && heroRect.height > 0
  const isBelowHeroComposer = hasHero
    && hasComposer
    && rootRect.bottom > composerRect.bottom
    && rootRect.top >= composerRect.bottom - COMPOSER_AVOID_MARGIN
  const heroMinLeft = isBelowHeroComposer ? Math.max(minLeft, composerRect.left) : minLeft
  const centerX = rootRect.left + rootRect.width / 2
  let align: 'left' | 'right' | undefined
  if (centerX + bubbleWidth / 2 > maxRight) {
    align = 'right'
    if (
      (isBelowHeroComposer || safeLeftSidebarWidth > 0)
      && rootRect.right - bubbleWidth < heroMinLeft
      && rootRect.left > rootRect.right - bubbleWidth
      && rootRect.left + bubbleWidth <= maxRight
    ) {
      align = 'left'
    }
  } else if (centerX - bubbleWidth / 2 < minLeft) {
    align = 'left'
  } else if (
    isBelowHeroComposer
    && centerX - bubbleWidth / 2 < heroMinLeft
    && rootRect.left + bubbleWidth <= maxRight
  ) {
    align = 'left'
  }
  const bubbleLeft = align === 'right'
    ? rootRect.right - bubbleWidth
    : align === 'left'
      ? rootRect.left
      : centerX - bubbleWidth / 2
  const bubbleRight = bubbleLeft + bubbleWidth
  const trySidePlacement = (options?: {
    readonly allowHeroClamp?: boolean
    readonly allowHeroOverhangFallback?: boolean
    readonly rightOnly?: boolean
  }): BubblePlacementResult | undefined => {
    const sideTop = rootRect.top + 12
    const sideBottom = sideTop + bubbleHeight
    if (sideBottom > viewportHeight - 12) return undefined
    const sideLeftRightEdge = anchorRect.left - SIDE_BUBBLE_GAP
    const sideLeftLeftEdge = sideLeftRightEdge - bubbleWidth
    const sideRightLeftEdge = anchorRect.right + SIDE_BUBBLE_GAP
    const sideRightRightEdge = sideRightLeftEdge + bubbleWidth
    const roomLeft = sideLeftLeftEdge >= minLeft && sideLeftRightEdge <= maxRight
    const roomRight = sideRightLeftEdge >= minLeft && sideRightRightEdge <= maxRight
    const leftHitsComposer = hasComposer
      && rectsOverlapWithMargin(sideLeftLeftEdge, sideTop, sideLeftRightEdge, sideBottom, composerRect, COMPOSER_AVOID_MARGIN)
    const rightHitsComposer = hasComposer
      && rectsOverlapWithMargin(sideRightLeftEdge, sideTop, sideRightRightEdge, sideBottom, composerRect, COMPOSER_AVOID_MARGIN)
    const leftRespectsHeroLeft = !isBelowHeroComposer || sideLeftLeftEdge >= heroMinLeft
    const rightRespectsHeroLeft = !isBelowHeroComposer || sideRightLeftEdge >= heroMinLeft
    const canNaturalLeft = options?.rightOnly !== true && roomLeft && !leftHitsComposer && leftRespectsHeroLeft
    const canNaturalRight = roomRight && !rightHitsComposer && rightRespectsHeroLeft
    const preferLeft = centerX >= (minLeft + effectiveViewportWidth) / 2
    let sidePlacement: 'side-left' | 'side-right' | undefined
    if (preferLeft && canNaturalLeft) {
      sidePlacement = 'side-left'
    } else if (!preferLeft && canNaturalRight) {
      sidePlacement = 'side-right'
    } else if (canNaturalLeft) {
      sidePlacement = 'side-left'
    } else if (canNaturalRight) {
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
    if (options?.allowHeroClamp === true && isBelowHeroComposer && options.rightOnly !== true) {
      const rawSideRightPx = Math.max(0, Math.round(rootRect.right - anchorRect.left + SIDE_BUBBLE_GAP))
      const maxSideRightPx = Math.floor(rootRect.right - bubbleWidth - heroMinLeft)
      const clampedSideRightPx = Math.min(rawSideRightPx, maxSideRightPx)
      const clampedRightEdge = rootRect.right - clampedSideRightPx
      const clampedLeftEdge = clampedRightEdge - bubbleWidth
      const clampedFitsViewport = clampedLeftEdge >= heroMinLeft && clampedRightEdge <= maxRight
      const clampedHitsComposer = rectsOverlapWithMargin(
        clampedLeftEdge,
        sideTop,
        clampedRightEdge,
        sideBottom,
        composerRect,
        COMPOSER_AVOID_MARGIN,
      )
      if (clampedFitsViewport && !clampedHitsComposer) {
        return {
          placement: 'side-left',
          align: undefined,
          sideRightPx: clampedSideRightPx,
          sideLeftPx: undefined,
        }
      }
    }
    if (options?.allowHeroOverhangFallback === true && isBelowHeroComposer && options.rightOnly !== true) {
      if (roomLeft && !leftHitsComposer) {
        return {
          placement: 'side-left',
          align: undefined,
          sideRightPx: Math.max(0, Math.round(rootRect.right - anchorRect.left + SIDE_BUBBLE_GAP)),
          sideLeftPx: undefined,
        }
      }
      if (roomRight && !rightHitsComposer) {
        return {
          placement: 'side-right',
          align: undefined,
          sideRightPx: undefined,
          sideLeftPx: Math.max(0, Math.round(anchorRect.right - rootRect.left + SIDE_BUBBLE_GAP)),
        }
      }
    }
    return undefined
  }
  const aboveBottom = rootRect.top - 10
  const aboveTop = aboveBottom - bubbleHeight
  const aboveFitsViewport = aboveTop >= 12
  const hitsComposerAbove = hasComposer
    && rectsOverlapWithMargin(bubbleLeft, aboveTop, bubbleRight, aboveBottom, composerRect, COMPOSER_AVOID_MARGIN)
  const belowTop = rootRect.bottom + 8
  const belowBottom = belowTop + bubbleHeight
  const belowFitsViewport = belowBottom <= viewportHeight - 12
  const belowHitsComposer = hasComposer
    && rectsOverlapWithMargin(bubbleLeft, belowTop, bubbleRight, belowBottom, composerRect, COMPOSER_AVOID_MARGIN)
  if (rootRect.top < 120) {
    if (belowHitsComposer || (safeRightbarWidth > 0 && bubbleRight > maxRight)) {
      const side = trySidePlacement()
      if (side !== undefined) return side
      if (!belowHitsComposer) {
        return { placement: 'below', align, sideRightPx: undefined, sideLeftPx: undefined }
      }
      if (aboveFitsViewport && !hitsComposerAbove) {
        return { placement: undefined, align, sideRightPx: undefined, sideLeftPx: undefined }
      }
      return { placement: undefined, align, sideRightPx: undefined, sideLeftPx: undefined, collapsed: true }
    }
    return { placement: 'below', align, sideRightPx: undefined, sideLeftPx: undefined }
  }
  if (hasComposer && hitsComposerAbove) {
    const side = trySidePlacement()
    if (side !== undefined) return side
    if (belowFitsViewport && !belowHitsComposer && (!isBelowHeroComposer || bubbleLeft >= heroMinLeft)) {
      return { placement: 'below', align, sideRightPx: undefined, sideLeftPx: undefined }
    }
    if (isBelowHeroComposer) {
      const clampedSide = trySidePlacement({ allowHeroClamp: true })
      if (clampedSide !== undefined) return clampedSide
    }
    if (belowFitsViewport && !belowHitsComposer) {
      return { placement: 'below', align, sideRightPx: undefined, sideLeftPx: undefined }
    }
    if (isBelowHeroComposer) {
      const fallbackSide = trySidePlacement({ allowHeroOverhangFallback: true })
      if (fallbackSide !== undefined) return fallbackSide
    }
    return { placement: undefined, align, sideRightPx: undefined, sideLeftPx: undefined, collapsed: true }
  }
  if (safeRightbarWidth > 0 && bubbleRight > maxRight) {
    const side = trySidePlacement()
    if (side !== undefined) return side
  }
  if (!aboveFitsViewport && belowFitsViewport && !belowHitsComposer) {
    if (isBelowHeroComposer && bubbleLeft < heroMinLeft) {
      const rightSide = trySidePlacement({ rightOnly: true })
      if (rightSide !== undefined) return rightSide
    }
    return { placement: 'below', align, sideRightPx: undefined, sideLeftPx: undefined }
  }
  if (isBelowHeroComposer && bubbleLeft < heroMinLeft) {
    const rightSide = trySidePlacement({ rightOnly: true })
    if (rightSide !== undefined) return rightSide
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

/** Clamp requested horizontal edge offset to desktop or compact-mobile bounds. */
export function clampHorizontalOffset(offsetX: number | undefined): number {
  if (isCompactMobileViewport()) {
    return Math.max(12, Math.min(16, Math.round(offsetX ?? 16)))
  }
  return Math.max(16, Math.min(160, Math.round(offsetX ?? DEFAULT_HOME.offsetX)))
}

/** Clamp requested bottom edge offset to desktop or compact-mobile bounds. */
export function clampBottomOffset(offsetY: number | undefined): number {
  if (isCompactMobileViewport()) {
    return Math.max(76, Math.min(84, Math.round(offsetY ?? 76)))
  }
  return Math.max(44, Math.min(48, Math.round(offsetY ?? DEFAULT_HOME.offsetY)))
}

/** Clamp requested top edge offset to safe viewport margins. */
export function clampTopOffset(offsetY: number | undefined): number {
  return Math.max(16, Math.min(96, Math.round(offsetY ?? DEFAULT_HOME.offsetY)))
}

/** Compute effective left offset accounting for left sidebar width. */
export function resolveLeftEdgeOffset(size: number, offsetX: number | undefined, leftSidebarWidth: number): number {
  const baseLeft = clampHorizontalOffset(offsetX)
  if (isCompactMobileViewport() || leftSidebarWidth <= 0) return baseLeft
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
  const footprintW = Math.max(size, DOCK_FOOTPRINT_WIDTH)
  const minSafeLeft = Math.round(leftSidebarWidth) + LEFTBAR_AVOID_GAP
  const maxSafeLeft = Math.max(12, vw - footprintW - 12)
  return Math.min(maxSafeLeft, Math.max(baseLeft, minSafeLeft))
}

/** Compute effective right offset accounting for right and left sidebar widths. */
export function resolveRightEdgeOffset(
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

/** Optional measured stage geometry passed by callers to align drag, flight, and settle bounds. */
export interface WebDraggedStageMetrics {
  readonly width?: number | undefined
  readonly height?: number | undefined
  readonly offsetLeft?: number | undefined
  readonly offsetTop?: number | undefined
}

/**
 * Clamp user-dragged pixel coordinates within the safe viewport region.
 * - When `stageMetrics` is provided, aligns strictly with `computeWebThrowBounds` using measured stage dimensions
 *   (falling back to `size`/`badgeHeight` when 0) so live desktop drags never teleport.
 * - When `stageMetrics` is omitted, enforces viewport bounds plus optional `composerRect` / `heroRect` avoidance
 *   (used by resize reflow, collapsed narrow badges, and saved-position restoration).
 * @param size Nominal stage size in CSS pixels.
 * @param x Raw dragged left coordinate.
 * @param y Raw dragged top coordinate.
 * @param composerRect Optional composer exclusion rect.
 * @param badgeHeight Optional collapsed badge height in CSS pixels.
 * @param heroRect Optional Hero headline exclusion rect.
 * @param stageMetrics Optional live measured stage dimensions and root offsets.
 * @returns Clamped bounds within the viewport.
 */
export function clampDraggedBounds(
  size: number,
  x: number,
  y: number,
  composerRect?: DOMRect,
  badgeHeight?: number,
  heroRect?: DOMRect,
  stageMetrics?: WebDraggedStageMetrics,
): PetDesktopBounds {
  const vw = typeof window !== 'undefined' && Number.isFinite(window.innerWidth) && window.innerWidth > 0
    ? window.innerWidth
    : 1280
  const vh = typeof window !== 'undefined' && Number.isFinite(window.innerHeight) && window.innerHeight > 0
    ? window.innerHeight
    : 800
  const compact = isCompactMobileViewport()
  if (stageMetrics !== undefined) {
    const stageW = stageMetrics.width !== undefined && Number.isFinite(stageMetrics.width) && stageMetrics.width > 0
      ? stageMetrics.width
      : size
    const stageH = stageMetrics.height !== undefined && Number.isFinite(stageMetrics.height) && stageMetrics.height > 0
      ? stageMetrics.height
      : (badgeHeight !== undefined && Number.isFinite(badgeHeight) && badgeHeight > 0 ? badgeHeight : size)
    const offsetLeft = stageMetrics.offsetLeft !== undefined && Number.isFinite(stageMetrics.offsetLeft) && stageMetrics.offsetLeft > 0
      ? stageMetrics.offsetLeft
      : 0
    const offsetTop = stageMetrics.offsetTop !== undefined && Number.isFinite(stageMetrics.offsetTop) && stageMetrics.offsetTop > 0
      ? stageMetrics.offsetTop
      : 0
    const bounds = computeWebThrowBounds(stageW, stageH, vw, vh, compact, offsetLeft, offsetTop)
    const safeX = Number.isFinite(x) ? x : bounds.minX
    const safeY = Number.isFinite(y) ? y : bounds.minY
    return {
      x: Math.max(bounds.minX, Math.min(bounds.maxX, Math.round(safeX))),
      y: Math.max(bounds.minY, Math.min(bounds.maxY, Math.round(safeY))),
      width: size,
      height: size,
    }
  }

  const footprintW = compact ? size : Math.max(size, DOCK_FOOTPRINT_WIDTH)
  const avoidH = badgeHeight !== undefined && Number.isFinite(badgeHeight) && badgeHeight > 0 ? badgeHeight : size
  const bottomClearance = compact ? 104 : 44
  const minX = 12
  const minY = 12
  const maxX = Math.max(minX, vw - footprintW - 12)
  const maxY = Math.max(minY, vh - size - bottomClearance)
  const clampedX = Math.max(minX, Math.min(maxX, Math.round(Number.isFinite(x) ? x : minX)))
  const clampedY = Math.max(minY, Math.min(maxY, Math.round(Number.isFinite(y) ? y : minY)))

  const obstacles: DOMRect[] = []
  if (composerRect !== undefined && composerRect.width > 0 && composerRect.height > 0) {
    obstacles.push(composerRect)
  }
  if (heroRect !== undefined && heroRect.width > 0 && heroRect.height > 0) {
    obstacles.push(heroRect)
  }
  if (obstacles.length === 0) {
    return { x: clampedX, y: clampedY, width: size, height: size }
  }

  const hitsAny = (cx: number, cy: number, margin: number): boolean =>
    obstacles.some(rect => rectsOverlapWithMargin(cx, cy, cx + footprintW, cy + avoidH, rect, margin))

  if (!hitsAny(clampedX, clampedY, COMPOSER_AVOID_MARGIN)) {
    return { x: clampedX, y: clampedY, width: size, height: size }
  }

  for (const margin of [COMPOSER_AVOID_MARGIN, 0]) {
    const candidates: { readonly x: number; readonly y: number }[] = [
      { x: minX, y: minY },
      { x: maxX, y: minY },
      { x: minX, y: maxY },
      { x: maxX, y: maxY },
    ]
    for (const rect of obstacles) {
      candidates.push(
        { x: clampedX, y: Math.floor(rect.top - avoidH - margin) },
        { x: clampedX, y: Math.ceil(rect.bottom + margin) },
        { x: Math.floor(rect.left - footprintW - margin), y: clampedY },
        { x: Math.ceil(rect.right + margin), y: clampedY },
      )
    }
    let best: { readonly x: number; readonly y: number } | undefined
    let bestDistSq = Number.POSITIVE_INFINITY
    for (const candidate of candidates) {
      if (candidate.x < minX || candidate.x > maxX || candidate.y < minY || candidate.y > maxY) continue
      if (hitsAny(candidate.x, candidate.y, margin)) continue
      const dx = candidate.x - clampedX
      const dy = candidate.y - clampedY
      const distSq = dx * dx + dy * dy
      if (distSq < bestDistSq) {
        bestDistSq = distSq
        best = candidate
      }
    }
    if (best !== undefined) {
      return { x: best.x, y: best.y, width: size, height: size }
    }
  }

  return { x: clampedX, y: clampedY, width: size, height: size }
}
