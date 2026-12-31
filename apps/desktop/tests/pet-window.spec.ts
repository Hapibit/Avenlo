import { readFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { resolve } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  convertPhysicalRectToDip,
  createPetWindow,
  createWin32ForegroundProbe,
  loadWin32Koffi,
  setExternalDragButtonProbeForTest,
  setForegroundWindowProbeForTest,
} from '../src/pet-window.ts'
import { BrowserWindow, type BrowserWindowConstructorOptions } from 'electron'

type Area = { x: number; y: number; width: number; height: number }
const electron = vi.hoisted(() => ({
  create: vi.fn<(options: BrowserWindowConstructorOptions) => FakeWindow>(),
  displays: vi.fn<() => { workArea: Area }[]>(),
  primary: vi.fn<() => { workArea: Area }>(),
  matching: vi.fn<(bounds: Area) => { workArea: Area }>(),
  cursor: vi.fn<() => { x: number; y: number }>(),
  applyToolWindowStyle: vi.fn<(window: unknown) => boolean>(() => false),
}))
vi.mock('../src/ghost-spotlight-win32.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/ghost-spotlight-win32.ts')>()
  return {
    ...original,
    applyWin32ToolWindowStyle: (window: unknown, opts?: unknown) => {
      electron.applyToolWindowStyle(window)
      return typeof (original as { applyWin32ToolWindowStyle?: (w: unknown, o?: unknown) => boolean }).applyWin32ToolWindowStyle === 'function'
        ? (original as { applyWin32ToolWindowStyle: (w: unknown, o?: unknown) => boolean }).applyWin32ToolWindowStyle(window, opts)
        : false
    },
  }
})
vi.mock('electron', () => ({
  BrowserWindow: function (options: BrowserWindowConstructorOptions) { return electron.create(options) },
  screen: {
    getAllDisplays: electron.displays,
    getPrimaryDisplay: electron.primary,
    getDisplayMatching: electron.matching,
    getCursorScreenPoint: electron.cursor,
  },
}))

class FakeWindow extends EventEmitter {
  destroyed = false
  visible = false
  cancelled = false
  topmostFlag = false
  inTopmostBand = false
  bounds: Area = { x: 0, y: 0, width: 320, height: 320 }
  resolveLoad!: () => void
  rejectLoad!: (error: Error) => void
  webContents = Object.assign(new EventEmitter(), {
    setWindowOpenHandler: vi.fn<(handler: (details: { url: string }) => { action: 'allow' | 'deny' }) => void>(),
    send: vi.fn(),
  })
  loadURL = vi.fn(() => new Promise<void>((resolveLoad, rejectLoad) => {
    this.resolveLoad = resolveLoad
    this.rejectLoad = rejectLoad
  }))
  showInactive = vi.fn(() => {
    this.visible = true
    this.emit('show')
    // 模拟系统在显示完成时丢失置顶层级，但保留 Electron 的置顶标志。
    this.inTopmostBand = false
  })
  hide = vi.fn(() => { this.visible = false })
  close = vi.fn(() => { if (!this.cancelled) this.destroy() })
  destroy = vi.fn(() => { this.destroyed = true; this.visible = false; this.emit('closed') })
  isDestroyed = () => this.destroyed
  isVisible = () => this.visible
  setBounds = vi.fn((bounds: Area) => { this.bounds = bounds })
  getBounds = () => this.bounds
  getContentBounds = () => this.bounds
  setIgnoreMouseEvents = vi.fn()
  setAlwaysOnTop = vi.fn((flag: boolean, _level?: string) => {
    this.topmostFlag = flag
    this.inTopmostBand = flag
  })
  isAlwaysOnTop = () => this.topmostFlag
  setFocusable = vi.fn()
  focus = vi.fn()
  setContentProtection = vi.fn()
}

const options = () => ({
  documentUrl: 'dsh-app://pet/index.html',
  preloadPath: resolve('preload-pet.cjs'),
  bounds: { x: 20, y: 30, width: 320, height: 320 },
})
const primaryArea = { x: 0, y: 0, width: 1920, height: 1080 }
let windows: FakeWindow[]
beforeEach(() => {
  vi.clearAllMocks()
  windows = []
  electron.create.mockImplementation((created) => {
    const win = new FakeWindow()
    const { x, y, width, height } = created
    if ([x, y, width, height].every(value => typeof value === 'number')) {
      win.bounds = { x: x!, y: y!, width: width!, height: height! }
    }
    win.topmostFlag = created.alwaysOnTop === true
    win.inTopmostBand = win.topmostFlag
    windows.push(win)
    return win
  })
  electron.displays.mockReturnValue([{ workArea: primaryArea }])
  electron.primary.mockReturnValue({ workArea: primaryArea })
  electron.matching.mockReturnValue({ workArea: primaryArea })
  electron.cursor.mockReturnValue({ x: -5000, y: -5000 })
})
afterEach(() => {
  setExternalDragButtonProbeForTest(undefined)
  setForegroundWindowProbeForTest(undefined)
  vi.useRealTimers()
})

it('caps a configured pet on its target display and restores the configured size on a wider display', () => {
  const small = { x: -600, y: 0, width: 600, height: 900 }
  electron.matching.mockImplementation(rect => ({ workArea: rect.x < 0 ? small : primaryArea }))
  const pet = createPetWindow({ ...options(), sizePercent: 20, bounds: { x: -550, y: 50, width: 1000, height: 1000 } })
  try {
    expect(pet.getLayout().bounds).toEqual({ x: -550, y: 50, width: 320, height: 320 })
    pet.setBounds({ x: 50, y: 30, width: 1000, height: 1000 })
    expect(pet.getLayout().bounds).toEqual({ x: 50, y: 30, width: 1000, height: 1000 })
    pet.setBounds({ x: -550, y: 50, width: 1000, height: 1000 })
    expect(pet.getLayout().bounds.width).toBe(320)
  } finally { pet.dispose() }
})

it('uses the saved actual display hint for first open when the configured frame overlaps a larger screen', () => {
  const secondary = { x: -800, y: 0, width: 800, height: 900 }
  electron.matching.mockImplementation(rect => ({ workArea: rect.x < 0 && rect.width < 1000 ? secondary : primaryArea }))
  const pet = createPetWindow({ ...options(), sizePercent: 20,
    bounds: { x: -700, y: 40, width: 1800, height: 1800 }, displayHint: { x: -700, y: 40, width: 320, height: 320 } })
  try {
    expect(pet.getLayout().bounds).toEqual({ x: -700, y: 40, width: 427, height: 427 })
  } finally { pet.dispose() }
})

it('applies a changed screen percentage without multiplying logical pixels by display scale', () => {
  const pet = createPetWindow({ ...options(), sizePercent: 20, bounds: { x: 20, y: 30, width: 1000, height: 1000 } })
  try {
    pet.configureBounds({ x: 20, y: 30, width: 1000, height: 1000 }, 5)
    expect(pet.getLayout().bounds.width).toBe(256)
    expect(pet.getLayout().bounds.height).toBe(256)
  } finally { pet.dispose() }
})

it('places an explicit home on the existing negative-coordinate display and otherwise preserves position', () => {
  const area = { x: -1280, y: -100, width: 1280, height: 1024 }
  electron.matching.mockReturnValue({ workArea: area })
  const pet = createPetWindow({ ...options(), bounds: { x: -900, y: 20, width: 462, height: 462 }, sizePercent: 20 })
  try {
    pet.configureBounds({ x: -900, y: 20, width: 462, height: 462 }, 20)
    expect(pet.getLayout().bounds).toMatchObject({ x: -900, y: 20 })
    pet.configureBounds({ x: -900, y: 20, width: 462, height: 462 }, 20,
      { anchor: 'bottom-right', offsetX: 24, offsetY: 100 })
    expect(pet.getLayout().bounds).toEqual({ x: -486, y: 362, width: 462, height: 462 })
  } finally { pet.dispose() }
})

it('creates a sandboxed transparent topmost pet and displays without focus', async () => {
  const pet = createPetWindow(options())
  const win = windows[0]!
  expect(electron.create).toHaveBeenCalledWith(expect.objectContaining({
    transparent: true, frame: false, alwaysOnTop: true, skipTaskbar: true,
    show: false, resizable: false, hasShadow: false, focusable: false,
  }))
  expect(electron.create.mock.calls[0]?.[0].webPreferences).toMatchObject({
    preload: options().preloadPath, nodeIntegration: false, contextIsolation: true,
    sandbox: true, webSecurity: true,
  })
  expect(win.visible).toBe(false)
  win.resolveLoad()
  await pet.ready
  expect(win.showInactive).toHaveBeenCalledTimes(1)
  expect(pet.window).toBe(win)
})

it('reasserts the topmost level at creation and after ready-to-show displays the window', async () => {
  const pet = createPetWindow(options())
  const win = windows[0]!
  const level = process.platform === 'darwin' ? 'floating' : 'screen-saver'
  expect(win.setAlwaysOnTop).toHaveBeenCalledWith(true, level)
  expect(win.setAlwaysOnTop.mock.invocationCallOrder[0]).toBeLessThan(win.loadURL.mock.invocationCallOrder[0]!)

  win.emit('ready-to-show')
  expect(win.inTopmostBand).toBe(true)
  expect(win.setAlwaysOnTop.mock.invocationCallOrder.at(-1)).toBeGreaterThan(win.showInactive.mock.invocationCallOrder[0]!)
  expect(win.focus).not.toHaveBeenCalled()
  win.resolveLoad()
  await pet.ready
  pet.dispose()
})

it('restores topmost after loading and after reopening a hidden window without taking focus', async () => {
  vi.useFakeTimers()
  const pet = createPetWindow(options())
  const win = windows[0]!
  win.resolveLoad()
  await pet.ready
  expect(win.inTopmostBand).toBe(true)
  expect(win.setAlwaysOnTop.mock.invocationCallOrder.at(-1)).toBeGreaterThan(win.showInactive.mock.invocationCallOrder[0]!)

  pet.hide()
  win.topmostFlag = false
  win.inTopmostBand = false
  const callsWhileHidden = win.setAlwaysOnTop.mock.calls.length
  vi.advanceTimersByTime(6000)
  expect(win.setAlwaysOnTop).toHaveBeenCalledTimes(callsWhileHidden)
  expect(pet.show()).toBe(true)
  expect(win.inTopmostBand).toBe(true)
  expect(win.setAlwaysOnTop.mock.invocationCallOrder.at(-1)).toBeGreaterThan(win.showInactive.mock.invocationCallOrder.at(-1)!)
  expect(win.focus).not.toHaveBeenCalled()
  pet.dispose()
})

it('restores a lost topmost band during movement even if the topmost flag remains set', async () => {
  vi.useFakeTimers()
  const pet = createPetWindow(options())
  const win = windows[0]!
  win.resolveLoad()
  await pet.ready
  const callsBeforeMove = win.setAlwaysOnTop.mock.calls.length
  win.inTopmostBand = false
  expect(win.isAlwaysOnTop()).toBe(true)
  for (let i = 0; i < 20; i++) {
    pet.setBounds({ x: 200 + i, y: 300, width: 320, height: 320 })
    vi.advanceTimersByTime(60)
  }
  expect(win.setAlwaysOnTop.mock.calls.length - callsBeforeMove).toBeLessThanOrEqual(1)
  vi.advanceTimersByTime(6000)
  expect(win.inTopmostBand).toBe(true)
  expect(win.setAlwaysOnTop.mock.calls.length - callsBeforeMove).toBeLessThanOrEqual(2)
  expect(win.setAlwaysOnTop.mock.calls.every(([flag]) => flag)).toBe(true)
  expect(win.focus).not.toHaveBeenCalled()
  pet.dispose()
})

