/** React Flow graph editing callbacks (node/edge CRUD, drag commit, frame/shape creation, arrangement, and canvas actions). */
import {
  addEdge, applyEdgeChanges, applyNodeChanges, MarkerType,
  type Connection, type EdgeChange, type FinalConnectionState, type NodeChange,
} from '@xyflow/react'
import { useCallback, useMemo, useRef } from 'react'
import type * as React from 'react'
import {
  isFrameNode, nextGraphId,
  type AnyGraphNode, type EdgeKind, type GraphEdge, type GraphFrameData, type GraphFrameNode,
  type GraphNodeData, type NodeShape,
} from './graph.ts'
import {
  applySelectionArrangement,
  buildShapeNode,
  cloneGraphSelection,
  detachRemovedParents,
  shapeLabelKey,
} from './graph-tab-helpers.ts'
import type { GraphKey } from './locales.ts'
import { reportOptionalGraphError } from './session-store-helpers.ts'
import type { GraphSessionStore } from './session-store.ts'

/** Parameters required by {@link useGraphCanvasEditing}. */
export interface UseGraphCanvasEditingParams {
  readonly store: GraphSessionStore
  readonly t: (key: GraphKey) => string
  readonly canvasRef: React.RefObject<HTMLDivElement | null>
  readonly edgeLabelHistoryRef: React.RefObject<boolean>
  readonly openLinkedGraphRef: React.RefObject<
    (path: string, navigation: 'down' | 'back' | 'switch', parentIndex?: number, explicitFocusNodeId?: string) => void | Promise<void>
  >
  readonly screenToFlowPosition: (position: { x: number; y: number }) => { x: number; y: number }
  readonly seedCarriedForEmptyCanvas: () => Pick<GraphNodeData, 'carried'>
  readonly updateDraggingNode: (dragging: boolean) => void
  readonly pushHistory: () => void
  readonly markDirty: () => void
  readonly notifyGraphCoEdited: (action: string) => void
}

/**
 * Graph node/edge mutation handlers and `GraphCanvasActions` context payload for `GraphCanvas`.
 * @param params - Store, coordinate converter, history hooks, and linked-graph opener ref.
 * @returns Editing callbacks and canvas context action object.
 */
