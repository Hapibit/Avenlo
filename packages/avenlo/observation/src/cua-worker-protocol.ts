/**
 * CUA worker NDJSON protocol envelopes, `@trycua/cua-driver@0.28.0` structural ABI contracts,
 * shared worker/backend dispatch types, and pure serialization helpers.
 * @module @deepseek-ai/dsh-avenlo-observation/src/cua-worker-protocol
 */

import { asFiniteNumber, pickDefined } from './internal-utils.ts'
import { ObservationError } from './types.ts'
import { isMouseSpeedProfile, type FastMouseScrollDirection, type FastMouseStep, type MouseSpeedProfile, type RoiBounds } from './types-fast-control.ts'
import type { Win32MouseFfi } from './win32-fast-mouse.ts'
import type { Win32RoiCaptureFfi } from './win32-fast-roi-diff.ts'
import { isPlainObject } from './ui-tree-utils.ts'

/** Structural `@trycua/cua-driver@0.28.0` window metadata contract. */
export interface CuaWindowInfo {
  readonly windowId: bigint
  readonly pid?: number
  readonly appName: string
  readonly title: string
  readonly bounds: {
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
  }
  readonly isOnScreen: boolean
  readonly zIndex?: bigint
  readonly layer?: number
  readonly minimized?: boolean
}

/** Structural `@trycua/cua-driver@0.28.0` UIA/AX element node contract. */
export interface CuaWindowElement {
  readonly elementIndex: bigint
  readonly role: string
  readonly depth: number
  readonly elementToken?: string
  readonly automationId?: string
  readonly automation_id?: string
  readonly label?: string
  readonly value?: string
  readonly valueDescription?: string
  readonly enabled?: boolean
  readonly selected?: boolean
  readonly isFocused?: boolean
  readonly focused?: boolean
  readonly inWebContent?: boolean
  readonly actions?: readonly string[]
  /** Native ElementFrame uses w/h. Retain compatibility with adapters using WindowBounds. */
  readonly frame?: { readonly x: number; readonly y: number; readonly w: number; readonly h: number } | CuaWindowInfo['bounds']
}

/** Structural `@trycua/cua-driver@0.28.0` window state snapshot contract. */
export interface CuaWindowState {
  readonly pid: number
  readonly windowId: bigint
  readonly snapshotId?: string
  readonly appName?: string
  readonly windowTitle?: string
  readonly elements?: readonly CuaWindowElement[]
  readonly elementsComplete?: boolean
  readonly degraded?: boolean
  readonly degradedReason?: string
  readonly truncated?: boolean
  readonly truncationReason?: string
  readonly screenshotWidth?: number
  readonly screenshotHeight?: number
  readonly screenshotFrameValid?: boolean
  readonly windowBounds?: {
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
  }
  readonly images: ReadonlyArray<{ readonly mimeType: string; readonly dataBase64: string }>
}

/** Structural `@trycua/cua-driver@0.28.0` action delivery result contract. */
export interface CuaActionResult {
  readonly effect: number
  readonly route: number
  readonly delivery?: { readonly mode: number; readonly deliveredCount?: number }
  readonly escalation?: { readonly target: number; readonly reason: number }
}

