/** 增量图补丁引擎：在保留未修改节点、坐标、附件与扩展字段的前提下校验并应用结构化补丁。 */
import { defaultNodeBox } from './compound-layout.ts'
import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import { prepareGraphObjectWrite, type GraphRecord } from './graph-file.ts'
import type { GraphType } from './selection-types.ts'
import { addToSetBucket, isRecord } from './shared.ts'

/** 单次 `avenlo_graph_patch` 调用允许的最大补丁操作条数。 */
export const MAX_GRAPH_PATCH_OPS = 100

/** 支持的结构化图增量补丁操作联合类型。 */
export type GraphPatchOp =
  | { readonly op: 'add_node'; readonly node: Readonly<Record<string, unknown>> }
  | { readonly op: 'update_node'; readonly id: string; readonly patch: Readonly<Record<string, unknown>> }
  | { readonly op: 'remove_node'; readonly id: string }
  | { readonly op: 'add_edge'; readonly edge: Readonly<Record<string, unknown>> }
  | { readonly op: 'update_edge'; readonly id: string; readonly patch: Readonly<Record<string, unknown>> }
  | { readonly op: 'remove_edge'; readonly id: string }
  | {
    readonly op: 'set_meta'
    readonly name?: string | null
    readonly graphType?: GraphType | null
    readonly parentGraph?: string | null
    readonly parentNodeId?: string | null
  }

/** 增量补丁执行结果。 */
export interface GraphPatchResult {
  readonly graph: GraphRecord
  readonly text: string
  readonly appliedCount: number
  readonly prunedEdgeCount: number
}

const UNSAFE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])
const META_KEYS = ['name', 'graphType', 'parentGraph', 'parentNodeId'] as const
const PATCH_FRAME_PAD_X = 44
const PATCH_FRAME_PAD_TOP = 76
const PATCH_FRAME_PAD_BOTTOM = 44
const PATCH_INNER_GAP_X = 68
const PATCH_INNER_GAP_Y = 56
const PATCH_MACRO_GAP_X = 96
const PATCH_MACRO_GAP_Y = 76
const PATCH_COLLAPSED_RESERVE_WIDTH = 520
const PATCH_COLLAPSED_RESERVE_HEIGHT = 240

