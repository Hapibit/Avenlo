/** Electron shell: desktop project ownership, custom protocol, windows, and lifecycle. */

import type { ProductEvent, ProductEventMap } from '@deepseek-ai/dsh-client-product-analytics/types'
import type { DesktopChannelState } from '@deepseek-ai/dsh-client-ui-settings-general/types'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  app, nativeTheme, powerMonitor, protocol, session, shell,
  type BrowserWindow, type IpcMainInvokeEvent,
} from 'electron'
import { DesktopBackendController } from './backend-controller.ts'
import { DesktopBrowserGuests } from './browser-guests.ts'
import { desktopClientVersion } from './client-metadata.ts'
import { DesktopCommandManager } from './command-management.ts'
import { pruneCrashReports } from './crash-report.ts'
import { installDesktopDirectoryPicker } from './directory-picker.ts'
import { installDesktopFileDrag } from './file-drag.ts'
import { DesktopHostProcess, DesktopHostUncleanExitError } from './host-process.ts'
import {
  assertDesktopSender,
  DESKTOP_IPC,
  resolveDesktopCompanionEnabled,
  SCHEME,
  type DesktopPetLocaleId,
  type DesktopUpdateState,
} from './ipc.ts'
import { installDesktopShortcuts } from './keyboard.ts'
import { adoptMovedAppImage, installLinuxAppImageEntry } from './linux-appimage-entry.ts'
import { readDesktopLocaleCache, writeDesktopLocaleCache } from './locale-cache.ts'
import {
  desktopUpdateReadyConfirmation,
  desktopUpdateWarning,
  formatDesktopMessage,
  resolveDesktopLocale,
  resolveDesktopStartupLocale,
} from './locale.ts'
import { readDesktopLoginShellEnvironment, resolveDesktopLoginShellConfig } from './login-shell-environment.ts'
import {
  developmentHostInspectPort,
  developmentPrimaryRuntime,
  resolveProtocolRequest,
  resolveRuntimeResources,
  sendHibernateRpc,
} from './main-helpers.ts'
import { registerMainIpcHandlers } from './main-ipc-handlers.ts'
import { installMainMandatoryPolicy, type MainMandatoryPolicyHandles } from './main-mandatory-policy.ts'
import { createMainShellChrome, hasPackagedUpdateSource, type MainShellChrome } from './main-menu-and-tray.ts'
import { installMainCompanionServices, type MainCompanionServices } from './main-pet-skydive.ts'
import { createMainRecoveryController } from './main-recovery.ts'
import { createMainUpdateOrchestrator } from './main-updates.ts'
import {
  bindPrimaryWindowLifecycle,
  chromeFallbackFill,
  createDesktopWindow,
  createLinuxWindowDismissController,
  createMemoryHygieneForWindow,
  platformLoginUrl,
} from './main-window-factory.ts'
import { type DesktopHibernateReason, type DesktopMemoryHygieneController } from './memory-hygiene.ts'
import { installDisplayMediaPermissions, installMicrophonePermissions, type WebRtcStreamViewport } from './microphone-permissions.ts'
import { resolveDesktopPaths } from './paths.ts'
import { DesktopPlatformView } from './platform-view.ts'
import { DesktopProjectManager } from './project-manager.ts'
import { readDesktopRuntime } from './runtime-tree.ts'
import { readDesktopSettings } from './settings.ts'
import { createDesktopSharedTextures } from './shared-texture/main.ts'
import { claimDesktopSingleInstance } from './single-instance.ts'
import { configurationFailure } from './update-configuration.ts'
import { DesktopUpdateCoordinator } from './update-coordinator.ts'
import { DesktopUpdateDialog, type UpdateDialogOptions } from './update-dialog.ts'
import { DesktopUpdatePreparationError } from './update-error.ts'
import { DesktopUpdateJournal } from './update-journal.ts'
import { DesktopUpdateOverlays } from './update-overlay.ts'
import { presentDesktopUpdate } from './update-presentation.ts'
import { DesktopUpdateSchedule, resolveDesktopUpdateScheduleConfig } from './update-schedule.ts'
import { DesktopUpdateSettings, type DesktopUpdateConfigVersion } from './update-settings.ts'
import { prepareDesktopUpdateWindow } from './update-window.ts'
import { removeLegacyHostCookies } from './web-document.ts'
import { connectDesktopWelcome, type DesktopWelcomeBackend } from './welcome-backend.ts'

let appImageWork = Promise.resolve()
let canMoveImage = (): boolean => true

function appImageDataHome(): string {
  const data = process.env.XDG_DATA_HOME
  return data && isAbsolute(data) ? data : join(app.getPath('home'), '.local', 'share')
}

let focusPrimaryWindow = (_secondLaunch?: boolean): void => {}
let dismissPetForRecovery = (): void => {}
let stopForRecovery = async (): Promise<void> => { await mainRecovery.stopOperationReports() }
let shuttingDown = false
/**
 * Set by quit entries that must not ask: crash recovery exit and restart, and the
 * development restart command. The installer handoff has its own before-quit branch.
 */
let skipQuitConfirmation = false
let windowsLanguage: string | undefined = readDesktopLocaleCache(app.getPath('userData'))
/**
 * Whether the backend has reached ready: false until the first ready, back to
 * false when a restart returns it to starting, frozen during shutdown so a
 * failure while tearing down a ready backend still reads as `running`.
 */
let backendReady = false

// Platform-conventional logs directory (macOS ~/Library/Logs/<name>, otherwise under userData);
// set before ready so the first fatal report already resolves under it.
app.setAppLogsPath()
if (typeof app.commandLine.appendSwitch === 'function') {
  app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')
}

