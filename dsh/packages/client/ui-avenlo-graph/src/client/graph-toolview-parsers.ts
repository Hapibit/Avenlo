/**
 * Pure, zero-`@xyflow/react` argument and result parsers for the four `avenlo_graph_*` chat tool cards.
 * Every parser extracts compact human-readable metadata and strictly strips 64-char SHA-256 hashes and raw JSON dumps.
 */
import {
  extractFirstTextContent,
  isPlainRecord,
  parseToolJsonObject,
  truncateInline,
  type AvenloToolStatus,
} from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type { PreparingToolCall, StartedToolCall, ToolResultNode } from '@deepseek-ai/dsh-client-ui-conversation/client'

/** Minimal structural shape of a `PartialArguments` reader used by tool cards. */
export interface ToolArgsReader {
  text?(key: string): string | undefined
  value?(key: string): unknown
}

/** Discriminated tool-call lifecycle union received by `tool.call.toolview`. */
export type GraphToolCallPhase =
  | { readonly phase: 'preparing'; readonly block: PreparingToolCall }
  | { readonly phase: 'start'; readonly block: StartedToolCall }
  | { readonly phase: 'result'; readonly block: ToolResultNode }

/** Parsed metadata summary for `avenlo_graph_read`. */
export interface GraphReadSummary {
  readonly rawPath?: string | undefined
  readonly displayPath?: string | undefined
  readonly graphName?: string | undefined
  readonly graphType?: string | undefined
  readonly nodeCount?: number | undefined
  readonly edgeCount?: number | undefined
  readonly frameCount?: number | undefined
  readonly summaryOnly: boolean
  readonly truncated: boolean
  readonly originalBytes?: number | undefined
}

/** Parsed metadata summary for `avenlo_graph_write`. */
export interface GraphWriteSummary {
  readonly rawPath?: string | undefined
  readonly displayPath?: string | undefined
  readonly graphName?: string | undefined
  readonly nodeCount?: number | undefined
  readonly edgeCount?: number | undefined
  readonly frameCount?: number | undefined
  readonly parentPath?: string | undefined
  readonly parentNodeId?: string | undefined
}

/** Parsed metadata summary for `avenlo_graph_patch`. */
export interface GraphPatchSummary {
  readonly rawPath?: string | undefined
  readonly displayPath?: string | undefined
  readonly addNodes: number
  readonly updateCount: number
  readonly removeNodes: number
  readonly addEdges: number
  readonly removeEdges: number
  readonly setMeta: number
  readonly totalOps: number
  readonly appliedCount?: number | undefined
  readonly totalNodes?: number | undefined
  readonly totalEdges?: number | undefined
  readonly prunedEdges: number
}

/** One compact material source or attachment excerpt entry for `avenlo_graph_read_material`. */
export interface GraphMaterialExcerptItem {
  readonly title?: string | undefined
  readonly meta?: string | undefined
  readonly detail?: string | undefined
  readonly status: 'ok' | 'missing' | 'unavailable' | 'truncated' | 'binary'
  readonly isAttachment: boolean
  readonly bytes?: number | undefined
}

/** Parsed metadata summary for `avenlo_graph_read_material`. */
export interface GraphMaterialSummary {
  readonly rawPath?: string | undefined
  readonly displayPath?: string | undefined
  readonly nodeId?: string | undefined
  readonly label?: string | undefined
  readonly kind?: string | undefined
  readonly description?: string | undefined
  readonly contentExcerpt?: string | undefined
  readonly items: readonly GraphMaterialExcerptItem[]
  readonly sourceCount: number
  readonly sourcesTruncated: boolean
}

