/**
 * Cross-platform screen-capture exclusion for desktop overlay HUD windows (Skydive command bar,
 * Ghost Spotlight reticle, and Desktop Pet). Prevents Avenlo's own overlays from occluding user
 * applications or poisoning multimodal screenshots sent to vision models.
 */
import { loadWin32Koffi } from './win32-koffi.ts'

/** Win32 `SetWindowDisplayAffinity` flag restoring default capture visibility. */
export const WDA_NONE = 0x00000000

/** Win32 `SetWindowDisplayAffinity` flag excluding a window transparently from screen captures (Win10 2004+). */
export const WDA_EXCLUDEFROMCAPTURE = 0x00000011

/** Minimal Electron `BrowserWindow`-compatible surface required for capture exclusion. */
export interface CaptureExcludableWindow {
  isDestroyed?(): boolean
  setContentProtection?(enable: boolean): void
  getNativeWindowHandle?(): Buffer
}

/** Injectable options for testing Win32 `SetWindowDisplayAffinity` exclusion deterministically. */
export interface CaptureExclusionOptions {
  readonly enabled?: boolean
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  readonly loadKoffi?: typeof loadWin32Koffi
}

interface Win32AffinityApi {
  readonly setWindowDisplayAffinity: (hwnd: bigint, dwAffinity: number) => boolean
}

let cachedAffinityApi: Win32AffinityApi | null | undefined

function readNativeHwnd(handle: Buffer, arch: string): bigint {
  if (arch === 'ia32') {
    return handle.byteLength >= 4 ? BigInt(handle.readUInt32LE(0)) : 0n
  }
  return handle.byteLength >= 8 ? handle.readBigUInt64LE(0) : 0n
}

function resolveWin32AffinityApi(
  loadKoffiFn: typeof loadWin32Koffi,
  platform: NodeJS.Platform,
  arch: string,
  useCache: boolean,
): Win32AffinityApi | null {
  if (platform !== 'win32') return null
  if (useCache && cachedAffinityApi !== undefined) return cachedAffinityApi
  try {
    const koffi = loadKoffiFn()
    const user32 = koffi.load('user32.dll')
    const ptrType = arch === 'ia32' ? 'uint32' : 'uint64'
    const rawFn: unknown = user32.func(`bool __stdcall SetWindowDisplayAffinity(${ptrType} hWnd, uint32 dwAffinity)`)
    if (typeof rawFn !== 'function') {
      if (useCache) cachedAffinityApi = null
      return null
    }
    const callAffinity = rawFn as (hwnd: bigint | number, affinity: number) => unknown
    const api: Win32AffinityApi = {
      setWindowDisplayAffinity: (hwnd, affinity) => Boolean(callAffinity(arch === 'ia32' ? Number(hwnd) : hwnd, affinity)),
    }
    if (useCache) cachedAffinityApi = api
    return api
  } catch (error: unknown) {
    console.warn('capture-exclusion: failed to bind SetWindowDisplayAffinity:', error instanceof Error ? error.message : String(error))
    if (useCache) cachedAffinityApi = null
    return null
  }
}

/**
 * Exclude an Electron overlay window from screen captures so screenshots sent to vision models
 * never show Avenlo's own Skydive bar, Spotlight reticle, or Desktop Pet covering user UI.
 * Applies Electron's `setContentProtection(true)` plus explicit Win32 `WDA_EXCLUDEFROMCAPTURE`
 * (transparent exclusion without black-box artifacts on Windows 10 2004+ / Windows 11).
 * @param win - Overlay window handle.
 * @param options - Optional enable flag and platform/FFI overrides for deterministic tests.
 * @returns `true` when at least one capture-exclusion mechanism was applied successfully.
 */
export function excludeWindowFromCapture(
  win: CaptureExcludableWindow | undefined,
  options: CaptureExclusionOptions = {},
): boolean {
  if (win === undefined || win.isDestroyed?.() === true) return false
  const enabled = options.enabled !== false
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const loadKoffiFn = options.loadKoffi ?? loadWin32Koffi
  let applied = false

  if (typeof win.setContentProtection === 'function') {
    try {
      win.setContentProtection(enabled)
      applied = true
    } catch (error: unknown) {
      console.warn('capture-exclusion: setContentProtection failed:', error instanceof Error ? error.message : String(error))
    }
  }

  if (platform === 'win32' && typeof win.getNativeWindowHandle === 'function') {
    const api = resolveWin32AffinityApi(loadKoffiFn, platform, arch, options.loadKoffi === undefined)
    if (api !== null) {
      try {
        const hwnd = readNativeHwnd(win.getNativeWindowHandle(), arch)
        if (hwnd !== 0n && api.setWindowDisplayAffinity(hwnd, enabled ? WDA_EXCLUDEFROMCAPTURE : WDA_NONE)) {
          applied = true
        }
      } catch (error: unknown) {
        console.warn('capture-exclusion: SetWindowDisplayAffinity call failed:', error instanceof Error ? error.message : String(error))
      }
    }
  }

  return applied
}
