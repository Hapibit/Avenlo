/** Application menu, Windows/Linux popup menus, tray, background notice, and quit confirmation for Electron main. */

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  app,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  type BrowserWindow,
  type MenuItemConstructorOptions,
} from 'electron'
import { DesktopBackgroundNotice } from './background-notice.ts'
import type { DesktopCommandManager } from './command-management.ts'
import { relaunchArguments } from './fatal-recovery.ts'
import type { DesktopQuitInspection } from './host-process.ts'
import { assertDesktopSender, DESKTOP_IPC, SCHEME } from './ipc.ts'
import type { installDesktopShortcuts } from './keyboard.ts'
import { hasLinuxTrayHost } from './linux-tray.ts'
import type { DesktopLocale, DesktopMessages } from './locale.ts'
import { createDesktopLoginItemController } from './login-item.ts'
import type { DesktopPetBroker } from './pet-desktop.ts'
import { DesktopQuitConfirmation } from './quit-confirmation.ts'
import { DesktopTray } from './tray.ts'
import type { UpdateDialogOptions } from './update-dialog.ts'

/** Dependencies for building and refreshing Electron application menus, tray, and quit confirmation. */
export interface MainShellChromeOptions {
  readonly development: boolean
  readonly currentDesktopLocale: () => DesktopLocale
  readonly shortcuts: ReturnType<typeof installDesktopShortcuts>
  readonly commandManager: DesktopCommandManager
  readonly pet: DesktopPetBroker
  readonly isEnteredWorkspace: () => boolean
  readonly isMandatory: () => boolean
  readonly isQuitting: () => boolean
  readonly showAbout: () => Promise<void>
  readonly openUpdatePrompt: (manual?: boolean) => Promise<void>
  readonly hasUpdateSource?: () => boolean
  readonly quitWithoutConfirmation: () => void
  readonly focusPrimaryWindow: (secondLaunch?: boolean) => void
  readonly getMainWindow: () => BrowserWindow | undefined
  readonly getDialogWindow: () => BrowserWindow | undefined
  readonly inspectQuit: () => Promise<DesktopQuitInspection> | undefined
  readonly ordinaryMessageBox: (options: UpdateDialogOptions, parent?: BrowserWindow) => Promise<Electron.MessageBoxReturnValue>
  readonly focusUpdateDialog: () => void
  readonly linuxTrayEnabled: boolean
}

/** Handles for shell menus, tray icon, background-close notice, and quit confirmation. */
export interface MainShellChrome {
  readonly refreshApplicationMenu: () => void
  readonly createDesktopTray: () => void
  readonly hasTray: () => boolean
  readonly relabelTray: () => void
  readonly disposeTray: () => void
  readonly backgroundNotice: DesktopBackgroundNotice | undefined
  readonly quitConfirmation: DesktopQuitConfirmation
}

/**
 * Whether this Electron process has a packaged update source enabled (default on unless `AVENLO_DESKTOP_AUTO_UPDATE=0`).
 * @returns true when `AVENLO_DESKTOP_AUTO_UPDATE` is not `'0'`, the app is packaged, and `app-update.yml` exists.
 */
export function hasPackagedUpdateSource(): boolean {
  return process.env.AVENLO_DESKTOP_AUTO_UPDATE !== '0'
    && app.isPackaged
    && existsSync(join(process.resourcesPath, 'app-update.yml'))
}

