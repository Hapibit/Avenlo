/** Safe default local read-only desktop inspector with persistent PowerShell host, DPI-aware PNG capture, and target confinement. */
import {
  assertSignalNotAborted,
  DEFAULT_PERSISTENT_IDLE_MS,
  PersistentPowerShellHost,
  runPowerShellQuery,
} from './backend-win32-exec.ts'
import type {
  PersistentPowerShellChild,
  PersistentPowerShellCommand,
  PersistentPowerShellHostOptions,
  PersistentPowerShellResponse,
} from './backend-win32-exec.ts'
import {
  ALLOWED_UIA_PATTERNS,
  assertWindowScopedHotkeyAllowed,
  buildPersistentPowerShellBootstrapScript,
  buildPowerShellScreenshotQuery,
  buildPowerShellUiTreeQuery,
  buildPowerShellWindowQuery,
  DEFAULT_SCREENSHOT_TIMEOUT_MS,
  DEFAULT_STANDARD_SCREENSHOT_DIMENSION,
  DEFAULT_WINDOW_LIMIT,
  mapImageCoordsToScreen,
  MAX_SCREENSHOT_DIMENSION,
  MAX_SCREENSHOT_PNG_BYTES,
  MAX_UI_IDENTIFIER_CODEPOINTS,
  MAX_UI_TREE_DEPTH,
  MAX_UI_TREE_ELEMENTS,
  MAX_UI_TREE_VISITED,
  normalizeHotkeyVirtualKeys,
  normalizeSinglePressKey,
  normalizeWindowsSendKey,
  parsePowerShellFocusProbeJson,
  parsePowerShellScreenshotJson,
  parsePowerShellSenseJson,
  parsePowerShellUiTreeJson,
  parsePowerShellWatchThumbJson,
  parsePowerShellWindowsJson,
  scrubUiSecretValue,
  UI_TREE_TIMEOUT_MS,
} from './backend-win32-scripts.ts'
import type { ParsedPowerShellScreenshot } from './backend-win32-scripts.ts'
import {
  collapseTargetWhitespace,
  normalizeProcessKey,
  parseScreenScope,
  parseWindowTargetSelector,
  type ScreenScope,
} from './screen-target.ts'
import { ObservationError, READ_ONLY_ACTION_ERROR_MESSAGE, toAbortedObservationError } from './types.ts'
import type {
  FocusedElementProbe,
  LocalObservationBackendOptions,
  ObservationAction,
  ObservationActionScalar,
  ObservationBackend,
  ObservedWindow,
  RawForegroundSenseSample,
  RawWatchThumbnailSample,
  ScreenInspectionRequest,
  ScreenInspectionResult,
  UiTreeSnapshot,
} from './types.ts'

export {
  ALLOWED_UIA_PATTERNS,
  assertWindowScopedHotkeyAllowed,
  buildPersistentPowerShellBootstrapScript,
  buildPowerShellScreenshotQuery,
  buildPowerShellUiTreeQuery,
  buildPowerShellWindowQuery,
  DEFAULT_PERSISTENT_IDLE_MS,
  DEFAULT_SCREENSHOT_TIMEOUT_MS,
  DEFAULT_STANDARD_SCREENSHOT_DIMENSION,
  mapImageCoordsToScreen,
  MAX_SCREENSHOT_DIMENSION,
  MAX_SCREENSHOT_PNG_BYTES,
  MAX_UI_IDENTIFIER_CODEPOINTS,
  MAX_UI_TREE_DEPTH,
  MAX_UI_TREE_ELEMENTS,
  MAX_UI_TREE_VISITED,
  normalizeHotkeyVirtualKeys,
  normalizeSinglePressKey,
  normalizeWindowsSendKey,
  parsePowerShellFocusProbeJson,
  parsePowerShellScreenshotJson,
  parsePowerShellSenseJson,
  parsePowerShellUiTreeJson,
  parsePowerShellWatchThumbJson,
  parsePowerShellWindowsJson,
  PersistentPowerShellHost,
  UI_TREE_TIMEOUT_MS,
}
export type {
  ParsedPowerShellScreenshot,
  PersistentPowerShellChild,
  PersistentPowerShellCommand,
  PersistentPowerShellHostOptions,
  PersistentPowerShellResponse,
}

