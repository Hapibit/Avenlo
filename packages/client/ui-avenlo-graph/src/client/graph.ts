/** Stable graph file structures and React Flow conversion helpers. */
import type {
  EdgeKind, FrameColor, GraphPracticeTarget, GraphSourceKind, GraphSourceRef, GraphType,
  MaterialKind, NodeCertainty, NodeKind, NodeShape,
} from '@deepseek-ai/dsh-avenlo-graph/types'
import type { Edge, Node } from '@xyflow/react'
import { parseMathPlotSpec, type MathPlotSpec } from './math-plot-core.ts'

export type {
  EdgeKind, FrameColor, GraphPracticeTarget, GraphSourceKind, GraphSourceRef, GraphType,
  MaterialKind, MathPlotSpec, NodeCertainty, NodeKind, NodeShape,
}

let graphIdSequence = 0

/**
 * Generate a collision-free node or edge identifier combining base-36 timestamp and a monotonic sequence.
 * @param prefix - Short entity prefix such as `'n'`, `'e'`, `'f'`, `'s'`, or `'m'`.
 * @returns Unique identifier safe under same-millisecond batch creation.
 */
export function nextGraphId(prefix = 'n'): string {
  graphIdSequence += 1
  return `${prefix}-${Date.now().toString(36)}-${graphIdSequence.toString(36)}`
}

/** Supported top-level graph categories (six layered product types plus general). */
export const GRAPH_TYPES: readonly GraphType[] = [
  'knowledge',
  'architecture',
  'exploration',
  'practice',
  'project',
  'dialogue',
  'general',
]

/**
 * Narrow an unknown JSON value to a supported {@link GraphType}.
 * @param value - Candidate `graphType` field value from a parsed graph document.
 * @returns `true` when `value` is a recognized graph category.
 */
export const isGraphType = (value: unknown): value is GraphType =>
  typeof value === 'string' && (GRAPH_TYPES as readonly string[]).includes(value)

/** Supported visual shapes for standard card nodes. */
export const NODE_SHAPES: readonly NodeShape[] = [
  'card', 'process', 'decision', 'startend', 'state', 'class', 'entity',
  'sequence', 'actor', 'usecase', 'component', 'database', 'server', 'cloud',
]

/**
 * Narrow an unknown JSON value to a supported {@link NodeShape}.
 * @param value - Candidate field value from a parsed graph document.
 * @returns `true` when `value` is a recognized node shape.
 */
export const isNodeShape = (value: unknown): value is NodeShape =>
  typeof value === 'string' && (NODE_SHAPES as readonly string[]).includes(value)

/** Supported citation source carrier kinds on a node. */
export const GRAPH_SOURCE_KINDS: readonly GraphSourceKind[] = ['file', 'kb', 'url', 'session']

/** Max file size accepted when dropping attachments onto a graph canvas. */
export const MAX_GRAPH_ATTACHMENT_BYTES = 8 * 1024 * 1024

/** Allowed extensions when dropping files onto a graph canvas (kept identical to host). */
export const GRAPH_ATTACHMENT_EXTENSION_PATTERN =
  /\.(?:pdf|docx?|xlsx?|pptx?|png|jpe?g|gif|webp|txt|md|csv)$/iu

/**
 * Narrow an unknown JSON value to a supported {@link GraphSourceKind}.
 * @param value - Candidate `kind` field on a source citation entry.
 * @returns `true` when `value` is a recognized source carrier kind.
 */
export const isGraphSourceKind = (value: unknown): value is GraphSourceKind =>
  typeof value === 'string' && (GRAPH_SOURCE_KINDS as readonly string[]).includes(value)

/** Supported epistemic certainty levels on a node. */
export const NODE_CERTAINTIES: readonly NodeCertainty[] = ['verified', 'inferred', 'uncertain']

/**
 * Narrow an unknown JSON value to a supported {@link NodeCertainty}.
 * @param value - Candidate `certainty` field on a node.
 * @returns `true` when `value` is a recognized certainty level.
 */
export const isNodeCertainty = (value: unknown): value is NodeCertainty =>
  typeof value === 'string' && (NODE_CERTAINTIES as readonly string[]).includes(value)

/**
 * Validate a relative workspace path on a `file` or `kb` source citation.
 * Rejects blank paths, NUL bytes, leading slashes, drive letters, URI schemes, and `..` segments.
 * @param path - Candidate relative path string.
 * @returns `true` when `path` stays safely relative.
 */
