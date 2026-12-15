/** 图文件纯函数：解析校验与路径约束，不触碰文件系统。 */
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { defaultNodeBox, layoutCompoundGraph } from './compound-layout.ts'
import {
  EDGE_KINDS, FRAME_COLORS, GRAPH_SOURCE_KINDS, GRAPH_TYPES,
  NODE_CERTAINTIES, NODE_KINDS, NODE_SHAPES,
  type GraphType,
} from './selection-types.ts'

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

const graphTypes: ReadonlySet<string> = new Set(GRAPH_TYPES)
const nodeShapes: ReadonlySet<string> = new Set(NODE_SHAPES)
const edgeKinds: ReadonlySet<string> = new Set(EDGE_KINDS)
const frameColors: ReadonlySet<string> = new Set(FRAME_COLORS)
const nodeKinds: ReadonlySet<string> = new Set(NODE_KINDS)
const sourceKinds: ReadonlySet<string> = new Set(GRAPH_SOURCE_KINDS)
const nodeCertainties: ReadonlySet<string> = new Set(NODE_CERTAINTIES)

/** 与客户端 `graph.ts` 共享校验的字段类型表。 */
const nodeStringFields = ['description', 'content', 'href', 'fileName', 'mime', 'parentId'] as const
const nodeStringArrayFields = ['attributes', 'methods', 'participants', 'messages'] as const
const nodeNumberFields = ['width', 'height'] as const

// The canvas can render 520 px wide cards and default 240 px high groups.
const DEFAULT_LAYOUT_COLUMNS = 4
const DEFAULT_LAYOUT_COLUMN_STEP = 600
const DEFAULT_LAYOUT_ROW_STEP = 300

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * 校验工作区相对引用路径：禁止空路径、根路径、盘符、协议前缀与 `..` 跳转。
 * @param path Path of the resource addressed by the operation.
 * @returns Whether the path stays inside the workspace as a relative source reference.
 */
export function isSafeRelativeSourcePath(path: string): boolean {
  const trimmed = path.trim()
  if (trimmed === '' || path.includes('\0')) return false
  if (trimmed.startsWith('/') || trimmed.startsWith('\\')) return false
  if (/^[a-zA-Z]:/.test(trimmed) || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return false
  return trimmed.split(/[\\/]+/).every(segment => segment !== '..')
}

function optionalString(record: Record<string, unknown>, field: string, where: string): void {
  const value = record[field]
  if (value !== undefined && typeof value !== 'string') throw new Error(`${where} 的 ${field} 必须是字符串。`)
}

function optionalFiniteNumber(record: Record<string, unknown>, field: string, where: string): void {
  const value = record[field]
  if (value !== undefined && !isFiniteNumber(value)) throw new Error(`${where} 的 ${field} 必须是有限数字。`)
}

function optionalBoolean(record: Record<string, unknown>, field: string, where: string): void {
  const value = record[field]
  if (value !== undefined && typeof value !== 'boolean') throw new Error(`${where} 的 ${field} 必须是布尔值。`)
}

function optionalStringArray(record: Record<string, unknown>, field: string, where: string): void {
  const value = record[field]
  if (value === undefined) return
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    throw new Error(`${where} 的 ${field} 必须是字符串数组。`)
  }
}

function optionalEnum(
  record: Record<string, unknown>,
  field: string,
  allowed: ReadonlySet<string>,
  where: string,
): void {
  const value = record[field]
  if (value === undefined) return
  if (typeof value !== 'string' || !allowed.has(value)) {
    throw new Error(`${where} 的 ${field} 不受支持：${JSON.stringify(value)}。`)
  }
}

