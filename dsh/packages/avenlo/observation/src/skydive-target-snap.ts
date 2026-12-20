/**
 * Pure UIA/OCR target resolution and precision magnetic coordinate snapping helpers
 * for Skydive Tier-1 named clicks and Tier-2 WebRTC Omni fast actions.
 * Enforces full-bounds password/R2 risk guards across all UIA nodes and OCR lines while
 * restricting coordinate snapping to interactive, bounded controls (preferring innermost
 * containment over tight proximity and skipping low-accuracy `windows_media_ocr` lines).
 * @module @deepseek-ai/dsh-avenlo-observation/src/skydive-target-snap
 */
import { classifyObservationRisk } from './consent.ts'
import { parseScreenScope } from './screen-target.ts'
import { isCommandSurfaceTarget as isCommandSurfaceText } from './skydive-security.ts'
import type { CaptureGeometry, FastMousePoint, OcrTextLine, UiElementNode } from './types.ts'
import { sanitizeUiText } from './ui-tree-utils.ts'

const PASSWORD_LABEL_RE = /(?:password|passcode|passwd|pwd|pin|密码|口令|密钥)/iu
const QUOTE_EDGE_RE = /^[\s"'`“”‘’「」『』【】《》()（）]+|[\s"'`“”‘’「」『』【】《》()（）]+$/gu
const GENERIC_SUFFIX_RE = /(?:按钮|图标|菜单|标签|选项|链接|按键|窗口|卡片|\s+button|\s+icon|\s+tab|\s+menu|\s+box|\s+field|\s+input|\s+bar)$/iu
const SINGLE_CHAR_CONTAINER_SUFFIX_RE = /(?:框|栏|区|页|键)$/u
const REFERENCE_DESKTOP_AREA_PX2 = 2560 * 1600
const DEDUP_RADIUS_PX = 24
/** Baseline radius (px at 2K reference) from control bounds edge within which password and R2 risk guards inspect UIA/OCR. */
const SECURITY_GUARD_RADIUS_PX = 40
/** Baseline maximum edge distance (px) within which deferred post-snap containment guards retain nearby controls. */
const POST_SNAP_GUARD_SCAN_RADIUS_PX = 280
/** Baseline tight edge-distance proximity snap radius (px) when rawPoint lies outside interactive control bounds. */
const TIGHT_PROXIMITY_EDGE_SNAP_PX = 10
/** Baseline extended edge-distance proximity snap radius (px) when `targetName` matches the nearby control's label. */
const NAMED_PROXIMITY_EDGE_SNAP_PX = 24
/** Baseline maximum center-snap displacement (px) inside wide row/edit/tab controls without an explicit label match. */
const MAX_WIDE_CONTAINED_SNAP_SHIFT_PX = 48
/** Baseline maximum center-snap displacement (px) for unnamed atomic/proximity snaps. */
const MAX_ATOMIC_SNAP_SHIFT_PX = 96
/** Baseline bounds caps excluding oversized containers from magnetic center snapping. */
const MAX_SNAP_CONTROL_WIDTH_PX = 480
const MAX_SNAP_CONTROL_HEIGHT_PX = 240
const MAX_SNAP_CONTROL_AREA_PX2 = 64_000
const MAX_SINGLE_LINE_INPUT_WIDTH_PX = 960
const MAX_SINGLE_LINE_INPUT_HEIGHT_PX = 72
const MAX_SNAP_WINDOW_AREA_RATIO = 0.35

const SINGLE_LINE_WIDE_INPUT_ROLES = new Set<string>(['edit', 'textbox', 'combobox', 'searchbox'])
const SCALE_SAMPLE_INTERACTIVE_ROLES = new Set<string>([
  'button', 'pushbutton', 'togglebutton', 'menubutton', 'menuitem', 'tabitem',
  'checkbox', 'radiobutton', 'edit', 'textbox', 'combobox', 'searchbox',
])
/** Reference rendered physical control height (px) corresponding to scale=1.0 (~30 DIP @ 144 DPI). */
const REFERENCE_RENDERED_CONTROL_HEIGHT_PX = 44

/** Resolution-adaptive Fitts-snap & security guard pixel metrics dynamically inferred from live UI geometry. */
export interface SnapResolutionMetrics {
  readonly scale: number
  readonly dedupRadiusPx: number
  readonly securityGuardRadiusPx: number
  readonly postSnapGuardScanRadiusPx: number
  readonly tightProximityPx: number
  readonly namedProximityPx: number
  readonly maxWideContainedShiftPx: number
  readonly maxAtomicShiftPx: number
  readonly maxControlWidthPx: number
  readonly maxControlHeightPx: number
  readonly maxControlAreaPx2: number
  readonly maxSingleLineInputWidthPx: number
  readonly maxSingleLineInputHeightPx: number
}

function inferRenderedControlScale(uiElements: Iterable<UiElementNode> | undefined): number | undefined {
  if (uiElements === undefined) return undefined
  const heights: number[] = []
  for (const node of uiElements) {
    if (node.enabled === false || node.bounds.h < 12 || node.bounds.h > 120) continue
    if (node.bounds.w < 12 || node.bounds.w > node.bounds.h * 28) continue
    const role = node.role.trim().toLowerCase().replace(/^controltype\./u, '').replace(/control$/u, '')
    if (!SCALE_SAMPLE_INTERACTIVE_ROLES.has(role)) continue
    heights.push(node.bounds.h)
    if (heights.length >= 64) break
  }
  if (heights.length < 3) return undefined
  heights.sort((a, b) => a - b)
  const mid = Math.floor(heights.length / 2)
  const median = heights.length % 2 === 1
    ? (heights[mid] ?? REFERENCE_RENDERED_CONTROL_HEIGHT_PX)
    : ((heights[mid - 1] ?? REFERENCE_RENDERED_CONTROL_HEIGHT_PX) + (heights[mid] ?? REFERENCE_RENDERED_CONTROL_HEIGHT_PX)) / 2
  return median / REFERENCE_RENDERED_CONTROL_HEIGHT_PX
}

/**
 * Dynamically infer Fitts-snap & security guard tolerances from live UI control physical heights
 * (capturing true per-monitor DPI / zoom even inside small resized windows) blended with viewport geometry,
 * while guaranteeing security guard radii never shrink below their 40px/280px safety floor.
 */
export function resolveSnapMetrics(
  geometry: Pick<CaptureGeometry, 'cropWidth' | 'cropHeight'>,
  uiElements?: Iterable<UiElementNode>,
): SnapResolutionMetrics {
  const safeW = Number.isFinite(geometry.cropWidth) && geometry.cropWidth > 0 ? geometry.cropWidth : 1920
  const safeH = Number.isFinite(geometry.cropHeight) && geometry.cropHeight > 0 ? geometry.cropHeight : 1080
  const geomScale = Math.sqrt((safeW * safeH) / REFERENCE_DESKTOP_AREA_PX2)
  const controlScale = inferRenderedControlScale(uiElements)
  const rawScale = controlScale !== undefined ? Math.max(geomScale, controlScale) : geomScale
  const scale = Math.min(1.75, Math.max(0.75, rawScale))
  const safetyScale = Math.max(1, scale)
  const proxScale = Math.min(1.75, Math.max(0.85, scale))
  return {
    scale,
    dedupRadiusPx: Math.round(DEDUP_RADIUS_PX * scale),
    securityGuardRadiusPx: Math.round(SECURITY_GUARD_RADIUS_PX * safetyScale),
    postSnapGuardScanRadiusPx: Math.round(POST_SNAP_GUARD_SCAN_RADIUS_PX * safetyScale),
    tightProximityPx: Math.max(Math.round(TIGHT_PROXIMITY_EDGE_SNAP_PX * proxScale), Math.min(18, Math.round(safeW * 0.0045))),
    namedProximityPx: Math.max(Math.round(NAMED_PROXIMITY_EDGE_SNAP_PX * proxScale), Math.min(36, Math.round(safeW * 0.008))),
    maxWideContainedShiftPx: Math.round(MAX_WIDE_CONTAINED_SNAP_SHIFT_PX * scale),
    maxAtomicShiftPx: Math.round(MAX_ATOMIC_SNAP_SHIFT_PX * scale),
    maxControlWidthPx: Math.round(MAX_SNAP_CONTROL_WIDTH_PX * scale),
    maxControlHeightPx: Math.round(MAX_SNAP_CONTROL_HEIGHT_PX * scale),
    maxControlAreaPx2: Math.round(MAX_SNAP_CONTROL_AREA_PX2 * scale * scale),
    maxSingleLineInputWidthPx: Math.max(Math.round(MAX_SINGLE_LINE_INPUT_WIDTH_PX * scale), Math.round(safeW * 0.9)),
    maxSingleLineInputHeightPx: Math.round(MAX_SINGLE_LINE_INPUT_HEIGHT_PX * scale),
  }
}

const SNAPPABLE_INTERACTIVE_ROLES = new Set<string>([
  'button',
  'pushbutton',
  'togglebutton',
  'menubutton',
  'edit',
  'textbox',
  'combobox',
  'checkbox',
  'radiobutton',
  'menuitem',
  'tabitem',
  'listitem',
  'treeitem',
  'hyperlink',
  'link',
  'spinner',
  'splitbutton',
  'dataitem',
  'switch',
  'toggle',
])

const WIDE_CONTAINED_ROLES = new Set<string>([
  'listitem',
  'treeitem',
  'dataitem',
  'tabitem',
  'edit',
  'textbox',
  'combobox',
])

interface ResolvedCandidate {
  readonly point: FastMousePoint
  readonly bounds: { readonly x: number; readonly y: number; readonly w: number; readonly h: number }
  readonly label: string
  readonly automationId?: string
  readonly source: 'uia' | 'ocr'
}

interface ContainedSnapCandidate {
  readonly point: FastMousePoint
  readonly label: string
  readonly area: number
  readonly labelMatch: boolean
  readonly centerDist: number
}

interface ProximitySnapCandidate {
  readonly point: FastMousePoint
  readonly label: string
  readonly labelMatch: boolean
  readonly edgeDist: number
  readonly centerDist: number
}

const sanitizedLabelCache = new WeakMap<object, { readonly raw: string; readonly label: string }>()

function cachedSanitizedLabel(owner: object, raw: string): string {
  const hit = sanitizedLabelCache.get(owner)
  if (hit !== undefined && hit.raw === raw) return hit.label
  const label = sanitizeUiText(raw, 64).trim()
  sanitizedLabelCache.set(owner, { raw, label })
  return label
}

function normalizeSanitizedPhrase(sanitized: string): string {
  const base = sanitized
    .replace(QUOTE_EDGE_RE, '')
    .replace(GENERIC_SUFFIX_RE, '')
    .replace(QUOTE_EDGE_RE, '')
    .replace(/\s+/gu, ' ')
    .trim()
    .toLowerCase()
  const stem = base.replace(SINGLE_CHAR_CONTAINER_SUFFIX_RE, '').trim()
  return stem.length !== base.length && Array.from(stem).length >= 2 ? stem : base
}

function normalizeTargetPhrase(raw: string): string {
  return normalizeSanitizedPhrase(sanitizeUiText(raw, 64))
}

function distancePx(a: FastMousePoint, b: FastMousePoint): number {
  return Math.hypot(a.x - b.x, a.y - b.y)
}

function distanceToBoundsPx(
  point: FastMousePoint,
  bounds: { readonly x: number; readonly y: number; readonly w: number; readonly h: number },
): number {
  const dx = point.x < bounds.x
    ? bounds.x - point.x
    : (point.x > bounds.x + bounds.w ? point.x - (bounds.x + bounds.w) : 0)
  const dy = point.y < bounds.y
    ? bounds.y - point.y
    : (point.y > bounds.y + bounds.h ? point.y - (bounds.y + bounds.h) : 0)
  return Math.hypot(dx, dy)
}

function normalizeUiRole(role: string): string {
  return role.trim().toLowerCase().replace(/^controltype\./u, '').replace(/control$/u, '')
}

function isPointInsideBounds(
  point: FastMousePoint,
  bounds: { readonly x: number; readonly y: number; readonly w: number; readonly h: number },
): boolean {
  return bounds.w > 0 && bounds.h > 0
    && point.x >= bounds.x && point.x <= bounds.x + bounds.w
    && point.y >= bounds.y && point.y <= bounds.y + bounds.h
}

function isBoundedSnapRect(
  bounds: { readonly w: number; readonly h: number },
  targetWindowBounds: { readonly w: number; readonly h: number },
  metrics: SnapResolutionMetrics,
  normalizedRole?: string,
): boolean {
  if (bounds.w < 4 || bounds.h < 4) return false
  const area = bounds.w * bounds.h
  const windowArea = targetWindowBounds.w * targetWindowBounds.h
  if (windowArea > 0 && area / windowArea > MAX_SNAP_WINDOW_AREA_RATIO) return false
  if (
    normalizedRole !== undefined
    && SINGLE_LINE_WIDE_INPUT_ROLES.has(normalizedRole)
    && bounds.h <= metrics.maxSingleLineInputHeightPx
    && bounds.w >= bounds.h * 2.5
  ) {
    const maxWideW = Math.min(
      Math.max(metrics.maxControlWidthPx, Math.round(targetWindowBounds.w * 0.9)),
      metrics.maxSingleLineInputWidthPx,
    )
    return bounds.w <= maxWideW && area <= metrics.maxSingleLineInputWidthPx * metrics.maxSingleLineInputHeightPx
  }
  if (bounds.w > metrics.maxControlWidthPx || bounds.h > metrics.maxControlHeightPx) return false
  return area <= metrics.maxControlAreaPx2
}

function matchesTargetName(label: string, normalizedTargetName: string): boolean {
  if (normalizedTargetName.length === 0 || label.length === 0) return false
  const normLabel = normalizeSanitizedPhrase(label)
  if (normLabel.length === 0) return false
  if (normLabel === normalizedTargetName) return true
  return normalizedTargetName.length >= 2
    && normLabel.length >= 2
    && (normLabel.includes(normalizedTargetName) || normalizedTargetName.includes(normLabel))
}

function isBetterContained(next: ContainedSnapCandidate, prev: ContainedSnapCandidate | undefined): boolean {
  if (prev === undefined) return true
  if (next.labelMatch !== prev.labelMatch) return next.labelMatch
  if (next.area !== prev.area) return next.area < prev.area
  return next.centerDist < prev.centerDist
}

function isBetterProximity(next: ProximitySnapCandidate, prev: ProximitySnapCandidate | undefined): boolean {
  if (prev === undefined) return true
  if (next.labelMatch !== prev.labelMatch) return next.labelMatch
  if (next.edgeDist !== prev.edgeDist) return next.edgeDist < prev.edgeDist
  return next.centerDist < prev.centerDist
}

function mapOcrBoundsToScreen(
  line: OcrTextLine,
  geometry: CaptureGeometry,
): {
  readonly bounds: { readonly x: number; readonly y: number; readonly w: number; readonly h: number }
  readonly center: FastMousePoint
} | undefined {
  if (
    geometry.outputWidth <= 0
    || geometry.outputHeight <= 0
    || geometry.cropWidth <= 0
    || geometry.cropHeight <= 0
    || line.bounds.w < 4
    || line.bounds.h < 4
  ) return undefined
  const scaleX = geometry.cropWidth / geometry.outputWidth
  const scaleY = geometry.cropHeight / geometry.outputHeight
  const x = Math.round(geometry.captureLeft + line.bounds.x * scaleX)
  const y = Math.round(geometry.captureTop + line.bounds.y * scaleY)
  const w = Math.max(1, Math.round(line.bounds.w * scaleX))
  const h = Math.max(1, Math.round(line.bounds.h * scaleY))
  return {
    bounds: { x, y, w, h },
    center: {
      x: Math.round(geometry.captureLeft + (line.bounds.x + line.bounds.w / 2) * scaleX),
      y: Math.round(geometry.captureTop + (line.bounds.y + line.bounds.h / 2) * scaleY),
    },
  }
}

function mapNorm1000ToScreen(x: number, y: number, geometry: CaptureGeometry): FastMousePoint {
  return {
    x: Math.round(geometry.captureLeft + (x / 1000) * geometry.cropWidth),
    y: Math.round(geometry.captureTop + (y / 1000) * geometry.cropHeight),
  }
}

/** Return `true` when the target label, window title, or process denotes a blocked command surface. */
export function isCommandSurfaceTarget(target: string, windowTitle?: string, processName?: string): boolean {
  return isCommandSurfaceText(target)
    || isCommandSurfaceText(windowTitle)
    || isCommandSurfaceText(processName)
}

function resolveRiskTarget(rawTarget: string, scopeConsented?: boolean): string {
  return scopeConsented === true && parseScreenScope(rawTarget) !== undefined ? 'screen' : rawTarget
}

/** Return `true` when clicking the given target/control classifies as R2 requiring explicit confirmation. */
export function isRiskyControlTarget(
  rawTarget: string,
  label: string | undefined,
  automationId?: string,
  windowTitle?: string,
  processName?: string,
  scopeConsented?: boolean,
): boolean {
  const evaluated = classifyObservationRisk({
    tier: 'control',
    rawTarget: resolveRiskTarget(rawTarget, scopeConsented),
    actionKind: 'click',
    ...(label ? { elementName: label, ocrText: label } : {}),
    ...(automationId ? { automationId } : {}),
    ...(windowTitle ? { windowTitle } : {}),
    ...(processName ? { processName } : {}),
  })
  return evaluated.rule.tier === 'R2'
}

/**
 * Resolve an exact or unique substring named target from cached UIA elements and local OCR lines.
 * Strictly rejects password controls, R2 high-risk controls, and ambiguous multi-match labels.
 */
export function resolveUniqueNamedTarget(input: {
  readonly targetLabel: string
  readonly rawTarget: string
  readonly geometry: CaptureGeometry
  readonly uiElements?: Iterable<UiElementNode>
  readonly ocrLines?: readonly OcrTextLine[]
  readonly windowTitle?: string
  readonly processName?: string
  readonly allowR2?: boolean
  /** True only after caller verified an explicit session-level control grant on `rawTarget`. */
  readonly scopeConsented?: boolean
}):
  | {
    readonly ok: true
    readonly point: FastMousePoint
    readonly bounds: { readonly x: number; readonly y: number; readonly w: number; readonly h: number }
    readonly label: string
    readonly source: 'uia' | 'ocr'
  }
  | { readonly ok: false; readonly reason: 'no_unique_match' | 'password_blocked' | 'r2_requires_confirm' } {
  const query = normalizeTargetPhrase(input.targetLabel)
  if (query.length === 0) return { ok: false, reason: 'no_unique_match' }
  if (PASSWORD_LABEL_RE.test(input.targetLabel) || PASSWORD_LABEL_RE.test(query)) {
    return { ok: false, reason: 'password_blocked' }
  }
  const riskTarget = resolveRiskTarget(input.rawTarget, input.scopeConsented)
  if (input.allowR2 !== true && isRiskyControlTarget(riskTarget, input.targetLabel, undefined, input.windowTitle, input.processName)) {
    return { ok: false, reason: 'r2_requires_confirm' }
  }

  const uiNodes = input.uiElements === undefined ? undefined : [...input.uiElements]
  const metrics = resolveSnapMetrics(input.geometry, uiNodes)
  const targetWindowBounds = {
    x: input.geometry.captureLeft,
    y: input.geometry.captureTop,
    w: input.geometry.cropWidth,
    h: input.geometry.cropHeight,
  }
  const enforceViewportBounds = targetWindowBounds.w > 0 && targetWindowBounds.h > 0
  const cjkCharRe = /\p{Script=Han}/u

  const exact: ResolvedCandidate[] = []
  const partial: ResolvedCandidate[] = []
  const containedInSpoken: Array<{ readonly candidate: ResolvedCandidate; readonly stemLen: number }> = []
  const pushUnique = (bucket: ResolvedCandidate[], candidate: ResolvedCandidate): void => {
    if (bucket.some(existing => distancePx(existing.point, candidate.point) <= metrics.dedupRadiusPx)) return
    bucket.push(candidate)
  }
  const pushContainedUnique = (candidate: ResolvedCandidate, stemLen: number): void => {
    if (containedInSpoken.some(existing => distancePx(existing.candidate.point, candidate.point) <= metrics.dedupRadiusPx)) return
    containedInSpoken.push({ candidate, stemLen })
  }

  if (uiNodes !== undefined) {
    for (const node of uiNodes) {
      if (node.enabled === false || node.bounds.w < 4 || node.bounds.h < 4) continue
      const point: FastMousePoint = {
        x: Math.round(node.bounds.x + node.bounds.w / 2),
        y: Math.round(node.bounds.y + node.bounds.h / 2),
      }
      if (enforceViewportBounds && !isPointInsideBounds(point, targetWindowBounds)) continue
      const displayLabel = cachedSanitizedLabel(node, node.name || node.automationId || '')
      if (displayLabel.length === 0) continue
      const normName = normalizeSanitizedPhrase(displayLabel)
      if (normName.length === 0) continue
      const isExact = normName === query
      const isPartial = !isExact && query.length >= 2 && normName.includes(query)
      const minReverseLen = cjkCharRe.test(normName) ? 2 : 3
      const normCodepoints = Array.from(normName).length
      const isContainedInQuery = !isExact && !isPartial && normCodepoints >= minReverseLen && query.includes(normName)
      if (!isExact && !isPartial && !isContainedInQuery) continue
      if (node.isPassword === true || PASSWORD_LABEL_RE.test(displayLabel)) {
        return { ok: false, reason: 'password_blocked' }
      }
      const candidate: ResolvedCandidate = {
        point,
        bounds: node.bounds,
        label: displayLabel,
        ...(node.automationId ? { automationId: node.automationId } : {}),
        source: 'uia',
      }
      if (isExact) pushUnique(exact, candidate)
      else if (isPartial) pushUnique(partial, candidate)
      else pushContainedUnique(candidate, normCodepoints)
    }
  }

  if (input.ocrLines !== undefined) {
    for (const line of input.ocrLines) {
      const displayLabel = cachedSanitizedLabel(line, line.text)
      if (displayLabel.length === 0) continue
      const normText = normalizeSanitizedPhrase(displayLabel)
      if (normText.length === 0) continue
      const isExact = normText === query
      const isPartial = !isExact && query.length >= 2 && normText.includes(query)
      const minReverseLen = cjkCharRe.test(normText) ? 2 : 3
      const normCodepoints = Array.from(normText).length
      const isContainedInQuery = !isExact && !isPartial && normCodepoints >= minReverseLen && query.includes(normText)
      if (!isExact && !isPartial && !isContainedInQuery) continue
      if (PASSWORD_LABEL_RE.test(displayLabel)) {
        return { ok: false, reason: 'password_blocked' }
      }
      const mapped = mapOcrBoundsToScreen(line, input.geometry)
      if (mapped === undefined) continue
      if (enforceViewportBounds && !isPointInsideBounds(mapped.center, targetWindowBounds)) continue
      const candidate: ResolvedCandidate = { point: mapped.center, bounds: mapped.bounds, label: displayLabel, source: 'ocr' }
      if (isExact) pushUnique(exact, candidate)
      else if (isPartial) pushUnique(partial, candidate)
      else pushContainedUnique(candidate, normCodepoints)
    }
  }

  let chosenBucket: ResolvedCandidate[] = exact.length > 0 ? exact : partial
  if (chosenBucket.length === 0 && containedInSpoken.length > 0) {
    let maxLen = 0
    for (const item of containedInSpoken) {
      if (item.stemLen > maxLen) maxLen = item.stemLen
    }
    chosenBucket = containedInSpoken.filter(item => item.stemLen === maxLen).map(item => item.candidate)
  }
  if (chosenBucket.length !== 1) return { ok: false, reason: 'no_unique_match' }
  const winner = chosenBucket[0]
  if (winner === undefined) return { ok: false, reason: 'no_unique_match' }
  if (
    input.allowR2 !== true
    && isRiskyControlTarget(riskTarget, winner.label, winner.automationId, input.windowTitle, input.processName)
  ) {
    return { ok: false, reason: 'r2_requires_confirm' }
  }
  return { ok: true, point: winner.point, bounds: winner.bounds, label: winner.label, source: winner.source }
}

/**
 * Project normalized `[0..1000]` coordinates into screen space and snap precisely to interactive,
 * bounded UIA/OCR controls (preferring label-matched & innermost containment, then tight edge
 * proximity `<= 10px` / named `<= 24px`, skipping `windows_media_ocr` and sliders for snapping)
 * while enforcing full-bounds + edge-radius password and R2 risk guards across all UIA elements
 * and OCR lines, plus consented window containment and post-snap destination safety checks.
 */
export function snapNormPointToUiTarget(input: {
  readonly normX: number
  readonly normY: number
  readonly rawTarget: string
  readonly targetName?: string
  readonly geometry: CaptureGeometry
  readonly projectionGeometry?: CaptureGeometry
  readonly uiElements?: Iterable<UiElementNode>
  readonly ocrLines?: readonly OcrTextLine[]
  readonly windowTitle?: string
  readonly processName?: string
  readonly allowR2?: boolean
  /** True only after caller verified an explicit session-level control grant on `rawTarget`. */
  readonly scopeConsented?: boolean
}):
  | { readonly ok: true; readonly point: FastMousePoint; readonly snappedTo?: string }
  | { readonly ok: false; readonly reason: 'password_blocked' | 'r2_requires_confirm' | 'outside_target_window' } {
  const rawPoint = mapNorm1000ToScreen(input.normX, input.normY, input.projectionGeometry ?? input.geometry)
  return snapScreenPointToUiTarget({
    rawPoint,
    rawTarget: input.rawTarget,
    geometry: input.geometry,
    ...(input.targetName === undefined ? {} : { targetName: input.targetName }),
    ...(input.uiElements === undefined ? {} : { uiElements: input.uiElements }),
    ...(input.ocrLines === undefined ? {} : { ocrLines: input.ocrLines }),
    ...(input.windowTitle === undefined ? {} : { windowTitle: input.windowTitle }),
    ...(input.processName === undefined ? {} : { processName: input.processName }),
    ...(input.allowR2 === undefined ? {} : { allowR2: input.allowR2 }),
    ...(input.scopeConsented === undefined ? {} : { scopeConsented: input.scopeConsented }),
  })
}

/**
 * Snap an image-space pixel coordinate `(imageX, imageY)` from Freefall/Skydive line-stream planning
 * onto bounded interactive UIA/OCR control centers in physical screen space and project back into
 * `geometry.outputWidth x geometry.outputHeight` image space, eliminating `±10 px` weak-VLM drift
 * while preserving password and R2 high-risk confirmation boundaries.
 */
export function snapImagePointToUiTarget(input: {
  readonly imageX: number
  readonly imageY: number
  readonly rawTarget: string
  readonly geometry: CaptureGeometry
  readonly uiElements?: Iterable<UiElementNode>
  readonly ocrLines?: readonly OcrTextLine[]
  readonly windowTitle?: string
  readonly processName?: string
  readonly allowR2?: boolean
}):
  | { readonly ok: true; readonly imagePoint: FastMousePoint; readonly screenPoint: FastMousePoint; readonly snappedTo?: string }
  | { readonly ok: false; readonly reason: 'password_blocked' | 'r2_requires_confirm' | 'outside_target_window' } {
  const { geometry } = input
  if (
    !Number.isFinite(geometry.outputWidth) || geometry.outputWidth <= 0
    || !Number.isFinite(geometry.outputHeight) || geometry.outputHeight <= 0
    || !Number.isFinite(geometry.cropWidth) || geometry.cropWidth <= 0
    || !Number.isFinite(geometry.cropHeight) || geometry.cropHeight <= 0
  ) {
    return { ok: false, reason: 'outside_target_window' }
  }
  const rawPoint: FastMousePoint = {
    x: Math.round(geometry.captureLeft + (input.imageX / geometry.outputWidth) * geometry.cropWidth),
    y: Math.round(geometry.captureTop + (input.imageY / geometry.outputHeight) * geometry.cropHeight),
  }
  const snapped = snapScreenPointToUiTarget({
    rawPoint,
    rawTarget: input.rawTarget,
    geometry,
    ...(input.uiElements === undefined ? {} : { uiElements: input.uiElements }),
    ...(input.ocrLines === undefined ? {} : { ocrLines: input.ocrLines }),
    ...(input.windowTitle === undefined ? {} : { windowTitle: input.windowTitle }),
    ...(input.processName === undefined ? {} : { processName: input.processName }),
    ...(input.allowR2 === undefined ? {} : { allowR2: input.allowR2 }),
  })
  if (!snapped.ok) return snapped
  const maxImgX = Math.max(0, Math.trunc(geometry.outputWidth) - 1)
  const maxImgY = Math.max(0, Math.trunc(geometry.outputHeight) - 1)
  const minScreenX = Math.trunc(geometry.captureLeft)
  const minScreenY = Math.trunc(geometry.captureTop)
  const maxScreenX = minScreenX + Math.max(0, Math.trunc(geometry.cropWidth) - 1)
  const maxScreenY = minScreenY + Math.max(0, Math.trunc(geometry.cropHeight) - 1)
  const clampScreen = (pt: FastMousePoint): FastMousePoint => ({
    x: Math.min(maxScreenX, Math.max(minScreenX, pt.x)),
    y: Math.min(maxScreenY, Math.max(minScreenY, pt.y)),
  })
  if (snapped.point.x === rawPoint.x && snapped.point.y === rawPoint.y) {
    return {
      ok: true,
      imagePoint: {
        x: Math.min(maxImgX, Math.max(0, Math.round(input.imageX))),
        y: Math.min(maxImgY, Math.max(0, Math.round(input.imageY))),
      },
      screenPoint: clampScreen(rawPoint),
    }
  }
  const imageX = Math.min(
    maxImgX,
    Math.max(0, Math.round(((snapped.point.x - geometry.captureLeft) / geometry.cropWidth) * geometry.outputWidth)),
  )
  const imageY = Math.min(
    maxImgY,
    Math.max(0, Math.round(((snapped.point.y - geometry.captureTop) / geometry.cropHeight) * geometry.outputHeight)),
  )
  return {
    ok: true,
    imagePoint: { x: imageX, y: imageY },
    screenPoint: clampScreen(snapped.point),
    ...(snapped.snappedTo === undefined ? {} : { snappedTo: snapped.snappedTo }),
  }
}

function snapScreenPointToUiTarget(input: {
  readonly rawPoint: FastMousePoint
  readonly rawTarget: string
  readonly targetName?: string
  readonly geometry: CaptureGeometry
  readonly uiElements?: Iterable<UiElementNode>
  readonly ocrLines?: readonly OcrTextLine[]
  readonly windowTitle?: string
  readonly processName?: string
  readonly allowR2?: boolean
  readonly scopeConsented?: boolean
}):
  | { readonly ok: true; readonly point: FastMousePoint; readonly snappedTo?: string }
  | { readonly ok: false; readonly reason: 'password_blocked' | 'r2_requires_confirm' | 'outside_target_window' } {
  if (input.targetName !== undefined && PASSWORD_LABEL_RE.test(input.targetName)) {
    return { ok: false, reason: 'password_blocked' }
  }
  const riskTarget = resolveRiskTarget(input.rawTarget, input.scopeConsented)
  if (input.allowR2 !== true && isRiskyControlTarget(riskTarget, input.targetName, undefined, input.windowTitle, input.processName)) {
    return { ok: false, reason: 'r2_requires_confirm' }
  }

  const { rawPoint } = input
  const targetWindowBounds = {
    x: input.geometry.captureLeft,
    y: input.geometry.captureTop,
    w: input.geometry.cropWidth,
    h: input.geometry.cropHeight,
  }
  if (!isPointInsideBounds(rawPoint, targetWindowBounds)) {
    return { ok: false, reason: 'outside_target_window' }
  }

  const uiNodes = input.uiElements === undefined ? undefined : [...input.uiElements]
  const metrics = resolveSnapMetrics(input.geometry, uiNodes)
  const isCompositeInteractiveContainer = (parent: UiElementNode): boolean => {
    if (uiNodes === undefined) return false
    const pArea = parent.bounds.w * parent.bounds.h
    let enclosedChildren = 0
    for (const child of uiNodes) {
      if (child === parent || child.enabled === false || child.bounds.w < 4 || child.bounds.h < 4) continue
      const cArea = child.bounds.w * child.bounds.h
      if (cArea >= pArea * 0.92) continue
      if (
        child.bounds.x >= parent.bounds.x - 2
        && child.bounds.y >= parent.bounds.y - 2
        && child.bounds.x + child.bounds.w <= parent.bounds.x + parent.bounds.w + 2
        && child.bounds.y + child.bounds.h <= parent.bounds.y + parent.bounds.h + 2
        && SNAPPABLE_INTERACTIVE_ROLES.has(normalizeUiRole(child.role))
      ) {
        enclosedChildren += 1
        if (enclosedChildren >= 2) return true
      }
    }
    return false
  }
  const normalizedTargetName = input.targetName !== undefined ? normalizeTargetPhrase(input.targetName) : ''
  let bestMatchedContainedUia: ContainedSnapCandidate | undefined
  let bestMatchedNearbyUia: ProximitySnapCandidate | undefined
  let bestMatchedContainedOcr: ContainedSnapCandidate | undefined
  let bestMatchedNearbyOcr: ProximitySnapCandidate | undefined
  let bestContainedUia: ContainedSnapCandidate | undefined
  let bestNearbyUia: ProximitySnapCandidate | undefined
  let bestContainedOcr: ContainedSnapCandidate | undefined
  let bestNearbyOcr: ProximitySnapCandidate | undefined
  const deferredGuardNodes: UiElementNode[] = []
  const deferredGuardOcr: Array<{
    readonly line: OcrTextLine
    readonly bounds: { readonly x: number; readonly y: number; readonly w: number; readonly h: number }
  }> = []

  if (uiNodes !== undefined) {
    for (const node of uiNodes) {
      if (node.enabled === false || node.bounds.w < 4 || node.bounds.h < 4) continue
      const edgeDist = distanceToBoundsPx(rawPoint, node.bounds)
      if (edgeDist > metrics.securityGuardRadiusPx) {
        if (edgeDist <= metrics.postSnapGuardScanRadiusPx) deferredGuardNodes.push(node)
        continue
      }
      const label = cachedSanitizedLabel(node, node.name || node.automationId || '')
      if (node.isPassword === true || (label.length > 0 && PASSWORD_LABEL_RE.test(label))) {
        return { ok: false, reason: 'password_blocked' }
      }
      if (
        input.allowR2 !== true
        && isRiskyControlTarget(riskTarget, label || undefined, node.automationId, input.windowTitle, input.processName)
      ) {
        return { ok: false, reason: 'r2_requires_confirm' }
      }
      const normalizedRole = normalizeUiRole(node.role)
      if (!SNAPPABLE_INTERACTIVE_ROLES.has(normalizedRole)) continue
      if (isCompositeInteractiveContainer(node)) continue
      const isAtomicWideLeaf = node.bounds.h <= metrics.maxSingleLineInputHeightPx
        && (targetWindowBounds.w * targetWindowBounds.h <= 0
          || (node.bounds.w * node.bounds.h) / (targetWindowBounds.w * targetWindowBounds.h) <= MAX_SNAP_WINDOW_AREA_RATIO)
      if (!isAtomicWideLeaf && !isBoundedSnapRect(node.bounds, targetWindowBounds, metrics, normalizedRole)) continue
      const center: FastMousePoint = {
        x: Math.round(node.bounds.x + node.bounds.w / 2),
        y: Math.round(node.bounds.y + node.bounds.h / 2),
      }
      if (!isPointInsideBounds(center, targetWindowBounds)) continue
      const centerDist = distancePx(rawPoint, center)
      const labelMatch = matchesTargetName(label, normalizedTargetName)
      const inside = edgeDist === 0 && isPointInsideBounds(rawPoint, node.bounds)
      if (inside) {
        const maxShift = WIDE_CONTAINED_ROLES.has(normalizedRole)
          ? metrics.maxWideContainedShiftPx
          : metrics.maxAtomicShiftPx
        if (!labelMatch && centerDist > maxShift) continue
        const candidate: ContainedSnapCandidate = {
          point: center,
          label,
          area: node.bounds.w * node.bounds.h,
          labelMatch,
          centerDist,
        }
        if (labelMatch) {
          if (isBetterContained(candidate, bestMatchedContainedUia)) bestMatchedContainedUia = candidate
        } else if (isBetterContained(candidate, bestContainedUia)) {
          bestContainedUia = candidate
        }
        continue
      }
      const maxEdgeRadius = labelMatch ? metrics.namedProximityPx : metrics.tightProximityPx
      if (edgeDist <= maxEdgeRadius && (labelMatch || centerDist <= metrics.maxAtomicShiftPx)) {
        const candidate: ProximitySnapCandidate = { point: center, label, labelMatch, edgeDist, centerDist }
        if (labelMatch) {
          if (isBetterProximity(candidate, bestMatchedNearbyUia)) bestMatchedNearbyUia = candidate
        } else if (isBetterProximity(candidate, bestNearbyUia)) {
          bestNearbyUia = candidate
        }
      }
    }
  }

  if (input.ocrLines !== undefined) {
    for (const line of input.ocrLines) {
      const mapped = mapOcrBoundsToScreen(line, input.geometry)
      if (mapped === undefined) continue
      const edgeDist = distanceToBoundsPx(rawPoint, mapped.bounds)
      if (edgeDist > metrics.securityGuardRadiusPx) {
        if (edgeDist <= metrics.postSnapGuardScanRadiusPx) deferredGuardOcr.push({ line, bounds: mapped.bounds })
        continue
      }
      const label = cachedSanitizedLabel(line, line.text)
      if (label.length > 0 && PASSWORD_LABEL_RE.test(label)) {
        return { ok: false, reason: 'password_blocked' }
      }
      if (
        input.allowR2 !== true
        && isRiskyControlTarget(riskTarget, label || undefined, undefined, input.windowTitle, input.processName)
      ) {
        return { ok: false, reason: 'r2_requires_confirm' }
      }
      // WinRT OCR is unreliable on downscaled CJK frames; keep security guards above, skip coordinate snapping.
      if (line.engine === 'windows_media_ocr') continue
      if (
        !isBoundedSnapRect(mapped.bounds, targetWindowBounds, metrics)
        || !isPointInsideBounds(mapped.center, targetWindowBounds)
      ) continue
      const centerDist = distancePx(rawPoint, mapped.center)
      const labelMatch = matchesTargetName(label, normalizedTargetName)
      const inside = edgeDist === 0 && isPointInsideBounds(rawPoint, mapped.bounds)
      if (inside) {
        if (!labelMatch && centerDist > metrics.maxWideContainedShiftPx) continue
        const candidate: ContainedSnapCandidate = {
          point: mapped.center,
          label,
          area: mapped.bounds.w * mapped.bounds.h,
          labelMatch,
          centerDist,
        }
        if (labelMatch) {
          if (isBetterContained(candidate, bestMatchedContainedOcr)) bestMatchedContainedOcr = candidate
        } else if (isBetterContained(candidate, bestContainedOcr)) {
          bestContainedOcr = candidate
        }
        continue
      }
      const maxEdgeRadius = labelMatch ? metrics.namedProximityPx : metrics.tightProximityPx
      if (edgeDist <= maxEdgeRadius && (labelMatch || centerDist <= metrics.maxAtomicShiftPx)) {
        const candidate: ProximitySnapCandidate = { point: mapped.center, label, labelMatch, edgeDist, centerDist }
        if (labelMatch) {
          if (isBetterProximity(candidate, bestMatchedNearbyOcr)) bestMatchedNearbyOcr = candidate
        } else if (isBetterProximity(candidate, bestNearbyOcr)) {
          bestNearbyOcr = candidate
        }
      }
    }
  }

  const best = bestMatchedContainedUia
    ?? bestMatchedContainedOcr
    ?? bestMatchedNearbyUia
    ?? bestMatchedNearbyOcr
    ?? bestContainedUia
    ?? bestContainedOcr
    ?? bestNearbyUia
    ?? bestNearbyOcr
  if (best !== undefined && (best.point.x !== rawPoint.x || best.point.y !== rawPoint.y)) {
    const scanFullForWideSnap = distancePx(rawPoint, best.point) + metrics.securityGuardRadiusPx > metrics.postSnapGuardScanRadiusPx
    const nodesToCheck = scanFullForWideSnap ? (uiNodes ?? []) : deferredGuardNodes
    for (const node of nodesToCheck) {
      if (node.enabled === false || node.bounds.w < 4 || node.bounds.h < 4) continue
      if (distanceToBoundsPx(best.point, node.bounds) > metrics.securityGuardRadiusPx) continue
      const label = cachedSanitizedLabel(node, node.name || node.automationId || '')
      if (node.isPassword === true || (label.length > 0 && PASSWORD_LABEL_RE.test(label))) {
        return { ok: false, reason: 'password_blocked' }
      }
      if (
        input.allowR2 !== true
        && isRiskyControlTarget(riskTarget, label || undefined, node.automationId, input.windowTitle, input.processName)
      ) {
        return { ok: false, reason: 'r2_requires_confirm' }
      }
    }
    const ocrToCheck = scanFullForWideSnap && input.ocrLines !== undefined
      ? input.ocrLines.flatMap((line) => {
        const mapped = mapOcrBoundsToScreen(line, input.geometry)
        return mapped === undefined ? [] : [{ line, bounds: mapped.bounds }]
      })
      : deferredGuardOcr
    for (const entry of ocrToCheck) {
      if (distanceToBoundsPx(best.point, entry.bounds) > metrics.securityGuardRadiusPx) continue
      const label = cachedSanitizedLabel(entry.line, entry.line.text)
      if (label.length > 0 && PASSWORD_LABEL_RE.test(label)) {
        return { ok: false, reason: 'password_blocked' }
      }
      if (
        input.allowR2 !== true
        && isRiskyControlTarget(riskTarget, label || undefined, undefined, input.windowTitle, input.processName)
      ) {
        return { ok: false, reason: 'r2_requires_confirm' }
      }
    }
  }
  return best === undefined
    ? { ok: true, point: rawPoint }
    : { ok: true, point: best.point, ...(best.label.length > 0 ? { snappedTo: best.label } : {}) }
}
