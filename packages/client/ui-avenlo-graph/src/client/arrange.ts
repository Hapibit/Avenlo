/** Alignment and distribution for the box-selection toolbar (ThoughtDAG port, MIT). */
import type { AnyGraphNode } from './graph.ts'

/** The edge or centre line the selection aligns on. */
export type AlignMode = 'left' | 'right' | 'top' | 'bottom' | 'centerX' | 'centerY'

/** The axis along which the selection is spread evenly. */
export type DistributeAxis = 'horizontal' | 'vertical'

/** Card footprint before React Flow measures the DOM (same default as nodeCenter). */
const DEFAULT_WIDTH = 520
const DEFAULT_HEIGHT = 160

const nodeWidth = (node: AnyGraphNode): number => node.measured?.width ?? node.width ?? DEFAULT_WIDTH
const nodeHeight = (node: AnyGraphNode): number => node.measured?.height ?? node.height ?? DEFAULT_HEIGHT

/**
 * Align graph nodes on one edge or centre line of their shared bounding box.
 * Frames count as ordinary nodes: they carry explicit sizes and move whole.
 * @param nodes - selected nodes; neither the array nor its members are modified.
 * @param mode - target line; `centerX` / `centerY` use the bounding box centre.
 * @returns a new array in input order with new positions, or the input array
 *   itself when it holds fewer than two nodes.
 */
export function alignNodes(nodes: AnyGraphNode[], mode: AlignMode): AnyGraphNode[] {
  if (nodes.length < 2) return nodes
  const boxes = nodes.map(node => ({
    node,
    width: nodeWidth(node),
    height: nodeHeight(node),
    x: node.position.x,
    y: node.position.y,
  }))
  const left = Math.min(...boxes.map(box => box.x))
  const right = Math.max(...boxes.map(box => box.x + box.width))
  const top = Math.min(...boxes.map(box => box.y))
  const bottom = Math.max(...boxes.map(box => box.y + box.height))
  const centreX = (left + right) / 2
  const centreY = (top + bottom) / 2
  return boxes.map(({ node, width, height, x, y }) => {
    let nextX = x
    let nextY = y
    switch (mode) {
      case 'left': nextX = left; break
      case 'right': nextX = right - width; break
      case 'top': nextY = top; break
      case 'bottom': nextY = bottom - height; break
      case 'centerX': nextX = centreX - width / 2; break
      case 'centerY': nextY = centreY - height / 2; break
    }
    return { ...node, position: { x: nextX, y: nextY } }
  })
}

/**
 * Spread nodes so their centres are evenly spaced along one axis. The two
 * outermost nodes keep their centres fixed; the rest move between them.
 * @param nodes - selected nodes; neither the array nor its members are modified.
 * @param axis - `horizontal` spaces centres along x, `vertical` along y.
 * @returns a new array in input order with new positions, or the input array
 *   itself when it holds fewer than two nodes.
 */
export function distributeNodes(nodes: AnyGraphNode[], axis: DistributeAxis): AnyGraphNode[] {
  if (nodes.length < 2) return nodes
  const horizontal = axis === 'horizontal'
  const entries = nodes.map((node, index) => {
    const width = nodeWidth(node)
    const height = nodeHeight(node)
    return {
      index,
      size: horizontal ? width : height,
      centre: horizontal ? node.position.x + width / 2 : node.position.y + height / 2,
    }
  })
  const ordered = [...entries].sort((a, b) => a.centre - b.centre || a.index - b.index)
  const first = ordered[0]
  const last = ordered[ordered.length - 1]
  if (first === undefined || last === undefined) return nodes
  const step = (last.centre - first.centre) / (ordered.length - 1)
  const coordinates = new Map<number, number>()
  ordered.forEach((entry, rank) => {
    coordinates.set(entry.index, first.centre + step * rank - entry.size / 2)
  })
  return nodes.map((node, index) => {
    const coordinate = coordinates.get(index)
    if (coordinate === undefined) return node
    return { ...node, position: horizontal ? { x: coordinate, y: node.position.y } : { x: node.position.x, y: coordinate } }
  })
}
