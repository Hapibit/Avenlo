/**
 * Bounded foreground UI Automation element projection and compact prompt formatting for Skydive.
 * Lets the model target interactive controls by `element_id` at their exact physical center
 * instead of guessing pixels on a downscaled screenshot.
 * @module @deepseek-ai/dsh-avenlo-observation/src/skydive-elements
 */
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ObservationCaptureStore } from './capture-store.ts'
import { isAbortOrTimeoutError } from './internal-utils.ts'
import { wrapUntrustedDesktopData } from './skydive-structural-guards.ts'
import type { CaptureGeometry, ObservationBackend, ObservedWindow, UiElementNode, UiTreeSnapshot } from './types.ts'
import { reportObservationUnexpectedFallback, sanitizeUiText, scrubUiSecretValue } from './ui-tree-utils.ts'

/** Hard latency budget (ms) for parallel UIA element fetching alongside a Skydive screenshot. */
export const SKYDIVE_ELEMENTS_BUDGET_MS = 350
/** Maximum compact interactive elements attached per Skydive frame. */
export const MAX_SKYDIVE_ELEMENTS = 40

const INTERACTIVE_ROLES = new Set([
  'button', 'pushbutton', 'togglebutton', 'menubutton', 'edit', 'textbox',
  'tabitem', 'menuitem', 'hyperlink', 'link', 'checkbox', 'combobox',
  'listitem', 'dataitem', 'radiobutton', 'slider', 'spinner', 'splitbutton',
  'treeitem', 'switch', 'toggle',
])

interface CachedSkydiveElementMeta {
  readonly name: string
  readonly automationId: string | undefined
  readonly role: string
  readonly label: string
  formattedRole?: string
  formattedLabel?: string
  lastGeometry?: CaptureGeometry
  lastCaptureLeft?: number
  lastCaptureTop?: number
  lastCropWidth?: number
  lastCropHeight?: number
  lastOutputWidth?: number
  lastOutputHeight?: number
  lastBoundsX?: number
  lastBoundsY?: number
  lastBoundsW?: number
  lastBoundsH?: number
  lastPoint?: { readonly x: number; readonly y: number } | undefined
}

const elementMetaCache = new WeakMap<UiElementNode, CachedSkydiveElementMeta>()

/** Normalize a UIA control role string by stripping `ControlType.` prefix and `Control` suffix. */
export function normalizeElementRole(role: string): string {
  const trimmed = role.trim().toLowerCase()
  const withoutPrefix = trimmed.startsWith('controltype.') ? trimmed.slice(12) : trimmed
  return withoutPrefix.endsWith('control') ? withoutPrefix.slice(0, -7) : withoutPrefix
}

function resolveElementLabel(node: UiElementNode): string {
  return sanitizeUiText(scrubUiSecretValue(node.name || node.automationId || ''), 32).trim()
}

function getElementMeta(node: UiElementNode): CachedSkydiveElementMeta {
  const cached = elementMetaCache.get(node)
  if (
    cached !== undefined
    && cached.name === node.name
    && cached.automationId === node.automationId
    && cached.role === node.role
  ) {
    return cached
  }
  const meta: CachedSkydiveElementMeta = {
    name: node.name,
    automationId: node.automationId,
    role: node.role,
    label: resolveElementLabel(node),
  }
  elementMetaCache.set(node, meta)
  return meta
}

function isValidGeometry(geometry: CaptureGeometry): boolean {
  const { captureLeft, captureTop, cropWidth, cropHeight, outputWidth, outputHeight } = geometry
  return Number.isFinite(captureLeft) && Number.isFinite(captureTop)
    && Number.isFinite(cropWidth) && Number.isFinite(cropHeight) && cropWidth > 0 && cropHeight > 0
    && Number.isFinite(outputWidth) && Number.isFinite(outputHeight) && outputWidth > 0 && outputHeight > 0
}

function mapCenterToImageValidated(
  node: UiElementNode,
  geometry: CaptureGeometry,
): { readonly x: number; readonly y: number } | undefined {
  const { captureLeft, captureTop, cropWidth, cropHeight, outputWidth, outputHeight } = geometry
  const cx = node.bounds.x + node.bounds.w / 2
  const cy = node.bounds.y + node.bounds.h / 2
  if (
    !Number.isFinite(cx) || !Number.isFinite(cy)
    || cx < captureLeft || cx >= captureLeft + cropWidth
    || cy < captureTop || cy >= captureTop + cropHeight
  ) {
    return undefined
  }
  const imgX = Math.max(0, Math.min(outputWidth - 1, Math.round(((cx - captureLeft) * outputWidth) / cropWidth)))
  const imgY = Math.max(0, Math.min(outputHeight - 1, Math.round(((cy - captureTop) * outputHeight) / cropHeight)))
  return { x: imgX, y: imgY }
}

