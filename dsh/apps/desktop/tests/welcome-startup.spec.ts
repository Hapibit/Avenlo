vi.mock('../src/web-document.ts', () => ({
  serveWebDocument: vi.fn(), forwardWebRequest: vi.fn(), removeLegacyHostCookies: async () => {},
}))
/** Avenlo desktop startup enters the workspace directly without an upstream welcome login window. */

import { afterEach, expect, it, vi } from 'vitest'
import type { BrowserWindowConstructorOptions } from 'electron'
import type { DesktopLocale } from '../src/locale.ts'
import type { AccountView } from '@deepseek-ai/dsh-deepseek-account/types'
import { DESKTOP_IPC } from '../src/ipc.ts'

const state = vi.hoisted(() => ({
  appListeners: new Map<string, (...args: unknown[]) => void>(),
  dialogLocale: undefined as (() => DesktopLocale) | undefined,
  beforeRead: vi.fn(async () => {}),
  beforeWelcome: vi.fn(async () => {}),
  openExternal: vi.fn(async () => {}),
  expiryListener: undefined as (() => void) | undefined,
  accountListener: undefined as ((value: AccountView) => void) | undefined,
  accountState: vi.fn<() => Promise<AccountView>>().mockResolvedValue({
    status: 'signed-out', attempt: null, links: { usageUrl: '', topUpUrl: '' },
  }),
  quit: vi.fn(),
  startHost: vi.fn().mockResolvedValue({ url: 'http://127.0.0.1:3080/', injections: [], authenticationCookie: 'dsh-desktop-session=fixture' }),
  stopHost: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  loadWorkspace: vi.fn<(url: string) => Promise<void>>().mockResolvedValue(undefined),
  showWorkspace: vi.fn(),
  showInactiveWorkspace: vi.fn(),
  focusWorkspace: vi.fn(),
  moveTopWorkspace: vi.fn(),
  openDevTools: vi.fn(),
  workspaceClose: vi.fn(),
  preference: 'zh',
  themePreference: 'system',
  hasApiKey: false,
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  listeners: new Map<string, (...args: unknown[]) => void>(),
  contents: undefined as { mainFrame: { url: string }; send: ReturnType<typeof vi.fn> } | undefined,
  windowOptions: undefined as BrowserWindowConstructorOptions | undefined,
  menu: vi.fn(),
  nativeTheme: { themeSource: 'system', shouldUseDarkColors: false, on: vi.fn(), removeListener: vi.fn() },
}))

