/**
 * Win32 UIPI elevation token probing and emergency modifier/mouse-button release FFI helpers
 * used by `cua-worker-entry.ts`.
 * @module @deepseek-ai/dsh-avenlo-observation/src/win32-worker-guard
 */
import { loadWin32KoffiModule } from './cua-driver-loader.ts'

/** Win32 UIPI elevation probe bound lazily via `advapi32` / `kernel32`. */
export interface Win32ElevationProbe {
  readonly isSelfElevated: () => boolean
  readonly isTargetElevated: (pid: number) => boolean
}

/** Win32 modifier and mouse-button emergency release surface. */
export interface Win32ModifierReleaser {
  readonly releaseAll: () => boolean
}

let cachedWin32ElevationProbe: Win32ElevationProbe | null | undefined
let cachedWin32ModifierReleaser: Win32ModifierReleaser | null | undefined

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

const WIN32_MODIFIER_RELEASE_VKS = [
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

const WIN32_EXTENDED_MODIFIER_VKS = new Set<number>([0xa3, 0xa5, 0x5b, 0x5c])

const WIN32_MOUSE_UP_FLAGS = [
  0x0004, // MOUSEEVENTF_LEFTUP
  0x0010, // MOUSEEVENTF_RIGHTUP
  0x0040, // MOUSEEVENTF_MIDDLEUP
] as const

function buildWin32ModifierReleaseInputs(pointerSize: 4 | 8): Buffer {
  const INPUT_MOUSE = 0
  const INPUT_KEYBOARD = 1
  const KEYEVENTF_EXTENDEDKEY = 0x0001
  const KEYEVENTF_KEYUP = 0x0002
  const inputSize = pointerSize === 8 ? 40 : 28
  const unionOffset = pointerSize === 8 ? 8 : 4
  const totalCount = WIN32_MODIFIER_RELEASE_VKS.length + WIN32_MOUSE_UP_FLAGS.length
  const buf = Buffer.alloc(totalCount * inputSize)

  let index = 0
  for (const vk of WIN32_MODIFIER_RELEASE_VKS) {
    const base = index * inputSize
    buf.writeUInt32LE(INPUT_KEYBOARD, base)
    buf.writeUInt16LE(vk, base + unionOffset)
    const flags = KEYEVENTF_KEYUP | (WIN32_EXTENDED_MODIFIER_VKS.has(vk) ? KEYEVENTF_EXTENDEDKEY : 0)
    buf.writeUInt32LE(flags, base + unionOffset + 4)
    index += 1
  }

  const mouseFlagsOffset = unionOffset + 12
  for (const mouseFlag of WIN32_MOUSE_UP_FLAGS) {
    const base = index * inputSize
    buf.writeUInt32LE(INPUT_MOUSE, base)
    buf.writeUInt32LE(mouseFlag, base + mouseFlagsOffset)
    index += 1
  }

  return buf
}

/**
 * Lazily bind `user32.SendInput` to release any held modifier keys and mouse buttons on human takeover.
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
    const pointerSize: 4 | 8 = process.arch === 'ia32' ? 4 : 8
    const inputSize = pointerSize === 8 ? 40 : 28
    const totalCount = WIN32_MODIFIER_RELEASE_VKS.length + WIN32_MOUSE_UP_FLAGS.length
    const releasePayload = buildWin32ModifierReleaseInputs(pointerSize)

    cachedWin32ModifierReleaser = {
      releaseAll: () => {
        try {
          const sent = sendInput(totalCount, releasePayload, inputSize)
          return typeof sent === 'number' && sent === totalCount
        } catch {
          return false
        }
      },
    }
    return cachedWin32ModifierReleaser
  } catch {
    cachedWin32ModifierReleaser = null
    return null
  }
}
