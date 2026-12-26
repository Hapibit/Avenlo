/** Main-process IPC handler registration and WebSocket header rewriting for the Electron shell. */

import type { DesktopChannelChangeResult, DesktopChannelState } from '@deepseek-ai/dsh-client-ui-settings-general/types'
import {
  app,
  ipcMain,
  nativeTheme,
  session,
  type BrowserWindow,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
} from 'electron'
import type { DesktopBrowserGuests } from './browser-guests.ts'
import type { CrashReportSource } from './crash-report.ts'
import { readDeviceInfo } from './device-info.ts'
import { installFileActions } from './file-actions.ts'
import {
  assertDesktopSender,
  DESKTOP_IPC,
  PET_DOCUMENT_URL,
  SCHEME,
  syncPetWindowLocale,
  type DesktopPetLocaleId,
  type DesktopUpdatePresentation,
} from './ipc.ts'
import { resolveDesktopStartupLocale, type DesktopLocale } from './locale.ts'
import { writeDesktopLocaleCache } from './locale-cache.ts'
import { rewriteWebSocketHeaders } from './main-helpers.ts'
import type { WebRtcStreamViewport } from './microphone-permissions.ts'
import { PET_IPC } from './pet-desktop.ts'
import { PLATFORM_IPC, platformBounds, type DesktopPlatformView } from './platform-view.ts'
import type { createDesktopSharedTextures } from './shared-texture/main.ts'
import type { DesktopWelcomeBackend } from './welcome-backend.ts'

/** Collaborators required to register main-process IPC handlers and session request hooks. */
export interface MainIpcHandlersDeps {
  readonly applicationUrl: string
  readonly systemLanguages: readonly string[]
  readonly getMainWindow: () => BrowserWindow | undefined
  readonly assertProductSender: (event: IpcMainInvokeEvent) => BrowserWindow
  readonly getStartup: () => Promise<void> | undefined
  readonly hasBackendHost: () => boolean
  readonly getHostUrl: () => string | undefined
  readonly getHostCookie: () => string | undefined
  readonly getInjections: () => readonly unknown[]
  readonly reportFatal: (error: unknown, source: CrashReportSource) => void
  readonly browserGuests: DesktopBrowserGuests
  readonly platformView: DesktopPlatformView
  readonly textures: ReturnType<typeof createDesktopSharedTextures>
  readonly getWelcomeBackend: () => DesktopWelcomeBackend | undefined
  readonly readWelcomeState: () => Promise<{ hasApiKey: boolean }>
  readonly getLocale: () => DesktopLocale
  readonly applyLocale: (next: DesktopLocale) => void
  readonly petLocale: () => DesktopPetLocaleId
  readonly getChannelState: () => DesktopChannelState | undefined
  readonly changeChannel: (channel: unknown, unlock: boolean) => Promise<DesktopChannelChangeResult>
  readonly getUpdatePresentation: () => DesktopUpdatePresentation
  readonly getBoundDisplayMediaViewport: () => WebRtcStreamViewport | undefined
  readonly openUpdatePrompt: () => Promise<void>
}

