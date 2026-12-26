/**
 * Fine-grained external flow-highlight store, drag-state context, and stable React Flow constants
 * preventing O(E) full-graph re-renders during node hover and 60fps node drag interactions.
 */
import { MarkerType } from '@xyflow/react'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { CSSProperties } from 'react'
import {
  EMPTY_GRAPH_FLOW_HIGHLIGHT,
  GraphFlowHighlightContext,
  type GraphFlowHighlight,
} from './canvas-actions.ts'

/** Per-edge visual highlight classification derived from {@link GraphFlowHighlight}. */
export type EdgeFlowHighlightState = 'none' | 'lit' | 'dim'

/** Stable mouse-button drag config passed to `<ReactFlow panOnDrag={...} />`. */
export const PAN_ON_DRAG: number[] = [1, 2]

/** Stable default edge styling passed to `<ReactFlow defaultEdgeOptions={...} />`. */
export const DEFAULT_EDGE_OPTIONS = {
  type: 'smoothstep' as const,
  markerEnd: { type: MarkerType.ArrowClosed, width: 18, height: 18 },
}

/** Stable inline dimensions passed to `<MiniMap style={...} />`. */
export const MINIMAP_STYLE: CSSProperties = { width: 148, height: 100 }

/** Resolve the per-edge highlight state (`'none' | 'lit' | 'dim'`) from a snapshot. */
export function edgeHighlightStateOf(highlight: GraphFlowHighlight, edgeId: string): EdgeFlowHighlightState {
  if (!highlight.active) return 'none'
  return highlight.connectedEdges.has(edgeId) ? 'lit' : 'dim'
}

const sameStringSet = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => {
  if (a.size !== b.size) return false
  for (const item of a) {
    if (!b.has(item)) return false
  }
  return true
}

/**
 * External subscription store notifying ONLY edges whose `'none' | 'lit' | 'dim'` highlight
 * status changed between hover/selection updates.
 */
export class FlowHighlightStore {
  private current: GraphFlowHighlight = EMPTY_GRAPH_FLOW_HIGHLIGHT
  private readonly edgeListeners = new Map<string, Set<() => void>>()

  getEdgeState(edgeId: string): EdgeFlowHighlightState {
    return edgeHighlightStateOf(this.current, edgeId)
  }

  subscribeEdge(edgeId: string, listener: () => void): () => void {
    let bucket = this.edgeListeners.get(edgeId)
    if (bucket === undefined) {
      bucket = new Set()
      this.edgeListeners.set(edgeId, bucket)
    }
    bucket.add(listener)
    return () => {
      bucket.delete(listener)
      if (bucket.size === 0) this.edgeListeners.delete(edgeId)
    }
  }

  setHighlight(next: GraphFlowHighlight): void {
    const prev = this.current
    if (prev === next) return
    if (!prev.active && !next.active) {
      this.current = EMPTY_GRAPH_FLOW_HIGHLIGHT
      return
    }
    if (
      prev.active
      && next.active
      && sameStringSet(prev.connectedEdges, next.connectedEdges)
      && sameStringSet(prev.connectedNodes, next.connectedNodes)
    ) {
      this.current = next
      return
    }
    this.current = next
    for (const [edgeId, bucket] of [...this.edgeListeners.entries()]) {
      if (edgeHighlightStateOf(prev, edgeId) === edgeHighlightStateOf(next, edgeId)) continue
      for (const listener of [...bucket]) listener()
    }
  }
}

/** Context carrying a stable {@link FlowHighlightStore} instance for O(degree) edge hover updates. */
export const FlowHighlightStoreContext = createContext<FlowHighlightStore | undefined>(undefined)

/** Context flagging whether the user is actively dragging a canvas node at 60fps. */
export const EdgeDraggingContext = createContext(false)

const noopUnsubscribe = (): void => {}

/**
 * Subscribe one edge to its own `'none' | 'lit' | 'dim'` state.
 * Falls back cleanly to {@link GraphFlowHighlightContext} when rendered outside `GraphTab`.
 */
export function useEdgeFlowHighlightState(edgeId: string): EdgeFlowHighlightState {
  const store = useContext(FlowHighlightStoreContext)
  const legacy = useContext(GraphFlowHighlightContext)
  const subscribe = useCallback(
    (listener: () => void) => (store === undefined ? noopUnsubscribe : store.subscribeEdge(edgeId, listener)),
    [store, edgeId],
  )
  const getSnapshot = useCallback(
    () => (store === undefined ? edgeHighlightStateOf(legacy, edgeId) : store.getEdgeState(edgeId)),
    [store, legacy, edgeId],
  )
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/** Keep a stable per-canvas {@link FlowHighlightStore} synchronized with computed highlight state. */
export function useFlowHighlightBridge(highlight: GraphFlowHighlight): FlowHighlightStore {
  const store = useMemo(() => new FlowHighlightStore(), [])
  useEffect(() => {
    store.setHighlight(highlight)
  }, [store, highlight])
  return store
}

/** Track synchronous node-drag state without causing extra React re-renders between drag frames. */
export function useGraphDragState(): {
  readonly isDraggingNode: boolean
  readonly updateDraggingNode: (dragging: boolean) => void
} {
  const [isDraggingNode, setIsDraggingNode] = useState(false)
  const draggingRef = useRef(false)
  const updateDraggingNode = useCallback((dragging: boolean) => {
    if (draggingRef.current === dragging) return
    draggingRef.current = dragging
    setIsDraggingNode(dragging)
  }, [])
  return { isDraggingNode, updateDraggingNode }
}
