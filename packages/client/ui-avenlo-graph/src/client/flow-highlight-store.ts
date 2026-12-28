/**
 * Fine-grained external flow-highlight store, drag-state context, and stable React Flow constants
 * preventing O(E) full-graph re-renders during node hover and 60fps node drag interactions.
 */
import { MarkerType } from '@xyflow/react'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { CSSProperties, MouseEvent as ReactMouseEvent, RefObject } from 'react'
import {
  EMPTY_GRAPH_FLOW_HIGHLIGHT,
  GraphFlowHighlightContext,
  type GraphFlowHighlight,
} from './canvas-actions.ts'
import { isFrameNode, type AnyGraphNode, type GraphEdge } from './graph.ts'

/** Per-edge visual highlight classification derived from {@link GraphFlowHighlight}. */
export type EdgeFlowHighlightState = 'none' | 'lit' | 'dim'

/** Per-node visual highlight classification derived from {@link GraphFlowHighlight}. */
export type NodeFlowHighlightState = 'none' | 'lit' | 'dim'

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

/** Resolve the per-node highlight state (`'none' | 'lit' | 'dim'`) from a snapshot. */
export function nodeHighlightStateOf(highlight: GraphFlowHighlight, nodeId: string): NodeFlowHighlightState {
  if (!highlight.active) return 'none'
  return highlight.connectedNodes.has(nodeId) ? 'lit' : 'dim'
}

/** Map a {@link NodeFlowHighlightState} to its optional root CSS class suffix. */
export function nodeFlowHighlightClassOf(state: NodeFlowHighlightState): string {
  if (state === 'lit') return ' avenlo-graph-flow-lit'
  if (state === 'dim') return ' avenlo-graph-flow-dim'
  return ''
}

const sameStringSet = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => {
  if (a.size !== b.size) return false
  for (const item of a) {
    if (!b.has(item)) return false
  }
  return true
}

const notifyListenerBucket = (map: ReadonlyMap<string, Set<() => void>>, id: string): void => {
  const bucket = map.get(id)
  if (bucket === undefined) return
  for (const listener of [...bucket]) listener()
}

const notifySymmetricDiff = (
  map: ReadonlyMap<string, Set<() => void>>,
  prevSet: ReadonlySet<string>,
  nextSet: ReadonlySet<string>,
): void => {
  for (const id of prevSet) {
    if (!nextSet.has(id)) notifyListenerBucket(map, id)
  }
  for (const id of nextSet) {
    if (!prevSet.has(id)) notifyListenerBucket(map, id)
  }
}

/**
 * External subscription store notifying ONLY edges and nodes whose `'none' | 'lit' | 'dim'` highlight
 * status changed between hover/selection updates (O(degree) between active highlights).
 */
export class FlowHighlightStore {
  private current: GraphFlowHighlight = EMPTY_GRAPH_FLOW_HIGHLIGHT
  private readonly edgeListeners = new Map<string, Set<() => void>>()
  private readonly nodeListeners = new Map<string, Set<() => void>>()
  private readonly activeListeners = new Set<() => void>()

  /** Return whether flow-highlight dimming is currently active. */
  isActive(): boolean {
    return this.current.active
  }

  /** Subscribe to active (`false <-> true`) transitions of the flow highlight. */
  subscribeActive(listener: () => void): () => void {
    this.activeListeners.add(listener)
    return () => { this.activeListeners.delete(listener) }
  }

  /** Return the current `'none' | 'lit' | 'dim'` highlight state for one edge. */
  getEdgeState(edgeId: string): EdgeFlowHighlightState {
    return edgeHighlightStateOf(this.current, edgeId)
  }

  /** Return the current `'none' | 'lit' | 'dim'` highlight state for one node. */
  getNodeState(nodeId: string): NodeFlowHighlightState {
    return nodeHighlightStateOf(this.current, nodeId)
  }

  /** Subscribe one edge listener to transitions of its highlight state. */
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

  /** Subscribe one node listener to transitions of its highlight state. */
  subscribeNode(nodeId: string, listener: () => void): () => void {
    let bucket = this.nodeListeners.get(nodeId)
    if (bucket === undefined) {
      bucket = new Set()
      this.nodeListeners.set(nodeId, bucket)
    }
    bucket.add(listener)
    return () => {
      bucket.delete(listener)
      if (bucket.size === 0) this.nodeListeners.delete(nodeId)
    }
  }

  /** Publish a new highlight snapshot and notify only listeners whose state changed. */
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
    if (prev.active && next.active) {
      notifySymmetricDiff(this.edgeListeners, prev.connectedEdges, next.connectedEdges)
      notifySymmetricDiff(this.nodeListeners, prev.connectedNodes, next.connectedNodes)
      return
    }
    for (const bucket of [...this.edgeListeners.values()]) {
      for (const listener of [...bucket]) listener()
    }
    for (const bucket of [...this.nodeListeners.values()]) {
      for (const listener of [...bucket]) listener()
    }
    for (const listener of [...this.activeListeners]) listener()
  }
}

