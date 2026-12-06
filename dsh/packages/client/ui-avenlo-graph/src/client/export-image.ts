/** 客户端图画布离线导出工具：生成遵循当前明暗主题变量的独立 SVG 与高清 2x PNG 图像。 */
import { Position } from '@xyflow/react'
import {
  buildGraphEdgeRoutingHints,
  computeOrthogonalEdgePath,
  parallelEdgeSlot,
  routeEdge,
  shouldRouteVertically,
  type EdgeRoutingMode,
  type GraphNodeHintBox,
} from './edge-path.ts'
import {
  isFrameNode,
  isMaterialNode,
  type AnyGraphNode,
  type FrameColor,
  type GraphEdge,
} from './graph.ts'

const EXPORT_FRAME_WIDTH = 520
const EXPORT_FRAME_HEIGHT = 240

/** 客户端 SVG 导出的可选主题与路由配置。 */
export interface GraphExportOptions {
  /** 图表标题，用于文件无障碍标题及建议文件名。 */
  readonly title?: string
  /** 当前画布边路由模式，默认 `'orthogonal'`。 */
  readonly routingMode?: EdgeRoutingMode
}

interface ResolvedBox {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

const FRAME_ACCENT_HEX: Record<FrameColor, string> = {
  gray: '#6B7280',
  violet: '#7C3AED',
  amber: '#D97706',
  green: '#059669',
  sky: '#0284C7',
  rose: '#E11D48',
}

function xmlEscape(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function readThemeVar(style: CSSStyleDeclaration | undefined, name: string, fallback: string): string {
  const value = style?.getPropertyValue(name).trim()
  return value !== undefined && value !== '' ? value : fallback
}

function nodeBoxOf(node: AnyGraphNode): ResolvedBox {
  if (isFrameNode(node)) {
    return {
      x: node.position.x,
      y: node.position.y,
      width: node.measured?.width ?? node.width ?? EXPORT_FRAME_WIDTH,
      height: node.measured?.height ?? node.height ?? EXPORT_FRAME_HEIGHT,
    }
  }
  const fallbackW = isMaterialNode(node) ? 260 : 220
  const fallbackH = isMaterialNode(node) ? 104 : 96
  return {
    x: node.position.x,
    y: node.position.y,
    width: node.measured?.width ?? node.width ?? fallbackW,
    height: node.measured?.height ?? node.height ?? fallbackH,
  }
}

function wrapLines(text: string, maxUnits: number, maxLines: number): string[] {
  const clean = text.trim()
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
    const weight = /[\u4E00-\u9FFF\u3000-\u303F\uFF00-\uFFEF]/u.test(ch) ? 1.8 : 1
    if (units + weight > maxUnits && current !== '') {
      if (lines.length + 1 >= maxLines) {
        lines.push(`${current.slice(0, Math.max(1, current.length - 1))}…`)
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

function pickEdgeAnchors(
  srcBox: ResolvedBox,
  tgtBox: ResolvedBox,
): {
  readonly sourceX: number
  readonly sourceY: number
  readonly sourcePosition: Position
  readonly targetX: number
  readonly targetY: number
  readonly targetPosition: Position
} {
  const srcCx = srcBox.x + srcBox.width / 2
  const srcCy = srcBox.y + srcBox.height / 2
  const tgtCx = tgtBox.x + tgtBox.width / 2
  const tgtCy = tgtBox.y + tgtBox.height / 2
  const dx = tgtCx - srcCx
  const dy = tgtCy - srcCy
  if (shouldRouteVertically(srcBox, tgtBox)) {
    if (dy >= 0) {
      return {
        sourceX: srcCx,
        sourceY: srcBox.y + srcBox.height,
        sourcePosition: Position.Bottom,
        targetX: tgtCx,
        targetY: tgtBox.y,
        targetPosition: Position.Top,
      }
    }
    return {
      sourceX: srcCx,
      sourceY: srcBox.y,
      sourcePosition: Position.Top,
      targetX: tgtCx,
      targetY: tgtBox.y + tgtBox.height,
      targetPosition: Position.Bottom,
    }
  }
  if (dx >= 0) {
    return {
      sourceX: srcBox.x + srcBox.width,
      sourceY: srcCy,
      sourcePosition: Position.Right,
      targetX: tgtBox.x,
      targetY: tgtCy,
      targetPosition: Position.Left,
    }
  }
  return {
    sourceX: srcBox.x,
    sourceY: srcCy,
    sourcePosition: Position.Left,
    targetX: tgtBox.x + tgtBox.width,
    targetY: tgtCy,
    targetPosition: Position.Right,
  }
}

/**
 * 将当前画布节点与边渲染为自包含的独立 SVG 字符串，忠实反映当前主题配色、分组层、连线与标注。
 * @param nodes - 画布当前节点集合。
 * @param edges - 画布当前边集合。
 * @param options - 导出标题与边路由模式设置。
 * @returns 完整的独立 `.svg` XML 文档文本。
 */
export function buildGraphSvgString(
  nodes: readonly AnyGraphNode[],
  edges: readonly GraphEdge[],
  options?: GraphExportOptions,
): string {
  const visibleNodes = nodes.filter(node => node.hidden !== true)
  const visibleEdges = edges.filter(edge => edge.hidden !== true)
  const docStyle = typeof document !== 'undefined' && typeof getComputedStyle === 'function'
    ? getComputedStyle(document.documentElement)
    : undefined
  const canvasBg = readThemeVar(docStyle, '--dsw-alias-bg-base', '#F9FAFC')
  const cardBg = readThemeVar(docStyle, '--dsw-alias-bg-layer-1', '#FFFFFF')
  const ink = readThemeVar(docStyle, '--dsw-alias-label-primary', '#111827')
  const muted = readThemeVar(docStyle, '--dsw-alias-label-secondary', '#6B7280')
  const accent = readThemeVar(docStyle, '--dsw-alias-state-business-primary', '#2563EB')
  const borderColor = readThemeVar(docStyle, '--dsw-alias-border-l3', '#D1D5DB')
  const warnAccent = readThemeVar(docStyle, '--dsw-alias-state-warn-primary', '#D97706')

  const boxById = new Map<string, ResolvedBox>(visibleNodes.map(node => [node.id, nodeBoxOf(node)]))
  const pad = 48
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  for (const box of boxById.values()) {
    minX = Math.min(minX, box.x)
    minY = Math.min(minY, box.y)
    maxX = Math.max(maxX, box.x + box.width)
    maxY = Math.max(maxY, box.y + box.height)
  }
  if (!Number.isFinite(minX)) {
    minX = 0
    minY = 0
    maxX = 640
    maxY = 360
  }
  const viewX = Math.floor(minX - pad)
  const viewY = Math.floor(minY - pad)
  const width = Math.max(320, Math.ceil(maxX - minX + pad * 2))
  const height = Math.max(240, Math.ceil(maxY - minY + pad * 2))

  const frames = visibleNodes.filter(isFrameNode)
  const nonFrames = visibleNodes.filter(node => !isFrameNode(node))
  const nonFrameBoxes = nonFrames.flatMap((node) => {
    const box = boxById.get(node.id)
    return box === undefined ? [] : [{ id: node.id, box }]
  })
  const routingMode = options?.routingMode ?? 'orthogonal'

  const frameSvg = frames.map((frame) => {
    const box = boxById.get(frame.id)
    if (box === undefined) return ''
    const frameHex = FRAME_ACCENT_HEX[frame.data.color]
    return [
      `<g data-frame-id="${xmlEscape(frame.id)}">`,
      `<rect x="${box.x}" y="${box.y}" width="${box.width}" height="${box.height}" rx="14" fill="${frameHex}" fill-opacity="0.06" stroke="${frameHex}" stroke-opacity="0.38" stroke-width="1.2"/>`,
      `<circle cx="${box.x + 18}" cy="${box.y + 20}" r="4.5" fill="${frameHex}"/>`,
      `<text x="${box.x + 30}" y="${box.y + 24.5}" fill="${xmlEscape(ink)}" font-size="13.5" font-weight="600">${xmlEscape(frame.data.label)}</text>`,
      '</g>',
    ].join('')
  }).join('\n')

  const hintNodes = new Map<string, GraphNodeHintBox>()
  for (const node of visibleNodes) {
    const box = boxById.get(node.id)
    if (box === undefined) continue
    hintNodes.set(node.id, {
      id: node.id,
      ...box,
      isFrame: isFrameNode(node),
    })
  }
  const hintEdges = visibleEdges.map(edge => ({
    id: edge.id,
    source: edge.source,
    target: edge.target,
    label: typeof edge.label === 'string' ? edge.label : undefined,
    hidden: edge.hidden,
  }))
  const edgeHints = buildGraphEdgeRoutingHints({ edges: hintEdges, nodes: hintNodes, routingMode })

  const edgeSvg = visibleEdges.map((edge) => {
    const srcBox = boxById.get(edge.source)
    const tgtBox = boxById.get(edge.target)
    if (srcBox === undefined || tgtBox === undefined) return ''
    const anchors = pickEdgeAnchors(srcBox, tgtBox)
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
    const [d, labelX, labelY] = routingMode === 'smooth'
      ? routeEdge(params)
      : computeOrthogonalEdgePath(params)
    const dashed = edge.data?.kind === 'dependency' ? ' stroke-dasharray="6 4"' : ''
    const rawLabel = typeof edge.label === 'string' ? edge.label.trim() : ''
    const labelBlock = rawLabel === ''
      ? ''
      : (() => {
        const display = rawLabel.length > 22 ? `${rawLabel.slice(0, 21)}…` : rawLabel
        const pillW = Math.max(48, Math.min(184, display.length * 10 + 18))
        return [
          `<rect x="${labelX - pillW / 2}" y="${labelY - 11}" width="${pillW}" height="22" rx="11" fill="${xmlEscape(cardBg)}" stroke="${xmlEscape(borderColor)}" stroke-width="0.8"/>`,
          `<text x="${labelX}" y="${labelY + 4}" text-anchor="middle" fill="${xmlEscape(muted)}" font-size="11" font-weight="500">${xmlEscape(display)}</text>`,
        ].join('')
      })()
    return [
      `<g data-edge-id="${xmlEscape(edge.id)}">`,
      `<path d="${xmlEscape(d)}" fill="none" stroke="${xmlEscape(accent)}" stroke-width="1.75" marker-end="url(#avenlo-export-arrow)"${dashed}/>`,
      labelBlock,
      '</g>',
    ].join('')
  }).join('\n')

  const nodeSvg = nonFrames.map((node) => {
    const box = boxById.get(node.id)
    if (box === undefined) return ''
    const isNote = isMaterialNode(node) && node.data.material === 'note'
    const stroke = isNote ? warnAccent : borderColor
    const fillOpacity = isNote ? ' fill-opacity="0.96"' : ''
    const titleLines = wrapLines(node.data.label || node.id, Math.max(12, Math.floor((box.width - 28) / 7)), 2)
    const subtitle = isMaterialNode(node)
      ? (node.data.content ?? node.data.fileName ?? '')
      : (node.data.description ?? '')
    const subLines = wrapLines(subtitle, Math.max(14, Math.floor((box.width - 28) / 6.5)), 2)
    const cx = box.x + box.width / 2
    const hasSub = subLines.length > 0
    const startY = box.y + (hasSub ? Math.max(28, box.height / 2 - 14) : Math.max(30, box.height / 2))
    const titleTspans = titleLines.map((line, i) =>
      `<tspan x="${cx}" dy="${i === 0 ? 0 : 18}">${xmlEscape(line)}</tspan>`).join('')
    const subSvg = subLines.length === 0
      ? ''
      : `<text x="${cx}" y="${startY + titleLines.length * 18 + 2}" text-anchor="middle" fill="${xmlEscape(muted)}" font-size="11.5">${subLines.map((line, i) =>
        `<tspan x="${cx}" dy="${i === 0 ? 0 : 16}">${xmlEscape(line)}</tspan>`).join('')}</text>`
    return [
      `<g data-node-id="${xmlEscape(node.id)}">`,
      `<rect x="${box.x}" y="${box.y}" width="${box.width}" height="${box.height}" rx="12" fill="${xmlEscape(cardBg)}"${fillOpacity} stroke="${xmlEscape(stroke)}" stroke-width="${isNote ? '1.4' : '1'}"/>`,
      `<text x="${cx}" y="${startY}" text-anchor="middle" fill="${xmlEscape(ink)}" font-size="13.5" font-weight="600">${titleTspans}</text>`,
      subSvg,
      '</g>',
    ].join('')
  }).join('\n')

  const titleMarkup = options?.title !== undefined && options.title.trim() !== ''
    ? `<title>${xmlEscape(options.title.trim())}</title>\n`
    : ''

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${viewX} ${viewY} ${width} ${height}" font-family="'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif">`,
    `${titleMarkup}<defs><marker id="avenlo-export-arrow" viewBox="-8 -8 16 16" markerWidth="10" markerHeight="10" refX="0" refY="0" orient="auto-start-reverse"><path d="M -7 -4 L 0 0 L -7 4 Z" fill="${xmlEscape(accent)}"/></marker></defs>`,
    `<rect x="${viewX}" y="${viewY}" width="${width}" height="${height}" fill="${xmlEscape(canvasBg)}"/>`,
    frameSvg,
    edgeSvg,
    nodeSvg,
    '</svg>\n',
  ].join('\n')
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  window.setTimeout(() => { URL.revokeObjectURL(url) }, 1000)
}

function safeDownloadStem(title: string): string {
  const clean = title.trim().replace(/[\\/:*?"<>|]+/gu, '-').replace(/^-+|-+$/gu, '')
  return clean !== '' ? clean : 'avenlo-graph'
}

/**
 * 将当前图导出为 `.svg` 矢量文件并触发浏览器下载。
 * @param nodes - 画布当前节点集合。
 * @param edges - 画布当前边集合。
 * @param options - 导出标题与边路由模式设置。
 */
export function downloadGraphSvg(
  nodes: readonly AnyGraphNode[],
  edges: readonly GraphEdge[],
  options?: GraphExportOptions,
): void {
  const svg = buildGraphSvgString(nodes, edges, options)
  const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' })
  triggerBlobDownload(blob, `${safeDownloadStem(options?.title ?? 'graph')}.svg`)
}

/**
 * 通过离线 2x `<canvas>` 栅格化将当前图导出为高清 `.png` 位图并触发下载。
 * @param nodes - 画布当前节点集合。
 * @param edges - 画布当前边集合。
 * @param options - 导出标题与边路由模式设置。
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
    triggerBlobDownload(pngBlob, `${safeDownloadStem(options?.title ?? 'graph')}.png`)
  } finally {
    URL.revokeObjectURL(url)
  }
}
