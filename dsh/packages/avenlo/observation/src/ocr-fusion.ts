/**
 * UI Automation + Dual-Layer OCR spatial/text fusion and non-vision capability boundary detection.
 * Deduplicates OCR text lines already covered by UIA controls, emits synthetic clickable `ocr_<n>`
 * targets, redacts OCR lines overlapping password inputs, and surfaces `text_only_uia_ocr_boundary`
 * when `!imageCapable && !groundingEndpointConfigured` encounters sparse UIA + unlabeled visual regions.
 */
import type { OcrEngineKind, OcrTextLine, UiElementNode, UiTreeSnapshot } from './types.ts'
import { sanitizeUiText, scrubUiSecretValue } from './ui-tree-utils.ts'

/** Deterministic capability notice identifier when non-vision UIA + OCR hits unlabeled visual regions. */
export const TEXT_ONLY_UIA_OCR_BOUNDARY_NOTICE = 'text_only_uia_ocr_boundary' as const

/** Human- and model-readable guidance paired with {@link TEXT_ONLY_UIA_OCR_BOUNDARY_NOTICE}. */
export const TEXT_ONLY_UIA_OCR_BOUNDARY_GUIDANCE =
  '当前为纯文本模型且未配置 Vision Grounder sidecar：界面存在稀疏 UIA 节点或无文字标签的图标/自定义画布/图表区域，UIA3 + 本地 OCR 无法提供语义坐标。请切换支持图像输入的 Vision 模型，或在设置中配置 Vision Grounder sidecar 后配合 zoom / from_zoom 定位。'

/** Bounding box in pixel coordinates. */
export interface PixelRect {
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
}

/** Input parameters accepted by {@link fuseOcrWithUiTree}. */
export interface OcrFusionInput {
  /** UIA element nodes or full {@link UiTreeSnapshot} for the inspected target. */
  readonly uiElements?: readonly UiElementNode[]
  /** Optional full UIA snapshot (used when `uiElements` is not passed directly). */
  readonly uiTree?: UiTreeSnapshot
  /** Raw OCR lines produced by Layer 1 (`windows_media_ocr`) or Layer 2 (`paddle_ocr_v5_onnx`). */
  readonly ocrLines: readonly OcrTextLine[]
  /** Whether the active LLM model supports native image input blocks. */
  readonly imageCapable: boolean
  /** Whether an external Vision Grounder HTTP sidecar is configured. */
  readonly groundingEndpointConfigured: boolean
  /** Optional viewport/screenshot dimensions used to compute unlabeled canvas area ratios. */
  readonly viewportBounds?: {
    readonly w: number
    readonly h: number
  }
  /** Optional explicit unlabeled canvas regions detected by visual heuristics or synthetic test fixtures. */
  readonly unlabeledCanvasRegions?: readonly PixelRect[]
  /** Optional explicit hint from upstream visual heuristics indicating dense unlabeled canvas content. */
  readonly hasDenseUnlabeledCanvas?: boolean
}

/** Synthetic clickable UI element generated from an un-covered OCR line (`ocr_<n>`). */
export interface OcrSyntheticNode extends UiElementNode {
  readonly source: 'ocr'
  readonly engine: OcrEngineKind
  readonly confidence?: number
}

/** Empirical UIA + OCR coverage diagnostics computed during fusion. */
export interface OcrCoverageDiagnostics {
  readonly uiaElementCount: number
  readonly labeledInteractiveUiaCount: number
  readonly rawOcrLineCount: number
  readonly deduplicatedOcrCount: number
  readonly redactedPasswordOcrCount: number
  readonly addedOcrNodeCount: number
  readonly fusedElementCount: number
  readonly labeledTargetCount: number
  readonly unlabeledCanvasRegionsCount: number
  readonly unlabeledCanvasAreaRatio: number
  readonly sparseUiDetected: boolean
}

