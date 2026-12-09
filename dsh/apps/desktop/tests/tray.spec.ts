import type { MenuItemConstructorOptions } from 'electron'
import { afterEach, expect, it, vi } from 'vitest'
import { resolveDesktopLocale } from '../src/locale.ts'
import { DesktopTray, type DesktopTrayLoginItem, type DesktopTrayOptions } from '../src/tray.ts'

const native = await vi.hoisted(async () => {
  const { EventEmitter } = await import('node:events')
  const trays: FakeTray[] = []
  class FakeTray extends EventEmitter {
    readonly setToolTip = vi.fn()
    readonly setContextMenu = vi.fn()
    readonly destroy = vi.fn()
    constructor(readonly image: unknown) { super(); trays.push(this) }
  }
  const menus: MenuItemConstructorOptions[][] = []
  return {
    trays, FakeTray, menus,
    createFromPath: vi.fn((path: string) => ({ path })),
    buildFromTemplate: vi.fn((template: MenuItemConstructorOptions[]) => { menus.push(template); return { template } }),
  }
})
vi.mock('electron', () => ({
  Tray: native.FakeTray,
  nativeImage: { createFromPath: native.createFromPath },
  Menu: { buildFromTemplate: native.buildFromTemplate },
}))

afterEach(() => { native.trays.length = 0; native.menus.length = 0; vi.clearAllMocks() })

function setup(
  locale = 'en',
  extras?: Pick<DesktopTrayOptions, 'togglePet' | 'isPetVisible' | 'loginItem'>,
) {
  let current = resolveDesktopLocale(locale)
  const open = vi.fn()
  const quit = vi.fn()
  const tray = new DesktopTray({
    iconPath: 'C:/app/resources/tray.ico',
    locale: () => current,
    open,
    quit,
    ...(extras?.togglePet === undefined ? {} : { togglePet: extras.togglePet }),
    ...(extras?.isPetVisible === undefined ? {} : { isPetVisible: extras.isPetVisible }),
    ...(extras?.loginItem === undefined ? {} : { loginItem: extras.loginItem }),
  })
  return { tray, open, quit, native: native.trays[0]!, setLocale: (next: string) => { current = resolveDesktopLocale(next) } }
}

function labels(menu: MenuItemConstructorOptions[]): (string | undefined)[] {
  return menu.map(item => item.type === 'separator' ? 'separator' : item.label)
}

it('shows the application icon with its name as the tooltip and an Open / Quit menu', () => {
  const f = setup()
  expect(native.createFromPath).toHaveBeenCalledWith('C:/app/resources/tray.ico')
  expect(f.native.image).toEqual({ path: 'C:/app/resources/tray.ico' })
  expect(f.native.setToolTip).toHaveBeenCalledWith('Avenlo')
  expect(labels(native.menus[0]!)).toEqual(['Open Avenlo', 'separator', 'Quit Avenlo'])
  expect(f.native.setContextMenu).toHaveBeenCalledWith({ template: native.menus[0] })
})

it('opens the window on a single click and routes menu entries to the open and quit actions', () => {
  const f = setup()
  f.native.emit('click')
  expect(f.open).toHaveBeenCalledOnce()
  const menu = native.menus[0]!
  ;(menu[0] as { click: () => void }).click()
  ;(menu[2] as { click: () => void }).click()
  expect(f.open).toHaveBeenCalledTimes(2)
  expect(f.quit).toHaveBeenCalledOnce()
})

it('relabels the menu in the current locale and ignores relabel after disposal', () => {
  const f = setup()
  f.setLocale('zh')
  f.tray.relabel()
  expect(labels(native.menus[1]!)).toEqual(['打开 Avenlo', 'separator', '退出 Avenlo'])
  f.tray.dispose()
  f.tray.dispose()
  expect(f.native.destroy).toHaveBeenCalledOnce()
  f.tray.relabel()
  expect(native.menus).toHaveLength(2)
})

