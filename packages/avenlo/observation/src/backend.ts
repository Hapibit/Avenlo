/**
 * Local desktop observation backend powered by persistent `@trycua/cua-driver@0.28.0` worker isolation,
 * `StableWindowHandle` (`HWND + PID + ExePath`) binding, background-first delivery with `ActionEscalation`,
 * multi-monitor / DPI geometry support, and pure `ui-tree-utils.ts` re-exports.
 */
import { promisify } from 'node:util'
import { deflate, deflateSync } from 'node:zlib'

const deflateAsync = promisify(deflate)
import { loadWin32KoffiModule } from './cua-driver-loader.ts'
import {
  CuaWorkerClient,
  type CuaWorkerClientOptions,
  type CuaWorkerHealth,
  type CuaWorkerVerifyStateResult,
  type CuaWorkerZoomResult,
  type SerializedCuaWindow,
  type SerializedCuaWindowState,
} from './backend-cua-worker.ts'
import {
  collapseTargetWhitespace,
  normalizeProcessKey,
  parseScreenScope,
  parseWindowTargetSelector,
} from './screen-target.ts'
import { ObservationError, READ_ONLY_ACTION_ERROR_MESSAGE, toAbortedObservationError } from './types.ts'
import type {
  CaptureGeometry,
  FocusedElementProbe,
  LocalObservationBackendOptions,
  ObservationAction,
  ObservationActionScalar,
  ObservationAtomicAction,
  ObservationBackend,
  ObservationErrorCode,
  ObservedWindow,
  RawForegroundSenseSample,
  RawWatchThumbnailSample,
  ScreenInspectionRequest,
  ScreenInspectionResult,
  StableWindowHandle,
  UiElementNode,
  UiTreeSnapshot,
} from './types.ts'
import {
  ALLOWED_UIA_PATTERNS,
  assertSignalNotAborted,
  assertWindowScopedHotkeyAllowed,
  buildFilteredUiTree,
  decodeBase64Screenshot,
  DEFAULT_PERSISTENT_IDLE_MS,
  DEFAULT_SCREENSHOT_TIMEOUT_MS,
  DEFAULT_STANDARD_SCREENSHOT_DIMENSION,
  DEFAULT_WINDOW_LIMIT,
  filterUiTreeByQuery,
  isPlainObject,
  mapImageCoordsToScreen,
  matchesUiQuery,
  MAX_BATCH_STEPS,
  MAX_SCREENSHOT_DIMENSION,
  MAX_SCREENSHOT_PNG_BYTES,
  MAX_UI_IDENTIFIER_CODEPOINTS,
  MAX_UI_QUERY_CODEPOINTS,
  MAX_UI_TREE_DEPTH,
  MAX_UI_TREE_ELEMENTS,
  MAX_UI_TREE_VISITED,
  MAX_WAIT_DURATION_MS,
  MIN_WAIT_DURATION_MS,
  normalizeHotkeyVirtualKeys,
  normalizeSinglePressKey,
  normalizeWindowsSendKey,
  parseFocusProbeJson,
  parsePowerShellFocusProbeJson,
  parsePowerShellScreenshotJson,
  parsePowerShellSenseJson,
  parsePowerShellUiTreeJson,
  parsePowerShellWatchThumbJson,
  parsePowerShellWindowsJson,
  parseScreenshotJson,
  parseSenseJson,
  parseWatchThumbJson,
  parseWindowsJson,
  sanitizeUiQuery,
  sanitizeUiText,
  scrubUiSecretValue,
  UI_TREE_TIMEOUT_MS,
  waitWithAbortSignal,
} from './ui-tree-utils.ts'
import type {
  ParsedPowerShellScreenshot,
  ParsedScreenshotEnvelope,
  SomAnnotationElement,
} from './ui-tree-utils.ts'

export {
  ALLOWED_UIA_PATTERNS,
  assertSignalNotAborted,
  assertWindowScopedHotkeyAllowed,
  DEFAULT_PERSISTENT_IDLE_MS,
  DEFAULT_SCREENSHOT_TIMEOUT_MS,
  DEFAULT_STANDARD_SCREENSHOT_DIMENSION,
  DEFAULT_WINDOW_LIMIT,
  filterUiTreeByQuery,
  isPlainObject,
  mapImageCoordsToScreen,
  matchesUiQuery,
  MAX_BATCH_STEPS,
  MAX_SCREENSHOT_DIMENSION,
  MAX_SCREENSHOT_PNG_BYTES,
  MAX_UI_IDENTIFIER_CODEPOINTS,
  MAX_UI_QUERY_CODEPOINTS,
  MAX_UI_TREE_DEPTH,
  MAX_UI_TREE_ELEMENTS,
  MAX_UI_TREE_VISITED,
  MAX_WAIT_DURATION_MS,
  MIN_WAIT_DURATION_MS,
  normalizeHotkeyVirtualKeys,
  normalizeSinglePressKey,
  normalizeWindowsSendKey,
  parseFocusProbeJson,
  parsePowerShellFocusProbeJson,
  parsePowerShellScreenshotJson,
  parsePowerShellSenseJson,
  parsePowerShellUiTreeJson,
  parsePowerShellWatchThumbJson,
  parsePowerShellWindowsJson,
  parseScreenshotJson,
  parseSenseJson,
  parseWatchThumbJson,
  parseWindowsJson,
  sanitizeUiQuery,
  sanitizeUiText,
  scrubUiSecretValue,
  UI_TREE_TIMEOUT_MS,
  waitWithAbortSignal,
}
export type {
  ParsedPowerShellScreenshot,
  ParsedScreenshotEnvelope,
  SomAnnotationElement,
}

/** Per-step extended dispatch options forwarded through single-hop `batch_act`. */
export interface BatchStepDispatchOptions {
  readonly elementToken?: string
  readonly snapshotId?: string
  readonly fromZoom?: boolean
}

/** Extended execution options supplied by {@link ObservationController} for element-token, zoom, and delivery routing. */
export interface ExtendedActionDispatchOptions {
  readonly deliveryMode?: 'background' | 'foreground'
  readonly elementToken?: string
  readonly snapshotId?: string
  readonly fromZoom?: boolean
  readonly multiMonitorConsented?: boolean
  readonly targetWindowHandle?: StableWindowHandle
  readonly stepDispatchOptions?: readonly BatchStepDispatchOptions[]
}

/** Zoom inspection request dispatched through the worker's `zoom` tool. */
export interface ZoomInspectionRequest {
  readonly target?: string
  readonly pid?: number
  readonly windowId?: string
  readonly x1: number
  readonly y1: number
  readonly x2: number
  readonly y2: number
  readonly sourceGeometry?: CaptureGeometry
}

/** Zoom inspection result carrying optional PNG bytes and zoom geometry. */
export interface ZoomInspectionResult {
  readonly zoomId: string
  readonly pid: number
  readonly windowId: string
  readonly screenshotPng?: Uint8Array
  readonly width?: number
  readonly height?: number
  readonly captureGeometry?: CaptureGeometry
  readonly text: string
}

/** Single-hop worker execution outcome for a validated `batch` control sequence. */
export interface BatchActionDispatchResult {
  readonly batchSucceeded: boolean
  readonly totalSteps: number
  readonly completedCount: number
  readonly completedSteps: readonly Readonly<Record<string, unknown>>[]
  readonly failedStep?: {
    readonly stepIndex: number
    readonly action: ObservationAtomicAction['kind']
    readonly code: ObservationErrorCode
    readonly error: string
  }
}

/** Worker-backed {@link ObservationBackend} extension surface consumed by `tools.ts` and `remote.ts`. */
export interface ExtendedObservationBackend extends ObservationBackend {
  readonly supportsZoom?: boolean
  performExtendedAction?:
    | ((
      action: ObservationAction,
      options: ExtendedActionDispatchOptions,
      signal: AbortSignal,
    ) => Promise<Readonly<Record<string, ObservationActionScalar>>>)
    | undefined
  performBatchAction?:
    | ((
      steps: readonly ObservationAtomicAction[],
      options: ExtendedActionDispatchOptions,
      signal: AbortSignal,
    ) => Promise<BatchActionDispatchResult>)
    | undefined
  hibernate?(): void
  verifyState?(
    input: {
      readonly pid: number
      readonly windowId: string
      readonly expect: readonly Readonly<Record<string, unknown>>[]
      readonly timeoutMs?: number
      readonly stableSamples?: number
      readonly includeScreenshot?: boolean
    },
    signal: AbortSignal,
  ): Promise<CuaWorkerVerifyStateResult>
  zoomRegion?(
    request: ZoomInspectionRequest,
    signal: AbortSignal,
  ): Promise<ZoomInspectionResult>
  bringToFront?:
    | ((
      window: { readonly pid: number; readonly windowId: string },
      signal: AbortSignal,
    ) => Promise<boolean>)
    | undefined
  releaseModifiers?(signal?: AbortSignal): Promise<{ readonly released: boolean; readonly releasedAt: number }>
  browserTool?(
    toolName: string,
    args: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ): Promise<{ readonly text: string; readonly rawJson: string; readonly isError: boolean; readonly parsed?: unknown }>
  workerHealth?(probeDriver?: boolean, signal?: AbortSignal): Promise<CuaWorkerHealth>
}

const ASCII_WORD_CHAR = /^[A-Za-z0-9]$/u
const PASSWORD_ROLE_RE = /password|securetext/iu
const PASSWORD_LABEL_RE = /password|passcode|pin|密码|口令|密钥/iu