const SHA256_CLAUSE_RE = /[（(]?\s*(?:当前\s*)?(?:expected_hash|hash)\s*[:：]?\s*[0-9a-f]{64}\s*[）)]?/giu
const SHA256_TOKEN_RE = /\b[0-9a-f]{64}\b/giu
const WRITE_COUNTS_RE = /(\d+)\s*个节点[、,，]\s*(\d+)\s*条边(?:到\s*([^\s，,（(]+))?/u
const WRITE_PARENT_RE = /关联到父图\s*(\S+)\s*的节点\s*["“]([^"”]+)["”]/u
const PATCH_APPLIED_RE = /已应用\s*(\d+)\s*步补丁(?:到\s*([^\s，,（(]+))?/u
const PATCH_PRUNED_RE = /清理\s*(\d+)\s*条关联边/u
const PATCH_TOTALS_RE = /现含\s*(\d+)\s*节点[、,，]\s*(\d+)\s*边/u
const MAX_MATERIAL_DISPLAY_ITEMS = 8

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined
}

/**
 * Strip 64-character SHA-256 hex hashes from user-facing strings so internal concurrency hashes never leak into chat cards.
 * @param text - Raw message string.
 * @returns Sanitized string with 64-char hex hashes removed.
 */
export function stripSha256Hashes(text: string): string {
  return text
    .replace(SHA256_CLAUSE_RE, '')
    .replace(SHA256_TOKEN_RE, '')
    .replace(/\s{2,}/gu, ' ')
    .trim()
}

/**
 * Normalize a workspace or absolute graph path for compact display relative to `cwd`.
 * @param rawPath - Raw path argument or result path.
 * @param cwd - Optional session workspace root.
 * @returns Clean forward-slash relative path or undefined when empty.
 */
export function formatGraphDisplayPath(rawPath: string | undefined, cwd?: string): string | undefined {
  const cleaned = nonEmptyString(rawPath)
  if (cleaned === undefined) return undefined
  const normalized = cleaned.replaceAll('\\', '/')
  if (cwd !== undefined && cwd.trim().length > 0) {
    const base = cwd.trim().replaceAll('\\', '/').replace(/\/+$/u, '')
    if (normalized.toLowerCase().startsWith(`${base.toLowerCase()}/`)) {
      const rel = normalized.slice(base.length + 1)
      if (rel.length > 0) return rel
    }
  }
  return normalized.replace(/^\.\//u, '')
}

/**
 * Extract the clean basename of a graph file path for tight inline summaries.
 * @param displayPath - Normalized display path.
 * @returns File basename or undefined.
 */
export function graphPathBasename(displayPath: string | undefined): string | undefined {
  if (displayPath === undefined) return undefined
  const idx = displayPath.lastIndexOf('/')
  const name = idx >= 0 ? displayPath.slice(idx + 1) : displayPath
  return name.length > 0 ? name : displayPath
}

/**
 * Format a byte count into a compact human-readable size label.
 * @param bytes - Non-negative byte count.
 * @returns Formatted size string (`B`, `KiB`, or `MiB`).
 */
export function formatCompactBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

/**
 * Resolve the normalized {@link AvenloToolStatus} from a `tool.call.toolview` phase and block.
 * @param input - Tool call phase and block.
 * @returns One of the five card lifecycle statuses.
 */
export function resolveGraphToolStatus(input: GraphToolCallPhase): AvenloToolStatus {
  if (input.phase === 'preparing') return 'preparing'
  if (input.phase === 'start') return 'running'
  if (input.block.error?.code === 'interrupted') return 'stopped'
  if (input.block.isError) return 'error'
  return 'done'
}

/**
 * Extract a bounded, hash-free error message from a settled tool result block.
 * @param block - Settled tool result block.
 * @param fallback - Localized fallback error copy.
 * @returns Sanitized error message.
 */
export function extractGraphToolError(block: ToolResultNode, fallback: string): string {
  const reason = nonEmptyString(block.error?.reason)
  const contentText = nonEmptyString(extractFirstTextContent(block.content))
  const raw = reason ?? contentText
  if (raw === undefined) return fallback
  const sanitized = stripSha256Hashes(raw)
  return sanitized.length > 0 ? truncateInline(sanitized, 240) : fallback
}

function getRawArgs(input: GraphToolCallPhase): string {
  if (input.phase === 'start') return input.block.argsRaw
  if (input.phase === 'result') return input.block.call?.argsRaw ?? ''
  return ''
}

function readArgObject(argsRaw: string): Record<string, unknown> | null {
  return argsRaw.length > 0 ? parseToolJsonObject(argsRaw) : null
}

function readArgString(
  args: ToolArgsReader | undefined,
  parsedArgs: Record<string, unknown> | null,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const direct = typeof args?.text === 'function' ? nonEmptyString(args.text(key)) : undefined
    if (direct !== undefined) return direct
    const fallback = parsedArgs !== null ? nonEmptyString(parsedArgs[key]) : undefined
    if (fallback !== undefined) return fallback
  }
  return undefined
}

function readArgValue(
  args: ToolArgsReader | undefined,
  parsedArgs: Record<string, unknown> | null,
  keys: readonly string[],
): unknown {
  for (const key of keys) {
    if (typeof args?.value === 'function') {
      const direct = args.value(key)
      if (direct !== undefined) return direct
    }
    if (parsedArgs !== null && Object.hasOwn(parsedArgs, key) && parsedArgs[key] !== undefined) {
      return parsedArgs[key]
    }
  }
  return undefined
}

function countGraphStructure(doc: Record<string, unknown>): {
  readonly graphName?: string | undefined
  readonly graphType?: string | undefined
  readonly nodeCount?: number | undefined
  readonly edgeCount?: number | undefined
  readonly frameCount?: number | undefined
} {
  const rawNodes = Array.isArray(doc.nodes) ? doc.nodes : undefined
  const rawEdges = Array.isArray(doc.edges) ? doc.edges : undefined
  let frameCount: number | undefined
  if (rawNodes !== undefined) {
    let frames = 0
    for (const item of rawNodes) {
      if (isPlainRecord(item) && item.kind === 'frame') frames += 1
    }
    frameCount = frames
  }
  const totalNodes = nonNegativeInt(doc.totalNodes) ?? rawNodes?.length
  const totalEdges = nonNegativeInt(doc.totalEdges) ?? rawEdges?.length
  return {
    graphName: nonEmptyString(doc.name),
    graphType: nonEmptyString(doc.graphType),
    nodeCount: totalNodes,
    edgeCount: totalEdges,
    frameCount,
  }
}

function readResultText(input: GraphToolCallPhase): string {
  if (input.phase !== 'result' || input.block.isError) return ''
  return extractFirstTextContent(input.block.content)
}

/**
 * Parse compact display metadata for `avenlo_graph_read`, stripping raw graph dumps and SHA-256 hashes.
 * @param input - Tool call phase and block.
 * @param cwd - Optional workspace root.
 * @returns Structured read summary.
 */
export function parseGraphReadSummary(input: GraphToolCallPhase, cwd?: string): GraphReadSummary {
  const parsedArgs = readArgObject(getRawArgs(input))
  const rawPath = readArgString(input.block.args, parsedArgs, ['path'])
  const summaryOnlyArg = readArgValue(input.block.args, parsedArgs, ['summary_only', 'summaryOnly']) === true
  const resultText = readResultText(input)
  const parsedResult = resultText.length > 0 ? parseToolJsonObject(resultText) : null
  const counts = parsedResult !== null ? countGraphStructure(parsedResult) : {}
  const summaryOnly = parsedResult?.summaryOnly === true || summaryOnlyArg
  const truncated = parsedResult?.truncated === true
  const originalBytes = parsedResult !== null ? nonNegativeInt(parsedResult.originalBytes) : undefined

  return {
    rawPath,
    displayPath: formatGraphDisplayPath(rawPath, cwd),
    ...counts,
    summaryOnly,
    truncated,
    originalBytes,
  }
}

function inspectWriteJsonMetadata(
  args: ToolArgsReader | undefined,
  parsedArgs: Record<string, unknown> | null,
): ReturnType<typeof countGraphStructure> {
  const valueJson = readArgValue(args, parsedArgs, ['json'])
  if (isPlainRecord(valueJson)) return countGraphStructure(valueJson)
  const textJson = typeof valueJson === 'string'
    ? valueJson
    : readArgString(args, parsedArgs, ['json'])
  if (textJson === undefined) return {}
  const parsed = parseToolJsonObject(textJson)
  return parsed !== null ? countGraphStructure(parsed) : {}
}

/**
 * Parse compact display metadata for `avenlo_graph_write`, stripping raw graph JSON and hashes.
 * @param input - Tool call phase and block.
 * @param cwd - Optional workspace root.
 * @returns Structured write summary.
 */
export function parseGraphWriteSummary(input: GraphToolCallPhase, cwd?: string): GraphWriteSummary {
  const parsedArgs = readArgObject(getRawArgs(input))
  let rawPath = readArgString(input.block.args, parsedArgs, ['path'])
  let parentPath = readArgString(input.block.args, parsedArgs, ['parent_path', 'parentPath'])
  let parentNodeId = readArgString(input.block.args, parsedArgs, ['parent_node_id', 'parentNodeId'])
  const jsonMeta = inspectWriteJsonMetadata(input.block.args, parsedArgs)
  let nodeCount = jsonMeta.nodeCount
  let edgeCount = jsonMeta.edgeCount

  const resultText = readResultText(input)
  if (resultText.length > 0) {
    const countsMatch = WRITE_COUNTS_RE.exec(resultText)
    if (countsMatch !== null) {
      nodeCount = Number.parseInt(countsMatch[1] ?? '0', 10)
      edgeCount = Number.parseInt(countsMatch[2] ?? '0', 10)
      if (rawPath === undefined && countsMatch[3] !== undefined) rawPath = countsMatch[3]
    }
    const parentMatch = WRITE_PARENT_RE.exec(resultText)
    if (parentMatch !== null) {
      if (parentPath === undefined) parentPath = parentMatch[1]
      if (parentNodeId === undefined) parentNodeId = parentMatch[2]
    }
  }

  return {
    rawPath,
    displayPath: formatGraphDisplayPath(rawPath, cwd),
    graphName: jsonMeta.graphName,
    nodeCount,
    edgeCount,
    frameCount: jsonMeta.frameCount,
    parentPath: formatGraphDisplayPath(parentPath, cwd),
    parentNodeId,
  }
}

/**
 * Parse operation breakdown and resulting totals for `avenlo_graph_patch`, stripping raw `ops[]` and hashes.
 * @param input - Tool call phase and block.
 * @param cwd - Optional workspace root.
 * @returns Structured patch summary.
 */
export function parseGraphPatchSummary(input: GraphToolCallPhase, cwd?: string): GraphPatchSummary {
  const parsedArgs = readArgObject(getRawArgs(input))
  let rawPath = readArgString(input.block.args, parsedArgs, ['path'])
  const rawOps = readArgValue(input.block.args, parsedArgs, ['ops'])

  let addNodes = 0
  let updateCount = 0
  let removeNodes = 0
  let addEdges = 0
  let removeEdges = 0
  let setMeta = 0
  let totalOps = 0

  if (Array.isArray(rawOps)) {
    totalOps = rawOps.length
    for (const item of rawOps) {
      if (!isPlainRecord(item) || typeof item.op !== 'string') continue
      if (item.op === 'add_node') addNodes += 1
      else if (item.op === 'update_node' || item.op === 'update_edge') updateCount += 1
      else if (item.op === 'remove_node') removeNodes += 1
      else if (item.op === 'add_edge') addEdges += 1
      else if (item.op === 'remove_edge') removeEdges += 1
      else if (item.op === 'set_meta') setMeta += 1
    }
  }

  let appliedCount: number | undefined
  let totalNodes: number | undefined
  let totalEdges: number | undefined
  let prunedEdges = 0
  const resultText = readResultText(input)
  if (resultText.length > 0) {
    const appliedMatch = PATCH_APPLIED_RE.exec(resultText)
    if (appliedMatch !== null) {
      appliedCount = Number.parseInt(appliedMatch[1] ?? '0', 10)
      if (rawPath === undefined && appliedMatch[2] !== undefined) rawPath = appliedMatch[2]
    }
    const prunedMatch = PATCH_PRUNED_RE.exec(resultText)
    if (prunedMatch !== null) prunedEdges = Number.parseInt(prunedMatch[1] ?? '0', 10)
    const totalsMatch = PATCH_TOTALS_RE.exec(resultText)
    if (totalsMatch !== null) {
      totalNodes = Number.parseInt(totalsMatch[1] ?? '0', 10)
      totalEdges = Number.parseInt(totalsMatch[2] ?? '0', 10)
    }
  }

  return {
    rawPath,
    displayPath: formatGraphDisplayPath(rawPath, cwd),
    addNodes,
    updateCount,
    removeNodes,
    addEdges,
    removeEdges,
    setMeta,
    totalOps,
    appliedCount,
    totalNodes,
    totalEdges,
    prunedEdges,
  }
}

function buildSourceLocation(source: Record<string, unknown>): string | undefined {
  const path = nonEmptyString(source.path)
  const line = nonNegativeInt(source.line) ?? nonNegativeInt(source.startLine)
  const page = nonNegativeInt(source.page)
  const href = nonEmptyString(source.href)
  const libraryName = nonEmptyString(source.libraryName)
  const section = nonEmptyString(source.section)
  const parts: string[] = []
  if (libraryName !== undefined) parts.push(libraryName)
  if (path !== undefined) {
    let ref = path.replaceAll('\\', '/')
    if (line !== undefined) ref = `${ref}:${line}`
    else if (page !== undefined) ref = `${ref} p.${page}`
    parts.push(ref)
  } else if (href !== undefined) {
    parts.push(truncateInline(href, 60))
  }
  if (section !== undefined) parts.push(truncateInline(section, 40))
  return parts.length > 0 ? parts.join(' · ') : undefined
}

function resolveMaterialItemStatus(record: Record<string, unknown>): GraphMaterialExcerptItem['status'] {
  if (record.missing === true) return 'missing'
  if (record.available === false) return 'unavailable'
  if (record.binary === true) return 'binary'
  if (record.truncated === true) return 'truncated'
  return 'ok'
}

/**
 * Parse node material excerpts and attachment summaries for `avenlo_graph_read_material`, stripping raw JSON dumps.
 * @param input - Tool call phase and block.
 * @param cwd - Optional workspace root.
 * @returns Structured node material summary.
 */
export function parseGraphMaterialSummary(input: GraphToolCallPhase, cwd?: string): GraphMaterialSummary {
  const parsedArgs = readArgObject(getRawArgs(input))
  let rawPath = readArgString(input.block.args, parsedArgs, ['path'])
  let nodeId = readArgString(input.block.args, parsedArgs, ['node_id', 'nodeId'])

  const resultText = readResultText(input)
  const parsed = resultText.length > 0 ? parseToolJsonObject(resultText) : null
  if (parsed === null) {
    return {
      rawPath,
      displayPath: formatGraphDisplayPath(rawPath, cwd),
      nodeId,
      items: [],
      sourceCount: 0,
      sourcesTruncated: false,
    }
  }

  rawPath = nonEmptyString(parsed.graphPath) ?? rawPath
  nodeId = nonEmptyString(parsed.nodeId) ?? nodeId
  const label = nonEmptyString(parsed.label)
  const kind = nonEmptyString(parsed.kind)
  const description = nonEmptyString(parsed.description)
  const content = nonEmptyString(parsed.content)
  const items: GraphMaterialExcerptItem[] = []

  if (isPlainRecord(parsed.attachment)) {
    const att = parsed.attachment
    const name = nonEmptyString(att.name) ?? nonEmptyString(parsed.fileName)
    const bytes = nonNegativeInt(att.bytes)
    const status = resolveMaterialItemStatus(att)
    const attContent = nonEmptyString(att.content)
    const attNote = nonEmptyString(att.note)
    let attDetail: string | undefined
    if (attContent !== undefined) attDetail = truncateInline(attContent, 160)
    else if (attNote !== undefined) attDetail = truncateInline(attNote, 120)
    items.push({
      title: name !== undefined ? truncateInline(name, 80) : undefined,
      meta: bytes !== undefined ? formatCompactBytes(bytes) : undefined,
      detail: attDetail,
      status,
      isAttachment: true,
      bytes,
    })
  }

  const rawSources = Array.isArray(parsed.sources) ? parsed.sources : []
  const visibleSources = rawSources.slice(0, MAX_MATERIAL_DISPLAY_ITEMS)
  for (const entry of visibleSources) {
    if (!isPlainRecord(entry)) continue
    const title = nonEmptyString(entry.label) ?? nonEmptyString(entry.path) ?? nonEmptyString(entry.href)
    const excerpt = nonEmptyString(entry.content)
    items.push({
      title: title !== undefined ? truncateInline(title, 80) : undefined,
      meta: buildSourceLocation(entry),
      detail: excerpt !== undefined ? truncateInline(excerpt, 160) : undefined,
      status: resolveMaterialItemStatus(entry),
      isAttachment: false,
    })
  }

  return {
    rawPath,
    displayPath: formatGraphDisplayPath(rawPath, cwd),
    nodeId,
    label: label !== undefined ? truncateInline(label, 80) : undefined,
    kind,
    description: description !== undefined ? truncateInline(description, 160) : undefined,
    contentExcerpt: content !== undefined ? truncateInline(content, 200) : undefined,
    items,
    sourceCount: rawSources.length,
    sourcesTruncated: parsed.sourcesTruncated === true || rawSources.length > MAX_MATERIAL_DISPLAY_ITEMS,
  }
}
