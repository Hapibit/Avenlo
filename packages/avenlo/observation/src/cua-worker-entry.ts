/**
 * Persistent isolated `@trycua/cua-driver@0.28.0` worker process & protocol dispatcher.
 * Communicates over framed NDJSON on stdin/stdout (strictly RAM-only, zero temp files),
 * maintains persistent session/snapshot/zoom state, and isolates per-call `AbortSignal` cancellation
 * without tearing down the worker process.
 */
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { ensureCurrentProcessDpiAware, loadCuaDriverModule } from './cua-driver-loader.ts'
import { executeCuaDriverAction, executeWin32FastMouseSingleStep } from './cua-worker-actions.ts'
import {
  createSerialQueue, extractFastMouseStepCandidate, fastMouseOptionsFromParams,
  parseBigIntWindowId, parseFastMouseSteps, parseToolRawJson, sameBatchFastMouseGuardKey,
  serializeCallToolPayload, serializeCuaWindow, serializeCuaWindowState,
  type CuaWorkerDispatcher, type CuaWorkerDispatcherOptions, type CuaWorkerOp, type CuaWorkerRequest,
  type CuaWorkerResponse, type CuaWorkerRoiCaptureResult, type SerializedCuaElement, type SerializedCuaWindow,
  type SerializedCuaWindowState, type SerializedDesktopState,
} from './cua-worker-protocol.ts'
import { asFiniteNumber, clampInt, errorMessage, pickDefined, setBoundedMapEntry } from './internal-utils.ts'
import { ObservationError, toAbortedObservationError } from './types.ts'
import type { CuaDriverInstance, CuaDriverModule, CuaWindowState } from './types.ts'
import { isMouseSpeedProfile, type FastMouseStep } from './types-fast-control.ts'
import { assertSignalNotAborted, isPlainObject, reportObservationUnexpectedFallback, waitWithAbortSignal } from './ui-tree-utils.ts'
import { createWin32KeyboardFfi, flushPendingClipboardRestore, tryDispatchWin32FastKeyAction, type Win32KeyboardFfi } from './win32-fast-keyboard.ts'
import { createWin32FocusManager, isGlobalShellHotkey, type Win32FocusApi } from './win32-focus.ts'
import { executeFastMouseBatch, loadWin32FastMouseFfi, type Win32MouseFfi } from './win32-fast-mouse.ts'
import { guardPointerOwner, loadPointerOwner, type PointerOwner } from './skydive-pointer.ts'
import { captureRoiGrayscale, loadWin32RoiCaptureFfi, type Win32RoiCaptureFfi } from './win32-fast-roi-diff.ts'
import {
  captureWin32DesktopState,
  loadWin32DesktopCaptureFfi,
  selectVisibleForegroundWindow,
} from './win32-desktop-capture.ts'
import {
  assertWin32SecureDesktopReady,
  drainAbortedControlOpsAndRelease,
  loadWin32ElevationProbe,
  loadWin32ModifierReleaser,
  loadWin32SecureDesktopProbe,
} from './win32-worker-guard.ts'
import {
  BrowserAddressBarBuffer,
  canonicalizeKeyboardToken,
  containsDangerousBrowserUriInValue,
  evaluateBrowserKeyboardGuard,
  hasKnownForegroundProcess,
  isAddressBarControlFocus,
  isAddressBarFocusHotkey,
  isBrowserForegroundProcess,
  isDangerousBrowserUriInput,
  type BrowserForegroundFocusInfo,
} from './skydive-structural-guards.ts'

export type {
  CuaWorkerDispatcher, CuaWorkerDispatcherOptions, CuaWorkerOp, CuaWorkerRequest, CuaWorkerResponse,
  CuaWorkerRoiCaptureResult, SerializedCuaElement, SerializedCuaWindow, SerializedCuaWindowState,
}

interface CachedSnapshotContext {
  readonly pid: number
  readonly windowId: string
  readonly tokens: ReadonlySet<string>
}

interface CachedZoomContext {
  readonly zoomId: string
  readonly pid: number
  readonly windowId: string
  readonly x1: number
  readonly y1: number
  readonly x2: number
  readonly y2: number
}

const MAX_PID_CACHE_SIZE = 512

const asString = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined
const asBoolean = (value: unknown): boolean | undefined => typeof value === 'boolean' ? value : undefined

/**
 * Create a stateful dispatcher holding the persistent `CuaDriver` instance, snapshot token map,
 * zoom bounds registry, and per-call `AbortController` map.
 * @param options - Optional loader seam for unit tests.
 * @returns Stateful {@link CuaWorkerDispatcher}.
 */