export function useGraphCanvasEditing({
  store,
  t,
  canvasRef,
  edgeLabelHistoryRef,
  openLinkedGraphRef,
  screenToFlowPosition,
  seedCarriedForEmptyCanvas,
  updateDraggingNode,
  pushHistory,
  markDirty,
  notifyGraphCoEdited,
}: UseGraphCanvasEditingParams) {
  const dragOriginRef = useRef<Map<string, { readonly x: number; readonly y: number }>>(new Map())

  const nodesChange = useCallback((changes: NodeChange<AnyGraphNode>[]) => {
    const currentNodes = store.getState().nodes
    const byId = new Map(currentNodes.map(node => [node.id, node]))
    let dragMoved = false
    let structuralChange = false
    let sawDragging = false
    let sawDragEnd = false
    for (const change of changes) {
      if (change.type === 'position') {
        const existing = byId.get(change.id)
        if (change.dragging === true) {
          sawDragging = true
          if (existing !== undefined && !dragOriginRef.current.has(change.id)) {
            dragOriginRef.current.set(change.id, { x: existing.position.x, y: existing.position.y })
          }
        } else if (change.dragging === false) {
          sawDragEnd = true
          const origin = dragOriginRef.current.get(change.id)
          dragOriginRef.current.delete(change.id)
          const finalPos = change.position ?? existing?.position
          if (origin !== undefined && finalPos !== undefined) {
            if (finalPos.x !== origin.x || finalPos.y !== origin.y) dragMoved = true
          } else if (existing !== undefined && change.position !== undefined) {
            if (change.position.x !== existing.position.x || change.position.y !== existing.position.y) dragMoved = true
          }
        }
      } else if (change.type === 'add' || change.type === 'remove' || change.type === 'replace') {
        structuralChange = true
      }
    }
    if (sawDragging) updateDraggingNode(true)
    else if (sawDragEnd) updateDraggingNode(false)
    store.setNodes((current) => {
      const collapsedFrameIds = new Set(
        current.filter(node => isFrameNode(node) && node.data.collapsed === true).map(node => node.id),
      )
      const filtered = collapsedFrameIds.size === 0
        ? changes
        : changes.filter(change => !(change.type === 'dimensions' && collapsedFrameIds.has(change.id)))
      return applyNodeChanges(filtered, current)
    }, { markDirty: dragMoved, persist: dragMoved || structuralChange })
  }, [store, updateDraggingNode])

  const edgesChange = useCallback((changes: EdgeChange<GraphEdge>[]) => {
    const structuralChange = changes.some(change => change.type === 'add' || change.type === 'remove' || change.type === 'replace')
    store.setEdges(current => applyEdgeChanges(changes, current), { persist: structuralChange })
  }, [store])

  const connect = useCallback((connection: Connection) => {
    pushHistory()
    store.setEdges(current => addEdge({
      ...connection,
      id: nextGraphId('e'),
      type: 'smoothstep',
      markerEnd: { type: MarkerType.ArrowClosed },
    }, current), { markDirty: true })
    notifyGraphCoEdited('连接右侧思维图节点关系')
  }, [notifyGraphCoEdited, pushHistory, store])

  const connectEnd = useCallback((event: MouseEvent | TouchEvent, state: FinalConnectionState) => {
    if (state.isValid) return
    const from = state.fromNode
    if (from === null) return
    const client = 'changedTouches' in event
      ? { x: event.changedTouches[0]?.clientX ?? 0, y: event.changedTouches[0]?.clientY ?? 0 }
      : { x: event.clientX, y: event.clientY }
    const point = screenToFlowPosition(client)
    pushHistory()
    const id = nextGraphId('n')
    const carried = seedCarriedForEmptyCanvas()
    store.setNodes(current => [...current, {
      id,
      type: 'graph',
      position: { x: point.x - 66, y: point.y - 30 },
      data: { label: t('defaultNodeLabel'), ...carried },
    }], { markDirty: true })
    store.setEdges(current => addEdge({
      id: nextGraphId('e'),
      source: from.id,
      target: id,
      type: 'smoothstep',
      markerEnd: { type: MarkerType.ArrowClosed, width: 18, height: 18 },
    }, current), { markDirty: true })
  }, [pushHistory, screenToFlowPosition, seedCarriedForEmptyCanvas, store, t])

  const addNodeAt = useCallback((position: { x: number; y: number }) => {
    pushHistory()
    const id = nextGraphId('n')
    const carried = seedCarriedForEmptyCanvas()
    store.setNodes(
      current => [...current, { id, type: 'graph', position, data: { label: t('defaultNodeLabel'), ...carried } }],
      { markDirty: true },
    )
    notifyGraphCoEdited('在右侧思维图新增节点')
  }, [notifyGraphCoEdited, pushHistory, seedCarriedForEmptyCanvas, store, t])

  const addNode = useCallback(() => {
    const rect = canvasRef.current?.getBoundingClientRect()
    addNodeAt(screenToFlowPosition({
      x: (rect?.left ?? 0) + (rect?.width ?? 320) / 2,
      y: (rect?.top ?? 0) + (rect?.height ?? 240) / 2,
    }))
  }, [addNodeAt, canvasRef, screenToFlowPosition])

  const deleteSelected = useCallback(() => {
    const current = store.getState()
    const selectedNodes = new Set(current.nodes.filter(node => node.selected).map(node => node.id))
    const selectedEdges = new Set(current.edges.filter(edge => edge.selected).map(edge => edge.id))
    const removedCount = selectedNodes.size + selectedEdges.size
    if (removedCount === 0) return
    const singleNodeLabel = selectedNodes.size === 1 && selectedEdges.size === 0
      ? (current.nodes.find(node => node.selected)?.data.label.trim() ?? '')
      : ''
    pushHistory()
    const nextNodes = detachRemovedParents(current.nodes, selectedNodes)
    const ids = new Set(nextNodes.map(node => node.id))
    store.setNodes(nextNodes, { markDirty: true })
    store.setEdges(
      current.edges.filter(edge => !selectedEdges.has(edge.id) && ids.has(edge.source) && ids.has(edge.target)),
      { markDirty: true },
    )
    store.setStatus(
      singleNodeLabel !== ''
        ? { key: 'deletedSingleNodeUndoHint', params: { label: singleNodeLabel } }
        : { key: 'deletedNodesUndoHint', params: { count: String(removedCount) } },
    )
  }, [pushHistory, store])

  const duplicateNodes = useCallback((picked: AnyGraphNode[]) => {
    if (picked.length === 0) return
    pushHistory()
    const { clones, clonedEdges } = cloneGraphSelection(picked, store.getState().edges)
    store.setNodes(list => [...list.map(node => ({ ...node, selected: false })), ...clones], { markDirty: true })
    store.setEdges(list => [...list.map(edge => ({ ...edge, selected: false })), ...clonedEdges], { markDirty: true })
  }, [pushHistory, store])

  const duplicateSelected = useCallback(() => {
    duplicateNodes(store.getState().nodes.filter(node => node.selected))
  }, [duplicateNodes, store])

  const deleteNode = useCallback((id: string) => {
    const target = store.getState().nodes.find(node => node.id === id)
    if (target === undefined) return
    const targetLabel = target.data.label.trim() || target.id
    pushHistory()
    const removed = new Set([id])
    store.setNodes(current => detachRemovedParents(current, removed), { markDirty: true })
    store.setEdges(current => current.filter(edge => edge.source !== id && edge.target !== id), { markDirty: true })
    store.setStatus({ key: 'deletedSingleNodeUndoHint', params: { label: targetLabel } })
  }, [pushHistory, store])

  const copyNodeText = useCallback((id: string) => {
    const node = store.getState().nodes.find(item => item.id === id)
    if (node === undefined) return
    const text = [node.data.label, node.data.description].filter(part => part !== undefined && part !== '').join('\n\n')
    const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined
    if (typeof clipboard?.writeText !== 'function') return
    void Promise.resolve(clipboard.writeText(text)).catch((error: unknown) => {
      reportOptionalGraphError('clipboardWriteText', error)
    })
  }, [store])

  const arrangeSelection = useCallback((mode: 'left' | 'top' | 'distribute') => {
    const next = applySelectionArrangement(store.getState().nodes, mode)
    if (next === undefined) return
    pushHistory()
    store.setNodes(next, { markDirty: true })
  }, [pushHistory, store])

  const applyEdgeKind = useCallback((edgeId: string, kind: EdgeKind) => {
    pushHistory()
    store.setEdges(
      current => current.map(edge => (edge.id === edgeId ? { ...edge, data: { ...edge.data, kind } } : edge)),
      { markDirty: true },
    )
  }, [pushHistory, store])

  const updateEdgeLabel = useCallback((edgeId: string, value: string) => {
    if (!edgeLabelHistoryRef.current) { pushHistory(); edgeLabelHistoryRef.current = true }
    store.setEdges(
      current => current.map(edge => (edge.id === edgeId ? { ...edge, label: value } : edge)),
      { markDirty: true },
    )
  }, [edgeLabelHistoryRef, pushHistory, store])

  const addShape = useCallback((shape: NodeShape) => {
    pushHistory()
    const rect = canvasRef.current?.getBoundingClientRect()
    const center = screenToFlowPosition({
      x: (rect?.left ?? 0) + (rect?.width ?? 320) / 2,
      y: (rect?.top ?? 0) + (rect?.height ?? 240) / 2,
    })
    const node = buildShapeNode({
      shape,
      center,
      label: t(shapeLabelKey(shape)),
      seqParticipantA: t('defaultSeqParticipantA'),
      seqParticipantB: t('defaultSeqParticipantB'),
      seqMsgReq: t('defaultSeqMsgReq'),
      seqMsgRes: t('defaultSeqMsgRes'),
      carried: seedCarriedForEmptyCanvas(),
    })
    store.setNodes(current => [...current, node], { markDirty: true })
  }, [canvasRef, pushHistory, screenToFlowPosition, seedCarriedForEmptyCanvas, store, t])

  const addFrame = useCallback(() => {
    pushHistory()
    const rect = canvasRef.current?.getBoundingClientRect()
    const center = screenToFlowPosition({
      x: (rect?.left ?? 0) + (rect?.width ?? 320) / 2,
      y: (rect?.top ?? 0) + (rect?.height ?? 240) / 2,
    })
    const id = nextGraphId('f')
    const carried = seedCarriedForEmptyCanvas()
    const frame: GraphFrameNode = {
      id,
      type: 'frame',
      position: { x: center.x - 180, y: center.y - 120 },
      width: 360,
      height: 240,
      zIndex: -1,
      data: { label: '', color: 'violet', carry: false, ...carried },
    }
    store.setNodes(current => [...current, frame], { markDirty: true })
  }, [canvasRef, pushHistory, screenToFlowPosition, seedCarriedForEmptyCanvas, store])

  const canvasActions = useMemo(() => ({
    deleteEdge(id: string): void {
      if (!store.getState().edges.some(edge => edge.id === id)) return
      pushHistory()
      store.setEdges(current => current.filter(edge => edge.id !== id), { markDirty: true })
    },
    renameEdge(id: string, label: string): void {
      const target = store.getState().edges.find(edge => edge.id === id)
      if (target === undefined) return
      const currentLabel = typeof target.label === 'string' ? target.label : ''
      if (currentLabel === label) return
      pushHistory()
      store.setEdges(current => current.map((edge) => {
        if (edge.id !== id) return edge
        if (label === '') {
          const { label: _removed, ...rest } = edge
          return rest
        }
        return { ...edge, label }
      }), { markDirty: true })
    },
    patchFrame(id: string, patch: Partial<GraphFrameData>): void {
      if (!store.getState().nodes.some(node => node.id === id && isFrameNode(node))) return
      pushHistory()
      store.setNodes(current => current.map(node => node.id === id && isFrameNode(node)
        ? { ...node, data: { ...node.data, ...patch } }
        : node), { markDirty: true })
    },
    deleteFrame(id: string): void {
      if (!store.getState().nodes.some(node => node.id === id && isFrameNode(node))) return
      pushHistory()
      const removed = new Set([id])
      store.setNodes(current => detachRemovedParents(current, removed), { markDirty: true })
      store.setEdges(current => current.filter(edge => edge.source !== id && edge.target !== id), { markDirty: true })
    },
    resizeFrame(id: string, phase: 'start' | 'end'): void {
      if (!store.getState().nodes.some(node => node.id === id && isFrameNode(node))) return
      if (phase === 'start') pushHistory()
      else markDirty()
    },
    patchNode(id: string, patch: Partial<GraphNodeData>): void {
      if (!store.getState().nodes.some(node => node.id === id && node.type === 'graph')) return
      pushHistory()
      store.setNodes(current => current.map(node => (
        node.id === id && node.type === 'graph'
          ? { ...node, data: { ...node.data, ...patch } }
          : node
      )), { markDirty: true })
    },
    openChildGraph(path: string, nodeId: string): void {
      void openLinkedGraphRef.current(path, 'down', undefined, nodeId)
    },
  }), [markDirty, openLinkedGraphRef, pushHistory, store])

  return {
    nodesChange,
    edgesChange,
    connect,
    connectEnd,
    addNodeAt,
    addNode,
    deleteSelected,
    duplicateNodes,
    duplicateSelected,
    deleteNode,
    copyNodeText,
    arrangeSelection,
    applyEdgeKind,
    updateEdgeLabel,
    addShape,
    addFrame,
    canvasActions,
  }
}
