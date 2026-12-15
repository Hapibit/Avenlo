/**
 * Win32 `WM_INPUT` hardware-level input takeover lease active strictly during Tier-2 foreground
 * control (`startLease` / `stopLease`). Discriminates physical user input (`RAWINPUTHEADER.hDevice !== 0`)
 * from AI `SendInput` (`hDevice === 0`) plus `VK_ESCAPE` with zero keylogging, halting automation
 * and explicitly releasing all held modifier keys & mouse buttons in `< 10 ms`.
 */
import { loadWin32Koffi } from './pet-window.ts'

export const WM_INPUT = 0x00ff
export const RIM_TYPEMOUSE = 0
export const RIM_TYPEKEYBOARD = 1
export const RID_INPUT = 0x10000003
export const RIDEV_REMOVE = 0x00000001
export const RIDEV_INPUTSINK = 0x00000100
export const HWND_MESSAGE = -3n
export const VK_ESCAPE = 0x1b

const RI_KEY_BREAK = 0x0001
const INPUT_MOUSE = 0
const INPUT_KEYBOARD = 1
const KEYEVENTF_EXTENDEDKEY = 0x0001
const KEYEVENTF_KEYUP = 0x0002
const RAWINPUT_FAST_PATH_BYTES = 128
const RAWINPUT_MAX_BYTES = 4096
const RAWINPUT_BUFFER_INSUFFICIENT = 0xffffffff