it('recovers a cleared topmost flag while visible and stops when hidden or destroyed without affecting another window', async () => {
  vi.useFakeTimers()
  const first = createPetWindow(options())
  const firstWindow = windows[0]!
  const second = createPetWindow(options())
  const secondWindow = windows[1]!
  firstWindow.resolveLoad()
  secondWindow.resolveLoad()
  await Promise.all([first.ready, second.ready])

  firstWindow.topmostFlag = false
  firstWindow.inTopmostBand = false
  firstWindow.emit('always-on-top-changed', {}, false)
  vi.advanceTimersByTime(6000)
  expect(firstWindow.isAlwaysOnTop()).toBe(true)
  expect(firstWindow.inTopmostBand).toBe(true)

  first.hide()
  const callsWhileHidden = firstWindow.setAlwaysOnTop.mock.calls.length
  const otherCalls = secondWindow.setAlwaysOnTop.mock.calls.length
  firstWindow.emit('always-on-top-changed', {}, false)
  vi.advanceTimersByTime(6000)
  expect(firstWindow.setAlwaysOnTop).toHaveBeenCalledTimes(callsWhileHidden)
  expect(secondWindow.setAlwaysOnTop.mock.calls.length).toBeGreaterThan(otherCalls)

  first.destroy()
  firstWindow.emit('show')
  firstWindow.emit('always-on-top-changed', {}, false)
  vi.advanceTimersByTime(6000)
  expect(firstWindow.setAlwaysOnTop).toHaveBeenCalledTimes(callsWhileHidden)
  expect(firstWindow.focus).not.toHaveBeenCalled()
  second.dispose()
})

it('keeps a hidden pet hidden when readiness arrives and permits inactive reopening', async () => {
  const pet = createPetWindow(options())
  pet.hide()
  windows[0]!.emit('ready-to-show')
  windows[0]!.resolveLoad()
  await pet.ready
  expect(windows[0]!.visible).toBe(false)
  expect(pet.show()).toBe(true)
  expect(windows[0]!.visible).toBe(true)
})

it('distinguishes hide, cancellable close and unconditional destruction', () => {
  const pet = createPetWindow(options())
  const win = windows[0]!
  pet.hide()
  expect(win.destroyed).toBe(false)
  win.cancelled = true
  pet.close()
  expect(win.destroyed).toBe(false)
  pet.destroy()
  expect(win.destroyed).toBe(true)
  expect(pet.show()).toBe(false)
  expect(pet.setBounds(options().bounds)).toBe(false)
})

it('disposes only its own listeners and makes late old-window events harmless', async () => {
  const old = createPetWindow(options())
  const oldWindow = windows[0]!
  const external = vi.fn()
  oldWindow.webContents.on('will-navigate', external)
  old.dispose()
  old.dispose()
  const current = createPetWindow(options())
  oldWindow.emit('ready-to-show')
  oldWindow.resolveLoad()
  await old.ready
  expect(oldWindow.destroy).toHaveBeenCalledTimes(1)
  expect(oldWindow.listenerCount('ready-to-show')).toBe(0)
  expect(oldWindow.webContents.listeners('will-navigate')).toEqual([external])
  expect(windows[1]!.destroyed).toBe(false)
  expect(windows[1]!.showInactive).not.toHaveBeenCalled()
  current.dispose()
})

it('passes transparent areas through while body, menus and dragging retain input', () => {
  const pet = createPetWindow(options())
  const win = windows[0]!
  expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })
  for (const state of [
    { interactive: true, dragging: false, menuOpen: false },
    { interactive: false, dragging: true, menuOpen: false },
    { interactive: false, dragging: false, menuOpen: true },
  ]) {
    pet.setInputState(state)
    expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })
    pet.setInputState({ interactive: false, dragging: false, menuOpen: false })
    expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })
  }
})

it('enables native mouse input on the first interactive renderer report', async () => {
  const pet = createPetWindow(options())
  const win = windows[0]!
  win.resolveLoad()
  await pet.ready
  // 创建时写入 setIgnoreMouseEvents(true)；首个 interactive 报告必须真正写入 false，
  // 不能因为初始状态记录反了而被去重跳过。
  pet.setInputState({ interactive: true, dragging: false, menuOpen: false })
  expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })
})

it('keeps the body clickable after a programmatic move under a stationary cursor', async () => {
  vi.useFakeTimers()
  const pet = createPetWindow(options())
  const win = windows[0]!
  win.resolveLoad()
  await pet.ready
  // 渲染端尚未收到 pointerenter：光标静止，窗口移动到光标下方。
  electron.cursor.mockReturnValue({ x: 500 + 160, y: 300 + 160 })
  pet.setBounds({ x: 500, y: 300, width: 320, height: 320 })
  expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })
  // 渲染端随后报告全假（例如移动前遗留的 pointerleave），光标仍在身体上，必须保持可点击。
  pet.setInputState({ interactive: false, dragging: false, menuOpen: false })
  expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })
  // 窗口继续移动，指针兜底同样不能把输入关掉。
  pet.setBounds({ x: 520, y: 320, width: 320, height: 320 })
  vi.advanceTimersByTime(240)
  expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })
  // 光标离开身体后恢复透明穿透。
  electron.cursor.mockReturnValue({ x: 0, y: 0 })
  vi.advanceTimersByTime(120)
  expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })
})

it('keeps input during drag release and renderer-owned interaction even with the cursor elsewhere', async () => {
  vi.useFakeTimers()
  const pet = createPetWindow(options())
  const win = windows[0]!
  win.resolveLoad()
  await pet.ready
  electron.cursor.mockReturnValue({ x: 500 + 160, y: 300 + 160 })
  pet.setBounds({ x: 500, y: 300, width: 320, height: 320 })
  pet.setInputState({ interactive: true, dragging: true, menuOpen: false })
  expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })
  // 拖拽释放会报告全假，但光标仍在身体上：不能立刻变回穿透。
  pet.setInputState({ interactive: false, dragging: false, menuOpen: false })
  expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })
  vi.advanceTimersByTime(120)
  expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })
  // 光标离开后，渲染端明确占用的状态仍然优先，不会被兜底改写。
  electron.cursor.mockReturnValue({ x: 0, y: 0 })
  pet.setInputState({ interactive: true, dragging: false, menuOpen: false })
  vi.advanceTimersByTime(240)
  expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })
  pet.setInputState({ interactive: false, dragging: false, menuOpen: true })
  vi.advanceTimersByTime(240)
  expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })
  pet.setInputState({ interactive: false, dragging: false, menuOpen: false })
  vi.advanceTimersByTime(120)
  expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })
})

it('leaves transparent margins click-through while the body hit area accepts input', async () => {
  vi.useFakeTimers()
  const pet = createPetWindow(options())
  const win = windows[0]!
  win.resolveLoad()
  await pet.ready
  pet.setBounds({ x: 500, y: 300, width: 320, height: 320 })
  // 左侧透明边距（身体从 24% 开始）。
  electron.cursor.mockReturnValue({ x: 500 + 320 * 0.1, y: 300 + 160 })
  vi.advanceTimersByTime(120)
  expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })
  // 身体中心。
  electron.cursor.mockReturnValue({ x: 500 + 160, y: 300 + 160 })
  vi.advanceTimersByTime(120)
  expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })
  // 底部透明边距（身体在 90% 结束）。
  electron.cursor.mockReturnValue({ x: 500 + 160, y: 300 + 320 * 0.95 })
  vi.advanceTimersByTime(120)
  expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })
})

it('clears the pointer fallback when the window is disposed', async () => {
  vi.useFakeTimers()
  const pet = createPetWindow(options())
  const win = windows[0]!
  win.resolveLoad()
  await pet.ready
  pet.dispose()
  const calls = win.setIgnoreMouseEvents.mock.calls.length
  electron.cursor.mockReturnValue({ x: 500 + 160, y: 300 + 160 })
  vi.advanceTimersByTime(1200)
  expect(win.setIgnoreMouseEvents).toHaveBeenCalledTimes(calls)
  expect(vi.getTimerCount()).toBe(0)
})

it('clamps out-of-bounds logical moves to active display work areas while sizing viewport for oversized frames', () => {
  const pet = createPetWindow(options())
  const win = windows[0]!
  pet.setBounds({ x: -1200, y: 750, width: 320, height: 320 })
  expect(pet.getLayout()).toEqual({ bounds: { x: 0, y: 750, width: 320, height: 320 }, viewport: win.bounds })
  expect(win.bounds.width).toBeGreaterThan(320)
  pet.setBounds({ x: 0, y: 0, width: 2500, height: 1500 })
  expect(pet.getLayout()).toEqual({ bounds: { x: 0, y: -47, width: 2500, height: 1500 }, viewport: win.bounds })
  expect(win.bounds.width).toBeGreaterThanOrEqual(2500)
  expect(win.bounds.height).toBeGreaterThanOrEqual(1500)
})

it('allows moving onto a secondary display while clamping out-of-bounds coordinates to the workArea union', () => {
  const areas = [
    { workArea: { x: 0, y: 0, width: 1920, height: 1080 } },
    { workArea: { x: -1280, y: 0, width: 1280, height: 1024 } },
  ]
  electron.displays.mockReturnValue(areas)
  electron.matching.mockImplementation(bounds => bounds.x < 0 ? areas[1]! : areas[0]!)
  const pet = createPetWindow({ ...options(), bounds: { x: -900, y: 400, width: 320, height: 320 } })
  // 创建位置可以直接落在副屏工作区。
  expect(pet.getLayout().bounds).toEqual({ x: -900, y: 400, width: 320, height: 320 })
  pet.setBounds({ x: -900, y: 400, width: 320, height: 320 })
  expect(pet.getLayout().bounds).toEqual({ x: -900, y: 400, width: 320, height: 320 })
  // 即使 lockScreen=false，越屏坐标也必须按活跃工作区并集 + 身体盒垂直偏置（320px -> offsetY=70）裁剪。
  pet.setBounds({ x: -5000, y: -5000, width: 320, height: 320 })
  expect(pet.getLayout().bounds).toEqual({ x: -1280, y: -70, width: 320, height: 320 })
  pet.setBounds({ x: 5000, y: 5000, width: 320, height: 320 })
  expect(pet.getLayout().bounds).toEqual({ x: 1600, y: 830, width: 320, height: 320 })
})

it.each(['https://example.com/pet.html',
  'file:///tmp/pet.html',
  'dsh-app://app/index.html',
  'dsh-app://other/pet.html',
  'dsh-app://user@pet/index.html',
  'dsh-app://pet/index.html?url=https://evil.test',
  'dsh-app://pet/other.html'])('rejects untrusted document %s before creating a window',
  (documentUrl) => {
    expect(() => createPetWindow({ ...options(), documentUrl })).toThrow()
    expect(electron.create).not.toHaveBeenCalled()
  })

it.each([
  { x: Number.NaN, y: 0, width: 10, height: 10 },
  { x: 0, y: Infinity, width: 10, height: 10 },
  { x: 0, y: 0, width: 0, height: 10 },
  { x: 0, y: 0, width: 10.5, height: 10 },
])('rejects invalid geometry without touching native bounds: %j', (bounds) => {
  expect(() => createPetWindow({ ...options(), bounds })).toThrow()
  const pet = createPetWindow(options())
  expect(() => pet.setBounds(bounds)).toThrow()
  expect(windows[0]!.setBounds).not.toHaveBeenCalled()
})

it('rejects relative preload paths and blocks navigation and popups', () => {
  expect(() => createPetWindow({ ...options(), preloadPath: '../preload.cjs' })).toThrow()
  createPetWindow(options())
  const win = windows[0]!
  const event = { preventDefault: vi.fn() }
  win.webContents.emit('will-navigate', event, 'https://evil.test/')
  expect(event.preventDefault).toHaveBeenCalledOnce()
  const handler = win.webContents.setWindowOpenHandler.mock.calls[0]![0]
  expect(handler({ url: 'https://evil.test/' })).toEqual({ action: 'deny' })
})