/** Output returned by {@link fuseOcrWithUiTree}. */
export interface OcrFusionResult {
  /** Non-redundant, password-safe OCR lines re-indexed as `ocr_1`, `ocr_2`, ... */
  readonly ocrLines: readonly OcrTextLine[]
  /** Synthetic clickable `ocr_<n>` UI nodes derived from {@link ocrLines}. */
  readonly syntheticNodes: readonly OcrSyntheticNode[]
  /** Combined list of original UIA elements followed by synthetic `ocr_<n>` nodes. */
  readonly fusedElements: readonly UiElementNode[]
  /** Empirical coverage & deduplication diagnostics. */
  readonly diagnostics: OcrCoverageDiagnostics
  /** Emitted when `!imageCapable && !groundingEndpointConfigured` encounters sparse UIA / unlabeled canvas regions. */
  readonly capabilityNotice?: typeof TEXT_ONLY_UIA_OCR_BOUNDARY_NOTICE
  /** Actionable explanation paired with {@link capabilityNotice}. */
  readonly capabilityGuidance?: string
}

const INTERACTIVE_UIA_ROLES = new Set<string>([
  'button',
  'edit',
  'combobox',
  'checkbox',
  'radiobutton',
  'menuitem',
  'tabitem',
  'listitem',
  'treeitem',
  'hyperlink',
  'slider',
  'spinner',
  'splitbutton',
  'dataitem',
])

const POTENTIAL_CANVAS_ROLES = new Set<string>([
  'custom',
  'pane',
  'image',
  'canvas',
  'graphic',
  'chart',
  'unknown',
  'control',
])

const Y_BAND_SIZE = 128
const MAX_INDEXED_BANDS = 64

function normalizeCompareText(text: string): string {
  const len = text.length
  if (len === 0) return ''
  let out = ''
  for (let i = 0; i < len; i += 1) {
    const c = text.charCodeAt(i)
    if (c < 0x20 || c >= 0x7f) {
      return text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
    }
    if (c >= 0x41 && c <= 0x5a) {
      out += String.fromCharCode(c + 32)
    } else if ((c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39)) {
      out += text.charAt(i)
    }
  }
  return out
}

function hasNonBlankText(text: string | undefined): boolean {
  if (text === undefined || text.length === 0) return false
  const c0 = text.charCodeAt(0)
  if (c0 > 0x20 && c0 < 0x7f) return true
  return text.trim().length > 0
}

function rectArea(rect: PixelRect): number {
  return Math.max(0, rect.w) * Math.max(0, rect.h)
}

function rectsIntersect(a: PixelRect, b: PixelRect): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
}

function intersectionArea(a: PixelRect, b: PixelRect): number {
  const left = Math.max(a.x, b.x)
  const top = Math.max(a.y, b.y)
  const right = Math.min(a.x + a.w, b.x + b.w)
  const bottom = Math.min(a.y + a.h, b.y + b.h)
  if (right <= left || bottom <= top) return 0
  return (right - left) * (bottom - top)
}

function pointInsideRect(px: number, py: number, rect: PixelRect): boolean {
  return px >= rect.x && px <= rect.x + rect.w && py >= rect.y && py <= rect.y + rect.h
}

function rectsOverlapSubstantially(ocrRect: PixelRect, uiaRect: PixelRect, ocrCenter: { x: number; y: number }): boolean {
  const ocrArea = rectArea(ocrRect)
  if (ocrArea <= 0) {
    return false
  }
  const inter = intersectionArea(ocrRect, uiaRect)
  if (inter <= 0) return false
  const overlapOverOcr = inter / ocrArea
  const unionArea = ocrArea + rectArea(uiaRect) - inter
  const iou = unionArea > 0 ? inter / unionArea : 0
  return overlapOverOcr >= 0.5 || iou >= 0.35 || (pointInsideRect(ocrCenter.x, ocrCenter.y, uiaRect) && overlapOverOcr >= 0.25)
}

interface NormalizedUiDedupEntry {
  readonly node: UiElementNode
  normName?: string
  normValue?: string
}

interface LabeledChildPointEntry {
  readonly node: UiElementNode
  readonly cx: number
  readonly cy: number
}

function addToBand<T>(bands: Map<number, T[]>, band: number, item: T): void {
  const bucket = bands.get(band)
  if (bucket !== undefined) {
    bucket.push(item)
  } else {
    bands.set(band, [item])
  }
}

