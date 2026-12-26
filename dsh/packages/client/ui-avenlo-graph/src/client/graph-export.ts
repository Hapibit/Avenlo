/** Pure offline graph exporters (Markdown, Mermaid, SVG), canvas SVG/PNG export, and Windows-safe download helpers. */
import {
  buildGraphEdgeRoutingHints,
  computeOrthogonalEdgePath,
  parallelEdgeSlot,
  resolveEdgeAnchors,
  routeEdge,
  type EdgeRoutingMode,
  type GraphNodeHintBox,
} from './edge-path.ts'
import {
  formatSourceRef,
  isFrameNode,
  isMaterialNode,
  type AnyGraphNode,
  type FrameColor,
  type GraphEdge,
  type GraphEdgeRecord,
  type GraphNodeRecord,
  type GraphSourceRef,
  type GraphType,
} from './graph.ts'

/** Supported offline export formats for an Avenlo graph document. */
export type GraphExportFormat = 'markdown' | 'mermaid' | 'svg'

/** Theme palette variant for standalone offline SVG export. */
export type GraphExportSvgTheme = 'light' | 'dark'

/** Minimal offline-exportable graph document compatible with {@link import('./graph.ts').GraphFile}. */
export interface GraphExportDocument {
  readonly name?: string
  readonly graphType?: GraphType
  readonly parentGraph?: string
  readonly parentNodeId?: string
  readonly nodes: readonly GraphNodeRecord[]
  readonly edges: readonly GraphEdgeRecord[]
}

/** Options controlling standalone offline SVG generation. */
export interface GraphSvgExportOptions {
  /** Color theme applied to the rendered SVG surface and cards; defaults to `'light'`. */
  readonly theme?: GraphExportSvgTheme | undefined
  /** Outer canvas margin in SVG user units; defaults to `48`. */
  readonly padding?: number | undefined
}

/** Options controlling live canvas SVG/PNG image export. */
export interface GraphExportOptions {
  /** Graph title used for the accessible `<title>` element and suggested download filename. */
  readonly title?: string | undefined
  /** Active canvas edge routing mode; defaults to `'orthogonal'`. */
  readonly routingMode?: EdgeRoutingMode | undefined
  /** Optional SVG theme palette override; defaults to the active DOM theme. */
  readonly theme?: GraphExportSvgTheme | undefined
}

/** Structured offline export payload keyed by {@link GraphExportFormat}. */
export type GraphExportArtifact =
  | {
    readonly format: 'markdown'
    readonly mimeType: 'text/markdown;charset=utf-8'
    readonly extension: '.md'
    readonly filename: string
    readonly content: string
  }
  | {
    readonly format: 'mermaid'
    readonly mimeType: 'text/plain;charset=utf-8'
    readonly extension: '.mmd'
    readonly filename: string
    readonly content: string
  }
  | {
    readonly format: 'svg'
    readonly mimeType: 'image/svg+xml;charset=utf-8'
    readonly extension: '.svg'
    readonly filename: string
    readonly content: string
  }

/** User-initiated export command dispatched by the workbench Export menu. */
export type GraphExportAction =
  | { readonly kind: 'copy'; readonly format: 'markdown' | 'mermaid' }
  | { readonly kind: 'download'; readonly format: 'markdown' | 'svg' | 'png' }

interface Box {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

interface SvgPalette {
  readonly canvasBg: string
  readonly cardBg: string
  readonly cardBorder: string
  readonly noteBg: string
  readonly noteBorder: string
  readonly ink: string
  readonly muted: string
  readonly edgeStroke: string
  readonly pillBg: string
  readonly pillBorder: string
  readonly frameFillOpacity: string
  readonly frameStrokeOpacity: string
}

interface FrameHierarchy {
  readonly frames: readonly GraphNodeRecord[]
  readonly rootFrames: readonly GraphNodeRecord[]
  readonly childFramesByParent: ReadonlyMap<string, readonly GraphNodeRecord[]>
  readonly membersByFrame: ReadonlyMap<string, readonly GraphNodeRecord[]>
  readonly ungroupedNodes: readonly GraphNodeRecord[]
}

const FALLBACK_GRAPH_NAME = 'Untitled Graph'
const FALLBACK_FILENAME_STEM = 'avenlo-graph'
const UNGROUPED_SECTION_LINE = '## 未分组 / Ungrouped'
const RELATIONS_SECTION_LINE = '## 关系 / Relations'
const SOURCES_SECTION_LINE = '## 参考来源 / Sources'

const DEFAULT_FRAME_WIDTH = 360
const DEFAULT_FRAME_HEIGHT = 240
const DEFAULT_CARD_WIDTH = 220
const DEFAULT_CARD_HEIGHT = 96
const DEFAULT_COMPACT_CARD_HEIGHT = 68
const DEFAULT_MATERIAL_WIDTH = 260
const DEFAULT_MATERIAL_HEIGHT = 104
const DEFAULT_SVG_PADDING = 48
const MAX_SVG_PADDING = 240
const EMPTY_SVG_WIDTH = 480
const EMPTY_SVG_HEIGHT = 280
const MAX_FILENAME_STEM_CODEPOINTS = 80

const WINDOWS_RESERVED_BASENAME = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])\s*(?:\.|$)/iu

const EXPORT_EXTENSION_BY_FORMAT: Readonly<Record<GraphExportFormat | 'png', '.md' | '.mmd' | '.svg' | '.png'>> = {
  markdown: '.md',
  mermaid: '.mmd',
  svg: '.svg',
  png: '.png',
}

const FRAME_ACCENT_HEX: Readonly<Record<FrameColor, string>> = {
  gray: '#64748B',
  violet: '#7C3AED',
  amber: '#D97706',
  green: '#059669',
  sky: '#0284C7',
  rose: '#E11D48',
}

// Standalone SVGs cannot resolve the application theme variables.
const SVG_PALETTES: Readonly<Record<GraphExportSvgTheme, SvgPalette>> = {
  light: {
    canvasBg: '#F5F6F8',
    cardBg: '#FFFFFF',
    cardBorder: '#D2D2D7',
    noteBg: '#FFFBEB',
    noteBorder: '#D97706',
    ink: '#1D1D1F',
    muted: '#48484C',
    edgeStroke: '#0071E3',
    pillBg: '#FFFFFF',
    pillBorder: '#D2D2D7',
    frameFillOpacity: '0.08',
    frameStrokeOpacity: '0.45',
  },
  dark: {
    canvasBg: '#161618',
    cardBg: '#1F1F23',
    cardBorder: '#48484C',
    noteBg: '#292524',
    noteBorder: '#F59E0B',
    ink: '#F5F5F7',
    muted: '#C7C7CC',
    edgeStroke: '#3094FF',
    pillBg: '#1F1F23',
    pillBorder: '#48484C',
    frameFillOpacity: '0.14',
    frameStrokeOpacity: '0.55',
  },
}

const MERMAID_ESCAPE_MAP: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '"': '&quot;',
  '<': '&lt;',
  '>': '&gt;',
  '[': '&#91;',
  ']': '&#93;',
  '(': '&#40;',
  ')': '&#41;',
  '{': '&#123;',
  '}': '&#125;',
  '|': '&#124;',
  '\\': '&#92;',
}

function isFrameRecord(node: GraphNodeRecord): boolean {
  return node.kind === 'frame'
}

