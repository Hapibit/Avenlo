/**
 * Zero-dependency isomorphic compound DAG layout engine shared between host graph tools and
 * client canvas workbenches. Never imports `node:*` modules so browser bundles can inline it safely.
 *
 * @module @deepseek-ai/dsh-avenlo-graph/compound-layout
 */

/** Minimal node descriptor consumed by {@link layoutCompoundGraph}. */
export interface CompoundLayoutNodeInput {
  readonly id: string
  readonly x: number
  readonly y: number
  readonly width?: number
  readonly height?: number
  readonly kind?: string
  readonly shape?: string
  readonly parentId?: string
  readonly collapsed?: boolean
}

/** Minimal directed edge descriptor consumed by {@link layoutCompoundGraph}. */
export interface CompoundLayoutEdgeInput {
  readonly id?: string
  readonly source: string
  readonly target: string
}

/** 复合图自动布局方向与场景配置。 */
export interface CompoundLayoutOptions {
  /** 主排列方向：`LR` 从左到右，`TB` 自上而下分层，`auto` 按图结构自动选择。 */
  readonly direction?: 'LR' | 'TB' | 'auto'
  /** 顶层图类型，用于在 `auto` 模式下识别分层架构/流程类图。 */
  readonly graphType?: string
  /** 为 `true` 时仅按显式 `parentId` 分配分组成员，避免未定位节点在 `(0, 0)` 处误落入分组框。 */
  readonly ignoreGeometricContainment?: boolean
}

/** Positioned node output produced by {@link layoutCompoundGraph}. */
export interface CompoundLayoutNodeOutput {
  readonly id: string
  readonly x: number
  readonly y: number
  readonly width?: number
  readonly height?: number
}

const TB_GRAPH_TYPES: ReadonlySet<string> = new Set(['architecture', 'deployment', 'flow', 'practice'])
const VERTICAL_SHAPES: ReadonlySet<string> = new Set([
  'startend',
  'decision',
  'state',
  'class',
  'entity',
  'server',
  'database',
  'cloud',
])

const INNER_TB_MAX_COLS = 4
const BARYCENTER_SWEEPS = 2

const DEFAULT_FRAME_WIDTH = 520
const DEFAULT_FRAME_HEIGHT = 240
const COLLAPSED_FRAME_WIDTH = 360
const COLLAPSED_FRAME_HEIGHT = 56
const FRAME_MIN_WIDTH = 360
const FRAME_MIN_HEIGHT = 200

const FRAME_PAD_X = 44
const FRAME_PAD_TOP = 76
const FRAME_PAD_BOTTOM = 44
const INNER_GAP_X = 68
const INNER_GAP_Y = 56
const MACRO_GAP_X = 96
const MACRO_GAP_Y = 76
const COMPONENT_GAP = 104
const ORIGIN_X = 64
const ORIGIN_Y = 48

interface BoxSize {
  readonly width: number
  readonly height: number
}

function positiveFinite(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : undefined
}

/**
 * Compute fallback CSS-aligned bounding dimensions for one graph node before DOM measurement.
 * @param node - Node descriptor carrying optional explicit dimensions, `kind`, `shape`, and `collapsed`.
 * @returns Effective `{ width, height }` in canvas pixels.
 */
export function defaultNodeBox(
  node: Pick<CompoundLayoutNodeInput, 'kind' | 'shape' | 'width' | 'height' | 'collapsed'>,
): BoxSize {
  const explicitW = positiveFinite(node.width)
  const explicitH = positiveFinite(node.height)
  if (node.kind === 'frame') {
    if (node.collapsed === true) {
      return {
        width: Math.max(280, explicitW ?? COLLAPSED_FRAME_WIDTH),
        height: COLLAPSED_FRAME_HEIGHT,
      }
    }
    return {
      width: explicitW ?? DEFAULT_FRAME_WIDTH,
      height: explicitH ?? DEFAULT_FRAME_HEIGHT,
    }
  }
  let fallbackW = 340
  let fallbackH = 150
  if (node.kind === 'note') {
    fallbackW = 260
    fallbackH = 150
  } else if (node.kind === 'file' || node.kind === 'link') {
    fallbackW = 340
    fallbackH = 120
  } else {
    switch (node.shape) {
      case 'sequence':
        fallbackW = 560
        fallbackH = 320
        break
      case 'class':
      case 'entity':
        fallbackW = 280
        fallbackH = 180
        break
      case 'decision':
        fallbackW = 240
        fallbackH = 140
        break
      case 'startend':
      case 'state':
        fallbackW = 220
        fallbackH = 110
        break
      case 'process':
      case 'usecase':
      case 'actor':
      case 'component':
      case 'database':
      case 'server':
      case 'cloud':
        fallbackW = 260
        fallbackH = 140
        break
      case 'card':
      case undefined:
      default:
        fallbackW = 340
        fallbackH = 150
        break
    }
  }
  return {
    width: explicitW ?? fallbackW,
    height: explicitH ?? fallbackH,
  }
}