interface LayoutBox {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

function isFiniteCoord(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function boxesOverlap(a: LayoutBox, b: LayoutBox, padding: number): boolean {
  return a.x < b.x + b.width + padding
    && a.x + a.width + padding > b.x
    && a.y < b.y + b.height + padding
    && a.y + a.height + padding > b.y
}

function overlapsAny(candidate: LayoutBox, obstacles: readonly LayoutBox[], padding: number): boolean {
  return obstacles.some(obstacle => boxesOverlap(candidate, obstacle, padding))
}

function resolveNodeReserveSize(
  node: Readonly<Record<string, unknown>>,
  newChildCount: number,
): { readonly width: number; readonly height: number } {
  const width = isFiniteCoord(node.width) && node.width > 0 ? node.width : undefined
  const height = isFiniteCoord(node.height) && node.height > 0 ? node.height : undefined
  const kind = typeof node.kind === 'string' ? node.kind : undefined
  const shape = typeof node.shape === 'string' ? node.shape : undefined
  const collapsed = typeof node.collapsed === 'boolean' ? node.collapsed : undefined
  if (kind === 'frame' && collapsed === true) {
    return {
      width: Math.max(width ?? PATCH_COLLAPSED_RESERVE_WIDTH, 360),
      height: Math.max(height ?? PATCH_COLLAPSED_RESERVE_HEIGHT, 200),
    }
  }
  const base = defaultNodeBox({
    ...(kind === undefined ? {} : { kind }),
    ...(shape === undefined ? {} : { shape }),
    ...(width === undefined ? {} : { width }),
    ...(height === undefined ? {} : { height }),
    ...(collapsed === undefined ? {} : { collapsed }),
  })
  if (kind === 'frame' && newChildCount > 0 && (node.x === undefined || node.y === undefined)) {
    const cols = Math.min(3, newChildCount)
    const rows = Math.ceil(newChildCount / 3)
    const estWidth = PATCH_FRAME_PAD_X * 2 + cols * 340 + Math.max(0, cols - 1) * PATCH_INNER_GAP_X
    const estHeight = PATCH_FRAME_PAD_TOP + PATCH_FRAME_PAD_BOTTOM + rows * 150 + Math.max(0, rows - 1) * PATCH_INNER_GAP_Y
    return { width: Math.max(base.width, estWidth), height: Math.max(base.height, estHeight) }
  }
  return base
}

function findNonOverlappingSlot(
  candidates: ReadonlyArray<{ readonly x: number; readonly y: number }>,
  width: number,
  height: number,
  obstacles: readonly LayoutBox[],
  padding: number,
): { readonly x: number; readonly y: number } | undefined {
  for (const cand of candidates) {
    if (!overlapsAny({ x: cand.x, y: cand.y, width, height }, obstacles, padding)) {
      return cand
    }
  }
  return undefined
}

function pickLocalFramePosition(
  node: Readonly<Record<string, unknown>>,
  size: { readonly width: number; readonly height: number },
  parentBox: LayoutBox,
  parentCollapsed: boolean,
  siblingBoxes: readonly LayoutBox[],
  connectedPeerBoxes: ReadonlyArray<{ readonly box: LayoutBox; readonly outgoing: boolean }>,
  wantX: boolean,
  wantY: boolean,
): { readonly x: number; readonly y: number } {
  const fixedX = isFiniteCoord(node.x) ? node.x : 0
  const fixedY = isFiniteCoord(node.y) ? node.y : 0
  const anchorX = Math.round(parentBox.x + PATCH_FRAME_PAD_X)
  const anchorY = Math.round(parentBox.y + PATCH_FRAME_PAD_TOP)
  const maxRowWidth = parentCollapsed
    ? Math.max(parentBox.width - PATCH_FRAME_PAD_X * 2, size.width)
    : Math.max(parentBox.width - PATCH_FRAME_PAD_X * 2, 340 * 3 + PATCH_INNER_GAP_X * 2)
  const stepX = size.width + PATCH_INNER_GAP_X
  const stepY = size.height + PATCH_INNER_GAP_Y

  if (parentCollapsed) {
    const padX = Math.min(24, Math.max(8, Math.floor(parentBox.width * 0.1)))
    const padY = Math.min(24, Math.max(8, Math.floor(parentBox.height * 0.1)))
    const innerW = Math.max(1, parentBox.width - padX * 2)
    const innerH = Math.max(1, parentBox.height - padY * 2)
    const idx = siblingBoxes.length + 1
    const offsetX = Math.round(parentBox.x + padX + ((idx * 23) % innerW))
    const offsetY = Math.round(parentBox.y + padY + ((idx * 17) % innerH))
    return {
      x: wantX ? Math.min(parentBox.x + parentBox.width - padX, Math.max(parentBox.x + padX, offsetX)) : fixedX,
      y: wantY ? Math.min(parentBox.y + parentBox.height - padY, Math.max(parentBox.y + padY, offsetY)) : fixedY,
    }
  }
  if (wantX && wantY) {
    const candidates: Array<{ readonly x: number; readonly y: number }> = []
    for (const { box: peer, outgoing } of connectedPeerBoxes) {
      if (outgoing) {
        const rx = Math.round(peer.x + peer.width + PATCH_INNER_GAP_X)
        if (rx + size.width <= anchorX + maxRowWidth) candidates.push({ x: rx, y: Math.round(peer.y) })
        candidates.push({ x: Math.round(peer.x), y: Math.round(peer.y + peer.height + PATCH_INNER_GAP_Y) })
      } else {
        const lx = Math.round(peer.x - size.width - PATCH_INNER_GAP_X)
        if (lx >= anchorX) candidates.push({ x: lx, y: Math.round(peer.y) })
        const ay = Math.round(peer.y - size.height - PATCH_INNER_GAP_Y)
        if (ay >= anchorY) candidates.push({ x: Math.round(peer.x), y: ay })
      }
    }
    if (siblingBoxes.length === 0) {
      candidates.push({ x: anchorX, y: anchorY })
    } else {
      let lastRowY = siblingBoxes[0]?.y ?? anchorY
      let maxSibBottom = anchorY
      for (const sb of siblingBoxes) {
        if (sb.y > lastRowY) lastRowY = sb.y
        if (sb.y + sb.height > maxSibBottom) maxSibBottom = sb.y + sb.height
      }
      let lastRowRight = anchorX - PATCH_INNER_GAP_X
      for (const sb of siblingBoxes) {
        if (Math.abs(sb.y - lastRowY) <= 40 && sb.x + sb.width > lastRowRight) {
          lastRowRight = sb.x + sb.width
        }
      }
      const nextRightX = Math.round(lastRowRight + PATCH_INNER_GAP_X)
      if (nextRightX + size.width <= anchorX + maxRowWidth) {
        candidates.push({ x: nextRightX, y: Math.round(lastRowY) })
      }
      candidates.push({ x: anchorX, y: Math.round(maxSibBottom + PATCH_INNER_GAP_Y) })
    }
    const cols = Math.max(1, Math.floor((maxRowWidth + PATCH_INNER_GAP_X) / Math.max(1, stepX)))
    for (let row = 0; row < siblingBoxes.length + 4; row += 1) {
      for (let col = 0; col < cols; col += 1) {
        candidates.push({ x: Math.round(anchorX + col * stepX), y: Math.round(anchorY + row * stepY) })
      }
    }
    return findNonOverlappingSlot(candidates, size.width, size.height, siblingBoxes, 16)
      ?? { x: anchorX, y: anchorY }
  }

  const axisCandidates: Array<{ readonly x: number; readonly y: number }> = []
  for (let i = 0; i < siblingBoxes.length + 8; i += 1) {
    axisCandidates.push({
      x: wantX ? Math.round(anchorX + i * stepX) : fixedX,
      y: wantY ? Math.round(anchorY + i * stepY) : fixedY,
    })
  }
  return findNonOverlappingSlot(axisCandidates, size.width, size.height, siblingBoxes, 16)
    ?? { x: wantX ? anchorX : fixedX, y: wantY ? anchorY : fixedY }
}

function pickLocalTopLevelPosition(
  node: Readonly<Record<string, unknown>>,
  size: { readonly width: number; readonly height: number },
  obstacles: readonly LayoutBox[],
  connectedPeerBoxes: ReadonlyArray<{ readonly box: LayoutBox; readonly outgoing: boolean }>,
  wantX: boolean,
  wantY: boolean,
): { readonly x: number; readonly y: number } {
  const fixedX = isFiniteCoord(node.x) ? node.x : 0
  const fixedY = isFiniteCoord(node.y) ? node.y : 0
  let minX = 0
  let minY = 0
  let maxX = 0
  let maxY = 0
  if (obstacles.length > 0) {
    minX = Number.POSITIVE_INFINITY
    minY = Number.POSITIVE_INFINITY
    maxX = Number.NEGATIVE_INFINITY
    maxY = Number.NEGATIVE_INFINITY
    for (const box of obstacles) {
      if (box.x < minX) minX = box.x
      if (box.y < minY) minY = box.y
      if (box.x + box.width > maxX) maxX = box.x + box.width
      if (box.y + box.height > maxY) maxY = box.y + box.height
    }
  }
  const strideX = Math.max(size.width + 80, 420)
  const strideY = Math.max(size.height + 70, 220)

  if (wantX && wantY) {
    const candidates: Array<{ readonly x: number; readonly y: number }> = []
    for (const { box: peer, outgoing } of connectedPeerBoxes) {
      if (outgoing) {
        candidates.push(
          { x: Math.round(peer.x + peer.width + PATCH_MACRO_GAP_X), y: Math.round(peer.y) },
          { x: Math.round(peer.x), y: Math.round(peer.y + peer.height + PATCH_MACRO_GAP_Y) },
        )
      } else {
        const lx = Math.round(peer.x - size.width - PATCH_MACRO_GAP_X)
        const ay = Math.round(peer.y - size.height - PATCH_MACRO_GAP_Y)
        if (lx >= 0) candidates.push({ x: lx, y: Math.round(peer.y) })
        if (ay >= 0) candidates.push({ x: Math.round(peer.x), y: ay })
        candidates.push(
          { x: Math.round(peer.x + peer.width + PATCH_MACRO_GAP_X), y: Math.round(peer.y) },
          { x: Math.round(peer.x), y: Math.round(peer.y + peer.height + PATCH_MACRO_GAP_Y) },
        )
      }
    }
    candidates.push(
      { x: Math.round(maxX + PATCH_MACRO_GAP_X), y: Math.round(minY) },
      { x: Math.round(minX), y: Math.round(maxY + PATCH_MACRO_GAP_Y) },
    )
    const maxCols = Math.max(3, Math.ceil((maxX - minX + strideX) / strideX))
    for (let row = 0; row < obstacles.length + 6; row += 1) {
      for (let col = 0; col < maxCols; col += 1) {
        candidates.push({ x: Math.round(minX + col * strideX), y: Math.round(minY + row * strideY) })
      }
    }
    return findNonOverlappingSlot(candidates, size.width, size.height, obstacles, 24)
      ?? { x: Math.round(minX), y: Math.round(maxY + PATCH_MACRO_GAP_Y) }
  }

  const axisCandidates: Array<{ readonly x: number; readonly y: number }> = []
  for (let i = 0; i < obstacles.length + 8; i += 1) {
    axisCandidates.push({
      x: wantX ? Math.round(minX + i * strideX) : fixedX,
      y: wantY ? Math.round(minY + i * strideY) : fixedY,
    })
  }
  return findNonOverlappingSlot(axisCandidates, size.width, size.height, obstacles, 24)
    ?? { x: wantX ? Math.round(maxX + PATCH_MACRO_GAP_X) : fixedX, y: wantY ? Math.round(maxY + PATCH_MACRO_GAP_Y) : fixedY }
}

/**
 * When at least one node already carries valid user coordinates, place only newly added nodes
 * missing `x`/`y` locally (inside their parent frame or in a non-overlapping spot nearby),
 * preventing `prepareGraphObjectWrite` from running a full DAG re-layout over existing layout.
 */
function placeNewCoordlessNodes(
  liveNodes: readonly Record<string, unknown>[],
  liveEdges: readonly Record<string, unknown>[],
): void {
  const nodeById = new Map<string, Record<string, unknown>>()
  const placedNodes: Record<string, unknown>[] = []
  const missingNodes: Record<string, unknown>[] = []
  const newChildCountByParent = new Map<string, number>()

  for (const node of liveNodes) {
    if (typeof node.id === 'string' && node.id.length > 0) {
      nodeById.set(node.id, node)
    }
    const missingX = node.x === undefined
    const missingY = node.y === undefined
    if (missingX || missingY) {
      missingNodes.push(node)
      if (typeof node.parentId === 'string' && node.parentId.length > 0) {
        newChildCountByParent.set(node.parentId, (newChildCountByParent.get(node.parentId) ?? 0) + 1)
      }
    } else if (isFiniteCoord(node.x) && isFiniteCoord(node.y)) {
      placedNodes.push(node)
    }
  }
  if (placedNodes.length === 0 || missingNodes.length === 0) return

  const placedBoxById = new Map<string, LayoutBox>()
  for (const node of placedNodes) {
    if (typeof node.id !== 'string') continue
    const size = resolveNodeReserveSize(node, 0)
    placedBoxById.set(node.id, {
      x: node.x as number,
      y: node.y as number,
      width: size.width,
      height: size.height,
    })
  }

  const depthOf = (id: string, visiting = new Set<string>()): number => {
    if (visiting.has(id)) return 0
    visiting.add(id)
    const target = nodeById.get(id)
    const pid = target !== undefined && typeof target.parentId === 'string' ? target.parentId : undefined
    if (pid === undefined || !nodeById.has(pid)) return 0
    return 1 + depthOf(pid, visiting)
  }

  const orderedMissing = missingNodes
    .map((node, index) => ({
      node,
      index,
      depth: typeof node.id === 'string' ? depthOf(node.id) : 0,
    }))
    .sort((a, b) => a.depth - b.depth || a.index - b.index)

  const resolveTopAncestorId = (nodeId: string): string => {
    let cur = nodeId
    const seen = new Set<string>([cur])
    while (true) {
      const n = nodeById.get(cur)
      const pid = n !== undefined && typeof n.parentId === 'string' ? n.parentId : undefined
      if (pid === undefined || seen.has(pid) || !placedBoxById.has(pid)) return cur
      seen.add(pid)
      cur = pid
    }
  }

  for (const { node } of orderedMissing) {
    const id = typeof node.id === 'string' ? node.id : undefined
    if (id === undefined) continue
    const wantX = node.x === undefined
    const wantY = node.y === undefined
    if ((!wantX && !isFiniteCoord(node.x)) || (!wantY && !isFiniteCoord(node.y))) continue

    const size = resolveNodeReserveSize(node, newChildCountByParent.get(id) ?? 0)
    const parentId = typeof node.parentId === 'string' ? node.parentId : undefined
    const parentNode = parentId !== undefined ? nodeById.get(parentId) : undefined
    const parentBox = parentId !== undefined ? placedBoxById.get(parentId) : undefined

    if (parentNode !== undefined && parentBox !== undefined && parentId !== undefined) {
      const siblingBoxes: LayoutBox[] = []
      const siblingIds = new Set<string>()
      for (const candidate of liveNodes) {
        if (typeof candidate.id !== 'string' || candidate.id === id) continue
        if (candidate.parentId !== parentId) continue
        const box = placedBoxById.get(candidate.id)
        if (box !== undefined) {
          siblingBoxes.push(box)
          siblingIds.add(candidate.id)
        }
      }
      const connectedSiblings: Array<{ readonly box: LayoutBox; readonly outgoing: boolean }> = []
      for (const edge of liveEdges) {
        const peerId = edge.source === id && typeof edge.target === 'string'
          ? edge.target
          : edge.target === id && typeof edge.source === 'string'
            ? edge.source
            : undefined
        if (peerId === undefined || !siblingIds.has(peerId)) continue
        const box = placedBoxById.get(peerId)
        if (box !== undefined) connectedSiblings.push({ box, outgoing: edge.target === id })
      }
      const pos = pickLocalFramePosition(
        node,
        size,
        parentBox,
        parentNode.collapsed === true,
        siblingBoxes,
        connectedSiblings,
        wantX,
        wantY,
      )
      if (wantX) node.x = pos.x
      if (wantY) node.y = pos.y
      if (node.kind === 'frame') {
        if (!isFiniteCoord(node.width) || node.width <= 0) node.width = size.width
        if (!isFiniteCoord(node.height) || node.height <= 0) node.height = size.height
      }
      placedBoxById.set(id, { x: node.x as number, y: node.y as number, width: size.width, height: size.height })
      continue
    }

    const obstacleBoxes: LayoutBox[] = []
    for (const candidate of liveNodes) {
      if (typeof candidate.id !== 'string' || candidate.id === id) continue
      const candParentId = typeof candidate.parentId === 'string' ? candidate.parentId : undefined
      if (candParentId !== undefined && nodeById.has(candParentId)) continue
      const box = placedBoxById.get(candidate.id)
      if (box !== undefined) obstacleBoxes.push(box)
    }
    const connectedPeers: Array<{ readonly box: LayoutBox; readonly outgoing: boolean }> = []
    for (const edge of liveEdges) {
      const peerId = edge.source === id && typeof edge.target === 'string'
        ? edge.target
        : edge.target === id && typeof edge.source === 'string'
          ? edge.source
          : undefined
      if (peerId === undefined) continue
      const topId = resolveTopAncestorId(peerId)
      const box = placedBoxById.get(topId) ?? placedBoxById.get(peerId)
      if (box !== undefined) connectedPeers.push({ box, outgoing: edge.target === id })
    }
    const pos = pickLocalTopLevelPosition(node, size, obstacleBoxes, connectedPeers, wantX, wantY)
    if (wantX) node.x = pos.x
    if (wantY) node.y = pos.y
    if (node.kind === 'frame') {
      if (!isFiniteCoord(node.width) || node.width <= 0) node.width = size.width
      if (!isFiniteCoord(node.height) || node.height <= 0) node.height = size.height
    }
    placedBoxById.set(id, { x: node.x as number, y: node.y as number, width: size.width, height: size.height })
  }
}

function cloneRecord(value: unknown, where: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`graph_patch: ${where} 必须是 JSON 对象。`)
  const cloned: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (UNSAFE_KEYS.has(key)) throw new Error(`graph_patch: ${where} 包含非法字段 "${key}"。`)
    cloned[key] = structuredClone(entry)
  }
  return cloned
}