it('reports document load failure, destroys its window and releases listeners', async () => {
  const pet = createPetWindow(options())
  const failure = new Error('missing pet document')
  windows[0]!.rejectLoad(failure)
  await expect(pet.ready).rejects.toThrow('missing pet document')
  expect(windows[0]!.destroyed).toBe(true)
  expect(windows[0]!.listenerCount('ready-to-show')).toBe(0)
  expect(windows[0]!.webContents.listenerCount('will-navigate')).toBe(0)
})


it('focuses the window once when a menu or chat overlay opens so outside clicks blur it', () => {
  const pet = createPetWindow(options())
  const win = windows[0]!
  pet.setInputState({ interactive: true, dragging: false, menuOpen: true })
  expect(win.focus).toHaveBeenCalledTimes(1)
  pet.setInputState({ interactive: true, dragging: false, menuOpen: true })
  expect(win.focus).toHaveBeenCalledTimes(1)
  pet.setInputState({ interactive: true, dragging: false, menuOpen: false })
  pet.setInputState({ interactive: true, dragging: false, menuOpen: true })
  expect(win.focus).toHaveBeenCalledTimes(2)
})


it('asks the renderer to close an overlay when the cursor leaves the whole window', () => {
  vi.useFakeTimers()
  const pet = createPetWindow(options())
  const win = windows[0]!
  win.resolveLoad()
  void pet.ready
  win.visible = true
  pet.setInputState({ interactive: true, dragging: false, menuOpen: true })
  electron.cursor.mockReturnValue({ x: 100, y: 100 })
  vi.advanceTimersByTime(120)
  electron.cursor.mockReturnValue({ x: win.bounds.x - 5, y: win.bounds.y - 5 })
  vi.advanceTimersByTime(180)
  expect(win.webContents.send).toHaveBeenCalledWith('dsh:pet:message', { type: 'overlay-cancel' })
  vi.advanceTimersByTime(240)
  expect(win.webContents.send).toHaveBeenCalledTimes(1)
})

it('keeps a fixed large native viewport around the logical pet while moving', () => {
  const pet = createPetWindow(options())
  const win = windows[0]!
  const viewport = { ...win.bounds }
  expect(viewport.width).toBeGreaterThan(320)
  expect(viewport.height).toBeGreaterThan(320)
  expect(viewport.x).toBeLessThanOrEqual(20)
  expect(viewport.y).toBeLessThanOrEqual(30)
  expect(viewport.x + viewport.width).toBeGreaterThanOrEqual(340)
  expect(viewport.y + viewport.height).toBeGreaterThanOrEqual(350)

  pet.setBounds({ x: 700, y: 400, width: 320, height: 320 })
  expect(win.bounds.width).toBe(viewport.width)
  expect(win.bounds.height).toBe(viewport.height)
  expect(win.bounds.x).toBeLessThanOrEqual(700)
  expect(win.bounds.y).toBeLessThanOrEqual(400)
  expect(win.bounds.x + win.bounds.width).toBeGreaterThanOrEqual(1020)
  expect(win.bounds.y + win.bounds.height).toBeGreaterThanOrEqual(720)
})

it('slides the viewport at either screen edge while leaving the pet anchor unchanged', () => {
  const left = createPetWindow({ ...options(), bounds: { x: 20, y: 200, width: 320, height: 320 } })
  const leftLayout = left.getLayout()
  expect(leftLayout.bounds).toEqual({ x: 20, y: 200, width: 320, height: 320 })
  expect(leftLayout.viewport.x).toBeLessThanOrEqual(20)
  expect(leftLayout.viewport.x + leftLayout.viewport.width - 340).toBeGreaterThanOrEqual(600)

  const right = createPetWindow({ ...options(), bounds: { x: 1580, y: 200, width: 320, height: 320 } })
  const rightLayout = right.getLayout()
  expect(rightLayout.bounds).toEqual({ x: 1580, y: 200, width: 320, height: 320 })
  expect(1580 - rightLayout.viewport.x).toBeGreaterThanOrEqual(600)
  expect(rightLayout.viewport.x + rightLayout.viewport.width).toBeGreaterThanOrEqual(1900)
})

it('fits the initial pet and subsequent motion to the display work area using unified body vertical inset', () => {
  const workArea = { x: 0, y: 0, width: 1366, height: 728 }
  electron.displays.mockReturnValue([{ workArea }])
  electron.primary.mockReturnValue({ workArea })
  electron.matching.mockReturnValue({ workArea })
  // 1000x728 逻辑盒内 16:9 视频高度 562.5 -> offsetY = 83
  const pet = createPetWindow({ ...options(), bounds: { x: 300, y: 200, width: 1000, height: 1000 } })
  expect(pet.getLayout().bounds).toEqual({ x: 300, y: 83, width: 1000, height: 728 })
  pet.setBounds({ x: 1500, y: -100, width: 1000, height: 728 })
  expect(pet.getLayout().bounds).toEqual({ x: 366, y: -83, width: 1000, height: 728 })
})

it('fits configured coordinates to the matching display when monitors have different heights', () => {
  const primary = { workArea: { x: 0, y: 0, width: 1920, height: 1080 } }
  const secondary = { workArea: { x: -1280, y: 0, width: 1280, height: 728 } }
  electron.displays.mockReturnValue([primary, secondary])
  electron.matching.mockImplementation(bounds => bounds.x < 0 ? secondary : primary)
  const pet = createPetWindow({ ...options(), bounds: { x: -1200, y: 600, width: 1000, height: 1000 } })
  expect(pet.getLayout().bounds).toEqual({ x: -1200, y: 83, width: 1000, height: 728 })
  pet.setBounds({ x: -1200, y: 600, width: 1000, height: 728 })
  expect(pet.getLayout().bounds).toEqual({ x: -1200, y: 83, width: 1000, height: 728 })
  pet.configureBounds({ x: -1200, y: 600, width: 1000, height: 1000 })
  expect(pet.getLayout().bounds).toEqual({ x: -1200, y: 83, width: 1000, height: 728 })
})

it('reports the actual native content bounds rather than the outer window bounds', () => {
  const pet = createPetWindow(options())
  const win = windows[0]!
  win.getContentBounds = () => ({ x: win.bounds.x + 4, y: win.bounds.y + 6, width: win.bounds.width - 8, height: win.bounds.height - 12 })
  expect(pet.getLayout().viewport).toEqual({
    x: win.bounds.x + 4, y: win.bounds.y + 6, width: win.bounds.width - 8, height: win.bounds.height - 12,
  })
  expect(pet.getLayout().viewport).not.toEqual(win.getBounds())
})

it('uses body and overlay rectangles for hit-testing even while an overlay is interactive', async () => {
  vi.useFakeTimers()
  const pet = createPetWindow(options())
  const win = windows[0]!
  win.resolveLoad()
  await pet.ready
  const state = {
    interactive: true, dragging: false, menuOpen: true,
    body: { x: 100.5, y: 80.5, width: 100, height: 120 },
    rects: [{ x: 300.5, y: 80.5, width: 100, height: 40 }],
  }
  electron.cursor.mockReturnValue({ x: win.bounds.x + 10, y: win.bounds.y + 10 })
  pet.setInputState(state)
  expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })
  electron.cursor.mockReturnValue({ x: win.bounds.x + 120, y: win.bounds.y + 100 })
  vi.advanceTimersByTime(60)
  expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })
  electron.cursor.mockReturnValue({ x: win.bounds.x + 320, y: win.bounds.y + 100 })
  vi.advanceTimersByTime(60)
  expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })
  electron.cursor.mockReturnValue({ x: win.bounds.x + 10, y: win.bounds.y + 10 })
  vi.advanceTimersByTime(60)
  expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })
  pet.setInputState({ ...state, dragging: true })
  expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })
})

it('focuses an editor without cancelling it on native blur or pointer timeout', async () => {
  vi.useFakeTimers()
  const pet = createPetWindow(options())
  const win = windows[0]
  if (!win) throw new Error('missing pet window')
  win.resolveLoad()
  await pet.ready
  electron.cursor.mockReturnValue({ x: win.bounds.x + 5, y: win.bounds.y + 5 })
  const inputState = {
    interactive: true, dragging: false, menuOpen: false, panelOpen: true,
    body: { x: 100, y: 100, width: 100, height: 100 },
    rects: [{ x: 300, y: 100, width: 100, height: 100 }],
  }
  pet.setInputState(inputState)
  expect(win.focus).toHaveBeenCalledOnce()
  vi.advanceTimersByTime(240)
  win.emit('blur')
  expect(win.webContents.send).not.toHaveBeenCalled()
  expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })
})

it('cancels an overlay outside its hit regions within 300ms without first seeing the cursor inside', async () => {
  vi.useFakeTimers()
  const pet = createPetWindow(options())
  const win = windows[0]!
  win.resolveLoad()
  await pet.ready
  electron.cursor.mockReturnValue({ x: win.bounds.x + 5, y: win.bounds.y + 5 })
  pet.setInputState({
    interactive: true, dragging: false, menuOpen: true,
    body: { x: 100, y: 100, width: 100, height: 100 },
    rects: [{ x: 300, y: 100, width: 100, height: 100 }],
  })
  vi.advanceTimersByTime(240)
  expect(win.webContents.send).toHaveBeenCalledWith('dsh:pet:message', { type: 'overlay-cancel' })
  expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })
  vi.advanceTimersByTime(240)
  expect(win.webContents.send).toHaveBeenCalledTimes(1)
})

it('keeps an overlay open while crossing its gap without blocking clicks through the gap', async () => {
  vi.useFakeTimers()
  const pet = createPetWindow(options())
  const win = windows[0]!
  win.resolveLoad()
  await pet.ready
  const state = {
    interactive: true, dragging: false, menuOpen: true,
    body: { x: 100, y: 100, width: 100, height: 100 },
    rects: [{ x: 300, y: 100, width: 100, height: 100 }],
    overlayRects: [{ x: 200, y: 140, width: 100, height: 20 }],
  }
  electron.cursor.mockReturnValue({ x: win.bounds.x + 250, y: win.bounds.y + 150 })
  pet.setInputState(state)
  expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })
  vi.advanceTimersByTime(240)
  expect(win.webContents.send).not.toHaveBeenCalledWith('dsh:pet:message', { type: 'overlay-cancel' })
  expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })
  electron.cursor.mockReturnValue({ x: win.bounds.x + 10, y: win.bounds.y + 10 })
  vi.advanceTimersByTime(240)
  expect(win.webContents.send).toHaveBeenCalledOnce()
  expect(win.webContents.send).toHaveBeenCalledWith('dsh:pet:message', { type: 'overlay-cancel' })
  expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })
})

it('shares a single pointer interval across multiple visible pet windows and clears it when all hide or dispose', async () => {
  vi.useFakeTimers()
  const first = createPetWindow(options())
  const second = createPetWindow({ ...options(), bounds: { x: 600, y: 300, width: 320, height: 320 } })
  // Before show, neither window is visible so zero intervals run.
  expect(vi.getTimerCount()).toBe(0)

  windows[0]?.resolveLoad()
  windows[1]?.resolveLoad()
  await Promise.all([first.ready, second.ready])

  // Two visible pet windows share exactly ONE module-level interval!
  expect(vi.getTimerCount()).toBe(1)

  // Hiding one keeps the shared interval running for the remaining visible window.
  first.hide()
  expect(vi.getTimerCount()).toBe(1)

  // Hiding the last visible window immediately clears the interval to zero.
  second.hide()
  expect(vi.getTimerCount()).toBe(0)

  // Re-showing restarts the single shared interval, and disposing all windows clears it to zero.
  first.show()
  second.show()
  expect(vi.getTimerCount()).toBe(1)
  first.dispose()
  expect(vi.getTimerCount()).toBe(1)
  second.dispose()
  expect(vi.getTimerCount()).toBe(0)
})

