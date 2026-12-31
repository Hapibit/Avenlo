import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { installSkydiveWindow, skydiveBounds, type SkydiveDesktop } from '../src/skydive-window.ts'
import { SKYDIVE_IPC as ipc, SKYDIVE_URL } from '../src/skydive-protocol.ts'
import { createCloudField } from '../src/voice-cloud.ts'
import {
  applyNonActivatingWin32OverlayStyles,
  WS_EX_NOACTIVATE,
  WS_EX_TOOLWINDOW,
  WS_EX_TRANSPARENT,
} from '../src/ghost-spotlight-win32.ts'
import type { Win32KoffiModule } from '../src/win32-koffi.ts'

const mocks = vi.hoisted(() => ({
  windows: [] as FakeWindow[],
  handlers: new Map<string, (event: IpcMainInvokeEvent, arg?: unknown) => unknown>(),
  register: vi.fn<(shortcut: string, run: () => void) => boolean>(),
  unregister: vi.fn(),
  events: undefined as EventEmitter | undefined,
}))

class FakeWindow extends EventEmitter {
  readonly webContents = Object.assign(new EventEmitter(), {
    mainFrame: { url: 'dsh-app://app/index.html' }, send: vi.fn(),
    isDestroyed: () => this.destroyed, setWindowOpenHandler: vi.fn(),
  })
  visible = false
  destroyed = false
  constructor(readonly options?: unknown) { super(); if (options) mocks.windows.push(this) }
  loadURL(url: string) { this.webContents.mainFrame.url = url; return Promise.resolve() }
  getBounds() { return { x: 20, y: 10, width: 420, height: 96 } }
  setBounds = vi.fn()
  setAlwaysOnTop = vi.fn()
  setIgnoreMouseEvents = vi.fn()
  setContentProtection = vi.fn()
  setVisibleOnAllWorkspaces = vi.fn()
  show = vi.fn(() => { this.visible = true })
  hide = vi.fn(() => { this.visible = false })
  showInactive = vi.fn(() => { this.visible = true })
  focus = vi.fn()
  isMinimized = vi.fn(() => false)
  restore = vi.fn()
  isVisible() { return this.visible }
  isDestroyed() { return this.destroyed }
  destroy() { this.destroyed = true; this.emit('closed') }
}

vi.mock('electron', async () => {
  const { EventEmitter: Emitter } = await import('node:events')
  mocks.events = new Emitter()
  const monitor = { workArea: { x: -1440, y: 10, width: 1440, height: 810 } }
  return {
    get BrowserWindow() { return FakeWindow },
    globalShortcut: { register: mocks.register, unregister: mocks.unregister },
    nativeTheme: { shouldUseDarkColors: false },
    screen: Object.assign(mocks.events, {
      getDisplayNearestPoint: () => monitor, getDisplayMatching: () => monitor, getCursorScreenPoint: () => ({ x: -500, y: 0 }),
    }),
    ipcMain: {
      handle: (key: string, handler: (event: IpcMainInvokeEvent, arg?: unknown) => unknown) => { mocks.handlers.set(key, handler) },
      removeHandler: (key: string) => { mocks.handlers.delete(key) },
    },
  }
})

const state = { enabled: true, sessionId: 'a', running: true, voicePhase: 'listening' }
let owner: FakeWindow
let desktop: SkydiveDesktop

function call(channel: string, sender: FakeWindow, arg?: unknown, frame = sender.webContents.mainFrame): unknown {
  const event: unknown = { sender: sender.webContents, senderFrame: frame }
  return mocks.handlers.get(channel)!(event as IpcMainInvokeEvent, arg)
}

beforeEach(() => {
  mocks.windows.length = 0
  mocks.register.mockReset().mockReturnValue(true)
  mocks.unregister.mockReset()
  owner = new FakeWindow()
  const primaryWin: unknown = owner
  desktop = installSkydiveWindow({
    primary: () => primaryWin as BrowserWindow, preload: 'skydive.cjs', blocked: () => false, locale: () => 'zh',
    assertProductSender: (event) => {
      if (!Object.is(event.sender, owner.webContents) || event.senderFrame !== event.sender.mainFrame) throw new Error('bad owner')
    },
  })
})

afterEach(() => { desktop.dispose(); vi.useRealTimers() })

