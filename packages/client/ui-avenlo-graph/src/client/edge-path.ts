/**
 * Collision-aware bezier routing ported from ThoughtDAG's `src/lib/edge-path.ts`
 * (MIT, Copyright Xia Chen): build the natural arc, then — if it passes
 * through any node card — try a few sideways "bends" (control points pushed
 * perpendicular to the edge) and keep the first candidate that clears every
 * card. No A*, no visibility graph: a handful of samples per candidate is
 * enough at canvas scale, and edges stay stable while dragging because
 * candidates are tried in a fixed order.
 *
 * The port keeps the original geometry but only knows the `Position` handle
 * type and node width/height, so it carries no ThoughtDAG node model.
 */
import { Position } from '@xyflow/react'

interface Pt { x: number; y: number }

/** Node card box in flow coordinates. */
export interface EdgeRouteBox {
  x: number
  y: number
  width: number
  height: number
}

/** Minimal edge descriptors compared when laying out parallel / bidirectional siblings. */
export interface ParallelEdgeEntry {
  readonly id: string
  readonly source: string
  readonly target: string
}

/** Edge path geometry mode supported by the graph canvas. */
export type EdgeRoutingMode = 'orthogonal' | 'smooth'

/** Inputs for {@link routeEdge} and {@link computeOrthogonalEdgePath}. */
export interface RouteEdgeParams {
  sourceX: number
  sourceY: number
  sourcePosition?: Position | undefined
  targetX: number
  targetY: number
  targetPosition?: Position | undefined
  /** Source card width; defaults to the 520px work card. */
  sourceWidth?: number | undefined
  /** Target card width; defaults to the 520px work card. */
  targetWidth?: number | undefined
  /** Every other non-frame card to avoid, in flow coordinates. */
  obstacles?: readonly EdgeRouteBox[] | undefined
  /** Source and target endpoint node boxes used to keep midpoint edge labels clear of card borders. */
  endpointBoxes?: readonly EdgeRouteBox[] | undefined
  /** Symmetric sibling slot from {@link parallelEdgeSlot} (`0` means single edge). */
  parallelOffset?: number | undefined
  /** Flow-px offset separating sibling orthogonal bus rails sharing the same inter-layer gutter band. */
  busOffset?: number | undefined
  /** Already-placed peer edge-label boxes in flow coordinates to keep clear of. */
  avoidLabelBoxes?: readonly EdgeRouteBox[] | undefined
  /** Estimated rendered pill dimensions `{ width, height }` for the current edge label. */
  labelSize?: { readonly width: number; readonly height: number } | undefined
}

/** Node geometry input for graph-wide edge routing hint computation. */
export interface GraphNodeHintBox {
  readonly id: string
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly isFrame?: boolean | undefined
}

/** Minimal edge metadata input for graph-wide edge routing hint computation. */
export interface GraphEdgeHintInput {
  readonly id: string
  readonly source: string
  readonly target: string
  readonly sourceHandle?: string | null | undefined
  readonly targetHandle?: string | null | undefined
  readonly label?: string | undefined
  readonly hidden?: boolean | undefined
}

/** Per-edge bus lane and label-avoidance hint produced by {@link buildGraphEdgeRoutingHints}. */
export interface GraphEdgeRoutingHint {
  readonly busOffset: number
  readonly avoidLabelBoxes: readonly EdgeRouteBox[]
  readonly labelSize: { readonly width: number; readonly height: number }
}

/**
 * Decide whether two cards should connect via vertical Bottom/Top anchors rather than
 * horizontal Left/Right anchors, keeping multi-column cross-layer edges inside gutters.
 * @param srcBox - Source node bounding box in flow coordinates.
 * @param tgtBox - Target node bounding box in flow coordinates.
 * @returns True when the vertical span warrants Bottom/Top anchoring.
 */
export function shouldRouteVertically(srcBox: EdgeRouteBox, tgtBox: EdgeRouteBox): boolean {
  const dx = (tgtBox.x + tgtBox.width / 2) - (srcBox.x + srcBox.width / 2)
  const dy = (tgtBox.y + tgtBox.height / 2) - (srcBox.y + srcBox.height / 2)
  return Math.abs(dy) > (srcBox.height + tgtBox.height) * 0.65
    && Math.abs(dy) > Math.abs(dx) * 0.3
}