it('allows same-origin asset fetches in pet.html CSP while keeping external network blocked', () => {
  const html = readFileSync(resolve(import.meta.dirname, '../src/client/pet.html'), 'utf8')
  expect(html).toContain("connect-src 'self'")
  expect(html).not.toContain("connect-src 'none'")
  expect(html).toContain("default-src 'none'")
  expect(html).toContain("script-src 'self'")
  expect(html).toContain("media-src 'self' blob: data:")
  expect(html).toContain("object-src 'none'")
  expect(html).toContain("frame-src 'none'")
})

it('only enables native focusability while menuOpen or panelOpen is active and tightens the external drag magnet zone', async () => {
  vi.useFakeTimers()
  const pet = createPetWindow(options())
  const win = windows[0]!
  win.resolveLoad()
  await pet.ready

  const bodyState = {
    interactive: true, dragging: false, menuOpen: false,
    body: { x: 100, y: 100, width: 120, height: 160 },
    rects: [],
  }
  // Body/dock interaction must never make the window focusable or steal focus.
  pet.setInputState(bodyState)
  expect(win.setFocusable).not.toHaveBeenCalled()
  expect(win.focus).not.toHaveBeenCalled()

  // Opening menu/panel enables focusable before focus() and clears it back when closed.
  pet.setInputState({ ...bodyState, menuOpen: true })
  expect(win.setFocusable).toHaveBeenLastCalledWith(true)
  expect(win.focus).toHaveBeenCalledTimes(1)
  pet.setInputState(bodyState)
  expect(win.setFocusable).toHaveBeenLastCalledWith(false)

  // External drag outside body + 20px (even inside logical 320x320 bounds) must stay click-through.
  pet.setInputState({ ...bodyState, interactive: false })
  setExternalDragButtonProbeForTest(() => true)
  electron.cursor.mockReturnValue({ x: win.bounds.x + 20, y: win.bounds.y + 20 })
  vi.advanceTimersByTime(60)
  expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })

  // External drag within body + 20px turns off click-through up to the 1000ms lease, then expires.
  electron.cursor.mockReturnValue({ x: win.bounds.x + 90, y: win.bounds.y + 90 })
  vi.advanceTimersByTime(60)
  expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })
  vi.advanceTimersByTime(1020)
  expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })
})

it('resets the external drag click-through lease whenever the cursor enters an accepting region', async () => {
  vi.useFakeTimers()
  const pet = createPetWindow(options())
  const win = windows[0]!
  win.resolveLoad()
  await pet.ready
  try {
    const bodyState = {
      interactive: false, dragging: false, menuOpen: false,
      body: { x: 100, y: 100, width: 120, height: 160 },
      rects: [{ x: 80, y: 270, width: 160, height: 40 }],
    }
    pet.setInputState(bodyState)
    setExternalDragButtonProbeForTest(() => true)

    // Enter magnet zone and let the 1000ms lease fully expire.
    electron.cursor.mockReturnValue({ x: win.bounds.x + 90, y: win.bounds.y + 90 })
    vi.advanceTimersByTime(60)
    expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })
    vi.advanceTimersByTime(1020)
    expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })

    // Move into accepting dropOverlay pill rect (baseAccepts = true) to reset lease latch.
    electron.cursor.mockReturnValue({ x: win.bounds.x + 120, y: win.bounds.y + 285 })
    vi.advanceTimersByTime(60)
    expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })
    vi.advanceTimersByTime(1200)
    expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })

    // Slipping back into magnet zone must grant a fresh 1000ms grace lease instead of snapping click-through ON.
    electron.cursor.mockReturnValue({ x: win.bounds.x + 91, y: win.bounds.y + 90 })
    vi.advanceTimersByTime(60)
    expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })
    vi.advanceTimersByTime(500)
    expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })
    vi.advanceTimersByTime(560)
    expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })
  } finally {
    pet.dispose()
    vi.useRealTimers()
  }
})

it('emits normalized cross-screen cursor gaze past deadband and suppresses while dragging, hidden, or minimized', async () => {
  vi.useFakeTimers()
  const onCursorGaze = vi.fn<(gaze: { nx: number; ny: number }) => void>()
  const pet = createPetWindow({ ...options(), onCursorGaze })
  const win = windows[0]! as FakeWindow & { isMinimized?: () => boolean }
  let minimized = false
  win.isMinimized = () => minimized
  win.resolveLoad()
  await pet.ready

  // First stationary sample does not emit
  vi.advanceTimersByTime(60)
  expect(onCursorGaze).not.toHaveBeenCalled()

  // Moving cursor onto secondary monitor to the right emits positive nx in (0, 1]
  electron.cursor.mockReturnValue({ x: 2400, y: 190 })
  vi.advanceTimersByTime(60)
  expect(onCursorGaze).toHaveBeenCalledTimes(1)
  const firstGaze = onCursorGaze.mock.calls[0]![0]
  expect(firstGaze.nx).toBeGreaterThan(0.2)
  expect(firstGaze.nx).toBeLessThanOrEqual(1)
  expect(Math.abs(firstGaze.ny)).toBeLessThanOrEqual(1)

  // Moving within <3px deadband does not emit
  electron.cursor.mockReturnValue({ x: 2401, y: 191 })
  vi.advanceTimersByTime(60)
  expect(onCursorGaze).toHaveBeenCalledTimes(1)

  // Dragging, minimized, and hidden suppress gaze emission
  pet.setInputState({ interactive: true, dragging: true, menuOpen: false })
  electron.cursor.mockReturnValue({ x: -300, y: 190 })
  vi.advanceTimersByTime(60)
  expect(onCursorGaze).toHaveBeenCalledTimes(1)

  minimized = true
  pet.setInputState({ interactive: false, dragging: false, menuOpen: false })
  electron.cursor.mockReturnValue({ x: -400, y: 190 })
  vi.advanceTimersByTime(60)
  expect(onCursorGaze).toHaveBeenCalledTimes(1)

  minimized = false
  pet.hide()
  electron.cursor.mockReturnValue({ x: -500, y: 190 })
  vi.advanceTimersByTime(60)
  expect(onCursorGaze).toHaveBeenCalledTimes(1)

  pet.show()
  electron.cursor.mockReturnValue({ x: -600, y: 190 })
  vi.advanceTimersByTime(60)
  expect(onCursorGaze).toHaveBeenCalledTimes(2)
  expect(onCursorGaze.mock.calls[1]![0].nx).toBeLessThan(0)
  pet.dispose()
})

it('falls back to the bundled dsh runtime manifest when loading koffi from packaged app.asar/lib/main.js', () => {
  const fakeKoffi = { load: vi.fn() }
  const seenFroms: string[] = []
  const asarMainUrl = 'file:///C:/Program%20Files/Avenlo/resources/app.asar/lib/main.js'
  const loaded = loadWin32Koffi(asarMainUrl, (from) => {
    const href = typeof from === 'string' ? from : from.href
    seenFroms.push(href)
    return (id: string) => {
      expect(id).toBe('koffi')
      if (href.endsWith('/lib/main.js')) throw new Error('MODULE_NOT_FOUND')
      if (href.endsWith('/app.asar/dsh/package.json')) return fakeKoffi
      throw new Error(`unexpected lookup: ${href}`)
    }
  })
  expect(loaded).toBe(fakeKoffi)
  expect(seenFroms).toEqual([
    asarMainUrl,
    'file:///C:/Program%20Files/Avenlo/resources/app.asar/dsh/package.json',
  ])
})

it('never snaps back to the primary display during multi-DPI secondary display boundary clamping (#439)', () => {
  const primaryDisplay = {
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    workArea: { x: 0, y: 0, width: 1920, height: 1040 },
  }
  // Secondary 4K@150% display to the left with smaller DIP workArea
  const secondaryDisplay = {
    bounds: { x: -1280, y: 0, width: 1280, height: 720 },
    workArea: { x: -1280, y: 0, width: 1280, height: 680 },
  }
  electron.displays.mockReturnValue([primaryDisplay, secondaryDisplay])
  electron.primary.mockReturnValue(primaryDisplay)
  electron.matching.mockImplementation((rect) => {
    const intersects = (box: Area) => rect.x < box.x + box.width && rect.x + rect.width > box.x
      && rect.y < box.y + box.height && rect.y + rect.height > box.y
    if (intersects(secondaryDisplay.bounds)) return secondaryDisplay
    if (intersects(primaryDisplay.bounds)) return primaryDisplay
    // Simulate Electron falling back to primaryDisplay when rect is pushed off secondary edge after DPI scale change
    return primaryDisplay
  })

  const pet = createPetWindow({
    ...options(),
    bounds: { x: -1200, y: 100, width: 320, height: 320 },
  })
  try {
    // Pet was at x=-1800 before DPI increase shrunk secondary bounds to [-1280, 0]
    expect(pet.configureBounds({ x: -1800, y: 800, width: 320, height: 320 })).toBe(true)
    const layout = pet.getLayout()
    expect(layout.bounds.x).toBe(-1280)
    expect(layout.bounds.y).toBe(680 - 320 + 70)
    expect(layout.bounds.x).toBeLessThan(0)
  } finally {
    pet.dispose()
  }
})

it('softly yields topmost band when opt-in window-supervisor detects an overlapping foreground window', async () => {
  vi.useFakeTimers()
  const pet = createPetWindow({ ...options(), bounds: { x: 100, y: 100, width: 320, height: 320 } })
  const win = windows[0]!
  win.resolveLoad()
  await pet.ready

  let overlap = true
  setForegroundWindowProbeForTest(() => (overlap
    ? { rect: { x: 0, y: 0, width: 1200, height: 800 }, isZoomed: true, title: 'Editor' }
    : { rect: { x: 900, y: 900, width: 400, height: 300 }, isZoomed: false, title: 'Terminal' }))

  // Opt-in enabled while foreground window overlaps -> softly yields and suspends 5s reassertTopmost
  expect(pet.setWindowSupervisor?.(true)).toBe(true)
  expect(win.topmostFlag).toBe(false)
  const callsAfterYield = win.setAlwaysOnTop.mock.calls.length
  vi.advanceTimersByTime(6000)
  expect(win.setAlwaysOnTop).toHaveBeenCalledTimes(callsAfterYield)

  // Once foreground window no longer overlaps -> restores topmost band
  overlap = false
  vi.advanceTimersByTime(300)
  expect(win.topmostFlag).toBe(true)
  expect(win.inTopmostBand).toBe(true)

  // Disabling window-supervisor restores topmost if yielded
  overlap = true
  vi.advanceTimersByTime(300)
  expect(win.topmostFlag).toBe(false)
  expect(pet.setWindowSupervisor?.(false)).toBe(true)
  expect(win.topmostFlag).toBe(true)
  pet.dispose()
})

it('converts Win32 physical rects via screenToDipPoint on mixed-DPI displays and passes win to screenToDipRect fallback', () => {
  // Primary 150% monitor [0, 1920) -> DIP [0, 1280); Secondary 100% monitor [1920, 3840) -> DIP [1280, 3200)
  const screenToDipPoint = vi.fn(({ x, y }: { x: number; y: number }) => (
    x >= 1920
      ? { x: 1280 + (x - 1920), y }
      : { x: Math.round(x / 1.5), y: Math.round(y / 1.5) }
  ))
  const screenToDipRect = vi.fn()
  const dip = convertPhysicalRectToDip(
    { left: 2020, top: 100, right: 3020, bottom: 900 },
    { screenToDipPoint, screenToDipRect },
    null,
  )
  expect(dip).toEqual({ x: 1380, y: 100, width: 1000, height: 800 })
  expect(screenToDipPoint).toHaveBeenCalledTimes(2)
  expect(screenToDipRect).not.toHaveBeenCalled()

  // Fallback when screenToDipPoint is unavailable: must pass the owning BrowserWindow, not null
  const pet = createPetWindow(options())
  const win = windows[0]!
  const rectFallback = vi.fn((_w, r: Area) => ({ x: r.x / 2, y: r.y / 2, width: r.width / 2, height: r.height / 2 }))
  const converted = convertPhysicalRectToDip(
    { left: 200, top: 100, right: 600, bottom: 500 },
    { screenToDipRect: rectFallback },
    pet.window,
  )
  expect(rectFallback).toHaveBeenCalledWith(pet.window, { x: 200, y: 100, width: 400, height: 400 })
  expect(converted).toEqual({ x: 100, y: 50, width: 200, height: 200 })
  expect(win.destroyed).toBe(false)
  pet.dispose()
})