export function createCuaWorkerDispatcher(
  options: CuaWorkerDispatcherOptions & {
    readonly pointerOwner?: PointerOwner
    readonly win32KeyboardFfi?: Win32KeyboardFfi
    readonly isSecureDesktopActive?: () => boolean
    readonly focusApi?: Win32FocusApi
    readonly queryBrowserFocus?: () => Promise<BrowserForegroundFocusInfo | undefined> | BrowserForegroundFocusInfo | undefined
  } = {},
): CuaWorkerDispatcher {
  let pointerOwner = options.pointerOwner
  const focusMgr = createWin32FocusManager(options.focusApi ? { api: options.focusApi } : {})
  const addressBarBuffer = new BrowserAddressBarBuffer()
  let syntheticAddressBarWindowKey: string | undefined
  let mod: CuaDriverModule | undefined
  let driver: CuaDriverInstance | undefined
  let driverInitPromise: Promise<{ readonly mod: CuaDriverModule; readonly driver: CuaDriverInstance }> | undefined
  const inFlight = new Map<string, {
    readonly controller: AbortController
    readonly kind: 'control' | 'observe'
    readonly settled: Promise<void>
  }>()
  let disposed = false
  const CONTROL_IN_FLIGHT_OPS = new Set<CuaWorkerRequest['op']>(['act', 'batch_act', 'fast_mouse_batch', 'browser_tool', 'cursor_control'])
  const SERIAL_CONTROL_OPS = new Set<CuaWorkerRequest['op']>(['act', 'batch_act', 'fast_mouse_batch'])
  const serialControl = createSerialQueue()
  const snapshots = new Map<string, CachedSnapshotContext>()
  const zooms = new Map<string, CachedZoomContext>()
  const exePathByPid = new Map<number, string>()
  const exePathProbedPids = new Map<number, true>()
  const elevatedByPid = new Map<number, boolean>()
  const callToolDeliveryModeTools = new Set<string>()
  let zoomSeq = 0
  let cursorEnabled = false

  const checkTargetUipiElevation = (pid: number | undefined): void => {
    if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0) return
    if (options.loadCuaDriver !== undefined && options.isPidElevated === undefined) return
    const normalizedPid = Math.trunc(pid)
    let targetElevated = elevatedByPid.get(normalizedPid)
    if (targetElevated === undefined) {
      if (options.isPidElevated !== undefined) {
        targetElevated = options.isPidElevated(normalizedPid)
      } else {
        const probe = loadWin32ElevationProbe()
        targetElevated = probe !== null ? probe.isTargetElevated(normalizedPid) : false
      }
      setBoundedMapEntry(elevatedByPid, normalizedPid, targetElevated, MAX_PID_CACHE_SIZE)
    }
    if (targetElevated) {
      throw new ObservationError(
        'CONTROL_DENIED',
        `observation: 目标窗口 (pid=${String(normalizedPid)}) 以管理员权限运行（受 Windows UIPI 隔离限制，普通权限进程无法向其注入鼠标或键盘输入）；请以管理员身份启动 Avenlo 或手动完成该操作`,
      )
    }
  }

  const checkSecureDesktop = (): void => {
    const active = options.isSecureDesktopActive !== undefined ? options.isSecureDesktopActive()
      : (options.loadCuaDriver !== undefined ? false : (loadWin32SecureDesktopProbe()?.isSecureDesktopActive() ?? false))
    assertWin32SecureDesktopReady(active)
  }
  const buildPointerGuards = (src: Readonly<Record<string, unknown>>) => {
    if (src.skydivePointer !== true) return {}
    const owner = (pointerOwner ??= loadPointerOwner())
    const rawPid = asFiniteNumber(src.pid)
    const p = rawPid !== undefined ? Math.trunc(rawPid) : undefined
    const w = src.windowId !== undefined ? parseBigIntWindowId(src.windowId) : undefined
    return { assertHit: guardPointerOwner(owner, p, w, asString(src.expectedExePath)) }
  }

  const ensureDriver = async (): Promise<{ readonly mod: CuaDriverModule; readonly driver: CuaDriverInstance }> => {
    if (mod !== undefined && driver !== undefined) {
      return { mod, driver }
    }
    if (driverInitPromise === undefined) {
      driverInitPromise = loadCuaDriverModule({
        ...(options.loadCuaDriver === undefined ? {} : { loadCuaDriver: options.loadCuaDriver }),
      })
        .then(async (loaded) => {
          const instance = loaded.CuaDriver.create(undefined)
          try {
            const rawTools = await instance.listToolsJson()
            const parsedTools = parseToolRawJson(rawTools)
            const toolList = Array.isArray(parsedTools)
              ? parsedTools
              : (isPlainObject(parsedTools) && Array.isArray(parsedTools.tools) ? parsedTools.tools : [])
            for (const entry of toolList) {
              if (!isPlainObject(entry) || typeof entry.name !== 'string') continue
              const schema = isPlainObject(entry.inputSchema) ? entry.inputSchema : undefined
              const props = schema !== undefined && isPlainObject(schema.properties) ? schema.properties : undefined
              if (props !== undefined && 'delivery_mode' in props) {
                callToolDeliveryModeTools.add(entry.name)
              }
            }
          } catch (error) {
            // Best-effort tool manifest inspection; mocked drivers without listToolsJson stay compatible.
            reportObservationUnexpectedFallback('cua-worker listToolsJson inspection', error, 'policy')
          }
          mod = loaded
          driver = instance
          return { mod: loaded, driver: instance }
        })
        .catch((err: unknown) => {
          driverInitPromise = undefined
          throw err
        })
    }
    return driverInitPromise
  }

  const recordAppsExePaths = (parsed: unknown): readonly unknown[] | undefined => {
    if (!isPlainObject(parsed) || !Array.isArray(parsed.apps)) return undefined
    for (const item of parsed.apps) {
      if (!isPlainObject(item)) continue
      const pid = asFiniteNumber(item.pid)
      const launchPath = asString(item.launchPath) ?? asString(item.launch_path) ?? asString(item.bundleId) ?? asString(item.name)
      if (pid !== undefined && launchPath !== undefined && launchPath.trim().length > 0) {
        setBoundedMapEntry(exePathByPid, Math.trunc(pid), launchPath.trim(), MAX_PID_CACHE_SIZE)
      }
    }
    return parsed.apps as readonly unknown[]
  }

  const refreshExePaths = async (
    instance: CuaDriverInstance,
    requestedPids: readonly number[],
    signal: AbortSignal,
  ): Promise<void> => {
    for (const p of requestedPids) {
      if (p > 0) setBoundedMapEntry(exePathProbedPids, p, true, MAX_PID_CACHE_SIZE)
    }
    try {
      const res = await instance.callTool('list_apps', '{}', { signal })
      recordAppsExePaths(parseToolRawJson(res.rawJson))
    } catch (error) {
      // Best-effort process path enrichment; never fails window enumeration.
      reportObservationUnexpectedFallback('cua-worker list_apps exe path enrichment', error, 'policy')
    }
  }

  const recordSnapshotTokens = (state: CuaWindowState): void => {
    if (state.snapshotId === undefined || state.snapshotId.length === 0) return
    const tokens = new Set<string>()
    for (const el of state.elements ?? []) {
      if (typeof el.elementToken === 'string' && el.elementToken.length > 0) {
        tokens.add(el.elementToken)
      }
    }
    setBoundedMapEntry(snapshots, state.snapshotId, {
      pid: state.pid,
      windowId: String(state.windowId),
      tokens,
    }, 32)
  }

  const cancel = (targetId: string, reason?: string): boolean => {
    const entry = inFlight.get(targetId)
    if (entry === undefined) return false
    entry.controller.abort(toAbortedObservationError(new Error(reason ?? '操作已被撤销或中止')))
    return true
  }

  const dispose = async (): Promise<void> => {
    disposed = true
    for (const entry of inFlight.values()) entry.controller.abort(toAbortedObservationError(new Error('worker disposed')))
    flushPendingClipboardRestore()
    inFlight.clear()
    snapshots.clear()
    zooms.clear()
    exePathByPid.clear()
    exePathProbedPids.clear()
    elevatedByPid.clear()
    callToolDeliveryModeTools.clear()
    addressBarBuffer.reset()
    syntheticAddressBarWindowKey = undefined
    if (driver !== undefined) {
      const current = driver
      driver = undefined
      mod = undefined
      driverInitPromise = undefined
      await current.shutdown().catch((error: unknown) => {
        reportObservationUnexpectedFallback('cua-worker driver shutdown on reset', error, 'policy')
      })
      current.uniffiDestroy?.()
    }
  }

  const resolveFastMouseFfi = (): Win32MouseFfi | null => {
    if (options.win32MouseFfi !== undefined) return options.win32MouseFfi
    const effectivePlatform = options.fastMousePlatform ?? process.platform
    if (effectivePlatform !== 'win32' || options.loadCuaDriver !== undefined || process.env.VITEST !== undefined) {
      return null
    }
    return loadWin32FastMouseFfi()
  }

  const resolveFastKeyboardFfi = (): Win32KeyboardFfi | null => {
    if (options.win32KeyboardFfi !== undefined) return options.win32KeyboardFfi
    const effectivePlatform = options.fastMousePlatform ?? process.platform
    if (effectivePlatform !== 'win32' || options.loadCuaDriver !== undefined || process.env.VITEST !== undefined) return null
    return createWin32KeyboardFfi()
  }

  const resolveRoiCaptureFfi = (): Win32RoiCaptureFfi | null => {
    if (options.win32RoiFfi !== undefined) return options.win32RoiFfi
    const effectivePlatform = options.fastMousePlatform ?? process.platform
    if (effectivePlatform !== 'win32' || options.loadCuaDriver !== undefined || process.env.VITEST !== undefined) {
      return null
    }
    return loadWin32RoiCaptureFfi()
  }

  const resolveBrowserFocusInfo = async (
    actionKind: string,
    params: Readonly<Record<string, unknown>>,
    windowPid: number | undefined,
    targetWinId: bigint | undefined,
    expectedExePath: string | undefined,
    signal: AbortSignal,
  ): Promise<BrowserForegroundFocusInfo | undefined> => {
    if (options.queryBrowserFocus !== undefined) {
      return await options.queryBrowserFocus()
    }
    const fg = focusMgr.sampleForeground()
    const exePath = fg?.exe
      ?? expectedExePath
      ?? (windowPid !== undefined ? exePathByPid.get(windowPid) : undefined)
    const slashIdx = exePath === undefined ? -1 : Math.max(exePath.lastIndexOf('\\'), exePath.lastIndexOf('/'))
    const derivedProcessName = exePath !== undefined && exePath.length > 0
      ? (slashIdx >= 0 ? exePath.slice(slashIdx + 1) : exePath)
      : undefined
    const processName = asString(params.processName) ?? derivedProcessName
    const windowTitle = fg?.title ?? asString(params.windowTitle)
    const windowKey = fg?.hwnd
      ?? (targetWinId !== undefined ? `0x${targetWinId.toString(16)}` : undefined)
      ?? (windowPid !== undefined ? `pid:${String(windowPid)}` : undefined)

    const hasKnownForeground = hasKnownForegroundProcess(processName, exePath, windowTitle)
    if (!hasKnownForeground) {
      return { processName, exePath, windowTitle, isAddressBarFocused: undefined, windowKey }
    }
    if (!isBrowserForegroundProcess(processName, exePath, windowTitle)) {
      return { processName, exePath, windowTitle, isAddressBarFocused: false, windowKey }
    }

    let isAddressBarFocused: boolean | undefined
    if (actionKind !== 'set_value' && driver !== undefined && !signal.aborted) {
      try {
        const probeRes = await driver.callTool('get_focused_element', '{}', { signal })
        const parsed = parseToolRawJson(probeRes.rawJson)
        if (isPlainObject(parsed)) {
          isAddressBarFocused = isAddressBarControlFocus({
            controlType: asString(parsed.controlType) ?? asString(parsed.control_type),
            role: asString(parsed.role),
            name: asString(parsed.name),
            automationId: asString(parsed.automationId) ?? asString(parsed.automation_id),
          })
        }
      } catch {
        // Leave isAddressBarFocused undefined so browser/unknown foreground remains fail-closed across Layers 1–3.
        isAddressBarFocused = undefined
      }
    }
    return { processName, exePath, windowTitle, isAddressBarFocused, windowKey }
  }

  const assertBrowserKeyboardUriSafe = async (
    actionKind: string,
    params: Readonly<Record<string, unknown>>,
    windowPid: number | undefined,
    targetWinId: bigint | undefined,
    expectedExePath: string | undefined,
    signal: AbortSignal,
  ): Promise<void> => {
    if (actionKind === 'click' || actionKind === 'right_click' || actionKind === 'double_click'
      || actionKind === 'triple_click' || actionKind === 'bring_to_front') {
      addressBarBuffer.reset()
      syntheticAddressBarWindowKey = undefined
      return
    }
    if (actionKind !== 'type_text' && actionKind !== 'press_key' && actionKind !== 'hotkey' && actionKind !== 'set_value') {
      return
    }
    const focus = await resolveBrowserFocusInfo(actionKind, params, windowPid, targetWinId, expectedExePath, signal)
    assertSignalNotAborted(signal)
    const isConfirmedNonBrowser = focus !== undefined
      && hasKnownForegroundProcess(focus.processName, focus.exePath, focus.windowTitle)
      && !isBrowserForegroundProcess(focus.processName, focus.exePath, focus.windowTitle)
    if (isConfirmedNonBrowser) {
      return
    }
    const text = asString(params.text)
    const key = asString(params.key)
    const keys = Array.isArray(params.keys) ? params.keys.filter((k): k is string => typeof k === 'string') : undefined
    if ((actionKind === 'type_text' || actionKind === 'set_value') && text !== undefined && isDangerousBrowserUriInput(text)) {
      throw new ObservationError('CONTROL_DENIED', 'observation: 已拦截向浏览器前台输入危险 URI 协议 (dangerous_uri_blocked)')
    }
    const windowKey = focus?.windowKey ?? `${focus?.processName ?? ''}:${focus?.exePath ?? ''}:${focus?.windowTitle ?? ''}`
    if (focus?.isAddressBarFocused === false && syntheticAddressBarWindowKey === windowKey) {
      syntheticAddressBarWindowKey = undefined
    }
    const effectiveAddressBarFocused = focus?.isAddressBarFocused !== undefined
      ? focus.isAddressBarFocused
      : (syntheticAddressBarWindowKey !== undefined && syntheticAddressBarWindowKey === windowKey ? true : undefined)
    const verdict = evaluateBrowserKeyboardGuard({
      actionKind,
      text,
      key,
      keys,
      focus: { ...focus, windowKey, isAddressBarFocused: effectiveAddressBarFocused },
      addressBarBuffer,
    })
    if (verdict.blocked) {
      throw new ObservationError('CONTROL_DENIED', verdict.detail)
    }
    if (isAddressBarFocusHotkey(actionKind, actionKind === 'press_key' && key ? [key] : keys)) {
      syntheticAddressBarWindowKey = windowKey
      addressBarBuffer.selectAll(windowKey)
    } else if (actionKind === 'press_key' && key !== undefined) {
      const canon = canonicalizeKeyboardToken(key)
      if (canon === 'enter' || canon === 'escape' || canon === 'tab') {
        syntheticAddressBarWindowKey = undefined
      }
    }
  }

  const executeActParams = async (
    params: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> => {
    if (signal.aborted) throw toAbortedObservationError(signal.reason)
    const actionKind = asString(params.kind) ?? ''
    const pid = asFiniteNumber(params.pid)
    const rawWindowId = params.windowId
    const windowPid = pid !== undefined ? Math.trunc(pid) : undefined
    const targetWinId = rawWindowId !== undefined ? parseBigIntWindowId(rawWindowId) : undefined
    const expectedExePath = asString(params.expectedExePath)
    const displayId = asString(params.displayId) ?? 'primary'

    if (pid !== undefined && actionKind !== 'bring_to_front') checkTargetUipiElevation(pid)
    if (actionKind !== 'bring_to_front' && actionKind !== 'wait') checkSecureDesktop()
    await assertBrowserKeyboardUriSafe(actionKind, params, windowPid, targetWinId, expectedExePath, signal)

    const physical = params.skydivePointer === true
    const fastStep = extractFastMouseStepCandidate(params)
    if (fastStep !== undefined) {
      const fastFfi = resolveFastMouseFfi()
      if (fastFfi !== null) {
        return executeWin32FastMouseSingleStep({
          actionKind,
          params,
          fastStep,
          fastFfi,
          physical,
          windowPid,
          targetWinId,
          expectedExePath,
          signal,
          resolvePointerOwner: () => (pointerOwner ??= loadPointerOwner()),
          resolveRoiCaptureFfi,
          sampleForeground: () => focusMgr.sampleForeground(),
        })
      }
    }

    if (physical && (params.deliveryMode !== 'foreground' || !['type_text', 'press_key', 'hotkey'].includes(actionKind))) {
      throw new ObservationError('ACTION_DRIVER_UNAVAILABLE', '实体鼠标驱动不可用，已取消操作。')
    }
    const shellHotkey = targetWinId === undefined && isGlobalShellHotkey(actionKind, params.keys)
    const pointerGuard = physical && !shellHotkey
      ? guardPointerOwner(pointerOwner ??= loadPointerOwner(), windowPid, targetWinId, expectedExePath)
      : undefined
    if ((params.deliveryMode === 'foreground' || physical) && (actionKind === 'press_key' || actionKind === 'hotkey' || actionKind === 'type_text')) {
      const fgCheck = shellHotkey ? { ok: true as const } : await focusMgr.ensureForegroundForKeyboard(targetWinId)
      assertSignalNotAborted(signal)
      if (!fgCheck.ok) {
        throw new ObservationError('CONTROL_DENIED', `focus_lost: ${JSON.stringify({ hwnd: fgCheck.current?.hwnd, pid: fgCheck.current?.pid })}`)
      }
      pointerGuard?.()
      assertSignalNotAborted(signal)
      const fastKeyReceipt = await tryDispatchWin32FastKeyAction(actionKind, params, resolveFastKeyboardFfi(), signal, pointerGuard)
      if (fastKeyReceipt !== undefined) {
        return {
          ...fastKeyReceipt,
          ...(fgCheck.fgBefore ? { fgBefore: fgCheck.fgBefore } : {}), ...(fgCheck.fgAfter ? { fgAfter: fgCheck.fgAfter } : {}),
        }
      }
      assertSignalNotAborted(signal)
    } else pointerGuard?.()
    const { mod: loadedMod, driver: instance } = await ensureDriver()
    assertSignalNotAborted(signal)
    pointerGuard?.()

    return executeCuaDriverAction({
      actionKind,
      params,
      loadedMod,
      instance,
      windowPid,
      targetWinId,
      displayId,
      signal,
      callToolDeliveryModeTools,
      pointerGuard,
      resolveFastMouseFfi,
    })
  }

  const runOperation = async (
    req: CuaWorkerRequest,
    signal: AbortSignal,
  ): Promise<unknown> => {
    const params = req.params ?? {}
    const readyDriver = async (abortSignal: AbortSignal) => {
      const loaded = await ensureDriver()
      assertSignalNotAborted(abortSignal)
      return loaded
    }

    switch (req.op) {
      case 'cancel':
        return { cancelled: cancel(asString(params.targetId) ?? '', asString(params.reason)) }
      case 'health': {
        const probeDriver = asBoolean(params.probeDriver) === true
        if (!probeDriver && driver === undefined) {
          return { ok: true, workerPid: process.pid, driverLoaded: false, available: false }
        }
        const loaded = await readyDriver(signal)
        const meta = await loaded.driver.metadata({ signal })
        return {
          ok: true,
          workerPid: process.pid,
          driverLoaded: true,
          available: loaded.driver.isAvailable(),
          driverVersion: meta.driverVersion,
          contractVersion: meta.contractVersion,
        }
      }
      case 'list_apps': {
        const { driver: instance } = await readyDriver(signal)
        const out = await instance.callTool('list_apps', '{}', { signal })
        const apps = recordAppsExePaths(parseToolRawJson(out.rawJson))
        return apps !== undefined ? { apps } : { apps: [], rawText: out.text }
      }
      case 'list_windows': {
        focusMgr.sampleForeground()
        const { driver: instance } = await readyDriver(signal)
        const pid = asFiniteNumber(params.pid)
        const out = await instance.listWindows(
          pickDefined({ pid: pid === undefined ? undefined : Math.trunc(pid), onScreenOnly: asBoolean(params.onScreenOnly) }),
          { signal },
        )
        assertSignalNotAborted(signal)
        if (asBoolean(params.includeExePath) === true) {
          const unprobedPids = out.windows
            .map(w => w.pid)
            .filter((p): p is number => p !== undefined && p > 0 && !exePathByPid.has(p) && !exePathProbedPids.has(p))
          if (unprobedPids.length > 0) await refreshExePaths(instance, unprobedPids, signal)
        }
        let maxZ: bigint | undefined
        for (const win of out.windows) {
          if (win.zIndex !== undefined && (maxZ === undefined || win.zIndex > maxZ)) maxZ = win.zIndex
        }
        const useNativeDesktop = process.platform === 'win32'
          && options.loadCuaDriver === undefined
          && process.env.VITEST === undefined
        const liveForegroundHwnd = useNativeDesktop ? loadWin32DesktopCaptureFfi()?.getForegroundHwnd() : undefined
        const foregroundWindowId = selectVisibleForegroundWindow(out.windows, liveForegroundHwnd)
        return { windows: out.windows.map(win => serializeCuaWindow(win, maxZ, exePathByPid, foregroundWindowId)) }
      }
      case 'get_desktop_state': {
        focusMgr.sampleForeground()
        const scope = asString(params.scope) === 'all' ? 'all' : 'primary'
        const rawMonitor = asFiniteNumber(params.monitorIndex)
        const monitorIndex = rawMonitor !== undefined && Number.isInteger(rawMonitor) && rawMonitor >= 1
          ? rawMonitor
          : undefined
        const maxDimension = clampInt(Math.trunc(asFiniteNumber(params.maxDimension) ?? 1280), 64, 4096)
        const useNativeDesktop = process.platform === 'win32'
          && options.loadCuaDriver === undefined
          && process.env.VITEST === undefined
        const focusWindowId = monitorIndex === undefined ? asString(params.focusWindowId) : undefined
        if (useNativeDesktop) {
          const nativeShot = await captureWin32DesktopState({
            scope,
            maxDimension,
            ...(monitorIndex === undefined ? {} : { monitorIndex }),
            ...(focusWindowId ? { focusWindowId } : {}),
            ...(asBoolean(params.fitBudget) === true ? { fitBudget: true } : {}),
          })
          if (nativeShot.available) return nativeShot
        }
        const { driver: instance } = await readyDriver(signal)
        if (typeof instance.getDesktopState !== 'function') {
          return { available: false, images: [] } satisfies SerializedDesktopState
        }
        const ds = await instance.getDesktopState({ includeScreenshot: true, maxDimension }, { signal })
        assertSignalNotAborted(signal)
        const img = ds.images?.[0]
        if (ds.isError || img === undefined || img.dataBase64.trim().length === 0) {
          return { available: false, images: [] } satisfies SerializedDesktopState
        }
        const meta = typeof ds.structuredJson === 'string' ? parseToolRawJson(ds.structuredJson) : undefined
        const metaObj = isPlainObject(meta) ? meta : undefined
        const cropWidth = asFiniteNumber(metaObj?.screen_width) ?? asFiniteNumber(metaObj?.screenshot_width)
        const cropHeight = asFiniteNumber(metaObj?.screen_height) ?? asFiniteNumber(metaObj?.screenshot_height)
        const screenshotWidth = asFiniteNumber(metaObj?.screenshot_width) ?? cropWidth
        const screenshotHeight = asFiniteNumber(metaObj?.screenshot_height) ?? cropHeight
        return {
          available: true,
          captureLeft: 0,
          captureTop: 0,
          ...pickDefined({
            cropWidth: cropWidth !== undefined ? Math.max(1, Math.round(cropWidth)) : undefined,
            cropHeight: cropHeight !== undefined ? Math.max(1, Math.round(cropHeight)) : undefined,
            screenshotWidth: screenshotWidth !== undefined ? Math.max(1, Math.round(screenshotWidth)) : undefined,
            screenshotHeight: screenshotHeight !== undefined ? Math.max(1, Math.round(screenshotHeight)) : undefined,
          }),
          images: [{ mimeType: img.mimeType, dataBase64: img.dataBase64 }],
        } satisfies SerializedDesktopState
      }
      case 'get_window_state': {
        const { driver: instance } = await readyDriver(signal)
        const maxDimension = asFiniteNumber(params.maxDimension)
        const state = await instance.getWindowState(
          {
            pid: Math.trunc(asFiniteNumber(params.pid) ?? 0),
            windowId: parseBigIntWindowId(params.windowId),
            maxElements: Math.trunc(asFiniteNumber(params.maxElements) ?? 300),
            maxDepth: Math.trunc(asFiniteNumber(params.maxDepth) ?? 32),
            ...pickDefined({
              query: asString(params.query),
              includeAccessibilityTree: asBoolean(params.includeAccessibilityTree),
              includeScreenshot: asBoolean(params.includeScreenshot),
              maxDimension: maxDimension === undefined ? undefined : Math.trunc(maxDimension),
            }),
          },
          { signal },
        )
        assertSignalNotAborted(signal)
        recordSnapshotTokens(state)
        return serializeCuaWindowState(state)
      }
      case 'zoom': {
        const { driver: instance } = await readyDriver(signal)
        const pid = Math.trunc(asFiniteNumber(params.pid) ?? 0)
        const windowIdBig = parseBigIntWindowId(params.windowId)
        const windowIdStr = String(windowIdBig)
        const x1 = asFiniteNumber(params.x1) ?? 0
        const y1 = asFiniteNumber(params.y1) ?? 0
        const x2 = asFiniteNumber(params.x2) ?? 0
        const y2 = asFiniteNumber(params.y2) ?? 0
        const toolResult = await instance.callTool('zoom', serializeCallToolPayload({ pid, x1, y1, x2, y2 }, windowIdBig), { signal })
        assertSignalNotAborted(signal)
        zoomSeq += 1
        const zoomId = `zoom_${String(zoomSeq)}`
        setBoundedMapEntry(zooms, zoomId, { zoomId, pid, windowId: windowIdStr, x1, y1, x2, y2 }, 16)
        return {
          zoomId, pid, windowId: windowIdStr, x1, y1, x2, y2,
          text: toolResult.text, rawJson: toolResult.rawJson, isError: toolResult.isError, parsed: parseToolRawJson(toolResult.rawJson),
        }
      }
      case 'verify_state': {
        const { driver: instance } = await readyDriver(signal)
        const pid = Math.trunc(asFiniteNumber(params.pid) ?? 0)
        const windowIdBig = parseBigIntWindowId(params.windowId)
        const expect = Array.isArray(params.expect) ? params.expect : []
        const timeoutMs = asFiniteNumber(params.timeoutMs)
        const stableSamples = asFiniteNumber(params.stableSamples)
        try {
          const toolResult = await instance.callTool(
            'verify_state',
            serializeCallToolPayload(
              {
                pid,
                expect,
                ...pickDefined({
                  timeout_ms: timeoutMs === undefined ? undefined : Math.trunc(timeoutMs),
                  stable_samples: stableSamples === undefined ? undefined : Math.trunc(stableSamples),
                  include_screenshot: asBoolean(params.includeScreenshot),
                }),
              },
              windowIdBig,
            ),
            { signal },
          )
          const parsed = parseToolRawJson(toolResult.rawJson)
          if (isPlainObject(parsed)) return { ok: !toolResult.isError, ...parsed, rawText: toolResult.text }
          return { ok: !toolResult.isError, status: toolResult.isError ? 2 : 0, stable: !toolResult.isError, rawText: toolResult.text }
        } catch (err: unknown) {
          assertSignalNotAborted(signal)
          // Timeout or driver verification unavailability degrades to VerificationStatus.Unknown (2) without killing the persistent worker.
          return { ok: false, status: 2, stable: false, reason: errorMessage(err) }
        }
      }
      case 'act':
        return await executeActParams(params, signal)
      case 'batch_act': {
        const steps: readonly unknown[] = Array.isArray(params.steps) ? params.steps : []
        const batchRawSpeed = params.speedProfile ?? params.mouseSpeed
        const sharedBase = pickDefined({
          pid: asFiniteNumber(params.pid), windowId: params.windowId, displayId: asString(params.displayId),
          deliveryMode: asString(params.deliveryMode), fastMouse: asBoolean(params.fastMouse),
          mouseSpeed: isMouseSpeedProfile(batchRawSpeed) ? batchRawSpeed : undefined,
          cornerFailSafe: asBoolean(params.cornerFailSafe), dryRun: asBoolean(params.dryRun),
          skydivePointer: asBoolean(params.skydivePointer), expectedExePath: asString(params.expectedExePath),
          processName: asString(params.processName), windowTitle: asString(params.windowTitle),
        })
        const completedSteps: Readonly<Record<string, unknown>>[] = []
        const failBatch = (stepIndex: number, action: string, code: string, error: string) => ({
          batchSucceeded: false, totalSteps: steps.length, completedCount: completedSteps.length, completedSteps,
          failedStep: { stepIndex, action, code, error },
        })
        const fastFfi = resolveFastMouseFfi()
        for (let idx = 0; idx < steps.length; idx += 1) {
          assertSignalNotAborted(signal)
          const rawStep = steps[idx]
          if (!isPlainObject(rawStep)) return failBatch(idx, 'wait', 'INVALID_ACTION', 'observation: batch 步骤格式无效')
          const mergedFirst = { ...sharedBase, ...rawStep }
          const firstFast = fastFfi !== null ? extractFastMouseStepCandidate(mergedFirst) : undefined
          if (fastFfi !== null && firstFast !== undefined) {
            const runSteps: FastMouseStep[] = [firstFast]
            const runKinds: string[] = [asString(rawStep.kind) ?? firstFast.kind]
            const runPids: Array<number | undefined> = [asFiniteNumber(mergedFirst.pid)]
            let endIdx = idx + 1
            while (endIdx < steps.length) {
              const nextRaw = steps[endIdx]
              if (!isPlainObject(nextRaw)) break
              const nextMerged = { ...sharedBase, ...nextRaw }
              const nextFast = extractFastMouseStepCandidate(nextMerged)
              if (nextFast === undefined || !sameBatchFastMouseGuardKey(mergedFirst, nextMerged)) break
              runSteps.push(nextFast)
              runKinds.push(asString(nextRaw.kind) ?? nextFast.kind)
              runPids.push(asFiniteNumber(nextMerged.pid))
              endIdx += 1
            }
            let completedInRun = 0
            try {
              checkSecureDesktop()
              for (const stepPid of runPids) {
                if (stepPid !== undefined) checkTargetUipiElevation(stepPid)
              }
              const fastBatch = await executeFastMouseBatch(runSteps, fastFfi, {
                ...fastMouseOptionsFromParams(mergedFirst, signal),
                ...buildPointerGuards(mergedFirst),
                onStepComplete: (done) => {
                  completedInRun = done + 1
                  const doneKind = runKinds[done] ?? 'move'
                  completedSteps.push({
                    stepIndex: idx + done,
                    action: doneKind,
                    performed: doneKind === 'move' ? 'hover' : doneKind,
                    deliveryMode: 'foreground',
                    fastMouse: true,
                  })
                },
              })
              if (fastBatch.aborted) {
                if (signal.aborted) throw toAbortedObservationError(signal.reason)
                const failedIdx = idx + completedInRun
                const failedKind = runKinds[completedInRun] ?? 'move'
                return failBatch(
                  failedIdx,
                  failedKind,
                  'ABORTED',
                  fastBatch.abortDetail ?? `observation: Win32 fast mouse aborted (${fastBatch.abortReason ?? 'manual_abort'})`,
                )
              }
              idx = endIdx - 1
              continue
            } catch (err: unknown) {
              if (signal.aborted) throw toAbortedObservationError(signal.reason)
              const obsErr = err instanceof ObservationError ? err : new ObservationError('BACKEND_FAILED', errorMessage(err))
              return failBatch(idx + completedInRun, runKinds[completedInRun] ?? 'move', obsErr.code, obsErr.message)
            }
          }

          const stepAction = asString(rawStep.kind) ?? 'wait'
          try {
            if (stepAction === 'wait') {
              await waitWithAbortSignal(clampInt(asFiniteNumber(rawStep.durationMs) ?? 250, 50, 5000), signal)
              completedSteps.push({ stepIndex: idx, action: 'wait', performed: 'wait' })
            } else {
              const stepResult = await executeActParams(mergedFirst, signal)
              if (stepResult.escalated === true) {
                const reasonText = typeof stepResult.escalationReason === 'string' ? stepResult.escalationReason : 'route_unavailable'
                return failBatch(idx, stepAction, 'CONTROL_DENIED', `observation: 后台控制未送达，需要升级为前台输入 (${reasonText})`)
              }
              completedSteps.push({ stepIndex: idx, action: stepAction, ...stepResult })
            }
          } catch (err: unknown) {
            if (signal.aborted) throw toAbortedObservationError(signal.reason)
            const obsErr = err instanceof ObservationError ? err : new ObservationError('BACKEND_FAILED', errorMessage(err))
            return failBatch(idx, stepAction, obsErr.code, obsErr.message)
          }
        }
        return { batchSucceeded: true, totalSteps: steps.length, completedCount: completedSteps.length, completedSteps }
      }
      case 'fast_mouse_batch': {
        checkSecureDesktop()
        const pid = asFiniteNumber(params.pid)
        if (pid !== undefined) checkTargetUipiElevation(pid)
        const fastSteps = parseFastMouseSteps(params.steps)
        const fastFfi = resolveFastMouseFfi()
        if (fastFfi === null) {
          throw new ObservationError('ACTION_DRIVER_UNAVAILABLE', 'observation: 当前环境未启用 Win32 fast_mouse_batch 硬件直连驱动')
        }
        return await executeFastMouseBatch(fastSteps, fastFfi, {
          ...fastMouseOptionsFromParams(params, signal), ...buildPointerGuards(params),
        })
      }
      case 'roi_diff_capture': {
        const x = asFiniteNumber(params.x) ?? 0
        const y = asFiniteNumber(params.y) ?? 0
        const radius = asFiniteNumber(params.radius)
        const ffi = resolveRoiCaptureFfi()
        const sample = captureRoiGrayscale(x, y, {
          ...(radius === undefined ? {} : { radius }),
          ffi,
        })
        if (sample === undefined) {
          return { available: false, fallbackUsed: true } satisfies CuaWorkerRoiCaptureResult
        }
        return {
          available: true,
          fallbackUsed: sample.fallbackUsed,
          roiBounds: sample.roiBounds,
          captureMs: sample.captureMs,
          lumaBase64: Buffer.from(sample.luma).toString('base64'),
        } satisfies CuaWorkerRoiCaptureResult
      }
      case 'browser_tool': {
        const rawArgs = isPlainObject(params.args) ? params.args : {}
        if (containsDangerousBrowserUriInValue(rawArgs)) {
          throw new ObservationError(
            'CONTROL_DENIED',
            'observation: 已拦截 browser_tool 携带危险 URI 协议参数 (dangerous_uri_blocked)',
          )
        }
        const { driver: instance } = await readyDriver(signal)
        const argsJson = JSON.stringify(rawArgs)
        const toolResult = await instance.callTool(asString(params.toolName) ?? '', argsJson, { signal })
        return {
          text: toolResult.text, rawJson: toolResult.rawJson, isError: toolResult.isError, parsed: parseToolRawJson(toolResult.rawJson),
        }
      }
      case 'cursor_control': {
        const { driver: instance } = await readyDriver(signal)
        const action = asString(params.action) ?? 'state'
        const session = asString(params.session) ?? 'avenlo'
        if (action === 'enabled') {
          cursorEnabled = asBoolean(params.enabled) ?? false
          const res = await instance.callTool('set_agent_cursor_enabled', JSON.stringify({ session, enabled: cursorEnabled }), { signal })
          return { ok: !res.isError, enabled: cursorEnabled, rawText: res.text }
        }
        if (action === 'motion' || action === 'theme') {
          const toolName = action === 'motion' ? 'set_agent_cursor_motion' : 'set_agent_cursor_theme'
          const res = await instance.callTool(toolName, JSON.stringify({ session, ...params }), { signal })
          return { ok: !res.isError, rawText: res.text }
        }
        const res = await instance.callTool('get_agent_cursor_state', JSON.stringify({ session }), { signal })
        return { ok: !res.isError, enabled: cursorEnabled, parsed: parseToolRawJson(res.rawJson), rawText: res.text }
      }
      case 'release_modifiers': {
        let abortedCount = 0
        const abortedSettled: Promise<void>[] = []
        for (const [id, entry] of inFlight.entries()) {
          if (id !== req.id && entry.kind === 'control') {
            entry.controller.abort(toAbortedObservationError(new Error('co-drive interrupted: release_modifiers')))
            abortedSettled.push(entry.settled)
            abortedCount += 1
          }
        }
        const releaseAllOs = (): boolean => (
          options.releaseOsModifiers !== undefined
            ? options.releaseOsModifiers()
            : (loadWin32ModifierReleaser()?.releaseAll() ?? false)
        )
        const osReleased = await drainAbortedControlOpsAndRelease(
          abortedSettled,
          options.releaseModifiersDrainTimeoutMs,
          () => disposed,
          releaseAllOs,
        )
        return {
          released: osReleased,
          osReleased,
          abortedCount,
          modifiers: ['Control', 'Shift', 'Alt', 'Meta'],
          releasedAt: Date.now(),
        }
      }
      case 'end_session': {
        snapshots.clear()
        zooms.clear()
        if (asBoolean(params.shutdownDriver) === true) {
          await dispose()
        }
        return { ended: true }
      }
    }
  }

  const dispatch = async (req: CuaWorkerRequest, externalSignal?: AbortSignal): Promise<unknown> => {
    if (req.op === 'cancel') {
      const targetId = asString(req.params?.targetId) ?? ''
      return { cancelled: cancel(targetId, asString(req.params?.reason)) }
    }
    if (externalSignal?.aborted) {
      throw toAbortedObservationError(externalSignal.reason)
    }
    const callController = new AbortController()
    const settled = Promise.withResolvers<void>()
    inFlight.set(req.id, {
      controller: callController,
      kind: CONTROL_IN_FLIGHT_OPS.has(req.op) ? 'control' : 'observe',
      settled: settled.promise,
    })
    const onExternalAbort = (): void => {
      callController.abort(toAbortedObservationError(externalSignal?.reason))
    }
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true })
    try {
      const combined = externalSignal === undefined
        ? callController.signal
        : AbortSignal.any([externalSignal, callController.signal])
      const exec = () => {
        if (combined.aborted) throw toAbortedObservationError(combined.reason)
        return runOperation(req, combined)
      }
      return await (SERIAL_CONTROL_OPS.has(req.op) ? serialControl(exec) : exec())
    } finally {
      externalSignal?.removeEventListener('abort', onExternalAbort)
      inFlight.delete(req.id)
      settled.resolve()
    }
  }

  return { dispatch, cancel, dispose }
}