function centerInsideFrame(child: CompoundLayoutNodeInput, frame: CompoundLayoutNodeInput): boolean {
  const childBox = defaultNodeBox(child)
  const frameBox = defaultNodeBox(frame)
  const cx = child.x + childBox.width / 2
  const cy = child.y + childBox.height / 2
  return cx >= frame.x && cx <= frame.x + frameBox.width && cy >= frame.y && cy <= frame.y + frameBox.height
}

function createsParentCycle(
  nodeId: string,
  candidateParentId: string,
  parentOf: ReadonlyMap<string, string>,
): boolean {
  let cursor: string | undefined = candidateParentId
  const seen = new Set<string>([nodeId])
  while (cursor !== undefined) {
    if (seen.has(cursor)) return true
    seen.add(cursor)
    cursor = parentOf.get(cursor)
  }
  return false
}

function findFeedbackArcs(
  orderedIds: readonly string[],
  edges: readonly { readonly source: string; readonly target: string }[],
): ReadonlySet<string> {
  const outgoing = new Map<string, string[]>(orderedIds.map(id => [id, []]))
  const inDegree = new Map<string, number>(orderedIds.map(id => [id, 0]))
  for (const edge of edges) {
    if (edge.source === edge.target) continue
    const list = outgoing.get(edge.source)
    if (list === undefined || !inDegree.has(edge.target)) continue
    list.push(edge.target)
    inDegree.set(edge.target, (inDegree.get(edge.target) ?? 0) + 1)
  }

  const feedback = new Set<string>()
  const visited = new Set<string>()
  const active = new Set<string>()
  const visit = (id: string): void => {
    visited.add(id)
    active.add(id)
    for (const target of outgoing.get(id) ?? []) {
      const key = `${id}\u0000${target}`
      if (active.has(target)) {
        feedback.add(key)
        continue
      }
      if (!visited.has(target)) visit(target)
    }
    active.delete(id)
  }

  for (const id of orderedIds) {
    if ((inDegree.get(id) ?? 0) === 0 && !visited.has(id)) visit(id)
  }
  for (const id of orderedIds) {
    if (!visited.has(id)) visit(id)
  }
  return feedback
}

function assignLongestPathRanks(
  ids: readonly string[],
  edges: readonly { readonly source: string; readonly target: string }[],
): Map<string, number> {
  const feedback = findFeedbackArcs(ids, edges)
  const idSet = new Set(ids)
  const predecessors = new Map<string, string[]>(ids.map(id => [id, []]))
  for (const edge of edges) {
    if (edge.source === edge.target) continue
    if (!idSet.has(edge.source) || !idSet.has(edge.target)) continue
    if (feedback.has(`${edge.source}\u0000${edge.target}`)) continue
    predecessors.get(edge.target)?.push(edge.source)
  }

  const ranks = new Map<string, number>()
  const visiting = new Set<string>()
  const resolveRank = (id: string): number => {
    const cached = ranks.get(id)
    if (cached !== undefined) return cached
    if (visiting.has(id)) return 0
    visiting.add(id)
    let rank = 0
    for (const pred of predecessors.get(id) ?? []) {
      rank = Math.max(rank, resolveRank(pred) + 1)
    }
    visiting.delete(id)
    ranks.set(id, rank)
    return rank
  }

  for (const id of ids) resolveRank(id)
  return ranks
}

function resolveLayoutDirection(
  options: CompoundLayoutOptions | undefined,
  nodes: readonly CompoundLayoutNodeInput[],
  frameCount: number,
): 'LR' | 'TB' {
  if (options?.direction === 'TB') return 'TB'
  if (options?.direction === 'LR' || options?.direction === undefined) return 'LR'
  if (frameCount >= 2 || (options.graphType !== undefined && TB_GRAPH_TYPES.has(options.graphType))) {
    return 'TB'
  }
  if (frameCount === 0 && nodes.length >= 2) {
    const verticalCount = nodes.filter(node => node.shape !== undefined && VERTICAL_SHAPES.has(node.shape)).length
    if (verticalCount * 2 >= nodes.length) return 'TB'
  }
  return 'LR'
}

interface SubsetItem {
  readonly id: string
  readonly index: number
  readonly width: number
  readonly height: number
  readonly origX: number
  readonly origY: number
}

interface SubsetPlacement {
  readonly positions: Map<string, { readonly x: number; readonly y: number }>
  readonly width: number
  readonly height: number
}