/** Structural `@trycua/cua-driver@0.28.0` driver instance contract. */
export interface CuaDriverInstance {
  isAvailable(): boolean
  metadata(asyncOpts_?: { readonly signal: AbortSignal }): Promise<{
    readonly driverVersion: string
    readonly contractVersion: string
  }>
  listToolsJson(asyncOpts_?: { readonly signal: AbortSignal }): Promise<string>
  listWindows(
    input: { readonly pid?: number; readonly onScreenOnly?: boolean },
    asyncOpts_?: { readonly signal: AbortSignal },
  ): Promise<{ readonly windows: readonly CuaWindowInfo[] }>
  getWindowState(
    input: {
      readonly pid: number
      readonly windowId: bigint
      readonly query?: string
      readonly includeAccessibilityTree?: boolean
      readonly includeScreenshot?: boolean
      readonly maxElements?: number
      readonly maxDepth?: number
      readonly maxDimension?: number
    },
    asyncOpts_?: { readonly signal: AbortSignal },
  ): Promise<CuaWindowState>
  getDesktopState?(
    input: {
      readonly includeScreenshot?: boolean
      readonly maxDimension?: number
      readonly displayId?: string
    },
    asyncOpts_?: { readonly signal: AbortSignal },
  ): Promise<{
    readonly text: string
    readonly rawJson: string
    readonly structuredJson?: string
    readonly isError: boolean
    readonly images?: ReadonlyArray<{ readonly mimeType: string; readonly dataBase64: string }>
  }>
  click(
    input: { readonly target: unknown; readonly position: unknown; readonly deliveryMode?: number },
    asyncOpts_?: { readonly signal: AbortSignal },
  ): Promise<CuaActionResult>
  drag(
    input: {
      readonly startX: number
      readonly startY: number
      readonly endX: number
      readonly endY: number
      readonly target?: unknown
    },
    asyncOpts_?: { readonly signal: AbortSignal },
  ): Promise<{ readonly text: string; readonly rawJson: string; readonly isError: boolean }>
  typeText(
    input: { readonly text: string; readonly target?: unknown },
    asyncOpts_?: { readonly signal: AbortSignal },
  ): Promise<{ readonly text: string; readonly rawJson: string; readonly isError: boolean }>
  pressKey(
    input: { readonly key: string; readonly modifiers?: string[]; readonly target?: unknown },
    asyncOpts_?: { readonly signal: AbortSignal },
  ): Promise<{ readonly text: string; readonly rawJson: string; readonly isError: boolean }>
  hotkey(
    input: { readonly keys: string[]; readonly target?: unknown },
    asyncOpts_?: { readonly signal: AbortSignal },
  ): Promise<{ readonly text: string; readonly rawJson: string; readonly isError: boolean }>
  scroll(
    input: {
      readonly x: number
      readonly y: number
      readonly direction: number
      readonly amount?: bigint
      readonly target?: unknown
    },
    asyncOpts_?: { readonly signal: AbortSignal },
  ): Promise<{ readonly text: string; readonly rawJson: string; readonly isError: boolean }>
  moveCursor(
    input: { readonly x: number; readonly y: number; readonly target?: unknown },
    asyncOpts_?: { readonly signal: AbortSignal },
  ): Promise<{ readonly text: string; readonly rawJson: string; readonly isError: boolean }>
  callTool(
    name: string,
    argumentsJson: string,
    asyncOpts_?: { readonly signal: AbortSignal },
  ): Promise<{ readonly text: string; readonly rawJson: string; readonly isError: boolean }>
  shutdown(asyncOpts_?: { readonly signal: AbortSignal }): Promise<void>
  uniffiDestroy?(): void
}

/** Structural `@trycua/cua-driver@0.28.0` module surface loaded lazily by `cua-driver-loader.ts`. */
export interface CuaDriverModule {
  readonly CuaDriver: {
    create(options: undefined): CuaDriverInstance
  }
  readonly ActionTarget: {
    readonly Window: {
      new (inner: { readonly pid: number; readonly windowId: bigint }): unknown
    }
    readonly Desktop: {
      new (inner: { readonly displayId: string }): unknown
    }
  }
  readonly ClickPosition: {
    readonly Element: {
      new (inner: { readonly elementToken: string }): unknown
    }
    readonly Coordinates: {
      new (inner: { readonly x: number; readonly y: number }): unknown
    }
  }
  readonly InputDeliveryMode: {
    readonly Background: number
    readonly Foreground: number
  }
  readonly ScrollDirection?: {
    readonly Up: number
    readonly Down: number
    readonly Left: number
    readonly Right: number
  }
}

