/** 图文件纯函数：解析校验与路径约束，不触碰文件系统。 */
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import { defaultNodeBox, layoutCompoundGraph } from './compound-layout.ts'
import {
  EDGE_KINDS, FRAME_COLORS, GRAPH_SOURCE_KINDS, GRAPH_TYPES,
  NODE_CERTAINTIES, NODE_KINDS, NODE_SHAPES,
  type EdgeKind, type FrameColor, type GraphSourceKind, type GraphType,
  type NodeCertainty, type NodeKind, type NodeShape,
} from './selection-types.ts'
import { isRecord, isSafeRelativeSourcePath, pickDefined } from './shared.ts'

export { isSafeRelativeSourcePath }

/** `.graph.json` 的顶层结构；节点与边保留原始 JSON 值。 */
export interface GraphRecord {
  format: 'avenlo-graph'
  version: 1
  name?: string
  graphType?: GraphType
  parentGraph?: string
  parentNodeId?: string
  nodes: unknown[]
  edges: unknown[]
  /** 顶层未识别字段，原样保留。 */
  extra?: Readonly<Record<string, unknown>>
}

const topLevelFields: ReadonlySet<string> = new Set([
  'format', 'version', 'name', 'graphType', 'parentGraph', 'parentNodeId', 'nodes', 'edges',
])

const DEFAULT_LAYOUT_COLUMNS = 4
const DEFAULT_LAYOUT_COLUMN_STEP = 600
const DEFAULT_LAYOUT_ROW_STEP = 300

