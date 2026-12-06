/** Deterministic node search ported from ThoughtDAG's canvas search. */
import type { AnyGraphNode } from './graph.ts'

/** One matched node field; the owner maps it back to the node and decides how to reveal it. */
export interface SearchHit {
  nodeId: string
  field: 'label' | 'description'
}

/**
 * Case-insensitive substring search over node label/description; empty query → [].
 * @param nodes Nodes of the currently displayed graph.
 * @param query User input to match against the current data.
 * @returns The graph items matching the query.
 */
export function searchGraph(nodes: AnyGraphNode[], query: string): SearchHit[] {
  const needle = query.trim().toLowerCase()
  if (needle === '') return []
  const hits: SearchHit[] = []
  for (const node of nodes) {
    // Label first: a node contributes at most one hit even when both fields
    // match, and hits keep the node array order.
    if (node.data.label.toLowerCase().includes(needle)) {
      hits.push({ nodeId: node.id, field: 'label' })
      continue
    }
    const body = typeof node.data.description === 'string' ? node.data.description : ''
    const content = typeof (node.data as { content?: unknown }).content === 'string' ? (node.data as { content: string }).content : ''
    const description = body === '' ? content : body
    if (description.toLowerCase().includes(needle)) {
      hits.push({ nodeId: node.id, field: 'description' })
    }
  }
  return hits
}
