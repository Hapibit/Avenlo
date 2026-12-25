/**
 * Win32 `WM_INPUT` hardware-level input takeover lease active strictly during Tier-2 foreground
 * control (`startLease` / `stopLease`). Discriminates physical user input (`RAWINPUTHEADER.hDevice !== 0`)
 * from AI `SendInput` (`hDevice === 0`), supports single-`Esc` lease abort, `< 600 ms` double-`Esc`
 * global kill switch, and `<= 4 px` Corner Slam fail-safe with zero keylogging, halting automation
 * and explicitly releasing all held modifier keys & mouse buttons in `< 10 ms`.
 */
import { reportDesktopMainFallback, runDesktopTeardown } from './pet-ipc.ts'
import { loadWin32Koffi } from './pet-window.ts'

export const WM_INPUT = 0x00ff
export const RIM_TYPEMOUSE = 0
export const RIM_TYPEKEYBOARD = 1
export const RID_INPUT = 0x10000003
export const RIDEV_REMOVE = 0x00000001
export const RIDEV_INPUTSINK = 0x00000100
export const HWND_MESSAGE = -3n
export const VK_ESCAPE = 0x1b
const AVENLO_INPUT_MARKER = 0x4156_4e4cn
import {
  createDesktopKillSwitchState,
  DEFAULT_MOUSE_DEADZONE_WINDOW_MS,
  normalizeScreenBoundsList,
  stepMouseDeadzone,
  type DesktopKillSwitchReason,
  type DesktopScreenBounds,
  type MouseDeadzoneState,
  type RawInputClassification,
  type VirtualScreenBoundsProvider,
  type WmInputInterruptEvent,
  type WmInputInterruptReason,
  type WmInputLeaseFailSafeConfig,
} from './wm-kill-switch.ts'
export * from './wm-kill-switch.ts'
const DEFAULT_CORNER_POLL_INTERVAL_MS = 50

const RI_KEY_BREAK = 0x0001
const INPUT_KEYBOARD = 1
const KEYEVENTF_EXTENDEDKEY = 0x0001
const KEYEVENTF_KEYUP = 0x0002
const RAWINPUT_FAST_PATH_BYTES = 128
const RAWINPUT_MAX_BYTES = 4096
const RAWINPUT_BUFFER_INSUFFICIENT = 0xffffffff

/** All Win32 modifier virtual keys inspected for held state on panic/interrupt release. */
export const MODIFIER_VIRTUAL_KEYS = [
  0x11, 0xa2, 0xa3, 0x10, 0xa0, 0xa1, 0x12, 0xa4, 0xa5, 0x5b, 0x5c,
] as const

/** Safe subset released only when `GetAsyncKeyState` is unavailable (never blind-fires Win/Alt). */
const SAFE_FALLBACK_MODIFIER_VKS = [0x11, 0xa2, 0xa3, 0x10, 0xa0, 0xa1] as const

const EXTENDED_MODIFIER_KEYS = new Set<number>([0xa3, 0xa5, 0x5b, 0x5c])

export interface WmInputLeaseOptions {
  readonly onInterrupt: (event: WmInputInterruptEvent) => void
  readonly onKillSwitch?: (reason: DesktopKillSwitchReason, event: WmInputInterruptEvent) => void
  readonly loadKoffi?: typeof loadWin32Koffi
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  readonly releaseInputHook?: () => boolean
  readonly getAsyncKeyState?: (vk: number) => number
  readonly registerHook?: (onRawInput: (buf: Uint8Array) => void) => () => void
  readonly cornerFailSafe?: boolean
  readonly cornerMarginPx?: number
  readonly doubleEscWindowMs?: number
  readonly virtualScreenBounds?: VirtualScreenBoundsProvider
  readonly getCursorPos?: () => { readonly x: number; readonly y: number } | null
  readonly now?: () => number
  readonly cornerPollIntervalMs?: number
  /** Optional cumulative mouse motion deadzone in pixels before pure relative mouse jitter triggers human takeover (default `0`). */
  readonly mouseDeadzonePx?: number
  /** Sliding decay window in milliseconds within which relative mouse motion must accumulate to reach `mouseDeadzonePx` (default `140`). */
  readonly mouseDeadzoneWindowMs?: number
}

export interface WmInputLeaseHandle {
  startLease(sessionId: string): boolean
  /** Suspend active takeover checks between actions while keeping `Esc` / double-`Esc` fail-safe armed for the turn. */
  pauseLease?(): void
  stopLease(): void
  isActive(): boolean
  activeSessionId(): string | null
  lastInterruptReason(): DesktopKillSwitchReason | null
  releaseModifiers(): boolean
  configureFailSafe?(config: WmInputLeaseFailSafeConfig): void
  /** Deterministic entrypoint feeding a raw `WM_INPUT` buffer into the active lease classifier. */
  handleRawInputBufferForTest(buf: Uint8Array, nowMs?: number): boolean
  /** Deterministic entrypoint checking cursor coordinates against the Corner Slam fail-safe. */
  checkCursorPositionForTest(point: { readonly x: number; readonly y: number }): boolean
  dispose(): void
}

