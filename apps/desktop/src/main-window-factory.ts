/** BrowserWindow factory, memory-hygiene adapter, and Linux dismiss controller for the Electron main process. */

import {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  nativeTheme,
  shell,
  type MenuItemConstructorOptions,
} from 'electron'
import { DESKTOP_IPC, SCHEME } from './ipc.ts'
import type { DesktopBackgroundNotice } from './background-notice.ts'
import type { DesktopBrowserGuests } from './browser-guests.ts'
import type { CrashReportSource, RendererConsoleTail } from './crash-report.ts'
import type { installDesktopShortcuts } from './keyboard.ts'
import type { DesktopLocale } from './locale.ts'
import { hasLinuxTrayHost, hasLinuxTrayItem } from './linux-tray.ts'
import { isAllowedSubframeUrl } from './main-helpers.ts'
import { DesktopMemoryHygieneController, type DesktopHibernateReason } from './memory-hygiene.ts'
import { WINDOWS_TITLEBAR_HEIGHT } from './windows-layout.ts'

/**
 * Opaque chrome fallback matching the built-in sidebar palette (the resolved
 * `--dsw-static-neutral-bluish-900` / `-50` tokens). An approximation for
 * custom themes: Windows captions use the renderer's measured palette over
 * windowsAppearance IPC. The Windows workspace base stays opaque and follows
 * the effective light/dark theme; macOS uses it only while minimized or hidden.
 * @returns the sidebar fill hex for the effective application color scheme.
 */
export function chromeFallbackFill(): string {
  return nativeTheme.shouldUseDarkColors ? '#1b1b1c' : '#f9fafb'
}

/**
 * Add the effective Desktop palette to a Platform authorization URL so the
 * login page opens in the application's theme. `system` resolves through
 * `nativeTheme.shouldUseDarkColors`, which follows the theme source the
 * application preload publishes.
 * @param authorizeUrl - validated Platform authorization URL.
 * @returns the authorization URL carrying `theme=light` or `theme=dark`.
 */
export function platformLoginUrl(authorizeUrl: string): string {
  const url = new URL(authorizeUrl)
  url.searchParams.set('theme', nativeTheme.shouldUseDarkColors ? 'dark' : 'light')
  return url.href
}