it('pins the 1536x824 viewport to the 1080p@125% workArea with zero native window moves across the entire workArea', () => {
  const scaled125 = { x: 0, y: 0, width: 1536, height: 824 }
  electron.displays.mockReturnValue([{ workArea: scaled125 }])
  electron.primary.mockReturnValue({ workArea: scaled125 })
  electron.matching.mockReturnValue({ workArea: scaled125 })
  const pet = createPetWindow({ ...options(), bounds: { x: 100, y: 100, width: 320, height: 320 } })
  const win = windows[0]!
  const setPositionSpy = vi.fn((x: number, y: number) => { win.bounds = { ...win.bounds, x, y } })
  ;(win as FakeWindow & { setPosition?: (x: number, y: number) => void }).setPosition = setPositionSpy
  try {
    expect(pet.getLayout().viewport).toEqual({ x: 0, y: 0, width: 1536, height: 824 })
    win.setBounds.mockClear()
    setPositionSpy.mockClear()
    for (const [x, y] of [[0, 0], [600, 300], [1216, 504], [40, 480], [1180, 20]] as const) {
      pet.setBounds({ x, y, width: 320, height: 320 })
      expect(pet.getLayout().bounds).toEqual({ x, y, width: 320, height: 320 })
    }
    expect(win.setBounds).not.toHaveBeenCalled()
    expect(setPositionSpy).not.toHaveBeenCalled()
  } finally {
    pet.dispose()
  }
})

it('uses viewport hysteresis across 1920x1080 and slides only when approaching the viewport edge or a second display', () => {
  const primary = { x: 0, y: 0, width: 1920, height: 1080 }
  const secondary = { x: 1920, y: 0, width: 1920, height: 1080 }
  electron.displays.mockReturnValue([{ workArea: primary }, { workArea: secondary }])
  electron.primary.mockReturnValue({ workArea: primary })
  electron.matching.mockImplementation(rect => (rect.x + rect.width / 2 >= 1920 ? { workArea: secondary } : { workArea: primary }))
  const pet = createPetWindow({ ...options(), bounds: { x: 100, y: 200, width: 320, height: 320 } })
  const win = windows[0]!
  const setPositionSpy = vi.fn((x: number, y: number) => { win.bounds = { ...win.bounds, x, y } })
  ;(win as FakeWindow & { setPosition?: (x: number, y: number) => void }).setPosition = setPositionSpy
  try {
    expect(pet.getLayout().viewport).toEqual({ x: 0, y: 0, width: 1720, height: 1080 })
    win.setBounds.mockClear()
    setPositionSpy.mockClear()
    // Mid-screen drags remain comfortably inside [0..1720] x [0..1080] with 0 native OS moves
    for (const [x, y] of [[300, 120], [800, 420], [1200, 680], [1340, 740]] as const) {
      pet.setBounds({ x, y, width: 320, height: 320 })
    }
    expect(win.setBounds).not.toHaveBeenCalled()
    expect(setPositionSpy).not.toHaveBeenCalled()
    // Crossing past the hysteresis pad near viewport right edge slides onto secondary space cleanly
    pet.setBounds({ x: 2100, y: 400, width: 320, height: 320 })
    expect(setPositionSpy).toHaveBeenCalledTimes(1)
    expect(win.setBounds).not.toHaveBeenCalled()
    expect(pet.getLayout().viewport.x).toBeGreaterThanOrEqual(1920)
    expect(pet.getLayout().viewport.x + pet.getLayout().viewport.width).toBeGreaterThanOrEqual(2420)
  } finally {
    pet.dispose()
  }
})

it('fast-paths syncInput while dragging without polling cursor and only checks the 150ms drag-button watchdog', async () => {
  vi.useFakeTimers()
  const externalProbe = vi.fn(() => true)
  setExternalDragButtonProbeForTest(externalProbe)
  const pet = createPetWindow(options())
  const win = windows[0]!
  win.resolveLoad()
  await pet.ready
  electron.cursor.mockClear()
  externalProbe.mockClear()
  pet.setInputState({ interactive: true, dragging: true, menuOpen: false })
  expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })
  vi.advanceTimersByTime(300)
  expect(electron.cursor).not.toHaveBeenCalled()
  expect(externalProbe).toHaveBeenCalledTimes(2)
  pet.setInputState({ interactive: false, dragging: false, menuOpen: false })
  expect(electron.cursor).toHaveBeenCalled()
  pet.dispose()
})

it('verifies and retries mixed-DPI setBounds resize even while dragging across monitors with sizePercent', () => {
  const small = { x: -600, y: 0, width: 600, height: 900 }
  electron.displays.mockReturnValue([{ workArea: primaryArea }, { workArea: small }])
  electron.matching.mockImplementation(rect => ({ workArea: rect.x < 0 ? small : primaryArea }))
  const pet = createPetWindow({ ...options(), sizePercent: 20, bounds: { x: 100, y: 100, width: 1000, height: 1000 } })
  const win = windows[0]!
  try {
    pet.setInputState({ interactive: true, dragging: true, menuOpen: false })
    let resizeCalls = 0
    win.setBounds.mockImplementation((next: Area) => {
      resizeCalls += 1
      // Simulate Windows mixed-DPI lag where the first setBounds applies stale dimensions
      win.bounds = resizeCalls === 1 ? { ...next, width: next.width + 200 } : next
    })
    win.setBounds.mockClear()
    expect(pet.setBounds({ x: -550, y: 50, width: 1000, height: 1000 })).toBe(true)
    expect(win.setBounds).toHaveBeenCalledTimes(2)
    expect(pet.getLayout().bounds).toEqual({ x: -550, y: 50, width: 320, height: 320 })
    expect(win.bounds.width).toBe(600)
    expect(win.bounds.height).toBe(900)
  } finally {
    pet.dispose()
  }
})

it('reuses FFI scratch buffers while reflecting dynamic tab title updates on the same HWND', () => {
  const rectBuffers = new Set<Int32Array>()
  const textBuffers = new Set<Uint16Array>()
  let activeHwnd: { addr: bigint; title: string; rect: [number, number, number, number] } = {
    addr: 0x100n, title: 'Editor', rect: [10, 20, 410, 320],
  }
  const getWindowTextW = vi.fn((_hwnd: unknown, buf: Uint16Array) => {
    textBuffers.add(buf)
    for (let i = 0; i < activeHwnd.title.length; i++) buf[i] = activeHwnd.title.charCodeAt(i)
    return activeHwnd.title.length
  })
  const getWindowRect = vi.fn((_hwnd: unknown, buf: Int32Array) => {
    rectBuffers.add(buf)
    buf[0] = activeHwnd.rect[0]
    buf[1] = activeHwnd.rect[1]
    buf[2] = activeHwnd.rect[2]
    buf[3] = activeHwnd.rect[3]
    return true
  })
  const probe = createWin32ForegroundProbe(
    {
      getForegroundWindow: () => activeHwnd,
      getWindowRect,
      isZoomed: () => false,
      getWindowTextW,
      addressOf: handle => (handle as { addr: bigint }).addr,
    },
    physical => ({
      x: physical.left,
      y: physical.top,
      width: physical.right - physical.left,
      height: physical.bottom - physical.top,
    }),
    () => 0x999n,
  )
  const fakeWin = new FakeWindow()
  const dummyWin: unknown = fakeWin

  expect(probe(dummyWin as Electron.BrowserWindow)).toEqual({ rect: { x: 10, y: 20, width: 400, height: 300 }, isZoomed: false, title: 'Editor' })
  activeHwnd = { addr: 0x100n, title: 'Editor - Tab 2', rect: [10, 20, 410, 320] }
  expect(probe(dummyWin as Electron.BrowserWindow)).toEqual({ rect: { x: 10, y: 20, width: 400, height: 300 }, isZoomed: false, title: 'Editor - Tab 2' })
  expect(getWindowTextW).toHaveBeenCalledTimes(2)
  expect(getWindowRect).toHaveBeenCalledTimes(2)
  expect(rectBuffers.size).toBe(1)
  expect(textBuffers.size).toBe(1)

  activeHwnd = { addr: 0x200n, title: '', rect: [0, 0, 100, 100] }
  expect(probe(dummyWin as Electron.BrowserWindow)?.title).toBe('')
  activeHwnd = { addr: 0x200n, title: 'Browser', rect: [0, 0, 100, 100] }
  expect(probe(dummyWin as Electron.BrowserWindow)?.title).toBe('Browser')
  expect(getWindowTextW).toHaveBeenCalledTimes(4)
  expect(rectBuffers.size).toBe(1)
  expect(textBuffers.size).toBe(1)
})

it('tolerates Windows 125%/150% fractional DPI viewport rounding with zero per-frame setBounds/getContentBounds/getAllDisplays churn', () => {
  // Real Windows 2560x1440@125% primary (2048x1152 DIP) + 462x462 pet -> non-oversized 1862x1152 viewport,
  // where Windows 1.25x rounding returns 1863x1154 outer / 1863x1153 content (+1/+2 DIP variance).
  const primary125 = { x: 0, y: 0, width: 2048, height: 1152 }
  electron.displays.mockReturnValue([{ workArea: primary125 }])
  electron.primary.mockReturnValue({ workArea: primary125 })
  electron.matching.mockReturnValue({ workArea: primary125 })
  const pet = createPetWindow({ ...options(), bounds: { x: 1400, y: 500, width: 462, height: 462 } })
  const win = windows[0]!
  expect(electron.create).toHaveBeenCalledWith(expect.objectContaining({
    x: 186, y: 0, width: 1862, height: 1152,
  }))
  // Simulate Windows 1.25x fractional DPI rounding (+1/+2 DIP outer, +1/+1 DIP content)
  win.bounds = { x: 186, y: 0, width: 1863, height: 1154 }
  let contentBoundsReads = 0
  let contentSize = { width: 1863, height: 1153 }
  win.getContentBounds = () => {
    contentBoundsReads += 1
    return { x: win.bounds.x, y: win.bounds.y, width: contentSize.width, height: contentSize.height }
  }
  const setPositionSpy = vi.fn((x: number, y: number) => {
    win.bounds = { x, y, width: contentSize.width, height: contentSize.height + 1 }
  })
  ;(win as FakeWindow & { setPosition?: (x: number, y: number) => void }).setPosition = setPositionSpy
  win.setBounds.mockImplementation((next: Area) => {
    win.bounds = { x: next.x, y: next.y, width: next.width + 1, height: next.height + 2 }
    contentSize = { width: next.width + 1, height: next.height + 1 }
  })
  try {
    pet.setInputState({ interactive: true, dragging: true, menuOpen: false })
    expect(pet.getLayout().viewport).toEqual({ x: 186, y: 0, width: 1863, height: 1153 })

    // 100 frames inside [235..1535] x [0..680]: ZERO native moves, ZERO resizes, ZERO getContentBounds, ZERO getAllDisplays!
    win.setBounds.mockClear()
    setPositionSpy.mockClear()
    electron.displays.mockClear()
    contentBoundsReads = 0
    for (let i = 0; i < 100; i++) {
      pet.setBounds({ x: 1380 - i * 10, y: 490 - (i % 40), width: 462, height: 462 })
      pet.getLayout()
    }
    expect(win.setBounds).not.toHaveBeenCalled()
    expect(setPositionSpy).not.toHaveBeenCalled()
    expect(contentBoundsReads).toBe(0)
    expect(electron.displays).not.toHaveBeenCalled()

    // Dragging past left viewport hysteresis pad (x = 40 < 186 + 48): ONE setPosition, ZERO setBounds resize!
    pet.setBounds({ x: 40, y: 450, width: 462, height: 462 })
    expect(setPositionSpy).toHaveBeenCalledTimes(1)
    expect(win.setBounds).not.toHaveBeenCalled()

    // A genuine size change with +1/+2 DIP rounding executes ONE setBounds (no false retry for rounding variance)
    win.setBounds.mockClear()
    setPositionSpy.mockClear()
    pet.setBounds({ x: 40, y: 450, width: 400, height: 400 })
    expect(win.setBounds).toHaveBeenCalledTimes(1)
    expect(pet.getLayout().viewport).toEqual({ x: 0, y: 0, width: 1801, height: 1153 })
  } finally {
    pet.dispose()
  }
})