/** All Win32 modifier virtual keys explicitly released on hardware takeover or panic interrupt. */
export const MODIFIER_VIRTUAL_KEYS = [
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

const EXTENDED_MODIFIER_KEYS = new Set<number>([0xa3, 0xa5, 0x5b, 0x5c])

/** All Win32 mouse-button-up flags explicitly dispatched on hardware takeover or panic interrupt. */
export const MOUSE_BUTTON_UP_FLAGS = [
  0x0004, // MOUSEEVENTF_LEFTUP
  0x0010, // MOUSEEVENTF_RIGHTUP
  0x0040, // MOUSEEVENTF_MIDDLEUP
] as const

export type WmInputInterruptReason = 'wm_input' | 'esc'

export interface WmInputInterruptEvent {
  readonly sessionId: string
  readonly reason: WmInputInterruptReason
  readonly elapsedMs: number
  readonly releasedModifiers: boolean
}

/** Zero-keylogging structural summary of a raw input packet: only device handle & Escape stop flag. */
export interface RawInputClassification {
  readonly dwType: number
  readonly hDevice: bigint
  readonly isEscapeKey: boolean
}

export interface WmInputLeaseOptions {
  readonly onInterrupt: (event: WmInputInterruptEvent) => void
  readonly loadKoffi?: typeof loadWin32Koffi
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  readonly releaseInputHook?: () => boolean
  readonly registerHook?: (onRawInput: (buf: Uint8Array) => void) => () => void
}

export interface WmInputLeaseHandle {
  startLease(sessionId: string): boolean
  stopLease(): void
  isActive(): boolean
  activeSessionId(): string | null
  releaseModifiers(): boolean
  /** Deterministic entrypoint feeding a raw `WM_INPUT` buffer into the active lease classifier. */
  handleRawInputBufferForTest(buf: Uint8Array): boolean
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
    && typeof Reflect.get(value, 'load') === 'function'
    && typeof Reflect.get(value, 'address') === 'function'
    && typeof Reflect.get(value, 'proto') === 'function'
    && typeof Reflect.get(value, 'pointer') === 'function'
    && typeof Reflect.get(value, 'register') === 'function'
    && typeof Reflect.get(value, 'unregister') === 'function'
}

interface Win32RawInputApi {
  readonly koffi: FullKoffiModule
  readonly pointerSize: 4 | 8
  readonly getModuleHandleW: (name: null) => unknown
  readonly defWindowProcW: (hwnd: unknown, msg: number, wParam: bigint, lParam: bigint) => bigint
  readonly registerClassExW: (wcx: Uint8Array) => number
  readonly createWindowExW: (
    exStyle: number,
    className: Uint16Array,
    windowName: null,
    style: number,
    x: number,
    y: number,
    w: number,
    h: number,
    parent: bigint,
    menu: null,
    instance: unknown,
    param: null,
  ) => unknown
  readonly destroyWindow: (hwnd: unknown) => boolean
  readonly unregisterClassW: (className: Uint16Array, instance: unknown) => boolean
  readonly registerRawInputDevices: (devices: Uint8Array, count: number, cbSize: number) => boolean
  readonly getRawInputData: (
    hRawInput: bigint,
    uiCommand: number,
    pData: Uint8Array | null,
    pcbSize: Uint32Array,
    cbSizeHeader: number,
  ) => number
  readonly sendInput: (cInputs: number, pInputs: Uint8Array, cbSize: number) => number
  readonly wndProcPtrType: unknown
}

function resolvePointerSize(arch: string): 4 | 8 {
  return arch === 'ia32' ? 4 : 8
}

function headerByteSize(pointerSize: 4 | 8): number {
  return pointerSize === 8 ? 24 : 16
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
  const hDevice = pointerSize === 8
    ? view.getBigUint64(8, true)
    : BigInt(view.getUint32(8, true))

  let isEscapeKey = false
  if (dwType === RIM_TYPEKEYBOARD && buf.byteLength >= hdrSize + 8) {
    const flags = view.getUint16(hdrSize + 2, true)
    const vKey = view.getUint16(hdrSize + 6, true)
    isEscapeKey = vKey === VK_ESCAPE && (flags & RI_KEY_BREAK) === 0
  }

  return { dwType, hDevice, isEscapeKey }
}

/**
 * Build a batched Win32 `INPUT[]` buffer issuing `KEYEVENTF_KEYUP` for all modifier keys
 * and `MOUSEEVENTF_*UP` for all primary mouse buttons.
 */
export function buildModifierReleaseInputs(
  pointerSize: 4 | 8 = resolvePointerSize(process.arch),
): Buffer {
  const inputSize = pointerSize === 8 ? 40 : 28
  const unionOffset = pointerSize === 8 ? 8 : 4
  const totalCount = MODIFIER_VIRTUAL_KEYS.length + MOUSE_BUTTON_UP_FLAGS.length
  const buf = Buffer.alloc(totalCount * inputSize)

  let index = 0
  for (const vk of MODIFIER_VIRTUAL_KEYS) {
    const base = index * inputSize
    buf.writeUInt32LE(INPUT_KEYBOARD, base)
    buf.writeUInt16LE(vk, base + unionOffset)
    const flags = KEYEVENTF_KEYUP | (EXTENDED_MODIFIER_KEYS.has(vk) ? KEYEVENTF_EXTENDEDKEY : 0)
    buf.writeUInt32LE(flags, base + unionOffset + 4)
    index += 1
  }

  const mouseFlagsOffset = unionOffset + 12
  for (const mouseFlag of MOUSE_BUTTON_UP_FLAGS) {
    const base = index * inputSize
    buf.writeUInt32LE(INPUT_MOUSE, base)
    buf.writeUInt32LE(mouseFlag, base + mouseFlagsOffset)
    index += 1
  }

  return buf
}

/**
 * Build a 2-entry Win32 `RAWINPUTDEVICE[]` buffer for Mouse (`0x01:0x02`) and Keyboard (`0x01:0x06`).
 */
export function buildRawInputDeviceBuffer(
  hwndTarget: bigint,
  remove: boolean,
  pointerSize: 4 | 8 = resolvePointerSize(process.arch),
): Buffer {
  const entrySize = pointerSize === 8 ? 16 : 12
  const buf = Buffer.alloc(entrySize * 2)
  const flags = remove ? RIDEV_REMOVE : RIDEV_INPUTSINK
  const target = remove ? 0n : hwndTarget

  const writeEntry = (offset: number, usage: number): void => {
    buf.writeUInt16LE(0x01, offset)
    buf.writeUInt16LE(usage, offset + 2)
    buf.writeUInt32LE(flags, offset + 4)
    if (pointerSize === 8) {
      buf.writeBigUInt64LE(target, offset + 8)
    } else {
      buf.writeUInt32LE(Number(target & 0xffffffffn), offset + 8)
    }
  }

  writeEntry(0, 0x02)
  writeEntry(entrySize, 0x06)
  return buf
}

function encodeUtf16NullTerminated(text: string): Uint16Array {
  const out = new Uint16Array(text.length + 1)
  for (let i = 0; i < text.length; i += 1) {
    out[i] = text.charCodeAt(i)
  }
  out[text.length] = 0
  return out
}

function pointerToBigInt(value: unknown, koffi: FullKoffiModule): bigint {
  if (typeof value === 'bigint') return value
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value)
  try {
    return koffi.address(value)
  } catch {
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
  if (platform !== 'win32') return null
  if (!hasExplicitLoader && process.env.VITEST !== undefined) return null
  if (!hasExplicitLoader && cachedWin32Api !== undefined) return cachedWin32Api
  try {
    const rawKoffi = loadKoffiFn()
    if (!isFullKoffiModule(rawKoffi)) return null
    const user32 = rawKoffi.load('user32.dll')
    const kernel32 = rawKoffi.load('kernel32.dll')
    const pointerSize = resolvePointerSize(arch)
    const wndProcProto = rawKoffi.proto('intptr __stdcall AvenloWmInputWndProc(void *hWnd, uint32 msg, uintptr wParam, intptr lParam)')
    const api: Win32RawInputApi = {
      koffi: rawKoffi,
      pointerSize,
      getModuleHandleW: kernel32.func('void * __stdcall GetModuleHandleW(const uint16 *lpModuleName)') as (name: null) => unknown,
      defWindowProcW: user32.func('intptr __stdcall DefWindowProcW(void *hWnd, uint32 msg, uintptr wParam, intptr lParam)') as (
        hwnd: unknown,
        msg: number,
        wParam: bigint,
        lParam: bigint,
      ) => bigint,
      registerClassExW: user32.func('uint16 __stdcall RegisterClassExW(const void *lpwcx)') as (wcx: Uint8Array) => number,
      createWindowExW: user32.func(
        'void * __stdcall CreateWindowExW(uint32 dwExStyle, const uint16 *lpClassName, const uint16 *lpWindowName, uint32 dwStyle, int32 x, int32 y, int32 w, int32 h, intptr hWndParent, void *hMenu, void *hInstance, void *lpParam)',
      ) as Win32RawInputApi['createWindowExW'],
      destroyWindow: user32.func('bool __stdcall DestroyWindow(void *hWnd)') as (hwnd: unknown) => boolean,
      unregisterClassW: user32.func('bool __stdcall UnregisterClassW(const uint16 *lpClassName, void *hInstance)') as (
        className: Uint16Array,
        instance: unknown,
      ) => boolean,
      registerRawInputDevices: user32.func(
        'bool __stdcall RegisterRawInputDevices(const void *pRawInputDevices, uint32 uiNumDevices, uint32 cbSize)',
      ) as (devices: Uint8Array, count: number, cbSize: number) => boolean,
      getRawInputData: user32.func(
        'uint32 __stdcall GetRawInputData(intptr hRawInput, uint32 uiCommand, void *pData, _Inout_ uint32 *pcbSize, uint32 cbSizeHeader)',
      ) as Win32RawInputApi['getRawInputData'],
      sendInput: user32.func(
        'uint32 __stdcall SendInput(uint32 cInputs, const void *pInputs, int32 cbSize)',
      ) as (cInputs: number, pInputs: Uint8Array, cbSize: number) => number,
      wndProcPtrType: rawKoffi.pointer(wndProcProto),
    }
    if (!hasExplicitLoader) cachedWin32Api = api
    return api
  } catch {
    if (!hasExplicitLoader) cachedWin32Api = null
    return null
  }
}

/**
 * Create a Tier-2 hardware takeover lease manager using Win32 `WM_INPUT` (`RIDEV_INPUTSINK`).
 */
export function createWmInputLease(options: WmInputLeaseOptions): WmInputLeaseHandle {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const pointerSize = resolvePointerSize(arch)
  const loadKoffiFn = options.loadKoffi ?? loadWin32Koffi
  const hasExplicitLoader = options.loadKoffi !== undefined

  let disposed = false
  let activeSession: string | null = null
  let leaseEpoch = 0
  let scheduledInterruptEpoch = 0
  let cleanupCustomHook: (() => void) | undefined
  let classSeq = 0
  let inWndProcDepth = 0
  let rawInputRegistered = false
  let persistentWindow:
    | {
      readonly api: Win32RawInputApi
      readonly hwnd: unknown
      readonly hwndBig: bigint
      readonly className: Uint16Array
      readonly hInstance: unknown
      readonly cbHandle: unknown
      readonly ridEntrySize: number
    }
    | undefined

  const releaseInputPayload = buildModifierReleaseInputs(pointerSize)
  const releaseInputStructSize = pointerSize === 8 ? 40 : 28
  const releaseInputCount = MODIFIER_VIRTUAL_KEYS.length + MOUSE_BUTTON_UP_FLAGS.length

  const releaseModifiers = (): boolean => {
    if (options.releaseInputHook !== undefined) {
      return options.releaseInputHook()
    }
    const api = resolveWin32Api(loadKoffiFn, platform, arch, hasExplicitLoader)
    if (api === null) return true
    try {
      const sent = api.sendInput(releaseInputCount, releaseInputPayload, releaseInputStructSize)
      return sent === releaseInputCount
    } catch {
      return false
    }
  }

  const teardownCustomHook = (): void => {
    const cleanup = cleanupCustomHook
    cleanupCustomHook = undefined
    if (cleanup !== undefined) {
      try { cleanup() } catch { /* Best-effort cleanup during lease release. */ }
    }
  }

  const removeRawInputDevices = (): void => {
    if (!rawInputRegistered || persistentWindow === undefined) return
    rawInputRegistered = false
    const { api, ridEntrySize } = persistentWindow
    const unregBuf = buildRawInputDeviceBuffer(0n, true, api.pointerSize)
    try { api.registerRawInputDevices(unregBuf, 2, ridEntrySize) } catch { /* Ignore cleanup failure. */ }
  }

  const destroyPersistentWin32Window = (): void => {
    removeRawInputDevices()
    const current = persistentWindow
    if (current === undefined) return
    persistentWindow = undefined
    const { api, hwnd, className, hInstance, cbHandle } = current
    try { api.destroyWindow(hwnd) } catch { /* Ignore cleanup failure. */ }
    try { api.unregisterClassW(className, hInstance) } catch { /* Ignore cleanup failure. */ }
    try { api.koffi.unregister(cbHandle) } catch { /* Ignore cleanup failure. */ }
  }

  const processRawInputBuffer = (buf: Uint8Array): boolean => {
    if (disposed || activeSession === null) return false
    const startedAt = performance.now()
    const classified = parseRawInputBuffer(buf, pointerSize)
    if (classified === null) return false

    const isPhysicalUserInput = classified.hDevice !== 0n
    const isEmergencyEscape = classified.isEscapeKey
    if (!isPhysicalUserInput && !isEmergencyEscape) {
      return false
    }

    const sessionId = activeSession
    leaseEpoch += 1
    activeSession = null
    teardownCustomHook()
    removeRawInputDevices()
    const releasedModifiers = releaseModifiers()
    const reason: WmInputInterruptReason = isEmergencyEscape ? 'esc' : 'wm_input'
    const elapsedMs = Number((performance.now() - startedAt).toFixed(3))
    options.onInterrupt({
      sessionId,
      reason,
      elapsedMs,
      releasedModifiers,
    })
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
        let pendingInterrupt:
          | {
            readonly sessionId: string
            readonly epoch: number
            readonly reason: WmInputInterruptReason
            readonly startedAt: number
          }
          | undefined
        try {
          if (
            !disposed
            && msg === WM_INPUT
            && activeSession !== null
            && scheduledInterruptEpoch !== leaseEpoch
          ) {
            sizeBuf[0] = scratch.byteLength
            let bytesRead = api.getRawInputData(lParam, RID_INPUT, scratch, sizeBuf, hdrSize)
            if (
              bytesRead === RAWINPUT_BUFFER_INSUFFICIENT
              || (bytesRead === 0 && sizeBuf[0] > scratch.byteLength)
            ) {
              const needed = sizeBuf[0]
              if (needed > 0 && needed <= RAWINPUT_MAX_BYTES) {
                scratch = Buffer.allocUnsafe(needed)
                sizeBuf[0] = scratch.byteLength
                bytesRead = api.getRawInputData(lParam, RID_INPUT, scratch, sizeBuf, hdrSize)
              }
            }
            if (
              bytesRead > 0
              && bytesRead !== RAWINPUT_BUFFER_INSUFFICIENT
              && bytesRead <= scratch.byteLength
            ) {
              const startedAt = performance.now()
              const classified = parseRawInputBuffer(scratch.subarray(0, bytesRead), api.pointerSize)
              if (classified !== null && (classified.hDevice !== 0n || classified.isEscapeKey)) {
                scheduledInterruptEpoch = leaseEpoch
                pendingInterrupt = {
                  sessionId: activeSession,
                  epoch: leaseEpoch,
                  reason: classified.isEscapeKey ? 'esc' : 'wm_input',
                  startedAt,
                }
              }
            }
          }
          const defResult = api.defWindowProcW(hwnd, msg, wParam, lParam)
          if (pendingInterrupt !== undefined) {
            const { sessionId: pendingSessionId, epoch: pendingEpoch, reason, startedAt } = pendingInterrupt
            queueMicrotask(() => {
              if (disposed || pendingEpoch !== leaseEpoch || activeSession !== pendingSessionId) return
              leaseEpoch += 1
              activeSession = null
              removeRawInputDevices()
              const releasedModifiers = releaseModifiers()
              const elapsedMs = Number((performance.now() - startedAt).toFixed(3))
              options.onInterrupt({
                sessionId: pendingSessionId,
                reason,
                elapsedMs,
                releasedModifiers,
              })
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
    const cbAddr = api.koffi.address(cbHandle)
    const hInstAddr = pointerToBigInt(hInstance, api.koffi)
    const clsAddr = api.koffi.address(className)

    if (api.pointerSize === 8) {
      wcx.writeBigUInt64LE(cbAddr, 8)
      wcx.writeBigUInt64LE(hInstAddr, 24)
      wcx.writeBigUInt64LE(clsAddr, 64)
    } else {
      wcx.writeUInt32LE(Number(cbAddr & 0xffffffffn), 8)
      wcx.writeUInt32LE(Number(hInstAddr & 0xffffffffn), 20)
      wcx.writeUInt32LE(Number(clsAddr & 0xffffffffn), 40)
    }

    const atom = api.registerClassExW(wcx)
    if (atom === 0) {
      api.koffi.unregister(cbHandle)
      return false
    }

    const hwnd = api.createWindowExW(
      0,
      className,
      null,
      0,
      0,
      0,
      0,
      0,
      HWND_MESSAGE,
      null,
      hInstance,
      null,
    )
    const hwndBig = pointerToBigInt(hwnd, api.koffi)
    if (hwndBig === 0n) {
      api.unregisterClassW(className, hInstance)
      api.koffi.unregister(cbHandle)
      return false
    }

    persistentWindow = {
      api,
      hwnd,
      hwndBig,
      className,
      hInstance,
      cbHandle,
      ridEntrySize,
    }
    return true
  }

  const installRawInputLeaseHook = (): boolean => {
    if (options.registerHook !== undefined) {
      if (cleanupCustomHook === undefined) {
        cleanupCustomHook = options.registerHook(processRawInputBuffer)
      }
      return true
    }
    if (!ensurePersistentWin32Window() || persistentWindow === undefined) return false
    if (rawInputRegistered) return true
    const { api, hwndBig, ridEntrySize } = persistentWindow
    const regBuf = buildRawInputDeviceBuffer(hwndBig, false, api.pointerSize)
    try {
      rawInputRegistered = api.registerRawInputDevices(regBuf, 2, ridEntrySize)
    } catch {
      rawInputRegistered = false
    }
    return rawInputRegistered
  }

  return {
    startLease(sessionId: string): boolean {
      if (disposed) return false
      const normalized = sessionId.trim()
      if (normalized.length === 0) return false
      if (activeSession === normalized && (options.registerHook !== undefined || rawInputRegistered)) {
        return true
      }
      if (!installRawInputLeaseHook()) {
        activeSession = null
        return false
      }
      leaseEpoch += 1
      activeSession = normalized
      return true
    },

    stopLease(): void {
      leaseEpoch += 1
      activeSession = null
      teardownCustomHook()
      removeRawInputDevices()
    },

    isActive(): boolean {
      return !disposed && activeSession !== null
    },

    activeSessionId(): string | null {
      return activeSession
    },

    releaseModifiers,

    handleRawInputBufferForTest(buf: Uint8Array): boolean {
      return processRawInputBuffer(buf)
    },

    dispose(): void {
      if (disposed) return
      disposed = true
      leaseEpoch += 1
      activeSession = null
      teardownCustomHook()
      if (inWndProcDepth > 0) {
        queueMicrotask(() => {
          destroyPersistentWin32Window()
        })
      } else {
        destroyPersistentWin32Window()
      }
    },
  }
}