function mapCenterToImageCached(
  node: UiElementNode,
  meta: CachedSkydiveElementMeta,
  geometry: CaptureGeometry,
): { readonly x: number; readonly y: number } | undefined {
  if (
    meta.lastGeometry === geometry
    && meta.lastCaptureLeft === geometry.captureLeft
    && meta.lastCaptureTop === geometry.captureTop
    && meta.lastCropWidth === geometry.cropWidth
    && meta.lastCropHeight === geometry.cropHeight
    && meta.lastOutputWidth === geometry.outputWidth
    && meta.lastOutputHeight === geometry.outputHeight
    && meta.lastBoundsX === node.bounds.x
    && meta.lastBoundsY === node.bounds.y
    && meta.lastBoundsW === node.bounds.w
    && meta.lastBoundsH === node.bounds.h
  ) {
    return meta.lastPoint
  }
  const point = mapCenterToImageValidated(node, geometry)
  meta.lastGeometry = geometry
  meta.lastCaptureLeft = geometry.captureLeft
  meta.lastCaptureTop = geometry.captureTop
  meta.lastCropWidth = geometry.cropWidth
  meta.lastCropHeight = geometry.cropHeight
  meta.lastOutputWidth = geometry.outputWidth
  meta.lastOutputHeight = geometry.outputHeight
  meta.lastBoundsX = node.bounds.x
  meta.lastBoundsY = node.bounds.y
  meta.lastBoundsW = node.bounds.w
  meta.lastBoundsH = node.bounds.h
  meta.lastPoint = point
  return point
}

/**
 * Fetch the foreground UIA element snapshot for `'screen'` within a hard timeout budget.
 * Always resolves to `undefined` on abort, timeout, missing tree, or unexpected backend errors
 * so overlapping prefetches never trigger unhandled rejections on early return.
 */
export async function fetchSkydiveElements(
  backend: ObservationBackend,
  signal: AbortSignal,
  budgetMs = SKYDIVE_ELEMENTS_BUDGET_MS,
): Promise<UiTreeSnapshot | undefined> {
  if (signal.aborted) return undefined
  const callerAborted = (): boolean => signal.aborted
  const timeoutSignal = AbortSignal.timeout(budgetMs)
  const combined = AbortSignal.any([signal, timeoutSignal])
  try {
    const inspection = await backend.inspectScreen(
      { target: 'screen', includeScreenshot: false, includeUiTree: true, shallowUiTree: true },
      combined,
    )
    if (callerAborted()) return undefined
    const tree = inspection.uiTree
    if (tree === undefined || tree.elements.length === 0) return undefined
    return tree
  } catch (error: unknown) {
    if (callerAborted() || timeoutSignal.aborted || isAbortOrTimeoutError(error)) return undefined
    reportObservationUnexpectedFallback('skydive-elements: fetch failed', error, 'process')
    return undefined
  }
}

/**
 * Filter, prioritize (interactive and focused first), and cap UIA elements to those visible inside
 * `geometry`, preserving the original `UiElementNode` objects and IDs for `control-resolve`.
 */