/** Create one sandboxed Desktop application window with platform chrome, navigation guards, and context menu. */
export function createDesktopWindow(
  preload: string,
  show: boolean,
  primary: boolean,
  currentDesktopLocale: () => DesktopLocale,
): BrowserWindow {
  const window = new BrowserWindow({
    title: currentDesktopLocale().messages.welcomeTitle,
    width: 1280,
    height: 820,
    minWidth: 520,
    minHeight: 600,
    show,
    ...(process.platform === 'linux' && primary ? { frame: false, autoHideMenuBar: true } : {}),
    ...(process.platform === 'win32' && primary ? {
      backgroundColor: chromeFallbackFill(),
      titleBarStyle: 'hidden' as const,
      titleBarOverlay: {
        height: WINDOWS_TITLEBAR_HEIGHT,
        color: chromeFallbackFill(),
        symbolColor: nativeTheme.shouldUseDarkColors ? '#f9fafb' : '#0f1115',
      },
    } : {}),
    // hiddenInset places traffic lights inside the sidebar; sidebar vibrancy
    // needs a transparent window background to show through the page.
    ...(process.platform === 'darwin' ? {
      titleBarStyle: 'hiddenInset' as const,
      trafficLightPosition: { x: 16, y: 18 },
      vibrancy: 'sidebar' as const,
      // 'active' keeps the vibrancy material stable when the window blurs;
      // 'followWindow' washes the sidebar out behind an unfocused window.
      visualEffectState: 'active' as const,
      backgroundColor: '#00000000',
      // A click on an inactive window also reaches the page, so one click
      // both activates the window and performs the clicked action.
      acceptFirstMouse: true,
    } : {}),
    webPreferences: {
      preload,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      backgroundThrottling: true,
      webviewTag: primary,
      ...(primary ? { autoplayPolicy: 'no-user-gesture-required' as const } : {}),
      devTools: true,
    },
  })
  window.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        parsed.username = ''
        parsed.password = ''
        void shell.openExternal(parsed.toString()).catch((error: unknown) => {
          console.warn('desktop main: openExternal failed', error instanceof Error ? error.name : typeof error)
        })
      }
    } catch (error: unknown) {
      console.warn('desktop main: ignored invalid external URL', error instanceof Error ? error.name : typeof error)
    }
    return { action: 'deny' }
  })
  if (process.platform === 'darwin' || process.platform === 'win32' || primary) {
    // Fullscreen hides native window controls; overlays drop their caption clearance.
    const sendFullscreen = (): void => {
      if (!window.isDestroyed()) window.webContents.send(DESKTOP_IPC.windowFullscreen, window.isFullScreen())
    }
    window.on('enter-full-screen', sendFullscreen)
    window.on('leave-full-screen', sendFullscreen)
    // Reloads and navigations re-register the preload listener; resend the
    // current state so a fullscreen reload does not fall back to windowed CSS.
    window.webContents.on('did-finish-load', sendFullscreen)
  }
  if (process.platform === 'linux' && primary) {
    const sendMaximized = (): void => {
      if (!window.isDestroyed()) window.webContents.send(DESKTOP_IPC.linuxMaximized, window.isMaximized())
    }
    window.on('maximize', sendMaximized)
    window.on('unmaximize', sendMaximized)
    window.webContents.on('did-finish-load', sendMaximized)
  }
  if (process.platform === 'win32' && primary) {
    const updateBackground = (): void => {
      if (!window.isDestroyed()) window.setBackgroundColor(chromeFallbackFill())
    }
    nativeTheme.on('updated', updateBackground)
    window.once('closed', () => { nativeTheme.removeListener('updated', updateBackground) })
  }
  if (process.platform === 'darwin') {
    // Deminiaturize reattaches the NSVisualEffectView material late
    // (electron/electron#25368), so a transparent window shows the desktop
    // through the sidebar until then. Paint an opaque base while minimized or
    // hidden so the deminiaturize animation and the reattachment gap show a
    // solid fill; restoring flips back, and the null -> 'sidebar' transition
    // forces the material to reattach.
    const applyBackdrop = (): void => {
      if (window.isDestroyed()) return
      if (window.isMinimized() || !window.isVisible()) {
        window.setVibrancy(null)
        window.setBackgroundColor(chromeFallbackFill())
      } else {
        window.setVibrancy('sidebar')
        window.setBackgroundColor('#00000000')
      }
    }
    window.on('minimize', applyBackdrop)
    window.on('hide', applyBackdrop)
    window.on('restore', applyBackdrop)
    window.on('show', applyBackdrop)
  }
  window.webContents.on('context-menu', (_event, { isEditable, selectionText, editFlags }) => {
    const items: MenuItemConstructorOptions[] = []
    if (isEditable) {
      items.push(
        { role: 'undo', enabled: editFlags.canUndo },
        { role: 'redo', enabled: editFlags.canRedo },
        { type: 'separator' },
        { role: 'cut', enabled: editFlags.canCut },
        { role: 'copy', enabled: editFlags.canCopy },
        { role: 'paste', enabled: editFlags.canPaste },
        { type: 'separator' },
        { role: 'selectAll', enabled: editFlags.canSelectAll },
      )
    } else if (selectionText.length > 0) {
      items.push({ role: 'copy', enabled: editFlags.canCopy })
    }
    // Empty accelerators suppress Electron's default shortcut labels for native roles.
    if (items.length > 0) {
      const messages = currentDesktopLocale().messages
      Menu.buildFromTemplate(items.map(item => ({
        ...item,
        ...(process.platform === 'win32' && item.role !== undefined && item.role in messages
          ? { label: messages[item.role as keyof typeof messages] } : {}),
        accelerator: '',
      }))).popup({ window })
    }
  })
  window.webContents.on('will-navigate', (event, url) => {
    let destination: URL
    try {
      destination = new URL(url)
    } catch (error: unknown) {
      event.preventDefault()
      console.warn('desktop main: blocked invalid navigation URL', error instanceof Error ? error.name : typeof error)
      return
    }
    const currentUrl = window.webContents.getURL()
    let currentOrigin: string | undefined
    if (currentUrl.length > 0) {
      try { currentOrigin = new URL(currentUrl).origin } catch { currentOrigin = undefined }
    }
    if (destination.protocol !== `${SCHEME}:`
      && !(destination.protocol === 'http:' && currentOrigin !== undefined && destination.origin === currentOrigin)) {
      event.preventDefault()
      if (destination.protocol === 'http:' || destination.protocol === 'https:') {
        destination.username = ''
        destination.password = ''
        void shell.openExternal(destination.toString()).catch((error: unknown) => {
          console.warn('desktop main: openExternal failed', error instanceof Error ? error.name : typeof error)
        })
      }
    }
  })
  window.webContents.on('will-frame-navigate', (event) => {
    if (!event.isMainFrame && !isAllowedSubframeUrl(event.url, window.webContents.getURL())) event.preventDefault()
  })
  return window
}

