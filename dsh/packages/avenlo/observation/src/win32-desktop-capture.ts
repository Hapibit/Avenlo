/**
 * Fast Win32 native full-desktop capture (`gdi32.StretchBlt(HALFTONE)` + async RGB24 PNG encoding)
 * and accurate `GetForegroundWindow()` attribution for multi-monitor & HiDPI desktops.
 * @module @deepseek-ai/dsh-avenlo-observation/src/win32-desktop-capture
 */
import { promisify } from 'node:util'
import { deflate } from 'node:zlib'
import { ensureWin32PerMonitorDpiAwareness, loadWin32KoffiModule, type LoadWin32KoffiOptions } from './cua-driver-loader.ts'
import { budgetFrameDims } from './frame-budget.ts'
import { assemblePngBytes, clampInt } from './internal-utils.ts'
import type { CuaWindowInfo, SerializedDesktopState } from './cua-worker-protocol.ts'
import type { VirtualScreenBounds } from './types-fast-control.ts'
import { MAX_SCREENSHOT_DIMENSION, reportObservationUnexpectedFallback } from './ui-tree-utils.ts'
import { readWin32VirtualScreenBounds } from './win32-fast-roi-diff.ts'

const deflateAsync = promisify(deflate)

const SRCCOPY = 0x00cc0020
const HALFTONE = 4
const SM_CXSCREEN = 0
const SM_CYSCREEN = 1

const OVERLAY_TITLE_RE = new RegExp(
  '^(?:Avenlo\\s*(?:·\\s*)?(?:桌宠|Skydive|Ghost\\s*Spotlight|Spotlight)'
  + '|Cua\\.AgentCursorOverlay(?:\\..+)?'
  + '|Windows\\s*(?:输入体验|Input\\s*Experience))$',
  'iu',
)
const OVERLAY_APP_RE = /^(?:cua-driver|textinputhost|ctfmon|sihost)(?:\.exe)?$/iu
const AVENLO_HOST_APP_RE = /^(?:avenlo|electron)(?:\.exe)?$/iu
const MONITOR_DEFAULTTONEAREST = 2

/** Scaled output image dimensions preserving source aspect ratio within `maxDimension`. */
export interface ScaledDesktopDimensions {
  readonly width: number
  readonly height: number
}

/**
 * Compute aspect-ratio-preserving output dimensions capped by `maxDimension`.
 * @param srcWidth - Source physical desktop width (`>= 1`).
 * @param srcHeight - Source physical desktop height (`>= 1`).
 * @param maxDimension - Maximum output width or height (`64..MAX_SCREENSHOT_DIMENSION`).
 * @returns Clamped output dimensions (`>= 1x1`).
 */
export function computeScaledDesktopDimensions(
  srcWidth: number,
  srcHeight: number,
  maxDimension: number,
): ScaledDesktopDimensions {
  const safeW = Math.max(1, Math.trunc(srcWidth))
  const safeH = Math.max(1, Math.trunc(srcHeight))
  const cap = clampInt(Math.trunc(maxDimension), 64, MAX_SCREENSHOT_DIMENSION)
  const longest = Math.max(safeW, safeH)
  if (longest <= cap) return { width: safeW, height: safeH }
  const scale = cap / longest
  return {
    width: Math.max(1, Math.round(safeW * scale)),
    height: Math.max(1, Math.round(safeH * scale)),
  }
}

function isAuxiliaryOverlayOrGhostWindow(win: CuaWindowInfo): boolean {
  const title = win.title.trim()
  const appName = win.appName.trim()
  if (OVERLAY_TITLE_RE.test(title)) return true
  if (OVERLAY_APP_RE.test(appName)) return true
  if (win.minimized === true || !win.isOnScreen) return true
  if (win.bounds.width <= 0 || win.bounds.height <= 0) return true
  if (title.length === 0 && (AVENLO_HOST_APP_RE.test(appName) || (win.bounds.width <= 320 && win.bounds.height <= 160))) {
    return true
  }
  if (win.bounds.width < 240 && win.bounds.height < 80) {
    return true
  }
  return false
}