/**
 * Estimate the rendered pill width and height (in flow px) of an edge label capsule.
 * @param label - Raw edge label text.
 * @returns Approximate pill width and height in flow coordinates.
 */
export function estimateEdgeLabelSize(label: string): {
  readonly width: number
  readonly height: number
} {
  let units = 0
  for (const ch of label) {
    units += ch.charCodeAt(0) > 0x7f ? 12.5 : 7.2
  }
  return {
    width: Math.min(200, Math.max(44, Math.ceil(units) + 22)),
    height: 26,
  }
}

/** Work-card width used before React Flow has measured a node. */
export const DEFAULT_NODE_WIDTH = 520
/** Work-card height used before React Flow has measured a node. */
export const DEFAULT_NODE_HEIGHT = 160
/** Control-point shift in flow px per parallel-edge slot (yields 48px midpoint spacing for 2 edges). */
export const PARALLEL_CONTROL_STEP = 64

/**
 * Compute the symmetric centered slot (`-0.5, +0.5`, `-1, 0, +1`, …) for an edge among
 * all edges sharing the same unordered endpoint pair `{source, target}` (including reverse `B -> A`).
 * @param edges - Visible edges on the canvas.
 * @param edgeId - Target edge id to rank.
 * @param source - Source node id of the target edge.
 * @param target - Target node id of the target edge.
 * @returns Centered sibling slot (`0` when only one edge connects the pair).
 */
export function parallelEdgeSlot(
  edges: readonly ParallelEdgeEntry[],
  edgeId: string,
  source: string,
  target: string,
): number {
  const pairA = source <= target ? source : target
  const pairB = source <= target ? target : source
  const siblings: string[] = []
  for (const edge of edges) {
    const a = edge.source <= edge.target ? edge.source : edge.target
    const b = edge.source <= edge.target ? edge.target : edge.source
    if (a === pairA && b === pairB) siblings.push(edge.id)
  }
  if (siblings.length <= 1) return 0
  siblings.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const index = siblings.indexOf(edgeId)
  if (index === -1) return 0
  return index - (siblings.length - 1) / 2
}

const BENDS = [0, 0.18, -0.18, 0.36, -0.36, 0.55, -0.55]
const SAMPLES = 22
const MARGIN = 10 // clearance around cards

function controlFor(position: Position | undefined, x: number, y: number, offset: number): Pt {
  // Control point extends along the handle direction, like a normal bezier.
  switch (position) {
    case Position.Left: return { x: x - offset, y }
    case Position.Right: return { x: x + offset, y }
    case Position.Top: return { x, y: y - offset }
    default: return { x, y: y + offset } // bottom / undefined
  }
}

function cubicAt(p0: Pt, p1: Pt, p2: Pt, p3: Pt, t: number): Pt {
  const u = 1 - t
  const a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t
  return {
    x: a * p0.x + b * p1.x + c * p2.x + d * p3.x,
    y: a * p0.y + b * p1.y + c * p2.y + d * p3.y,
  }
}

/**
 * Route one edge as a cubic bezier that bends around the other cards.
 * @param params - handle anchors, endpoint card widths and obstacle boxes.
 * @returns the SVG path plus the curve midpoint used as the label anchor.
 */
