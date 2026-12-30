import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const electronMocks = vi.hoisted(() => {
  const setAboutPanelOptions = vi.fn()
  const buildFromTemplate = vi.fn((template: unknown) => ({ template, popup: vi.fn() }))
  const setApplicationMenu = vi.fn()
  const ipcHandle = vi.fn()
  const ipcOn = vi.fn()
  const state = { isPackaged: false }
  return {
    setAboutPanelOptions,
    buildFromTemplate,
    setApplicationMenu,
    ipcHandle,
    ipcOn,
    state,
  }
})

vi.mock('electron', () => ({
  app: {
    name: 'Avenlo',
    get isPackaged() { return electronMocks.state.isPackaged },
    getAppPath: () => '/app',
    getVersion: () => '0.4.0',
    getPath: () => '/tmp/avenlo-test',
    setAboutPanelOptions: electronMocks.setAboutPanelOptions,
    getLoginItemSettings: () => ({ openAtLogin: false }),
    setLoginItemSettings: vi.fn(),
    relaunch: vi.fn(),
    quit: vi.fn(),
    focus: vi.fn(),
  },
  dialog: { showMessageBox: vi.fn() },
  ipcMain: { handle: electronMocks.ipcHandle, on: electronMocks.ipcOn },
  Menu: {
    buildFromTemplate: electronMocks.buildFromTemplate,
    setApplicationMenu: electronMocks.setApplicationMenu,
  },
  nativeImage: { createFromPath: () => ({ resize: () => ({}) }) },
  Tray: class MockTray {
    on(): void {}
    setToolTip(): void {}
    setContextMenu(): void {}
    destroy(): void {}
  },
}))

import { en, zh } from '../src/locale-en-zh.ts'
import { DesktopCommandManager } from '../src/command-management.ts'
import { createMainShellChrome, hasPackagedUpdateSource, type MainShellChromeOptions } from '../src/main-menu-and-tray.ts'

describe('desktop branding & update menu ui review fixes', () => {
  const originalPlatform = process.platform
  const originalAutoUpdate = process.env.AVENLO_DESKTOP_AUTO_UPDATE

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
    if (originalAutoUpdate === undefined) delete process.env.AVENLO_DESKTOP_AUTO_UPDATE
    else process.env.AVENLO_DESKTOP_AUTO_UPDATE = originalAutoUpdate
    vi.clearAllMocks()
  })

  it('replaces DeepSeek Harness with Avenlo in en and zh shell copy for menus, tray, and about', () => {
    const brandedKeys = [
      'aboutMenu',
      'aboutProduct',
      'hideApplication',
      'quitApplication',
      'openApplication',
      'quitTitle',
      'startupFailed',
      'welcomeTitle',
      'welcomeBrand',
      'welcomeTaglineBrand',
      'updateTitle',
    ] as const

    for (const key of brandedKeys) {
      expect(en[key], `en.${key}`).toContain('Avenlo')
      expect(en[key], `en.${key}`).not.toContain('DeepSeek Harness')
      expect(zh[key], `zh.${key}`).toContain('Avenlo')
      expect(zh[key], `zh.${key}`).not.toContain('DeepSeek Harness')
    }
  })

  it('sets About panel applicationName to Avenlo and hides Check for Updates when no packaged update source exists', async () => {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
    delete process.env.AVENLO_DESKTOP_AUTO_UPDATE

    const commandManager = new DesktopCommandManager({
      resources: '/app/resources',
      isPackaged: false,
      isInstalledLocation: () => false,
      isInstalling: () => false,
      isQuitting: () => false,
      messages: () => zh,
      show: vi.fn(async () => ({ response: 0, checkboxChecked: false })),
    })
    vi.spyOn(commandManager, 'show').mockResolvedValue(undefined)

    const baseOptions: MainShellChromeOptions = {
      development: true,
      currentDesktopLocale: () => ({ id: 'zh-CN', messages: zh }),
      shortcuts: {
        fileMenu: () => ({ label: '文件', submenu: [] }),
        settingsMenuItem: (label: string) => ({ label }),
        sendEditingKey: vi.fn(),
        attach: vi.fn(),
        attachGuest: vi.fn(() => vi.fn()),
        dispose: vi.fn(),
      },
      commandManager,
      pet: {
        toggleVisibility: () => true,
        isVisible: () => true,
        dispose: vi.fn(),
        serveAsset: () => new Response(null, { status: 404 }),
        triggerGlobalVoiceToggle: () => false,
        publishCoDrive: () => false,
        setSkydivePassive: vi.fn(),
        setCaptureExcluded: vi.fn(),
        reconcileAfterResume: vi.fn(),
        handleGpuProcessGone: vi.fn(),
      },
      isEnteredWorkspace: () => true,
      isMandatory: () => false,
      isQuitting: () => false,
      showAbout: vi.fn(async () => {}),
      openUpdatePrompt: vi.fn(async () => {}),
      quitWithoutConfirmation: vi.fn(),
      focusPrimaryWindow: vi.fn(),
      getMainWindow: () => undefined,
      getDialogWindow: () => undefined,
      inspectQuit: () => undefined,
      ordinaryMessageBox: vi.fn(async () => ({ response: 0, checkboxChecked: false })),
      focusUpdateDialog: vi.fn(),
      linuxTrayEnabled: false,
    }

    await createMainShellChrome(baseOptions)

    expect(electronMocks.setAboutPanelOptions).toHaveBeenCalledWith(
      expect.objectContaining({ applicationName: 'Avenlo' }),
    )

    const templateWithoutSource = electronMocks.buildFromTemplate.mock.calls[0]?.[0] as Array<{
      submenu?: Array<{ label?: string }>
    }>
    const appSubmenuWithoutSource = templateWithoutSource[0]?.submenu ?? []
    expect(appSubmenuWithoutSource.some(item => item.label === zh.checkUpdatesMenu)).toBe(false)
    expect(appSubmenuWithoutSource.some(item => item.label === zh.aboutMenu)).toBe(true)

    vi.clearAllMocks()
    await createMainShellChrome({
      ...baseOptions,
      hasUpdateSource: () => true,
    })

    const templateWithSource = electronMocks.buildFromTemplate.mock.calls[0]?.[0] as Array<{
      submenu?: Array<{ label?: string }>
    }>
    const appSubmenuWithSource = templateWithSource[0]?.submenu ?? []
    expect(appSubmenuWithSource.some(item => item.label === zh.checkUpdatesMenu)).toBe(true)
  })

  it('defaults hasPackagedUpdateSource to true when packaged with app-update.yml unless disabled by =0', () => {
    const resources = mkdtempSync(join(tmpdir(), 'avenlo-menu-update-'))
    const previousResourcesPath = process.resourcesPath
    writeFileSync(join(resources, 'app-update.yml'), 'provider: generic\nurl: https://github.com/Hapibit/Avenlo/releases/latest/download\n')
    Object.defineProperty(process, 'resourcesPath', { value: resources, configurable: true })
    try {
      electronMocks.state.isPackaged = false
      delete process.env.AVENLO_DESKTOP_AUTO_UPDATE
      expect(hasPackagedUpdateSource()).toBe(false)

      electronMocks.state.isPackaged = true
      expect(hasPackagedUpdateSource()).toBe(true)

      process.env.AVENLO_DESKTOP_AUTO_UPDATE = '0'
      expect(hasPackagedUpdateSource()).toBe(false)
    } finally {
      electronMocks.state.isPackaged = false
      Object.defineProperty(process, 'resourcesPath', { value: previousResourcesPath, configurable: true })
      rmSync(resources, { recursive: true, force: true })
    }
  })
})