export function projectSkydiveElements(
  nodes: readonly UiElementNode[],
  geometry: CaptureGeometry,
  max = MAX_SKYDIVE_ELEMENTS,
): UiElementNode[] {
  if (nodes.length === 0 || max <= 0 || !isValidGeometry(geometry)) return []
  const interactiveFocused: UiElementNode[] = []
  const interactiveNormal: UiElementNode[] = []
  const otherFocused: UiElementNode[] = []
  const otherNormal: UiElementNode[] = []
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i]
    if (node === undefined) continue
    if (node.enabled === false || node.isPassword === true) continue
    if (node.bounds.w < 4 || node.bounds.h < 4) continue
    const isFocused = node.isFocused === true
    const interactiveCount = interactiveFocused.length + interactiveNormal.length
    if (!isFocused && interactiveCount >= max) continue
    const isInteractive = INTERACTIVE_ROLES.has(normalizeElementRole(node.role))
    if (!isInteractive) {
      if (interactiveCount >= max) continue
      if (!isFocused && interactiveCount + otherFocused.length + otherNormal.length >= max) continue
    }
    const point = mapCenterToImageValidated(node, geometry)
    if (point === undefined) continue
    const meta = getElementMeta(node)
    if (meta.label.length === 0) continue
    meta.lastGeometry = geometry
    meta.lastCaptureLeft = geometry.captureLeft
    meta.lastCaptureTop = geometry.captureTop
    meta.lastCropWidth = geometry.cropWidth
    meta.lastCropHeight = geometry.cropHeight
    meta.lastOutputWidth = geometry.outputWidth
    meta.lastOutputHeight = geometry.outputHeight
    meta.lastBoundsX = node.bounds.x
    meta.lastBoundsY = node.bounds.y
    meta.lastBoundsW = node.bounds.w
    meta.lastBoundsH = node.bounds.h
    meta.lastPoint = point
    if (isInteractive) {
      if (isFocused) {
        interactiveFocused.push(node)
        if (interactiveFocused.length >= max) break
      } else {
        interactiveNormal.push(node)
      }
    } else if (isFocused) {
      otherFocused.push(node)
    } else {
      otherNormal.push(node)
    }
  }
  const result: UiElementNode[] = []
  const pushUpToMax = (bucket: readonly UiElementNode[]): void => {
    for (let i = 0; i < bucket.length && result.length < max; i += 1) {
      const item = bucket[i]
      if (item !== undefined) result.push(item)
    }
  }
  pushUpToMax(interactiveFocused)
  pushUpToMax(interactiveNormal)
  pushUpToMax(otherFocused)
  pushUpToMax(otherNormal)
  return result
}

/**
 * Format projected Skydive elements as compact `eN role "name" @(imgX,imgY)` lines wrapped in
 * `<untrusted_desktop_data>` delimiters.
 */
export function formatSkydiveElements(
  projected: readonly UiElementNode[],
  geometry: CaptureGeometry,
): string | undefined {
  if (projected.length === 0 || !isValidGeometry(geometry)) return undefined
  const lines: string[] = []
  for (const node of projected) {
    const meta = getElementMeta(node)
    if (meta.label.length === 0) continue
    const point = mapCenterToImageCached(node, meta, geometry)
    if (point === undefined) continue
    meta.formattedRole ??= sanitizeUiText(node.role, 24).trim() || 'control'
    meta.formattedLabel ??= meta.label.replaceAll('"', '\'')
    lines.push(`${node.id} ${meta.formattedRole} "${meta.formattedLabel}" @(${String(point.x)},${String(point.y)})`)
  }
  if (lines.length === 0) return undefined
  return `可点元素（优先 element_id，勿同时传 x/y）:\n${wrapUntrustedDesktopData(lines.join('\n'))}`
}

/**
 * Store projected Skydive elements under target `'screen'` so `control-resolve` resolves their
 * exact physical centers, or clear the session UI tree when unavailable so stale IDs never fire.
 */
export function commitSkydiveElements(
  captureStore: ObservationCaptureStore,
  sessionId: SessionId,
  snapshot: UiTreeSnapshot | undefined,
  geometry: CaptureGeometry | undefined,
  activeWindow?: ObservedWindow,
  options?: { readonly bumpPerception?: boolean },
): string | undefined {
  const existing = captureStore.getUiTree(sessionId)
  if (existing !== undefined && existing.targetKey !== 'screen') return undefined
  const bumpPerception = options?.bumpPerception ?? true
  const windowMismatch = snapshot !== undefined
    && activeWindow !== undefined
    && (
      (snapshot.pid > 0 && activeWindow.id > 0 && snapshot.pid !== activeWindow.id)
      || (Boolean(snapshot.windowId) && Boolean(activeWindow.windowId) && snapshot.windowId !== activeWindow.windowId)
    )
  const alignedSnapshot = windowMismatch ? undefined : snapshot
  if (alignedSnapshot === undefined || geometry === undefined) {
    captureStore.deleteUiTree(sessionId, bumpPerception)
    return undefined
  }
  const projected = projectSkydiveElements(alignedSnapshot.elements, geometry)
  const text = formatSkydiveElements(projected, geometry)
  if (projected.length === 0 || text === undefined) {
    captureStore.deleteUiTree(sessionId, bumpPerception)
    return undefined
  }
  captureStore.setSessionUiTree(
    sessionId,
    'screen',
    'screen',
    { ...alignedSnapshot, elements: projected },
    undefined,
    { lastScreenshotGeometry: geometry, bumpPerception },
  )
  return text
}