export function routeEdge(params: RouteEdgeParams): [path: string, labelX: number, labelY: number] {
  let { sourceX, sourcePosition, targetX, targetPosition } = params
  const { sourceY, targetY } = params
  const sourceWidth = params.sourceWidth ?? DEFAULT_NODE_WIDTH
  const targetWidth = params.targetWidth ?? DEFAULT_NODE_WIDTH

  // Horizontal edges carry fixed semantic anchors (source right edge →
  // target left edge). When the target's CENTER lies left of the source's
  // center (hand-placed nodes), mirror both anchors about their node's
  // vertical centerline: the edge leaves left and enters right instead of
  // looping around the source card. The handle sits on the card edge, so
  // centers derive from the anchor plus the card width.
  if (sourcePosition === Position.Right && targetPosition === Position.Left) {
    const sourceCenterX = sourceX - sourceWidth / 2
    const targetCenterX = targetX + targetWidth / 2
    if (targetCenterX < sourceCenterX) {
      sourceX = 2 * sourceCenterX - sourceX
      targetX = 2 * targetCenterX - targetX
      sourcePosition = Position.Left
      targetPosition = Position.Right
    }
  }

  const p0: Pt = { x: sourceX, y: sourceY }
  const p3: Pt = { x: targetX, y: targetY }
  const dist = Math.hypot(targetX - sourceX, targetY - sourceY)
  const offset = Math.min(Math.max(dist * 0.45, 40), 260)

  // Obstacles: every card except the two endpoints, inflated by MARGIN.
  const obstacles = (params.obstacles ?? []).map(box => ({
    x1: box.x - MARGIN,
    y1: box.y - MARGIN,
    x2: box.x + box.width + MARGIN,
    y2: box.y + box.height + MARGIN,
  }))

  // Unit normal to the straight source→target line, for sideways bending.
  const dx = targetX - sourceX
  const dy = targetY - sourceY
  const nx = dist > 0 ? -dy / dist : 0
  const ny = dist > 0 ? dx / dist : 1
  // Canonical normal keeps opposite-direction edges (A->B and B->A) fanning to opposite sides.
  const canonicalFlip = dx > 0 || (dx === 0 && dy >= 0) ? 1 : -1
  const cnx = nx * canonicalFlip
  const cny = ny * canonicalFlip
  const parallelShift = (params.parallelOffset ?? 0) * PARALLEL_CONTROL_STEP

  let best: { c1: Pt; c2: Pt; hits: number } | undefined

  for (const bend of BENDS) {
    const sway = bend * dist
    const c1 = controlFor(sourcePosition, sourceX, sourceY, offset)
    const c2 = controlFor(targetPosition, targetX, targetY, offset)
    c1.x += nx * sway + cnx * parallelShift
    c1.y += ny * sway + cny * parallelShift
    c2.x += nx * sway + cnx * parallelShift
    c2.y += ny * sway + cny * parallelShift

    let hits = 0
    for (let i = 1; i < SAMPLES; i++) {
      const point = cubicAt(p0, c1, c2, p3, i / SAMPLES)
      for (const box of obstacles) {
        if (point.x > box.x1 && point.x < box.x2 && point.y > box.y1 && point.y < box.y2) { hits++; break }
      }
    }
    if (hits === 0) { best = { c1, c2, hits }; break }
    if (best === undefined || hits < best.hits) best = { c1, c2, hits }
  }

  // BENDS is never empty, so the loop always leaves a candidate.
  const { c1, c2 } = best ?? {
    c1: controlFor(sourcePosition, sourceX, sourceY, offset),
    c2: controlFor(targetPosition, targetX, targetY, offset),
  }
  const mid = cubicAt(p0, c1, c2, p3, 0.5)
  return [
    `M ${sourceX} ${sourceY} C ${c1.x} ${c1.y} ${c2.x} ${c2.y} ${targetX} ${targetY}`,
    mid.x,
    mid.y,
  ]
}

const ORTHO_STUB = 20
const ORTHO_CORNER_RADIUS = 8
const ORTHO_PARALLEL_STEP = 18
const ORTHO_DETOURS = [0, 36, -36, 72, -72, 116, -116]

function isHorizontalPos(position: Position | undefined): boolean {
  return position === Position.Left || position === Position.Right
}

function stepOut(position: Position | undefined, x: number, y: number, dist: number): Pt {
  switch (position) {
    case Position.Left: return { x: x - dist, y }
    case Position.Right: return { x: x + dist, y }
    case Position.Top: return { x, y: y - dist }
    default: return { x, y: y + dist }
  }
}

interface InflatedBox {
  readonly x1: number
  readonly y1: number
  readonly x2: number
  readonly y2: number
}

function segmentHitsBox(a: Pt, b: Pt, box: InflatedBox): boolean {
  const minX = Math.min(a.x, b.x)
  const maxX = Math.max(a.x, b.x)
  const minY = Math.min(a.y, b.y)
  const maxY = Math.max(a.y, b.y)
  return maxX > box.x1 && minX < box.x2 && maxY > box.y1 && minY < box.y2
}

function countPolylineHits(pts: readonly Pt[], boxes: readonly InflatedBox[]): number {
  let hits = 0
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i]
    const b = pts[i + 1]
    if (a === undefined || b === undefined) continue
    for (const box of boxes) {
      if (segmentHitsBox(a, b, box)) hits += 1
    }
  }
  return hits
}

