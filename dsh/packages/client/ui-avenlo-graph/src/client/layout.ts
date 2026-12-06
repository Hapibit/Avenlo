/** Deterministic dependency-depth layout with cycle feedback-arc breaking and Frame bounds fitting. */
import { frameMembers, frameRect } from './frames.ts'
import { isFrameNode, type AnyGraphNode, type GraphEdge, type GraphFrameNode } from './graph.ts'

const NODE_WIDTH = 520
const NODE_HEIGHT = 220
const DEFAULT_COLUMN_GAP = 20
const DEFAULT_ROW_GAP = 96
const FRAME_PAD_X = 32
const FRAME_PAD_TOP = 52
const FRAME_PAD_BOTTOM = 32
const MIN_FRAME_WIDTH = 280
const MIN_FRAME_HEIGHT = 180

function measuredWidthOf(node: AnyGraphNode): number {
  const candidate = node.measured?.width ?? node.width
  return typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0 ? candidate : NODE_WIDTH
}

function measuredHeightOf(node: AnyGraphNode): number {
  if (isFrameNode(node)) {
    const rect = frameRect(node)
    return rect.height > 0 ? rect.height : NODE_HEIGHT
  }
  const candidate = node.measured?.height ?? node.height
  return typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0 ? candidate : NODE_HEIGHT
}

/**
 * Identify feedback back-edges in directed cycles via a deterministic forward DFS
 * starting from zero-indegree sources in node appearance order.
 */
function findFeedbackArcs(
  orderedIds: readonly string[],
  outgoing: ReadonlyMap<string, readonly string[]>,
  indegree: ReadonlyMap<string, number>,
): ReadonlySet<string> {
  const feedback = new Set<string>()
  const visited = new Set<string>()
  const active = new Set<string>()

  const visit = (id: string): void => {
    visited.add(id)
    active.add(id)
    for (const target of outgoing.get(id) ?? []) {
      const key = `${id}\u0000${target}`
      if (id === target || active.has(target)) {
        feedback.add(key)
        continue
      }
      if (!visited.has(target)) {
        visit(target)
      }
    }
    active.delete(id)
  }

  for (const id of orderedIds) {
    if ((indegree.get(id) ?? 0) === 0 && !visited.has(id)) {
      visit(id)
    }
  }
  for (const id of orderedIds) {
    if (!visited.has(id)) {
      visit(id)
    }
  }
  return feedback
}

/**
 * Lay out a graph left-to-right by dependency depth, breaking directed cycles cleanly,
 * spacing nodes within each column by their measured heights to prevent card overlap,
 * and updating non-empty Frame bounding boxes around their member nodes.
 * @param nodes - Graph nodes to position; the input array and elements are not mutated.
 * @param edges - Directed source-to-target edges; unknown endpoints and duplicates are ignored.
 * @param options - Optional horizontal and vertical spacing overrides.
 * @returns New nodes array with updated positions and fitted Frame bounds.
 */