/**
 * Pick the canonical foreground window handle string from a driver window snapshot.
 * Prefers the live Win32 `GetForegroundWindow()` handle when present and non-overlay;
 * otherwise skips Avenlo overlays and tiny minimized titlebar stubs before falling back to `maxZ`.
 * @param windows - Raw visible windows returned by `driver.listWindows`.
 * @param liveForegroundHwnd - Optional decimal HWND string from Win32 `GetForegroundWindow()`.
 * @returns Decimal `windowId` string to mark `isForeground: true`, or `undefined`.
 */
export function selectVisibleForegroundWindow(
  windows: readonly CuaWindowInfo[],
  liveForegroundHwnd?: string,
): string | undefined {
  if (windows.length === 0) return undefined
  if (liveForegroundHwnd !== undefined && liveForegroundHwnd.length > 0 && liveForegroundHwnd !== '0') {
    const direct = windows.find(win => String(win.windowId) === liveForegroundHwnd)
    if (direct !== undefined && !isAuxiliaryOverlayOrGhostWindow(direct)) {
      return String(direct.windowId)
    }
  }
  let bestTitledReal: CuaWindowInfo | undefined
  let bestReal: CuaWindowInfo | undefined
  let bestAny: CuaWindowInfo | undefined
  for (const win of windows) {
    if (win.zIndex === undefined) continue
    if (bestAny === undefined || (bestAny.zIndex !== undefined && win.zIndex > bestAny.zIndex)) {
      bestAny = win
    }
    if (!isAuxiliaryOverlayOrGhostWindow(win)) {
      if (bestReal === undefined || (bestReal.zIndex !== undefined && win.zIndex > bestReal.zIndex)) {
        bestReal = win
      }
      if (win.title.trim().length > 0
        && (bestTitledReal === undefined || (bestTitledReal.zIndex !== undefined && win.zIndex > bestTitledReal.zIndex))) {
        bestTitledReal = win
      }
    }
  }
  const chosen = bestTitledReal ?? bestReal ?? bestAny
  return chosen === undefined ? undefined : String(chosen.windowId)
}

/**
 * Encode raw 32-bit top-down BGRA pixels into a compact 24-bit RGB PNG (25% smaller than RGBA).
 * @param bgra - Row-major top-down BGRA pixel buffer (`>= width * height * 4` bytes).
 * @param width - Pixel width (`>= 1`).
 * @param height - Pixel height (`>= 1`).
 * @returns Encoded RGB24 PNG bytes.
 */