function dedupeOrthoPoints(raw: readonly Pt[]): Pt[] {
  const pts: Pt[] = []
  for (const pt of raw) {
    const prev = pts.at(-1)
    if (prev !== undefined && Math.hypot(pt.x - prev.x, pt.y - prev.y) < 0.5) continue
    const before = pts.at(-2)
    if (
      before !== undefined
      && prev !== undefined
      && ((Math.abs(before.x - prev.x) < 0.5 && Math.abs(prev.x - pt.x) < 0.5)
        || (Math.abs(before.y - prev.y) < 0.5 && Math.abs(prev.y - pt.y) < 0.5))
    ) {
      pts[pts.length - 1] = pt
      continue
    }
    pts.push(pt)
  }
  return pts
}

function sampleOrthoPolyline(pts: readonly Pt[], fraction: number): Pt {
  const first = pts[0]
  const fallbackLast = pts.at(-1)
  if (first === undefined || fallbackLast === undefined) return { x: 0, y: 0 }
  if (pts.length === 1) return first
  let total = 0
  const lengths: number[] = []
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i]
    const b = pts[i + 1]
    if (a === undefined || b === undefined) {
      lengths.push(0)
      continue
    }
    const len = Math.hypot(b.x - a.x, b.y - a.y)
    lengths.push(len)
    total += len
  }
  if (total <= 0.001) return first
  let remaining = total * fraction
  for (let i = 0; i < lengths.length; i++) {
    const segLen = lengths[i] ?? 0
    const a = pts[i]
    const b = pts[i + 1]
    if (a !== undefined && b !== undefined && (remaining <= segLen || i === lengths.length - 1)) {
      const ratio = segLen > 0.001 ? Math.min(1, Math.max(0, remaining / segLen)) : 0
      return {
        x: a.x + (b.x - a.x) * ratio,
        y: a.y + (b.y - a.y) * ratio,
      }
    }
    remaining -= segLen
  }
  return fallbackLast
}

function buildRoundedOrthoSvgPath(pts: readonly Pt[]): string {
  const first = pts[0]
  const last = pts.at(-1)
  if (first === undefined || last === undefined) return ''
  if (pts.length === 1) return `M ${first.x} ${first.y}`
  const parts: string[] = [`M ${first.x} ${first.y}`]
  for (let i = 1; i < pts.length - 1; i++) {
    const prev = pts[i - 1]
    const curr = pts[i]
    const next = pts[i + 1]
    if (prev === undefined || curr === undefined || next === undefined) continue
    const v1x = curr.x - prev.x
    const v1y = curr.y - prev.y
    const v2x = next.x - curr.x
    const v2y = next.y - curr.y
    const len1 = Math.hypot(v1x, v1y)
    const len2 = Math.hypot(v2x, v2y)
    const r = Math.min(ORTHO_CORNER_RADIUS, len1 / 2, len2 / 2)
    if (r < 1) {
      parts.push(`L ${curr.x} ${curr.y}`)
      continue
    }
    const startCornerX = curr.x - (v1x / len1) * r
    const startCornerY = curr.y - (v1y / len1) * r
    const endCornerX = curr.x + (v2x / len2) * r
    const endCornerY = curr.y + (v2y / len2) * r
    parts.push(`L ${startCornerX} ${startCornerY} Q ${curr.x} ${curr.y} ${endCornerX} ${endCornerY}`)
  }
  parts.push(`L ${last.x} ${last.y}`)
  return parts.join(' ')
}

/**
 * Compute a rounded 90-degree orthogonal SVG path and staggered label coordinate between two node anchors.
 * @param params - Handle anchors, widths, non-frame obstacle boxes, and symmetric sibling offset.
 * @returns Tuple `[path, labelX, labelY]` ready for React Flow `<BaseEdge>`.
 */
