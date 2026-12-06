/** Windows Launch-at-Startup (`openAtLogin`) controller wrapping Electron's login-item API. */

/** Minimal Electron `app` login-item surface needed to read and update Windows startup registration. */
export interface DesktopLoginItemApp {
  readonly isPackaged: boolean
  getLoginItemSettings?(): { readonly openAtLogin?: boolean } | undefined
  setLoginItemSettings?(settings: { readonly openAtLogin: boolean }): void
}

/** Configuration for creating a Windows Launch-at-Startup controller. */
export interface DesktopLoginItemOptions {
  /** Electron `app` singleton or test double providing packaging status and login-item hooks. */
  readonly app: DesktopLoginItemApp
  /** Operating-system platform override; defaults to `process.platform`. */
  readonly platform?: NodeJS.Platform
}

/** Safe Windows Launch-at-Startup (`openAtLogin`) controller for the desktop tray. */
export interface DesktopLoginItemController {
  /** `true` only on packaged Windows builds where Electron's login-item APIs are available. */
  readonly supported: boolean
  /**
   * Read whether Avenlo is currently registered to launch at Windows startup.
   * @returns `true` if startup launch is enabled, or `false` when unsupported or unreadable.
   */
  isEnabled(): boolean
  /**
   * Enable or disable Windows Launch-at-Startup and return the effective state afterward.
   * @param enabled - Whether Avenlo should launch automatically when Windows signs in.
   * @returns Effective `openAtLogin` state after updating, or `false` when unsupported.
   */
  setEnabled(enabled: boolean): boolean
}

/**
 * Create a Windows Launch-at-Startup (`openAtLogin`) controller guarded against dev-mode and non-Windows runs.
 * @param options - Electron `app` handle and optional platform override for testing.
 * @returns Controller exposing `supported`, `isEnabled()`, and `setEnabled()`.
 */
export function createDesktopLoginItemController(options: DesktopLoginItemOptions): DesktopLoginItemController {
  const platform = options.platform ?? process.platform
  const { app } = options
  const supported = platform === 'win32'
    && app.isPackaged
    && typeof app.getLoginItemSettings === 'function'
    && typeof app.setLoginItemSettings === 'function'

  const isEnabled = (): boolean => {
    if (!supported || typeof app.getLoginItemSettings !== 'function') return false
    try {
      return app.getLoginItemSettings()?.openAtLogin === true
    } catch (error: unknown) {
      console.warn('desktop login-item: failed to read startup registration', error)
      return false
    }
  }

  const setEnabled = (enabled: boolean): boolean => {
    if (!supported || typeof app.setLoginItemSettings !== 'function') return false
    try {
      app.setLoginItemSettings({ openAtLogin: enabled })
    } catch (error: unknown) {
      console.warn('desktop login-item: failed to update startup registration', error)
    }
    return isEnabled()
  }

  return {
    supported,
    isEnabled,
    setEnabled,
  }
}
