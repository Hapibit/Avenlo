/** 增量图补丁引擎：在保留未修改节点、坐标、附件与扩展字段的前提下校验并应用结构化补丁。 */
import { prepareGraphObjectWrite, type GraphRecord } from './graph-file.ts'
import type { GraphType } from './selection-types.ts'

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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function cloneRecord(value: unknown, where: string): Record<string, unknown> {
  if (!isPlainRecord(value)) throw new Error(`graph_patch: ${where} 必须是 JSON 对象。`)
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

function buildPatchedRecord(
  target: Record<string, unknown>,
  rawPatch: unknown,
  immutableField: 'id',
  where: string,
  preserveCoordinates: boolean,
): Record<string, unknown> {
  const patch = cloneRecord(rawPatch, `${where} 的 patch`)
  const merged = new Map<string, unknown>(Object.entries(target))
  for (const [key, value] of Object.entries(patch)) {
    if (key === immutableField && value !== target[immutableField]) {
      throw new Error(`graph_patch: ${where} 不允许修改 "${immutableField}"。`)
    }
    if (preserveCoordinates && (key === 'x' || key === 'y') && value === null) {
      throw new Error(`graph_patch: ${where} 不允许删除坐标字段 "${key}"。`)
    }
    if (value === null) {
      merged.delete(key)
    } else {
      merged.set(key, value)
    }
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

function addToIndexBucket(map: Map<string, Set<string>>, key: string, value: string): void {
  let bucket = map.get(key)
  if (bucket === undefined) {
    bucket = new Set()
    map.set(key, bucket)
  }
  bucket.add(value)
}

function linkNodeParent(state: GraphPatchState, nodeId: string, parentId: unknown): void {
  if (typeof parentId === 'string' && parentId.length > 0) {
    addToIndexBucket(state.childrenByParent, parentId, nodeId)
  }
}

function unlinkNodeParent(state: GraphPatchState, nodeId: string, parentId: unknown): void {
  if (typeof parentId !== 'string' || parentId.length === 0) return
  const bucket = state.childrenByParent.get(parentId)
  if (bucket === undefined) return
  bucket.delete(nodeId)
  if (bucket.size === 0) state.childrenByParent.delete(parentId)
}

function linkEdgeEndpoints(state: GraphPatchState, edgeId: string, source: unknown, target: unknown): void {
  if (typeof source === 'string' && source.length > 0) addToIndexBucket(state.edgesByEndpoint, source, edgeId)
  if (typeof target === 'string' && target.length > 0) addToIndexBucket(state.edgesByEndpoint, target, edgeId)
}

function unlinkEdgeEndpoints(state: GraphPatchState, edgeId: string, source: unknown, target: unknown): void {
  for (const endpoint of [source, target]) {
    if (typeof endpoint !== 'string' || endpoint.length === 0) continue
    const bucket = state.edgesByEndpoint.get(endpoint)
    if (bucket === undefined) continue
    bucket.delete(edgeId)
    if (bucket.size === 0) state.edgesByEndpoint.delete(endpoint)
  }
}

function applySingleOp(
  state: GraphPatchState,
  rawOp: unknown,
  index: number,
): number {
  const { doc, nodes, edges, nodeIndexById, edgeIndexById } = state
  if (!isPlainRecord(rawOp)) throw new Error(`graph_patch: ops[${index}] 必须是对象。`)
  const op = rawOp.op
  if (typeof op !== 'string') throw new Error(`graph_patch: ops[${index}] 缺少 op 字段。`)
  const at = `ops[${index}] (${op})`

  if (op === 'add_node') {
    const node = cloneRecord(rawOp.node, `${at}.node`)
    const id = requireNonEmptyId(node.id, `${at}.node`)
    if (nodeIndexById.has(id)) {
      throw new Error(`graph_patch: ${at} 节点 "${id}" 已存在。`)
    }
    nodeIndexById.set(id, nodes.length)
    nodes.push(node)
    linkNodeParent(state, id, node.parentId)
    return 0
  }

  if (op === 'update_node') {
    const id = requireNonEmptyId(rawOp.id, at)
    const idx = nodeIndexById.get(id)
    const target = idx === undefined ? undefined : nodes[idx]
    if (idx === undefined || target === undefined) throw new Error(`graph_patch: ${at} 节点 "${id}" 不存在。`)
    const updated = buildPatchedRecord(target, rawOp.patch, 'id', `${at} 节点 "${id}"`, true)
    if (updated.parentId !== target.parentId) {
      unlinkNodeParent(state, id, target.parentId)
      linkNodeParent(state, id, updated.parentId)
    }
    nodes[idx] = updated
    return 0
  }

  if (op === 'remove_node') {
    const id = requireNonEmptyId(rawOp.id, at)
    const idx = nodeIndexById.get(id)
    const targetNode = idx === undefined ? undefined : nodes[idx]
    if (idx === undefined || targetNode === undefined) throw new Error(`graph_patch: ${at} 节点 "${id}" 不存在。`)
    nodes[idx] = undefined
    nodeIndexById.delete(id)
    unlinkNodeParent(state, id, targetNode.parentId)
    const childIds = state.childrenByParent.get(id)
    if (childIds !== undefined) {
      for (const childId of childIds) {
        const childIdx = nodeIndexById.get(childId)
        const child = childIdx === undefined ? undefined : nodes[childIdx]
        if (child !== undefined && child.parentId === id) {
          delete child.parentId
        }
      }
      state.childrenByParent.delete(id)
    }
    let pruned = 0
    const incidentEdgeIds = state.edgesByEndpoint.get(id)
    if (incidentEdgeIds !== undefined) {
      for (const edgeId of [...incidentEdgeIds]) {
        const edgeIdx = edgeIndexById.get(edgeId)
        const edge = edgeIdx === undefined ? undefined : edges[edgeIdx]
        if (edgeIdx !== undefined && edge !== undefined) {
          edges[edgeIdx] = undefined
          edgeIndexById.delete(edgeId)
          unlinkEdgeEndpoints(state, edgeId, edge.source, edge.target)
          pruned += 1
        }
      }
    }
    return pruned
  }

  if (op === 'add_edge') {
    const edge = cloneRecord(rawOp.edge, `${at}.edge`)
    const id = requireNonEmptyId(edge.id, `${at}.edge`)
    if (edgeIndexById.has(id)) {
      throw new Error(`graph_patch: ${at} 边 "${id}" 已存在。`)
    }
    const source = requireNonEmptyId(edge.source, `${at}.edge source`)
    const target = requireNonEmptyId(edge.target, `${at}.edge target`)
    if (!nodeIndexById.has(source)) {
      throw new Error(`graph_patch: ${at} source "${source}" 不在 nodes 中。`)
    }
    if (!nodeIndexById.has(target)) {
      throw new Error(`graph_patch: ${at} target "${target}" 不在 nodes 中。`)
    }
    edgeIndexById.set(id, edges.length)
    edges.push(edge)
    linkEdgeEndpoints(state, id, source, target)
    return 0
  }

  if (op === 'update_edge') {
    const id = requireNonEmptyId(rawOp.id, at)
    const idx = edgeIndexById.get(id)
    const target = idx === undefined ? undefined : edges[idx]
    if (idx === undefined || target === undefined) throw new Error(`graph_patch: ${at} 边 "${id}" 不存在。`)
    const updated = buildPatchedRecord(target, rawOp.patch, 'id', `${at} 边 "${id}"`, false)
    if (updated.source !== target.source || updated.target !== target.target) {
      unlinkEdgeEndpoints(state, id, target.source, target.target)
      linkEdgeEndpoints(state, id, updated.source, updated.target)
    }
    edges[idx] = updated
    return 0
  }

  if (op === 'remove_edge') {
    const id = requireNonEmptyId(rawOp.id, at)
    const idx = edgeIndexById.get(id)
    const edge = idx === undefined ? undefined : edges[idx]
    if (idx === undefined || edge === undefined) throw new Error(`graph_patch: ${at} 边 "${id}" 不存在。`)
    edges[idx] = undefined
    edgeIndexById.delete(id)
    unlinkEdgeEndpoints(state, id, edge.source, edge.target)
    return 0
  }

  if (op === 'set_meta') {
    if ('name' in rawOp && rawOp.name !== undefined) {
      if (rawOp.name === null) delete doc.name
      else doc.name = rawOp.name
    }
    if ('graphType' in rawOp && rawOp.graphType !== undefined) {
      if (rawOp.graphType === null) delete doc.graphType
      else doc.graphType = rawOp.graphType
    }
    if ('parentGraph' in rawOp && rawOp.parentGraph !== undefined) {
      if (rawOp.parentGraph === null) delete doc.parentGraph
      else doc.parentGraph = rawOp.parentGraph
    }
    if ('parentNodeId' in rawOp && rawOp.parentNodeId !== undefined) {
      if (rawOp.parentNodeId === null) delete doc.parentNodeId
      else doc.parentNodeId = rawOp.parentNodeId
    }
    return 0
  }

  throw new Error(`graph_patch: 不支持的操作类型 "${op}"。`)
}

/**
 * 校验并应用结构化图补丁列表到现有 `.graph.json` 文本，保留未修改节点、坐标与扩展字段。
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
  if (!Array.isArray(ops) || ops.length === 0) {
    throw new Error('graph_patch: ops 至少需要 1 条操作。')
  }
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
  if (!isPlainRecord(rawUnknown)) throw new Error('graph_patch: 图文件顶层 必须是 JSON 对象。')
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
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i]
    if (node !== undefined && typeof node.id === 'string' && node.id.length > 0) {
      state.nodeIndexById.set(node.id, i)
      linkNodeParent(state, node.id, node.parentId)
    }
  }
  for (let i = 0; i < edges.length; i += 1) {
    const edge = edges[i]
    if (edge !== undefined && typeof edge.id === 'string' && edge.id.length > 0) {
      state.edgeIndexById.set(edge.id, i)
      linkEdgeEndpoints(state, edge.id, edge.source, edge.target)
    }
  }

  let prunedEdgeCount = 0
  for (const [index, op] of ops.entries()) {
    prunedEdgeCount += applySingleOp(state, op, index)
  }

  doc.nodes = nodes.filter((item): item is Record<string, unknown> => item !== undefined)
  doc.edges = edges.filter((item): item is Record<string, unknown> => item !== undefined)
  const prepared = prepareGraphObjectWrite(doc, { fillMissingCoordinates: true })
  return {
    graph: prepared.graph,
    text: prepared.text,
    appliedCount: ops.length,
    prunedEdgeCount,
  }
}
