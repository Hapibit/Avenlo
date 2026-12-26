/**
 * Local desktop observation backend powered by persistent `@trycua/cua-driver@0.28.0` worker isolation,
 * `StableWindowHandle` (`HWND + PID + ExePath`) binding, background-first delivery with `ActionEscalation`,
 * multi-monitor / DPI geometry support, and pure `ui-tree-utils.ts` re-exports.
 */
import {
  clampInt, nonEmptyErrorMessage, pickDefined,
  scrubScalarReceipt, serializeAtomicActionParams, setBoundedMapEntry,
} from './internal-utils.ts'
import {
  createCachedWatchThumbSampler,
  createCachedWatchThumbSamplerAsync,
  createScopedWin32ThumbnailSampler,
  encodeBgra32ToPng,
  encodeBgra32ToPngAsync,
  type CapturedWatchThumbData,
} from './backend-watch-thumb.ts'
import { loadWin32NativeProbes } from './win32-native-probes.ts'
import {
  CuaWorkerClient, type CuaWorkerClientOptions, type CuaWorkerHealth, type ModifierReleaseReceipt,
  type CuaWorkerVerifyStateResult, type SerializedCuaWindowState,
} from './backend-cua-worker.ts'
import {
  buildDeepUiProfileKey,
  decodeSerializedDesktopScreenshot,
  decodeSerializedScreenshot,
  decodeZoomResultPng,
  DEEP_UI_INSPECTION_BUDGET,
  DEFAULT_UI_INSPECTION_BUDGET,
  filterTargetWindows,
  isFullExePath,
  mapSerializedElementsToUiTree,
  mapSerializedWindowToObserved,
  matchesStableExePath,
  MAX_CUA_ELEMENTS,
  MAX_DEEP_CUA_DEPTH,
  MAX_DEEP_CUA_ELEMENTS,
  rememberDeepUiProfile,
  resolveForegroundWindow,
  SHALLOW_UI_INSPECTION_BUDGET,
  shouldAutoEscalateUiInspection,
  summarizeTargetWindows,
  toStableWindowHandle,
  type UiInspectionBudget,
} from './backend-window-codec.ts'
import type { MouseSpeedProfile, RoiGrayscaleSample } from './types-fast-control.ts'
import { captureRoiGrayscale } from './win32-fast-roi-diff.ts'
import { SKYDIVE_CAPTURE_MAX_DIMENSION } from './frame-budget.ts'
import { WINDOW_PROBE_MAX_DIMENSION, windowProbeLuma } from './r2-highlight-png.ts'
import {
  collapseTargetWhitespace,
  normalizeProcessKey,
  parseScreenScope,
  parseWindowTargetSelector,
} from './screen-target.ts'
import { ObservationError, READ_ONLY_ACTION_ERROR_MESSAGE, toAbortedObservationError } from './types.ts'
import type {
  BatchActionDispatchResult,
  CaptureGeometry,
  ExtendedActionDispatchOptions,
  LocalObservationBackendOptions,
  ObservationAction,
  ObservationActionScalar,
  ObservationAtomicAction,
  ObservationBackend,
  ObservationErrorCode,
  ObservedWindow,
  RawWatchThumbnailSample,
  ScreenInspectionRequest,
  ScreenInspectionResult,
  StableWindowHandle,
  UiElementNode,
  ZoomInspectionRequest,
  ZoomInspectionResult,
  UiTreeSnapshot,
} from './types.ts'
import {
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
} from './ui-tree-utils.ts'
import type {
  ParsedPowerShellScreenshot,
  ParsedScreenshotEnvelope,
  SomAnnotationElement,
} from './ui-tree-utils.ts'

/** Platform hook & behavior specification driving {@link createCuaWorkerObservationBackend}. */
export interface CuaWorkerBackendSpec<TEnv = undefined> {
  readonly targetPlatform: NodeJS.Platform
  readonly defaultElementRole: string
  readonly emptyFrameReason: string
  readonly driverFailedReason: string
  readonly unsupportedZoomMessage: string
  readonly zoomNotFoundMessage: string
  readonly windowNotFoundMessage: string
  readonly unsupportedControlMessage?: string
  readonly unsupportedBrowserToolMessage?: string
  readonly unsupportedPlatformSummary?: string
  readonly listWindowsIncludeExePath?: boolean
  readonly resolveWindowBeforeWait?: boolean
  readonly useDelegateStrictControl?: boolean
  readonly includeNativeProbes?: boolean
  readonly supportsBatchAndBringToFront?: boolean
  readonly forwardSomAnnotated?: boolean
  readonly decodeIncludesHwnd?: boolean
  readonly defaultDeliveryModeForScreen?: 'foreground' | 'background'
  readonly invalidateStaleWindowOnActError?: boolean
  readonly omitImplicitDeliveryMode?: boolean
  readonly guardUnsupportedPlatformHealth?: boolean
  readonly missingWindowFallsThrough?: boolean
  readonly prepareEnv?: (signal: AbortSignal) => Promise<TEnv> | TEnv
  readonly canReadWindowsEnv?: (env: TEnv) => boolean
  readonly earlyInspectResult?: (
    resolvedTarget: string,
    request: ScreenInspectionRequest,
    env: TEnv,
  ) => ScreenInspectionResult | undefined
  readonly formatNoWorkSummary?: (baseSummary: string, env: TEnv) => string
  readonly shouldInspectAccessibilityTree?: (requested: boolean, env: TEnv) => boolean
  readonly omittedUiTreeReason?: (env: TEnv, state: SerializedCuaWindowState) => string | undefined
  readonly formatCaptureSummary: (
    baseSummary: string,
    capture: ParsedScreenshotEnvelope,
    env: TEnv,
  ) => string
  readonly guardOperation?: (kind: 'observe' | 'control', signal: AbortSignal) => Promise<void>
  readonly checkBackgroundEscalation?: (
    action: ObservationAction,
    env: TEnv,
  ) => { readonly reason: string; readonly extraReceipt?: Readonly<Record<string, ObservationActionScalar>> } | undefined
  readonly extraControlReceipt?: (env: TEnv) => Readonly<Record<string, ObservationActionScalar>>
}

export type {
  BatchActionDispatchResult,
  BatchStepDispatchOptions,
  ExtendedActionDispatchOptions,
  ZoomInspectionRequest,
  ZoomInspectionResult,
} from './types.ts'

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
  releaseModifiers?(signal?: AbortSignal): Promise<ModifierReleaseReceipt>
  browserTool?(
    toolName: string,
    args: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ): Promise<{ readonly text: string; readonly rawJson: string; readonly isError: boolean; readonly parsed?: unknown }>
  workerHealth?(probeDriver?: boolean, signal?: AbortSignal): Promise<CuaWorkerHealth>
  /** Optional process startup only, with no desktop access. */
  warmWorker?(): void
}