vi.mock('../src/crash-report.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/crash-report.ts')>(),
  writeCrashReport: vi.fn(async () => undefined),
  pruneCrashReports: vi.fn(async () => {}),
}))
vi.mock('electron', () => ({
  clipboard: { writeText: vi.fn(), readText: vi.fn(() => '') },
  globalShortcut: { register: vi.fn(() => true), unregister: vi.fn(), isRegistered: vi.fn(() => false) },
  net: { fetch: vi.fn((...args: Parameters<typeof fetch>) => fetch(...args)) },
  Notification: Object.assign(class { show = vi.fn(); close = vi.fn(); on = vi.fn() }, { isSupported: () => false }),
  desktopCapturer: { getSources: vi.fn(async () => []) },
  systemPreferences: { getMediaAccessStatus: vi.fn(() => 'granted'), askForMediaAccess: vi.fn(async () => true) },
  screen: {
    on: vi.fn(),
    off: vi.fn(),
    removeListener: vi.fn(),
    getAllDisplays: () => [{ bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1080 } }],
    getPrimaryDisplay: () => ({ bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
    getDisplayMatching: () => ({ bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
    getCursorScreenPoint: () => ({ x: 0, y: 0 }),
  },
  shell: { openExternal: state.openExternal, showItemInFolder: vi.fn() },
  WebContentsView: class {
    webContents = { mainFrame: { url: '' }, setWindowOpenHandler: vi.fn(), on: vi.fn(), once: vi.fn(), send: vi.fn(), loadURL: vi.fn(async () => {}), close: vi.fn() }
    setBounds = vi.fn()
  },
  app: {
    isPackaged: false,
    name: 'Harness',
    requestSingleInstanceLock: () => true,
    setAsDefaultProtocolClient: vi.fn(),
    commandLine: { getSwitchValue: () => '', appendSwitch: vi.fn() },
    whenReady: () => Promise.resolve(),
    getLocale: () => 'en',
    getVersion: () => '1.0.0',
    setAboutPanelOptions: vi.fn(),
    getAppPath: () => '/development-app',
    getPath: (name: string) => name === 'userData' ? '/desktop-user-data' : `/development-${name}`,
    setAppLogsPath: vi.fn(),
    getPreferredSystemLanguages: () => ['en-US'],
    on: (name: string, callback: (...args: unknown[]) => void) => { state.appListeners.set(name, callback) },
    quit: state.quit,
    exit: vi.fn(),
  },
  powerMonitor: { on: vi.fn(), off: vi.fn() },
  BrowserWindow: class {
    constructor(options: BrowserWindowConstructorOptions) { state.windowOptions = options }
    private ready: (() => void) | undefined
    webContents = { mainFrame: { url: 'dsh-app://app/' }, setWindowOpenHandler: vi.fn(),
      on: vi.fn(), once: vi.fn(), send: vi.fn(), openDevTools: state.openDevTools }
    static getAllWindows() { return [] }
    once(name: string, callback: () => void) { if (name === 'ready-to-show') this.ready = callback; return this }
    on(name: string, callback: () => void) {
      if (name === 'close') state.workspaceClose.mockImplementation(callback)
      return this
    }
    isDestroyed() { return false }
    isMinimized() { return false }
    restore = vi.fn()
    focus = state.focusWorkspace
    moveTop = state.moveTopWorkspace
    hide = vi.fn()
    setBackgroundColor = vi.fn()
    show = state.showWorkspace
    showInactive = state.showInactiveWorkspace
    async loadURL(url: string) { state.contents = this.webContents; await state.loadWorkspace(url); this.ready?.() }
  },
  nativeTheme: state.nativeTheme,
  session: { defaultSession: {
    on: vi.fn(), cookies: {},
    setPermissionCheckHandler: vi.fn(), setPermissionRequestHandler: vi.fn(), setDisplayMediaRequestHandler: vi.fn(),
    webRequest: { onBeforeSendHeaders: vi.fn() },
  } },
  protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() },
  ipcMain: {
    handle: (name: string, callback: (...args: unknown[]) => unknown) => { state.handlers.set(name, callback) },
    on: (name: string, callback: (...args: unknown[]) => void) => { state.listeners.set(name, callback) },
    off: vi.fn(),
    removeListener: vi.fn(),
    removeHandler: vi.fn(),
  },
  dialog: { showErrorBox: vi.fn(), showMessageBox: vi.fn() },
  Menu: { buildFromTemplate: state.menu, setApplicationMenu: vi.fn() },
  nativeImage: { createFromPath: (path: string) => ({ path, resize: (size: Electron.Size) => ({ path, ...size }) }) },
}))
// The Windows tray relabels through Menu as well; keep the menu call counts below platform-neutral.
vi.mock('../src/tray.ts', () => ({ DesktopTray: class { relabel() {} dispose() {} } }))

vi.mock('../src/paths.ts', () => ({ resolveDesktopPaths: () => ({ profile: '/profile' }) }))
vi.mock('../src/settings.ts', () => ({ readDesktopSettings: () => ({ linuxTrayEnabled: false, updates: { allowTestAuthPopupWindow: false } }) }))
vi.mock('../src/login-shell-environment.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/login-shell-environment.ts')>(),
  readDesktopLoginShellEnvironment: async (base: NodeJS.ProcessEnv) => ({ environment: base, failures: [] }),
}))
vi.mock('../src/project-manager.ts', () => ({ DesktopProjectManager: class {
  applyRelease = vi.fn(async () => {})
  canRecoverProfile = vi.fn(() => true)
} }))
vi.mock('../src/host-process.ts', () => ({
  DesktopHostProcess: class {
    start = state.startHost
    stop = state.stopHost
    fetch() {
      return Promise.resolve(Response.json({
        loggedIn: false, hasApiKey: state.hasApiKey, writable: true, localePreference: state.preference,
        themePreference: state.themePreference,
      }))
    }
  },
}))
vi.mock('../src/welcome-backend.ts', () => ({
  connectDesktopWelcome: () => ({
    analyticsEnabled: async () => false,
    readLocalePreference: async () => state.preference,
    read: async () => {
      await state.beforeRead()
      return { loggedIn: false, hasApiKey: state.hasApiKey, writable: true,
        localePreference: state.preference, themePreference: state.themePreference }
    },
    save: async () => ({ ok: true }),
    account: {
      watch: (listener: (value: AccountView) => void, _failed: () => void, expired: () => void) => {
        state.accountListener = listener
        state.expiryListener = expired
        return () => {}
      },
      state: state.accountState,
    },
  }),
}))
vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs/promises')>(),
  readFile: vi.fn(async () => '{}'),
}))
vi.mock('../src/update-dialog.ts', () => ({ DesktopUpdateDialog: class {
  constructor(_preload: string, locale: () => DesktopLocale) { state.dialogLocale = locale }
  dispose() {}
} }))
vi.mock('../src/update-coordinator.ts', () => ({ DesktopUpdateCoordinator: class {
  state = { phase: 'idle' }
  check = vi.fn(async () => this.state)
  dispose = vi.fn()
} }))
vi.mock('../src/welcome-window.ts', () => ({
  openWelcomeWindow: async () => {
    await state.beforeWelcome()
    throw new Error('Avenlo must enter workspace directly instead of opening the upstream welcome login window')
  },
}))