function reduceRankCrossings(
  ranks: readonly number[],
  buckets: Map<number, SubsetItem[]>,
  neighborsById: ReadonlyMap<string, readonly { readonly neighborId: string; readonly neighborRank: number }[]>,
): void {
  if (ranks.length <= 1) return
  const indexInRank = new Map<string, number>()
  const refreshIndices = (rank: number): void => {
    const list = buckets.get(rank)
    if (list === undefined) return
    list.forEach((item, idx) => { indexInRank.set(item.id, idx) })
  }
  for (const rank of ranks) refreshIndices(rank)

  const reorderRank = (rank: number, targetNeighborRank: number): void => {
    const bucket = buckets.get(rank)
    if (bucket === undefined || bucket.length <= 1) return
    const scored = bucket.map((item, currentIdx) => {
      let sum = 0
      let count = 0
      for (const link of neighborsById.get(item.id) ?? []) {
        if (link.neighborRank !== targetNeighborRank) continue
        const nIdx = indexInRank.get(link.neighborId)
        if (nIdx !== undefined) {
          sum += nIdx
          count += 1
        }
      }
      return { item, currentIdx, score: count > 0 ? sum / count : currentIdx }
    })
    scored.sort((a, b) => a.score - b.score || a.currentIdx - b.currentIdx)
    buckets.set(rank, scored.map(entry => entry.item))
    refreshIndices(rank)
  }

  for (let sweep = 0; sweep < BARYCENTER_SWEEPS; sweep += 1) {
    for (let i = 1; i < ranks.length; i += 1) {
      const r = ranks[i]
      const prev = ranks[i - 1]
      if (r !== undefined && prev !== undefined) reorderRank(r, prev)
    }
    for (let i = ranks.length - 2; i >= 0; i -= 1) {
      const r = ranks[i]
      const next = ranks[i + 1]
      if (r !== undefined && next !== undefined) reorderRank(r, next)
    }
  }
}

function layoutConnectedComponent(
  items: readonly SubsetItem[],
  edges: readonly { readonly source: string; readonly target: string }[],
  axis: 'LR' | 'TB',
  gapX: number,
  gapY: number,
  hints?: ReadonlyMap<string, number>,
): SubsetPlacement {
  const ids = items.map(item => item.id)
  const ranks = assignLongestPathRanks(ids, edges)
  const buckets = new Map<number, SubsetItem[]>()
  for (const item of items) {
    const rank = ranks.get(item.id) ?? 0
    const bucket = buckets.get(rank) ?? []
    bucket.push(item)
    buckets.set(rank, bucket)
  }

  const sortedRanks = [...buckets.keys()].sort((a, b) => a - b)
  for (const rank of sortedRanks) {
    const bucket = buckets.get(rank) ?? []
    bucket.sort((a, b) => {
      const ha = hints?.get(a.id)
      const hb = hints?.get(b.id)
      if (ha !== undefined && hb !== undefined && ha !== hb) return ha - hb
      return axis === 'LR'
        ? a.origY - b.origY || a.origX - b.origX || a.index - b.index
        : a.origX - b.origX || a.origY - b.origY || a.index - b.index
    })
  }

  const undirected = new Map<string, Array<{ readonly neighborId: string; readonly neighborRank: number }>>(
    ids.map(id => [id, []]),
  )
  for (const edge of edges) {
    if (edge.source === edge.target) continue
    const sr = ranks.get(edge.source)
    const tr = ranks.get(edge.target)
    if (sr === undefined || tr === undefined) continue
    undirected.get(edge.source)?.push({ neighborId: edge.target, neighborRank: tr })
    undirected.get(edge.target)?.push({ neighborId: edge.source, neighborRank: sr })
  }
  reduceRankCrossings(sortedRanks, buckets, undirected)

  const primGap = axis === 'LR' ? gapX : gapY
  const secGap = axis === 'LR' ? gapY : gapX
  const rankMeta = sortedRanks.map((rank) => {
    const bucket = buckets.get(rank) ?? []
    let maxPrim = 0
    let sumSec = 0
    for (const [idx, item] of bucket.entries()) {
      const pSize = axis === 'LR' ? item.width : item.height
      const sSize = axis === 'LR' ? item.height : item.width
      if (pSize > maxPrim) maxPrim = pSize
      sumSec += sSize + (idx > 0 ? secGap : 0)
    }
    return { rank, bucket, maxPrim, sumSec }
  })

  const maxSecSpan = Math.max(0, ...rankMeta.map(meta => meta.sumSec))
  const positions = new Map<string, { readonly x: number; readonly y: number }>()
  let primCursor = 0
  let totalWidth = 0
  let totalHeight = 0

  for (const meta of rankMeta) {
    let secCursor = (maxSecSpan - meta.sumSec) / 2
    for (const item of meta.bucket) {
      const x = axis === 'LR' ? Math.round(primCursor) : Math.round(secCursor)
      const y = axis === 'LR' ? Math.round(secCursor) : Math.round(primCursor)
      positions.set(item.id, { x, y })
      totalWidth = Math.max(totalWidth, x + item.width)
      totalHeight = Math.max(totalHeight, y + item.height)
      secCursor += (axis === 'LR' ? item.height : item.width) + secGap
    }
    primCursor += meta.maxPrim + primGap
  }

  return { positions, width: totalWidth, height: totalHeight }
}

