/**
 * Win32 extended-style enforcement and mixed-DPI physical/DIP bounds helpers
 * backing the click-through Ghost Spotlight overlay window.
 */
import type { BrowserWindow, Rectangle } from 'electron'
import {
  convertPhysicalRectToDip,
  type PhysicalToDipScreenApi,
} from './pet-window-win32.ts'
import { loadWin32Koffi } from './win32-koffi.ts'
import { reportDesktopMainFallback } from './pet-ipc.ts'
import {
  SPOTLIGHT_MIN_HEIGHT,
  SPOTLIGHT_MIN_WIDTH,
  SPOTLIGHT_PADDING_BOTTOM,
  SPOTLIGHT_PADDING_TOP,
  SPOTLIGHT_PADDING_X,
  type GhostSpotlightRect,
} from './ghost-spotlight-protocol.ts'

export const GWL_EXSTYLE = -20
export const WS_EX_TRANSPARENT = 0x00000020
export const WS_EX_TOOLWINDOW = 0x00000080
export const WS_EX_NOACTIVATE = 0x08000000
const HWND_TOPMOST = -1n
const SWP_NOSIZE = 0x0001
const SWP_NOMOVE = 0x0002
const SWP_NOZORDER = 0x0004
const SWP_NOACTIVATE = 0x0010
const SWP_FRAMECHANGED = 0x0020

export interface SpotlightWebContentsLike {
  on(event: 'will-navigate' | 'will-frame-navigate' | 'will-redirect', listener: (event: { preventDefault(): void }) => void): unknown
  on(event: 'did-finish-load' | 'render-process-gone' | 'preload-error', listener: (...args: unknown[]) => void): unknown
  setWindowOpenHandler(handler: () => { action: 'deny' }): void
  isDestroyed?(): boolean
  send?(channel: string, ...args: unknown[]): void
  executeJavaScript?(code: string): Promise<unknown>
}

export interface SpotlightWindowLike {
  readonly webContents: SpotlightWebContentsLike
  getNativeWindowHandle?(): Buffer
  setIgnoreMouseEvents?(ignore: boolean): void
  setAlwaysOnTop?(flag: boolean, level?: 'floating' | 'screen-saver'): void
  setBounds?(bounds: Rectangle): void
  getBounds?(): Rectangle
  showInactive?(): void
  hide(): void
  destroy(): void
  isDestroyed(): boolean
  loadURL(url: string): Promise<void>
  once(event: 'closed', listener: () => void): unknown
}

interface Win32StyleApi {
  readonly getWindowLongPtr: (hwnd: bigint, index: number) => bigint | number
  readonly setWindowLongPtr: (hwnd: bigint, index: number, value: bigint | number) => bigint | number
  readonly setWindowPos: (
    hwnd: bigint,
    after: bigint,
    x: number,
    y: number,
    cx: number,
    cy: number,
    flags: number,
  ) => boolean
}

let cachedStyleApi: Win32StyleApi | null | undefined