/** Register all product, Platform, locale, update, onboarding, and shared-texture IPC handlers. */
export function registerMainIpcHandlers(deps: MainIpcHandlersDeps): void {
  ipcMain.handle(DESKTOP_IPC.boot, async (event) => {
    assertDesktopSender(event, ['app'])
    await deps.getStartup()
    const hostUrl = deps.getHostUrl()
    if (!deps.hasBackendHost() || hostUrl === undefined) throw new Error('Desktop Host is unavailable')
    return { injections: deps.getInjections(), streamBaseUrl: new URL(hostUrl).origin }
  })

  ipcMain.handle(DESKTOP_IPC.bootFailed, (event, message: unknown) => {
    assertDesktopSender(event, ['app'])
    if (event.sender !== deps.getMainWindow()?.webContents || event.senderFrame !== event.sender.mainFrame) {
      throw new Error('dsh desktop: rejected startup failure from a non-primary frame')
    }
    if (typeof message !== 'string') throw new Error('dsh desktop: startup failure must be text')
    deps.reportFatal(new Error(message), 'web-boot')
  })

  ipcMain.handle(DESKTOP_IPC.browserAcquire, (event, workspace: unknown) => {
    deps.assertProductSender(event)
    return deps.browserGuests.acquire(event.sender, workspace)
  })
  ipcMain.handle(DESKTOP_IPC.browserRelease, (event, lease: unknown) => {
    deps.assertProductSender(event)
    return deps.browserGuests.release(event.sender, lease)
  })

  session.defaultSession.webRequest.onBeforeSendHeaders({ urls: ['ws://*/*', 'wss://*/*'] }, (details, callback) => {
    const activeHostUrl = deps.hasBackendHost() ? deps.getHostUrl() : undefined
    const activeHostCookie = deps.hasBackendHost() ? deps.getHostCookie() : undefined
    rewriteWebSocketHeaders(details, callback, deps.getMainWindow()?.webContents, activeHostUrl, activeHostCookie)
  })

  const assertMainApplication = (event: IpcMainInvokeEvent): BrowserWindow => {
    const owner = deps.getMainWindow()
    if (owner === undefined || event.sender !== owner.webContents || event.senderFrame !== owner.webContents.mainFrame
      || !event.senderFrame.url.startsWith('dsh-app://app/')) throw new Error('Rejected Platform command')
    return owner
  }
  installFileActions(assertMainApplication, deps.getHostUrl)

  ipcMain.on(PLATFORM_IPC.bootstrap, (event) => {
    try { event.returnValue = deps.platformView.bootstrap(event) }
    catch { event.returnValue = null }
  })
  ipcMain.handle(PLATFORM_IPC.open, (event, page: unknown, bounds: unknown) => {
    const owner = assertMainApplication(event)
    if (page !== 'usage' && page !== 'top-up') throw new Error('Invalid Platform page')
    return deps.platformView.open(owner, page, platformBounds(bounds))
  })
  ipcMain.handle(PLATFORM_IPC.bounds, (event, bounds: unknown) => {
    assertMainApplication(event)
    deps.platformView.setBounds(platformBounds(bounds))
  })
  ipcMain.handle(PLATFORM_IPC.close, (event) => {
    assertMainApplication(event)
    deps.platformView.close()
  })

  // Only the main window may synchronize its palette with the native material.
  ipcMain.on(DESKTOP_IPC.nativeThemeSet, (event, source: unknown) => {
    const window = deps.getMainWindow()
    if (window === undefined || event.sender !== window.webContents
      || event.senderFrame !== window.webContents.mainFrame
      || !event.senderFrame.url.startsWith(`${SCHEME}://app/`)) return
    if (source !== 'light' && source !== 'dark' && source !== 'system') return
    nativeTheme.themeSource = source
  })

  ipcMain.handle(DESKTOP_IPC.localeBootstrap, async (event) => {
    const window = deps.getMainWindow()
    if (event.sender !== window?.webContents || event.senderFrame !== window.webContents.mainFrame
      || new URL(event.senderFrame.url).origin !== new URL(deps.applicationUrl).origin) {
      throw new Error('desktop welcome: rejected locale request from an unowned frame')
    }
    const welcomeBackend = deps.getWelcomeBackend()
    if (welcomeBackend === undefined) throw new Error('desktop welcome: backend unavailable')
    return { languages: deps.systemLanguages, preference: await welcomeBackend.readLocalePreference() }
  })

  ipcMain.on(DESKTOP_IPC.localeChanged, (event, next: unknown) => {
    const window = deps.getMainWindow()
    if (window === undefined || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame
      || typeof next !== 'string') return
    const current = resolveDesktopStartupLocale(next, deps.systemLanguages)
    writeDesktopLocaleCache(app.getPath('userData'), current.id)
    if (current.id === deps.getLocale().id) return
    deps.applyLocale(current)
  })

  ipcMain.on(DESKTOP_IPC.petLocaleSync, (event) => {
    if (event.senderFrame !== null && !event.sender.isDestroyed() && event.senderFrame === event.sender.mainFrame
      && event.senderFrame.url === PET_DOCUMENT_URL) {
      syncPetWindowLocale(event.sender, PET_IPC.message, deps.petLocale())
    }
  })
  app.on('browser-window-created', (_event, win) => {
    win.webContents.on('did-finish-load', () => {
      if (!win.isDestroyed()) syncPetWindowLocale(win.webContents, PET_IPC.message, deps.petLocale())
    })
  })

  ipcMain.handle(DESKTOP_IPC.updatesChannelGet, (event) => {
    deps.assertProductSender(event)
    return deps.getChannelState()
  })
  ipcMain.handle(DESKTOP_IPC.updatesChannelSet, (event, channel: unknown) => {
    deps.assertProductSender(event)
    return deps.changeChannel(channel, false)
  })
  ipcMain.handle(DESKTOP_IPC.updatesChannelUnlock, (event) => {
    deps.assertProductSender(event)
    return deps.changeChannel('nightly', true)
  })
  ipcMain.handle(DESKTOP_IPC.updatesStatus, (event) => {
    deps.assertProductSender(event)
    return deps.getUpdatePresentation()
  })
  ipcMain.handle(DESKTOP_IPC.deviceInfo, (event) => {
    deps.assertProductSender(event)
    return readDeviceInfo()
  })
  ipcMain.handle(DESKTOP_IPC.displayMediaViewport, (event) => {
    deps.assertProductSender(event)
    return deps.getBoundDisplayMediaViewport() ?? null
  })
  ipcMain.handle(DESKTOP_IPC.onboardingApiKey, async (event) => {
    deps.assertProductSender(event)
    return (await deps.readWelcomeState()).hasApiKey
  })

  const fromProductDocument = (event: IpcMainEvent): boolean => {
    const window = deps.getMainWindow()
    return window !== undefined && !window.isDestroyed() && event.sender === window.webContents
      && event.senderFrame === window.webContents.mainFrame && event.senderFrame.url.startsWith(`${SCHEME}://app/`)
  }
  ipcMain.on(DESKTOP_IPC.onboardingActive, (event, active: unknown) => {
    const window = deps.getMainWindow()
    if (window === undefined || !fromProductDocument(event) || typeof active !== 'boolean') return
    window.setMinimumSize(active ? 960 : 520, 600)
    if (active) {
      const { width, height } = window.getBounds()
      if (width < 960) window.setSize(960, height)
    }
  })
  ipcMain.on(DESKTOP_IPC.sharedTextureImported, (event, id: unknown, result: unknown) => {
    if (fromProductDocument(event) && typeof id === 'number') deps.textures.rendererImported(id, result)
  })
  ipcMain.on(DESKTOP_IPC.sharedTextureReleased, (event, id: unknown) => {
    if (fromProductDocument(event) && typeof id === 'number') deps.textures.rendererReleased(id)
  })
  ipcMain.handle(DESKTOP_IPC.updatesOpen, async (event) => {
    deps.assertProductSender(event)
    await deps.openUpdatePrompt()
  })
}