export {
  buildDeepUiProfileKey,
  decodeZoomResultPng,
  filterTargetWindows,
  matchesStableExePath,
  MAX_CUA_ELEMENTS,
  MAX_DEEP_CUA_DEPTH,
  MAX_DEEP_CUA_ELEMENTS,
  summarizeTargetWindows,
  toStableWindowHandle,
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
      : { ...win, ...pickDefined({ exePath: preservedExePath }) }
    setBoundedMapEntry(entries, win.windowId, { window: merged, verifiedAt: timestamp }, MAX_VERIFIED_WINDOW_CACHE_SIZE)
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

export {
  createCachedWatchThumbSampler,
  createCachedWatchThumbSamplerAsync,
  createScopedWin32ThumbnailSampler,
  encodeBgra32ToPng,
  encodeBgra32ToPngAsync,
  type CapturedWatchThumbData,
}

/** Options accepted by {@link createLocalObservationBackend} plus optional worker overrides. */
export interface CreateLocalObservationBackendOptions extends LocalObservationBackendOptions {
  /** Optional custom `CuaWorkerClient` instance (for tests). */
  readonly workerClient?: CuaWorkerClient
  /** Optional worker spawn options (for tests). */
  readonly workerOptions?: Omit<CuaWorkerClientOptions, 'loadCuaDriver' | 'idleTimeoutMs'>
}

/**
 * Shared `CuaWorkerClient`-backed {@link ExtendedObservationBackend} factory parameterized by
 * platform capabilities, permission guards, and delivery/escalation hooks.
 * @param options - Platform, limits, worker client overrides, and control flags.
 * @param spec - Platform-specific hooks and error/receipt descriptors.
 * @returns Configured {@link ExtendedObservationBackend}.
 */
export function createCuaWorkerObservationBackend<TEnv = undefined>(
  options: CreateLocalObservationBackendOptions,
  spec: CuaWorkerBackendSpec<TEnv>,
): ExtendedObservationBackend {
  const platform = options.platform ?? process.platform
  const windowListLimit = clampInt(options.windowListLimit ?? DEFAULT_WINDOW_LIMIT, 1, 100)
  const maxScreenshotDimension = clampInt(options.maxScreenshotDimension ?? MAX_SCREENSHOT_DIMENSION, 64, MAX_SCREENSHOT_DIMENSION)
  const delegate = options.delegate
  const ownsWorker = options.workerClient === undefined
  let workerClient: CuaWorkerClient | undefined = options.workerClient
  const verifiedWindows = createVerifiedWindowCache()
  const lastGeometryByWindowKey = new Map<string, CaptureGeometry>()

  const recordWindowGeometry = (pid: number, windowId: string | undefined, geometry: CaptureGeometry | undefined): void => {
    if (geometry === undefined || windowId === undefined || windowId.length === 0) return
    setBoundedMapEntry(lastGeometryByWindowKey, `${String(pid)}:${windowId}`, geometry, 64)
  }

  const ensureWorker = (): CuaWorkerClient => {
    workerClient ??= new CuaWorkerClient({
      ...options.workerOptions,
      ...(options.loadCuaDriver === undefined ? {} : { loadCuaDriver: options.loadCuaDriver }),
      ...(options.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: options.idleTimeoutMs }),
    })
    return workerClient
  }

  const learnedDeepUiProfiles = new Set<string>()
  const fetchAdaptiveWindowState = async (
    params: {
      readonly pid: number
      readonly windowId: string
      readonly exePath?: string
      readonly processName?: string
      readonly windowClass?: string
      readonly query?: string
      readonly includeAccessibilityTree: boolean
      readonly includeScreenshot: boolean
      readonly maxDimension: number
      readonly shallow?: boolean
    },
    signal: AbortSignal,
  ): Promise<{ readonly state: SerializedCuaWindowState; readonly budget: UiInspectionBudget }> => {
    const shallow = params.shallow === true
    const resolvedClass = shallow
      ? params.windowClass
      : (params.windowClass ?? (useRealWin32Probes
        ? loadWin32NativeProbes(createScopedWin32ThumbnailSampler)?.getWindowClassName?.(params.windowId)
        : undefined))
    const profileKey = shallow ? undefined : buildDeepUiProfileKey(params.exePath, resolvedClass, params.processName)
    const initialBudget = shallow
      ? SHALLOW_UI_INSPECTION_BUDGET
      : (params.includeAccessibilityTree && profileKey !== undefined && learnedDeepUiProfiles.has(profileKey)
        ? DEEP_UI_INSPECTION_BUDGET
        : DEFAULT_UI_INSPECTION_BUDGET)
    const hop1 = await ensureWorker().getWindowState(
      {
        pid: params.pid,
        windowId: params.windowId,
        ...(params.query === undefined ? {} : { query: params.query }),
        includeAccessibilityTree: params.includeAccessibilityTree,
        includeScreenshot: params.includeScreenshot,
        maxElements: initialBudget.maxElements,
        maxDepth: initialBudget.maxDepth,
        maxDimension: params.maxDimension,
      },
      signal,
    )
    assertSignalNotAborted(signal)
    if (shallow || !params.includeAccessibilityTree || !shouldAutoEscalateUiInspection(hop1, initialBudget)) {
      return { state: hop1, budget: initialBudget }
    }
    const learnedKey = profileKey ?? buildDeepUiProfileKey(undefined, resolvedClass, hop1.appName)
    rememberDeepUiProfile(learnedDeepUiProfiles, learnedKey)
    const hop1HasValidScreenshot = params.includeScreenshot
      && hop1.screenshotFrameValid !== false
      && hop1.images.length > 0
      && (hop1.images[0]?.dataBase64.trim().length ?? 0) > 0
    const hop2 = await ensureWorker().getWindowState(
      {
        pid: params.pid,
        windowId: params.windowId,
        ...(params.query === undefined ? {} : { query: params.query }),
        includeAccessibilityTree: true,
        // Reuse hop-1 screenshot on hop-2 escalation to avoid duplicate capture & PNG encode latency.
        includeScreenshot: params.includeScreenshot && !hop1HasValidScreenshot,
        maxElements: DEEP_UI_INSPECTION_BUDGET.maxElements,
        maxDepth: DEEP_UI_INSPECTION_BUDGET.maxDepth,
        maxDimension: params.maxDimension,
      },
      signal,
    )
    assertSignalNotAborted(signal)
    const mergedState: SerializedCuaWindowState = hop1HasValidScreenshot
      ? {
        ...hop2,
        images: hop1.images,
        ...pickDefined({
          screenshotWidth: hop1.screenshotWidth,
          screenshotHeight: hop1.screenshotHeight,
          screenshotFrameValid: hop1.screenshotFrameValid,
          windowBounds: hop1.windowBounds ?? hop2.windowBounds,
        }),
      }
      : hop2
    return { state: mergedState, budget: DEEP_UI_INSPECTION_BUDGET }
  }

  const resolveEnv = async (signal: AbortSignal): Promise<TEnv> => {
    if (spec.prepareEnv === undefined) return undefined as TEnv
    return await spec.prepareEnv(signal)
  }

  const readWindows = async (signal: AbortSignal, includeExePath = false, preloadedEnv?: TEnv): Promise<readonly ObservedWindow[]> => {
    if (signal.aborted) throw toAbortedObservationError(signal.reason)
    if (delegate !== undefined) return delegate.listWindows(signal)
    if (platform !== spec.targetPlatform) return []
    const env = preloadedEnv === undefined ? await resolveEnv(signal) : preloadedEnv
    if (spec.canReadWindowsEnv !== undefined && !spec.canReadWindowsEnv(env)) return []
    await spec.guardOperation?.('observe', signal)
    const out = await ensureWorker().listWindows({ onScreenOnly: true, ...(includeExePath ? { includeExePath: true } : {}) }, signal)
    assertSignalNotAborted(signal)
    const windows = out.windows
      .filter(win => win.title.trim().length > 0)
      .slice(0, windowListLimit)
      .map(mapSerializedWindowToObserved)
    verifiedWindows.recordAll(windows)
    return windows
  }

  const emptyOmittedTree = (
    omittedReason: string,
    win?: ObservedWindow,
    elapsedMs = 0,
  ): UiTreeSnapshot => ({
    windowTitle: win?.title ?? '',
    processName: win?.processName ?? '',
    pid: win?.id ?? 0,
    ...(win?.windowId === undefined ? {} : { windowId: win.windowId }),
    coordinateSpace: 'screen',
    truncated: false,
    visitedCount: 0,
    elapsedMs,
    elements: [],
    omittedReason,
  })

  const inspectScreen = async (
    request: ScreenInspectionRequest,
    signal: AbortSignal,
  ): Promise<ScreenInspectionResult> => {
    if (signal.aborted) throw toAbortedObservationError(signal.reason)
    const rawTarget = collapseTargetWhitespace(request.target ?? '')
    if (delegate !== undefined) {
      const result = await delegate.inspectScreen(request, signal)
      if (!parseScreenScope(rawTarget) && parseScreenScope(result.target)) {
        throw new ObservationError('INVALID_TARGET', '窗口观察返回了屏幕范围，已拒绝显示。')
      }
      return result
    }
    const uiQuery = sanitizeUiQuery(request.uiQuery)
    const screen = parseScreenScope(rawTarget)
    const resolvedTarget = screen?.label ?? parseWindowTargetSelector(rawTarget).label

    if (platform !== spec.targetPlatform && spec.unsupportedPlatformSummary !== undefined) {
      return { target: resolvedTarget, windows: [], elementsSummary: spec.unsupportedPlatformSummary }
    }

    const env = await resolveEnv(signal)
    if (platform === spec.targetPlatform && spec.earlyInspectResult !== undefined) {
      const early = spec.earlyInspectResult(resolvedTarget, request, env)
      if (early !== undefined) return early
    }

    const isTargetPlatform = platform === spec.targetPlatform
    const effectiveMaxDimension = typeof request.maxDimension === 'number' && Number.isFinite(request.maxDimension)
      ? clampInt(request.maxDimension, 64, maxScreenshotDimension)
      : maxScreenshotDimension
    const preCaptureFullDesktop =
      screen !== undefined && isTargetPlatform && request.includeScreenshot !== false
      && typeof ensureWorker().getDesktopState === 'function'
    const desktopScope = screen !== undefined && screen.kind === 'all' ? 'all' : 'primary'
    const desktopMonitorIndex = screen !== undefined && screen.kind === 'monitor' ? screen.number : undefined
    const earlyDesktopPromise = preCaptureFullDesktop
      ? ensureWorker().getDesktopState({
        scope: desktopScope,
        ...(desktopMonitorIndex === undefined ? {} : { monitorIndex: desktopMonitorIndex }),
        maxDimension: effectiveMaxDimension,
        ...(effectiveMaxDimension === SKYDIVE_CAPTURE_MAX_DIMENSION ? { fitBudget: true } : {}),
      }, signal).catch((error: unknown) => ({ available: false as const, images: [] as const, error }))
      : undefined
    const allWindows = await readWindows(signal, false, env)
    const windows = filterTargetWindows(allWindows, resolvedTarget)
    const activeWindow = resolveForegroundWindow(windows)
    const baseSummary = summarizeTargetWindows(windows, resolvedTarget)
    const targetWindow = screen === undefined ? activeWindow : undefined
    const shouldCaptureScreenshot =
      isTargetPlatform && request.includeScreenshot !== false && (screen !== undefined || activeWindow !== undefined)
    const shouldInspectUiTree = isTargetPlatform && request.includeUiTree === true

    if (!shouldCaptureScreenshot && !shouldInspectUiTree) {
      return {
        target: resolvedTarget,
        windows,
        ...(activeWindow === undefined ? {} : { activeWindow }),
        elementsSummary: spec.formatNoWorkSummary?.(baseSummary, env) ?? baseSummary,
      }
    }

    const inspectedWindow = targetWindow ?? activeWindow
    const missingWindow = spec.missingWindowFallsThrough === true
      ? (screen === undefined && targetWindow === undefined)
      : (inspectedWindow === undefined || inspectedWindow.windowId === undefined)
    if (missingWindow) {
      return {
        target: resolvedTarget,
        windows,
        elementsSummary: baseSummary,
        ...(shouldInspectUiTree ? { uiTree: emptyOmittedTree('target_window_not_found') } : {}),
      }
    }

    let uiTree: UiTreeSnapshot | undefined
    let securityUiOverflow: readonly UiElementNode[] | undefined
    let securityUiComplete: boolean | undefined
    let capture: ParsedScreenshotEnvelope = { ok: false, reason: '未请求截图' }

    const captureFullDesktop = preCaptureFullDesktop && shouldCaptureScreenshot && earlyDesktopPromise !== undefined
    if (captureFullDesktop) {
      try {
        assertSignalNotAborted(signal)
        const desktopPromise = earlyDesktopPromise
        const uiTargetWindowId = inspectedWindow?.windowId
        const uiTreePromise = (shouldInspectUiTree && inspectedWindow !== undefined && uiTargetWindowId !== undefined)
          ? (async () => {
            const startedAt = Date.now()
            const requestAccessibilityTree = spec.shouldInspectAccessibilityTree?.(shouldInspectUiTree, env) ?? shouldInspectUiTree
            try {
              const { state, budget: uiBudget } = await fetchAdaptiveWindowState(
                {
                  pid: inspectedWindow.id,
                  windowId: uiTargetWindowId,
                  ...pickDefined({
                    exePath: inspectedWindow.exePath,
                    processName: inspectedWindow.processName,
                    windowClass: inspectedWindow.windowClass,
                    query: uiQuery,
                  }),
                  includeAccessibilityTree: requestAccessibilityTree,
                  includeScreenshot: false,
                  maxDimension: effectiveMaxDimension,
                  ...(request.shallowUiTree === true ? { shallow: true } : {}),
                },
                signal,
              )
              verifiedWindows.recordOne(inspectedWindow)
              const elapsed = Math.max(0, Date.now() - startedAt)
              const omitted = spec.omittedUiTreeReason?.(env, state)
              if (omitted !== undefined) {
                return { uiTree: emptyOmittedTree(omitted, inspectedWindow, elapsed) }
              }
              return mapSerializedElementsToUiTree(state, inspectedWindow, elapsed, uiQuery, spec.defaultElementRole, uiBudget.maxElements)
            } catch (error: unknown) {
              assertSignalNotAborted(signal)
              const reason = nonEmptyErrorMessage(error, spec.driverFailedReason)
              return { uiTree: emptyOmittedTree(reason, inspectedWindow, Math.max(0, Date.now() - startedAt)) }
            }
          })()
          : undefined
        const [desktopState, uiResult] = await Promise.all([desktopPromise, uiTreePromise])
        assertSignalNotAborted(signal)
        if (uiResult !== undefined) {
          uiTree = uiResult.uiTree
          securityUiOverflow = 'securityUiOverflow' in uiResult ? uiResult.securityUiOverflow : undefined
          securityUiComplete = 'securityUiComplete' in uiResult ? uiResult.securityUiComplete : undefined
        }
        if ('error' in desktopState && desktopState.error !== undefined) {
          capture = { ok: false, reason: nonEmptyErrorMessage(desktopState.error, spec.driverFailedReason) }
        } else if (desktopState.available) {
          capture = decodeSerializedDesktopScreenshot(desktopState, effectiveMaxDimension, spec.emptyFrameReason, activeWindow)
        }
      } catch (error: unknown) {
        assertSignalNotAborted(signal)
        capture = { ok: false, reason: nonEmptyErrorMessage(error, spec.driverFailedReason) }
      }
    }

    const needsWindowFallback = (!captureFullDesktop || !capture.ok)
    if (needsWindowFallback && inspectedWindow !== undefined && inspectedWindow.windowId !== undefined) {
      const startedAt = Date.now()
      const requestAccessibilityTree = spec.shouldInspectAccessibilityTree?.(shouldInspectUiTree, env) ?? shouldInspectUiTree
      const fetchUiTreeHere = shouldInspectUiTree && uiTree === undefined
      try {
        assertSignalNotAborted(signal)
        const { state, budget: uiBudget } = await fetchAdaptiveWindowState(
          {
            pid: inspectedWindow.id,
            windowId: inspectedWindow.windowId,
            ...pickDefined({
              exePath: inspectedWindow.exePath,
              processName: inspectedWindow.processName,
              windowClass: inspectedWindow.windowClass,
              query: uiQuery,
            }),
            includeAccessibilityTree: fetchUiTreeHere ? requestAccessibilityTree : false,
            includeScreenshot: shouldCaptureScreenshot,
            maxDimension: effectiveMaxDimension,
            ...(request.shallowUiTree === true ? { shallow: true } : {}),
          },
          signal,
        )
        if (state.pid !== inspectedWindow.id || state.windowId !== inspectedWindow.windowId) {
          throw new ObservationError('INVALID_TARGET', '窗口身份已变化，请重新观察目标窗口。')
        }
        verifiedWindows.recordOne(inspectedWindow)
        const elapsed = Math.max(0, Date.now() - startedAt)
        if (fetchUiTreeHere) {
          const omitted = spec.omittedUiTreeReason?.(env, state)
          if (omitted !== undefined) {
            uiTree = emptyOmittedTree(omitted, inspectedWindow, elapsed)
          } else {
            const tree = mapSerializedElementsToUiTree(
              state, inspectedWindow, elapsed, uiQuery, spec.defaultElementRole, uiBudget.maxElements,
            )
            uiTree = tree.uiTree
            securityUiOverflow = tree.securityUiOverflow
            securityUiComplete = tree.securityUiComplete
          }
        }
        if (shouldCaptureScreenshot) {
          capture = decodeSerializedScreenshot(state, effectiveMaxDimension, spec.emptyFrameReason, spec.decodeIncludesHwnd === true)
          if (capture.ok) {
            recordWindowGeometry(inspectedWindow.id, inspectedWindow.windowId, capture.geometry)
          }
        }
      } catch (error: unknown) {
        assertSignalNotAborted(signal)
        const reason = nonEmptyErrorMessage(error, spec.driverFailedReason)
        if (fetchUiTreeHere) {
          uiTree = emptyOmittedTree(reason, inspectedWindow, Math.max(0, Date.now() - startedAt))
        }
        if (shouldCaptureScreenshot) {
          capture = { ok: false, reason }
        }
      }
    } else if (needsWindowFallback && shouldCaptureScreenshot) {
      capture = { ok: false, reason: '无可用目标窗口句柄' }
    }

    if (!shouldCaptureScreenshot) {
      return {
        target: resolvedTarget,
        windows,
        ...(activeWindow === undefined ? {} : { activeWindow }),
        elementsSummary: baseSummary,
        ...pickDefined({ uiTree, securityUiOverflow, securityUiComplete }),
      }
    }

    return {
      target: resolvedTarget,
      windows,
      ...(activeWindow === undefined ? {} : { activeWindow }),
      elementsSummary: spec.formatCaptureSummary(baseSummary, capture, env),
      ...(capture.ok
        ? {
          screenshotPng: capture.pngBytes,
          screenshotWidth: capture.width,
          screenshotHeight: capture.height,
          ...(capture.geometry === undefined ? {} : { captureGeometry: capture.geometry }),
          ...(spec.forwardSomAnnotated === true && capture.somAnnotated === true ? { somAnnotated: true } : {}),
        }
        : {}),
      ...pickDefined({ uiTree, securityUiOverflow, securityUiComplete }),
    }
  }

  const useRealWin32Probes =
    spec.includeNativeProbes === true
    && platform === 'win32'
    && options.loadCuaDriver === undefined
    && options.workerClient === undefined
    && process.env.VITEST === undefined

  // Keyboard actions have no cursor ROI. Bind a tiny, transient CUA sample to their exact
  // authorized window. Neither a display DC nor a stale cached picture can verify an action.
  const sampleBoundWindow = async (
    target: string,
    handle: StableWindowHandle,
    signal: AbortSignal,
  ): Promise<RawWatchThumbnailSample | null> => {
    if (delegate || platform !== 'win32' || spec.targetPlatform !== platform || parseScreenScope(target)
      || parseWindowTargetSelector(target).kind === 'monitor') return null
    const { pid, windowId } = handle
    const expected = handle.exePath.trim() || handle.processName.trim()
    if (!Number.isSafeInteger(pid) || pid < 1 || !/^[1-9]\d*$/u.test(windowId) || !expected) return null
    await spec.guardOperation?.('observe', signal)
    assertSignalNotAborted(signal)
    const worker = ensureWorker()
    const { windows } = await worker.listWindows({ pid, onScreenOnly: true, includeExePath: isFullExePath(expected) }, signal)
    assertSignalNotAborted(signal)
    const win = windows.find(w => w.pid === pid && w.windowId === windowId)
    if (!win || !win.isOnScreen || win.minimized || !win.appName.trim()
      || normalizeProcessKey(win.appName) !== normalizeProcessKey(handle.processName)
      || (isFullExePath(expected) && !isFullExePath(win.exePath))
      || !matchesStableExePath(win.exePath, expected, win.appName)) return null
    const observed = mapSerializedWindowToObserved(win)
    if (!filterTargetWindows([observed], target).length) return null
    const limit = Math.min(maxScreenshotDimension, WINDOW_PROBE_MAX_DIMENSION)
    const state = await worker.getWindowState({
      pid, windowId, includeAccessibilityTree: false, includeScreenshot: true, maxDimension: limit,
    }, signal)
    assertSignalNotAborted(signal)
    if (state.pid !== pid || state.windowId !== windowId
      || (state.appName && normalizeProcessKey(state.appName) !== normalizeProcessKey(win.appName))
      || !filterTargetWindows([{ ...observed, title: state.windowTitle ?? '' }], target).length) return null
    const image = state.images[0]
    if (state.images.length !== 1 || image?.mimeType !== 'image/png' || image.dataBase64.length > 64 * 1024) return null
    const capture = decodeSerializedScreenshot(state, limit, spec.emptyFrameReason, false)
    if (!capture.ok) return null
    const luma64x36 = windowProbeLuma(capture.pngBytes, capture.width, capture.height)
    return luma64x36 ? { target, luma64x36 } : null
  }

  const runSensorProbe = <TRes>(
    delegateCall: () => Promise<TRes | null> | undefined,
    nativeCall: () => Promise<TRes | null> | TRes | null,
    signal: AbortSignal,
  ): Promise<TRes | null> => {
    if (signal.aborted) return Promise.reject(toAbortedObservationError(signal.reason))
    const pending = delegateCall()
    if (pending !== undefined) return pending
    if (!useRealWin32Probes) return Promise.resolve(null)
    return Promise.resolve(nativeCall())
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
    if (platform !== spec.targetPlatform) {
      return { ok: false, status: 2, stable: false, reason: 'unsupported_platform' }
    }
    await spec.guardOperation?.('observe', signal)
    return ensureWorker().verifyState(input, signal)
  }

  const zoomRegion = async (
    request: ZoomInspectionRequest,
    signal: AbortSignal,
  ): Promise<ZoomInspectionResult> => {
    if (signal.aborted) throw toAbortedObservationError(signal.reason)
    if (platform !== spec.targetPlatform) {
      throw new ObservationError('ACTION_DRIVER_UNAVAILABLE', spec.unsupportedZoomMessage)
    }
    await spec.guardOperation?.('observe', signal)
    let pid = request.pid
    let windowId = request.windowId
    if (pid === undefined || windowId === undefined) {
      const allWindows = await readWindows(signal)
      const filtered = request.target !== undefined && request.target.trim().length > 0
        ? filterTargetWindows(allWindows, request.target)
        : allWindows
      const matched = resolveForegroundWindow(filtered)
      if (matched === undefined || matched.windowId === undefined) {
        throw new ObservationError('INVALID_TARGET', spec.zoomNotFoundMessage)
      }
      pid = matched.id
      windowId = matched.windowId
    }
    const zoomOut = await ensureWorker().zoom(
      { pid, windowId, x1: request.x1, y1: request.y1, x2: request.x2, y2: request.y2 },
      signal,
    )
    if (zoomOut.pid !== pid || zoomOut.windowId !== windowId) throw new ObservationError('INVALID_TARGET', spec.zoomNotFoundMessage)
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
  const isDelegateControlAllowed: () => boolean = typeof options.enableControl === 'function'
    ? options.enableControl
    : () => options.enableControl !== false

  const handleWorkerWindowError = async (
    error: unknown,
    usedCachedWindowHandle: boolean,
    dispatchOptions: ExtendedActionDispatchOptions,
    targetWindow: ObservedWindow | undefined,
    signal: AbortSignal,
  ): Promise<never> => {
    assertSignalNotAborted(signal)
    if (
      spec.invalidateStaleWindowOnActError === true
      && usedCachedWindowHandle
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
        throw new ObservationError(
          'INVALID_TARGET',
          'observation: 目标窗口句柄已失效或进程身份不匹配（窗口已关闭或 PID 已复用）',
          { cause: error },
        )
      }
    }
    throw error
  }

  const validateControlPreconditions = (
    rawTarget: string,
    dispatchOptions: ExtendedActionDispatchOptions,
    stepsOrAction: readonly ObservationAtomicAction[],
  ): { readonly screen: ReturnType<typeof parseScreenScope> } => {
    const screen = parseScreenScope(rawTarget)
    if (screen !== undefined && screen.kind !== 'primary' && dispatchOptions.multiMonitorConsented !== true) {
      throw new ObservationError('INVALID_ACTION', 'observation: 全部屏幕和编号屏幕仅支持只读观察')
    }
    for (const step of stepsOrAction) {
      if (step.kind === 'press_key') {
        normalizeSinglePressKey(step.key)
      } else if (step.kind === 'hotkey') {
        const vks = normalizeHotkeyVirtualKeys(step.keys)
        if (screen === undefined) assertWindowScopedHotkeyAllowed(vks)
      }
    }
    return { screen }
  }

  const resolveTargetWindowIfNeeded = async (
    screen: ReturnType<typeof parseScreenScope>,
    rawTarget: string,
    dispatchOptions: ExtendedActionDispatchOptions,
    signal: AbortSignal,
    preloadedEnv?: TEnv,
  ): Promise<{ readonly targetWindow: ObservedWindow | undefined; readonly usedCachedWindowHandle: boolean }> => {
    if (screen !== undefined) return { targetWindow: undefined, usedCachedWindowHandle: false }
    const resolved = await resolveControlTargetWindow({
      rawTarget,
      expectedHandle: dispatchOptions.targetWindowHandle,
      cache: verifiedWindows,
      readWindows: () => readWindows(signal, false, preloadedEnv),
      resolveFallbackForeground: resolveForegroundWindow,
      notFoundMessage: spec.windowNotFoundMessage,
    })
    return { targetWindow: resolved.targetWindow, usedCachedWindowHandle: resolved.usedCache }
  }

  const buildWorkerTargetFields = (
    screen: ReturnType<typeof parseScreenScope>,
    targetWindow: ObservedWindow | undefined,
    deliveryMode?: 'background' | 'foreground',
    dispatchOptions?: ExtendedActionDispatchOptions,
  ): Record<string, unknown> => {
    const resolvedSpeed: MouseSpeedProfile | undefined = dispatchOptions?.mouseSpeed
      ?? (typeof options.mouseSpeed === 'function' ? options.mouseSpeed() : options.mouseSpeed)
    const resolvedCornerFailSafe: boolean | undefined = dispatchOptions?.cornerFailSafe
      ?? (typeof options.cornerFailSafe === 'function' ? options.cornerFailSafe() : options.cornerFailSafe)
    return {
      ...(deliveryMode === undefined ? {} : { deliveryMode }),
      ...(resolvedSpeed === undefined ? {} : { mouseSpeed: resolvedSpeed }),
      ...(resolvedCornerFailSafe === undefined ? {} : { cornerFailSafe: resolvedCornerFailSafe }),
      displayId: screen !== undefined ? screen.label : (targetWindow?.displayId ?? 'primary'),
      ...(targetWindow === undefined
        ? {}
        : { pid: targetWindow.id, ...pickDefined({ windowId: targetWindow.windowId }) }),
    }
  }

  const assertControlReady = (signal: AbortSignal, requireTargetPlatform = false): void => {
    if (signal.aborted) throw toAbortedObservationError(signal.reason)
    if (requireTargetPlatform && spec.unsupportedControlMessage !== undefined && platform !== spec.targetPlatform) {
      throw new ObservationError('ACTION_DRIVER_UNAVAILABLE', spec.unsupportedControlMessage)
    }
    if (!isControlEnabled()) {
      throw new ObservationError('ACTION_DRIVER_UNAVAILABLE', READ_ONLY_ACTION_ERROR_MESSAGE)
    }
  }

  const effectiveDeliveryMode = (
    screen: ReturnType<typeof parseScreenScope>,
    dispatchOptions: ExtendedActionDispatchOptions,
  ): 'background' | 'foreground' =>
    dispatchOptions.deliveryMode ?? (screen !== undefined
      ? (spec.defaultDeliveryModeForScreen ?? 'background')
      : (platform === 'win32' ? 'foreground' : 'background'))

  const callWorkerWithWindowGuard = async <T>(
    run: () => Promise<T>,
    usedCachedWindowHandle: boolean,
    dispatchOptions: ExtendedActionDispatchOptions,
    targetWindow: ObservedWindow | undefined,
    signal: AbortSignal,
  ): Promise<T> => {
    try {
      return await run()
    } catch (error: unknown) {
      return await handleWorkerWindowError(error, usedCachedWindowHandle, dispatchOptions, targetWindow, signal)
    }
  }

  const buildStepDispatchMeta = (
    step: ObservationAtomicAction,
    elementToken: string | undefined,
    snapshotId: string | undefined,
    fromZoom: boolean | undefined,
  ): Record<string, unknown> => {
    const forwardZoom = fromZoom === true && elementToken === undefined && (!('coordinateSpace' in step) || step.coordinateSpace !== 'screen')
    return pickDefined({ elementToken, snapshotId, fromZoom: forwardZoom ? true : undefined })
  }

  const executeControlAction = async (
    action: ObservationAction,
    dispatchOptions: ExtendedActionDispatchOptions,
    signal: AbortSignal,
  ): Promise<Readonly<Record<string, ObservationActionScalar>>> => {
    assertControlReady(signal, true)
    await spec.guardOperation?.('control', signal)
    if (action.kind === 'batch') {
      throw new ObservationError('INVALID_ACTION', 'observation: batch 动作应由控制器拆分为原子步骤执行')
    }
    const rawTarget = collapseTargetWhitespace(action.target ?? 'screen')
    const { screen } = validateControlPreconditions(rawTarget, dispatchOptions, [action])

    if (action.kind === 'wait' && spec.resolveWindowBeforeWait !== true) {
      await waitWithAbortSignal(action.durationMs, signal)
      return { performed: 'wait', durationMs: action.durationMs }
    }

    const fastPrepared = dispatchOptions.fastPreparedTarget === true
      && (screen !== undefined || dispatchOptions.targetWindowHandle !== undefined)
    const env = fastPrepared ? ({} as TEnv) : await resolveEnv(signal)
    const { targetWindow, usedCachedWindowHandle } = fastPrepared
      ? {
        targetWindow: dispatchOptions.targetWindowHandle === undefined
          ? undefined
          : {
            id: dispatchOptions.targetWindowHandle.pid,
            processName: dispatchOptions.targetWindowHandle.processName,
            title: dispatchOptions.targetWindowHandle.lastTitle,
            windowId: dispatchOptions.targetWindowHandle.windowId,
            exePath: dispatchOptions.targetWindowHandle.exePath,
            isForeground: true,
          },
        usedCachedWindowHandle: dispatchOptions.targetWindowHandle !== undefined,
      }
      : await resolveTargetWindowIfNeeded(screen, rawTarget, dispatchOptions, signal, env)

    if (action.kind === 'wait') {
      await waitWithAbortSignal(action.durationMs, signal)
      assertControlReady(signal)
      return { performed: 'wait', durationMs: action.durationMs }
    }

    const deliveryMode = effectiveDeliveryMode(screen, dispatchOptions)
    if (deliveryMode === 'background' && spec.checkBackgroundEscalation !== undefined) {
      const escalated = spec.checkBackgroundEscalation(action, env)
      if (escalated !== undefined) {
        return {
          performed: action.kind,
          ...escalated.extraReceipt,
          deliveryMode: 'background',
          escalated: true,
          escalationTarget: 'foreground',
          escalationReason: escalated.reason,
        }
      }
    }

    const client = ensureWorker()
    assertControlReady(signal)
    const physical = 'skydivePointer' in dispatchOptions && dispatchOptions.skydivePointer === true
    const resolvePhysicalMeta = (dOpts: ExtendedActionDispatchOptions, win?: ObservedWindow) => {
      const h = dOpts.targetWindowHandle
      const fb = win !== undefined && win.id > 0 && win.windowId ? win : undefined
      return pickDefined({
        pid: h?.pid ?? fb?.id,
        windowId: h?.windowId ?? fb?.windowId,
        expectedExePath: h?.exePath || win?.exePath || undefined,
      })
    }
    const baseParams: Record<string, unknown> = {
      ...buildWorkerTargetFields(screen, targetWindow, deliveryMode, dispatchOptions),
      ...(targetWindow?.processName ? { processName: targetWindow.processName } : {}),
      ...(targetWindow?.title ? { windowTitle: targetWindow.title } : {}),
      ...(dispatchOptions.capturePreClickRoi === true ? { capturePreClickRoi: true } : {}),
      ...(physical
        ? { skydivePointer: true, ...resolvePhysicalMeta(dispatchOptions, targetWindow) }
        : buildStepDispatchMeta(action, dispatchOptions.elementToken, dispatchOptions.snapshotId, dispatchOptions.fromZoom)),
    }
    const workerReceipt = await callWorkerWithWindowGuard(
      () => client.act(serializeAtomicActionParams(action, baseParams), signal),
      usedCachedWindowHandle,
      dispatchOptions,
      targetWindow,
      signal,
    )
    const flat = scrubScalarReceipt(workerReceipt, {
      performed: typeof workerReceipt.performed === 'string' ? workerReceipt.performed : action.kind,
      ...spec.extraControlReceipt?.(env),
    })
    if (spec.omitImplicitDeliveryMode === true && dispatchOptions.deliveryMode === undefined && flat.escalated !== true) {
      delete flat.deliveryMode
    }
    return flat
  }

  const performBatchAction = async (
    steps: readonly ObservationAtomicAction[],
    dispatchOptions: ExtendedActionDispatchOptions,
    signal: AbortSignal,
  ): Promise<BatchActionDispatchResult> => {
    assertControlReady(signal)
    const rawTarget = collapseTargetWhitespace(steps[0]?.target ?? 'screen')
    const { screen } = validateControlPreconditions(rawTarget, dispatchOptions, steps)
    const { targetWindow, usedCachedWindowHandle } = await resolveTargetWindowIfNeeded(screen, rawTarget, dispatchOptions, signal)
    const physical = 'skydivePointer' in dispatchOptions && dispatchOptions.skydivePointer === true
    const h = dispatchOptions.targetWindowHandle
    const fb = targetWindow !== undefined && targetWindow.id > 0 && targetWindow.windowId ? targetWindow : undefined
    const physicalMeta = pickDefined({
      pid: h?.pid ?? fb?.id,
      windowId: h?.windowId ?? fb?.windowId,
      expectedExePath: h?.exePath || targetWindow?.exePath || undefined,
    })
    const serializedSteps = steps.map((step, idx) => {
      const stepOpt = dispatchOptions.stepDispatchOptions?.[idx]
      const meta = buildStepDispatchMeta(
        step,
        stepOpt?.elementToken ?? dispatchOptions.elementToken,
        stepOpt?.snapshotId ?? dispatchOptions.snapshotId,
        stepOpt?.fromZoom ?? dispatchOptions.fromZoom,
      )
      return serializeAtomicActionParams(step, physical ? { skydivePointer: true, ...physicalMeta } : meta)
    })
    const rawBatch = await callWorkerWithWindowGuard(
      () => ensureWorker().batchAct({
        ...buildWorkerTargetFields(screen, targetWindow, effectiveDeliveryMode(screen, dispatchOptions), dispatchOptions),
        ...(targetWindow?.processName ? { processName: targetWindow.processName } : {}),
        ...(targetWindow?.title ? { windowTitle: targetWindow.title } : {}),
        steps: serializedSteps,
      }, signal),
      usedCachedWindowHandle,
      dispatchOptions,
      targetWindow,
      signal,
    )

    const rawCompleted = Array.isArray(rawBatch.completedSteps) ? rawBatch.completedSteps : []
    const completedSteps = rawCompleted.map(item => (isPlainObject(item) ? scrubScalarReceipt(item) : {}))
    const rawFailed = isPlainObject(rawBatch.failedStep) ? rawBatch.failedStep : undefined
    const failedAction = typeof rawFailed?.action === 'string' ? rawFailed.action : 'wait'
    const matchedStep = steps.find(s => s.kind === failedAction) ?? steps[0]
    return {
      batchSucceeded: rawBatch.batchSucceeded === true,
      totalSteps: typeof rawBatch.totalSteps === 'number' ? rawBatch.totalSteps : steps.length,
      completedCount: typeof rawBatch.completedCount === 'number' ? rawBatch.completedCount : completedSteps.length,
      completedSteps,
      ...(rawFailed === undefined ? {} : {
        failedStep: {
          stepIndex: typeof rawFailed.stepIndex === 'number' ? rawFailed.stepIndex : completedSteps.length,
          action: matchedStep?.kind ?? 'wait',
          code: (typeof rawFailed.code === 'string' ? rawFailed.code : 'BACKEND_FAILED') as ObservationErrorCode,
          error: typeof rawFailed.error === 'string' ? scrubUiSecretValue(rawFailed.error) : 'batch step failed',
        },
      }),
    }
  }

  const bringToFront = async (window: { readonly pid: number; readonly windowId: string }, signal: AbortSignal): Promise<boolean> => {
    assertControlReady(signal)
    if (platform !== spec.targetPlatform) return false
    try {
      const res = await ensureWorker().act({ kind: 'bring_to_front', pid: window.pid, windowId: window.windowId }, signal)
      return res.performed === 'bring_to_front'
    } catch (error: unknown) {
      assertSignalNotAborted(signal)
      if (error instanceof ObservationError && error.code === 'CONTROL_DENIED') throw error
      return false
    }
  }

  const baseBackend: ExtendedObservationBackend = {
    supportsZoom: platform === spec.targetPlatform,
    listWindows: signal => readWindows(signal, spec.listWindowsIncludeExePath === true),
    inspectScreen,
    senseForeground: signal => runSensorProbe(
      () => delegate?.senseForeground?.(signal),
      () => loadWin32NativeProbes(createScopedWin32ThumbnailSampler)?.senseForeground() ?? null,
      signal,
    ),
    sampleWatchThumbnail: async (request, signal) => {
      assertSignalNotAborted(signal)
      if (request.targetWindowHandle !== undefined) {
        if (!request.target || request.includeFrame !== false) return null
        return sampleBoundWindow(request.target, request.targetWindowHandle, signal)
      }
      const sample = await runSensorProbe(
        () => delegate?.sampleWatchThumbnail?.(request, signal),
        () => loadWin32NativeProbes(createScopedWin32ThumbnailSampler)?.sampleWatchThumbnail(request) ?? null,
        signal,
      )
      assertSignalNotAborted(signal)
      if (!sample) return null
      const target = collapseTargetWhitespace(request.target ?? '') || 'screen'
      return collapseTargetWhitespace(sample.target).toLowerCase() === target.toLowerCase() ? sample : null
    },
    probeFocusedElement: (request, signal) => runSensorProbe(
      () => delegate?.probeFocusedElement?.(request, signal),
      () => loadWin32NativeProbes(createScopedWin32ThumbnailSampler)?.probeFocusedElement() ?? null,
      signal,
    ),
    probePointElement: (request, signal) => runSensorProbe(
      () => delegate?.probePointElement?.(request, signal),
      () => loadWin32NativeProbes(createScopedWin32ThumbnailSampler)?.probePointElement(request.x, request.y, request.target) ?? null,
      signal,
    ),
    sampleRoiGrayscale: async (x, y, radius = 64, signal): Promise<RoiGrayscaleSample | null> => {
      if (signal?.aborted) throw toAbortedObservationError(signal.reason)
      if (delegate?.sampleRoiGrayscale !== undefined) {
        return await delegate.sampleRoiGrayscale(x, y, radius, signal)
      }
      if (options.workerClient !== undefined && platform === spec.targetPlatform) {
        const res = await options.workerClient.sampleRoiGrayscale({ x, y, radius }, signal)
        if (!res.available || res.roiBounds === undefined || res.lumaBase64 === undefined) {
          return null
        }
        return {
          roiBounds: res.roiBounds,
          luma: new Uint8Array(Buffer.from(res.lumaBase64, 'base64')),
          captureMs: res.captureMs ?? 0,
          fallbackUsed: res.fallbackUsed,
        }
      }
      if (!useRealWin32Probes) return null
      return captureRoiGrayscale(x, y, { radius }) ?? null
    },
    verifyState,
    zoomRegion,
    releaseModifiers: signal => workerClient?.releaseModifiers(signal)
      ?? Promise.resolve({ released: false, status: 'not_needed', releasedAt: Date.now() }),
    browserTool: (toolName: string, args: Readonly<Record<string, unknown>>, signal: AbortSignal) => {
      if (spec.unsupportedBrowserToolMessage !== undefined && platform !== spec.targetPlatform) {
        return Promise.reject(new ObservationError('ACTION_DRIVER_UNAVAILABLE', spec.unsupportedBrowserToolMessage))
      }
      return ensureWorker().browserTool(toolName, args, signal)
    },
    warmWorker() {
      if (ownsWorker && !delegate && platform === spec.targetPlatform) ensureWorker().warm()
    },
    workerHealth: (probeDriver = false, signal?: AbortSignal): Promise<CuaWorkerHealth> => {
      if (spec.guardUnsupportedPlatformHealth === true && platform !== spec.targetPlatform) {
        return Promise.resolve({ ok: false, workerPid: process.pid, driverLoaded: false, available: false })
      }
      return ensureWorker().health(probeDriver, signal)
    },
    hibernate: () => {
      verifiedWindows.clear()
      lastGeometryByWindowKey.clear()
      if (ownsWorker && workerClient !== undefined) workerClient.hibernate()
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
    const inputDelegate: ExtendedObservationBackend = delegate
    return {
      ...baseBackend,
      releaseModifiers: signal => inputDelegate.releaseModifiers?.(signal)
        ?? Promise.resolve({ released: false, status: 'unconfirmed', releasedAt: Date.now() }),
      performAction: (action, signal, dispatchOptions) => {
        if (signal.aborted) return Promise.reject(toAbortedObservationError(signal.reason))
        const allowed = spec.useDelegateStrictControl === true ? isControlEnabled() : isDelegateControlAllowed()
        if (!allowed || delegate.performAction === undefined) {
          return Promise.reject(new ObservationError('ACTION_DRIVER_UNAVAILABLE', READ_ONLY_ACTION_ERROR_MESSAGE))
        }
        return delegate.performAction(action, signal, dispatchOptions)
      },
    }
  }

  if (platform === spec.targetPlatform && (hasDynamicControl || options.enableControl === true)) {
    return {
      ...baseBackend,
      performAction: (action, signal, dispatchOptions) => executeControlAction(action, dispatchOptions ?? {}, signal),
      performExtendedAction: Object.assign(executeControlAction, { verifiedPointer: spec.targetPlatform === 'win32' }),
      ...(spec.supportsBatchAndBringToFront === true ? { performBatchAction, bringToFront } : {}),
    }
  }

  return baseBackend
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
  return createCuaWorkerObservationBackend(options, {
    targetPlatform: 'win32',
    defaultElementRole: 'control',
    emptyFrameReason: '当前桌面会话未返回图像帧',
    driverFailedReason: 'driver_inspection_failed',
    unsupportedZoomMessage: 'observation: 当前平台不支持区域放大采集',
    zoomNotFoundMessage: 'observation: 未找到可放大观察的目标窗口',
    windowNotFoundMessage: 'observation: 未找到已授权的控制目标窗口或该窗口已关闭',
    listWindowsIncludeExePath: true,
    resolveWindowBeforeWait: true,
    useDelegateStrictControl: false,
    includeNativeProbes: true,
    supportsBatchAndBringToFront: true,
    forwardSomAnnotated: true,
    decodeIncludesHwnd: true,
    defaultDeliveryModeForScreen: 'foreground',
    invalidateStaleWindowOnActError: true,
    omitImplicitDeliveryMode: true,
    missingWindowFallsThrough: true,
    formatCaptureSummary: (baseSummary, capture) =>
      capture.ok
        ? `${baseSummary}（已采集屏幕图像 ${String(capture.width)}x${String(capture.height)} PNG）`
        : `${baseSummary}（未能采集屏幕图像：${capture.reason}；已回退为纯窗口元数据）`,
  })
}
