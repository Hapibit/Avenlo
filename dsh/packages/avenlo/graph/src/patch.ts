/** 增量图补丁引擎：在保留未修改节点、坐标、附件与扩展字段的前提下校验并应用结构化补丁。 */
import { parseGraphJson, prepareGraphToolWrite, type GraphRecord } from './graph-file.ts'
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

function applySingleOp(
  doc: Record<string, unknown>,
  nodes: Record<string, unknown>[],
  edges: Record<string, unknown>[],
  rawOp: unknown,
  index: number,
): number {
  if (!isPlainRecord(rawOp)) throw new Error(`graph_patch: ops[${index}] 必须是对象。`)
  const op = rawOp.op
  if (typeof op !== 'string') throw new Error(`graph_patch: ops[${index}] 缺少 op 字段。`)
  const at = `ops[${index}] (${op})`

  if (op === 'add_node') {
    const node = cloneRecord(rawOp.node, `${at}.node`)
    const id = requireNonEmptyId(node.id, `${at}.node`)
    if (nodes.some(item => item.id === id)) {
      throw new Error(`graph_patch: ${at} 节点 "${id}" 已存在。`)
    }
    nodes.push(node)
    return 0
  }

  if (op === 'update_node') {
    const id = requireNonEmptyId(rawOp.id, at)
    const idx = nodes.findIndex(item => item.id === id)
    const target = nodes[idx]
    if (idx < 0 || target === undefined) throw new Error(`graph_patch: ${at} 节点 "${id}" 不存在。`)
    nodes[idx] = buildPatchedRecord(target, rawOp.patch, 'id', `${at} 节点 "${id}"`, true)
    return 0
  }

  if (op === 'remove_node') {
    const id = requireNonEmptyId(rawOp.id, at)
    const idx = nodes.findIndex(item => item.id === id)
    if (idx < 0) throw new Error(`graph_patch: ${at} 节点 "${id}" 不存在。`)
    nodes.splice(idx, 1)
    for (const item of nodes) {
      if (item.parentId === id) {
        delete item.parentId
      }
    }
    let pruned = 0
    for (let i = edges.length - 1; i >= 0; i -= 1) {
      const edge = edges[i]
      if (edge !== undefined && (edge.source === id || edge.target === id)) {
        edges.splice(i, 1)
        pruned += 1
      }
    }
    return pruned
  }

  if (op === 'add_edge') {
    const edge = cloneRecord(rawOp.edge, `${at}.edge`)
    const id = requireNonEmptyId(edge.id, `${at}.edge`)
    if (edges.some(item => item.id === id)) {
      throw new Error(`graph_patch: ${at} 边 "${id}" 已存在。`)
    }
    const source = requireNonEmptyId(edge.source, `${at}.edge source`)
    const target = requireNonEmptyId(edge.target, `${at}.edge target`)
    if (!nodes.some(item => item.id === source)) {
      throw new Error(`graph_patch: ${at} source "${source}" 不在 nodes 中。`)
    }
    if (!nodes.some(item => item.id === target)) {
      throw new Error(`graph_patch: ${at} target "${target}" 不在 nodes 中。`)
    }
    edges.push(edge)
    return 0
  }

  if (op === 'update_edge') {
    const id = requireNonEmptyId(rawOp.id, at)
    const idx = edges.findIndex(item => item.id === id)
    const target = edges[idx]
    if (idx < 0 || target === undefined) throw new Error(`graph_patch: ${at} 边 "${id}" 不存在。`)
    edges[idx] = buildPatchedRecord(target, rawOp.patch, 'id', `${at} 边 "${id}"`, false)
    return 0
  }

  if (op === 'remove_edge') {
    const id = requireNonEmptyId(rawOp.id, at)
    const idx = edges.findIndex(item => item.id === id)
    if (idx < 0) throw new Error(`graph_patch: ${at} 边 "${id}" 不存在。`)
    edges.splice(idx, 1)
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
 * @returns 通过全量图校验与缺失坐标填充后的新图记录及格式化 JSON 文本。
 */
export function applyGraphPatch(
  text: string,
  ops: readonly (GraphPatchOp | Readonly<Record<string, unknown>>)[],
): GraphPatchResult {
  if (!Array.isArray(ops) || ops.length === 0) {
    throw new Error('graph_patch: ops 至少需要 1 条操作。')
  }
  if (ops.length > MAX_GRAPH_PATCH_OPS) {
    throw new Error(`graph_patch: 单次最多允许 ${MAX_GRAPH_PATCH_OPS} 条操作（当前 ${ops.length} 条）。`)
  }
  parseGraphJson(text)
  const rawUnknown: unknown = JSON.parse(text)
  const doc = cloneRecord(rawUnknown, '图文件顶层')
  if (!Array.isArray(doc.nodes) || !Array.isArray(doc.edges)) {
    throw new Error('graph_patch: 原图 nodes 或 edges 结构异常。')
  }
  const nodes = doc.nodes.map((item, idx) => cloneRecord(item, `nodes[${idx}]`))
  const edges = doc.edges.map((item, idx) => cloneRecord(item, `edges[${idx}]`))

  let prunedEdgeCount = 0
  for (const [index, op] of ops.entries()) {
    prunedEdgeCount += applySingleOp(doc, nodes, edges, op, index)
  }

  doc.nodes = nodes
  doc.edges = edges
  const prepared = prepareGraphToolWrite(`${JSON.stringify(doc)}\n`)
  return {
    graph: prepared.graph,
    text: prepared.text,
    appliedCount: ops.length,
    prunedEdgeCount,
  }
}