it('registers once, keeps inactive windows unfocused, reuses the satellite and cleans up on owner reload', () => {
  expect(call(ipc.sync, owner, { ...state, enabled: false })).toEqual({ available: true, shortcut: true })
  expect(mocks.windows).toHaveLength(0)
  const toggle = mocks.register.mock.calls[0]![1]
  toggle(); toggle()
  expect(owner.webContents.send.mock.calls).toEqual([[ipc.action, { type: 'toggle' }]])
  call(ipc.sync, owner, state)
  expect(owner.webContents.send).toHaveBeenLastCalledWith(ipc.action, { type: 'pending' })
  const bar = mocks.windows[0]!
  expect(bar.options).toMatchObject({
    frame: false, alwaysOnTop: true, skipTaskbar: true,
    webPreferences: { preload: 'skydive.cjs', contextIsolation: true, sandbox: true, nodeIntegration: false },
  })
  expect(bar.webContents.mainFrame.url).toBe(SKYDIVE_URL)
  expect(bar.visible).toBe(false)
  call(ipc.ready, bar)
  expect(owner.webContents.send).toHaveBeenLastCalledWith(ipc.action, { type: 'ready' })
  expect(bar.showInactive).toHaveBeenCalledOnce()
  expect(bar.setContentProtection).toHaveBeenLastCalledWith(true)
  call(ipc.sync, owner, { ...state, liveVision: true })
  expect(bar.setContentProtection).toHaveBeenLastCalledWith(true)
  call(ipc.sync, owner, { ...state, liveVision: false, controlling: false, voicePhase: 'listening' })
  expect(bar.setContentProtection).toHaveBeenLastCalledWith(true)
  expect(bar.focus).not.toHaveBeenCalled()
  call(ipc.sync, owner, { ...state, enabled: false })
  expect(bar.setContentProtection).toHaveBeenLastCalledWith(false)
  expect(bar.visible).toBe(false)
  call(ipc.sync, owner, { ...state, focus: true })
  expect(bar.showInactive).toHaveBeenCalledTimes(2)
  expect(bar.focus).not.toHaveBeenCalled()
  expect(bar.show).not.toHaveBeenCalled()
  desktop.takeover('unavailable')
  expect(bar.webContents.send).toHaveBeenLastCalledWith(ipc.view, expect.objectContaining({ takeover: 'unavailable' }))
  expect(bar.webContents.send.mock.calls.at(-1)?.[1]).not.toHaveProperty('focus')
  owner.isMinimized.mockReturnValue(true)
  call(ipc.sync, owner, { ...state, questionPending: true })
  call(ipc.sync, owner, { ...state, questionPending: true, voiceLevel: 0.4 })
  // Active Skydive session MUST NOT steal foreground focus by showing/focusing primary window on questionPending.
  expect(owner.restore).not.toHaveBeenCalled()
  expect(owner.show).not.toHaveBeenCalled()
  expect(owner.focus).not.toHaveBeenCalled()
  expect(mocks.windows).toHaveLength(1)
  expect(mocks.register).toHaveBeenCalledOnce()
  owner.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
  expect(bar.destroyed).toBe(true)
  expect(mocks.unregister).toHaveBeenCalledOnce()
  expect(() => call(ipc.input, bar, { type: 'exit' })).toThrow()
  call(ipc.sync, owner, state)
  expect(mocks.windows).toHaveLength(2)
  desktop.dispose()
  expect(mocks.windows[1]!.destroyed).toBe(true)
  expect(mocks.handlers.size).toBe(0)
  expect(mocks.events?.listenerCount('display-removed')).toBe(0)
})

