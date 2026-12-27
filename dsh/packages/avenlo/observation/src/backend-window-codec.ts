/**
 * Pure window matching, StableWindowHandle mapping, adaptive UIA inspection budgets,
 * serialized UI-tree normalization, and screenshot/zoom PNG decoding helpers
 * extracted from `@deepseek-ai/dsh-avenlo-observation/src/backend`.
 *
 * @module @deepseek-ai/dsh-avenlo-observation/src/backend-window-codec
 */

import type { CuaWorkerZoomResult } from './backend-cua-worker.ts'
import type {
  SerializedCuaWindow,
  SerializedCuaWindowState,
  SerializedDesktopState,
} from './cua-worker-protocol.ts'
import { clampInt, pickDefined } from './internal-utils.ts'
import {
  collapseTargetWhitespace,
  expandBilingualTargetAliases,
  normalizeProcessKey,
  parseScreenScope,
  parseWindowTargetSelector,
} from './screen-target.ts'
import type {
  CaptureGeometry,
  ObservedWindow,
  ScreenInspectionResult,
  StableWindowHandle,
  UiElementNode,
} from './types.ts'
import {
  buildFilteredUiTree,
  decodeBase64Screenshot,
  isPlainObject,
  MAX_SCREENSHOT_DIMENSION,
  MAX_UI_IDENTIFIER_CODEPOINTS,
  MAX_UI_TREE_ELEMENTS,
  type ParsedScreenshotEnvelope,
  sanitizeUiText,
  scrubUiSecretValue,
} from './ui-tree-utils.ts'

const ASCII_WORD_CHAR = /^[A-Za-z0-9]$/u
const PASSWORD_ROLE_RE = /password|securetext/iu
const PASSWORD_LABEL_RE = /password|passcode|pin|密码|口令|密钥/iu

function isAsciiWordChar(ch: string | undefined): boolean {
  return ch !== undefined && ASCII_WORD_CHAR.test(ch)
}

function matchesTokenBoundary(haystack: string, needle: string): boolean {
  if (needle.length === 0 || haystack.length < needle.length) return false
  const checkStart = isAsciiWordChar(needle[0])
  const checkEnd = isAsciiWordChar(needle[needle.length - 1])
  let offset = 0
  while (offset <= haystack.length - needle.length) {
    const found = haystack.indexOf(needle, offset)
    if (found < 0) return false
    const leftOk = !checkStart || found === 0 || !isAsciiWordChar(haystack[found - 1])
    const endIdx = found + needle.length
    const rightOk = !checkEnd || endIdx === haystack.length || !isAsciiWordChar(haystack[endIdx])
    if (leftOk && rightOk) return true
    offset = found + 1
  }
  return false
}

