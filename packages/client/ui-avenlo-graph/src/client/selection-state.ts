/** 把 React Flow 当前选中节点/边压缩成可投影的内核状态摘要。 */
import type { GraphSelectionItem, GraphSelectionState, GraphType } from '@deepseek-ai/dsh-avenlo-graph/types'
import {
  isFrameNode, isMaterialNode, isNodeCertainty, linkedWorkspaceGraph,
  type AnyGraphNode, type GraphEdge,
} from './graph.ts'

/** 单次投影最多携带的节点/边条数；超过时明确标记 truncated。 */
export const MAX_SELECTION_ITEMS = 100
/** 与 Host 12 KiB 域上限留出余量；标签或摘要较长时继续裁剪并标记。 */
const MAX_STATE_BYTES = 10_000
const MAX_LABEL = 180
const MAX_DESCRIPTION = 160

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function safeWorkspaceFilePath(filePath: string | undefined): string | undefined {
  if (filePath === undefined || filePath.length > 512 || filePath.trim() !== filePath
    || !/\.json$/iu.test(filePath) || /[:\\]/u.test(filePath) || hasControlCharacter(filePath)
    || filePath.split('/').some(segment => segment === '' || segment === '.' || segment === '..')) return undefined
  return filePath
}

function clipText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const collapsed = value.trim().replace(/\s+/gu, ' ')
  if (collapsed === '') return undefined
  return collapsed.length <= maxLength ? collapsed : `${collapsed.slice(0, maxLength - 1)}…`
}

function label(value: unknown, fallback: string): string {
  return clipText(value, MAX_LABEL) ?? fallback
}

function safeNodeId(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > MAX_LABEL || hasControlCharacter(trimmed)) return undefined
  return trimmed
}

function nodeItem(node: AnyGraphNode): GraphSelectionItem {
  const baseLabel = label(node.data.label, node.type)
  if (isFrameNode(node)) {
    const childGraph = safeWorkspaceFilePath(linkedWorkspaceGraph(node))
    return {
      id: node.id,
      label: baseLabel,
      ...(childGraph === undefined ? {} : { childGraph }),
    }
  }
  if (isMaterialNode(node)) {
    const summary = clipText(node.data.content ?? node.data.href ?? node.data.fileName, MAX_DESCRIPTION)
    return {
      id: node.id,
      label: baseLabel,
      ...(summary === undefined ? {} : { description: summary }),
    }
  }
  const summary = clipText(node.data.description, MAX_DESCRIPTION)
  const certainty = isNodeCertainty(node.data.certainty) ? node.data.certainty : undefined
  const childGraph = safeWorkspaceFilePath(linkedWorkspaceGraph(node))
  return {
    id: node.id,
    label: baseLabel,
    ...(summary === undefined ? {} : { description: summary }),
    ...(certainty === undefined ? {} : { certainty }),
    ...(childGraph === undefined ? {} : { childGraph }),
  }
}

function edgeItem(edge: GraphEdge): GraphSelectionItem {
  return { id: edge.id, label: label(edge.label, edge.id) }
}

/**
 * 构建当前图标识和选区；在 12 KiB 预算内附带选中节点的截断 `description`、`certainty` 与层级关联摘要。
 * @param input - 当前文件名、图类型、脏标记、文件绑定、父图信息与 React Flow 节点/边。
 * @returns 可直接交给 Host 校验的摘要；超过上限的项被截断并标记。
 */
export function buildSelectionState(input: {
  readonly name: string
  readonly graphType?: GraphType | undefined
  readonly dirty: boolean
  readonly savedToFile: boolean
  readonly filePath?: string | undefined
  readonly workspaceId?: string | undefined
  readonly parentGraph?: string | undefined
  readonly parentNodeId?: string | undefined
  readonly nodes: readonly AnyGraphNode[]
  readonly edges: readonly GraphEdge[]
}): GraphSelectionState {
  const selectedNodes = input.nodes.filter(node => node.selected)
  const selectedEdges = input.edges.filter(edge => edge.selected)
  let nodes = selectedNodes.slice(0, MAX_SELECTION_ITEMS).map(nodeItem)
  let edges = selectedEdges.slice(0, MAX_SELECTION_ITEMS).map(edgeItem)
  let truncated = selectedNodes.length > nodes.length || selectedEdges.length > edges.length
  const filePath = input.savedToFile ? safeWorkspaceFilePath(input.filePath) : undefined
  const parentGraph = safeWorkspaceFilePath(input.parentGraph)
  const parentNodeId = safeNodeId(input.parentNodeId)
  const encoder = new TextEncoder()
  const build = (): GraphSelectionState => ({
    graph: {
      name: label(input.name, 'graph'),
      ...(input.graphType === undefined ? {} : { graphType: input.graphType }),
      dirty: input.dirty,
      savedToFile: input.savedToFile,
      ...(filePath === undefined ? {} : { filePath }),
      ...(filePath !== undefined && input.workspaceId !== undefined && /^[0-9a-f]{64}$/u.test(input.workspaceId)
        ? { workspaceId: input.workspaceId } : {}),
      ...(parentGraph === undefined ? {} : { parentGraph }),
      ...(parentNodeId === undefined ? {} : { parentNodeId }),
      nodeCount: input.nodes.length,
      edgeCount: input.edges.length,
    },
    selection: {
      nodes,
      edges,
      nodeCount: selectedNodes.length,
      edgeCount: selectedEdges.length,
      truncated,
    },
  })
  let state = build()
  while (nodes.length + edges.length > 0
    && encoder.encode(JSON.stringify(state)).length > MAX_STATE_BYTES) {
    if (nodes.length >= edges.length) nodes = nodes.slice(0, -1)
    else edges = edges.slice(0, -1)
    truncated = true
    state = build()
  }
  return state
}

/**
 * 稳定比较两帧摘要，避免把同一次选择反复写回 Host。
 * @param state - 待序列化的选区状态。
 * @returns 规范化比较键。
 */
export function selectionStateKey(state: GraphSelectionState): string {
  return JSON.stringify(state)
}