function requireNonEmptyId(value: unknown, where: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`graph_patch: ${where} 缺少有效的字符串 id。`)
  }
  return value
}

const EDGE_ENDPOINT_ALIASES = [
  ['from', 'source'],
  ['to', 'target'],
] as const

function normalizeEdgeEndpointAliases(record: Record<string, unknown>, where: string): void {
  for (const [alias, canonical] of EDGE_ENDPOINT_ALIASES) {
    if (!Object.hasOwn(record, alias)) continue
    const aliasValue = record[alias]
    if (aliasValue === undefined) {
      Reflect.deleteProperty(record, alias)
      continue
    }
    const hasCanonical = Object.hasOwn(record, canonical) && record[canonical] !== undefined
    if (hasCanonical && record[canonical] !== aliasValue) {
      throw new ToolArgsError([
        `graph_patch: ${where} 同时传入了冲突的 "${alias}" 与 "${canonical}"，请统一使用 "${canonical}"。`,
      ])
    }
    if (!hasCanonical) record[canonical] = aliasValue
    Reflect.deleteProperty(record, alias)
  }
}

function buildPatchedRecord(
  target: Record<string, unknown>,
  rawPatch: unknown,
  where: string,
  preserveCoordinates: boolean,
  normalizePatch?: (patch: Record<string, unknown>) => void,
): Record<string, unknown> {
  const patch = cloneRecord(rawPatch, `${where} 的 patch`)
  normalizePatch?.(patch)
  const merged = new Map<string, unknown>(Object.entries(target))
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'id' && value !== target.id) {
      throw new Error(`graph_patch: ${where} 不允许修改 "id"。`)
    }
    if (preserveCoordinates && (key === 'x' || key === 'y') && value === null) {
      throw new Error(`graph_patch: ${where} 不允许删除坐标字段 "${key}"。`)
    }
    if (value === null) merged.delete(key)
    else merged.set(key, value)
  }
  return Object.fromEntries(merged)
}

