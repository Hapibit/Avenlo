/** Win32 FFI foreground-window polling and physical-to-DIP conversion helpers for the desktop pet window. */

import type { BrowserWindow, Rectangle } from 'electron'
import { reportDesktopMainFallback } from './pet-ipc.ts'
import type { loadWin32Koffi } from './win32-koffi.ts'

export const DWMWA_EXTENDED_FRAME_BOUNDS = 9
export const DWMWA_CLOAKED = 14

const IGNORED_SHELL_CLASSES: ReadonlySet<string> = new Set([
  'Progman',
  'WorkerW',
  'Shell_TrayWnd',
  'Shell_SecondaryTrayWnd',
])

/** Minimal Electron `screen` DPI conversion surface used to map Win32 physical pixel rects into DIPs. */
export interface PhysicalToDipScreenApi {
  readonly screenToDipPoint?: (point: { x: number; y: number }) => { x: number; y: number }
  readonly screenToDipRect?: (window: BrowserWindow | null, rect: Rectangle) => Rectangle
}

function hasFiniteNumbers(value: unknown, keys: readonly string[]): boolean {
  if (value === null || typeof value !== 'object') return false
  return keys.every((key) => {
    const field: unknown = Reflect.get(value, key)
    return typeof field === 'number' && Number.isFinite(field)
  })
}

const isFinitePoint = (value: unknown): value is { x: number; y: number } => hasFiniteNumbers(value, ['x', 'y'])
const isFiniteRect = (value: unknown): value is Rectangle => hasFiniteNumbers(value, ['x', 'y', 'width', 'height'])

/**
 * Convert a Win32 physical-pixel bounding box `(left, top, right, bottom)` into Electron DIP coordinates.
 * Prefers per-corner `screenToDipPoint` so mixed-DPI multi-monitor foreground windows use the scale factor
 * of the monitor they actually occupy instead of the primary monitor, falling back to `screenToDipRect(win, rect)`.
 */
export function convertPhysicalRectToDip(
  physical: { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number },
  screenApi: PhysicalToDipScreenApi,
  win: BrowserWindow | null,
): Rectangle {
  const rect: Rectangle = {
    x: physical.left,
    y: physical.top,
    width: Math.max(0, physical.right - physical.left),
    height: Math.max(0, physical.bottom - physical.top),
  }
  if (typeof screenApi.screenToDipPoint === 'function') {
    try {
      const topLeft: unknown = screenApi.screenToDipPoint({ x: physical.left, y: physical.top })
      const bottomRight: unknown = screenApi.screenToDipPoint({ x: physical.right, y: physical.bottom })
      if (isFinitePoint(topLeft) && isFinitePoint(bottomRight)) {
        return {
          x: topLeft.x,
          y: topLeft.y,
          width: Math.max(0, bottomRight.x - topLeft.x),
          height: Math.max(0, bottomRight.y - topLeft.y),
        }
      }
    } catch (error: unknown) {
      reportDesktopMainFallback('pet-window-dip-point', error, true)
    }
  }
  if (typeof screenApi.screenToDipRect === 'function') {
    try {
      const converted: unknown = screenApi.screenToDipRect(win, rect)
      if (isFiniteRect(converted)) {
        return { x: converted.x, y: converted.y, width: converted.width, height: converted.height }
      }
    } catch (error: unknown) {
      reportDesktopMainFallback('pet-window-dip-rect', error, true)
    }
  }
  return rect
}

/** Read the native Win32 HWND integer value from an Electron BrowserWindow when available. */
export function readNativeWindowHandle(window: { getNativeWindowHandle?(): Buffer }): bigint | undefined {
  if (typeof window.getNativeWindowHandle !== 'function') return undefined
  try {
    const buf = window.getNativeWindowHandle()
    if (!Buffer.isBuffer(buf)) return undefined
    if (buf.byteLength >= 8) return buf.readBigUInt64LE(0)
    if (buf.byteLength >= 4) return BigInt(buf.readUInt32LE(0))
  } catch {
    return undefined
  }
  return undefined
}

/** Cached foreground-window geometry and title snapshot returned by the Win32 probe. */
export interface ForegroundWindowInfo {
  readonly isSelf?: boolean
  readonly hwnd?: bigint
  readonly rect: Rectangle
  readonly isZoomed: boolean
  readonly title: string
}

/** Bound Win32 user32 / dwmapi / koffi primitives for foreground window polling. */
export interface Win32ForegroundApi {
  readonly getForegroundWindow: () => unknown
  readonly getWindowRect: (hwnd: unknown, rect: Int32Array) => boolean
  readonly isZoomed: (hwnd: unknown) => boolean
  readonly getWindowTextW: (hwnd: unknown, buf: Uint16Array, maxCount: number) => number
  readonly isWindowVisible?: (hwnd: unknown) => boolean
  readonly isIconic?: (hwnd: unknown) => boolean
  readonly getClassNameW?: (hwnd: unknown, buf: Uint16Array, maxCount: number) => number
  readonly dwmGetWindowAttribute?: (hwnd: unknown, attribute: number, out: ArrayBufferView, cbAttribute: number) => number
  readonly addressOf?: (handle: unknown) => bigint | number
}