export async function encodeBgra32ToRgb24PngAsync(
  bgra: Uint8Array,
  width: number,
  height: number,
): Promise<Uint8Array> {
  const w = Math.max(1, Math.trunc(width))
  const h = Math.max(1, Math.trunc(height))
  const rowBytes = w * 3
  const rowStride = rowBytes + 1
  const scanlines = Buffer.allocUnsafe(rowStride * h)
  const hasFullBgra = bgra.byteLength >= w * h * 4
  let src = 0
  let rowStart = 0
  for (let y = 0; y < h; y += 1) {
    scanlines[rowStart] = 0
    let dst = rowStart + 1
    if (hasFullBgra) {
      const unrolledLimit = w - (w & 3)
      let x = 0
      for (; x < unrolledLimit; x += 4) {
        scanlines[dst] = bgra[src + 2] as number
        scanlines[dst + 1] = bgra[src + 1] as number
        scanlines[dst + 2] = bgra[src] as number
        scanlines[dst + 3] = bgra[src + 6] as number
        scanlines[dst + 4] = bgra[src + 5] as number
        scanlines[dst + 5] = bgra[src + 4] as number
        scanlines[dst + 6] = bgra[src + 10] as number
        scanlines[dst + 7] = bgra[src + 9] as number
        scanlines[dst + 8] = bgra[src + 8] as number
        scanlines[dst + 9] = bgra[src + 14] as number
        scanlines[dst + 10] = bgra[src + 13] as number
        scanlines[dst + 11] = bgra[src + 12] as number
        src += 16
        dst += 12
      }
      for (; x < w; x += 1) {
        scanlines[dst] = bgra[src + 2] as number
        scanlines[dst + 1] = bgra[src + 1] as number
        scanlines[dst + 2] = bgra[src] as number
        src += 4
        dst += 3
      }
    } else {
      for (let x = 0; x < w; x += 1) {
        scanlines[dst] = bgra[src + 2] ?? 0
        scanlines[dst + 1] = bgra[src + 1] ?? 0
        scanlines[dst + 2] = bgra[src] ?? 0
        src += 4
        dst += 3
      }
    }
    rowStart += rowStride
  }
  const ihdr = Buffer.allocUnsafe(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 2 // RGB24 (no alpha channel needed for opaque desktop frames)
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  const compressed = await deflateAsync(scanlines, { level: 1 })
  return assemblePngBytes(ihdr, compressed)
}

/** Injectable Win32 native desktop capture FFI surface for deterministic testing. */
export interface Win32DesktopCaptureFfi {
  readonly getForegroundHwnd: () => string | undefined
  readonly getPrimaryBounds: () => VirtualScreenBounds
  readonly getVirtualBounds: () => VirtualScreenBounds
  readonly getMonitorBoundsByIndex?: (monitorIndex: number) => VirtualScreenBounds | undefined
  readonly getMonitorBoundsForWindow?: (hwnd: string) => VirtualScreenBounds | undefined
  readonly captureScaledBgra: (
    srcBounds: VirtualScreenBounds,
    outWidth: number,
    outHeight: number,
  ) => Uint8Array | null
  readonly dispose?: () => void
}

let cachedWin32DesktopFfi: Win32DesktopCaptureFfi | null | undefined

function isHandleValid(handle: unknown): boolean {
  return handle !== null && handle !== undefined && handle !== 0 && handle !== 0n
}

/**
 * Lazily bind Win32 `user32.dll` + `gdi32.dll` (`GetForegroundWindow`, `GetSystemMetrics`, `StretchBlt`, `GetDIBits`)
 * via optional `koffi@3.1.1`. Returns `null` on non-Windows hosts or when FFI is unavailable.
 */
export function loadWin32DesktopCaptureFfi(options: LoadWin32KoffiOptions = {}): Win32DesktopCaptureFfi | null {
  const useCache = options.directRequire === undefined && options.startDir === undefined
  if (useCache && cachedWin32DesktopFfi !== undefined) return cachedWin32DesktopFfi
  if (process.platform !== 'win32') {
    if (useCache) cachedWin32DesktopFfi = null
    return null
  }
  try {
    const koffi = loadWin32KoffiModule(options)
    if (koffi === null) {
      if (useCache) cachedWin32DesktopFfi = null
      return null
    }
    const user32 = koffi.load('user32.dll')
    ensureWin32PerMonitorDpiAwareness(user32, { bypassCache: !useCache })
    const gdi32 = koffi.load('gdi32.dll')

    const getForegroundWindow = user32.func('GetForegroundWindow', 'uintptr_t', [])
    const getSystemMetrics = user32.func('GetSystemMetrics', 'int', ['int'])
    const monitorFromWindow = user32.func('MonitorFromWindow', 'void*', ['uintptr_t', 'uint32'])
    const getMonitorInfoW = user32.func('GetMonitorInfoW', 'int', ['void*', '_Inout_ uint8*'])
    const enumDisplayDevicesW = user32.func('EnumDisplayDevicesW', 'int', ['void*', 'uint32', '_Inout_ uint8*', 'uint32'])
    const enumDisplaySettingsW = user32.func('EnumDisplaySettingsW', 'int', ['const uint16*', 'uint32', '_Inout_ uint8*'])
    const getDC = user32.func('GetDC', 'void*', ['void*'])
    const releaseDC = user32.func('ReleaseDC', 'int', ['void*', 'void*'])
    const createCompatibleDC = gdi32.func('CreateCompatibleDC', 'void*', ['void*'])
    const deleteDC = gdi32.func('DeleteDC', 'int', ['void*'])
    const createCompatibleBitmap = gdi32.func('CreateCompatibleBitmap', 'void*', ['void*', 'int', 'int'])
    const selectObject = gdi32.func('SelectObject', 'void*', ['void*', 'void*'])
    const deleteObject = gdi32.func('DeleteObject', 'int', ['void*'])
    const setStretchBltMode = gdi32.func('SetStretchBltMode', 'int', ['void*', 'int'])
    const setBrushOrgEx = gdi32.func('SetBrushOrgEx', 'int', ['void*', 'int', 'int', 'void*'])
    const stretchBlt = gdi32.func(
      'StretchBlt',
      'int',
      ['void*', 'int', 'int', 'int', 'int', 'void*', 'int', 'int', 'int', 'int', 'uint32'],
    )
    const getDIBits = gdi32.func(
      'GetDIBits',
      'int',
      ['void*', 'void*', 'uint32', 'uint32', '_Out_ uint8*', '_Inout_ uint8*', 'uint32'],
    )

    const bmi = Buffer.alloc(40)
    const scratch: { memDc: unknown; bmp: unknown; width: number; height: number } = {
      memDc: null,
      bmp: null,
      width: 0,
      height: 0,
    }
    const disposeScratch = (): void => {
      const bmp = scratch.bmp
      const memDc = scratch.memDc
      scratch.bmp = null
      scratch.memDc = null
      scratch.width = 0
      scratch.height = 0
      if (isHandleValid(bmp)) deleteObject(bmp)
      if (isHandleValid(memDc)) deleteDC(memDc)
    }
    if (useCache) process.once('exit', disposeScratch)

    const bound: Win32DesktopCaptureFfi = {
      getForegroundHwnd: () => {
        const raw = getForegroundWindow()
        if (typeof raw === 'bigint') return raw > 0n ? String(raw) : undefined
        if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) return String(raw)
        return undefined
      },
      getPrimaryBounds: () => {
        const rawW = getSystemMetrics(SM_CXSCREEN)
        const rawH = getSystemMetrics(SM_CYSCREEN)
        const width = typeof rawW === 'number' && Number.isFinite(rawW) && rawW > 0 ? Math.trunc(rawW) : 1920
        const height = typeof rawH === 'number' && Number.isFinite(rawH) && rawH > 0 ? Math.trunc(rawH) : 1080
        return { left: 0, top: 0, width, height }
      },
      getVirtualBounds: () => readWin32VirtualScreenBounds(getSystemMetrics),
      getMonitorBoundsByIndex: (monitorIndex: number) => {
        if (!Number.isInteger(monitorIndex) || monitorIndex < 1) return undefined
        try {
          const monitors: Array<{ readonly primary: boolean; readonly name: string; readonly bounds: VirtualScreenBounds }> = []
          const dd = Buffer.alloc(840)
          const dm = Buffer.alloc(220)
          const nameBuf = new Uint16Array(32)
          for (let devNum = 0; devNum < 64; devNum += 1) {
            dd.fill(0)
            dd.writeUInt32LE(840, 0)
            const okRaw = enumDisplayDevicesW(null, devNum, dd, 0)
            if (typeof okRaw === 'number' ? okRaw === 0 : !okRaw) break
            const flags = dd.readUInt32LE(324)
            if ((flags & 0x1) === 0 || (flags & 0x8) !== 0) continue
            nameBuf.fill(0)
            let nameLen = 0
            for (let i = 0; i < 32; i += 1) {
              const code = dd.readUInt16LE(4 + i * 2)
              nameBuf[i] = code
              if (code === 0) break
              nameLen += 1
            }
            if (nameLen === 0) continue
            dm.fill(0)
            dm.writeUInt16LE(220, 68)
            const setRaw = enumDisplaySettingsW(nameBuf, 0xffffffff, dm)
            if (typeof setRaw === 'number' ? setRaw === 0 : !setRaw) continue
            const left = dm.readInt32LE(76)
            const top = dm.readInt32LE(80)
            const width = dm.readUInt32LE(172)
            const height = dm.readUInt32LE(176)
            if (width < 1 || height < 1) continue
            const name = String.fromCharCode(...nameBuf.subarray(0, nameLen))
            monitors.push({ primary: (flags & 0x4) !== 0, name, bounds: { left, top, width, height } })
          }
          monitors.sort((a, b) => {
            if (a.primary !== b.primary) return a.primary ? -1 : 1
            if (a.bounds.left !== b.bounds.left) return a.bounds.left - b.bounds.left
            if (a.bounds.top !== b.bounds.top) return a.bounds.top - b.bounds.top
            return a.name.localeCompare(b.name)
          })
          return monitors[monitorIndex - 1]?.bounds
        } catch {
          return undefined
        }
      },
      getMonitorBoundsForWindow: (hwnd: string) => {
        if (!/^[1-9][0-9]*$/u.test(hwnd)) return undefined
        try {
          const hmon = monitorFromWindow(BigInt(hwnd), MONITOR_DEFAULTTONEAREST)
          if (!isHandleValid(hmon)) return undefined
          const info = Buffer.alloc(40)
          info.writeUInt32LE(40, 0)
          const okRaw = getMonitorInfoW(hmon, info)
          const ok = typeof okRaw === 'number' ? okRaw !== 0 : Boolean(okRaw)
          if (!ok) return undefined
          const left = info.readInt32LE(4)
          const top = info.readInt32LE(8)
          const right = info.readInt32LE(12)
          const bottom = info.readInt32LE(16)
          const width = right - left
          const height = bottom - top
          if (width < 1 || height < 1) return undefined
          return { left, top, width, height }
        } catch {
          return undefined
        }
      },
      captureScaledBgra: (srcBounds, outWidth, outHeight) => {
        const screenDc = getDC(null)
        if (!isHandleValid(screenDc)) return null
        let oldBmp: unknown = null
        let bmpSelected = false
        let failed = false
        const restoreSelected = (): boolean => {
          if (!bmpSelected) return true
          bmpSelected = false
          if (isHandleValid(scratch.memDc) && isHandleValid(oldBmp)) {
            try { selectObject(scratch.memDc, oldBmp) } catch { failed = true; return false }
          }
          return true
        }
        try {
          if (
            !isHandleValid(scratch.memDc)
            || !isHandleValid(scratch.bmp)
            || scratch.width !== outWidth
            || scratch.height !== outHeight
          ) {
            disposeScratch()
            scratch.memDc = createCompatibleDC(screenDc)
            scratch.bmp = isHandleValid(scratch.memDc) ? createCompatibleBitmap(screenDc, outWidth, outHeight) : null
            if (!isHandleValid(scratch.memDc) || !isHandleValid(scratch.bmp)) {
              failed = true
              return null
            }
            setStretchBltMode(scratch.memDc, HALFTONE)
            setBrushOrgEx(scratch.memDc, 0, 0, null)
            scratch.width = outWidth
            scratch.height = outHeight
            bmi.fill(0)
            bmi.writeUInt32LE(40, 0)
            bmi.writeInt32LE(outWidth, 4)
            bmi.writeInt32LE(-outHeight, 8)
            bmi.writeUInt16LE(1, 12)
            bmi.writeUInt16LE(32, 14)
            bmi.writeUInt32LE(0, 16)
          }
          oldBmp = selectObject(scratch.memDc, scratch.bmp)
          bmpSelected = true
          const bltRaw = stretchBlt(
            scratch.memDc, 0, 0, outWidth, outHeight,
            screenDc, srcBounds.left, srcBounds.top, srcBounds.width, srcBounds.height,
            SRCCOPY,
          )
          const restored = restoreSelected()
          const bltOk = typeof bltRaw === 'number' ? bltRaw !== 0 : Boolean(bltRaw)
          if (!bltOk || !restored) {
            failed = true
            return null
          }

          const bgra = new Uint8Array(outWidth * outHeight * 4)
          const linesRaw = getDIBits(scratch.memDc, scratch.bmp, 0, outHeight, bgra, bmi, 0)
          const lines = typeof linesRaw === 'number' ? Math.trunc(linesRaw) : 0
          if (lines !== outHeight) {
            failed = true
            return null
          }
          return bgra
        } catch (error: unknown) {
          failed = true
          throw error
        } finally {
          restoreSelected()
          if (failed) disposeScratch()
          releaseDC(null, screenDc)
        }
      },
      dispose: disposeScratch,
    }
    if (useCache) cachedWin32DesktopFfi = bound
    return bound
  } catch (error: unknown) {
    reportObservationUnexpectedFallback('win32 desktop capture koffi binding', error, 'module')
    if (useCache) cachedWin32DesktopFfi = null
    return null
  }
}

