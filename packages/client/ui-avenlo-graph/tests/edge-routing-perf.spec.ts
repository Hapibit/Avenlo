import { Position } from '@xyflow/react'
import { describe, expect, it } from 'vitest'
import {
  buildGraphEdgeRoutingHints,
  computeOrthogonalEdgePath,
  createGraphNodeSpatialIndex,
  estimateEdgeLabelSize,
  resolveEdgeAnchors,
  type EdgeRouteBox,
  type GraphEdgeHintInput,
  type GraphNodeHintBox,
} from '../src/client/edge-path.ts'

function buildDenseGraph(nodeCount: number, edgeCount: number) {
  const cols = Math.ceil(Math.sqrt(nodeCount))
  const nodes = new Map<string, GraphNodeHintBox>()
  for (let i = 0; i < nodeCount; i++) {
    const col = i % cols
    const row = Math.floor(i / cols)
    nodes.set(`n${i}`, {
      id: `n${i}`,
      x: col * 320,
      y: row * 220,
      width: 220,
      height: 96,
      isFrame: false,
    })
  }
  const edges: GraphEdgeHintInput[] = []
  for (let i = 0; i < edgeCount; i++) {
    const srcIdx = i % nodeCount
    const col = srcIdx % cols
    const row = Math.floor(srcIdx / cols)
    // Connect to nearby neighbor in next column/row (typical DAG/architecture layout)
    const nextCol = col + 1 < cols ? col + 1 : Math.max(0, col - 1)
    const nextRow = (row + Math.floor(i / nodeCount)) % Math.ceil(nodeCount / cols)
    let tgtIdx = nextRow * cols + nextCol
    if (tgtIdx >= nodeCount || tgtIdx === srcIdx) tgtIdx = (srcIdx + 1) % nodeCount
    edges.push({
      id: `e${i}`,
      source: `n${srcIdx}`,
      target: `n${tgtIdx}`,
      label: i % 2 === 0 ? `edge-${i}` : undefined,
      hidden: false,
    })
  }
  return { nodes, edges }
}

/** Reference unindexed O(E^2 + E*N) per-frame routing matching the pre-optimization algorithm. */
function runUnindexedBaselineRouting(
  edges: readonly GraphEdgeHintInput[],
  nodes: ReadonlyMap<string, GraphNodeHintBox>,
): number {
  const nonFrame: Array<{ id: string; box: EdgeRouteBox }> = []
  for (const n of nodes.values()) {
    if (!n.isFrame) nonFrame.push({ id: n.id, box: { x: n.x, y: n.y, width: n.width, height: n.height } })
  }
  const placed: EdgeRouteBox[] = []
  let checksum = 0
  // Pass 1: pre-optimization buildGraphEdgeRoutingHints (O(E^2 + E*N))
  interface BaselineHint {
    busOffset: number
    parallelOffset: number
    avoidLabelBoxes: EdgeRouteBox[]
    labelSize: { width: number; height: number }
  }
  const hints = new Map<string, BaselineHint>()
  for (const edge of edges) {
    const src = nodes.get(edge.source)
    const tgt = nodes.get(edge.target)
    if (!src || !tgt) continue
    // Per-edge layout signature cost in pre-optimization GraphEdgeView
    const sigParts: string[] = []
    for (const n of nodes.values()) sigParts.push(`${n.id}:${Math.round(n.x)},${Math.round(n.y)},${Math.round(n.width)},${Math.round(n.height)}`)
    checksum += sigParts.join(';').length * 0
    // Per-edge O(E) sibling scan
    let siblings = 0
    const a0 = edge.source <= edge.target ? edge.source : edge.target
    const b0 = edge.source <= edge.target ? edge.target : edge.source
    for (const candidate of edges) {
      const a1 = candidate.source <= candidate.target ? candidate.source : candidate.target
      const b1 = candidate.source <= candidate.target ? candidate.target : candidate.source
      if (a0 === a1 && b0 === b1) siblings += 1
    }
    const parallelOffset = siblings > 1 ? 0.5 : 0
    const srcBox: EdgeRouteBox = { x: src.x, y: src.y, width: src.width, height: src.height }
    const tgtBox: EdgeRouteBox = { x: tgt.x, y: tgt.y, width: tgt.width, height: tgt.height }
    const anchors = resolveEdgeAnchors(srcBox, tgtBox)
    const obstacles: EdgeRouteBox[] = []
    for (const n of nonFrame) {
      if (n.id !== edge.source && n.id !== edge.target) obstacles.push(n.box)
    }
    const labelSize = estimateEdgeLabelSize(edge.label ?? '')
    const prior = placed.slice()
    hints.set(edge.id, { busOffset: 0, parallelOffset, avoidLabelBoxes: prior, labelSize })
    if (edge.label) {
      const [, lx, ly] = computeOrthogonalEdgePath({
        ...anchors,
        sourceWidth: src.width,
        targetWidth: tgt.width,
        obstacles,
        endpointBoxes: [srcBox, tgtBox],
        parallelOffset,
        avoidLabelBoxes: prior,
        labelSize,
      })
      placed.push({ x: lx - labelSize.width / 2, y: ly - labelSize.height / 2, width: labelSize.width, height: labelSize.height })
    }
  }
  // Pass 2: per-edge GraphEdgeView render routing (O(E * N))
  for (const edge of edges) {
    const src = nodes.get(edge.source)
    const tgt = nodes.get(edge.target)
    if (!src || !tgt) continue
    const h = hints.get(edge.id)!
    const obstacles: EdgeRouteBox[] = []
    for (const n of nonFrame) {
      if (n.id !== edge.source && n.id !== edge.target) obstacles.push(n.box)
    }
    const anchors = resolveEdgeAnchors(src, tgt)
    const [, lx, ly] = computeOrthogonalEdgePath({
      ...anchors,
      sourceWidth: src.width,
      targetWidth: tgt.width,
      obstacles,
      endpointBoxes: [src, tgt],
      parallelOffset: h.parallelOffset,
      avoidLabelBoxes: h.avoidLabelBoxes,
      labelSize: h.labelSize,
    })
    checksum += lx + ly
  }
  return checksum
}