function toHandleBigInt(value: bigint | number): bigint | undefined {
  if (typeof value === 'bigint') return value
  return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : undefined
}

function decodeUtf16Slice(buf: Uint16Array, length: number): string {
  const safeLen = Math.max(0, Math.min(buf.length - 1, length))
  let result = ''
  for (let i = 0; i < safeLen; i++) result += String.fromCharCode(buf[i] ?? 0)
  return result
}

/** Optional same-HWND caching cadence for {@link createWin32ForegroundProbe}. */
export interface Win32ForegroundProbeOptions {
  /** Reuse the cached probe result while foreground HWND is unchanged within this window (ms). */
  readonly sameHwndCacheMs?: number
  readonly now?: () => number
}

/** Build a stateful foreground probe reusing FFI scratch buffers while filtering non-app and cloaked windows. */
export function createWin32ForegroundProbe(
  api: Win32ForegroundApi,
  resolveDipRect: (physical: { left: number; top: number; right: number; bottom: number }, win: BrowserWindow) => Rectangle,
  selfHandleOf: (win: BrowserWindow) => bigint | undefined,
  isExcludedHandle?: (hwnd: bigint) => boolean,
  options?: Win32ForegroundProbeOptions,
): (win: BrowserWindow, extraExcludedHandle?: (hwnd: bigint) => boolean) => ForegroundWindowInfo | null {
  const rectBuf = new Int32Array(4)
  const textBuf = new Uint16Array(256)
  const classBuf = new Uint16Array(256)
  const cloakedBuf = new Uint32Array(1)
  const sameHwndCacheMs = options?.sameHwndCacheMs ?? 0
  const clock = options?.now ?? (() => Date.now())
  let cachedHwnd: bigint | undefined
  let cachedWin: BrowserWindow | undefined
  let cachedAtMs = 0
  let cachedResult: ForegroundWindowInfo | null = null
  const storeCache = (hwnd: bigint | undefined, win: BrowserWindow, result: ForegroundWindowInfo | null): ForegroundWindowInfo | null => {
    if (sameHwndCacheMs > 0 && hwnd !== undefined && hwnd !== 0n) {
      cachedHwnd = hwnd
      cachedWin = win
      cachedAtMs = clock()
      cachedResult = result
    }
    return result
  }
  return (win: BrowserWindow, extraExcludedHandle?: (hwnd: bigint) => boolean): ForegroundWindowInfo | null => {
    const hwnd = api.getForegroundWindow()
    if (hwnd === null || hwnd === undefined) {
      cachedHwnd = undefined
      return null
    }
    const hwndAddr = api.addressOf?.(hwnd)
    const normalizedHwnd = hwndAddr === undefined ? undefined : toHandleBigInt(hwndAddr)
    if (
      sameHwndCacheMs > 0
      && normalizedHwnd !== undefined
      && normalizedHwnd !== 0n
      && normalizedHwnd === cachedHwnd
      && win === cachedWin
    ) {
      const elapsed = clock() - cachedAtMs
      if (elapsed >= 0 && elapsed < sameHwndCacheMs) return cachedResult
    }
    if (normalizedHwnd !== undefined && normalizedHwnd !== 0n) {
      const selfHandle = selfHandleOf(win)
      if ((selfHandle !== undefined && selfHandle !== 0n && normalizedHwnd === selfHandle)
        || isExcludedHandle?.(normalizedHwnd) === true
        || extraExcludedHandle?.(normalizedHwnd) === true) {
        return storeCache(normalizedHwnd, win, { isSelf: true, rect: { x: 0, y: 0, width: 0, height: 0 }, isZoomed: false, title: '' })
      }
    }
    if (api.isWindowVisible !== undefined && !api.isWindowVisible(hwnd)) return storeCache(normalizedHwnd, win, null)
    if (api.isIconic !== undefined && api.isIconic(hwnd)) return storeCache(normalizedHwnd, win, null)
    if (api.dwmGetWindowAttribute !== undefined) {
      cloakedBuf[0] = 0
      if (api.dwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, cloakedBuf, 4) === 0 && cloakedBuf[0] !== 0) {
        return storeCache(normalizedHwnd, win, null)
      }
    }
    if (api.getClassNameW !== undefined) {
      const className = decodeUtf16Slice(classBuf, api.getClassNameW(hwnd, classBuf, 256))
      if (IGNORED_SHELL_CLASSES.has(className)) return storeCache(normalizedHwnd, win, null)
    }
    const gotExtendedBounds = api.dwmGetWindowAttribute !== undefined
      && api.dwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, rectBuf, 16) === 0
    if (!gotExtendedBounds && !api.getWindowRect(hwnd, rectBuf)) return storeCache(normalizedHwnd, win, null)
    const [left = 0, top = 0, right = 0, bottom = 0] = rectBuf
    const rect = resolveDipRect({ left, top, right, bottom }, win)
    const title = decodeUtf16Slice(textBuf, api.getWindowTextW(hwnd, textBuf, 256))
    return storeCache(normalizedHwnd, win, { rect, isZoomed: api.isZoomed(hwnd), title })
  }
}

