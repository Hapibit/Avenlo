import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { resolve } from 'node:path'
import { BrowserWindow } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DesktopMemoryHygieneController, type DesktopHibernateReason } from '../src/memory-hygiene.ts'
import { PET_ACTIVATION_TIMEOUT_MS } from '../src/pet-desktop-assets.ts'
import { installDesktopPet, PET_IPC } from '../src/pet-desktop.ts'
import {
  createPetWindow,
  setExternalDragButtonProbeForTest,
  setForegroundWindowProbeForTest,
} from '../src/pet-window.ts'
import { createDesktopPetApi } from '../src/preload-pet-control.ts'

type Area = { x: number; y: number; width: number; height: number }
type InvokeHandler = (event: unknown, payload?: unknown) => unknown
type RendererListener = (event: unknown, payload: unknown) => void

const mockState = vi.hoisted(() => ({
  createWindow: vi.fn<(options: unknown) => FakeWindow>(),
  displays: vi.fn<() => { bounds: Area; workArea: Area }[]>(),
  primaryDisplay: vi.fn<() => { bounds: Area; workArea: Area }>(),
  matchingDisplay: vi.fn<(rect: Area) => { bounds: Area; workArea: Area }>(),
  cursor: vi.fn<() => { x: number; y: number }>(),
  ipcHandle: vi.fn<(channel: string, handler: InvokeHandler) => void>(),
  ipcRemoveHandler: vi.fn<(channel: string) => void>(),
  ipcInvoke: vi.fn<(channel: string, payload?: unknown) => Promise<unknown>>(),
  ipcRendererOn: vi.fn<(channel: string, listener: RendererListener) => void>(),
  ipcRendererOff: vi.fn<(channel: string, listener: RendererListener) => void>(),
}))

vi.mock('electron', () => ({
  BrowserWindow: function (options: unknown) { return mockState.createWindow(options) },
  Notification: Object.assign(function () { return new EventEmitter() }, { isSupported: () => true }),
  ipcMain: {
    handle: mockState.ipcHandle,
    removeHandler: mockState.ipcRemoveHandler,
  },
  ipcRenderer: {
    invoke: mockState.ipcInvoke,
    on: mockState.ipcRendererOn,
    off: mockState.ipcRendererOff,
  },
  screen: {
    on: vi.fn(),
    removeListener: vi.fn(),
    getAllDisplays: mockState.displays,
    getPrimaryDisplay: mockState.primaryDisplay,
    getDisplayMatching: mockState.matchingDisplay,
    getCursorScreenPoint: mockState.cursor,
  },
}))