function indexRectInYBand<T>(
  bands: Map<number, T[]>,
  large: T[],
  rect: PixelRect,
  item: T,
): void {
  const bStart = Math.floor(rect.y / Y_BAND_SIZE)
  const bEnd = Math.floor((rect.y + rect.h) / Y_BAND_SIZE)
  if (!Number.isFinite(bStart) || !Number.isFinite(bEnd) || bEnd - bStart > MAX_INDEXED_BANDS) {
    large.push(item)
    return
  }
  for (let b = bStart; b <= bEnd; b += 1) {
    addToBand(bands, b, item)
  }
}

function normalizedTextMatches(normOcr: string, normCandidate: string): boolean {
  if (normCandidate.length === 0) return false
  if (normCandidate === normOcr) return true
  if (normCandidate.includes(normOcr) || normOcr.includes(normCandidate)) {
    const minLen = Math.min(normCandidate.length, normOcr.length)
    const maxLen = Math.max(normCandidate.length, normOcr.length)
    if (minLen >= 2 && minLen / maxLen >= 0.5) {
      return true
    }
  }
  return false
}

function textsMatchForDedup(normOcr: string, entry: NormalizedUiDedupEntry): boolean {
  if (normOcr.length === 0) return false
  entry.normName ??= normalizeCompareText(entry.node.name)
  if (normalizedTextMatches(normOcr, entry.normName)) return true
  entry.normValue ??= entry.node.value ? normalizeCompareText(entry.node.value) : ''
  return normalizedTextMatches(normOcr, entry.normValue)
}

function hasAnyLabeledChildInBounds(
  el: UiElementNode,
  childPointsByYBand: ReadonlyMap<number, readonly LabeledChildPointEntry[]>,
  allLabeledChildPoints: readonly LabeledChildPointEntry[],
): boolean {
  const bStart = Math.floor(el.bounds.y / Y_BAND_SIZE)
  const bEnd = Math.floor((el.bounds.y + el.bounds.h) / Y_BAND_SIZE)
  if (!Number.isFinite(bStart) || !Number.isFinite(bEnd) || bEnd - bStart > MAX_INDEXED_BANDS) {
    for (const child of allLabeledChildPoints) {
      if (child.node !== el && pointInsideRect(child.cx, child.cy, el.bounds)) return true
    }
    return false
  }
  for (let b = bStart; b <= bEnd; b += 1) {
    const bucket = childPointsByYBand.get(b)
    if (bucket === undefined) continue
    for (const child of bucket) {
      if (child.node !== el && pointInsideRect(child.cx, child.cy, el.bounds)) return true
    }
  }
  return false
}

function hasAnyOcrInBounds(
  elBounds: PixelRect,
  ocrByYBand: ReadonlyMap<number, readonly OcrTextLine[]>,
  largeOcrLines: readonly OcrTextLine[],
  allValidOcrLines: readonly OcrTextLine[],
): boolean {
  const matches = (line: OcrTextLine): boolean => (
    pointInsideRect(line.center.x, line.center.y, elBounds)
    || rectsOverlapSubstantially(line.bounds, elBounds, line.center)
  )
  const bStart = Math.floor(elBounds.y / Y_BAND_SIZE)
  const bEnd = Math.floor((elBounds.y + elBounds.h) / Y_BAND_SIZE)
  if (!Number.isFinite(bStart) || !Number.isFinite(bEnd) || bEnd - bStart > MAX_INDEXED_BANDS) {
    for (const line of allValidOcrLines) {
      if (matches(line)) return true
    }
    return false
  }
  for (const line of largeOcrLines) {
    if (matches(line)) return true
  }
  for (let b = bStart; b <= bEnd; b += 1) {
    const bucket = ocrByYBand.get(b)
    if (bucket === undefined) continue
    for (const line of bucket) {
      if (matches(line)) return true
    }
  }
  return false
}

