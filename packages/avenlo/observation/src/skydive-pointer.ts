/** Windows Skydive hit testing is independent of UIA element invocation. */
import { loadWin32KoffiModule } from './cua-driver-loader.ts'
import { isAvenloOwnedPid } from './win32-focus.ts'
import { ObservationError } from './types.ts'
import type { FastMousePoint } from './types-fast-control.ts'

/** Machine-readable tag embedded in pre-click Z-order cross-PID TOCTOU abort errors for silent replanning. */
export const Z_ORDER_TOCTOU_TAG = 'Z_ORDER_CROSS_PID_TOCTOU'

export type PointerOwner = (point?: FastMousePoint) => {
  windowId: bigint
  pid: number
  foreground: bigint
  exePath?: string
  title?: string
  isTopMost?: boolean
} | undefined

/** Return `true` when `error` represents a pre-click Z-order cross-PID TOCTOU silent abort. */
export function isZOrderToctouError(error: unknown): boolean {
  return error instanceof Error && error.message.includes(Z_ORDER_TOCTOU_TAG)
}

const SHARED_SYSTEM_DIR_RE = /^[a-z]:\\windows(?:\\system32|\\syswow64)?$/iu

function normalizeExePathInfo(rawPath: string | undefined): { readonly dir: string; readonly base: string } | undefined {
  const trimmed = rawPath?.trim()
  if (!trimmed) return undefined
  const normalized = trimmed.replace(/\//gu, '\\').toLowerCase()
  const idx = normalized.lastIndexOf('\\')
  const dir = idx > 0 ? normalized.slice(0, idx) : ''
  const base = (idx >= 0 ? normalized.slice(idx + 1) : normalized).replace(/\.exe$/u, '')
  return base.length > 0 ? { dir, base } : undefined
}

/**
 * Return `true` when two executable paths belong to the same application family
 * (identical executable name or non-system shared app installation directory, e.g. `WeChat.exe` <-> `WeChatAppEx.exe`).
 */
export function isRelatedProcessFamily(expectedExePath?: string, actualExePath?: string): boolean {
  const expected = normalizeExePathInfo(expectedExePath)
  const actual = normalizeExePathInfo(actualExePath)
  if (expected === undefined || actual === undefined) return false
  if (expected.base === actual.base) return true
  if (
    expected.dir.length > 0
    && expected.dir === actual.dir
    && !SHARED_SYSTEM_DIR_RE.test(expected.dir)
  ) {
    return true
  }
  return false
}

const REGISTERED_POINT_KOFFI = new WeakSet<object>()

/** Bind WindowFromPoint using a by-value POINT, including negative monitor coordinates. */
export function loadPointerOwner(
  loadKoffiFn: typeof loadWin32KoffiModule = loadWin32KoffiModule,
): PointerOwner | undefined {
  const koffi = loadKoffiFn()
  if (!koffi?.struct) return
  if (!REGISTERED_POINT_KOFFI.has(koffi)) {
    koffi.struct('AVENLO_SKYDIVE_POINT', { x: 'int32', y: 'int32' })
    REGISTERED_POINT_KOFFI.add(koffi)
  }
  const user = koffi.load('user32.dll')
  const hit = user.func('WindowFromPoint', 'uintptr_t', ['AVENLO_SKYDIVE_POINT'])
  const root = user.func('GetAncestor', 'uintptr_t', ['uintptr_t', 'uint32'])
  const getPid = user.func('GetWindowThreadProcessId', 'uint32', ['uintptr_t', '_Out_ uint32*'])
  const foreground = user.func('GetForegroundWindow', 'uintptr_t', [])
  const getTitle = user.func('GetWindowTextW', 'int', ['uintptr_t', '_Out_ uint16*', 'int'])
  const getWindowLong = user.func('GetWindowLongW', 'int32', ['uintptr_t', 'int'])
  const kernel = koffi.load('kernel32.dll')
  const open = kernel.func('OpenProcess', 'void*', ['uint32', 'int', 'uint32'])
  const image = kernel.func('QueryFullProcessImageNameW', 'int', ['void*', 'uint32', '_Out_ uint16*', '_Inout_ uint32*'])
  const close = kernel.func('CloseHandle', 'int', ['void*'])
  const chars = new Uint16Array(1024)
  const read = (length: unknown) => String.fromCharCode(...chars.subarray(0, Number(length)))
  const handle = (raw: unknown) => typeof raw === 'bigint' || (typeof raw === 'number' && Number.isSafeInteger(raw)) ? BigInt(raw) : 0n
  const readWindowSurface = (
    hwnd: bigint,
  ): { windowId: bigint; pid: number; exePath: string; title: string; isTopMost: boolean } | undefined => {
    if (!hwnd) return
    const windowId = handle(root(hwnd, 2)) // GA_ROOT
    const pid: [number] = [0]
    if (!windowId || !getPid(windowId, pid)) return
    const title = read(getTitle(windowId, chars, chars.length))
    const exStyle = Number(getWindowLong(windowId, -20)) // GWL_EXSTYLE
    const isTopMost = (exStyle & 0x00000008) !== 0 // WS_EX_TOPMOST
    let exe = ''
    const proc = open(0x1000, 0, pid[0])
    if (proc) {
      try {
        const size = [chars.length]
        if (image(proc, 0, chars, size)) exe = read(size[0])
      } finally {
        close(proc)
      }
    }
    return { windowId, pid: pid[0], exePath: exe, title, isTopMost }
  }
  return (point) => {
    const active = handle(foreground())
    const activeSurface = active ? readWindowSurface(active) : undefined
    if (active && !activeSurface) return
    if (!point) {
      return {
        windowId: activeSurface?.windowId ?? 0n,
        pid: activeSurface?.pid ?? 0,
        foreground: active,
        ...(activeSurface?.exePath ? { exePath: activeSurface.exePath } : {}),
        ...(activeSurface?.title ? { title: activeSurface.title } : {}),
        ...(activeSurface?.isTopMost ? { isTopMost: true } : {}),
      }
    }
    const hitHwnd = handle(hit(point))
    if (hitHwnd) {
      const hitSurface = readWindowSurface(hitHwnd)
      if (!hitSurface) return
      return {
        windowId: hitSurface.windowId,
        pid: hitSurface.pid,
        foreground: active,
        ...(hitSurface.exePath ? { exePath: hitSurface.exePath } : {}),
        ...(hitSurface.title ? { title: hitSurface.title } : {}),
        ...(hitSurface.isTopMost ? { isTopMost: true } : {}),
      }
    }
    return {
      windowId: activeSurface?.windowId ?? 0n,
      pid: activeSurface?.pid ?? 0,
      foreground: active,
      ...(activeSurface?.exePath ? { exePath: activeSurface.exePath } : {}),
      ...(activeSurface?.title ? { title: activeSurface.title } : {}),
      ...(activeSurface?.isTopMost ? { isTopMost: true } : {}),
    }
  }
}

/**
 * Enforce click-time Z-order cross-PID TOCTOU and Avenlo overlay occlusion checks across Skydive actions.
 * Allows same-PID menus/popups and related process-family mini-programs (`WeChat.exe` <-> `WeChatAppEx.exe`).
 */
export function guardPointerOwner(
  owner: PointerOwner | undefined,
  pid: number | undefined,
  windowId: bigint | undefined,
  expectedExePath?: string,
) {
  if (!owner) {
    throw new ObservationError('INVALID_TARGET', '无法核实点击目标，请先观察并授权具体窗口。')
  }
  const hasPid = pid !== undefined
  const hasWindowId = windowId !== undefined
  if (hasPid !== hasWindowId || (hasPid && (!Number.isSafeInteger(pid) || pid <= 0)) || (hasWindowId && windowId <= 0n)) {
    throw new ObservationError('INVALID_TARGET', '无法核实点击目标，请先观察并授权具体窗口。')
  }
  return (point?: FastMousePoint, opts?: { readonly allowCrossPid?: boolean }): void => {
    const at = owner(point)
    if (!at) {
      throw new ObservationError('CONTROL_DENIED', '无法核实当前前台或目标窗口表面，已中止操作。')
    }
    if (at.pid > 0 && isAvenloOwnedPid(at.pid)) {
      throw new ObservationError(
        'CONTROL_DENIED',
        `目标坐标被 Avenlo 浮层窗口遮挡 (${Z_ORDER_TOCTOU_TAG})，已静默中止并需重新观察。`,
      )
    }
    if (!opts?.allowCrossPid && hasPid && at.pid > 0 && at.pid !== pid) {
      const sameWindow = hasWindowId && at.windowId === windowId
      const relatedFamily = isRelatedProcessFamily(expectedExePath, at.exePath)
      if (!sameWindow && !relatedFamily) {
        const reasonLabel = point === undefined
          ? '当前前台窗口已被其他进程抢占'
          : (at.isTopMost === true ? '目标坐标被跨进程置顶弹窗遮挡' : '目标坐标已被其他进程窗口遮挡')
        throw new ObservationError('CONTROL_DENIED', `${reasonLabel} (${Z_ORDER_TOCTOU_TAG})，已静默中止并需重新观察。`)
      }
    }
  }
}
