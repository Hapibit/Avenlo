/**
 * Multi-column topological layout and in-place capsule folding for the
 * real-time Execution Graph.
 *
 * Folding is strictly an in-place view projection over the already-positioned
 * layout: collapsing or expanding dense tool rows (`>= 3` tools under one
 * assistant) hides those tool cards and places a `fold:<assistantId>` capsule
 * directly at their row anchor without shifting any other node's coordinates
 * or changing the canvas viewport size.
 */
import type {
  ExecutionGraphEdge,
  ExecutionGraphModel,
  ExecutionGraphNode,
  ExecutionToolNode,
} from './execution-graph-model.ts'

/** Execution graph node paired with its computed topological rank, column, row, and canvas box. */
export interface PositionedExecutionNode {
  readonly id: string
  readonly node: ExecutionGraphNode
  readonly rank: number
  readonly column: number
  readonly row: number
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/** Unfolded execution graph geometry with positioned nodes, valid edges, id lookup map, and canvas bounds. */
export interface ExecutionGraphLayout {
  readonly nodes: readonly PositionedExecutionNode[]
  readonly edges: readonly ExecutionGraphEdge[]
  readonly nodesById: ReadonlyMap<string, PositionedExecutionNode>
  readonly width: number
  readonly height: number
}

/** In-place summary capsule replacing a collapsed row of dense tool calls under one assistant step. */
export interface ExecutionFoldCapsuleNode {
  readonly id: string
  readonly kind: 'fold_capsule'
  readonly assistantId: string
  readonly nextAssistantId: string | undefined
  readonly hiddenToolIds: readonly string[]
  readonly toolCount: number
  readonly runningCount: number
  readonly errorCount: number
  readonly doneCount: number
  readonly totalDurationMs: number
  readonly column: number
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/** Folded view projection over an {@link ExecutionGraphLayout} with visible nodes, capsules, and remapped edges. */
export interface FoldedExecutionGraphView {
  readonly visibleNodes: readonly PositionedExecutionNode[]
  readonly capsules: readonly ExecutionFoldCapsuleNode[]
  readonly hiddenIds: ReadonlySet<string>
  readonly visibleEdges: readonly ExecutionGraphEdge[]
  readonly foldableAssistantIds: readonly string[]
  readonly width: number
  readonly height: number
}

/** Minimal bounding box for SVG causal edge geometry. */
export interface ExecutionBoxRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly column?: number
}

/**
 * Compute a smooth cubic Bézier SVG path connecting two positioned execution boxes.
 * Same-column edges flow top-to-bottom; cross-column wraps connect right-to-left.
 */
export function buildExecutionEdgePath(source: ExecutionBoxRect, target: ExecutionBoxRect): string {
  const sameColumn = source.column === undefined || target.column === undefined || source.column === target.column
  if (sameColumn) {
    const sx = source.x + source.width / 2
    const sy = source.y + source.height
    const tx = target.x + target.width / 2
    const ty = target.y
    const midY = sy + (ty - sy) * 0.5
    return `M ${sx} ${sy} C ${sx} ${midY}, ${tx} ${midY}, ${tx} ${ty}`
  }
  const sx = source.x + source.width
  const sy = source.y + source.height / 2
  const tx = target.x
  const ty = target.y + target.height / 2
  const midX = sx + (tx - sx) * 0.5
  return `M ${sx} ${sy} C ${midX} ${sy}, ${midX} ${ty}, ${tx} ${ty}`
}

/** Fixed node dimensions and 10-step column wrapping geometry. */
export const EXECUTION_NODE_WIDTH = 228
export const EXECUTION_NODE_HEIGHT = 68
export const EXECUTION_FOLDABLE_NODE_HEIGHT = 104
export const EXECUTION_ROWS_PER_COLUMN = 10
export const EXECUTION_ROW_GAP = 40
export const EXECUTION_COLUMN_GAP = 56
export const EXECUTION_SIBLING_GAP = 20
export const EXECUTION_CANVAS_PAD = 20
/** Minimum tool calls under one assistant step required to emit a fold capsule. */
export const FOLD_CAPSULE_MIN_TOOLS = 3

/** Longest-path rank over causal edges so parallel tool calls share one row and fan-in ranks below them. */
function computeLongestPathRanks(
  nodes: readonly ExecutionGraphNode[],
  edges: readonly ExecutionGraphEdge[],
): ReadonlyMap<string, number> {
  const ids = new Set(nodes.map(node => node.id))
  const outgoing = new Map<string, string[]>()
  const indegree = new Map<string, number>(nodes.map(node => [node.id, 0]))
  for (const edge of edges) {
    if (!ids.has(edge.source) || !ids.has(edge.target)) continue
    const list = outgoing.get(edge.source)
    if (list === undefined) outgoing.set(edge.source, [edge.target])
    else list.push(edge.target)
    indegree.set(edge.target, (indegree.get(edge.target) ?? 0) + 1)
  }

  const rank = new Map<string, number>(nodes.map(node => [node.id, 0]))
  const pending = new Map(indegree)
  const queue: string[] = []
  for (const [id, degree] of pending) {
    if (degree === 0) queue.push(id)
  }

  for (let head = 0; head < queue.length; head += 1) {
    const current = queue[head]
    if (current === undefined) continue
    const currentRank = rank.get(current) ?? 0
    for (const target of outgoing.get(current) ?? []) {
      const nextRank = Math.max(rank.get(target) ?? 0, currentRank + 1)
      rank.set(target, nextRank)
      const remaining = (pending.get(target) ?? 0) - 1
      pending.set(target, remaining)
      if (remaining === 0) queue.push(target)
    }
  }
  return rank
}

/**
 * Lay out the unfolded execution graph:
 * - Parallel sibling tool calls share one horizontal row (`y` equal, spread across `x`).
 * - After every 10 ranks (`EXECUTION_ROWS_PER_COLUMN`), flow wraps into a new column block to the right.
 * @param graph - Folded execution graph model to position.
 * @returns Positioned nodes, valid edges, lookup map, and canvas dimensions.
 */
export function layoutExecutionGraph(graph: ExecutionGraphModel): ExecutionGraphLayout {
  if (graph.nodes.length === 0) {
    return { nodes: [], edges: [], nodesById: new Map(), width: 0, height: 0 }
  }

  const foldableIds = new Set(listFoldableAssistantIds(graph))
  const heightOfNode = (node: ExecutionGraphNode): number => (
    node.kind === 'assistant' && foldableIds.has(node.id)
      ? EXECUTION_FOLDABLE_NODE_HEIGHT
      : EXECUTION_NODE_HEIGHT
  )

  const rankById = computeLongestPathRanks(graph.nodes, graph.edges)
  const rowsByRank = new Map<number, ExecutionGraphNode[]>()
  for (const node of graph.nodes) {
    const nodeRank = rankById.get(node.id) ?? 0
    const bucket = rowsByRank.get(nodeRank)
    if (bucket === undefined) rowsByRank.set(nodeRank, [node])
    else bucket.push(node)
  }

  const rowWidth = (members: readonly ExecutionGraphNode[]): number => (
    members.length * EXECUTION_NODE_WIDTH + Math.max(0, members.length - 1) * EXECUTION_SIBLING_GAP
  )

  const maxRowWidth = Math.max(...[...rowsByRank.values()].map(rowWidth))
  const columnStride = maxRowWidth + EXECUTION_COLUMN_GAP

  const positioned: PositionedExecutionNode[] = []
  const nodesById = new Map<string, PositionedExecutionNode>()
  const columnCursorY = new Map<number, number>()
  let maxX = 0
  let maxY = 0

  const orderedRanks = [...rowsByRank.keys()].sort((left, right) => left - right)
  for (const nodeRank of orderedRanks) {
    const members = rowsByRank.get(nodeRank)
    if (members === undefined) continue
    const column = Math.floor(nodeRank / EXECUTION_ROWS_PER_COLUMN)
    const row = nodeRank % EXECUTION_ROWS_PER_COLUMN
    const y = columnCursorY.get(column) ?? EXECUTION_CANVAS_PAD
    const ordered = [...members].sort((left, right) => left.seq - right.seq || left.id.localeCompare(right.id))
    const widthOfRow = rowWidth(ordered)
    const rowMaxHeight = Math.max(...ordered.map(heightOfNode))
    const blockCenterX = EXECUTION_CANVAS_PAD + column * columnStride + maxRowWidth / 2
    let cursorX = blockCenterX - widthOfRow / 2

    for (const node of ordered) {
      const nodeHeight = heightOfNode(node)
      const entry: PositionedExecutionNode = {
        id: node.id,
        node,
        rank: nodeRank,
        column,
        row,
        x: Math.round(cursorX),
        y: Math.round(y),
        width: EXECUTION_NODE_WIDTH,
        height: nodeHeight,
      }
      positioned.push(entry)
      nodesById.set(entry.id, entry)
      maxX = Math.max(maxX, entry.x + entry.width)
      maxY = Math.max(maxY, entry.y + entry.height)
      cursorX += EXECUTION_NODE_WIDTH + EXECUTION_SIBLING_GAP
    }
    columnCursorY.set(column, y + rowMaxHeight + EXECUTION_ROW_GAP)
  }

  const validEdges = graph.edges.filter(edge => nodesById.has(edge.source) && nodesById.has(edge.target))
  return {
    nodes: positioned,
    edges: validEdges,
    nodesById,
    width: maxX + EXECUTION_CANVAS_PAD,
    height: maxY + EXECUTION_CANVAS_PAD,
  }
}

/** Map each assistant node id to the child tool nodes triggered by it (in timeline order). */
export function assistantToolSegments(
  graph: ExecutionGraphModel,
): ReadonlyMap<string, readonly ExecutionToolNode[]> {
  const byAssistant = new Map<string, ExecutionToolNode[]>()
  for (const node of graph.nodes) {
    if (node.kind !== 'tool' || node.assistantId === undefined) continue
    const list = byAssistant.get(node.assistantId)
    if (list === undefined) byAssistant.set(node.assistantId, [node])
    else list.push(node)
  }
  return byAssistant
}

/**
 * Return assistant ids that own at least {@link FOLD_CAPSULE_MIN_TOOLS} tool calls.
 * @param graph - Execution graph model to inspect.
 * @returns Ordered assistant node ids eligible for capsule folding.
 */
export function listFoldableAssistantIds(graph: ExecutionGraphModel): readonly string[] {
  const segments = assistantToolSegments(graph)
  const ids: string[] = []
  for (const [assistantId, tools] of segments) {
    if (tools.length >= FOLD_CAPSULE_MIN_TOOLS) ids.push(assistantId)
  }
  return ids
}

/**
 * In-place capsule folding transform (never relayouts or shifts any surviving node's
 * coordinates or the canvas viewport size).
 * @param graph - Source execution graph model.
 * @param layout - Precomputed unfolded layout to project without shifting coordinates.
 * @param collapsedAssistantIds - Set of foldable assistant ids currently collapsed.
 * @returns Folded view containing visible nodes, summary capsules, hidden ids, and remapped edges.
 */
export function foldExecutionCapsuleView(
  graph: ExecutionGraphModel,
  layout: ExecutionGraphLayout,
  collapsedAssistantIds: ReadonlySet<string>,
): FoldedExecutionGraphView {
  const segments = assistantToolSegments(graph)
  const foldableAssistantIds = listFoldableAssistantIds(graph)
  const assistantOrder = graph.nodes.filter(node => node.kind === 'assistant').map(node => node.id)

  const hiddenIds = new Set<string>()
  const capsules: ExecutionFoldCapsuleNode[] = []
  const capsuleByHiddenTool = new Map<string, string>()

  for (const assistantId of foldableAssistantIds) {
    if (!collapsedAssistantIds.has(assistantId)) continue
    const tools = segments.get(assistantId)
    if (tools === undefined || tools.length < FOLD_CAPSULE_MIN_TOOLS) continue
    const toolPositions = tools
      .map(tool => layout.nodesById.get(tool.id))
      .filter((pos): pos is PositionedExecutionNode => pos !== undefined)
    const firstToolPos = toolPositions[0]
    if (firstToolPos === undefined) continue

    const minToolX = Math.min(...toolPositions.map(pos => pos.x))
    const maxToolRight = Math.max(...toolPositions.map(pos => pos.x + pos.width))
    const capsuleX = Math.round((minToolX + maxToolRight - EXECUTION_NODE_WIDTH) / 2)

    const capsuleId = `fold:${assistantId}`
    let runningCount = 0
    let errorCount = 0
    let doneCount = 0
    let totalDurationMs = 0
    const hiddenToolIds: string[] = []

    for (const tool of tools) {
      hiddenIds.add(tool.id)
      hiddenToolIds.push(tool.id)
      capsuleByHiddenTool.set(tool.id, capsuleId)
      if (tool.status === 'running') runningCount += 1
      else if (tool.status === 'error') errorCount += 1
      else doneCount += 1
      if (tool.durationMs !== null) totalDurationMs += tool.durationMs
    }

    const posIndex = assistantOrder.indexOf(assistantId)
    const nextAssistantId = posIndex >= 0 ? assistantOrder[posIndex + 1] : undefined
    capsules.push({
      id: capsuleId,
      kind: 'fold_capsule',
      assistantId,
      nextAssistantId,
      hiddenToolIds,
      toolCount: tools.length,
      runningCount,
      errorCount,
      doneCount,
      totalDurationMs,
      column: firstToolPos.column,
      x: capsuleX,
      y: firstToolPos.y,
      width: EXECUTION_NODE_WIDTH,
      height: EXECUTION_NODE_HEIGHT,
    })
  }

  const visibleNodes = layout.nodes.filter(entry => !hiddenIds.has(entry.id))
  const visibleEdges: ExecutionGraphEdge[] = []
  const emittedEdges = new Set<string>()

  const pushVisibleEdge = (kind: ExecutionGraphEdge['kind'], source: string, target: string): void => {
    if (source === target) return
    const key = `${kind}:${source}->${target}`
    if (emittedEdges.has(key)) return
    emittedEdges.add(key)
    visibleEdges.push({ id: key, kind, source, target })
  }

  for (const edge of layout.edges) {
    const sourceHidden = hiddenIds.has(edge.source)
    const targetHidden = hiddenIds.has(edge.target)
    if (!sourceHidden && !targetHidden) {
      pushVisibleEdge(edge.kind, edge.source, edge.target)
      continue
    }
    const remappedSource = sourceHidden ? capsuleByHiddenTool.get(edge.source) : edge.source
    const remappedTarget = targetHidden ? capsuleByHiddenTool.get(edge.target) : edge.target
    if (remappedSource !== undefined && remappedTarget !== undefined && remappedSource !== remappedTarget) {
      pushVisibleEdge('capsule', remappedSource, remappedTarget)
    }
  }

  return {
    visibleNodes,
    capsules,
    hiddenIds,
    visibleEdges,
    foldableAssistantIds,
    width: layout.width,
    height: layout.height,
  }
}
