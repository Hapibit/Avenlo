/**
 * Pure viewport-culling geometry helpers for {@link ExecutionGraphTab}.
 * Keeps DOM node and SVG edge counts bounded when an execution graph exceeds
 * {@link EXECUTION_VIEWPORT_CULL_THRESHOLD} visible nodes while preserving full
 * rendering for small graphs and zero-sized test viewports (jsdom).
 */
import type {
  ExecutionBoxRect,
  ExecutionFoldCapsuleNode,
  ExecutionGraphEdge,
  FoldedExecutionGraphView,
  PositionedExecutionNode,
} from './execution-graph-model.ts'

/** Visible node count above which {@link cullExecutionGraphView} enables viewport culling. */
export const EXECUTION_VIEWPORT_CULL_THRESHOLD = 40

/** Pixel margin added on every side of the scroll viewport to prevent pop-in during scrolling. */
export const EXECUTION_VIEWPORT_OVERSCAN_PX = 240

/** Axis-aligned scrollable viewport rectangle in execution canvas coordinates. */
export interface ExecutionViewportRect {
  readonly left: number
  readonly top: number
  readonly right: number
  readonly bottom: number
}

/** Subset of an {@link FoldedExecutionGraphView} intersecting the active viewport. */
export interface CulledExecutionGraphView {
  readonly nodes: readonly PositionedExecutionNode[]
  readonly capsules: readonly ExecutionFoldCapsuleNode[]
  readonly edges: readonly ExecutionGraphEdge[]
  readonly culled: boolean
}

/** Minimal scrollable container dimensions consumed by {@link measureExecutionViewportRect}. */
export interface ExecutionViewportElementMetrics {
  readonly scrollLeft: number
  readonly scrollTop: number
  readonly clientWidth: number
  readonly clientHeight: number
}

/**
 * Measure the active canvas viewport rectangle expanded by `overscanPx`.
 * Returns `null` when the container is absent or has non-positive dimensions (e.g. jsdom defaults).
 * @param el - Scroll viewport element metrics, or `null` when unmounted.
 * @param overscanPx - Margin added around all four edges of the viewport.
 * @returns Overscanned viewport rectangle, or `null` when culling should be bypassed.
 */
export function measureExecutionViewportRect(
  el: ExecutionViewportElementMetrics | null,
  overscanPx: number = EXECUTION_VIEWPORT_OVERSCAN_PX,
): ExecutionViewportRect | null {
  if (el === null || el.clientWidth <= 0 || el.clientHeight <= 0) return null
  return {
    left: el.scrollLeft - overscanPx,
    top: el.scrollTop - overscanPx,
    right: el.scrollLeft + el.clientWidth + overscanPx,
    bottom: el.scrollTop + el.clientHeight + overscanPx,
  }
}

/**
 * Compare two optional {@link ExecutionViewportRect} values by coordinates.
 * @param a - Previous viewport rectangle.
 * @param b - Next viewport rectangle.
 * @returns `true` when both are `null` or share identical edge coordinates.
 */
export function areViewportRectsEqual(
  a: ExecutionViewportRect | null,
  b: ExecutionViewportRect | null,
): boolean {
  if (a === b) return true
  if (a === null || b === null) return false
  return a.left === b.left && a.top === b.top && a.right === b.right && a.bottom === b.bottom
}

/**
 * Test whether a positioned node or capsule bounding box intersects `viewport`.
 * @param box - Axis-aligned element rectangle in canvas coordinates.
 * @param viewport - Overscanned viewport rectangle.
 * @returns `true` when the two rectangles overlap or touch.
 */
export function intersectsExecutionViewport(
  box: ExecutionBoxRect,
  viewport: ExecutionViewportRect,
): boolean {
  return (
    box.x + box.width >= viewport.left
    && box.x <= viewport.right
    && box.y + box.height >= viewport.top
    && box.y <= viewport.bottom
  )
}

/**
 * Test whether a causal SVG edge between `source` and `target` can intersect `viewport`.
 * Checks both endpoint boxes and their union bounding box (which encloses cubic Bézier curves
 * emitted by `buildExecutionEdgePath`).
 * @param source - Edge source bounding box.
 * @param target - Edge target bounding box.
 * @param viewport - Overscanned viewport rectangle.
 * @returns `true` when the edge should remain rendered.
 */
export function edgeIntersectsExecutionViewport(
  source: ExecutionBoxRect,
  target: ExecutionBoxRect,
  viewport: ExecutionViewportRect,
): boolean {
  if (intersectsExecutionViewport(source, viewport) || intersectsExecutionViewport(target, viewport)) {
    return true
  }
  const minX = Math.min(source.x, target.x)
  const minY = Math.min(source.y, target.y)
  const maxX = Math.max(source.x + source.width, target.x + target.width)
  const maxY = Math.max(source.y + source.height, target.y + target.height)
  return maxX >= viewport.left && minX <= viewport.right && maxY >= viewport.top && minY <= viewport.bottom
}

/**
 * Filter a folded execution graph view down to nodes, capsules, and edges intersecting `viewport`.
 * Bypassed when `viewport` is `null` or `view.visibleNodes.length <= threshold`.
 * @param view - Full folded execution graph view.
 * @param boxById - Lookup map containing all visible nodes and capsules for edge bounding-box checks.
 * @param viewport - Overscanned viewport rectangle, or `null` when unavailable.
 * @param threshold - Node count threshold enabling culling.
 * @returns Culled (or pass-through) render lists and whether culling was active.
 */
export function cullExecutionGraphView(
  view: FoldedExecutionGraphView,
  boxById: ReadonlyMap<string, ExecutionBoxRect>,
  viewport: ExecutionViewportRect | null,
  threshold: number = EXECUTION_VIEWPORT_CULL_THRESHOLD,
): CulledExecutionGraphView {
  if (viewport === null || view.visibleNodes.length <= threshold) {
    return {
      nodes: view.visibleNodes,
      capsules: view.capsules,
      edges: view.visibleEdges,
      culled: false,
    }
  }
  const nodes = view.visibleNodes.filter(node => intersectsExecutionViewport(node, viewport))
  const capsules = view.capsules.filter(capsule => intersectsExecutionViewport(capsule, viewport))
  const edges = view.visibleEdges.filter((edge) => {
    const source = boxById.get(edge.source)
    const target = boxById.get(edge.target)
    if (source === undefined || target === undefined) return false
    return edgeIntersectsExecutionViewport(source, target, viewport)
  })
  return { nodes, capsules, edges, culled: true }
}
