/**
 * Persistent isolated `@trycua/cua-driver@0.28.0` worker process & protocol dispatcher.
 * Communicates over framed NDJSON on stdin/stdout (strictly RAM-only, zero temp files),
 * maintains persistent session/snapshot/zoom state, and isolates per-call `AbortSignal` cancellation
 * without tearing down the worker process.
 */
import { createInterface } from 'node:readline'
import { setImmediate as yieldForInput } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { ensureCurrentProcessDpiAware, loadCuaDriverModule } from './cua-driver-loader.ts'
import {
  createSerialQueue, ESCALATION_REASONS, ESCALATION_TARGETS, parseBigIntWindowId, parseFastMouseSteps,
  parseToolRawJson, serializeCallToolPayload, serializeCuaWindow, serializeCuaWindowState, toFastMouseStepFromActParams,
  type CuaWorkerDispatcher, type CuaWorkerDispatcherOptions, type CuaWorkerOp, type CuaWorkerRequest,
  type CuaWorkerResponse, type CuaWorkerRoiCaptureResult, type SerializedCuaElement, type SerializedCuaWindow,
  type SerializedCuaWindowState, type SerializedDesktopState,
} from './cua-worker-protocol.ts'
import { asFiniteNumber, clampInt, errorMessage, pickDefined, setBoundedMapEntry } from './internal-utils.ts'
import { ObservationError, toAbortedObservationError } from './types.ts'
import type { CuaActionResult, CuaDriverInstance, CuaDriverModule, CuaWindowState } from './types.ts'
import { isMouseSpeedProfile, type FastMousePoint, type FastMouseStep } from './types-fast-control.ts'
import { assertSignalNotAborted, isPlainObject, reportObservationUnexpectedFallback, waitWithAbortSignal } from './ui-tree-utils.ts'
import { createWin32KeyboardFfi, flushPendingClipboardRestore, FOREGROUND_TEXT_CHUNK_UNITS, tryDispatchWin32FastKeyAction, type Win32KeyboardFfi } from './win32-fast-keyboard.ts'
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
  createPreClickRoiCaptureSlot,
  loadWin32ElevationProbe,
  loadWin32ModifierReleaser,
  loadWin32SecureDesktopProbe,
} from './win32-worker-guard.ts'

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

