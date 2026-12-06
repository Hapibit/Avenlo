/** Frame membership and hierarchical fold helpers ported from ThoughtDAG's canvas frames (MIT). */
import type { AnyGraphNode, GraphEdge, GraphFrameNode } from './graph.ts'
import { isFrameNode } from './graph.ts'

/** Rectangle in the coordinates used to place the graph menu. */
export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

/** Visual height of a collapsed frame title bar on the React Flow canvas. */
export const COLLAPSED_FRAME_HEIGHT = 44

/**
 * A frame's logical containment rectangle: prefers measured size when expanded,
 * and preserves stored region dimensions while `data.collapsed` is `true` so
 * collapsed frames retain ownership of their member nodes.
 * @param frame - Frame region node.
 * @returns Logical region rectangle in flow coordinates.
 */
export function frameRect(frame: GraphFrameNode): Rect {
  if (frame.data.collapsed === true) {
    return {
      x: frame.position.x,
      y: frame.position.y,
      width: frame.width ?? frame.measured?.width ?? 0,
      height: frame.height ?? frame.measured?.height ?? 0,
    }
  }
  return {
    x: frame.position.x,
    y: frame.position.y,
    width: frame.measured?.width ?? frame.width ?? 0,
    height: frame.measured?.height ?? frame.height ?? 0,
  }
}

/**
 * A node's centre, with the card's default footprint (520×160) before it is measured.
 * @param node - Canvas node.
 * @returns Flow-space center point.
 */
export function nodeCenter(node: AnyGraphNode): { x: number; y: number } {
  return {
    x: node.position.x + (node.measured?.width ?? 520) / 2,
    y: node.position.y + (node.measured?.height ?? 160) / 2,
  }
}

/**
 * `inner` lies fully inside `outer` and is strictly smaller: the only
 * relation that nests one frame in another.
 * @param outer - Candidate outer frame rectangle.
 * @param inner - Candidate inner frame rectangle.
 * @returns `true` when `inner` is strictly contained within `outer`.
 */
export function frameContains(outer: Rect, inner: Rect): boolean {
  const strictlyLarger = outer.width * outer.height > inner.width * inner.height
  return strictlyLarger
    && inner.x >= outer.x && inner.y >= outer.y
    && inner.x + inner.width <= outer.x + outer.width
    && inner.y + inner.height <= outer.y + outer.height
}

/**
 * The nodes a frame owns, excluding the frame itself: ordinary nodes by
 * centre, frames by full containment. Two frames that merely overlap share
 * the ordinary nodes in their overlap and never own each other.
 * @param frame - Owning frame node.
 * @param nodes - Complete canvas node list.
 * @returns Member nodes located inside `frame`.
 */
export function frameMembers(frame: GraphFrameNode, nodes: AnyGraphNode[]): AnyGraphNode[] {
  const rect = frameRect(frame)
  return nodes.filter((node) => {
    if (node.id === frame.id) return false
    if (isFrameNode(node)) return frameContains(rect, frameRect(node))
    const centre = nodeCenter(node)
    return centre.x >= rect.x && centre.x <= rect.x + rect.width
      && centre.y >= rect.y && centre.y <= rect.y + rect.height
  })
}

/**
 * Project stored nodes and edges onto visible React Flow elements, hiding member nodes
 * and attached edges inside collapsed Frame regions without mutating stored geometry.
 * @param nodes - Stored session nodes.
 * @param edges - Stored session edges.
 * @returns Projected nodes, projected edges, and the set of hidden node IDs.
 */
export function projectCollapsedFrames(
  nodes: readonly AnyGraphNode[],
  edges: readonly GraphEdge[],
): {
  readonly nodes: AnyGraphNode[]
  readonly edges: GraphEdge[]
  readonly hiddenNodeIds: ReadonlySet<string>
} {
  const mutableNodes = [...nodes]
  const hiddenNodeIds = new Set<string>()
  const hiddenCounts = new Map<string, number>()

  for (const node of nodes) {
    if (!isFrameNode(node) || node.data.collapsed !== true) continue
    const members = frameMembers(node, mutableNodes)
    hiddenCounts.set(node.id, members.length)
    for (const member of members) {
      hiddenNodeIds.add(member.id)
    }
  }

  if (hiddenNodeIds.size === 0 && hiddenCounts.size === 0) {
    return { nodes: mutableNodes, edges: [...edges], hiddenNodeIds }
  }

  const projectedNodes = nodes.map<AnyGraphNode>((node) => {
    if (hiddenNodeIds.has(node.id)) {
      return { ...node, hidden: true }
    }
    if (isFrameNode(node) && node.data.collapsed === true) {
      return {
        ...node,
        height: COLLAPSED_FRAME_HEIGHT,
        style: { ...(node.style ?? {}), height: COLLAPSED_FRAME_HEIGHT },
        data: {
          ...node.data,
          hiddenCount: hiddenCounts.get(node.id) ?? 0,
        },
      }
    }
    return node
  })

  const projectedEdges = edges.map<GraphEdge>(edge =>
    hiddenNodeIds.has(edge.source) || hiddenNodeIds.has(edge.target)
      ? { ...edge, hidden: true }
      : edge)

  return {
    nodes: projectedNodes,
    edges: projectedEdges,
    hiddenNodeIds,
  }
}