/** Bind memory-hygiene callbacks to one BrowserWindow instance. */
export function createMemoryHygieneForWindow(
  window: BrowserWindow,
  hibernateHost: (reason: DesktopHibernateReason) => Promise<void>,
  isBackgroundWorkActive: () => boolean,
): DesktopMemoryHygieneController {
  return new DesktopMemoryHygieneController({
    setBackgroundThrottling: (allowed) => {
      const contents: Partial<Pick<Electron.WebContents, 'setBackgroundThrottling'>> = window.webContents
      if (!window.isDestroyed() && typeof contents.setBackgroundThrottling === 'function') {
        contents.setBackgroundThrottling(allowed)
      }
    },
    clearCodeCaches: async (options) => {
      if (window.isDestroyed()) return
      const contents: Partial<Pick<Electron.WebContents, 'session'>> = window.webContents
      if (typeof contents.session?.clearCodeCaches === 'function') await contents.session.clearCodeCaches(options)
    },
    hibernateHost,
    isBackgroundWorkActive,
    isVisible: () => {
      const target: Partial<Pick<BrowserWindow, 'isVisible'>> = window
      return !window.isDestroyed() && (typeof target.isVisible === 'function' ? target.isVisible() : true)
    },
    isMinimized: () => {
      const target: Partial<Pick<BrowserWindow, 'isMinimized'>> = window
      return !window.isDestroyed() && (typeof target.isMinimized === 'function' ? target.isMinimized() : false)
    },
    isDestroyed: () => window.isDestroyed(),
  })
}

/** Hide the main window cleanly, leaving macOS fullscreen first to avoid an empty black space. */
export function hideMainWindow(window: BrowserWindow): void {
  if (process.platform === 'darwin' && window.isFullScreen()) {
    window.once('leave-full-screen', () => { if (!window.isDestroyed()) window.hide() })
    window.setFullScreen(false)
  } else {
    window.hide()
  }
}

/** Dependencies for Linux caption dismiss and tray-fallback window closing. */
export interface LinuxWindowDismissDeps {
  readonly isQuitting: () => boolean
  readonly isShellInstallerOwnsQuit: () => boolean
  readonly isSessionEnding: () => boolean
  readonly isRecoveryActive: () => boolean
  readonly isUpdateDialogOpen: () => boolean
  readonly focusUpdateDialog: () => void
  readonly linuxTrayEnabled: boolean
  readonly hasTray: () => boolean
  readonly ensureDesktopTray: () => void
  readonly getMainWindow: () => BrowserWindow | undefined
}