function checkSources(value: unknown, where: string): void {
  if (value === undefined) return
  if (!Array.isArray(value)) throw new Error(`${where} 的 sources 必须是数组。`)
  value.forEach((item, index) => {
    const at = `${where} 的 sources[${index}]`
    if (!isJsonObject(item)) throw new Error(`${at} 必须是对象。`)
    if (typeof item.kind !== 'string' || !sourceKinds.has(item.kind)) {
      throw new Error(`${at}.kind 不受支持：${JSON.stringify(item.kind)}。`)
    }
    if (typeof item.label !== 'string' || item.label.trim() === '') {
      throw new Error(`${at}.label 必须是非空字符串。`)
    }
    if (item.path !== undefined) {
      if (typeof item.path !== 'string' || !isSafeRelativeSourcePath(item.path)) {
        throw new Error(`${at}.path 必须是安全的工作区相对路径。`)
      }
    }
    if (item.line !== undefined) {
      if (typeof item.line !== 'number' || !Number.isSafeInteger(item.line) || item.line < 1) {
        throw new Error(`${at}.line 必须是正整数。`)
      }
    }
    if (item.page !== undefined) {
      if (typeof item.page !== 'number' || !Number.isSafeInteger(item.page) || item.page < 1) {
        throw new Error(`${at}.page 必须是正整数。`)
      }
    }
    if (item.href !== undefined) {
      if (typeof item.href !== 'string' || !/^https?:\/\//i.test(item.href.trim())) {
        throw new Error(`${at}.href 必须是 http 或 https 链接。`)
      }
    }
  })
}

/** 收集顶层未识别字段，供解析结果原样携带。 */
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

function optionalGraphLinkPath(record: Record<string, unknown>, field: string, where: string): void {
  const value = record[field]
  if (value === undefined) return
  if (typeof value !== 'string' || !isSafeRelativeSourcePath(value) || !/\.graph\.json$|\.json$/iu.test(value.trim())) {
    throw new Error(`${where} 的 ${field} 必须是安全的 .graph.json / .json 相对路径。`)
  }
}

function checkPracticeTarget(value: unknown, where: string): void {
  if (value === undefined) return
  if (!isJsonObject(value)) throw new Error(`${where} 的 practiceTarget 必须是对象。`)
  if (!Array.isArray(value.globs) || value.globs.length === 0 || value.globs.length > 32) {
    throw new Error(`${where} 的 practiceTarget.globs 必须是 1 至 32 项非空数组。`)
  }
  for (const glob of value.globs) {
    if (typeof glob !== 'string' || glob.length > 260 || !isSafeRelativeSourcePath(glob)) {
      throw new Error(`${where} 的 practiceTarget.globs 包含无效或越界路径。`)
    }
  }
  if (value.allowGlobs !== undefined) {
    if (!Array.isArray(value.allowGlobs) || value.allowGlobs.length > 32) {
      throw new Error(`${where} 的 practiceTarget.allowGlobs 至多 32 项。`)
    }
    for (const glob of value.allowGlobs) {
      if (typeof glob !== 'string' || glob.length > 260 || !isSafeRelativeSourcePath(glob)) {
        throw new Error(`${where} 的 practiceTarget.allowGlobs 包含无效或越界路径。`)
      }
    }
  }
  if (value.prompt !== undefined && (typeof value.prompt !== 'string' || value.prompt.length > 1000)) {
    throw new Error(`${where} 的 practiceTarget.prompt 必须是不超过 1000 字符的字符串。`)
  }
}

/** 校验单个节点并返回其 id。 */
function checkNode(node: unknown, index: number): string {
  if (!isJsonObject(node)) throw new Error(`nodes[${index}] 必须是对象。`)
  if (typeof node.id !== 'string') throw new Error(`nodes[${index}] 缺少字符串 id。`)
  const where = `节点 "${node.id}"`
  if (typeof node.label !== 'string') throw new Error(`${where} 缺少字符串 label。`)
  if (!isFiniteNumber(node.x)) throw new Error(`${where} 的 x 必须是有限数字。`)
  if (!isFiniteNumber(node.y)) throw new Error(`${where} 的 y 必须是有限数字。`)
  for (const field of nodeStringFields) optionalString(node, field, where)
  if (typeof node.href === 'string' && node.href.trim() !== '' && !/^https?:\/\//i.test(node.href.trim())) {
    throw new Error(`${where} 的 href 必须是 http 或 https 链接。`)
  }
  for (const field of nodeStringArrayFields) optionalStringArray(node, field, where)
  for (const field of nodeNumberFields) optionalFiniteNumber(node, field, where)
  optionalBoolean(node, 'carry', where)
  optionalBoolean(node, 'collapsed', where)
  optionalEnum(node, 'shape', nodeShapes, where)
  optionalEnum(node, 'color', frameColors, where)
  optionalEnum(node, 'kind', nodeKinds, where)
  optionalEnum(node, 'certainty', nodeCertainties, where)
  optionalGraphLinkPath(node, 'childGraph', where)
  checkPracticeTarget(node.practiceTarget, where)
  checkSources(node.sources, where)
  return node.id
}

