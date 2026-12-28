/** Viewport bounds clamping and sidebar/composer avoidance tracking for the Web pet carrier. */
import type { PetDesktopBounds, PetDesktopHome } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import {
  clampBottomOffset,
  clampDraggedBounds,
  clampHorizontalOffset,
  clampTopOffset,
  clampWebSize,
  COMPOSER_AVOID_MARGIN,
  computeAnchorBounds,
  DOCK_ESTIMATED_HEIGHT,
  DOCK_FOOTPRINT_WIDTH,
  getComposerAvoidanceRect,
  getHeroHeadlineRect,
  hasOpenGraphWorkbenchFromDom,
  isCompactMobileViewport,
  isNarrowViewport,
  isSplitPaneAvoidanceActive,
  rectsOverlapWithMargin,
  resolveDockPlacement,
  resolveLeftEdgeOffset,
  resolveRightEdgeOffset,
  VIEWPORT_EDGE_PAD,
} from './web-pet-carrier-geometry.ts'

export {
  clampDraggedBounds,
  clampWebSize,
  computeAnchorBounds,
  DEFAULT_HOME,
  DOCK_ESTIMATED_HEIGHT,
  DOCK_FOOTPRINT_WIDTH,
  getComposerAvoidanceRect,
  getHeroHeadlineRect,
  hasOpenGraphWorkbenchFromDom,
  isCompactMobileViewport,
  isNarrowViewport,
  isSplitPaneAvoidanceActive,
  NARROW_COLLAPSE_BREAKPOINT,
  resolveBubblePlacement,
  resolveDockPlacement,
  serializeHome,
  SPLIT_PANE_MAIN_WIDTH_THRESHOLD,
  VIEWPORT_EDGE_PAD,
  type BubblePlacementResult,
  type DockPlacementResult,
} from './web-pet-carrier-geometry.ts'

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

/** Slot surface fields manipulated by layout anchoring and drag positioning. */
export interface WebPetLayoutTarget {
  root: HTMLDivElement
  home: PetDesktopHome
  bounds: PetDesktopBounds
  requestedWidth: number | undefined
  userDragged: boolean
}

/** Live drag viewport bounds passed when settling a free pointer drag. */
export interface WebPetDragBounds {
  readonly minX: number
  readonly maxX: number
  readonly minY: number
  readonly maxY: number
}