function normalizeExeFullPath(value: string): string {
  return value.trim().replace(/\//gu, '\\').toLowerCase()
}

/**
 * Return whether an executable identifier includes a directory separator (full path rather than bare process name).
 * @param value - Candidate executable path or process name.
 * @returns `true` when `value` contains `/` or `\`.
 */
export function isFullExePath(value: string): boolean {
  return value.includes('\\') || value.includes('/')
}

function extractExeBasename(value: string): string {
  const normalized = normalizeExeFullPath(value)
  const lastSep = normalized.lastIndexOf('\\')
  const base = lastSep >= 0 ? normalized.slice(lastSep + 1) : normalized
  return base.endsWith('.exe') ? base.slice(0, -4) : base
}

/**
 * Compare a live window executable path against an expected {@link StableWindowHandle.exePath}.
 * Normalizes case and path separators; requires exact normalized path equality when both are full paths,
 * and falls back to `.exe`-stripped basename comparison when either side only has a bare process name.
 * @param actualExePath - Optional executable path from the live window descriptor.
 * @param expectedExePath - Expected executable path (or fallback process name) on the cached handle.
 * @param processName - Optional live process name used when `actualExePath` is absent.
 * @returns `true` when the executable identities are compatible.
 */
export function matchesStableExePath(
  actualExePath: string | undefined,
  expectedExePath: string,
  processName?: string,
): boolean {
  const expected = expectedExePath.trim()
  if (expected.length === 0) return true
  const rawActual = actualExePath !== undefined && actualExePath.trim().length > 0
    ? actualExePath.trim()
    : (processName !== undefined && processName.trim().length > 0 ? processName.trim() : '')
  if (rawActual.length === 0) return true
  if (isFullExePath(rawActual) && isFullExePath(expected)) {
    return normalizeExeFullPath(rawActual) === normalizeExeFullPath(expected)
  }
  return extractExeBasename(rawActual) === extractExeBasename(expected)
}

/**
 * Construct a {@link StableWindowHandle} from an {@link ObservedWindow} when native handle metadata is available.
 * @param win - Observed window descriptor.
 * @returns Stable handle (`HWND + PID + ExePath`) or `undefined` if `windowId` is missing.
 */
export function toStableWindowHandle(win: ObservedWindow): StableWindowHandle | undefined {
  if (win.windowId === undefined || win.windowId.length === 0) return undefined
  return {
    windowId: win.windowId,
    pid: win.id,
    exePath: win.exePath ?? win.processName,
    processName: win.processName,
    lastTitle: win.title,
    ...(win.displayId === undefined ? {} : { displayId: win.displayId }),
    isForeground: win.isForeground === true,
  }
}

/**
 * Filter visible windows to those matching `target`.
 * Supports structured selectors (`pid:<id>`, `process:<name>`, `title:<exact>`, `monitor:<n>`) and rejects
 * wildcards (`*`, `?`) or overly broad window targets shorter than 2 characters.
 * @param windows - Candidate visible windows.
 * @param target - Structured/raw target window selector or explicit screen selector.
 * @returns Windows within the consented observation target scope.
 */
export function filterTargetWindows(windows: readonly ObservedWindow[], target: string): ObservedWindow[] {
  const collapsed = collapseTargetWhitespace(target)
  if (parseScreenScope(collapsed) !== undefined) {
    return [...windows]
  }
  const selector = parseWindowTargetSelector(collapsed)
  switch (selector.kind) {
    case 'pid':
      return windows.filter(win => win.id === selector.pid)
    case 'process': {
      const aliases = expandBilingualTargetAliases(selector.processName)
      return windows.filter(win => aliases.includes(normalizeProcessKey(win.processName)))
    }
    case 'title': {
      const expectedTitle = selector.title.toLowerCase()
      return windows.filter(win => collapseTargetWhitespace(win.title).toLowerCase() === expectedTitle)
    }
    case 'monitor': {
      const expectedScreen = `screen:${String(selector.monitorNumber)}`
      const expectedMonitor = `monitor:${String(selector.monitorNumber)}`
      const expectedNum = String(selector.monitorNumber)
      return windows.filter((win) => {
        const d = (win.displayId ?? '').trim().toLowerCase()
        return d === expectedScreen || d === expectedMonitor || d === expectedNum
      })
    }
    case 'fallback': {
      const needle = selector.query.toLowerCase()
      const aliases = expandBilingualTargetAliases(needle)
      const exactMatches = windows.filter((win) => {
        const proc = normalizeProcessKey(win.processName)
        const title = collapseTargetWhitespace(win.title).toLowerCase()
        return String(win.id) === needle || aliases.includes(proc) || aliases.includes(title)
      })
      if (exactMatches.length > 0) return exactMatches
      return windows.filter((win) => {
        const proc = normalizeProcessKey(win.processName)
        const title = collapseTargetWhitespace(win.title).toLowerCase()
        return aliases.some(alias => matchesTokenBoundary(title, alias) || matchesTokenBoundary(proc, alias))
      })
    }
  }
}

/**
 * Build a human- and model-readable window summary strictly from the already target-filtered window list.
 * @param windows - Target-filtered visible windows.
 * @param target - Resolved target label (`'screen'` or specific window/app target).
 * @returns Localized summary string containing only `windows`.
 */
export function summarizeTargetWindows(windows: readonly ObservedWindow[], target: string): string {
  const trimmed = target.trim()
  const isScreen = trimmed.length === 0 || trimmed.toLowerCase() === 'screen'
  if (windows.length === 0) {
    return isScreen
      ? '当前未检测到可见主窗口标题。'
      : `当前未检测到与目标「${trimmed}」匹配的可见主窗口。`
  }
  return `可见窗口（共 ${String(windows.length)} 个）：${windows.map(win => `[${win.processName}] ${win.title}`).join('；')}`
}

/**
 * Convert a serialized CUA worker window descriptor into a sanitized {@link ObservedWindow}.
 * @param win - Serialized window record returned by the CUA worker.
 * @returns Sanitized {@link ObservedWindow} descriptor.
 */
export function mapSerializedWindowToObserved(win: SerializedCuaWindow): ObservedWindow {
  const parsedZ = win.zIndex !== undefined && /^-?[0-9]+$/u.test(win.zIndex)
    ? Number(win.zIndex)
    : undefined
  return {
    id: win.pid,
    processName: sanitizeUiText(win.appName, 80) || 'unknown',
    title: sanitizeUiText(win.title, 200),
    windowId: win.windowId,
    ...(win.exePath.length > 0 ? { exePath: win.exePath } : {}),
    ...(win.displayId !== undefined && win.displayId.length > 0 ? { displayId: win.displayId } : {}),
    ...(parsedZ === undefined || !Number.isSafeInteger(parsedZ) ? {} : { zIndex: parsedZ }),
    isForeground: win.isForeground,
  }
}

/**
 * Select the foreground window from a list of visible windows, falling back to highest `zIndex` then first window.
 * @param windows - Candidate visible windows.
 * @returns Active foreground window, or `undefined` when `windows` is empty.
 */
export function resolveForegroundWindow(windows: readonly ObservedWindow[]): ObservedWindow | undefined {
  if (windows.length === 0) return undefined
  const explicit = windows.find(win => win.isForeground === true)
  if (explicit !== undefined) return explicit
  let best: ObservedWindow | undefined
  let bestZ = Number.NEGATIVE_INFINITY
  for (const win of windows) {
    if (win.zIndex !== undefined && win.zIndex > bestZ) {
      bestZ = win.zIndex
      best = win
    }
  }
  return best ?? windows[0]
}

/** Initial fast UIA traversal budget for lightweight native windows. */
export const MAX_CUA_ELEMENTS = 300

/**
 * Auto-escalated UIA traversal budget learned dynamically when a window's live UIA tree
 * overflows 300 nodes, depth >= 28, or hosts web DOM.
 */
export const MAX_DEEP_CUA_ELEMENTS = 1200

/** Maximum UIA tree depth traversed during escalated deep window inspection. */
export const MAX_DEEP_CUA_DEPTH = 64

/** Element-count and depth ceiling passed to `getWindowState` accessibility traversal. */
export interface UiInspectionBudget {
  readonly maxElements: number
  readonly maxDepth: number
}

/** Shallow UIA traversal budget used when fast overview inspection is requested. */
export const SHALLOW_UI_INSPECTION_BUDGET: UiInspectionBudget = { maxElements: 120, maxDepth: 16 }

/** Default hop-1 UIA traversal budget for native windows. */
export const DEFAULT_UI_INSPECTION_BUDGET: UiInspectionBudget = { maxElements: MAX_CUA_ELEMENTS, maxDepth: 32 }

/** Escalated hop-2 UIA traversal budget for deep/web-content windows. */
export const DEEP_UI_INSPECTION_BUDGET: UiInspectionBudget = { maxElements: MAX_DEEP_CUA_ELEMENTS, maxDepth: MAX_DEEP_CUA_DEPTH }

const MAX_LEARNED_DEEP_PROFILES = 128

/**
 * Determine whether a hop-1 UIA inspection state should escalate to {@link DEEP_UI_INSPECTION_BUDGET}.
 * @param state - Serialized window state returned from hop-1 `getWindowState`.
 * @param usedBudget - Traversal budget applied during hop-1 inspection.
 * @returns `true` when truncation, web content, or near-ceiling depth warrants deep escalation.
 */
export function shouldAutoEscalateUiInspection(state: SerializedCuaWindowState, usedBudget: UiInspectionBudget): boolean {
  if (usedBudget.maxElements >= MAX_DEEP_CUA_ELEMENTS) return false
  if (state.truncated === true || state.elementsComplete === false) return true
  const elems: readonly unknown[] | undefined = state.elements
  if (!Array.isArray(elems)) return false
  if (elems.length >= usedBudget.maxElements) return true
  return elems.some((el: unknown) => (
    isPlainObject(el)
    && (el.inWebContent === true || (typeof el.depth === 'number' && el.depth >= usedBudget.maxDepth - 4))
  ))
}

/**
 * Build a stable process-restart-safe profile key `(exePath, windowClass)` for UIA depth caching.
 * @param exePath - Optional executable path owning the window.
 * @param windowClass - Optional native OS window class name.
 * @param processName - Optional fallback process name when `exePath` is absent.
 * @returns Normalized cache key, or `undefined` when all inputs are empty.
 */
export function buildDeepUiProfileKey(exePath?: string, windowClass?: string, processName?: string): string | undefined {
  const exeNorm = (exePath?.trim() || processName?.trim() || '').toLowerCase()
  const clsNorm = (windowClass?.trim() || '').toLowerCase()
  if (exeNorm.length === 0 && clsNorm.length === 0) return undefined
  return `${exeNorm}\0${clsNorm}`
}

/**
 * Record a learned deep-UI window profile key in a bounded LRU `Set`.
 * @param cache - Bounded set of learned deep-UI profile keys.
 * @param profileKey - Profile key returned by {@link buildDeepUiProfileKey}.
 */
export function rememberDeepUiProfile(cache: Set<string>, profileKey: string | undefined): void {
  if (profileKey === undefined || profileKey.length === 0) return
  if (cache.has(profileKey)) cache.delete(profileKey)
  else if (cache.size >= MAX_LEARNED_DEEP_PROFILES) {
    const oldest = cache.values().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.add(profileKey)
}

/**
 * Normalize and redact serialized CUA window elements into a bounded {@link UiTreeSnapshot} plus local security overflow nodes.
 * @param state - Serialized window state returned by the CUA worker.
 * @param fallbackWindow - Optional window metadata supplying fallback title/process name.
 * @param elapsedMs - Wall-clock milliseconds spent collecting the UIA snapshot.
 * @param uiQuery - Optional UI query filter applied to the returned model tree.
 * @param defaultRole - Fallback normalized role string when an element omits its role.
 * @param elementCap - Maximum raw elements retained from `state.elements`.
 * @returns Bounded `uiTree`, optional `securityUiOverflow` nodes, and `securityUiComplete` completeness flag.
 */
export function mapSerializedElementsToUiTree(
  state: SerializedCuaWindowState,
  fallbackWindow: ObservedWindow | undefined,
  elapsedMs: number,
  uiQuery?: string,
  defaultRole = 'control',
  elementCap = MAX_CUA_ELEMENTS,
): Pick<ScreenInspectionResult, 'uiTree' | 'securityUiOverflow' | 'securityUiComplete'> {
  const rawElements = state.elements && state.elements.length > elementCap
    ? state.elements.slice(0, elementCap) : state.elements ?? []
  const allElements: UiElementNode[] = []
  for (const item of rawElements) {
    const frame = item.frame
    if (frame === undefined || frame.width < 2 || frame.height < 2) continue
    const x = Math.round(frame.x)
    const y = Math.round(frame.y)
    const w = Math.round(frame.width)
    const h = Math.round(frame.height)
    const role = sanitizeUiText(item.role, 64).toLowerCase() || defaultRole
    const name = item.label !== undefined ? sanitizeUiText(scrubUiSecretValue(item.label), MAX_UI_IDENTIFIER_CODEPOINTS) : ''
    const rawAutoId = item.automationId ?? item.automation_id
    const automationId = rawAutoId !== undefined ? sanitizeUiText(scrubUiSecretValue(rawAutoId), MAX_UI_IDENTIFIER_CODEPOINTS) : undefined
    const isPassword = item.isPassword === true || PASSWORD_ROLE_RE.test(role) || PASSWORD_LABEL_RE.test(item.label ?? '')
    const rawVal = !isPassword && item.value !== undefined
      ? sanitizeUiText(scrubUiSecretValue(item.value), MAX_UI_IDENTIFIER_CODEPOINTS)
      : undefined
    const isPasswordFlag: true | undefined = isPassword ? true : undefined
    const isFocusedFlag: true | undefined = (item.isFocused === true || Reflect.get(item, 'focused') === true) ? true : undefined
    allElements.push({
      id: `e${String(allElements.length + 1)}`,
      role,
      name,
      bounds: { x, y, w, h },
      center: { x: x + Math.floor(w / 2), y: y + Math.floor(h / 2) },
      enabled: item.enabled !== false,
      depth: item.depth,
      ...pickDefined({
        automationId: automationId !== undefined && automationId.length > 0 ? automationId : undefined,
        value: rawVal !== undefined && rawVal.length > 0 ? rawVal : undefined,
        patterns: item.actions !== undefined && item.actions.length > 0 ? item.actions : undefined,
        isPassword: isPasswordFlag,
        isFocused: isFocusedFlag,
        elementToken: item.elementToken,
        snapshotId: state.snapshotId,
        inWebContent: item.inWebContent,
      }),
    })
  }
  const truncated = state.truncated === true || state.elementsComplete === false || (state.elements?.length ?? 0) > rawElements.length
  let omittedReason: string | undefined
  if (!Array.isArray(state.elements)) omittedReason = 'uia_elements_missing'
  else if (state.degraded === true) omittedReason = 'uia_degraded'
  else if (truncated && !allElements.length) omittedReason = 'uia_incomplete'
  else if (!truncated) omittedReason = state.truncationReason
  const uiTree = buildFilteredUiTree(
    allElements,
    {
      windowTitle: sanitizeUiText(scrubUiSecretValue(state.windowTitle ?? fallbackWindow?.title ?? ''), 160),
      processName: sanitizeUiText(state.appName ?? fallbackWindow?.processName ?? '', 80),
      pid: state.pid,
      windowId: state.windowId,
      coordinateSpace: 'screen',
      truncated,
      visitedCount: rawElements.length,
      elapsedMs,
      ...pickDefined({ snapshotId: state.snapshotId, omittedReason }),
    },
    uiQuery,
  )
  // The display cap is not a security boundary. Do not expose these nodes to model output.
  return uiQuery === undefined && allElements.length > MAX_UI_TREE_ELEMENTS
    ? { uiTree, securityUiOverflow: allElements.slice(MAX_UI_TREE_ELEMENTS, elementCap), securityUiComplete: !truncated }
    : { uiTree, securityUiComplete: !truncated }
}

/**
 * Decode a serialized window screenshot returned by `getWindowState` and attach physical {@link CaptureGeometry}.
 * @param state - Serialized window state from the CUA worker.
 * @param effectiveMaxDimension - Maximum accepted screenshot dimension in pixels.
 * @param emptyFrameReason - Diagnostic failure code used when image bytes are missing or invalid.
 * @param includeHwnd - Whether to stamp the numeric `hwnd` onto the decoded geometry.
 * @returns Decoded screenshot envelope or structured failure reason.
 */
export function decodeSerializedScreenshot(
  state: SerializedCuaWindowState,
  effectiveMaxDimension: number,
  emptyFrameReason: string,
  includeHwnd: boolean,
): ParsedScreenshotEnvelope {
  const firstImage = state.images[0]
  if (state.screenshotFrameValid === false || firstImage === undefined || firstImage.dataBase64.trim().length === 0) {
    return { ok: false, reason: emptyFrameReason }
  }
  const parsed = decodeBase64Screenshot(
    {
      ok: true,
      width: state.screenshotWidth ?? 0,
      height: state.screenshotHeight ?? 0,
      imageBase64: firstImage.dataBase64,
      ...(state.windowBounds === undefined
        ? {}
        : {
          captureLeft: Math.round(state.windowBounds.x),
          captureTop: Math.round(state.windowBounds.y),
          cropWidth: Math.max(1, Math.round(state.windowBounds.width)),
          cropHeight: Math.max(1, Math.round(state.windowBounds.height)),
        }),
      pid: state.pid,
    },
    effectiveMaxDimension,
  )
  if (includeHwnd && parsed.ok && parsed.geometry !== undefined) {
    const hwndNum = Number(state.windowId)
    if (Number.isSafeInteger(hwndNum) && hwndNum !== 0) {
      return { ...parsed, geometry: { ...parsed.geometry, hwnd: hwndNum } }
    }
  }
  return parsed
}

/**
 * Decode a serialized desktop/display screenshot returned by the CUA worker and attach physical {@link CaptureGeometry}.
 * @param state - Serialized desktop capture state from the CUA worker.
 * @param effectiveMaxDimension - Maximum accepted screenshot dimension in pixels.
 * @param emptyFrameReason - Diagnostic failure code used when image bytes are unavailable.
 * @param activeWindow - Optional foreground window whose `pid` and `hwnd` annotate the capture geometry.
 * @returns Decoded screenshot envelope or structured failure reason.
 */
export function decodeSerializedDesktopScreenshot(
  state: SerializedDesktopState,
  effectiveMaxDimension: number,
  emptyFrameReason: string,
  activeWindow?: ObservedWindow,
): ParsedScreenshotEnvelope {
  const firstImage = state.images[0]
  if (!state.available || firstImage === undefined || firstImage.dataBase64.trim().length === 0) {
    return { ok: false, reason: emptyFrameReason }
  }
  const pngDims = readPngDimensions(firstImage.dataBase64)
  const width = state.screenshotWidth ?? pngDims?.width ?? 0
  const height = state.screenshotHeight ?? pngDims?.height ?? 0
  const safeMax = Number.isFinite(effectiveMaxDimension)
    ? Math.min(MAX_SCREENSHOT_DIMENSION, Math.max(64, Math.trunc(effectiveMaxDimension)))
    : MAX_SCREENSHOT_DIMENSION
  if (pngDims !== undefined && (pngDims.width > safeMax || pngDims.height > safeMax)) {
    return { ok: false, reason: `截图尺寸超出保护范围 (${String(pngDims.width)}x${String(pngDims.height)})` }
  }
  const parsed = decodeBase64Screenshot(
    {
      ok: true,
      width,
      height,
      imageBase64: firstImage.dataBase64,
      captureLeft: state.captureLeft ?? 0,
      captureTop: state.captureTop ?? 0,
      cropWidth: state.cropWidth ?? width,
      cropHeight: state.cropHeight ?? height,
      ...(activeWindow !== undefined && activeWindow.id > 0 ? { pid: activeWindow.id } : {}),
    },
    effectiveMaxDimension,
  )
  if (parsed.ok && parsed.geometry !== undefined && activeWindow?.windowId !== undefined) {
    const hwndNum = Number(activeWindow.windowId)
    if (Number.isSafeInteger(hwndNum) && hwndNum !== 0) {
      return { ...parsed, geometry: { ...parsed.geometry, hwnd: hwndNum } }
    }
  }
  return parsed
}

function extractBase64Prefix(base64Data: string, targetChars: number): string | undefined {
  const len = base64Data.length
  if (len < 32) return undefined
  if (len >= targetChars) {
    let cleanPrefix = true
    for (let i = 0; i < targetChars; i += 1) {
      const c = base64Data.charCodeAt(i)
      if (c <= 0x20 || c >= 0x7f) {
        cleanPrefix = false
        break
      }
    }
    if (cleanPrefix) return base64Data.slice(0, targetChars)
  }
  let collected = ''
  for (let i = 0; i < len && collected.length < targetChars; i += 1) {
    const c = base64Data.charCodeAt(i)
    if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d || c === 0x0b || c === 0x0c) continue
    if (c >= 0x80 && /\s/u.test(base64Data.charAt(i))) continue
    collected += base64Data.charAt(i)
  }
  return collected.length >= 32 ? collected : undefined
}

function readPngDimensions(base64Data: string): { readonly width: number; readonly height: number } | undefined {
  try {
    const prefix = extractBase64Prefix(base64Data, 44)
    if (prefix === undefined) return undefined
    const header = Buffer.from(prefix, 'base64')
    if (header.byteLength < 24 || header[0] !== 0x89 || header[1] !== 0x50 || header[2] !== 0x4e || header[3] !== 0x47) {
      return undefined
    }
    const width = header.readUInt32BE(16)
    const height = header.readUInt32BE(20)
    return width >= 1 && height >= 1 ? { width, height } : undefined
  } catch {
    return undefined
  }
}

function readFiniteInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : undefined
}