/** Context carrying a stable {@link FlowHighlightStore} instance for O(degree) node/edge hover updates. */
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

/**
 * Subscribe one node to its own `'none' | 'lit' | 'dim'` state via `useSyncExternalStore`.
 * Falls back cleanly to {@link GraphFlowHighlightContext} when rendered outside `GraphTab`.
 */
export function useNodeFlowHighlightState(nodeId: string): NodeFlowHighlightState {
  const store = useContext(FlowHighlightStoreContext)
  const legacy = useContext(GraphFlowHighlightContext)
  const subscribe = useCallback(
    (listener: () => void) => (store === undefined ? noopUnsubscribe : store.subscribeNode(nodeId, listener)),
    [store, nodeId],
  )
  const getSnapshot = useCallback(
    () => (store === undefined ? nodeHighlightStateOf(legacy, nodeId) : store.getNodeState(nodeId)),
    [store, legacy, nodeId],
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

/** Parameters for {@link useImperativeFlowHighlight}. */
export interface UseImperativeFlowHighlightParams {
  readonly nodes: readonly AnyGraphNode[]
  readonly edges: readonly GraphEdge[]
  readonly hiddenNodeIds: ReadonlySet<string>
  readonly query: string
  readonly isDraggingNode: boolean
  readonly syncGeneration: number
  readonly canvasRef: RefObject<HTMLDivElement | null>
  readonly computeHighlight: (
    nodes: readonly AnyGraphNode[],
    edges: readonly GraphEdge[],
    hoveredNodeId: string | null,
    query: string,
  ) => GraphFlowHighlight
}

/**
 * Drive 2-hop hover/selection flow highlight imperatively through {@link FlowHighlightStore}
 * without re-rendering the parent canvas or cloning the React Flow nodes array on hover.
 * @param params - Projected nodes/edges, search query, drag state, sync generation, and canvas ref.
 * @returns Stable store instance and imperative hover/clear handlers.
 */
export function useImperativeFlowHighlight(params: UseImperativeFlowHighlightParams): {
  readonly store: FlowHighlightStore
  readonly onNodeMouseEnter: (_event: ReactMouseEvent, node: AnyGraphNode) => void
  readonly onNodeMouseLeave: (_event: ReactMouseEvent, node: AnyGraphNode) => void
  readonly clearHover: () => void
} {
  const { nodes, edges, hiddenNodeIds, query, isDraggingNode, syncGeneration, canvasRef, computeHighlight } = params
  const store = useMemo(() => new FlowHighlightStore(), [])
  const hoveredNodeIdRef = useRef<string | null>(null)
  const inputsRef = useRef({ nodes, edges, hiddenNodeIds, query, isDraggingNode, computeHighlight })
  inputsRef.current = { nodes, edges, hiddenNodeIds, query, isDraggingNode, computeHighlight }

  const sync = useCallback(() => {
    const inputs = inputsRef.current
    let hovered = hoveredNodeIdRef.current
    if (hovered !== null) {
      const target = inputs.hiddenNodeIds.has(hovered)
        ? undefined
        : inputs.nodes.find(node => node.id === hovered)
      if (target === undefined || target.hidden === true) {
        hoveredNodeIdRef.current = null
        hovered = null
      }
    }
    const next = inputs.isDraggingNode
      ? EMPTY_GRAPH_FLOW_HIGHLIGHT
      : inputs.computeHighlight(inputs.nodes, inputs.edges, hovered, inputs.query)
    store.setHighlight(next)
    const canvasEl = canvasRef.current
    if (canvasEl !== null) {
      if (next.active) canvasEl.dataset.flowActive = 'true'
      else delete canvasEl.dataset.flowActive
    }
  }, [canvasRef, store])

  useEffect(() => {
    void syncGeneration
    hoveredNodeIdRef.current = null
    sync()
  }, [syncGeneration, sync])

  useEffect(() => {
    sync()
  }, [nodes, edges, hiddenNodeIds, query, isDraggingNode, sync])

  const onNodeMouseEnter = useCallback((_event: ReactMouseEvent, node: AnyGraphNode) => {
    if (isFrameNode(node)) return
    hoveredNodeIdRef.current = node.id
    sync()
  }, [sync])

  const onNodeMouseLeave = useCallback((_event: ReactMouseEvent, node: AnyGraphNode) => {
    if (hoveredNodeIdRef.current !== node.id) return
    hoveredNodeIdRef.current = null
    sync()
  }, [sync])

  const clearHover = useCallback(() => {
    hoveredNodeIdRef.current = null
    sync()
  }, [sync])

  return { store, onNodeMouseEnter, onNodeMouseLeave, clearHover }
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