class FakeWindow extends EventEmitter {
  destroyed = false
  visible = false
  minimized = false
  topmostFlag = false
  inTopmostBand = false
  bounds: Area = { x: 0, y: 0, width: 320, height: 320 }
  resolveLoad!: () => void
  rejectLoad!: (error: Error) => void
  webContents = Object.assign(new EventEmitter(), {
    mainFrame: { url: 'dsh-app://pet/index.html' },
    send: vi.fn<(channel: string, payload: unknown) => void>(),
    setWindowOpenHandler: vi.fn(),
    isDestroyed: () => this.destroyed,
    invalidate: vi.fn(),
  })
  loadURL = vi.fn(() => new Promise<void>((res, rej) => {
    this.resolveLoad = res
    this.rejectLoad = rej
  }))
  showInactive = vi.fn(() => {
    this.visible = true
    this.emit('show')
  })
  hide = vi.fn(() => {
    this.visible = false
    this.emit('hide')
  })
  restore = vi.fn(() => {
    this.minimized = false
    this.emit('restore')
  })
  close = vi.fn(() => { this.destroy() })
  destroy = vi.fn(() => {
    if (this.destroyed) return
    this.destroyed = true
    this.visible = false
    this.emit('closed')
  })
  isDestroyed = () => this.destroyed
  isVisible = () => this.visible
  isMinimized = () => this.minimized
  setBounds = vi.fn((next: Area) => { this.bounds = next })
  getBounds = () => this.bounds
  getContentBounds = vi.fn(() => this.bounds)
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

const primaryDisplay = {
  bounds: { x: 0, y: 0, width: 1920, height: 1080 },
  workArea: { x: 0, y: 0, width: 1920, height: 1040 },
}
const secondaryDisplay = {
  bounds: { x: -1280, y: 0, width: 1280, height: 1080 },
  workArea: { x: -1280, y: 0, width: 1280, height: 1040 },
}

const petWindowOptions = () => ({
  documentUrl: 'dsh-app://pet/index.html',
  preloadPath: resolve('preload-pet.cjs'),
  bounds: { x: 200, y: 200, width: 320, height: 320 },
})

const makeAsset = () => {
  const bytes = Buffer.from('synthetic-webm')
  return {
    name: 'idle',
    role: 'idle',
    mime: 'video/webm',
    dataBase64: bytes.toString('base64'),
    digest: createHash('sha256').update(bytes).digest('hex'),
  }
}

const makeAppearance = (generation = 1, appearanceRevision = 1) => ({
  generation,
  requestId: `prepare-${String(appearanceRevision)}`,
  appearanceId: 'dragon',
  appearanceVersion: 'v1',
  appearanceRevision,
  assets: [makeAsset(), { ...makeAsset(), name: 'wave', role: 'action' }],
  catalog: {
    actions: [
      { name: 'idle', role: 'idle', pool: 'idle' },
      { name: 'wave', role: 'action', pool: 'category', category: '默认' },
    ],
    scheduler: { top: { idle: 10, turn: 5, move: 5 }, categories: { 默认: 80 } },
  },
})

const flush = async (): Promise<void> => {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

let windows: FakeWindow[]
let handlers: Map<string, InvokeHandler>
let primary: FakeWindow
let disposeBroker: (() => void) | undefined

const invoke = (channel: string, senderWindow: FakeWindow, payload?: unknown): Promise<unknown> =>
  Promise.resolve().then(() => {
    const handler = handlers.get(channel)
    if (handler === undefined) throw new Error(`missing handler for ${channel}`)
    return handler({ sender: senderWindow.webContents, senderFrame: senderWindow.webContents.mainFrame }, payload)
  })

function installBroker(onVisibilityChange?: () => void) {
  mockState.createWindow.mockReturnValueOnce(primary)
  const primaryWindow = new BrowserWindow({ show: false })
  const broker = installDesktopPet({
    primary: () => primaryWindow,
    preloadPath: resolve('preload-pet.cjs'),
    readyTimeoutMs: 500,
    maxAssetBytes: 4096,
    maxTotalAssetBytes: 8192,
    ...(onVisibilityChange === undefined ? {} : { onVisibilityChange }),
  })
  disposeBroker = () => { broker.dispose() }
  return broker
}

async function openReadyPet(generation = 1, petId?: string): Promise<FakeWindow> {
  await invoke(PET_IPC.open, primary, petId === undefined ? { generation } : { petId, generation })
  const win = windows.at(-1)
  if (win === undefined) throw new Error('missing created pet window')
  win.resolveLoad()
  await invoke(PET_IPC.rendererReady, win)
  await flush()
  return win
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  windows = []
  handlers = new Map()
  primary = new FakeWindow()
  primary.webContents.mainFrame.url = 'dsh-app://app/'
  mockState.displays.mockReturnValue([primaryDisplay, secondaryDisplay])
  mockState.primaryDisplay.mockReturnValue(primaryDisplay)
  mockState.matchingDisplay.mockImplementation(rect => (rect.x + rect.width / 2 < 0 ? secondaryDisplay : primaryDisplay))
  mockState.cursor.mockReturnValue({ x: -5000, y: -5000 })
  mockState.ipcHandle.mockImplementation((channel, handler) => { handlers.set(channel, handler) })
  mockState.ipcRemoveHandler.mockImplementation((channel) => { handlers.delete(channel) })
  mockState.createWindow.mockImplementation((created) => {
    const win = new FakeWindow()
    if (created !== null && typeof created === 'object') {
      const x: unknown = Reflect.get(created, 'x')
      const y: unknown = Reflect.get(created, 'y')
      const width: unknown = Reflect.get(created, 'width')
      const height: unknown = Reflect.get(created, 'height')
      if (typeof x === 'number' && typeof y === 'number' && typeof width === 'number' && typeof height === 'number') {
        win.bounds = { x, y, width, height }
      }
      if (Reflect.get(created, 'alwaysOnTop') === true) {
        win.topmostFlag = true
        win.inTopmostBand = true
      }
    }
    windows.push(win)
    return win
  })
})

afterEach(() => {
  disposeBroker?.()
  disposeBroker = undefined
  setExternalDragButtonProbeForTest(undefined)
  setForegroundWindowProbeForTest(undefined)
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('Desktop Pet main-process freeze recovery', () => {
  it('unlocks stuck dragging after 2 consecutive released mouse-button ticks, re-enables windowSupervisor, and ignores undefined probes', async () => {
    let buttonDown: boolean | undefined = false
    setExternalDragButtonProbeForTest(() => buttonDown)
    setForegroundWindowProbeForTest(() => ({
      hwnd: 0x777n,
      rect: { x: 0, y: 0, width: 1200, height: 900 },
      isZoomed: true,
      title: 'Overlapping App',
    }))

    const onDragCancel = vi.fn()
    const pet = createPetWindow({ ...petWindowOptions(), windowSupervisor: true, onDragCancel })
    const win = windows[0]!
    try {
      win.resolveLoad()
      await pet.ready

      // Start drag while overlapping foreground app exists: dragging claims full input and restores topmost.
      pet.setInputState({ interactive: true, dragging: true, menuOpen: false })
      expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })
      expect(win.topmostFlag).toBe(true)

      // 1 false tick (150ms) then true tick resets counter without unlocking.
      vi.advanceTimersByTime(150)
      expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })
      buttonDown = true
      vi.advanceTimersByTime(150)
      expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })

      // 2 consecutive false ticks (300ms) unlock dragging, invoke onDragCancel, restore click-through, and yield topmost.
      buttonDown = false
      vi.advanceTimersByTime(150)
      expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })
      expect(onDragCancel).not.toHaveBeenCalled()
      vi.advanceTimersByTime(150)
      expect(onDragCancel).toHaveBeenCalledTimes(1)
      expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })
      expect(win.topmostFlag).toBe(false)

      // Unsupported platform probe returning undefined must NEVER unlock an active drag.
      buttonDown = undefined
      pet.setInputState({ interactive: true, dragging: true, menuOpen: false })
      expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })
      vi.advanceTimersByTime(900)
      expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })

      // Disposing while dragging clears both shared pointer timer and drag watchdog timer.
      pet.dispose()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      pet.dispose()
    }
  })

  it('resets fullscreenSuppressed, lockScreen, and lease.menuOpen when generation replacement reuses a window', async () => {
    installBroker()
    const win = await openReadyPet(1)

    // Enable fullscreen suppression, screen lock, and menuOpen on generation 1.
    await invoke(PET_IPC.command, primary, {
      kind: 'companion-state',
      generation: 1,
      fullscreenSuppressed: true,
    })
    await invoke(PET_IPC.command, primary, {
      kind: 'behavior',
      generation: 1,
      frequency: { idle: 10, turn: 5, move: 5, action: 80 },
      physics: {
        gravity: 1400, elasticity: 0.78, friction: 2.5, force: 1, topBounce: true, petCollision: true,
        collisionShake: true, tiltGravity: true, shakeThrow: true,
      },
      switches: { clickSound: true, notifications: true, lockScreen: true, tray: true },
      fixed: false,
    })
    await invoke(PET_IPC.rendererInput, win, {
      generation: 1,
      state: { interactive: true, dragging: false, menuOpen: true },
    })
    expect(win.topmostFlag).toBe(false)

    // Generation 2 reuses the same BrowserWindow and must reset all three latches.
    await invoke(PET_IPC.open, primary, { generation: 2, sizePercent: 20 })
    expect(windows).toHaveLength(1)
    expect(win.topmostFlag).toBe(true)
    expect(win.setFocusable).toHaveBeenLastCalledWith(false)

    // lockScreen was reset to false: pet can move onto secondary display (x < 0).
    primary.webContents.send.mockClear()
    await invoke(PET_IPC.rendererMove, win, {
      generation: 2,
      bounds: { x: -400, y: 200, width: 320, height: 320 },
    })
    const placementCall = primary.webContents.send.mock.calls.find(
      ([channel, payload]) => channel === PET_IPC.event && typeof payload === 'object' && payload !== null
        && Reflect.get(payload, 'type') === 'placement',
    )
    expect(placementCall?.[1]).toMatchObject({ type: 'placement', generation: 2, bounds: { x: -400 } })

    // lease.menuOpen was cleared: transient move with sizePercent uses configuredBounds size instead of oversized menu size.
    win.webContents.send.mockClear()
    await invoke(PET_IPC.rendererMove, win, {
      generation: 2,
      transient: true,
      bounds: { x: -350, y: 200, width: 520, height: 520 },
    })
    const layoutCall = win.webContents.send.mock.calls.find(
      ([channel, payload]) => channel === PET_IPC.message && typeof payload === 'object' && payload !== null
        && Reflect.get(payload, 'type') === 'layout',
    )
    expect(layoutCall?.[1]).toMatchObject({ type: 'layout', generation: 2, layout: { bounds: { width: 320, height: 320 } } })
  })

  it('isolates shared pointer timer tick exceptions and recovers hit-testing & topmost via reconcileAfterResume', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const broker = installBroker()
    const first = await openReadyPet(1, 'alpha')
    const second = await openReadyPet(1, 'beta')

    // Window 1 throws during pointer tick (e.g. Winlogon/UAC transition), but timer keeps ticking window 2.
    const secondLayout = await invoke(PET_IPC.rendererReady, second) as { layout: { bounds: Area } }
    const secondCursor = {
      x: secondLayout.layout.bounds.x + secondLayout.layout.bounds.width / 2,
      y: secondLayout.layout.bounds.y + secondLayout.layout.bounds.height / 2,
    }
    mockState.cursor
      .mockImplementationOnce(() => { throw new Error('Winlogon desktop active') })
      .mockReturnValue(secondCursor)
    expect(() => vi.advanceTimersByTime(60)).not.toThrow()
    expect(warnSpy).toHaveBeenCalled()
    expect(second.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })

    // Simulate Windows lock/sleep transiently hiding/minimizing window 1 without explicit pet.hide().
    first.visible = false
    first.minimized = true
    first.topmostFlag = false
    first.inTopmostBand = false
    vi.advanceTimersByTime(180)

    // Unlock/resume triggers reconcileAfterResume: restores visibility, topmost, and hit-testing without losing pointer entry.
    broker.reconcileAfterResume()
    expect(first.restore).toHaveBeenCalled()
    expect(first.visible).toBe(true)
    expect(first.topmostFlag).toBe(true)

    const firstLayout = await invoke(PET_IPC.rendererReady, first) as { layout: { bounds: Area } }
    mockState.cursor.mockReturnValue({
      x: firstLayout.layout.bounds.x + firstLayout.layout.bounds.width / 2,
      y: firstLayout.layout.bounds.y + firstLayout.layout.bounds.height / 2,
    })
    vi.advanceTimersByTime(60)
    expect(first.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })
  })

  it('destroys hung unresponsive pet windows after 8s grace, cancels on responsive, and recovers surfaces on GPU crash', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const broker = installBroker()
    const win = await openReadyPet(1)

    // Brief hang that recovers before 8s keeps the window intact.
    win.emit('unresponsive')
    vi.advanceTimersByTime(5_000)
    win.emit('responsive')
    vi.advanceTimersByTime(10_000)
    expect(win.destroyed).toBe(false)

    // GPU process crash nudges compositor invalidate + pushes fresh layout + reasserts topmost.
    win.topmostFlag = false
    win.webContents.send.mockClear()
    win.webContents.invalidate.mockClear()
    broker.handleGpuProcessGone()
    expect(win.topmostFlag).toBe(true)
    expect(win.webContents.invalidate).toHaveBeenCalledTimes(1)
    expect(win.webContents.send).toHaveBeenCalledWith(
      PET_IPC.message,
      expect.objectContaining({ type: 'layout', generation: 1 }),
    )

    // Sustained 8s hang destroys window and notifies primary owner with { type: 'closed' }.
    primary.webContents.send.mockClear()
    win.emit('unresponsive')
    vi.advanceTimersByTime(7_999)
    expect(win.destroyed).toBe(false)
    vi.advanceTimersByTime(1)
    expect(win.destroyed).toBe(true)
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('unresponsive'))
    expect(primary.webContents.send).toHaveBeenCalledWith(PET_IPC.event, { type: 'closed', generation: 1 })
  })

  it('auto-clears activationRequested and candidate after bounded 15s timeout so subsequent present is not deadlocked', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    installBroker()
    const win = await openReadyPet(1)

    await invoke(PET_IPC.present, primary, makeAppearance(1, 1))
    await invoke(PET_IPC.rendererReport, win, {
      type: 'prepared',
      generation: 1,
      requestId: 'prepare-1',
      appearanceRevision: 1,
      ok: true,
    })
    await invoke(PET_IPC.activate, primary, {
      generation: 1,
      requestId: 'prepare-1',
      appearanceRevision: 1,
    })

    // While activation is pending, another present is rejected as busy.
    await expect(invoke(PET_IPC.present, primary, makeAppearance(1, 2))).rejects.toThrow(/busy/u)

    // After PET_ACTIVATION_TIMEOUT_MS without an activated receipt, candidate clears cleanly.
    vi.advanceTimersByTime(PET_ACTIVATION_TIMEOUT_MS)
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('activation receipt timed out'))

    // Next present succeeds instead of staying deadlocked forever.
    await expect(invoke(PET_IPC.present, primary, makeAppearance(1, 2))).resolves.toBeUndefined()

    // Completing activation before timeout cancels the timer with no late warning.
    warnSpy.mockClear()
    await invoke(PET_IPC.rendererReport, win, {
      type: 'prepared',
      generation: 1,
      requestId: 'prepare-2',
      appearanceRevision: 2,
      ok: true,
    })
    await invoke(PET_IPC.activate, primary, {
      generation: 1,
      requestId: 'prepare-2',
      appearanceRevision: 2,
    })
    await invoke(PET_IPC.rendererReport, win, {
      type: 'activated',
      generation: 1,
      requestId: 'prepare-2',
      appearanceRevision: 2,
    })
    vi.advanceTimersByTime(PET_ACTIVATION_TIMEOUT_MS * 2)
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('notifies preload-pet-control on aborted main-window navigation so owner recovery avoids permanent claim conflict', async () => {
    installBroker()

    // Wire preload ipcRenderer.invoke / ipcRenderer.on directly to the real main-process broker + primary webContents.
    const preloadListeners = new Map<string, Set<RendererListener>>()
    mockState.ipcRendererOn.mockImplementation((channel, listener) => {
      const set = preloadListeners.get(channel) ?? new Set<RendererListener>()
      set.add(listener)
      preloadListeners.set(channel, set)
    })
    mockState.ipcRendererOff.mockImplementation((channel, listener) => {
      preloadListeners.get(channel)?.delete(listener)
    })
    mockState.ipcInvoke.mockImplementation((channel, payload) => invoke(channel, primary, payload))
    primary.webContents.send.mockImplementation((channel, payload) => {
      for (const listener of preloadListeners.get(channel) ?? []) listener({}, payload)
    })

    const api = createDesktopPetApi()
    if (api.claimOwner === undefined || api.currentOwner === undefined) {
      throw new Error('owner claim API missing')
    }

    const first = await api.claimOwner({ expectedOwner: null })
    expect(api.currentOwner()).toBe(first.ownerToken)

    // Genuine cross-owner conflict protection still rejects mismatched expectedOwner.
    await expect(api.claimOwner({ expectedOwner: 'wrong-owner' })).rejects.toThrow(/conflict/u)
    expect(api.currentOwner()).toBe(first.ownerToken)

    // Cross-document navigation starts then aborts (same document survives): main emits ownerRevoked -> preload resets currentOwner.
    primary.webContents.emit('did-start-navigation', { url: 'dsh-app://app/other', isSameDocument: false, isMainFrame: true })
    primary.webContents.emit('did-fail-load', {}, -3, 'ERR_ABORTED', 'dsh-app://app/other', true)
    expect(api.currentOwner()).toBeNull()

    // Recovery claim uses api.currentOwner() (null) and succeeds with a fresh ownerToken.
    const recovered = await api.claimOwner({ expectedOwner: api.currentOwner() })
    expect(recovered.ownerToken).not.toBe(first.ownerToken)
    expect(api.currentOwner()).toBe(recovered.ownerToken)
  })

  it('keeps main window unthrottled while a Desktop Pet is visible and resumes background hygiene once the pet hides or closes', async () => {
    let mainVisible = true
    let mainMinimized = false
    const setBackgroundThrottling = vi.fn<(allowed: boolean) => void>()
    const clearCodeCaches = vi.fn<() => Promise<void>>(async () => {})
    const hibernateReasons: DesktopHibernateReason[] = []
    let skydiveActive = false
    const hygieneBox: { current?: DesktopMemoryHygieneController } = {}

    const broker = installBroker(() => {
      hygieneBox.current?.onBackgroundWorkStateChanged(skydiveActive || broker.isVisible())
    })
    const hygiene = new DesktopMemoryHygieneController({
      setBackgroundThrottling,
      clearCodeCaches,
      hibernateHost: (reason) => { hibernateReasons.push(reason) },
      isBackgroundWorkActive: () => skydiveActive || broker.isVisible(),
      isVisible: () => mainVisible,
      isMinimized: () => mainMinimized,
      isDestroyed: () => false,
    }, { idleTrimDelayMs: 2_000 })
    hygieneBox.current = hygiene

    try {
      const petWin = await openReadyPet(1)
      expect(broker.isVisible()).toBe(true)

      // Hiding/minimizing main window to tray while pet is visible must NOT throttle main window or hibernate host.
      mainVisible = false
      mainMinimized = true
      hygiene.onHiddenOrMinimized()
      expect(setBackgroundThrottling).toHaveBeenLastCalledWith(false)
      expect(hibernateReasons).toEqual([])
      vi.advanceTimersByTime(5_000)
      expect(clearCodeCaches).not.toHaveBeenCalled()

      // Skydive ending while pet is still visible keeps main window unthrottled.
      skydiveActive = true
      hygiene.onBackgroundWorkStateChanged(skydiveActive || broker.isVisible())
      skydiveActive = false
      hygiene.onBackgroundWorkStateChanged(skydiveActive || broker.isVisible())
      expect(setBackgroundThrottling).toHaveBeenLastCalledWith(false)

      // Hiding/closing the pet while main window is still hidden resumes throttling and schedules idle trim.
      await invoke(PET_IPC.hide, primary)
      expect(petWin.destroyed).toBe(true)
      expect(broker.isVisible()).toBe(false)
      expect(setBackgroundThrottling).toHaveBeenLastCalledWith(true)
      expect(hibernateReasons).toEqual(['hidden-or-minimized'])
      vi.advanceTimersByTime(2_000)
      expect(clearCodeCaches).toHaveBeenCalledTimes(1)
      expect(hibernateReasons).toEqual(['hidden-or-minimized', 'idle'])
    } finally {
      hygiene.dispose()
    }
  })

  it('sends drag-cancel IPC to renderer when startDragWatchdog unlocks stuck drag, and reflects panic-hide in isVisible() + onVisibilityChange', async () => {
    setExternalDragButtonProbeForTest(() => false)
    const onVisibilityChange = vi.fn()
    const broker = installBroker(onVisibilityChange)
    const win = await openReadyPet(1)

    // 1. Renderer enters dragging state -> watchdog detects 2 released ticks -> broker sends { type: 'drag-cancel', generation: 1 }
    await invoke(PET_IPC.rendererInput, win, {
      generation: 1,
      state: { interactive: true, dragging: true, menuOpen: false },
    })
    win.webContents.send.mockClear()
    vi.advanceTimersByTime(300)
    expect(win.webContents.send).toHaveBeenCalledWith(PET_IPC.message, { type: 'drag-cancel', generation: 1 })

    // 2. panic-hide(true) makes broker.isVisible() false and fires onVisibilityChange; panic-hide(false) restores visibility.
    onVisibilityChange.mockClear()
    expect(broker.isVisible()).toBe(true)
    await invoke(PET_IPC.command, primary, { kind: 'panic-hide', generation: 1, hidden: true })
    expect(broker.isVisible()).toBe(false)
    expect(onVisibilityChange).toHaveBeenCalledTimes(1)

    await invoke(PET_IPC.command, primary, { kind: 'panic-hide', generation: 1, hidden: false })
    expect(broker.isVisible()).toBe(true)
    expect(onVisibilityChange).toHaveBeenCalledTimes(2)
  })
})
