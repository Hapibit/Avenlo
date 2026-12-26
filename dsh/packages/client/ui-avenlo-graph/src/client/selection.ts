/** Human-readable selection context for a graph follow-up prompt. */
import type { AnyGraphNode, GraphEdge } from './graph.ts'

/** Localized labels for {@link describeSelection}. */
export interface SelectionLabels {
  readonly none: string
  readonly nodes: string
  readonly edges: string
}

/**
 * Describe the current graph selection without changing graph state.
 * @param nodes - React Flow nodes, including unselected ones.
 * @param edges - React Flow edges, including unselected ones.
 * @param labels - Localized section labels.
 * @returns One prompt line naming selected node/edge ids and labels, or the empty-selection copy.
 */
export function describeSelection(
  nodes: readonly AnyGraphNode[],
  edges: readonly GraphEdge[],
  labels: SelectionLabels,
): string {
  const selectedNodes = nodes.filter(node => node.selected)
  const selectedEdges = edges.filter(edge => edge.selected)
  if (selectedNodes.length === 0 && selectedEdges.length === 0) return labels.none
  const parts: string[] = []
  if (selectedNodes.length > 0) {
    const formatted = selectedNodes.map((node) => {
      const title = node.data.label.trim() || node.type
      return `${node.id} (${title})`
    })
    parts.push(`${labels.nodes}${formatted.join(', ')}`)
  }
  if (selectedEdges.length > 0) {
    parts.push(`${labels.edges}${selectedEdges.map(edge => `${edge.id} (${typeof edge.label === 'string' ? edge.label : ''})`).join(', ')}`)
  }
  return parts.join('; ')
}
