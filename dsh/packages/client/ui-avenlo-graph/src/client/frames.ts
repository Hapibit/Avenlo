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

/** Memoized collapsed-frame membership and hidden-count snapshot. */
export interface CollapsedFrameStructure {
  readonly hasCollapsed: boolean
  readonly hiddenNodeIds: ReadonlySet<string>
  readonly hiddenCounts: ReadonlyMap<string, number>
}

/** Empty collapsed-frame structure shared when no frame on the canvas is collapsed. */
export const EMPTY_COLLAPSED_FRAME_STRUCTURE: CollapsedFrameStructure = {
  hasCollapsed: false,
  hiddenNodeIds: new Set<string>(),
  hiddenCounts: new Map<string, number>(),
}

/**
 * Compute collapsed-frame ownership (`hiddenNodeIds` and per-frame `hiddenCounts`) from stored nodes.
 * @param nodes - Stored session nodes.
 * @returns Structural collapse snapshot.
 */
export function computeCollapsedFrameStructure(nodes: readonly AnyGraphNode[]): CollapsedFrameStructure {
  const hasCollapsed = nodes.some(node => isFrameNode(node) && node.data.collapsed === true)
  if (!hasCollapsed) return EMPTY_COLLAPSED_FRAME_STRUCTURE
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
  return { hasCollapsed: true, hiddenNodeIds, hiddenCounts }
}

/**
 * Compare two {@link CollapsedFrameStructure} snapshots for identical hidden membership and counts.
 * @param a - First structure snapshot.
 * @param b - Second structure snapshot.
 * @returns `true` when hidden IDs and hidden counts match exactly.
 */
export function sameCollapsedFrameStructure(a: CollapsedFrameStructure, b: CollapsedFrameStructure): boolean {
  if (a === b) return true
  if (
    a.hasCollapsed !== b.hasCollapsed
    || a.hiddenNodeIds.size !== b.hiddenNodeIds.size
    || a.hiddenCounts.size !== b.hiddenCounts.size
  ) {
    return false
  }
  for (const id of a.hiddenNodeIds) {
    if (!b.hiddenNodeIds.has(id)) return false
  }
  for (const [id, count] of a.hiddenCounts) {
    if (b.hiddenCounts.get(id) !== count) return false
  }
  return true
}

/**
 * Check whether two node lists share the same node IDs, types, and frame-collapsed flags
 * so active drag frames can reuse pre-drag collapsed-frame membership safely.
 */
export function hasSameCollapsedMembershipTopology(
  prevNodes: readonly AnyGraphNode[],
  nextNodes: readonly AnyGraphNode[],
): boolean {
  if (prevNodes.length !== nextNodes.length) return false
  for (let i = 0; i < prevNodes.length; i += 1) {
    const a = prevNodes[i]
    const b = nextNodes[i]
    if (a === b) continue
    if (a === undefined || b === undefined || a.id !== b.id || a.type !== b.type) return false
    if (isFrameNode(a) && isFrameNode(b) && (a.data.collapsed === true) !== (b.data.collapsed === true)) {
      return false
    }
  }
  return true
}

/**
 * Check whether two node lists share identical frame-membership geometry (IDs, types, collapse flags,
 * positions, and dimensions), ignoring selection/label/style-only mutations.
 */
export function hasSameCollapsedGeometry(
  prevNodes: readonly AnyGraphNode[],
  nextNodes: readonly AnyGraphNode[],
): boolean {
  if (prevNodes.length !== nextNodes.length) return false
  for (let i = 0; i < prevNodes.length; i += 1) {
    const a = prevNodes[i]
    const b = nextNodes[i]
    if (a === b) continue
    if (a === undefined || b === undefined || a.id !== b.id || a.type !== b.type) return false
    if (isFrameNode(a) && isFrameNode(b) && (a.data.collapsed === true) !== (b.data.collapsed === true)) {
      return false
    }
    if (
      a.position.x !== b.position.x
      || a.position.y !== b.position.y
      || a.width !== b.width
      || a.height !== b.height
      || a.measured?.width !== b.measured?.width
      || a.measured?.height !== b.measured?.height
    ) {
      return false
    }
  }
  return true
}

/**
 * Apply a precomputed {@link CollapsedFrameStructure} to `nodes`, optionally caching projected
 * frame/hidden objects by raw node reference to avoid churning unchanged nodes during drag.
 * @param nodes - Stored session nodes.
 * @param structure - Precomputed collapse structure.
 * @param cache - Optional per-canvas WeakMap preserving projected wrappers for untouched nodes.
 * @returns Projected node array ready for React Flow.
 */
export function applyCollapsedFrameNodes(
  nodes: readonly AnyGraphNode[],
  structure: CollapsedFrameStructure,
  cache?: WeakMap<AnyGraphNode, { readonly hiddenCount: number; readonly projected: AnyGraphNode }>,
): AnyGraphNode[] {
  if (!structure.hasCollapsed || (structure.hiddenNodeIds.size === 0 && structure.hiddenCounts.size === 0)) {
    return nodes as AnyGraphNode[]
  }
  return nodes.map<AnyGraphNode>((node) => {
    if (structure.hiddenNodeIds.has(node.id)) {
      if (node.hidden === true) return node
      const hit = cache?.get(node)
      if (hit !== undefined && hit.hiddenCount === -1) return hit.projected
      const projected: AnyGraphNode = { ...node, hidden: true }
      cache?.set(node, { hiddenCount: -1, projected })
      return projected
    }
    if (isFrameNode(node) && node.data.collapsed === true) {
      const hiddenCount = structure.hiddenCounts.get(node.id) ?? 0
      const hit = cache?.get(node)
      if (hit !== undefined && hit.hiddenCount === hiddenCount) return hit.projected
      const projected: AnyGraphNode = {
        ...node,
        height: COLLAPSED_FRAME_HEIGHT,
        style: { ...(node.style ?? {}), height: COLLAPSED_FRAME_HEIGHT },
        ...(node.measured === undefined ? {} : {
          measured: { ...node.measured, height: COLLAPSED_FRAME_HEIGHT },
        }),
        data: {
          ...node.data,
          hiddenCount,
        },
      }
      cache?.set(node, { hiddenCount, projected })
      return projected
    }
    return node
  })
}

/**
 * Project edges against `hiddenNodeIds`, returning the original `edges` reference whenever nothing is hidden.
 * @param edges - Stored session edges.
 * @param hiddenNodeIds - Hidden member node IDs from {@link CollapsedFrameStructure}.
 * @returns Projected edges array.
 */
export function applyCollapsedFrameEdges(
  edges: readonly GraphEdge[],
  hiddenNodeIds: ReadonlySet<string>,
): GraphEdge[] {
  if (hiddenNodeIds.size === 0) return edges as GraphEdge[]
  return edges.map<GraphEdge>(edge =>
    hiddenNodeIds.has(edge.source) || hiddenNodeIds.has(edge.target)
      ? (edge.hidden === true ? edge : { ...edge, hidden: true })
      : edge)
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
  const structure = computeCollapsedFrameStructure(nodes)
  return {
    nodes: applyCollapsedFrameNodes(nodes, structure),
    edges: applyCollapsedFrameEdges(edges, structure.hiddenNodeIds),
    hiddenNodeIds: structure.hiddenNodeIds,
  }
}
