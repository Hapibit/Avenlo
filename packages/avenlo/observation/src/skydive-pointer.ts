/** Windows Skydive hit testing is independent of UIA element invocation. */
import { loadWin32KoffiModule } from './cua-driver-loader.ts'
import { ObservationError } from './types.ts'
import type { FastMousePoint } from './types-fast-control.ts'

export type PointerOwner = (point?: FastMousePoint) => {
  windowId: bigint
  pid: number
  foreground: bigint
  exePath?: string
  passwordFocused?: boolean
  passwordHit?: boolean
} | undefined

/** Check actual OS identity as well as the tool's textual target. */
export function isCommandSurface(exe: string, className: string, title: string): boolean {
  return /(?:^|[\\/])(?:cmd|powershell|pwsh|powershell_ise|windowsterminal|conhost|openconsole|wt|wsl|bash|mintty)(?:\.exe)?$/iu.test(exe)
    || /^(?:ConsoleWindowClass|CASCADIA_HOSTING_WINDOW_CLASS|mintty)$/iu.test(className)
    || (className === '#32770' && /^(?:运行|run)$/iu.test(title.trim()))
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
  const getClass = user.func('GetClassNameW', 'int', ['uintptr_t', '_Out_ uint16*', 'int'])
  const getTitle = user.func('GetWindowTextW', 'int', ['uintptr_t', '_Out_ uint16*', 'int'])
  const getGuiThreadInfo = user.func('GetGUIThreadInfo', 'int', ['uint32', 'void*'])
  const getWindowLong = user.func('GetWindowLongW', 'int32', ['uintptr_t', 'int'])
  const kernel = koffi.load('kernel32.dll')
  const open = kernel.func('OpenProcess', 'void*', ['uint32', 'int', 'uint32'])
  const image = kernel.func('QueryFullProcessImageNameW', 'int', ['void*', 'uint32', '_Out_ uint16*', '_Inout_ uint32*'])
  const close = kernel.func('CloseHandle', 'int', ['void*'])
  const chars = new Uint16Array(1024)
  const ptrSize = process.arch === 'ia32' ? 4 : 8
  const guiBuf = Buffer.alloc(ptrSize === 8 ? 72 : 48)
  const isEditPasswordHwnd = (hwnd: bigint): boolean => {
    if (!hwnd) return false
    const focusClass = read(getClass(hwnd, chars, chars.length))
    if (!/edit/iu.test(focusClass)) return false
    const style = Number(getWindowLong(hwnd, -16))
    return (style & 0x0020) !== 0
  }
  const isFocusedEditPassword = (hwnd: bigint): boolean => {
    const threadId = Number(getPid(hwnd, [0]))
    if (!threadId) return false
    guiBuf.fill(0)
    guiBuf.writeUInt32LE(guiBuf.byteLength, 0)
    if (!getGuiThreadInfo(threadId, guiBuf)) return false
    const focusHwnd = ptrSize === 8 ? guiBuf.readBigUInt64LE(16) : BigInt(guiBuf.readUInt32LE(12))
    return isEditPasswordHwnd(focusHwnd)
  }
  const read = (length: unknown) => String.fromCharCode(...chars.subarray(0, Number(length)))
  const handle = (raw: unknown) => typeof raw === 'bigint' || (typeof raw === 'number' && Number.isSafeInteger(raw)) ? BigInt(raw) : 0n
  const readWindowSurface = (hwnd: bigint): { windowId: bigint; pid: number; exePath: string } | undefined => {
    if (!hwnd) return
    const windowId = handle(root(hwnd, 2)) // GA_ROOT
    const pid: [number] = [0]
    if (!windowId || !getPid(windowId, pid)) return
    const className = read(getClass(windowId, chars, chars.length))
    const title = className === '#32770' ? read(getTitle(windowId, chars, chars.length)) : ''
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
    if (isCommandSurface(exe, className, title)) return undefined
    return { windowId, pid: pid[0], exePath: exe }
  }
  return (point) => {
    const active = handle(foreground())
    const activeSurface = active ? readWindowSurface(active) : undefined
    if (active && !activeSurface) return
    if (!point) {
      const passwordFocused = active ? isFocusedEditPassword(active) : false
      return {
        windowId: activeSurface?.windowId ?? 0n,
        pid: activeSurface?.pid ?? 0,
        foreground: active,
        ...(activeSurface?.exePath ? { exePath: activeSurface.exePath } : {}),
        ...(passwordFocused ? { passwordFocused: true } : {}),
      }
    }
    const hitHwnd = handle(hit(point))
    if (hitHwnd) {
      const hitSurface = readWindowSurface(hitHwnd)
      if (!hitSurface) return
      const passwordHit = isEditPasswordHwnd(hitHwnd)
      return {
        windowId: hitSurface.windowId,
        pid: hitSurface.pid,
        foreground: active,
        ...(hitSurface.exePath ? { exePath: hitSurface.exePath } : {}),
        ...(passwordHit ? { passwordHit: true } : {}),
      }
    }
    return {
      windowId: activeSurface?.windowId ?? 0n,
      pid: activeSurface?.pid ?? 0,
      foreground: active,
      ...(activeSurface?.exePath ? { exePath: activeSurface.exePath } : {}),
    }
  }
}

/**
 * Enforce zero-wait Win32 ES_PASSWORD focus/hit blocking and kernel-level command-surface blocking
 * across human-supervised Skydive pointer and keyboard actions without rejecting popups, menus,
 * mini-programs (`WeChatAppEx.exe`), foreground shifts, or `OpenProcess` 0 handles.
 */
export function guardPointerOwner(
  owner: PointerOwner | undefined,
  pid: number | undefined,
  windowId: bigint | undefined,
  _expectedExePath?: string,
) {
  if (!owner) {
    throw new ObservationError('INVALID_TARGET', '无法核实点击目标，请先观察并授权具体窗口。')
  }
  const hasPid = pid !== undefined
  const hasWindowId = windowId !== undefined
  if (hasPid !== hasWindowId || (hasPid && (!Number.isSafeInteger(pid) || pid <= 0)) || (hasWindowId && windowId <= 0n)) {
    throw new ObservationError('INVALID_TARGET', '无法核实点击目标，请先观察并授权具体窗口。')
  }
  return (point?: FastMousePoint): void => {
    const at = owner(point)
    if (!at) {
      throw new ObservationError('CONTROL_DENIED', '当前前台或目标属于命令行/运行窗口或不可控表面，已阻止操作。')
    }
    if ((point === undefined && at.passwordFocused === true) || (point !== undefined && at.passwordHit === true)) {
      throw new ObservationError('CONTROL_DENIED', '当前焦点或目标控件为密码输入框（ES_PASSWORD），已阻止输入。')
    }
  }
}