export function computeOrthogonalEdgePath(
  params: RouteEdgeParams,
): [path: string, labelX: number, labelY: number] {
  let { sourceX, sourcePosition, targetX, targetPosition } = params
  const { sourceY, targetY } = params
  const sourceWidth = params.sourceWidth ?? DEFAULT_NODE_WIDTH
  const targetWidth = params.targetWidth ?? DEFAULT_NODE_WIDTH

  if (sourcePosition === Position.Right && targetPosition === Position.Left) {
    const sourceCenterX = sourceX - sourceWidth / 2
    const targetCenterX = targetX + targetWidth / 2
    if (targetCenterX < sourceCenterX) {
      sourceX = 2 * sourceCenterX - sourceX
      targetX = 2 * targetCenterX - targetX
      sourcePosition = Position.Left
      targetPosition = Position.Right
    }
  }

  const p0: Pt = { x: sourceX, y: sourceY }
  const p3: Pt = { x: targetX, y: targetY }
  const parallel = params.parallelOffset ?? 0
  const dx = targetX - sourceX
  const dy = targetY - sourceY
  const laneShift = parallel * ORTHO_PARALLEL_STEP
  const pOut = stepOut(sourcePosition, sourceX, sourceY, ORTHO_STUB)
  const pIn = stepOut(targetPosition, targetX, targetY, ORTHO_STUB)

  const boxes: InflatedBox[] = (params.obstacles ?? []).map(box => ({
    x1: box.x - MARGIN,
    y1: box.y - MARGIN,
    x2: box.x + box.width + MARGIN,
    y2: box.y + box.height + MARGIN,
  }))

  const srcHoriz = isHorizontalPos(sourcePosition)
  const tgtHoriz = isHorizontalPos(targetPosition)
  const candidates: Pt[][] = []

  if (!srcHoriz && !tgtHoriz) {
    const forward = (sourcePosition === Position.Bottom && dy > 24)
      || (sourcePosition === Position.Top && dy < -24)
    if (forward && Math.abs(dx) < 1 && parallel === 0) {
      candidates.push([p0, p3])
    } else if (forward && Math.abs(dx) < 1 && parallel !== 0) {
      const bridgeY1 = sourceY + dy * 0.25
      const bridgeY2 = sourceY + dy * 0.75
      candidates.push([
        p0,
        { x: sourceX, y: bridgeY1 },
        { x: sourceX + laneShift, y: bridgeY1 },
        { x: targetX + laneShift, y: bridgeY2 },
        { x: targetX, y: bridgeY2 },
        p3,
      ])
    } else {
      const baseMidY = (pOut.y + pIn.y) / 2
      const rawBusOffset = params.busOffset ?? 0
      const maxVertBus = Math.max(0, Math.abs(pIn.y - pOut.y) / 2 - 14)
      const vertBusOffset = Math.max(-maxVertBus, Math.min(maxVertBus, rawBusOffset))
      for (const detour of ORTHO_DETOURS) {
        const midY = baseMidY + laneShift + vertBusOffset + detour
        candidates.push([p0, pOut, { x: pOut.x, y: midY }, { x: pIn.x, y: midY }, pIn, p3])
      }
    }
  } else if (srcHoriz && tgtHoriz) {
    const forward = (sourcePosition === Position.Right && dx > 24)
      || (sourcePosition === Position.Left && dx < -24)
    if (forward && Math.abs(dy) < 1 && parallel !== 0) {
      const railOffset = laneShift * 1.4
      const elbowX1 = sourceX + (sourcePosition === Position.Right ? ORTHO_STUB : -ORTHO_STUB)
      const elbowX2 = targetX + (targetPosition === Position.Left ? -ORTHO_STUB : ORTHO_STUB)
      candidates.push([
        p0,
        { x: elbowX1, y: sourceY },
        { x: elbowX1, y: sourceY + railOffset },
        { x: elbowX2, y: targetY + railOffset },
        { x: elbowX2, y: targetY },
        p3,
      ])
    } else {
      const baseMidX = (pOut.x + pIn.x) / 2
      const rawBusOffset = params.busOffset ?? 0
      const maxHorizBus = Math.max(0, Math.abs(pIn.x - pOut.x) / 2 - 14)
      const horizBusOffset = Math.max(-maxHorizBus, Math.min(maxHorizBus, rawBusOffset))
      for (const detour of ORTHO_DETOURS) {
        const midX = baseMidX + laneShift + horizBusOffset + detour
        candidates.push([p0, pOut, { x: midX, y: pOut.y }, { x: midX, y: pIn.y }, pIn, p3])
      }
    }
  } else if (srcHoriz && !tgtHoriz) {
    candidates.push([p0, pOut, { x: pIn.x, y: pOut.y + laneShift }, { x: pIn.x, y: pIn.y }, p3])
    candidates.push([p0, pOut, { x: pOut.x + laneShift, y: pIn.y }, pIn, p3])
  } else {
    candidates.push([p0, pOut, { x: pOut.x + laneShift, y: pIn.y }, { x: pIn.x, y: pIn.y }, p3])
    candidates.push([p0, pOut, { x: pIn.x, y: pOut.y + laneShift }, pIn, p3])
  }

  let bestPts = dedupeOrthoPoints(candidates[0] ?? [p0, p3])
  let bestHits = countPolylineHits(bestPts, boxes)
  for (let i = 1; i < candidates.length && bestHits > 0; i++) {
    const candidate = candidates[i]
    if (candidate === undefined) continue
    const cleaned = dedupeOrthoPoints(candidate)
    const hits = countPolylineHits(cleaned, boxes)
    if (hits < bestHits) {
      bestHits = hits
      bestPts = cleaned
    }
  }

  const labelFraction = Math.min(0.74, Math.max(0.26, 0.5 + parallel * 0.14))
  const avoidNodeBoxes: EdgeRouteBox[] = [...(params.obstacles ?? []), ...(params.endpointBoxes ?? [])]
  const avoidLabelBoxes = params.avoidLabelBoxes ?? []
  const mid = pickClearOrthoLabelPoint(
    bestPts,
    labelFraction,
    avoidNodeBoxes,
    avoidLabelBoxes,
    params.labelSize,
  )
  return [buildRoundedOrthoSvgPath(bestPts), Math.round(mid.x * 10) / 10, Math.round(mid.y * 10) / 10]
}

