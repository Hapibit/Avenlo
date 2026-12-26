/**
 * Win32 UIPI elevation token probing and emergency modifier/mouse-button release FFI helpers
 * used by `cua-worker-entry.ts`.
 * @module @deepseek-ai/dsh-avenlo-observation/src/win32-worker-guard
 */
import { loadWin32KoffiModule } from './cua-driver-loader.ts'
import { ObservationError } from './types.ts'
import type { FastMousePoint } from './types-fast-control.ts'
import { captureRoiGrayscale, type Win32RoiCaptureFfi } from './win32-fast-roi-diff.ts'

/** Win32 UIPI elevation probe bound lazily via `advapi32` / `kernel32`. */
export interface Win32ElevationProbe {
  readonly isSelfElevated: () => boolean
  readonly isTargetElevated: (pid: number) => boolean
}

/** Win32 modifier and mouse-button emergency release surface. */
export interface Win32ModifierReleaser {
  readonly releaseAll: () => boolean
}

/** Win32 `OpenInputDesktop` probe detecting UAC / lock-screen secure desktop (`GetLastError() === 5`). */
export interface Win32SecureDesktopProbe {
  readonly isSecureDesktopActive: () => boolean
}

/** Injectable FFI seam for {@link createWin32SecureDesktopProbe}. */
export interface Win32SecureDesktopFfi {
  readonly openInputDesktop: (dwFlags: number, fInherit: number, dwDesiredAccess: number) => unknown
  readonly closeDesktop: (hDesktop: unknown) => unknown
  readonly getLastError: () => number
}

/** Win32 `DESKTOP_READOBJECTS` access mask (`0x0001`). */
export const WIN32_DESKTOP_READOBJECTS = 0x0001
/** Win32 `ERROR_ACCESS_DENIED` (`5`) returned when UAC / secure desktop owns input. */
export const WIN32_ERROR_ACCESS_DENIED = 5
/** Machine-readable tag embedded when UAC / secure desktop blocks `SendInput`. */
export const SECURE_DESKTOP_UAC_TAG = 'secure_desktop_uac'

/**
 * Return `true` when `error` reports Windows UAC / secure desktop input blocking.
 * @param error - Unknown thrown value to inspect.
 * @returns `true` if `error` is an `Error` carrying {@link SECURE_DESKTOP_UAC_TAG}.
 */
export function isSecureDesktopUacError(error: unknown): boolean {
  return error instanceof Error && error.message.includes(SECURE_DESKTOP_UAC_TAG)
}

/** Throw `CONTROL_DENIED` with `secure_desktop_uac` tag when UAC / secure desktop owns input. */
export function assertWin32SecureDesktopReady(active: boolean): void {
  if (!active) return
  throw new ObservationError(
    'CONTROL_DENIED',
    `observation: 当前处于 Windows UAC 提权或安全桌面 (${SECURE_DESKTOP_UAC_TAG})，系统禁止自动键鼠注入，请手动确认后继续。`,
  )
}

/** Build a hover-subtracted pre-click ROI capture hook returning scalar receipt fields for worker IPC. */
export function createPreClickRoiCaptureSlot(
  resolveFfi: () => Win32RoiCaptureFfi | null,
): {
  readonly onBeforeClickDown: (pt: FastMousePoint) => void
  readonly readFields: () => Record<string, unknown> | undefined
} {
  let fields: Record<string, unknown> | undefined
  return {
    onBeforeClickDown: (pt) => {
      const sample = captureRoiGrayscale(pt.x, pt.y, { ffi: resolveFfi() })
      if (sample === undefined) return
      fields = {
        preClickRoiLumaBase64: Buffer.from(sample.luma).toString('base64'),
        preClickRoiLeft: sample.roiBounds.left,
        preClickRoiTop: sample.roiBounds.top,
        preClickRoiWidth: sample.roiBounds.width,
        preClickRoiHeight: sample.roiBounds.height,
        preClickRoiCaptureMs: sample.captureMs,
        preClickRoiX: pt.x,
        preClickRoiY: pt.y,
      }
    },
    readFields: () => fields,
  }
}

/**
 * Pure injectable factory probing `OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS)` for UAC/secure desktop.
 * @param ffi - Injectable Win32 desktop FFI bindings.
 * @returns Bound {@link Win32SecureDesktopProbe} instance.
 */
