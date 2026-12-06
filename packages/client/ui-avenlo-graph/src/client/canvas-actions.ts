import { createContext } from 'react'
import type { GraphFrameData, GraphNodeData } from './graph.ts'

interface GraphCanvasActions {
  patchNode(id: string, patch: Partial<GraphNodeData>): void
  patchFrame(id: string, patch: Partial<GraphFrameData>): void
  deleteFrame(id: string): void
  resizeFrame(id: string, phase: 'start' | 'end'): void
  deleteEdge(id: string): void
  renameEdge(id: string, label: string): void
  readonly openChildGraph?: (path: string, parentNodeId: string) => void
}

/** Purely ephemeral 0-Token upstream/downstream 1–2 hop flow highlight state. */
export interface GraphFlowHighlight {
  readonly active: boolean
  readonly connectedNodes: ReadonlySet<string>
  readonly connectedEdges: ReadonlySet<string>
}

/** Default inactive flow-highlight state with empty node and edge sets. */
export const EMPTY_GRAPH_FLOW_HIGHLIGHT: GraphFlowHighlight = {
  active: false,
  connectedNodes: new Set(),
  connectedEdges: new Set(),
}

/** Mutations go to the canvas that rendered the node or edge, including controls rendered in portals. */
export const GraphCanvasActions = createContext<GraphCanvasActions | undefined>(undefined)

/** Read-only upstream/downstream flow glow context shared with custom edges. */
export const GraphFlowHighlightContext = createContext<GraphFlowHighlight>(EMPTY_GRAPH_FLOW_HIGHLIGHT)