function resolveWin32StyleApi(
  loadKoffiFn: typeof loadWin32Koffi,
  platform: NodeJS.Platform,
  arch: string,
  hasExplicitLoader: boolean,
): Win32StyleApi | null {
  if (platform !== 'win32') return null
  if (!hasExplicitLoader && process.env.VITEST !== undefined) return null
  if (!hasExplicitLoader && cachedStyleApi !== undefined) return cachedStyleApi
  try {
    const koffi = loadKoffiFn()
    const user32 = koffi.load('user32.dll')
    const is32Bit = arch === 'ia32'
    const getName = is32Bit ? 'GetWindowLongW' : 'GetWindowLongPtrW'
    const setName = is32Bit ? 'SetWindowLongW' : 'SetWindowLongPtrW'
    const valType = is32Bit ? 'int32' : 'intptr'
    const api: Win32StyleApi = {
      getWindowLongPtr: user32.func(`${valType} __stdcall ${getName}(intptr hWnd, int32 nIndex)`) as (
        hwnd: bigint,
        index: number,
      ) => bigint | number,
      setWindowLongPtr: user32.func(`${valType} __stdcall ${setName}(intptr hWnd, int32 nIndex, ${valType} dwNewLong)`) as (
        hwnd: bigint,
        index: number,
        value: bigint | number,
      ) => bigint | number,
      setWindowPos: user32.func(
        'bool __stdcall SetWindowPos(intptr hWnd, intptr hWndInsertAfter, int32 X, int32 Y, int32 cx, int32 cy, uint32 uFlags)',
      ) as Win32StyleApi['setWindowPos'],
    }
    if (!hasExplicitLoader) cachedStyleApi = api
    return api
  } catch (error: unknown) {
    if (!hasExplicitLoader) cachedStyleApi = null
    reportDesktopMainFallback('spotlight-win32-koffi', error, true)
    return null
  }
}

export interface Win32NativeHandleWindowLike {
  getNativeWindowHandle?(): Buffer
}

export interface Win32ToolWindowStyleOptions {
  readonly loadKoffi?: typeof loadWin32Koffi
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  readonly hasExplicitLoader?: boolean
}

export interface NonActivatingWin32OverlayStyleOptions extends Win32ToolWindowStyleOptions {
  readonly clickThrough?: boolean
}

const windowHandleCache = new WeakMap<object, bigint>()

function readWindowHandleBigInt(window: Win32NativeHandleWindowLike): bigint | undefined {
  const cached = windowHandleCache.get(window)
  if (cached !== undefined) return cached
  if (typeof window.getNativeWindowHandle !== 'function') return undefined
  try {
    const buf = window.getNativeWindowHandle()
    if (!Buffer.isBuffer(buf)) return undefined
    let hwnd: bigint | undefined
    if (buf.byteLength >= 8) hwnd = buf.readBigUInt64LE(0)
    else if (buf.byteLength >= 4) hwnd = BigInt(buf.readUInt32LE(0))
    if (hwnd !== undefined && hwnd !== 0n) {
      windowHandleCache.set(window, hwnd)
    }
    return hwnd
  } catch (error: unknown) {
    reportDesktopMainFallback('spotlight-win32-hwnd', error, true)
    return undefined
  }
}

/**
 * Apply ONLY Win32 `WS_EX_TOOLWINDOW` (`0x80`) via `SetWindowLongPtrW(GWL_EXSTYLE)` +
 * `SetWindowPos(SWP_FRAMECHANGED)` without touching `WS_EX_NOACTIVATE`, `WS_EX_TRANSPARENT`,
 * or `WS_EX_LAYERED` so focusable transparent overlays never leak into Alt+Tab or Win+Tab.
 */
export function applyWin32ToolWindowStyle(
  window: Win32NativeHandleWindowLike,
  options: Win32ToolWindowStyleOptions = {},
): boolean {
  const loadKoffiFn = options.loadKoffi ?? loadWin32Koffi
  const hasExplicitLoader = options.hasExplicitLoader ?? (options.loadKoffi !== undefined)
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const api = resolveWin32StyleApi(loadKoffiFn, platform, arch, hasExplicitLoader)
  if (api === null) return false
  const hwnd = readWindowHandleBigInt(window)
  if (hwnd === undefined || hwnd === 0n) return false
  try {
    const currentRaw = api.getWindowLongPtr(hwnd, GWL_EXSTYLE)
    const current = typeof currentRaw === 'bigint' ? currentRaw : BigInt(currentRaw)
    const desired = current | BigInt(WS_EX_TOOLWINDOW)
    if (desired === current) return true
    api.setWindowLongPtr(hwnd, GWL_EXSTYLE, arch === 'ia32' ? Number(BigInt.asIntN(32, desired)) : desired)
    api.setWindowPos(
      hwnd,
      0n,
      0,
      0,
      0,
      0,
      SWP_NOSIZE | SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
    )
    return true
  } catch (error: unknown) {
    reportDesktopMainFallback('pet-win32-toolwindow', error, true)
    return false
  }
}