interface FullKoffiLibrary {
  func(sig: string): (...args: never[]) => unknown
}

interface FullKoffiModule {
  load(lib: string): FullKoffiLibrary
  address(value: unknown): bigint
  proto(sig: string): unknown
  pointer(type: unknown): unknown
  register(cb: (hwnd: unknown, msg: number, wParam: bigint, lParam: bigint) => bigint, ptrType: unknown): unknown
  unregister(handle: unknown): void
}

function isFullKoffiModule(value: unknown): value is FullKoffiModule {
  return typeof value === 'object'
    && value !== null
    && ['load', 'address', 'proto', 'pointer', 'register', 'unregister'].every(k => typeof Reflect.get(value, k) === 'function')
}

interface Win32RawInputApi {
  readonly koffi: FullKoffiModule
  readonly pointerSize: 4 | 8
  readonly getModuleHandleW: (name: null) => unknown
  readonly defWindowProcW: (hwnd: unknown, msg: number, wParam: bigint, lParam: bigint) => bigint
  readonly registerClassExW: (wcx: Uint8Array) => number
  readonly createWindowExW: (
    exStyle: number, className: Uint16Array, windowName: null, style: number,
    x: number, y: number, w: number, h: number,
    parent: bigint, menu: null, instance: unknown, param: null,
  ) => unknown
  readonly destroyWindow: (hwnd: unknown) => boolean
  readonly unregisterClassW: (className: Uint16Array, instance: unknown) => boolean
  readonly registerRawInputDevices: (devices: Uint8Array, count: number, cbSize: number) => boolean
  readonly getRawInputData: (
    hRawInput: bigint, uiCommand: number, pData: Uint8Array | null, pcbSize: Uint32Array, cbSizeHeader: number,
  ) => number
  readonly sendInput: (cInputs: number, pInputs: Uint8Array, cbSize: number) => number
  readonly getAsyncKeyState?: (vk: number) => number
  readonly getCursorPos?: (lpPoint: Int32Array) => boolean
  readonly wndProcPtrType: unknown
}

const resolvePointerSize = (arch: string): 4 | 8 => arch === 'ia32' ? 4 : 8
const headerByteSize = (pointerSize: 4 | 8): number => pointerSize === 8 ? 24 : 16

function writePointer(buf: Buffer, pointerSize: 4 | 8, offset: number, value: bigint): void {
  if (pointerSize === 8) buf.writeBigUInt64LE(value, offset)
  else buf.writeUInt32LE(Number(value & 0xffffffffn), offset)
}

/**
 * Parse a Win32 `RAWINPUT` buffer without retaining or logging any key values.
 * Only exposes `dwType`, `hDevice` (`0n` for synthetic `SendInput`), and boolean `isEscapeKey`.
 */
export function parseRawInputBuffer(
  buf: Uint8Array,
  pointerSize: 4 | 8 = resolvePointerSize(process.arch),
): RawInputClassification | null {
  const hdrSize = headerByteSize(pointerSize)
  if (buf.byteLength < hdrSize) return null
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const dwType = view.getUint32(0, true)
  const hDevice = pointerSize === 8 ? view.getBigUint64(8, true) : BigInt(view.getUint32(8, true))
  let isEscapeKey = false
  let extraInfo: bigint | undefined
  if (dwType === RIM_TYPEKEYBOARD && buf.byteLength >= hdrSize + 8) {
    const flags = view.getUint16(hdrSize + 2, true)
    const vKey = view.getUint16(hdrSize + 6, true)
    isEscapeKey = vKey === VK_ESCAPE && (flags & RI_KEY_BREAK) === 0
    if (buf.byteLength >= hdrSize + 16) {
      const rawExtra = view.getUint32(hdrSize + 12, true)
      if (rawExtra !== 0) extraInfo = BigInt(rawExtra)
    }
  }
  if (dwType === RIM_TYPEMOUSE && buf.byteLength >= hdrSize + 20) {
    const mouseButtonFlags = view.getUint16(hdrSize + 4, true)
    const mouseDeltaX = view.getInt32(hdrSize + 12, true)
    const mouseDeltaY = view.getInt32(hdrSize + 16, true)
    if (buf.byteLength >= hdrSize + 24) {
      const rawExtra = view.getUint32(hdrSize + 20, true)
      if (rawExtra !== 0) extraInfo = BigInt(rawExtra)
    }
    return {
      dwType, hDevice, isEscapeKey, mouseDeltaX, mouseDeltaY, mouseButtonFlags,
      ...(extraInfo === undefined ? {} : { extraInfo }),
    }
  }
  return { dwType, hDevice, isEscapeKey, ...(extraInfo === undefined ? {} : { extraInfo }) }
}