it('rejects forged senders, stale session identities and untrusted action shapes, including hidden controls', () => {
  expect(() => call(ipc.sync, new FakeWindow(), state)).toThrow('bad owner')
  expect(() => call(ipc.sync, owner, { enabled: 'yes' })).toThrow('Invalid')
  call(ipc.sync, owner, { ...state, unknownField: 'must not cross', sessionTitle: 'private', canSteer: true, queuedCount: 4 })
  const bar = mocks.windows[0]!
  expect(() => call(ipc.ready, owner)).toThrow()
  expect(() => call(ipc.ready, bar, undefined, { url: SKYDIVE_URL })).toThrow()
  call(ipc.ready, bar)
  for (const field of ['unknownField', 'sessionTitle', 'canSteer', 'queuedCount']) {
    expect(bar.webContents.send.mock.calls[0]![1]).not.toHaveProperty(field)
  }
  const action = { type: 'submit', text: 'hello', sessionId: 'a', mode: 'steer', requestId: 1 }
  for (const bad of [null, { type: 'toggle' }, action, { ...action, mode: 'queue' }, { ...action, sessionId: 'b' },
    { type: 'voice', sessionId: 'b' }, { type: 'stop', sessionId: 'b' }, { type: 'voice', sessionId: 'a', text: 'hidden' }]) {
    expect(call(ipc.input, bar, bad)).toBe(false)
  }
  for (const shareScreen of [true, false, 'true']) {
    expect(call(ipc.input, bar, { type: 'voice', sessionId: 'a', shareScreen })).toBe(false)
  }
  expect(call(ipc.input, bar, { type: 'voice', sessionId: 'a' })).toBe(true)
  expect(owner.webContents.send).toHaveBeenLastCalledWith(ipc.action, { type: 'voice', sessionId: 'a' })
  call(ipc.sync, owner, { ...state, busy: true })
  expect(call(ipc.input, bar, { type: 'voice', sessionId: 'a' })).toBe(false)
  expect(call(ipc.input, bar, { type: 'stop', sessionId: 'a' })).toBe(true)
  expect(owner.webContents.send).toHaveBeenLastCalledWith(ipc.action, { type: 'stop', sessionId: 'a' })
  call(ipc.sync, owner, { ...state, sessionId: '' })
  expect(call(ipc.input, bar, { type: 'voice', sessionId: '' })).toBe(false)
  expect(call(ipc.input, bar, action)).toBe(false)
  expect(call(ipc.input, bar, { type: 'emergency' })).toBe(true)
  call(ipc.sync, owner, { ...state, enabled: false })
  expect(call(ipc.input, bar, action)).toBe(false)
  bar.webContents.mainFrame.url = 'dsh-app://app/'
  expect(() => call(ipc.input, bar, action)).toThrow()
})

it('falls back on collision, handles a crashed renderer and releases registration on disposal', () => {
  mocks.register.mockReturnValue(false)
  expect(call(ipc.sync, owner, state)).toEqual({ available: true, shortcut: false })
  const bar = mocks.windows[0]!
  call(ipc.ready, bar)
  const event = { preventDefault: vi.fn() }
  bar.emit('close', event)
  expect(event.preventDefault).toHaveBeenCalledOnce()
  expect(owner.webContents.send).toHaveBeenLastCalledWith(ipc.action, { type: 'exit' })
  desktop.suspend()
  expect(bar.visible).toBe(false)
  expect(owner.webContents.send).toHaveBeenLastCalledWith(ipc.action, { type: 'emergency' })
  bar.webContents.emit('render-process-gone')
  expect(bar.destroyed).toBe(true)
  expect(owner.webContents.send).toHaveBeenLastCalledWith(ipc.action, { type: 'unavailable' })
  expect(call(ipc.sync, owner, state)).toEqual({ available: false, shortcut: false })
  expect(mocks.unregister).not.toHaveBeenCalled()
})

it('P1-5: suspend prevents ready/sync from re-showing bar until disabled or session changes, and recovery after fail re-registers global shortcut', () => {
  expect(call(ipc.sync, owner, state)).toEqual({ available: true, shortcut: true })
  const bar = mocks.windows[0]!
  // Suspend BEFORE ready arrives -> ready & same-session sync must NOT re-show bar.
  desktop.suspend()
  expect(bar.visible).toBe(false)
  call(ipc.ready, bar)
  expect(bar.visible).toBe(false)
  call(ipc.sync, owner, { ...state, caption: 'still-same-session' })
  expect(bar.visible).toBe(false)
  // Switching to a new session clears suspension and shows bar cleanly.
  call(ipc.sync, owner, { ...state, sessionId: 'session-new' })
  expect(bar.visible).toBe(true)
  expect(bar.setContentProtection).toHaveBeenLastCalledWith(true)
  // Suspending a visible bar must clear capture exclusion as well as hiding it.
  desktop.suspend()
  expect(bar.visible).toBe(false)
  expect(bar.setContentProtection).toHaveBeenLastCalledWith(false)
  call(ipc.sync, owner, { ...state, sessionId: 'session-new-2' })
  expect(bar.visible).toBe(true)

  // Crash/fail unregisters shortcut; recovery (disabled -> enabled) on same primary owner MUST re-register shortcut!
  const regCountBeforeFail = mocks.register.mock.calls.length
  bar.webContents.emit('render-process-gone')
  expect(mocks.unregister).toHaveBeenCalledTimes(1)
  expect(call(ipc.sync, owner, { ...state, sessionId: 'session-new-2', enabled: false })).toEqual({ available: true, shortcut: true })
  expect(mocks.register.mock.calls.length).toBe(regCountBeforeFail + 1)
})

