/**
 * Zero-subprocess Win32 Koffi foreground/focus/thumbnail native probes used by `backend.ts`.
 * @module @deepseek-ai/dsh-avenlo-observation/src/win32-native-probes
 */
import { loadWin32KoffiModule } from './cua-driver-loader.ts'
import { createWin32SecureDesktopProbe } from './win32-worker-guard.ts'
import type {
  FocusedElementProbe,
  PointSecurityProbeResult,
  RawForegroundSenseSample,
  RawWatchThumbnailSample,
} from './types.ts'
import { sanitizeUiText, scrubUiSecretValue } from './ui-tree-utils.ts'

/** Lightweight Win32 native probe interface for foreground rhythm, focus, point security, and thumbnails. */
export interface Win32NativeProbes {
  readonly senseForeground: () => RawForegroundSenseSample | null
  readonly probeFocusedElement: () => FocusedElementProbe | null
  readonly probePointElement: (x: number, y: number, target?: string) => PointSecurityProbeResult | null
  readonly getWindowClassName?: (hwnd: string) => string | undefined
  readonly isSecureDesktopActive?: () => boolean
  readonly sampleWatchThumbnail: (
    request: { readonly target?: string; readonly includeFrame?: boolean },
  ) => Promise<RawWatchThumbnailSample | null>
}

/** Raw thumbnail payload consumed by scoped Win32 thumbnail caching samplers. */
export interface Win32WatchThumbCapture {
  readonly target: string
  readonly luma64x36: Uint8Array
  readonly bgra?: Uint8Array
  readonly width?: number
  readonly height?: number
  readonly pngBytes?: Uint8Array
}

const CUSTOM_RENDERED_FOCUS_CLASS_RE = new RegExp(
  '^(?:Chrome_WidgetWin_\\d+|Chrome_RenderWidgetHostHWND|MozillaWindowClass'
  + '|ApplicationFrameWindow|Windows\\.UI\\.Core\\.CoreWindow|WinUIDesktopWin32WindowClass'
  + '|Microsoft\\.UI\\.Content\\.DesktopChildSiteBridge|CefBrowserWindow|Intermediate D3D Window'
  + '|HwndWrapper\\[[^\\]]*\\]?|AvaloniaWindow|SunAwtFrame|SunAwtDialog|SunAwtCanvas'
  + '|Qt\\d+QWindow\\w*|FLUTTER_RUNNER_WIN32_WINDOW)$',
  'iu',
)

/**
 * Return `true` when `className` belongs to a custom-rendered GUI toolkit (Chromium/Electron,
 * JetBrains Swing, Qt, Flutter, WinUI, WPF, Avalonia) whose focused password inputs do not expose
 * native Win32 `ES_PASSWORD` style bits and therefore require UIA security coverage verification.
 */
export function isUncertainPasswordFocusClass(className: string): boolean {
  const trimmed = className.trim()
  return trimmed.length > 0 && CUSTOM_RENDERED_FOCUS_CLASS_RE.test(trimmed)
}

let cachedWin32NativeProbes: Win32NativeProbes | null | undefined

function utf16ArrayToString(buf: Uint16Array): string {
  const zeroIdx = buf.indexOf(0)
  const slice = zeroIdx >= 0 ? buf.subarray(0, zeroIdx) : buf
  return Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength).toString('utf16le').trim()
}

/**
 * Lazily bind Win32 `user32` / `kernel32` / `shell32` / `gdi32` probes via `koffi`.
 * @param createScopedSampler - Scoped thumbnail cache factory from `backend.ts`.
 * @returns Bound {@link Win32NativeProbes} or `null` when unavailable.
 */
