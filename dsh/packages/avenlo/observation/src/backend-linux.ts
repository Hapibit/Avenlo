/**
 * Linux (`linux`) {@link ExtendedObservationBackend} adapter built on `CuaWorkerClient` / `@trycua/cua-driver`
 * (`Platform.Linux`), probing X11/Wayland + AT-SPI2 capabilities and returning structured
 * `ActionEscalation` whenever a Wayland compositor or missing AT-SPI2 route blocks background delivery.
 */
import {
  CuaWorkerClient,
  type CuaWorkerClientOptions,
  type CuaWorkerHealth,
  type CuaWorkerVerifyStateResult,
  type SerializedCuaWindow,
  type SerializedCuaWindowState,
} from './backend-cua-worker.ts'
import {
  createVerifiedWindowCache,
  decodeZoomResultPng,
  filterTargetWindows,
  resolveControlTargetWindow,
  summarizeTargetWindows,
  type ExtendedActionDispatchOptions,
  type ExtendedObservationBackend,
  type ZoomInspectionRequest,
  type ZoomInspectionResult,
} from './backend.ts'
import { collapseTargetWhitespace, parseScreenScope, parseWindowTargetSelector } from './screen-target.ts'
import { ObservationError, READ_ONLY_ACTION_ERROR_MESSAGE, toAbortedObservationError } from './types.ts'
import type {
  CaptureGeometry,
  FocusedElementProbe,
  LocalObservationBackendOptions,
  ObservationAction,
  ObservationActionScalar,
  ObservedWindow,
  RawForegroundSenseSample,
  RawWatchThumbnailSample,
  ScreenInspectionRequest,
  ScreenInspectionResult,
  UiElementNode,
  UiTreeSnapshot,
} from './types.ts'
import {
  assertSignalNotAborted,
  assertWindowScopedHotkeyAllowed,
  buildFilteredUiTree,
  decodeBase64Screenshot,
  DEFAULT_WINDOW_LIMIT,
  MAX_SCREENSHOT_DIMENSION,
  MAX_UI_IDENTIFIER_CODEPOINTS,
  normalizeHotkeyVirtualKeys,
  normalizeSinglePressKey,
  sanitizeUiQuery,
  sanitizeUiText,
  scrubUiSecretValue,
  waitWithAbortSignal,
  type ParsedScreenshotEnvelope,
} from './ui-tree-utils.ts'

/** Linux display protocol detected for desktop observation and input delivery. */
export type LinuxDisplayServer = 'wayland' | 'x11' | 'headless' | 'unknown'

/** Runtime capability probe snapshot for Linux X11 / Wayland and AT-SPI2 accessibility. */
export interface LinuxDesktopCapabilities {
  readonly displayServer: LinuxDisplayServer
  readonly atSpi2Available: boolean
  readonly xwaylandAvailable: boolean
  readonly compositor: string
  readonly backgroundDeliverySupported: boolean
}

/** Options configuring {@link probeLinuxDesktopCapabilities}. */
export interface LinuxCapabilityProbeOptions {
  /** Platform override (defaults to `process.platform`). */
  readonly platform?: NodeJS.Platform
  /** Optional environment map override (defaults to `process.env`). */
  readonly env?: NodeJS.ProcessEnv
  /** Optional async capability probe override (for deterministic unit tests). */
  readonly probeCapabilities?: (signal: AbortSignal) => Promise<LinuxDesktopCapabilities>
}

/** Options configuring {@link createLinuxObservationBackend}. */
export interface CreateLinuxObservationBackendOptions
  extends LocalObservationBackendOptions, LinuxCapabilityProbeOptions {
  /** Optional custom `CuaWorkerClient` instance (for tests). */
  readonly workerClient?: CuaWorkerClient
  /** Optional worker spawn options (for tests). */
  readonly workerOptions?: Omit<CuaWorkerClientOptions, 'loadCuaDriver' | 'idleTimeoutMs'>
}

