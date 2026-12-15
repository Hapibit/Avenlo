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

function normalizeCompareText(text: string): string {
  return text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

function rectArea(rect: PixelRect): number {
  return Math.max(0, rect.w) * Math.max(0, rect.h)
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
  readonly normName: string
  readonly normValue: string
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
  return normalizedTextMatches(normOcr, entry.normName) || normalizedTextMatches(normOcr, entry.normValue)
}

function isLabeledInteractiveElement(node: UiElementNode): boolean {
  if (!node.enabled) return false
  const hasLabel = node.name.trim().length > 0 || (!node.isPassword && (node.value ?? '').trim().length > 0)
  if (!hasLabel) return false
  return INTERACTIVE_UIA_ROLES.has(node.role.toLowerCase()) || (node.patterns !== undefined && node.patterns.length > 0)
}

function detectUnlabeledCanvasRegions(
  uiElements: readonly UiElementNode[],
  rawOcrLines: readonly OcrTextLine[],
  explicitRegions: readonly PixelRect[] | undefined,
): readonly PixelRect[] {
  const regions: PixelRect[] = explicitRegions ? [...explicitRegions] : []

  for (const el of uiElements) {
    if (el.bounds.w < 80 || el.bounds.h < 80) continue
    if (el.name.trim().length > 0 || (el.value ?? '').trim().length > 0) continue
    if (!POTENTIAL_CANVAS_ROLES.has(el.role.toLowerCase())) continue

    const hasChildUi = uiElements.some(other =>
      other !== el
      && other.bounds.w > 0
      && other.bounds.h > 0
      && (other.name.trim().length > 0 || (other.value ?? '').trim().length > 0)
      && pointInsideRect(
        other.center?.x ?? (other.bounds.x + Math.floor(other.bounds.w / 2)),
        other.center?.y ?? (other.bounds.y + Math.floor(other.bounds.h / 2)),
        el.bounds,
      ),
    )
    if (hasChildUi) continue

    const hasOcrInside = rawOcrLines.some(line =>
      line.text.trim().length > 0
      && ((line.bounds.w > 0 && line.bounds.h > 0 && pointInsideRect(line.center.x, line.center.y, el.bounds))
        || rectsOverlapSubstantially(line.bounds, el.bounds, line.center)),
    )
    if (!hasOcrInside) {
      regions.push(el.bounds)
    }
  }

  return regions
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
  const passwordNodes = uiElements.filter(el => el.isPassword === true)
  const labeledUiNodes: readonly NormalizedUiDedupEntry[] = uiElements
    .filter(el => !el.isPassword && (el.name.trim().length > 0 || (el.value ?? '').trim().length > 0))
    .map(node => ({
      node,
      normName: normalizeCompareText(node.name),
      normValue: normalizeCompareText(node.value ?? ''),
    }))

  let deduplicatedOcrCount = 0
  let redactedPasswordOcrCount = 0
  const survivingLines: OcrTextLine[] = []
  const syntheticNodes: OcrSyntheticNode[] = []

  for (const rawLine of input.ocrLines) {
    const cleanText = sanitizeUiText(scrubUiSecretValue(rawLine.text), 240)
    if (cleanText.length === 0) continue

    const overPassword = passwordNodes.some(pw =>
      rectsOverlapSubstantially(rawLine.bounds, pw.bounds, rawLine.center)
      || pointInsideRect(rawLine.center.x, rawLine.center.y, pw.bounds),
    )
    if (overPassword) {
      redactedPasswordOcrCount += 1
      continue
    }

    const normOcr = normalizeCompareText(cleanText)
    const coveredByUia = labeledUiNodes.some(entry =>
      textsMatchForDedup(normOcr, entry)
      && (rawLine.bounds.w <= 0 || rawLine.bounds.h <= 0 || rectsOverlapSubstantially(rawLine.bounds, entry.node.bounds, rawLine.center)),
    )
    if (coveredByUia) {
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

  const labeledInteractiveUiaCount = uiElements.filter(isLabeledInteractiveElement).length
  const addedOcrNodeCount = syntheticNodes.length
  const labeledTargetCount = labeledInteractiveUiaCount + addedOcrNodeCount
  const canvasRegions = detectUnlabeledCanvasRegions(uiElements, input.ocrLines, input.unlabeledCanvasRegions)
  const viewportArea = input.viewportBounds !== undefined && input.viewportBounds.w > 0 && input.viewportBounds.h > 0
    ? input.viewportBounds.w * input.viewportBounds.h
    : 0
  const canvasArea = canvasRegions.reduce((sum, rect) => sum + rectArea(rect), 0)
  const unlabeledCanvasAreaRatio = viewportArea > 0
    ? Math.min(1, Math.round((canvasArea / viewportArea) * 1000) / 1000)
    : (canvasRegions.length > 0 ? 1 : 0)

  const sparseUiDetected = input.hasDenseUnlabeledCanvas === true
    || (labeledInteractiveUiaCount < 3 && addedOcrNodeCount < 2 && survivingLines.length < 2)
    || (canvasRegions.length > 0 && (labeledTargetCount < 3 || unlabeledCanvasAreaRatio >= 0.2))

  const shouldEmitBoundaryNotice = !input.imageCapable
    && !input.groundingEndpointConfigured
    && sparseUiDetected

  return {
    ocrLines: survivingLines,
    syntheticNodes,
    fusedElements: [...uiElements, ...syntheticNodes],
    diagnostics: {
      uiaElementCount: uiElements.length,
      labeledInteractiveUiaCount,
      rawOcrLineCount: input.ocrLines.length,
      deduplicatedOcrCount,
      redactedPasswordOcrCount,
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