const DEFAULT_TIMEOUT_MS = 5000
const ASCII_WORD_CHAR = /^[A-Za-z0-9]$/u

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

/**
 * Filter visible windows to those matching `target`.
 * Supports structured selectors (`pid:<id>`, `process:<name>`, `title:<exact>`) and rejects wildcards (`*`, `?`)
 * or overly broad window targets shorter than 2 characters.
 * For fallback queries, exact `id` / `processName` / `title` matches take precedence; otherwise word-boundary matching
 * prevents substring false positives such as `'code'` matching `'Barcode Reader'`.
 * When `target` is empty or an explicit screen selector, returns a shallow copy of all `windows`.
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

/**
 * Create the safe default local observation backend.
 * On `win32`, lazily spawns a resident `PersistentPowerShellHost` (or invokes an injected test runner when supplied)
 * and—when `inspectScreen` runs with `includeScreenshot !== false`—captures a DPI-aware PNG screenshot of the matched
 * window or explicit screen, falling back cleanly to window metadata when no interactive desktop is available.
 * @param options - Platform, limits, and optional delegate/runner overrides.
 * @returns Configured {@link ObservationBackend}.
 */
export function createLocalObservationBackend(
  options: LocalObservationBackendOptions & { readonly persistentHost?: PersistentPowerShellHost } = {},
): ObservationBackend {
  const platform = options.platform ?? process.platform
  const windowListLimit = Math.min(100, Math.max(1, Math.trunc(options.windowListLimit ?? DEFAULT_WINDOW_LIMIT)))
  const commandTimeoutMs = Math.min(30_000, Math.max(500, Math.trunc(options.commandTimeoutMs ?? DEFAULT_TIMEOUT_MS)))
  const screenshotTimeoutMs = Math.min(
    30_000,
    Math.max(500, Math.trunc(options.screenshotTimeoutMs ?? DEFAULT_SCREENSHOT_TIMEOUT_MS)),
  )
  const maxScreenshotDimension = Math.min(
    MAX_SCREENSHOT_DIMENSION,
    Math.max(64, Math.trunc(options.maxScreenshotDimension ?? MAX_SCREENSHOT_DIMENSION)),
  )
  const customRunner = options.execPowerShell ?? options.execCommand
  const delegate = options.delegate
  const persistentHost = options.persistentHost ?? (
    delegate === undefined && customRunner === undefined && platform === 'win32'
      ? new PersistentPowerShellHost({
        idleTimeoutMs: options.idleTimeoutMs ?? DEFAULT_PERSISTENT_IDLE_MS,
      })
      : undefined
  )

  const readWindows = async (signal: AbortSignal, scope?: ScreenScope): Promise<readonly ObservedWindow[]> => {
    if (signal.aborted) throw toAbortedObservationError(signal.reason)
    if (delegate !== undefined) {
      return delegate.listWindows(signal)
    }
    if (platform !== 'win32') {
      return []
    }
    if (persistentHost !== undefined) {
      const response = await persistentHost.execute(
        {
          op: 'windows',
          limit: windowListLimit,
          ...(scope === undefined ? {} : { scope }),
        },
        commandTimeoutMs,
        signal,
      )
      assertSignalNotAborted(signal)
      return parsePowerShellWindowsJson(response.stdout ?? '')
    }
    const runner = customRunner ?? runPowerShellQuery
    const stdout = await runner(buildPowerShellWindowQuery(windowListLimit, scope), commandTimeoutMs, signal)
    assertSignalNotAborted(signal)
    return parsePowerShellWindowsJson(stdout)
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
    const screen = parseScreenScope(rawTarget)
    const resolvedTarget = screen?.label ?? parseWindowTargetSelector(rawTarget).label
    const allWindows = await readWindows(signal, screen)
    const windows = filterTargetWindows(allWindows, resolvedTarget)
    const activeWindow = windows[0]
    const baseSummary = summarizeTargetWindows(windows, resolvedTarget)

    const targetWindow = screen === undefined ? activeWindow : undefined
    const effectiveScope: ScreenScope = screen ?? { kind: 'primary', label: 'screen' }
    const shouldCaptureScreenshot =
      platform === 'win32'
      && request.includeScreenshot !== false
      && (screen !== undefined || activeWindow !== undefined)
    const shouldInspectUiTree = platform === 'win32' && request.includeUiTree === true
    const rawMaxDimension = request.maxDimension
    const effectiveMaxDimension = typeof rawMaxDimension === 'number' && Number.isFinite(rawMaxDimension)
      ? Math.min(maxScreenshotDimension, Math.max(64, Math.trunc(rawMaxDimension)))
      : maxScreenshotDimension

    let uiTree: UiTreeSnapshot | undefined
    if (shouldInspectUiTree) {
      if (screen === undefined && targetWindow === undefined) {
        uiTree = {
          windowTitle: '',
          processName: '',
          pid: 0,
          coordinateSpace: 'screen',
          truncated: false,
          visitedCount: 0,
          elapsedMs: 0,
          elements: [],
          omittedReason: 'target_window_not_found',
        }
      } else {
        try {
          let uiaStdout: string
          if (persistentHost !== undefined) {
            const uiaResponse = await persistentHost.execute(
              {
                op: 'uia',
                ...(targetWindow === undefined ? {} : { targetPid: targetWindow.id, window: targetWindow }),
                scope: effectiveScope,
              },
              commandTimeoutMs,
              signal,
            )
            uiaStdout = uiaResponse.stdout ?? ''
          } else {
            const runner = customRunner ?? runPowerShellQuery
            uiaStdout = await runner(
              buildPowerShellUiTreeQuery(targetWindow?.id, effectiveScope, targetWindow),
              commandTimeoutMs,
              signal,
            )
          }
          assertSignalNotAborted(signal)
          uiTree = parsePowerShellUiTreeJson(uiaStdout)
          if (persistentHost !== undefined && uiTree.omittedReason === 'uia_timeout') {
            persistentHost.recycle()
          }
        } catch (error: unknown) {
          assertSignalNotAborted(signal)
          uiTree = {
            windowTitle: targetWindow?.title ?? '',
            processName: targetWindow?.processName ?? '',
            pid: targetWindow?.id ?? 0,
            coordinateSpace: 'screen',
            truncated: false,
            visitedCount: 0,
            elapsedMs: 0,
            elements: [],
            omittedReason: error instanceof ObservationError && error.code === 'INVALID_TARGET'
              ? error.message
              : 'uia_subprocess_failed',
          }
        }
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

    let capture: ParsedPowerShellScreenshot
    try {
      let shotStdout: string
      if (persistentHost !== undefined) {
        const shotResponse = await persistentHost.execute(
          {
            op: 'screen',
            ...(targetWindow === undefined ? {} : { targetPid: targetWindow.id, window: targetWindow }),
            maxDimension: effectiveMaxDimension,
            scope: effectiveScope,
          },
          screenshotTimeoutMs,
          signal,
        )
        shotStdout = shotResponse.stdout ?? ''
      } else {
        const runner = customRunner ?? runPowerShellQuery
        shotStdout = await runner(
          buildPowerShellScreenshotQuery(targetWindow?.id, effectiveMaxDimension, screen, targetWindow),
          screenshotTimeoutMs,
          signal,
        )
      }
      assertSignalNotAborted(signal)
      capture = parsePowerShellScreenshotJson(shotStdout, effectiveMaxDimension)
    } catch (error: unknown) {
      assertSignalNotAborted(signal)
      capture = {
        ok: false,
        reason: error instanceof ObservationError && error.code === 'INVALID_TARGET'
          ? error.message
          : '截图子进程未能完成',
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

  const senseForeground = async (signal: AbortSignal): Promise<RawForegroundSenseSample | null> => {
    if (signal.aborted) throw toAbortedObservationError(signal.reason)
    if (delegate?.senseForeground !== undefined) {
      return delegate.senseForeground(signal)
    }
    if (platform !== 'win32' || persistentHost === undefined) {
      return null
    }
    const response = await persistentHost.execute({ op: 'sense' }, Math.min(commandTimeoutMs, 2000), signal)
    assertSignalNotAborted(signal)
    return parsePowerShellSenseJson(response.stdout ?? '')
  }

  const sampleWatchThumbnail = async (
    request: { readonly target?: string; readonly includeFrame?: boolean },
    signal: AbortSignal,
  ): Promise<RawWatchThumbnailSample | null> => {
    if (signal.aborted) throw toAbortedObservationError(signal.reason)
    if (delegate?.sampleWatchThumbnail !== undefined) {
      return delegate.sampleWatchThumbnail(request, signal)
    }
    if (platform !== 'win32' || persistentHost === undefined) {
      return null
    }
    const rawTarget = collapseTargetWhitespace(request.target ?? '')
    const screen = parseScreenScope(rawTarget)
    const resolvedTarget = screen?.label ?? parseWindowTargetSelector(rawTarget).label
    let targetWindow: ObservedWindow | undefined
    if (screen === undefined) {
      const allWindows = await readWindows(signal, undefined)
      targetWindow = filterTargetWindows(allWindows, resolvedTarget)[0]
      if (targetWindow === undefined) {
        return null
      }
    }
    const effectiveScope: ScreenScope = screen ?? { kind: 'primary', label: 'screen' }
    const response = await persistentHost.execute(
      {
        op: 'watch_thumb',
        target: resolvedTarget,
        includeFrame: request.includeFrame === true,
        scopeKind: effectiveScope.kind,
        ...(effectiveScope.kind === 'monitor' ? { monitorNumber: effectiveScope.number } : {}),
        ...(targetWindow === undefined ? {} : { targetPid: targetWindow.id, window: targetWindow }),
      },
      request.includeFrame ? screenshotTimeoutMs : Math.min(commandTimeoutMs, 2500),
      signal,
    )
    assertSignalNotAborted(signal)
    return parsePowerShellWatchThumbJson(response.stdout ?? '', resolvedTarget)
  }

  const probeFocusedElement = async (
    request: { readonly target?: string },
    signal: AbortSignal,
  ): Promise<FocusedElementProbe | null> => {
    if (signal.aborted) throw toAbortedObservationError(signal.reason)
    if (delegate?.probeFocusedElement !== undefined) {
      return delegate.probeFocusedElement(request, signal)
    }
    if (platform !== 'win32' || persistentHost === undefined) {
      return null
    }
    const response = await persistentHost.execute(
      {
        op: 'focus_probe',
        ...(request.target === undefined ? {} : { target: request.target }),
      },
      Math.min(commandTimeoutMs, 1500),
      signal,
    )
    assertSignalNotAborted(signal)
    return parsePowerShellFocusProbeJson(response.stdout ?? '')
  }

  const dispose = (): void => {
    persistentHost?.dispose()
    delegate?.dispose?.()
  }

  const baseBackend: ObservationBackend = {
    listWindows: signal => readWindows(signal, { kind: 'primary', label: 'screen' }),
    inspectScreen,
    senseForeground,
    sampleWatchThumbnail,
    probeFocusedElement,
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
  if (platform === 'win32' && persistentHost !== undefined && (hasDynamicControl || options.enableControl === true)) {
    return {
      ...baseBackend,
      performAction: async (
        action: ObservationAction,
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
        if (screen !== undefined && screen.kind !== 'primary') {
          throw new ObservationError('INVALID_ACTION', 'observation: 全部屏幕和编号屏幕仅支持只读观察')
        }
        let targetWindow: ObservedWindow | undefined
        if (screen === undefined) {
          const resolvedTarget = parseWindowTargetSelector(rawTarget).label
          const allWindows = await readWindows(signal, undefined)
          targetWindow = filterTargetWindows(allWindows, resolvedTarget)[0]
          if (targetWindow === undefined) {
            throw new ObservationError('INVALID_TARGET', 'observation: 未找到已授权的控制目标窗口或该窗口已关闭')
          }
        }
        const response = await persistentHost.execute(
          {
            op: 'act',
            action,
            ...(targetWindow === undefined ? {} : { targetPid: targetWindow.id, window: targetWindow }),
          },
          commandTimeoutMs,
          signal,
        )
        assertSignalNotAborted(signal)
        if (!isControlEnabled()) {
          throw new ObservationError('ACTION_DRIVER_UNAVAILABLE', READ_ONLY_ACTION_ERROR_MESSAGE)
        }
        return scrubActionReceipt(response.receipt ?? { performed: action.kind })
      },
    }
  }
  return baseBackend
}