const PASSWORD_ROLE_RE = /password|securetext/iu
const PASSWORD_LABEL_RE = /password|passcode|pin|密码|口令|密钥/iu
const AT_SPI_SEMANTIC_KINDS = new Set<ObservationAction['kind']>(['invoke_element', 'set_value'])

/**
 * Probe Linux display server (`wayland` / `x11` / `headless`) and AT-SPI2 availability
 * without spawning heavy UI processes or mutating window focus.
 * @param options - Platform, environment, and injectable probe seam.
 * @param signal - Cancellation signal.
 * @returns Structured {@link LinuxDesktopCapabilities}.
 */
export async function probeLinuxDesktopCapabilities(
  options: LinuxCapabilityProbeOptions = {},
  signal: AbortSignal = new AbortController().signal,
): Promise<LinuxDesktopCapabilities> {
  if (signal.aborted) throw toAbortedObservationError(signal.reason)
  const platform = options.platform ?? process.platform
  if (platform !== 'linux') {
    return {
      displayServer: 'unknown',
      atSpi2Available: false,
      xwaylandAvailable: false,
      compositor: 'non-linux',
      backgroundDeliverySupported: false,
    }
  }
  if (options.probeCapabilities !== undefined) {
    return options.probeCapabilities(signal)
  }

  const env = options.env ?? process.env
  const sessionType = (env.XDG_SESSION_TYPE ?? '').trim().toLowerCase()
  const waylandDisplay = (env.WAYLAND_DISPLAY ?? '').trim()
  const xDisplay = (env.DISPLAY ?? '').trim()
  const dbusAddress = (env.DBUS_SESSION_BUS_ADDRESS ?? '').trim()
  const atSpiBus = (env.AT_SPI_BUS_ADDRESS ?? '').trim()
  const desktop = (env.XDG_CURRENT_DESKTOP ?? '').trim().toLowerCase()

  let displayServer: LinuxDisplayServer = 'headless'
  if (sessionType === 'wayland' || waylandDisplay.length > 0) {
    displayServer = 'wayland'
  } else if (sessionType === 'x11' || xDisplay.length > 0) {
    displayServer = 'x11'
  }

  const atSpi2Available = atSpiBus.length > 0 || (dbusAddress.length > 0 && env.NO_AT_BRIDGE !== '1')
  const xwaylandAvailable = displayServer === 'wayland' && xDisplay.length > 0
  const compositor = desktop.length > 0 ? sanitizeUiText(desktop, 64) : (displayServer === 'x11' ? 'xorg' : displayServer)

  return {
    displayServer,
    atSpi2Available,
    xwaylandAvailable,
    compositor,
    backgroundDeliverySupported: displayServer === 'x11',
  }
}

