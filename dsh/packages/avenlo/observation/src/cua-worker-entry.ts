/**
 * Persistent isolated `@trycua/cua-driver@0.28.0` worker process & protocol dispatcher.
 * Communicates over framed NDJSON on stdin/stdout (strictly RAM-only, zero temp files),
 * maintains persistent session/snapshot/zoom state, and isolates per-call `AbortSignal` cancellation
 * without tearing down the worker process.
 */
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { loadCuaDriverModule, loadWin32KoffiModule } from './cua-driver-loader.ts'
import { ObservationError, toAbortedObservationError } from './types.ts'
import type {
  CuaActionResult,
  CuaDriverInstance,
  CuaDriverModule,
  CuaWindowInfo,
  CuaWindowState,
} from './types.ts'

/** Supported NDJSON worker operation identifiers. */
export type CuaWorkerOp =
  | 'health'
  | 'list_apps'
  | 'list_windows'
  | 'get_window_state'
  | 'zoom'
  | 'verify_state'
  | 'act'
  | 'batch_act'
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
  readonly truncated?: boolean
  readonly truncationReason?: string
  readonly screenshotWidth?: number
  readonly screenshotHeight?: number
  readonly windowBounds?: {
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
  }
  readonly images: ReadonlyArray<{ readonly mimeType: string; readonly dataBase64: string }>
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
}

const MAX_PID_CACHE_SIZE = 512