it('returns control to the web renderer if the preload never becomes ready', () => {
  vi.useFakeTimers()
  call(ipc.sync, owner, state)
  vi.advanceTimersByTime(10001)
  expect(mocks.windows[0]!.destroyed).toBe(true)
  expect(mocks.unregister).toHaveBeenCalledOnce()
  expect(owner.webContents.send).toHaveBeenLastCalledWith(ipc.action, { type: 'unavailable' })
})

it('places default bars at bottom-center above the taskbar and clamps existing windows into a smaller work area with negative monitor coordinates', () => {
  expect(skydiveBounds({ x: 0, y: 0, width: 1920, height: 1040 }))
    .toEqual({ x: 750, y: 912, width: 420, height: 116 })
  expect(skydiveBounds({ x: -400, y: -50, width: 398, height: 600 }, { x: 0, y: 900, width: 420, height: 96 }))
    .toEqual({ x: -400, y: 434, width: 398, height: 116 })
})

it('uses screen-saver always-on-top level on Windows and Linux so pet windows never cover the bar', () => {
  for (const [platform, expectedLevel] of [['win32', 'screen-saver'], ['darwin', 'floating']] as const) {
    vi.spyOn(process, 'platform', 'get').mockReturnValue(platform)
    try {
      mocks.windows.length = 0
      const testOwner = new FakeWindow()
      const testPrimary: unknown = testOwner
      const localDesktop = installSkydiveWindow({
        primary: () => testPrimary as BrowserWindow, preload: 'skydive.cjs', blocked: () => false, locale: () => 'zh',
        assertProductSender: (event) => {
          if (!Object.is(event.sender, testOwner.webContents) || event.senderFrame !== event.sender.mainFrame) throw new Error('bad owner')
        },
      })
      try {
        call(ipc.sync, testOwner, state)
        const bar = mocks.windows.at(-1)!
        expect(bar.setAlwaysOnTop).toHaveBeenCalledWith(true, expectedLevel)
      } finally {
        localDesktop.dispose()
      }
    } finally {
      vi.restoreAllMocks()
    }
  }
})

it('toggles click-through during active watching takeover, controlling state, or pointer session so AI clicks pass straight through the floating bar', () => {
  call(ipc.sync, owner, state)
  const bar = mocks.windows[0]!
  call(ipc.ready, bar)
  expect(bar.setIgnoreMouseEvents).not.toHaveBeenCalled()

  // Active watching takeover makes the top-center bar click-through so Chrome/WeChat top controls are never intercepted.
  desktop.takeover('watching')
  expect(bar.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })

  // Returning to idle without controlling/pointerSession restores interactive controls for Pause/Stop.
  desktop.takeover('idle')
  expect(bar.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false)

  // Active pointer session or controlling flag also forces click-through, and clearing both restores interactivity.
  desktop.pointer('a')
  expect(bar.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })
  desktop.takeover('watching')
  desktop.pointer(undefined)
  expect(bar.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })
  desktop.takeover('idle')
  expect(bar.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false)

  call(ipc.sync, owner, { ...state, controlling: true })
  expect(bar.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })
  call(ipc.sync, owner, { ...state, controlling: false })
  expect(bar.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false)
})