function mapLinuxWindowToObserved(win: SerializedCuaWindow): ObservedWindow {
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

function resolveLinuxForegroundWindow(windows: readonly ObservedWindow[]): ObservedWindow | undefined {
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

function mapLinuxElementsToUiTree(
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
    const role = sanitizeUiText(item.role, 64).toLowerCase() || 'atspi-node'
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

function decodeLinuxScreenshot(
  state: SerializedCuaWindowState,
  effectiveMaxDimension: number,
): ParsedScreenshotEnvelope {
  const firstImage = state.images[0]
  if (firstImage === undefined || firstImage.dataBase64.trim().length === 0) {
    return { ok: false, reason: 'Linux 桌面会话未返回图像帧' }
  }
  return decodeBase64Screenshot(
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
}

function scrubReceipt(
  receipt: Readonly<Record<string, ObservationActionScalar>>,
): Readonly<Record<string, ObservationActionScalar>> {
  const out: Record<string, ObservationActionScalar> = {}
  for (const [key, value] of Object.entries(receipt)) {
    out[key] = typeof value === 'string' ? scrubUiSecretValue(value) : value
  }
  return out
}

function resolveLinuxBackgroundEscalationReason(
  caps: LinuxDesktopCapabilities,
  actionKind: ObservationAction['kind'],
): string | undefined {
  if (caps.displayServer === 'headless' || caps.displayServer === 'unknown') {
    return 'route_unavailable'
  }
  if (AT_SPI_SEMANTIC_KINDS.has(actionKind)) {
    if (caps.atSpi2Available) return undefined
    return 'at_spi2_unavailable'
  }
  if (caps.displayServer === 'wayland' && !caps.backgroundDeliverySupported) {
    return 'wayland_compositor_blocked'
  }
  if (!caps.backgroundDeliverySupported) {
    return 'route_unavailable'
  }
  return undefined
}

/**
 * Create the Linux (`linux`) {@link ExtendedObservationBackend} adapter on top of `CuaWorkerClient`
 * (`@trycua/cua-driver` `Platform.Linux`) with X11/Wayland + AT-SPI2 probing and structured
 * `ActionEscalation` when a Wayland compositor blocks background delivery.
 * @param options - Platform guard, capability probe seam, worker overrides, and control flags.
 * @returns Configured {@link ExtendedObservationBackend}.
 */
export function createLinuxObservationBackend(
  options: CreateLinuxObservationBackendOptions = {},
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

  const readCapabilities = (signal: AbortSignal): Promise<LinuxDesktopCapabilities> =>
    probeLinuxDesktopCapabilities(
      {
        platform,
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(options.probeCapabilities === undefined ? {} : { probeCapabilities: options.probeCapabilities }),
      },
      signal,
    )

  const readWindows = async (signal: AbortSignal): Promise<readonly ObservedWindow[]> => {
    if (signal.aborted) throw toAbortedObservationError(signal.reason)
    if (delegate !== undefined) return delegate.listWindows(signal)
    if (platform !== 'linux') return []
    const caps = await readCapabilities(signal)
    if (caps.displayServer === 'headless' || caps.displayServer === 'unknown') {
      return []
    }
    const out = await ensureWorker().listWindows({ onScreenOnly: true }, signal)
    assertSignalNotAborted(signal)
    const windows = out.windows
      .filter(win => win.title.trim().length > 0)
      .slice(0, windowListLimit)
      .map(mapLinuxWindowToObserved)
    verifiedWindows.recordAll(windows)
    return windows
  }

  const inspectScreen = async (
    request: ScreenInspectionRequest,
    signal: AbortSignal,
  ): Promise<ScreenInspectionResult> => {
    if (signal.aborted) throw toAbortedObservationError(signal.reason)
    if (delegate !== undefined) return delegate.inspectScreen(request, signal)
    const rawTarget = collapseTargetWhitespace(request.target ?? '')
    const uiQuery = sanitizeUiQuery(request.uiQuery)
    const screen = parseScreenScope(rawTarget)
    const resolvedTarget = screen?.label ?? parseWindowTargetSelector(rawTarget).label

    if (platform !== 'linux') {
      return {
        target: resolvedTarget,
        windows: [],
        elementsSummary: '当前运行平台非 Linux，已安全降级为空窗口摘要。',
      }
    }

    const caps = await readCapabilities(signal)
    if (caps.displayServer === 'headless' || caps.displayServer === 'unknown') {
      return {
        target: resolvedTarget,
        windows: [],
        elementsSummary: 'Linux 无可用 X11/Wayland 显示服务（headless），已降级为空摘要。',
        ...(request.includeUiTree === true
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
              omittedReason: 'linux_display_unavailable',
            },
          }
          : {}),
      }
    }

    const allWindows = await readWindows(signal)
    const windows = filterTargetWindows(allWindows, resolvedTarget)
    const activeWindow = resolveLinuxForegroundWindow(windows)
    const baseSummary = summarizeTargetWindows(windows, resolvedTarget)

    const targetWindow = screen === undefined ? activeWindow : undefined
    const shouldCaptureScreenshot = request.includeScreenshot !== false && (screen !== undefined || activeWindow !== undefined)
    const shouldInspectUiTree = request.includeUiTree === true
    const rawMaxDimension = request.maxDimension
    const effectiveMaxDimension = typeof rawMaxDimension === 'number' && Number.isFinite(rawMaxDimension)
      ? Math.min(maxScreenshotDimension, Math.max(64, Math.trunc(rawMaxDimension)))
      : maxScreenshotDimension

    if (!shouldCaptureScreenshot && !shouldInspectUiTree) {
      return {
        target: resolvedTarget,
        windows,
        ...(activeWindow === undefined ? {} : { activeWindow }),
        elementsSummary: `${baseSummary}（display=${caps.displayServer}, atSpi2=${String(caps.atSpi2Available)}）`,
      }
    }

    const inspectedWindow = targetWindow ?? activeWindow
    if (inspectedWindow === undefined || inspectedWindow.windowId === undefined) {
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
    const startedAt = Date.now()
    const requestAccessibilityTree = shouldInspectUiTree && caps.atSpi2Available

    try {
      const state = await ensureWorker().getWindowState(
        {
          pid: inspectedWindow.id,
          windowId: inspectedWindow.windowId,
          ...(uiQuery === undefined ? {} : { query: uiQuery }),
          includeAccessibilityTree: requestAccessibilityTree,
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
        if (!caps.atSpi2Available && (state.elements?.length ?? 0) === 0) {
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
            omittedReason: 'at_spi2_unavailable',
          }
        } else {
          uiTree = mapLinuxElementsToUiTree(
            state,
            inspectedWindow,
            Math.max(0, Date.now() - startedAt),
            uiQuery,
          )
        }
      }
      if (shouldCaptureScreenshot) {
        capture = decodeLinuxScreenshot(state, effectiveMaxDimension)
        if (capture.ok) {
          recordWindowGeometry(inspectedWindow.id, inspectedWindow.windowId, capture.geometry)
        }
      }
    } catch (error: unknown) {
      assertSignalNotAborted(signal)
      const reason = error instanceof Error && error.message.trim().length > 0 ? error.message.trim() : 'linux_driver_failed'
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
        elementsSummary: `${baseSummary}（已采集 Linux ${caps.displayServer} 屏幕图像 ${String(capture.width)}x${String(capture.height)} PNG）`,
        screenshotPng: capture.pngBytes,
        screenshotWidth: capture.width,
        screenshotHeight: capture.height,
        ...(capture.geometry === undefined ? {} : { captureGeometry: capture.geometry }),
        ...(uiTree === undefined ? {} : { uiTree }),
      }
    }

    return {
      target: resolvedTarget,
      windows,
      ...(activeWindow === undefined ? {} : { activeWindow }),
      elementsSummary: `${baseSummary}（未能采集 Linux 屏幕图像：${capture.reason}）`,
      ...(uiTree === undefined ? {} : { uiTree }),
    }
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
    if (platform !== 'linux') {
      return { ok: false, status: 2, stable: false, reason: 'unsupported_platform' }
    }
    return ensureWorker().verifyState(input, signal)
  }

  const zoomRegion = async (
    request: ZoomInspectionRequest,
    signal: AbortSignal,
  ): Promise<ZoomInspectionResult> => {
    if (signal.aborted) throw toAbortedObservationError(signal.reason)
    if (platform !== 'linux') {
      throw new ObservationError('ACTION_DRIVER_UNAVAILABLE', 'observation: 非 Linux 平台不支持区域放大采集')
    }
    let pid = request.pid
    let windowId = request.windowId
    if (pid === undefined || windowId === undefined) {
      const allWindows = await readWindows(signal)
      const filtered = request.target !== undefined && request.target.trim().length > 0
        ? filterTargetWindows(allWindows, request.target)
        : allWindows
      const matched = resolveLinuxForegroundWindow(filtered)
      if (matched === undefined || matched.windowId === undefined) {
        throw new ObservationError('INVALID_TARGET', 'observation: 未找到可放大观察的 Linux 目标窗口')
      }
      pid = matched.id
      windowId = matched.windowId
    }
    const zoomOut = await ensureWorker().zoom(
      { pid, windowId, x1: request.x1, y1: request.y1, x2: request.x2, y2: request.y2 },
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

  const hasDynamicControl = typeof options.enableControl === 'function'
  const isControlEnabled: () => boolean = typeof options.enableControl === 'function'
    ? options.enableControl
    : () => options.enableControl === true

  const executeControlAction = async (
    action: ObservationAction,
    dispatchOptions: ExtendedActionDispatchOptions,
    signal: AbortSignal,
  ): Promise<Readonly<Record<string, ObservationActionScalar>>> => {
    if (signal.aborted) throw toAbortedObservationError(signal.reason)
    if (platform !== 'linux') {
      throw new ObservationError('ACTION_DRIVER_UNAVAILABLE', 'observation: 非 Linux 平台不支持 Linux 控制通道')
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

    if (action.kind === 'wait') {
      await waitWithAbortSignal(action.durationMs, signal)
      return { performed: 'wait', durationMs: action.durationMs }
    }

    const caps = await readCapabilities(signal)
    let targetWindow: ObservedWindow | undefined
    if (screen === undefined) {
      const resolved = await resolveControlTargetWindow({
        rawTarget,
        expectedHandle: dispatchOptions.targetWindowHandle,
        cache: verifiedWindows,
        readWindows: () => readWindows(signal),
        resolveFallbackForeground: resolveLinuxForegroundWindow,
        notFoundMessage: 'observation: 未找到已授权的 Linux 控制目标窗口',
      })
      targetWindow = resolved.targetWindow
    }

    const deliveryMode = dispatchOptions.deliveryMode ?? 'background'
    if (deliveryMode === 'background') {
      const blockedReason = resolveLinuxBackgroundEscalationReason(caps, action.kind)
      if (blockedReason !== undefined) {
        return {
          performed: action.kind,
          platform: 'linux',
          displayServer: caps.displayServer,
          atSpi2Available: caps.atSpi2Available,
          deliveryMode: 'background',
          escalated: true,
          escalationTarget: 'foreground',
          escalationReason: blockedReason,
        }
      }
    }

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

    const client = ensureWorker()
    let workerReceipt: Readonly<Record<string, unknown>>
    switch (action.kind) {
      case 'click':
      case 'double_click':
      case 'triple_click':
        workerReceipt = await client.act(
          { ...baseParams, x: action.x, y: action.y, button: action.button ?? 'left' },
          signal,
        )
        break
      case 'hover':
        workerReceipt = await client.act({ ...baseParams, x: action.x, y: action.y }, signal)
        break
      case 'drag':
        workerReceipt = await client.act(
          { ...baseParams, x: action.x, y: action.y, toX: action.toX, toY: action.toY, button: action.button },
          signal,
        )
        break
      case 'scroll':
        workerReceipt = await client.act(
          { ...baseParams, x: action.x ?? 0, y: action.y ?? 0, deltaX: action.deltaX ?? 0, deltaY: action.deltaY ?? 0 },
          signal,
        )
        break
      case 'type_text':
        workerReceipt = await client.act({ ...baseParams, text: action.text }, signal)
        break
      case 'press_key':
        workerReceipt = await client.act({ ...baseParams, key: action.key }, signal)
        break
      case 'hotkey':
        workerReceipt = await client.act({ ...baseParams, keys: [...action.keys] }, signal)
        break
      case 'invoke_element':
        workerReceipt = await client.act(
          {
            ...baseParams,
            ...(action.automationId === undefined ? {} : { automationId: action.automationId }),
            ...(action.name === undefined ? {} : { name: action.name }),
            ...(action.controlType === undefined ? {} : { controlType: action.controlType }),
            ...(action.pattern === undefined ? {} : { pattern: action.pattern }),
          },
          signal,
        )
        break
      case 'set_value':
        workerReceipt = await client.act(
          {
            ...baseParams,
            ...(action.automationId === undefined ? {} : { automationId: action.automationId }),
            ...(action.name === undefined ? {} : { name: action.name }),
            ...(action.controlType === undefined ? {} : { controlType: action.controlType }),
            text: action.text,
          },
          signal,
        )
        break
    }

    const flat: Record<string, ObservationActionScalar> = {
      performed: typeof workerReceipt.performed === 'string' ? workerReceipt.performed : action.kind,
      platform: 'linux',
      displayServer: caps.displayServer,
      atSpi2Available: caps.atSpi2Available,
    }
    for (const [k, v] of Object.entries(workerReceipt)) {
      if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        flat[k] = v
      }
    }
    return scrubReceipt(flat)
  }

  const baseBackend: ExtendedObservationBackend = {
    supportsZoom: platform === 'linux',
    listWindows: signal => readWindows(signal),
    inspectScreen,
    senseForeground: (signal): Promise<RawForegroundSenseSample | null> => {
      if (signal.aborted) return Promise.reject(toAbortedObservationError(signal.reason))
      return delegate?.senseForeground?.(signal) ?? Promise.resolve(null)
    },
    sampleWatchThumbnail: (request, signal): Promise<RawWatchThumbnailSample | null> => {
      if (signal.aborted) return Promise.reject(toAbortedObservationError(signal.reason))
      return delegate?.sampleWatchThumbnail?.(request, signal) ?? Promise.resolve(null)
    },
    probeFocusedElement: (request, signal): Promise<FocusedElementProbe | null> => {
      if (signal.aborted) return Promise.reject(toAbortedObservationError(signal.reason))
      return delegate?.probeFocusedElement?.(request, signal) ?? Promise.resolve(null)
    },
    verifyState,
    zoomRegion,
    releaseModifiers: (signal?: AbortSignal) => {
      if (workerClient === undefined) {
        return Promise.resolve({ released: true, releasedAt: Date.now() })
      }
      return workerClient.releaseModifiers(signal)
    },
    browserTool: (toolName: string, args: Readonly<Record<string, unknown>>, signal: AbortSignal) => {
      if (platform !== 'linux') {
        return Promise.reject(new ObservationError('ACTION_DRIVER_UNAVAILABLE', 'observation: 非 Linux 平台不支持 Linux browserTool'))
      }
      return ensureWorker().browserTool(toolName, args, signal)
    },
    workerHealth: (probeDriver = false, signal?: AbortSignal): Promise<CuaWorkerHealth> => {
      if (platform !== 'linux') {
        return Promise.resolve({ ok: false, workerPid: process.pid, driverLoaded: false, available: false })
      }
      return ensureWorker().health(probeDriver, signal)
    },
    hibernate: () => {
      verifiedWindows.clear()
      lastGeometryByWindowKey.clear()
      if (ownsWorker && workerClient !== undefined) {
        workerClient.hibernate()
      }
    },
    dispose: () => {
      verifiedWindows.clear()
      lastGeometryByWindowKey.clear()
      if (ownsWorker && workerClient !== undefined) {
        const current = workerClient
        workerClient = undefined
        current.dispose()
      }
      delegate?.dispose?.()
    },
  }

  if (delegate?.performAction !== undefined) {
    return {
      ...baseBackend,
      performAction: (action, signal) => {
        if (signal.aborted) return Promise.reject(toAbortedObservationError(signal.reason))
        if (!isControlEnabled() || delegate.performAction === undefined) {
          return Promise.reject(new ObservationError('ACTION_DRIVER_UNAVAILABLE', READ_ONLY_ACTION_ERROR_MESSAGE))
        }
        return delegate.performAction(action, signal)
      },
    }
  }

  if (platform === 'linux' && (hasDynamicControl || options.enableControl === true)) {
    return {
      ...baseBackend,
      performAction: (action, signal) => executeControlAction(action, {}, signal),
      performExtendedAction: (action, dispatchOptions, signal) =>
        executeControlAction(action, dispatchOptions, signal),
    }
  }

  return baseBackend
}
