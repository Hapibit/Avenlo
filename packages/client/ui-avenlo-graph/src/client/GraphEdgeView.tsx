/**
 * ThoughtDAG-style edge: collision-aware bezier routing, accent 2px stroke,
 * a self-drawn marker whose shape encodes the UML relation kind, and a
 * midpoint label capsule. Selected edges thicken to 3px and switch to the
 * stronger accent; deletion is dispatched to the host, which owns state and
 * undo.
 */
import { createContext, memo, useContext, useEffect, useId, useMemo, useRef, useState } from 'react'
import type * as React from 'react'
import {
  BaseEdge, EdgeLabelRenderer, Position, useStore, type Edge, type EdgeProps, type InternalNode,
} from '@xyflow/react'
import {
  buildGraphEdgeRoutingHints,
  computeOrthogonalEdgePath,
  createGraphNodeSpatialIndex,
  DEFAULT_NODE_HEIGHT,
  DEFAULT_NODE_WIDTH,
  routeEdge,
  shouldRouteVertically,
  type EdgeRouteBox,
  type EdgeRoutingMode,
  type GraphEdgeRoutingHint,
  type GraphNodeHintBox,
  type GraphNodeSpatialIndex,
} from './edge-path.ts'
import { GraphCanvasActions, GraphFlowHighlightContext } from './canvas-actions.ts'
import type { GraphEdge } from './graph.ts'
import { zh } from './locales.ts'
import { useZoomTier } from './useZoomTier.ts'
import css from './GraphEdgeView.module.css'

/** 画布边路由模式上下文；默认使用正交圆角折线。 */
export const EdgeRoutingContext = createContext<EdgeRoutingMode>('orthogonal')

interface CachedNodeGeometry {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly isFrame: boolean
}

interface CachedEdgeRouting {
  nodeLookup: ReadonlyMap<string, InternalNode>
  readonly nodeGeometry: Map<string, CachedNodeGeometry>
  readonly routingMode: EdgeRoutingMode
  readonly nodeIndex: GraphNodeSpatialIndex
  readonly hints: ReadonlyMap<string, GraphEdgeRoutingHint>
}

const edgeHintsCache = new WeakMap<readonly Edge[], CachedEdgeRouting>()

function matchesNodeGeometry(
  nodeLookup: ReadonlyMap<string, InternalNode>,
  cachedGeometry: ReadonlyMap<string, CachedNodeGeometry>,
): boolean {
  if (nodeLookup.size !== cachedGeometry.size) return false
  for (const node of nodeLookup.values()) {
    const prev = cachedGeometry.get(node.id)
    if (prev === undefined) return false
    const pos = node.internals.positionAbsolute
    const isFrame = node.type === 'frame'
    const w = node.measured.width ?? node.width ?? (isFrame ? DEFAULT_NODE_WIDTH : 220)
    const h = node.measured.height ?? node.height ?? (isFrame ? DEFAULT_NODE_HEIGHT : 96)
    if (
      Math.round(pos.x) !== Math.round(prev.x)
      || Math.round(pos.y) !== Math.round(prev.y)
      || Math.round(w) !== Math.round(prev.width)
      || Math.round(h) !== Math.round(prev.height)
      || isFrame !== prev.isFrame
    ) {
      return false
    }
  }
  return true
}

function getCachedEdgeRouting(
  edges: readonly Edge[],
  nodeLookup: ReadonlyMap<string, InternalNode>,
  routingMode: EdgeRoutingMode,
): CachedEdgeRouting {
  const cached = edgeHintsCache.get(edges)
  if (cached !== undefined && cached.routingMode === routingMode) {
    if (cached.nodeLookup === nodeLookup) return cached
    if (matchesNodeGeometry(nodeLookup, cached.nodeGeometry)) {
      cached.nodeLookup = nodeLookup
      return cached
    }
  }
  const nodes = new Map<string, GraphNodeHintBox>()
  const nodeGeometry = new Map<string, CachedNodeGeometry>()
  for (const node of nodeLookup.values()) {
    const pos = node.internals.positionAbsolute
    const isFrame = node.type === 'frame'
    const width = node.measured.width ?? node.width ?? (isFrame ? DEFAULT_NODE_WIDTH : 220)
    const height = node.measured.height ?? node.height ?? (isFrame ? DEFAULT_NODE_HEIGHT : 96)
    const box: GraphNodeHintBox = {
      id: node.id,
      x: pos.x,
      y: pos.y,
      width,
      height,
      isFrame,
    }
    nodes.set(node.id, box)
    nodeGeometry.set(node.id, { x: pos.x, y: pos.y, width, height, isFrame })
  }
  const nodeIndex = createGraphNodeSpatialIndex(nodes)
  const hintEdges = edges.map(edge => ({
    id: edge.id,
    source: edge.source,
    target: edge.target,
    sourceHandle: edge.sourceHandle ?? null,
    targetHandle: edge.targetHandle ?? null,
    label: typeof edge.label === 'string'
      ? edge.label
      : typeof edge.label === 'number'
        ? String(edge.label)
        : undefined,
    hidden: edge.hidden === true,
  }))
  const hints = buildGraphEdgeRoutingHints({ edges: hintEdges, nodes, routingMode }, nodeIndex)
  const entry: CachedEdgeRouting = { nodeLookup, nodeGeometry, routingMode, nodeIndex, hints }
  edgeHintsCache.set(edges, entry)
  return entry
}

