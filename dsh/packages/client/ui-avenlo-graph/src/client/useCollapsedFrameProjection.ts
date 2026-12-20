/**
 * Memoized collapsed-frame projection hook separating structural frame membership
 * from live 60fps drag positions so dragging never re-runs `frameMembers` or reallocates `edges`.
 */
import { useMemo, useRef } from 'react'
import {
  applyCollapsedFrameEdges,
  applyCollapsedFrameNodes,
  computeCollapsedFrameStructure,
  EMPTY_COLLAPSED_FRAME_STRUCTURE,
  hasSameCollapsedGeometry,
  hasSameCollapsedMembershipTopology,
  sameCollapsedFrameStructure,
  type CollapsedFrameStructure,
} from './frames.ts'
import { isFrameNode, type AnyGraphNode, type GraphEdge } from './graph.ts'

/** Output of {@link useCollapsedFrameProjection}. */
export interface CollapsedFrameProjectionResult {
  readonly nodes: AnyGraphNode[]
  readonly edges: GraphEdge[]
  readonly hiddenNodeIds: ReadonlySet<string>
}

/**
 * Project collapsed frames onto React Flow nodes and edges while freezing frame membership
 * across active node-drag frames and preserving `edges` reference identity during drag.
 * @param nodes - Current store canvas nodes.
 * @param edges - Current store canvas edges.
 * @param isDraggingNode - Whether a node drag is currently in flight.
 * @returns Memoized projected nodes, edges, and hidden node ID set.
 */
export function useCollapsedFrameProjection(
  nodes: readonly AnyGraphNode[],
  edges: readonly GraphEdge[],
  isDraggingNode: boolean,
): CollapsedFrameProjectionResult {
  const structureCacheRef = useRef<{
    nodes: readonly AnyGraphNode[]
    structure: CollapsedFrameStructure
  }>({
    nodes: [],
    structure: EMPTY_COLLAPSED_FRAME_STRUCTURE,
  })
  const nodeProjectionCacheRef = useRef(
    new WeakMap<AnyGraphNode, { readonly hiddenCount: number; readonly projected: AnyGraphNode }>(),
  )

  const structure = useMemo(() => {
    const hasCollapsed = nodes.some(node => isFrameNode(node) && node.data.collapsed === true)
    if (!hasCollapsed) {
      structureCacheRef.current = { nodes, structure: EMPTY_COLLAPSED_FRAME_STRUCTURE }
      return EMPTY_COLLAPSED_FRAME_STRUCTURE
    }
    const prev = structureCacheRef.current
    if (
      prev.structure.hasCollapsed
      && (isDraggingNode
        ? hasSameCollapsedMembershipTopology(prev.nodes, nodes)
        : hasSameCollapsedGeometry(prev.nodes, nodes))
    ) {
      if (!isDraggingNode) prev.nodes = nodes
      return prev.structure
    }
    const computed = computeCollapsedFrameStructure(nodes)
    const stableStructure = sameCollapsedFrameStructure(prev.structure, computed)
      ? prev.structure
      : computed
    structureCacheRef.current = { nodes, structure: stableStructure }
    return stableStructure
  }, [nodes, isDraggingNode])

  const projectedNodes = useMemo(
    () => applyCollapsedFrameNodes(nodes, structure, nodeProjectionCacheRef.current),
    [nodes, structure],
  )
  const projectedEdges = useMemo(
    () => applyCollapsedFrameEdges(edges, structure.hiddenNodeIds),
    [edges, structure.hiddenNodeIds],
  )

  return useMemo(
    () => ({ nodes: projectedNodes, edges: projectedEdges, hiddenNodeIds: structure.hiddenNodeIds }),
    [projectedNodes, projectedEdges, structure.hiddenNodeIds],
  )
}
