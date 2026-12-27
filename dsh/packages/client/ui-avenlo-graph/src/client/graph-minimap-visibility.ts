const MINIMAP_MIN_NODES = 4
const MINIMAP_SPREAD_X_PX = 1400
const MINIMAP_SPREAD_Y_PX = 900

/**
 * Decide whether the canvas MiniMap should render.
 * Suppresses the MiniMap on empty or small starter canvases (<= 3 close nodes)
 * and reveals it once the graph grows past 3 nodes or spans beyond one viewport.
 * @param nodes - Visible projected nodes on the canvas.
 * @param viewportWideEnough - Whether the host container meets the minimum width threshold.
 * @returns `true` when the MiniMap adds navigation value.
 */
export function shouldShowGraphMiniMap(
  nodes: readonly { readonly position: { readonly x: number; readonly y: number } }[],
  viewportWideEnough: boolean,
): boolean {
  if (!viewportWideEnough || nodes.length === 0) return false
  if (nodes.length >= MINIMAP_MIN_NODES) return true
  let minX = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  for (const node of nodes) {
    const { x, y } = node.position
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (y < minY) minY = y
    if (y > maxY) maxY = y
  }
  return (maxX - minX) > MINIMAP_SPREAD_X_PX || (maxY - minY) > MINIMAP_SPREAD_Y_PX
}