/** Coordinate Linux custom-caption minimize/maximize/dismiss with tray availability. */
export function createLinuxWindowDismissController(deps: LinuxWindowDismissDeps): {
  dismissLinuxWindow(window: BrowserWindow, businessClose: () => boolean): void
  bindLinuxClose(window: BrowserWindow, businessClose: () => boolean): void
  clearPendingClose(window: BrowserWindow): void
} {
  const pendingLinuxCloses = new WeakMap<BrowserWindow, symbol>()
  const linuxCloseAllowed = (businessClose: () => boolean): boolean =>
    deps.isQuitting() || deps.isShellInstallerOwnsQuit() || deps.isSessionEnding() || deps.isRecoveryActive() || businessClose()

  const dismissLinuxWindow = (window: BrowserWindow, businessClose: () => boolean): void => {
    if (linuxCloseAllowed(businessClose) || window.isDestroyed()) return
    if (deps.isUpdateDialogOpen()) { deps.focusUpdateDialog(); return }
    if (!deps.linuxTrayEnabled) { window.minimize(); return }
    if (pendingLinuxCloses.has(window)) return
    const request = Symbol()
    pendingLinuxCloses.set(window, request)
    void (async () => {
      if (!deps.hasTray() && await hasLinuxTrayHost()) {
        if (pendingLinuxCloses.get(window) !== request) return
        if (!linuxCloseAllowed(businessClose) && !window.isDestroyed()) deps.ensureDesktopTray()
      }
      const registered = deps.hasTray() && await hasLinuxTrayItem()
      if (pendingLinuxCloses.get(window) !== request) return
      pendingLinuxCloses.delete(window)
      if (linuxCloseAllowed(businessClose) || window.isDestroyed()) return
      if (deps.isUpdateDialogOpen()) { deps.focusUpdateDialog(); return }
      if (registered) window.hide()
      else window.minimize()
    })()
  }

  const bindLinuxClose = (window: BrowserWindow, businessClose: () => boolean): void => {
    window.on('close', (event) => {
      if (linuxCloseAllowed(businessClose)) return
      event.preventDefault()
      if (deps.isUpdateDialogOpen()) { deps.focusUpdateDialog(); return }
      app.quit()
    })
    const caption = (event: Electron.IpcMainEvent, action: unknown): void => {
      if (linuxCloseAllowed(businessClose) || window.isDestroyed() || event.sender !== window.webContents
        || event.senderFrame !== window.webContents.mainFrame) return
      if (action === 'maximize' && window === deps.getMainWindow()) {
        if (window.isMaximized()) window.unmaximize()
        else window.maximize()
        return
      }
      if (action === 'minimize') { window.minimize(); return }
      if (action === 'dismiss') dismissLinuxWindow(window, businessClose)
    }
    ipcMain.on(DESKTOP_IPC.linuxCaption, caption)
    window.once('closed', () => { ipcMain.removeListener(DESKTOP_IPC.linuxCaption, caption) })
  }

  return {
    dismissLinuxWindow,
    bindLinuxClose,
    clearPendingClose(window: BrowserWindow): void {
      pendingLinuxCloses.delete(window)
    },
  }
}

/** Collaborators for wiring lifecycle, close, session-end, texture, and crash events onto the primary window. */
export interface BindPrimaryWindowDeps {
  readonly memoryHygiene: DesktopMemoryHygieneController
  readonly browserGuests: DesktopBrowserGuests
  readonly shortcuts: ReturnType<typeof installDesktopShortcuts>
  readonly linuxWindowDismiss: { bindLinuxClose(window: BrowserWindow, businessClose: () => boolean): void }
  readonly backgroundNotice: DesktopBackgroundNotice | undefined
  readonly rendererConsole: RendererConsoleTail
  readonly isQuitting: () => boolean
  readonly isShellInstallerOwnsQuit: () => boolean
  readonly isSessionEnding: () => boolean
  readonly setSessionEnding: (value: boolean) => void
  readonly isUpdateDialogOpen: () => boolean
  readonly focusUpdateDialog: () => void
  readonly onFocusAutomaticCheck: () => void
  readonly onClosed: (window: BrowserWindow, memoryHygiene: DesktopMemoryHygieneController) => void
  readonly resetTextures: (context: string) => void
  readonly clearNavigation: () => void
  readonly reportFatal: (error: unknown, source: CrashReportSource) => void
}