/**
 * Build a batched Win32 `INPUT[]` buffer issuing `KEYEVENTF_KEYUP` strictly for the specified
 * held modifier virtual keys (never emits phantom mouse-button-up events).
 */
export function buildModifierReleaseInputs(
  pointerSize: 4 | 8 = resolvePointerSize(process.arch),
  virtualKeys: readonly number[] = MODIFIER_VIRTUAL_KEYS,
): Buffer {
  const inputSize = pointerSize === 8 ? 40 : 28
  const unionOffset = pointerSize === 8 ? 8 : 4
  const buf = Buffer.alloc(virtualKeys.length * inputSize)
  for (let index = 0; index < virtualKeys.length; index += 1) {
    const vk = virtualKeys[index]
    if (vk === undefined) continue
    const base = index * inputSize
    buf.writeUInt32LE(INPUT_KEYBOARD, base)
    buf.writeUInt16LE(vk, base + unionOffset)
    buf.writeUInt32LE(KEYEVENTF_KEYUP | (EXTENDED_MODIFIER_KEYS.has(vk) ? KEYEVENTF_EXTENDEDKEY : 0), base + unionOffset + 4)
  }
  return buf
}

/** Build a 2-entry Win32 `RAWINPUTDEVICE[]` buffer for Mouse (`0x01:0x02`) and Keyboard (`0x01:0x06`). */
export function buildRawInputDeviceBuffer(
  hwndTarget: bigint,
  remove: boolean,
  pointerSize: 4 | 8 = resolvePointerSize(process.arch),
): Buffer {
  const entrySize = pointerSize === 8 ? 16 : 12
  const buf = Buffer.alloc(entrySize * 2)
  const flags = remove ? RIDEV_REMOVE : RIDEV_INPUTSINK
  const target = remove ? 0n : hwndTarget
  for (const [slot, usage] of [[0, 0x02], [entrySize, 0x06]] as const) {
    buf.writeUInt16LE(0x01, slot)
    buf.writeUInt16LE(usage, slot + 2)
    buf.writeUInt32LE(flags, slot + 4)
    writePointer(buf, pointerSize, slot + 8, target)
  }
  return buf
}

function encodeUtf16NullTerminated(text: string): Uint16Array {
  const out = new Uint16Array(text.length + 1)
  for (let i = 0; i < text.length; i += 1) out[i] = text.charCodeAt(i)
  out[text.length] = 0
  return out
}

function pointerToBigInt(value: unknown, koffi: FullKoffiModule): bigint {
  if (typeof value === 'bigint') return value
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value)
  try {
    return koffi.address(value)
  } catch (error: unknown) {
    reportDesktopMainFallback('wm-lease-pointer-address', error, true)
    return 0n
  }
}

let cachedWin32Api: Win32RawInputApi | null | undefined