export function layoutGraph(
  nodes: AnyGraphNode[],
  edges: GraphEdge[],
  options?: { columnGap?: number; rowGap?: number },
): AnyGraphNode[] {
  const columnGap = options?.columnGap ?? DEFAULT_COLUMN_GAP
  const rowGap = options?.rowGap ?? DEFAULT_ROW_GAP
  const layoutable = nodes.filter(node => !isFrameNode(node))
  const frames = nodes.filter(isFrameNode)

  // Capture each frame's pre-layout member IDs before moving cards.
  const frameMemberIds = new Map<string, readonly string[]>()
  for (const frame of frames) {
    const members = frameMembers(frame, nodes).map(member => member.id)
    if (members.length > 0) {
      frameMemberIds.set(frame.id, members)
    }
  }

  const orderedIds = layoutable.map(node => node.id)
  const ids = new Set(orderedIds)
  const outgoing = new Map<string, string[]>()
  const indegree = new Map<string, number>()
  const uniqueEdges: Array<{ readonly source: string; readonly target: string; readonly key: string }> = []
  const seenEdges = new Set<string>()

  for (const edge of edges) {
    if (!ids.has(edge.source) || !ids.has(edge.target)) continue
    const key = `${edge.source}\u0000${edge.target}`
    if (seenEdges.has(key)) continue
    seenEdges.add(key)
    uniqueEdges.push({ source: edge.source, target: edge.target, key })
    if (edge.source !== edge.target) {
      const list = outgoing.get(edge.source)
      if (list === undefined) outgoing.set(edge.source, [edge.target])
      else list.push(edge.target)
      indegree.set(edge.target, (indegree.get(edge.target) ?? 0) + 1)
    }
  }

  const feedbackArcs = findFeedbackArcs(orderedIds, outgoing, indegree)
  const predecessors = new Map<string, string[]>()
  for (const edge of uniqueEdges) {
    if (edge.source === edge.target || feedbackArcs.has(edge.key)) continue
    const list = predecessors.get(edge.target)
    if (list === undefined) predecessors.set(edge.target, [edge.source])
    else list.push(edge.source)
  }

  const columnById = new Map<string, number>()
  const visiting = new Set<string>()
  const resolveColumn = (id: string): number => {
    const known = columnById.get(id)
    if (known !== undefined) return known
    if (visiting.has(id)) return 0
    visiting.add(id)
    let column = 0
    for (const predecessor of predecessors.get(id) ?? []) {
      column = Math.max(column, resolveColumn(predecessor) + 1)
    }
    visiting.delete(id)
    columnById.set(id, column)
    return column
  }

  for (const node of layoutable) resolveColumn(node.id)

  const columns = new Map<number, AnyGraphNode[]>()
  let maxColumn = 0
  for (const node of layoutable) {
    const column = columnById.get(node.id) ?? 0
    maxColumn = Math.max(maxColumn, column)
    const bucket = columns.get(column)
    if (bucket === undefined) columns.set(column, [node])
    else bucket.push(node)
  }

  const columnHeights = new Map<number, number>()
  const columnWidths = new Map<number, number>()
  let maxColumnHeight = 0
  for (let col = 0; col <= maxColumn; col += 1) {
    const bucket = columns.get(col) ?? []
    const width = bucket.length === 0
      ? NODE_WIDTH
      : Math.max(...bucket.map(measuredWidthOf))
    const height = bucket.reduce((sum, node) => sum + measuredHeightOf(node), 0)
      + Math.max(0, bucket.length - 1) * rowGap
    columnWidths.set(col, width)
    columnHeights.set(col, height)
    maxColumnHeight = Math.max(maxColumnHeight, height)
  }

  const columnOffsets = new Map<number, number>()
  let currentX = 0
  for (let col = 0; col <= maxColumn; col += 1) {
    columnOffsets.set(col, currentX)
    currentX += (columnWidths.get(col) ?? NODE_WIDTH) + columnGap
  }

  const positions = new Map<string, { x: number; y: number }>()
  for (const [column, bucket] of columns) {
    const colHeight = columnHeights.get(column) ?? 0
    const x = columnOffsets.get(column) ?? 0
    let y = (maxColumnHeight - colHeight) / 2
    for (const node of bucket) {
      positions.set(node.id, { x, y })
      y += measuredHeightOf(node) + rowGap
    }
  }

  const updatedById = new Map<string, AnyGraphNode>()
  for (const node of layoutable) {
    updatedById.set(node.id, {
      ...node,
      position: positions.get(node.id) ?? { ...node.position },
    })
  }

  // Fit frames inner-first (ascending area) so outer frames wrap already-updated nested frames.
  const framesByArea = [...frames].sort((left, right) => {
    const leftRect = frameRect(left)
    const rightRect = frameRect(right)
    return leftRect.width * leftRect.height - rightRect.width * rightRect.height
  })

  for (const frame of framesByArea) {
    const memberIds = frameMemberIds.get(frame.id)
    if (memberIds === undefined || memberIds.length === 0) {
      updatedById.set(frame.id, frame)
      continue
    }
    let minX = Number.POSITIVE_INFINITY
    let minY = Number.POSITIVE_INFINITY
    let maxX = Number.NEGATIVE_INFINITY
    let maxY = Number.NEGATIVE_INFINITY
    for (const memberId of memberIds) {
      const member = updatedById.get(memberId)
      if (member === undefined) continue
      const width = isFrameNode(member)
        ? frameRect(member).width
        : measuredWidthOf(member)
      const height = isFrameNode(member)
        ? frameRect(member).height
        : measuredHeightOf(member)
      minX = Math.min(minX, member.position.x)
      minY = Math.min(minY, member.position.y)
      maxX = Math.max(maxX, member.position.x + width)
      maxY = Math.max(maxY, member.position.y + height)
    }
    if (!Number.isFinite(minX) || !Number.isFinite(minY)) {
      updatedById.set(frame.id, frame)
      continue
    }
    const nextX = minX - FRAME_PAD_X
    const nextY = minY - FRAME_PAD_TOP
    const nextWidth = Math.max(MIN_FRAME_WIDTH, maxX - minX + FRAME_PAD_X * 2)
    const nextHeight = Math.max(MIN_FRAME_HEIGHT, maxY - minY + FRAME_PAD_TOP + FRAME_PAD_BOTTOM)
    const updatedFrame: GraphFrameNode = {
      ...frame,
      position: { x: nextX, y: nextY },
      width: nextWidth,
      height: nextHeight,
      ...(frame.measured === undefined || frame.data.collapsed === true
        ? {}
        : { measured: { width: nextWidth, height: nextHeight } }),
    }
    updatedById.set(frame.id, updatedFrame)
  }

  return nodes.map(node => updatedById.get(node.id) ?? node)
}