const httpHrefSchema = z.string().refine(v => /^https?:\/\//i.test(v.trim()), '必须是 http 或 https 链接')
const graphLinkPathSchema = z.string().refine(
  v => isSafeRelativeSourcePath(v) && /\.graph\.json$|\.json$/iu.test(v.trim()),
  '必须是安全的 .graph.json / .json 相对路径',
)
const positiveSafeIntSchema = z.number({ error: '必须是正整数' })
  .refine(v => Number.isSafeInteger(v) && v >= 1, '必须是正整数')
const practiceGlobSchema = z.string().max(260).refine(isSafeRelativeSourcePath)

const sourceSchema = z.looseObject({
  kind: z.enum(GRAPH_SOURCE_KINDS as [GraphSourceKind, ...GraphSourceKind[]], { error: '不受支持' }),
  label: z.string({ error: '必须是非空字符串' }).refine(v => v.trim() !== '', '必须是非空字符串'),
  path: z.string().refine(isSafeRelativeSourcePath, '必须是安全的工作区相对路径').optional(),
  line: positiveSafeIntSchema.optional(),
  page: positiveSafeIntSchema.optional(),
  href: httpHrefSchema.optional(),
})

const practiceTargetSchema = z.looseObject({
  globs: z.array(practiceGlobSchema, { error: 'globs 必须是 1 至 32 项非空数组' })
    .min(1, 'globs 必须是 1 至 32 项非空数组')
    .max(32, 'globs 必须是 1 至 32 项非空数组'),
  allowGlobs: z.array(practiceGlobSchema, { error: 'allowGlobs 至多 32 项' })
    .max(32, 'allowGlobs 至多 32 项')
    .optional(),
  prompt: z.string({ error: 'prompt 必须是不超过 1000 字符的字符串' })
    .max(1000, 'prompt 必须是不超过 1000 字符的字符串')
    .optional(),
})

const nodeSchema = z.looseObject({
  id: z.string(),
  label: z.string({ error: '缺少字符串 label' }),
  x: z.number({ error: '必须是有限数字' }),
  y: z.number({ error: '必须是有限数字' }),
  description: z.string().optional(),
  content: z.string().optional(),
  href: z.string().refine(v => v.trim() === '' || /^https?:\/\//i.test(v.trim()), '必须是 http 或 https 链接').optional(),
  fileName: z.string().optional(),
  mime: z.string().optional(),
  parentId: z.string().optional(),
  attributes: z.array(z.string()).optional(),
  methods: z.array(z.string()).optional(),
  participants: z.array(z.string()).optional(),
  messages: z.array(z.string()).optional(),
  width: z.number({ error: '必须是有限数字' }).optional(),
  height: z.number({ error: '必须是有限数字' }).optional(),
  carry: z.boolean().optional(),
  collapsed: z.boolean().optional(),
  shape: z.enum(NODE_SHAPES as [NodeShape, ...NodeShape[]]).optional(),
  color: z.enum(FRAME_COLORS as [FrameColor, ...FrameColor[]]).optional(),
  kind: z.enum(NODE_KINDS as [NodeKind, ...NodeKind[]]).optional(),
  certainty: z.enum(NODE_CERTAINTIES as [NodeCertainty, ...NodeCertainty[]]).optional(),
  childGraph: graphLinkPathSchema.optional(),
  practiceTarget: practiceTargetSchema.optional(),
  sources: z.array(sourceSchema, { error: 'sources 必须是数组' }).optional(),
})

const edgeSchema = z.looseObject({
  id: z.string(),
  source: z.string({ error: '缺少字符串 source' }),
  target: z.string({ error: '缺少字符串 target' }),
  label: z.string().optional(),
  edgeKind: z.enum(EDGE_KINDS as [EdgeKind, ...EdgeKind[]]).optional(),
})

const topLevelMetaSchema = z.looseObject({
  format: z.literal('avenlo-graph', { error: '图文件 format 必须是 "avenlo-graph"。' }),
  version: z.literal(1, { error: '图文件 version 必须是数字 1。' }),
  name: z.string({ error: '图文件 name 必须是字符串。' }).optional(),
  graphType: z.enum(GRAPH_TYPES as [GraphType, ...GraphType[]], { error: '不受支持' }).optional(),
  parentGraph: graphLinkPathSchema.optional(),
  parentNodeId: z.string({ error: '图文件 parentNodeId 必须是非空字符串。' })
    .refine(v => v.trim() !== '', '图文件 parentNodeId 必须是非空字符串。')
    .optional(),
  nodes: z.array(z.unknown(), { error: '图文件 nodes 必须是数组。' }),
  edges: z.array(z.unknown(), { error: '图文件 edges 必须是数组。' }),
})

function formatSchemaIssue(where: string, rawRoot: Record<string, unknown>, issue: z.core.$ZodIssue): string {
  const path = issue.path
  if (path.length === 0) return `${where} ${issue.message}`
  if (path[0] === 'sources' && path.length >= 2 && typeof path[1] === 'number') {
    const idx = path[1]
    const at = `${where} 的 sources[${idx}]`
    if (path.length === 2) return `${at} 必须是对象。`
    const sub = String(path[2])
    const srcArr = Array.isArray(rawRoot.sources) ? rawRoot.sources : undefined
    const rawItem = isRecord(srcArr?.[idx]) ? srcArr[idx] : undefined
    if (sub === 'kind') return `${at}.kind 不受支持：${JSON.stringify(rawItem?.kind)}。`
    return `${at}.${sub} ${issue.message}。`
  }
  if (path[0] === 'practiceTarget') {
    if (path.length === 1) return `${where} 的 practiceTarget 必须是对象。`
    const sub = String(path[1])
    if (path.length >= 3 && (sub === 'globs' || sub === 'allowGlobs')) {
      return `${where} 的 practiceTarget.${sub} 包含无效或越界路径。`
    }
    return `${where} 的 practiceTarget.${issue.message}。`
  }
  const field = String(path[0])
  if (where === '图文件') {
    if (field === 'graphType') return `图文件 的 graphType 不受支持：${JSON.stringify(rawRoot.graphType)}。`
    if (field === 'parentGraph') return `图文件 的 parentGraph ${issue.message}。`
    return issue.message
  }
  if (field === 'label' || field === 'source' || field === 'target') return `${where} ${issue.message}。`
  if (issue.code === 'invalid_value') {
    return `${where} 的 ${field} 不受支持：${JSON.stringify(rawRoot[field])}。`
  }
  if (issue.code === 'invalid_type') {
    const detailMap: Record<string, string> = {
      string: '必须是字符串',
      number: '必须是有限数字',
      boolean: '必须是布尔值',
      array: field === 'sources' ? '必须是数组' : '必须是字符串数组',
    }
    const detail = detailMap[(issue as { expected?: string }).expected ?? '']
    if (detail !== undefined) return `${where} 的 ${field} ${detail}。`
  }
  return `${where} 的 ${field} ${issue.message}。`
}

function extraFields(record: Record<string, unknown>, known: ReadonlySet<string>): Record<string, unknown> | undefined {
  const extra = Object.create(null) as Record<string, unknown>
  let found = false
  for (const [key, value] of Object.entries(record)) {
    if (known.has(key)) continue
    extra[key] = value
    found = true
  }
  return found ? extra : undefined
}

function checkNode(node: unknown, index: number): string {
  if (!isRecord(node)) throw new Error(`nodes[${index}] 必须是对象。`)
  if (typeof node.id !== 'string') throw new Error(`nodes[${index}] 缺少字符串 id。`)
  const where = `节点 "${node.id}"`
  const parsed = nodeSchema.safeParse(node)
  if (!parsed.success) {
    const first = parsed.error.issues[0]
    if (first !== undefined) throw new Error(formatSchemaIssue(where, node, first))
  }
  return node.id
}

function checkEdge(edge: unknown, index: number, ids: Set<string>, edgeIds: Set<string>): void {
  if (!isRecord(edge)) throw new Error(`edges[${index}] 必须是对象。`)
  if (typeof edge.id !== 'string') throw new Error(`edges[${index}] 缺少字符串 id。`)
  if (edgeIds.has(edge.id)) throw new Error(`边 id "${edge.id}" 重复。`)
  edgeIds.add(edge.id)
  const where = `边 "${edge.id}"`
  const parsed = edgeSchema.safeParse(edge)
  if (!parsed.success) {
    const first = parsed.error.issues[0]
    if (first !== undefined) throw new Error(formatSchemaIssue(where, edge, first))
  }
  const source = edge.source as string
  const target = edge.target as string
  if (!ids.has(source)) throw new Error(`${where} 的 source "${source}" 不在 nodes 中。`)
  if (!ids.has(target)) throw new Error(`${where} 的 target "${target}" 不在 nodes 中。`)
}

/**
 * 解析并校验 `.graph.json` 文本内容；不合法时抛出带中文说明的异常。
 * @param text - 待校验的 JSON 原文。
 * @returns 通过校验的图记录，顶层未知字段保存在 `extra`。
 */
export function parseGraphJson(text: string): GraphRecord {
  return parseGraph(text, false).graph
}

/**
 * 为模型工具写入填充缺失坐标，其余字段继续遵守磁盘图格式校验。
 * @param text - 工具提供的完整 JSON 文本。
 * @returns 校验后的图记录和将写入磁盘的 JSON 文本。
 */
export function prepareGraphToolWrite(text: string): { graph: GraphRecord; text: string } {
  return parseGraph(text, true)
}

/**
 * 直接校验已解析的图 JSON 对象并在需要时执行单次自动布局与序列化，
 * 避免调用方重复执行 `JSON.stringify` + `JSON.parse` 二次校验。
 * @param value - 已解析或就地修补后的原始图对象。
 * @param options - 可选缺失坐标布局开关与未变更时的原文复用。
 * @returns 校验/布局后的图记录与规范化 JSON 文本。
 */
export function prepareGraphObjectWrite(
  value: unknown,
  options?: { readonly fillMissingCoordinates?: boolean; readonly originalText?: string },
): { graph: GraphRecord; text: string } {
  return validateAndPrepareGraphValue(value, options?.fillMissingCoordinates ?? true, options?.originalText)
}

let jsonParseCalls = 0
let layoutCompoundCalls = 0
let validateCalls = 0

/**
 * Return read-only graph JSON parse / validation / compound layout counters for tests.
 * @returns Parse, validation, and compound-layout invocation counts.
 */
export function getGraphWritePerfStats(): {
  readonly jsonParseCalls: number
  readonly validateCalls: number
  readonly layoutCompoundCalls: number
} {
  return { jsonParseCalls, validateCalls, layoutCompoundCalls }
}

function parseGraph(text: string, fillMissingCoordinates: boolean): { graph: GraphRecord; text: string } {
  jsonParseCalls += 1
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    throw new Error(`图文件不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
  }
  return validateAndPrepareGraphValue(value, fillMissingCoordinates, text)
}

function validateParentReferences(nodes: readonly unknown[], ids: ReadonlySet<string>): void {
  const parentById = new Map<string, string>()
  for (const node of nodes) {
    if (!isRecord(node) || typeof node.id !== 'string' || node.parentId === undefined) continue
    if (typeof node.parentId !== 'string') throw new Error(`节点 "${node.id}" 的 parentId 必须是字符串。`)
    if (node.parentId === node.id) throw new Error(`节点 "${node.id}" 的 parentId 不能指向自身。`)
    if (!ids.has(node.parentId)) throw new Error(`节点 "${node.id}" 的 parentId "${node.parentId}" 不在 nodes 中。`)
    parentById.set(node.id, node.parentId)
  }
  const checked = new Set<string>()
  for (const startId of parentById.keys()) {
    if (checked.has(startId)) continue
    const path = new Set<string>()
    let current: string | undefined = startId
    while (current !== undefined && !checked.has(current)) {
      if (path.has(current)) throw new Error(`节点 "${startId}" 的 parentId 构成循环引用。`)
      path.add(current)
      current = parentById.get(current)
    }
    for (const visited of path) checked.add(visited)
  }
}

function expandFrameBoundsToFitChildren(typedNodes: Array<Record<string, unknown>>): boolean {
  const childrenByFrame = new Map<string, Array<Record<string, unknown>>>()
  for (const node of typedNodes) {
    if (typeof node.parentId !== 'string') continue
    const list = childrenByFrame.get(node.parentId) ?? []
    list.push(node)
    childrenByFrame.set(node.parentId, list)
  }
  let changed = false
  const visited = new Set<string>()
  const visiting = new Set<string>()
  const expandFrame = (node: Record<string, unknown>): void => {
    if (node.kind !== 'frame' || node.collapsed === true) return
    const id = node.id
    if (typeof id !== 'string' || visited.has(id) || visiting.has(id)) return
    visiting.add(id)
    const children = childrenByFrame.get(id)
    if (children !== undefined && children.length > 0) {
      for (const child of children) {
        if (child.kind === 'frame') expandFrame(child)
      }
      const fx = node.x as number
      const fy = node.y as number
      const fw = typeof node.width === 'number' ? node.width : 520
      const fh = typeof node.height === 'number' ? node.height : 240
      let minLeft = Number.POSITIVE_INFINITY
      let minTop = Number.POSITIVE_INFINITY
      let maxRight = Number.NEGATIVE_INFINITY
      let maxBottom = Number.NEGATIVE_INFINITY
      for (const child of children) {
        const cx = child.x as number
        const cy = child.y as number
        const childBox = defaultNodeBox(pickDefined({
          kind: typeof child.kind === 'string' ? child.kind : undefined,
          shape: typeof child.shape === 'string' ? child.shape : undefined,
          width: typeof child.width === 'number' ? child.width : undefined,
          height: typeof child.height === 'number' ? child.height : undefined,
          collapsed: typeof child.collapsed === 'boolean' ? child.collapsed : undefined,
        }))
        minLeft = Math.min(minLeft, cx - 44)
        minTop = Math.min(minTop, cy - 76)
        maxRight = Math.max(maxRight, cx + childBox.width + 44)
        maxBottom = Math.max(maxBottom, cy + childBox.height + 44)
      }
      const nextX = Math.round(Math.min(fx, minLeft))
      const nextY = Math.round(Math.min(fy, minTop))
      const nextW = Math.round(Math.max(fx + fw, maxRight) - nextX)
      const nextH = Math.round(Math.max(fy + fh, maxBottom) - nextY)
      if (nextX !== fx || nextY !== fy || nextW !== node.width || nextH !== node.height) {
        node.x = nextX
        node.y = nextY
        node.width = nextW
        node.height = nextH
        changed = true
      }
    }
    visiting.delete(id)
    visited.add(id)
  }
  for (const node of typedNodes) {
    if (node.kind === 'frame') expandFrame(node)
  }
  return changed
}

function validateAndPrepareGraphValue(
  value: unknown,
  fillMissingCoordinates: boolean,
  originalText?: string,
): { graph: GraphRecord; text: string } {
  validateCalls += 1
  if (!isRecord(value)) throw new Error('图文件顶层必须是对象。')
  const metaParsed = topLevelMetaSchema.safeParse(value)
  if (!metaParsed.success) {
    const first = metaParsed.error.issues[0]
    if (first !== undefined) throw new Error(formatSchemaIssue('图文件', value, first))
  }
  const nodes = value.nodes as unknown[]
  const edges = value.edges as unknown[]
  let normalized = false
  const hasStructuredCompound = nodes.some(node => isRecord(node) && (node.kind === 'frame' || node.parentId !== undefined))
  const hasAnyMissingCoords = nodes.some(node => isRecord(node) && (node.x === undefined || node.y === undefined))
  const allMissingCoords = nodes.length > 0 && nodes.every(node => isRecord(node) && node.x === undefined && node.y === undefined)
  const allOriginStacked = nodes.length > 1 && nodes.every(node => isRecord(node) && node.x === 0 && node.y === 0)
  const runDagAutoLayout = hasStructuredCompound
    ? (hasAnyMissingCoords || allOriginStacked)
    : (edges.length > 0 && (allMissingCoords || allOriginStacked))
  const ids = new Set<string>()
  for (const [index, node] of nodes.entries()) {
    if (fillMissingCoordinates && isRecord(node)) {
      if (runDagAutoLayout) {
        if (node.x === undefined) { node.x = 0; normalized = true }
        if (node.y === undefined) { node.y = 0; normalized = true }
      } else {
        if (node.x === undefined) { node.x = (index % DEFAULT_LAYOUT_COLUMNS) * DEFAULT_LAYOUT_COLUMN_STEP; normalized = true }
        if (node.y === undefined) { node.y = Math.floor(index / DEFAULT_LAYOUT_COLUMNS) * DEFAULT_LAYOUT_ROW_STEP; normalized = true }
      }
    }
    const id = checkNode(node, index)
    if (ids.has(id)) throw new Error(`节点 id "${id}" 重复。`)
    ids.add(id)
  }
  validateParentReferences(nodes, ids)
  const edgeIds = new Set<string>()
  edges.forEach((edge, index) => { checkEdge(edge, index, ids, edgeIds) })
  const graphType = value.graphType as GraphType | undefined
  if (fillMissingCoordinates && nodes.length > 0 && (runDagAutoLayout || hasStructuredCompound)) {
    const typedNodes = nodes as Array<Record<string, unknown>>
    if (runDagAutoLayout) {
      layoutCompoundCalls += 1
      const laidOut = layoutCompoundGraph(
        {
          nodes: typedNodes.map(node => ({
            id: node.id as string,
            x: node.x as number,
            y: node.y as number,
            ...pickDefined({
              width: typeof node.width === 'number' ? node.width : undefined,
              height: typeof node.height === 'number' ? node.height : undefined,
              kind: typeof node.kind === 'string' ? node.kind : undefined,
              shape: typeof node.shape === 'string' ? node.shape : undefined,
              parentId: typeof node.parentId === 'string' ? node.parentId : undefined,
              collapsed: typeof node.collapsed === 'boolean' ? node.collapsed : undefined,
            }),
          })),
          edges: (edges as Array<Record<string, unknown>>).map(edge => ({
            id: edge.id as string,
            source: edge.source as string,
            target: edge.target as string,
          })),
        },
        { direction: 'auto', ignoreGeometricContainment: true, ...pickDefined({ graphType }) },
      )
      const byId = new Map(laidOut.map(item => [item.id, item]))
      for (const node of typedNodes) {
        const next = byId.get(node.id as string)
        if (next === undefined) continue
        node.x = next.x
        node.y = next.y
        if (node.kind === 'frame' && node.collapsed !== true) {
          if (next.width !== undefined) node.width = next.width
          if (next.height !== undefined) node.height = next.height
        }
      }
      normalized = true
    } else if (expandFrameBoundsToFitChildren(typedNodes)) {
      normalized = true
    }
  }
  const extra = extraFields(value, topLevelFields)
  const graph: GraphRecord = {
    format: 'avenlo-graph',
    version: 1,
    nodes,
    edges,
    ...pickDefined({
      name: typeof value.name === 'string' ? value.name : undefined,
      graphType,
      parentGraph: typeof value.parentGraph === 'string' ? value.parentGraph : undefined,
      parentNodeId: typeof value.parentNodeId === 'string' ? value.parentNodeId : undefined,
      extra,
    }),
  }
  return { graph, text: originalText !== undefined && !normalized ? originalText : `${JSON.stringify(value)}\n` }
}

/**
 * 将用户传入路径解析到会话工作目录之内；越界时抛出异常。
 * @param cwd - 当前会话工作目录。
 * @param path - 相对或绝对路径。
 * @returns 解析后的会话目录内绝对路径。
 */
export function resolveInside(cwd: string, path: string): string {
  const root = resolve(cwd)
  const target = resolve(root, path)
  const rel = relative(root, target)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error(`路径超出当前会话工作目录：${path}`)
  return target
}