function setBoundedMapEntry<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number = MAX_PID_CACHE_SIZE): void {
  if (map.has(key)) {
    map.delete(key)
  }
  map.set(key, value)
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

interface Win32ElevationProbe {
  readonly isSelfElevated: () => boolean
  readonly isTargetElevated: (pid: number) => boolean
}

let cachedWin32ElevationProbe: Win32ElevationProbe | null | undefined

function loadWin32ElevationProbe(): Win32ElevationProbe | null {
  if (cachedWin32ElevationProbe !== undefined) return cachedWin32ElevationProbe
  if (process.platform !== 'win32') {
    cachedWin32ElevationProbe = null
    return null
  }
  try {
    const koffi = loadWin32KoffiModule()
    if (!koffi) {
      cachedWin32ElevationProbe = null
      return null
    }
    const kernel32 = koffi.load('kernel32.dll')
    const advapi32 = koffi.load('advapi32.dll')
    const openProcess = kernel32.func('OpenProcess', 'void*', ['uint32', 'int', 'uint32'])
    const getCurrentProcess = kernel32.func('GetCurrentProcess', 'void*', [])
    const getLastError = kernel32.func('GetLastError', 'uint32', [])
    const closeHandle = kernel32.func('CloseHandle', 'int', ['void*'])
    const openProcessToken = advapi32.func('OpenProcessToken', 'int', ['void*', 'uint32', '_Out_ void**'])
    const getTokenInformation = advapi32.func(
      'GetTokenInformation',
      'int',
      ['void*', 'int', '_Out_ uint32*', 'uint32', '_Out_ uint32*'],
    )
    const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
    const TOKEN_QUERY = 0x0008
    const TOKEN_ELEVATION = 20
    const ERROR_ACCESS_DENIED = 5

    const checkHandleElevated = (processHandle: unknown): boolean => {
      const tokenOut: [unknown] = [null]
      if (!openProcessToken(processHandle, TOKEN_QUERY, tokenOut) || !tokenOut[0]) {
        return false
      }
      try {
        const elevOut: [number] = [0]
        const retLenOut: [number] = [0]
        const ok = getTokenInformation(tokenOut[0], TOKEN_ELEVATION, elevOut, 4, retLenOut)
        return Boolean(ok) && elevOut[0] !== 0
      } finally {
        closeHandle(tokenOut[0])
      }
    }

    let selfElevatedCache: boolean | undefined
    const isSelfElevated = (): boolean => {
      if (selfElevatedCache !== undefined) return selfElevatedCache
      try {
        const selfProc = getCurrentProcess()
        selfElevatedCache = selfProc ? checkHandleElevated(selfProc) : false
      } catch {
        selfElevatedCache = false
      }
      return selfElevatedCache
    }

    const isTargetElevated = (pid: number): boolean => {
      if (pid <= 0 || !Number.isSafeInteger(pid)) return false
      if (isSelfElevated()) return false
      const proc = openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
      if (!proc) {
        return getLastError() === ERROR_ACCESS_DENIED
      }
      try {
        return checkHandleElevated(proc)
      } finally {
        closeHandle(proc)
      }
    }

    cachedWin32ElevationProbe = { isSelfElevated, isTargetElevated }
    return cachedWin32ElevationProbe
  } catch {
    cachedWin32ElevationProbe = null
    return null
  }
}

const WIN32_MODIFIER_RELEASE_VKS = [
  0x11, // VK_CONTROL
  0xa2, // VK_LCONTROL
  0xa3, // VK_RCONTROL
  0x10, // VK_SHIFT
  0xa0, // VK_LSHIFT
  0xa1, // VK_RSHIFT
  0x12, // VK_MENU
  0xa4, // VK_LMENU
  0xa5, // VK_RMENU
  0x5b, // VK_LWIN
  0x5c, // VK_RWIN
] as const

const WIN32_EXTENDED_MODIFIER_VKS = new Set<number>([0xa3, 0xa5, 0x5b, 0x5c])

const WIN32_MOUSE_UP_FLAGS = [
  0x0004, // MOUSEEVENTF_LEFTUP
  0x0010, // MOUSEEVENTF_RIGHTUP
  0x0040, // MOUSEEVENTF_MIDDLEUP
] as const

interface Win32ModifierReleaser {
  readonly releaseAll: () => boolean
}

let cachedWin32ModifierReleaser: Win32ModifierReleaser | null | undefined

function buildWin32ModifierReleaseInputs(pointerSize: 4 | 8): Buffer {
  const INPUT_MOUSE = 0
  const INPUT_KEYBOARD = 1
  const KEYEVENTF_EXTENDEDKEY = 0x0001
  const KEYEVENTF_KEYUP = 0x0002
  const inputSize = pointerSize === 8 ? 40 : 28
  const unionOffset = pointerSize === 8 ? 8 : 4
  const totalCount = WIN32_MODIFIER_RELEASE_VKS.length + WIN32_MOUSE_UP_FLAGS.length
  const buf = Buffer.alloc(totalCount * inputSize)

  let index = 0
  for (const vk of WIN32_MODIFIER_RELEASE_VKS) {
    const base = index * inputSize
    buf.writeUInt32LE(INPUT_KEYBOARD, base)
    buf.writeUInt16LE(vk, base + unionOffset)
    const flags = KEYEVENTF_KEYUP | (WIN32_EXTENDED_MODIFIER_VKS.has(vk) ? KEYEVENTF_EXTENDEDKEY : 0)
    buf.writeUInt32LE(flags, base + unionOffset + 4)
    index += 1
  }

  const mouseFlagsOffset = unionOffset + 12
  for (const mouseFlag of WIN32_MOUSE_UP_FLAGS) {
    const base = index * inputSize
    buf.writeUInt32LE(INPUT_MOUSE, base)
    buf.writeUInt32LE(mouseFlag, base + mouseFlagsOffset)
    index += 1
  }

  return buf
}

function loadWin32ModifierReleaser(): Win32ModifierReleaser | null {
  if (cachedWin32ModifierReleaser !== undefined) return cachedWin32ModifierReleaser
  if (process.platform !== 'win32') {
    cachedWin32ModifierReleaser = null
    return null
  }
  try {
    const koffi = loadWin32KoffiModule()
    if (!koffi) {
      cachedWin32ModifierReleaser = null
      return null
    }
    const user32 = koffi.load('user32.dll')
    const sendInput = user32.func('SendInput', 'uint32', ['uint32', 'const void*', 'int32'])
    const pointerSize: 4 | 8 = process.arch === 'ia32' ? 4 : 8
    const inputSize = pointerSize === 8 ? 40 : 28
    const totalCount = WIN32_MODIFIER_RELEASE_VKS.length + WIN32_MOUSE_UP_FLAGS.length
    const releasePayload = buildWin32ModifierReleaseInputs(pointerSize)

    cachedWin32ModifierReleaser = {
      releaseAll: () => {
        try {
          const sent = sendInput(totalCount, releasePayload, inputSize)
          return typeof sent === 'number' && sent === totalCount
        } catch {
          return false
        }
      },
    }
    return cachedWin32ModifierReleaser
  } catch {
    cachedWin32ModifierReleaser = null
    return null
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function checkAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw toAbortedObservationError(signal.reason)
  }
}

function parseBigIntWindowId(value: unknown): bigint {
  if (typeof value === 'bigint') return value
  if (typeof value === 'string' && /^-?[0-9]+$/u.test(value.trim())) {
    return BigInt(value.trim())
  }
  if (typeof value === 'number' && Number.isSafeInteger(value)) {
    return BigInt(value)
  }
  throw new ObservationError('INVALID_TARGET', `observation: 无效的 windowId "${String(value)}"`)
}

function serializeCallToolPayload(
  payload: Readonly<Record<string, unknown>>,
  windowIdBig?: bigint,
): string {
  if (windowIdBig === undefined) {
    return JSON.stringify(payload)
  }
  const num = Number(windowIdBig)
  if (Number.isSafeInteger(num)) {
    return JSON.stringify({ ...payload, window_id: num })
  }
  const sentinel = '__AVENLO_BIGINT_WID__'
  const json = JSON.stringify({ ...payload, window_id: sentinel })
  return json.replace(`"${sentinel}"`, String(windowIdBig))
}

function parseToolRawJson(rawJson: string): unknown {
  if (rawJson.trim().length === 0) return undefined
  try {
    return JSON.parse(rawJson)
  } catch {
    return undefined
  }
}

function mapActionTargetToEscalationTarget(target: number): string {
  switch (target) {
    case 0:
      return 'pixel'
    case 1:
      return 'foreground'
    case 2:
      return 'page'
    case 3:
      return 'session'
    default:
      return 'foreground'
  }
}

function mapActionReasonToEscalationReason(reason: number): string {
  switch (reason) {
    case 0:
      return 'route_unavailable'
    case 1:
      return 'delivery_failed'
    case 2:
      return 'effect_unconfirmed'
    case 3:
      return 'suspected_noop'
    case 4:
      return 'permission_required'
    default:
      return 'delivery_failed'
  }
}

function serializeCuaWindow(
  win: CuaWindowInfo,
  maxZ: bigint | undefined,
  exePathByPid: ReadonlyMap<number, string>,
): SerializedCuaWindow {
  const pid = win.pid ?? 0
  const isForeground = maxZ !== undefined && win.zIndex !== undefined && win.zIndex === maxZ
  const exePath = exePathByPid.get(pid) ?? ''
  return {
    windowId: String(win.windowId),
    pid,
    appName: win.appName,
    exePath,
    title: win.title,
    bounds: { ...win.bounds },
    isOnScreen: win.isOnScreen,
    isForeground,
    ...(win.zIndex === undefined ? {} : { zIndex: String(win.zIndex) }),
    ...(win.layer === undefined ? {} : { layer: win.layer }),
    ...(win.minimized === undefined ? {} : { minimized: win.minimized }),
  }
}

const WORKER_PASSWORD_ROLE_RE = /password|securetext/iu
const WORKER_PASSWORD_LABEL_RE = /password|passcode|pin|密码|口令|密钥/iu

function serializeCuaWindowState(state: CuaWindowState): SerializedCuaWindowState {
  const elements: SerializedCuaElement[] | undefined = state.elements?.map((el) => {
    const automationId = asString(el.automationId) ?? asString(el.automation_id)
    const isPassword = Reflect.get(el, 'isPassword') === true
      || Reflect.get(el, 'is_password') === true
      || WORKER_PASSWORD_ROLE_RE.test(el.role)
      || WORKER_PASSWORD_LABEL_RE.test(el.label ?? '')
    return {
      elementIndex: String(el.elementIndex),
      role: el.role,
      depth: el.depth,
      ...(el.elementToken === undefined ? {} : { elementToken: el.elementToken }),
      ...(automationId === undefined ? {} : { automationId }),
      ...(el.label === undefined ? {} : { label: el.label }),
      ...(isPassword ? { isPassword: true } : {}),
      ...(!isPassword && el.value !== undefined ? { value: el.value } : {}),
      ...(!isPassword && el.valueDescription !== undefined ? { valueDescription: el.valueDescription } : {}),
      ...(el.enabled === undefined ? {} : { enabled: el.enabled }),
      ...(el.selected === undefined ? {} : { selected: el.selected }),
      ...(el.inWebContent === undefined ? {} : { inWebContent: el.inWebContent }),
      ...(el.actions === undefined ? {} : { actions: [...el.actions] }),
      ...(el.frame === undefined ? {} : { frame: { ...el.frame } }),
    }
  })

  return {
    pid: state.pid,
    windowId: String(state.windowId),
    ...(state.snapshotId === undefined ? {} : { snapshotId: state.snapshotId }),
    ...(state.appName === undefined ? {} : { appName: state.appName }),
    ...(state.windowTitle === undefined ? {} : { windowTitle: state.windowTitle }),
    ...(elements === undefined ? {} : { elements }),
    ...(state.truncated === undefined ? {} : { truncated: state.truncated }),
    ...(state.truncationReason === undefined ? {} : { truncationReason: state.truncationReason }),
    ...(state.screenshotWidth === undefined ? {} : { screenshotWidth: state.screenshotWidth }),
    ...(state.screenshotHeight === undefined ? {} : { screenshotHeight: state.screenshotHeight }),
    ...(state.windowBounds === undefined ? {} : { windowBounds: { ...state.windowBounds } }),
    images: state.images.map(img => ({ mimeType: img.mimeType, dataBase64: img.dataBase64 })),
  }
}

/**
 * Create a stateful dispatcher holding the persistent `CuaDriver` instance, snapshot token map,
 * zoom bounds registry, and per-call `AbortController` map.
 * @param options - Optional loader seam for unit tests.
 * @returns Stateful {@link CuaWorkerDispatcher}.
 */
export function createCuaWorkerDispatcher(options: CuaWorkerDispatcherOptions = {}): CuaWorkerDispatcher {
  let mod: CuaDriverModule | undefined
  let driver: CuaDriverInstance | undefined
  let driverInitPromise: Promise<{ readonly mod: CuaDriverModule; readonly driver: CuaDriverInstance }> | undefined
  const inFlight = new Map<string, AbortController>()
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
              : (isPlainRecord(parsedTools) && Array.isArray(parsedTools.tools) ? parsedTools.tools : [])
            for (const entry of toolList) {
              if (!isPlainRecord(entry) || typeof entry.name !== 'string') continue
              const schema = isPlainRecord(entry.inputSchema) ? entry.inputSchema : undefined
              const props = schema !== undefined && isPlainRecord(schema.properties) ? schema.properties : undefined
              if (props !== undefined && 'delivery_mode' in props) {
                callToolDeliveryModeTools.add(entry.name)
              }
            }
          } catch {
            // Best-effort tool manifest inspection; mocked drivers without listToolsJson stay compatible.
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
      const parsed = parseToolRawJson(res.rawJson)
      if (!isPlainRecord(parsed) || !Array.isArray(parsed.apps)) return
      for (const item of parsed.apps) {
        if (!isPlainRecord(item)) continue
        const pid = asNumber(item.pid)
        const launchPath = asString(item.launchPath) ?? asString(item.launch_path) ?? asString(item.bundleId) ?? asString(item.name)
        if (pid !== undefined && launchPath !== undefined && launchPath.trim().length > 0) {
          setBoundedMapEntry(exePathByPid, Math.trunc(pid), launchPath.trim(), MAX_PID_CACHE_SIZE)
        }
      }
    } catch {
      // Best-effort process path enrichment; never fails window enumeration.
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
    snapshots.set(state.snapshotId, {
      pid: state.pid,
      windowId: String(state.windowId),
      tokens,
    })
    if (snapshots.size > 32) {
      const oldest = snapshots.keys().next().value
      if (oldest !== undefined) snapshots.delete(oldest)
    }
  }

  const cancel = (targetId: string, reason?: string): boolean => {
    const controller = inFlight.get(targetId)
    if (controller === undefined) return false
    controller.abort(toAbortedObservationError(new Error(reason ?? '操作已被撤销或中止')))
    return true
  }

  const dispose = async (): Promise<void> => {
    for (const controller of inFlight.values()) {
      controller.abort(toAbortedObservationError(new Error('worker disposed')))
    }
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
      await current.shutdown().catch(() => undefined)
      current.uniffiDestroy?.()
    }
  }

  const throwIfCallToolError = (
    performed: string,
    res: { readonly text: string; readonly rawJson: string; readonly isError: boolean },
    parsed: unknown,
  ): void => {
    if (!res.isError) return
    const rawError = isPlainRecord(parsed)
      ? (typeof parsed.error === 'string'
        ? parsed.error
        : (typeof parsed.message === 'string' ? parsed.message : undefined))
      : undefined
    const detail = rawError?.trim() || res.text.trim() || 'callTool returned isError=true'
    throw new ObservationError('BACKEND_FAILED', `observation: driver ${performed} 调用失败 (${detail})`)
  }

  const normalizeCallToolOutcome = (
    performed: string,
    deliveryModeParam: string,
    res: { readonly text: string; readonly rawJson: string; readonly isError: boolean },
    extra: Readonly<Record<string, unknown>>,
  ): Record<string, unknown> => {
    const parsed = parseToolRawJson(res.rawJson)
    if (isPlainRecord(parsed) && isPlainRecord(parsed.escalation)) {
      const rawTarget = parsed.escalation.target
      const rawReason = parsed.escalation.reason
      return {
        performed,
        deliveryMode: deliveryModeParam,
        escalated: true,
        escalationTarget: typeof rawTarget === 'number'
          ? mapActionTargetToEscalationTarget(rawTarget)
          : (typeof rawTarget === 'string' ? rawTarget : 'foreground'),
        escalationReason: typeof rawReason === 'number'
          ? mapActionReasonToEscalationReason(rawReason)
          : (typeof rawReason === 'string' ? rawReason : 'route_unavailable'),
        escalation: parsed.escalation,
        ...extra,
      }
    }
    if (
      deliveryModeParam === 'background'
      && (
        (isPlainRecord(parsed) && (parsed.error === 'background_unavailable' || parsed.code === 'background_unavailable'))
        || res.text.includes('background_unavailable')
      )
    ) {
      return {
        performed,
        deliveryMode: deliveryModeParam,
        escalated: true,
        escalationTarget: 'foreground',
        escalationReason: 'route_unavailable',
        ...extra,
      }
    }
    throwIfCallToolError(performed, res, parsed)
    return {
      performed,
      deliveryMode: deliveryModeParam,
      ...extra,
    }
  }

  const executeActParams = async (
    params: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> => {
    const { mod: loadedMod, driver: instance } = await ensureDriver()
    if (signal.aborted) throw toAbortedObservationError(signal.reason)
    const actionKind = asString(params.kind) ?? ''
    const pid = asNumber(params.pid)
    const rawWindowId = params.windowId
    const hasWindow = pid !== undefined && rawWindowId !== undefined
    const windowIdBig = hasWindow ? parseBigIntWindowId(rawWindowId) : undefined
    const displayId = asString(params.displayId) ?? 'primary'

    if (pid !== undefined && actionKind !== 'bring_to_front') {
      checkTargetUipiElevation(pid)
    }

    const cuaTarget = hasWindow && windowIdBig !== undefined
      ? new loadedMod.ActionTarget.Window({ pid: Math.trunc(pid), windowId: windowIdBig })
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

    if (actionKind === 'click') {
      const x = asNumber(params.x) ?? 0
      const y = asNumber(params.y) ?? 0
      const button = asString(params.button) ?? 'left'
      if ((fromZoom || button !== 'left') && hasWindow && windowIdBig !== undefined) {
        const jsonPayload = serializeCallToolPayload(
          {
            pid: Math.trunc(pid),
            delivery_mode: deliveryModeParam,
            button,
            count: 1,
            ...(fromZoom ? { from_zoom: true } : {}),
            ...(elementToken !== undefined
              ? { element_token: elementToken, ...(snapshotId !== undefined ? { snapshot_id: snapshotId } : {}) }
              : { x, y }),
          },
          windowIdBig,
        )
        const res = await instance.callTool('click', jsonPayload, { signal })
        return normalizeCallToolOutcome('click', deliveryModeParam, res, {
          ...(elementToken === undefined ? { x, y } : { elementToken }),
          ...(snapshotId === undefined ? {} : { snapshotId }),
        })
      }
      const position = elementToken !== undefined
        ? new loadedMod.ClickPosition.Element({ elementToken })
        : new loadedMod.ClickPosition.Coordinates({ x, y })
      const clickRes: CuaActionResult = await instance.click(
        {
          target: cuaTarget,
          position,
          deliveryMode,
        },
        { signal },
      )
      if (clickRes.escalation !== undefined) {
        return {
          performed: 'click',
          deliveryMode: deliveryModeParam,
          escalated: true,
          escalationTarget: mapActionTargetToEscalationTarget(clickRes.escalation.target),
          escalationReason: mapActionReasonToEscalationReason(clickRes.escalation.reason),
          ...(elementToken === undefined ? { x, y } : { elementToken }),
          ...(snapshotId === undefined ? {} : { snapshotId }),
        }
      }
      if (clickRes.effect === 4) {
        return {
          performed: 'click',
          deliveryMode: deliveryModeParam,
          escalated: true,
          escalationTarget: 'foreground',
          escalationReason: 'permission_required',
          ...(elementToken === undefined ? { x, y } : { elementToken }),
        }
      }
      return {
        performed: 'click',
        deliveryMode: clickRes.delivery?.mode === loadedMod.InputDeliveryMode.Foreground ? 'foreground' : deliveryModeParam,
        ...(elementToken === undefined ? { x, y } : { elementToken }),
        ...(snapshotId === undefined ? {} : { snapshotId }),
      }
    }

    if (actionKind === 'double_click' || actionKind === 'triple_click') {
      const x = asNumber(params.x) ?? 0
      const y = asNumber(params.y) ?? 0
      const button = asString(params.button) ?? 'left'
      const toolName = actionKind === 'double_click' ? 'double_click' : 'triple_click'
      const jsonPayload = serializeCallToolPayload(
        {
          ...(hasWindow ? { pid: Math.trunc(pid) } : {}),
          delivery_mode: deliveryModeParam,
          button,
          ...(fromZoom ? { from_zoom: true } : {}),
          ...(elementToken !== undefined
            ? { element_token: elementToken, ...(snapshotId !== undefined ? { snapshot_id: snapshotId } : {}) }
            : { x, y }),
        },
        hasWindow ? windowIdBig : undefined,
      )
      const res = await instance.callTool(toolName, jsonPayload, { signal })
      return normalizeCallToolOutcome(actionKind, deliveryModeParam, res, {
        ...(elementToken === undefined ? { x, y } : { elementToken }),
        ...(snapshotId === undefined ? {} : { snapshotId }),
      })
    }

    if (actionKind === 'hover') {
      const x = asNumber(params.x) ?? 0
      const y = asNumber(params.y) ?? 0
      if (deliveryModeParam === 'background') {
        return {
          performed: 'hover',
          deliveryMode: 'background',
          escalated: true,
          escalationTarget: 'foreground',
          escalationReason: 'route_unavailable',
          x,
          y,
        }
      }
      await instance.moveCursor({ x, y, target: cuaTarget }, { signal })
      return { performed: 'hover', deliveryMode: 'foreground', x, y }
    }

    if (actionKind === 'drag') {
      const x = asNumber(params.x) ?? 0
      const y = asNumber(params.y) ?? 0
      const toX = asNumber(params.toX) ?? 0
      const toY = asNumber(params.toY) ?? 0
      if (!hasWindow && deliveryModeParam === 'background') {
        return {
          performed: 'drag',
          deliveryMode: 'background',
          escalated: true,
          escalationTarget: 'foreground',
          escalationReason: 'route_unavailable',
          x,
          y,
          toX,
          toY,
        }
      }
      if (hasWindow && windowIdBig !== undefined && callToolDeliveryModeTools.has('drag')) {
        const res = await instance.callTool(
          'drag',
          serializeCallToolPayload(
            {
              pid: Math.trunc(pid),
              delivery_mode: deliveryModeParam,
              from_x: x,
              from_y: y,
              to_x: toX,
              to_y: toY,
              ...(fromZoom ? { from_zoom: true } : {}),
            },
            windowIdBig,
          ),
          { signal },
        )
        return normalizeCallToolOutcome('drag', deliveryModeParam, res, { x, y, toX, toY })
      }
      await instance.drag({ startX: x, startY: y, endX: toX, endY: toY, target: cuaTarget }, { signal })
      return { performed: 'drag', deliveryMode: deliveryModeParam, x, y, toX, toY }
    }

    if (actionKind === 'scroll') {
      const deltaX = asNumber(params.deltaX) ?? 0
      const deltaY = asNumber(params.deltaY) ?? 0
      const x = asNumber(params.x) ?? 0
      const y = asNumber(params.y) ?? 0
      if (!hasWindow && deliveryModeParam === 'background') {
        return {
          performed: 'scroll',
          deliveryMode: 'background',
          escalated: true,
          escalationTarget: 'foreground',
          escalationReason: 'route_unavailable',
        }
      }
      if (hasWindow && windowIdBig !== undefined && callToolDeliveryModeTools.has('scroll')) {
        const dirName = deltaY !== 0 ? (deltaY < 0 ? 'down' : 'up') : (deltaX < 0 ? 'left' : 'right')
        const amount = Math.max(1, Math.abs(Math.round(deltaY !== 0 ? deltaY : deltaX)))
        const res = await instance.callTool(
          'scroll',
          serializeCallToolPayload(
            {
              pid: Math.trunc(pid),
              delivery_mode: deliveryModeParam,
              direction: dirName,
              amount,
              x,
              y,
            },
            windowIdBig,
          ),
          { signal },
        )
        return normalizeCallToolOutcome('scroll', deliveryModeParam, res, {})
      }
      const direction = deltaY !== 0
        ? (deltaY < 0 ? (loadedMod.ScrollDirection?.Down ?? 1) : (loadedMod.ScrollDirection?.Up ?? 0))
        : (deltaX < 0 ? (loadedMod.ScrollDirection?.Left ?? 2) : (loadedMod.ScrollDirection?.Right ?? 3))
      await instance.scroll(
        {
          x,
          y,
          direction,
          amount: BigInt(Math.max(1, Math.abs(Math.round(deltaY !== 0 ? deltaY : deltaX)))),
          target: cuaTarget,
        },
        { signal },
      )
      return { performed: 'scroll', deliveryMode: deliveryModeParam }
    }

    if (actionKind === 'type_text') {
      const text = asString(params.text) ?? ''
      if (!hasWindow && deliveryModeParam === 'background') {
        return {
          performed: 'type_text',
          deliveryMode: 'background',
          escalated: true,
          escalationTarget: 'foreground',
          escalationReason: 'route_unavailable',
          length: text.length,
        }
      }
      if (hasWindow && windowIdBig !== undefined && callToolDeliveryModeTools.has('type_text')) {
        const res = await instance.callTool(
          'type_text',
          serializeCallToolPayload(
            {
              pid: Math.trunc(pid),
              delivery_mode: deliveryModeParam,
              text,
              ...(elementToken === undefined ? {} : { element_token: elementToken }),
              ...(snapshotId === undefined ? {} : { snapshot_id: snapshotId }),
            },
            windowIdBig,
          ),
          { signal },
        )
        return normalizeCallToolOutcome('type_text', deliveryModeParam, res, { length: text.length })
      }
      await instance.typeText({ text, target: cuaTarget }, { signal })
      return { performed: 'type_text', length: text.length, deliveryMode: deliveryModeParam }
    }

    if (actionKind === 'press_key') {
      const key = asString(params.key) ?? ''
      if (!hasWindow && deliveryModeParam === 'background') {
        return {
          performed: 'press_key',
          deliveryMode: 'background',
          escalated: true,
          escalationTarget: 'foreground',
          escalationReason: 'route_unavailable',
          key,
        }
      }
      if (hasWindow && windowIdBig !== undefined && callToolDeliveryModeTools.has('press_key')) {
        const res = await instance.callTool(
          'press_key',
          serializeCallToolPayload(
            {
              pid: Math.trunc(pid),
              delivery_mode: deliveryModeParam,
              key,
            },
            windowIdBig,
          ),
          { signal },
        )
        return normalizeCallToolOutcome('press_key', deliveryModeParam, res, { key })
      }
      await instance.pressKey({ key, target: cuaTarget }, { signal })
      return { performed: 'press_key', key, deliveryMode: deliveryModeParam }
    }

    if (actionKind === 'hotkey') {
      const keys = Array.isArray(params.keys)
        ? params.keys.filter((k): k is string => typeof k === 'string')
        : []
      if (!hasWindow && deliveryModeParam === 'background') {
        return {
          performed: 'hotkey',
          deliveryMode: 'background',
          escalated: true,
          escalationTarget: 'foreground',
          escalationReason: 'route_unavailable',
        }
      }
      if (hasWindow && windowIdBig !== undefined && callToolDeliveryModeTools.has('hotkey')) {
        const res = await instance.callTool(
          'hotkey',
          serializeCallToolPayload(
            {
              pid: Math.trunc(pid),
              delivery_mode: deliveryModeParam,
              keys,
            },
            windowIdBig,
          ),
          { signal },
        )
        return normalizeCallToolOutcome('hotkey', deliveryModeParam, res, {})
      }
      await instance.hotkey({ keys, target: cuaTarget }, { signal })
      return { performed: 'hotkey', deliveryMode: deliveryModeParam }
    }

    if (actionKind === 'invoke_element') {
      const automationId = asString(params.automationId)
      const name = asString(params.name)
      const controlType = asString(params.controlType)
      const pattern = asString(params.pattern)
      const res = await instance.callTool(
        'invoke_element',
        serializeCallToolPayload(
          {
            ...(hasWindow ? { pid: Math.trunc(pid) } : {}),
            ...(elementToken === undefined ? {} : { element_token: elementToken }),
            ...(snapshotId === undefined ? {} : { snapshot_id: snapshotId }),
            ...(automationId === undefined ? {} : { automationId }),
            ...(name === undefined ? {} : { name }),
            ...(controlType === undefined ? {} : { controlType }),
            ...(pattern === undefined ? {} : { pattern }),
          },
          hasWindow ? windowIdBig : undefined,
        ),
        { signal },
      )
      throwIfCallToolError('invoke_element', res, parseToolRawJson(res.rawJson))
      return { performed: 'invoke_element', deliveryMode: deliveryModeParam }
    }

    if (actionKind === 'set_value') {
      const text = asString(params.text) ?? ''
      const automationId = asString(params.automationId)
      const name = asString(params.name)
      const controlType = asString(params.controlType)
      const res = await instance.callTool(
        'set_value',
        serializeCallToolPayload(
          {
            ...(hasWindow ? { pid: Math.trunc(pid) } : {}),
            ...(elementToken === undefined ? {} : { element_token: elementToken }),
            ...(snapshotId === undefined ? {} : { snapshot_id: snapshotId }),
            ...(automationId === undefined ? {} : { automationId }),
            ...(name === undefined ? {} : { name }),
            ...(controlType === undefined ? {} : { controlType }),
            value: text,
          },
          hasWindow ? windowIdBig : undefined,
        ),
        { signal },
      )
      throwIfCallToolError('set_value', res, parseToolRawJson(res.rawJson))
      return { performed: 'set_value', valueLength: text.length, deliveryMode: deliveryModeParam }
    }

    if (actionKind === 'bring_to_front' && hasWindow && windowIdBig !== undefined) {
      const res = await instance.callTool(
        'bring_to_front',
        serializeCallToolPayload({ pid: Math.trunc(pid) }, windowIdBig),
        { signal },
      )
      throwIfCallToolError('bring_to_front', res, parseToolRawJson(res.rawJson))
      return { performed: 'bring_to_front' }
    }

    throw new ObservationError('INVALID_ACTION', `observation: worker 不支持的动作 "${actionKind}"`)
  }

  const runOperation = async (
    req: CuaWorkerRequest,
    signal: AbortSignal,
  ): Promise<unknown> => {
    const params = req.params ?? {}
    switch (req.op) {
      case 'cancel': {
        const targetId = asString(params.targetId) ?? ''
        return { cancelled: cancel(targetId, asString(params.reason)) }
      }
      case 'health': {
        const probeDriver = asBoolean(params.probeDriver) === true
        if (!probeDriver && driver === undefined) {
          return {
            ok: true,
            workerPid: process.pid,
            driverLoaded: false,
            available: false,
          }
        }
        const loaded = await ensureDriver()
        if (signal.aborted) throw toAbortedObservationError(signal.reason)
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
        const { driver: instance } = await ensureDriver()
        if (signal.aborted) throw toAbortedObservationError(signal.reason)
        const out = await instance.callTool('list_apps', '{}', { signal })
        const parsed = parseToolRawJson(out.rawJson)
        if (isPlainRecord(parsed) && Array.isArray(parsed.apps)) {
          for (const item of parsed.apps) {
            if (!isPlainRecord(item)) continue
            const pid = asNumber(item.pid)
            const launchPath = asString(item.launchPath) ?? asString(item.launch_path) ?? asString(item.name)
            if (pid !== undefined && launchPath !== undefined && launchPath.trim().length > 0) {
              setBoundedMapEntry(exePathByPid, Math.trunc(pid), launchPath.trim(), MAX_PID_CACHE_SIZE)
            }
          }
          return { apps: parsed.apps }
        }
        return { apps: [], rawText: out.text }
      }
      case 'list_windows': {
        const { driver: instance } = await ensureDriver()
        if (signal.aborted) throw toAbortedObservationError(signal.reason)
        const pid = asNumber(params.pid)
        const onScreenOnly = asBoolean(params.onScreenOnly)
        const out = await instance.listWindows(
          {
            ...(pid === undefined ? {} : { pid: Math.trunc(pid) }),
            ...(onScreenOnly === undefined ? {} : { onScreenOnly }),
          },
          { signal },
        )
        checkAborted(signal)
        if (asBoolean(params.includeExePath) === true) {
          const unprobedPids = out.windows
            .map(w => w.pid)
            .filter((p): p is number => p !== undefined && p > 0 && !exePathByPid.has(p) && !exePathProbedPids.has(p))
          if (unprobedPids.length > 0) {
            await refreshExePaths(instance, unprobedPids, signal)
          }
        }
        let maxZ: bigint | undefined
        for (const win of out.windows) {
          if (win.zIndex !== undefined && (maxZ === undefined || win.zIndex > maxZ)) {
            maxZ = win.zIndex
          }
        }
        return {
          windows: out.windows.map(win => serializeCuaWindow(win, maxZ, exePathByPid)),
        }
      }
      case 'get_window_state': {
        const { driver: instance } = await ensureDriver()
        if (signal.aborted) throw toAbortedObservationError(signal.reason)
        const pid = Math.trunc(asNumber(params.pid) ?? 0)
        const windowId = parseBigIntWindowId(params.windowId)
        const query = asString(params.query)
        const includeAccessibilityTree = asBoolean(params.includeAccessibilityTree)
        const includeScreenshot = asBoolean(params.includeScreenshot)
        const maxElements = asNumber(params.maxElements) ?? 300
        const maxDepth = asNumber(params.maxDepth) ?? 32
        const maxDimension = asNumber(params.maxDimension)
        const state = await instance.getWindowState(
          {
            pid,
            windowId,
            ...(query === undefined ? {} : { query }),
            ...(includeAccessibilityTree === undefined ? {} : { includeAccessibilityTree }),
            ...(includeScreenshot === undefined ? {} : { includeScreenshot }),
            maxElements: Math.trunc(maxElements),
            maxDepth: Math.trunc(maxDepth),
            ...(maxDimension === undefined ? {} : { maxDimension: Math.trunc(maxDimension) }),
          },
          { signal },
        )
        checkAborted(signal)
        recordSnapshotTokens(state)
        return serializeCuaWindowState(state)
      }
      case 'zoom': {
        const { driver: instance } = await ensureDriver()
        if (signal.aborted) throw toAbortedObservationError(signal.reason)
        const pid = Math.trunc(asNumber(params.pid) ?? 0)
        const windowIdBig = parseBigIntWindowId(params.windowId)
        const windowIdStr = String(windowIdBig)
        const x1 = asNumber(params.x1) ?? 0
        const y1 = asNumber(params.y1) ?? 0
        const x2 = asNumber(params.x2) ?? 0
        const y2 = asNumber(params.y2) ?? 0
        const toolResult = await instance.callTool(
          'zoom',
          serializeCallToolPayload({ pid, x1, y1, x2, y2 }, windowIdBig),
          { signal },
        )
        checkAborted(signal)
        zoomSeq += 1
        const zoomId = `zoom_${String(zoomSeq)}`
        zooms.set(zoomId, {
          zoomId,
          pid,
          windowId: windowIdStr,
          x1,
          y1,
          x2,
          y2,
        })
        if (zooms.size > 16) {
          const oldest = zooms.keys().next().value
          if (oldest !== undefined) zooms.delete(oldest)
        }
        return {
          zoomId,
          pid,
          windowId: windowIdStr,
          x1,
          y1,
          x2,
          y2,
          text: toolResult.text,
          rawJson: toolResult.rawJson,
          isError: toolResult.isError,
          parsed: parseToolRawJson(toolResult.rawJson),
        }
      }
      case 'verify_state': {
        const { driver: instance } = await ensureDriver()
        if (signal.aborted) throw toAbortedObservationError(signal.reason)
        const pid = Math.trunc(asNumber(params.pid) ?? 0)
        const windowIdBig = parseBigIntWindowId(params.windowId)
        const expect = Array.isArray(params.expect) ? params.expect : []
        const timeoutMs = asNumber(params.timeoutMs)
        const stableSamples = asNumber(params.stableSamples)
        const includeScreenshot = asBoolean(params.includeScreenshot)
        try {
          const toolResult = await instance.callTool(
            'verify_state',
            serializeCallToolPayload(
              {
                pid,
                expect,
                ...(timeoutMs === undefined ? {} : { timeout_ms: Math.trunc(timeoutMs) }),
                ...(stableSamples === undefined ? {} : { stable_samples: Math.trunc(stableSamples) }),
                ...(includeScreenshot === undefined ? {} : { include_screenshot: includeScreenshot }),
              },
              windowIdBig,
            ),
            { signal },
          )
          const parsed = parseToolRawJson(toolResult.rawJson)
          if (isPlainRecord(parsed)) {
            return {
              ok: !toolResult.isError,
              ...parsed,
              rawText: toolResult.text,
            }
          }
          return {
            ok: !toolResult.isError,
            status: toolResult.isError ? 2 : 0,
            stable: !toolResult.isError,
            rawText: toolResult.text,
          }
        } catch (err: unknown) {
          checkAborted(signal)
          // Timeout or driver verification unavailability degrades to VerificationStatus.Unknown (2) without killing the persistent worker.
          return {
            ok: false,
            status: 2,
            stable: false,
            reason: err instanceof Error ? err.message : String(err),
          }
        }
      }
      case 'act': {
        return await executeActParams(params, signal)
      }
      case 'batch_act': {
        const steps: readonly unknown[] = Array.isArray(params.steps) ? params.steps : []
        const sharedPid = asNumber(params.pid)
        const sharedWindowId = params.windowId
        const sharedDisplayId = asString(params.displayId)
        const sharedDeliveryMode = asString(params.deliveryMode)
        const completedSteps: Readonly<Record<string, unknown>>[] = []
        for (let idx = 0; idx < steps.length; idx += 1) {
          checkAborted(signal)
          const rawStep = steps[idx]
          if (!isPlainRecord(rawStep)) {
            return {
              batchSucceeded: false,
              totalSteps: steps.length,
              completedCount: completedSteps.length,
              completedSteps,
              failedStep: {
                stepIndex: idx,
                action: 'wait',
                code: 'INVALID_ACTION',
                error: 'observation: batch 步骤格式无效',
              },
            }
          }
          const stepAction = asString(rawStep.kind) ?? 'wait'
          try {
            if (stepAction === 'wait') {
              const durationMs = Math.max(50, Math.min(5000, Math.trunc(asNumber(rawStep.durationMs) ?? 250)))
              await new Promise<void>((resolveWait, rejectWait) => {
                if (signal.aborted) {
                  rejectWait(toAbortedObservationError(signal.reason))
                  return
                }
                const timer = setTimeout(() => {
                  signal.removeEventListener('abort', onAbort)
                  resolveWait()
                }, durationMs)
                const onAbort = (): void => {
                  clearTimeout(timer)
                  rejectWait(toAbortedObservationError(signal.reason))
                }
                signal.addEventListener('abort', onAbort, { once: true })
              })
              completedSteps.push({ stepIndex: idx, action: 'wait', performed: 'wait' })
            } else {
              const stepParams: Record<string, unknown> = {
                ...(sharedPid === undefined ? {} : { pid: sharedPid }),
                ...(sharedWindowId === undefined ? {} : { windowId: sharedWindowId }),
                ...(sharedDisplayId === undefined ? {} : { displayId: sharedDisplayId }),
                ...(sharedDeliveryMode === undefined ? {} : { deliveryMode: sharedDeliveryMode }),
                ...rawStep,
              }
              const stepResult = await executeActParams(stepParams, signal)
              if (stepResult.escalated === true) {
                const reasonText = typeof stepResult.escalationReason === 'string'
                  ? stepResult.escalationReason
                  : 'route_unavailable'
                return {
                  batchSucceeded: false,
                  totalSteps: steps.length,
                  completedCount: completedSteps.length,
                  completedSteps,
                  failedStep: {
                    stepIndex: idx,
                    action: stepAction,
                    code: 'CONTROL_DENIED',
                    error: `observation: 后台控制未送达，需要升级为前台输入 (${reasonText})`,
                  },
                }
              }
              completedSteps.push({
                stepIndex: idx,
                action: stepAction,
                ...stepResult,
              })
            }
          } catch (err: unknown) {
            if (signal.aborted) throw toAbortedObservationError(signal.reason)
            const obsErr = err instanceof ObservationError
              ? err
              : new ObservationError('BACKEND_FAILED', err instanceof Error ? err.message : String(err))
            return {
              batchSucceeded: false,
              totalSteps: steps.length,
              completedCount: completedSteps.length,
              completedSteps,
              failedStep: {
                stepIndex: idx,
                action: stepAction,
                code: obsErr.code,
                error: obsErr.message,
              },
            }
          }
        }
        return {
          batchSucceeded: true,
          totalSteps: steps.length,
          completedCount: completedSteps.length,
          completedSteps,
        }
      }
      case 'browser_tool': {
        const { driver: instance } = await ensureDriver()
        if (signal.aborted) throw toAbortedObservationError(signal.reason)
        const toolName = asString(params.toolName) ?? ''
        const args = isPlainRecord(params.args) ? params.args : {}
        const toolResult = await instance.callTool(toolName, JSON.stringify(args), { signal })
        return {
          text: toolResult.text,
          rawJson: toolResult.rawJson,
          isError: toolResult.isError,
          parsed: parseToolRawJson(toolResult.rawJson),
        }
      }
      case 'cursor_control': {
        const { driver: instance } = await ensureDriver()
        if (signal.aborted) throw toAbortedObservationError(signal.reason)
        const action = asString(params.action) ?? 'state'
        const session = asString(params.session) ?? 'avenlo'
        if (action === 'enabled') {
          const enabled = asBoolean(params.enabled) ?? false
          cursorEnabled = enabled
          const res = await instance.callTool('set_agent_cursor_enabled', JSON.stringify({ session, enabled }), { signal })
          return { ok: !res.isError, enabled, rawText: res.text }
        }
        if (action === 'motion') {
          const res = await instance.callTool('set_agent_cursor_motion', JSON.stringify({ session, ...params }), { signal })
          return { ok: !res.isError, rawText: res.text }
        }
        if (action === 'theme') {
          const res = await instance.callTool('set_agent_cursor_theme', JSON.stringify({ session, ...params }), { signal })
          return { ok: !res.isError, rawText: res.text }
        }
        const res = await instance.callTool('get_agent_cursor_state', JSON.stringify({ session }), { signal })
        return { ok: !res.isError, enabled: cursorEnabled, parsed: parseToolRawJson(res.rawJson), rawText: res.text }
      }
      case 'release_modifiers': {
        let abortedCount = 0
        for (const [id, ctrl] of inFlight.entries()) {
          if (id !== req.id) {
            ctrl.abort(toAbortedObservationError(new Error('co-drive interrupted: release_modifiers')))
            abortedCount += 1
          }
        }
        const osReleased = options.releaseOsModifiers !== undefined
          ? options.releaseOsModifiers()
          : (loadWin32ModifierReleaser()?.releaseAll() ?? false)
        return {
          released: true,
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
    inFlight.set(req.id, callController)
    const onExternalAbort = (): void => {
      callController.abort(toAbortedObservationError(externalSignal?.reason))
    }
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true })
    try {
      const combined = externalSignal === undefined
        ? callController.signal
        : AbortSignal.any([externalSignal, callController.signal])
      return await runOperation(req, combined)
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
    if (!isPlainRecord(parsed) || typeof parsed.id !== 'string' || typeof parsed.op !== 'string') {
      writeNdjsonLine({ id: '', ok: false, errorCode: 'BACKEND_FAILED', error: 'Malformed worker request envelope' })
      return
    }
    const req: CuaWorkerRequest = {
      id: parsed.id,
      op: parsed.op as CuaWorkerOp,
      ...(isPlainRecord(parsed.params) ? { params: parsed.params } : {}),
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