/** Attach close, session-end, memory-hygiene, console, navigation, and renderer-crash handlers to the main window. */
export function bindPrimaryWindowLifecycle(window: BrowserWindow, deps: BindPrimaryWindowDeps): void {
  window.on('minimize', () => { if (!deps.isQuitting()) deps.memoryHygiene.onHiddenOrMinimized() })
  window.on('hide', () => { if (!deps.isQuitting()) deps.memoryHygiene.onHiddenOrMinimized() })
  window.on('restore', () => { deps.memoryHygiene.onRestoredOrShown() })
  window.on('show', () => { deps.memoryHygiene.onRestoredOrShown() })
  deps.browserGuests.bind(window, (guest, name) => deps.shortcuts.attachGuest(window, guest, name))
  deps.shortcuts.attach(window)
  window.on('focus', deps.onFocusAutomaticCheck)
  // Linux separates the caption button from compositor close requests.
  if (process.platform === 'linux') deps.linuxWindowDismiss.bindLinuxClose(window, () => false)
  else window.on('close', (event) => {
    if (deps.isQuitting() || deps.isShellInstallerOwnsQuit() || deps.isSessionEnding()) return
    event.preventDefault()
    if (deps.isUpdateDialogOpen()) { deps.focusUpdateDialog(); return }
    const hide = (): void => {
      if (!deps.isQuitting() && !deps.isShellInstallerOwnsQuit() && !deps.isSessionEnding() && !window.isDestroyed()) {
        hideMainWindow(window)
      }
    }
    if (deps.backgroundNotice === undefined) hide()
    else deps.backgroundNotice.close(hide)
  })
  if (process.platform === 'win32') {
    // Shutdown, restart, and log-off must not wait on a confirmation. query-session-end is only a
    // question that another application can veto without any follow-up message, so it does not count.
    window.on('session-end', () => { deps.setSessionEnding(true) })
  } else {
    // The macOS power-off notification arrives before the terminate request; a cancelled shutdown
    // leaves the process running, and user attention on the window shows the session continues.
    window.on('focus', () => { deps.setSessionEnding(false) })
    window.on('show', () => { deps.setSessionEnding(false) })
  }
  window.on('closed', () => { deps.onClosed(window, deps.memoryHygiene) })
  window.webContents.on('console-message', (details) => {
    if (details.level !== 'error') return
    deps.rendererConsole.push(`${details.sourceId}:${String(details.lineNumber)} ${details.message}`)
  })
  window.webContents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
    if (isMainFrame && code !== -3 && !deps.isQuitting() && !window.isDestroyed()) {
      deps.reportFatal(new Error(`Desktop page failed to load: ${url} (${String(code)}: ${description})`), 'renderer')
    }
  })
  window.webContents.on('preload-error', (_event, _path, error) => {
    if (!deps.isQuitting() && !window.isDestroyed()) deps.reportFatal(error, 'renderer')
  })
  // Only a committed cross-document navigation replaces the document; cancelled, intercepted, and same-document
  // navigations keep its textures.
  window.webContents.on('did-navigate', () => { deps.resetTextures('Shared texture cleanup after navigation failed') })
  window.webContents.on('render-process-gone', (_event, details) => {
    deps.resetTextures('Shared texture cleanup failed')
    deps.clearNavigation()
    if (!deps.isQuitting() && !window.isDestroyed() && details.reason !== 'clean-exit') {
      deps.reportFatal(new Error(`Desktop renderer exited: ${details.reason}`), 'renderer')
    }
  })
}