/** Supported NDJSON worker operation identifiers. */
export type CuaWorkerOp =
  | 'health'
  | 'list_apps'
  | 'list_windows'
  | 'get_window_state'
  | 'get_desktop_state'
  | 'zoom'
  | 'verify_state'
  | 'act'
  | 'batch_act'
  | 'fast_mouse_batch'
  | 'roi_diff_capture'
  | 'browser_tool'
  | 'cursor_control'
  | 'cancel'
  | 'release_modifiers'
  | 'end_session'

/** Incoming framed NDJSON request envelope processed by the worker. */
export interface CuaWorkerRequest {
  readonly id: string
  readonly op: CuaWorkerOp
  readonly params?: Readonly<Record<string, unknown>>
}

/** Outgoing framed NDJSON response envelope emitted by the worker. */
export type CuaWorkerResponse =
  | {
    readonly id: string
    readonly ok: true
    readonly result: unknown
  }
  | {
    readonly id: string
    readonly ok: false
    readonly error: string
    readonly errorCode?: string
  }

/** Serialized window entry returned by `list_windows` worker op. */
export interface SerializedCuaWindow {
  readonly windowId: string
  readonly pid: number
  readonly appName: string
  readonly exePath: string
  readonly title: string
  readonly bounds: {
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
  }
  readonly isOnScreen: boolean
  readonly isForeground: boolean
  readonly zIndex?: string
  readonly layer?: number
  readonly minimized?: boolean
  readonly displayId?: string
}

/** Serialized UI element entry returned by `get_window_state` worker op. */
export interface SerializedCuaElement {
  readonly elementIndex: string
  readonly role: string
  readonly depth: number
  readonly elementToken?: string
  readonly automationId?: string
  readonly automation_id?: string
  readonly label?: string
  readonly value?: string
  readonly valueDescription?: string
  readonly enabled?: boolean
  readonly selected?: boolean
  readonly isPassword?: boolean
  readonly isFocused?: boolean
  readonly inWebContent?: boolean
  readonly actions?: readonly string[]
  readonly frame?: {
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
  }
}

/** Serialized window state returned by `get_window_state` worker op. */
export interface SerializedCuaWindowState {
  readonly pid: number
  readonly windowId: string
  readonly snapshotId?: string
  readonly appName?: string
  readonly windowTitle?: string
  readonly elements?: readonly SerializedCuaElement[]
  readonly elementsComplete?: boolean
  readonly degraded?: boolean
  readonly truncated?: boolean
  readonly truncationReason?: string
  readonly screenshotWidth?: number
  readonly screenshotHeight?: number
  readonly screenshotFrameValid?: boolean
  readonly windowBounds?: {
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
  }
  readonly images: ReadonlyArray<{ readonly mimeType: string; readonly dataBase64: string }>
}

/** Serialized full-desktop screenshot state returned by `get_desktop_state` worker op. */
export interface SerializedDesktopState {
  readonly available: boolean
  readonly captureLeft?: number
  readonly captureTop?: number
  readonly cropWidth?: number
  readonly cropHeight?: number
  readonly screenshotWidth?: number
  readonly screenshotHeight?: number
  readonly images: ReadonlyArray<{ readonly mimeType: string; readonly dataBase64: string }>
}

/** Result returned by the worker `roi_diff_capture` operation. */
export interface CuaWorkerRoiCaptureResult {
  readonly available: boolean
  readonly fallbackUsed: boolean
  readonly roiBounds?: RoiBounds
  readonly captureMs?: number
  readonly lumaBase64?: string
}

/** Dispatcher interface shared by subprocess IPC and in-process mock-driver tests. */
export interface CuaWorkerDispatcher {
  dispatch(req: CuaWorkerRequest, externalSignal?: AbortSignal): Promise<unknown>
  cancel(targetId: string, reason?: string): boolean
  dispose(): Promise<void>
}