/** 校验单条边，并确认 id 唯一、两端都指向已声明的节点。 */
function checkEdge(edge: unknown, index: number, ids: Set<string>, edgeIds: Set<string>): void {
  if (!isJsonObject(edge)) throw new Error(`edges[${index}] 必须是对象。`)
  if (typeof edge.id !== 'string') throw new Error(`edges[${index}] 缺少字符串 id。`)
  const where = `边 "${edge.id}"`
  if (edgeIds.has(edge.id)) throw new Error(`边 id "${edge.id}" 重复。`)
  edgeIds.add(edge.id)
  if (typeof edge.source !== 'string') throw new Error(`${where} 缺少字符串 source。`)
  if (typeof edge.target !== 'string') throw new Error(`${where} 缺少字符串 target。`)
  if (!ids.has(edge.source)) throw new Error(`${where} 的 source "${edge.source}" 不在 nodes 中。`)
  if (!ids.has(edge.target)) throw new Error(`${where} 的 target "${edge.target}" 不在 nodes 中。`)
  optionalString(edge, 'label', where)
  optionalEnum(edge, 'edgeKind', edgeKinds, where)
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

function validateAndPrepareGraphValue(
  value: unknown,
  fillMissingCoordinates: boolean,
  originalText?: string,
): { graph: GraphRecord; text: string } {
  validateCalls += 1
  if (!isJsonObject(value)) throw new Error('图文件顶层必须是对象。')
  if (value.format !== 'avenlo-graph') throw new Error('图文件 format 必须是 "avenlo-graph"。')
  if (value.version !== 1) throw new Error('图文件 version 必须是数字 1。')
  if (value.name !== undefined && typeof value.name !== 'string') throw new Error('图文件 name 必须是字符串。')
  optionalEnum(value, 'graphType', graphTypes, '图文件')
  optionalGraphLinkPath(value, 'parentGraph', '图文件')
  if (value.parentNodeId !== undefined && (typeof value.parentNodeId !== 'string' || value.parentNodeId.trim() === '')) {
    throw new Error('图文件 parentNodeId 必须是非空字符串。')
  }
  if (!Array.isArray(value.nodes)) throw new Error('图文件 nodes 必须是数组。')
  if (!Array.isArray(value.edges)) throw new Error('图文件 edges 必须是数组。')
  let normalized = false
  const hasStructuredCompound = value.nodes.some(
    node => isJsonObject(node) && (node.kind === 'frame' || node.parentId !== undefined),
  )
  const hasAnyMissingCoords = value.nodes.some(
    node => isJsonObject(node) && (node.x === undefined || node.y === undefined),
  )
  const allMissingCoords = value.nodes.length > 0 && value.nodes.every(
    node => isJsonObject(node) && node.x === undefined && node.y === undefined,
  )
  const allOriginStacked = value.nodes.length > 1 && value.nodes.every(
    node => isJsonObject(node) && node.x === 0 && node.y === 0,
  )
  const runDagAutoLayout = hasStructuredCompound
    ? (hasAnyMissingCoords || allOriginStacked)
    : (value.edges.length > 0 && (allMissingCoords || allOriginStacked))
  const ids = new Set<string>()
  for (const [index, node] of value.nodes.entries()) {
    if (fillMissingCoordinates && isJsonObject(node)) {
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
  const parentById = new Map<string, string>()
  for (const node of value.nodes) {
    if (!isJsonObject(node) || typeof node.id !== 'string' || node.parentId === undefined) continue
    if (typeof node.parentId !== 'string') throw new Error(`节点 "${node.id}" 的 parentId 必须是字符串。`)
    if (node.parentId === node.id) throw new Error(`节点 "${node.id}" 的 parentId 不能指向自身。`)
    if (!ids.has(node.parentId)) throw new Error(`节点 "${node.id}" 的 parentId "${node.parentId}" 不在 nodes 中。`)
    parentById.set(node.id, node.parentId)
  }
  const checkedParents = new Set<string>()
  for (const startId of parentById.keys()) {
    if (checkedParents.has(startId)) continue
    const path = new Set<string>()
    let current: string | undefined = startId
    while (current !== undefined && !checkedParents.has(current)) {
      if (path.has(current)) throw new Error(`节点 "${startId}" 的 parentId 构成循环引用。`)
      path.add(current)
      current = parentById.get(current)
    }
    for (const visited of path) checkedParents.add(visited)
  }
  const edgeIds = new Set<string>()
  value.edges.forEach((edge, index) => { checkEdge(edge, index, ids, edgeIds) })
  const graphType = value.graphType as GraphType | undefined
  if (fillMissingCoordinates && value.nodes.length > 0 && (runDagAutoLayout || hasStructuredCompound)) {
    const typedNodes = value.nodes as Array<Record<string, unknown>>
    if (runDagAutoLayout) {
      layoutCompoundCalls += 1
      const laidOut = layoutCompoundGraph(
        {
          nodes: typedNodes.map(node => ({
            id: node.id as string,
            x: node.x as number,
            y: node.y as number,
            ...(typeof node.width === 'number' ? { width: node.width } : {}),
            ...(typeof node.height === 'number' ? { height: node.height } : {}),
            ...(typeof node.kind === 'string' ? { kind: node.kind } : {}),
            ...(typeof node.shape === 'string' ? { shape: node.shape } : {}),
            ...(typeof node.parentId === 'string' ? { parentId: node.parentId } : {}),
            ...(typeof node.collapsed === 'boolean' ? { collapsed: node.collapsed } : {}),
          })),
          edges: (value.edges as Array<Record<string, unknown>>).map(edge => ({
            id: edge.id as string,
            source: edge.source as string,
            target: edge.target as string,
          })),
        },
        {
          direction: 'auto',
          ignoreGeometricContainment: true,
          ...(graphType === undefined ? {} : { graphType }),
        },
      )
      const byId = new Map(laidOut.map(item => [item.id, item]))
      for (const node of typedNodes) {
        const next = byId.get(node.id as string)
        if (next === undefined) continue
        node.x = next.x
        node.y = next.y
        if (node.kind === 'frame') {
          if (next.width !== undefined) node.width = next.width
          if (next.height !== undefined) node.height = next.height
        }
      }
      normalized = true
    } else {
      const childrenByFrame = new Map<string, Array<Record<string, unknown>>>()
      for (const node of typedNodes) {
        if (typeof node.parentId !== 'string') continue
        const list = childrenByFrame.get(node.parentId) ?? []
        list.push(node)
        childrenByFrame.set(node.parentId, list)
      }
      for (const node of typedNodes) {
        if (node.kind !== 'frame') continue
        const children = childrenByFrame.get(node.id as string)
        if (children === undefined || children.length === 0) continue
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
          const childBox = defaultNodeBox({
            ...(typeof child.kind === 'string' ? { kind: child.kind } : {}),
            ...(typeof child.shape === 'string' ? { shape: child.shape } : {}),
            ...(typeof child.width === 'number' ? { width: child.width } : {}),
            ...(typeof child.height === 'number' ? { height: child.height } : {}),
            ...(typeof child.collapsed === 'boolean' ? { collapsed: child.collapsed } : {}),
          })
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
          normalized = true
        }
      }
    }
  }
  const extra = extraFields(value, topLevelFields)
  const parentGraph = typeof value.parentGraph === 'string' ? value.parentGraph : undefined
  const parentNodeId = typeof value.parentNodeId === 'string' ? value.parentNodeId : undefined
  const graph: GraphRecord = {
    format: 'avenlo-graph', version: 1,
    ...(value.name === undefined ? {} : { name: value.name }),
    ...(graphType === undefined ? {} : { graphType }),
    ...(parentGraph === undefined ? {} : { parentGraph }),
    ...(parentNodeId === undefined ? {} : { parentNodeId }),
    nodes: value.nodes,
    edges: value.edges,
    ...(extra === undefined ? {} : { extra }),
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