function isMaterialRecord(node: GraphNodeRecord): boolean {
  return node.kind === 'note' || node.kind === 'file' || node.kind === 'link'
}

function finiteNumber(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function positiveFinite(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

function roundCoord(value: number): string {
  const rounded = Math.round(value * 10) / 10
  return Object.is(rounded, -0) ? '0' : String(rounded)
}

function normalizeInline(raw: string | undefined): string {
  if (raw === undefined) return ''
  return raw.replace(/\r\n?|\n/gu, ' ').replace(/\s+/gu, ' ').trim()
}

function extractNodeBody(node: GraphNodeRecord): string {
  const parts: string[] = []
  const primary = (node.description ?? node.content ?? '').replace(/\r\n?/gu, '\n').trim()
  if (primary !== '') {
    parts.push(primary)
  } else if (node.href !== undefined && node.href.trim() !== '') {
    parts.push(node.href.trim())
  } else if (node.fileName !== undefined && node.fileName.trim() !== '') {
    parts.push(node.fileName.trim())
  }
  if (node.attributes !== undefined && node.attributes.length > 0) {
    const cleaned = node.attributes.map(item => normalizeInline(item)).filter(item => item !== '')
    if (cleaned.length > 0) parts.push(cleaned.join('; '))
  }
  if (node.methods !== undefined && node.methods.length > 0) {
    const cleaned = node.methods.map(item => normalizeInline(item)).filter(item => item !== '')
    if (cleaned.length > 0) parts.push(cleaned.join('; '))
  }
  if (node.messages !== undefined && node.messages.length > 0) {
    const cleaned = node.messages.map(item => normalizeInline(item)).filter(item => item !== '')
    if (cleaned.length > 0) parts.push(cleaned.join(' / '))
  }
  return parts.join('\n')
}

function boxOfNode(node: GraphNodeRecord): Box {
  const x = finiteNumber(node.x, 0)
  const y = finiteNumber(node.y, 0)
  if (isFrameRecord(node)) {
    return {
      x,
      y,
      width: positiveFinite(node.width, DEFAULT_FRAME_WIDTH),
      height: positiveFinite(node.height, DEFAULT_FRAME_HEIGHT),
    }
  }
  if (isMaterialRecord(node)) {
    return {
      x,
      y,
      width: positiveFinite(node.width, DEFAULT_MATERIAL_WIDTH),
      height: positiveFinite(node.height, DEFAULT_MATERIAL_HEIGHT),
    }
  }
  const hasBody = extractNodeBody(node) !== ''
  return {
    x,
    y,
    width: positiveFinite(node.width, DEFAULT_CARD_WIDTH),
    height: positiveFinite(node.height, hasBody ? DEFAULT_CARD_HEIGHT : DEFAULT_COMPACT_CARD_HEIGHT),
  }
}

function rectArea(box: Box): number {
  return box.width * box.height
}

function strictlyContains(outer: Box, inner: Box): boolean {
  return rectArea(outer) > rectArea(inner)
    && inner.x >= outer.x
    && inner.y >= outer.y
    && inner.x + inner.width <= outer.x + outer.width
    && inner.y + inner.height <= outer.y + outer.height
}

function containsPoint(box: Box, px: number, py: number): boolean {
  return px >= box.x && px <= box.x + box.width && py >= box.y && py <= box.y + box.height
}

function createsFrameCycle(
  childId: string,
  candidateParentId: string,
  parentByFrame: ReadonlyMap<string, string>,
): boolean {
  let cursor: string | undefined = candidateParentId
  const visited = new Set<string>([childId])
  while (cursor !== undefined) {
    if (visited.has(cursor)) return true
    visited.add(cursor)
    cursor = parentByFrame.get(cursor)
  }
  return false
}

function resolveFrameHierarchy(nodes: readonly GraphNodeRecord[]): FrameHierarchy {
  const nodeById = new Map<string, GraphNodeRecord>(nodes.map(node => [node.id, node]))
  const boxById = new Map<string, Box>(nodes.map(node => [node.id, boxOfNode(node)]))
  const frames = nodes.filter(isFrameRecord)
  const nonFrames = nodes.filter(node => !isFrameRecord(node))
  const frameById = new Map<string, GraphNodeRecord>(frames.map(frame => [frame.id, frame]))

  // 1. Resolve parent frame for each frame (explicit parentId first, then tightest geometric containment).
  const parentByFrame = new Map<string, string>()
  for (const frame of frames) {
    const explicit = frame.parentId
    if (
      explicit !== undefined
      && explicit !== frame.id
      && frameById.has(explicit)
      && !createsFrameCycle(frame.id, explicit, parentByFrame)
    ) {
      parentByFrame.set(frame.id, explicit)
      continue
    }
    const innerBox = boxById.get(frame.id)
    if (innerBox === undefined) continue
    let bestId: string | undefined
    let bestArea = Number.POSITIVE_INFINITY
    for (const candidate of frames) {
      if (candidate.id === frame.id) continue
      const outerBox = boxById.get(candidate.id)
      if (outerBox === undefined || !strictlyContains(outerBox, innerBox)) continue
      const area = rectArea(outerBox)
      if (area < bestArea && !createsFrameCycle(frame.id, candidate.id, parentByFrame)) {
        bestArea = area
        bestId = candidate.id
      }
    }
    if (bestId !== undefined) parentByFrame.set(frame.id, bestId)
  }

  const rootFrames: GraphNodeRecord[] = []
  const childFramesByParent = new Map<string, GraphNodeRecord[]>()
  for (const frame of frames) {
    const parentId = parentByFrame.get(frame.id)
    if (parentId === undefined) {
      rootFrames.push(frame)
    } else {
      const existing = childFramesByParent.get(parentId)
      if (existing !== undefined) existing.push(frame)
      else childFramesByParent.set(parentId, [frame])
    }
  }

  // 2. Assign each non-frame node to its owning frame (explicit ancestor parentId, else innermost containing frame).
  const membersByFrame = new Map<string, GraphNodeRecord[]>()
  const ungroupedNodes: GraphNodeRecord[] = []

  const resolveExplicitFrameOwner = (node: GraphNodeRecord): string | undefined => {
    let cursor = node.parentId
    const visited = new Set<string>([node.id])
    while (cursor !== undefined && !visited.has(cursor)) {
      visited.add(cursor)
      if (frameById.has(cursor)) return cursor
      cursor = nodeById.get(cursor)?.parentId
    }
    return undefined
  }

  for (const node of nonFrames) {
    let ownerId = resolveExplicitFrameOwner(node)
    if (ownerId === undefined && frames.length > 0) {
      const nodeBox = boxById.get(node.id)
      if (nodeBox !== undefined) {
        const cx = nodeBox.x + nodeBox.width / 2
        const cy = nodeBox.y + nodeBox.height / 2
        let bestArea = Number.POSITIVE_INFINITY
        for (const frame of frames) {
          const fBox = boxById.get(frame.id)
          if (fBox === undefined || !containsPoint(fBox, cx, cy)) continue
          const area = rectArea(fBox)
          if (area < bestArea) {
            bestArea = area
            ownerId = frame.id
          }
        }
      }
    }
    if (ownerId === undefined) {
      ungroupedNodes.push(node)
    } else {
      const existing = membersByFrame.get(ownerId)
      if (existing !== undefined) existing.push(node)
      else membersByFrame.set(ownerId, [node])
    }
  }

  return {
    frames,
    rootFrames,
    childFramesByParent,
    membersByFrame,
    ungroupedNodes,
  }
}

function escapeXml(raw: string): string {
  // Strip XML 1.0 illegal control characters before escaping markup metacharacters.
  const xmlSafe = raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu, '')
  return xmlSafe
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function escapeMermaidChars(raw: string): string {
  const clean = raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu, '')
  return clean.replace(/[&"<>[\](){}|\\]/gu, ch => MERMAID_ESCAPE_MAP[ch] ?? ch)
}

function formatMermaidNodeDisplay(raw: string): string {
  const normalized = raw.replace(/\r\n?/gu, '\n').trim()
  if (normalized === '') return 'Node'
  return normalized
    .split('\n')
    .map(line => escapeMermaidChars(line.trim()))
    .filter(line => line !== '')
    .join('<br/>') || 'Node'
}

function formatMermaidEdgeDisplay(raw: string): string {
  return escapeMermaidChars(normalizeInline(raw))
}

function wrapSvgLines(raw: string, maxUnits: number, maxLines: number): string[] {
  const clean = raw.replace(/\r\n?/gu, '\n').trim()
  if (clean === '') return []
  const lines: string[] = []
  let current = ''
  let units = 0
  for (const ch of clean) {
    if (ch === '\n') {
      if (current !== '') lines.push(current)
      current = ''
      units = 0
      if (lines.length >= maxLines) break
      continue
    }
    const weight = /[\u2E80-\u9FFF\uFF00-\uFFEF]/u.test(ch) ? 1.8 : 1
    if (units + weight > maxUnits && current !== '') {
      if (lines.length + 1 >= maxLines) {
        const glyphs = Array.from(current)
        const clipped = glyphs.slice(0, Math.max(1, glyphs.length - 1)).join('')
        lines.push(`${clipped}…`)
        current = ''
        break
      }
      lines.push(current)
      current = ch
      units = weight
    } else {
      current += ch
      units += weight
    }
  }
  if (current !== '' && lines.length < maxLines) lines.push(current)
  return lines
}

function computeEdgeCurve(
  src: Box,
  tgt: Box,
  sameNode: boolean,
): { readonly path: string; readonly midX: number; readonly midY: number } {
  if (sameNode) {
    const startX = src.x + src.width
    const startY = src.y + src.height * 0.35
    const endX = src.x + src.width * 0.7
    const endY = src.y
    const c1x = startX + 44
    const c1y = startY - 28
    const c2x = endX + 36
    const c2y = endY - 44
    const midX = 0.125 * startX + 0.375 * c1x + 0.375 * c2x + 0.125 * endX
    const midY = 0.125 * startY + 0.375 * c1y + 0.375 * c2y + 0.125 * endY
    return {
      path: `M ${roundCoord(startX)} ${roundCoord(startY)} C ${roundCoord(c1x)} ${roundCoord(c1y)}, ${roundCoord(c2x)} ${roundCoord(c2y)}, ${roundCoord(endX)} ${roundCoord(endY)}`,
      midX,
      midY,
    }
  }

  const srcCx = src.x + src.width / 2
  const srcCy = src.y + src.height / 2
  const tgtCx = tgt.x + tgt.width / 2
  const tgtCy = tgt.y + tgt.height / 2
  const dx = tgtCx - srcCx
  const dy = tgtCy - srcCy
  const vertical = Math.abs(dy) >= Math.abs(dx)

  let x1: number
  let y1: number
  let x2: number
  let y2: number
  let c1x: number
  let c1y: number
  let c2x: number
  let c2y: number

  if (vertical) {
    if (dy >= 0) {
      x1 = srcCx
      y1 = src.y + src.height
      x2 = tgtCx
      y2 = tgt.y
      const span = Math.max(28, Math.min(120, Math.abs(y2 - y1) * 0.45))
      c1x = x1
      c1y = y1 + span
      c2x = x2
      c2y = y2 - span
    } else {
      x1 = srcCx
      y1 = src.y
      x2 = tgtCx
      y2 = tgt.y + tgt.height
      const span = Math.max(28, Math.min(120, Math.abs(y1 - y2) * 0.45))
      c1x = x1
      c1y = y1 - span
      c2x = x2
      c2y = y2 + span
    }
  } else if (dx >= 0) {
    x1 = src.x + src.width
    y1 = srcCy
    x2 = tgt.x
    y2 = tgtCy
    const span = Math.max(28, Math.min(120, Math.abs(x2 - x1) * 0.45))
    c1x = x1 + span
    c1y = y1
    c2x = x2 - span
    c2y = y2
  } else {
    x1 = src.x
    y1 = srcCy
    x2 = tgt.x + tgt.width
    y2 = tgtCy
    const span = Math.max(28, Math.min(120, Math.abs(x1 - x2) * 0.45))
    c1x = x1 - span
    c1y = y1
    c2x = x2 + span
    c2y = y2
  }

  const midX = 0.125 * x1 + 0.375 * c1x + 0.375 * c2x + 0.125 * x2
  const midY = 0.125 * y1 + 0.375 * c1y + 0.375 * c2y + 0.125 * y2
  return {
    path: `M ${roundCoord(x1)} ${roundCoord(y1)} C ${roundCoord(c1x)} ${roundCoord(c1y)}, ${roundCoord(c2x)} ${roundCoord(c2y)}, ${roundCoord(x2)} ${roundCoord(y2)}`,
    midX,
    midY,
  }
}

interface IndexedExportSource {
  readonly index: number
  readonly source: GraphSourceRef
  readonly location: string
}

function collectExportFootnotes(nodes: readonly GraphNodeRecord[]): {
  readonly ordered: readonly IndexedExportSource[]
  readonly indicesByNodeId: ReadonlyMap<string, readonly number[]>
} {
  const indexByKey = new Map<string, number>()
  const ordered: IndexedExportSource[] = []
  const indicesByNodeId = new Map<string, number[]>()

  for (const node of nodes) {
    if (node.sources === undefined || node.sources.length === 0) continue
    const nodeIndices: number[] = []
    for (const src of node.sources) {
      const location = formatSourceRef(src)
      const label = normalizeInline(src.label)
      const key = `${src.kind}\0${label}\0${location}`
      let idx = indexByKey.get(key)
      if (idx === undefined) {
        idx = ordered.length + 1
        indexByKey.set(key, idx)
        ordered.push({ index: idx, source: src, location })
      }
      if (!nodeIndices.includes(idx)) {
        nodeIndices.push(idx)
      }
    }
    if (nodeIndices.length > 0) {
      indicesByNodeId.set(node.id, nodeIndices)
    }
  }

  return { ordered, indicesByNodeId }
}

const MARKDOWN_URL_ESCAPE_MAP: Readonly<Record<string, string>> = { '[': '%5B', ']': '%5D', '(': '%28', ')': '%29', ' ': '%20' }
const escapeMarkdownLinkText = (raw: string): string => raw.replace(/[\\[\]()]/gu, ch => `\\${ch}`)
const escapeMarkdownLinkUrl = (raw: string): string => raw.replace(/[[\]() ]/gu, ch => MARKDOWN_URL_ESCAPE_MAP[ch] ?? ch)
function formatMarkdownSourceFootnote(entry: IndexedExportSource): string {
  const kindTag = `[${entry.source.kind.toUpperCase()}]`, label = normalizeInline(entry.source.label)
  const location = normalizeInline(entry.location), trimmedHref = normalizeInline(entry.source.href)
  if (/^https?:\/\//iu.test(trimmedHref)) {
    return `[^${String(entry.index)}]: ${kindTag} [${escapeMarkdownLinkText(label || trimmedHref)}](${escapeMarkdownLinkUrl(trimmedHref)})`
  }
  return location !== '' && location !== label
    ? `[^${String(entry.index)}]: ${kindTag} ${label} (\`${location}\`)`
    : `[^${String(entry.index)}]: ${kindTag} \`${location || label}\``
}

function formatMermaidSourceComment(entry: IndexedExportSource): string {
  const kindTag = `[${entry.source.kind.toUpperCase()}]`
  const label = normalizeInline(entry.source.label)
  const location = normalizeInline(entry.location)
  const body = location !== '' && location !== label ? `${label} (${location})` : (location || label)
  return `  %% [^${String(entry.index)}]: ${kindTag} ${body}`
}

function formatMarkdownNodeBullet(
  node: GraphNodeRecord,
  footnoteIndices?: readonly number[],
): string {
  const displayName = normalizeInline(node.label) || node.id
  const footnoteSuffix = footnoteIndices !== undefined && footnoteIndices.length > 0
    ? ` ${footnoteIndices.map(idx => `[^${String(idx)}]`).join('')}`
    : ''
  const childGraph = normalizeInline(node.childGraph)
  const childLine = childGraph !== '' ? `  - 子图 / Subgraph: \`${childGraph}\`` : undefined
  const body = extractNodeBody(node)
  if (body === '') {
    const head = `- **${displayName}**${footnoteSuffix}`
    return childLine === undefined ? head : `${head}\n${childLine}`
  }
  const lines = body.split('\n').map(line => line.trim()).filter(line => line !== '')
  if (lines.length === 1) {
    const head = `- **${displayName}**${footnoteSuffix}: ${lines[0]}`
    return childLine === undefined ? head : `${head}\n${childLine}`
  }
  return [
    `- **${displayName}**${footnoteSuffix}`,
    ...lines.map(line => `  ${line}`),
    ...(childLine === undefined ? [] : [childLine]),
  ].join('\n')
}

/**
 * Export an Avenlo graph document into a clean, readable Markdown outline grouped by frames,
 * preserving node `sources` citations as Markdown footnotes and `childGraph` / `parentGraph` hierarchy metadata.
 * @param doc - Graph document containing nodes, frames, and edges.
 * @returns UTF-8 Markdown outline string ending with a newline.
 */
function formatParentGraphTarget(doc: GraphExportDocument): string {
  const parentGraph = normalizeInline(doc.parentGraph)
  if (parentGraph === '') return ''
  const parentNodeId = normalizeInline(doc.parentNodeId)
  return parentNodeId !== '' ? `${parentGraph}#${parentNodeId}` : parentGraph
}

function formatFootnoteRefs(indices: readonly number[] | undefined, syntax: 'markdown' | 'mermaid'): string {
  if (indices === undefined || indices.length === 0) return ''
  const refs = indices
    .map(idx => (syntax === 'markdown' ? `[^${String(idx)}]` : `&#91;^${String(idx)}&#93;`))
    .join('')
  return ` ${refs}`
}

function formatMermaidDecoratedParts(
  record: GraphNodeRecord,
  safeId: string,
  footnotes: ReturnType<typeof collectExportFootnotes>,
  childGraphEntries: Array<{ readonly safeId: string; readonly childGraph: string }>,
): readonly string[] {
  const label = `${formatMermaidNodeDisplay(record.label || record.id)}${formatFootnoteRefs(footnotes.indicesByNodeId.get(record.id), 'mermaid')}`
  const parts = [label]
  const childGraph = normalizeInline(record.childGraph)
  if (childGraph !== '') {
    parts.push(`↳ ${escapeMermaidChars(childGraph)}`)
    childGraphEntries.push({ safeId, childGraph })
  }
  return parts
}

export function exportGraphToMarkdown(doc: GraphExportDocument): string {
  const rootHeading = normalizeInline(doc.name) || FALLBACK_GRAPH_NAME
  const headerLines: string[] = [`# ${rootHeading}`]
  const parentTarget = formatParentGraphTarget(doc)
  if (parentTarget !== '') {
    headerLines.push('', `> 上级图 / Parent graph: \`${parentTarget}\``)
  }
  const sections: string[] = [headerLines.join('\n')]
  const hierarchy = resolveFrameHierarchy(doc.nodes)
  const footnotes = collectExportFootnotes(doc.nodes)
  const visitedFrames = new Set<string>()

  const appendFrameSection = (frame: GraphNodeRecord, depth: number): void => {
    if (visitedFrames.has(frame.id)) return
    visitedFrames.add(frame.id)
    const hashes = '#'.repeat(Math.min(6, Math.max(2, depth)))
    const frameName = normalizeInline(frame.label) || frame.id
    const frameFootnoteSuffix = formatFootnoteRefs(footnotes.indicesByNodeId.get(frame.id), 'markdown')
    const lines: string[] = [`${hashes} ${frameName}${frameFootnoteSuffix}`]
    const frameChildGraph = normalizeInline(frame.childGraph)
    if (frameChildGraph !== '') {
      lines.push('', `> 子图 / Subgraph: \`${frameChildGraph}\``)
    }
    const members = hierarchy.membersByFrame.get(frame.id) ?? []
    if (members.length > 0) {
      lines.push('', ...members.map(member => formatMarkdownNodeBullet(member, footnotes.indicesByNodeId.get(member.id))))
    }
    sections.push(lines.join('\n'))
    for (const childFrame of hierarchy.childFramesByParent.get(frame.id) ?? []) {
      appendFrameSection(childFrame, depth + 1)
    }
  }

  for (const frame of hierarchy.rootFrames) {
    appendFrameSection(frame, 2)
  }

  if (hierarchy.ungroupedNodes.length > 0) {
    const bullets = hierarchy.ungroupedNodes.map(node => formatMarkdownNodeBullet(node, footnotes.indicesByNodeId.get(node.id)))
    if (hierarchy.frames.length > 0) {
      sections.push([UNGROUPED_SECTION_LINE, '', ...bullets].join('\n'))
    } else {
      sections.push(bullets.join('\n'))
    }
  }

  if (doc.edges.length > 0) {
    const displayNameById = new Map<string, string>(
      doc.nodes.map(node => [node.id, normalizeInline(node.label) || node.id]),
    )
    const relationLines = doc.edges.map((edge) => {
      const sourceName = displayNameById.get(edge.source) ?? edge.source
      const targetName = displayNameById.get(edge.target) ?? edge.target
      const edgeName = normalizeInline(edge.label)
      return edgeName !== ''
        ? `- ${sourceName} --[${edgeName}]--> ${targetName}`
        : `- ${sourceName} --> ${targetName}`
    })
    sections.push([RELATIONS_SECTION_LINE, '', ...relationLines].join('\n'))
  }

  if (footnotes.ordered.length > 0) {
    const sourceLines = footnotes.ordered.map(formatMarkdownSourceFootnote)
    sections.push([SOURCES_SECTION_LINE, '', ...sourceLines].join('\n'))
  }

  return `${sections.join('\n\n')}\n`
}

/**
 * Export an Avenlo graph document into valid, escaped Mermaid `flowchart TD` syntax,
 * preserving node `sources` footnote references and `childGraph` / `parentGraph` hierarchy metadata.
 * @param doc - Graph document containing nodes, frames, and edges.
 * @returns Escaped Mermaid `flowchart TD` source ending with a newline.
 */
export function exportGraphToMermaid(doc: GraphExportDocument): string {
  const lines: string[] = ['flowchart TD']
  const parentTarget = formatParentGraphTarget(doc)
  if (parentTarget !== '') {
    lines.push(`  %% parentGraph: ${parentTarget}`)
  }
  const hierarchy = resolveFrameHierarchy(doc.nodes)
  const footnotes = collectExportFootnotes(doc.nodes)
  const mermaidIdByNodeId = new Map<string, string>()
  const childGraphEntries: Array<{ readonly safeId: string; readonly childGraph: string }> = []

  let nodeIndex = 0
  let frameIndex = 0
  for (const node of doc.nodes) {
    if (isFrameRecord(node)) {
      mermaidIdByNodeId.set(node.id, `sg${String(frameIndex)}`)
      frameIndex += 1
    } else {
      mermaidIdByNodeId.set(node.id, `n${String(nodeIndex)}`)
      nodeIndex += 1
    }
  }

  const emittedFrames = new Set<string>()
  const emitNodeDecl = (node: GraphNodeRecord, indent: string): void => {
    const safeId = mermaidIdByNodeId.get(node.id)
    if (safeId === undefined) return
    const displayParts = formatMermaidDecoratedParts(node, safeId, footnotes, childGraphEntries)
    lines.push(`${indent}${safeId}["${displayParts.join('<br/>')}"]`)
  }

  const emitFrameBlock = (frame: GraphNodeRecord, depth: number): void => {
    if (emittedFrames.has(frame.id)) return
    emittedFrames.add(frame.id)
    const safeFrameId = mermaidIdByNodeId.get(frame.id)
    if (safeFrameId === undefined) return
    const indent = '  '.repeat(depth)
    const innerIndent = '  '.repeat(depth + 1)
    const frameDisplay = formatMermaidDecoratedParts(frame, safeFrameId, footnotes, childGraphEntries).join('<br/>')
    lines.push(`${indent}subgraph ${safeFrameId}["${frameDisplay}"]`)
    for (const member of hierarchy.membersByFrame.get(frame.id) ?? []) {
      emitNodeDecl(member, innerIndent)
    }
    for (const childFrame of hierarchy.childFramesByParent.get(frame.id) ?? []) {
      emitFrameBlock(childFrame, depth + 1)
    }
    lines.push(`${indent}end`)
  }

  for (const frame of hierarchy.rootFrames) {
    emitFrameBlock(frame, 1)
  }
  for (const node of hierarchy.ungroupedNodes) {
    emitNodeDecl(node, '  ')
  }

  for (const edge of doc.edges) {
    const srcId = mermaidIdByNodeId.get(edge.source)
    const tgtId = mermaidIdByNodeId.get(edge.target)
    if (srcId === undefined || tgtId === undefined) continue
    const edgeDisplay = formatMermaidEdgeDisplay(edge.label ?? '')
    if (edgeDisplay !== '') {
      lines.push(`  ${srcId} -->|${edgeDisplay}| ${tgtId}`)
    } else {
      lines.push(`  ${srcId} --> ${tgtId}`)
    }
  }

  for (const entry of childGraphEntries) {
    lines.push(`  %% childGraph: ${entry.safeId} -> ${entry.childGraph}`)
  }
  for (const footnote of footnotes.ordered) {
    lines.push(formatMermaidSourceComment(footnote))
  }

  return `${lines.join('\n')}\n`
}

function canvasBoxOfNode(node: AnyGraphNode): Box {
  if (isFrameNode(node)) {
    return {
      x: node.position.x,
      y: node.position.y,
      width: node.measured?.width ?? node.width ?? 520,
      height: node.measured?.height ?? node.height ?? DEFAULT_FRAME_HEIGHT,
    }
  }
  const fallbackW = isMaterialNode(node) ? DEFAULT_MATERIAL_WIDTH : DEFAULT_CARD_WIDTH
  const fallbackH = isMaterialNode(node) ? DEFAULT_MATERIAL_HEIGHT : DEFAULT_CARD_HEIGHT
  return {
    x: node.position.x,
    y: node.position.y,
    width: node.measured?.width ?? node.width ?? fallbackW,
    height: node.measured?.height ?? node.height ?? fallbackH,
  }
}

function readThemeVar(style: CSSStyleDeclaration | undefined, name: string, fallback: string): string {
  const value = style?.getPropertyValue(name).trim()
  return value !== undefined && value !== '' ? value : fallback
}

function readCanvasSvgPalette(explicitTheme?: GraphExportSvgTheme): SvgPalette {
  const hasDoc = typeof document !== 'undefined'
  const rootStyle = hasDoc && typeof getComputedStyle === 'function' ? getComputedStyle(document.documentElement) : undefined
  const colorScheme = rootStyle?.colorScheme ?? ''
  const domDark = colorScheme.includes('dark') && !colorScheme.includes('light')
  const isDark = explicitTheme === undefined ? domDark : explicitTheme === 'dark'
  const themeEl = hasDoc ? document.body : undefined
  const s = isDark === domDark && themeEl !== undefined && typeof getComputedStyle === 'function' ? getComputedStyle(themeEl) : undefined
  const base = isDark ? SVG_PALETTES.dark : SVG_PALETTES.light
  return {
    canvasBg: readThemeVar(s, '--dsw-alias-bg-base', base.canvasBg), cardBg: readThemeVar(s, '--dsw-alias-bg-layer-1', base.cardBg),
    cardBorder: readThemeVar(s, '--dsw-alias-border-l3', base.cardBorder), noteBg: readThemeVar(s, '--dsw-alias-bg-layer-1', base.noteBg),
    noteBorder: readThemeVar(s, '--dsw-alias-state-warn-primary', base.noteBorder), ink: readThemeVar(s, '--dsw-alias-label-primary', base.ink),
    muted: readThemeVar(s, '--dsw-alias-label-secondary', base.muted), edgeStroke: readThemeVar(s, '--dsw-alias-state-business-primary', base.edgeStroke),
    pillBg: readThemeVar(s, '--dsw-alias-bg-layer-1', base.pillBg), pillBorder: readThemeVar(s, '--dsw-alias-border-l3', base.pillBorder),
    frameFillOpacity: base.frameFillOpacity, frameStrokeOpacity: base.frameStrokeOpacity,
  }
}

interface SvgFrameItem {
  readonly id: string
  readonly label: string
  readonly color: FrameColor
  readonly box: Box
}

interface SvgNodeItem {
  readonly id: string
  readonly title: string
  readonly body: string
  readonly isNote: boolean
  readonly box: Box
}

interface SvgEdgeItem {
  readonly id: string
  readonly path: string
  readonly midX: number
  readonly midY: number
  readonly label: string
  readonly dashed: boolean
}

interface SvgScene {
  readonly title: string
  readonly palette: SvgPalette
  readonly padding: number
  readonly minHeight: number
  readonly boxes: readonly Box[]
  readonly frames: readonly SvgFrameItem[]
  readonly edges: readonly SvgEdgeItem[]
  readonly nodes: readonly SvgNodeItem[]
}

function renderSvgScene(scene: SvgScene): string {
  const { palette } = scene
  let viewX = 0
  let viewY = 0
  let width = EMPTY_SVG_WIDTH
  let height = EMPTY_SVG_HEIGHT

  if (scene.boxes.length > 0) {
    let minX = Number.POSITIVE_INFINITY
    let minY = Number.POSITIVE_INFINITY
    let maxX = Number.NEGATIVE_INFINITY
    let maxY = Number.NEGATIVE_INFINITY
    for (const box of scene.boxes) {
      minX = Math.min(minX, box.x)
      minY = Math.min(minY, box.y)
      maxX = Math.max(maxX, box.x + box.width)
      maxY = Math.max(maxY, box.y + box.height)
    }
    if (Number.isFinite(minX) && Number.isFinite(minY) && Number.isFinite(maxX) && Number.isFinite(maxY)) {
      viewX = Math.floor(minX - scene.padding)
      viewY = Math.floor(minY - scene.padding)
      width = Math.max(320, Math.ceil(maxX - minX + scene.padding * 2))
      height = Math.max(scene.minHeight, Math.ceil(maxY - minY + scene.padding * 2))
    }
  }

  const frameElements = scene.frames.map((frame) => {
    const { box } = frame
    const accent = Object.hasOwn(FRAME_ACCENT_HEX, frame.color) ? FRAME_ACCENT_HEX[frame.color] : FRAME_ACCENT_HEX.gray
    const maxUnits = Math.max(10, Math.floor((box.width - 42) / 7.2))
    const frameLine = wrapSvgLines(frame.label || frame.id, maxUnits, 1)[0] ?? frame.id
    return [
      `  <g data-frame-id="${escapeXml(frame.id)}">`,
      `    <rect x="${roundCoord(box.x)}" y="${roundCoord(box.y)}" width="${roundCoord(box.width)}" height="${roundCoord(box.height)}" rx="14" fill="${escapeXml(accent)}" fill-opacity="${escapeXml(palette.frameFillOpacity)}" stroke="${escapeXml(accent)}" stroke-opacity="${escapeXml(palette.frameStrokeOpacity)}" stroke-width="1.25"/>`,
      `    <circle cx="${roundCoord(box.x + 18)}" cy="${roundCoord(box.y + 20)}" r="4.5" fill="${escapeXml(accent)}"/>`,
      `    <text x="${roundCoord(box.x + 30)}" y="${roundCoord(box.y + 24.5)}" fill="${escapeXml(palette.ink)}" font-size="13.5" font-weight="600">${escapeXml(frameLine)}</text>`,
      '  </g>',
    ].join('\n')
  })

  const edgeElements = scene.edges.map((edge) => {
    const dashed = edge.dashed ? ' stroke-dasharray="6 4"' : ''
    const cleanEdgeName = normalizeInline(edge.label)
    const pillMarkup = cleanEdgeName === ''
      ? []
      : (() => {
        const display = wrapSvgLines(cleanEdgeName, 24, 1)[0] ?? cleanEdgeName
        const approxUnits = Array.from(display).reduce(
          (sum, ch) => sum + (/[\u2E80-\u9FFF\uFF00-\uFFEF]/u.test(ch) ? 1.8 : 1),
          0,
        )
        const pillW = Math.max(44, Math.min(200, Math.ceil(approxUnits * 7.2 + 20)))
        const pillH = 22
        return [
          `    <rect x="${roundCoord(edge.midX - pillW / 2)}" y="${roundCoord(edge.midY - pillH / 2)}" width="${roundCoord(pillW)}" height="${String(pillH)}" rx="11" fill="${escapeXml(palette.pillBg)}" stroke="${escapeXml(palette.pillBorder)}" stroke-width="0.9"/>`,
          `    <text x="${roundCoord(edge.midX)}" y="${roundCoord(edge.midY + 4)}" text-anchor="middle" fill="${escapeXml(palette.muted)}" font-size="11" font-weight="500">${escapeXml(display)}</text>`,
        ]
      })()
    return [
      `  <g data-edge-id="${escapeXml(edge.id)}">`,
      `    <path d="${escapeXml(edge.path)}" fill="none" stroke="${escapeXml(palette.edgeStroke)}" stroke-width="1.75" marker-end="url(#avenlo-graph-arrow)"${dashed}/>`,
      ...pillMarkup,
      '  </g>',
    ].join('\n')
  })

  const nodeElements = scene.nodes.map((node) => {
    const { box, isNote } = node
    const cardFill = isNote ? palette.noteBg : palette.cardBg
    const cardStroke = isNote ? palette.noteBorder : palette.cardBorder
    const strokeWidth = isNote ? '1.4' : '1.1'
    const headingUnits = Math.max(10, Math.floor((box.width - 28) / 7.2))
    const bodyUnits = Math.max(12, Math.floor((box.width - 28) / 6.4))
    const headingLines = wrapSvgLines(node.title || node.id, headingUnits, 2)
    const effectiveHeadingLines = headingLines.length > 0 ? headingLines : [node.id]
    const bodyLines = wrapSvgLines(node.body, bodyUnits, 3)

    const headingLineHeight = 18
    const bodyLineHeight = 15.5
    const gapBetween = bodyLines.length > 0 ? 6 : 0
    const blockHeight = effectiveHeadingLines.length * headingLineHeight
      + gapBetween
      + bodyLines.length * bodyLineHeight
    const blockTop = box.y + Math.max(14, (box.height - blockHeight) / 2)
    const firstHeadingBaseline = blockTop + 13.5
    const cx = box.x + box.width / 2

    const headingTspans = effectiveHeadingLines
      .map((line, index) => `<tspan x="${roundCoord(cx)}" dy="${index === 0 ? '0' : String(headingLineHeight)}">${escapeXml(line)}</tspan>`)
      .join('')
    const bodyBaseline = firstHeadingBaseline + (effectiveHeadingLines.length - 1) * headingLineHeight + gapBetween + 14
    const bodyMarkup = bodyLines.length === 0
      ? []
      : [
        `    <text x="${roundCoord(cx)}" y="${roundCoord(bodyBaseline)}" text-anchor="middle" fill="${escapeXml(palette.muted)}" font-size="11.5">${bodyLines
          .map((line, index) => `<tspan x="${roundCoord(cx)}" dy="${index === 0 ? '0' : String(bodyLineHeight)}">${escapeXml(line)}</tspan>`)
          .join('')}</text>`,
      ]

    return [
      `  <g data-node-id="${escapeXml(node.id)}">`,
      `    <rect x="${roundCoord(box.x)}" y="${roundCoord(box.y)}" width="${roundCoord(box.width)}" height="${roundCoord(box.height)}" rx="12" fill="${escapeXml(cardFill)}" stroke="${escapeXml(cardStroke)}" stroke-width="${strokeWidth}"/>`,
      `    <text x="${roundCoord(cx)}" y="${roundCoord(firstHeadingBaseline)}" text-anchor="middle" fill="${escapeXml(palette.ink)}" font-size="13.5" font-weight="600">${headingTspans}</text>`,
      ...bodyMarkup,
      '  </g>',
    ].join('\n')
  })

  const docTitleLines = scene.title === '' ? [] : [`  <title>${escapeXml(scene.title)}</title>`]

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<svg xmlns="http://www.w3.org/2000/svg" width="${String(width)}" height="${String(height)}" viewBox="${String(viewX)} ${String(viewY)} ${String(width)} ${String(height)}" font-family="system-ui,-apple-system,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif">`,
    ...docTitleLines,
    '  <defs>',
    `    <marker id="avenlo-graph-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="${escapeXml(palette.edgeStroke)}"/></marker>`,
    '  </defs>',
    `  <rect x="${String(viewX)}" y="${String(viewY)}" width="${String(width)}" height="${String(height)}" fill="${escapeXml(palette.canvasBg)}"/>`,
    ...frameElements,
    ...edgeElements,
    ...nodeElements,
    '</svg>',
    '',
  ].join('\n')
}

/**
 * Export an Avenlo graph document into a self-contained, 100% offline vector SVG document.
 * Computes a padded bounding box across all frames and nodes, escapes all XML content,
 * embeds zero external fonts or URLs, and handles empty graphs without producing `NaN` viewBox coordinates.
 * @param doc - Graph document containing nodes, frames, and edges.
 * @param options - Optional theme (`'light'` or `'dark'`) and outer canvas padding.
 * @returns Standalone UTF-8 `.svg` XML document string.
 */
export function exportGraphToSvg(
  doc: GraphExportDocument,
  options?: GraphSvgExportOptions,
): string {
  const theme: GraphExportSvgTheme = options?.theme === 'dark' ? 'dark' : 'light'
  const palette = SVG_PALETTES[theme]
  const padding = Math.min(
    MAX_SVG_PADDING,
    Math.max(0, options?.padding !== undefined && Number.isFinite(options.padding) ? options.padding : DEFAULT_SVG_PADDING),
  )

  const boxById = new Map<string, Box>(doc.nodes.map(node => [node.id, boxOfNode(node)]))

  // Paint outer frames before nested frames by sorting area descending.
  const frames: SvgFrameItem[] = doc.nodes
    .filter(isFrameRecord)
    .sort((left, right) => {
      const leftBox = boxById.get(left.id)
      const rightBox = boxById.get(right.id)
      return (rightBox === undefined ? 0 : rectArea(rightBox)) - (leftBox === undefined ? 0 : rectArea(leftBox))
    })
    .flatMap((frame) => {
      const box = boxById.get(frame.id)
      return box === undefined ? [] : [{ id: frame.id, label: frame.label, color: frame.color ?? 'gray', box }]
    })

  const nodes: SvgNodeItem[] = doc.nodes
    .filter(node => !isFrameRecord(node))
    .flatMap((node) => {
      const box = boxById.get(node.id)
      if (box === undefined) return []
      return [{
        id: node.id,
        title: node.label || node.id,
        body: extractNodeBody(node),
        isNote: node.kind === 'note',
        box,
      }]
    })

  const edges: SvgEdgeItem[] = doc.edges.flatMap((edge) => {
    const srcBox = boxById.get(edge.source)
    const tgtBox = boxById.get(edge.target)
    if (srcBox === undefined || tgtBox === undefined) return []
    const curve = computeEdgeCurve(srcBox, tgtBox, edge.source === edge.target)
    return [{
      id: edge.id,
      path: curve.path,
      midX: curve.midX,
      midY: curve.midY,
      label: edge.label ?? '',
      dashed: edge.edgeKind === 'dependency',
    }]
  })

  return renderSvgScene({
    title: normalizeInline(doc.name),
    palette,
    padding,
    minHeight: 200,
    boxes: [...boxById.values()],
    frames,
    edges,
    nodes,
  })
}

/**
 * Render live React Flow canvas nodes and edges into a standalone SVG string matching active theme variables
 * and edge routing mode while respecting collapsed/hidden visibility.
 * @param nodes - Current canvas React Flow nodes.
 * @param edges - Current canvas React Flow edges.
 * @param options - Optional export title and edge routing mode.
 * @returns Complete standalone `.svg` XML document string.
 */
export function buildGraphSvgString(
  nodes: readonly AnyGraphNode[],
  edges: readonly GraphEdge[],
  options?: GraphExportOptions,
): string {
  const visibleNodes = nodes.filter(node => node.hidden !== true)
  const visibleEdges = edges.filter(edge => edge.hidden !== true)
  const boxById = new Map<string, Box>(visibleNodes.map(node => [node.id, canvasBoxOfNode(node)]))
  const routingMode = options?.routingMode ?? 'orthogonal'

  const frames: SvgFrameItem[] = visibleNodes
    .filter(isFrameNode)
    .flatMap((frame) => {
      const box = boxById.get(frame.id)
      return box === undefined ? [] : [{ id: frame.id, label: frame.data.label, color: frame.data.color, box }]
    })

  const nonFrames = visibleNodes.filter(node => !isFrameNode(node))
  const nonFrameBoxes = nonFrames.flatMap((node) => {
    const box = boxById.get(node.id)
    return box === undefined ? [] : [{ id: node.id, box }]
  })

  const hintNodes = new Map<string, GraphNodeHintBox>()
  for (const node of visibleNodes) {
    const box = boxById.get(node.id)
    if (box === undefined) continue
    hintNodes.set(node.id, { id: node.id, ...box, isFrame: isFrameNode(node) })
  }
  const hintEdges = visibleEdges.map(edge => ({
    id: edge.id,
    source: edge.source,
    target: edge.target,
    label: typeof edge.label === 'string' ? edge.label : undefined,
    hidden: edge.hidden,
  }))
  const edgeHints = buildGraphEdgeRoutingHints({ edges: hintEdges, nodes: hintNodes, routingMode })

  const svgEdges: SvgEdgeItem[] = visibleEdges.flatMap((edge) => {
    const srcBox = boxById.get(edge.source)
    const tgtBox = boxById.get(edge.target)
    if (srcBox === undefined || tgtBox === undefined) return []
    const rawLabel = typeof edge.label === 'string' ? edge.label : ''
    if (edge.source === edge.target) {
      const selfCurve = computeEdgeCurve(srcBox, tgtBox, true)
      return [{
        id: edge.id,
        path: selfCurve.path,
        midX: selfCurve.midX,
        midY: selfCurve.midY,
        label: rawLabel,
        dashed: edge.data?.kind === 'dependency',
      }]
    }
    const anchors = resolveEdgeAnchors(srcBox, tgtBox)
    const obstacles = nonFrameBoxes
      .filter(item => item.id !== edge.source && item.id !== edge.target)
      .map(item => item.box)
    const hint = edgeHints.get(edge.id)
    const parallelOffset = parallelEdgeSlot(visibleEdges, edge.id, edge.source, edge.target)
    const params = {
      ...anchors,
      sourceWidth: srcBox.width,
      targetWidth: tgtBox.width,
      obstacles,
      endpointBoxes: [srcBox, tgtBox],
      parallelOffset,
      busOffset: hint?.busOffset,
      avoidLabelBoxes: hint?.avoidLabelBoxes,
      labelSize: hint?.labelSize,
    }
    const [path, midX, midY] = routingMode === 'smooth'
      ? routeEdge(params)
      : computeOrthogonalEdgePath(params)
    return [{
      id: edge.id,
      path,
      midX,
      midY,
      label: rawLabel,
      dashed: edge.data?.kind === 'dependency',
    }]
  })

  const svgNodes: SvgNodeItem[] = nonFrames.flatMap((node) => {
    const box = boxById.get(node.id)
    if (box === undefined) return []
    const body = isMaterialNode(node)
      ? (node.data.content ?? node.data.fileName ?? '')
      : (node.data.description ?? '')
    return [{
      id: node.id,
      title: node.data.label || node.id,
      body,
      isNote: isMaterialNode(node) && node.data.material === 'note',
      box,
    }]
  })

  return renderSvgScene({
    title: normalizeInline(options?.title),
    palette: readCanvasSvgPalette(options?.theme),
    padding: DEFAULT_SVG_PADDING,
    minHeight: 240,
    boxes: [...boxById.values()],
    frames,
    edges: svgEdges,
    nodes: svgNodes,
  })
}

/**
 * Trigger a browser download for a generated Blob and release its object URL afterwards.
 * @param blob - Binary or text Blob payload to save.
 * @param filename - Suggested download filename.
 * @param revokeDelayMs - Delay in milliseconds before revoking the temporary object URL; defaults to `1000`.
 */
export function triggerBlobDownload(blob: Blob, filename: string, revokeDelayMs = 1000): void {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  window.setTimeout(() => { URL.revokeObjectURL(url) }, revokeDelayMs)
}

/**
 * Export live canvas nodes and edges as a `.svg` vector file and trigger a browser download.
 * @param nodes - Current canvas React Flow nodes.
 * @param edges - Current canvas React Flow edges.
 * @param options - Optional export title and edge routing mode.
 */
export function downloadGraphSvg(
  nodes: readonly AnyGraphNode[],
  edges: readonly GraphEdge[],
  options?: GraphExportOptions,
): void {
  const svg = buildGraphSvgString(nodes, edges, options)
  const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' })
  triggerBlobDownload(blob, buildGraphExportFilename(options?.title, 'svg'))
}

/**
 * Rasterize live canvas nodes and edges via an offscreen 2x `<canvas>` into a `.png` image and trigger download.
 * @param nodes - Current canvas React Flow nodes.
 * @param edges - Current canvas React Flow edges.
 * @param options - Optional export title and edge routing mode.
 * @returns Resolves once the PNG Blob download has been triggered.
 */
export async function downloadGraphPng(
  nodes: readonly AnyGraphNode[],
  edges: readonly GraphEdge[],
  options?: GraphExportOptions,
): Promise<void> {
  const svg = buildGraphSvgString(nodes, edges, options)
  const match = /viewBox="[^ ]+ [^ ]+ (\d+) (\d+)"/.exec(svg)
  const w = match?.[1] === undefined ? 1200 : Number(match[1])
  const h = match?.[2] === undefined ? 800 : Number(match[2])
  const scale = 2
  const svgBlob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' })
  const url = URL.createObjectURL(svgBlob)
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image()
      el.onload = () => { resolve(el) }
      el.onerror = () => { reject(new Error('Failed to load SVG into image element for PNG export')) }
      el.src = url
    })
    const canvas = document.createElement('canvas')
    canvas.width = w * scale
    canvas.height = h * scale
    const ctx = canvas.getContext('2d')
    if (ctx === null) throw new Error('Canvas 2D context unavailable')
    ctx.scale(scale, scale)
    ctx.drawImage(img, 0, 0, w, h)
    const pngBlob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob === null) reject(new Error('Canvas toBlob returned null'))
        else resolve(blob)
      }, 'image/png')
    })
    triggerBlobDownload(pngBlob, buildGraphExportFilename(options?.title, 'png'))
  } finally {
    URL.revokeObjectURL(url)
  }
}

