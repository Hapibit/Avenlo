import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDesktopLoginItemController, type DesktopLoginItemApp } from '../src/login-item.ts'

afterEach(() => {
  vi.restoreAllMocks()
})

function createMockApp(options: {
  isPackaged: boolean
  initialOpenAtLogin?: boolean
  persist?: boolean
}) {
  let openAtLogin = options.initialOpenAtLogin ?? false
  const persist = options.persist ?? true
  const getLoginItemSettings = vi.fn(function (this: unknown) {
    expect(this).toBe(app)
    return { openAtLogin }
  })
  const setLoginItemSettings = vi.fn(function (this: unknown, settings: { readonly openAtLogin: boolean }) {
    expect(this).toBe(app)
    if (persist) openAtLogin = settings.openAtLogin
  })
  const app: DesktopLoginItemApp = {
    isPackaged: options.isPackaged,
    getLoginItemSettings,
    setLoginItemSettings,
  }
  return {
    app,
    getLoginItemSettings,
    setLoginItemSettings,
    setState: (next: boolean) => { openAtLogin = next },
  }
}

describe('createDesktopLoginItemController', () => {
  it('disables startup management in unpackaged dev mode on win32 without calling Electron APIs', () => {
    const mock = createMockApp({ isPackaged: false, initialOpenAtLogin: true })
    const controller = createDesktopLoginItemController({ app: mock.app, platform: 'win32' })

    expect(controller.supported).toBe(false)
    expect(controller.isEnabled()).toBe(false)
    expect(controller.setEnabled(true)).toBe(false)
    expect(controller.setEnabled(false)).toBe(false)
    expect(mock.getLoginItemSettings).not.toHaveBeenCalled()
    expect(mock.setLoginItemSettings).not.toHaveBeenCalled()
  })

  it.each(['darwin', 'linux'] as const)(
    'disables startup management on non-Windows platform %s even when packaged',
    (platform) => {
      const mock = createMockApp({ isPackaged: true, initialOpenAtLogin: true })
      const controller = createDesktopLoginItemController({ app: mock.app, platform })

      expect(controller.supported).toBe(false)
      expect(controller.isEnabled()).toBe(false)
      expect(controller.setEnabled(true)).toBe(false)
      expect(mock.getLoginItemSettings).not.toHaveBeenCalled()
      expect(mock.setLoginItemSettings).not.toHaveBeenCalled()
    },
  )

  it('reports unsupported safely when Electron login-item hooks are absent on the app object', () => {
    const controller = createDesktopLoginItemController({
      app: { isPackaged: true },
      platform: 'win32',
    })

    expect(controller.supported).toBe(false)
    expect(controller.isEnabled()).toBe(false)
    expect(controller.setEnabled(true)).toBe(false)
  })

  it('reads and toggles openAtLogin on packaged win32 builds and returns the effective state', () => {
    const mock = createMockApp({ isPackaged: true, initialOpenAtLogin: false })
    const controller = createDesktopLoginItemController({ app: mock.app, platform: 'win32' })

    expect(controller.supported).toBe(true)
    expect(controller.isEnabled()).toBe(false)
    expect(controller.setEnabled(true)).toBe(true)
    expect(mock.setLoginItemSettings).toHaveBeenCalledWith({ openAtLogin: true })
    expect(controller.isEnabled()).toBe(true)

    expect(controller.setEnabled(false)).toBe(false)
    expect(mock.setLoginItemSettings).toHaveBeenLastCalledWith({ openAtLogin: false })
    expect(controller.isEnabled()).toBe(false)
  })

  it('reflects the authoritative OS state when setLoginItemSettings does not persist', () => {
    const mock = createMockApp({ isPackaged: true, initialOpenAtLogin: false, persist: false })
    const controller = createDesktopLoginItemController({ app: mock.app, platform: 'win32' })

    expect(controller.setEnabled(true)).toBe(false)
    expect(mock.setLoginItemSettings).toHaveBeenCalledWith({ openAtLogin: true })
    expect(mock.getLoginItemSettings).toHaveBeenCalledOnce()
  })

  it('catches OS read errors without throwing and logs a warning', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const mock = createMockApp({ isPackaged: true })
    mock.getLoginItemSettings.mockImplementation(() => { throw new Error('registry unavailable') })
    const controller = createDesktopLoginItemController({ app: mock.app, platform: 'win32' })

    expect(controller.supported).toBe(true)
    expect(controller.isEnabled()).toBe(false)
    expect(warn).toHaveBeenCalledWith(
      'desktop login-item: failed to read startup registration',
      expect.objectContaining({ message: 'registry unavailable' }),
    )
  })

  it('catches OS write errors cleanly, logs a warning, and returns the remaining effective state', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const mock = createMockApp({ isPackaged: true, initialOpenAtLogin: true })
    mock.setLoginItemSettings.mockImplementation(() => { throw new Error('access denied') })
    const controller = createDesktopLoginItemController({ app: mock.app, platform: 'win32' })

    expect(controller.setEnabled(false)).toBe(true)
    expect(warn).toHaveBeenCalledWith(
      'desktop login-item: failed to update startup registration',
      expect.objectContaining({ message: 'access denied' }),
    )
  })
})