/** Options configuring {@link createCuaWorkerDispatcher}. */
export interface CuaWorkerDispatcherOptions {
  readonly loadCuaDriver?: () => Promise<CuaDriverModule>
  /** Optional test hook overriding the Win32 UIPI elevation check (`true` = target is elevated). */
  readonly isPidElevated?: (pid: number) => boolean
  /** Optional test hook overriding OS-level modifier and mouse button release (`true` = released at OS level). */
  readonly releaseOsModifiers?: () => boolean
  /** Optional injectable Win32 mouse FFI binding for deterministic unit tests. */
  readonly win32MouseFfi?: Win32MouseFfi
  /** Optional injectable Win32 ROI capture FFI binding for deterministic unit tests. */
  readonly win32RoiFfi?: Win32RoiCaptureFfi
  /** Optional platform override enabling deterministic fast-mouse testing. */
  readonly fastMousePlatform?: NodeJS.Platform
}

/** Escalation target vocabulary emitted by `@trycua/cua-driver`. */
export const ESCALATION_TARGETS = ['pixel', 'foreground', 'page', 'session'] as const

/** Escalation reason vocabulary emitted by `@trycua/cua-driver`. */
export const ESCALATION_REASONS = [
  'route_unavailable',
  'delivery_failed',
  'effect_unconfirmed',
  'suspected_noop',
  'permission_required',
] as const

const WORKER_PASSWORD_ROLE_RE = /password|securetext/iu
const WORKER_PASSWORD_LABEL_RE = /password|passcode|pin|密码|口令|密钥/iu
const asStr = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined

/** Create a FIFO promise queue ensuring queued async tasks never overlap. */
export function createSerialQueue(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve()
  return <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task, task)
    tail = run.then(() => undefined, () => undefined)
    return run
  }
}

/**
 * Parse a 64-bit OS window handle string or safe integer into a native `bigint`.
 * @param value - Candidate window handle value.
 * @returns Parsed `bigint` handle.
 * @throws {ObservationError} with code `INVALID_TARGET` when unparseable.
 */
export function parseBigIntWindowId(value: unknown): bigint {
  if (typeof value === 'bigint') return value
  if (typeof value === 'string' && /^-?[0-9]+$/u.test(value.trim())) return BigInt(value.trim())
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value)
  throw new ObservationError('INVALID_TARGET', `observation: 无效的 windowId "${String(value)}"`)
}

/**
 * Serialize a `callTool` JSON payload while preserving 64-bit `window_id` integer precision.
 * @param payload - Tool arguments object excluding `window_id`.
 * @param windowIdBig - Optional 64-bit native window handle.
 * @returns Valid JSON argument string.
 */
export function serializeCallToolPayload(payload: Readonly<Record<string, unknown>>, windowIdBig?: bigint): string {
  if (windowIdBig === undefined) return JSON.stringify(payload)
  const num = Number(windowIdBig)
  if (Number.isSafeInteger(num)) return JSON.stringify({ ...payload, window_id: num })
  const sentinel = '__AVENLO_BIGINT_WID__'
  return JSON.stringify({ ...payload, window_id: sentinel }).replace(`"${sentinel}"`, String(windowIdBig))
}

/**
 * Safely parse raw JSON text returned by `CuaDriverInstance.callTool`, returning `undefined` on invalid/empty input.
 * @param rawJson - Raw JSON text returned by `callTool`.
 * @returns Parsed JSON value or `undefined`.
 */
export function parseToolRawJson(rawJson: string): unknown {
  if (rawJson.trim().length === 0) return undefined
  try {
    return JSON.parse(rawJson)
  } catch {
    return undefined
  }
}

/**
 * Convert a native `CuaWindowInfo` entry into a JSON-serializable {@link SerializedCuaWindow}.
 * @param win - Raw driver window record.
 * @param maxZ - Maximum z-order observed across visible windows for foreground attribution.
 * @param exePathByPid - Cached executable path lookup keyed by OS PID.
 * @returns Serialized window metadata safe for worker NDJSON transport.
 */