/**
 * Build a Windows-safe export filename for the given graph title and target export format.
 * Strips control characters, Windows-illegal characters (`<>:"/\\|?*`), trailing dots/spaces,
 * and neutralizes Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`-`COM9`, `LPT1`-`LPT9`).
 * @param title - Raw graph title or filename stem.
 * @param format - Target offline or image export format (`'markdown'`, `'mermaid'`, `'svg'`, or `'png'`).
 * @returns Sanitized filename with matching extension (`.md`, `.mmd`, `.svg`, or `.png`).
 */
export function buildGraphExportFilename(title: string | undefined, format: GraphExportFormat | 'png'): string {
  const extension = EXPORT_EXTENSION_BY_FORMAT[format]
  let stem = (title ?? '').replace(/\p{Cf}+/gu, '').replace(/[\u0080-\u009F]+/gu, '').trim()
  // Strip known graph/export suffixes so repeated exports do not stack extensions.
  stem = stem.replace(/(?:\.graph\.json|\.json|\.md|\.mmd|\.svg|\.png)+$/iu, '')
  // Strip ASCII control characters and Windows-illegal filename characters.
  stem = stem.replace(/[\u0000-\u001F\u007F<>:"/\\|?*]+/gu, '-')
  // Collapse whitespace around dashes and repeated dashes.
  stem = stem.replace(/\s+/gu, ' ').replace(/\s*-\s*/gu, '-').replace(/-{2,}/gu, '-')
  // Strip leading/trailing dots, spaces, and dashes (Windows forbids trailing dots/spaces).
  stem = stem.replace(/^[.\s-]+|[.\s-]+$/gu, '')
  // Bound filename stem length without splitting surrogate pairs.
  stem = Array.from(stem).slice(0, MAX_FILENAME_STEM_CODEPOINTS).join('').replace(/[.\s-]+$/gu, '')
  if (stem === '') {
    stem = FALLBACK_FILENAME_STEM
  } else if (WINDOWS_RESERVED_BASENAME.test(stem)) {
    stem = `graph-${stem}`
  }
  return `${stem}${extension}`
}

/**
 * Produce a complete {@link GraphExportArtifact} (content, MIME type, extension, and Windows-safe filename).
 * @param doc - Graph document to export.
 * @param format - Target offline export format.
 * @param options - Optional SVG rendering options when `format === 'svg'`.
 * @returns Discriminated export artifact ready for clipboard copy or file download.
 */
export function buildGraphExportArtifact(
  doc: GraphExportDocument,
  format: GraphExportFormat,
  options?: GraphSvgExportOptions,
): GraphExportArtifact {
  const filename = buildGraphExportFilename(doc.name, format)
  switch (format) {
    case 'markdown':
      return {
        format: 'markdown',
        mimeType: 'text/markdown;charset=utf-8',
        extension: '.md',
        filename,
        content: exportGraphToMarkdown(doc),
      }
    case 'mermaid':
      return {
        format: 'mermaid',
        mimeType: 'text/plain;charset=utf-8',
        extension: '.mmd',
        filename,
        content: exportGraphToMermaid(doc),
      }
    case 'svg':
      return {
        format: 'svg',
        mimeType: 'image/svg+xml;charset=utf-8',
        extension: '.svg',
        filename,
        content: exportGraphToSvg(doc, options),
      }
  }
}