/** Localized accessibility getters for edges, installed at plugin startup. */
export interface EdgeViewLabels {
  deleteEdge: () => string
  deleteEdgeNamed: () => string
}

let edgeLabels: EdgeViewLabels = {
  deleteEdge: () => zh.deleteEdge,
  deleteEdgeNamed: () => zh.deleteEdgeNamed,
}

/**
 * Install localized copy getters for graph edges.
 * @param next - Locale-bound getter map.
 */
export function setEdgeViewLabels(next: EdgeViewLabels): void { edgeLabels = next }

/** Display-only edge; selection, label and geometry arrive as React Flow props. */
export const GraphEdgeView = memo(function GraphEdgeView({
  id, source, target, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition,
  sourceHandleId, targetHandleId, label, selected, data,
}: EdgeProps<GraphEdge>): React.JSX.Element {
  const actions = useContext(GraphCanvasActions)
  const flowHighlight = useContext(GraphFlowHighlightContext)
  const routingMode = useContext(EdgeRoutingContext)
  const [editingLabel, setEditingLabel] = useState(false)
  const [draftLabel, setDraftLabel] = useState('')
  const labelInputRef = useRef<HTMLInputElement | null>(null)
  // Each kind draws its own marker under a per-edge id, so markers never share.
  const kind = data?.kind ?? 'association'
  const markerId = `avenlo-graph-${kind}-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`
  const zoomTier = useZoomTier()

  useEffect(() => {
    if (!editingLabel) return
    labelInputRef.current?.focus()
    labelInputRef.current?.select()
  }, [editingLabel])

  const startLabelEdit = (event: React.MouseEvent): void => {
    if (zoomTier !== 'work' || actions === undefined) return
    event.stopPropagation()
    setDraftLabel(typeof label === 'string' ? label : typeof label === 'number' ? String(label) : '')
    setEditingLabel(true)
  }

  const commitLabelEdit = (): void => {
    if (!editingLabel) return
    setEditingLabel(false)
    const prev = typeof label === 'string' ? label : typeof label === 'number' ? String(label) : ''
    const next = draftLabel.trim()
    if (next !== prev.trim()) {
      actions?.renameEdge(id, next)
    }
  }
  const nodeLookup = useStore(state => state.nodeLookup)
  const edges = useStore(state => state.edges)
  const [path, labelX, labelY] = useMemo(() => {
    const routing = getCachedEdgeRouting(edges, nodeLookup, routingMode)
    const hint = routing.hints.get(id)
    const parallelOffset = hint?.parallelOffset ?? 0
    const sourceNode = nodeLookup.get(source)
    const targetNode = nodeLookup.get(target)
    const sourceWidth = sourceNode?.measured.width
    const targetWidth = targetNode?.measured.width
    const endpointBoxes: EdgeRouteBox[] = []
    if (sourceNode !== undefined) {
      endpointBoxes.push({
        x: sourceNode.internals.positionAbsolute.x,
        y: sourceNode.internals.positionAbsolute.y,
        width: sourceNode.measured.width ?? DEFAULT_NODE_WIDTH,
        height: sourceNode.measured.height ?? DEFAULT_NODE_HEIGHT,
      })
    }
    if (targetNode !== undefined && targetNode !== sourceNode) {
      endpointBoxes.push({
        x: targetNode.internals.positionAbsolute.x,
        y: targetNode.internals.positionAbsolute.y,
        width: targetNode.measured.width ?? DEFAULT_NODE_WIDTH,
        height: targetNode.measured.height ?? DEFAULT_NODE_HEIGHT,
      })
    }
    let effSourceX = sourceX
    let effSourceY = sourceY
    let effTargetX = targetX
    let effTargetY = targetY
    let effSourcePos = sourcePosition
    let effTargetPos = targetPosition
    if (
      (sourceHandleId === null || sourceHandleId === undefined)
      && (targetHandleId === null || targetHandleId === undefined)
      && sourceNode !== undefined
      && targetNode !== undefined
    ) {
      const srcW = sourceNode.measured.width ?? sourceNode.width ?? 240
      const srcH = sourceNode.measured.height ?? sourceNode.height ?? 120
      const tgtW = targetNode.measured.width ?? targetNode.width ?? 240
      const tgtH = targetNode.measured.height ?? targetNode.height ?? 120
      const srcPos = sourceNode.internals.positionAbsolute
      const tgtPos = targetNode.internals.positionAbsolute
      const srcCx = srcPos.x + srcW / 2
      const tgtCx = tgtPos.x + tgtW / 2
      const tgtCy = tgtPos.y + tgtH / 2
      const srcCy = srcPos.y + srcH / 2
      const dyCenter = tgtCy - srcCy
      const srcBox: EdgeRouteBox = { x: srcPos.x, y: srcPos.y, width: srcW, height: srcH }
      const tgtBox: EdgeRouteBox = { x: tgtPos.x, y: tgtPos.y, width: tgtW, height: tgtH }
      if (shouldRouteVertically(srcBox, tgtBox)) {
        effSourceX = srcCx
        effTargetX = tgtCx
        if (dyCenter >= 0) {
          effSourceY = srcPos.y + srcH
          effTargetY = tgtPos.y
          effSourcePos = Position.Bottom
          effTargetPos = Position.Top
        } else {
          effSourceY = srcPos.y
          effTargetY = tgtPos.y + tgtH
          effSourcePos = Position.Top
          effTargetPos = Position.Bottom
        }
      }
    }
    if (
      hint?.routedPath !== undefined
      && hint.routedAnchors !== undefined
      && (sourceHandleId === null || sourceHandleId === undefined)
      && (targetHandleId === null || targetHandleId === undefined)
      && Math.abs(effSourceX - hint.routedAnchors[0]) < 0.5
      && Math.abs(effSourceY - hint.routedAnchors[1]) < 0.5
      && Math.abs(effTargetX - hint.routedAnchors[2]) < 0.5
      && Math.abs(effTargetY - hint.routedAnchors[3]) < 0.5
    ) {
      return hint.routedPath
    }
    const obstacles = routing.nodeIndex.queryObstacles(
      effSourceX,
      effSourceY,
      effTargetX,
      effTargetY,
      source,
      target,
      routingMode,
      parallelOffset,
    )
    const params = {
      sourceX: effSourceX,
      sourceY: effSourceY,
      sourcePosition: effSourcePos,
      targetX: effTargetX,
      targetY: effTargetY,
      targetPosition: effTargetPos,
      sourceWidth,
      targetWidth,
      obstacles,
      endpointBoxes,
      parallelOffset,
      busOffset: hint?.busOffset,
      avoidLabelBoxes: hint?.avoidLabelBoxes,
      labelSize: hint?.labelSize,
    }
    return routingMode === 'smooth' ? routeEdge(params) : computeOrthogonalEdgePath(params)
  }, [
    edges, id, nodeLookup, source, target, sourceHandleId, targetHandleId,
    sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition,
    routingMode,
  ])
  const hasLabel = label !== undefined && label !== null && label !== ''
  const showLabelPill = hasLabel && zoomTier === 'work'
  const labelText = typeof label === 'string' ? label : typeof label === 'number' ? String(label) : ''
  const deleteAriaLabel = labelText !== ''
    ? edgeLabels.deleteEdgeNamed().replace('{label}', labelText)
    : edgeLabels.deleteEdge()
  // The marker color lives on the <marker> element so selection swaps one token.
  const markerClassName = selected ? css.markerSelected : css.marker
  let marker: React.JSX.Element
  switch (kind) {
    case 'inheritance':
      // UML generalization: card-backed 18×18 triangle whose tip sits on the
      // target; the fill hides the line under it, so the stroke reads as
      // ending at the triangle base.
      marker = (
        <marker
          id={markerId} viewBox="0 0 18 18" markerWidth="18" markerHeight="18"
          markerUnits="userSpaceOnUse" orient="auto-start-reverse" refX="17.2" refY="9"
          className={markerClassName}
        >
          <polygon points="0.8,0.8 17.2,9 0.8,17.2" className={css.hollowArrow} />
        </marker>
      )
      break
    case 'dependency':
      // UML dependency: an open V built from two ~8px strokes, never filled.
      marker = (
        <marker
          id={markerId} viewBox="-8 -8 16 16" markerWidth="16" markerHeight="16"
          markerUnits="userSpaceOnUse" orient="auto-start-reverse" refX="0" refY="0"
          className={markerClassName}
        >
          <polyline points="-7,-4 0,0 -7,4" className={css.openArrow} />
        </marker>
      )
      break
    case 'aggregation':
    case 'composition':
      // UML aggregation/composition: a 12×12 diamond on the source (whole)
      // end, pointing forward into the line.
      marker = (
        <marker
          id={markerId} viewBox="0 0 12 12" markerWidth="12" markerHeight="12"
          markerUnits="userSpaceOnUse" orient="auto" refX="0.7" refY="6"
          className={markerClassName}
        >
          <polygon
            points="0.7,6 6,0.7 11.3,6 6,11.3"
            className={kind === 'aggregation' ? css.hollowDiamond : css.solidDiamond}
          />
        </marker>
      )
      break
    default:
      // Association keeps the original filled 18×18 arrow head.
      marker = (
        <marker
          id={markerId} viewBox="-10 -10 20 20" markerWidth="18" markerHeight="18"
          markerUnits="strokeWidth" orient="auto-start-reverse" refX="0" refY="0"
          className={markerClassName}
        >
          <polyline points="-5,-4 0,0 -5,4 -5,-4" className={css.arrow} />
        </marker>
      )
  }
  // Diamonds attach to the source (whole) end; every other kind to the target.
  const sourceMarker = kind === 'aggregation' || kind === 'composition' ? `url(#${markerId})` : undefined
  const targetMarker = sourceMarker === undefined ? `url(#${markerId})` : undefined
  const flowClass = flowHighlight.active
    ? (flowHighlight.connectedEdges.has(id) ? ` ${css.edgeFlow}` : ` ${css.edgeFlowDim}`)
    : ''
  const edgeClassName = `${selected ? css.edgeSelected : css.edge}${kind === 'dependency' ? ` ${css.edgeDashed}` : ''}${flowClass}`
  return (
    <>
      <defs>{marker}</defs>
      <BaseEdge
        className={edgeClassName}
        path={path}
        {...(sourceMarker === undefined ? {} : { markerStart: sourceMarker })}
        {...(targetMarker === undefined ? {} : { markerEnd: targetMarker })}
      />
      {(showLabelPill || selected || editingLabel) && (
        <EdgeLabelRenderer>
          <div
            className={`${css.label} nodrag nopan`}
            style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)` }}
          >
            {editingLabel ? (
              <input
                ref={labelInputRef}
                type="text"
                className={css.labelInput}
                value={draftLabel}
                aria-label={labelText !== '' ? labelText : zh.editProperties}
                onChange={(event) => { setDraftLabel(event.target.value) }}
                onClick={(event) => { event.stopPropagation() }}
                onDoubleClick={(event) => { event.stopPropagation() }}
                onKeyDown={(event) => {
                  event.stopPropagation()
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                    event.preventDefault()
                    commitLabelEdit()
                  } else if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
                    event.preventDefault()
                    setEditingLabel(false)
                  }
                }}
                onBlur={commitLabelEdit}
              />
            ) : showLabelPill ? (
              <button
                type="button"
                className={css.labelPill}
                title={labelText !== '' ? `${labelText}${zh.doubleClickEditEdge}` : undefined}
                onDoubleClick={startLabelEdit}
              >
                {label}
              </button>
            ) : null}
            {selected && !editingLabel && actions !== undefined && labelText === '' && zoomTier === 'work' && (
              <button
                type="button"
                className={css.labelPill}
                aria-label={zh.editProperties}
                onClick={startLabelEdit}
              >
                +
              </button>
            )}
            {selected && (
              <button
                type="button"
                className={css.deleteButton}
                aria-label={deleteAriaLabel}
                title={deleteAriaLabel}
                onClick={(event) => {
                  event.stopPropagation()
                  actions?.deleteEdge(id)
                }}
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
                  <path d="M18 6 6 18" />
                  <path d="m6 6 12 12" />
                </svg>
              </button>
            )}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  )
})
