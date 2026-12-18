/** Win32 FFI foreground-window polling helpers for the desktop pet window. */

import type { BrowserWindow, Rectangle } from 'electron'

/** Cached foreground-window geometry and title snapshot returned by the Win32 probe. */
export interface ForegroundWindowInfo {
  readonly isSelf?: boolean
  readonly rect: Rectangle
  readonly isZoomed: boolean
  readonly title: string
}

/** Bound Win32 user32 / koffi primitives for foreground window polling. */
export interface Win32ForegroundApi {
  readonly getForegroundWindow: () => unknown
  readonly getWindowRect: (hwnd: unknown, rect: Int32Array) => boolean
  readonly isZoomed: (hwnd: unknown) => boolean
  readonly getWindowTextW: (hwnd: unknown, buf: Uint16Array, maxCount: number) => number
  readonly addressOf?: (handle: unknown) => bigint | number
}

function toHandleBigInt(value: bigint | number): bigint | undefined {
  if (typeof value === 'bigint') return value
  return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : undefined
}

/** Build a stateful foreground probe reusing FFI scratch buffers while always reading live window titles. */
export function createWin32ForegroundProbe(
  api: Win32ForegroundApi,
  resolveDipRect: (physical: { left: number; top: number; right: number; bottom: number }, win: BrowserWindow) => Rectangle,
  selfHandleOf: (win: BrowserWindow) => bigint | undefined,
): (win: BrowserWindow) => ForegroundWindowInfo | null {
  const rectBuf = new Int32Array(4)
  const textBuf = new Uint16Array(256)
  return (win: BrowserWindow): ForegroundWindowInfo | null => {
    const hwnd = api.getForegroundWindow()
    if (hwnd === null || hwnd === undefined) return null
    const hwndAddr = api.addressOf?.(hwnd)
    if (hwndAddr !== undefined) {
      const normalizedHwnd = toHandleBigInt(hwndAddr)
      const selfHandle = selfHandleOf(win)
      if (normalizedHwnd !== undefined && selfHandle !== undefined && selfHandle !== 0n && normalizedHwnd === selfHandle) {
        return { isSelf: true, rect: { x: 0, y: 0, width: 0, height: 0 }, isZoomed: false, title: '' }
      }
    }
    if (!api.getWindowRect(hwnd, rectBuf)) return null
    const [left = 0, top = 0, right = 0, bottom = 0] = rectBuf
    const rect = resolveDipRect({ left, top, right, bottom }, win)
    const textLen = Math.max(0, Math.min(255, api.getWindowTextW(hwnd, textBuf, 256)))
    let title = ''
    for (let i = 0; i < textLen; i++) title += String.fromCharCode(textBuf[i] ?? 0)
    return { rect, isZoomed: api.isZoomed(hwnd), title }
  }
}