function detectUnlabeledCanvasRegions(
  canvasCandidates: readonly UiElementNode[],
  uiElements: readonly UiElementNode[],
  rawOcrLines: readonly OcrTextLine[],
  explicitRegions: readonly PixelRect[] | undefined,
): readonly PixelRect[] {
  const regions: PixelRect[] = explicitRegions ? [...explicitRegions] : []
  if (canvasCandidates.length === 0) return regions

  const allLabeledChildPoints: LabeledChildPointEntry[] = []
  const childPointsByYBand = new Map<number, LabeledChildPointEntry[]>()
  for (const el of uiElements) {
    if (el.bounds.w <= 0 || el.bounds.h <= 0) continue
    if (!hasNonBlankText(el.name) && !hasNonBlankText(el.value)) continue
    const entry: LabeledChildPointEntry = {
      node: el,
      cx: el.center?.x ?? (el.bounds.x + Math.floor(el.bounds.w / 2)),
      cy: el.center?.y ?? (el.bounds.y + Math.floor(el.bounds.h / 2)),
    }
    allLabeledChildPoints.push(entry)
    addToBand(childPointsByYBand, Math.floor(entry.cy / Y_BAND_SIZE), entry)
  }

  const allValidOcrLines: OcrTextLine[] = []
  const ocrByYBand = new Map<number, OcrTextLine[]>()
  const largeOcrLines: OcrTextLine[] = []
  for (const line of rawOcrLines) {
    if (line.bounds.w <= 0 || line.bounds.h <= 0 || line.text.trim().length === 0) continue
    allValidOcrLines.push(line)
    const bStart = Math.floor(line.bounds.y / Y_BAND_SIZE)
    const bEnd = Math.floor((line.bounds.y + line.bounds.h) / Y_BAND_SIZE)
    if (!Number.isFinite(bStart) || !Number.isFinite(bEnd) || bEnd - bStart > MAX_INDEXED_BANDS) {
      largeOcrLines.push(line)
      continue
    }
    for (let b = bStart; b <= bEnd; b += 1) {
      addToBand(ocrByYBand, b, line)
    }
    const centerBand = Math.floor(line.center.y / Y_BAND_SIZE)
    if (Number.isFinite(centerBand) && (centerBand < bStart || centerBand > bEnd)) {
      addToBand(ocrByYBand, centerBand, line)
    }
  }

  for (const el of canvasCandidates) {
    if (hasAnyLabeledChildInBounds(el, childPointsByYBand, allLabeledChildPoints)) continue
    if (!hasAnyOcrInBounds(el.bounds, ocrByYBand, largeOcrLines, allValidOcrLines)) {
      regions.push(el.bounds)
    }
  }

  return regions
}

interface UiFusionIndex {
  readonly passwordNodes: readonly UiElementNode[]
  readonly labeledUiNodes: readonly NormalizedUiDedupEntry[]
  readonly labeledByYBand: ReadonlyMap<number, readonly NormalizedUiDedupEntry[]>
  readonly largeLabeledUiNodes: readonly NormalizedUiDedupEntry[]
  readonly canvasCandidates: readonly UiElementNode[]
  readonly labeledInteractiveUiaCount: number
}

interface OcrProjectionResult {
  readonly ocrLines: readonly OcrTextLine[]
  readonly syntheticNodes: readonly OcrSyntheticNode[]
  readonly deduplicatedOcrCount: number
  readonly redactedPasswordOcrCount: number
}

interface FusionCoverageReport {
  readonly diagnostics: OcrCoverageDiagnostics
  readonly capabilityNotice?: typeof TEXT_ONLY_UIA_OCR_BOUNDARY_NOTICE
  readonly capabilityGuidance?: string
}

function indexUiElementsForFusion(uiElements: readonly UiElementNode[]): UiFusionIndex {
  const passwordNodes: UiElementNode[] = []
  const labeledUiNodes: NormalizedUiDedupEntry[] = []
  const labeledByYBand = new Map<number, NormalizedUiDedupEntry[]>()
  const largeLabeledUiNodes: NormalizedUiDedupEntry[] = []
  const canvasCandidates: UiElementNode[] = []
  let labeledInteractiveUiaCount = 0

  for (const el of uiElements) {
    const hasName = hasNonBlankText(el.name)
    const hasValue = hasNonBlankText(el.value)
    const hasLabel = hasName || hasValue
    const roleLower = el.role.toLowerCase()

    if (
      el.enabled
      && (hasName || (!el.isPassword && hasValue))
      && (INTERACTIVE_UIA_ROLES.has(roleLower) || (el.patterns !== undefined && el.patterns.length > 0))
    ) {
      labeledInteractiveUiaCount += 1
    }

    if (el.isPassword === true) {
      passwordNodes.push(el)
    } else if (hasLabel) {
      const entry: NormalizedUiDedupEntry = { node: el }
      labeledUiNodes.push(entry)
      if (el.bounds.w > 0 && el.bounds.h > 0) {
        indexRectInYBand(labeledByYBand, largeLabeledUiNodes, el.bounds, entry)
      }
    } else if (el.bounds.w >= 80 && el.bounds.h >= 80 && POTENTIAL_CANVAS_ROLES.has(roleLower)) {
      canvasCandidates.push(el)
    }
  }

  return {
    passwordNodes,
    labeledUiNodes,
    labeledByYBand,
    largeLabeledUiNodes,
    canvasCandidates,
    labeledInteractiveUiaCount,
  }
}