describe('O(E+N) graph edge routing & micro-benchmark', () => {
  it('assigns symmetric parallelOffset and local spatial obstacles cleanly', () => {
    const nodes = new Map<string, GraphNodeHintBox>([
      ['a', { id: 'a', x: 0, y: 0, width: 220, height: 96 }],
      ['b', { id: 'b', x: 420, y: 0, width: 220, height: 96 }],
      ['far', { id: 'far', x: 4000, y: 4000, width: 220, height: 96 }],
    ])
    const edges: GraphEdgeHintInput[] = [
      { id: 'e1', source: 'a', target: 'b', label: 'first' },
      { id: 'e2', source: 'b', target: 'a', label: 'second' },
    ]
    const index = createGraphNodeSpatialIndex(nodes)
    const hints = buildGraphEdgeRoutingHints({ edges, nodes, routingMode: 'orthogonal' }, index)
    expect(hints.get('e1')?.parallelOffset).toBe(-0.5)
    expect(hints.get('e2')?.parallelOffset).toBe(0.5)
    // Far node 4000px away is excluded from local edge obstacle queries
    const obstacles = index.queryObstacles(220, 48, 420, 48, 'a', 'b', 'orthogonal', -0.5)
    expect(obstacles).toHaveLength(0)

    const [path, lx, ly] = computeOrthogonalEdgePath({
      sourceX: 220,
      sourceY: 48,
      sourcePosition: Position.Right,
      targetX: 420,
      targetY: 48,
      targetPosition: Position.Left,
      obstacles,
      parallelOffset: hints.get('e1')?.parallelOffset,
      avoidLabelBoxes: hints.get('e1')?.avoidLabelBoxes,
      labelSize: hints.get('e1')?.labelSize,
    })
    expect(path.startsWith('M ')).toBe(true)
    expect(Number.isFinite(lx) && Number.isFinite(ly)).toBe(true)
  })

  it('delivers >= 5x speedup on dense graph (200 nodes, 500 edges) vs unindexed O(E^2 + E*N)', () => {
    const { nodes, edges } = buildDenseGraph(200, 500)
    // Warmup
    runUnindexedBaselineRouting(edges.slice(0, 40), nodes)
    buildGraphEdgeRoutingHints({ edges: edges.slice(0, 40), nodes, routingMode: 'orthogonal' })

    const t0 = performance.now()
    const baseSum = runUnindexedBaselineRouting(edges, nodes)
    const baselineMs = performance.now() - t0

    const t1 = performance.now()
    const nodeIndex = createGraphNodeSpatialIndex(nodes)
    const hints = buildGraphEdgeRoutingHints({ edges, nodes, routingMode: 'orthogonal' }, nodeIndex)
    let optSum = 0
    for (const edge of edges) {
      const hint = hints.get(edge.id)!
      if (hint.routedPath !== undefined) {
        optSum += hint.routedPath[1] + hint.routedPath[2]
        continue
      }
      const src = nodes.get(edge.source)!
      const tgt = nodes.get(edge.target)!
      const anchors = resolveEdgeAnchors(src, tgt)
      const obstacles = nodeIndex.queryObstacles(
        anchors.sourceX, anchors.sourceY, anchors.targetX, anchors.targetY,
        edge.source, edge.target, 'orthogonal', hint.parallelOffset,
      )
      const [, lx, ly] = computeOrthogonalEdgePath({
        ...anchors,
        sourceWidth: src.width,
        targetWidth: tgt.width,
        obstacles,
        endpointBoxes: [src, tgt],
        parallelOffset: hint.parallelOffset,
        busOffset: hint.busOffset,
        avoidLabelBoxes: hint.avoidLabelBoxes,
        labelSize: hint.labelSize,
      })
      optSum += lx + ly
    }
    const optimizedMs = performance.now() - t1
    const speedup = baselineMs / Math.max(0.01, optimizedMs)
    console.info(
      `[edge-routing bench] dense graph 200N/500E: baseline=${baselineMs.toFixed(2)}ms, optimized=${optimizedMs.toFixed(2)}ms, speedup=${speedup.toFixed(1)}x`,
    )
    expect(Number.isFinite(baseSum) && Number.isFinite(optSum)).toBe(true)
    expect(hints.size).toBe(edges.length)
    expect(speedup).toBeGreaterThanOrEqual(5)
  })
})