export function serializeCuaWindow(
  win: CuaWindowInfo,
  maxZ: bigint | undefined,
  exePathByPid: ReadonlyMap<number, string>,
  foregroundWindowId?: string,
): SerializedCuaWindow {
  const pid = win.pid ?? 0
  const windowIdStr = String(win.windowId)
  const isForeground = foregroundWindowId !== undefined
    ? windowIdStr === foregroundWindowId
    : (maxZ !== undefined && win.zIndex !== undefined && win.zIndex === maxZ)
  const exePath = exePathByPid.get(pid) ?? ''
  return {
    windowId: windowIdStr,
    pid,
    appName: win.appName,
    exePath,
    title: win.title,
    bounds: { ...win.bounds },
    isOnScreen: win.isOnScreen,
    isForeground,
    ...pickDefined({
      zIndex: win.zIndex === undefined ? undefined : String(win.zIndex),
      layer: win.layer,
      minimized: win.minimized,
    }),
  }
}

/**
 * Convert a native `CuaWindowState` snapshot into a JSON-serializable {@link SerializedCuaWindowState}
 * while redacting password element values inside the worker.
 * @param state - Raw driver window state snapshot.
 * @returns Serialized window state safe for worker NDJSON transport.
 */
export function serializeCuaWindowState(state: CuaWindowState): SerializedCuaWindowState {
  const elements: SerializedCuaElement[] | undefined = state.elements?.map((el) => {
    const automationId = asStr(el.automationId) ?? asStr(el.automation_id)
    const isPassword = Reflect.get(el, 'isPassword') === true
      || Reflect.get(el, 'is_password') === true
      || WORKER_PASSWORD_ROLE_RE.test(el.role)
      || WORKER_PASSWORD_LABEL_RE.test(el.label ?? '')
    return {
      elementIndex: String(el.elementIndex),
      role: el.role,
      depth: el.depth,
      ...pickDefined({
        elementToken: el.elementToken,
        automationId,
        label: el.label,
        isPassword: isPassword ? true : undefined,
        value: !isPassword ? el.value : undefined,
        valueDescription: !isPassword ? el.valueDescription : undefined,
        enabled: el.enabled,
        selected: el.selected,
        isFocused: (Reflect.get(el, 'isFocused') === true || Reflect.get(el, 'focused') === true) ? true : undefined,
        inWebContent: el.inWebContent,
        actions: el.actions === undefined ? undefined : [...el.actions],
        frame: el.frame && ('w' in el.frame
          ? { x: el.frame.x, y: el.frame.y, width: el.frame.w, height: el.frame.h }
          : { ...el.frame }),
      }),
    }
  })

  return {
    pid: state.pid,
    windowId: String(state.windowId),
    images: state.images.map(img => ({ mimeType: img.mimeType, dataBase64: img.dataBase64 })),
    ...pickDefined({
      snapshotId: state.snapshotId,
      appName: state.appName,
      windowTitle: state.windowTitle,
      elements,
      elementsComplete: state.elementsComplete,
      // Only the classification is needed in the host. Do not forward native error details.
      degraded: state.degraded ?? (state.degradedReason?.trim() ? true : undefined),
      truncated: state.truncated,
      truncationReason: state.truncationReason,
      screenshotWidth: state.screenshotWidth,
      screenshotHeight: state.screenshotHeight,
      screenshotFrameValid: state.screenshotFrameValid,
      windowBounds: state.windowBounds === undefined ? undefined : { ...state.windowBounds },
    }),
  }
}

function parseFastMouseButton(raw: unknown): 'left' | 'right' | 'middle' | undefined {
  return raw === 'left' || raw === 'right' || raw === 'middle' ? raw : undefined
}

function parseScrollDirection(raw: unknown): FastMouseScrollDirection | undefined {
  return raw === 'up' || raw === 'down' || raw === 'left' || raw === 'right' ? raw : undefined
}

function parseSpeedOpt(raw: unknown): MouseSpeedProfile | undefined {
  return isMouseSpeedProfile(raw) ? raw : undefined
}