function isOverPasswordNode(rawLine: OcrTextLine, passwordNodes: readonly UiElementNode[]): boolean {
  for (const pw of passwordNodes) {
    if (
      rectsOverlapSubstantially(rawLine.bounds, pw.bounds, rawLine.center)
      || pointInsideRect(rawLine.center.x, rawLine.center.y, pw.bounds)
    ) {
      return true
    }
  }
  return false
}

function isOcrLineCoveredByUia(
  rawLine: OcrTextLine,
  cleanText: string,
  index: UiFusionIndex,
): boolean {
  if (index.labeledUiNodes.length === 0) return false
  const rb = rawLine.bounds
  if (rb.w <= 0 || rb.h <= 0) {
    const normOcr = normalizeCompareText(cleanText)
    if (normOcr.length === 0) return false
    for (const entry of index.labeledUiNodes) {
      if (textsMatchForDedup(normOcr, entry)) return true
    }
    return false
  }

  let normOcr: string | undefined
  const checkEntry = (entry: NormalizedUiDedupEntry): boolean => {
    if (!rectsIntersect(rb, entry.node.bounds)) return false
    normOcr ??= normalizeCompareText(cleanText)
    if (normOcr.length === 0) return false
    return textsMatchForDedup(normOcr, entry) && rectsOverlapSubstantially(rb, entry.node.bounds, rawLine.center)
  }

  const bStart = Math.floor(rb.y / Y_BAND_SIZE)
  const bEnd = Math.floor((rb.y + rb.h) / Y_BAND_SIZE)
  if (!Number.isFinite(bStart) || !Number.isFinite(bEnd) || bEnd - bStart > MAX_INDEXED_BANDS) {
    for (const entry of index.labeledUiNodes) {
      if (checkEntry(entry)) return true
    }
    return false
  }

  for (const entry of index.largeLabeledUiNodes) {
    if (checkEntry(entry)) return true
  }
  for (let b = bStart; b <= bEnd; b += 1) {
    const bucket = index.labeledByYBand.get(b)
    if (bucket === undefined) continue
    for (const entry of bucket) {
      if (checkEntry(entry)) return true
    }
  }
  return false
}

function projectNonRedundantOcrLines(
  rawOcrLines: readonly OcrTextLine[],
  index: UiFusionIndex,
): OcrProjectionResult {
  let deduplicatedOcrCount = 0
  let redactedPasswordOcrCount = 0
  const survivingLines: OcrTextLine[] = []
  const syntheticNodes: OcrSyntheticNode[] = []

  for (const rawLine of rawOcrLines) {
    const cleanText = sanitizeUiText(scrubUiSecretValue(rawLine.text), 240)
    if (cleanText.length === 0) continue

    if (index.passwordNodes.length > 0 && isOverPasswordNode(rawLine, index.passwordNodes)) {
      redactedPasswordOcrCount += 1
      continue
    }

    if (isOcrLineCoveredByUia(rawLine, cleanText, index)) {
      deduplicatedOcrCount += 1
      continue
    }

    const nextId = `ocr_${String(survivingLines.length + 1)}`
    const line: OcrTextLine = {
      id: nextId,
      text: cleanText,
      bounds: rawLine.bounds,
      center: rawLine.center,
      ...(rawLine.confidence === undefined ? {} : { confidence: rawLine.confidence }),
      engine: rawLine.engine,
    }
    survivingLines.push(line)
    syntheticNodes.push({
      id: nextId,
      role: 'text',
      name: cleanText,
      bounds: line.bounds,
      center: line.center,
      enabled: true,
      source: 'ocr',
      engine: line.engine,
      ...(line.confidence === undefined ? {} : { confidence: line.confidence }),
    })
  }

  return {
    ocrLines: survivingLines,
    syntheticNodes,
    deduplicatedOcrCount,
    redactedPasswordOcrCount,
  }
}