it('clamps bottom-right 462x462 pet viewport to 1920x1080 without negative Y, bottom clipping, or setBounds churn', () => {
  const pet = createPetWindow({
    ...options(),
    bounds: { x: 1434, y: 518, width: 462, height: 462 },
    home: { anchor: 'bottom-right', offsetX: 24, offsetY: 100 },
  })
  const win = windows[0]!
  const setPositionSpy = vi.fn((x: number, y: number) => { win.bounds = { ...win.bounds, x, y } })
  ;(win as FakeWindow & { setPosition?: (x: number, y: number) => void }).setPosition = setPositionSpy
  try {
    const layout = pet.getLayout()
    expect(layout.bounds).toEqual({ x: 1434, y: 518, width: 462, height: 462 })
    expect(layout.viewport).toEqual({ x: 58, y: 0, width: 1862, height: 1080 })
    expect(layout.viewport.y).toBe(0)
    expect(layout.viewport.y + layout.viewport.height).toBeGreaterThanOrEqual(518 + 462 + 100)

    win.setBounds.mockClear()
    setPositionSpy.mockClear()
    for (const [x, y] of [[1434, 518], [1400, 618], [600, 518], [1200, 0]] as const) {
      pet.setBounds({ x, y, width: 462, height: 462 })
    }
    expect(win.setBounds).not.toHaveBeenCalled()
    expect(setPositionSpy).not.toHaveBeenCalled()

    // Body-aligned ceiling (y=-40 / y=-101) and taskbar landing (y=719) keep viewport pinned at y=0 with zero native moves.
    pet.setBounds({ x: 1434, y: -40, width: 462, height: 462 })
    expect(pet.getLayout().bounds.y).toBe(-40)
    expect(pet.getLayout().viewport.y).toBe(0)
    pet.setBounds({ x: 1434, y: 719, width: 462, height: 462 })
    expect(pet.getLayout().bounds.y).toBe(719)
    expect(pet.getLayout().viewport.y).toBe(0)
    // Pushing beyond ceiling/taskbar clamps to [-101, 719] without shifting viewport.
    pet.setBounds({ x: 1434, y: -220, width: 462, height: 462 })
    expect(pet.getLayout().bounds.y).toBe(-101)
    pet.setBounds({ x: 1434, y: 900, width: 462, height: 462 })
    expect(pet.getLayout().bounds.y).toBe(719)
    expect(win.setBounds).not.toHaveBeenCalled()
    expect(setPositionSpy).not.toHaveBeenCalled()
  } finally {
    pet.dispose()
  }
})

it('does not enable capture exclusion on creation and retries setCaptureExcluded cleanly after failure', async () => {
  vi.useFakeTimers()
  const onCursorGaze = vi.fn()
  const pet = createPetWindow({ ...options(), onCursorGaze })
  const win = windows[0]! as FakeWindow & { isMinimized?: ReturnType<typeof vi.fn> }
  win.isMinimized = vi.fn(() => false)
  win.resolveLoad()
  await pet.ready
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    expect(electron.create).toHaveBeenCalledWith(expect.objectContaining({
      focusable: false,
      skipTaskbar: true,
    }))
    expect(win.setContentProtection).not.toHaveBeenCalled()

    // Transient failure must return false without latching captureExcluded, allowing retry.
    win.setContentProtection.mockImplementationOnce(() => { throw new Error('DWM unavailable') })
    expect(pet.setCaptureExcluded?.(true)).toBe(false)
    expect(win.setContentProtection).toHaveBeenCalledTimes(1)

    expect(pet.setCaptureExcluded?.(true)).toBe(true)
    expect(win.setContentProtection).toHaveBeenCalledTimes(2)
    expect(win.setContentProtection).toHaveBeenLastCalledWith(true)

    // Redundant call after success is idempotent.
    expect(pet.setCaptureExcluded?.(true)).toBe(true)
    expect(win.setContentProtection).toHaveBeenCalledTimes(2)

    // Missing setContentProtection returns false without latching false, then succeeds once available.
    const savedProtection = win.setContentProtection
    ;(win as { setContentProtection?: typeof savedProtection | undefined }).setContentProtection = undefined
    expect(pet.setCaptureExcluded?.(false)).toBe(false)
    win.setContentProtection = savedProtection

    expect(pet.setCaptureExcluded?.(false)).toBe(true)
    expect(win.setContentProtection).toHaveBeenCalledTimes(3)
    expect(win.setContentProtection).toHaveBeenLastCalledWith(false)

    expect(pet.setCaptureExcluded?.(false)).toBe(true)
    expect(win.setContentProtection).toHaveBeenCalledTimes(3)

    // Resuming from fullscreen suppression invalidates cursor cache so syncInput re-evaluates on stationary cursor.
    electron.cursor.mockReturnValue({ x: 1200, y: 600 })
    vi.advanceTimersByTime(60)
    pet.setFullscreenSuppressed(true)
    win.isMinimized.mockClear()
    pet.setFullscreenSuppressed(false)
    expect(win.isMinimized).toHaveBeenCalledTimes(1)

    pet.dispose()
    expect(pet.setCaptureExcluded?.(true)).toBe(false)
    expect(win.setContentProtection).toHaveBeenCalledTimes(3)
  } finally {
    warnSpy.mockRestore()
    pet.dispose()
    vi.useRealTimers()
  }
})

it('locks click-through, pauses topmost/supervisor polling, suppresses focus steals in Skydive passive mode, and restores focusability on exit', async () => {
  vi.useFakeTimers()
  const pet = createPetWindow({ ...options(), windowSupervisor: true })
  const win = windows[0]!
  win.resolveLoad()
  await pet.ready
  try {
    // Move cursor over pet body center (bounds x=20..340, y=30..350) so pet is interactive before Skydive starts.
    electron.cursor.mockReturnValue({ x: 180, y: 190 })
    vi.advanceTimersByTime(60)
    expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })

    // Open menu before entering passive mode: focusable turns true, then passive turns it false.
    pet.setInputState({ interactive: true, dragging: false, menuOpen: true, panelOpen: false })
    expect(win.setFocusable).toHaveBeenLastCalledWith(true)

    // Enter Skydive passive mode: immediately locks click-through, clears focusable, pauses timers, and blocks setFocusable/focus.
    expect(pet.setSkydivePassive(true)).toBe(true)
    expect(win.setFocusable).toHaveBeenLastCalledWith(false)
    expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })

    win.setAlwaysOnTop.mockClear()
    win.setFocusable.mockClear()
    win.focus.mockClear()
    win.setIgnoreMouseEvents.mockClear()

    pet.setInputState({ interactive: true, dragging: false, menuOpen: false, panelOpen: true })
    expect(win.setFocusable).not.toHaveBeenCalledWith(true)
    expect(win.focus).not.toHaveBeenCalled()
    expect(win.setIgnoreMouseEvents).not.toHaveBeenCalledWith(false, { forward: true })

    vi.advanceTimersByTime(6_000)
    expect(win.setAlwaysOnTop).not.toHaveBeenCalled()
    expect(win.setIgnoreMouseEvents).not.toHaveBeenCalledWith(false, { forward: true })

    // Exit Skydive passive mode while panelOpen is true: restores focusability and hit-testing without stealing focus.
    expect(pet.setSkydivePassive(false)).toBe(true)
    expect(win.setFocusable).toHaveBeenCalledTimes(1)
    expect(win.setFocusable).toHaveBeenLastCalledWith(true)
    expect(win.focus).not.toHaveBeenCalled()
    expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })

    // Exiting passive mode when neither menuOpen nor panelOpen is open keeps focusable false.
    pet.setInputState({ interactive: true, dragging: false, menuOpen: false, panelOpen: false })
    expect(win.setFocusable).toHaveBeenLastCalledWith(false)
    win.setFocusable.mockClear()
    expect(pet.setSkydivePassive(true)).toBe(true)
    expect(pet.setSkydivePassive(false)).toBe(true)
    expect(win.setFocusable).not.toHaveBeenCalled()
  } finally {
    pet.dispose()
    vi.useRealTimers()
  }
})

it('P0-1: keeps mouse interactive across narrow overlayRects menu corridors while leaving wide gaps click-through', async () => {
  vi.useFakeTimers()
  const pet = createPetWindow(options())
  const win = windows[0]!
  win.resolveLoad()
  await pet.ready
  try {
    const state = {
      interactive: true,
      dragging: false,
      menuOpen: true,
      body: { x: 100, y: 100, width: 100, height: 100 },
      rects: [
        { x: 206, y: 100, width: 200, height: 180 },
        { x: 410, y: 100, width: 180, height: 140 },
      ],
      overlayRects: [
        { x: 200, y: 100, width: 6, height: 100 },
        { x: 406, y: 100, width: 4, height: 140 },
        { x: 100, y: 200, width: 100, height: 12 },
        { x: 200, y: 300, width: 100, height: 20 },
      ],
    }

    // 6px body->menu vertical corridor stays interactive and keeps menu open
    electron.cursor.mockReturnValue({ x: win.bounds.x + 203, y: win.bounds.y + 150 })
    pet.setInputState(state)
    expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })
    vi.advanceTimersByTime(180)
    expect(win.webContents.send).not.toHaveBeenCalledWith('dsh:pet:message', { type: 'overlay-cancel' })

    // 4px submenu gap stays interactive
    electron.cursor.mockReturnValue({ x: win.bounds.x + 408, y: win.bounds.y + 120 })
    vi.advanceTimersByTime(60)
    expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })

    // 12px horizontal corridor stays interactive
    electron.cursor.mockReturnValue({ x: win.bounds.x + 150, y: win.bounds.y + 206 })
    vi.advanceTimersByTime(60)
    expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })

    // Wide 100x20 overlayRect (>16 in both dimensions) stays click-through while keeping menu alive
    electron.cursor.mockReturnValue({ x: win.bounds.x + 250, y: win.bounds.y + 310 })
    vi.advanceTimersByTime(60)
    expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })
    vi.advanceTimersByTime(180)
    expect(win.webContents.send).not.toHaveBeenCalledWith('dsh:pet:message', { type: 'overlay-cancel' })

    // When menuOpen is false, narrow overlayRects never capture input
    electron.cursor.mockReturnValue({ x: win.bounds.x + 203, y: win.bounds.y + 150 })
    pet.setInputState({ ...state, menuOpen: false })
    expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })
  } finally {
    pet.dispose()
    vi.useRealTimers()
  }
})