function writeNdjsonLine(payload: unknown): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`)
}

function serializeWorkerError(error: unknown): { readonly error: string; readonly errorCode?: string } {
  if (error instanceof ObservationError) {
    return { error: error.message, errorCode: error.code }
  }
  if (error instanceof Error) {
    return { error: error.message }
  }
  return { error: String(error) }
}

function runWorkerProcess(): void {
  if (process.platform === 'win32' && process.env.VITEST === undefined) {
    ensureCurrentProcessDpiAware()
  }
  const dispatcher = createCuaWorkerDispatcher()
  const rl = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY })

  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (trimmed.length === 0) return
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      writeNdjsonLine({ id: '', ok: false, errorCode: 'BACKEND_FAILED', error: 'Invalid worker NDJSON request' })
      return
    }
    if (!isPlainObject(parsed) || typeof parsed.id !== 'string' || typeof parsed.op !== 'string') {
      writeNdjsonLine({ id: '', ok: false, errorCode: 'BACKEND_FAILED', error: 'Malformed worker request envelope' })
      return
    }
    const req: CuaWorkerRequest = {
      id: parsed.id,
      op: parsed.op as CuaWorkerOp,
      ...(isPlainObject(parsed.params) ? { params: parsed.params } : {}),
    }
    void dispatcher
      .dispatch(req)
      .then((result) => {
        writeNdjsonLine({ id: req.id, ok: true, result } satisfies CuaWorkerResponse)
      })
      .catch((error: unknown) => {
        const serialized = serializeWorkerError(error)
        writeNdjsonLine({
          id: req.id,
          ok: false,
          error: serialized.error,
          ...(serialized.errorCode === undefined ? {} : { errorCode: serialized.errorCode }),
        } satisfies CuaWorkerResponse)
      })
  })

  const shutdown = (): void => {
    void dispatcher.dispose().finally(() => {
      process.exit(0)
    })
  }

  rl.on('close', shutdown)
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
  writeNdjsonLine({ type: 'ready', pid: process.pid })
}

const isWorkerCli = process.argv.includes('--cua-worker')
  || (process.argv[1] !== undefined
    && resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase())

if (isWorkerCli) {
  runWorkerProcess()
}