function layoutIsolatedGrid(
  items: readonly SubsetItem[],
  gapX: number,
  gapY: number,
  maxCols: number,
  hints?: ReadonlyMap<string, number>,
): SubsetPlacement {
  const firstItem = items[0]
  if (firstItem === undefined) return { positions: new Map(), width: 0, height: 0 }
  const cols = Math.max(1, Math.min(maxCols, items.length))
  const hasOriginDiff = items.some(item => item.origX !== firstItem.origX || item.origY !== firstItem.origY)
  const ordered = [...items].sort((a, b) => {
    const ha = hints?.get(a.id)
    const hb = hints?.get(b.id)
    if (ha !== undefined && hb !== undefined && ha !== hb) return ha - hb
    if (ha !== undefined && hb === undefined) return -1
    if (ha === undefined && hb !== undefined) return 1
    if (hasOriginDiff) return a.origY - b.origY || a.origX - b.origX || a.index - b.index
    return a.index - b.index
  })

  const rows: SubsetItem[][] = []
  for (let i = 0; i < ordered.length; i += cols) {
    rows.push(ordered.slice(i, i + cols))
  }

  const colWidths = Array.from({ length: cols }, () => 0)
  const rowHeights = rows.map(() => 0)
  rows.forEach((row, rIdx) => {
    row.forEach((item, cIdx) => {
      if (item.width > (colWidths[cIdx] ?? 0)) colWidths[cIdx] = item.width
      if (item.height > (rowHeights[rIdx] ?? 0)) rowHeights[rIdx] = item.height
    })
  })

  const colX: number[] = []
  let cx = 0
  for (const w of colWidths) {
    colX.push(cx)
    cx += w + gapX
  }

  const positions = new Map<string, { readonly x: number; readonly y: number }>()
  let cy = 0
  let totalWidth = 0
  let totalHeight = 0
  rows.forEach((row, rIdx) => {
    const rHeight = rowHeights[rIdx] ?? 0
    row.forEach((item, cIdx) => {
      const x = Math.round((colX[cIdx] ?? 0) + ((colWidths[cIdx] ?? item.width) - item.width) / 2)
      const y = Math.round(cy + (rHeight - item.height) / 2)
      positions.set(item.id, { x, y })
      totalWidth = Math.max(totalWidth, x + item.width)
      totalHeight = Math.max(totalHeight, y + item.height)
    })
    cy += rHeight + gapY
  })

  return { positions, width: totalWidth, height: totalHeight }
}