function scrubActionReceipt(
  receipt: Readonly<Record<string, ObservationActionScalar>>,
): Readonly<Record<string, ObservationActionScalar>> {
  const sanitized: Record<string, ObservationActionScalar> = {}
  for (const [key, value] of Object.entries(receipt)) {
    sanitized[key] = typeof value === 'string' ? scrubUiSecretValue(value) : value
  }
  return sanitized
}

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

function isFullExePath(value: string): boolean {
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
      const expectedProcess = normalizeProcessKey(selector.processName)
      return windows.filter(win => normalizeProcessKey(win.processName) === expectedProcess)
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
      const needleProcess = normalizeProcessKey(needle)
      const exactMatches = windows.filter(
        win =>
          String(win.id) === needle
          || normalizeProcessKey(win.processName) === needleProcess
          || collapseTargetWhitespace(win.title).toLowerCase() === needle,
      )
      if (exactMatches.length > 0) {
        return exactMatches
      }
      return windows.filter(
        win =>
          matchesTokenBoundary(collapseTargetWhitespace(win.title).toLowerCase(), needle)
          || matchesTokenBoundary(normalizeProcessKey(win.processName), needleProcess),
      )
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

function mapSerializedWindowToObserved(win: SerializedCuaWindow): ObservedWindow {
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

function resolveForegroundWindow(windows: readonly ObservedWindow[]): ObservedWindow | undefined {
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

function mapSerializedElementsToUiTree(
  state: SerializedCuaWindowState,
  fallbackWindow: ObservedWindow | undefined,
  elapsedMs: number,
  uiQuery?: string,
): UiTreeSnapshot {
  const rawElements = state.elements ?? []
  const allElements: UiElementNode[] = []
  for (const item of rawElements) {
    const frame = item.frame
    if (frame === undefined || frame.width < 2 || frame.height < 2) continue
    const x = Math.round(frame.x)
    const y = Math.round(frame.y)
    const w = Math.round(frame.width)
    const h = Math.round(frame.height)
    const role = sanitizeUiText(item.role, 64).toLowerCase() || 'control'
    const name = item.label !== undefined
      ? sanitizeUiText(scrubUiSecretValue(item.label), MAX_UI_IDENTIFIER_CODEPOINTS)
      : ''
    const rawAutomationId = item.automationId ?? item.automation_id
    const automationId = rawAutomationId !== undefined
      ? sanitizeUiText(scrubUiSecretValue(rawAutomationId), MAX_UI_IDENTIFIER_CODEPOINTS)
      : undefined
    const isPassword = item.isPassword === true
      || PASSWORD_ROLE_RE.test(role)
      || PASSWORD_LABEL_RE.test(item.label ?? '')
    const value = !isPassword && item.value !== undefined
      ? sanitizeUiText(scrubUiSecretValue(item.value), MAX_UI_IDENTIFIER_CODEPOINTS)
      : undefined
    allElements.push({
      id: `e${String(allElements.length + 1)}`,
      role,
      name,
      ...(automationId !== undefined && automationId.length > 0 ? { automationId } : {}),
      ...(value !== undefined && value.length > 0 ? { value } : {}),
      ...(item.actions !== undefined && item.actions.length > 0 ? { patterns: item.actions } : {}),
      bounds: { x, y, w, h },
      center: { x: x + Math.floor(w / 2), y: y + Math.floor(h / 2) },
      enabled: item.enabled !== false,
      ...(isPassword ? { isPassword: true } : {}),
      ...(item.elementToken === undefined ? {} : { elementToken: item.elementToken }),
      ...(state.snapshotId === undefined ? {} : { snapshotId: state.snapshotId }),
      depth: item.depth,
      ...(item.inWebContent === undefined ? {} : { inWebContent: item.inWebContent }),
    })
  }
  return buildFilteredUiTree(
    allElements,
    {
      windowTitle: sanitizeUiText(scrubUiSecretValue(state.windowTitle ?? fallbackWindow?.title ?? ''), 160),
      processName: sanitizeUiText(state.appName ?? fallbackWindow?.processName ?? '', 80),
      pid: state.pid,
      windowId: state.windowId,
      ...(state.snapshotId === undefined ? {} : { snapshotId: state.snapshotId }),
      coordinateSpace: 'screen',
      truncated: state.truncated === true,
      visitedCount: rawElements.length,
      elapsedMs,
      ...(state.truncationReason === undefined ? {} : { omittedReason: state.truncationReason }),
    },
    uiQuery,
  )
}

function decodeSerializedScreenshot(
  state: SerializedCuaWindowState,
  effectiveMaxDimension: number,
): ParsedScreenshotEnvelope {
  const firstImage = state.images[0]
  if (firstImage === undefined || firstImage.dataBase64.trim().length === 0) {
    return { ok: false, reason: '当前桌面会话未返回图像帧' }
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
  if (parsed.ok && parsed.geometry !== undefined) {
    const hwndNum = Number(state.windowId)
    const geometry: CaptureGeometry = {
      ...parsed.geometry,
      ...(Number.isSafeInteger(hwndNum) && hwndNum !== 0 ? { hwnd: hwndNum } : {}),
    }
    return { ...parsed, geometry }
  }
  return parsed
}

function readPngDimensions(base64Data: string): { readonly width: number; readonly height: number } | undefined {
  try {
    const clean = base64Data.replace(/\s+/gu, '')
    if (clean.length < 32) return undefined
    const header = Buffer.from(clean.slice(0, 44), 'base64')
    if (
      header.byteLength < 24
      || header[0] !== 0x89
      || header[1] !== 0x50
      || header[2] !== 0x4e
      || header[3] !== 0x47
    ) {
      return undefined
    }
    const width = header.readUInt32BE(16)
    const height = header.readUInt32BE(20)
    if (width >= 1 && height >= 1) {
      return { width, height }
    }
    return undefined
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
    explicitLeft !== undefined
    && explicitTop !== undefined
    && explicitWidth !== undefined
    && explicitWidth >= 1
    && explicitHeight !== undefined
    && explicitHeight >= 1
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
    const clampedMinX = Math.max(0, Math.min(sourceGeometry.outputWidth, minX))
    const clampedMaxX = Math.max(clampedMinX, Math.min(sourceGeometry.outputWidth, maxX))
    const clampedMinY = Math.max(0, Math.min(sourceGeometry.outputHeight, minY))
    const clampedMaxY = Math.max(clampedMinY, Math.min(sourceGeometry.outputHeight, maxY))
    const scaleX = sourceGeometry.cropWidth / sourceGeometry.outputWidth
    const scaleY = sourceGeometry.cropHeight / sourceGeometry.outputHeight
    const srcLeft = Math.round(sourceGeometry.captureLeft)
    const srcTop = Math.round(sourceGeometry.captureTop)
    const srcRight = srcLeft + Math.max(1, Math.round(sourceGeometry.cropWidth))
    const srcBottom = srcTop + Math.max(1, Math.round(sourceGeometry.cropHeight))
    captureLeft = Math.min(
      srcRight - 1,
      Math.max(srcLeft, Math.round(sourceGeometry.captureLeft + clampedMinX * scaleX)),
    )
    captureTop = Math.min(
      srcBottom - 1,
      Math.max(srcTop, Math.round(sourceGeometry.captureTop + clampedMinY * scaleY)),
    )
    const rightScreen = Math.min(
      srcRight,
      Math.max(captureLeft + 1, Math.round(sourceGeometry.captureLeft + clampedMaxX * scaleX)),
    )
    const bottomScreen = Math.min(
      srcBottom,
      Math.max(captureTop + 1, Math.round(sourceGeometry.captureTop + clampedMaxY * scaleY)),
    )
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

/** Short-lived cache of OS-verified windows to skip redundant `list_windows` calls on fresh handles. */
export interface VerifiedWindowCache {
  recordAll(windows: readonly ObservedWindow[]): void
  recordOne(window: ObservedWindow): void
  lookupHandle(handle: StableWindowHandle): ObservedWindow | undefined
  invalidate(windowId: string): void
  clear(): void
}

const DEFAULT_VERIFIED_WINDOW_TTL_MS = 10_000
const MAX_VERIFIED_WINDOW_CACHE_SIZE = 200

/**
 * Create a bounded short-TTL cache storing windows already verified by `list_windows` or `get_window_state`.
 * @param ttlMs - Maximum cache age in milliseconds (default 10000ms).
 * @param now - Clock source (defaults to `Date.now`).
 * @returns {@link VerifiedWindowCache} instance.
 */
export function createVerifiedWindowCache(
  ttlMs: number = DEFAULT_VERIFIED_WINDOW_TTL_MS,
  now: () => number = Date.now,
): VerifiedWindowCache {
  const entries = new Map<string, { readonly window: ObservedWindow; readonly verifiedAt: number }>()
  const upsert = (win: ObservedWindow, timestamp: number): void => {
    if (win.windowId === undefined || win.windowId.length === 0) return
    const existing = entries.get(win.windowId)
    const preservedExePath =
      (win.exePath === undefined || win.exePath.length === 0)
      && existing !== undefined
      && existing.window.id === win.id
      && existing.window.exePath !== undefined
      && existing.window.exePath.length > 0
        ? existing.window.exePath
        : win.exePath
    const merged: ObservedWindow = preservedExePath === win.exePath
      ? win
      : { ...win, ...(preservedExePath === undefined ? {} : { exePath: preservedExePath }) }
    entries.delete(win.windowId)
    entries.set(win.windowId, { window: merged, verifiedAt: timestamp })
    while (entries.size > MAX_VERIFIED_WINDOW_CACHE_SIZE) {
      const oldest = entries.keys().next().value
      if (oldest === undefined) break
      entries.delete(oldest)
    }
  }
  return {
    recordAll(windows) {
      const ts = now()
      const seen = new Set<string>()
      for (const win of windows) {
        if (win.windowId !== undefined && win.windowId.length > 0) {
          seen.add(win.windowId)
          upsert(win, ts)
        }
      }
      for (const key of entries.keys()) {
        if (!seen.has(key)) entries.delete(key)
      }
    },
    recordOne(window) {
      upsert(window, now())
    },
    lookupHandle(handle) {
      const hit = entries.get(handle.windowId)
      if (hit === undefined) return undefined
      if (now() - hit.verifiedAt > ttlMs) {
        entries.delete(handle.windowId)
        return undefined
      }
      if (hit.window.id !== handle.pid) return undefined
      if (!matchesStableExePath(hit.window.exePath, handle.exePath, hit.window.processName)) {
        return undefined
      }
      return hit.window
    },
    invalidate(windowId) {
      entries.delete(windowId)
    },
    clear() {
      entries.clear()
    },
  }
}

/**
 * Resolve a target window for control dispatch using a fresh {@link VerifiedWindowCache} entry when
 * `expectedHandle` is present, falling back to a full OS window enumeration when uncached or mismatched.
 * @param options - Target selector, optional cached handle, window enumeration callback, and error copy.
 * @returns Resolved target window and whether the verified handle cache satisfied the lookup.
 */
export async function resolveControlTargetWindow(options: {
  readonly rawTarget: string
  readonly expectedHandle: StableWindowHandle | undefined
  readonly cache: VerifiedWindowCache
  readonly readWindows: () => Promise<readonly ObservedWindow[]>
  readonly resolveFallbackForeground: (windows: readonly ObservedWindow[]) => ObservedWindow | undefined
  readonly notFoundMessage: string
}): Promise<{ readonly targetWindow: ObservedWindow; readonly usedCache: boolean }> {
  if (options.expectedHandle !== undefined) {
    const cached = options.cache.lookupHandle(options.expectedHandle)
    if (cached !== undefined) {
      return { targetWindow: cached, usedCache: true }
    }
    const allWindows = await options.readWindows()
    const expected = options.expectedHandle
    const matched = allWindows.find(
      win =>
        win.windowId === expected.windowId
        && win.id === expected.pid
        && matchesStableExePath(win.exePath, expected.exePath, win.processName),
    )
    if (matched === undefined) {
      throw new ObservationError('INVALID_TARGET', 'observation: 目标窗口句柄已失效或进程身份不匹配（窗口已关闭或 PID 已复用）')
    }
    return { targetWindow: matched, usedCache: false }
  }
  const allWindows = await options.readWindows()
  const resolvedTarget = parseWindowTargetSelector(options.rawTarget).label
  const targetWindow = options.resolveFallbackForeground(filterTargetWindows(allWindows, resolvedTarget))
  if (targetWindow === undefined) {
    throw new ObservationError('INVALID_TARGET', options.notFoundMessage)
  }
  return { targetWindow, usedCache: false }
}

const PNG_SIGNATURE = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    }
    table[n] = c >>> 0
  }
  return table
})()

function crc32(typeBytes: Uint8Array, data: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < typeBytes.byteLength; i += 1) {
    c = (CRC32_TABLE[(c ^ (typeBytes[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8)
  }
  for (let i = 0; i < data.byteLength; i += 1) {
    c = (CRC32_TABLE[(c ^ (data[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function makePngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, 'ascii')
  const out = Buffer.allocUnsafe(12 + data.byteLength)
  out.writeUInt32BE(data.byteLength, 0)
  typeBytes.copy(out, 4)
  if (data.byteLength > 0) {
    Buffer.from(data.buffer, data.byteOffset, data.byteLength).copy(out, 8)
  }
  out.writeUInt32BE(crc32(typeBytes, data), 8 + data.byteLength)
  return out
}

function prepareBgra32PngInputs(
  bgra: Uint8Array,
  width: number,
  height: number,
): { readonly scanlines: Buffer; readonly ihdr: Buffer } {
  const w = Math.max(1, Math.trunc(width))
  const h = Math.max(1, Math.trunc(height))
  const rowStride = 1 + w * 4
  const scanlines = Buffer.allocUnsafe(h * rowStride)
  for (let y = 0; y < h; y += 1) {
    const dstRow = y * rowStride
    scanlines[dstRow] = 0
    for (let x = 0; x < w; x += 1) {
      const src = (y * w + x) * 4
      const dst = dstRow + 1 + x * 4
      scanlines[dst] = bgra[src + 2] ?? 0
      scanlines[dst + 1] = bgra[src + 1] ?? 0
      scanlines[dst + 2] = bgra[src] ?? 0
      scanlines[dst + 3] = 255
    }
  }
  const ihdr = Buffer.allocUnsafe(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  return { scanlines, ihdr }
}

function assembleRgbaPng(ihdr: Buffer, compressed: Buffer): Uint8Array {
  return new Uint8Array(
    Buffer.concat([
      PNG_SIGNATURE,
      makePngChunk('IHDR', ihdr),
      makePngChunk('IDAT', compressed),
      makePngChunk('IEND', Buffer.alloc(0)),
    ]),
  )
}

/**
 * Encode raw 32-bit BGRA pixels (with zeroed/opaque alpha) into an uncompressed-filter RGBA PNG buffer.
 * @param bgra - Row-major top-down BGRA pixel buffer (`>= width * height * 4` bytes).
 * @param width - Pixel width (`>= 1`).
 * @param height - Pixel height (`>= 1`).
 * @returns Encoded PNG bytes.
 */
export function encodeBgra32ToPng(bgra: Uint8Array, width: number, height: number): Uint8Array {
  const { scanlines, ihdr } = prepareBgra32PngInputs(bgra, width, height)
  const compressed = deflateSync(scanlines, { level: 1 })
  return assembleRgbaPng(ihdr, compressed)
}

/**
 * Asynchronous variant of {@link encodeBgra32ToPng} offloading zlib deflate to libuv so
 * watch-thumbnail PNG encoding never stalls the Host event loop.
 * @param bgra - Raw BGRA pixel buffer (4 bytes per pixel).
 * @param width - Image width in pixels.
 * @param height - Image height in pixels.
 * @returns Encoded RGBA PNG bytes.
 */
export async function encodeBgra32ToPngAsync(bgra: Uint8Array, width: number, height: number): Promise<Uint8Array> {
  const { scanlines, ihdr } = prepareBgra32PngInputs(bgra, width, height)
  const compressed = await deflateAsync(scanlines, { level: 1 })
  return assembleRgbaPng(ihdr, compressed)
}

/** Raw color/luma watch thumbnail frame returned by OS screen probes before optional PNG encoding. */
export interface CapturedWatchThumbData {
  readonly target: string
  readonly luma64x36: Uint8Array
  readonly bgra?: Uint8Array
  readonly width?: number
  readonly height?: number
  readonly pngBytes?: Uint8Array
}

/**
 * Wrap a raw watch thumbnail sampler with a short-TTL frame cache so a subsequent
 * `{ includeFrame: true }` follow-up after MAD trigger encodes PNG from cached pixels
 * without performing a second OS/GDI screen capture.
 * @param captureRaw - Raw thumbnail pixel/luma capture callback.
 * @param options - Optional clock function and cache TTL override in milliseconds.
 * @returns Cached thumbnail sampler returning luma and optional PNG bytes.
 */
export function createCachedWatchThumbSampler(
  captureRaw: () => CapturedWatchThumbData | null,
  options?: { readonly now?: () => number; readonly ttlMs?: number },
): (request?: { readonly includeFrame?: boolean }) => RawWatchThumbnailSample | null {
  const now = options?.now ?? Date.now
  const ttlMs = options?.ttlMs ?? 250
  let cached: {
    readonly capturedAt: number
    readonly target: string
    readonly luma64x36: Uint8Array
    readonly bgra?: Uint8Array
    readonly width: number
    readonly height: number
    pngBytes?: Uint8Array
  } | undefined

  return (request?: { readonly includeFrame?: boolean }): RawWatchThumbnailSample | null => {
    const wantFrame = request?.includeFrame === true
    const currentNow = now()
    if (wantFrame && cached !== undefined && currentNow - cached.capturedAt <= ttlMs) {
      if (cached.pngBytes === undefined && cached.bgra !== undefined) {
        cached.pngBytes = encodeBgra32ToPng(cached.bgra, cached.width, cached.height)
      }
      if (cached.pngBytes !== undefined && cached.pngBytes.byteLength > 0) {
        return {
          target: cached.target,
          luma64x36: cached.luma64x36,
          pngBytes: cached.pngBytes,
          width: cached.width,
          height: cached.height,
        }
      }
    }

    const raw = captureRaw()
    if (raw === null) return null
    const width = raw.width ?? 64
    const height = raw.height ?? 36
    let pngBytes = raw.pngBytes
    if (wantFrame && (pngBytes === undefined || pngBytes.byteLength === 0) && raw.bgra !== undefined) {
      pngBytes = encodeBgra32ToPng(raw.bgra, width, height)
    }
    cached = {
      capturedAt: currentNow,
      target: raw.target,
      luma64x36: raw.luma64x36,
      ...(raw.bgra === undefined ? {} : { bgra: raw.bgra }),
      width,
      height,
      ...(pngBytes === undefined ? {} : { pngBytes }),
    }
    if (wantFrame && pngBytes !== undefined && pngBytes.byteLength > 0) {
      return {
        target: raw.target,
        luma64x36: raw.luma64x36,
        pngBytes,
        width,
        height,
      }
    }
    return { target: raw.target, luma64x36: raw.luma64x36 }
  }
}

/**
 * Asynchronous variant of {@link createCachedWatchThumbSampler} encoding cached/captured
 * BGRA frames via libuv `deflate` instead of blocking the event loop with `deflateSync`.
 * @param captureRaw - Raw thumbnail pixel/luma capture callback.
 * @param options - Optional clock function and cache TTL override in milliseconds.
 * @returns Asynchronous cached thumbnail sampler returning luma and optional PNG bytes.
 */
export function createCachedWatchThumbSamplerAsync(
  captureRaw: () => CapturedWatchThumbData | null,
  options?: { readonly now?: () => number; readonly ttlMs?: number },
): (request?: { readonly includeFrame?: boolean }) => Promise<RawWatchThumbnailSample | null> {
  const now = options?.now ?? Date.now
  const ttlMs = options?.ttlMs ?? 250
  let cached: {
    readonly capturedAt: number
    readonly target: string
    readonly luma64x36: Uint8Array
    readonly bgra?: Uint8Array
    readonly width: number
    readonly height: number
    pngBytes?: Uint8Array
  } | undefined

  return async (request?: { readonly includeFrame?: boolean }): Promise<RawWatchThumbnailSample | null> => {
    const wantFrame = request?.includeFrame === true
    const currentNow = now()
    if (wantFrame && cached !== undefined && currentNow - cached.capturedAt <= ttlMs) {
      if (cached.pngBytes === undefined && cached.bgra !== undefined) {
        cached.pngBytes = await encodeBgra32ToPngAsync(cached.bgra, cached.width, cached.height)
      }
      if (cached.pngBytes !== undefined && cached.pngBytes.byteLength > 0) {
        return {
          target: cached.target,
          luma64x36: cached.luma64x36,
          pngBytes: cached.pngBytes,
          width: cached.width,
          height: cached.height,
        }
      }
    }

    const raw = captureRaw()
    if (raw === null) return null
    const width = raw.width ?? 64
    const height = raw.height ?? 36
    let pngBytes = raw.pngBytes
    if (wantFrame && (pngBytes === undefined || pngBytes.byteLength === 0) && raw.bgra !== undefined) {
      pngBytes = await encodeBgra32ToPngAsync(raw.bgra, width, height)
    }
    cached = {
      capturedAt: currentNow,
      target: raw.target,
      luma64x36: raw.luma64x36,
      ...(raw.bgra === undefined ? {} : { bgra: raw.bgra }),
      width,
      height,
      ...(pngBytes === undefined ? {} : { pngBytes }),
    }
    if (wantFrame && pngBytes !== undefined && pngBytes.byteLength > 0) {
      return {
        target: raw.target,
        luma64x36: raw.luma64x36,
        pngBytes,
        width,
        height,
      }
    }
    return { target: raw.target, luma64x36: raw.luma64x36 }
  }
}

interface Win32NativeProbes {
  readonly senseForeground: () => RawForegroundSenseSample | null
  readonly probeFocusedElement: () => FocusedElementProbe | null
  readonly sampleWatchThumbnail: (request?: { readonly includeFrame?: boolean }) => Promise<RawWatchThumbnailSample | null>
}

let cachedWin32NativeProbes: Win32NativeProbes | null | undefined

function utf16ArrayToString(buf: Uint16Array): string {
  const zeroIdx = buf.indexOf(0)
  const slice = zeroIdx >= 0 ? buf.subarray(0, zeroIdx) : buf
  return Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength).toString('utf16le').trim()
}

function loadWin32NativeProbes(): Win32NativeProbes | null {
  if (cachedWin32NativeProbes !== undefined) return cachedWin32NativeProbes
  if (process.platform !== 'win32') {
    cachedWin32NativeProbes = null
    return null
  }
  try {
    const koffi = loadWin32KoffiModule()
    if (koffi === null || typeof koffi.struct !== 'function') {
      cachedWin32NativeProbes = null
      return null
    }
    koffi.struct('AVENLO_LASTINPUTINFO', { cbSize: 'uint32', dwTime: 'uint32' })
    koffi.struct('AVENLO_RECT', { left: 'int32', top: 'int32', right: 'int32', bottom: 'int32' })
    koffi.struct('AVENLO_GUITHREADINFO', {
      cbSize: 'uint32',
      flags: 'uint32',
      hwndActive: 'void*',
      hwndFocus: 'void*',
      hwndCapture: 'void*',
      hwndMenuOwner: 'void*',
      hwndMoveSize: 'void*',
      hwndCaret: 'void*',
      rcCaret: 'AVENLO_RECT',
    })
    koffi.struct('AVENLO_BITMAPINFOHEADER', {
      biSize: 'uint32',
      biWidth: 'int32',
      biHeight: 'int32',
      biPlanes: 'uint16',
      biBitCount: 'uint16',
      biCompression: 'uint32',
      biSizeImage: 'uint32',
      biXPelsPerMeter: 'int32',
      biYPelsPerMeter: 'int32',
      biClrUsed: 'uint32',
      biClrImportant: 'uint32',
    })

    const user32 = koffi.load('user32.dll')
    const kernel32 = koffi.load('kernel32.dll')
    const shell32 = koffi.load('shell32.dll')
    const gdi32 = koffi.load('gdi32.dll')

    const getForegroundWindow = user32.func('GetForegroundWindow', 'void*', [])
    const getWindowThreadProcessId = user32.func('GetWindowThreadProcessId', 'uint32', ['void*', '_Out_ uint32*'])
    const getWindowTextW = user32.func('GetWindowTextW', 'int', ['void*', '_Out_ uint16*', 'int'])
    const getClassNameW = user32.func('GetClassNameW', 'int', ['void*', '_Out_ uint16*', 'int'])
    const getWindowLongW = user32.func('GetWindowLongW', 'int32', ['void*', 'int'])
    const getWindowDisplayAffinity = user32.func('GetWindowDisplayAffinity', 'int', ['void*', '_Out_ uint32*'])
    const getLastInputInfo = user32.func('GetLastInputInfo', 'int', ['_Inout_ AVENLO_LASTINPUTINFO*'])
    const getGuiThreadInfo = user32.func('GetGUIThreadInfo', 'int', ['uint32', '_Inout_ AVENLO_GUITHREADINFO*'])
    const getSystemMetrics = user32.func('GetSystemMetrics', 'int', ['int'])
    const getDC = user32.func('GetDC', 'void*', ['void*'])
    const releaseDC = user32.func('ReleaseDC', 'int', ['void*', 'void*'])

    const getTickCount = kernel32.func('GetTickCount', 'uint32', [])
    const openProcess = kernel32.func('OpenProcess', 'void*', ['uint32', 'int', 'uint32'])
    const closeHandle = kernel32.func('CloseHandle', 'int', ['void*'])
    const queryFullProcessImageNameW = kernel32.func(
      'QueryFullProcessImageNameW',
      'int',
      ['void*', 'uint32', '_Out_ uint16*', '_Inout_ uint32*'],
    )
    const shQueryUserNotificationState = shell32.func('SHQueryUserNotificationState', 'int32', ['_Out_ int32*'])

    const createCompatibleDC = gdi32.func('CreateCompatibleDC', 'void*', ['void*'])
    const deleteDC = gdi32.func('DeleteDC', 'int', ['void*'])
    const createCompatibleBitmap = gdi32.func('CreateCompatibleBitmap', 'void*', ['void*', 'int', 'int'])
    const selectObject = gdi32.func('SelectObject', 'void*', ['void*', 'void*'])
    const deleteObject = gdi32.func('DeleteObject', 'int', ['void*'])
    const setStretchBltMode = gdi32.func('SetStretchBltMode', 'int', ['void*', 'int'])
    const stretchBlt = gdi32.func(
      'StretchBlt',
      'int',
      ['void*', 'int', 'int', 'int', 'int', 'void*', 'int', 'int', 'int', 'int', 'uint32'],
    )
    const getDIBits = gdi32.func(
      'GetDIBits',
      'int',
      ['void*', 'void*', 'uint32', 'uint32', '_Out_ uint8*', '_Inout_ AVENLO_BITMAPINFOHEADER*', 'uint32'],
    )

    const readWindowTitle = (hwnd: unknown): string => {
      if (!hwnd) return ''
      const buf = new Uint16Array(256)
      const len = Number(getWindowTextW(hwnd, buf, 256))
      if (!Number.isFinite(len) || len <= 0) return ''
      return sanitizeUiText(scrubUiSecretValue(utf16ArrayToString(buf.subarray(0, len))), 160)
    }

    const readProcessBasename = (pid: number): string => {
      if (pid <= 0) return ''
      const proc = openProcess(0x1000, 0, pid)
      if (!proc) return ''
      try {
        const pathBuf = new Uint16Array(512)
        const sizeOut: [number] = [512]
        if (!queryFullProcessImageNameW(proc, 0, pathBuf, sizeOut)) return ''
        const full = utf16ArrayToString(pathBuf.subarray(0, sizeOut[0]))
        const slashIdx = Math.max(full.lastIndexOf('\\'), full.lastIndexOf('/'))
        const base = slashIdx >= 0 ? full.slice(slashIdx + 1) : full
        return sanitizeUiText(base.replace(/\.exe$/iu, ''), 80)
      } finally {
        closeHandle(proc)
      }
    }

    const senseForeground = (): RawForegroundSenseSample | null => {
      try {
        const hwnd = getForegroundWindow()
        const pidOut: [number] = [0]
        if (hwnd) {
          getWindowThreadProcessId(hwnd, pidOut)
        }
        const pid = pidOut[0]
        const title = hwnd ? readWindowTitle(hwnd) : ''
        const processName = readProcessBasename(pid)
        const affOut: [number] = [0]
        if (hwnd) {
          getWindowDisplayAffinity(hwnd, affOut)
        }
        const lii = { cbSize: 8, dwTime: 0 }
        let idleMs = 0
        if (getLastInputInfo(lii)) {
          const tick = Number(getTickCount())
          idleMs = Math.max(0, (tick - lii.dwTime) >>> 0)
        }
        const notifOut: [number] = [1]
        shQueryUserNotificationState(notifOut)
        return {
          pid,
          processName,
          title,
          idleMs,
          displayAffinity: affOut[0],
          notificationState: notifOut[0],
        }
      } catch {
        return null
      }
    }

    const probeFocusedElement = (): FocusedElementProbe | null => {
      try {
        const hwnd = getForegroundWindow()
        if (!hwnd) return null
        const activeWindow = readWindowTitle(hwnd)
        const pidOut: [number] = [0]
        const tid = Number(getWindowThreadProcessId(hwnd, pidOut))
        let focusedElement = ''
        if (tid > 0) {
          const gti: {
            cbSize: number
            flags: number
            hwndActive: unknown
            hwndFocus: unknown
            hwndCapture: unknown
            hwndMenuOwner: unknown
            hwndMoveSize: unknown
            hwndCaret: unknown
            rcCaret: { left: number; top: number; right: number; bottom: number }
          } = {
            cbSize: 72,
            flags: 0,
            hwndActive: null,
            hwndFocus: null,
            hwndCapture: null,
            hwndMenuOwner: null,
            hwndMoveSize: null,
            hwndCaret: null,
            rcCaret: { left: 0, top: 0, right: 0, bottom: 0 },
          }
          if (getGuiThreadInfo(tid, gti) && gti.hwndFocus) {
            const focusHwnd = gti.hwndFocus
            const style = Number(getWindowLongW(focusHwnd, -16))
            const isPasswordStyle = (style & 0x0020) !== 0
            const clsBuf = new Uint16Array(64)
            const clsLen = Number(getClassNameW(focusHwnd, clsBuf, 64))
            const clsName = clsLen > 0 ? utf16ArrayToString(clsBuf.subarray(0, clsLen)) : ''
            const txt = isPasswordStyle ? '' : readWindowTitle(focusHwnd)
            focusedElement = sanitizeUiText(
              txt.length > 0 ? `${clsName || 'control'}:${txt}` : clsName,
              160,
            )
          }
        }
        if (activeWindow.length === 0 && focusedElement.length === 0) return null
        return {
          ...(activeWindow.length > 0 ? { activeWindow } : {}),
          ...(focusedElement.length > 0 ? { focusedElement } : {}),
        }
      } catch {
        return null
      }
    }

    const sampleWatchThumbnail = createCachedWatchThumbSamplerAsync((): CapturedWatchThumbData | null => {
      try {
        const screenW = Number(getSystemMetrics(78)) || Number(getSystemMetrics(0))
        const screenH = Number(getSystemMetrics(79)) || Number(getSystemMetrics(1))
        const originX = Number(getSystemMetrics(76)) || 0
        const originY = Number(getSystemMetrics(77)) || 0
        if (screenW < 1 || screenH < 1) return null
        const screenDc = getDC(null)
        if (!screenDc) return null
        const memDc = createCompatibleDC(screenDc)
        const bmp = memDc ? createCompatibleBitmap(screenDc, 64, 36) : null
        try {
          if (!memDc || !bmp) return null
          const oldBmp = selectObject(memDc, bmp)
          setStretchBltMode(memDc, 3)
          const ok = stretchBlt(memDc, 0, 0, 64, 36, screenDc, originX, originY, screenW, screenH, 0x00cc0020)
          selectObject(memDc, oldBmp)
          if (!ok) return null
          const bgra = new Uint8Array(64 * 36 * 4)
          const bmi = {
            biSize: 40,
            biWidth: 64,
            biHeight: -36,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: 0,
            biSizeImage: 0,
            biXPelsPerMeter: 0,
            biYPelsPerMeter: 0,
            biClrUsed: 0,
            biClrImportant: 0,
          }
          const lines = Number(getDIBits(memDc, bmp, 0, 36, bgra, bmi, 0))
          if (lines !== 36) return null
          const luma64x36 = new Uint8Array(64 * 36)
          for (let i = 0; i < 64 * 36; i += 1) {
            const p = i * 4
            const b = bgra[p] ?? 0
            const g = bgra[p + 1] ?? 0
            const r = bgra[p + 2] ?? 0
            luma64x36[i] = Math.round(0.299 * r + 0.587 * g + 0.114 * b)
          }
          return { target: 'screen', luma64x36, bgra, width: 64, height: 36 }
        } finally {
          if (bmp) deleteObject(bmp)
          if (memDc) deleteDC(memDc)
          releaseDC(null, screenDc)
        }
      } catch {
        return null
      }
    })

    cachedWin32NativeProbes = { senseForeground, probeFocusedElement, sampleWatchThumbnail }
    return cachedWin32NativeProbes
  } catch {
    cachedWin32NativeProbes = null
    return null
  }
}

/** Options accepted by {@link createLocalObservationBackend} plus optional worker overrides. */
export interface CreateLocalObservationBackendOptions extends LocalObservationBackendOptions {
  /** Optional custom `CuaWorkerClient` instance (for tests). */
  readonly workerClient?: CuaWorkerClient
  /** Optional worker spawn options (for tests). */
  readonly workerOptions?: Omit<CuaWorkerClientOptions, 'loadCuaDriver' | 'idleTimeoutMs'>
}

/**
 * Create the local observation backend routed through the persistent isolated `@trycua/cua-driver@0.28.0`
 * worker (`backend-cua-worker.ts`), preserving strict target confinement, `StableWindowHandle` matching,
 * background-first delivery (`ActionEscalation` on refusal), and RAM-only captures.
 * @param options - Platform, limits, and optional delegate/worker/loader overrides.
 * @returns Configured {@link ExtendedObservationBackend}.
 */
export function createLocalObservationBackend(
  options: CreateLocalObservationBackendOptions = {},
): ExtendedObservationBackend {
  const platform = options.platform ?? process.platform
  const windowListLimit = Math.min(100, Math.max(1, Math.trunc(options.windowListLimit ?? DEFAULT_WINDOW_LIMIT)))
  const maxScreenshotDimension = Math.min(
    MAX_SCREENSHOT_DIMENSION,
    Math.max(64, Math.trunc(options.maxScreenshotDimension ?? MAX_SCREENSHOT_DIMENSION)),
  )
  const delegate = options.delegate
  const ownsWorker = options.workerClient === undefined
  let workerClient: CuaWorkerClient | undefined = options.workerClient
  const verifiedWindows = createVerifiedWindowCache()
  const lastGeometryByWindowKey = new Map<string, CaptureGeometry>()

  const recordWindowGeometry = (pid: number, windowId: string | undefined, geometry: CaptureGeometry | undefined): void => {
    if (geometry === undefined || windowId === undefined || windowId.length === 0) return
    const key = `${String(pid)}:${windowId}`
    lastGeometryByWindowKey.delete(key)
    lastGeometryByWindowKey.set(key, geometry)
    while (lastGeometryByWindowKey.size > 64) {
      const oldest = lastGeometryByWindowKey.keys().next().value
      if (oldest === undefined) break
      lastGeometryByWindowKey.delete(oldest)
    }
  }

  const ensureWorker = (): CuaWorkerClient => {
    if (workerClient === undefined) {
      workerClient = new CuaWorkerClient({
        ...options.workerOptions,
        ...(options.loadCuaDriver === undefined ? {} : { loadCuaDriver: options.loadCuaDriver }),
        ...(options.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: options.idleTimeoutMs }),
      })
    }
    return workerClient
  }

  const readWindows = async (signal: AbortSignal, includeExePath = false): Promise<readonly ObservedWindow[]> => {
    if (signal.aborted) throw toAbortedObservationError(signal.reason)
    if (delegate !== undefined) {
      return delegate.listWindows(signal)
    }
    if (platform !== 'win32') {
      return []
    }
    const client = ensureWorker()
    const out = await client.listWindows({ onScreenOnly: true, ...(includeExePath ? { includeExePath: true } : {}) }, signal)
    assertSignalNotAborted(signal)
    const windows = out.windows
      .filter(win => win.title.trim().length > 0)
      .slice(0, windowListLimit)
      .map(mapSerializedWindowToObserved)
    verifiedWindows.recordAll(windows)
    return windows
  }

  const inspectScreen = async (
    request: ScreenInspectionRequest,
    signal: AbortSignal,
  ): Promise<ScreenInspectionResult> => {
    if (signal.aborted) throw toAbortedObservationError(signal.reason)
    if (delegate !== undefined) {
      return delegate.inspectScreen(request, signal)
    }
    const rawTarget = collapseTargetWhitespace(request.target ?? '')
    const uiQuery = sanitizeUiQuery(request.uiQuery)
    const screen = parseScreenScope(rawTarget)
    const resolvedTarget = screen?.label ?? parseWindowTargetSelector(rawTarget).label
    const allWindows = await readWindows(signal)
    const windows = filterTargetWindows(allWindows, resolvedTarget)
    const activeWindow = resolveForegroundWindow(windows)
    const baseSummary = summarizeTargetWindows(windows, resolvedTarget)

    const targetWindow = screen === undefined ? activeWindow : undefined
    const shouldCaptureScreenshot =
      platform === 'win32'
      && request.includeScreenshot !== false
      && (screen !== undefined || activeWindow !== undefined)
    const shouldInspectUiTree = platform === 'win32' && request.includeUiTree === true
    const rawMaxDimension = request.maxDimension
    const effectiveMaxDimension = typeof rawMaxDimension === 'number' && Number.isFinite(rawMaxDimension)
      ? Math.min(maxScreenshotDimension, Math.max(64, Math.trunc(rawMaxDimension)))
      : maxScreenshotDimension

    if (!shouldCaptureScreenshot && !shouldInspectUiTree) {
      return {
        target: resolvedTarget,
        windows,
        ...(activeWindow === undefined ? {} : { activeWindow }),
        elementsSummary: baseSummary,
      }
    }

    if (screen === undefined && targetWindow === undefined) {
      return {
        target: resolvedTarget,
        windows,
        elementsSummary: baseSummary,
        ...(shouldInspectUiTree
          ? {
            uiTree: {
              windowTitle: '',
              processName: '',
              pid: 0,
              coordinateSpace: 'screen' as const,
              truncated: false,
              visitedCount: 0,
              elapsedMs: 0,
              elements: [],
              omittedReason: 'target_window_not_found',
            },
          }
          : {}),
      }
    }

    let uiTree: UiTreeSnapshot | undefined
    let capture: ParsedScreenshotEnvelope = { ok: false, reason: '未请求截图' }

    const inspectedWindow = targetWindow ?? activeWindow
    if (inspectedWindow !== undefined && inspectedWindow.windowId !== undefined) {
      const startedAt = Date.now()
      try {
        const client = ensureWorker()
        assertSignalNotAborted(signal)
        const state = await client.getWindowState(
          {
            pid: inspectedWindow.id,
            windowId: inspectedWindow.windowId,
            ...(uiQuery === undefined ? {} : { query: uiQuery }),
            includeAccessibilityTree: shouldInspectUiTree,
            includeScreenshot: shouldCaptureScreenshot,
            maxElements: 300,
            maxDepth: 32,
            maxDimension: effectiveMaxDimension,
          },
          signal,
        )
        assertSignalNotAborted(signal)
        verifiedWindows.recordOne(inspectedWindow)
        if (shouldInspectUiTree) {
          uiTree = mapSerializedElementsToUiTree(
            state,
            inspectedWindow,
            Math.max(0, Date.now() - startedAt),
            uiQuery,
          )
        }
        if (shouldCaptureScreenshot) {
          capture = decodeSerializedScreenshot(state, effectiveMaxDimension)
          if (capture.ok) {
            recordWindowGeometry(inspectedWindow.id, inspectedWindow.windowId, capture.geometry)
          }
        }
      } catch (error: unknown) {
        assertSignalNotAborted(signal)
        const reason = error instanceof Error && error.message.trim().length > 0
          ? error.message.trim()
          : 'driver_inspection_failed'
        if (shouldInspectUiTree) {
          uiTree = {
            windowTitle: inspectedWindow.title,
            processName: inspectedWindow.processName,
            pid: inspectedWindow.id,
            windowId: inspectedWindow.windowId,
            coordinateSpace: 'screen',
            truncated: false,
            visitedCount: 0,
            elapsedMs: Math.max(0, Date.now() - startedAt),
            elements: [],
            omittedReason: reason,
          }
        }
        if (shouldCaptureScreenshot) {
          capture = { ok: false, reason }
        }
      }
    } else if (shouldCaptureScreenshot) {
      capture = { ok: false, reason: '无可用目标窗口句柄' }
    }

    if (!shouldCaptureScreenshot) {
      return {
        target: resolvedTarget,
        windows,
        ...(activeWindow === undefined ? {} : { activeWindow }),
        elementsSummary: baseSummary,
        ...(uiTree === undefined ? {} : { uiTree }),
      }
    }

    if (capture.ok) {
      return {
        target: resolvedTarget,
        windows,
        ...(activeWindow === undefined ? {} : { activeWindow }),
        elementsSummary: `${baseSummary}（已采集屏幕图像 ${String(capture.width)}x${String(capture.height)} PNG）`,
        screenshotPng: capture.pngBytes,
        screenshotWidth: capture.width,
        screenshotHeight: capture.height,
        ...(capture.geometry === undefined ? {} : { captureGeometry: capture.geometry }),
        ...(capture.somAnnotated === true ? { somAnnotated: true } : {}),
        ...(uiTree === undefined ? {} : { uiTree }),
      }
    }

    return {
      target: resolvedTarget,
      windows,
      ...(activeWindow === undefined ? {} : { activeWindow }),
      elementsSummary: `${baseSummary}（未能采集屏幕图像：${capture.reason}；已回退为纯窗口元数据）`,
      ...(uiTree === undefined ? {} : { uiTree }),
    }
  }

  const useRealWin32Probes =
    platform === 'win32'
    && options.loadCuaDriver === undefined
    && options.workerClient === undefined
    && process.env.VITEST === undefined

  const senseForeground = async (signal: AbortSignal): Promise<RawForegroundSenseSample | null> => {
    if (signal.aborted) throw toAbortedObservationError(signal.reason)
    if (delegate?.senseForeground !== undefined) {
      return delegate.senseForeground(signal)
    }
    if (!useRealWin32Probes) return null
    return loadWin32NativeProbes()?.senseForeground() ?? null
  }

  const sampleWatchThumbnail = async (
    request: { readonly target?: string; readonly includeFrame?: boolean },
    signal: AbortSignal,
  ): Promise<RawWatchThumbnailSample | null> => {
    if (signal.aborted) throw toAbortedObservationError(signal.reason)
    if (delegate?.sampleWatchThumbnail !== undefined) {
      return delegate.sampleWatchThumbnail(request, signal)
    }
    if (!useRealWin32Probes) return null
    return (await loadWin32NativeProbes()?.sampleWatchThumbnail(
      request.includeFrame === undefined ? {} : { includeFrame: request.includeFrame },
    )) ?? null
  }

  const probeFocusedElement = async (
    request: { readonly target?: string },
    signal: AbortSignal,
  ): Promise<FocusedElementProbe | null> => {
    if (signal.aborted) throw toAbortedObservationError(signal.reason)
    if (delegate?.probeFocusedElement !== undefined) {
      return delegate.probeFocusedElement(request, signal)
    }
    if (!useRealWin32Probes) return null
    return loadWin32NativeProbes()?.probeFocusedElement() ?? null
  }

  const verifyState = async (
    input: {
      readonly pid: number
      readonly windowId: string
      readonly expect: readonly Readonly<Record<string, unknown>>[]
      readonly timeoutMs?: number
      readonly stableSamples?: number
      readonly includeScreenshot?: boolean
    },
    signal: AbortSignal,
  ): Promise<CuaWorkerVerifyStateResult> => {
    if (signal.aborted) throw toAbortedObservationError(signal.reason)
    if (platform !== 'win32') {
      return { ok: false, status: 2, stable: false, reason: 'unsupported_platform' }
    }
    return ensureWorker().verifyState(input, signal)
  }

  const zoomRegion = async (
    request: ZoomInspectionRequest,
    signal: AbortSignal,
  ): Promise<ZoomInspectionResult> => {
    if (signal.aborted) throw toAbortedObservationError(signal.reason)
    if (platform !== 'win32') {
      throw new ObservationError('ACTION_DRIVER_UNAVAILABLE', 'observation: 当前平台不支持区域放大采集')
    }
    let pid = request.pid
    let windowId = request.windowId
    if (pid === undefined || windowId === undefined) {
      const allWindows = await readWindows(signal)
      const filtered = request.target !== undefined && request.target.trim().length > 0
        ? filterTargetWindows(allWindows, request.target)
        : allWindows
      const matched = resolveForegroundWindow(filtered)
      if (matched === undefined || matched.windowId === undefined) {
        throw new ObservationError('INVALID_TARGET', 'observation: 未找到可放大观察的目标窗口')
      }
      pid = matched.id
      windowId = matched.windowId
    }
    const zoomOut = await ensureWorker().zoom(
      {
        pid,
        windowId,
        x1: request.x1,
        y1: request.y1,
        x2: request.x2,
        y2: request.y2,
      },
      signal,
    )
    const sourceGeometry = request.sourceGeometry ?? lastGeometryByWindowKey.get(`${String(pid)}:${windowId}`)
    const decoded = decodeZoomResultPng(zoomOut, sourceGeometry)
    if (decoded.captureGeometry !== undefined) {
      recordWindowGeometry(zoomOut.pid, zoomOut.windowId, decoded.captureGeometry)
    }
    return {
      zoomId: zoomOut.zoomId,
      pid: zoomOut.pid,
      windowId: zoomOut.windowId,
      ...(decoded.pngBytes === undefined ? {} : { screenshotPng: decoded.pngBytes }),
      ...(decoded.width === undefined ? {} : { width: decoded.width }),
      ...(decoded.height === undefined ? {} : { height: decoded.height }),
      ...(decoded.captureGeometry === undefined ? {} : { captureGeometry: decoded.captureGeometry }),
      text: zoomOut.text,
    }
  }

  const releaseModifiers = (signal?: AbortSignal): Promise<{ readonly released: boolean; readonly releasedAt: number }> => {
    if (workerClient === undefined) {
      return Promise.resolve({ released: true, releasedAt: Date.now() })
    }
    return workerClient.releaseModifiers(signal)
  }

  const browserTool = (
    toolName: string,
    args: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ) => ensureWorker().browserTool(toolName, args, signal)

  const workerHealth = (probeDriver = false, signal?: AbortSignal) =>
    ensureWorker().health(probeDriver, signal)

  const dispose = (): void => {
    verifiedWindows.clear()
    lastGeometryByWindowKey.clear()
    if (ownsWorker && workerClient !== undefined) {
      const current = workerClient
      workerClient = undefined
      current.dispose()
    }
    delegate?.dispose?.()
  }

  const hibernate = (): void => {
    verifiedWindows.clear()
    lastGeometryByWindowKey.clear()
    if (ownsWorker && workerClient !== undefined) {
      workerClient.hibernate()
    }
  }

  const baseBackend: ExtendedObservationBackend = {
    supportsZoom: platform === 'win32',
    listWindows: signal => readWindows(signal, true),
    inspectScreen,
    senseForeground,
    sampleWatchThumbnail,
    probeFocusedElement,
    verifyState,
    zoomRegion,
    releaseModifiers,
    browserTool,
    workerHealth,
    hibernate,
    dispose,
  }

  const hasDynamicControl = typeof options.enableControl === 'function'
  const isControlEnabled: () => boolean = typeof options.enableControl === 'function'
    ? options.enableControl
    : () => options.enableControl === true
  const isDelegateControlAllowed: () => boolean = typeof options.enableControl === 'function'
    ? options.enableControl
    : () => options.enableControl !== false

  if (delegate?.performAction !== undefined) {
    return {
      ...baseBackend,
      performAction: async (
        action: ObservationAction,
        signal: AbortSignal,
      ): Promise<Readonly<Record<string, ObservationActionScalar>>> => {
        if (signal.aborted) {
          throw toAbortedObservationError(signal.reason)
        }
        if (!isDelegateControlAllowed() || delegate.performAction === undefined) {
          throw new ObservationError('ACTION_DRIVER_UNAVAILABLE', READ_ONLY_ACTION_ERROR_MESSAGE)
        }
        return delegate.performAction(action, signal)
      },
    }
  }

  const executeControlAction = async (
    action: ObservationAction,
    dispatchOptions: ExtendedActionDispatchOptions,
    signal: AbortSignal,
  ): Promise<Readonly<Record<string, ObservationActionScalar>>> => {
    if (signal.aborted) {
      throw toAbortedObservationError(signal.reason)
    }
    if (!isControlEnabled()) {
      throw new ObservationError('ACTION_DRIVER_UNAVAILABLE', READ_ONLY_ACTION_ERROR_MESSAGE)
    }
    const rawTarget = collapseTargetWhitespace(action.target ?? 'screen')
    const screen = parseScreenScope(rawTarget)
    if (screen !== undefined && screen.kind !== 'primary' && dispatchOptions.multiMonitorConsented !== true) {
      throw new ObservationError('INVALID_ACTION', 'observation: 全部屏幕和编号屏幕仅支持只读观察')
    }
    if (action.kind === 'batch') {
      throw new ObservationError('INVALID_ACTION', 'observation: batch 动作应由控制器拆分为原子步骤执行')
    }
    if (action.kind === 'press_key') {
      normalizeSinglePressKey(action.key)
    } else if (action.kind === 'hotkey') {
      const vks = normalizeHotkeyVirtualKeys(action.keys)
      if (screen === undefined) {
        assertWindowScopedHotkeyAllowed(vks)
      }
    }

    let targetWindow: ObservedWindow | undefined
    let usedCachedWindowHandle = false
    if (screen === undefined) {
      const resolved = await resolveControlTargetWindow({
        rawTarget,
        expectedHandle: dispatchOptions.targetWindowHandle,
        cache: verifiedWindows,
        readWindows: () => readWindows(signal, false),
        resolveFallbackForeground: resolveForegroundWindow,
        notFoundMessage: 'observation: 未找到已授权的控制目标窗口或该窗口已关闭',
      })
      targetWindow = resolved.targetWindow
      usedCachedWindowHandle = resolved.usedCache
    }

    if (action.kind === 'wait') {
      await waitWithAbortSignal(action.durationMs, signal)
      assertSignalNotAborted(signal)
      if (!isControlEnabled()) {
        throw new ObservationError('ACTION_DRIVER_UNAVAILABLE', READ_ONLY_ACTION_ERROR_MESSAGE)
      }
      return { performed: 'wait', durationMs: action.durationMs }
    }

    const client = ensureWorker()
    assertSignalNotAborted(signal)
    if (!isControlEnabled()) {
      throw new ObservationError('ACTION_DRIVER_UNAVAILABLE', READ_ONLY_ACTION_ERROR_MESSAGE)
    }

    const deliveryMode = dispatchOptions.deliveryMode ?? (screen !== undefined ? 'foreground' : 'background')
    const displayId = screen !== undefined ? screen.label : (targetWindow?.displayId ?? 'primary')
    const shouldForwardFromZoom =
      dispatchOptions.fromZoom === true
      && dispatchOptions.elementToken === undefined
      && (!('coordinateSpace' in action) || action.coordinateSpace !== 'screen')
    const baseParams: Record<string, unknown> = {
      kind: action.kind,
      deliveryMode,
      displayId,
      ...(targetWindow === undefined
        ? {}
        : {
          pid: targetWindow.id,
          ...(targetWindow.windowId === undefined ? {} : { windowId: targetWindow.windowId }),
        }),
      ...(dispatchOptions.elementToken === undefined ? {} : { elementToken: dispatchOptions.elementToken }),
      ...(dispatchOptions.snapshotId === undefined ? {} : { snapshotId: dispatchOptions.snapshotId }),
      ...(shouldForwardFromZoom ? { fromZoom: true } : {}),
    }

    let workerReceipt: Readonly<Record<string, unknown>>
    const dispatchSingleToWorker = async (): Promise<Readonly<Record<string, unknown>>> => {
      switch (action.kind) {
        case 'click':
        case 'double_click':
        case 'triple_click':
          return await client.act(
            { ...baseParams, x: action.x, y: action.y, button: action.button ?? 'left' },
            signal,
          )
        case 'hover':
          return await client.act({ ...baseParams, x: action.x, y: action.y }, signal)
        case 'drag':
          return await client.act(
            { ...baseParams, x: action.x, y: action.y, toX: action.toX, toY: action.toY, button: action.button },
            signal,
          )
        case 'scroll':
          return await client.act(
            {
              ...baseParams,
              x: action.x ?? 0,
              y: action.y ?? 0,
              deltaX: action.deltaX ?? 0,
              deltaY: action.deltaY ?? 0,
            },
            signal,
          )
        case 'type_text':
          return await client.act({ ...baseParams, text: action.text }, signal)
        case 'press_key':
          return await client.act({ ...baseParams, key: action.key }, signal)
        case 'hotkey':
          return await client.act({ ...baseParams, keys: [...action.keys] }, signal)
        case 'invoke_element':
          return await client.act(
            {
              ...baseParams,
              ...(action.automationId === undefined ? {} : { automationId: action.automationId }),
              ...(action.name === undefined ? {} : { name: action.name }),
              ...(action.controlType === undefined ? {} : { controlType: action.controlType }),
              ...(action.pattern === undefined ? {} : { pattern: action.pattern }),
            },
            signal,
          )
        case 'set_value':
          return await client.act(
            {
              ...baseParams,
              ...(action.automationId === undefined ? {} : { automationId: action.automationId }),
              ...(action.name === undefined ? {} : { name: action.name }),
              ...(action.controlType === undefined ? {} : { controlType: action.controlType }),
              text: action.text,
            },
            signal,
          )
      }
    }
    try {
      workerReceipt = await dispatchSingleToWorker()
    } catch (error: unknown) {
      assertSignalNotAborted(signal)
      if (
        usedCachedWindowHandle
        && dispatchOptions.targetWindowHandle !== undefined
        && targetWindow?.windowId !== undefined
        && !(error instanceof ObservationError && (error.code === 'CONTROL_DENIED' || error.code === 'ABORTED'))
      ) {
        verifiedWindows.invalidate(targetWindow.windowId)
        const expected = dispatchOptions.targetWindowHandle
        const liveWindows = await readWindows(signal, false)
        const liveMatch = liveWindows.find(
          win =>
            win.windowId === expected.windowId
            && win.id === expected.pid
            && matchesStableExePath(win.exePath, expected.exePath, win.processName),
        )
        if (liveMatch === undefined) {
          throw new ObservationError('INVALID_TARGET', 'observation: 目标窗口句柄已失效或进程身份不匹配（窗口已关闭或 PID 已复用）', { cause: error })
        }
      }
      throw error
    }

    const flat: Record<string, ObservationActionScalar> = {
      performed: typeof workerReceipt.performed === 'string' ? workerReceipt.performed : action.kind,
    }
    for (const [k, v] of Object.entries(workerReceipt)) {
      if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        flat[k] = v
      }
    }
    if (dispatchOptions.deliveryMode === undefined && flat.escalated !== true) {
      delete flat.deliveryMode
    }
    return scrubActionReceipt(flat)
  }

  const performBatchAction = async (
    steps: readonly ObservationAtomicAction[],
    dispatchOptions: ExtendedActionDispatchOptions,
    signal: AbortSignal,
  ): Promise<BatchActionDispatchResult> => {
    if (signal.aborted) throw toAbortedObservationError(signal.reason)
    if (!isControlEnabled()) {
      throw new ObservationError('ACTION_DRIVER_UNAVAILABLE', READ_ONLY_ACTION_ERROR_MESSAGE)
    }
    const firstTarget = steps[0]?.target ?? 'screen'
    const rawTarget = collapseTargetWhitespace(firstTarget)
    const screen = parseScreenScope(rawTarget)
    if (screen !== undefined && screen.kind !== 'primary' && dispatchOptions.multiMonitorConsented !== true) {
      throw new ObservationError('INVALID_ACTION', 'observation: 全部屏幕和编号屏幕仅支持只读观察')
    }
    let targetWindow: ObservedWindow | undefined
    let usedCachedWindowHandle = false
    if (screen === undefined) {
      const resolved = await resolveControlTargetWindow({
        rawTarget,
        expectedHandle: dispatchOptions.targetWindowHandle,
        cache: verifiedWindows,
        readWindows: () => readWindows(signal, false),
        resolveFallbackForeground: resolveForegroundWindow,
        notFoundMessage: 'observation: 未找到已授权的控制目标窗口或该窗口已关闭',
      })
      targetWindow = resolved.targetWindow
      usedCachedWindowHandle = resolved.usedCache
    }
    for (const step of steps) {
      if (step.kind === 'press_key') normalizeSinglePressKey(step.key)
      else if (step.kind === 'hotkey') {
        const vks = normalizeHotkeyVirtualKeys(step.keys)
        if (screen === undefined) assertWindowScopedHotkeyAllowed(vks)
      }
    }
    const serializedSteps = steps.map((step, idx) => {
      const stepOpt = dispatchOptions.stepDispatchOptions?.[idx]
      const stepElementToken = stepOpt?.elementToken ?? dispatchOptions.elementToken
      const stepSnapshotId = stepOpt?.snapshotId ?? dispatchOptions.snapshotId
      const stepFromZoom =
        (stepOpt?.fromZoom ?? dispatchOptions.fromZoom) === true
        && stepElementToken === undefined
        && (!('coordinateSpace' in step) || step.coordinateSpace !== 'screen')
      const extraStepMeta: Record<string, unknown> = {
        ...(stepElementToken === undefined ? {} : { elementToken: stepElementToken }),
        ...(stepSnapshotId === undefined ? {} : { snapshotId: stepSnapshotId }),
        ...(stepFromZoom ? { fromZoom: true } : {}),
      }
      switch (step.kind) {
        case 'click':
        case 'double_click':
        case 'triple_click':
          return { kind: step.kind, x: step.x, y: step.y, button: step.button ?? 'left', ...extraStepMeta }
        case 'hover':
          return { kind: 'hover', x: step.x, y: step.y, ...extraStepMeta }
        case 'drag':
          return { kind: 'drag', x: step.x, y: step.y, toX: step.toX, toY: step.toY, button: step.button, ...extraStepMeta }
        case 'scroll':
          return { kind: 'scroll', x: step.x ?? 0, y: step.y ?? 0, deltaX: step.deltaX ?? 0, deltaY: step.deltaY ?? 0, ...extraStepMeta }
        case 'type_text':
          return { kind: 'type_text', text: step.text, ...extraStepMeta }
        case 'press_key':
          return { kind: 'press_key', key: step.key, ...extraStepMeta }
        case 'hotkey':
          return { kind: 'hotkey', keys: [...step.keys], ...extraStepMeta }
        case 'invoke_element':
          return {
            kind: 'invoke_element',
            ...(step.automationId === undefined ? {} : { automationId: step.automationId }),
            ...(step.name === undefined ? {} : { name: step.name }),
            ...(step.controlType === undefined ? {} : { controlType: step.controlType }),
            ...(step.pattern === undefined ? {} : { pattern: step.pattern }),
            ...extraStepMeta,
          }
        case 'set_value':
          return {
            kind: 'set_value',
            text: step.text,
            ...(step.automationId === undefined ? {} : { automationId: step.automationId }),
            ...(step.name === undefined ? {} : { name: step.name }),
            ...(step.controlType === undefined ? {} : { controlType: step.controlType }),
            ...extraStepMeta,
          }
        case 'wait':
          return { kind: 'wait', durationMs: step.durationMs }
      }
    })
    const client = ensureWorker()
    let rawBatch: Awaited<ReturnType<CuaWorkerClient['batchAct']>>
    try {
      rawBatch = await client.batchAct(
        {
          deliveryMode: dispatchOptions.deliveryMode ?? (screen !== undefined ? 'foreground' : 'background'),
          displayId: screen !== undefined ? screen.label : (targetWindow?.displayId ?? 'primary'),
          ...(targetWindow === undefined
            ? {}
            : {
              pid: targetWindow.id,
              ...(targetWindow.windowId === undefined ? {} : { windowId: targetWindow.windowId }),
            }),
          steps: serializedSteps,
        },
        signal,
      )
    } catch (error: unknown) {
      assertSignalNotAborted(signal)
      if (
        usedCachedWindowHandle
        && dispatchOptions.targetWindowHandle !== undefined
        && targetWindow?.windowId !== undefined
        && !(error instanceof ObservationError && (error.code === 'CONTROL_DENIED' || error.code === 'ABORTED'))
      ) {
        verifiedWindows.invalidate(targetWindow.windowId)
        const expected = dispatchOptions.targetWindowHandle
        const liveWindows = await readWindows(signal, false)
        const liveMatch = liveWindows.find(
          win =>
            win.windowId === expected.windowId
            && win.id === expected.pid
            && matchesStableExePath(win.exePath, expected.exePath, win.processName),
        )
        if (liveMatch === undefined) {
          throw new ObservationError('INVALID_TARGET', 'observation: 目标窗口句柄已失效或进程身份不匹配（窗口已关闭或 PID 已复用）', { cause: error })
        }
      }
      throw error
    }
    const rawCompleted = Array.isArray(rawBatch.completedSteps) ? rawBatch.completedSteps : []
    const completedSteps = rawCompleted.map((item) => {
      if (!isPlainObject(item)) return {}
      const flat: Record<string, ObservationActionScalar> = {}
      for (const [k, v] of Object.entries(item)) {
        if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
          flat[k] = typeof v === 'string' ? scrubUiSecretValue(v) : v
        }
      }
      return flat
    })
    const rawFailed = isPlainObject(rawBatch.failedStep) ? rawBatch.failedStep : undefined
    const failedAction = typeof rawFailed?.action === 'string' ? rawFailed.action : 'wait'
    const matchedStep = steps.find(s => s.kind === failedAction) ?? steps[0]
    return {
      batchSucceeded: rawBatch.batchSucceeded === true,
      totalSteps: typeof rawBatch.totalSteps === 'number' ? rawBatch.totalSteps : steps.length,
      completedCount: typeof rawBatch.completedCount === 'number' ? rawBatch.completedCount : completedSteps.length,
      completedSteps,
      ...(rawFailed === undefined
        ? {}
        : {
          failedStep: {
            stepIndex: typeof rawFailed.stepIndex === 'number' ? rawFailed.stepIndex : completedSteps.length,
            action: matchedStep?.kind ?? 'wait',
            code: (typeof rawFailed.code === 'string' ? rawFailed.code : 'BACKEND_FAILED') as ObservationErrorCode,
            error: typeof rawFailed.error === 'string' ? scrubUiSecretValue(rawFailed.error) : 'batch step failed',
          },
        }),
    }
  }

  const bringToFront = async (
    window: { readonly pid: number; readonly windowId: string },
    signal: AbortSignal,
  ): Promise<boolean> => {
    if (signal.aborted) throw toAbortedObservationError(signal.reason)
    if (!isControlEnabled()) {
      throw new ObservationError('ACTION_DRIVER_UNAVAILABLE', READ_ONLY_ACTION_ERROR_MESSAGE)
    }
    if (platform !== 'win32') return false
    try {
      const res = await ensureWorker().act(
        { kind: 'bring_to_front', pid: window.pid, windowId: window.windowId },
        signal,
      )
      return res.performed === 'bring_to_front'
    } catch (error: unknown) {
      assertSignalNotAborted(signal)
      if (error instanceof ObservationError && error.code === 'CONTROL_DENIED') {
        throw error
      }
      return false
    }
  }

  if (platform === 'win32' && (hasDynamicControl || options.enableControl === true)) {
    return {
      ...baseBackend,
      performAction: (action, signal) => executeControlAction(action, {}, signal),
      performExtendedAction: (action, dispatchOptions, signal) =>
        executeControlAction(action, dispatchOptions, signal),
      performBatchAction,
      bringToFront,
    }
  }

  return baseBackend
}