it('shows a dynamic desktop pet visibility action when togglePet and isPetVisible are supplied', () => {
  let petVisible = false
  const togglePet = vi.fn(() => { petVisible = !petVisible })
  const f = setup('en', { togglePet, isPetVisible: () => petVisible })

  expect(labels(native.menus[0]!)).toEqual(['Open Avenlo', 'Show Desktop Pet', 'separator', 'Quit Avenlo'])
  ;(native.menus[0]![1] as { click: () => void }).click()
  expect(togglePet).toHaveBeenCalledOnce()
  expect(labels(native.menus[1]!)).toEqual(['Open Avenlo', 'Hide Desktop Pet', 'separator', 'Quit Avenlo'])

  f.setLocale('zh')
  f.tray.relabel()
  expect(labels(native.menus[2]!)).toEqual(['打开 Avenlo', '隐藏桌面宠物', 'separator', '退出 Avenlo'])
  ;(native.menus[2]![1] as { click: () => void }).click()
  expect(togglePet).toHaveBeenCalledTimes(2)
  expect(labels(native.menus[3]!)).toEqual(['打开 Avenlo', '显示桌面宠物', 'separator', '退出 Avenlo'])
})

it('falls back to a generic pet toggle label when isPetVisible is omitted', () => {
  const togglePet = vi.fn()
  const f = setup('en', { togglePet })

  expect(labels(native.menus[0]!)).toEqual(['Open Avenlo', 'Toggle Desktop Pet', 'separator', 'Quit Avenlo'])
  ;(native.menus[0]![1] as { click: () => void }).click()
  expect(togglePet).toHaveBeenCalledOnce()

  f.setLocale('zh')
  f.tray.relabel()
  expect(labels(native.menus.at(-1)!)).toEqual(['打开 Avenlo', '切换桌面宠物显示', 'separator', '退出 Avenlo'])
})

it('renders a Windows startup checkbox only when loginItem is supported and updates checked state on toggle', () => {
  let startupEnabled = false
  const isEnabled = vi.fn(() => startupEnabled)
  const setEnabled = vi.fn((next: boolean) => {
    startupEnabled = next
    return startupEnabled
  })
  const loginItem: DesktopTrayLoginItem = {
    supported: true,
    isEnabled,
    setEnabled,
  }
  let petVisible = true
  const togglePet = vi.fn(() => { petVisible = !petVisible })
  const f = setup('en', { togglePet, isPetVisible: () => petVisible, loginItem })

  const initial = native.menus[0]!
  expect(labels(initial)).toEqual([
    'Open Avenlo',
    'Hide Desktop Pet',
    'separator',
    'Launch at Windows startup',
    'separator',
    'Quit Avenlo',
  ])
  expect(initial[3]).toMatchObject({ type: 'checkbox', label: 'Launch at Windows startup', checked: false })

  ;(initial[3] as { click: () => void }).click()
  expect(setEnabled).toHaveBeenCalledExactlyOnceWith(true)
  expect(native.menus[1]![3]).toMatchObject({ type: 'checkbox', label: 'Launch at Windows startup', checked: true })

  f.setLocale('zh')
  f.tray.relabel()
  const zhMenu = native.menus[2]!
  expect(labels(zhMenu)).toEqual([
    '打开 Avenlo',
    '隐藏桌面宠物',
    'separator',
    '开机自动启动',
    'separator',
    '退出 Avenlo',
  ])
  expect(zhMenu[3]).toMatchObject({ type: 'checkbox', label: '开机自动启动', checked: true })

  ;(zhMenu[3] as { click: () => void }).click()
  expect(setEnabled).toHaveBeenLastCalledWith(false)
  expect(native.menus[3]![3]).toMatchObject({ type: 'checkbox', label: '开机自动启动', checked: false })
})

it('omits the startup checkbox when loginItem is unsupported', () => {
  const isEnabled = vi.fn(() => true)
  const setEnabled = vi.fn(() => false)
  const unsupported: DesktopTrayLoginItem = {
    supported: false,
    isEnabled,
    setEnabled,
  }
  setup('en', { loginItem: unsupported })

  expect(labels(native.menus[0]!)).toEqual(['Open Avenlo', 'separator', 'Quit Avenlo'])
  expect(isEnabled).not.toHaveBeenCalled()
})

it('opens on standalone double-click without double-firing right after a single click', () => {
  vi.useFakeTimers()
  try {
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const f = setup()

    f.native.emit('double-click')
    expect(f.open).toHaveBeenCalledOnce()

    vi.advanceTimersByTime(500)
    f.native.emit('click')
    vi.advanceTimersByTime(50)
    f.native.emit('double-click')
    expect(f.open).toHaveBeenCalledTimes(2)
  } finally {
    vi.useRealTimers()
  }
})