/** Rightbar/composer observer controller and slot layout applier. */
export interface WebPetLayoutController {
  getLeftSidebarAvoidanceWidth(): number
  getRightbarAvoidanceWidth(): number
  isSplitPaneActive(): boolean
  syncDockPlacement(slot: WebPetLayoutTarget): void
  applyAnchorPosition(slot: WebPetLayoutTarget, size?: number): void
  applyDraggedPosition(slot: WebPetLayoutTarget, x: number, y: number, size?: number): void
  applySettledDragPosition(slot: WebPetLayoutTarget, x: number, y: number, liveBounds?: WebPetDragBounds, size?: number): void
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
  const preferredDraggedPos = new WeakMap<WebPetLayoutTarget, { x: number; y: number }>()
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
    const graph = document.querySelector<HTMLElement>('[data-avenlo-execution-graph]')
    if (graph !== null && graph.closest('[hidden]') === null) {
      const graphWidth = readElementWidth(graph)
      const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1280
      if (graphWidth > 0 && graphWidth < vw * 0.85) return Math.round(graphWidth)
    }
    return 0
  }

  const isSplitPaneActive = (splitCompactHint = false): boolean => {
    const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1280
    return isSplitPaneAvoidanceActive({
      rightbarWidth: getRightbarAvoidanceWidth(),
      leftSidebarWidth: getLeftSidebarAvoidanceWidth(),
      viewportWidth: vw,
      splitCompact: splitCompactHint,
      hasOpenGraphWorkbench: hasOpenGraphWorkbenchFromDom(),
    })
  }

  const syncDockPlacement = (slot: WebPetLayoutTarget): void => {
    const vw = typeof window !== 'undefined' && Number.isFinite(window.innerWidth) && window.innerWidth > 0
      ? window.innerWidth
      : 1280
    const vh = typeof window !== 'undefined' && Number.isFinite(window.innerHeight) && window.innerHeight > 0
      ? window.innerHeight
      : 800
    const stageEl = slot.root.querySelector<HTMLElement>('.avenlo-web-pet-stage')
    const dockEl = slot.root.querySelector<HTMLElement>('.avenlo-web-pet-dock')
    const stageRect = stageEl?.getBoundingClientRect()
    const dockRect = dockEl?.getBoundingClientRect()
    const dockHeight = dockEl !== null && dockEl.offsetHeight > 0
      ? dockEl.offsetHeight
      : (dockRect !== undefined && dockRect.height > 0 ? dockRect.height : DOCK_ESTIMATED_HEIGHT)
    const dockWidth = dockEl !== null && dockEl.offsetWidth > 0
      ? dockEl.offsetWidth
      : (dockRect !== undefined && dockRect.width > 0 ? dockRect.width : DOCK_FOOTPRINT_WIDTH)

    const isSplitCompact = slot.root.dataset.splitCompact === 'true'
    const isHeroSafe = slot.root.dataset.heroSafe === 'true'
    const compact = isCompactMobileViewport()
    const isBottomAnchoredInFlow = !slot.userDragged && slot.root.dataset.anchorY === 'bottom' && !isHeroSafe && !isSplitCompact && !compact

    let stageLeft: number
    let stageTop: number
    let stageWidth: number
    let stageHeight: number
    if (stageRect !== undefined && stageRect.width > 0 && stageRect.height > 0) {
      stageLeft = stageRect.left
      stageTop = stageRect.top
      stageWidth = stageRect.width
      stageHeight = stageRect.height
    } else {
      stageWidth = isSplitCompact ? 96 : slot.bounds.width
      stageHeight = isSplitCompact ? 76 : slot.bounds.height
      const bottomPx = parsePx(slot.root.style.bottom)
      const topPx = parsePx(slot.root.style.top)
      const rightPx = parsePx(slot.root.style.right)
      const leftPx = parsePx(slot.root.style.left)
      if (slot.root.style.left !== '' && slot.root.style.left !== 'auto') {
        stageLeft = leftPx
      } else if (slot.root.style.right !== '' && slot.root.style.right !== 'auto') {
        stageLeft = vw - rightPx - stageWidth
      } else {
        stageLeft = slot.bounds.x
      }
      if (slot.root.style.top !== '' && slot.root.style.top !== 'auto') {
        stageTop = topPx
      } else if (slot.root.style.bottom !== '' && slot.root.style.bottom !== 'auto') {
        const inFlowBottomReserve = isBottomAnchoredInFlow ? dockHeight + 26 : 0
        stageTop = vh - bottomPx - inFlowBottomReserve - stageHeight
      } else {
        stageTop = slot.bounds.y
      }
    }

    const anchorX = slot.root.dataset.anchorX === 'left'
      ? 'left'
      : slot.root.dataset.anchorX === 'right'
        ? 'right'
        : undefined
    const resolved = resolveDockPlacement({
      stageLeft,
      stageTop,
      stageWidth,
      stageHeight,
      dockWidth,
      dockHeight,
      viewportWidth: vw,
      viewportHeight: vh,
      anchorX,
      pad: VIEWPORT_EDGE_PAD,
    })

    slot.root.dataset.dockPlacement = resolved.placement
    slot.root.dataset.dockAlign = resolved.align
    slot.root.style.setProperty('--avenlo-dock-height', `${String(resolved.dockHeight)}px`)
    if (resolved.shiftX !== 0) {
      slot.root.style.setProperty('--avenlo-dock-shift-x', `${String(resolved.shiftX)}px`)
    } else {
      slot.root.style.removeProperty('--avenlo-dock-shift-x')
    }
  }

  const resolveBottomAvoidanceOffset = (
    size: number,
    home: PetDesktopHome,
    isLeft: boolean,
    anchorXOffset: number,
    collapsedBadge = false,
    heroRect?: DOMRect,
    heroSafe = false,
    splitCompact = false,
  ): number => {
    const baseBottom = clampBottomOffset(home.offsetY)
    if (typeof window === 'undefined') return baseBottom
    const rect = getComposerAvoidanceRect()
    const vw = window.innerWidth
    const vh = window.innerHeight
    const compact = isCompactMobileViewport()
    const narrow = isNarrowViewport()
    const stageOnlyWidth = compact || heroSafe || splitCompact
    const footprintW = splitCompact ? 96 : (stageOnlyWidth ? size : Math.max(size, DOCK_FOOTPRINT_WIDTH))
    const footprintH = narrow && collapsedBadge
      ? 40
      : (splitCompact ? 76 : (heroSafe ? size : size + 44))
    const petLeft = isLeft ? anchorXOffset : vw - anchorXOffset - footprintW
    const petRight = petLeft + footprintW
    const baseTop = vh - footprintH - baseBottom
    const baseBottomEdge = vh - baseBottom
    const overlapsComposer = rect !== undefined
      && !(petRight <= rect.left - COMPOSER_AVOID_MARGIN || petLeft >= rect.right + COMPOSER_AVOID_MARGIN)
      && !(baseBottomEdge <= rect.top - COMPOSER_AVOID_MARGIN || baseTop >= rect.bottom + COMPOSER_AVOID_MARGIN)
    const overlapsHeroAtBase = heroRect !== undefined
      && rectsOverlapWithMargin(petLeft, baseTop, petRight, baseBottomEdge, heroRect, COMPOSER_AVOID_MARGIN)
    if (!overlapsComposer && !overlapsHeroAtBase) return baseBottom
    const aboveGap = compact || splitCompact ? 12 : 52
    const maxSafeBottom = Math.max(VIEWPORT_EDGE_PAD, vh - footprintH - (compact || splitCompact ? VIEWPORT_EDGE_PAD : 72))
    if (rect !== undefined && overlapsComposer) {
      if (rect.bottom < vh - 120 || heroRect !== undefined || splitCompact) {
        const belowStageFit = Math.floor(vh - rect.bottom - footprintH - VIEWPORT_EDGE_PAD)
        if (belowStageFit >= VIEWPORT_EDGE_PAD) return Math.min(baseBottom, belowStageFit)
      }
      const aboveBottom = Math.round(vh - rect.top + aboveGap)
      const candidate = Math.max(baseBottom, Math.min(aboveBottom, maxSafeBottom))
      if (heroRect === undefined) return candidate
      const candidateTop = vh - footprintH - candidate
      const candidateBottom = vh - candidate
      if (!rectsOverlapWithMargin(petLeft, candidateTop, petRight, candidateBottom, heroRect, COMPOSER_AVOID_MARGIN)) {
        return candidate
      }
    }
    if (heroRect !== undefined) {
      const aboveHeroBottom = Math.round(vh - heroRect.top + (compact ? 12 : 24))
      const clampedAboveHero = Math.max(baseBottom, Math.min(aboveHeroBottom, maxSafeBottom))
      const heroTop = vh - footprintH - clampedAboveHero
      const heroBottom = vh - clampedAboveHero
      const hitsHero = rectsOverlapWithMargin(petLeft, heroTop, petRight, heroBottom, heroRect, COMPOSER_AVOID_MARGIN)
      const hitsComposer = rect !== undefined
        && rectsOverlapWithMargin(petLeft, heroTop, petRight, heroBottom, rect, COMPOSER_AVOID_MARGIN)
      if (!hitsHero && !hitsComposer) return clampedAboveHero
      const safeTop = vh - footprintH - maxSafeBottom
      const safeBottom = vh - maxSafeBottom
      const safeHitsHero = rectsOverlapWithMargin(petLeft, safeTop, petRight, safeBottom, heroRect, COMPOSER_AVOID_MARGIN)
      const safeHitsComposer = rect !== undefined
        && rectsOverlapWithMargin(petLeft, safeTop, petRight, safeBottom, rect, COMPOSER_AVOID_MARGIN)
      if (!safeHitsHero && !safeHitsComposer) {
        return maxSafeBottom
      }
    }
    return baseBottom
  }

  const applyAnchorPosition = (slot: WebPetLayoutTarget, size: number = slot.bounds.width): void => {
    const leftSidebarWidth = getLeftSidebarAvoidanceWidth()
    const rightbarWidth = getRightbarAvoidanceWidth()
    const hasGraphWorkbench = hasOpenGraphWorkbenchFromDom()
    const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1280
    const vh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 800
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
    const composerRect = getComposerAvoidanceRect()
    const heroRect = !isTop && !isCompactMobileViewport() ? getHeroHeadlineRect() : undefined
    const baseSplitPane = isSplitPaneAvoidanceActive({
      rightbarWidth,
      leftSidebarWidth,
      viewportWidth: vw,
      hasOpenGraphWorkbench: hasGraphWorkbench,
    })
    if (!isLeft && !isTop && rightbarWidth > 0 && !isNarrowViewport() && typeof document !== 'undefined' && composerRect !== undefined) {
      const footprintW = isCompactMobileViewport() ? size : Math.max(size, DOCK_FOOTPRINT_WIDTH)
      const petLeft = vw - effectiveRight - footprintW
      const petRight = petLeft + footprintW
      const overlapsComposer = petLeft < composerRect.right + COMPOSER_AVOID_MARGIN && petRight > composerRect.left - COMPOSER_AVOID_MARGIN
      const canRelocateLeftCleanly = leftSidebarWidth <= 0 || effectiveLeft + footprintW <= composerRect.left - COMPOSER_AVOID_MARGIN
      if (overlapsComposer && canRelocateLeftCleanly && !hasGraphWorkbench) {
        squeezedByRightbar = true
      } else if (overlapsComposer || baseSplitPane) {
        splitCompact = true
      }
    }
    const splitPane = baseSplitPane || splitCompact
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
    if (splitPane) {
      slot.root.dataset.splitPane = 'true'
    } else {
      delete slot.root.dataset.splitPane
    }
    delete slot.root.dataset.rightbarSqueezed
    const compactRight = splitCompact ? Math.min(effectiveRight, Math.round(rightbarWidth) + VIEWPORT_EDGE_PAD) : effectiveRight
    const effectiveHorizontal = effectiveIsLeft ? effectiveLeft : compactRight
    const effectiveHome = squeezedByRightbar ? { ...slot.home, anchor: 'bottom-left' as const } : slot.home
    const heroSafe = heroRect !== undefined
    if (heroSafe) {
      slot.root.dataset.heroSafe = 'true'
    } else {
      delete slot.root.dataset.heroSafe
    }
    const effectiveBottom = isTop ? 0 : resolveBottomAvoidanceOffset(
      size,
      effectiveHome,
      effectiveIsLeft,
      effectiveHorizontal,
      slot.root.dataset.narrowCollapsed === 'true',
      heroRect,
      heroSafe,
      splitCompact,
    )
    if (!isTop) {
      const footprintW = splitCompact ? 96 : (isCompactMobileViewport() || heroSafe ? size : Math.max(size, DOCK_FOOTPRINT_WIDTH))
      const footprintH = isNarrowViewport() && slot.root.dataset.narrowCollapsed === 'true'
        ? 40
        : (splitCompact ? 76 : (heroSafe ? size : size + 44))
      const rawX = effectiveIsLeft ? effectiveLeft : vw - footprintW - compactRight
      slot.bounds = {
        ...slot.bounds,
        x: Math.max(VIEWPORT_EDGE_PAD, Math.min(vw - footprintW - VIEWPORT_EDGE_PAD, rawX)),
        y: Math.max(VIEWPORT_EDGE_PAD, Math.min(vh - footprintH - VIEWPORT_EDGE_PAD, vh - footprintH - effectiveBottom)),
      }
    }
    slot.root.style.setProperty('--avenlo-pet-rightbar-offset', `${String(squeezedByRightbar ? 0 : dodgeOffset)}px`)
    slot.root.dataset.anchorX = effectiveIsLeft ? 'left' : 'right'
    slot.root.dataset.anchorY = isTop ? 'top' : 'bottom'
    slot.root.style.left = effectiveIsLeft ? `${String(effectiveLeft)}px` : 'auto'
    slot.root.style.right = effectiveIsLeft ? 'auto' : `${String(compactRight)}px`
    slot.root.style.top = isTop ? `${String(clampTopOffset(slot.home.offsetY))}px` : 'auto'
    slot.root.style.bottom = isTop ? 'auto' : `${String(effectiveBottom)}px`
    syncDockPlacement(slot)
  }

  const commitDraggedBounds = (slot: WebPetLayoutTarget, clamped: PetDesktopBounds): void => {
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
    slot.bounds = clamped
    slot.root.dataset.anchorX = clamped.x + clamped.width / 2 < vw / 2 ? 'left' : 'right'
    delete slot.root.dataset.anchorY
    delete slot.root.dataset.rightbarSqueezed
    delete slot.root.dataset.rightbarRelocated
    delete slot.root.dataset.splitCompact
    delete slot.root.dataset.heroSafe
    if (isSplitPaneActive(false)) {
      slot.root.dataset.splitPane = 'true'
    } else {
      delete slot.root.dataset.splitPane
    }
    slot.root.style.setProperty('--avenlo-pet-size', `${String(clamped.width)}px`)
    slot.root.style.setProperty('--avenlo-pet-rightbar-offset', '0px')
    slot.root.style.left = `${String(clamped.x)}px`
    slot.root.style.top = `${String(clamped.y)}px`
    slot.root.style.right = 'auto'
    slot.root.style.bottom = 'auto'
    syncDockPlacement(slot)
  }

  const resolveDraggedBounds = (
    slot: WebPetLayoutTarget,
    x: number,
    y: number,
    size: number,
    liveBounds?: WebPetDragBounds,
  ): PetDesktopBounds => {
    const composerRect = getComposerAvoidanceRect()
    const heroRect = getHeroHeadlineRect()
    const compact = isCompactMobileViewport()
    const badgeH = isNarrowViewport() && slot.root.dataset.narrowCollapsed === 'true' ? 40 : undefined
    const leftSidebarWidth = getLeftSidebarAvoidanceWidth()
    const vw = typeof window !== 'undefined' && Number.isFinite(window.innerWidth) && window.innerWidth > 0
      ? window.innerWidth
      : 1280
    const vh = typeof window !== 'undefined' && Number.isFinite(window.innerHeight) && window.innerHeight > 0
      ? window.innerHeight
      : 800
    const footprintW = compact ? size : Math.max(size, DOCK_FOOTPRINT_WIDTH)
    const avoidH = badgeH ?? size
    const minSidebarX = !compact && leftSidebarWidth > 0 ? Math.round(leftSidebarWidth) + 16 : 12
    const minX = liveBounds !== undefined ? Math.max(liveBounds.minX, minSidebarX) : minSidebarX
    const maxX = liveBounds !== undefined
      ? Math.max(minX, Math.min(liveBounds.maxX, vw - size - 12))
      : Math.max(minX, vw - footprintW - 12)
    const safeMaxX = Math.max(minX, Math.min(maxX, vw - footprintW - 12))
    const minY = liveBounds !== undefined ? liveBounds.minY : 12
    const maxY = liveBounds !== undefined
      ? Math.max(minY, liveBounds.maxY)
      : Math.max(minY, vh - size - (compact ? 104 : 44))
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
      if (liveBounds !== undefined) return { x: clampedX, y: clampedY, width: size, height: size }
      const base = clampDraggedBounds(size, clampedX, clampedY, undefined, badgeH, undefined)
      return { ...base, x: Math.max(minX, Math.min(safeMaxX, base.x)) }
    }

    const hitsAny = (cx: number, cy: number, margin: number): boolean =>
      obstacles.some(rect => rectsOverlapWithMargin(cx, cy, cx + footprintW, cy + avoidH, rect, margin))

    if (!hitsAny(clampedX, clampedY, COMPOSER_AVOID_MARGIN)) {
      if (liveBounds !== undefined) return { x: clampedX, y: clampedY, width: size, height: size }
      const base = clampDraggedBounds(size, clampedX, clampedY, composerRect, badgeH, heroRect)
      if (base.x >= minX && base.x <= safeMaxX && base.y >= minY && base.y <= maxY) return base
      return { x: Math.max(minX, Math.min(safeMaxX, clampedX)), y: clampedY, width: size, height: size }
    }

    const delegated = clampDraggedBounds(size, clampedX, clampedY, composerRect, badgeH, heroRect)
    if (
      delegated.x >= minX
      && delegated.x <= safeMaxX
      && delegated.y >= minY
      && delegated.y <= maxY
      && !hitsAny(delegated.x, delegated.y, 0)
    ) {
      return delegated
    }

    const clampedCandidateX = Math.max(minX, Math.min(safeMaxX, clampedX))
    for (const margin of [COMPOSER_AVOID_MARGIN, 0]) {
      const candidates: { readonly x: number; readonly y: number }[] = [
        { x: minX, y: minY },
        { x: safeMaxX, y: minY },
        { x: minX, y: maxY },
        { x: safeMaxX, y: maxY },
      ]
      for (const rect of obstacles) {
        candidates.push(
          { x: clampedCandidateX, y: Math.floor(rect.top - avoidH - margin) },
          { x: clampedCandidateX, y: Math.ceil(rect.bottom + margin) },
          { x: Math.floor(rect.left - footprintW - margin), y: clampedY },
          { x: Math.ceil(rect.right + margin), y: clampedY },
        )
      }
      let best: { readonly x: number; readonly y: number } | undefined
      let bestDistSq = Number.POSITIVE_INFINITY
      for (const candidate of candidates) {
        if (candidate.x < minX || candidate.x > safeMaxX || candidate.y < minY || candidate.y > maxY) continue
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

    return { x: clampedCandidateX, y: clampedY, width: size, height: size }
  }

  const applyDraggedPosition = (
    slot: WebPetLayoutTarget,
    x: number,
    y: number,
    size: number = slot.bounds.width,
  ): void => {
    preferredDraggedPos.set(slot, { x, y })
    commitDraggedBounds(slot, resolveDraggedBounds(slot, x, y, size))
  }

  const applySettledDragPosition = (
    slot: WebPetLayoutTarget,
    x: number,
    y: number,
    liveBounds?: WebPetDragBounds,
    size: number = slot.bounds.width,
  ): void => {
    const resolved = resolveDraggedBounds(slot, x, y, size, liveBounds)
    preferredDraggedPos.set(slot, { x: resolved.x, y: resolved.y })
    commitDraggedBounds(slot, resolved)
  }

  const applyFreePosition = (
    slot: WebPetLayoutTarget,
    x: number,
    y: number,
    size: number = slot.bounds.width,
  ): void => {
    const rx = Math.round(x)
    const ry = Math.round(y)
    if (slot.userDragged) {
      preferredDraggedPos.set(slot, { x: rx, y: ry })
    }
    commitDraggedBounds(slot, { x: rx, y: ry, width: size, height: size })
  }

  const syncSlotLayout = (slot: WebPetLayoutTarget, size: number = clampWebSize(slot.requestedWidth)): void => {
    const widePanelActive = typeof document !== 'undefined'
      && document.querySelector('[data-avenlo-token-usage-page], [data-global-panel]') !== null
    if (widePanelActive) {
      slot.root.dataset.widePanelCollapsed = 'true'
    } else {
      delete slot.root.dataset.widePanelCollapsed
    }
    if (slot.userDragged) {
      const target = preferredDraggedPos.get(slot) ?? { x: slot.bounds.x, y: slot.bounds.y }
      commitDraggedBounds(slot, resolveDraggedBounds(slot, target.x, target.y, size))
    } else {
      preferredDraggedPos.delete(slot)
      applyAnchorPosition(slot, size)
    }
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
    isSplitPaneActive: () => isSplitPaneActive(false),
    syncDockPlacement,
    applyAnchorPosition,
    applyDraggedPosition,
    applySettledDragPosition,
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