/**
 * Decode a driver `zoom` PNG response and compute accurate physical desktop {@link CaptureGeometry}
 * by inverse-mapping `zoomRes.{x1,y1,x2,y2}` through `sourceGeometry` when explicit screen bounds are absent.
 * @param zoomRes - Raw zoom result returned by `CuaWorkerClient.zoom`.
 * @param sourceGeometry - Capture geometry of the source screenshot frame in which `(x1, y1, x2, y2)` were specified.
 * @returns Validated PNG bytes, dimensions, and accurate physical desktop `CaptureGeometry`.
 */
export function decodeZoomResultPng(
  zoomRes: CuaWorkerZoomResult,
  sourceGeometry?: CaptureGeometry,
): {
  readonly pngBytes?: Uint8Array
  readonly width?: number
  readonly height?: number
  readonly captureGeometry?: CaptureGeometry
} {
  const parsed = isPlainObject(zoomRes.parsed) ? zoomRes.parsed : undefined
  if (parsed === undefined) return {}
  const images = Array.isArray(parsed.images) ? parsed.images : undefined
  const firstImg = images !== undefined && isPlainObject(images[0]) ? images[0] : undefined
  const rawBase64 = typeof firstImg?.dataBase64 === 'string'
    ? firstImg.dataBase64
    : (typeof parsed.pngBase64 === 'string' ? parsed.pngBase64 : undefined)
  if (rawBase64 === undefined || rawBase64.trim().length === 0) {
    return {}
  }

  const minX = Math.min(zoomRes.x1, zoomRes.x2)
  const maxX = Math.max(zoomRes.x1, zoomRes.x2)
  const minY = Math.min(zoomRes.y1, zoomRes.y2)
  const maxY = Math.max(zoomRes.y1, zoomRes.y2)

  let captureLeft: number
  let captureTop: number
  let cropWidth: number
  let cropHeight: number
  const explicitBounds = isPlainObject(parsed.bounds) ? parsed.bounds : undefined
  const explicitLeft = readFiniteInt(parsed.captureLeft ?? parsed.capture_left ?? explicitBounds?.x)
  const explicitTop = readFiniteInt(parsed.captureTop ?? parsed.capture_top ?? explicitBounds?.y)
  const explicitWidth = readFiniteInt(parsed.cropWidth ?? parsed.crop_width ?? explicitBounds?.width)
  const explicitHeight = readFiniteInt(parsed.cropHeight ?? parsed.crop_height ?? explicitBounds?.height)

  if (
    explicitLeft !== undefined && explicitTop !== undefined
    && explicitWidth !== undefined && explicitWidth >= 1
    && explicitHeight !== undefined && explicitHeight >= 1
  ) {
    captureLeft = explicitLeft
    captureTop = explicitTop
    cropWidth = explicitWidth
    cropHeight = explicitHeight
  } else if (
    sourceGeometry !== undefined
    && Number.isFinite(sourceGeometry.captureLeft)
    && Number.isFinite(sourceGeometry.captureTop)
    && sourceGeometry.cropWidth >= 1
    && sourceGeometry.cropHeight >= 1
    && sourceGeometry.outputWidth > 0
    && sourceGeometry.outputHeight > 0
  ) {
    const clampedMinX = clampInt(minX, 0, sourceGeometry.outputWidth)
    const clampedMaxX = clampInt(maxX, clampedMinX, sourceGeometry.outputWidth)
    const clampedMinY = clampInt(minY, 0, sourceGeometry.outputHeight)
    const clampedMaxY = clampInt(maxY, clampedMinY, sourceGeometry.outputHeight)
    const scaleX = sourceGeometry.cropWidth / sourceGeometry.outputWidth
    const scaleY = sourceGeometry.cropHeight / sourceGeometry.outputHeight
    const srcLeft = Math.round(sourceGeometry.captureLeft)
    const srcTop = Math.round(sourceGeometry.captureTop)
    const srcRight = srcLeft + Math.max(1, Math.round(sourceGeometry.cropWidth))
    const srcBottom = srcTop + Math.max(1, Math.round(sourceGeometry.cropHeight))
    captureLeft = clampInt(Math.round(sourceGeometry.captureLeft + clampedMinX * scaleX), srcLeft, srcRight - 1)
    captureTop = clampInt(Math.round(sourceGeometry.captureTop + clampedMinY * scaleY), srcTop, srcBottom - 1)
    const rightScreen = Math.min(srcRight, Math.max(captureLeft + 1, Math.round(sourceGeometry.captureLeft + clampedMaxX * scaleX)))
    const bottomScreen = Math.min(srcBottom, Math.max(captureTop + 1, Math.round(sourceGeometry.captureTop + clampedMaxY * scaleY)))
    cropWidth = Math.max(1, rightScreen - captureLeft)
    cropHeight = Math.max(1, bottomScreen - captureTop)
  } else {
    captureLeft = Math.round(minX)
    captureTop = Math.round(minY)
    cropWidth = Math.max(1, Math.round(maxX - minX))
    cropHeight = Math.max(1, Math.round(maxY - minY))
  }

  const ihdrDims = readPngDimensions(rawBase64)
  const width = typeof parsed.width === 'number' && Number.isInteger(parsed.width) && parsed.width >= 1
    ? parsed.width
    : (ihdrDims?.width ?? Math.max(1, Math.round(maxX - minX)))
  const height = typeof parsed.height === 'number' && Number.isInteger(parsed.height) && parsed.height >= 1
    ? parsed.height
    : (ihdrDims?.height ?? Math.max(1, Math.round(maxY - minY)))

  const decoded = decodeBase64Screenshot(
    {
      ok: true,
      width,
      height,
      imageBase64: rawBase64,
      captureLeft,
      captureTop,
      cropWidth,
      cropHeight,
      pid: zoomRes.pid,
    },
    MAX_SCREENSHOT_DIMENSION,
  )
  if (!decoded.ok) return {}
  return {
    pngBytes: decoded.pngBytes,
    width: decoded.width,
    height: decoded.height,
    ...(decoded.geometry === undefined ? {} : { captureGeometry: decoded.geometry }),
  }
}