function layoutSubset(
  items: readonly SubsetItem[],
  edges: readonly { readonly source: string; readonly target: string }[],
  axis: 'LR' | 'TB',
  gapX: number,
  gapY: number,
  options?: {
    readonly isolatedCols?: number
    readonly stackIsolatedSide?: 'below' | 'right'
    readonly hints?: ReadonlyMap<string, number>
  },
): SubsetPlacement {
  if (items.length === 0) return { positions: new Map(), width: 0, height: 0 }
  const byId = new Map(items.map(item => [item.id, item]))
  const adj = new Map<string, string[]>(items.map(item => [item.id, []]))
  const validEdges: Array<{ readonly source: string; readonly target: string }> = []
  for (const edge of edges) {
    if (!byId.has(edge.source) || !byId.has(edge.target)) continue
    validEdges.push(edge)
    if (edge.source !== edge.target) {
      adj.get(edge.source)?.push(edge.target)
      adj.get(edge.target)?.push(edge.source)
    }
  }

  const visited = new Set<string>()
  const compOfItem = new Map<string, number>()
  const dagItems: SubsetItem[][] = []
  const dagEdges: Array<{ readonly source: string; readonly target: string }[]> = []
  const isolated: SubsetItem[] = []

  for (const item of items) {
    if (visited.has(item.id)) continue
    if ((adj.get(item.id)?.length ?? 0) === 0) {
      visited.add(item.id)
      isolated.push(item)
      continue
    }
    const compIdx = dagItems.length
    dagItems.push([])
    dagEdges.push([])
    const queue = [item.id]
    let head = 0
    visited.add(item.id)
    compOfItem.set(item.id, compIdx)
    while (head < queue.length) {
      const current = queue[head]
      head += 1
      if (current === undefined) break
      for (const next of adj.get(current) ?? []) {
        if (visited.has(next)) continue
        visited.add(next)
        compOfItem.set(next, compIdx)
        queue.push(next)
      }
    }
  }

  for (const item of items) {
    const compIdx = compOfItem.get(item.id)
    if (compIdx !== undefined) {
      dagItems[compIdx]?.push(item)
    }
  }
  for (const edge of validEdges) {
    const compIdx = compOfItem.get(edge.source)
    if (compIdx !== undefined && compOfItem.get(edge.target) === compIdx) {
      dagEdges[compIdx]?.push(edge)
    }
  }

  const placements: SubsetPlacement[] = dagItems.map((compItems, idx) =>
    layoutConnectedComponent(compItems, dagEdges[idx] ?? [], axis, gapX, gapY, options?.hints),
  )

  const isoCols = options?.isolatedCols
    ?? (isolated.length <= 4 ? isolated.length : Math.min(INNER_TB_MAX_COLS, Math.ceil(Math.sqrt(isolated.length))))
  if (isolated.length > 0) {
    placements.push(layoutIsolatedGrid(isolated, gapX, gapY, isoCols, options?.hints))
  }

  const combined = new Map<string, { readonly x: number; readonly y: number }>()
  let offsetX = 0
  let offsetY = 0
  let totalWidth = 0
  let totalHeight = 0
  const maxWidth = Math.max(0, ...placements.map(part => part.width))
  const maxHeight = Math.max(0, ...placements.map(part => part.height))

  placements.forEach((part, idx) => {
    const isLastIsolatedBeside = options?.stackIsolatedSide === 'right'
      && isolated.length > 0
      && dagItems.length > 0
      && idx === placements.length - 1
    let dx = 0
    let dy = 0
    if (isLastIsolatedBeside) {
      dx = Math.round(totalWidth + COMPONENT_GAP)
      dy = 0
    } else if (axis === 'LR') {
      dx = Math.round((maxWidth - part.width) / 2)
      dy = offsetY
      offsetY += Math.round(part.height + COMPONENT_GAP)
    } else {
      const stackHorizontally = dagItems.length > 1 || isLastIsolatedBeside
      if (stackHorizontally) {
        dx = offsetX
        dy = Math.round((maxHeight - part.height) / 2)
        offsetX += Math.round(part.width + COMPONENT_GAP)
      } else {
        dx = Math.round((maxWidth - part.width) / 2)
        dy = offsetY
        offsetY += Math.round(part.height + COMPONENT_GAP)
      }
    }
    for (const [id, pos] of part.positions) {
      const px = pos.x + dx
      const py = pos.y + dy
      combined.set(id, { x: px, y: py })
      const box = byId.get(id)
      totalWidth = Math.max(totalWidth, px + (box?.width ?? 0))
      totalHeight = Math.max(totalHeight, py + (box?.height ?? 0))
    }
  })

  return { positions: combined, width: totalWidth, height: totalHeight }
}

/**
 * Lay out standalone nodes, nested grouped frames, and their inner members without overlapping bounding boxes.
 * Preserves node identity and returns updated coordinates alongside recomputed frame sizes.
 * @param graph - Input node and edge collections with optional dimensions and `kind === 'frame'`.
 * @param options - Optional layout direction and `graphType` hint (`LR` default for legacy compatibility).
 * @returns Recomputed node positions and frame dimensions matching input node order.
 */