/** Initialize Electron About panel, application menu, Windows/Linux popup menu & appearance IPC, tray, and quit confirmation. */
export async function createMainShellChrome(options: MainShellChromeOptions): Promise<MainShellChrome> {
  const hasUpdateSource = options.hasUpdateSource ?? hasPackagedUpdateSource
  const applicationIconPath = options.development
    ? join(app.getAppPath(), 'resources', 'icon-windows.png')
    : join(process.resourcesPath, 'icon.png')
  app.setAboutPanelOptions({
    applicationName: 'Avenlo',
    applicationVersion: app.getVersion(),
    // The release has no separate build number; omit Electron's bundle version.
    version: '',
    copyright: '',
    iconPath: applicationIconPath,
  })
  // A custom application menu replaces Electron's default menu, so macOS needs
  // its standard menus and application hide commands declared explicitly.
  // Keep app.name stable: Electron derives its default userData directory from it.
  const darwin = process.platform === 'darwin'
  // A copy of Electron 44's macOS Edit menu that binds Paste and Match Style to Shift+Command+V
  // (#7782) and keeps Electron's Option+Shift+Command+V as a hidden alias.
  const macEditMenu = (messages: DesktopMessages): MenuItemConstructorOptions => ({
    role: 'editMenu',
    submenu: [
      { role: 'undo' },
      { role: 'redo' },
      { type: 'separator' },
      { role: 'cut' },
      { role: 'copy' },
      { role: 'paste' },
      { role: 'pasteAndMatchStyle', accelerator: 'Shift+Command+V' },
      { role: 'pasteAndMatchStyle', accelerator: 'Option+Shift+Command+V', visible: false, acceleratorWorksWhenHidden: true },
      { role: 'delete' },
      { role: 'selectAll' },
      { type: 'separator' },
      {
        label: messages.substitutionsMenu,
        submenu: [
          { role: 'showSubstitutions' },
          { type: 'separator' },
          { role: 'toggleSmartQuotes' },
          { role: 'toggleSmartDashes' },
          { role: 'toggleTextReplacement' },
        ],
      },
      { label: messages.speechMenu, submenu: [{ role: 'startSpeaking' }, { role: 'stopSpeaking' }] },
    ],
  })
  const platformMenus = (): MenuItemConstructorOptions[] => darwin
    ? [options.shortcuts.fileMenu(options.currentDesktopLocale().messages), macEditMenu(options.currentDesktopLocale().messages), { role: 'windowMenu' }]
    : [{ role: 'editMenu' }]
  const hideCommands = (): MenuItemConstructorOptions[] => darwin
    ? [
      { role: 'hide', label: options.currentDesktopLocale().messages.hideApplication },
      { role: 'hideOthers', label: options.currentDesktopLocale().messages.hideOtherApplications },
      { role: 'unhide', label: options.currentDesktopLocale().messages.showAllApplications },
      { type: 'separator' },
    ]
    : []
  const quitMenuItem = (): MenuItemConstructorOptions => {
    const { messages } = options.currentDesktopLocale()
    switch (process.platform) {
      case 'linux': return { role: 'quit', label: messages.quitApplication, accelerator: 'Ctrl+Q' }
      case 'darwin': return { role: 'quit', label: messages.quitApplication }
      case 'win32': return { role: 'quit', label: messages.exitApplication }
      default: return { role: 'quit' }
    }
  }
  const applicationItems = (): MenuItemConstructorOptions[] => {
    const maintenanceItems: MenuItemConstructorOptions[] = [
      ...(hasUpdateSource()
        ? [{ label: options.currentDesktopLocale().messages.checkUpdatesMenu, click: () => { void options.openUpdatePrompt(true) } }]
        : []),
      ...process.platform === 'darwin' || process.platform === 'win32'
        || (process.platform === 'linux' && app.isPackaged && process.env.APPIMAGE && process.getuid?.() !== 0)
        ? [{ label: options.currentDesktopLocale().messages.cliCommandMenu, click: () => { void options.commandManager.show() } }] : [],
    ]
    return [
      process.platform === 'win32' || process.platform === 'linux'
        ? {
          label: options.currentDesktopLocale().messages.aboutMenu,
          click: () => { void options.showAbout().catch((error: unknown) => { console.error(error) }) },
        }
        : { label: options.currentDesktopLocale().messages.aboutMenu, role: 'about' },
      { type: 'separator' },
      options.shortcuts.settingsMenuItem(
        options.currentDesktopLocale().messages.settingsMenu,
        options.isEnteredWorkspace() && !options.isMandatory(),
        () => { options.focusPrimaryWindow() },
      ),
      ...(maintenanceItems.length > 0 ? [{ type: 'separator' as const }, ...maintenanceItems] : []),
      { type: 'separator' },
      ...options.development ? [
        { label: options.currentDesktopLocale().messages.reloadPageMenu, role: 'reload' as const },
        {
          label: options.currentDesktopLocale().messages.restartAppHostMenu,
          click: () => {
            if (options.isQuitting()) return
            app.relaunch({ args: relaunchArguments(process.argv) })
            options.quitWithoutConfirmation()
          },
        },
      ] : [],
      { role: 'toggleDevTools', label: options.currentDesktopLocale().messages.toggleDevToolsMenu },
      { type: 'separator' },
      ...hideCommands(),
      quitMenuItem(),
    ]
  }
  const devToolsF12Shortcut: MenuItemConstructorOptions = { role: 'toggleDevTools', visible: false, accelerator: 'F12' }
  const windowsDevToolsShortcuts: MenuItemConstructorOptions[] = [
    { role: 'toggleDevTools', visible: false },
    devToolsF12Shortcut,
  ]

  let tray: DesktopTray | undefined
  const refreshApplicationMenu = (): void => {
    const items = (): MenuItemConstructorOptions[] => {
      if (process.platform === 'win32') return windowsDevToolsShortcuts
      // The hidden Quit menu item registers Ctrl+Q for the custom Linux caption.
      if (process.platform === 'linux') return [...windowsDevToolsShortcuts, { ...quitMenuItem(), visible: false }]
      return [{
        label: darwin ? app.name : options.currentDesktopLocale().messages.application,
        submenu: [...applicationItems(), devToolsF12Shortcut],
      }, ...platformMenus()]
    }
    Menu.setApplicationMenu(Menu.buildFromTemplate(items()))
    tray?.relabel()
  }
  refreshApplicationMenu()

  const loginItem = createDesktopLoginItemController({ app, platform: process.platform })
  const trayIconPath = options.development
    ? join(app.getAppPath(), 'resources', 'tray-windows.ico')
    : join(process.resourcesPath, 'tray.ico')
  const createDesktopTray = (): void => {
    // The tray is the way back to a hidden window; without it, relaunching the application still focuses it.
    try {
      tray = new DesktopTray({
        iconPath: process.platform === 'linux' ? applicationIconPath : trayIconPath,
        locale: options.currentDesktopLocale,
        open: () => { options.focusPrimaryWindow() },
        quit: () => { app.quit() },
        ...(process.platform === 'win32' ? {
          togglePet: () => { if (!options.pet.toggleVisibility()) options.focusPrimaryWindow() },
          isPetVisible: () => options.pet.isVisible(),
          loginItem,
        } : {}),
      })
    } catch (error) { console.warn('desktop tray: unavailable', error) }
  }
  if (process.platform === 'win32' || (process.platform === 'linux' && options.linuxTrayEnabled && await hasLinuxTrayHost())) {
    createDesktopTray()
  }

  const backgroundNotice = process.platform === 'win32'
    ? new DesktopBackgroundNotice({
      markerPath: join(app.getPath('userData'), 'background-close-confirmed'),
      locale: options.currentDesktopLocale,
      show: options.ordinaryMessageBox,
      focus: options.focusUpdateDialog,
    })
    : undefined

  const quitConfirmation = new DesktopQuitConfirmation({
    locale: options.currentDesktopLocale,
    inspect: options.inspectQuit,
    show: (dialogOptions) => {
      const owner = process.platform === 'linux' ? options.getDialogWindow() : undefined
      if (owner && !owner.isDestroyed() && owner.isVisible() && !owner.isMinimized()) {
        return dialog.showMessageBox(owner, dialogOptions)
      }
      return dialog.showMessageBox(dialogOptions)
    },
    // macOS raises the open alert with the application; Electron exposes no handle to the Windows task
    // dialog, so a repeated request there only joins the open decision.
    focus: () => { if (process.platform === 'darwin') app.focus({ steal: true }) },
    // The task dialog draws its main icon at the system icon size; the multi-size ICO yields that
    // size directly, where the 1024 px PNG would be scaled down by GDI.
    ...(process.platform === 'win32' ? { icon: nativeImage.createFromPath(trayIconPath) } : {}),
    // Resize before GTK draws its 48 px message icon to avoid bilinear scaling from the full PNG.
    ...(process.platform === 'linux' ? { icon: nativeImage.createFromPath(applicationIconPath).resize({ width: 48, height: 48 }) } : {}),
  })

  if (process.platform === 'win32' || process.platform === 'linux') {
    ipcMain.handle(DESKTOP_IPC.windowsMenu, (event, name: unknown, x: unknown, y: unknown) => {
      assertDesktopSender(event, ['app'])
      const window = options.getMainWindow()
      if (window === undefined || event.sender !== window.webContents
        || event.senderFrame !== window.webContents.mainFrame) throw new Error('desktop menu: rejected sender')
      if ((name !== 'application' && name !== 'edit' && !(name === 'terminal' && process.platform === 'linux'))
        || typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)
        || x < 0 || y < 0 || x > 100_000 || y > 100_000) throw new Error('desktop menu: invalid popup request')
      // Editor-owned history listens to key events rather than Chromium's native undo stack.
      const editItem = (label: string, keyCode: string, modifiers: Array<'control'>, accelerator?: string): MenuItemConstructorOptions => ({
        label,
        ...(accelerator === undefined ? {} : { accelerator }),
        click: () => {
          options.shortcuts.sendEditingKey(keyCode, modifiers)
        },
      })
      const { messages } = options.currentDesktopLocale()
      let items: MenuItemConstructorOptions[]
      if (name === 'application') items = applicationItems()
      else if (name === 'terminal') {
        // Synthetic editing keys can send control characters to the foreground process.
        items = [
          { role: 'copy', label: messages.copy },
          { role: 'paste', label: messages.paste },
          { label: messages.selectAll, click: () => { window.webContents.send(DESKTOP_IPC.terminalSelectAll) } },
        ]
      } else items = [
        editItem(messages.undo, 'Z', ['control'], 'Ctrl+Z'),
        editItem(messages.redo, 'Y', ['control'], 'Ctrl+Y'),
        { type: 'separator' },
        editItem(messages.cut, 'X', ['control'], 'Ctrl+X'),
        process.platform === 'linux'
          ? { role: 'copy', label: messages.copy, accelerator: 'Ctrl+C' }
          : editItem(messages.copy, 'C', ['control'], 'Ctrl+C'),
        editItem(messages.paste, 'V', ['control'], 'Ctrl+V'),
        editItem(messages.delete, 'Delete', []),
        { type: 'separator' },
        editItem(messages.selectAll, 'A', ['control'], 'Ctrl+A'),
      ]
      const zoom = window.webContents.getZoomFactor()
      return new Promise<void>((resolve) => {
        Menu.buildFromTemplate(items).popup({ window, x: Math.round(x * zoom), y: Math.round(y * zoom), callback: resolve })
      })
    })
  }
  if (process.platform === 'win32') {
    ipcMain.on(DESKTOP_IPC.windowsAppearance, (event, color: unknown, symbolColor: unknown) => {
      const window = options.getMainWindow()
      if (window === undefined || event.sender !== window.webContents
        || event.senderFrame !== window.webContents.mainFrame) return
      if (!event.senderFrame.url.startsWith(`${SCHEME}://app/`)) return
      // Document lang starts as English before Host locale bootstrap; only localeChanged owns shell language.
      // Empty colors precede client stylesheet installation; only CSS color values cross IPC.
      const validColor = (value: unknown): value is string => typeof value === 'string'
        && /^(?:#[\da-f]{3,8}|rgba?\([\d.,%\s]+\))$/iu.test(value)
      if (validColor(color) && validColor(symbolColor)) window.setTitleBarOverlay({ color, symbolColor })
    })
  }

  return {
    refreshApplicationMenu,
    createDesktopTray,
    hasTray: () => tray !== undefined,
    relabelTray: () => { tray?.relabel() },
    disposeTray: () => { tray?.dispose() },
    backgroundNotice,
    quitConfirmation,
  }
}