export function isSafeRelativeSourcePath(path: string): boolean {
  const trimmed = path.trim()
  if (trimmed === '' || path.includes('\0')) return false
  if (trimmed.startsWith('/') || trimmed.startsWith('\\')) return false
  if (/^[a-zA-Z]:/.test(trimmed) || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return false
  return trimmed.split(/[\\/]+/).every(segment => segment !== '..')
}

/**
 * Format one {@link GraphSourceRef} location string for display in badges and inspectors.
 * @param source - Validated node source citation.
 * @returns Compact human-readable location such as `src/index.ts:42` or `guide.pdf p.3`.
 */
export function formatSourceRef(source: GraphSourceRef): string {
  if (source.path !== undefined) {
    const suffix = source.line !== undefined
      ? `:${String(source.line)}`
      : source.page !== undefined
        ? ` p.${String(source.page)}`
        : ''
    return `${source.path}${suffix}`
  }
  if (source.href !== undefined) return source.href.trim()
  return source.label
}

/** Original fields carried inside client data; they are not graph-file fields. */
interface CarriedFields {
  /** Explicit document name, kept separate from the file name. */
  name?: string
  /** Explicit top-level graph category. */
  graphType?: GraphType
  /** Workspace-relative parent `.graph.json` path when this graph is a child subgraph. */
  parentGraph?: string
  /** Identifier of the node or frame inside `parentGraph` that owns this child subgraph. */
  parentNodeId?: string
  /** Unknown top-level fields. */
  file?: Readonly<Record<string, unknown>>
  /** Unknown fields on one node or edge. */
  node?: Readonly<Record<string, unknown>>
}

/** Round-trip metadata shared by React Flow node data. */
interface CarriedData extends Record<string, unknown> {
  carried?: CarriedFields
}

/** React Flow payload for standard diagram cards. */
export interface GraphNodeData extends CarriedData {
  label: string
  description?: string
  /** Visual vocabulary; absent means the default question/answer card. */
  shape?: NodeShape
  attributes?: string[]
  methods?: string[]
  participants?: string[]
  messages?: string[]
  sources?: GraphSourceRef[]
  certainty?: NodeCertainty
  /** Linked workspace child `.graph.json` path for subgraph drill-down. */
  childGraph?: string
  /** Practice-protection scope bound to this node for guided practice. */
  practiceTarget?: GraphPracticeTarget
  /** Optional interactive math plot specification rendered inside the node card. */
  mathPlot?: MathPlotSpec
  /** When `true`, renders the standard card in its compact collapsed state. */
  collapsed?: boolean
}

/** A frame is a labelled background region: it never wires into the graph. */
export interface GraphFrameData extends CarriedData {
  label: string
  color: FrameColor
  /** Dragging the frame takes its members along; new frames start unlinked. */
  carry: boolean
  sources?: GraphSourceRef[]
  /** Linked workspace child `.graph.json` path for region drill-down. */
  childGraph?: string
  /** Practice-protection scope bound to this region. */
  practiceTarget?: GraphPracticeTarget
  /** When `true`, member nodes inside this region are hidden on the canvas. */
  collapsed?: boolean
  /** Render-only count of member nodes hidden while `collapsed` is `true`. */
  hiddenCount?: number
}

/** ThoughtDAG's fixed frame palette; color is wayfinding, never decoration. */
export const FRAME_COLORS: readonly FrameColor[] = ['gray', 'violet', 'amber', 'green', 'sky', 'rose']

/** A dropped material: a note, an attached file, or a link. */
export interface GraphMaterialData extends CarriedData {
  label: string
  material: MaterialKind
  content?: string
  href?: string
  fileName?: string
  mime?: string
}

/** Standard card node in React Flow state. */
export type GraphNode = Node<GraphNodeData, 'graph'>
/** Background frame region node in React Flow state. */
export type GraphFrameNode = Node<GraphFrameData, 'frame'>
/** Dropped material node in React Flow state. */
export type GraphMaterialNode = Node<GraphMaterialData, 'material'>
/** Union of all node variants rendered on the Avenlo graph canvas. */
export type AnyGraphNode = GraphNode | GraphFrameNode | GraphMaterialNode

/**
 * Resolve the workspace subgraph path from a card or frame `data` payload.
 * Prefers a safe relative `childGraph` ending in `.graph.json`, then falls back to `sources`.
 * @param data - Card or frame node data payload.
 * @returns The first safe relative `.graph.json` link, if any.
 */
export function linkedGraphOfData(data: {
  readonly childGraph?: string | undefined
  readonly sources?: readonly GraphSourceRef[] | undefined
}): string | undefined {
  const direct = data.childGraph?.trim()
  if (direct !== undefined && /\.graph\.json$/iu.test(direct) && isSafeRelativeSourcePath(direct)) {
    return direct
  }
  return data.sources?.find(source => source.kind === 'file' && source.path !== undefined
    && /\.graph\.json$/iu.test(source.path) && isSafeRelativeSourcePath(source.path))?.path
}

/**
 * Resolve the workspace subgraph linked by a selected card or region.
 * Prefers a safe relative `node.data.childGraph` ending in `.graph.json`, then falls back to `sources`.
 * @param node - Selected canvas node.
 * @returns The first safe relative `.graph.json` link, if any.
 */
export function linkedWorkspaceGraph(node: AnyGraphNode): string | undefined {
  if (node.type === 'material') return undefined
  return linkedGraphOfData(node.data)
}
/** Supported edge relationship kinds. */
export const EDGE_KINDS: readonly EdgeKind[] = ['association', 'inheritance', 'aggregation', 'composition', 'dependency']
/**
 * Narrow an unknown JSON value to a supported {@link EdgeKind}.
 * @param value - Candidate `edgeKind` field value from a parsed graph document.
 * @returns `true` when `value` is a recognized edge relationship kind.
 */
export const isEdgeKind = (value: unknown): value is EdgeKind =>
  typeof value === 'string' && (EDGE_KINDS as readonly string[]).includes(value)
/** React Flow edge payload carrying relationship kind and round-trip metadata. */
export interface GraphEdgeData extends CarriedData { kind?: EdgeKind }
/** Edge record rendered on the Avenlo graph canvas. */
export type GraphEdge = Edge<GraphEdgeData>

/** One stored node; `extra` holds unknown-file fields from parsing, and `fromGraph` writes them back flat. */
export interface GraphNodeRecord {
  id: string
  label: string
  description?: string
  x: number
  y: number
  parentId?: string
  kind?: NodeKind
  shape?: NodeShape
  attributes?: string[]
  methods?: string[]
  participants?: string[]
  messages?: string[]
  width?: number
  content?: string
  href?: string
  fileName?: string
  mime?: string
  height?: number
  color?: FrameColor
  carry?: boolean
  collapsed?: boolean
  sources?: GraphSourceRef[]
  certainty?: NodeCertainty
  childGraph?: string
  practiceTarget?: GraphPracticeTarget
  mathPlot?: MathPlotSpec
  /** Unknown-file fields collected while parsing; `fromGraph` writes them back flat. */
  extra?: Readonly<Record<string, unknown>>
}

/** One stored edge; `extra` holds unknown-file fields from parsing, and `fromGraph` writes them back flat. */
export interface GraphEdgeRecord {
  id: string
  source: string
  target: string
  label?: string
  edgeKind?: EdgeKind
  /** Unknown-file fields collected while parsing; `fromGraph` writes them back flat. */
  extra?: Readonly<Record<string, unknown>>
}

/** Top-level `.graph.json` document representation in the client workbench. */
export interface GraphFile {
  format: 'avenlo-graph'
  version: 1
  name?: string
  graphType?: GraphType
  parentGraph?: string
  parentNodeId?: string
  nodes: GraphNodeRecord[]
  edges: GraphEdgeRecord[]
  /** Unknown top-level fields collected while parsing; `fromGraph` writes them back flat. */
  extra?: Readonly<Record<string, unknown>>
}

/** Top-level document metadata preserved across edits even when all nodes are removed. */
export interface GraphDocumentMeta {
  readonly name?: string
  readonly graphType?: GraphType
  readonly parentGraph?: string
  readonly parentNodeId?: string
  readonly extra?: Readonly<Record<string, unknown>>
}

const DEFAULT_FRAME_WIDTH = 360
const DEFAULT_FRAME_HEIGHT = 240
const emptyGraphCarried = new WeakMap<readonly AnyGraphNode[], CarriedFields>()

/**
 * Create the three-node starter sample graph for an uninitialized session canvas.
 * @returns Starter `.graph.json` payload.
 */
export const emptyGraph = (): GraphFile => ({
  format: 'avenlo-graph',
  version: 1,
  nodes: [
    { id: 'start', label: '开始', x: 40, y: 160, shape: 'startend' },
    { id: 'step', label: '处理', x: 320, y: 170, shape: 'process' },
    { id: 'choice', label: '判断', x: 600, y: 130, shape: 'decision' },
  ],
  edges: [
    { id: 'e1', source: 'start', target: 'step' },
    { id: 'e2', source: 'step', target: 'choice' },
  ],
})

/**
 * Narrow a canvas node to a background frame node.
 * @param node - React Flow node on the Avenlo canvas.
 * @returns `true` when `node` is a frame region.
 */
export const isFrameNode = (node: AnyGraphNode): node is GraphFrameNode => node.type === 'frame'
/**
 * Narrow a canvas node to a dropped material node.
 * @param node - React Flow node on the Avenlo canvas.
 * @returns `true` when `node` is a material item.
 */
export const isMaterialNode = (node: AnyGraphNode): node is GraphMaterialNode => node.type === 'material'

/** Supported material node subtypes. */
export const MATERIAL_KINDS: readonly MaterialKind[] = ['note', 'file', 'link']

/** Supported non-card stored node kinds (`frame` plus material subtypes). */
export const NODE_KINDS: readonly NodeKind[] = ['frame', ...MATERIAL_KINDS]

/**
 * Narrow a stored kind to the material family.
 * @param value - Candidate `kind` field value.
 * @returns `true` when `value` is a material subtype.
 */
export const isMaterialKind = (value: unknown): value is MaterialKind =>
  typeof value === 'string' && (MATERIAL_KINDS as readonly string[]).includes(value)

const isFrameColor = (value: unknown): value is FrameColor =>
  typeof value === 'string' && (FRAME_COLORS as readonly string[]).includes(value)

const isNodeKind = (value: unknown): value is NodeKind =>
  typeof value === 'string' && (NODE_KINDS as readonly string[]).includes(value)

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function optionalString(row: Record<string, unknown>, field: string, where: string): string | undefined {
  const value = row[field]
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new Error(`${where} field "${field}" must be a string.`)
  return value
}

function optionalFiniteNumber(row: Record<string, unknown>, field: string, where: string): number | undefined {
  const value = row[field]
  if (value === undefined) return undefined
  if (!isFiniteNumber(value)) throw new Error(`${where} field "${field}" must be a finite number.`)
  return value
}

function optionalBoolean(row: Record<string, unknown>, field: string, where: string): boolean | undefined {
  const value = row[field]
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') throw new Error(`${where} field "${field}" must be a boolean.`)
  return value
}

function optionalStringArray(row: Record<string, unknown>, field: string, where: string): string[] | undefined {
  const value = row[field]
  if (value === undefined) return undefined
  if (!Array.isArray(value)) {
    throw new Error(`${where} field "${field}" must be a string array.`)
  }
  return value.map((item) => {
    if (typeof item !== 'string') throw new Error(`${where} field "${field}" must be a string array.`)
    return item
  })
}

function parseSources(value: unknown, where: string): GraphSourceRef[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new Error(`${where} field "sources" must be an array.`)
  return value.map((item, index) => {
    const at = `${where} sources[${String(index)}]`
    if (!isJsonObject(item)) throw new Error(`${at} must be an object.`)
    if (!isGraphSourceKind(item.kind)) {
      throw new Error(`${at}.kind is not supported: ${JSON.stringify(item.kind)}.`)
    }
    if (typeof item.label !== 'string' || item.label.trim() === '') {
      throw new Error(`${at}.label must be a non-empty string.`)
    }
    if (item.path !== undefined && (typeof item.path !== 'string' || !isSafeRelativeSourcePath(item.path))) {
      throw new Error(`${at}.path must be a safe relative path.`)
    }
    if (item.line !== undefined && (typeof item.line !== 'number' || !Number.isSafeInteger(item.line) || item.line < 1)) {
      throw new Error(`${at}.line must be a positive integer.`)
    }
    if (item.page !== undefined && (typeof item.page !== 'number' || !Number.isSafeInteger(item.page) || item.page < 1)) {
      throw new Error(`${at}.page must be a positive integer.`)
    }
    if (item.href !== undefined && (typeof item.href !== 'string' || !/^https?:\/\//i.test(item.href.trim()))) {
      throw new Error(`${at}.href must use http or https.`)
    }
    return {
      kind: item.kind,
      label: item.label,
      ...(item.path === undefined ? {} : { path: item.path }),
      ...(item.line === undefined ? {} : { line: item.line }),
      ...(item.page === undefined ? {} : { page: item.page }),
      ...(item.href === undefined ? {} : { href: item.href }),
    }
  })
}

function optionalGraphLinkPath(row: Record<string, unknown>, field: string, where: string): string | undefined {
  const value = row[field]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !isSafeRelativeSourcePath(value) || !/\.graph\.json$|\.json$/iu.test(value.trim())) {
    throw new Error(`${where} field "${field}" must be a safe relative .graph.json / .json path.`)
  }
  return value
}

function parsePracticeTarget(value: unknown, where: string): GraphPracticeTarget | undefined {
  if (value === undefined) return undefined
  if (!isJsonObject(value)) throw new Error(`${where} field "practiceTarget" must be an object.`)
  if (!Array.isArray(value.globs) || value.globs.length === 0 || value.globs.length > 32) {
    throw new Error(`${where} practiceTarget.globs must contain 1 to 32 entries.`)
  }
  const globs = value.globs.map((glob) => {
    if (typeof glob !== 'string' || glob.length > 260 || !isSafeRelativeSourcePath(glob)) {
      throw new Error(`${where} practiceTarget.globs contains an invalid relative path.`)
    }
    return glob
  })
  let allowGlobs: string[] | undefined
  if (value.allowGlobs !== undefined) {
    if (!Array.isArray(value.allowGlobs) || value.allowGlobs.length > 32) {
      throw new Error(`${where} practiceTarget.allowGlobs must contain at most 32 entries.`)
    }
    allowGlobs = value.allowGlobs.map((glob) => {
      if (typeof glob !== 'string' || glob.length > 260 || !isSafeRelativeSourcePath(glob)) {
        throw new Error(`${where} practiceTarget.allowGlobs contains an invalid relative path.`)
      }
      return glob
    })
  }
  let prompt: string | undefined
  if (value.prompt !== undefined) {
    if (typeof value.prompt !== 'string' || value.prompt.length > 1000) {
      throw new Error(`${where} practiceTarget.prompt must be a string up to 1000 chars.`)
    }
    prompt = value.prompt
  }
  return {
    globs,
    ...(allowGlobs === undefined ? {} : { allowGlobs }),
    ...(prompt === undefined ? {} : { prompt }),
  }
}

/** Collect unrecognized document fields so parsing can carry them losslessly. */
function extraFields(row: Record<string, unknown>, known: ReadonlySet<string>): Record<string, unknown> | undefined {
  // Null prototype keeps JSON keys such as `__proto__` as own fields instead of hitting the setter.
  const extra = Object.create(null) as Record<string, unknown>
  let found = false
  for (const [key, value] of Object.entries(row)) {
    if (known.has(key)) continue
    if (key === 'extra' && isJsonObject(value)) {
      for (const [k, v] of Object.entries(value)) if (!known.has(k)) { extra[k] = v; found = true }
    } else { extra[key] = value; found = true }
  }
  return found ? extra : undefined
}

const NODE_KEYS: ReadonlySet<string> = new Set([
  'id', 'label', 'description', 'x', 'y', 'parentId', 'kind', 'shape', 'attributes', 'methods',
  'participants', 'messages', 'width', 'height', 'color', 'carry', 'collapsed',
  'content', 'href', 'fileName', 'mime', 'sources', 'certainty', 'childGraph', 'practiceTarget', 'mathPlot',
])
const EDGE_KEYS: ReadonlySet<string> = new Set(['id', 'source', 'target', 'label', 'edgeKind'])
const FILE_KEYS: ReadonlySet<string> = new Set([
  'format', 'version', 'name', 'graphType', 'parentGraph', 'parentNodeId', 'nodes', 'edges',
])

const FRAME_FIELDS: ReadonlySet<string> = new Set([
  'id', 'label', 'x', 'y', 'parentId', 'kind', 'width', 'height', 'color', 'carry', 'collapsed', 'sources',
  'childGraph', 'practiceTarget',
])
const MATERIAL_FIELDS: ReadonlySet<string> = new Set([
  'id', 'label', 'x', 'y', 'parentId', 'kind', 'content', 'href', 'fileName', 'mime',
])
const GRAPH_FIELDS: ReadonlySet<string> = new Set([
  'id', 'label', 'x', 'y', 'parentId', 'description', 'shape', 'attributes', 'methods',
  'participants', 'messages', 'sources', 'certainty', 'childGraph', 'practiceTarget', 'mathPlot', 'collapsed',
])

/** Fields a React Flow node cannot render but must round-trip, including unknown-file fields. */
function residualFields(record: GraphNodeRecord, rendered: ReadonlySet<string>): Record<string, unknown> | undefined {
  const residual: Record<string, unknown> = { ...(record.extra ?? {}) }
  let found = Object.keys(residual).length > 0
  for (const [key, value] of Object.entries(record)) {
    if (key === 'extra' || rendered.has(key) || value === undefined) continue
    residual[key] = value
    found = true
  }
  return found ? residual : undefined
}

/** Validate and normalize one node; unrecognized fields move into `extra`. */
function parseNode(node: unknown, index: number): GraphNodeRecord {
  if (!isJsonObject(node)) throw new Error(`nodes[${index}] must be an object.`)
  const id = node.id
  if (typeof id !== 'string') throw new Error(`nodes[${index}] requires a string id.`)
  const where = `node "${id}"`
  const label = node.label
  if (typeof label !== 'string') throw new Error(`${where} requires a string label.`)
  const x = node.x
  const y = node.y
  if (!isFiniteNumber(x)) throw new Error(`${where} x must be a finite number.`)
  if (!isFiniteNumber(y)) throw new Error(`${where} y must be a finite number.`)
  const kind = node.kind
  if (kind !== undefined && !isNodeKind(kind)) throw new Error(`${where} kind is not supported: ${JSON.stringify(kind)}.`)
  const shape = node.shape
  if (shape !== undefined && !isNodeShape(shape)) throw new Error(`${where} shape is not supported: ${JSON.stringify(shape)}.`)
  const color = node.color
  if (color !== undefined && !isFrameColor(color)) throw new Error(`${where} color is not supported: ${JSON.stringify(color)}.`)
  const certainty = node.certainty
  if (certainty !== undefined && !isNodeCertainty(certainty)) throw new Error(`${where} certainty is not supported: ${JSON.stringify(certainty)}.`)
  const description = optionalString(node, 'description', where)
  const attributes = optionalStringArray(node, 'attributes', where)
  const methods = optionalStringArray(node, 'methods', where)
  const participants = optionalStringArray(node, 'participants', where)
  const messages = optionalStringArray(node, 'messages', where)
  const width = optionalFiniteNumber(node, 'width', where)
  const height = optionalFiniteNumber(node, 'height', where)
  const carry = optionalBoolean(node, 'carry', where)
  const collapsed = optionalBoolean(node, 'collapsed', where)
  const content = optionalString(node, 'content', where)
  const href = optionalString(node, 'href', where)
  if (href !== undefined && href.trim() !== '' && !/^https?:\/\//i.test(href.trim())) {
    throw new Error(`${where} field "href" must use http or https.`)
  }
  const fileName = optionalString(node, 'fileName', where)
  const mime = optionalString(node, 'mime', where)
  const parentId = optionalString(node, 'parentId', where)
  const sources = parseSources(node.sources, where)
  const childGraph = optionalGraphLinkPath(node, 'childGraph', where)
  const practiceTarget = parsePracticeTarget(node.practiceTarget, where)
  const mathPlot = parseMathPlotSpec(node.mathPlot)
  const extra = extraFields(node, NODE_KEYS)
  return {
    id,
    label,
    x,
    y,
    ...(parentId === undefined ? {} : { parentId }),
    ...(description === undefined ? {} : { description }),
    ...(kind === undefined ? {} : { kind }),
    ...(shape === undefined ? {} : { shape }),
    ...(attributes === undefined ? {} : { attributes }),
    ...(methods === undefined ? {} : { methods }),
    ...(participants === undefined ? {} : { participants }),
    ...(messages === undefined ? {} : { messages }),
    ...(width === undefined ? {} : { width }),
    ...(height === undefined ? {} : { height }),
    ...(color === undefined ? {} : { color }),
    ...(carry === undefined ? {} : { carry }),
    ...(collapsed === undefined ? {} : { collapsed }),
    ...(content === undefined ? {} : { content }),
    ...(href === undefined ? {} : { href }),
    ...(fileName === undefined ? {} : { fileName }),
    ...(mime === undefined ? {} : { mime }),
    ...(sources === undefined ? {} : { sources }),
    ...(certainty === undefined ? {} : { certainty }),
    ...(childGraph === undefined ? {} : { childGraph }),
    ...(practiceTarget === undefined ? {} : { practiceTarget }),
    ...(mathPlot === undefined ? {} : { mathPlot }),
    ...(extra === undefined ? {} : { extra }),
  }
}

/** Validate and normalize one edge; unrecognized fields move into `extra`. */
function parseEdge(edge: unknown, index: number): GraphEdgeRecord {
  if (!isJsonObject(edge)) throw new Error(`edges[${index}] must be an object.`)
  const id = edge.id
  if (typeof id !== 'string') throw new Error(`edges[${index}] requires a string id.`)
  const where = `edge "${id}"`
  const source = edge.source
  const target = edge.target
  if (typeof source !== 'string') throw new Error(`${where} requires a string source.`)
  if (typeof target !== 'string') throw new Error(`${where} requires a string target.`)
  const label = optionalString(edge, 'label', where)
  const edgeKind = edge.edgeKind
  if (edgeKind !== undefined && !isEdgeKind(edgeKind)) throw new Error(`${where} edgeKind is not supported: ${JSON.stringify(edgeKind)}.`)
  const extra = extraFields(edge, EDGE_KEYS)
  return {
    id,
    source,
    target,
    ...(label === undefined ? {} : { label }),
    ...(edgeKind === undefined ? {} : { edgeKind }),
    ...(extra === undefined ? {} : { extra }),
  }
}

/** Read carried round-trip metadata from React Flow node or edge data. */
function carriedFieldsOf(data: Record<string, unknown>): CarriedFields | undefined {
  const value = data.carried
  if (!isJsonObject(value)) return undefined
  return {
    ...(typeof value.name === 'string' ? { name: value.name } : {}),
    ...(isGraphType(value.graphType) ? { graphType: value.graphType } : {}),
    ...(typeof value.parentGraph === 'string' ? { parentGraph: value.parentGraph } : {}),
    ...(typeof value.parentNodeId === 'string' && value.parentNodeId.trim() !== '' ? { parentNodeId: value.parentNodeId } : {}),
    ...(isJsonObject(value.file) ? { file: value.file } : {}),
    ...(isJsonObject(value.node) ? { node: value.node } : {}),
  }
}

/**
 * Convert a parsed {@link GraphFile} into React Flow nodes while preserving round-trip metadata.
 * @param graph - Parsed `.graph.json` document.
 * @returns React Flow nodes for the canvas.
 */
export const toNodes = (graph: GraphFile): AnyGraphNode[] => {
  const shared: CarriedFields = {
    ...(graph.name === undefined ? {} : { name: graph.name }),
    ...(graph.graphType === undefined ? {} : { graphType: graph.graphType }),
    ...(graph.parentGraph === undefined ? {} : { parentGraph: graph.parentGraph }),
    ...(graph.parentNodeId === undefined ? {} : { parentNodeId: graph.parentNodeId }),
    ...(graph.extra === undefined ? {} : { file: graph.extra }),
  }
  const carriedFor = (record: GraphNodeRecord, rendered: ReadonlySet<string>): CarriedFields | undefined => {
    const residual = residualFields(record, rendered)
    const carried: CarriedFields = {
      ...shared,
      ...(residual === undefined ? {} : { node: residual }),
    }
    return Object.keys(carried).length === 0 ? undefined : carried
  }
  const result = graph.nodes.map<AnyGraphNode>((node) => {
    if (node.kind === 'frame') {
      const carried = carriedFor(node, FRAME_FIELDS)
      return {
        id: node.id,
        type: 'frame',
        position: { x: node.x, y: node.y },
        ...(node.parentId === undefined ? {} : { parentId: node.parentId }),
        width: node.width ?? DEFAULT_FRAME_WIDTH,
        height: node.height ?? DEFAULT_FRAME_HEIGHT,
        zIndex: -1,
        data: {
          label: node.label,
          color: node.color ?? 'gray',
          carry: node.carry ?? false,
          ...(node.sources === undefined ? {} : { sources: node.sources }),
          ...(node.childGraph === undefined ? {} : { childGraph: node.childGraph }),
          ...(node.practiceTarget === undefined ? {} : { practiceTarget: node.practiceTarget }),
          ...(node.collapsed === undefined ? {} : { collapsed: node.collapsed }),
          ...(carried === undefined ? {} : { carried }),
        },
      }
    }
    if (isMaterialKind(node.kind)) {
      const carried = carriedFor(node, MATERIAL_FIELDS)
      return {
        id: node.id,
        type: 'material',
        position: { x: node.x, y: node.y },
        ...(node.parentId === undefined ? {} : { parentId: node.parentId }),
        data: {
          label: node.label,
          material: node.kind,
          ...(node.content === undefined ? {} : { content: node.content }),
          ...(node.href === undefined ? {} : { href: node.href }),
          ...(node.fileName === undefined ? {} : { fileName: node.fileName }),
          ...(node.mime === undefined ? {} : { mime: node.mime }),
          ...(carried === undefined ? {} : { carried }),
        },
      }
    }
    const carried = carriedFor(node, GRAPH_FIELDS)
    return {
      id: node.id,
      type: 'graph',
      position: { x: node.x, y: node.y },
      ...(node.parentId === undefined ? {} : { parentId: node.parentId }),
      data: {
        label: node.label,
        ...(node.description === undefined ? {} : { description: node.description }),
        ...(node.shape === undefined ? {} : { shape: node.shape }),
        ...(node.attributes === undefined ? {} : { attributes: node.attributes }),
        ...(node.methods === undefined ? {} : { methods: node.methods }),
        ...(node.participants === undefined ? {} : { participants: node.participants }),
        ...(node.messages === undefined ? {} : { messages: node.messages }),
        ...(node.sources === undefined ? {} : { sources: node.sources }),
        ...(node.certainty === undefined ? {} : { certainty: node.certainty }),
        ...(node.childGraph === undefined ? {} : { childGraph: node.childGraph }),
        ...(node.practiceTarget === undefined ? {} : { practiceTarget: node.practiceTarget }),
        ...(node.mathPlot === undefined ? {} : { mathPlot: node.mathPlot }),
        ...(node.collapsed === undefined ? {} : { collapsed: node.collapsed }),
        ...(carried === undefined ? {} : { carried }),
      },
    }
  })
  if (result.length === 0 && Object.keys(shared).length > 0) {
    emptyGraphCarried.set(result, shared)
  }
  return result
}

/**
 * Convert a parsed {@link GraphFile} into React Flow edges with port routing and carried fields.
 * @param graph - Parsed `.graph.json` document.
 * @returns React Flow edges for the canvas.
 */
export const toEdges = (graph: GraphFile): GraphEdge[] => {
  const byId = new Map(graph.nodes.map(node => [node.id, node]))
  return graph.edges.map((edge) => {
    const source = byId.get(edge.source)
    const target = byId.get(edge.target)
    // A clearly downward pair leaves the bottom port and enters the top one;
    // sideways and back edges keep React Flow's side ports so an upward loop
    // never shares the forward edge's bottom port.
    const downward = source !== undefined && target !== undefined
      && target.y > source.y
      && Math.abs(target.y - source.y) > Math.abs(target.x - source.x) * 0.75
    const ports = downward ? { sourceHandle: 'bottom', targetHandle: 'top' } : {}
    const data: GraphEdgeData = {
      ...(edge.edgeKind === undefined ? {} : { kind: edge.edgeKind }),
      ...(edge.extra === undefined ? {} : { carried: { node: edge.extra } }),
    }
    return {
      id: edge.id,
      source: edge.source,
      target: edge.target,
      type: 'smoothstep',
      ...ports,
      ...(edge.label === undefined ? {} : { label: edge.label }),
      ...(Object.keys(data).length === 0 ? {} : { data }),
    }
  })
}

/**
 * Serialize React Flow nodes and edges back into a `.graph.json` payload, writing unknown fields flat.
 * @param nodes - Current canvas nodes.
 * @param edges - Current canvas edges.
 * @param fileName - Fallback document name when no explicit `name` was carried.
 * @param meta - Optional document metadata retained when `nodes` was replaced with a fresh empty array.
 * @returns Serializable `.graph.json` object.
 */
export const fromGraph = (
  nodes: readonly AnyGraphNode[],
  edges: readonly GraphEdge[],
  fileName?: string,
  meta?: GraphDocumentMeta,
): GraphFile => {
  const first = nodes.map(node => carriedFieldsOf(node.data)).find(item => item !== undefined)
    ?? emptyGraphCarried.get(nodes)
  const fileExtra = first?.file ?? meta?.extra
  const name = first?.name ?? meta?.name ?? fileName
  const graphType = meta?.graphType ?? first?.graphType
  const parentGraph = meta?.parentGraph ?? first?.parentGraph
  const parentNodeId = meta?.parentNodeId ?? first?.parentNodeId
  return {
    ...(fileExtra ?? {}),
    format: 'avenlo-graph',
    version: 1,
    ...(name === undefined ? {} : { name }),
    ...(graphType === undefined ? {} : { graphType }),
    ...(parentGraph === undefined ? {} : { parentGraph }),
    ...(parentNodeId === undefined ? {} : { parentNodeId }),
    nodes: nodes.map((node) => {
      const extra = carriedFieldsOf(node.data)?.node
      const parentIdField = typeof node.parentId === 'string' ? { parentId: node.parentId } : {}
      if (isFrameNode(node)) {
        const collapsed = node.data.collapsed
        const frameWidth = collapsed === true
          ? (node.width ?? DEFAULT_FRAME_WIDTH)
          : (node.width ?? node.measured?.width ?? DEFAULT_FRAME_WIDTH)
        const frameHeight = collapsed === true
          ? (node.height ?? DEFAULT_FRAME_HEIGHT)
          : (node.height ?? node.measured?.height ?? DEFAULT_FRAME_HEIGHT)
        return {
          ...(extra ?? {}),
          id: node.id,
          label: node.data.label,
          x: node.position.x,
          y: node.position.y,
          ...parentIdField,
          kind: 'frame' as const,
          width: frameWidth,
          height: frameHeight,
          color: node.data.color,
          carry: node.data.carry,
          ...(node.data.sources === undefined ? {} : { sources: node.data.sources }),
          ...(node.data.childGraph === undefined ? {} : { childGraph: node.data.childGraph }),
          ...(node.data.practiceTarget === undefined ? {} : { practiceTarget: node.data.practiceTarget }),
          ...(collapsed === undefined ? {} : { collapsed }),
        }
      }
      if (isMaterialNode(node)) {
        return {
          ...(extra ?? {}),
          id: node.id,
          label: node.data.label,
          x: node.position.x,
          y: node.position.y,
          ...parentIdField,
          kind: node.data.material,
          ...(node.data.content === undefined ? {} : { content: node.data.content }),
          ...(node.data.href === undefined ? {} : { href: node.data.href }),
          ...(node.data.fileName === undefined ? {} : { fileName: node.data.fileName }),
          ...(node.data.mime === undefined ? {} : { mime: node.data.mime }),
        }
      }
      return {
        ...(extra ?? {}),
        id: node.id,
        label: typeof node.data.label === 'string' ? node.data.label : node.id,
        ...(typeof node.data.description === 'string' ? { description: node.data.description } : {}),
        ...(node.data.shape === undefined ? {} : { shape: node.data.shape }),
        ...(node.data.attributes === undefined ? {} : { attributes: node.data.attributes }),
        ...(node.data.methods === undefined ? {} : { methods: node.data.methods }),
        ...(node.data.participants === undefined ? {} : { participants: node.data.participants }),
        ...(node.data.messages === undefined ? {} : { messages: node.data.messages }),
        ...(node.data.sources === undefined ? {} : { sources: node.data.sources }),
        ...(node.data.certainty === undefined ? {} : { certainty: node.data.certainty }),
        ...(node.data.childGraph === undefined ? {} : { childGraph: node.data.childGraph }),
        ...(node.data.practiceTarget === undefined ? {} : { practiceTarget: node.data.practiceTarget }),
        ...(node.data.mathPlot === undefined ? {} : { mathPlot: node.data.mathPlot }),
        ...(node.data.collapsed === undefined ? {} : { collapsed: node.data.collapsed }),
        ...parentIdField,
        x: node.position.x,
        y: node.position.y,
      }
    }),
    edges: edges.map((edge) => {
      const extra = edge.data === undefined ? undefined : carriedFieldsOf(edge.data)?.node
      return {
        ...(extra ?? {}),
        id: edge.id,
        source: edge.source,
        target: edge.target,
        ...(typeof edge.label === 'string' ? { label: edge.label } : {}),
        ...(edge.data?.kind === undefined ? {} : { edgeKind: edge.data.kind }),
      }
    }),
  }
}

/**
 * Parse and validate a `.graph.json` text payload; returns `null` when invalid.
 * @param text - Raw JSON text.
 * @returns Validated {@link GraphFile} with unknown fields in `extra`, or `null` on failure.
 */
export const parseGraph = (text: string): GraphFile | null => {
  try {
    const value: unknown = JSON.parse(text)
    if (!isJsonObject(value)) return null
    if (value.format !== 'avenlo-graph' || value.version !== 1) return null
    if (value.name !== undefined && typeof value.name !== 'string') return null
    if (value.graphType !== undefined && !isGraphType(value.graphType)) return null
    const parentGraph = optionalGraphLinkPath(value, 'parentGraph', 'graph')
    if (value.parentNodeId !== undefined && (typeof value.parentNodeId !== 'string' || value.parentNodeId.trim() === '')) {
      return null
    }
    const parentNodeId = typeof value.parentNodeId === 'string' ? value.parentNodeId : undefined
    if (!Array.isArray(value.nodes) || !Array.isArray(value.edges)) return null
    const ids = new Set<string>()
    const nodes = value.nodes.map((node, index) => {
      const record = parseNode(node, index)
      if (ids.has(record.id)) throw new Error(`duplicate node id "${record.id}".`)
      ids.add(record.id)
      return record
    })
    const parentById = new Map<string, string>()
    for (const record of nodes) {
      if (record.parentId === undefined) continue
      if (record.parentId === record.id) throw new Error(`node "${record.id}" parentId cannot reference itself.`)
      if (!ids.has(record.parentId)) throw new Error(`node "${record.id}" parentId "${record.parentId}" is not declared in nodes.`)
      parentById.set(record.id, record.parentId)
    }
    const checkedParents = new Set<string>()
    for (const startId of parentById.keys()) {
      if (checkedParents.has(startId)) continue
      const path = new Set<string>()
      let current: string | undefined = startId
      while (current !== undefined && !checkedParents.has(current)) {
        if (path.has(current)) throw new Error(`node "${startId}" parentId forms a cycle.`)
        path.add(current)
        current = parentById.get(current)
      }
      for (const visited of path) checkedParents.add(visited)
    }
    const edgeIds = new Set<string>()
    const edges = value.edges.map((edge, index) => {
      const record = parseEdge(edge, index)
      if (edgeIds.has(record.id)) throw new Error(`duplicate edge id "${record.id}".`)
      edgeIds.add(record.id)
      if (!ids.has(record.source)) throw new Error(`edge "${record.id}" source "${record.source}" is not declared in nodes.`)
      if (!ids.has(record.target)) throw new Error(`edge "${record.id}" target "${record.target}" is not declared in nodes.`)
      return record
    })
    const extra = extraFields(value, FILE_KEYS)
    return {
      format: 'avenlo-graph',
      version: 1,
      ...(value.name === undefined ? {} : { name: value.name }),
      ...(value.graphType === undefined ? {} : { graphType: value.graphType }),
      ...(parentGraph === undefined ? {} : { parentGraph }),
      ...(parentNodeId === undefined ? {} : { parentNodeId }),
      nodes,
      edges,
      ...(extra === undefined ? {} : { extra }),
    }
  } catch {
    return null
  }
}
