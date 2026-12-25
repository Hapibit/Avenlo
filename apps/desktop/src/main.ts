import type { ProductEventMap, ProductEvent } from '@deepseek-ai/dsh-client-product-analytics/types'
import { WINDOWS_TITLEBAR_HEIGHT } from './windows-layout.ts'
/** Electron shell: desktop project ownership, custom protocol, windows, and lifecycle. */

import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, powerMonitor, nativeTheme, net, protocol, session, shell,
  type IpcMainInvokeEvent, type MenuItemConstructorOptions,
} from 'electron'
import { resolveDesktopPaths } from './paths.ts'
import { DesktopProjectManager } from './project-manager.ts'
import { DesktopHostFatalError, DesktopHostProcess, DesktopHostUncleanExitError } from './host-process.ts'
import { DesktopPlatformView, PLATFORM_IPC, platformBounds } from './platform-view.ts'
import { installDesktopDirectoryPicker } from './directory-picker.ts'
import { installDisplayMediaPermissions, installMicrophonePermissions, type WebRtcStreamViewport } from './microphone-permissions.ts'
import { installSkydiveWindow } from './skydive-window.ts'
import { DesktopBackendController } from './backend-controller.ts'
import { DESKTOP_IPC, PET_DOCUMENT_URL, SCHEME, assertDesktopSender, isOwnedMainFrame, syncPetWindowLocale, syncPetWindowsLocale, type DesktopPetLocaleId, type DesktopUpdateState } from './ipc.ts'
import { readDeviceInfo } from './device-info.ts'
import { desktopUpdateReadyConfirmation, formatDesktopMessage, resolveDesktopLocale, resolveDesktopStartupLocale } from './locale.ts'
import { claimDesktopSingleInstance } from './single-instance.ts'
import { desktopUpdateChannel } from './update-channel.ts'
import { DesktopUpdateCoordinator } from './update-coordinator.ts'
import { DesktopCommandManager } from './command-management.ts'
import { authenticateWebHost } from './web-document.ts'
import { DesktopFatalRecovery } from './fatal-recovery.ts'
import { pruneCrashReports, RendererConsoleTail, writeCrashReport, type CrashReportSource } from './crash-report.ts'
import { connectDesktopWelcome, type DesktopWelcomeBackend } from './welcome-backend.ts'
import { DesktopUpdateJournal } from './update-journal.ts'
import { DesktopUpdatePreparationError } from './update-error.ts'
import { DesktopUpdateSchedule, resolveDesktopUpdateScheduleConfig } from './update-schedule.ts'
import { desktopUpdateErrorSummary, presentDesktopUpdate } from './update-presentation.ts'
import { desktopErrorState } from './startup-error.ts'
import { readDesktopLoginShellEnvironment, resolveDesktopLoginShellConfig } from './login-shell-environment.ts'
import { DesktopMandatoryUpdatePolicy, resolveDesktopPolicyConfig, type DesktopPolicyState } from './mandatory-update-policy.ts'
import { desktopClientMetadata, desktopClientVersion } from './client-metadata.ts'
import { DesktopMandatoryUpdateWindow } from './mandatory-update-window.ts'
import { DesktopPolicyTestAuth } from './policy-test-auth.ts'
import { readDesktopSettings } from './settings.ts'
import { DesktopUpdateDialog, type UpdateDialogOptions } from './update-dialog.ts'
import { readDesktopRuntime } from './runtime-tree.ts'
import { DesktopBrowserGuests } from './browser-guests.ts'
import { installDesktopShortcuts } from './keyboard.ts'
import { DesktopUpdateOverlays } from './update-overlay.ts'
import { DesktopQuitConfirmation } from './quit-confirmation.ts'
import { createDesktopLoginItemController } from './login-item.ts'
import { DesktopTray } from './tray.ts'
import { installDesktopPet, PET_IPC } from './pet-desktop.ts'
import {
  buildEditMenuItems,
  createVoiceHotkeyController,
  developmentHostInspectPort,
  developmentPrimaryRuntime,
  isAllowedSubframeUrl,
  resolveProtocolRequest,
  resolveRuntimeResources,
  rewriteWebSocketHeaders,
  sendHibernateRpc,
} from './main-helpers.ts'
import {
  createGhostSpotlight,
  createObservationCoDriveBridge,
  shouldPetBeSkydivePassive,
  type ObservationCoDriveBridge,
} from './ghost-spotlight.ts'
import { createWmInputLease } from './wm-input-lease.ts'
import { createStartupTimer, runConcurrentStartupChecks } from './startup-bootstrap.ts'
import { DesktopMemoryHygieneController, type DesktopHibernateReason } from './memory-hygiene.ts'

let pendingPrimaryFocus = false
let focusPrimaryWindow = (): void => { pendingPrimaryFocus = true }
let dismissPetForRecovery = (): void => {}
let stopForRecovery = async (): Promise<void> => {}
let shuttingDown = false
/**
 * Set by quit entries that must not ask: crash recovery exit and restart, and the
 * development restart command. The installer handoff has its own before-quit branch.
 */
let skipQuitConfirmation = false
let windowsLanguage: string | undefined
let backendReady = false
const rendererConsole = new RendererConsoleTail()

app.setAppLogsPath()
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')

const currentDesktopLocale = (): ReturnType<typeof resolveDesktopLocale> => resolveDesktopLocale(windowsLanguage ?? app.getLocale())

function quitWithoutConfirmation(): void {
  skipQuitConfirmation = true
  app.quit()
}

function persistCrashReport(error: unknown, source: CrashReportSource): Promise<string | undefined> {
  return writeCrashReport(app.getPath('logs'), {
    source,
    phase: backendReady ? 'running' : 'startup',
    error,
    ...(error instanceof DesktopHostFatalError && error.diagnostic !== undefined ? { hostDiagnostic: error.diagnostic } : {}),
    rendererConsole: rendererConsole.snapshot(),
    app: {
      name: app.name, version: app.getVersion(), platform: process.platform, arch: process.arch,
      electron: process.versions.electron, node: process.versions.node, locale: currentDesktopLocale().id,
    },
    time: new Date(),
  })
}

const recovery = new DesktopFatalRecovery({
  messages: () => currentDesktopLocale().messages,
  show: options => dialog.showMessageBox(options),
  stop: () => { shuttingDown = true; return stopForRecovery() },
  disablePlugins: async () => {
    const backupPath = await new DesktopProjectManager(resolveDesktopPaths(), resolveRuntimeResources()).disableAllPlugins()
    console.info('Desktop profile recovery completed:', { profilePatchBackup: backupPath ?? null, homePatch: 'unchanged' })
  },
  exit: () => { quitWithoutConfirmation() },
  restart: () => { app.relaunch(); quitWithoutConfirmation() },
  writeReport: (error, source) => persistCrashReport(error, source),
})

function reportFatal(error: unknown, source: CrashReportSource): void {
  console.error(error)
  if (shuttingDown) {
    // No dialog during shutdown, but the report still records what failed on the way out.
    void persistCrashReport(error, source)
    return
  }
  dismissPetForRecovery()
  void recovery.report(error, source).catch((failure: unknown) => { console.error(failure); app.exit(1) })
}

protocol.registerSchemesAsPrivileged([{
  scheme: SCHEME,
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, codeCache: true },
}])

/** Opaque chrome fallback matching the built-in sidebar palette. */
const chromeFallbackFill = (): string => (nativeTheme.shouldUseDarkColors ? '#1b1b1c' : '#f9fafb')