/**
 * Apply Win32 `WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW` (and optionally `WS_EX_TRANSPARENT` when
 * `clickThrough: true`) via `SetWindowLongPtrW(GWL_EXSTYLE)` + `SetWindowPos(SWP_FRAMECHANGED)`
 * so desktop overlays never steal foreground focus or appear in the taskbar/Alt-Tab switcher.
 */
export function applyNonActivatingWin32OverlayStyles(
  window: Win32NativeHandleWindowLike,
  options: NonActivatingWin32OverlayStyleOptions = {},
): boolean {
  const loadKoffiFn = options.loadKoffi ?? loadWin32Koffi
  const hasExplicitLoader = options.hasExplicitLoader ?? (options.loadKoffi !== undefined)
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const api = resolveWin32StyleApi(loadKoffiFn, platform, arch, hasExplicitLoader)
  if (api === null) return false
  const hwnd = readWindowHandleBigInt(window)
  if (hwnd === undefined || hwnd === 0n) return false
  try {
    const currentRaw = api.getWindowLongPtr(hwnd, GWL_EXSTYLE)
    const current = typeof currentRaw === 'bigint' ? currentRaw : BigInt(currentRaw)
    const baseMask = BigInt(WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE)
    const transparentBit = BigInt(WS_EX_TRANSPARENT)
    const desired = options.clickThrough === true
      ? (current | baseMask | transparentBit)
      : ((current | baseMask) & ~transparentBit)
    if (desired === current) return true
    api.setWindowLongPtr(hwnd, GWL_EXSTYLE, arch === 'ia32' ? Number(BigInt.asIntN(32, desired)) : desired)
    api.setWindowPos(
      hwnd,
      0n,
      0,
      0,
      0,
      0,
      SWP_NOSIZE | SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
    )
    return true
  } catch (error: unknown) {
    reportDesktopMainFallback('spotlight-win32-exstyle', error, true)
    return false
  }
}

/**
 * Apply Win32 `WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE` to a Spotlight HWND
 * via `loadWin32Koffi()`.
 */
export function applySpotlightWin32Styles(
  window: SpotlightWindowLike,
  loadKoffiFn: typeof loadWin32Koffi = loadWin32Koffi,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  hasExplicitLoader = false,
): boolean {
  return applyNonActivatingWin32OverlayStyles(window, {
    clickThrough: true,
    loadKoffi: loadKoffiFn,
    platform,
    arch,
    hasExplicitLoader,
  })
}

/**
 * Compute mixed-DPI DIP window bounds around a physical-pixel target rect, adding
 * padding for the animated spotlight frame and top action label pill.
 */
export function computeSpotlightDipBounds(
  physicalRect: GhostSpotlightRect,
  screenApi: PhysicalToDipScreenApi,
  win: BrowserWindow | null,
): Rectangle {
  const safeW = Math.max(1, Math.round(physicalRect.w))
  const safeH = Math.max(1, Math.round(physicalRect.h))
  const safeX = Math.round(physicalRect.x)
  const safeY = Math.round(physicalRect.y)
  const dipTarget = convertPhysicalRectToDip(
    {
      left: safeX,
      top: safeY,
      right: safeX + safeW,
      bottom: safeY + safeH,
    },
    screenApi,
    win,
  )
  return {
    x: Math.round(dipTarget.x - SPOTLIGHT_PADDING_X),
    y: Math.round(dipTarget.y - SPOTLIGHT_PADDING_TOP),
    width: Math.max(SPOTLIGHT_MIN_WIDTH, Math.round(dipTarget.width + SPOTLIGHT_PADDING_X * 2)),
    height: Math.max(SPOTLIGHT_MIN_HEIGHT, Math.round(dipTarget.height + SPOTLIGHT_PADDING_TOP + SPOTLIGHT_PADDING_BOTTOM)),
  }
}