it('P1-10: lifts click-through on hovered controls when pointerSession is absent and clears stale executing controlState across disable/re-enable', () => {
  const hoverChannel = 'dsh:skydive:hover'
  call(ipc.sync, owner, state)
  const bar = mocks.windows[0]!
  call(ipc.ready, bar)

  // Reject forged sender on hover channel.
  expect(() => call(hoverChannel, owner, true)).toThrow()

  // Executing state enables click-through; hovering controls lifts it while pointerSession is undefined.
  desktop.setControlState('executing')
  expect(bar.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })
  expect(call(hoverChannel, bar, true)).toBe(true)
  expect(bar.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false)
  expect(call(hoverChannel, bar, false)).toBe(true)
  expect(bar.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })

  // Watching takeover behaves the same, while an active pointerSession always keeps click-through enforced.
  desktop.setControlState('idle')
  desktop.takeover('watching')
  expect(bar.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })
  expect(call(hoverChannel, bar, true)).toBe(true)
  expect(bar.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false)
  desktop.pointer('a')
  expect(bar.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })
  desktop.pointer(undefined)
  expect(bar.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false)
  expect(call(hoverChannel, bar, false)).toBe(true)
  expect(bar.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })

  // Disable -> re-enable clears stale executing controlState and hoveringControls so bar starts interactive.
  desktop.setControlState('executing')
  expect(call(hoverChannel, bar, true)).toBe(true)
  call(ipc.sync, owner, { ...state, enabled: false })
  call(ipc.sync, owner, { ...state, enabled: true })
  expect(bar.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false)
})

it('notifies onActiveChange(false) when suspend() interrupts an active session and restores active state on resume', () => {
  desktop.dispose()
  const onActiveChange = vi.fn<(active: boolean) => void>()
  const testOwner = new FakeWindow()
  const testPrimary: unknown = testOwner
  const localDesktop = installSkydiveWindow({
    primary: () => testPrimary as BrowserWindow, preload: 'skydive.cjs', blocked: () => false, locale: () => 'zh',
    onActiveChange,
    assertProductSender: (event) => {
      if (!Object.is(event.sender, testOwner.webContents) || event.senderFrame !== event.sender.mainFrame) throw new Error('bad owner')
    },
  })
  try {
    expect(localDesktop.isActive()).toBe(false)
    localDesktop.suspend()
    expect(onActiveChange).not.toHaveBeenCalled()

    call(ipc.sync, testOwner, state)
    const bar = mocks.windows.at(-1)!
    call(ipc.ready, bar)
    expect(localDesktop.isActive()).toBe(true)
    expect(onActiveChange.mock.calls).toEqual([[true]])

    // Suspending active session resets active state once and clears capture exclusion.
    localDesktop.suspend()
    expect(localDesktop.isActive()).toBe(false)
    expect(onActiveChange.mock.calls).toEqual([[true], [false]])
    expect(bar.visible).toBe(false)
    expect(bar.setContentProtection).toHaveBeenLastCalledWith(false)

    // Repeated suspend or same-session sync must not re-emit or falsely reactivate.
    localDesktop.suspend()
    call(ipc.sync, testOwner, { ...state, caption: 'stale-same-session' })
    expect(localDesktop.isActive()).toBe(false)
    expect(onActiveChange.mock.calls).toEqual([[true], [false]])

    // Switching to a new active session lifts suspension and notifies onActiveChange(true).
    call(ipc.sync, testOwner, { ...state, sessionId: 'b' })
    expect(localDesktop.isActive()).toBe(true)
    expect(onActiveChange.mock.calls).toEqual([[true], [false], [true]])
    expect(bar.visible).toBe(true)
    expect(bar.setContentProtection).toHaveBeenLastCalledWith(true)

    // Suspending then disabling does not emit duplicate false; re-enabling emits true again.
    localDesktop.suspend()
    expect(onActiveChange.mock.calls).toEqual([[true], [false], [true], [false]])
    call(ipc.sync, testOwner, { ...state, sessionId: 'b', enabled: false })
    expect(onActiveChange.mock.calls).toEqual([[true], [false], [true], [false]])
    call(ipc.sync, testOwner, { ...state, sessionId: 'b', enabled: true })
    expect(localDesktop.isActive()).toBe(true)
    expect(onActiveChange.mock.calls).toEqual([[true], [false], [true], [false], [true]])

    // Suspending before dispose avoids duplicate onActiveChange(false).
    localDesktop.suspend()
    expect(onActiveChange.mock.calls).toEqual([[true], [false], [true], [false], [true], [false]])
  } finally {
    localDesktop.dispose()
  }
  expect(onActiveChange.mock.calls).toEqual([[true], [false], [true], [false], [true], [false]])
})