interface GraphPatchState {
  readonly doc: Record<string, unknown>
  readonly nodes: (Record<string, unknown> | undefined)[]
  readonly edges: (Record<string, unknown> | undefined)[]
  readonly nodeIndexById: Map<string, number>
  readonly edgeIndexById: Map<string, number>
  readonly childrenByParent: Map<string, Set<string>>
  readonly edgesByEndpoint: Map<string, Set<string>>
}

function setBucketLink(map: Map<string, Set<string>>, key: unknown, value: string, add: boolean): void {
  if (typeof key !== 'string' || key.length === 0) return
  if (add) {
    addToSetBucket(map, key, value)
  } else {
    const bucket = map.get(key)
    if (bucket === undefined) return
    bucket.delete(value)
    if (bucket.size === 0) map.delete(key)
  }
}

function syncEdgeEndpoints(state: GraphPatchState, edgeId: string, source: unknown, target: unknown, add: boolean): void {
  setBucketLink(state.edgesByEndpoint, source, edgeId, add)
  setBucketLink(state.edgesByEndpoint, target, edgeId, add)
}

function requireItem<T>(items: readonly (T | undefined)[], indexById: Map<string, number>, rawId: unknown, at: string, kind: string): {
  readonly id: string
  readonly idx: number
  readonly item: T
} {
  const id = requireNonEmptyId(rawId, at)
  const idx = indexById.get(id)
  const item = idx === undefined ? undefined : items[idx]
  if (idx === undefined || item === undefined) throw new Error(`graph_patch: ${at} ${kind} "${id}" 不存在。`)
  return { id, idx, item }
}