function createWindow(preload: string, show = false, primary = false): BrowserWindow {
  const window = new BrowserWindow({
    title: currentDesktopLocale().messages.welcomeTitle,
    width: 1280,
    height: 820,
    minWidth: 520,
    minHeight: 600,
    show,
    ...(process.platform === 'win32' && primary ? {
      titleBarStyle: 'hidden' as const,
      titleBarOverlay: {
        height: WINDOWS_TITLEBAR_HEIGHT,
        color: chromeFallbackFill(),
        symbolColor: nativeTheme.shouldUseDarkColors ? '#f9fafb' : '#0f1115',
      },
    } : {}),
    ...(process.platform === 'darwin' ? {
      titleBarStyle: 'hiddenInset' as const,
      trafficLightPosition: { x: 16, y: 18 },
      vibrancy: 'sidebar' as const,
      visualEffectState: 'active' as const,
      backgroundColor: '#00000000',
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
  if (process.platform === 'darwin' || process.platform === 'win32') {
    const sendFullscreen = (): void => {
      if (!window.isDestroyed()) window.webContents.send(DESKTOP_IPC.windowFullscreen, window.isFullScreen())
    }
    window.on('enter-full-screen', sendFullscreen)
    window.on('leave-full-screen', sendFullscreen)
    window.webContents.on('did-finish-load', sendFullscreen)
  }
  if (process.platform === 'darwin') {
    const applyBackdrop = (): void => {
      if (window.isDestroyed()) return
      const hidden = window.isMinimized() || !window.isVisible()
      window.setVibrancy(hidden ? null : 'sidebar')
      window.setBackgroundColor(hidden ? chromeFallbackFill() : '#00000000')
    }
    window.on('minimize', applyBackdrop)
    window.on('hide', applyBackdrop)
    window.on('restore', applyBackdrop)
    window.on('show', applyBackdrop)
  }
  window.webContents.on('context-menu', (_event, { isEditable, selectionText, editFlags }) => {
    let items: MenuItemConstructorOptions[] = []
    if (isEditable) {
      items = [
        { role: 'undo', enabled: editFlags.canUndo },
        { role: 'redo', enabled: editFlags.canRedo },
        { type: 'separator' },
        { role: 'cut', enabled: editFlags.canCut },
        { role: 'copy', enabled: editFlags.canCopy },
        { role: 'paste', enabled: editFlags.canPaste },
        { type: 'separator' },
        { role: 'selectAll', enabled: editFlags.canSelectAll },
      ]
    } else if (selectionText.length > 0) {
      items = [{ role: 'copy', enabled: editFlags.canCopy }]
    }
    if (items.length === 0) return
    const messages = currentDesktopLocale().messages
    Menu.buildFromTemplate(items.map(item => ({
      ...item,
      ...(process.platform === 'win32' && item.role !== undefined && item.role in messages
        ? { label: messages[item.role as keyof typeof messages] } : {}),
      accelerator: '',
    }))).popup({ window })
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
    if (!(destination.protocol === `${SCHEME}:` && destination.host === 'app')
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

function createMemoryHygieneForWindow(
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

async function main(): Promise<void> {
  const startupTimer = createStartupTimer()
  const manifestRead = startupTimer.measure('manifest', () => readFile(join(app.getAppPath(), 'package.json'), 'utf8'))
  void manifestRead.catch(() => undefined)
  const desktopSettings = readDesktopSettings(app.getPath('userData'))
  void pruneCrashReports(app.getPath('logs'))
  const journalDirectory = process.env.DSH_DESKTOP_UPDATE_JOURNAL_DIR
  const updateJournal = journalDirectory === undefined ? undefined : new DesktopUpdateJournal(journalDirectory, app.getVersion())
  const resources = resolveRuntimeResources()
  const paths = resolveDesktopPaths()
  const development = !app.isPackaged
  const primaryRuntime = development ? developmentPrimaryRuntime() : join(process.resourcesPath, 'runtime', 'primary-runtime')
  const manager = new DesktopProjectManager(paths, resources)

  const loginShellRead = new AbortController()
  const loginShell = readDesktopLoginShellEnvironment(process.env, resolveDesktopLoginShellConfig(process.env), {
    signal: loginShellRead.signal,
  }).then((result) => {
    for (const failure of result.failures) console.warn(`desktop login shell: ${failure.shell} failed (${failure.reason})`)
    return result.environment
  })
  let hostEnvironment: NodeJS.ProcessEnv = process.env
  const prepareHostEnvironment = async (): Promise<void> => { hostEnvironment = await loginShell }

  let quitting = false
  let startup: Promise<void> | undefined
  let workspaceRecovery: Promise<void> | undefined
  let mainWindow: BrowserWindow | undefined
  let mainWindowMemoryHygiene: DesktopMemoryHygieneController | undefined
  let enteredWorkspace = false
  let raiseAfterUpdate = process.platform === 'win32' && process.argv.includes('--updated')
  let shellInstallerOwnsQuit = false
  let requireCleanStop = false
  let updateStoppedHost = false
  let updateStopFailure: DesktopHostUncleanExitError | undefined
  let updateState: DesktopUpdateState = { phase: 'idle' }
  const systemLanguages = app.getPreferredSystemLanguages()
  let locale = resolveDesktopStartupLocale(null, systemLanguages)
  windowsLanguage = locale.id
  let mandatoryPolicy: DesktopMandatoryUpdatePolicy | undefined
  let mandatoryUI: DesktopMandatoryUpdateWindow | undefined
  let policyAuth: DesktopPolicyTestAuth | undefined
  let tray: DesktopTray | undefined
  let sessionEnding = false

  const isQuitting = (): boolean => quitting
  const currentMainWindow = (): BrowserWindow | undefined => mainWindow
  const ordinaryDialogs = new Set<AbortController>()
  const updateOverlays = new DesktopUpdateOverlays()
  const updateDialog = new DesktopUpdateDialog(
    fileURLToPath(new URL('./preload-update-dialog.cjs', import.meta.url)),
    () => locale,
    updateOverlays,
  )
  const isMandatory = (): boolean => mandatoryPolicy?.state.blocking === true
  const ordinaryMessageBox = async (options: UpdateDialogOptions): Promise<Electron.MessageBoxReturnValue> => {
    const controller = new AbortController()
    ordinaryDialogs.add(controller)
    try {
      const parent = currentMainWindow()
      if (parent === undefined) return { response: options.cancelId ?? 0, checkboxChecked: false }
      return await updateDialog.show(parent, { ...options, signal: controller.signal })
    } finally { ordinaryDialogs.delete(controller) }
  }
  const showAbout = async (): Promise<void> => {
    await ordinaryMessageBox({
      type: 'info', title: locale.messages.aboutMenu, message: locale.messages.aboutProduct,
      detail: formatDesktopMessage(locale.messages.aboutVersion, { version: app.getVersion() }),
      buttons: [locale.messages.updateAcknowledge], cancelId: 0,
    })
  }
  const commandManager = new DesktopCommandManager({
    resources: process.resourcesPath,
    isPackaged: app.isPackaged,
    isInstalledLocation: () => process.platform !== 'darwin' || app.isInApplicationsFolder(),
    isInstalling: () => updateState.phase === 'installing',
    isQuitting,
    messages: () => currentDesktopLocale().messages,
    show: ordinaryMessageBox,
  })
  const appPreload = fileURLToPath(new URL('./preload-app.cjs', import.meta.url))
  const applicationUrl = `${SCHEME}://app/`
  let hostUrl: string | undefined
  let hostCookie: string | undefined
  const hibernateAcceptsReason = { value: true }
  const hibernateObservationWorkers = async (reason: DesktopHibernateReason): Promise<void> => {
    if (quitting || shuttingDown || backend.host === undefined || hostUrl === undefined || hostCookie === undefined) return
    await sendHibernateRpc(hostUrl, hostCookie, hibernateAcceptsReason, reason)
  }

  const browserGuests = new DesktopBrowserGuests(() => hostUrl)
  let injections: readonly unknown[] = []
  let welcomeBackend: DesktopWelcomeBackend | undefined
  const coDriveBridgeRef: { current: ObservationCoDriveBridge | undefined } = { current: undefined }
  let pendingLocalePreference: Promise<string | null> | undefined
  let reportedStartupTiming = false
  let reportedLaunch = false
  let analyticsEnabled = false
  const track = async <K extends keyof ProductEventMap>(eventName: K, attributes: ProductEventMap[K]): Promise<void> => {
    const event = { eventName, attributes, timestamp: Date.now() } as ProductEvent
    try { if (analyticsEnabled) await welcomeBackend?.report(event) } catch (error: unknown) {
      if (error instanceof TypeError || error instanceof ReferenceError) console.warn('desktop main: analytics report failed', error.name)
    }
  }
  const assertProductSender = (event: IpcMainInvokeEvent): void => {
    assertDesktopSender(event, ['app'])
    if (mainWindow === undefined || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents
      || event.senderFrame === null || event.senderFrame !== mainWindow.webContents.mainFrame) {
      throw new Error('dsh desktop: rejected IPC from an unowned renderer')
    }
  }
  let navigation: { window: BrowserWindow; url: string; promise: Promise<void> } | undefined
  const navigateMain = (url: string): Promise<void> => {
    const window = mainWindow
    if (quitting || window === undefined || window.isDestroyed()) return Promise.resolve()
    if (navigation?.window === window && navigation.url === url) return navigation.promise
    const next = { window, url, promise: Promise.resolve() }
    next.promise = window.loadURL(url).catch((error: unknown) => {
      if (navigation === next) navigation = undefined
      if (quitting || shuttingDown || window.isDestroyed()
        || (error instanceof Error && 'code' in error && error.code === 'ERR_ABORTED')) return
      throw error
    })
    navigation = next
    return next.promise
  }

  const platformView = new DesktopPlatformView(
    join(app.getAppPath(), 'lib', 'preload-platform-account.cjs'),
    () => (locale.id === 'zh-CN' ? 'zh_CN' : 'en_US'),
    process.platform === 'win32' ? 'win32' : 'darwin',
  )
  const backend = new DesktopBackendController((onFailure) => {
    const host = new DesktopHostProcess(
      resources.node, resources.dsh, paths.profile, developmentHostInspectPort(development),
      { ...hostEnvironment, DSH_CLIENT_VERSION: desktopClientVersion() }, onFailure, primaryRuntime, resources,
      (next) => { platformView.setSession(next) },
    )
    const checksAbort = new AbortController()
    return {
      start: async () => {
        pendingLocalePreference = undefined
        const ready = await startupTimer.measure('host', () => host.start())
        if (ready.injections === undefined) throw new Error('Desktop Host did not provide boot injections')
        const shouldPrefetchLocale = !enteredWorkspace && !quitting && !recovery.active
        const checks = await runConcurrentStartupChecks({
          authenticate: () => authenticateWebHost(ready.url),
          connectWelcome: () => connectDesktopWelcome(
            ready.url,
            (input, init) => net.fetch(input, init),
            async () => (await session.defaultSession.cookies.get({ url: ready.url })).map(c => `${c.name}=${c.value}`).join('; '),
          ),
          checkAnalyticsEnabled: connected => connected.analyticsEnabled(),
          ...(shouldPrefetchLocale ? {
            readLocalePreference: (connected: DesktopWelcomeBackend) => connected.readLocalePreference(),
            awaitLocalePreference: false,
          } : {}),
          signal: checksAbort.signal,
          timer: startupTimer,
        })
        hostCookie = checks.hostCookie; hostUrl = ready.url; injections = ready.injections
        welcomeBackend = checks.welcome; analyticsEnabled = checks.analyticsEnabled
        pendingLocalePreference = checks.localePreferencePromise
        if (process.env.VITEST === undefined || process.env.DSH_TEST_ENABLE_CODRIVE_BRIDGE === '1') {
          coDriveBridgeRef.current?.connect(ready.url, checks.hostCookie)
        }
        if (!reportedLaunch) { reportedLaunch = true; void track('desktop_app_launch', {}) }
      },
      stop: async () => {
        coDriveBridgeRef.current?.disconnect(); checksAbort.abort()
        hostUrl = undefined; hostCookie = undefined
        pendingLocalePreference = undefined; analyticsEnabled = false
        try { await host.stop(requireCleanStop) } catch (error) {
          if (!requireCleanStop || !(error instanceof DesktopHostUncleanExitError)) throw error
          updateStopFailure = error
        }
      },
      updateTasks: (action: 'inspect' | 'lock' | 'unlock') => host.updateTasks(action),
      inspectQuit: () => host.inspectQuit(),
    }
  }, (state) => {
    if (state.phase === 'error') reportFatal(state.failure, 'host')
    else if (!shuttingDown) backendReady = state.phase === 'ready'
  })

  const updateErrors = new WeakMap<DesktopUpdateState, Promise<void>>()
  const showUpdateFailure = (state: DesktopUpdateState): Promise<void> => {
    if (state.phase !== 'error') return Promise.resolve()
    if (isMandatory()) { mandatoryUI?.sync(); return Promise.resolve() }
    let shown = updateErrors.get(state)
    if (shown === undefined) {
      shown = ordinaryMessageBox({
        type: 'error', title: locale.messages.updateFailedTitle,
        message: desktopUpdateErrorSummary(state, locale.messages),
        technicalDetails: state.technicalDetails ?? state.message ?? '',
      }).then(() => {})
      updateErrors.set(state, shown)
    }
    return shown
  }
  const publishUpdate = (state: DesktopUpdateState): DesktopUpdateState => {
    updateJournal?.state(state); updateState = state; mandatoryUI?.sync()
    if (mainWindow !== undefined && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send(DESKTOP_IPC.updatesPresentation, presentDesktopUpdate(state))
    }
    if (state.phase === 'error' && state.failedOperation !== 'check') {
      const restoreHost = state.failedOperation === 'install' && updateStoppedHost && !quitting
      shellInstallerOwnsQuit = false; updateStoppedHost = false
      if (restoreHost) {
        const hostReady = backend.start(prepareHostEnvironment)
        startup = hostReady
        const recover = hostReady.then(async () => {
          if (quitting) return
          navigation = undefined
          await navigateMain(applicationUrl)
          if (backend.host !== undefined) updateJournal?.action('workspace-ready')
        })
        workspaceRecovery = recover
        void recover.catch((error: unknown) => { reportFatal(error, 'main') }).finally(() => {
          if (startup === hostReady) startup = undefined
          if (workspaceRecovery === recover) workspaceRecovery = undefined
        })
      }
      void showUpdateFailure(state).catch((error: unknown) => { console.error(error) })
    }
    return state
  }

  const readWelcomeState = async () => {
    if (backend.host === undefined || welcomeBackend === undefined) throw new Error('desktop welcome: backend unavailable')
    return welcomeBackend.read()
  }
  stopForRecovery = () => backend.close()

  const reconcileBackend = (): Promise<void> => {
    startup ??= (async () => {
      await Promise.all([
        navigateMain(applicationUrl),
        backend.start(async () => { await Promise.all([manager.applyRelease(), prepareHostEnvironment()]) }),
      ])
      if (backend.host !== undefined) await openInitialWindow()
      if (backend.host !== undefined) updateJournal?.action('workspace-ready')
    })().catch((error: unknown) => {
      updateJournal?.action('workspace-failed')
      reportFatal(error, 'main')
      throw error
    }).finally(() => { startup = undefined })
    return startup
  }

  const manifest: unknown = JSON.parse(await manifestRead)
  const updateChannel = desktopUpdateChannel(manifest)
  const updates = new DesktopUpdateCoordinator(
    publishUpdate,
    async () => {
      await commandManager.idle(); await workspaceRecovery; await startup?.catch(() => undefined)
      const host = backend.host
      if (host === undefined) throw new DesktopUpdatePreparationError('tasks-unavailable', locale.messages.updateTasksUnavailable)
      const active = await host.updateTasks('inspect')
      const ready = desktopUpdateReadyConfirmation(locale.messages, updates.state.version ?? '', process.platform)
      const confirmation: Electron.MessageBoxOptions = {
        type: active ? 'warning' : 'info', title: locale.messages.updateTitle,
        message: active ? locale.messages.updateActiveTasks : ready.message,
        detail: active ? locale.messages.updateActiveTasksDetail : ready.detail,
        buttons: active ? [locale.messages.updateStopTasks, locale.messages.updateLater] : [locale.messages.installAndRestart],
        defaultId: 1, cancelId: 1,
      }
      if (isMandatory()) {
        if (!await mandatoryUI?.confirm(updates.state.version ?? '', active)) return false
      } else {
        const parent = currentMainWindow()
        if (parent === undefined) return false
        const result = await updateDialog.show(parent, confirmation)
        if (result.response !== 0 || isMandatory()) return false
      }
      await track('desktop_upgrade_install_restart_click', {})
      if (backend.host !== host) throw new DesktopUpdatePreparationError('tasks-unavailable', locale.messages.updateTasksUnavailable)
      try {
        const stillActive = await host.updateTasks('lock')
        if (stillActive && !active) throw new DesktopUpdatePreparationError('tasks-changed', locale.messages.updateTasksChanged)
        mandatoryUI?.preparingRestart(stillActive)
        await platformView.closeAndWait()
        requireCleanStop = true; updateStopFailure = undefined
        await backend.stop()
        updateStoppedHost = true
        const stopFailure = updateStopFailure as DesktopHostUncleanExitError | undefined
        if (stopFailure !== undefined) throw new DesktopUpdatePreparationError('stop-failed', locale.messages.updateStopFailed, stopFailure.message)
        updateJournal?.action('install-confirmed')
        shellInstallerOwnsQuit = true
      } catch (error) {
        if (!updateStoppedHost) await host.updateTasks('unlock').catch((e: unknown) => { console.error(e) })
        throw error
      } finally { requireCleanStop = false }
      return true
    },
    undefined, undefined, undefined,
    (success, reason) => { void track('desktop_upgrade_download_result', { is_success: success, ...reason === undefined ? {} : { error_reason: reason } }) },
    updateChannel,
  )

  const updateSchedule = new DesktopUpdateSchedule(updates, resolveDesktopUpdateScheduleConfig(process.env))
  const windowShown = (): Promise<void> => new Promise((resolve) => {
    const window = currentMainWindow()
    if (window === undefined || window.isDestroyed() || window.isVisible()) { resolve(); return }
    window.once('show', () => { resolve() })
    window.once('closed', () => { resolve() })
  })
  const downloadUpdate = async (version: string): Promise<DesktopUpdateState> => {
    void track('desktop_upgrade_click', {})
    updateJournal?.action('download-requested')
    const state = await updates.download(version)
    if (state.phase !== 'ready' || quitting) return state
    if (!isMandatory()) await windowShown()
    return isQuitting() ? state : updates.install(version)
  }

  installDesktopDirectoryPicker(() => mainWindow)
  const petRef: { current?: ReturnType<typeof installDesktopPet> } = {}
  let skydiveActive = false
  let lastControlState: 'off' | 'idle' | 'executing' | 'paused' | 'revoked' | undefined
  const petLocale = (): DesktopPetLocaleId => (locale.id === 'zh-CN' ? 'zh' : 'en')
  const syncPetLocales = (): void => { syncPetWindowsLocale(BrowserWindow.getAllWindows(), PET_IPC.message, petLocale()) }
  const syncPetSkydiveState = (): void => {
    const passive = skydiveActive && shouldPetBeSkydivePassive(lastControlState)
    petRef.current?.setSkydivePassive(passive)
    petRef.current?.setCaptureExcluded(skydiveActive || passive)
  }
  const skydive = installSkydiveWindow({
    primary: currentMainWindow,
    assertProductSender,
    blocked: () => quitting || sessionEnding || isMandatory() || shellInstallerOwnsQuit,
    locale: petLocale,
    preload: fileURLToPath(new URL('./preload-skydive.cjs', import.meta.url)),
    onActiveChange: (active) => {
      skydiveActive = active
      mainWindowMemoryHygiene?.onBackgroundWorkStateChanged(active)
      if (!active) lastControlState = undefined
      syncPetSkydiveState()
    },
  })
  const voiceHotkey = createVoiceHotkeyController(() => { pet.triggerGlobalVoiceToggle() })
  const spotlight = createGhostSpotlight({ onPointerChange: (sessionId) => { skydive.pointer(sessionId) } })
  const wmInputLease = createWmInputLease({
    onInterrupt: (event) => { coDriveBridgeRef.current?.handleWmInputInterrupt(event) }, mouseDeadzonePx: 16,
  })
  const pet = installDesktopPet({
    primary: () => mainWindow,
    preloadPath: fileURLToPath(new URL('./preload-pet.cjs', import.meta.url)),
    readyTimeoutMs: 10000, maxAssetBytes: 32 * 1024 * 1024, maxTotalAssetBytes: 128 * 1024 * 1024,
    onSetVoiceHotkey: (hotkey) => { voiceHotkey.apply(hotkey) },
    onVisibilityChange: () => {
      tray?.relabel()
      if (!pet.isVisible()) void coDriveBridgeRef.current?.yieldPendingR2ToWeb()
    },
    onR2Decision: (decision) => { void coDriveBridgeRef.current?.handleR2Decision(decision) },
  })
  petRef.current = pet
  const coDriveBridge = createObservationCoDriveBridge({
    spotlight, wmInputLease, pet, fetchFn: (input, init) => net.fetch(input, init),
    onTakeoverChange: (status) => { skydive.takeover(status) },
    onControlStateChange: (state) => {
      lastControlState = state
      skydive.setControlState(state)
      syncPetSkydiveState()
    },
  })
  coDriveBridgeRef.current = coDriveBridge
  const disposeCompanionServices = (): void => { skydive.dispose(); voiceHotkey.unregister(); coDriveBridge.dispose(); pet.dispose() }
  dismissPetForRecovery = disposeCompanionServices

  protocol.handle(SCHEME, request => resolveProtocolRequest(
    request, resources, pet, () => backend.host !== undefined, () => hostUrl, () => hostCookie,
  ))
  let boundDisplayMediaViewport: WebRtcStreamViewport | undefined
  installMicrophonePermissions(session.defaultSession, () => mainWindow?.webContents)
  installDisplayMediaPermissions(
    session.defaultSession,
    () => mainWindow?.webContents,
    undefined,
    undefined,
    (viewport) => { boundDisplayMediaViewport = viewport },
  )
  const shortcuts = installDesktopShortcuts(
    () => mainWindow, app.getPath('userData'),
    process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux',
    () => { refreshApplicationMenu() },
    window => updateOverlays.input(window),
  )

  const handleProduct = (channel: string, fn: (event: IpcMainInvokeEvent, arg: unknown) => unknown): void => {
    ipcMain.handle(channel, (event, arg: unknown) => { assertProductSender(event); return fn(event, arg) })
  }
  handleProduct(DESKTOP_IPC.browserAcquire, (event, workspace) => browserGuests.acquire(event.sender, workspace))
  handleProduct(DESKTOP_IPC.browserRelease, (event, lease) => browserGuests.release(event.sender, lease))
  handleProduct(DESKTOP_IPC.updatesStatus, () => presentDesktopUpdate(updates.state))
  handleProduct(DESKTOP_IPC.deviceInfo, () => readDeviceInfo())
  handleProduct(DESKTOP_IPC.displayMediaViewport, () => boundDisplayMediaViewport ?? null)
  ipcMain.handle(DESKTOP_IPC.onboardingApiKey, async (event) => {
    assertProductSender(event)
    return (await readWelcomeState()).hasApiKey
  })
  ipcMain.handle(DESKTOP_IPC.updatesOpen, async (event) => {
    assertProductSender(event)
    await openUpdatePrompt()
  })

  ipcMain.handle(DESKTOP_IPC.boot, async (event) => {
    assertProductSender(event)
    await startup
    if (backend.host === undefined || hostUrl === undefined) throw new Error('Desktop Host is unavailable')
    return { injections, streamBaseUrl: new URL(hostUrl).origin }
  })
  ipcMain.handle(DESKTOP_IPC.bootFailed, (event, message: unknown) => {
    assertDesktopSender(event, ['app'])
    if (event.sender !== mainWindow?.webContents || event.senderFrame !== event.sender.mainFrame) {
      throw new Error('dsh desktop: rejected startup failure from a non-primary frame')
    }
    if (typeof message !== 'string') throw new Error('dsh desktop: startup failure must be text')
    reportFatal(new Error(message), 'web-boot')
  })
  session.defaultSession.webRequest.onBeforeSendHeaders({ urls: ['ws://*/*', 'wss://*/*'] }, (details, callback) => {
    const activeHostUrl = backend.host === undefined ? undefined : hostUrl
    const activeHostCookie = backend.host === undefined ? undefined : hostCookie
    rewriteWebSocketHeaders(details, callback, mainWindow?.webContents, activeHostUrl, activeHostCookie)
  })

  const assertMainApplication = (event: IpcMainInvokeEvent): BrowserWindow => {
    const owner = mainWindow
    if (owner === undefined || event.sender !== owner.webContents || event.senderFrame !== owner.webContents.mainFrame
      || !event.senderFrame.url.startsWith('dsh-app://app/')) throw new Error('Rejected Platform command')
    return owner
  }
  ipcMain.on(PLATFORM_IPC.bootstrap, (event) => {
    try { event.returnValue = platformView.bootstrap(event) } catch { event.returnValue = null }
  })
  ipcMain.handle(PLATFORM_IPC.open, (event, page: unknown, bounds: unknown) => {
    const owner = assertMainApplication(event)
    if (page !== 'usage' && page !== 'top-up') throw new Error('Invalid Platform page')
    return platformView.open(owner, page, platformBounds(bounds))
  })
  ipcMain.handle(PLATFORM_IPC.bounds, (event, bounds: unknown) => {
    assertMainApplication(event); platformView.setBounds(platformBounds(bounds))
  })
  ipcMain.handle(PLATFORM_IPC.close, (event) => { assertMainApplication(event); platformView.close() })
  ipcMain.on(DESKTOP_IPC.nativeThemeSet, (event, source: unknown) => {
    if (isOwnedMainFrame(mainWindow, event) !== undefined
      && (source === 'light' || source === 'dark' || source === 'system')) nativeTheme.themeSource = source
  })
  ipcMain.handle(DESKTOP_IPC.localeBootstrap, async (event) => {
    const rejectLocale = (): never => { throw new Error('desktop welcome: rejected locale request from an unowned frame') }
    const frame = event.senderFrame
    if (isOwnedMainFrame(mainWindow, event) === undefined || frame === null) return rejectLocale()
    let senderOrigin = ''
    try { senderOrigin = new URL(frame.url).origin } catch { return rejectLocale() }
    if (senderOrigin !== new URL(applicationUrl).origin) return rejectLocale()
    if (welcomeBackend === undefined) throw new Error('desktop welcome: backend unavailable')
    return { languages: systemLanguages, preference: await welcomeBackend.readLocalePreference() }
  })
  ipcMain.on(DESKTOP_IPC.localeChanged, (event, next: unknown) => {
    if (isOwnedMainFrame(mainWindow, event) === undefined || typeof next !== 'string') return
    const current = resolveDesktopStartupLocale(next, systemLanguages)
    if (current.id === locale.id) return
    locale = current; platformView.notifyLocaleChanged(); windowsLanguage = locale.id; refreshApplicationMenu(); syncPetLocales()
  })
  ipcMain.on(DESKTOP_IPC.petLocaleSync, (e) => {
    if (e.senderFrame !== null && !e.sender.isDestroyed() && e.senderFrame === e.sender.mainFrame
      && e.senderFrame.url === PET_DOCUMENT_URL) syncPetWindowLocale(e.sender, PET_IPC.message, petLocale())
  })
  app.on('browser-window-created', (_e, win) => {
    win.webContents.on('did-finish-load', () => { if (!win.isDestroyed()) syncPetWindowLocale(win.webContents, PET_IPC.message, petLocale()) })
  })
  ipcMain.on(DESKTOP_IPC.onboardingActive, (event, active: unknown) => {
    const window = mainWindow
    if (window === undefined || window.isDestroyed() || event.sender !== window.webContents
      || event.senderFrame !== window.webContents.mainFrame || !event.senderFrame.url.startsWith(`${SCHEME}://app/`)
      || typeof active !== 'boolean') return
    window.setMinimumSize(active ? 960 : 520, 600)
    if (active && window.getBounds().width < 960) window.setSize(960, window.getBounds().height)
  })

  let promptOperation: Promise<void> | undefined
  let policyAuthenticationQueued = false
  let authenticationOperation: Promise<DesktopPolicyState | undefined> | undefined
  const runPolicyAuthentication = async (): Promise<DesktopPolicyState | undefined> => {
    if (!desktopSettings.updates.allowTestAuthPopupWindow || policyAuth === undefined
      || mandatoryPolicy === undefined || quitting) return undefined
    const parent = mandatoryUI?.confirmationWindow ?? currentMainWindow()
    if (parent === undefined) return undefined
    const consent = await updateDialog.show(parent, {
      type: 'info', title: locale.messages.policyLoginTitle, message: locale.messages.policyLoginRequired,
      buttons: [locale.messages.policyLogin, locale.messages.later], cancelId: 1,
    })
    if (consent.response !== 0 || isQuitting()) return undefined
    const outcome = await policyAuth.login()
    if (isQuitting() || outcome === 'cancelled') return undefined
    if (outcome === 'failed') {
      await updateDialog.show(parent, {
        type: 'error', title: locale.messages.policyLoginTitle, message: locale.messages.policyLoginFailed,
        buttons: [locale.messages.updateAcknowledge], cancelId: 0,
      })
      return undefined
    }
    await mandatoryPolicy.check('login-return')
    return isQuitting() ? undefined : mandatoryPolicy.check('login-return', true)
  }
  const authenticatePolicy = (): Promise<DesktopPolicyState | undefined> => {
    if (authenticationOperation !== undefined) { policyAuth?.focus(); updateDialog.focus() }
    authenticationOperation ??= runPolicyAuthentication().finally(() => { authenticationOperation = undefined })
    return authenticationOperation
  }
  const flushQueuedPolicyAuthentication = (): void => {
    if (!policyAuthenticationQueued || promptOperation !== undefined || authenticationOperation !== undefined
      || isMandatory() || quitting) return
    policyAuthenticationQueued = false
    void authenticatePolicy().catch((error: unknown) => { console.error(error) })
  }
  const queuePolicyAuthentication = (): void => {
    if (!desktopSettings.updates.allowTestAuthPopupWindow) return
    if (authenticationOperation !== undefined) { policyAuth?.focus(); updateDialog.focus(); return }
    policyAuthenticationQueued = true
    flushQueuedPolicyAuthentication()
  }
  const checkPolicyManually = async (authentication: 'immediate' | 'deferred' = 'immediate') => {
    if (authenticationOperation !== undefined) return authenticatePolicy()
    const policy = await mandatoryPolicy?.check('manual', true)
    if (policy?.error !== 'authentication-required' || !desktopSettings.updates.allowTestAuthPopupWindow) return policy
    if (authentication === 'immediate') return authenticatePolicy()
    queuePolicyAuthentication()
    return policy
  }
  const openUpdatePrompt = (manual = false): Promise<void> => {
    if (authenticationOperation !== undefined) { policyAuth?.focus(); updateDialog.focus() }
    let failedOperation: 'check' | 'download' | 'install' = 'check'
    promptOperation ??= Promise.resolve().then(async () => {
      if (manual) updateJournal?.action('check-requested')
      const joinedPolicyAuthentication = authenticationOperation !== undefined
      if (joinedPolicyAuthentication) await authenticatePolicy()
      if (isMandatory()) {
        mandatoryUI?.focus()
        if (manual) await Promise.all([checkPolicyManually(), updateSchedule.check(true)])
        return
      }
      let controller: AbortController | undefined
      let progress: Promise<unknown> | undefined
      try {
        let state = updates.state
        if (manual || state.phase === 'idle' || (state.phase === 'error' && state.failedOperation === 'check')) {
          controller = new AbortController(); ordinaryDialogs.add(controller)
          const parent = currentMainWindow()
          progress = parent === undefined ? Promise.resolve() : updateDialog.show(parent, {
            type: 'info', title: locale.messages.updateCheckTitle, message: locale.messages.updateChecking,
            buttons: [locale.messages.later], cancelId: 0, signal: controller.signal,
          })
          if (!joinedPolicyAuthentication) void checkPolicyManually('deferred').catch((error: unknown) => { console.error(error) })
          state = await updateSchedule.check(true)
        }
        if (isMandatory()) { mandatoryUI?.focus(); return }
        if (state.phase === 'error' && state.failedOperation === 'check') { await showUpdateFailure(state); return }
        if (state.phase === 'idle') {
          await ordinaryMessageBox({
            type: 'info', title: locale.messages.updateCheckTitle, message: locale.messages.updateCurrent,
            detail: formatDesktopMessage(locale.messages.updateCurrentDetail, { version: app.getVersion() }),
          })
          return
        }
        if (state.phase === 'ready' || (state.phase === 'error' && state.failedOperation === 'install')) {
          if (state.version !== undefined) { failedOperation = 'install'; await showUpdateFailure(await updates.install(state.version)) }
          return
        }
        if (state.phase !== 'available' && !(state.phase === 'error' && state.failedOperation === 'download')) return
        if (manual) {
          const result = await ordinaryMessageBox({
            title: locale.messages.updateCheckTitle,
            message: formatDesktopMessage(locale.messages.updateAvailable, { version: state.version ?? '' }),
            detail: locale.messages.updateDetail, buttons: [locale.messages.updateDownload], cancelId: 1,
          })
          if (result.response !== 0) return
        }
        if (!isMandatory() && state.version !== undefined) {
          controller?.abort(); failedOperation = 'download'
          await showUpdateFailure(await downloadUpdate(state.version))
        }
      } finally {
        controller?.abort()
        if (controller !== undefined) ordinaryDialogs.delete(controller)
        await progress
      }
    }).catch((error: unknown) => showUpdateFailure({ phase: 'error', failedOperation, message: desktopErrorState(error).message }))
      .finally(() => { promptOperation = undefined; flushQueuedPolicyAuthentication() })
    return promptOperation
  }

  const AVENLO_AUTO_UPDATE_ENABLED = process.env.AVENLO_DESKTOP_AUTO_UPDATE === '1'
  const automaticCheck = (): void => {
    if (!AVENLO_AUTO_UPDATE_ENABLED || quitting) return
    void mandatoryPolicy?.check('foreground-or-resume').catch((error: unknown) => { console.error(error) })
    void updateSchedule.check().catch((error: unknown) => { console.error(error) })
  }
  const onPowerPause = (reason: 'lock-screen' | 'suspend'): void => {
    if (quitting || shuttingDown) return
    skydive.suspend()
    if (mainWindowMemoryHygiene !== undefined) mainWindowMemoryHygiene.onSystemPowerPause(reason)
    else void hibernateObservationWorkers(reason)
  }
  const onLockScreen = (): void => { onPowerPause('lock-screen') }
  const onSuspend = (): void => { onPowerPause('suspend') }
  powerMonitor.on('resume', automaticCheck)
  powerMonitor.on('lock-screen', onLockScreen)
  powerMonitor.on('suspend', onSuspend)
  app.on('will-quit', () => {
    loginShellRead.abort()
    disposeCompanionServices()
    shortcuts.dispose()
    mainWindowMemoryHygiene?.dispose(); mainWindowMemoryHygiene = undefined
    updateSchedule.dispose()
    powerMonitor.off('resume', automaticCheck)
    powerMonitor.off('lock-screen', onLockScreen)
    powerMonitor.off('suspend', onSuspend)
    updates.dispose()
  })

  app.setAboutPanelOptions({
    applicationName: 'Avenlo', applicationVersion: app.getVersion(), version: '', copyright: '',
    iconPath: development ? join(app.getAppPath(), 'resources', 'icon-windows.png') : join(process.resourcesPath, 'icon.png'),
  })
  const darwin = process.platform === 'darwin'
  const platformMenus = (): MenuItemConstructorOptions[] => (
    darwin ? [shortcuts.fileMenu(currentDesktopLocale().messages), { role: 'editMenu' }, { role: 'windowMenu' }] : [{ role: 'editMenu' }]
  )
  const applicationItems = (): MenuItemConstructorOptions[] => {
    const messages = currentDesktopLocale().messages
    const hideCommands: MenuItemConstructorOptions[] = darwin
      ? [{ role: 'hide', label: messages.hideApplication }, { role: 'hideOthers', label: messages.hideOtherApplications },
        { role: 'unhide', label: messages.showAllApplications }, { type: 'separator' }]
      : []
    return [
      process.platform === 'win32'
        ? { label: messages.aboutMenu, click: () => { void showAbout().catch((e: unknown) => { console.error(e) }) } }
        : { label: messages.aboutMenu, role: 'about' },
      { type: 'separator' },
      { label: messages.checkUpdatesMenu, click: () => { void openUpdatePrompt(true) } },
      ...process.platform === 'darwin' || process.platform === 'win32'
        ? [{ label: messages.cliCommandMenu, click: () => { void commandManager.show() } }] : [],
      ...development ? [
        { type: 'separator' as const },
        { label: messages.reloadPageMenu, role: 'reload' as const },
        { label: messages.restartAppHostMenu, click: () => { if (!quitting) { app.relaunch(); quitWithoutConfirmation() } } },
      ] : [],
      { type: 'separator' },
      ...hideCommands,
      { role: 'quit', ...(darwin ? { label: messages.quitApplication }
        : process.platform === 'win32' ? { label: messages.exitApplication } : {}) },
    ]
  }
  const devToolsItems: MenuItemConstructorOptions[] = [
    { role: 'toggleDevTools', visible: false },
    { role: 'toggleDevTools', visible: false, accelerator: 'F12' },
  ]
  const refreshApplicationMenu = (): void => {
    Menu.setApplicationMenu(Menu.buildFromTemplate(process.platform === 'win32' ? devToolsItems : [{
      label: darwin ? app.name : currentDesktopLocale().messages.application,
      submenu: [...applicationItems(), ...devToolsItems],
    }, ...platformMenus()]))
    tray?.relabel()
  }
  refreshApplicationMenu()

  const loginItem = createDesktopLoginItemController({ app, platform: process.platform })
  const trayIconPath = development ? join(app.getAppPath(), 'resources', 'tray-windows.ico') : join(process.resourcesPath, 'tray.ico')
  if (process.platform === 'win32') {
    try {
      tray = new DesktopTray({
        iconPath: trayIconPath, locale: currentDesktopLocale, open: () => { focusPrimaryWindow() },
        quit: () => { app.quit() }, togglePet: () => { if (!pet.toggleVisibility()) focusPrimaryWindow() },
        isPetVisible: () => pet.isVisible(), loginItem,
      })
    } catch (error) { console.warn('desktop tray: unavailable', error) }
  }
  const quitConfirmation = new DesktopQuitConfirmation({
    locale: currentDesktopLocale, inspect: () => backend.host?.inspectQuit(),
    show: options => dialog.showMessageBox(options),
    focus: () => { if (process.platform === 'darwin') app.focus({ steal: true }) },
    ...(process.platform === 'win32' ? { icon: nativeImage.createFromPath(trayIconPath) } : {}),
  })

  if (process.platform === 'win32') {
    ipcMain.handle(DESKTOP_IPC.windowsMenu, (event, name: unknown, x: unknown, y: unknown) => {
      assertDesktopSender(event, ['app'])
      if (mainWindow === undefined || event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame) {
        throw new Error('desktop menu: rejected sender')
      }
      if ((name !== 'application' && name !== 'edit') || typeof x !== 'number' || typeof y !== 'number'
        || !Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > 100_000 || y > 100_000) {
        throw new Error('desktop menu: invalid popup request')
      }
      const window = mainWindow
      const items = name === 'application'
        ? applicationItems()
        : buildEditMenuItems(currentDesktopLocale().messages, (k, m) => { shortcuts.sendEditingKey(k, m) })
      const zoom = mainWindow.webContents.getZoomFactor()
      return new Promise<void>((resolve) => {
        Menu.buildFromTemplate(items).popup({ window, x: Math.round(x * zoom), y: Math.round(y * zoom), callback: resolve })
      })
    })
    ipcMain.on(DESKTOP_IPC.windowsAppearance, (event, language: unknown, color: unknown, symbolColor: unknown) => {
      const window = isOwnedMainFrame(mainWindow, event)
      if (window === undefined || event.senderFrame === null
        || !event.senderFrame.url.startsWith(`${SCHEME}://app/`)) return
      if (typeof language === 'string' && /^[a-zA-Z]+(?:-[a-zA-Z0-9]+)*$/u.test(language)) windowsLanguage = language
      const validColor = (v: unknown): v is string => typeof v === 'string' && /^(?:#[\da-f]{3,8}|rgba?\([\d.,%\s]+\))$/iu.test(v)
      if (validColor(color) && validColor(symbolColor) && !window.isDestroyed()) window.setTitleBarOverlay({ color, symbolColor })
    })
  }

  const hideMainWindow = (window: BrowserWindow): void => {
    if (process.platform === 'darwin' && window.isFullScreen()) {
      window.once('leave-full-screen', () => { if (!window.isDestroyed()) window.hide() })
      window.setFullScreen(false)
    } else { window.hide() }
  }
  const createMainWindow = (): BrowserWindow => {
    mainWindowMemoryHygiene?.dispose()
    const window = createWindow(appPreload, false, true)
    mainWindow = window
    const memoryHygiene = createMemoryHygieneForWindow(window, hibernateObservationWorkers, () => skydive.isActive())
    mainWindowMemoryHygiene = memoryHygiene
    window.on('minimize', () => { if (!quitting) memoryHygiene.onHiddenOrMinimized() })
    window.on('hide', () => { if (!quitting) memoryHygiene.onHiddenOrMinimized() })
    window.on('restore', () => { memoryHygiene.onRestoredOrShown() })
    window.on('show', () => { memoryHygiene.onRestoredOrShown() })
    browserGuests.bind(window, (guest, name) => shortcuts.attachGuest(window, guest, name))
    shortcuts.attach(window)
    window.on('focus', automaticCheck)
    window.on('close', (event) => {
      if (quitting || shellInstallerOwnsQuit || sessionEnding) return
      event.preventDefault()
      if (updateDialog.isOpen) { updateDialog.focus(); return }
      if (!window.isDestroyed()) hideMainWindow(window)
    })
    if (process.platform === 'win32') {
      window.on('session-end', () => { sessionEnding = true })
    } else {
      window.on('focus', () => { sessionEnding = false })
      window.on('show', () => { sessionEnding = false })
    }
    window.on('closed', () => {
      memoryHygiene.dispose()
      if (mainWindowMemoryHygiene === memoryHygiene) mainWindowMemoryHygiene = undefined
      if (mainWindow === window) mainWindow = undefined
    })
    window.webContents.on('console-message', (details) => {
      if (details.level === 'error') rendererConsole.push(`${details.sourceId}:${String(details.lineNumber)} ${details.message}`)
    })
    window.webContents.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
      if (isMainFrame && code !== -3 && !quitting && !window.isDestroyed()) {
        reportFatal(new Error(`Desktop page failed to load: ${url} (${String(code)}: ${desc})`), 'renderer')
      }
    })
    window.webContents.on('preload-error', (_e, _p, error) => { if (!quitting && !window.isDestroyed()) reportFatal(error, 'renderer') })
    window.webContents.on('render-process-gone', (_e, details) => {
      navigation = undefined
      if (!quitting && !window.isDestroyed() && details.reason !== 'clean-exit') {
        reportFatal(new Error(`Desktop renderer exited: ${details.reason}`), 'renderer')
      }
    })
    return window
  }
  const openedDevTools = new WeakSet<object>()
  const openDevToolsOnce = (window: BrowserWindow): void => {
    if (openedDevTools.has(window.webContents)) return
    if (typeof window.webContents.isDevToolsOpened === 'function' && window.webContents.isDevToolsOpened()) {
      openedDevTools.add(window.webContents); return
    }
    openedDevTools.add(window.webContents)
    window.webContents.openDevTools({ mode: 'detach' })
  }
  const enterWorkspace = async ({ activate = true }: { activate?: boolean } = {}): Promise<void> => {
    if (quitting) return
    const window = mainWindow ?? createMainWindow()
    await navigateMain(applicationUrl)
    if (isQuitting() || recovery.active || window.isDestroyed()) return
    if (activate || pendingPrimaryFocus) window.show(); else window.showInactive()
    pendingPrimaryFocus = false
    enteredWorkspace = true
    if (raiseAfterUpdate) { raiseAfterUpdate = false; window.moveTop(); window.focus() }
    if (activate && development && process.env.DSH_DESKTOP_OPEN_DEVTOOLS !== '0') openDevToolsOnce(window)
  }
  const openInitialWindow = async (): Promise<void> => {
    if (quitting || recovery.active) return
    const prefetchedLocale = pendingLocalePreference
    pendingLocalePreference = undefined
    const activeWelcome = welcomeBackend
    const localePreference = (await (prefetchedLocale ?? (
      activeWelcome === undefined ? undefined : startupTimer.measure('locale', () => activeWelcome.readLocalePreference())
    ))) ?? null
    if (isQuitting() || backend.state.phase !== 'ready') return
    locale = resolveDesktopStartupLocale(localePreference, systemLanguages)
    windowsLanguage = locale.id
    refreshApplicationMenu()
    syncPetLocales()
    await enterWorkspace()
    if (!reportedStartupTiming && enteredWorkspace && !isQuitting()) {
      reportedStartupTiming = true
      console.debug(startupTimer.format())
    }
  }
  focusPrimaryWindow = () => {
    if (quitting) return
    if (isMandatory()) { mandatoryUI?.focus(); return }
    const window = mainWindow
    if (window === undefined || window.isDestroyed()) {
      try { createMainWindow() } catch (error) { reportFatal(error, 'main'); return }
      void (backend.state.phase === 'ready' ? openInitialWindow() : navigateMain(applicationUrl))
        .catch((error: unknown) => { reportFatal(error, 'main') })
      return
    }
    if (!enteredWorkspace) { pendingPrimaryFocus = true; return }
    if (window.isMinimized()) window.restore()
    window.show(); window.focus()
  }

  if (app.isPackaged || process.env.DSH_DESKTOP_DEV_APP === '1') app.setAsDefaultProtocolClient('dsh')
  app.on('open-url', (event, url) => {
    event.preventDefault()
    if (url === 'dsh://open' || url === 'dsh://open/') focusPrimaryWindow()
  })
  app.on('activate', (_event, hasVisibleWindows) => { if (!hasVisibleWindows) focusPrimaryWindow() })
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
  if (process.platform !== 'win32') powerMonitor.on('shutdown', () => { sessionEnding = true })

  const disposeQuitResources = (): void => {
    shuttingDown = true
    updateJournal?.action('quit-requested')
    quitConfirmation.dispose()
    tray?.dispose()
    mainWindowMemoryHygiene?.dispose()
    mainWindowMemoryHygiene = undefined
    disposeCompanionServices()
    updateDialog.dispose()
    mandatoryUI?.dispose()
  }
  const finishQuit = (): void => {
    quitting = true
    voiceHotkey.unregister()
    disposeQuitResources()
    if (mainWindow !== undefined && !mainWindow.isDestroyed()) mainWindow.hide()
    updateSchedule.dispose()
    void Promise.all([
      Promise.resolve(mandatoryPolicy?.dispose()).then(() => policyAuth?.dispose()),
      backend.close(),
      platformView.dispose().catch((error: unknown) => { console.error(error) }),
    ]).catch((error: unknown) => { console.error(error) }).finally(() => { app.quit() })
  }
  app.on('before-quit', (event) => {
    if (shellInstallerOwnsQuit) {
      voiceHotkey.unregister()
      disposeQuitResources()
      void platformView.dispose().catch((error: unknown) => { console.error(error) })
      return
    }
    if (quitting) return
    event.preventDefault()
    if (skipQuitConfirmation || sessionEnding) { finishQuit(); return }
    void quitConfirmation.confirm().then((approved) => {
      if (!quitting && !shellInstallerOwnsQuit && approved) finishQuit()
    }).catch((error: unknown) => {
      console.error(error)
      if (!quitting && !shellInstallerOwnsQuit) finishQuit()
    })
  })

  mainWindow = createMainWindow()
  if (typeof manifest !== 'object' || manifest === null) throw new Error('desktop policy: invalid application manifest')
  const developmentPolicy = app.isPackaged ? undefined : process.env.DSH_DESKTOP_MANDATORY_UPDATE_CONFIG
  const policyInput: unknown = app.isPackaged
    ? ('dshMandatoryUpdatePolicy' in manifest ? manifest.dshMandatoryUpdatePolicy : undefined)
    : developmentPolicy === undefined ? undefined : JSON.parse(developmentPolicy) as unknown
  const policyConfig = resolveDesktopPolicyConfig(policyInput, !app.isPackaged)
  if (policyConfig !== undefined) {
    if (policyConfig.authentication === 'feishu-test') {
      policyAuth = new DesktopPolicyTestAuth(
        policyConfig.origin, policyConfig.allowedAuthOrigins, locale,
        () => mandatoryUI?.confirmationWindow ?? currentMainWindow(),
        (event) => { console.info(`desktop policy authentication: ${event}`); updateJournal?.action(`policy-login-${event}`) },
      )
    }
    if (!['win32', 'darwin'].includes(process.platform) || !['x64', 'arm64'].includes(process.arch)) {
      throw new Error('desktop policy: unsupported platform')
    }
    let wasBlocking = false
    mandatoryPolicy = new DesktopMandatoryUpdatePolicy(policyConfig, {
      platform: process.platform as 'win32' | 'darwin', arch: process.arch as 'x64' | 'arm64',
      channel: updateChannel,
      bundledDshVersion: app.isPackaged ? readDesktopRuntime(resources.dsh).release.version : app.getVersion(),
    }, (state) => {
      if (state.error !== 'authentication-required') policyAuthenticationQueued = false
      if (state.blocking) {
        if (!wasBlocking) skydive.suspend()
        for (const controller of ordinaryDialogs) controller.abort()
        if (!wasBlocking) updateDialog.cancel()
      }
      mandatoryUI?.sync()
      if (state.blocking && !wasBlocking) void updateSchedule.check(false, true).catch((e: unknown) => { console.error(e) })
      wasBlocking = state.blocking
    }, policyAuth?.request, () => desktopClientMetadata(locale.id))
    const policy = mandatoryPolicy
    mandatoryUI = new DesktopMandatoryUpdateWindow({
      overlays: updateOverlays, preload: fileURLToPath(new URL('./preload-mandatory.cjs', import.meta.url)),
      locale, allowedPageOrigins: policyConfig.allowedPageOrigins, parent: () => mainWindow,
      policy: () => policy.state, update: () => updates.state,
      refresh: async () => { await Promise.all([checkPolicyManually(), updateSchedule.check(true)]) },
      download: downloadUpdate, install: version => updates.install(version),
    })
    void mandatoryPolicy.check('launch').then((state) => {
      if (app.isPackaged && state.error === 'authentication-required' && !isQuitting()) queuePolicyAuthentication()
    }).catch((error: unknown) => { console.error(error) })
  }
  automaticCheck()
  await reconcileBackend().catch(() => undefined)
  if (isQuitting()) return
  const window = currentMainWindow()
  if (window !== undefined && development && process.env.DSH_DESKTOP_OPEN_DEVTOOLS !== '0') openDevToolsOnce(window)
  publishUpdate(updateState)
}

const ownsDesktopInstance = claimDesktopSingleInstance(app, () => { focusPrimaryWindow() })

if (ownsDesktopInstance) {
  void app.whenReady().then(main).catch(async (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    console.error(error)
    const diagnosticFile = process.env.DSH_DESKTOP_DIAGNOSTIC_FILE
    if (diagnosticFile !== undefined) {
      await writeFile(diagnosticFile, `${error instanceof Error ? error.stack ?? message : message}\n`).catch(() => undefined)
    }
    reportFatal(error, 'main')
  }).catch((error: unknown) => { console.error(error); app.exit(1) })
}