/**
 * Compute atomic Win32 physical-pixel window bounds around a physical-pixel target rect
 * so `SetWindowPos` avoids Electron's mixed-DPI DIP double-`setBounds` bounce.
 */
export function computeSpotlightPhysicalBounds(
  physicalRect: GhostSpotlightRect,
  dipBounds: Rectangle,
  screenApi: PhysicalToDipScreenApi & {
    readonly dipToScreenPoint?: (point: { x: number; y: number }) => { x: number; y: number }
  },
  win: BrowserWindow | null,
  precomputedDipTarget?: Rectangle,
): Rectangle {
  if (typeof screenApi.dipToScreenPoint === 'function') {
    try {
      const topLeft = screenApi.dipToScreenPoint({ x: dipBounds.x, y: dipBounds.y })
      const bottomRight = screenApi.dipToScreenPoint({
        x: dipBounds.x + dipBounds.width,
        y: dipBounds.y + dipBounds.height,
      })
      if (
        Number.isFinite(topLeft.x)
        && Number.isFinite(topLeft.y)
        && Number.isFinite(bottomRight.x)
        && Number.isFinite(bottomRight.y)
      ) {
        return {
          x: Math.round(topLeft.x),
          y: Math.round(topLeft.y),
          width: Math.max(1, Math.round(bottomRight.x - topLeft.x)),
          height: Math.max(1, Math.round(bottomRight.y - topLeft.y)),
        }
      }
    } catch (error: unknown) {
      reportDesktopMainFallback('spotlight-dip-convert', error, true)
    }
  }
  const safeW = Math.max(1, Math.round(physicalRect.w))
  const safeH = Math.max(1, Math.round(physicalRect.h))
  const safeX = Math.round(physicalRect.x)
  const safeY = Math.round(physicalRect.y)
  const dipTarget = precomputedDipTarget ?? convertPhysicalRectToDip(
    { left: safeX, top: safeY, right: safeX + safeW, bottom: safeY + safeH },
    screenApi,
    win,
  )
  const scaleX = dipTarget.width > 0 ? safeW / dipTarget.width : 1
  const scaleY = dipTarget.height > 0 ? safeH / dipTarget.height : 1
  return {
    x: safeX - Math.round((dipTarget.x - dipBounds.x) * scaleX),
    y: safeY - Math.round((dipTarget.y - dipBounds.y) * scaleY),
    width: Math.max(Math.round(SPOTLIGHT_MIN_WIDTH * scaleX), Math.round(dipBounds.width * scaleX)),
    height: Math.max(Math.round(SPOTLIGHT_MIN_HEIGHT * scaleY), Math.round(dipBounds.height * scaleY)),
  }
}

/** Position a Ghost Spotlight HWND atomically in physical screen coordinates via Win32 `SetWindowPos`. */
export function positionSpotlightWin32(
  window: SpotlightWindowLike,
  physicalBounds: Rectangle,
  loadKoffiFn: typeof loadWin32Koffi,
  platform: NodeJS.Platform,
  arch: string,
  hasExplicitLoader: boolean,
): boolean {
  const api = resolveWin32StyleApi(loadKoffiFn, platform, arch, hasExplicitLoader)
  if (api === null) return false
  const hwnd = readWindowHandleBigInt(window)
  if (hwnd === undefined || hwnd === 0n) return false
  try {
    return api.setWindowPos(
      hwnd,
      HWND_TOPMOST,
      physicalBounds.x,
      physicalBounds.y,
      physicalBounds.width,
      physicalBounds.height,
      SWP_NOACTIVATE,
    )
  } catch (error: unknown) {
    reportDesktopMainFallback('spotlight-win32-setwindowpos', error, true)
    return false
  }
}