function applySingleOp(state: GraphPatchState, rawOp: unknown, index: number): number {
  const { doc, nodes, edges, nodeIndexById, edgeIndexById } = state
  if (!isRecord(rawOp)) throw new Error(`graph_patch: ops[${index}] 必须是对象。`)
  const op = rawOp.op
  if (typeof op !== 'string') throw new Error(`graph_patch: ops[${index}] 缺少 op 字段。`)
  const at = `ops[${index}] (${op})`

  switch (op) {
    case 'add_node': {
      const node = cloneRecord(rawOp.node, `${at}.node`)
      const id = requireNonEmptyId(node.id, `${at}.node`)
      if (nodeIndexById.has(id)) throw new Error(`graph_patch: ${at} 节点 "${id}" 已存在。`)
      nodeIndexById.set(id, nodes.length)
      nodes.push(node)
      setBucketLink(state.childrenByParent, node.parentId, id, true)
      return 0
    }
    case 'update_node': {
      const extraKeys = Object.keys(rawOp).filter(k => k !== 'op' && k !== 'id' && k !== 'patch' && rawOp[k] !== undefined)
      if (extraKeys.length > 0) {
        throw new Error(`graph_patch: ${at} 包含顶层未包装字段 ${extraKeys.join(', ')}；请将要修改的节点属性放入 patch 对象内。`)
      }
      const { id, idx, item } = requireItem(nodes, nodeIndexById, rawOp.id, at, '节点')
      const updated = buildPatchedRecord(item, rawOp.patch, `${at} 节点 "${id}"`, true)
      if (updated.parentId !== item.parentId) {
        setBucketLink(state.childrenByParent, item.parentId, id, false)
        setBucketLink(state.childrenByParent, updated.parentId, id, true)
      }
      nodes[idx] = updated
      return 0
    }
    case 'remove_node': {
      const { id, idx, item } = requireItem(nodes, nodeIndexById, rawOp.id, at, '节点')
      nodes[idx] = undefined
      nodeIndexById.delete(id)
      setBucketLink(state.childrenByParent, item.parentId, id, false)
      for (const childId of state.childrenByParent.get(id) ?? []) {
        const childIdx = nodeIndexById.get(childId)
        const child = childIdx === undefined ? undefined : nodes[childIdx]
        if (child !== undefined && child.parentId === id) delete child.parentId
      }
      state.childrenByParent.delete(id)
      let pruned = 0
      for (const edgeId of [...(state.edgesByEndpoint.get(id) ?? [])]) {
        const edgeIdx = edgeIndexById.get(edgeId)
        const edge = edgeIdx === undefined ? undefined : edges[edgeIdx]
        if (edgeIdx !== undefined && edge !== undefined) {
          edges[edgeIdx] = undefined
          edgeIndexById.delete(edgeId)
          syncEdgeEndpoints(state, edgeId, edge.source, edge.target, false)
          pruned += 1
        }
      }
      return pruned
    }
    case 'add_edge': {
      const edge = cloneRecord(rawOp.edge, `${at}.edge`)
      normalizeEdgeEndpointAliases(edge, `${at}.edge`)
      const id = requireNonEmptyId(edge.id, `${at}.edge`)
      if (edgeIndexById.has(id)) throw new Error(`graph_patch: ${at} 边 "${id}" 已存在。`)
      const source = requireNonEmptyId(edge.source, `${at}.edge source`)
      const target = requireNonEmptyId(edge.target, `${at}.edge target`)
      if (!nodeIndexById.has(source)) throw new Error(`graph_patch: ${at} source "${source}" 不在 nodes 中。`)
      if (!nodeIndexById.has(target)) throw new Error(`graph_patch: ${at} target "${target}" 不在 nodes 中。`)
      edgeIndexById.set(id, edges.length)
      edges.push(edge)
      syncEdgeEndpoints(state, id, source, target, true)
      return 0
    }
    case 'update_edge': {
      const extraKeys = Object.keys(rawOp).filter(k => k !== 'op' && k !== 'id' && k !== 'patch' && rawOp[k] !== undefined)
      if (extraKeys.length > 0) {
        throw new Error(`graph_patch: ${at} 包含顶层未包装字段 ${extraKeys.join(', ')}；请将要修改的连线属性放入 patch 对象内。`)
      }
      const { id, idx, item } = requireItem(edges, edgeIndexById, rawOp.id, at, '边')
      const updated = buildPatchedRecord(item, rawOp.patch, `${at} 边 "${id}"`, false, (patch) => {
        normalizeEdgeEndpointAliases(patch, `${at} 边 "${id}" 的 patch`)
      })
      if (updated.source !== item.source || updated.target !== item.target) {
        syncEdgeEndpoints(state, id, item.source, item.target, false)
        syncEdgeEndpoints(state, id, updated.source, updated.target, true)
      }
      edges[idx] = updated
      return 0
    }
    case 'remove_edge': {
      const { id, idx, item } = requireItem(edges, edgeIndexById, rawOp.id, at, '边')
      edges[idx] = undefined
      edgeIndexById.delete(id)
      syncEdgeEndpoints(state, id, item.source, item.target, false)
      return 0
    }
    case 'set_meta': {
      const metaAliases: Record<string, string> = Object.assign(Object.create(null) as Record<string, string>, {
        graph_type: 'graphType',
        parent_graph: 'parentGraph',
        parent_node_id: 'parentNodeId',
      })
      const allowedMeta = new Set<string>(META_KEYS)
      const merged: Record<string, unknown> = Object.create(null) as Record<string, unknown>
      const applyMetaEntries = (source: object, skipOpAndPatch: boolean): void => {
        for (const [k, v] of Object.entries(source)) {
          if (v === undefined) continue
          if (skipOpAndPatch && (k === 'op' || k === 'patch')) continue
          const canonical = (Object.hasOwn(metaAliases, k) ? metaAliases[k] : undefined) ?? k
          if (!allowedMeta.has(canonical)) {
            throw new Error(`graph_patch: ${at} 不支持的元信息字段 "${k}"（仅支持 ${META_KEYS.join(' / ')}）。`)
          }
          if (Object.hasOwn(merged, canonical)) {
            throw new Error(`graph_patch: ${at} 重复传入元信息字段 "${canonical}"（含别名或 patch 重复）。`)
          }
          merged[canonical] = v
        }
      }
      const rawPatch: unknown = rawOp.patch
      if (rawPatch !== undefined) {
        if (!isRecord(rawPatch)) throw new Error(`graph_patch: ${at}.patch 必须是对象。`)
        applyMetaEntries(rawPatch, false)
      }
      applyMetaEntries(rawOp, true)
      for (const key of META_KEYS) {
        if (!Object.hasOwn(merged, key) || merged[key] === undefined) continue
        if (merged[key] === null) Reflect.deleteProperty(doc, key)
        else doc[key] = merged[key]
      }
      return 0
    }
    default:
      throw new Error(`graph_patch: 不支持的操作类型 "${op}"。`)
  }
}