it('P1-2: resets isActive() to false and notifies onActiveChange(false) immediately when bar crashes or times out', () => {
  vi.useFakeTimers()
  desktop.dispose()
  const onActiveChange = vi.fn<(active: boolean) => void>()
  const testOwner = new FakeWindow()
  const testPrimary: unknown = testOwner
  const localDesktop = installSkydiveWindow({
    primary: () => testPrimary as BrowserWindow, preload: 'skydive.cjs', blocked: () => false, locale: () => 'zh',
    onActiveChange,
    assertProductSender: (event) => {
      if (!Object.is(event.sender, testOwner.webContents) || event.senderFrame !== event.sender.mainFrame) throw new Error('bad owner')
    },
  })
  try {
    // 1. Crash via render-process-gone immediately marks inactive and notifies onActiveChange(false).
    call(ipc.sync, testOwner, state)
    const bar1 = mocks.windows.at(-1)!
    call(ipc.ready, bar1)
    expect(localDesktop.isActive()).toBe(true)
    expect(onActiveChange.mock.calls).toEqual([[true]])

    bar1.webContents.emit('render-process-gone')
    expect(localDesktop.isActive()).toBe(false)
    expect(onActiveChange.mock.calls).toEqual([[true], [false]])

    // Repeated sync while unavailable keeps isActive() false.
    expect(call(ipc.sync, testOwner, state)).toEqual({ available: false, shortcut: false })
    expect(localDesktop.isActive()).toBe(false)
    expect(onActiveChange.mock.calls).toEqual([[true], [false]])

    // 2. Recovery via disable -> re-enable, then ready timeout also marks inactive and notifies onActiveChange(false).
    call(ipc.sync, testOwner, { ...state, enabled: false })
    call(ipc.sync, testOwner, state)
    expect(localDesktop.isActive()).toBe(true)
    expect(onActiveChange.mock.calls).toEqual([[true], [false], [true]])

    vi.advanceTimersByTime(10_001)
    expect(localDesktop.isActive()).toBe(false)
    expect(onActiveChange.mock.calls).toEqual([[true], [false], [true], [false]])
  } finally {
    localDesktop.dispose()
  }
})

it('P1-8: preserves takeover and executing controlState across enabled false -> true sync, resetting only on disable or active session switch', () => {
  // 1. Pre-sync takeover/controlState before initial enabled: true MUST survive first sync.
  desktop.takeover('watching')
  desktop.setControlState('executing')
  call(ipc.sync, owner, state)
  const bar = mocks.windows[0]!
  call(ipc.ready, bar)
  expect(bar.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })
  expect(bar.webContents.send).toHaveBeenLastCalledWith(ipc.view, expect.objectContaining({ takeover: 'watching' }))

  // 2. Disable clears old state; new takeover/controlState arriving before re-enable MUST survive enabled: false -> true.
  call(ipc.sync, owner, { ...state, enabled: false })
  desktop.takeover('watching')
  desktop.setControlState('executing')
  call(ipc.sync, owner, { ...state, enabled: true })
  expect(bar.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })
  expect(bar.webContents.send).toHaveBeenLastCalledWith(ipc.view, expect.objectContaining({ takeover: 'watching' }))

  // 3. Direct active session switch (enabled: true, sessionId 'a' -> 'b') resets stale takeover & controlState.
  call(ipc.sync, owner, { ...state, enabled: true, sessionId: 'b' })
  expect(bar.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false)
  expect(bar.webContents.send).toHaveBeenLastCalledWith(ipc.view, expect.objectContaining({ takeover: 'idle' }))
})

