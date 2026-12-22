/**
 * Bounded foreground UI Automation element projection and compact prompt formatting for Skydive.
 * Lets the model target interactive controls by `element_id` at their exact physical center
 * instead of guessing pixels on a downscaled screenshot.
 * @module @deepseek-ai/dsh-avenlo-observation/src/skydive-elements
 */
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ObservationCaptureStore } from './capture-store.ts'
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

function normalizeElementRole(role: string): string {
  return role.trim().toLowerCase().replace(/^controltype\./u, '').replace(/control$/u, '')
}

function resolveElementLabel(node: UiElementNode): string {
  return sanitizeUiText(scrubUiSecretValue(node.name || node.automationId || ''), 32).trim()
}

function mapCenterToImage(
  node: UiElementNode,
  geometry: CaptureGeometry,
): { readonly x: number; readonly y: number } | undefined {
  const { captureLeft, captureTop, cropWidth, cropHeight, outputWidth, outputHeight } = geometry
  if (
    !Number.isFinite(captureLeft) || !Number.isFinite(captureTop)
    || !Number.isFinite(cropWidth) || !Number.isFinite(cropHeight) || cropWidth <= 0 || cropHeight <= 0
    || !Number.isFinite(outputWidth) || !Number.isFinite(outputHeight) || outputWidth <= 0 || outputHeight <= 0
  ) {
    return undefined
  }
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

function isAbortOrTimeoutError(error: unknown): boolean {
  if (error instanceof DOMException || error instanceof Error) {
    return error.name === 'AbortError' || error.name === 'TimeoutError'
  }
  return false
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
  if (nodes.length === 0 || max <= 0) return []
  const candidates: Array<{
    readonly node: UiElementNode
    readonly interactiveRank: 0 | 1
    readonly focusedRank: 0 | 1
    readonly index: number
  }> = []
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i]
    if (node === undefined) continue
    if (node.enabled === false || node.isPassword === true) continue
    if (node.bounds.w < 4 || node.bounds.h < 4) continue
    if (resolveElementLabel(node).length === 0) continue
    if (mapCenterToImage(node, geometry) === undefined) continue
    candidates.push({
      node,
      interactiveRank: INTERACTIVE_ROLES.has(normalizeElementRole(node.role)) ? 0 : 1,
      focusedRank: node.isFocused === true ? 0 : 1,
      index: i,
    })
  }
  candidates.sort((a, b) =>
    (a.interactiveRank - b.interactiveRank)
    || (a.focusedRank - b.focusedRank)
    || (a.index - b.index),
  )
  return candidates.slice(0, max).map(item => item.node)
}

/**
 * Format projected Skydive elements as compact `eN role "name" @(imgX,imgY)` lines wrapped in
 * `<untrusted_desktop_data>` delimiters.
 */
export function formatSkydiveElements(
  projected: readonly UiElementNode[],
  geometry: CaptureGeometry,
): string | undefined {
  const lines: string[] = []
  for (const node of projected) {
    const point = mapCenterToImage(node, geometry)
    if (point === undefined) continue
    const role = sanitizeUiText(node.role, 24).trim() || 'control'
    const label = resolveElementLabel(node).replaceAll('"', '\'')
    if (label.length === 0) continue
    lines.push(`${node.id} ${role} "${label}" @(${String(point.x)},${String(point.y)})`)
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