/**
 * Convert raw worker `act` / `batch_act` step parameters into a {@link FastMouseStep} when eligible
 * for the Win32 `SendInput` foreground fast path (`click`, `double_click`, `triple_click`, `right_click`,
 * `hover`/`move`, `drag`, `scroll` without `elementToken` or unmapped `fromZoom`).
 * @param params - Raw action parameter record.
 * @returns Normalized {@link FastMouseStep}, or `undefined` when ineligible.
 */
export function toFastMouseStepFromActParams(params: Readonly<Record<string, unknown>>): FastMouseStep | undefined {
  const kind = asStr(params.kind) ?? ''
  const speedProfile = parseSpeedOpt(params.speedProfile ?? params.mouseSpeed)
  const delayAfterMs = asFiniteNumber(params.delayAfterMs ?? params.delayMs)
  const common = pickDefined({ speedProfile, delayAfterMs })

  switch (kind) {
    case 'hover':
    case 'move': {
      const x = asFiniteNumber(params.x)
      const y = asFiniteNumber(params.y)
      if (x === undefined || y === undefined) return undefined
      return { kind: 'move', x, y, ...common }
    }
    case 'right_click': {
      const x = asFiniteNumber(params.x)
      const y = asFiniteNumber(params.y)
      if (x === undefined || y === undefined) return undefined
      return { kind: 'right_click', x, y, ...common }
    }
    case 'click':
    case 'double_click':
    case 'triple_click': {
      const x = asFiniteNumber(params.x)
      const y = asFiniteNumber(params.y)
      if (x === undefined || y === undefined) return undefined
      const button = parseFastMouseButton(params.button)
      return { kind, x, y, ...(button === undefined ? {} : { button }), ...common }
    }
    case 'drag': {
      const x = asFiniteNumber(params.x)
      const y = asFiniteNumber(params.y)
      const toX = asFiniteNumber(params.toX)
      const toY = asFiniteNumber(params.toY)
      if (x === undefined || y === undefined || toX === undefined || toY === undefined) return undefined
      const button = parseFastMouseButton(params.button)
      return { kind: 'drag', x, y, toX, toY, ...(button === undefined ? {} : { button }), ...common }
    }
    case 'scroll': {
      const x = asFiniteNumber(params.x)
      const y = asFiniteNumber(params.y)
      const deltaX = asFiniteNumber(params.deltaX)
      const deltaY = asFiniteNumber(params.deltaY)
      const amount = asFiniteNumber(params.amount)
      const direction = parseScrollDirection(params.direction)
      return {
        kind: 'scroll',
        ...pickDefined({ x, y, deltaX, deltaY, amount }),
        ...(direction === undefined ? {} : { direction }),
        ...common,
      }
    }
    default:
      return undefined
  }
}

/**
 * Parse and validate an array of raw `fast_mouse_batch` step records.
 * @param rawSteps - Unknown array from worker request `params.steps`.
 * @returns Validated array of {@link FastMouseStep} records.
 * @throws {ObservationError} with code `INVALID_ACTION` when malformed.
 */
export function parseFastMouseSteps(rawSteps: unknown): FastMouseStep[] {
  if (!Array.isArray(rawSteps)) {
    throw new ObservationError('INVALID_ACTION', 'observation: fast_mouse_batch 需要 steps 数组')
  }
  const rawList: readonly unknown[] = rawSteps
  const steps: FastMouseStep[] = []
  for (let i = 0; i < rawList.length; i += 1) {
    const item = rawList[i]
    if (!isPlainObject(item)) {
      throw new ObservationError('INVALID_ACTION', `observation: fast_mouse_batch 第 ${String(i)} 步格式无效`)
    }
    const parsed = toFastMouseStepFromActParams(item)
    if (parsed === undefined) {
      throw new ObservationError('INVALID_ACTION', `observation: fast_mouse_batch 第 ${String(i)} 步不支持或缺少坐标`)
    }
    steps.push(parsed)
  }
  return steps
}