export function loadWin32NativeProbes(
  createScopedSampler: (
    capture: (all: boolean) => Win32WatchThumbCapture | null,
  ) => (request: { readonly target?: string; readonly includeFrame?: boolean }) => Promise<RawWatchThumbnailSample | null>,
): Win32NativeProbes | null {
  if (cachedWin32NativeProbes !== undefined) return cachedWin32NativeProbes
  if (process.platform !== 'win32') {
    cachedWin32NativeProbes = null
    return null
  }
  try {
    const koffi = loadWin32KoffiModule()
    if (koffi === null || typeof koffi.struct !== 'function') {
      cachedWin32NativeProbes = null
      return null
    }
    koffi.struct('AVENLO_LASTINPUTINFO', { cbSize: 'uint32', dwTime: 'uint32' })
    koffi.struct('AVENLO_POINT', { x: 'int32', y: 'int32' })
    koffi.struct('AVENLO_RECT', { left: 'int32', top: 'int32', right: 'int32', bottom: 'int32' })
    koffi.struct('AVENLO_GUITHREADINFO', {
      cbSize: 'uint32', flags: 'uint32', hwndActive: 'void*', hwndFocus: 'void*', hwndCapture: 'void*',
      hwndMenuOwner: 'void*', hwndMoveSize: 'void*', hwndCaret: 'void*', rcCaret: 'AVENLO_RECT',
    })
    koffi.struct('AVENLO_BITMAPINFOHEADER', {
      biSize: 'uint32', biWidth: 'int32', biHeight: 'int32', biPlanes: 'uint16', biBitCount: 'uint16', biCompression: 'uint32',
      biSizeImage: 'uint32', biXPelsPerMeter: 'int32', biYPelsPerMeter: 'int32', biClrUsed: 'uint32', biClrImportant: 'uint32',
    })

    const user32 = koffi.load('user32.dll')
    const kernel32 = koffi.load('kernel32.dll')
    const shell32 = koffi.load('shell32.dll')
    const gdi32 = koffi.load('gdi32.dll')

    const getForegroundWindow = user32.func('GetForegroundWindow', 'void*', [])
    const windowFromPoint = user32.func('WindowFromPoint', 'void*', ['AVENLO_POINT'])
    const getAncestor = user32.func('GetAncestor', 'void*', ['void*', 'uint32'])
    const getParent = user32.func('GetParent', 'void*', ['void*'])
    const getWindowThreadProcessId = user32.func('GetWindowThreadProcessId', 'uint32', ['void*', '_Out_ uint32*'])
    const getWindowTextW = user32.func('GetWindowTextW', 'int', ['void*', '_Out_ uint16*', 'int'])
    const getClassNameW = user32.func('GetClassNameW', 'int', ['void*', '_Out_ uint16*', 'int'])
    const getWindowLongW = user32.func('GetWindowLongW', 'int32', ['void*', 'int'])
    const getWindowDisplayAffinity = user32.func('GetWindowDisplayAffinity', 'int', ['void*', '_Out_ uint32*'])
    const getLastInputInfo = user32.func('GetLastInputInfo', 'int', ['_Inout_ AVENLO_LASTINPUTINFO*'])
    const getGuiThreadInfo = user32.func('GetGUIThreadInfo', 'int', ['uint32', '_Inout_ AVENLO_GUITHREADINFO*'])
    const getSystemMetrics = user32.func('GetSystemMetrics', 'int', ['int'])
    const getDC = user32.func('GetDC', 'void*', ['void*'])
    const releaseDC = user32.func('ReleaseDC', 'int', ['void*', 'void*'])
    const openInputDesktop = user32.func('OpenInputDesktop', 'void*', ['uint32', 'int', 'uint32'])
    const closeDesktop = user32.func('CloseDesktop', 'int', ['void*'])

    const getTickCount = kernel32.func('GetTickCount', 'uint32', [])
    const getLastError = kernel32.func('GetLastError', 'uint32', [])
    const openProcess = kernel32.func('OpenProcess', 'void*', ['uint32', 'int', 'uint32'])
    const closeHandle = kernel32.func('CloseHandle', 'int', ['void*'])
    const queryFullProcessImageNameW = kernel32.func('QueryFullProcessImageNameW', 'int', ['void*', 'uint32', '_Out_ uint16*', '_Inout_ uint32*'])
    const shQueryUserNotificationState = shell32.func('SHQueryUserNotificationState', 'int32', ['_Out_ int32*'])

    const createCompatibleDC = gdi32.func('CreateCompatibleDC', 'void*', ['void*'])
    const deleteDC = gdi32.func('DeleteDC', 'int', ['void*'])
    const createCompatibleBitmap = gdi32.func('CreateCompatibleBitmap', 'void*', ['void*', 'int', 'int'])
    const selectObject = gdi32.func('SelectObject', 'void*', ['void*', 'void*'])
    const deleteObject = gdi32.func('DeleteObject', 'int', ['void*'])
    const setStretchBltMode = gdi32.func('SetStretchBltMode', 'int', ['void*', 'int'])
    const stretchBlt = gdi32.func('StretchBlt', 'int', ['void*', 'int', 'int', 'int', 'int', 'void*', 'int', 'int', 'int', 'int', 'uint32'])
    const getDIBits = gdi32.func('GetDIBits', 'int', ['void*', 'void*', 'uint32', 'uint32', '_Out_ uint8*', '_Inout_ AVENLO_BITMAPINFOHEADER*', 'uint32'])

    const readWindowTitle = (hwnd: unknown): string => {
      if (!hwnd) return ''
      const buf = new Uint16Array(256)
      const len = Number(getWindowTextW(hwnd, buf, 256))
      return !Number.isFinite(len) || len <= 0 ? '' : sanitizeUiText(scrubUiSecretValue(utf16ArrayToString(buf.subarray(0, len))), 160)
    }

    const readProcessFullPath = (pid: number): string => {
      if (pid <= 0) return ''
      const proc = openProcess(0x1000, 0, pid)
      if (!proc) return ''
      try {
        const pathBuf = new Uint16Array(512)
        const sizeOut: [number] = [512]
        if (!queryFullProcessImageNameW(proc, 0, pathBuf, sizeOut)) return ''
        return utf16ArrayToString(pathBuf.subarray(0, sizeOut[0]))
      } finally {
        closeHandle(proc)
      }
    }

    const readProcessBasename = (pid: number): string => {
      const full = readProcessFullPath(pid)
      if (!full) return ''
      const slashIdx = Math.max(full.lastIndexOf('\\'), full.lastIndexOf('/'))
      return sanitizeUiText((slashIdx >= 0 ? full.slice(slashIdx + 1) : full).replace(/\.exe$/iu, ''), 80)
    }

    const readClassName = (hwnd: unknown): string => {
      if (!hwnd) return ''
      const clsBuf = new Uint16Array(256)
      const clsLen = Number(getClassNameW(hwnd, clsBuf, 256))
      return clsLen > 0 ? utf16ArrayToString(clsBuf.subarray(0, clsLen)) : ''
    }

    const senseForeground = (): RawForegroundSenseSample | null => {
      try {
        const hwnd = getForegroundWindow()
        const pidOut: [number] = [0]
        const affOut: [number] = [0]
        if (hwnd) {
          getWindowThreadProcessId(hwnd, pidOut)
          getWindowDisplayAffinity(hwnd, affOut)
        }
        const pid = pidOut[0]
        const lii = { cbSize: 8, dwTime: 0 }
        const idleMs = getLastInputInfo(lii) ? Math.max(0, (Number(getTickCount()) - lii.dwTime) >>> 0) : 0
        const notifOut: [number] = [1]
        shQueryUserNotificationState(notifOut)
        return {
          pid,
          processName: readProcessBasename(pid),
          title: hwnd ? readWindowTitle(hwnd) : '',
          idleMs,
          displayAffinity: affOut[0],
          notificationState: notifOut[0],
        }
      } catch {
        return null
      }
    }

    const probeFocusedElement = (): FocusedElementProbe | null => {
      try {
        const hwnd = getForegroundWindow()
        if (!hwnd) return null
        const activeWindow = readWindowTitle(hwnd)
        const pidOut: [number] = [0]
        const tid = Number(getWindowThreadProcessId(hwnd, pidOut))
        let focusedElement = ''
        let isPasswordFocus = false
        let passwordCheckUncertain = false
        if (tid > 0) {
          const gti: {
            cbSize: number
            flags: number
            hwndActive: unknown
            hwndFocus: unknown
            hwndCapture: unknown
            hwndMenuOwner: unknown
            hwndMoveSize: unknown
            hwndCaret: unknown
            rcCaret: { left: number; top: number; right: number; bottom: number }
          } = {
            cbSize: 72, flags: 0, hwndActive: null, hwndFocus: null, hwndCapture: null,
            hwndMenuOwner: null, hwndMoveSize: null, hwndCaret: null,
            rcCaret: { left: 0, top: 0, right: 0, bottom: 0 },
          }
          if (getGuiThreadInfo(tid, gti) && gti.hwndFocus) {
            const focusHwnd = gti.hwndFocus
            const clsBuf = new Uint16Array(256)
            const clsLen = Number(getClassNameW(focusHwnd, clsBuf, 256))
            const clsName = clsLen > 0 ? utf16ArrayToString(clsBuf.subarray(0, clsLen)) : ''
            const isPasswordStyle = /edit/iu.test(clsName) && (Number(getWindowLongW(focusHwnd, -16)) & 0x0020) !== 0
            isPasswordFocus = isPasswordStyle
            passwordCheckUncertain = !isPasswordStyle && isUncertainPasswordFocusClass(clsName)
            const txt = isPasswordStyle ? '' : readWindowTitle(focusHwnd)
            focusedElement = sanitizeUiText(txt.length > 0 ? `${clsName || 'control'}:${txt}` : clsName, 160)
          }
        }
        return activeWindow.length === 0 && focusedElement.length === 0 && !isPasswordFocus
          ? null
          : {
            ...(activeWindow.length > 0 ? { activeWindow } : {}),
            ...(focusedElement.length > 0 ? { focusedElement } : {}),
            ...(isPasswordFocus ? { isPassword: true } : {}),
            ...(passwordCheckUncertain ? { passwordCheckUncertain: true } : {}),
          }
      } catch {
        return null
      }
    }

    const sampleWatchThumbnail = createScopedSampler((all): Win32WatchThumbCapture | null => {
      try {
        const screenW = Number(getSystemMetrics(all ? 78 : 0))
        const screenH = Number(getSystemMetrics(all ? 79 : 1))
        if (screenW < 1 || screenH < 1) return null
        const screenDc = getDC(null)
        if (!screenDc) return null
        let memDc: unknown
        let bmp: unknown
        try {
          memDc = createCompatibleDC(screenDc)
          if (!memDc) return null
          bmp = createCompatibleBitmap(screenDc, 64, 36)
          if (!bmp) return null
          const oldBmp = selectObject(memDc, bmp)
          if (!oldBmp) return null
          try {
            setStretchBltMode(memDc, 3)
            if (!stretchBlt(
              memDc, 0, 0, 64, 36, screenDc,
              all ? Number(getSystemMetrics(76)) : 0, all ? Number(getSystemMetrics(77)) : 0, screenW, screenH, 0x00cc0020,
            )) return null
          } finally {
            selectObject(memDc, oldBmp)
          }
          const bgra = new Uint8Array(64 * 36 * 4)
          const bmi = {
            biSize: 40, biWidth: 64, biHeight: -36, biPlanes: 1, biBitCount: 32, biCompression: 0,
            biSizeImage: 0, biXPelsPerMeter: 0, biYPelsPerMeter: 0, biClrUsed: 0, biClrImportant: 0,
          }
          if (Number(getDIBits(memDc, bmp, 0, 36, bgra, bmi, 0)) !== 36) return null
          const luma64x36 = new Uint8Array(64 * 36)
          for (let i = 0; i < 64 * 36; i += 1) {
            const p = i * 4
            luma64x36[i] = Math.round(0.299 * (bgra[p + 2] ?? 0) + 0.587 * (bgra[p + 1] ?? 0) + 0.114 * (bgra[p] ?? 0))
          }
          return { target: all ? 'screen:all' : 'screen', luma64x36, bgra, width: 64, height: 36 }
        } finally {
          if (memDc) deleteDC(memDc)
          if (bmp) deleteObject(bmp)
          releaseDC(null, screenDc)
        }
      } catch {
        return null
      }
    })

    const probePointElement = (x: number, y: number, _target?: string): PointSecurityProbeResult | null => {
      if (!Number.isFinite(x) || !Number.isFinite(y)) return null
      try {
        const ptHwnd = windowFromPoint({ x: Math.round(x), y: Math.round(y) })
        if (!ptHwnd) return null
        // GA_ROOT = 2 resolves the owning top-level window for the control at (x, y).
        const rootHwnd = getAncestor(ptHwnd, 2) || ptHwnd
        const parentHwnd = getParent(ptHwnd)
        const pidOut: [number] = [0]
        getWindowThreadProcessId(rootHwnd, pidOut)
        const pid = pidOut[0]
        const exePath = readProcessFullPath(pid)
        const processName = readProcessBasename(pid)
        const windowTitle = readWindowTitle(rootHwnd)
        const className = readClassName(ptHwnd)
        const rootClassName = readClassName(rootHwnd)
        const effectiveClass = className || rootClassName
        const isPasswordStyle = /edit/iu.test(className) && (Number(getWindowLongW(ptHwnd, -16)) & 0x0020) !== 0
        const elementName = isPasswordStyle ? '' : readWindowTitle(ptHwnd)
        const parentName = parentHwnd && parentHwnd !== rootHwnd ? readWindowTitle(parentHwnd) : ''
        const windowIdRaw = typeof rootHwnd === 'bigint' ? String(rootHwnd) : undefined
        const passwordCheckUncertain = isUncertainPasswordFocusClass(className) || isUncertainPasswordFocusClass(rootClassName)
        return {
          safe: true,
          ...(windowIdRaw ? { windowId: windowIdRaw } : {}),
          ...(pid > 0 ? { pid } : {}),
          ...(exePath ? { exePath } : {}),
          ...(processName ? { processName } : {}),
          ...(windowTitle ? { windowTitle } : {}),
          ...(effectiveClass ? { className: effectiveClass } : {}),
          ...(elementName ? { elementName } : {}),
          ...(parentName ? { parentName } : {}),
          ...(passwordCheckUncertain ? { passwordCheckUncertain: true } : {}),
        }
      } catch {
        return null
      }
    }

    const getWindowClassName = (hwnd: string): string | undefined => {
      if (!/^[1-9][0-9]*$/u.test(hwnd)) return undefined
      try {
        const cls = readClassName(BigInt(hwnd))
        return cls.length > 0 ? cls : undefined
      } catch {
        return undefined
      }
    }

    const secureDesktopProbe = createWin32SecureDesktopProbe({
      openInputDesktop: (flags, inherit, access) => openInputDesktop(flags, inherit, access),
      closeDesktop: h => closeDesktop(h),
      getLastError: () => Number(getLastError()),
    })

    cachedWin32NativeProbes = {
      senseForeground,
      probeFocusedElement,
      probePointElement,
      getWindowClassName,
      isSecureDesktopActive: secureDesktopProbe.isSecureDesktopActive,
      sampleWatchThumbnail,
    }
    return cachedWin32NativeProbes
  } catch {
    cachedWin32NativeProbes = null
    return null
  }
}