/**
 * 归一化并校验图写入/补丁工具传入的必填 `expected_hash`（拒绝空串，统一小写去空白）。
 * @param raw - 工具参数中的 `expected_hash`。
 * @param requiredHash - 固定为 `true`，要求必须提供非空哈希。
 * @returns 规范化后的小写哈希字符串。
 */
export function normalizeGraphExpectedHash(raw: string | undefined, requiredHash: true): string
/**
 * 归一化并校验图写入/补丁工具传入的可选 `expected_hash`（拒绝空串，统一小写去空白）。
 * @param raw - 工具参数中的 `expected_hash`。
 * @param requiredHash - 为 `false` 或省略时允许未提供哈希。
 * @returns 规范化后的小写哈希或 `undefined`。
 */
export function normalizeGraphExpectedHash(raw: string | undefined, requiredHash?: false): string | undefined
export function normalizeGraphExpectedHash(raw: string | undefined, requiredHash = false): string | undefined {
  if (raw === undefined) {
    if (requiredHash) throw new Error('graph: 缺少 expected_hash，请先调用 avenlo_graph_read 获取。')
    return undefined
  }
  const trimmed = raw.trim().toLowerCase()
  if (trimmed.length === 0) {
    throw new Error('graph: expected_hash 不能为空字符串；新建文件请省略该字段，覆盖已有文件请传 avenlo_graph_read 返回的 64 位 SHA-256。')
  }
  return trimmed
}