if (process.platform === 'linux' && app.isPackaged) {
  app.on('browser-window-created', (_event, window) => {
    window.setIcon(join(process.resourcesPath, 'icon.png'))
  })
}

function currentDesktopLocale(): ReturnType<typeof resolveDesktopLocale> {
  return resolveDesktopLocale(windowsLanguage ?? app.getLocale())
}
/** Quit without the task confirmation; the caller has already decided the application must stop. */
function quitWithoutConfirmation(): void {
  skipQuitConfirmation = true
  app.quit()
}

const mainRecovery = createMainRecoveryController({
  currentDesktopLocale,
  isShuttingDown: () => shuttingDown,
  setShuttingDown: (value) => { shuttingDown = value },
  isBackendReady: () => backendReady,
  quitWithoutConfirmation,
  getDismissPetForRecovery: () => dismissPetForRecovery,
  getStopForRecovery: () => stopForRecovery,
})
const { recovery, rendererConsole, stopOperationReports, reportFatal } = mainRecovery

protocol.registerSchemesAsPrivileged([{
  scheme: SCHEME,
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    corsEnabled: true,
    stream: true,
    codeCache: true,
  },
}])

async function main(): Promise<void> {
  const manifest: unknown = JSON.parse(await readFile(join(app.getAppPath(), 'package.json'), 'utf8'))
  const defaultChannel = typeof manifest === 'object' && manifest !== null
    && 'dshDesktopUpdateChannel' in manifest && manifest.dshDesktopUpdateChannel === 'develop' ? 'develop' : 'stable'
  const desktopSettings = await readDesktopSettings(app.getPath('userData'), defaultChannel)
  void pruneCrashReports(app.getPath('logs'))
  const journalDirectory = process.env.DSH_DESKTOP_UPDATE_JOURNAL_DIR
  const updateJournal = journalDirectory === undefined ? undefined : new DesktopUpdateJournal(journalDirectory, app.getVersion())
  const resources = resolveRuntimeResources()
  const paths = resolveDesktopPaths()
  const development = !app.isPackaged
  const primaryRuntime = development
    ? developmentPrimaryRuntime()
    : join(process.resourcesPath, 'runtime', 'primary-runtime')
  const activeProject = paths.profile
  const manager = new DesktopProjectManager(paths, resources)
  // Dock and Finder launches inherit only launchd's environment; every Host shares one login-shell read.
  const loginShellRead = new AbortController()
  // The probe runs in its own process group, which outlives Desktop unless the read is aborted.
  app.on('will-quit', () => { loginShellRead.abort() })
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
  const shellChromeRef: { current?: MainShellChrome } = {}
  const refreshApplicationMenu = (): void => { shellChromeRef.current?.refreshApplicationMenu() }

  const installFileDrag = (): (() => Promise<void>) => installDesktopFileDrag(
    event => assertProductSender(event),
    (address, signal) => {
      const host = backend.host
      if (host === undefined) return Promise.reject(new Error('File drag Host unavailable'))
      return host.resolveDragResource(address, signal)
    },
  )
  const fileDragCleanups = new Set([installFileDrag()])
  let fileDragStopped = false
  const disposeFileDrag = async (): Promise<void> => {
    fileDragStopped = true
    const results = await Promise.allSettled([...fileDragCleanups].map(async (release) => {
      await release()
      fileDragCleanups.delete(release)
    }))
    const failure = results.find(result => result.status === 'rejected')
    if (failure?.status === 'rejected') throw failure.reason
  }
  let enteredWorkspace = false
  // NSIS passes --updated when it launches the application after installation.
  let raiseAfterUpdate = process.platform === 'win32' && process.argv.includes('--updated')
  let shellInstallerOwnsQuit = false
  let requireCleanStop = false
  let updateStoppedHost = false
  let updateStopFailure: DesktopHostUncleanExitError | undefined
  let updateState: DesktopUpdateState = { phase: 'idle' }
  let appImagePathLocked = false
  canMoveImage = () => !quitting && !shellInstallerOwnsQuit && !appImagePathLocked
  let channelState: DesktopChannelState | undefined
  const updatePresentation = (state: DesktopUpdateState) => ({
    ...presentDesktopUpdate(state),
    ...(channelState?.error === undefined ? {} : { configurationError: channelState.error }),
  })
  const systemLanguages = app.getPreferredSystemLanguages()
  let locale = windowsLanguage === undefined
    ? resolveDesktopStartupLocale(null, systemLanguages) : resolveDesktopLocale(windowsLanguage)
  windowsLanguage = locale.id
  const mandatoryRef: { current: MainMandatoryPolicyHandles } = {
    current: { mandatoryPolicy: undefined, mandatoryUI: undefined, policyAuth: undefined },
  }
  /**
   * The operating system is ending the session: the quit skips its confirmation. Windows sets it
   * on the definitive session-end message. macOS sets it on the power-off notification, which
   * another application can still cancel, so the next focus or show of the main window clears it.
   */
  let sessionEnding = false
  const isQuitting = (): boolean => quitting
  const currentMainWindow = (): BrowserWindow | undefined => mainWindow
  const ordinaryDialogs = new Set<AbortController>()
  const currentDialogWindow = (): BrowserWindow | undefined => mainWindow
  const updateOverlays = new DesktopUpdateOverlays()
  const updateDialog = new DesktopUpdateDialog(
    fileURLToPath(new URL('./preload-update-dialog.cjs', import.meta.url)),
    () => locale,
    updateOverlays,
  )
  const isMandatory = (): boolean => mandatoryRef.current.mandatoryPolicy?.state.blocking === true
  const ordinaryMessageBox = async (
    options: UpdateDialogOptions,
    parent = currentDialogWindow(),
  ): Promise<Electron.MessageBoxReturnValue> => {
    const controller = new AbortController()
    ordinaryDialogs.add(controller)
    try {
      if (parent === undefined) return { response: options.cancelId ?? 0, checkboxChecked: false }
      return await updateDialog.show(parent, { ...options, signal: controller.signal })
    } finally { ordinaryDialogs.delete(controller) }
  }
  // Copy comes from the same locale as the update prompts so the dialog
  // chrome and its content never mix languages.
  const showAbout = async (): Promise<void> => {
    await ordinaryMessageBox({
      type: 'info',
      title: locale.messages.aboutMenu,
      message: locale.messages.aboutProduct,
      detail: formatDesktopMessage(locale.messages.aboutVersion, { version: app.getVersion() }),
      buttons: [locale.messages.updateAcknowledge],
      cancelId: 0,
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
  const companionRef: { current: MainCompanionServices | undefined } = { current: undefined }
  let reportedLaunch = false
  let analyticsEnabled = false
  const track = async <K extends keyof ProductEventMap>(eventName: K, attributes: ProductEventMap[K]): Promise<void> => {
    const event = { eventName, attributes, timestamp: Date.now() } as ProductEvent
    try {
      if (analyticsEnabled) await welcomeBackend?.report(event)
    } catch (error: unknown) {
      console.warn('desktop analytics: failed to deliver event', error)
    }
  }
  let stopAccount: (() => void) | undefined
  let openedAttempt: string | undefined
  let returnedAttempt: string | undefined
  const assertProductSender = (event: IpcMainInvokeEvent): BrowserWindow => {
    assertDesktopSender(event, ['app'])
    if (mainWindow === undefined || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents
      || event.senderFrame === null || event.senderFrame !== mainWindow.webContents.mainFrame) {
      throw new Error('dsh desktop: rejected IPC from an unowned renderer')
    }
    return mainWindow
  }
  const textures = createDesktopSharedTextures(app.getAppPath(), () => mainWindow)
  app.on('child-process-gone', (_event, details) => {
    // A new GPU process can composite on another adapter.
    if (details.type === 'GPU') {
      companionRef.current?.pet.handleGpuProcessGone()
      void textures.reset({ gpuProcessGone: true }).catch((error: unknown) => {
        console.error('Shared textures could not reset after GPU exit', error)
      })
    }
  })
  let navigation: { window: BrowserWindow; url: string; promise: Promise<void> } | undefined
  const navigateMain = (url: string): Promise<void> => {
    const window = mainWindow
    if (quitting || window === undefined || window.isDestroyed()) return Promise.resolve()
    if (navigation?.window === window && navigation.url === url) return navigation.promise
    const next = { window, url, promise: Promise.resolve() }
    next.promise = window.loadURL(url).catch((error: unknown) => {
      if (quitting || shuttingDown || window.isDestroyed() || navigation !== next
        || (error instanceof Error && 'code' in error && error.code === 'ERR_ABORTED')) return
      navigation = undefined
      throw error
    })
    navigation = next
    return next.promise
  }
  const platformView = new DesktopPlatformView(
    join(app.getAppPath(), 'lib', 'preload-platform-account.cjs'),
    () => locale.id === 'zh-CN' ? 'zh_CN' : 'en_US',
    process.platform === 'win32' || process.platform === 'linux' ? process.platform : 'darwin',
    owner => isMandatory() || updateOverlays.input(owner).blocked,
  )
  const backend = new DesktopBackendController((onFailure) => {
    const host = new DesktopHostProcess(resources.node, resources.dsh, activeProject, {
      inspectPort: developmentHostInspectPort(development),
      environment: { ...hostEnvironment, DSH_CLIENT_VERSION: desktopClientVersion() },
      primaryRuntime,
      packageManager: resources,
      frameReceiverPath: resources.frameReceiverPath,
      channels: [textures.channel],
      onFailure(error) {
        void textures.dispose().catch((closeError: unknown) => { console.error('Shared texture cleanup failed', closeError) })
        onFailure(error)
      },
      onPlatformSession: (next) => { platformView.setSession(next) },
      onPluginOperation(record) {
        mainRecovery.enqueuePluginOperation(record)
      },
    })
    return {
      start: async () => {
        const ready = await host.start()
        const cookie = ready.authenticationCookie
        hostCookie = cookie
        hostUrl = ready.url
        void removeLegacyHostCookies(session.defaultSession.cookies, ready.url)
          .catch((error: unknown) => { console.error('desktop: legacy Host cookie cleanup failed', error) })
        if (ready.injections === undefined) throw new Error('Desktop Host did not provide boot injections')
        injections = ready.injections
        welcomeBackend = connectDesktopWelcome(ready.url, cookie)
        analyticsEnabled = await welcomeBackend.analyticsEnabled().catch((error: unknown) => {
          console.warn('desktop: failed to read analytics preference; defaulting to disabled', error)
          return false
        })
        if (companionRef.current?.available === true && (process.env.VITEST === undefined || process.env.DSH_TEST_ENABLE_CODRIVE_BRIDGE === '1')) {
          void companionRef.current.connectIfHostSupportsObservation(ready.url, cookie).catch((err: unknown) => { console.warn('desktop: observation extension probe failed', err instanceof Error ? err.name : typeof err) })
        }
        if (!reportedLaunch) { reportedLaunch = true; void track('desktop_app_launch', {}) }
        stopAccount?.()
        const accountBackend = welcomeBackend.account
        stopAccount = accountBackend.watch((state) => {
          if (quitting) return
          const attempt = state.attempt
          if (attempt?.phase === 'waiting-browser' && attempt.authorizeUrl !== undefined && openedAttempt !== attempt.id) {
            openedAttempt = attempt.id
            void shell.openExternal(platformLoginUrl(attempt.authorizeUrl)).catch((error: unknown) => {
              console.warn('desktop account: failed to open login URL', error)
            })
          }
          if ((attempt?.phase === 'failed' || attempt?.phase === 'expired') && returnedAttempt !== attempt.id) {
            returnedAttempt = attempt.id
            focusPrimaryWindow()
          }
        }, () => {
          // The stream reconnects; a transport failure does not change account state.
        }, () => {
          // Avenlo stays in the main workspace instead of opening the upstream DeepSeek sign-in window.
        }, (enabled) => { analyticsEnabled = enabled })
      },
      stop: async () => {
        companionRef.current?.disconnectObservation()
        hostUrl = undefined
        hostCookie = undefined
        analyticsEnabled = false
        stopAccount?.()
        try { await host.stop(requireCleanStop) }
        catch (error) {
          if (!requireCleanStop || !(error instanceof DesktopHostUncleanExitError)) throw error
          // Installation still rejects the unsuccessful task teardown after resources are released.
          updateStopFailure = error
        } finally {
          // A cleanup failure must not replace the stop outcome.
          await textures.dispose().catch((error: unknown) => { console.error('Shared texture cleanup failed', error) })
        }
      },
      updateTasks: (action: 'inspect' | 'lock' | 'unlock') => host.updateTasks(action),
      inspectQuit: () => host.inspectQuit(),
      resolveDragResource: (address: string, signal?: AbortSignal) => host.resolveDragResource(address, signal),
    }
  }, (state) => {
    if (state.phase === 'error') reportFatal(state.failure, 'host')
    else if (!shuttingDown) backendReady = state.phase === 'ready'
  })

  const channelSettings = new DesktopUpdateSettings(app.getPath('userData'), defaultChannel)
  const initialChannel = await channelSettings.load()
  let configVersion: DesktopUpdateConfigVersion = initialChannel.kind === 'ready' ? initialChannel.configVersion : '0'
  channelState = {
    channel: initialChannel.kind === 'ready' ? initialChannel.channel : null,
    unlocked: initialChannel.kind === 'ready' ? initialChannel.unlocked : false,
    changing: false,
    ...(initialChannel.kind === 'error' ? { error: configurationFailure(initialChannel.error) } : {}),
  }
  const updateChannel = initialChannel.kind === 'ready' ? initialChannel.channel : 'stable'
  let cachedBundledDshVersion: string | undefined
  const readBundledDshVersion = (): string =>
    cachedBundledDshVersion ??= app.isPackaged ? readDesktopRuntime(resources.dsh).release.version : app.getVersion()

  const publishChannel = (state: DesktopChannelState): DesktopChannelState => {
    channelState = state
    const window = mainWindow
    if (window !== undefined && !window.isDestroyed() && (typeof window.webContents.isDestroyed !== 'function' || !window.webContents.isDestroyed())) {
      const presentation = updatePresentation(updates.state)
      window.webContents.send(DESKTOP_IPC.updatesChannelChanged, state)
      window.webContents.send(DESKTOP_IPC.updatesPresentation, presentation)
    }
    return state
  }

  const updateOrchestrator = createMainUpdateOrchestrator({
    getUpdates: () => updates,
    getUpdateSchedule: () => updateSchedule,
    getDownloadUpdate: () => downloadUpdate,
    channelSettings,
    updateDialog,
    ordinaryDialogs,
    ordinaryMessageBox,
    updateJournal,
    allowTestAuthPopupWindow: desktopSettings.updates.allowTestAuthPopupWindow,
    getLocale: () => locale,
    isMandatory,
    isQuitting,
    getDialogWindow: currentDialogWindow,
    getMandatoryPolicy: () => mandatoryRef.current.mandatoryPolicy,
    getMandatoryUI: () => mandatoryRef.current.mandatoryUI,
    getPolicyAuth: () => mandatoryRef.current.policyAuth,
    getChannelState: () => channelState,
    setChannelState: (next) => { channelState = next },
    publishChannel,
    setConfigVersion: (next) => { configVersion = next },
  })

  const publishUpdate = (state: DesktopUpdateState): DesktopUpdateState => {
    updateJournal?.state(state)
    updateState = state
    mandatoryRef.current.mandatoryUI?.sync()
    const window = mainWindow
    if (window !== undefined && !window.isDestroyed() && (typeof window.webContents.isDestroyed !== 'function' || !window.webContents.isDestroyed())) {
      window.webContents.send(DESKTOP_IPC.updatesPresentation, updatePresentation(state))
    }
    if (state.phase === 'error' && state.failedOperation !== 'check' && state.failedOperation !== 'configuration') {
      if (state.failedOperation === 'install' && fileDragStopped && !quitting) {
        fileDragCleanups.add(installFileDrag())
        fileDragStopped = false
      }
      const restoreHost = state.failedOperation === 'install' && updateStoppedHost && !quitting
      if (state.failedOperation === 'install' && !quitting) {
        mainRecovery.resetOperationReportStop(shuttingDown)
      }
      shellInstallerOwnsQuit = false
      updateStoppedHost = false
      if (restoreHost) {
        // Only confirmed process exit permits replacement before another installation confirmation.
        const hostReady = backend.start(prepareHostEnvironment)
        startup = hostReady
        const recoveryPromise = hostReady.then(async () => {
          if (quitting) return
          // A replacement Host can have a new port, cookie, or boot injections even at the same URL.
          navigation = undefined
          await navigateMain(applicationUrl)
          if (backend.host !== undefined) updateJournal?.action('workspace-ready')
        })
        workspaceRecovery = recoveryPromise
        void recoveryPromise.catch((error: unknown) => { reportFatal(error, 'main') }).finally(() => {
          if (startup === hostReady) startup = undefined
          if (workspaceRecovery === recoveryPromise) workspaceRecovery = undefined
        })
      }
      void updateOrchestrator.showUpdateFailure(state).catch((error: unknown) => { console.error(error) })
    }
    return state
  }

  const readWelcomeState = async () => {
    if (backend.host === undefined || welcomeBackend === undefined) throw new Error('desktop welcome: backend unavailable')
    return welcomeBackend.read()
  }
  stopForRecovery = async () => {
    const reports = stopOperationReports()
    try { await backend.close() }
    finally { await Promise.all([mainRecovery.drainOperationJournal(500), reports]) }
  }

  const reconcileBackend = (): Promise<void> => {
    startup ??= (async () => {
      await navigateMain(applicationUrl)
      await backend.start(async () => {
        await Promise.all([manager.applyRelease(), prepareHostEnvironment()])
      })
      if (backend.host !== undefined) await openInitialWindow()
      if (backend.host !== undefined) updateJournal?.action('workspace-ready')
      // The existing Web document resumes through the boot IPC response.
    })().catch((error: unknown) => {
      updateJournal?.action('workspace-failed')
      reportFatal(error, 'main')
      throw error
    }).finally(() => { startup = undefined })
    return startup
  }

  const AVENLO_AUTO_UPDATE_ENABLED = process.env.AVENLO_DESKTOP_AUTO_UPDATE === '1' || hasPackagedUpdateSource()
  const updates = new DesktopUpdateCoordinator(
    publishUpdate,
    async () => {
      await commandManager.idle()
      await workspaceRecovery
      await startup?.catch((error: unknown) => {
        console.warn('desktop update: ignoring failed startup before update install', error)
      })
      const host = backend.host
      if (host === undefined) throw new DesktopUpdatePreparationError('tasks-unavailable', locale.messages.updateTasksUnavailable)
      const warning = desktopUpdateWarning(locale.messages, await host.updateTasks('inspect'))
      const parent = currentDialogWindow()
      if (parent === undefined || !await prepareDesktopUpdateWindow(parent, locale.messages.updateFullscreenTimeout)) return false
      const ready = desktopUpdateReadyConfirmation(locale.messages, updates.state.version ?? '', process.platform)
      const confirmation: Electron.MessageBoxOptions = {
        type: warning ? 'warning' : 'info',
        title: locale.messages.updateTitle,
        message: warning?.message ?? ready.message,
        detail: warning?.detail ?? ready.detail,
        buttons: warning ? [warning.primary, locale.messages.updateLater] : [locale.messages.installAndRestart],
        defaultId: 1,
        cancelId: 1,
      }
      if (isMandatory()) {
        if (!await mandatoryRef.current.mandatoryUI?.confirm(updates.state.version ?? '', warning)) return false
      } else {
        const result = await updateDialog.show(parent, confirmation)
        if (result.response !== 0 || isMandatory()) return false
      }
      // The update lock rejects new HTTP requests, including analytics intake.
      await track('desktop_upgrade_install_restart_click', {})
      if (backend.host !== host) throw new DesktopUpdatePreparationError('tasks-unavailable', locale.messages.updateTasksUnavailable)
      // Freeze new moves only after confirmation and drain moves accepted while the dialog was open.
      appImagePathLocked = true
      try {
        if (launchIdentity) await appImageWork
        const stillActive = await host.updateTasks('lock')
        mandatoryRef.current.mandatoryUI?.preparingRestart(stillActive !== null)
        // The embedded Platform document holds credentials issued by the Host that is about to stop.
        await platformView.closeAndWait()
        await disposeFileDrag().catch((error: unknown) => { console.error(error) })
        requireCleanStop = true
        updateStopFailure = undefined
        await Promise.all([backend.stop(), stopOperationReports()])
        updateStoppedHost = true
        // The backend's async cleanup callback can assign this after the reset above.
        const stopFailure = updateStopFailure as DesktopHostUncleanExitError | undefined
        if (stopFailure !== undefined) throw new DesktopUpdatePreparationError('stop-failed', locale.messages.updateStopFailed, stopFailure.message)
        await mainRecovery.drainOperationJournal(500)
        updateJournal?.action('install-confirmed')
        shellInstallerOwnsQuit = true
      } catch (error) {
        mainRecovery.resetOperationReportStop(shuttingDown)
        if (!updateStoppedHost) await host.updateTasks('unlock').catch((unlockError: unknown) => { console.error(unlockError) })
        throw error
      } finally {
        appImagePathLocked = false
        requireCleanStop = false
      }
      return true
    },
    undefined,
    () => AVENLO_AUTO_UPDATE_ENABLED && app.isPackaged && existsSync(join(process.resourcesPath, 'app-update.yml')),
    undefined,
    (success, reason) => { void track('desktop_upgrade_download_result', { is_success: success, ...reason === undefined ? {} : { error_reason: reason } }) },
    updateChannel,
    undefined,
    () => ({ configVersion, unlocked: channelState?.unlocked ?? false, bundledDshVersion: readBundledDshVersion() }),
  )

  if (initialChannel.kind === 'error') updates.suspendConfiguration(initialChannel.error.path)
  const updateSchedule = new DesktopUpdateSchedule(
    updates,
    resolveDesktopUpdateScheduleConfig(process.env),
    undefined,
    undefined,
    () => AVENLO_AUTO_UPDATE_ENABLED,
  )

  const windowShown = (): Promise<void> => new Promise((resolve) => {
    const window = currentDialogWindow()
    if (window === undefined || window.isDestroyed() || window.isVisible()) { resolve(); return }
    window.once('show', () => { resolve() })
    window.once('closed', () => { resolve() })
  })

  const downloadUpdate = async (version: string, revision = updates.revision): Promise<DesktopUpdateState> => {
    void track('desktop_upgrade_click', {})
    updateJournal?.action('download-requested')
    const state = await updates.download(version, revision)
    if (state.phase !== 'ready' || quitting) return state
    // Only a completed user-driven download opens this prompt; cancelling installation does not reopen it.
    // A confirmation on a hidden window would go unseen, so it waits for the next show; the mandatory
    // flow keeps its own taskbar and Dock attention instead.
    if (!isMandatory()) await windowShown()
    // A quit can begin while the show is awaited.
    if (isQuitting()) return state
    return updates.install(version, revision)
  }

  const petLocale = (): DesktopPetLocaleId => (locale.id === 'zh-CN' ? 'zh' : 'en')
  const companion = installMainCompanionServices({
    enabled: resolveDesktopCompanionEnabled(process.env),
    env: process.env,
    getMainWindow: currentMainWindow,
    assertProductSender,
    isSkydiveBlocked: () => quitting || sessionEnding || isMandatory() || shellInstallerOwnsQuit,
    petLocale,
    onBackgroundWorkActiveChange: (active) => { mainWindowMemoryHygiene?.onBackgroundWorkStateChanged(active) },
    onPetVisibilityChange: () => { shellChromeRef.current?.relabelTray() },
  })
  companionRef.current = companion
  dismissPetForRecovery = companion.dispose

  protocol.handle(SCHEME, request => resolveProtocolRequest(
    request, resources, companion.pet, () => backend.host !== undefined, () => hostUrl, () => hostCookie,
  ))

  const linuxWindowDismiss = createLinuxWindowDismissController({
    isQuitting,
    isShellInstallerOwnsQuit: () => shellInstallerOwnsQuit,
    isSessionEnding: () => sessionEnding,
    isRecoveryActive: () => recovery.active,
    isUpdateDialogOpen: () => updateDialog.isOpen,
    focusUpdateDialog: () => { updateDialog.focus() },
    linuxTrayEnabled: desktopSettings.linuxTrayEnabled,
    hasTray: () => shellChromeRef.current?.hasTray() ?? false,
    ensureDesktopTray: () => { shellChromeRef.current?.createDesktopTray() },
    getMainWindow: currentMainWindow,
  })

  let boundDisplayMediaViewport: WebRtcStreamViewport | undefined
  installDesktopDirectoryPicker(() => mainWindow)
  installMicrophonePermissions(session.defaultSession, () => mainWindow?.webContents)
  installDisplayMediaPermissions(
    session.defaultSession,
    () => mainWindow?.webContents,
    undefined,
    undefined,
    (viewport) => { boundDisplayMediaViewport = viewport },
  )
  const shortcuts = installDesktopShortcuts(
    () => mainWindow,
    app.getPath('userData'),
    process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux',
    refreshApplicationMenu,
    window => updateOverlays.input(window),
    process.platform === 'linux' ? (window) => { linuxWindowDismiss.dismissLinuxWindow(window, () => false) } : undefined,
  )
  app.on('will-quit', () => { shortcuts.dispose() })

  registerMainIpcHandlers({
    applicationUrl,
    systemLanguages,
    getMainWindow: currentMainWindow,
    assertProductSender,
    getStartup: () => startup,
    hasBackendHost: () => backend.host !== undefined,
    getHostUrl: () => hostUrl,
    getHostCookie: () => hostCookie,
    getInjections: () => injections,
    reportFatal,
    browserGuests,
    platformView,
    textures,
    getWelcomeBackend: () => welcomeBackend,
    readWelcomeState,
    getLocale: () => locale,
    applyLocale: (next) => {
      locale = next
      platformView.notifyLocaleChanged()
      windowsLanguage = locale.id
      refreshApplicationMenu()
      if (companion.available) companion.syncPetLocales()
    },
    petLocale,
    getChannelState: () => channelState,
    changeChannel: updateOrchestrator.changeChannel,
    getUpdatePresentation: () => updatePresentation(updates.state),
    getBoundDisplayMediaViewport: () => boundDisplayMediaViewport,
    openUpdatePrompt: () => updateOrchestrator.openUpdatePrompt(),
  })

  const automaticCheck = (): void => {
    if (!AVENLO_AUTO_UPDATE_ENABLED || quitting) return
    void mandatoryRef.current.mandatoryPolicy?.check('foreground-or-resume').catch((error: unknown) => { console.error(error) })
    void updateSchedule.check().catch((error: unknown) => { console.error(error) })
  }
  const onPowerPause = (reason: 'lock-screen' | 'suspend'): void => {
    if (quitting || shuttingDown) return
    if (companion.available) companion.skydive.suspend()
    if (mainWindowMemoryHygiene !== undefined) mainWindowMemoryHygiene.onSystemPowerPause(reason)
    else void hibernateObservationWorkers(reason)
  }
  const onLockScreen = (): void => { onPowerPause('lock-screen') }
  const onSuspend = (): void => { onPowerPause('suspend') }
  const onUnlockScreen = (): void => { if (!quitting && !shuttingDown && companion.available) companion.pet.reconcileAfterResume() }
  const onResume = (): void => { automaticCheck(); onUnlockScreen() }
  powerMonitor.on('resume', onResume); powerMonitor.on('unlock-screen', onUnlockScreen)
  powerMonitor.on('lock-screen', onLockScreen); powerMonitor.on('suspend', onSuspend)
  app.on('will-quit', () => {
    companion.dispose()
    mainWindowMemoryHygiene?.dispose()
    mainWindowMemoryHygiene = undefined
    updateSchedule.dispose()
    powerMonitor.off('resume', onResume); powerMonitor.off('unlock-screen', onUnlockScreen)
    powerMonitor.off('lock-screen', onLockScreen); powerMonitor.off('suspend', onSuspend)
    updates.dispose()
  })

  const shellChrome = await createMainShellChrome({
    development,
    currentDesktopLocale,
    shortcuts,
    commandManager,
    pet: companion.pet,
    isEnteredWorkspace: () => enteredWorkspace,
    isMandatory,
    isQuitting,
    showAbout,
    openUpdatePrompt: updateOrchestrator.openUpdatePrompt,
    quitWithoutConfirmation,
    focusPrimaryWindow: (secondLaunch) => { focusPrimaryWindow(secondLaunch) },
    getMainWindow: currentMainWindow,
    getDialogWindow: currentDialogWindow,
    inspectQuit: () => backend.host?.inspectQuit(),
    ordinaryMessageBox,
    focusUpdateDialog: () => { updateDialog.focus() },
    linuxTrayEnabled: desktopSettings.linuxTrayEnabled,
  })
  shellChromeRef.current = shellChrome
  const { backgroundNotice, quitConfirmation } = shellChrome

  const createMainWindow = (): BrowserWindow => {
    mainWindowMemoryHygiene?.dispose()
    const window = createDesktopWindow(appPreload, false, true, currentDesktopLocale)
    mainWindow = window
    const memoryHygiene = createMemoryHygieneForWindow(window, hibernateObservationWorkers, companion.isBackgroundWorkActive)
    mainWindowMemoryHygiene = memoryHygiene
    const resetTextures = (context: string): void => {
      void textures.reset().catch((error: unknown) => { console.error(context, error) })
    }
    bindPrimaryWindowLifecycle(window, {
      memoryHygiene,
      browserGuests,
      shortcuts,
      linuxWindowDismiss,
      backgroundNotice,
      rendererConsole,
      isQuitting,
      isShellInstallerOwnsQuit: () => shellInstallerOwnsQuit,
      isSessionEnding: () => sessionEnding,
      setSessionEnding: (value) => { sessionEnding = value },
      isUpdateDialogOpen: () => updateDialog.isOpen,
      focusUpdateDialog: () => { updateDialog.focus() },
      onFocusAutomaticCheck: automaticCheck,
      onClosed: (closedWindow, hygiene) => {
        hygiene.dispose()
        if (mainWindowMemoryHygiene === hygiene) mainWindowMemoryHygiene = undefined
        if (mainWindow !== closedWindow) return
        mainWindow = undefined
        resetTextures('Shared texture cleanup failed')
      },
      resetTextures,
      clearNavigation: () => { navigation = undefined },
      reportFatal,
    })
    return window
  }

  const enterWorkspace = async (): Promise<void> => {
    if (quitting) return
    const window = mainWindow ?? createMainWindow()
    await navigateMain(applicationUrl)
    if (isQuitting() || recovery.active || window.isDestroyed()) return
    if (process.platform === 'win32') window.setBackgroundColor(chromeFallbackFill())
    window.show()
    const wasInWorkspace = enteredWorkspace
    enteredWorkspace = true
    if (!wasInWorkspace) refreshApplicationMenu()
    if (raiseAfterUpdate) {
      raiseAfterUpdate = false
      window.moveTop()
      window.focus()
    }
    if (development && process.env.DSH_DESKTOP_OPEN_DEVTOOLS !== '0') {
      window.webContents.openDevTools({ mode: 'detach' })
    }
  }

  const openInitialWindow = async (): Promise<void> => {
    if (quitting || recovery.active) return
    const state = await readWelcomeState()
    if (isQuitting() || backend.state.phase !== 'ready') return
    nativeTheme.themeSource = state.themePreference
    locale = resolveDesktopStartupLocale(state.localePreference, systemLanguages)
    writeDesktopLocaleCache(app.getPath('userData'), locale.id)
    windowsLanguage = locale.id
    refreshApplicationMenu()
    if (companion.available) companion.syncPetLocales()
    await enterWorkspace()
  }

  if (process.platform === 'linux' && app.isPackaged && process.env.APPIMAGE) {
    appImageWork = appImageWork.then(async () => {
      if (process.env.APPIMAGE) await installLinuxAppImageEntry(appImageDataHome(), process.env.APPIMAGE, process.resourcesPath)
    }).catch((error: unknown) => {
      console.warn('Could not register the Linux AppImage desktop entry. Check desktop-file-utils (update-desktop-database) and XDG data directory permissions.', error)
    })
    await appImageWork
  } else if (app.isPackaged || process.env.DSH_DESKTOP_DEV_APP === '1') app.setAsDefaultProtocolClient('dsh')

  focusPrimaryWindow = (secondLaunch = false) => {
    if (quitting) return
    if (isMandatory()) {
      if (mainWindow) linuxWindowDismiss.clearPendingClose(mainWindow)
      mandatoryRef.current.mandatoryUI?.focus()
      return
    }
    const window = mainWindow
    if (window === undefined || window.isDestroyed()) {
      try { createMainWindow() } catch (error) { reportFatal(error, 'main'); return }
      void (backend.state.phase === 'ready' ? openInitialWindow() : navigateMain(applicationUrl)).catch((error: unknown) => { reportFatal(error, 'main') })
      return
    }
    // Wait until initial startup finishes before activation reveals the workspace.
    if (!enteredWorkspace) return
    linuxWindowDismiss.clearPendingClose(window)
    if (window.isMinimized()) window.restore()
    else if (secondLaunch && process.platform === 'linux' && app.commandLine.getSwitchValue('ozone-platform') === 'wayland'
      && window.isVisible() && !window.isFocused()) {
      // On Ubuntu Wayland, Electron 44.11.5 reports "wayland" here even without an explicit platform flag.
      // A compositor-minimized Wayland surface can still report isMinimized() === false.
      window.hide()
    }
    window.show()
    window.focus()
  }

  app.on('open-url', (event, url) => {
    event.preventDefault()
    if (url === 'dsh://open' || url === 'dsh://open/') focusPrimaryWindow()
  })

  app.on('activate', (_event, hasVisibleWindows) => {
    if (!hasVisibleWindows) focusPrimaryWindow()
  })
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
  if (process.platform !== 'win32') powerMonitor.on('shutdown', () => { sessionEnding = true })

  const finishQuit = (): void => {
    quitting = true
    shuttingDown = true
    companion.voiceHotkey.unregister()
    updateJournal?.action('quit-requested')
    quitConfirmation.dispose()
    backgroundNotice?.dispose()
    shellChrome.disposeTray()
    mainWindowMemoryHygiene?.dispose()
    mainWindowMemoryHygiene = undefined
    companion.dispose()
    stopAccount?.()
    if (mainWindow !== undefined && !mainWindow.isDestroyed()) mainWindow.hide()
    updateSchedule.dispose()
    updateDialog.dispose()
    mandatoryRef.current.mandatoryUI?.dispose()
    void Promise.all([
      stopOperationReports(),
      Promise.resolve(mandatoryRef.current.mandatoryPolicy?.dispose()).then(() => mandatoryRef.current.policyAuth?.dispose()),
      backend.close().then(async () => { await mainRecovery.drainOperationJournal(500) }, async (error: unknown) => {
        await mainRecovery.drainOperationJournal(500)
        throw error
      }),
      platformView.dispose(),
      disposeFileDrag(),
    ].map(cleanup => cleanup.catch((error: unknown) => { console.error(error) })))
      .then(() => { app.quit() })
  }

  app.on('before-quit', (event) => {
    if (shellInstallerOwnsQuit) {
      shuttingDown = true
      companion.voiceHotkey.unregister()
      quitConfirmation.dispose()
      backgroundNotice?.dispose()
      updateJournal?.action('quit-requested')
      shellChrome.disposeTray()
      mainWindowMemoryHygiene?.dispose()
      mainWindowMemoryHygiene = undefined
      companion.dispose()
      updateDialog.dispose()
      mandatoryRef.current.mandatoryUI?.dispose()
      // Installation preparation already awaited Platform storage cleanup.
      void platformView.dispose().catch((error: unknown) => { console.error(error) })
      return
    }
    if (quitting) return
    event.preventDefault()
    if (skipQuitConfirmation || sessionEnding) { finishQuit(); return }
    void quitConfirmation.confirm().then((approved) => {
      if (!quitting && !shellInstallerOwnsQuit && approved) finishQuit()
    }).catch((error: unknown) => { console.error(error); if (!quitting && !shellInstallerOwnsQuit) finishQuit() })
  })

  mainWindow = createMainWindow()
  mandatoryRef.current = installMainMandatoryPolicy({
    manifest,
    autoUpdateEnabled: AVENLO_AUTO_UPDATE_ENABLED,
    getLocale: () => locale,
    getMainWindow: currentMainWindow,
    getDialogWindow: currentDialogWindow,
    isQuitting,
    updates,
    updateSchedule,
    updateOverlays,
    updateDialog,
    updateJournal,
    ordinaryDialogs,
    readBundledDshVersion,
    suspendSkydive: () => { companion.skydive.suspend() },
    refreshApplicationMenu,
    getChannelState: () => channelState,
    showConfigurationError: updateOrchestrator.showConfigurationError,
    checkPolicyManually: () => updateOrchestrator.checkPolicyManually(),
    downloadUpdate,
    queuePolicyAuthentication: updateOrchestrator.queuePolicyAuthentication,
    clearPolicyAuthenticationQueued: updateOrchestrator.clearPolicyAuthenticationQueued,
  })
  automaticCheck()
  await reconcileBackend().catch((error: unknown) => {
    console.warn('desktop main: initial backend reconciliation failed', error)
  })
  // Window lifecycle callbacks run while backend startup is pending.
  if (isQuitting()) return
  const window = currentMainWindow()
  if (window !== undefined && development && process.env.DSH_DESKTOP_OPEN_DEVTOOLS !== '0') {
    window.webContents.openDevTools({ mode: 'detach' })
  }
  publishUpdate(updateState)
}

const launchIdentity = process.platform === 'linux' && app.isPackaged && process.env.APPIMAGE
  ? { appImagePath: process.env.APPIMAGE, appVersion: app.getVersion() } : undefined
const ownsDesktopInstance = claimDesktopSingleInstance(app, (data) => {
  if (!launchIdentity || !data || !canMoveImage()) {
    focusPrimaryWindow(true)
    return
  }
  appImageWork = appImageWork.then(async () => {
    await adoptMovedAppImage(appImageDataHome(), launchIdentity.appVersion, data, process.env)
  }).catch((error: unknown) => {
    console.warn('Could not update the moved AppImage path.', error)
  })
  void appImageWork.then(() => { focusPrimaryWindow(true) })
}, launchIdentity)

if (ownsDesktopInstance) void app.whenReady().then(main).catch(async (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error)
  console.error(error)
  const diagnosticFile = process.env.DSH_DESKTOP_DIAGNOSTIC_FILE
  if (diagnosticFile !== undefined) {
    await writeFile(diagnosticFile, `${error instanceof Error ? error.stack ?? message : message}\n`).catch((writeError: unknown) => {
      console.warn('desktop main: failed to write diagnostic file', writeError)
    })
  }
  reportFatal(error, 'main')
}).catch(async (error: unknown) => {
  console.error(error)
  shuttingDown = true
  await stopOperationReports()
  app.exit(1)
})