function boxClearanceDistance(
  pt: Pt,
  halfW: number,
  halfH: number,
  box: EdgeRouteBox,
): number {
  const dx = Math.max(box.x - (pt.x + halfW), (pt.x - halfW) - (box.x + box.width), 0)
  const dy = Math.max(box.y - (pt.y + halfH), (pt.y - halfH) - (box.y + box.height), 0)
  return dx === 0 && dy === 0 ? 0 : Math.hypot(dx, dy)
}

function pickClearOrthoLabelPoint(
  pts: readonly Pt[],
  labelFraction: number,
  avoidNodeBoxes: readonly EdgeRouteBox[],
  avoidLabelBoxes: readonly EdgeRouteBox[],
  labelSize?: { readonly width: number; readonly height: number },
): Pt {
  if ((avoidNodeBoxes.length === 0 && avoidLabelBoxes.length === 0) || pts.length < 2) {
    return sampleOrthoPolyline(pts, labelFraction)
  }
  const halfW = (labelSize?.width ?? 92) / 2
  const halfH = (labelSize?.height ?? 28) / 2
  const labelPadX = 8
  const labelPadY = 6
  const fractions = [labelFraction, 0.5, 0.42, 0.58, 0.34, 0.66, 0.26, 0.74, 0.18, 0.82, 0.12, 0.88]
  const candidates: Array<{ readonly pt: Pt; readonly penalty: number }> = fractions.map(fraction => ({
    pt: sampleOrthoPolyline(pts, fraction),
    penalty: Math.abs(fraction - labelFraction) * 14,
  }))
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i]
    const b = pts[i + 1]
    if (a === undefined || b === undefined) continue
    const len = Math.hypot(b.x - a.x, b.y - a.y)
    if (len >= 48) {
      candidates.push({ pt: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, penalty: 1.5 })
    }
    if (len >= 120) {
      for (const ratio of [0.25, 0.35, 0.65, 0.75]) {
        candidates.push({
          pt: { x: a.x + (b.x - a.x) * ratio, y: a.y + (b.y - a.y) * ratio },
          penalty: 3.5,
        })
      }
    }
  }
  let best = candidates[0]
  let bestScore = Number.NEGATIVE_INFINITY
  for (const cand of candidates) {
    let nodeHits = 0
    let labelHits = 0
    let minMargin = 80
    for (const box of avoidNodeBoxes) {
      const dist = boxClearanceDistance(cand.pt, halfW, halfH, box)
      if (dist === 0) nodeHits += 1
      if (dist < minMargin) minMargin = dist
    }
    for (const lbox of avoidLabelBoxes) {
      const dist = boxClearanceDistance(cand.pt, halfW + labelPadX, halfH + labelPadY, lbox)
      if (dist === 0) labelHits += 1
      if (dist < minMargin) minMargin = dist
    }
    let cornerPenalty = 0
    for (let i = 1; i < pts.length - 1; i++) {
      const corner = pts[i]
      if (corner !== undefined && Math.hypot(cand.pt.x - corner.x, cand.pt.y - corner.y) < 18) {
        cornerPenalty = 8
        break
      }
    }
    const score = -labelHits * 20_000
      - nodeHits * 10_000
      + Math.min(minMargin, 48)
      - cand.penalty
      - cornerPenalty
    if (score > bestScore) {
      bestScore = score
      best = cand
    }
  }
  return best?.pt ?? sampleOrthoPolyline(pts, labelFraction)
}