it('suppresses duplicate view publishes, coalesces high-frequency voiceLevel-only updates to 16ms, and flushes control/caption changes immediately', () => {
  vi.useFakeTimers()
  call(ipc.sync, owner, { ...state, voiceLevel: 0.1 })
  const bar = mocks.windows[0]
  expect(bar).toBeDefined()
  if (!bar) return
  call(ipc.ready, bar)
  expect(bar.webContents.send).toHaveBeenCalledTimes(1)

  // Identical state sync must NOT emit a duplicate IPC message.
  call(ipc.sync, owner, { ...state, voiceLevel: 0.1 })
  call(ipc.sync, owner, { ...state, voiceLevel: 0.1 })
  expect(bar.webContents.send).toHaveBeenCalledTimes(1)

  // Burst of voiceLevel-only updates coalesces into a single 16ms flush with the latest level.
  call(ipc.sync, owner, { ...state, voiceLevel: 0.25 })
  call(ipc.sync, owner, { ...state, voiceLevel: 0.55 })
  call(ipc.sync, owner, { ...state, voiceLevel: 0.85 })
  expect(bar.webContents.send).toHaveBeenCalledTimes(1)

  vi.advanceTimersByTime(15)
  expect(bar.webContents.send).toHaveBeenCalledTimes(1)
  vi.advanceTimersByTime(1)
  expect(bar.webContents.send).toHaveBeenCalledTimes(2)
  expect(bar.webContents.send).toHaveBeenLastCalledWith(ipc.view, expect.objectContaining({ voiceLevel: 0.85 }))

  // Caption/phase/takeover changes flush immediately (0ms delay) and supersede any queued voiceLevel tick.
  call(ipc.sync, owner, { ...state, voiceLevel: 0.9 })
  expect(bar.webContents.send).toHaveBeenCalledTimes(2)
  call(ipc.sync, owner, { ...state, voiceLevel: 0.9, caption: '打开浏览器' })
  expect(bar.webContents.send).toHaveBeenCalledTimes(3)
  expect(bar.webContents.send).toHaveBeenLastCalledWith(ipc.view, expect.objectContaining({ voiceLevel: 0.9, caption: '打开浏览器' }))
  vi.advanceTimersByTime(32)
  expect(bar.webContents.send).toHaveBeenCalledTimes(3)

  // Pending coalesced voiceLevel timer is cancelled cleanly on dispose().
  call(ipc.sync, owner, { ...state, voiceLevel: 0.3, caption: '打开浏览器' })
  desktop.dispose()
  vi.advanceTimersByTime(32)
  expect(bar.webContents.send).toHaveBeenCalledTimes(3)
})

function smoothstep01(t: number): number {
  if (t <= 0) return 0
  if (t >= 1) return 1
  return t * t * (3 - 2 * t)
}