function buildFusionCoverageReport(
  input: OcrFusionInput,
  uiElements: readonly UiElementNode[],
  index: UiFusionIndex,
  projection: OcrProjectionResult,
): FusionCoverageReport {
  const addedOcrNodeCount = projection.syntheticNodes.length
  const labeledTargetCount = index.labeledInteractiveUiaCount + addedOcrNodeCount
  const canvasRegions = detectUnlabeledCanvasRegions(
    index.canvasCandidates,
    uiElements,
    input.ocrLines,
    input.unlabeledCanvasRegions,
  )
  const viewportArea = input.viewportBounds !== undefined && input.viewportBounds.w > 0 && input.viewportBounds.h > 0
    ? input.viewportBounds.w * input.viewportBounds.h
    : 0
  const canvasArea = canvasRegions.reduce((sum, rect) => sum + rectArea(rect), 0)
  const unlabeledCanvasAreaRatio = viewportArea > 0
    ? Math.min(1, Math.round((canvasArea / viewportArea) * 1000) / 1000)
    : (canvasRegions.length > 0 ? 1 : 0)

  const sparseUiDetected = input.hasDenseUnlabeledCanvas === true
    || (index.labeledInteractiveUiaCount < 3 && addedOcrNodeCount < 2 && projection.ocrLines.length < 2)
    || (canvasRegions.length > 0 && (labeledTargetCount < 3 || unlabeledCanvasAreaRatio >= 0.2))

  const shouldEmitBoundaryNotice = !input.imageCapable
    && !input.groundingEndpointConfigured
    && sparseUiDetected

  return {
    diagnostics: {
      uiaElementCount: uiElements.length,
      labeledInteractiveUiaCount: index.labeledInteractiveUiaCount,
      rawOcrLineCount: input.ocrLines.length,
      deduplicatedOcrCount: projection.deduplicatedOcrCount,
      redactedPasswordOcrCount: projection.redactedPasswordOcrCount,
      addedOcrNodeCount,
      fusedElementCount: uiElements.length + addedOcrNodeCount,
      labeledTargetCount,
      unlabeledCanvasRegionsCount: canvasRegions.length,
      unlabeledCanvasAreaRatio,
      sparseUiDetected,
    },
    ...(shouldEmitBoundaryNotice
      ? {
        capabilityNotice: TEXT_ONLY_UIA_OCR_BOUNDARY_NOTICE,
        capabilityGuidance: TEXT_ONLY_UIA_OCR_BOUNDARY_GUIDANCE,
      }
      : {}),
  }
}

/**
 * Merge dual-layer OCR lines with a UI Automation element list, deduplicating covered labels,
 * protecting password fields, generating synthetic `ocr_<n>` clickable targets, and detecting
 * the non-vision `text_only_uia_ocr_boundary` capability limit.
 * @param input - OCR lines, optional UI tree/elements, and fusion threshold options.
 * @returns Merged OCR/UIA labels, synthetic OCR nodes, and coverage diagnostics.
 */
export function fuseOcrWithUiTree(input: OcrFusionInput): OcrFusionResult {
  const uiElements = input.uiElements ?? input.uiTree?.elements ?? []
  const index = indexUiElementsForFusion(uiElements)
  const projection = projectNonRedundantOcrLines(input.ocrLines, index)
  const report = buildFusionCoverageReport(input, uiElements, index, projection)

  return {
    ocrLines: projection.ocrLines,
    syntheticNodes: projection.syntheticNodes,
    fusedElements: [...uiElements, ...projection.syntheticNodes],
    diagnostics: report.diagnostics,
    ...(report.capabilityNotice === undefined
      ? {}
      : {
        capabilityNotice: report.capabilityNotice,
        capabilityGuidance: report.capabilityGuidance,
      }),
  }
}