interface ResolvedHintEdge {
  readonly edge: GraphEdgeHintInput
  readonly srcBox: EdgeRouteBox
  readonly tgtBox: EdgeRouteBox
  readonly sourceX: number
  readonly sourceY: number
  readonly sourcePosition: Position
  readonly targetX: number
  readonly targetY: number
  readonly targetPosition: Position
  readonly parallelOffset: number
  readonly distance: number
}

function resolveHintAnchors(
  srcBox: EdgeRouteBox,
  tgtBox: EdgeRouteBox,
): {
  readonly sourceX: number
  readonly sourceY: number
  readonly sourcePosition: Position
  readonly targetX: number
  readonly targetY: number
  readonly targetPosition: Position
} {
  const srcCx = srcBox.x + srcBox.width / 2
  const srcCy = srcBox.y + srcBox.height / 2
  const tgtCx = tgtBox.x + tgtBox.width / 2
  const tgtCy = tgtBox.y + tgtBox.height / 2
  const dx = tgtCx - srcCx
  const dy = tgtCy - srcCy
  if (shouldRouteVertically(srcBox, tgtBox)) {
    if (dy >= 0) {
      return {
        sourceX: srcCx,
        sourceY: srcBox.y + srcBox.height,
        sourcePosition: Position.Bottom,
        targetX: tgtCx,
        targetY: tgtBox.y,
        targetPosition: Position.Top,
      }
    }
    return {
      sourceX: srcCx,
      sourceY: srcBox.y,
      sourcePosition: Position.Top,
      targetX: tgtCx,
      targetY: tgtBox.y + tgtBox.height,
      targetPosition: Position.Bottom,
    }
  }
  if (dx >= 0) {
    return {
      sourceX: srcBox.x + srcBox.width,
      sourceY: srcCy,
      sourcePosition: Position.Right,
      targetX: tgtBox.x,
      targetY: tgtCy,
      targetPosition: Position.Left,
    }
  }
  return {
    sourceX: srcBox.x,
    sourceY: srcCy,
    sourcePosition: Position.Left,
    targetX: tgtBox.x + tgtBox.width,
    targetY: tgtCy,
    targetPosition: Position.Right,
  }
}

/**
 * Compute graph-wide gutter bus lane offsets and collision-free label placement hints for
 * every visible edge on the canvas so fan-out labels and parallel bus legs stay separated.
 * @param input - Visible/hidden edges, measured node boxes, and active edge routing mode.
 * @returns Read-only map keyed by edge id with precomputed bus offsets and peer label boxes.
 */