it('P0-4: applies Win32 tool-window style once at creation, sets non-minimizable flags, guards unsolicited close, restores minimized window, and reasserts topmost on non-focusable transition', async () => {
  const pet = createPetWindow(options())
  const win = windows[0]! as FakeWindow & {
    isMinimized?: ReturnType<typeof vi.fn>
    restore?: ReturnType<typeof vi.fn>
  }
  let minimized = false
  win.isMinimized = vi.fn(() => minimized)
  win.restore = vi.fn(() => { minimized = false })
  try {
    expect(electron.create).toHaveBeenCalledWith(expect.objectContaining({
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
    }))
    expect(electron.applyToolWindowStyle).toHaveBeenCalledTimes(1)
    expect(electron.applyToolWindowStyle).toHaveBeenCalledWith(win)

    win.resolveLoad()
    await pet.ready
    expect(electron.applyToolWindowStyle.mock.invocationCallOrder[0]).toBeLessThan(
      win.showInactive.mock.invocationCallOrder[0]!,
    )

    // Opening and closing menu/panel must NEVER re-apply Win32 tool-window style,
    // and transitioning focusable true -> false immediately reasserts topmost.
    pet.setInputState({ interactive: true, dragging: false, menuOpen: true })
    expect(electron.applyToolWindowStyle).toHaveBeenCalledTimes(1)

    // Unsolicited native 'close' (Alt+F4) must be prevented, cancel overlays including panels, and keep the window alive.
    const closeEvent = { preventDefault: vi.fn() }
    win.emit('close', closeEvent)
    expect(closeEvent.preventDefault).toHaveBeenCalledTimes(1)
    expect(win.destroyed).toBe(false)
    expect(win.webContents.send).toHaveBeenCalledWith('dsh:pet:message', { type: 'overlay-cancel', includePanel: true })

    win.inTopmostBand = false
    win.setAlwaysOnTop.mockClear()
    pet.setInputState({ interactive: true, dragging: false, menuOpen: false })
    expect(win.setFocusable).toHaveBeenLastCalledWith(false)
    expect(win.setAlwaysOnTop).toHaveBeenCalledWith(true, process.platform === 'darwin' ? 'floating' : 'screen-saver')
    expect(win.inTopmostBand).toBe(true)
    expect(electron.applyToolWindowStyle).toHaveBeenCalledTimes(1)

    // Minimized pet calls restore() before showInactive() on show().
    pet.hide()
    minimized = true
    win.showInactive.mockClear()
    expect(pet.show()).toBe(true)
    expect(win.restore).toHaveBeenCalledTimes(1)
    expect(win.showInactive).toHaveBeenCalledTimes(1)
    expect(win.restore.mock.invocationCallOrder[0]).toBeLessThan(win.showInactive.mock.invocationCallOrder[0]!)

    // Explicit handle.close() is NOT blocked by the unsolicited close guard.
    const explicitCloseEvent = { preventDefault: vi.fn() }
    win.close.mockImplementationOnce(() => {
      win.emit('close', explicitCloseEvent)
      if (explicitCloseEvent.preventDefault.mock.calls.length === 0) win.destroy()
    })
    expect(pet.close()).toBe(true)
    expect(explicitCloseEvent.preventDefault).not.toHaveBeenCalled()
    expect(win.destroyed).toBe(true)
  } finally {
    pet.dispose()
  }
})

it('P1-1: filters invisible/minimized/cloaked/shell windows, prefers DWM extended frame bounds, excludes configured HWNDs, and restores topmost before focus on setInputState', async () => {
  vi.useFakeTimers()
  // 1. Unit-test createWin32ForegroundProbe real-window filtering and DWM extended frame bounds.
  let visible = true
  let iconic = false
  let cloaked = 0
  let className = 'Chrome_WidgetWin_1'
  let dwmRectResult = 0
  let activeAddr = 0x100n
  const dwmRect: [number, number, number, number] = [107, 100, 500, 400]
  const rawRect: [number, number, number, number] = [100, 100, 507, 407]
  const getWindowRect = vi.fn((_hwnd: unknown, buf: Int32Array) => {
    buf[0] = rawRect[0]; buf[1] = rawRect[1]; buf[2] = rawRect[2]; buf[3] = rawRect[3]
    return true
  })
  const probe = createWin32ForegroundProbe(
    {
      getForegroundWindow: () => ({ addr: activeAddr }),
      getWindowRect,
      isZoomed: () => false,
      getWindowTextW: (_hwnd, buf) => {
        const title = 'Browser'
        for (let i = 0; i < title.length; i++) buf[i] = title.charCodeAt(i)
        return title.length
      },
      isWindowVisible: () => visible,
      isIconic: () => iconic,
      getClassNameW: (_hwnd, buf) => {
        for (let i = 0; i < className.length; i++) buf[i] = className.charCodeAt(i)
        return className.length
      },
      dwmGetWindowAttribute: (_hwnd, attr, out) => {
        if (attr === 14) {
          ;(out as Uint32Array)[0] = cloaked
          return 0
        }
        if (attr === 9) {
          if (dwmRectResult !== 0) return dwmRectResult
          const rectOut = out as Int32Array
          rectOut[0] = dwmRect[0]; rectOut[1] = dwmRect[1]; rectOut[2] = dwmRect[2]; rectOut[3] = dwmRect[3]
          return 0
        }
        return -1
      },
      addressOf: handle => (handle as { addr: bigint }).addr,
    },
    physical => ({
      x: physical.left,
      y: physical.top,
      width: physical.right - physical.left,
      height: physical.bottom - physical.top,
    }),
    () => 0x999n,
    hwnd => hwnd === 0x555n,
  )
  const dummyWin = new BrowserWindow({})

  // Prefers DWMWA_EXTENDED_FRAME_BOUNDS (excluding Win11 7px invisible border) over GetWindowRect.
  expect(probe(dummyWin)).toEqual({ rect: { x: 107, y: 100, width: 393, height: 300 }, isZoomed: false, title: 'Browser' })
  expect(getWindowRect).not.toHaveBeenCalled()

  // Falls back to GetWindowRect when DWMWA_EXTENDED_FRAME_BOUNDS fails.
  dwmRectResult = -1
  expect(probe(dummyWin)).toEqual({ rect: { x: 100, y: 100, width: 407, height: 307 }, isZoomed: false, title: 'Browser' })
  expect(getWindowRect).toHaveBeenCalledTimes(1)
  dwmRectResult = 0

  // Filters invisible, minimized, DWM-cloaked, and shell desktop/taskbar classes.
  visible = false
  expect(probe(dummyWin)).toBeNull()
  visible = true
  iconic = true
  expect(probe(dummyWin)).toBeNull()
  iconic = false
  cloaked = 2
  expect(probe(dummyWin)).toBeNull()
  cloaked = 0
  for (const shellClass of ['Progman', 'WorkerW', 'Shell_TrayWnd', 'Shell_SecondaryTrayWnd']) {
    className = shellClass
    expect(probe(dummyWin), shellClass).toBeNull()
  }
  className = 'Chrome_WidgetWin_1'

  // Excluded handle (e.g. Avenlo's own primary window) returns isSelf: true.
  activeAddr = 0x555n
  expect(probe(dummyWin)).toMatchObject({ isSelf: true })

  // 2. Opening menu/panel/drag while yielded restores alwaysOnTop(true) BEFORE window.focus().
  const pet = createPetWindow({
    ...options(),
    bounds: { x: 100, y: 100, width: 320, height: 320 },
    windowSupervisor: true,
    isExcludedForegroundHandle: hwnd => hwnd === 0x555n,
  })
  const win = windows.at(-1)!
  win.resolveLoad()
  await pet.ready
  try {
    // Excluded primary window handle overlapping pet must NOT yield topmost.
    setForegroundWindowProbeForTest(() => ({
      hwnd: 0x555n,
      rect: { x: 0, y: 0, width: 1200, height: 800 },
      isZoomed: true,
      title: 'Avenlo',
    }))
    vi.advanceTimersByTime(300)
    expect(win.topmostFlag).toBe(true)

    // External overlapping app yields topmost.
    setForegroundWindowProbeForTest(() => ({
      hwnd: 0x777n,
      rect: { x: 0, y: 0, width: 1200, height: 800 },
      isZoomed: true,
      title: 'External Editor',
    }))
    vi.advanceTimersByTime(300)
    expect(win.topmostFlag).toBe(false)

    // Opening menu restores alwaysOnTop(true) BEFORE focus().
    win.setAlwaysOnTop.mockClear()
    win.focus.mockClear()
    pet.setInputState({ interactive: true, dragging: false, menuOpen: true })
    expect(win.topmostFlag).toBe(true)
    expect(win.setAlwaysOnTop).toHaveBeenCalledWith(true, process.platform === 'darwin' ? 'floating' : 'screen-saver')
    expect(win.focus).toHaveBeenCalledTimes(1)
    expect(win.setAlwaysOnTop.mock.invocationCallOrder[0]).toBeLessThan(win.focus.mock.invocationCallOrder[0]!)

    // Closing menu immediately re-evaluates supervisor and yields back to external overlapping app without fighting.
    pet.setInputState({ interactive: true, dragging: false, menuOpen: false })
    expect(win.topmostFlag).toBe(false)

    // Opening composer panel also restores alwaysOnTop(true) BEFORE focus().
    win.setAlwaysOnTop.mockClear()
    win.focus.mockClear()
    pet.setInputState({ interactive: true, dragging: false, menuOpen: false, panelOpen: true })
    expect(win.topmostFlag).toBe(true)
    expect(win.setAlwaysOnTop.mock.invocationCallOrder[0]).toBeLessThan(win.focus.mock.invocationCallOrder[0]!)
  } finally {
    pet.dispose()
    vi.useRealTimers()
  }
})

it('P1-2: sends overlay-cancel with includePanel on Skydive passive & Alt+F4, and without includePanel on blur & fullscreen suppression', async () => {
  const pet = createPetWindow(options())
  const win = windows[0]!
  win.resolveLoad()
  await pet.ready
  try {
    // Entering passive mode with no open menu or panel does not send overlay-cancel.
    pet.setSkydivePassive(true)
    expect(win.webContents.send).not.toHaveBeenCalled()
    pet.setSkydivePassive(false)

    // Entering passive mode while menuOpen is true sends overlay-cancel with includePanel: true.
    pet.setInputState({ interactive: true, dragging: false, menuOpen: true })
    win.webContents.send.mockClear()
    pet.setSkydivePassive(true)
    expect(win.webContents.send).toHaveBeenCalledWith('dsh:pet:message', { type: 'overlay-cancel', includePanel: true })
    pet.setSkydivePassive(false)

    // Entering passive mode while panelOpen is true sends overlay-cancel with includePanel: true.
    pet.setInputState({ interactive: true, dragging: false, menuOpen: false, panelOpen: true })
    win.webContents.send.mockClear()
    pet.setSkydivePassive(true)
    expect(win.webContents.send).toHaveBeenCalledWith('dsh:pet:message', { type: 'overlay-cancel', includePanel: true })
    pet.setSkydivePassive(false)

    // Normal blur with menuOpen emits overlay-cancel without includePanel; panelOpen-only blur preserves drafts.
    pet.setInputState({ interactive: true, dragging: false, menuOpen: true, panelOpen: false })
    win.webContents.send.mockClear()
    win.emit('blur')
    expect(win.webContents.send).toHaveBeenCalledWith('dsh:pet:message', { type: 'overlay-cancel' })

    pet.setInputState({ interactive: true, dragging: false, menuOpen: false, panelOpen: true })
    win.webContents.send.mockClear()
    win.emit('blur')
    expect(win.webContents.send).not.toHaveBeenCalled()

    // Unsolicited close (Alt+F4) with panelOpen emits overlay-cancel with includePanel: true.
    const closeEvent = { preventDefault: vi.fn() }
    win.emit('close', closeEvent)
    expect(closeEvent.preventDefault).toHaveBeenCalledTimes(1)
    expect(win.webContents.send).toHaveBeenCalledWith('dsh:pet:message', { type: 'overlay-cancel', includePanel: true })

    // If blur already cancelled the menu while panelOpen is also true, Alt+F4 still escalates with includePanel: true.
    pet.setInputState({ interactive: true, dragging: false, menuOpen: true, panelOpen: true })
    win.webContents.send.mockClear()
    win.emit('blur')
    expect(win.webContents.send).toHaveBeenCalledWith('dsh:pet:message', { type: 'overlay-cancel' })
    win.webContents.send.mockClear()
    const escalatedCloseEvent = { preventDefault: vi.fn() }
    win.emit('close', escalatedCloseEvent)
    expect(escalatedCloseEvent.preventDefault).toHaveBeenCalledTimes(1)
    expect(win.webContents.send).toHaveBeenCalledWith('dsh:pet:message', { type: 'overlay-cancel', includePanel: true })

    // Fullscreen suppression cancels an open menu without includePanel and preserves panel-only drafts.
    pet.setInputState({ interactive: true, dragging: false, menuOpen: true, panelOpen: false })
    win.webContents.send.mockClear()
    pet.setFullscreenSuppressed(true)
    expect(win.webContents.send).toHaveBeenCalledWith('dsh:pet:message', { type: 'overlay-cancel' })
    pet.setFullscreenSuppressed(false)

    pet.setInputState({ interactive: true, dragging: false, menuOpen: false, panelOpen: true })
    win.webContents.send.mockClear()
    pet.setFullscreenSuppressed(true)
    expect(win.webContents.send).not.toHaveBeenCalled()
    pet.setFullscreenSuppressed(false)
  } finally {
    pet.dispose()
  }
})