export function createWin32SecureDesktopProbe(ffi: Win32SecureDesktopFfi): Win32SecureDesktopProbe {
  return {
    isSecureDesktopActive: () => {
      try {
        const handle = ffi.openInputDesktop(0, 0, WIN32_DESKTOP_READOBJECTS)
        if (handle !== null && handle !== undefined && handle !== 0 && handle !== 0n) {
          try {
            ffi.closeDesktop(handle)
          } catch (error: unknown) {
            console.warn('win32-worker-guard: CloseDesktop skipped:', error instanceof Error ? error.message : String(error))
          }
          return false
        }
        return ffi.getLastError() === WIN32_ERROR_ACCESS_DENIED
      } catch {
        return false
      }
    },
  }
}

let cachedWin32ElevationProbe: Win32ElevationProbe | null | undefined
let cachedWin32ModifierReleaser: Win32ModifierReleaser | null | undefined
let cachedWin32SecureDesktopProbe: Win32SecureDesktopProbe | null | undefined

/**
 * Lazily bind Win32 token-elevation probes to detect UIPI-elevated target windows before input injection.
 * @returns Bound {@link Win32ElevationProbe} or `null` when unavailable.
 */
export function loadWin32ElevationProbe(): Win32ElevationProbe | null {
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

/** Win32 modifier virtual keys checked for held state before emergency key-up injection. */
export const WIN32_MODIFIER_RELEASE_VKS = [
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

const WIN32_SAFE_FALLBACK_MODIFIER_VKS = [0x11, 0xa2, 0xa3, 0x10, 0xa0, 0xa1] as const
const WIN32_EXTENDED_MODIFIER_VKS = new Set<number>([0xa3, 0xa5, 0x5b, 0x5c])

/** Injectable FFI seam for {@link createWin32ModifierReleaser}. */
export interface Win32ModifierReleaserFfi {
  readonly sendInput: (count: number, buffer: Uint8Array, structSize: number) => number
  readonly getAsyncKeyState?: (vk: number) => number
  readonly pointerSize?: 4 | 8
}

/**
 * Build a Win32 `INPUT[]` buffer issuing `KEYEVENTF_KEYUP` strictly for the provided held modifier VKs.
 * Never emits phantom mouse-button-up events.
 */
export function buildHeldModifierReleaseInputs(
  heldVks: readonly number[],
  pointerSize: 4 | 8 = process.arch === 'ia32' ? 4 : 8,
): Buffer {
  const INPUT_KEYBOARD = 1
  const KEYEVENTF_EXTENDEDKEY = 0x0001
  const KEYEVENTF_KEYUP = 0x0002
  const inputSize = pointerSize === 8 ? 40 : 28
  const unionOffset = pointerSize === 8 ? 8 : 4
  const buf = Buffer.alloc(heldVks.length * inputSize)

  for (let index = 0; index < heldVks.length; index += 1) {
    const vk = heldVks[index]
    if (vk === undefined) continue
    const base = index * inputSize
    buf.writeUInt32LE(INPUT_KEYBOARD, base)
    buf.writeUInt16LE(vk, base + unionOffset)
    const flags = KEYEVENTF_KEYUP | (WIN32_EXTENDED_MODIFIER_VKS.has(vk) ? KEYEVENTF_EXTENDEDKEY : 0)
    buf.writeUInt32LE(flags, base + unionOffset + 4)
  }

  return buf
}

/** Pure injectable factory releasing only modifier keys currently reported held by `GetAsyncKeyState`. */
export function createWin32ModifierReleaser(ffi: Win32ModifierReleaserFfi): Win32ModifierReleaser {
  const pointerSize: 4 | 8 = ffi.pointerSize ?? (process.arch === 'ia32' ? 4 : 8)
  const inputSize = pointerSize === 8 ? 40 : 28
  return {
    releaseAll: () => {
      try {
        const keyState = ffi.getAsyncKeyState
        const heldVks: readonly number[] = keyState !== undefined
          ? WIN32_MODIFIER_RELEASE_VKS.filter(vk => (keyState(vk) & 0x8000) !== 0)
          : WIN32_SAFE_FALLBACK_MODIFIER_VKS
        if (heldVks.length === 0) return true
        const releasePayload = buildHeldModifierReleaseInputs(heldVks, pointerSize)
        const sent = ffi.sendInput(heldVks.length, releasePayload, inputSize)
        return typeof sent === 'number' && sent === heldVks.length
      } catch {
        return false
      }
    },
  }
}

/**
 * Lazily bind `user32.GetAsyncKeyState` + `user32.SendInput` to release only held modifier keys on interrupt.
 * @returns Bound {@link Win32ModifierReleaser} or `null` when unavailable.
 */
export function loadWin32ModifierReleaser(): Win32ModifierReleaser | null {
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
    let getAsyncKeyState: ((vk: number) => number) | undefined
    try {
      const rawGetAsyncKeyState = user32.func('GetAsyncKeyState', 'int16', ['int'])
      getAsyncKeyState = (vk: number) => Number(rawGetAsyncKeyState(vk))
    } catch (error: unknown) {
      console.warn('win32-worker-guard: GetAsyncKeyState bind skipped:', error instanceof Error ? error.message : String(error))
      getAsyncKeyState = undefined
    }
    const pointerSize: 4 | 8 = process.arch === 'ia32' ? 4 : 8
    cachedWin32ModifierReleaser = createWin32ModifierReleaser({
      sendInput: (count, payload, size) => Number(sendInput(count, payload, size)),
      ...(getAsyncKeyState === undefined ? {} : { getAsyncKeyState }),
      pointerSize,
    })
    return cachedWin32ModifierReleaser
  } catch {
    cachedWin32ModifierReleaser = null
    return null
  }
}

/**
 * Lazily bind `user32.OpenInputDesktop` / `CloseDesktop` + `kernel32.GetLastError`
 * to detect Windows UAC / lock-screen secure desktop (`ERROR_ACCESS_DENIED === 5`).
 * @returns Bound {@link Win32SecureDesktopProbe} or `null` when unavailable.
 */
export function loadWin32SecureDesktopProbe(): Win32SecureDesktopProbe | null {
  if (cachedWin32SecureDesktopProbe !== undefined) return cachedWin32SecureDesktopProbe
  if (process.platform !== 'win32') {
    cachedWin32SecureDesktopProbe = null
    return null
  }
  try {
    const koffi = loadWin32KoffiModule()
    if (!koffi) {
      cachedWin32SecureDesktopProbe = null
      return null
    }
    const user32 = koffi.load('user32.dll')
    const kernel32 = koffi.load('kernel32.dll')
    const openInputDesktop = user32.func('OpenInputDesktop', 'void*', ['uint32', 'int', 'uint32'])
    const closeDesktop = user32.func('CloseDesktop', 'int', ['void*'])
    const getLastError = kernel32.func('GetLastError', 'uint32', [])
    cachedWin32SecureDesktopProbe = createWin32SecureDesktopProbe({
      openInputDesktop: (flags, inherit, access) => openInputDesktop(flags, inherit, access),
      closeDesktop: h => closeDesktop(h),
      getLastError: () => Number(getLastError()),
    })
    return cachedWin32SecureDesktopProbe
  } catch {
    cachedWin32SecureDesktopProbe = null
    return null
  }
}

/**
 * Wait up to `drainTimeoutMs` for aborted in-flight control operations to settle before releasing
 * held OS modifier keys, scheduling a follow-up release if draining times out.
 */
export async function drainAbortedControlOpsAndRelease(
  abortedSettled: readonly Promise<void>[],
  drainTimeoutMs: number | undefined,
  isDisposed: () => boolean,
  releaseAllOs: () => boolean,
): Promise<boolean> {
  if (abortedSettled.length > 0) {
    const allSettled = Promise.allSettled(abortedSettled)
    const drainMs = drainTimeoutMs !== undefined && Number.isFinite(drainTimeoutMs) && drainTimeoutMs >= 0
      ? Math.trunc(drainTimeoutMs)
      : 120
    let drainTimer: ReturnType<typeof setTimeout> | undefined
    const drained = await Promise.race([
      allSettled.then(() => true),
      new Promise<boolean>((resolve) => {
        drainTimer = setTimeout(() => { resolve(false) }, drainMs)
        drainTimer.unref()
      }),
    ])
    if (drainTimer !== undefined) clearTimeout(drainTimer)
    if (!drained) {
      void allSettled.then(() => {
        if (!isDisposed()) releaseAllOs()
      })
    }
  }
  return releaseAllOs()
}