export function buildGraphEdgeRoutingHints(input: {
  readonly edges: readonly GraphEdgeHintInput[]
  readonly nodes: ReadonlyMap<string, GraphNodeHintBox>
  readonly routingMode: EdgeRoutingMode
}): ReadonlyMap<string, GraphEdgeRoutingHint> {
  const visibleEdges = input.edges.filter(
    edge => edge.hidden !== true && input.nodes.has(edge.source) && input.nodes.has(edge.target),
  )
  const nonFrameNodes: Array<{ readonly id: string; readonly box: EdgeRouteBox }> = []
  for (const node of input.nodes.values()) {
    if (node.isFrame === true) continue
    nonFrameNodes.push({
      id: node.id,
      box: { x: node.x, y: node.y, width: node.width, height: node.height },
    })
  }

  const resolved: ResolvedHintEdge[] = []
  for (const edge of visibleEdges) {
    const srcNode = input.nodes.get(edge.source)
    const tgtNode = input.nodes.get(edge.target)
    if (srcNode === undefined || tgtNode === undefined) continue
    const srcBox: EdgeRouteBox = {
      x: srcNode.x,
      y: srcNode.y,
      width: srcNode.width,
      height: srcNode.height,
    }
    const tgtBox: EdgeRouteBox = {
      x: tgtNode.x,
      y: tgtNode.y,
      width: tgtNode.width,
      height: tgtNode.height,
    }
    const anchors = resolveHintAnchors(srcBox, tgtBox)
    const parallelOffset = parallelEdgeSlot(visibleEdges, edge.id, edge.source, edge.target)
    resolved.push({
      edge,
      srcBox,
      tgtBox,
      ...anchors,
      parallelOffset,
      distance: Math.hypot(anchors.targetX - anchors.sourceX, anchors.targetY - anchors.sourceY),
    })
  }

  const gutterBands = new Map<number, ResolvedHintEdge[]>()
  for (const item of resolved) {
    if (
      item.parallelOffset !== 0
      || isHorizontalPos(item.sourcePosition)
      || isHorizontalPos(item.targetPosition)
      || Math.abs(item.targetX - item.sourceX) <= 24
    ) {
      continue
    }
    const pOut = stepOut(item.sourcePosition, item.sourceX, item.sourceY, ORTHO_STUB)
    const pIn = stepOut(item.targetPosition, item.targetX, item.targetY, ORTHO_STUB)
    const bandKey = Math.round(((pOut.y + pIn.y) / 2) / 48)
    const bucket = gutterBands.get(bandKey)
    if (bucket === undefined) gutterBands.set(bandKey, [item])
    else bucket.push(item)
  }

  const busOffsetByEdge = new Map<string, number>()
  for (const bucket of gutterBands.values()) {
    if (bucket.length < 2) continue
    bucket.sort((a, b) => {
      const minDiff = Math.min(a.sourceX, a.targetX) - Math.min(b.sourceX, b.targetX)
      if (minDiff !== 0) return minDiff
      const maxDiff = Math.max(a.sourceX, a.targetX) - Math.max(b.sourceX, b.targetX)
      if (maxDiff !== 0) return maxDiff
      return a.edge.id < b.edge.id ? -1 : a.edge.id > b.edge.id ? 1 : 0
    })
    for (let idx = 0; idx < bucket.length; idx++) {
      const entry = bucket[idx]
      if (entry === undefined) continue
      const offset = Math.max(-32, Math.min(32, (idx - (bucket.length - 1) / 2) * 28))
      busOffsetByEdge.set(entry.edge.id, offset)
    }
  }

  const ordered = [...resolved].sort((a, b) => {
    const distDiff = a.distance - b.distance
    if (distDiff !== 0) return distDiff
    return a.edge.id < b.edge.id ? -1 : a.edge.id > b.edge.id ? 1 : 0
  })

  const placedLabelBoxes: EdgeRouteBox[] = []
  const hints = new Map<string, GraphEdgeRoutingHint>()
  for (const item of ordered) {
    const busOffset = busOffsetByEdge.get(item.edge.id) ?? 0
    const rawLabel = (item.edge.label ?? '').trim()
    const labelSize = estimateEdgeLabelSize(rawLabel)
    const priorBoxes = placedLabelBoxes.slice()
    hints.set(item.edge.id, {
      busOffset,
      avoidLabelBoxes: priorBoxes,
      labelSize,
    })
    if (rawLabel === '') continue
    const obstacles: EdgeRouteBox[] = []
    for (const nodeEntry of nonFrameNodes) {
      if (nodeEntry.id === item.edge.source || nodeEntry.id === item.edge.target) continue
      obstacles.push(nodeEntry.box)
    }
    const routeParams: RouteEdgeParams = {
      sourceX: item.sourceX,
      sourceY: item.sourceY,
      sourcePosition: item.sourcePosition,
      targetX: item.targetX,
      targetY: item.targetY,
      targetPosition: item.targetPosition,
      sourceWidth: item.srcBox.width,
      targetWidth: item.tgtBox.width,
      obstacles,
      endpointBoxes: [item.srcBox, item.tgtBox],
      parallelOffset: item.parallelOffset,
      busOffset,
      avoidLabelBoxes: priorBoxes,
      labelSize,
    }
    const [, labelX, labelY] = input.routingMode === 'smooth'
      ? routeEdge(routeParams)
      : computeOrthogonalEdgePath(routeParams)
    placedLabelBoxes.push({
      x: labelX - labelSize.width / 2,
      y: labelY - labelSize.height / 2,
      width: labelSize.width,
      height: labelSize.height,
    })
  }
  return hints
}