it('P1-5: notifies onViewportChange on async OS move/resize without firing during applyBounds, and verifies applyBounds via getContentBounds', () => {
  const onViewportChange = vi.fn<(viewport: Area) => void>()
  const pet = createPetWindow({ ...options(), onViewportChange })
  const win = windows[0]!
  let contentBounds = { ...win.bounds }
  win.getContentBounds = () => ({ ...contentBounds })
  try {
    // Prime initial layout cache
    expect(pet.getLayout().viewport).toEqual(contentBounds)
    expect(onViewportChange).not.toHaveBeenCalled()

    // Synchronous move/resize triggered during applyBounds() does NOT fire onViewportChange.
    let setBoundsCalls = 0
    win.setBounds.mockImplementation((next: Area) => {
      setBoundsCalls += 1
      win.bounds = { ...next }
      // First call simulates getBounds matching while getContentBounds lags by 200px; post-check must retry using getContentBounds!
      contentBounds = setBoundsCalls === 1 ? { ...next, width: next.width + 200 } : { ...next }
      win.emit('move')
      win.emit('resize')
    })
    pet.setBounds({ x: 50, y: 50, width: 2500, height: 1500 })
    expect(setBoundsCalls).toBe(2)
    expect(onViewportChange).not.toHaveBeenCalled()

    // Asynchronous OS move changing getContentBounds notifies onViewportChange once and deduplicates back-to-back resize.
    contentBounds = { ...contentBounds, x: contentBounds.x + 24, y: contentBounds.y + 40 }
    win.emit('move')
    win.emit('resize')
    expect(onViewportChange).toHaveBeenCalledTimes(1)
    expect(onViewportChange).toHaveBeenLastCalledWith(contentBounds)
  } finally {
    pet.dispose()
  }
})

it('releases click-through and focus hotzones during panic-hide and never falls back to BODY_* when rects is empty without body', async () => {
  vi.useFakeTimers()
  const pet = createPetWindow(options())
  const win = windows[0]!
  try {
    win.resolveLoad()
    await pet.ready
    const activeState = {
      interactive: true, dragging: false, menuOpen: true, panelOpen: true,
      body: { x: 100, y: 100, width: 120, height: 160 },
      rects: [{ x: 240, y: 120, width: 140, height: 80 }],
    }
    electron.cursor.mockReturnValue({ x: win.bounds.x + 150, y: win.bounds.y + 150 })
    pet.setInputState(activeState)
    expect(win.setFocusable).toHaveBeenLastCalledWith(true)
    expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })

    // 1. Entering panic-hide immediately releases focusable + click-through, cancels open overlays, and suppresses body/drag hits.
    win.webContents.send.mockClear()
    setExternalDragButtonProbeForTest(() => true)
    expect(pet.setPanicHidden?.(true)).toBe(true)
    expect(win.setFocusable).toHaveBeenLastCalledWith(false)
    expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })
    expect(win.webContents.send).toHaveBeenCalledWith('dsh:pet:message', { type: 'overlay-cancel', includePanel: true })

    // Even if renderer sends an explicit empty-region state or cursor stays over body bounds, window stays click-through.
    pet.setInputState({ interactive: false, dragging: false, menuOpen: false, rects: [] })
    vi.advanceTimersByTime(180)
    expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })

    // 2. Explicit empty rects without body NEVER falls back to BODY_LEFT..BODY_BOTTOM even after panic-hide clears.
    expect(pet.setPanicHidden?.(false)).toBe(true)
    electron.cursor.mockReturnValue({ x: 500 + 160, y: 300 + 160 })
    pet.setBounds({ x: 500, y: 300, width: 320, height: 320 })
    vi.advanceTimersByTime(120)
    expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })

    // 3. Restoring live body hit regions immediately restores normal hit detection.
    const vp = pet.getLayout().viewport
    electron.cursor.mockReturnValue({ x: vp.x + 150, y: vp.y + 150 })
    pet.setInputState({
      interactive: false, dragging: false, menuOpen: false,
      body: { x: 100, y: 100, width: 120, height: 160 },
      rects: [],
    })
    expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })
  } finally {
    setExternalDragButtonProbeForTest(undefined)
    pet.dispose()
  }
})

it('PetFix-3 P0-1/P0-2/P0-3: preserves 462x462 taskbar landing without 101px yank or viewport shift, enforces lockScreen and L-shaped union clamping, and exposes DIP cursor point', () => {
  const primaryWork = { x: 0, y: 0, width: 1920, height: 1040 }
  const secondaryWork = { x: -1280, y: 0, width: 1280, height: 680 }
  const displays = [
    { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: primaryWork },
    { bounds: { x: -1280, y: 0, width: 1280, height: 720 }, workArea: secondaryWork },
  ]
  electron.displays.mockReturnValue(displays)
  electron.primary.mockReturnValue(displays[0]!)
  electron.matching.mockImplementation(rect => (rect.x + rect.width / 2 < 0 ? displays[1]! : displays[0]!))
  electron.cursor.mockReturnValue({ x: 2412.6, y: 511.2 })

  // 1. Restart at landed taskbar y = 1040 - 462 + 101 = 679 preserves exact y=679 (no 101px upward yank) and pins viewport.y = 0.
  const pet = createPetWindow({ ...options(), bounds: { x: 1434, y: 679, width: 462, height: 462 } })
  const win = windows[0]!
  const setPositionSpy = vi.fn((x: number, y: number) => { win.bounds = { ...win.bounds, x, y } })
  ;(win as FakeWindow & { setPosition?: (x: number, y: number) => void }).setPosition = setPositionSpy
  try {
    expect(pet.getLayout().bounds).toEqual({ x: 1434, y: 679, width: 462, height: 462 })
    expect(pet.getLayout().viewport).toEqual({ x: 58, y: 0, width: 1862, height: 1040 })

    // Reconfigure (display refresh) also keeps y=679 without 101px upward yank.
    expect(pet.configureBounds({ x: 1434, y: 679, width: 462, height: 462 })).toBe(true)
    expect(pet.getLayout().bounds).toEqual({ x: 1434, y: 679, width: 462, height: 462 })

    win.setBounds.mockClear()
    setPositionSpy.mockClear()

    // 2. lockScreen=true persists and keeps the pet on primaryWork without 101px jump on drag start.
    expect(pet.setLockScreen(true)).toBe(true)
    pet.setBounds({ x: 1434, y: 679, width: 462, height: 462 })
    expect(pet.getLayout().bounds).toEqual({ x: 1434, y: 679, width: 462, height: 462 })
    expect(win.setBounds).not.toHaveBeenCalled()
    expect(setPositionSpy).not.toHaveBeenCalled()

    // Attempting to drag onto secondary display or below taskbar while locked stays clamped inside primaryWork.
    pet.setBounds({ x: -800, y: 900, width: 462, height: 462 })
    expect(pet.getLayout().bounds).toEqual({ x: 0, y: 679, width: 462, height: 462 })

    // 3. lockScreen=false allows crossing upper seam while rejecting L-shaped dead zone below secondaryWork and under-taskbar.
    expect(pet.setLockScreen(false)).toBe(true)
    pet.setBounds({ x: -200, y: 200, width: 462, height: 462 })
    expect(pet.getLayout().bounds).toEqual({ x: -200, y: 200, width: 462, height: 462 })

    // Crossing lower seam where secondary display does not exist stops at primaryWork left wall (x=0).
    pet.setBounds({ x: -150, y: 679, width: 462, height: 462 })
    expect(pet.getLayout().bounds).toEqual({ x: 0, y: 679, width: 462, height: 462 })

    // Dragging deep into L-shaped dead zone below secondaryWork snaps up onto secondaryWork floor (680 - 462 + 101 = 319).
    pet.setBounds({ x: -900, y: 600, width: 462, height: 462 })
    expect(pet.getLayout().bounds).toEqual({ x: -900, y: 319, width: 462, height: 462 })

    // 4. P0-3: DIP cursor query returns rounded screen.getCursorScreenPoint().
    expect(pet.getCursorScreenPoint?.()).toEqual({ x: 2413, y: 511 })
  } finally {
    pet.dispose()
  }
})

it('Pet-P0-1: clears active drag on setFullscreenSuppressed(true) and keeps slow drags alive when button probe is undefined until blur or explicit release', async () => {
  vi.useFakeTimers()
  const onDragCancel = vi.fn()
  const pet = createPetWindow({ ...options(), onDragCancel })
  const win = windows[0]!
  win.resolveLoad()
  await pet.ready
  try {
    // 1. Fullscreen suppression clears dragging, calls onDragCancel, and immediately restores click-through.
    setExternalDragButtonProbeForTest(() => true)
    pet.setInputState({ interactive: true, dragging: true, menuOpen: false })
    expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })
    expect(pet.setFullscreenSuppressed(true)).toBe(true)
    expect(onDragCancel).toHaveBeenCalledTimes(1)
    expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })
    expect(pet.setFullscreenSuppressed(false)).toBe(true)

    // 2. When native button probe returns undefined (non-Win32 / missing koffi), slow drags are NOT cancelled after 4s.
    onDragCancel.mockClear()
    setExternalDragButtonProbeForTest(() => undefined)
    pet.setInputState({ interactive: true, dragging: true, menuOpen: false })
    expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })
    vi.advanceTimersByTime(10_000)
    expect(onDragCancel).not.toHaveBeenCalled()
    expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })

    // 3. Window blur clears an active drag when button probe is unavailable.
    win.emit('blur')
    expect(onDragCancel).toHaveBeenCalledTimes(1)
    expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })

    // 4. Explicit native button release cancels drag after release ticks.
    onDragCancel.mockClear()
    setExternalDragButtonProbeForTest(() => false)
    pet.setInputState({ interactive: true, dragging: true, menuOpen: false })
    vi.advanceTimersByTime(400)
    expect(onDragCancel).toHaveBeenCalledTimes(1)
    expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })
  } finally {
    setExternalDragButtonProbeForTest(undefined)
    pet.dispose()
  }
})

it('Pet-P1-1: uses canonical BODY_HIT_INSETS inside the 16:9 video box for fallback hit-testing', async () => {
  vi.useFakeTimers()
  const pet = createPetWindow(options())
  const win = windows[0]!
  win.resolveLoad()
  await pet.ready
  try {
    // 320x320 box -> offsetY=70, videoHeight=180; body X=[100,220), Y=[95,237.5) in local coordinates.
    pet.setBounds({ x: 500, y: 300, width: 320, height: 320 })
    electron.cursor.mockReturnValue({ x: 500 + 90, y: 300 + 160 })
    vi.advanceTimersByTime(120)
    expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })

    electron.cursor.mockReturnValue({ x: 500 + 160, y: 300 + 70 })
    vi.advanceTimersByTime(120)
    expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })

    electron.cursor.mockReturnValue({ x: 500 + 160, y: 300 + 160 })
    vi.advanceTimersByTime(120)
    expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })

    electron.cursor.mockReturnValue({ x: 500 + 160, y: 300 + 250 })
    vi.advanceTimersByTime(120)
    expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })
  } finally {
    pet.dispose()
  }
})