export function layoutCompoundGraph(
  graph: {
    readonly nodes: readonly CompoundLayoutNodeInput[]
    readonly edges: readonly CompoundLayoutEdgeInput[]
  },
  options?: CompoundLayoutOptions,
): CompoundLayoutNodeOutput[] {
  if (graph.nodes.length === 0) return []

  const indexById = new Map(graph.nodes.map((node, index) => [node.id, index]))
  const defaultBoxById = new Map<string, BoxSize>()
  const boxOf = (node: CompoundLayoutNodeInput): BoxSize => defaultBoxById.get(node.id) ?? defaultNodeBox(node)
  const frames: CompoundLayoutNodeInput[] = []
  const frameById = new Map<string, CompoundLayoutNodeInput>()
  for (const node of graph.nodes) {
    defaultBoxById.set(node.id, defaultNodeBox(node))
    if (node.kind === 'frame') {
      frames.push(node)
      frameById.set(node.id, node)
    }
  }
  const direction = resolveLayoutDirection(options, graph.nodes, frames.length)

  const allowGeometricFallback = options?.ignoreGeometricContainment !== true
    && graph.nodes.some(node => node.x !== 0 || node.y !== 0)

  const parentOf = new Map<string, string>()
  for (const node of graph.nodes) {
    if (node.parentId !== undefined && node.parentId !== node.id && frameById.has(node.parentId)) {
      if (!createsParentCycle(node.id, node.parentId, parentOf)) {
        parentOf.set(node.id, node.parentId)
      }
      continue
    }
    if (!allowGeometricFallback) continue
    const nodeBox = boxOf(node)
    const nodeArea = nodeBox.width * nodeBox.height
    const enclosing: Array<{ readonly frame: CompoundLayoutNodeInput; readonly area: number }> = []
    for (const frame of frames) {
      if (frame.id === node.id) continue
      const frameBox = boxOf(frame)
      const frameArea = frameBox.width * frameBox.height
      if (node.kind === 'frame' && frameArea <= nodeArea) continue
      if (centerInsideFrame(node, frame) && !createsParentCycle(node.id, frame.id, parentOf)) {
        enclosing.push({ frame, area: frameArea })
      }
    }
    if (enclosing.length > 0) {
      enclosing.sort((a, b) => a.area - b.area || a.frame.id.localeCompare(b.frame.id))
      const best = enclosing[0]
      if (best !== undefined) parentOf.set(node.id, best.frame.id)
    }
  }

  const childrenByParent = new Map<string | undefined, CompoundLayoutNodeInput[]>()
  for (const node of graph.nodes) {
    const parentId = parentOf.get(node.id)
    let list = childrenByParent.get(parentId)
    if (list === undefined) {
      list = []
      childrenByParent.set(parentId, list)
    }
    list.push(node)
  }

  const depthOf = new Map<string, number>()
  const computeDepth = (id: string): number => {
    const cached = depthOf.get(id)
    if (cached !== undefined) return cached
    const parent = parentOf.get(id)
    const depth = parent === undefined ? 0 : computeDepth(parent) + 1
    depthOf.set(id, depth)
    return depth
  }
  for (const node of graph.nodes) computeDepth(node.id)

  const scopeEdges = new Map<string | undefined, Array<{ readonly source: string; readonly target: string }>>()
  const undirectedAdj = new Map<string, string[]>()
  for (const edge of graph.edges) {
    if (!indexById.has(edge.source) || !indexById.has(edge.target)) continue
    let peerListA = undirectedAdj.get(edge.source)
    if (peerListA === undefined) {
      peerListA = []
      undirectedAdj.set(edge.source, peerListA)
    }
    peerListA.push(edge.target)
    if (edge.target !== edge.source) {
      let peerListB = undirectedAdj.get(edge.target)
      if (peerListB === undefined) {
        peerListB = []
        undirectedAdj.set(edge.target, peerListB)
      }
      peerListB.push(edge.source)
    }

    let a: string | undefined = edge.source
    let b: string | undefined = edge.target
    let da = depthOf.get(a) ?? 0
    let db = depthOf.get(b) ?? 0
    while (da > db && a !== undefined) {
      a = parentOf.get(a)
      da -= 1
    }
    while (db > da && b !== undefined) {
      b = parentOf.get(b)
      db -= 1
    }
    while (a !== undefined && b !== undefined && a !== b) {
      const pa = parentOf.get(a)
      const pb = parentOf.get(b)
      if (pa === pb) {
        let bucket = scopeEdges.get(pa)
        if (bucket === undefined) {
          bucket = []
          scopeEdges.set(pa, bucket)
        }
        bucket.push({ source: a, target: b })
        break
      }
      a = pa
      b = pb
    }
  }

  const topLevelNodes = childrenByParent.get(undefined) ?? []
  const topLevelFrames = topLevelNodes.filter(node => node.kind === 'frame')
  const multiLayerTb = direction === 'TB' && topLevelFrames.length >= 2
  const multiLayerLr = direction === 'LR' && topLevelFrames.length >= 2

  const relativeOffsets = new Map<string, { dx: number; dy: number }>()
  const frameBoxes = new Map<string, BoxSize>()

  const layoutFrameRecursive = (
    frame: CompoundLayoutNodeInput,
    crossHints?: ReadonlyMap<string, number>,
  ): BoxSize => {
    const members = childrenByParent.get(frame.id) ?? []
    if (frame.collapsed === true) {
      for (const member of members) {
        if (member.kind === 'frame') layoutFrameRecursive(member)
        relativeOffsets.set(member.id, {
          dx: Math.round(member.x - frame.x),
          dy: Math.round(member.y - frame.y),
        })
      }
      const collapsedBox = boxOf(frame)
      frameBoxes.set(frame.id, collapsedBox)
      return collapsedBox
    }
    if (members.length === 0) {
      const base = boxOf(frame)
      const size = {
        width: Math.max(FRAME_MIN_WIDTH, Math.round(base.width)),
        height: Math.max(FRAME_MIN_HEIGHT, Math.round(base.height)),
      }
      frameBoxes.set(frame.id, size)
      return size
    }

    const memberSizes = new Map<string, BoxSize>()
    for (const member of members) {
      memberSizes.set(
        member.id,
        member.kind === 'frame' ? layoutFrameRecursive(member, crossHints) : boxOf(member),
      )
    }

    const innerEdges = scopeEdges.get(frame.id) ?? []

    const items: SubsetItem[] = members.map((member) => {
      const box = memberSizes.get(member.id) ?? boxOf(member)
      return {
        id: member.id,
        index: indexById.get(member.id) ?? 0,
        width: box.width,
        height: box.height,
        origX: member.x,
        origY: member.y,
      }
    })

    const innerAxis: 'LR' | 'TB' = multiLayerTb ? 'LR' : multiLayerLr ? 'TB' : direction === 'LR' ? 'LR' : 'TB'
    const placed = layoutSubset(items, innerEdges, innerAxis, INNER_GAP_X, INNER_GAP_Y, {
      isolatedCols: multiLayerLr ? 1 : INNER_TB_MAX_COLS,
      ...(multiLayerTb ? { stackIsolatedSide: 'right' as const } : {}),
      ...(crossHints === undefined ? {} : { hints: crossHints }),
    })

    let maxRight = 0
    let maxBottom = 0
    for (const member of members) {
      const pos = placed.positions.get(member.id) ?? { x: 0, y: 0 }
      const box = memberSizes.get(member.id) ?? boxOf(member)
      const dx = FRAME_PAD_X + pos.x
      const dy = FRAME_PAD_TOP + pos.y
      relativeOffsets.set(member.id, { dx, dy })
      maxRight = Math.max(maxRight, dx + box.width)
      maxBottom = Math.max(maxBottom, dy + box.height)
    }
    const size = {
      width: Math.max(FRAME_MIN_WIDTH, Math.round(maxRight + FRAME_PAD_X)),
      height: Math.max(FRAME_MIN_HEIGHT, Math.round(maxBottom + FRAME_PAD_BOTTOM)),
    }
    frameBoxes.set(frame.id, size)
    return size
  }

  const macroEdges = scopeEdges.get(undefined) ?? []

  if (multiLayerTb) {
    // Refine horizontal alignment inside stacked frames using upstream/downstream neighbors' centers.
    const frameLayerRanks = assignLongestPathRanks(
      topLevelFrames.map(frame => frame.id),
      macroEdges.filter(edge => frameById.has(edge.source) && frameById.has(edge.target)),
    )
    const orderedTopFrames = [...topLevelFrames].sort(
      (a, b) => (frameLayerRanks.get(a.id) ?? 0) - (frameLayerRanks.get(b.id) ?? 0)
        || (indexById.get(a.id) ?? 0) - (indexById.get(b.id) ?? 0),
    )
    const approxCenterX = new Map<string, number>()
    for (const frame of orderedTopFrames) {
      const frameHint = new Map<string, number>()
      const members = childrenByParent.get(frame.id) ?? []
      for (const member of members) {
        const peers = undirectedAdj.get(member.id)
        if (peers === undefined) continue
        let sumX = 0
        let count = 0
        for (const peerId of peers) {
          const px = approxCenterX.get(peerId)
          if (px !== undefined) {
            sumX += px
            count += 1
          }
        }
        if (count > 0) {
          frameHint.set(member.id, sumX / count)
        }
      }
      layoutFrameRecursive(frame, frameHint.size > 0 ? frameHint : undefined)
      for (const member of members) {
        const rel = relativeOffsets.get(member.id)
        const box = frameBoxes.get(member.id) ?? boxOf(member)
        if (rel !== undefined) approxCenterX.set(member.id, rel.dx + box.width / 2)
      }
    }

    let uniformWidth = FRAME_MIN_WIDTH
    for (const frame of topLevelFrames) {
      const box = frameBoxes.get(frame.id)
      if (box !== undefined && box.width > uniformWidth) uniformWidth = box.width
    }
    for (const frame of topLevelFrames) {
      if (frame.collapsed === true) continue
      const box = frameBoxes.get(frame.id)
      if (box === undefined) continue
      const members = childrenByParent.get(frame.id) ?? []
      if (members.length > 0) {
        let minMemberLeft = Number.POSITIVE_INFINITY
        let maxMemberRight = Number.NEGATIVE_INFINITY
        for (const member of members) {
          const rel = relativeOffsets.get(member.id)
          const mBox = frameBoxes.get(member.id) ?? boxOf(member)
          if (rel === undefined) continue
          minMemberLeft = Math.min(minMemberLeft, rel.dx)
          maxMemberRight = Math.max(maxMemberRight, rel.dx + mBox.width)
        }
        const contentWidth = maxMemberRight - minMemberLeft
        const extraShift = Math.round(((uniformWidth - 2 * FRAME_PAD_X) - contentWidth) / 2 - (minMemberLeft - FRAME_PAD_X))
        if (Number.isFinite(extraShift) && extraShift !== 0) {
          for (const member of members) {
            const rel = relativeOffsets.get(member.id)
            if (rel !== undefined) relativeOffsets.set(member.id, { dx: rel.dx + extraShift, dy: rel.dy })
          }
        }
      }
      frameBoxes.set(frame.id, { width: uniformWidth, height: box.height })
    }
  } else {
    for (const topNode of topLevelFrames) {
      layoutFrameRecursive(topNode)
    }
  }

  const macroItems: SubsetItem[] = topLevelNodes.map((node) => {
    const box = frameBoxes.get(node.id) ?? boxOf(node)
    return {
      id: node.id,
      index: indexById.get(node.id) ?? 0,
      width: box.width,
      height: box.height,
      origX: node.x,
      origY: node.y,
    }
  })

  let macroPositions: Map<string, { readonly x: number; readonly y: number }>
  if (multiLayerTb) {
    const frameSet = new Set(topLevelFrames.map(frame => frame.id))
    const frameInputs = macroItems.filter(item => frameSet.has(item.id))
    const standaloneInputs = macroItems.filter(item => !frameSet.has(item.id))
    const frameEdges = macroEdges.filter(edge => frameSet.has(edge.source) && frameSet.has(edge.target))
    macroPositions = layoutSubset(frameInputs, frameEdges, 'TB', MACRO_GAP_X, MACRO_GAP_Y, {
      isolatedCols: 1,
    }).positions

    let maxFrameRight = 0
    for (const frameItem of frameInputs) {
      const pos = macroPositions.get(frameItem.id)
      if (pos !== undefined) maxFrameRight = Math.max(maxFrameRight, pos.x + frameItem.width)
    }
    if (standaloneInputs.length > 0) {
      const sideX = Math.round(maxFrameRight + MACRO_GAP_X)
      const rankedStandalone = standaloneInputs.map((item) => {
        const connectedYs: number[] = []
        for (const edge of macroEdges) {
          const peerId = edge.source === item.id ? edge.target : edge.target === item.id ? edge.source : undefined
          if (peerId === undefined || !frameSet.has(peerId)) continue
          const pos = macroPositions.get(peerId)
          if (pos !== undefined) connectedYs.push(pos.y)
        }
        const preferredY = connectedYs.length > 0 ? Math.min(...connectedYs) : Number.POSITIVE_INFINITY
        return { item, preferredY }
      })
      rankedStandalone.sort(
        (a, b) => a.preferredY - b.preferredY || a.item.origY - b.item.origY || a.item.index - b.item.index,
      )
      let sideCursorY = 0
      for (const { item, preferredY } of rankedStandalone) {
        const y = Number.isFinite(preferredY) ? Math.max(preferredY, sideCursorY) : sideCursorY
        macroPositions.set(item.id, { x: sideX, y: Math.round(y) })
        sideCursorY = Math.round(y + item.height + MACRO_GAP_Y)
      }
    }
  } else {
    macroPositions = layoutSubset(macroItems, macroEdges, direction, MACRO_GAP_X, MACRO_GAP_Y).positions
  }

  let minGlobalX = Number.POSITIVE_INFINITY
  let minGlobalY = Number.POSITIVE_INFINITY
  for (const node of topLevelNodes) {
    const pos = macroPositions.get(node.id)
    if (pos === undefined) continue
    if (pos.x < minGlobalX) minGlobalX = pos.x
    if (pos.y < minGlobalY) minGlobalY = pos.y
  }
  const shiftX = Number.isFinite(minGlobalX) ? ORIGIN_X - minGlobalX : 0
  const shiftY = Number.isFinite(minGlobalY) ? ORIGIN_Y - minGlobalY : 0

  const absolutePositions = new Map<string, { readonly x: number; readonly y: number }>()
  const assignAbsolute = (nodeId: string, originX: number, originY: number): void => {
    absolutePositions.set(nodeId, { x: Math.round(originX), y: Math.round(originY) })
    for (const child of childrenByParent.get(nodeId) ?? []) {
      const rel = relativeOffsets.get(child.id) ?? { dx: FRAME_PAD_X, dy: FRAME_PAD_TOP }
      assignAbsolute(child.id, originX + rel.dx, originY + rel.dy)
    }
  }
  for (const topNode of topLevelNodes) {
    const base = macroPositions.get(topNode.id) ?? { x: Math.round(topNode.x), y: Math.round(topNode.y) }
    assignAbsolute(topNode.id, base.x + shiftX, base.y + shiftY)
  }

  return graph.nodes.map((node) => {
    const abs = absolutePositions.get(node.id) ?? { x: Math.round(node.x), y: Math.round(node.y) }
    const frameSize = node.kind === 'frame' ? frameBoxes.get(node.id) : undefined
    if (frameSize !== undefined) {
      return {
        id: node.id,
        x: abs.x,
        y: abs.y,
        width: frameSize.width,
        height: frameSize.height,
      }
    }
    return {
      id: node.id,
      x: abs.x,
      y: abs.y,
    }
  })
}