afterEach(() => {
  state.beforeRead.mockReset()
  state.beforeRead.mockResolvedValue(undefined)
  state.appListeners.clear()
  state.handlers.clear()
  state.listeners.clear()
  state.contents = undefined
  state.windowOptions = undefined
  state.dialogLocale = undefined
  state.expiryListener = undefined
  state.accountListener = undefined
  state.workspaceClose.mockReset()
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it.each([['darwin', false], ['linux', false], ['win32', true]] as const)('enters workspace directly on startup without opening welcome login window (%s, updated=%s)', async (platform, updated) => {
  vi.resetModules()
  vi.clearAllMocks()
  state.preference = 'zh'
  state.themePreference = updated ? 'dark' : 'light'
  state.hasApiKey = false
  state.accountState.mockResolvedValue({ status: 'signed-out', attempt: null, links: { usageUrl: '', topUpUrl: '' } })
  vi.stubGlobal('process', { ...process, platform, argv: updated ? ['desktop', '--updated'] : ['desktop'] })
  vi.useFakeTimers()
  vi.stubEnv('DSH_CLIENT_VERSION', '1.2.3')
  vi.stubEnv('DSH_DESKTOP_DEV_PROJECT_DIR', '/development-profile')
  vi.stubEnv('DSH_DESKTOP_NODE_BINARY', '/runtime/node')
  vi.stubEnv('DSH_DESKTOP_PNPM_ENTRY', '/runtime/pnpm')
  vi.stubEnv('DSH_DESKTOP_DSH_DIR', '/runtime/dsh')
  vi.stubEnv('DSH_DESKTOP_PRIMARY_RUNTIME_DIR', '/runtime/primary-runtime')
  vi.stubEnv('DSH_DESKTOP_HOST_INSPECT_PORT', undefined)
  vi.stubEnv('DSH_DESKTOP_OPEN_DEVTOOLS', '0')
  vi.stubEnv('DSH_DESKTOP_MANDATORY_UPDATE_CONFIG', undefined)
  vi.stubEnv('DSH_DESKTOP_UPDATE_JOURNAL_DIR', undefined)
  const reading = Promise.withResolvers<undefined>()
  state.beforeRead.mockReset()
  state.beforeRead.mockReturnValueOnce(reading.promise)
  state.beforeRead.mockResolvedValue(undefined)
  const activate = () => {
    state.appListeners.get('second-instance')?.()
    state.appListeners.get('open-url')?.({ preventDefault: vi.fn() }, 'dsh://open')
  }
  try {
    await import('../src/main.ts')
    await vi.waitFor(() => { expect(state.beforeRead).toHaveBeenCalledOnce() })
    // Activation before startup completes must not reveal the workspace prematurely.
    activate()
    expect(state.showWorkspace).not.toHaveBeenCalled()
    reading.resolve(undefined)
    await vi.waitFor(() => { expect(state.showWorkspace).toHaveBeenCalledOnce() })
  } finally {
    reading.resolve(undefined)
    state.beforeRead.mockReset()
    state.beforeRead.mockResolvedValue(undefined)
  }
  expect(state.beforeWelcome).not.toHaveBeenCalled()
  expect(state.startHost).toHaveBeenCalledOnce()
  expect(state.nativeTheme.themeSource).toBe(state.themePreference)
  expect(state.dialogLocale?.().id).toBe('zh-CN')
  expect(state.loadWorkspace).toHaveBeenCalledExactlyOnceWith('dsh-app://app/')
  if (updated) {
    expect(state.moveTopWorkspace).toHaveBeenCalledOnce()
    expect(state.focusWorkspace).toHaveBeenCalledOnce()
  } else {
    expect(state.moveTopWorkspace).not.toHaveBeenCalled()
    expect(state.focusWorkspace).not.toHaveBeenCalled()
  }
  expect(state.openDevTools).not.toHaveBeenCalled()
  expect(state.windowOptions).toMatchObject({
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 16, y: 18 }, vibrancy: 'sidebar' } : {}),
    webPreferences: { contextIsolation: true, sandbox: true },
  })

  if (platform === 'linux') {
    const preventDefault = vi.fn()
    state.workspaceClose({ preventDefault })
    expect(preventDefault).toHaveBeenCalledOnce()
    expect(state.quit).toHaveBeenCalledOnce()
    state.quit.mockClear()
  }

  state.showWorkspace.mockClear()
  state.focusWorkspace.mockClear()
  activate()
  expect(state.showWorkspace).toHaveBeenCalledTimes(2)
  expect(state.focusWorkspace).toHaveBeenCalledTimes(2)
  expect(state.quit).not.toHaveBeenCalled()
  expect(state.stopHost).not.toHaveBeenCalled()

  const contents = state.contents
  if (contents === undefined) throw new Error('expected workspace webContents')
  const event = { sender: contents, senderFrame: contents.mainFrame }
  const bootstrap = state.handlers.get(DESKTOP_IPC.localeBootstrap)
  if (bootstrap === undefined) throw new Error('expected localeBootstrap IPC handler')
  expect(await bootstrap(event)).toEqual({ languages: ['en-US'], preference: 'zh' })
  state.preference = 'en'
  expect(await bootstrap(event)).toEqual({ languages: ['en-US'], preference: 'en' })
  const changed = state.listeners.get(DESKTOP_IPC.localeChanged)
  if (changed === undefined) throw new Error('expected localeChanged IPC listener')
  const initialMenus = state.menu.mock.calls.length
  changed({ ...event, senderFrame: {} }, 'en')
  changed(event, 42)
  expect(state.menu).toHaveBeenCalledTimes(initialMenus)
  changed(event, 'en')
  expect(state.dialogLocale?.().id).toBe('en')
  expect(state.menu).toHaveBeenCalledTimes(initialMenus + 1)
  expect(await bootstrap(event)).toEqual({ languages: ['en-US'], preference: 'en' })

  // Account expiry stays in the main workspace without opening any DeepSeek welcome window.
  const attemptId = 'login' as NonNullable<AccountView['attempt']>['id']
  const account: AccountView = {
    status: 'signed-out',
    links: { usageUrl: '', topUpUrl: '' },
    attempt: { id: attemptId, phase: 'waiting-browser', authorizeUrl: 'https://example.test/login' },
  }
  state.showWorkspace.mockClear()
  state.focusWorkspace.mockClear()
  state.accountListener?.(account)
  expect(state.openExternal).toHaveBeenCalledExactlyOnceWith('https://example.test/login?theme=light')
  state.accountListener?.({ ...account, attempt: { id: attemptId, phase: 'expired' } })
  expect(state.showWorkspace).toHaveBeenCalledOnce()
  expect(state.focusWorkspace).toHaveBeenCalledOnce()
  state.expiryListener?.()
  await vi.advanceTimersByTimeAsync(0)
  expect(state.beforeWelcome).not.toHaveBeenCalled()
  expect(state.showInactiveWorkspace).not.toHaveBeenCalled()
}, 15_000)