function resolveWin32Api(
  loadKoffiFn: typeof loadWin32Koffi,
  platform: NodeJS.Platform,
  arch: string,
  hasExplicitLoader: boolean,
): Win32RawInputApi | null {
  if (platform !== 'win32' || (!hasExplicitLoader && process.env.VITEST !== undefined)) return null
  if (!hasExplicitLoader && cachedWin32Api !== undefined) return cachedWin32Api
  try {
    const rawKoffi = loadKoffiFn()
    if (!isFullKoffiModule(rawKoffi)) return null
    const user32 = rawKoffi.load('user32.dll')
    const kernel32 = rawKoffi.load('kernel32.dll')
    const pointerSize = resolvePointerSize(arch)
    const wndProcProto = rawKoffi.proto('intptr __stdcall AvenloWmInputWndProc(void *hWnd, uint32 msg, uintptr wParam, intptr lParam)')
    let getCursorPos: Win32RawInputApi['getCursorPos']
    try {
      getCursorPos = user32.func('bool __stdcall GetCursorPos(_Out_ int32_t *lpPoint)') as Win32RawInputApi['getCursorPos']
    } catch (error: unknown) {
      reportDesktopMainFallback('wm-lease-getcursorpos-bind', error, true)
      getCursorPos = undefined
    }
    let getAsyncKeyState: Win32RawInputApi['getAsyncKeyState']
    try {
      getAsyncKeyState = user32.func('int16 __stdcall GetAsyncKeyState(int32 vKey)') as Win32RawInputApi['getAsyncKeyState']
    } catch (error: unknown) {
      reportDesktopMainFallback('wm-lease-getasynckeystate-bind', error, true)
      getAsyncKeyState = undefined
    }
    const api: Win32RawInputApi = {
      koffi: rawKoffi,
      pointerSize,
      getModuleHandleW: kernel32.func('void * __stdcall GetModuleHandleW(const uint16 *lpModuleName)') as (name: null) => unknown,
      defWindowProcW: user32.func('intptr __stdcall DefWindowProcW(void *hWnd, uint32 msg, uintptr wParam, intptr lParam)') as Win32RawInputApi['defWindowProcW'],
      registerClassExW: user32.func('uint16 __stdcall RegisterClassExW(const void *lpwcx)') as Win32RawInputApi['registerClassExW'],
      createWindowExW: user32.func(
        'void * __stdcall CreateWindowExW(uint32 dwExStyle, const uint16 *lpClassName, const uint16 *lpWindowName, uint32 dwStyle, int32 x, int32 y, int32 w, int32 h, intptr hWndParent, void *hMenu, void *hInstance, void *lpParam)',
      ) as Win32RawInputApi['createWindowExW'],
      destroyWindow: user32.func('bool __stdcall DestroyWindow(void *hWnd)') as Win32RawInputApi['destroyWindow'],
      unregisterClassW: user32.func('bool __stdcall UnregisterClassW(const uint16 *lpClassName, void *hInstance)') as Win32RawInputApi['unregisterClassW'],
      registerRawInputDevices: user32.func(
        'bool __stdcall RegisterRawInputDevices(const void *pRawInputDevices, uint32 uiNumDevices, uint32 cbSize)',
      ) as Win32RawInputApi['registerRawInputDevices'],
      getRawInputData: user32.func(
        'uint32 __stdcall GetRawInputData(intptr hRawInput, uint32 uiCommand, void *pData, _Inout_ uint32 *pcbSize, uint32 cbSizeHeader)',
      ) as Win32RawInputApi['getRawInputData'],
      sendInput: user32.func(
        'uint32 __stdcall SendInput(uint32 cInputs, const void *pInputs, int32 cbSize)',
      ) as Win32RawInputApi['sendInput'],
      ...(getAsyncKeyState === undefined ? {} : { getAsyncKeyState }),
      ...(getCursorPos === undefined ? {} : { getCursorPos }),
      wndProcPtrType: rawKoffi.pointer(wndProcProto),
    }
    if (!hasExplicitLoader) cachedWin32Api = api
    return api
  } catch (error: unknown) {
    if (!hasExplicitLoader) cachedWin32Api = null
    reportDesktopMainFallback('wm-lease-win32-api', error, true)
    return null
  }
}