/**
 * Capture the primary or full multi-monitor Win32 desktop directly into a scaled RGB24 PNG
 * with exact physical desktop coordinates for sub-pixel coordinate mapping.
 */
export async function captureWin32DesktopState(options: {
  readonly scope: 'primary' | 'all'
  readonly maxDimension: number
  readonly fitBudget?: boolean
  readonly monitorIndex?: number
  readonly focusWindowId?: string
  readonly ffi?: Win32DesktopCaptureFfi | null
}): Promise<SerializedDesktopState> {
  const ffi = options.ffi !== undefined ? options.ffi : loadWin32DesktopCaptureFfi()
  if (ffi === null) {
    return { available: false, images: [] }
  }
  let srcBounds: VirtualScreenBounds | undefined
  if (options.monitorIndex !== undefined) {
    srcBounds = ffi.getMonitorBoundsByIndex !== undefined
      ? ffi.getMonitorBoundsByIndex(options.monitorIndex)
      : (options.monitorIndex === 1 ? ffi.getPrimaryBounds() : undefined)
  } else if (options.scope === 'all') {
    srcBounds = ffi.getVirtualBounds()
  } else {
    const focusedBounds = options.focusWindowId !== undefined
      ? ffi.getMonitorBoundsForWindow?.(options.focusWindowId)
      : undefined
    srcBounds = focusedBounds ?? ffi.getPrimaryBounds()
  }
  if (srcBounds === undefined || srcBounds.width < 1 || srcBounds.height < 1) {
    return { available: false, images: [] }
  }
  const rawScaled = computeScaledDesktopDimensions(srcBounds.width, srcBounds.height, options.maxDimension)
  const scaled = options.fitBudget === true ? budgetFrameDims(rawScaled.width, rawScaled.height) : rawScaled
  const bgra = ffi.captureScaledBgra(srcBounds, scaled.width, scaled.height)
  if (bgra === null || bgra.byteLength < scaled.width * scaled.height * 4) {
    return { available: false, images: [] }
  }
  const pngBytes = await encodeBgra32ToRgb24PngAsync(bgra, scaled.width, scaled.height)
  return {
    available: true,
    captureLeft: srcBounds.left,
    captureTop: srcBounds.top,
    cropWidth: srcBounds.width,
    cropHeight: srcBounds.height,
    screenshotWidth: scaled.width,
    screenshotHeight: scaled.height,
    images: [{ mimeType: 'image/png', dataBase64: Buffer.from(pngBytes.buffer, pngBytes.byteOffset, pngBytes.byteLength).toString('base64') }],
  }
}