/** The planned endpoint alone cannot confirm where Windows put the shared cursor. */
function readConfirmedCursor(ffi: Win32MouseFfi, expected: FastMousePoint) {
  try {
    const point = ffi.getCursorPos()
    if (point && Math.abs(point.x - expected.x) <= 1 && Math.abs(point.y - expected.y) <= 1) {
      return { observedCursorX: point.x, observedCursorY: point.y }
    }
  } catch (error) {
    // The input has already been delivered. Never turn a failed visual readback into a retry.
    reportObservationUnexpectedFallback('Skydive cursor readback', error, 'process')
  }
  return undefined
}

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
  } = {},
): CuaWorkerDispatcher {
  let pointerOwner = options.pointerOwner
  const focusMgr = createWin32FocusManager(options.focusApi ? { api: options.focusApi } : {})
  let mod: CuaDriverModule | undefined
  let driver: CuaDriverInstance | undefined
  let driverInitPromise: Promise<{ readonly mod: CuaDriverModule; readonly driver: CuaDriverInstance }> | undefined
  const inFlight = new Map<string, { readonly controller: AbortController; readonly kind: 'control' | 'observe' }>()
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
    for (const entry of inFlight.values()) entry.controller.abort(toAbortedObservationError(new Error('worker disposed')))
    flushPendingClipboardRestore()
    inFlight.clear()
    snapshots.clear()
    zooms.clear()
    exePathByPid.clear()
    exePathProbedPids.clear()
    elevatedByPid.clear()
    callToolDeliveryModeTools.clear()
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

  const throwIfCallToolError = (
    performed: string,
    res: { readonly text: string; readonly rawJson: string; readonly isError: boolean },
    parsed: unknown,
  ): void => {
    if (!res.isError) return
    const rawError = isPlainObject(parsed)
      ? (typeof parsed.error === 'string' ? parsed.error : (typeof parsed.message === 'string' ? parsed.message : undefined))
      : undefined
    const detail = rawError?.trim() || res.text.trim() || 'callTool returned isError=true'
    throw new ObservationError('BACKEND_FAILED', `observation: driver ${performed} 调用失败 (${detail})`)
  }

  const escalateUnavailable = (
    performed: string,
    extra: Readonly<Record<string, unknown>> = {},
    deliveryMode = 'background',
    reason = 'route_unavailable',
  ): Record<string, unknown> => ({
    performed,
    deliveryMode,
    escalated: true,
    escalationTarget: 'foreground',
    escalationReason: reason,
    ...extra,
  })

  const normalizeCallToolOutcome = (
    performed: string,
    deliveryModeParam: string,
    res: { readonly text: string; readonly rawJson: string; readonly isError: boolean },
    extra: Readonly<Record<string, unknown>>,
  ): Record<string, unknown> => {
    const parsed = parseToolRawJson(res.rawJson)
    if (isPlainObject(parsed) && isPlainObject(parsed.escalation)) {
      const rawTarget = parsed.escalation.target
      const rawReason = parsed.escalation.reason
      return {
        performed,
        deliveryMode: deliveryModeParam,
        escalated: true,
        escalationTarget: typeof rawTarget === 'number'
          ? (ESCALATION_TARGETS[rawTarget] ?? 'foreground')
          : (typeof rawTarget === 'string' ? rawTarget : 'foreground'),
        escalationReason: typeof rawReason === 'number'
          ? (ESCALATION_REASONS[rawReason] ?? 'delivery_failed')
          : (typeof rawReason === 'string' ? rawReason : 'route_unavailable'),
        escalation: parsed.escalation,
        ...extra,
      }
    }
    if (
      deliveryModeParam === 'background'
      && ((isPlainObject(parsed) && (parsed.error === 'background_unavailable' || parsed.code === 'background_unavailable'))
        || res.text.includes('background_unavailable'))
    ) {
      return escalateUnavailable(performed, extra, deliveryModeParam, 'route_unavailable')
    }
    throwIfCallToolError(performed, res, parsed)
    return { performed, deliveryMode: deliveryModeParam, ...extra }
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

  const extractFastMouseStepCandidate = (params: Readonly<Record<string, unknown>>): FastMouseStep | undefined => {
    const deliveryMode = asString(params.deliveryMode) ?? 'background'
    if (deliveryMode !== 'foreground' || asBoolean(params.fastMouse) === false) return undefined
    const elementToken = asString(params.elementToken)
    if (elementToken !== undefined) return undefined
    const fromZoom = asBoolean(params.fromZoom) === true && asString(params.coordinateSpace) !== 'screen'
    if (fromZoom) return undefined
    return toFastMouseStepFromActParams(params)
  }

  const fastMouseOptionsFromParams = (params: Readonly<Record<string, unknown>>, signal: AbortSignal) => {
    const rawSpeed = params.mouseSpeed ?? params.speedProfile
    return {
      ...(isMouseSpeedProfile(rawSpeed) ? { speedProfile: rawSpeed } : {}),
      ...(typeof params.cornerFailSafe === 'boolean' ? { cornerFailSafe: params.cornerFailSafe } : {}),
      ...(typeof params.dryRun === 'boolean' ? { dryRun: params.dryRun } : {}),
      signal,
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

    const physical = params.skydivePointer === true
    const fastStep = extractFastMouseStepCandidate(params)
    if (fastStep !== undefined) {
      const fastFfi = resolveFastMouseFfi()
      if (fastFfi !== null) {
        const rawSpeed = params.mouseSpeed ?? params.speedProfile
        if (physical && rawSpeed !== undefined && !isMouseSpeedProfile(rawSpeed)) {
          throw new ObservationError('INVALID_ACTION', '控屏鼠标移动轨迹参数无效。')
        }
        const mouseOptions = fastMouseOptionsFromParams(params, signal)
        const effectiveMouseOptions = physical
          ? { ...mouseOptions, speedProfile: mouseOptions.speedProfile ?? 'instant' }
          : mouseOptions
        const hasCoords = fastStep.kind !== 'scroll'
          || (fastStep.x === undefined) === (fastStep.y === undefined)
        if (physical && !hasCoords) {
          throw new ObservationError('INVALID_ACTION', '控屏要求指定鼠标位置和受控移动轨迹。')
        }
        const isClickStep = fastStep.kind === 'click' || fastStep.kind === 'right_click'
          || fastStep.kind === 'double_click' || fastStep.kind === 'triple_click'
        const preClickSlot = params.capturePreClickRoi === true && isClickStep
          ? createPreClickRoiCaptureSlot(resolveRoiCaptureFfi)
          : undefined
        const resolvedOwner = physical ? (pointerOwner ??= loadPointerOwner()) : pointerOwner
        const fgBefore = focusMgr.sampleForeground()
        const fastRes = await executeFastMouseBatch([fastStep], fastFfi, {
          ...effectiveMouseOptions,
          ...(preClickSlot === undefined ? {} : { onBeforeClickDown: preClickSlot.onBeforeClickDown }),
          ...(physical ? { assertHit: guardPointerOwner(resolvedOwner, windowPid, targetWinId, expectedExePath) } : {}),
        })
        if (fastRes.aborted) {
          throw new ObservationError(
            'ABORTED',
            fastRes.abortDetail ?? `observation: Win32 fast mouse aborted (${fastRes.abortReason ?? 'manual_abort'})`,
          )
        }
        const performed = actionKind === 'move' ? 'hover' : actionKind
        const coordMeta: Record<string, unknown> = fastStep.kind === 'drag'
          ? { x: fastStep.x, y: fastStep.y, toX: fastStep.toX, toY: fastStep.toY }
          : (fastStep.kind === 'scroll' ? {} : { x: fastStep.x, y: fastStep.y })
        const abortedAfterMouse = (s: AbortSignal): boolean => s.aborted
        return {
          performed,
          deliveryMode: 'foreground',
          fastMouse: true,
          elapsedMs: fastRes.elapsedMs,
          finalX: fastRes.finalPos.x,
          finalY: fastRes.finalPos.y,
          ...(physical && fastRes.dispatchedEvents > 0 && !abortedAfterMouse(signal)
            ? readConfirmedCursor(fastFfi, fastRes.finalPos) : undefined),
          ...(fgBefore ? { fgBefore } : {}),
          ...((fgAfter => fgAfter ? { fgAfter } : {})(focusMgr.sampleForeground())),
          ...preClickSlot?.readFields(),
          ...coordMeta,
        }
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
      if (!fgCheck.ok) {
        throw new ObservationError('CONTROL_DENIED', `focus_lost: ${JSON.stringify({ hwnd: fgCheck.current?.hwnd, pid: fgCheck.current?.pid })}`)
      }
      pointerGuard?.()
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

    const cuaTarget = windowPid !== undefined && targetWinId !== undefined
      ? new loadedMod.ActionTarget.Window({ pid: windowPid, windowId: targetWinId })
      : new loadedMod.ActionTarget.Desktop({ displayId })
    const deliveryModeParam = asString(params.deliveryMode) ?? 'background'
    const deliveryMode = deliveryModeParam === 'foreground'
      ? loadedMod.InputDeliveryMode.Foreground
      : loadedMod.InputDeliveryMode.Background
    const elementToken = asString(params.elementToken)
    const snapshotId = asString(params.snapshotId)
    const fromZoom = asBoolean(params.fromZoom) === true
      && elementToken === undefined
      && asString(params.coordinateSpace) !== 'screen'

    const tokenPayload = elementToken !== undefined
      ? { element_token: elementToken, ...(snapshotId !== undefined ? { snapshot_id: snapshotId } : {}) }
      : {}
    const runNormalizedCallTool = async (
      toolName: string,
      performed: string,
      payload: Readonly<Record<string, unknown>>,
      extra: Readonly<Record<string, unknown>>,
    ): Promise<Record<string, unknown>> => {
      const res = await instance.callTool(toolName, serializeCallToolPayload(payload, targetWinId), { signal })
      return normalizeCallToolOutcome(performed, deliveryModeParam, res, extra)
    }

    const runDriverOrCallTool = async (
      toolPayload: Readonly<Record<string, unknown>>,
      extra: Readonly<Record<string, unknown>>,
      fallbackCall: () => Promise<unknown>,
    ): Promise<Record<string, unknown>> => {
      if (windowPid === undefined && deliveryModeParam === 'background') return escalateUnavailable(actionKind, extra)
      if (windowPid !== undefined && targetWinId !== undefined && callToolDeliveryModeTools.has(actionKind)) {
        return runNormalizedCallTool(actionKind, actionKind, { pid: windowPid, delivery_mode: deliveryModeParam, ...toolPayload }, extra)
      }
      await fallbackCall()
      return { performed: actionKind, deliveryMode: deliveryModeParam, ...extra }
    }

    switch (actionKind) {
      case 'click': {
        const x = asFiniteNumber(params.x) ?? 0
        const y = asFiniteNumber(params.y) ?? 0
        const button = asString(params.button) ?? 'left'
        const clickExtra = elementToken === undefined ? { x, y } : { elementToken }
        const clickOutcomeMeta = { ...clickExtra, ...pickDefined({ snapshotId }) }
        if ((fromZoom || button !== 'left') && windowPid !== undefined && targetWinId !== undefined) {
          return runNormalizedCallTool('click', 'click', {
            pid: windowPid,
            delivery_mode: deliveryModeParam,
            button,
            count: 1,
            ...(fromZoom ? { from_zoom: true } : {}),
            ...(elementToken !== undefined ? tokenPayload : { x, y }),
          }, clickOutcomeMeta)
        }
        const position = elementToken !== undefined
          ? new loadedMod.ClickPosition.Element({ elementToken })
          : new loadedMod.ClickPosition.Coordinates({ x, y })
        const clickRes: CuaActionResult = await instance.click({ target: cuaTarget, position, deliveryMode }, { signal })
        if (clickRes.escalation !== undefined) {
          return {
            performed: 'click',
            deliveryMode: deliveryModeParam,
            escalated: true,
            escalationTarget: ESCALATION_TARGETS[clickRes.escalation.target] ?? 'foreground',
            escalationReason: ESCALATION_REASONS[clickRes.escalation.reason] ?? 'delivery_failed',
            ...clickOutcomeMeta,
          }
        }
        if (clickRes.effect === 4) {
          return escalateUnavailable('click', clickExtra, deliveryModeParam, 'permission_required')
        }
        return {
          performed: 'click',
          deliveryMode: clickRes.delivery?.mode === loadedMod.InputDeliveryMode.Foreground ? 'foreground' : deliveryModeParam,
          ...clickOutcomeMeta,
        }
      }
      case 'right_click': {
        const x = asFiniteNumber(params.x) ?? 0
        const y = asFiniteNumber(params.y) ?? 0
        const clickExtra = elementToken === undefined ? { x, y } : { elementToken }
        const clickOutcomeMeta = { ...clickExtra, ...pickDefined({ snapshotId }) }
        if (windowPid !== undefined && targetWinId !== undefined) {
          return runNormalizedCallTool('click', 'right_click', {
            pid: windowPid,
            delivery_mode: deliveryModeParam,
            button: 'right',
            count: 1,
            ...(fromZoom ? { from_zoom: true } : {}),
            ...(elementToken !== undefined ? tokenPayload : { x, y }),
          }, clickOutcomeMeta)
        }
        return runNormalizedCallTool('click', 'right_click', {
          delivery_mode: deliveryModeParam,
          button: 'right',
          count: 1,
          ...(elementToken !== undefined ? tokenPayload : { x, y }),
        }, clickOutcomeMeta)
      }
      case 'double_click':
      case 'triple_click': {
        const x = asFiniteNumber(params.x) ?? 0
        const y = asFiniteNumber(params.y) ?? 0
        const button = asString(params.button) ?? 'left'
        return runNormalizedCallTool(actionKind, actionKind, {
          ...(windowPid !== undefined && targetWinId !== undefined ? { pid: windowPid } : {}),
          delivery_mode: deliveryModeParam,
          button,
          ...(fromZoom ? { from_zoom: true } : {}),
          ...(elementToken !== undefined ? tokenPayload : { x, y }),
        }, { ...(elementToken === undefined ? { x, y } : { elementToken }), ...pickDefined({ snapshotId }) })
      }
      case 'hover': {
        const x = asFiniteNumber(params.x) ?? 0
        const y = asFiniteNumber(params.y) ?? 0
        if (deliveryModeParam === 'background') return escalateUnavailable('hover', { x, y })
        await instance.moveCursor({ x, y, target: cuaTarget }, { signal })
        return { performed: 'hover', deliveryMode: 'foreground', x, y }
      }
      case 'drag': {
        const x = asFiniteNumber(params.x) ?? 0, y = asFiniteNumber(params.y) ?? 0
        const toX = asFiniteNumber(params.toX) ?? 0, toY = asFiniteNumber(params.toY) ?? 0
        return runDriverOrCallTool(
          { from_x: x, from_y: y, to_x: toX, to_y: toY, ...(fromZoom ? { from_zoom: true } : {}) },
          { x, y, toX, toY },
          () => instance.drag({ startX: x, startY: y, endX: toX, endY: toY, target: cuaTarget }, { signal }),
        )
      }
      case 'scroll': {
        const deltaX = asFiniteNumber(params.deltaX) ?? 0
        const deltaY = asFiniteNumber(params.deltaY) ?? 0
        const rawX = asFiniteNumber(params.x)
        const rawY = asFiniteNumber(params.y)
        const fallbackCursor = rawX === undefined || rawY === undefined ? resolveFastMouseFfi()?.getCursorPos() : null
        const x = rawX ?? fallbackCursor?.x ?? 0
        const y = rawY ?? fallbackCursor?.y ?? 0
        const amount = Math.max(1, Math.abs(Math.round(deltaY !== 0 ? deltaY : deltaX)))
        const dirName = deltaY !== 0 ? (deltaY < 0 ? 'down' : 'up') : (deltaX < 0 ? 'left' : 'right')
        const direction = deltaY !== 0
          ? (deltaY < 0 ? (loadedMod.ScrollDirection?.Down ?? 1) : (loadedMod.ScrollDirection?.Up ?? 0))
          : (deltaX < 0 ? (loadedMod.ScrollDirection?.Left ?? 2) : (loadedMod.ScrollDirection?.Right ?? 3))
        return runDriverOrCallTool(
          { direction: dirName, amount, ...pickDefined({ x: rawX, y: rawY }) },
          {},
          () => instance.scroll({ x, y, direction, amount: BigInt(amount), target: cuaTarget }, { signal }),
        )
      }
      case 'type_text': {
        const text = asString(params.text) ?? ''
        const typePart = (part: string) => runDriverOrCallTool(
          { text: part, ...tokenPayload },
          { length: part.length },
          () => instance.typeText({ text: part, target: cuaTarget }, { signal }),
        )
        if (!pointerGuard || text.length <= FOREGROUND_TEXT_CHUNK_UNITS) return typePart(text)
        // A missing native fast path must not create an uninterruptible driver fallback.
        let start = 0
        while (start < text.length) {
          if (start) {
            await yieldForInput()
            assertSignalNotAborted(signal)
            pointerGuard()
          }
          let end = Math.min(text.length, start + FOREGROUND_TEXT_CHUNK_UNITS)
          const last = text.charCodeAt(end - 1)
          if (end < text.length && ((last >= 0xd800 && last <= 0xdbff) || (last === 13 && text.charCodeAt(end) === 10))) end--
          const result = await typePart(text.slice(start, end))
          if (result.escalated === true) {
            if (!start) return result
            throw new ObservationError('CONTROL_DENIED', '部分文字已输入，禁止自动重放。')
          }
          start = end
        }
        return { performed: 'type_text', deliveryMode: deliveryModeParam, length: text.length }
      }
      case 'press_key': {
        const key = asString(params.key) ?? ''
        return runDriverOrCallTool({ key }, { key }, () => instance.pressKey({ key, target: cuaTarget }, { signal }))
      }
      case 'hotkey': {
        const keys = Array.isArray(params.keys) ? params.keys.filter((k): k is string => typeof k === 'string') : []
        return runDriverOrCallTool({ keys }, {}, () => instance.hotkey({ keys, target: cuaTarget }, { signal }))
      }
      case 'invoke_element':
      case 'set_value': {
        const isSetValue = actionKind === 'set_value'
        const text = asString(params.text) ?? ''
        const res = await instance.callTool(
          actionKind,
          serializeCallToolPayload(
            {
              ...(windowPid !== undefined && targetWinId !== undefined ? { pid: windowPid } : {}),
              delivery_mode: deliveryModeParam,
              ...tokenPayload,
              ...pickDefined({
                automationId: asString(params.automationId),
                name: asString(params.name),
                controlType: asString(params.controlType),
                ...(isSetValue ? { value: text } : { pattern: asString(params.pattern) }),
              }),
            },
            targetWinId,
          ),
          { signal },
        )
        return normalizeCallToolOutcome(
          actionKind,
          deliveryModeParam,
          res,
          isSetValue ? { valueLength: text.length } : {},
        )
      }
      case 'bring_to_front': {
        if (windowPid !== undefined && targetWinId !== undefined) {
          const res = await instance.callTool('bring_to_front', serializeCallToolPayload({ pid: windowPid }, targetWinId), { signal })
          throwIfCallToolError('bring_to_front', res, parseToolRawJson(res.rawJson))
          return { performed: 'bring_to_front' }
        }
        break
      }
    }

    throw new ObservationError('INVALID_ACTION', `observation: worker 不支持的动作 "${actionKind}"`)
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
        const sharedBase = pickDefined({
          pid: asFiniteNumber(params.pid), windowId: params.windowId, displayId: asString(params.displayId),
          deliveryMode: asString(params.deliveryMode), fastMouse: asBoolean(params.fastMouse),
          mouseSpeed: isMouseSpeedProfile(params.mouseSpeed) ? params.mouseSpeed : undefined,
          cornerFailSafe: asBoolean(params.cornerFailSafe), dryRun: asBoolean(params.dryRun),
          skydivePointer: asBoolean(params.skydivePointer), expectedExePath: asString(params.expectedExePath),
        })
        const widKey = (v: unknown) => (typeof v === 'string' || typeof v === 'number' || typeof v === 'bigint') ? String(v) : v
        const sameGuardKey = (a: Readonly<Record<string, unknown>>, b: Readonly<Record<string, unknown>>): boolean =>
          asFiniteNumber(a.pid) === asFiniteNumber(b.pid)
          && widKey(a.windowId) === widKey(b.windowId)
          && asString(a.expectedExePath) === asString(b.expectedExePath)
          && (a.skydivePointer === true) === (b.skydivePointer === true)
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
              if (nextFast === undefined || !sameGuardKey(mergedFirst, nextMerged)) break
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
        const { driver: instance } = await readyDriver(signal)
        const argsJson = JSON.stringify(isPlainObject(params.args) ? params.args : {})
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
        for (const [id, entry] of inFlight.entries()) {
          if (id !== req.id && entry.kind === 'control') {
            entry.controller.abort(toAbortedObservationError(new Error('co-drive interrupted: release_modifiers')))
            abortedCount += 1
          }
        }
        const osReleased = options.releaseOsModifiers !== undefined
          ? options.releaseOsModifiers()
          : (loadWin32ModifierReleaser()?.releaseAll() ?? false)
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
    inFlight.set(req.id, { controller: callController, kind: CONTROL_IN_FLIGHT_OPS.has(req.op) ? 'control' : 'observe' })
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