function assertNoUnknownGraphKeys(
  raw: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  canonicalList: readonly string[],
  toolName: string,
): void {
  const unknown = Object.keys(raw).filter(key => raw[key] !== undefined && !allowed.has(key))
  if (unknown.length > 0) {
    throw new ToolArgsError([`graph (${toolName}): 不支持的参数字段 ${unknown.join(', ')}（可用：${canonicalList.join(', ')}）`])
  }
}

function readGraphStringAlias(raw: Record<string, unknown>, primary: string, alias: string): string | undefined {
  const hasPrimary = Object.hasOwn(raw, primary) && raw[primary] !== undefined
  const hasAlias = Object.hasOwn(raw, alias) && raw[alias] !== undefined
  if (hasPrimary && hasAlias) throw new ToolArgsError([`graph: 请勿同时传入 ${primary} 与别名 ${alias}。`])
  const val = hasPrimary ? raw[primary] : raw[alias]
  if (val === undefined) return undefined
  if (typeof val !== 'string') throw new ToolArgsError([`graph: ${primary} 必须为字符串。`])
  return val
}

function readGraphBoolAlias(raw: Record<string, unknown>, primary: string, alias: string): boolean | undefined {
  const hasPrimary = Object.hasOwn(raw, primary) && raw[primary] !== undefined
  const hasAlias = Object.hasOwn(raw, alias) && raw[alias] !== undefined
  if (hasPrimary && hasAlias) throw new ToolArgsError([`graph: 请勿同时传入 ${primary} 与别名 ${alias}。`])
  const val = hasPrimary ? raw[primary] : raw[alias]
  if (val === undefined) return undefined
  if (typeof val !== 'boolean') throw new ToolArgsError([`graph: ${primary} 必须为布尔值。`])
  return val
}

/**
 * 严格解析 `avenlo_graph_read` 的 `summary_only` / `summaryOnly` 布尔参数并拒绝未知字段。
 * @param args - `avenlo_graph_read` 传入的原始参数对象。
 * @returns 解析后的 `summary_only` 布尔值（未提供时默认为 `false`）。
 */
export function resolveGraphSummaryOnly(args: { readonly path?: string; readonly summary_only?: boolean | undefined }): boolean {
  const raw: Record<string, unknown> = { ...args }
  assertNoUnknownGraphKeys(raw, new Set(['path', 'summary_only', 'summaryOnly']), ['path', 'summary_only'], 'avenlo_graph_read')
  return readGraphBoolAlias(raw, 'summary_only', 'summaryOnly') ?? false
}

/**
 * 严格归一化 `avenlo_graph_write` 的可选别名参数并拒绝未知字段。
 * @param args - `avenlo_graph_write` 传入的原始参数对象。
 * @returns 归一化为规范蛇形字段名后的参数对象。
 */