it('desktop createCloudField(96) matches reference trigonometric formula within <= 1 byte per channel and Win32 overlay styles skip no-op writes', () => {
  const size = 96
  const draw = createCloudField(size)
  const actual = new Uint8ClampedArray(size * size * 4)
  const time = 2.345
  const energy = 0.65
  draw(actual, time, energy)

  const { sin, cos } = Math
  const coords = new Float32Array(size)
  const edge = new Float32Array(size * size)
  const flowX = new Float32Array(size)
  const flowY = new Float32Array(size)
  const step = 2 / size
  for (let i = 0; i < size; i++) coords[i] = (i + .5) * step - 1
  for (let row = 0, i = 0; row < size; row++) {
    const y = coords[row] ?? 0
    for (let col = 0; col < size; col++, i++) {
      const x = coords[col] ?? 0
      const petal = Math.cos(8 * Math.atan2(y, x))
      edge[i] = .789 + .033 * petal - .012 * petal * petal - Math.hypot(x, y)
    }
  }
  const feather = .017 + 1.6 / size
  const halfNegFeather = -.5 * feather
  const invFeather = 1 / feather
  const invDepth1 = 1 / .255
  const invDepth2 = 1 / .097
  const invPearl = 1 / .085
  const swell = .008 * sin(2 * time) + .038 * energy
  const shiftX = .19 * cos(time)
  const shiftY = .17 * sin(time)
  const driftScale = .088 + .05 * energy
  const skyEnergy = 39 + 12 * energy
  const twoTime = 2 * time
  for (let i = 0; i < size; i++) {
    const p = coords[i] ?? 0
    flowX[i] = .108 * sin(4.2 * p - twoTime) + .046 * cos(7 * p + time)
    flowY[i] = .14 * cos(3.7 * p + twoTime) + .039 * sin(6 * p - time)
  }
  const expected = new Uint8ClampedArray(size * size * 4)
  for (let i = 0, row = 0; row < size; row++) {
    const y = coords[row] ?? 0
    const fx = flowX[row] ?? 0
    const depthY = .058 * y
    const pearlY = .62 - .22 * y
    const blueY = .49 * y
    for (let col = 0; col < size; col++, i++) {
      const k = 4 * i
      const fy = flowY[col] ?? 0
      const drift = fx + fy
      const distance = (edge[i] ?? 0) + swell + driftScale * drift
      if (distance < halfNegFeather) continue
      const a = (coords[col] ?? 0) + fx
      const b = y + fy
      const depth = distance + .222 * drift + depthY
      const wash = .65 * smoothstep01((depth + .012) * invDepth1)
        + .35 * smoothstep01((depth - .058) * invDepth2)
      const px = a + shiftX + .06
      const py = b - .275 - shiftY
      const pool = smoothstep01(1 - 1.18 * px * px - 1.72 * py * py)
      const sx = a - shiftX
      const sy = b + .34 + shiftY
      const sky = smoothstep01(1 - 1.57 * sx * sx - 2.46 * sy * sy)
      const blue = smoothstep01(.5 + .33 * sin(4.7 * a - 3 * b - time) + blueY)
      const pearl = (1 - smoothstep01(distance * invPearl)) * pearlY
      const alpha = smoothstep01(.5 + distance * invFeather)
      expected[k] = 103 + 68 * pearl - 101 * wash + 14 * sky + 9 * blue
      expected[k + 1] = 218 + 22 * pearl - 34 * wash - 36 * pool + skyEnergy * sky - 33 * blue
      expected[k + 2] = 252 - 8 * pool - 12 * sky
      expected[k + 3] = 255 * alpha * (.83 + .17 * wash)
    }
  }
  let maxDiff = 0
  for (let i = 0; i < actual.length; i++) {
    const diff = Math.abs((actual[i] ?? 0) - (expected[i] ?? 0))
    if (diff > maxDiff) maxDiff = diff
  }
  expect(maxDiff).toBeLessThanOrEqual(1)

  // Win32 overlay styles skip SetWindowLongPtrW + SetWindowPos when desired === current and cache HWND reads.
  const handleBuf = Buffer.alloc(8)
  handleBuf.writeBigUInt64LE(0x55aa1n, 0)
  const getNativeWindowHandle = vi.fn(() => handleBuf)
  const fakeWin = { getNativeWindowHandle }
  const setWindowLongPtr = vi.fn(() => 0n)
  const setWindowPos = vi.fn(() => true)
  const alreadyApplied = BigInt(WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_TRANSPARENT)
  const fakeKoffi: Win32KoffiModule = {
    load: () => ({
      func: (sig: string) => {
        if (sig.includes('GetWindowLongPtrW')) return () => alreadyApplied
        if (sig.includes('SetWindowLongPtrW')) return setWindowLongPtr
        if (sig.includes('SetWindowPos')) return setWindowPos
        return () => 0
      },
    }),
  }
  expect(applyNonActivatingWin32OverlayStyles(fakeWin, {
    clickThrough: true,
    loadKoffi: () => fakeKoffi,
    platform: 'win32',
    arch: 'x64',
  })).toBe(true)
  expect(applyNonActivatingWin32OverlayStyles(fakeWin, {
    clickThrough: true,
    loadKoffi: () => fakeKoffi,
    platform: 'win32',
    arch: 'x64',
  })).toBe(true)
  expect(setWindowLongPtr).not.toHaveBeenCalled()
  expect(setWindowPos).not.toHaveBeenCalled()
  expect(getNativeWindowHandle).toHaveBeenCalledTimes(1)
})

it('hides the native Skydive bar after fallback timeout if the main renderer never responds to a close event', () => {
  vi.useFakeTimers()
  expect(call(ipc.sync, owner, state)).toEqual({ available: true, shortcut: true })
  const bar = mocks.windows[0]!
  call(ipc.ready, bar)
  expect(bar.visible).toBe(true)

  const event = { preventDefault: vi.fn() }
  bar.emit('close', event)
  expect(event.preventDefault).toHaveBeenCalledOnce()
  expect(owner.webContents.send).toHaveBeenLastCalledWith(ipc.action, { type: 'exit' })
  expect(bar.visible).toBe(true)

  vi.advanceTimersByTime(2_500)
  expect(bar.visible).toBe(false)
  expect(desktop.isActive()).toBe(false)
  expect(bar.setContentProtection).toHaveBeenLastCalledWith(false)
  expect(owner.webContents.send).toHaveBeenLastCalledWith(ipc.action, { type: 'emergency' })
  call(ipc.sync, owner, { ...state, caption: 'late-sync-after-close-fallback' })
  expect(bar.visible).toBe(false)
})