const SYSTEM_FOREGROUND_SAME_HWND_CACHE_MS = 1000

/** Bind user32.dll and optional dwmapi.dll primitives via koffi for live Win32 foreground polling. */
export function createSystemWin32ForegroundProbe(
  loadKoffiFn: typeof loadWin32Koffi,
  resolveDipRect: (physical: { left: number; top: number; right: number; bottom: number }, win: BrowserWindow) => Rectangle,
  selfHandleOf: (win: BrowserWindow) => bigint | undefined,
): (win: BrowserWindow, extraExcludedHandle?: (hwnd: bigint) => boolean) => ForegroundWindowInfo | null {
  const koffi = loadKoffiFn()
  const user32 = koffi.load('user32.dll')
  let dwmGetWindowAttribute: Win32ForegroundApi['dwmGetWindowAttribute']
  try {
    const dwmapi = koffi.load('dwmapi.dll')
    dwmGetWindowAttribute = dwmapi.func(
      'int32_t __stdcall DwmGetWindowAttribute(void *hWnd, uint32_t dwAttribute, _Out_ void *pvAttribute, uint32_t cbAttribute)',
    ) as NonNullable<Win32ForegroundApi['dwmGetWindowAttribute']>
  } catch {
    dwmGetWindowAttribute = undefined
  }
  return createWin32ForegroundProbe(
    {
      getForegroundWindow: user32.func('void * __stdcall GetForegroundWindow()'),
      getWindowRect: user32.func('bool __stdcall GetWindowRect(void *hWnd, _Out_ int32_t *lpRect)') as Win32ForegroundApi['getWindowRect'],
      isZoomed: user32.func('bool __stdcall IsZoomed(void *hWnd)') as Win32ForegroundApi['isZoomed'],
      getWindowTextW: user32.func(
        'int __stdcall GetWindowTextW(void *hWnd, _Out_ uint16_t *lpString, int nMaxCount)',
      ) as Win32ForegroundApi['getWindowTextW'],
      isWindowVisible: user32.func('bool __stdcall IsWindowVisible(void *hWnd)') as NonNullable<Win32ForegroundApi['isWindowVisible']>,
      isIconic: user32.func('bool __stdcall IsIconic(void *hWnd)') as NonNullable<Win32ForegroundApi['isIconic']>,
      getClassNameW: user32.func(
        'int __stdcall GetClassNameW(void *hWnd, _Out_ uint16_t *lpClassName, int nMaxCount)',
      ) as NonNullable<Win32ForegroundApi['getClassNameW']>,
      ...(dwmGetWindowAttribute === undefined ? {} : { dwmGetWindowAttribute }),
      ...(typeof koffi.address === 'function' ? { addressOf: koffi.address.bind(koffi) } : {}),
    },
    resolveDipRect,
    selfHandleOf,
    undefined,
    { sameHwndCacheMs: SYSTEM_FOREGROUND_SAME_HWND_CACHE_MS },
  )
}

/** Check whether a non-self foreground window overlaps the given logical pet bounds. */
export function doesForegroundWindowOverlap(info: ForegroundWindowInfo | null, petBounds: Rectangle): boolean {
  if (info === null || info.isSelf === true || info.rect.width <= 0 || info.rect.height <= 0) return false
  const trimmedTitle = info.title.trim()
  if (trimmedTitle === '' || trimmedTitle === 'Program Manager') return false
  return info.rect.x < petBounds.x + petBounds.width
    && info.rect.x + info.rect.width > petBounds.x
    && info.rect.y < petBounds.y + petBounds.height
    && info.rect.y + info.rect.height > petBounds.y
}

const VK_LBUTTON = 0x01

/** Bind Win32 `GetAsyncKeyState(VK_LBUTTON)` via koffi to detect active external mouse drags. */
export function createExternalDragButtonProbe(loadKoffiFn: typeof loadWin32Koffi): () => boolean {
  const user32 = loadKoffiFn().load('user32.dll')
  const getAsyncKeyState = user32.func('short __stdcall GetAsyncKeyState(int vKey)') as (vKey: number) => number
  return () => (getAsyncKeyState(VK_LBUTTON) & 0x8000) !== 0
}