/** Create a Tier-2 hardware takeover lease manager using Win32 `WM_INPUT` (`RIDEV_INPUTSINK`). */
export function createWmInputLease(options: WmInputLeaseOptions): WmInputLeaseHandle {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const pointerSize = resolvePointerSize(arch)
  const loadKoffiFn = options.loadKoffi ?? loadWin32Koffi
  const hasExplicitLoader = options.loadKoffi !== undefined
  const cornerPollIntervalMs = options.cornerPollIntervalMs ?? DEFAULT_CORNER_POLL_INTERVAL_MS

  let explicitCornerFailSafe = options.cornerFailSafe
  let virtualBoundsSource = options.virtualScreenBounds
  let customCursorReader = options.getCursorPos

  const killSwitch = createDesktopKillSwitchState({
    ...(options.doubleEscWindowMs === undefined ? {} : { doubleEscWindowMs: options.doubleEscWindowMs }),
    ...(options.cornerMarginPx === undefined ? {} : { cornerMarginPx: options.cornerMarginPx }),
    cornerFailSafe: explicitCornerFailSafe ?? true,
  })

  let disposed = false
  let activeSession: string | null = null
  let escWatchSession: string | null = null
  let lastActiveSession: string | null = null
  let lastRecordedReason: DesktopKillSwitchReason | null = null
  let leaseEpoch = 0
  let scheduledInterruptEpoch = 0
  let cleanupCustomHook: (() => void) | undefined
  let cornerPollTimer: ReturnType<typeof setInterval> | undefined
  let lastPolledCursorX = Number.NaN
  let lastPolledCursorY = Number.NaN
  let lastHumanMouseAt = 0
  let lastSyntheticMouseAt = 0
  let classSeq = 0
  let inWndProcDepth = 0
  let rawInputRegistered = false
  let persistentWindow: {
    readonly api: Win32RawInputApi
    readonly hwnd: unknown
    readonly hwndBig: bigint
    readonly className: Uint16Array
    readonly hInstance: unknown
    readonly cbHandle: unknown
    readonly ridEntrySize: number
  } | undefined

  const cursorPointScratch = new Int32Array(2)
  const mouseDeadzonePx = typeof options.mouseDeadzonePx === 'number' && Number.isFinite(options.mouseDeadzonePx) && options.mouseDeadzonePx > 0
    ? Math.trunc(options.mouseDeadzonePx)
    : 0
  const mouseDeadzoneWindowMs = typeof options.mouseDeadzoneWindowMs === 'number'
    && Number.isFinite(options.mouseDeadzoneWindowMs)
    && options.mouseDeadzoneWindowMs > 0
    ? Math.trunc(options.mouseDeadzoneWindowMs)
    : DEFAULT_MOUSE_DEADZONE_WINDOW_MS
  let mouseDeadzoneState: MouseDeadzoneState | null = null
  const releaseInputStructSize = pointerSize === 8 ? 40 : 28

  const resolveVirtualBounds = (): DesktopScreenBounds | readonly DesktopScreenBounds[] | undefined => {
    if (virtualBoundsSource === undefined) return undefined
    return typeof virtualBoundsSource === 'function' ? virtualBoundsSource() : virtualBoundsSource
  }

  const readCursorPos = (): { readonly x: number; readonly y: number } | null => {
    if (customCursorReader !== undefined) return customCursorReader()
    const api = persistentWindow?.api ?? resolveWin32Api(loadKoffiFn, platform, arch, hasExplicitLoader)
    if (api?.getCursorPos === undefined) return null
    try {
      if (!api.getCursorPos(cursorPointScratch)) return null
      return { x: cursorPointScratch[0] ?? 0, y: cursorPointScratch[1] ?? 0 }
    } catch (error: unknown) {
      reportDesktopMainFallback('wm-lease-read-cursor', error, true)
      return null
    }
  }

  const releaseModifiers = (): boolean => {
    if (options.releaseInputHook !== undefined) return options.releaseInputHook()
    const api = resolveWin32Api(loadKoffiFn, platform, arch, hasExplicitLoader)
    if (api === null) return true
    try {
      const keyStateFn = options.getAsyncKeyState ?? api.getAsyncKeyState
      const vksToRelease: readonly number[] = keyStateFn !== undefined
        ? MODIFIER_VIRTUAL_KEYS.filter(vk => (keyStateFn(vk) & 0x8000) !== 0)
        : SAFE_FALLBACK_MODIFIER_VKS
      if (vksToRelease.length === 0) return true
      const payload = buildModifierReleaseInputs(api.pointerSize, vksToRelease)
      return api.sendInput(vksToRelease.length, payload, releaseInputStructSize) === vksToRelease.length
    } catch (error: unknown) {
      reportDesktopMainFallback('wm-lease-release-modifiers', error, true)
      return false
    }
  }

  const stopCornerPoll = (): void => {
    lastPolledCursorX = Number.NaN
    lastPolledCursorY = Number.NaN
    if (cornerPollTimer === undefined) return
    clearInterval(cornerPollTimer)
    cornerPollTimer = undefined
  }

  const teardownCustomHook = (): void => {
    const cleanup = cleanupCustomHook
    cleanupCustomHook = undefined
    if (cleanup !== undefined) runDesktopTeardown('wm-lease-cleanup-hook', cleanup)
  }

  const removeRawInputDevices = (): void => {
    if (!rawInputRegistered || persistentWindow === undefined) return
    rawInputRegistered = false
    const { api, ridEntrySize } = persistentWindow
    const unregBuf = buildRawInputDeviceBuffer(0n, true, api.pointerSize)
    runDesktopTeardown('wm-lease-unregister-rawinput', () => {
      api.registerRawInputDevices(unregBuf, 2, ridEntrySize)
    })
  }

  const destroyPersistentWin32Window = (): void => {
    removeRawInputDevices()
    const current = persistentWindow
    if (current === undefined) return
    persistentWindow = undefined
    const { api, hwnd, className, hInstance, cbHandle } = current
    runDesktopTeardown('wm-lease-destroy-window', () => { api.destroyWindow(hwnd) })
    runDesktopTeardown('wm-lease-unregister-class', () => { api.unregisterClassW(className, hInstance) })
    runDesktopTeardown('wm-lease-unregister-callback', () => { api.koffi.unregister(cbHandle) })
  }

  const commitInterrupt = (
    sessionId: string,
    reason: WmInputInterruptReason,
    killSwitchReason: DesktopKillSwitchReason,
    startedAt: number,
    dropCustomHook: boolean,
  ): void => {
    leaseEpoch += 1
    activeSession = null
    mouseDeadzoneState = null
    const preserveEscWatch = killSwitchReason === 'escape'
    escWatchSession = preserveEscWatch
      ? (sessionId.length > 0 ? sessionId : (escWatchSession ?? lastActiveSession))
      : null
    lastRecordedReason = killSwitchReason
    lastHumanMouseAt = 0
    lastSyntheticMouseAt = 0
    stopCornerPoll()
    if (dropCustomHook) teardownCustomHook()
    if (!preserveEscWatch) removeRawInputDevices()
    const localReleaseStatus: 'released' | 'skipped' | 'failed' = reason === 'wm_input'
      ? 'skipped'
      : (releaseModifiers() ? 'released' : 'failed')
    const releasedModifiers = localReleaseStatus === 'released'
    const event: WmInputInterruptEvent = {
      sessionId,
      reason,
      elapsedMs: Number((performance.now() - startedAt).toFixed(3)),
      releasedModifiers,
      localReleaseStatus,
    }
    options.onInterrupt(event)
    options.onKillSwitch?.(killSwitchReason, event)
  }

  const startCornerPollIfEnabled = (): void => {
    stopCornerPoll()
    if (disposed || activeSession === null || !killSwitch.isCornerFailSafeEnabled()) return
    if (cornerPollIntervalMs <= 0 || !Number.isFinite(cornerPollIntervalMs)) return
    const bounds = normalizeScreenBoundsList(resolveVirtualBounds())
    if (bounds.length === 0) return
    if (customCursorReader === undefined && resolveWin32Api(loadKoffiFn, platform, arch, hasExplicitLoader)?.getCursorPos === undefined) {
      return
    }
    const initial = readCursorPos()
    if (initial !== null) {
      const inCorner = bounds.some(b =>
        initial.x >= b.x && initial.x < b.x + b.width && initial.y >= b.y && initial.y < b.y + b.height
        && (initial.x <= b.x + 4 || initial.x >= b.x + b.width - 5)
        && (initial.y <= b.y + 4 || initial.y >= b.y + b.height - 5))
      if (rawInputRegistered || inCorner) {
        lastPolledCursorX = initial.x
        lastPolledCursorY = initial.y
      }
    }
    const timer = setInterval(() => {
      if (disposed || activeSession === null) {
        stopCornerPoll()
        return
      }
      const cursor = readCursorPos()
      if (cursor === null) return
      if (cursor.x === lastPolledCursorX && cursor.y === lastPolledCursorY) return
      lastPolledCursorX = cursor.x
      lastPolledCursorY = cursor.y
      const nowMs = performance.now()
      const recentHuman = lastHumanMouseAt > 0 && lastHumanMouseAt >= lastSyntheticMouseAt && nowMs - lastHumanMouseAt <= 300
      const recentSynth = lastSyntheticMouseAt > lastHumanMouseAt && nowMs - lastSyntheticMouseAt <= 300
      if (rawInputRegistered ? !recentHuman : recentSynth) return
      const currentBounds = resolveVirtualBounds()
      if (killSwitch.checkCursorPosition(cursor, currentBounds) === 'corner_slam') {
        commitInterrupt(activeSession, 'corner_slam', 'corner_slam', performance.now(), true)
      }
    }, cornerPollIntervalMs)
    if (typeof timer.unref === 'function') timer.unref()
    cornerPollTimer = timer
  }

  const classifyPacket = (
    classified: RawInputClassification,
    nowMs: number,
    leaseActive: boolean,
    checkCorner: boolean,
  ): { readonly wireReason: WmInputInterruptReason; readonly killSwitchReason: DesktopKillSwitchReason } | null => {
    // Drop synthetic SendInput / Avenlo-stamped events before Esc or corner checks so AI never trips itself.
    if (classified.hDevice === 0n || classified.extraInfo === AVENLO_INPUT_MARKER) {
      if (classified.dwType === RIM_TYPEMOUSE) lastSyntheticMouseAt = nowMs
      return null
    }
    if (classified.dwType === RIM_TYPEMOUSE) lastHumanMouseAt = nowMs
    if (classified.isEscapeKey) {
      const ksReason = killSwitch.recordEscape(nowMs, leaseActive)
      if (ksReason === null) return null
      return {
        wireReason: ksReason === 'double_escape' ? 'double_escape' : 'esc',
        killSwitchReason: ksReason,
      }
    }
    if (!leaseActive) return null
    if (checkCorner && classified.dwType === RIM_TYPEMOUSE && killSwitch.isCornerFailSafeEnabled()) {
      const cursor = readCursorPos()
      if (cursor !== null && killSwitch.checkCursorPosition(cursor, resolveVirtualBounds()) === 'corner_slam') {
        return { wireReason: 'corner_slam', killSwitchReason: 'corner_slam' }
      }
    }
    if (
      mouseDeadzonePx > 0
      && classified.dwType === RIM_TYPEMOUSE
      && (classified.mouseButtonFlags ?? 0) === 0
      && classified.mouseDeltaX !== undefined
      && classified.mouseDeltaY !== undefined
    ) {
      const stepped = stepMouseDeadzone(
        mouseDeadzoneState,
        classified.mouseDeltaX,
        classified.mouseDeltaY,
        nowMs,
        mouseDeadzonePx,
        mouseDeadzoneWindowMs,
      )
      mouseDeadzoneState = stepped.next
      if (!stepped.tripped) return null
    }
    mouseDeadzoneState = null
    killSwitch.recordHumanInput(true)
    return { wireReason: 'wm_input', killSwitchReason: 'human_input' }
  }

  const processRawInputBuffer = (buf: Uint8Array, nowMsOverride?: number): boolean => {
    if (disposed || (activeSession === null && escWatchSession === null)) return false
    const startedAt = performance.now()
    const classified = parseRawInputBuffer(buf, pointerSize)
    if (classified === null) return false
    const nowMs = nowMsOverride ?? options.now?.() ?? startedAt
    const outcome = classifyPacket(classified, nowMs, activeSession !== null, true)
    if (outcome === null) return false
    const sessionId = activeSession ?? escWatchSession ?? lastActiveSession ?? ''
    commitInterrupt(sessionId, outcome.wireReason, outcome.killSwitchReason, startedAt, outcome.killSwitchReason !== 'escape')
    return true
  }

  const ensurePersistentWin32Window = (): boolean => {
    if (persistentWindow !== undefined) return true
    const api = resolveWin32Api(loadKoffiFn, platform, arch, hasExplicitLoader)
    if (api === null) return false

    const hdrSize = headerByteSize(api.pointerSize)
    const ridEntrySize = api.pointerSize === 8 ? 16 : 12
    const sizeBuf = new Uint32Array(1)
    let scratch = Buffer.allocUnsafe(RAWINPUT_FAST_PATH_BYTES)
    const hInstance = api.getModuleHandleW(null)
    classSeq += 1
    const className = encodeUtf16NullTerminated(`AvenloWmInputLease_${String(process.pid)}_${String(classSeq)}`)

    const cbHandle = api.koffi.register(
      (hwnd: unknown, msg: number, wParam: bigint, lParam: bigint): bigint => {
        inWndProcDepth += 1
        let pending: {
          sessionId: string
          epoch: number
          leaseActive: boolean
          reason: WmInputInterruptReason
          killSwitchReason: DesktopKillSwitchReason
          startedAt: number
        } | undefined
        try {
          const watchSession = activeSession ?? escWatchSession
          if (!disposed && msg === WM_INPUT && watchSession !== null) {
            sizeBuf[0] = scratch.byteLength
            let bytesRead = api.getRawInputData(lParam, RID_INPUT, scratch, sizeBuf, hdrSize)
            if (bytesRead === RAWINPUT_BUFFER_INSUFFICIENT || (bytesRead === 0 && sizeBuf[0] > scratch.byteLength)) {
              const needed = sizeBuf[0]
              if (needed > 0 && needed <= RAWINPUT_MAX_BYTES) {
                scratch = Buffer.allocUnsafe(needed)
                sizeBuf[0] = scratch.byteLength
                bytesRead = api.getRawInputData(lParam, RID_INPUT, scratch, sizeBuf, hdrSize)
              }
            }
            if (bytesRead > 0 && bytesRead !== RAWINPUT_BUFFER_INSUFFICIENT && bytesRead <= scratch.byteLength) {
              const startedAt = performance.now()
              const classified = parseRawInputBuffer(scratch.subarray(0, bytesRead), api.pointerSize)
              if (classified !== null && (classified.isEscapeKey || scheduledInterruptEpoch !== leaseEpoch)) {
                const nowMs = options.now?.() ?? startedAt
                const leaseActive = activeSession !== null
                const outcome = classifyPacket(classified, nowMs, leaseActive, true)
                if (outcome !== null) {
                  scheduledInterruptEpoch = leaseEpoch
                  pending = {
                    sessionId: watchSession,
                    epoch: leaseEpoch,
                    leaseActive,
                    reason: outcome.wireReason,
                    killSwitchReason: outcome.killSwitchReason,
                    startedAt,
                  }
                }
              }
            }
          }
          const defResult = api.defWindowProcW(hwnd, msg, wParam, lParam)
          if (pending !== undefined) {
            const p = pending
            queueMicrotask(() => {
              const upgradedFromEsc = p.killSwitchReason === 'double_escape'
                && activeSession === null
                && escWatchSession === p.sessionId
                && p.epoch + 1 === leaseEpoch
              if (
                !disposed
                && (upgradedFromEsc || (
                  p.epoch === leaseEpoch
                  && (p.leaseActive ? activeSession === p.sessionId : activeSession === null && escWatchSession === p.sessionId)
                ))
              ) {
                commitInterrupt(p.sessionId, p.reason, p.killSwitchReason, p.startedAt, false)
              }
            })
          }
          return defResult
        } finally {
          inWndProcDepth -= 1
        }
      },
      api.wndProcPtrType,
    )

    const wcxSize = api.pointerSize === 8 ? 80 : 48
    const wcx = Buffer.alloc(wcxSize)
    wcx.writeUInt32LE(wcxSize, 0)
    writePointer(wcx, api.pointerSize, 8, api.koffi.address(cbHandle))
    writePointer(wcx, api.pointerSize, api.pointerSize === 8 ? 24 : 20, pointerToBigInt(hInstance, api.koffi))
    writePointer(wcx, api.pointerSize, api.pointerSize === 8 ? 64 : 40, api.koffi.address(className))

    if (api.registerClassExW(wcx) === 0) {
      api.koffi.unregister(cbHandle)
      return false
    }

    const hwnd = api.createWindowExW(0, className, null, 0, 0, 0, 0, 0, HWND_MESSAGE, null, hInstance, null)
    const hwndBig = pointerToBigInt(hwnd, api.koffi)
    if (hwndBig === 0n) {
      api.unregisterClassW(className, hInstance)
      api.koffi.unregister(cbHandle)
      return false
    }

    persistentWindow = { api, hwnd, hwndBig, className, hInstance, cbHandle, ridEntrySize }
    return true
  }

  const installRawInputLeaseHook = (): boolean => {
    if (options.registerHook !== undefined) {
      cleanupCustomHook ??= options.registerHook(processRawInputBuffer)
      return true
    }
    if (!ensurePersistentWin32Window() || persistentWindow === undefined) return false
    if (rawInputRegistered) return true
    const { api, hwndBig, ridEntrySize } = persistentWindow
    try {
      rawInputRegistered = api.registerRawInputDevices(buildRawInputDeviceBuffer(hwndBig, false, api.pointerSize), 2, ridEntrySize)
    } catch (error: unknown) {
      reportDesktopMainFallback('wm-lease-register-rawinput', error, true)
      rawInputRegistered = false
    }
    return rawInputRegistered
  }

  return {
    startLease: (sessionId) => {
      if (disposed) return false
      const normalized = sessionId.trim()
      if (normalized.length === 0) return false
      if (activeSession === normalized && (options.registerHook !== undefined || rawInputRegistered)) return true
      if (!installRawInputLeaseHook()) {
        activeSession = null
        return false
      }
      if (lastActiveSession !== null && lastActiveSession !== normalized) killSwitch.reset()
      leaseEpoch += 1
      activeSession = normalized
      escWatchSession = normalized
      lastActiveSession = normalized
      mouseDeadzoneState = null
      lastHumanMouseAt = 0
      lastSyntheticMouseAt = 0
      startCornerPollIfEnabled()
      return true
    },

    pauseLease: () => {
      if (disposed) return
      leaseEpoch += 1
      escWatchSession = activeSession ?? escWatchSession
      activeSession = null
      mouseDeadzoneState = null
      stopCornerPoll()
    },

    stopLease: () => {
      leaseEpoch += 1
      activeSession = null
      escWatchSession = null
      lastActiveSession = null
      mouseDeadzoneState = null
      killSwitch.reset()
      stopCornerPoll()
      teardownCustomHook()
      removeRawInputDevices()
    },

    isActive: () => !disposed && activeSession !== null,
    activeSessionId: () => activeSession,
    lastInterruptReason: () => lastRecordedReason,
    releaseModifiers,

    configureFailSafe: (config: WmInputLeaseFailSafeConfig) => {
      if (config.cornerFailSafe !== undefined) {
        explicitCornerFailSafe = config.cornerFailSafe
        killSwitch.setCornerFailSafe(config.cornerFailSafe)
      }
      if (config.virtualScreenBounds !== undefined) {
        virtualBoundsSource = config.virtualScreenBounds
        lastPolledCursorX = Number.NaN
        lastPolledCursorY = Number.NaN
      }
      if (config.getCursorPos !== undefined) {
        customCursorReader = config.getCursorPos
      }
      if (activeSession !== null) {
        if (killSwitch.isCornerFailSafeEnabled()) {
          startCornerPollIfEnabled()
        } else {
          stopCornerPoll()
        }
      }
    },

    handleRawInputBufferForTest: processRawInputBuffer,

    checkCursorPositionForTest: (point) => {
      if (disposed || activeSession === null) return false
      if (killSwitch.checkCursorPosition(point, resolveVirtualBounds()) !== 'corner_slam') return false
      commitInterrupt(activeSession, 'corner_slam', 'corner_slam', performance.now(), true)
      return true
    },

    dispose: () => {
      if (disposed) return
      disposed = true
      leaseEpoch += 1
      activeSession = null
      escWatchSession = null
      lastActiveSession = null
      stopCornerPoll()
      teardownCustomHook()
      if (inWndProcDepth > 0) queueMicrotask(() => { destroyPersistentWin32Window() })
      else destroyPersistentWin32Window()
    },
  }
}