export function normalizeGraphWriteArgs<T extends {
  readonly path: string
  readonly json: string
  readonly expected_hash?: string | undefined
  readonly parent_path?: string | undefined
  readonly parent_node_id?: string | undefined
  readonly open_in_canvas?: boolean | undefined
}>(args: T): T {
  const raw: Record<string, unknown> = { ...args }
  assertNoUnknownGraphKeys(
    raw,
    new Set([
      'path', 'json', 'expected_hash', 'expectedHash',
      'parent_path', 'parentPath', 'parent_node_id', 'parentNodeId', 'open_in_canvas', 'openInCanvas',
    ]),
    ['path', 'json', 'expected_hash', 'parent_path', 'parent_node_id', 'open_in_canvas'],
    'avenlo_graph_write',
  )
  const expectedHash = readGraphStringAlias(raw, 'expected_hash', 'expectedHash')
  const parentPath = readGraphStringAlias(raw, 'parent_path', 'parentPath')
  const parentNodeId = readGraphStringAlias(raw, 'parent_node_id', 'parentNodeId')
  const openInCanvas = readGraphBoolAlias(raw, 'open_in_canvas', 'openInCanvas')
  return {
    ...args,
    ...(expectedHash === undefined ? {} : { expected_hash: expectedHash }),
    ...(parentPath === undefined ? {} : { parent_path: parentPath }),
    ...(parentNodeId === undefined ? {} : { parent_node_id: parentNodeId }),
    ...(openInCanvas === undefined ? {} : { open_in_canvas: openInCanvas }),
  }
}

/**
 * 严格校验 `avenlo_graph_patch` 或 `avenlo_graph_read_material` 无未知字段。
 * @param rawArgs - 工具调用传入的原始参数对象。
 * @param allowed - 该工具允许的参数键名列表。
 * @param toolName - 用于错误提示的工具名称。
 */
export function assertGraphToolKeys(
  rawArgs: Record<string, unknown>,
  allowed: readonly string[],
  toolName: string,
): void {
  assertNoUnknownGraphKeys(rawArgs, new Set(allowed), allowed, toolName)
}

/** 校验并应用结构化图补丁列表到现有 `.graph.json` 文本，保留未修改节点、坐标与扩展字段。
 * @param text - 已读取并验证的原图 JSON 文本。
 * @param ops - 待顺序应用的增量操作数组（1 至 100 步）。
 * @param options - 可选补丁选项（例如已在入口校验过结构时跳过重复初始校验）。
 * @returns 通过全量图校验与缺失坐标填充后的新图记录及格式化 JSON 文本。
 */
export function applyGraphPatch(
  text: string,
  ops: readonly (GraphPatchOp | Readonly<Record<string, unknown>>)[],
  options?: { readonly skipInitialValidation?: boolean },
): GraphPatchResult {
  if (!Array.isArray(ops) || ops.length === 0) throw new Error('graph_patch: ops 至少需要 1 条操作。')
  if (ops.length > MAX_GRAPH_PATCH_OPS) {
    throw new Error(`graph_patch: 单次最多允许 ${MAX_GRAPH_PATCH_OPS} 条操作（当前 ${ops.length} 条）。`)
  }
  let rawUnknown: unknown
  try {
    rawUnknown = JSON.parse(text)
  } catch (error) {
    throw new Error(`图文件不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
  }
  if (options?.skipInitialValidation !== true) {
    prepareGraphObjectWrite(rawUnknown, { fillMissingCoordinates: false, originalText: text })
  }
  if (!isRecord(rawUnknown)) throw new Error('graph_patch: 图文件顶层 必须是 JSON 对象。')
  if (!Array.isArray(rawUnknown.nodes) || !Array.isArray(rawUnknown.edges)) {
    throw new Error('graph_patch: 原图 nodes 或 edges 结构异常。')
  }
  const doc: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(rawUnknown)) {
    if (UNSAFE_KEYS.has(key)) throw new Error(`graph_patch: 图文件顶层 包含非法字段 "${key}"。`)
    if (key === 'nodes' || key === 'edges') continue
    doc[key] = structuredClone(entry)
  }
  const nodes: (Record<string, unknown> | undefined)[] = rawUnknown.nodes.map((item, idx) => cloneRecord(item, `nodes[${idx}]`))
  const edges: (Record<string, unknown> | undefined)[] = rawUnknown.edges.map((item, idx) => cloneRecord(item, `edges[${idx}]`))

  const state: GraphPatchState = {
    doc,
    nodes,
    edges,
    nodeIndexById: new Map(),
    edgeIndexById: new Map(),
    childrenByParent: new Map(),
    edgesByEndpoint: new Map(),
  }
  nodes.forEach((node, idx) => {
    if (node !== undefined && typeof node.id === 'string' && node.id.length > 0) {
      state.nodeIndexById.set(node.id, idx)
      setBucketLink(state.childrenByParent, node.parentId, node.id, true)
    }
  })
  edges.forEach((edge, idx) => {
    if (edge !== undefined && typeof edge.id === 'string' && edge.id.length > 0) {
      state.edgeIndexById.set(edge.id, idx)
      syncEdgeEndpoints(state, edge.id, edge.source, edge.target, true)
    }
  })

  let prunedEdgeCount = 0
  for (const [index, op] of ops.entries()) {
    prunedEdgeCount += applySingleOp(state, op, index)
  }

  const liveNodes = nodes.filter((item): item is Record<string, unknown> => item !== undefined)
  const liveEdges = edges.filter((item): item is Record<string, unknown> => item !== undefined)
  placeNewCoordlessNodes(liveNodes, liveEdges)
  doc.nodes = liveNodes
  doc.edges = liveEdges
  const prepared = prepareGraphObjectWrite(doc, { fillMissingCoordinates: true })
  return {
    graph: prepared.graph,
    text: prepared.text,
    appliedCount: ops.length,
    prunedEdgeCount,
  }
}
