import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { resolve } from 'node:path'
import { BrowserWindow, screen } from 'electron'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { installDesktopPet, PET_IPC } from '../src/pet-desktop.ts'
import { setForegroundWindowProbeForTest } from '../src/pet-window.ts'
import type { PetDesktopEvent, PetDesktopMessage } from '@deepseek-ai/dsh-avenlo-pet/desktop'

type InvokeHandler = (event: unknown, payload?: unknown) => unknown

const ipc = vi.hoisted(() => ({
  handle: vi.fn<(channel: string, handler: InvokeHandler) => void>(),
  removeHandler: vi.fn<(channel: string) => void>(),
  create: vi.fn<(options: unknown) => Window>(),
  createNotification: vi.fn<(options: unknown) => FakeNotification>(),
  displayOn: vi.fn<(name: string, callback: () => void) => void>(),
}))
vi.mock('electron', () => ({
  ipcMain: { handle: ipc.handle, removeHandler: ipc.removeHandler },
  BrowserWindow: function (options: unknown) { return ipc.create(options) },
  Notification: Object.assign(function (options: unknown) { return ipc.createNotification(options) }, { isSupported: () => true }),
  screen: {
    on: ipc.displayOn,
    removeListener: vi.fn(),
    getAllDisplays: () => [
      { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1080 } },
      { bounds: { x: -1280, y: 0, width: 1280, height: 1080 }, workArea: { x: -1280, y: 0, width: 1280, height: 1080 } },
    ],
    getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
    getCursorScreenPoint: () => ({ x: -10000, y: -10000 }),
  },
}))

class FakeNotification extends EventEmitter {
  show = vi.fn()
  close = vi.fn()
}

class Window extends EventEmitter {
  destroyed = false
  visible = false
  bounds = { x: 1, y: 2, width: 320, height: 320 }
  resolveLoad!: () => void
  rejectLoad!: (error: Error) => void
  webContents = Object.assign(new EventEmitter(), {
    mainFrame: { url: 'dsh-app://pet/index.html' },
    send: vi.fn<(channel: string, message: PetDesktopEvent | PetDesktopMessage) => void>(),
    setWindowOpenHandler: vi.fn(),
    isDestroyed: () => this.destroyed,
  })
  loadURL = vi.fn(() => new Promise<void>((resolveLoad, rejectLoad) => { this.resolveLoad = resolveLoad; this.rejectLoad = rejectLoad }))
  showInactive = vi.fn(() => { this.visible = true })
  hide = vi.fn(() => { this.visible = false })
  destroy = vi.fn(() => { if (!this.destroyed) { this.destroyed = true; this.emit('closed') } })
  close = () => { this.destroy() }
  isDestroyed = () => this.destroyed
  isVisible = () => this.visible
  setBounds = vi.fn((bounds: typeof this.bounds) => { this.bounds = bounds })
  getBounds = () => this.bounds
  getContentBounds = () => this.bounds
  setIgnoreMouseEvents = vi.fn()
  setFocusable = vi.fn()
  setAlwaysOnTop = vi.fn()
  setContentProtection = vi.fn()
  isMinimized?: () => boolean
  restore?: () => void
  show?: () => void
  focus?: () => void
}

const primary = new Window()
const handlers = new Map<string, (event: unknown, payload?: unknown) => unknown>()
let windows: Window[]
let dispose: (() => void) | undefined
const event = (window: Window, frame = window.webContents.mainFrame) => ({ sender: window.webContents, senderFrame: frame })
const invoke = (
  channel: string,
  window: Window,
  payload?: unknown,
  frame = window.webContents.mainFrame,
) => Promise.resolve().then(() => handlers.get(channel)!(event(window, frame), payload))
const asset = () => {
  const bytes = Buffer.from('synthetic-webm')
  return {
    name: 'idle',
    role: 'idle',
    mime: 'video/webm',
    dataBase64: bytes.toString('base64'),
    digest: createHash('sha256').update(bytes).digest('hex'),
  }
}
const appearance = (generation = 1, appearanceRevision = 1) => ({
  generation,
  requestId: `prepare-${appearanceRevision}`,
  appearanceId: 'dragon',
  appearanceVersion: 'v1',
  appearanceRevision,
  assets: [asset(), { ...asset(), name: 'wave', role: 'action' }],
  catalog: {
    actions: [{ name: 'idle', role: 'idle', pool: 'idle' }, { name: 'wave', role: 'action', pool: 'category', category: '默认' }],
    scheduler: { top: { idle: 10, turn: 5, move: 5 }, categories: { 默认: 80 } },
  },
})
const identity = (commandId = 'c1', generation = 1, appearanceRevision = 1) => ({
  sessionId: 's1',
  petId: 'avenlo-pet',
  playbackId: `play-${commandId}`,
  commandId,
  appearanceRevision,
  rendererGeneration: generation,
})
const command = (generation = 1, appearanceRevision = 1) => ({
  kind: 'play',
  generation,
  identity: identity('c1', generation, appearanceRevision),
  appearanceId: 'dragon',
  appearanceVersion: 'v1',
  name: 'wave',
})
const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() }

it('acknowledges native reminders only from the trusted primary frame and a current owner notification show', async () => {
  install()
  const claim: unknown = await invoke(PET_IPC.claimOwner, primary, { expectedOwner: null })
  if (typeof claim !== 'object' || claim === null || !('ownerToken' in claim) || typeof claim.ownerToken !== 'string') {
    throw new Error('missing fixture owner claim')
  }
  const note = new FakeNotification()
  ipc.createNotification.mockReturnValueOnce(note)
  const payload = { ownerToken: claim.ownerToken, action: 'show', text: '合成到期提醒',
    requestId: 'a93b78df-f0b0-4356-8c80-1de06cdf1a56', expiresAt: Date.now() + 5000 }
  await expect(invoke(PET_IPC.reminderAttention, primary, payload, { ...primary.webContents.mainFrame })).rejects.toThrow(/primary/u)
  await expect(invoke(PET_IPC.reminderAttention, primary, { ...payload, ownerToken: 'stale' })).rejects.toThrow(/stale/u)
  await expect(invoke(PET_IPC.reminderAttention, primary, { ...payload, expiresAt: Date.now() - 1 })).resolves.toBe(false)
  expect(note.show).not.toHaveBeenCalled()
  let settled = false
  const display = invoke(PET_IPC.reminderAttention, primary, payload).then((value) => { settled = true; return value })
  await flush()
  expect(note.show).toHaveBeenCalledOnce()
  expect(settled).toBe(false)
  note.emit('show')
  await expect(display).resolves.toBe(true)
  await expect(invoke(PET_IPC.reminderAttention, primary, payload)).resolves.toBe(false)
  expect(note.show).toHaveBeenCalledOnce()
})

it('rejects a delayed native show from an expired notification', async () => {
  install()
  vi.useFakeTimers()
  try {
    const claim: unknown = await invoke(PET_IPC.claimOwner, primary, { expectedOwner: null })
    if (typeof claim !== 'object' || claim === null || !('ownerToken' in claim)) throw new Error('missing fixture owner claim')
    const note = new FakeNotification()
    ipc.createNotification.mockReturnValueOnce(note)
    const pending = invoke(PET_IPC.reminderAttention, primary, { ownerToken: claim.ownerToken, action: 'show', text: '合成过期提醒',
      requestId: '516734dd-2cc7-43c7-afea-4b2b74057c3d', expiresAt: Date.now() + 200 })
    await flush()
    expect(note.show).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(201)
    await expect(pending).resolves.toBe(false)
    expect(note.close).toHaveBeenCalledOnce()
    note.emit('show')
    await expect(pending).resolves.toBe(false)
  } finally { vi.useRealTimers() }
})

it('reports the applied position only when an explicit home request relocates the pet', async () => {
  install()
  await invoke(PET_IPC.open, primary, { generation: 1, bounds: { x: 100, y: 100, width: 462, height: 462 }, sizePercent: 20,
    home: { anchor: 'top-left', offsetX: 35, offsetY: 66 } })
  expect(primary.webContents.send).toHaveBeenCalledWith(PET_IPC.event, {
    type: 'placement', generation: 1, bounds: { x: 35, y: 66, width: 462, height: 462 },
  })
  const before = primary.webContents.send.mock.calls.filter(([, message]) => message.type === 'placement').length
  await invoke(PET_IPC.open, primary, { generation: 1, bounds: { x: 35, y: 66, width: 462, height: 462 }, sizePercent: 20 })
  expect(primary.webContents.send.mock.calls.filter(([, message]) => message.type === 'placement')).toHaveLength(before)
})

it('keeps the requested pet size while native screen limits affect layout and movement receipts', async () => {
  install()
  await invoke(PET_IPC.open, primary, { generation: 1, bounds: { x: 100, y: 100, width: 1000, height: 1000 }, sizePercent: 5 })
  const win = windows.at(-1)!
  const ready = await invoke(PET_IPC.rendererReady, win) as { layout: { bounds: { width: number } } }
  expect(ready.layout.bounds.width).toBe(256)
  await invoke(PET_IPC.rendererMove, win, { generation: 1, bounds: { x: 120, y: 130, width: 256, height: 256 } })
  expect(primary.webContents.send).toHaveBeenCalledWith(PET_IPC.event,
    expect.objectContaining({ type: 'placement', bounds: { x: 120, y: 130, width: 256, height: 256 } }))
  await invoke(PET_IPC.open, primary, { generation: 1, sizePercent: 100 })
  const reopened = await invoke(PET_IPC.rendererReady, win) as { layout: { bounds: { width: number } } }
  expect(reopened.layout.bounds.width).toBe(1000)
  await expect(invoke(PET_IPC.open, primary, { generation: 1, sizePercent: 0 })).rejects.toThrow(/percent/)
  await expect(invoke(PET_IPC.open, primary, { generation: 1,
    displayHint: { x: 0, y: 0, width: -1, height: 320 } })).rejects.toThrow(/bounds|positive/)
  await expect(invoke(PET_IPC.open, primary, { generation: 1, home: { anchor: 'invalid', offsetX: 0, offsetY: 0 } })).rejects.toThrow(/anchor/)
})

it('validates and forwards home settings through the restricted behavior command', async () => {
  install()
  const window = await opened()
  const home = { anchor: 'bottom-right', offsetX: 24, offsetY: 100 }
  const behavior = { kind: 'behavior', generation: 1, home,
    frequency: { idle: 10, turn: 5, move: 5, action: 80 },
    physics: {
      gravity: 1400, elasticity: 0.78, friction: 2.5, force: 1, topBounce: true, petCollision: true,
      collisionShake: true, tiltGravity: true, shakeThrow: true,
    },
    switches: { clickSound: true, notifications: true, lockScreen: false, tray: true }, fixed: false }
  await invoke(PET_IPC.command, primary, behavior)
  const commandMatch: unknown = expect.objectContaining({ kind: 'behavior', home })
  expect(window.webContents.send).toHaveBeenCalledWith(PET_IPC.message, expect.objectContaining({ type: 'command', command: commandMatch }))
  for (const bad of [{ ...home, anchor: 'outside' }, { ...home, offsetX: -1 }, { ...home, offsetY: 0.5 }, { ...home, extra: true }]) {
    await expect(invoke(PET_IPC.command, primary, { ...behavior, home: bad })).rejects.toThrow()
  }
})

function install(
  onSetVoiceHotkey?: (hotkey: string) => void,
  onVisibilityChange?: () => void,
  onR2Decision?: (event: unknown) => void,
) {
  // 测试只提供被 broker 使用的 BrowserWindow 方法，不启动 Electron。
  ipc.create.mockReturnValueOnce(primary)
  const primaryWindow = new BrowserWindow({ show: false })
  const installed = installDesktopPet({ primary: () => primaryWindow,
    preloadPath: resolve('preload-pet.cjs'),
    readyTimeoutMs: 100,
    maxAssetBytes: 1024,
    maxTotalAssetBytes: 2048,
    ...(onSetVoiceHotkey === undefined ? {} : { onSetVoiceHotkey }),
    ...(onVisibilityChange === undefined ? {} : { onVisibilityChange }),
    ...(onR2Decision === undefined ? {} : { onR2Decision }) })
  dispose = () => { installed.dispose() }
  return installed
}

async function opened(generation = 1) {
  await invoke(PET_IPC.open, primary, { generation })
  const window = windows.at(-1)!
  window.resolveLoad()
  await invoke(PET_IPC.rendererReady, window)
  await flush()
  return window
}

async function prepared(window: Window, generation = 1, revision = 1) {
  await invoke(PET_IPC.present, primary, appearance(generation, revision))
  await invoke(PET_IPC.rendererReport,
    window,
    { type: 'prepared',
      generation,
      requestId: `prepare-${revision}`,
      appearanceRevision: revision,
      ok: true })
  await invoke(PET_IPC.activate, primary, { generation, requestId: `prepare-${revision}`, appearanceRevision: revision })
  await invoke(PET_IPC.rendererReport,
    window,
    { type: 'activated',
      generation,
      requestId: `prepare-${revision}`,
      appearanceRevision: revision })
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  handlers.clear()
  windows = []
  primary.destroyed = false
  primary.webContents.mainFrame.url = 'dsh-app://app/'
  ipc.handle.mockImplementation((channel: string,
    handler: (event: unknown,
      payload?: unknown) => unknown) => { handlers.set(channel,
    handler) })
  ipc.removeHandler.mockImplementation((channel: string) => { handlers.delete(channel) })
  ipc.create.mockImplementation((options) => {
    const window = new Window()
    const created = options as { x?: number; y?: number; width?: number; height?: number }
    if (created.x !== undefined && created.y !== undefined && created.width !== undefined && created.height !== undefined) {
      window.bounds = { x: created.x, y: created.y, width: created.width, height: created.height }
    }
    windows.push(window)
    return window
  })
})
afterEach(() => { dispose?.(); dispose = undefined; vi.useRealTimers(); vi.restoreAllMocks() })

async function openedNamed(petId: string, generation = 1): Promise<Window> {
  await invoke(PET_IPC.open, primary, { petId, generation })
  const window = windows.at(-1)!
  window.resolveLoad()
  await invoke(PET_IPC.rendererReady, window)
  await flush()
  return window
}

async function preparedNamed(window: Window, petId: string, generation = 1): Promise<void> {
  await invoke(PET_IPC.present, primary, { ...appearance(generation), petId })
  await invoke(PET_IPC.rendererReport, window, { type: 'prepared', generation, requestId: 'prepare-1', appearanceRevision: 1, ok: true })
  await invoke(PET_IPC.activate, primary, { petId, generation, requestId: 'prepare-1', appearanceRevision: 1 })
  await invoke(PET_IPC.rendererReport, window, { type: 'activated', generation, requestId: 'prepare-1', appearanceRevision: 1 })
}

const CLAIM_OWNER = 'dsh:pet:claim-owner'

async function claimOwner(expectedOwner: string | null, frame = primary.webContents.mainFrame): Promise<string> {
  const result: unknown = await invoke(CLAIM_OWNER, primary, { expectedOwner }, frame)
  if (result === null || typeof result !== 'object') throw new Error('owner claim did not return a token')
  const token: unknown = Reflect.get(result, 'ownerToken')
  if (typeof token !== 'string' || token.length === 0) throw new Error('owner claim returned an invalid token')
  return token
}

it('lets a replacement Host reuse pet generations while fencing the old owner and window', async () => {
  install()
  const previous = await claimOwner(null)
  await invoke(PET_IPC.open, primary, { ownerToken: previous, petId: 'alpha', generation: 1 })
  const old = windows.at(-1)
  if (old === undefined) throw new Error('old pet window is missing')
  const waiting = invoke(PET_IPC.present, primary, { ...appearance(), ownerToken: previous, petId: 'alpha' })
  const rejected = expect(waiting).rejects.toThrow(/closed|owner|claim/u)
  await flush()
  const current = await claimOwner(previous)
  await rejected
  expect(current).not.toBe(previous)
  expect(old.destroyed).toBe(true)
  await invoke(PET_IPC.open, primary, { ownerToken: current, petId: 'alpha', generation: 1 })
  const next = windows.at(-1)
  if (next === undefined || next === old) throw new Error('replacement pet window is missing')
  await expect(invoke(PET_IPC.open, primary, { ownerToken: previous, petId: 'alpha', generation: 999 })).rejects.toThrow(/owner|claim|stale/u)
  await expect(invoke(PET_IPC.hide, primary, { ownerToken: previous, petId: 'alpha', generation: 1 })).rejects.toThrow(/owner|claim|stale/u)
  await expect(invoke(PET_IPC.notice, primary, { ownerToken: previous, petId: 'alpha', generation: 1, text: '旧消息' })).rejects.toThrow(/owner|claim|stale/u)
  await expect(invoke(PET_IPC.rendererReport, old, { type: 'stop-request', generation: 1 })).rejects.toThrow(/sender|window/u)
  expect(next.destroyed).toBe(false)
})

it('rejects an in-flight stale owner claim and unscoped pet commands after replacement', async () => {
  install()
  const previous = await claimOwner(null)
  const newer = claimOwner(previous)
  const stale = claimOwner(previous)
  const staleRejected = expect(stale).rejects.toThrow(/owner|claim|stale|conflict/u)
  const current = await newer
  await staleRejected
  await expect(invoke(PET_IPC.open, primary, { ownerToken: current, generation: 1 })).rejects.toThrow(/petId|identity/u)
  await expect(invoke(PET_IPC.hide, primary, { ownerToken: current, generation: 1 })).rejects.toThrow(/petId|identity/u)
  await expect(invoke(PET_IPC.hide, primary)).rejects.toThrow(/owner|claim|petId/u)
})

it('makes an owned hide idempotent without letting an old generation close its successor', async () => {
  install()
  const token = await claimOwner(null)
  await expect(invoke(PET_IPC.hide, primary, { ownerToken: token, petId: 'alpha', generation: 1 })).resolves.toBeUndefined()
  await invoke(PET_IPC.open, primary, { ownerToken: token, petId: 'alpha', generation: 1 })
  const window = windows.at(-1)
  if (window === undefined) throw new Error('pet window is missing')
  await invoke(PET_IPC.open, primary, { ownerToken: token, petId: 'alpha', generation: 2 })
  await expect(invoke(PET_IPC.hide, primary, { ownerToken: token, petId: 'alpha', generation: 1 })).rejects.toThrow(/generation/u)
  expect(window.destroyed).toBe(false)
  await invoke(PET_IPC.hide, primary, { ownerToken: token, petId: 'alpha', generation: 2 })
  expect(window.destroyed).toBe(true)
})

it('routes legacy window visibility and sleep facts for the current renderer generation only', async () => {
  install()
  const window = await opened()
  const sleep = { type: 'sleep-state', generation: 1, sleeping: true }
  const visibility = { type: 'visibility-state', generation: 1, visible: false }
  await invoke(PET_IPC.rendererReport, window, sleep)
  await invoke(PET_IPC.rendererReport, window, visibility)
  expect(primary.webContents.send).toHaveBeenCalledWith(PET_IPC.event, sleep)
  expect(primary.webContents.send).toHaveBeenCalledWith(PET_IPC.event, visibility)
  await expect(invoke(PET_IPC.rendererReport, window, { ...sleep, interactionId: 1, interactionStartedAt: 1000 })).rejects.toThrow(/sleep/u)
  await expect(invoke(PET_IPC.rendererReport, window, { ...visibility, generation: 2 })).rejects.toThrow(/generation/u)
  await expect(invoke(PET_IPC.rendererReport, primary, visibility)).rejects.toThrow(/renderer/u)
})

it('routes whisper requests, sleep state and results only through the matching owned pet window', async () => {
  install()
  const token = await claimOwner(null)
  await invoke(PET_IPC.open, primary, { ownerToken: token, petId: 'alpha', generation: 1 })
  const alpha = windows.at(-1)
  if (alpha === undefined) throw new Error('pet window is missing')
  const ready: unknown = await invoke(PET_IPC.rendererReady, alpha)
  if (ready === null || typeof ready !== 'object') throw new Error('renderer readiness is missing')
  const identity: unknown = Reflect.get(ready, 'identity')
  expect(identity).not.toHaveProperty('ownerToken')
  if (identity === null || typeof identity !== 'object') throw new Error('renderer identity is missing')
  expect(Object.keys(identity).sort()).toEqual(['ownerEpoch', 'petId'])
  expect(identity).toMatchObject({ petId: 'alpha' })
  const epoch: unknown = Reflect.get(identity, 'ownerEpoch')
  expect(epoch).not.toBe(token)
  await invoke(PET_IPC.rendererReport, alpha, { type: 'whisper-request', generation: 1, requestId: 'whisper-1' })
  expect(primary.webContents.send).toHaveBeenCalledWith(PET_IPC.event,
    { type: 'whisper-request', generation: 1, requestId: 'whisper-1', petId: 'alpha', ownerToken: token })
  await invoke(PET_IPC.rendererReport, alpha, { type: 'whisper-request', generation: 1, requestId: 'image-1', imageName: '可爱' })
  expect(primary.webContents.send).toHaveBeenCalledWith(PET_IPC.event,
    { type: 'whisper-request', generation: 1, requestId: 'image-1', imageName: '可爱', petId: 'alpha', ownerToken: token })
  await invoke(PET_IPC.rendererReport, alpha, { type: 'sleep-state', generation: 1, sleeping: true })
  expect(primary.webContents.send).toHaveBeenCalledWith(PET_IPC.event,
    { type: 'sleep-state', generation: 1, sleeping: true, petId: 'alpha', ownerToken: token })
  const interaction = { type: 'sleep-state', generation: 1, sleeping: true, interactionId: 1, interactionStartedAt: 1000 }
  await invoke(PET_IPC.rendererReport, alpha, interaction)
  expect(primary.webContents.send).toHaveBeenCalledWith(PET_IPC.event, { ...interaction, petId: 'alpha', ownerToken: token })
  await expect(invoke(PET_IPC.rendererReport, alpha, { ...interaction, interactionId: 0 })).rejects.toThrow(/interaction/u)
  await expect(invoke(PET_IPC.rendererReport, alpha, { ...interaction, interactionStartedAt: 'unknown' })).rejects.toThrow(/interaction/u)
  await invoke(PET_IPC.rendererReport, alpha, { type: 'visibility-state', generation: 1, visible: false })
  expect(primary.webContents.send).toHaveBeenCalledWith(PET_IPC.event,
    { type: 'visibility-state', generation: 1, visible: false, petId: 'alpha', ownerToken: token })
  await expect(invoke(PET_IPC.rendererReport, alpha, { type: 'sleep-state', generation: 1, sleeping: 'yes' })).rejects.toThrow()
  await expect(invoke(PET_IPC.rendererReport, alpha, { type: 'whisper-request', generation: 2, requestId: 'old' })).rejects.toThrow()

  const whisper = { state: 'result', requestId: 'whisper-1', expiresAt: Date.now() + 5000 }
  await invoke(PET_IPC.notice, primary, { ownerToken: token, petId: 'alpha', generation: 1, text: '你好', whisper })
  expect(alpha.webContents.send).toHaveBeenCalledWith(PET_IPC.message, { type: 'notice', generation: 1, text: '你好', identity, whisper })
  await expect(invoke(PET_IPC.notice, primary, { ownerToken: 'stale-owner', petId: 'alpha', generation: 1, text: '旧消息', whisper })).rejects.toThrow()
  const replacement = await claimOwner(token)
  await invoke(PET_IPC.open, primary, { ownerToken: replacement, petId: 'alpha', generation: 1 })
  const next = windows.at(-1)
  if (next === undefined || next === alpha) throw new Error('replacement renderer is missing')
  const nextReady: unknown = await invoke(PET_IPC.rendererReady, next)
  if (nextReady === null || typeof nextReady !== 'object') throw new Error('replacement readiness is missing')
  const nextIdentity: unknown = Reflect.get(nextReady, 'identity')
  if (nextIdentity === null || typeof nextIdentity !== 'object') throw new Error('replacement identity is missing')
  expect(Reflect.get(nextIdentity, 'ownerEpoch')).not.toBe(epoch)
  await expect(invoke(PET_IPC.rendererReport, alpha, { type: 'whisper-request', generation: 1, requestId: 'old-window' })).rejects.toThrow()
})

it('revokes all pet owner leases on primary cross-document navigation', async () => {
  install()
  const token = await claimOwner(null)
  await invoke(PET_IPC.open, primary, { ownerToken: token, petId: 'alpha', generation: 1 })
  const alpha = windows.at(-1)
  await invoke(PET_IPC.open, primary, { ownerToken: token, petId: 'beta', generation: 1 })
  const beta = windows.at(-1)
  if (alpha === undefined || beta === undefined) throw new Error('pet windows are missing')
  primary.webContents.emit('did-start-navigation', {}, 'dsh-app://app/#settings', true, true)
  primary.webContents.emit('did-start-navigation', {}, 'dsh-app://app/', false, false)
  expect(alpha.destroyed).toBe(false)
  expect(beta.destroyed).toBe(false)
  const previousFrame = primary.webContents.mainFrame
  try {
    primary.webContents.emit('did-start-navigation', {}, 'dsh-app://app/', false, true)
    expect(alpha.destroyed).toBe(true)
    expect(beta.destroyed).toBe(true)
    await expect(invoke(PET_IPC.open, primary, { ownerToken: token, petId: 'alpha', generation: 1 })).rejects.toThrow(/owner|claim|stale|navigation/u)
    await expect(claimOwner(null, previousFrame)).rejects.toThrow(/owner|claim|navigation/u)
    primary.webContents.mainFrame = { url: 'dsh-app://app/' }
    primary.webContents.emit('did-finish-load')
    await expect(claimOwner(null, previousFrame)).rejects.toThrow(/frame|sender/u)
    const current = await claimOwner(null)
    await invoke(PET_IPC.open, primary, { ownerToken: current, petId: 'alpha', generation: 1 })
    const next = windows.at(-1)
    if (next === undefined || next === alpha) throw new Error('post-navigation pet window is missing')
    await expect(invoke(PET_IPC.rendererReady, alpha)).rejects.toThrow(/sender|window/u)
    expect(next.destroyed).toBe(false)
  } finally { primary.webContents.mainFrame = previousFrame }
})

it.each(['dsh-app://app/', 'https://example.invalid/'])('preserves same-document routes and subframes, then revokes a modern main-frame navigation to %s', async (url) => {
  install()
  const token = await claimOwner(null)
  await invoke(PET_IPC.open, primary, { ownerToken: token, petId: 'alpha', generation: 1 })
  const pet = windows.at(-1)!
  primary.webContents.emit('did-start-navigation', { url: 'dsh-app://app/settings#pet', isSameDocument: true, isMainFrame: true },
    'dsh-app://app/settings#pet', false, true)
  primary.webContents.emit('did-start-navigation', { url: 'https://example.invalid/frame', isSameDocument: false, isMainFrame: false })
  expect(pet.destroyed).toBe(false)
  await expect(invoke(PET_IPC.notice, primary, { ownerToken: token, petId: 'alpha', generation: 1, text: '仍可使用' })).resolves.toBeUndefined()

  primary.webContents.emit('did-start-navigation', { url, isSameDocument: false, isMainFrame: true })
  expect(pet.destroyed).toBe(true)
  await expect(claimOwner(null)).rejects.toThrow(/navigation/u)
})

it.each(['did-fail-load', 'did-stop-loading'])('lets the primary claim again after %s', async (eventName) => {
  install()
  await claimOwner(null)
  primary.webContents.emit('did-start-navigation', { url: 'dsh-app://app/settings', isSameDocument: false, isMainFrame: true })
  primary.webContents.emit(eventName, {}, -2, 'ERR_FAILED', 'dsh-app://app/settings', true)
  await expect(claimOwner(null)).resolves.toEqual(expect.any(String))
})

it('forwards automatic whispers only from the current owner and generation', async () => {
  install()
  const token = await claimOwner(null)
  await invoke(PET_IPC.open, primary, { ownerToken: token, petId: 'alpha', generation: 1 })
  const pet = windows.at(-1)!
  const ready = await invoke(PET_IPC.rendererReady, pet) as { identity: { petId: string; ownerEpoch: string } }
  const whisper = { state: 'result', requestId: 'auto-1', automatic: true, expiresAt: Date.now() + 5000 }
  const notice = { ownerToken: token, petId: 'alpha', generation: 1, text: '自动碎碎念', whisper }
  await invoke(PET_IPC.notice, primary, notice)
  expect(pet.webContents.send).toHaveBeenCalledWith(PET_IPC.message,
    { type: 'notice', generation: 1, text: notice.text, whisper, identity: ready.identity })
  await expect(invoke(PET_IPC.notice, primary, { ...notice, generation: 2 })).rejects.toThrow()
  await expect(invoke(PET_IPC.notice, primary, { ...notice, ownerToken: 'old-token' })).rejects.toThrow()
  await expect(invoke(PET_IPC.notice, primary, { ...notice, whisper: { ...whisper, automatic: false } })).rejects.toThrow()
  await expect(invoke(PET_IPC.notice, primary, { ...notice, whisper: { state: 'failed', requestId: 'auto-1', automatic: true } })).rejects.toThrow()
})

it('multi-pet keeps two windows, generations, events and movement independent', async () => {
  install()
  const alpha = await openedNamed('alpha', 7)
  const beta = await openedNamed('beta', 1)
  expect(windows).toHaveLength(2)
  expect(alpha.destroyed).toBe(false)
  expect(beta.destroyed).toBe(false)
  expect(primary.webContents.send).toHaveBeenCalledWith(PET_IPC.event, { type: 'ready', petId: 'alpha', generation: 7 })
  expect(primary.webContents.send).toHaveBeenCalledWith(PET_IPC.event, { type: 'ready', petId: 'beta', generation: 1 })
  alpha.webContents.send.mockClear()
  beta.webContents.send.mockClear()
  await invoke(PET_IPC.notice, primary, { petId: 'beta', generation: 1, text: '给 B 的消息' })
  expect(beta.webContents.send).toHaveBeenCalledWith(PET_IPC.message, { type: 'notice', generation: 1, text: '给 B 的消息' })
  expect(alpha.webContents.send).not.toHaveBeenCalled()
  await invoke(PET_IPC.rendererMove, alpha, { generation: 7, bounds: { x: 420, y: 250, width: 320, height: 320 } })
  expect(primary.webContents.send).toHaveBeenCalledWith(PET_IPC.event, {
    type: 'placement', petId: 'alpha', generation: 7, bounds: { x: 420, y: 250, width: 320, height: 320 },
  })
  expect(beta.destroyed).toBe(false)
})

it('multi-pet binds commands and reports to the actual window and pet identity', async () => {
  install()
  const alpha = await openedNamed('alpha')
  const beta = await openedNamed('beta')
  await preparedNamed(alpha, 'alpha')
  await preparedNamed(beta, 'beta')
  const alphaIdentity = { ...identity(), petId: 'alpha' }
  const betaIdentity = { ...identity(), petId: 'beta' }
  await expect(invoke(PET_IPC.command, primary, { ...command(), petId: 'beta', identity: alphaIdentity })).rejects.toThrow(/pet|identity/u)
  await invoke(PET_IPC.command, primary, { ...command(), petId: 'alpha', identity: alphaIdentity })
  await invoke(PET_IPC.command, primary, { ...command(), petId: 'beta', identity: betaIdentity })
  await expect(invoke(PET_IPC.rendererReport, alpha, { type: 'receipt', generation: 1, report: { ...betaIdentity, status: 'playing' } })).rejects.toThrow(/identity/u)
  await expect(invoke(PET_IPC.rendererReport, alpha, { type: 'stop-request', generation: 1, petId: 'beta' })).rejects.toThrow()
  await expect(invoke(PET_IPC.rendererReady, alpha, undefined, beta.webContents.mainFrame)).rejects.toThrow(/sender|frame/u)
  await invoke(PET_IPC.rendererReport, beta, { type: 'receipt', generation: 1, report: { ...betaIdentity, status: 'playing' } })
  expect(primary.webContents.send).toHaveBeenCalledWith(PET_IPC.event, {
    type: 'receipt', petId: 'beta', generation: 1, report: { ...betaIdentity, status: 'playing' },
  })
})

it('multi-pet refuses unnamed primary operations instead of choosing a window', async () => {
  install()
  const alpha = await openedNamed('alpha')
  const beta = await openedNamed('beta')
  for (const [channel, payload] of [
    [PET_IPC.open, { generation: 2 }], [PET_IPC.hide, undefined], [PET_IPC.present, appearance()],
    [PET_IPC.activate, { generation: 1, requestId: 'prepare-1', appearanceRevision: 1 }],
    [PET_IPC.discard, { generation: 1, requestId: 'prepare-1', appearanceRevision: 1 }],
    [PET_IPC.command, command()], [PET_IPC.notice, { generation: 1, text: '消息' }],
  ] as const) await expect(invoke(channel, primary, payload)).rejects.toThrow(/petId|multiple|ambig/iu)
  expect(alpha.destroyed).toBe(false)
  expect(beta.destroyed).toBe(false)
})

it('multi-pet does not redirect the legacy default operation to a different lone pet', async () => {
  install()
  const alpha = await openedNamed('alpha')
  await invoke(PET_IPC.hide, primary)
  expect(alpha.destroyed).toBe(false)
  await expect(invoke(PET_IPC.notice, primary, { generation: 1, text: '消息' })).rejects.toThrow(/closed|missing/iu)
})

it('multi-pet adds the legacy pet identity once a second window exists', async () => {
  install()
  const legacy = await opened()
  await openedNamed('beta')
  primary.webContents.send.mockClear()
  await invoke(PET_IPC.rendererReport, legacy, { type: 'stop-request', generation: 1 })
  expect(primary.webContents.send).toHaveBeenCalledWith(PET_IPC.event, { type: 'stop-request', petId: 'avenlo-pet', generation: 1 })
  await invoke(PET_IPC.hide, primary, 'beta')
  primary.webContents.send.mockClear()
  await invoke(PET_IPC.rendererReport, legacy, { type: 'stop-request', generation: 1 })
  expect(primary.webContents.send).toHaveBeenCalledWith(PET_IPC.event, { type: 'stop-request', petId: 'avenlo-pet', generation: 1 })
})

it('multi-pet closes one waiting lease without affecting another or its successor', async () => {
  install()
  await invoke(PET_IPC.open, primary, { petId: 'alpha', generation: 1 })
  const old = windows.at(-1)!
  await invoke(PET_IPC.open, primary, { petId: 'beta', generation: 1 })
  const beta = windows.at(-1)!
  const waitingAlpha = invoke(PET_IPC.present, primary, { ...appearance(), petId: 'alpha' })
  const alphaRejected = expect(waitingAlpha).rejects.toThrow(/closed/u)
  const waitingBeta = invoke(PET_IPC.present, primary, { ...appearance(), petId: 'beta' })
  await flush()
  await invoke(PET_IPC.hide, primary, 'alpha')
  await alphaRejected
  expect(beta.destroyed).toBe(false)
  beta.resolveLoad()
  await invoke(PET_IPC.rendererReady, beta)
  await waitingBeta
  expect(beta.webContents.send).toHaveBeenCalledWith(PET_IPC.message, { type: 'appearance', appearance: appearance() })
  const successor = await openedNamed('alpha', 2)
  old.rejectLoad(new Error('late load failure'))
  old.webContents.emit('render-process-gone')
  await flush()
  expect(successor.destroyed).toBe(false)
  expect(beta.destroyed).toBe(false)
  await expect(invoke(PET_IPC.rendererReady, old)).rejects.toThrow(/sender|window/u)
})

it('multi-pet disposes every owned window and waiter when the primary closes', async () => {
  install()
  const alpha = await openedNamed('alpha')
  await invoke(PET_IPC.open, primary, { petId: 'beta', generation: 1 })
  const beta = windows.at(-1)!
  const waiting = invoke(PET_IPC.present, primary, { ...appearance(), petId: 'beta' })
  const rejected = expect(waiting).rejects.toThrow(/closed/u)
  await flush()
  primary.destroy()
  await rejected
  expect(alpha.destroyed).toBe(true)
  expect(beta.destroyed).toBe(true)
})

it.each(['owner renderer failure', 'broker disposal'] as const)(
  'multi-pet releases every lease during %s even if owner event delivery throws',
  async (mode) => {
    const broker = install()
    const alpha = await openedNamed('alpha')
    const beta = await openedNamed('beta')
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    primary.webContents.send.mockImplementation(() => { throw new Error('owner IPC unavailable') })
    let failure: unknown
    try {
      if (mode === 'owner renderer failure') primary.webContents.emit('render-process-gone')
      else broker.dispose()
    } catch (error) { failure = error }
    const closed = [alpha.destroyed, beta.destroyed]
    primary.webContents.send.mockReset()
    for (const window of windows) if (!window.destroyed) window.destroy()
    expect(failure).toBeUndefined()
    expect(closed).toEqual([true, true])
  },
)

it('multi-pet sends display changes to each active renderer', async () => {
  install()
  const alpha = await openedNamed('alpha')
  const beta = await openedNamed('beta')
  const callback = ipc.displayOn.mock.calls.find(([name]) => name === 'display-metrics-changed')?.[1]
  if (callback === undefined) throw new Error('missing display listener')
  alpha.webContents.send.mockClear()
  beta.webContents.send.mockClear()
  callback()
  expect(alpha.webContents.send).toHaveBeenCalledWith(PET_IPC.message, expect.objectContaining({ type: 'displays' }))
  expect(beta.webContents.send).toHaveBeenCalledWith(PET_IPC.message, expect.objectContaining({ type: 'displays' }))
})

it('continues delivering display changes when one renderer is closing', async () => {
  install()
  const alpha = await openedNamed('alpha')
  const beta = await openedNamed('beta')
  const callback = ipc.displayOn.mock.calls.find(([name]) => name === 'display-metrics-changed')?.[1]
  if (callback === undefined) throw new Error('missing display listener')
  alpha.webContents.send.mockImplementation(() => { throw new Error('renderer closing') })
  beta.webContents.send.mockClear()
  expect(() => { callback() }).not.toThrow()
  expect(beta.webContents.send).toHaveBeenCalledWith(PET_IPC.message, expect.objectContaining({ type: 'layout' }))
})

it('installs only its finite privileged and renderer operations and removes each on disposal', () => {
  const broker = install()
  expect([...handlers.keys()].sort()).toEqual([PET_IPC.claimOwner, PET_IPC.open,
    PET_IPC.hide,
    PET_IPC.preview, PET_IPC.present, PET_IPC.presentBegin, PET_IPC.presentAsset, PET_IPC.presentFinish, PET_IPC.presentAbort,
    PET_IPC.activate,
    PET_IPC.discard,
    PET_IPC.command,
    PET_IPC.notice,
    PET_IPC.reminderAttention,
    PET_IPC.setVoiceHotkey,
    PET_IPC.focusMainWindow,
    PET_IPC.rendererReady,
    PET_IPC.rendererReport,
    PET_IPC.rendererInput,
    PET_IPC.rendererMove].sort())
  broker.dispose()
  broker.dispose()
  expect(handlers.size).toBe(0)
  expect(ipc.removeHandler).toHaveBeenCalledTimes(20)
})

it('requires the actual primary main frame for every privileged operation', async () => {
  install()
  const impostor = new Window()
  impostor.webContents.mainFrame.url = 'dsh-app://app/'
  for (const channel of [PET_IPC.claimOwner, PET_IPC.open, PET_IPC.hide, PET_IPC.preview, PET_IPC.present, PET_IPC.activate,
    PET_IPC.discard, PET_IPC.command, PET_IPC.notice, PET_IPC.reminderAttention]) {
    await expect(invoke(channel, impostor, { generation: 1 })).rejects.toThrow(/sender|renderer/u)
    await expect(invoke(channel, primary, { generation: 1 }, { url: 'dsh-app://app/' })).rejects.toThrow(/frame|sender/u)
  }
  primary.webContents.mainFrame.url = 'https://example.test/'
  await expect(invoke(PET_IPC.open, primary, { generation: 1 })).rejects.toThrow()
  expect(windows).toHaveLength(0)
})

it('only forwards bounded current-generation plain-text notices from the owning primary', async () => {
  install()
  const window = await opened()
  await invoke(PET_IPC.notice, primary, { generation: 1, text: '请先选择所属会话。' })
  expect(window.webContents.send).toHaveBeenCalledWith(PET_IPC.message, { type: 'notice', generation: 1, text: '请先选择所属会话。' })
  await expect(invoke(PET_IPC.notice, window, { generation: 1, text: '错误来源' })).rejects.toThrow()
  await expect(invoke(PET_IPC.notice, primary, { generation: 2, text: '旧请求' })).rejects.toThrow()
  await expect(invoke(PET_IPC.notice, primary, { generation: 1, text: 'x'.repeat(257) })).rejects.toThrow()
})

it('pet broker validates and forwards structured mute state to the target renderer', async () => {
  install()
  const window = await openedNamed('alpha')
  await invoke(PET_IPC.notice, primary, { petId: 'alpha', generation: 1, text: '通话已静音', call: 'connected', muted: true })
  expect(window.webContents.send).toHaveBeenCalledWith(PET_IPC.message, { type: 'notice', generation: 1, text: '通话已静音', call: 'connected', muted: true })
  await expect(invoke(PET_IPC.notice, primary, { petId: 'alpha', generation: 1, text: '坏数据', call: 'connected', muted: 'yes' })).rejects.toThrow(/mute|boolean/u)
  await expect(invoke(PET_IPC.notice, primary, { petId: 'alpha', generation: 2, text: '旧代', call: 'connected', muted: false })).rejects.toThrow(/generation/u)
})

it('forwards an unconfirmed chat notice with its identity', async () => {
  install()
  const alpha = await openedNamed('alpha')
  await invoke(PET_IPC.notice, primary, { petId: 'alpha', generation: 1, text: '未确认', chat: 'unconfirmed', requestId: 'req', attemptId: 'attempt' })
  expect(alpha.webContents.send).toHaveBeenCalledWith(PET_IPC.message,
    { type: 'notice', generation: 1, text: '未确认', chat: 'unconfirmed', requestId: 'req', attemptId: 'attempt' })
})

it('forwards chat request identity only to its target pet', async () => {
  install()
  const alpha = await openedNamed('alpha')
  const beta = await openedNamed('beta')
  await invoke(PET_IPC.notice, primary, { petId: 'alpha', generation: 1, text: '失败', chat: 'failed', requestId: 'req-a', attemptId: 'attempt-a' })
  expect(alpha.webContents.send).toHaveBeenCalledWith(PET_IPC.message,
    { type: 'notice', generation: 1, text: '失败', chat: 'failed', requestId: 'req-a', attemptId: 'attempt-a' })
  expect(beta.webContents.send).not.toHaveBeenCalledWith(PET_IPC.message,
    expect.objectContaining({ chat: 'failed', requestId: 'req-a', attemptId: 'attempt-a' }))
  await expect(invoke(PET_IPC.notice, primary, { petId: 'alpha', generation: 1, text: '失败', chat: 'failed' })).rejects.toThrow(/identity/u)
  await expect(invoke(PET_IPC.notice, primary, { petId: 'alpha', generation: 1, text: '错误', requestId: 'req-a' })).rejects.toThrow(/identity/u)
})

it('can prepare a first candidate without showing a disabled pet window', async () => {
  install()
  await invoke(PET_IPC.open, primary, { generation: 1, visible: false })
  const window = windows.at(-1)!
  window.resolveLoad()
  await invoke(PET_IPC.rendererReady, window)
  await flush()
  expect(window.showInactive).not.toHaveBeenCalled()
  expect(window.visible).toBe(false)
  await prepared(window)
  expect(window.visible).toBe(false)
  await invoke(PET_IPC.open, primary, { generation: 1, visible: true })
  expect(window.showInactive).toHaveBeenCalledTimes(1)
})

it('reaffirms a live same-generation channel when a discarded candidate needs a fresh resume', async () => {
  install()
  const window = await opened()
  primary.webContents.send.mockClear()
  await invoke(PET_IPC.open, primary, { generation: 1 })
  expect(windows).toHaveLength(1)
  expect(primary.webContents.send).toHaveBeenCalledWith(PET_IPC.event, { type: 'ready', generation: 1 })
  expect(window.destroyed).toBe(false)
})

it('keeps a prepared candidate inactive until the owner activates and the renderer confirms it', async () => {
  install()
  const window = await opened()
  await invoke(PET_IPC.present, primary, appearance())
  const receipt = { type: 'prepared', generation: 1, requestId: 'prepare-1', appearanceRevision: 1, ok: true }
  await invoke(PET_IPC.rendererReport, window, receipt)
  await expect(invoke(PET_IPC.command, primary, command())).rejects.toThrow(/prepared/u)
  await expect(invoke(PET_IPC.rendererReport,
    window,
    { type: 'activated',
      generation: 1,
      requestId: 'prepare-1',
      appearanceRevision: 1 })).rejects.toThrow()
  await invoke(PET_IPC.activate, primary, { generation: 1, requestId: 'prepare-1', appearanceRevision: 1 })
  await expect(invoke(PET_IPC.command, primary, command())).rejects.toThrow(/prepared/u)
  await invoke(PET_IPC.rendererReport, window, { type: 'activated', generation: 1, requestId: 'prepare-1', appearanceRevision: 1 })
  await invoke(PET_IPC.command, primary, command())
  expect(window.webContents.send).toHaveBeenCalledWith(PET_IPC.message, { type: 'command', command: command() })
})

it('admits only a verified installed idle preview and does not grant command authority', async () => {
  install()
  const window = await opened()
  const full = { ...appearance(), requestId: 'resume:1' }
  const preview = { ...full, assets: [full.assets[0]!], catalog: { ...full.catalog, actions: [full.catalog.actions[0]!] } }
  await expect(invoke('dsh:pet:preview', primary, { ...preview, requestId: 'candidate' })).rejects.toThrow()
  await expect(invoke('dsh:pet:preview', primary, full)).rejects.toThrow()
  await expect(invoke('dsh:pet:preview', primary, { ...preview, assets: [{ ...preview.assets[0]!, digest: 'a'.repeat(64) }] })).rejects.toThrow()
  await expect(invoke('dsh:pet:preview', window, preview)).rejects.toThrow()
  await invoke('dsh:pet:preview', primary, preview)
  expect(window.webContents.send).toHaveBeenCalledWith(PET_IPC.message, {
    type: 'appearance-preview',
    appearance: { ...preview, generation: 1, requestId: 'resume:1' },
  })
  await expect(invoke(PET_IPC.command, primary, command())).rejects.toThrow(/prepared/u)
  await expect(invoke(PET_IPC.activate, primary, { generation: 1, requestId: 'resume:1', appearanceRevision: 1 })).rejects.toThrow()
})

it('discards only the matching candidate while preserving the previous activated shape', async () => {
  install()
  const window = await opened()
  await prepared(window)
  await invoke(PET_IPC.present, primary, appearance(1, 2))
  await invoke(PET_IPC.rendererReport, window, { type: 'prepared', generation: 1, requestId: 'prepare-2', appearanceRevision: 2, ok: true })
  await expect(invoke(PET_IPC.discard, primary, { generation: 1, requestId: 'prepare-1', appearanceRevision: 1 })).rejects.toThrow()
  await invoke(PET_IPC.discard, primary, { generation: 1, requestId: 'prepare-2', appearanceRevision: 2 })
  await invoke(PET_IPC.command, primary, command())
  expect(window.webContents.send).toHaveBeenCalledWith(PET_IPC.message,
    { type: 'discard',
      generation: 1,
      requestId: 'prepare-2',
      appearanceRevision: 2 })
})

it.each(['render-process-gone',
  'preload-error'])('releases a dead renderer lease after %s and ignores late callbacks',
  async (eventName) => {
    install()
    const window = await opened()
    await prepared(window)
    window.webContents.emit(eventName, {}, { reason: 'crashed' })
    expect(window.destroyed).toBe(true)
    expect(primary.webContents.send).toHaveBeenCalledWith(PET_IPC.event, { type: 'closed', generation: 1 })
    const next = await opened(2)
    window.webContents.emit(eventName)
    expect(next.destroyed).toBe(false)
    dispose?.()
    expect(window.webContents.listenerCount(eventName)).toBe(0)
  })

it('opens a fixed pet document and reuses its physical window with a new business generation', async () => {
  install()
  const window = await opened()
  expect(window.loadURL).toHaveBeenCalledWith('dsh-app://pet/index.html')
  expect(await invoke(PET_IPC.open, primary, { generation: 2 })).toEqual({ generation: 2 })
  expect(windows).toHaveLength(1)
  expect(window.webContents.send).toHaveBeenCalledWith(PET_IPC.message,
    { type: 'init', generation: 2, layout: { bounds: { x: 1600, y: 760, width: 320, height: 320 }, viewport: window.bounds } })
  await expect(invoke(PET_IPC.open, primary, { generation: 1 })).rejects.toThrow(/generation/u)
})

it('waits for dedicated renderer readiness before delivering a prepared candidate', async () => {
  install()
  await invoke(PET_IPC.open, primary, { generation: 1 })
  const window = windows[0]!
  window.resolveLoad()
  const presenting = invoke(PET_IPC.present, primary, appearance())
  await flush()
  expect(window.webContents.send.mock.calls.some(([, message]) => message.type === 'appearance')).toBe(false)
  await invoke(PET_IPC.rendererReady, window)
  await presenting
  expect(window.webContents.send).toHaveBeenCalledWith(PET_IPC.message, { type: 'appearance', appearance: appearance() })
  await expect(invoke(PET_IPC.command, primary, command())).rejects.toThrow(/prepared|appearance/u)
})

it.each(['timeout',
  'close',
  'dispose',
  'load-failure',
  'new-generation'])('settles pending readiness on %s without leaking timers',
  async (mode) => {
    const broker = install()
    await invoke(PET_IPC.open, primary, { generation: 1 })
    const window = windows[0]!
    const presenting = invoke(PET_IPC.present, primary, appearance())
    const rejection = expect(presenting).rejects.toThrow()
    await flush()
    if (mode === 'timeout') vi.advanceTimersByTime(101)
    if (mode === 'close') window.destroy()
    if (mode === 'dispose') broker.dispose()
    if (mode === 'load-failure') window.rejectLoad(new Error('synthetic load failure'))
    if (mode === 'new-generation') await invoke(PET_IPC.open, primary, { generation: 2 })
    await rejection
    // 桌宠窗口自带指针兜底；随窗口释放后不得留下任何定时器。
    dispose?.()
    expect(vi.getTimerCount()).toBe(0)
  })

it('rejects noncanonical base64, digest mismatch, oversized assets, URLs and missing idle', async () => {
  install()
  await opened()
  for (const changes of [{ dataBase64: 'https://example.test/x' },
    { digest: '0'.repeat(64) },
    { mime: 'text/html' },
    { dataBase64: Buffer.alloc(1025).toString('base64') },
    { name: '../idle' },
    { role: 'action' }]) {
    await expect(invoke(PET_IPC.present, primary, { ...appearance(), assets: [{ ...asset(), ...changes }] })).rejects.toThrow()
  }
})

it('requires exact pending preparation identity and retains a usable old form on preparation failure', async () => {
  install()
  const window = await opened()
  await prepared(window)
  await invoke(PET_IPC.present, primary, appearance(1, 2))
  await expect(invoke(PET_IPC.rendererReport,
    window,
    { type: 'prepared',
      generation: 1,
      requestId: 'wrong',
      appearanceRevision: 2,
      ok: true })).rejects.toThrow()
  await invoke(PET_IPC.rendererReport,
    window,
    { type: 'prepared',
      generation: 1,
      requestId: 'prepare-2',
      appearanceRevision: 2,
      ok: false,
      reason: 'decode-error' })
  await invoke(PET_IPC.command, primary, command())
  expect(window.webContents.send).toHaveBeenCalledWith(PET_IPC.message, { type: 'command', command: command() })
})

it('maps receipts to accepted Host identities and refuses invented Sessions or stale revisions', async () => {
  install()
  const window = await opened()
  await prepared(window)
  await invoke(PET_IPC.command, primary, command())
  const report = { ...identity(), status: 'playing' }
  await expect(invoke(PET_IPC.rendererReport,
    window,
    { type: 'receipt',
      generation: 1,
      report: { ...report,
        sessionId: 'another-session' } })).rejects.toThrow(/identity/u)
  await invoke(PET_IPC.rendererReport, window, { type: 'receipt', generation: 1, report })
  expect(primary.webContents.send).toHaveBeenCalledWith(PET_IPC.event, { type: 'receipt', generation: 1, report })
  await expect(invoke(PET_IPC.command, primary, command(1, 2))).rejects.toThrow(/appearance/u)
  await invoke(PET_IPC.command, primary, { kind: 'stop', generation: 1, commandId: 'unknown' })
  expect(window.webContents.send).not.toHaveBeenCalledWith(PET_IPC.message,
    { type: 'command', command: { kind: 'stop', generation: 1, commandId: 'unknown' } })
})

it('rejects old-window, subframe, wrong-origin and old-generation renderer messages', async () => {
  install()
  const window = await opened()
  await invoke(PET_IPC.hide, primary)
  const next = await opened(2)
  await expect(invoke(PET_IPC.rendererReady, window)).rejects.toThrow(/sender|window/u)
  await expect(invoke(PET_IPC.rendererReady, next, undefined, { url: 'dsh-app://pet/index.html' })).rejects.toThrow(/frame|sender/u)
  await expect(invoke(PET_IPC.rendererReport, next, { type: 'stop-request', generation: 1 })).rejects.toThrow(/generation/u)
  next.webContents.mainFrame.url = 'dsh-app://pet/other.html'
  await expect(invoke(PET_IPC.rendererReady, next)).rejects.toThrow(/sender|document/u)
})

it('validates input flags, clamps movement through the window owner and forwards bounded user intent', async () => {
  install()
  const window = await opened()
  await invoke(PET_IPC.rendererInput, window, { generation: 1, state: { interactive: true, dragging: false, menuOpen: false } })
  expect(window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })
  await expect(invoke(PET_IPC.rendererInput,
    window,
    { generation: 1,
      state: { interactive: 'yes',
        dragging: false,
        menuOpen: false } })).rejects.toThrow()
  await expect(invoke(PET_IPC.rendererInput,
    window,
    { generation: 0,
      state: { interactive: true,
        dragging: false,
        menuOpen: false } })).rejects.toThrow(/generation/u)
  await invoke(PET_IPC.rendererMove, window, { generation: 1, bounds: { x: 9999, y: -9999, width: 320, height: 320 } })
  expect(primary.webContents.send).toHaveBeenCalledWith(PET_IPC.event,
    { type: 'placement',
      generation: 1,
      bounds: { x: 9999,
        y: -9999,
        width: 320,
        height: 320 } })
  // 多屏包络：副屏（x=-1280）内的移动不再被主屏边界夹回。
  await invoke(PET_IPC.rendererMove, window, { generation: 1, bounds: { x: -900, y: 200, width: 320, height: 320 } })
  expect(primary.webContents.send).toHaveBeenLastCalledWith(PET_IPC.event,
    { type: 'placement',
      generation: 1,
      bounds: { x: -900,
        y: 200,
        width: 320,
        height: 320 } })
  await invoke(PET_IPC.rendererReport, window, { type: 'input-request', generation: 1, text: '你好', requestId: 'u1', attemptId: 'attempt-u1' })
  await expect(invoke(PET_IPC.rendererReport,
    window,
    { type: 'input-request',
      generation: 1,
      text: 'x'.repeat(4097),
      requestId: 'u2' })).rejects.toThrow()
})

it('applies transient menu geometry without persisting it as the pet placement', async () => {
  install()
  const window = await opened()
  primary.webContents.send.mockClear()
  await invoke(PET_IPC.rendererMove, window, { generation: 1, transient: true, bounds: { x: 50, y: 60, width: 900, height: 452 } })
  expect(window.webContents.send).not.toHaveBeenCalledWith(PET_IPC.message, expect.objectContaining({ type: 'layout' }))
  expect(window.bounds.width).toBeGreaterThan(900)
  expect(primary.webContents.send).not.toHaveBeenCalledWith(PET_IPC.event, expect.objectContaining({ type: 'placement' }))
  await invoke(PET_IPC.rendererMove, window, { generation: 1, transient: false, bounds: { x: 10, y: 20, width: 320, height: 320 } })
  expect(primary.webContents.send).toHaveBeenCalledWith(PET_IPC.event, expect.objectContaining({ type: 'placement', bounds: { x: 10, y: 20, width: 320, height: 320 } }))
})

it('gives the renderer the logical anchor and actual content viewport when ready and initialized', async () => {
  install()
  const anchor = { x: 400, y: 300, width: 240, height: 200 }
  await invoke(PET_IPC.open, primary, { generation: 1, bounds: anchor })
  const window = windows[0]!
  window.resolveLoad()
  await flush()
  expect(await invoke(PET_IPC.rendererReady, window)).toEqual({ generation: 1, layout: { bounds: anchor, viewport: window.bounds } })
  expect(window.bounds.width).toBeGreaterThan(anchor.width)
  expect(window.bounds.height).toBeGreaterThan(anchor.height)
  expect(window.webContents.send).toHaveBeenCalledWith(PET_IPC.message,
    { type: 'init', generation: 1, layout: { bounds: anchor, viewport: window.bounds } })
})

it('updates layout without resetting the generation and persists logical dimensions after renderer movement', async () => {
  install()
  const window = await opened()
  const resized = { x: 500, y: 400, width: 240, height: 210 }
  window.webContents.send.mockClear()
  await invoke(PET_IPC.open, primary, { generation: 1, bounds: resized })
  expect(window.webContents.send).toHaveBeenCalledWith(PET_IPC.message,
    { type: 'layout', generation: 1, layout: { bounds: resized, viewport: window.bounds } })
  expect(window.webContents.send).not.toHaveBeenCalledWith(PET_IPC.message, expect.objectContaining({ type: 'init' }))
  primary.webContents.send.mockClear()
  await invoke(PET_IPC.rendererMove, window, { generation: 1, bounds: { x: 720, y: 330, width: 900, height: 800 } })
  expect(primary.webContents.send).toHaveBeenLastCalledWith(PET_IPC.event,
    { type: 'placement', generation: 1, bounds: { x: 720, y: 330, width: 240, height: 210 } })
})

it('fits changed configuration to the display work area before sending its layout', async () => {
  install()
  const window = await opened()
  window.webContents.send.mockClear()
  await invoke(PET_IPC.open, primary, { generation: 1, bounds: { x: 100, y: 200, width: 1000, height: 1800 } })
  expect(window.webContents.send).toHaveBeenCalledWith(PET_IPC.message,
    { type: 'layout', generation: 1, layout: { bounds: { x: 100, y: 0, width: 1000, height: 1080 }, viewport: window.bounds } })
})

it('applies a new generation’s dimensions before sending its initialization', async () => {
  install()
  const window = await opened()
  window.webContents.send.mockClear()
  const next = { x: 800, y: 350, width: 180, height: 220 }
  await invoke(PET_IPC.open, primary, { generation: 2, bounds: next })
  expect(window.webContents.send).toHaveBeenCalledWith(PET_IPC.message,
    { type: 'init', generation: 2, layout: { bounds: next, viewport: window.bounds } })
  expect(await invoke(PET_IPC.rendererReady, window)).toEqual({ generation: 2, layout: { bounds: next, viewport: window.bounds } })
  await invoke(PET_IPC.rendererMove, window, { generation: 2, bounds: { x: 900, y: 360, width: 999, height: 999 } })
  expect(primary.webContents.send).toHaveBeenLastCalledWith(PET_IPC.event,
    { type: 'placement', generation: 2, bounds: { x: 900, y: 360, width: 180, height: 220 } })
})

it('restores the last normal anchor for a new generation when no bounds are supplied', async () => {
  install()
  const window = await opened()
  const normal = { x: 500, y: 350, width: 240, height: 210 }
  await invoke(PET_IPC.open, primary, { generation: 1, bounds: normal })
  await invoke(PET_IPC.rendererMove, window,
    { generation: 1, transient: true, bounds: { x: 50, y: 60, width: 900, height: 452 } })
  window.webContents.send.mockClear()
  await invoke(PET_IPC.open, primary, { generation: 2 })
  expect(window.webContents.send).toHaveBeenCalledWith(PET_IPC.message,
    { type: 'init', generation: 2, layout: { bounds: normal, viewport: window.bounds } })
  await invoke(PET_IPC.rendererMove, window, { generation: 2, bounds: { x: 700, y: 400, width: 900, height: 452 } })
  expect(primary.webContents.send).toHaveBeenLastCalledWith(PET_IPC.event,
    { type: 'placement', generation: 2, bounds: { x: 700, y: 400, width: 240, height: 210 } })
})

it('accepts bounded fractional input rectangles and rejects malformed or stale reports', async () => {
  install()
  const window = await opened()
  const base = { interactive: true, dragging: false, menuOpen: true }
  const body = { x: 12.5, y: 20.25, width: 100.5, height: 80.75 }
  const nonPlainBody: unknown = Object.assign(Object.create({}), body)
  const rect = { x: 150.25, y: 40.5, width: 50.5, height: 20.5 }
  const gap = { x: 113, y: 50.25, width: 37.25, height: 6.5 }
  await expect(invoke(PET_IPC.rendererInput, window,
    { generation: 1, state: { ...base, body, rects: [rect], overlayRects: [gap] } })).resolves.toBeUndefined()
  const invalidStates = [
    { ...base, rects: Array.from({ length: 65 }, () => rect) },
    { ...base, rects: [{ ...rect, width: 0 }] },
    { ...base, rects: [{ ...rect, x: Number.NaN }] },
    { ...base, body: { ...body, height: -1 } },
    { ...base, body: nonPlainBody },
    { ...base, rects: 'invalid' },
    { ...base, overlayRects: Array.from({ length: 65 }, () => gap) },
    { ...base, overlayRects: [{ ...gap, height: 0 }] },
    { ...base, overlayRects: [{ ...gap, y: Infinity }] },
    { ...base, overlayRects: [Object.assign(Object.create({}), gap)] },
  ]
  for (const state of invalidStates) {
    await expect(invoke(PET_IPC.rendererInput, window, { generation: 1, state })).rejects.toThrow()
  }
  await expect(invoke(PET_IPC.rendererInput, window,
    { generation: 2, state: { ...base, body, rects: [rect] } })).rejects.toThrow(/generation/u)
})

it('assembles an appearance from identity-bound asset messages before preparing it', async () => {
  install()
  const win = await opened()
  const full = appearance()
  const { assets, ...header } = full
  await invoke('dsh:pet:present-begin', primary, header)
  await invoke('dsh:pet:present-asset', primary, { generation: 1, requestId: full.requestId, appearanceRevision: 1, asset: assets[0] })
  await expect(invoke('dsh:pet:present-finish', primary, { generation: 1, requestId: full.requestId, appearanceRevision: 1 })).rejects.toThrow()
  await invoke('dsh:pet:present-asset', primary, { generation: 1, requestId: full.requestId, appearanceRevision: 1, asset: assets[1] })
  const finishing = invoke('dsh:pet:present-finish', primary, { generation: 1, requestId: full.requestId, appearanceRevision: 1 })
  await flush()
  expect(win.webContents.send.mock.calls.filter(([, message]) => message.type === 'appearance-asset')).toHaveLength(1)
  await expect(invoke(PET_IPC.rendererReport, win, { type: 'prepared', generation: 1, requestId: full.requestId, appearanceRevision: 1, ok: true })).rejects.toThrow()
  await invoke(PET_IPC.rendererReport, win, { type: 'asset-ack', generation: 1, requestId: full.requestId, appearanceRevision: 1, name: 'idle' })
  await expect(invoke(PET_IPC.rendererReport, win, { type: 'asset-ack', generation: 1, requestId: full.requestId, appearanceRevision: 1, name: 'idle' })).rejects.toThrow()
  await expect(invoke(PET_IPC.rendererReport, win, { type: 'prepared', generation: 1, requestId: full.requestId, appearanceRevision: 1, ok: true })).rejects.toThrow()
  await flush()
  expect(win.webContents.send.mock.calls.filter(([, message]) => message.type === 'appearance-asset')).toHaveLength(2)
  await invoke(PET_IPC.rendererReport, win, { type: 'asset-ack', generation: 1, requestId: full.requestId, appearanceRevision: 1, name: 'wave' })
  await finishing
  expect(win.webContents.send).toHaveBeenCalledWith(PET_IPC.message, expect.objectContaining({ type: 'appearance-begin' }))
  expect(win.webContents.send).toHaveBeenCalledWith(PET_IPC.message, expect.objectContaining({ type: 'appearance-asset' }))
  expect(win.webContents.send).toHaveBeenCalledWith(PET_IPC.message, expect.objectContaining({ type: 'appearance-finish' }))
  const receipt = { type: 'prepared', generation: 1, requestId: full.requestId, appearanceRevision: 1, ok: true }
  await invoke(PET_IPC.rendererReport, win, receipt)
  await expect(invoke(PET_IPC.rendererReport, win, receipt)).rejects.toThrow()
})

it('rejects mismatched acknowledgement and times out a stalled renderer without replacing the active appearance', async () => {
  install()
  const win = await opened()
  await prepared(win)
  const full = appearance(1, 2)
  const { assets, ...header } = full
  await invoke(PET_IPC.presentBegin, primary, header)
  for (const item of assets) {
    await invoke(PET_IPC.presentAsset, primary, { generation: 1, requestId: full.requestId, appearanceRevision: 2, asset: item })
  }
  const finishing = invoke(PET_IPC.presentFinish, primary, { generation: 1, requestId: full.requestId, appearanceRevision: 2 })
  const rejected = expect(finishing).rejects.toThrow(/timeout/)
  await flush()
  await expect(invoke(PET_IPC.rendererReport, win, { type: 'asset-ack', generation: 1, requestId: full.requestId, appearanceRevision: 2, name: 'wave' })).rejects.toThrow(/identity/)
  await vi.advanceTimersByTimeAsync(101)
  await rejected
  await invoke(PET_IPC.command, primary, command())
  expect(win.webContents.send).toHaveBeenCalledWith(PET_IPC.message, expect.objectContaining({ type: 'appearance-abort' }))
})

it('fails presentFinish immediately when renderer reports prepared ok=false during asset-ack wait', async () => {
  install()
  const win = await opened(1)
  const full = appearance(1, 2)
  const { assets, ...header } = full
  await invoke(PET_IPC.presentBegin, primary, header)
  for (const item of assets) {
    await invoke(PET_IPC.presentAsset, primary, { generation: 1, requestId: full.requestId, appearanceRevision: 2, asset: item })
  }
  const finishing = invoke(PET_IPC.presentFinish, primary, { generation: 1, requestId: full.requestId, appearanceRevision: 2 })
  const rejected = expect(finishing).rejects.toThrow(/asset-fetch-failed/)
  await flush()
  await invoke(PET_IPC.rendererReport, win, {
    type: 'prepared',
    generation: 1,
    requestId: full.requestId,
    appearanceRevision: 2,
    ok: false,
    reason: 'asset-fetch-failed',
  })
  await rejected
  expect(primary.webContents.send).toHaveBeenCalledWith(PET_IPC.event, {
    type: 'prepared',
    generation: 1,
    requestId: full.requestId,
    appearanceRevision: 2,
    ok: false,
    reason: 'asset-fetch-failed',
  })
})

it('rejects excess transfer size and permits abort without preparing a candidate', async () => {
  install()
  await opened()
  const full = appearance()
  const { assets, ...header } = full
  await invoke(PET_IPC.presentBegin, primary, header)
  await invoke(PET_IPC.presentAsset, primary, { generation: 1, requestId: full.requestId, appearanceRevision: 1, asset: assets[0] })
  const bytes = Buffer.alloc(1025, 1)
  await expect(invoke(PET_IPC.presentAsset, primary, { generation: 1, requestId: full.requestId, appearanceRevision: 1,
    asset: { ...assets[1], dataBase64: bytes.toString('base64'), digest: createHash('sha256').update(bytes).digest('hex') } })).rejects.toThrow(/size/)
  await invoke(PET_IPC.presentAbort, primary, { generation: 1, requestId: full.requestId, appearanceRevision: 1 })
  await invoke(PET_IPC.presentBegin, primary, header)
})

it('forwards only pending todo responses for the same owner and generation', async () => {
  install()
  const token = await claimOwner(null)
  await invoke(PET_IPC.open, primary, { ownerToken: token, petId: 'alpha', generation: 1 })
  const win = windows.at(-1)!
  await invoke(PET_IPC.rendererReport, win, { type: 'todo-request', generation: 1, requestId: 'req-1', request: { action: 'list' } })
  expect(primary.webContents.send).toHaveBeenCalledWith(PET_IPC.event, expect.objectContaining({ type: 'todo-request', requestId: 'req-1', ownerToken: token }))
  await expect(invoke(PET_IPC.notice, primary, { ownerToken: token, petId: 'alpha', generation: 1, text: '待办', todo: { requestId: 'wrong', ok: true, items: [] } })).rejects.toThrow()
  await invoke(PET_IPC.notice, primary, { ownerToken: token, petId: 'alpha', generation: 1, text: '待办', todo: { requestId: 'req-1', ok: true, items: [] } })
  const todoMatch: unknown = expect.objectContaining({ requestId: 'req-1' })
  expect(win.webContents.send).toHaveBeenCalledWith(PET_IPC.message, expect.objectContaining({ type: 'notice', todo: todoMatch }))
  await expect(invoke(PET_IPC.notice, primary, { ownerToken: token, petId: 'alpha', generation: 1, text: '待办', todo: { requestId: 'req-1', ok: true, items: [] } })).rejects.toThrow()
})


it('invalidates todo replies on cancel, generation change and owner replacement', async () => {
  install()
  const token = await claimOwner(null)
  await invoke(PET_IPC.open, primary, { ownerToken: token, petId: 'alpha', generation: 1 })
  const win = windows.at(-1)!
  const send = (requestId: string) => invoke(PET_IPC.rendererReport, win, { type: 'todo-request', generation: 1, requestId, request: { action: 'list' } })
  const reply = (requestId: string, generation = 1, ownerToken = token) => invoke(PET_IPC.notice, primary, { ownerToken, petId: 'alpha', generation, text: '待办', todo: { requestId, ok: true, items: [] } })
  await send('cancel')
  await invoke(PET_IPC.rendererReport, win, { type: 'todo-cancel', generation: 1, requestId: 'cancel' })
  await expect(reply('cancel')).rejects.toThrow()
  await expect(send('cancel')).rejects.toThrow()
  await send('old-generation')
  await invoke(PET_IPC.open, primary, { ownerToken: token, petId: 'alpha', generation: 2 })
  await expect(reply('old-generation', 2)).rejects.toThrow()
  await expect(reply('old-generation', 1)).rejects.toThrow()
  await claimOwner(token)
  await expect(reply('old-generation', 2)).rejects.toThrow()
})

it('accepts one reminder receipt from the matching live renderer and fences cancellations', async () => {
  install()
  const token = await claimOwner(null)
  await invoke(PET_IPC.open, primary, { ownerToken: token, petId: 'alpha', generation: 1, visible: true })
  const win = windows.at(-1)!
  win.showInactive()
  const show = (id: string) => invoke(PET_IPC.notice, primary, { ownerToken: token, petId: 'alpha', generation: 1, text: '提醒', reminder: { action: 'show', requestId: id, expiresAt: Date.now() + 60_000 } })
  const receipt = (id: string) => invoke(PET_IPC.rendererReport, win, { type: 'reminder-receipt', generation: 1, requestId: id, displayed: true })
  await show('one')
  expect(primary.webContents.send).not.toHaveBeenCalledWith(PET_IPC.event, expect.objectContaining({ type: 'reminder-receipt', requestId: 'one' }))
  await receipt('one')
  expect(primary.webContents.send).toHaveBeenCalledWith(PET_IPC.event, expect.objectContaining({ type: 'reminder-receipt', requestId: 'one', displayed: true, petId: 'alpha', ownerToken: token }))
  await expect(receipt('one')).rejects.toThrow()
  await expect(show('one')).rejects.toThrow()
  await show('two')
  await invoke(PET_IPC.notice, primary, { ownerToken: token, petId: 'alpha', generation: 1, text: '提醒', reminder: { action: 'cancel', requestId: 'two' } })
  await expect(receipt('two')).rejects.toThrow()
  await show('three')
  win.hide()
  await receipt('three')
  expect(primary.webContents.send).toHaveBeenCalledWith(PET_IPC.event, expect.objectContaining({ type: 'reminder-receipt', requestId: 'three', displayed: false }))
})

it('requires an observed todo version on desktop update and delete requests', async () => {
  install()
  const token = await claimOwner(null)
  await invoke(PET_IPC.open, primary, { ownerToken: token, petId: 'alpha', generation: 1 })
  const win = windows.at(-1)!
  await expect(invoke(PET_IPC.rendererReport, win, { type: 'todo-request', generation: 1, requestId: 'missing-version', request: { action: 'update', id: 'x', patch: { text: '新内容' } } })).rejects.toThrow(/version/)
  await invoke(PET_IPC.rendererReport, win, { type: 'todo-request', generation: 1, requestId: 'valid-version', request: { action: 'update', id: 'x', expectedUpdatedAt: 42, patch: { text: '新内容' } } })
  expect(primary.webContents.send).toHaveBeenCalledWith(PET_IPC.event, expect.objectContaining({ type: 'todo-request', request: { action: 'update', id: 'x', expectedUpdatedAt: 42, patch: { text: '新内容' } } }))
})

it('validates and forwards speaking command to the native pet window', async () => {
  install()
  const token = await claimOwner(null)
  await invoke(PET_IPC.open, primary, { ownerToken: token, petId: 'alpha', generation: 1 })
  const win = windows.at(-1)!
  await expect(invoke(PET_IPC.command, primary, { ownerToken: token, petId: 'alpha', kind: 'speaking', generation: 1, speaking: 'bad' })).rejects.toThrow(/speaking/)
  await invoke(PET_IPC.command, primary, { ownerToken: token, petId: 'alpha', kind: 'speaking', generation: 1, speaking: true })
  expect(win.webContents.send).toHaveBeenCalledWith(PET_IPC.message, {
    type: 'command',
    command: { kind: 'speaking', generation: 1, speaking: true },
  })
})

it('accepts Uint8Array binary assets, serves dsh-app://pet/assets with no-store, and clears cache on lifecycle edges', async () => {
  const broker = install()
  const win = await openedNamed('alpha', 3)
  const rawIdle = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x02])
  const rawWave = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x03, 0x04])
  const idleDigest = createHash('sha256').update(rawIdle).digest('hex')
  const waveDigest = createHash('sha256').update(rawWave).digest('hex')
  const header = {
    petId: 'alpha',
    generation: 3,
    requestId: 'bin-req-1',
    appearanceId: 'dragon',
    appearanceVersion: 'v1',
    appearanceRevision: 1,
    catalog: {
      actions: [
        { name: 'idle', role: 'idle', pool: 'idle' },
        { name: 'wave', role: 'action', pool: 'category', category: '默认' },
      ],
      scheduler: { top: { idle: 10, turn: 5, move: 5 }, categories: { 默认: 80 } },
    },
  }

  await invoke(PET_IPC.presentBegin, primary, header)
  await invoke(PET_IPC.presentAsset, primary, {
    petId: 'alpha',
    generation: 3,
    requestId: 'bin-req-1',
    appearanceRevision: 1,
    asset: { name: 'idle', role: 'idle', mime: 'video/webm', bytes: rawIdle, digest: idleDigest },
  })
  await invoke(PET_IPC.presentAsset, primary, {
    petId: 'alpha',
    generation: 3,
    requestId: 'bin-req-1',
    appearanceRevision: 1,
    asset: { name: 'wave', role: 'action', mime: 'video/webm', bytes: rawWave, digest: waveDigest },
  })

  const finishing = invoke(PET_IPC.presentFinish, primary, {
    petId: 'alpha',
    generation: 3,
    requestId: 'bin-req-1',
    appearanceRevision: 1,
  })
  await flush()

  const validUrl = `dsh-app://pet/assets/alpha/3/${idleDigest}`
  const sentFirst = win.webContents.send.mock.calls.find(([, msg]) => msg.type === 'appearance-asset')?.[1]
  expect(sentFirst).toMatchObject({
    type: 'appearance-asset',
    asset: { name: 'idle', dataBase64: '', assetUrl: validUrl, digest: idleDigest },
  })

  // Serve verified bytes with Cache-Control: no-store for matching live lease, generation, and 64-hex digest.
  const okRes = broker.serveAsset(new Request(validUrl, { headers: { origin: 'dsh-app://pet' } }))
  expect(okRes.status).toBe(200)
  expect(okRes.headers.get('cache-control')).toBe('no-store')
  expect(okRes.headers.get('content-type')).toBe('video/webm')
  expect(new Uint8Array(await okRes.arrayBuffer())).toEqual(rawIdle)

  // Reject wrong HTTP method, foreign origin, bad digest, wrong generation, and wrong petId.
  expect(broker.serveAsset(new Request(validUrl, { method: 'POST' })).status).toBe(405)
  expect(broker.serveAsset(new Request(validUrl, { headers: { origin: 'dsh-app://app' } })).status).toBe(403)
  expect(broker.serveAsset(new Request('dsh-app://pet/assets/alpha/3/NOT_64_HEX')).status).toBe(400)
  expect(broker.serveAsset(new Request(`dsh-app://pet/assets/alpha/2/${idleDigest}`)).status).toBe(404)
  expect(broker.serveAsset(new Request(`dsh-app://pet/assets/beta/3/${idleDigest}`)).status).toBe(404)

  await invoke(PET_IPC.rendererReport, win, {
    type: 'asset-ack',
    generation: 3,
    requestId: 'bin-req-1',
    appearanceRevision: 1,
    name: 'idle',
  })
  await flush()
  await invoke(PET_IPC.rendererReport, win, {
    type: 'asset-ack',
    generation: 3,
    requestId: 'bin-req-1',
    appearanceRevision: 1,
    name: 'wave',
  })
  await finishing

  // Once renderer reports prepared, transient cache is cleared immediately.
  await invoke(PET_IPC.rendererReport, win, {
    type: 'prepared',
    generation: 3,
    requestId: 'bin-req-1',
    appearanceRevision: 1,
    ok: true,
  })
  expect(broker.serveAsset(new Request(validUrl)).status).toBe(404)

  // Discard / abort / close also clear transient cache immediately.
  await invoke(PET_IPC.discard, primary, {
    petId: 'alpha',
    generation: 3,
    requestId: 'bin-req-1',
    appearanceRevision: 1,
  })
  await invoke(PET_IPC.presentBegin, primary, { ...header, requestId: 'bin-req-2', appearanceRevision: 2 })
  await invoke(PET_IPC.presentAsset, primary, {
    petId: 'alpha',
    generation: 3,
    requestId: 'bin-req-2',
    appearanceRevision: 2,
    asset: { name: 'idle', role: 'idle', mime: 'video/webm', bytes: rawIdle, digest: idleDigest },
  })
  await invoke(PET_IPC.presentAbort, primary, {
    petId: 'alpha',
    generation: 3,
    requestId: 'bin-req-2',
    appearanceRevision: 2,
  })
  expect(broker.serveAsset(new Request(validUrl)).status).toBe(404)
})

it('validates PET_IPC whitelists for interactive notice actions, companion-state commands, and gesture/bubble-action reports', async () => {
  install()
  const token = await claimOwner(null)
  await invoke(PET_IPC.open, primary, { ownerToken: token, petId: 'alpha', generation: 1 })
  const win = windows.at(-1)
  if (win === undefined) throw new Error('missing pet window')
  win.resolveLoad()
  await flush()
  await invoke(PET_IPC.rendererReady, win)

  // Valid interactive notice with 2 actions
  await invoke(PET_IPC.notice, primary, {
    ownerToken: token,
    petId: 'alpha',
    generation: 1,
    text: '肚子有点饿啦',
    noticeId: 'hunger-1',
    priority: 'interactive',
    actions: [
      { id: 'feed', label: '喂一口', primary: true },
      { id: 'snooze', label: '晚点' },
    ],
  })
  expect(win.webContents.send).toHaveBeenCalledWith(PET_IPC.message, expect.objectContaining({
    type: 'notice',
    generation: 1,
    text: '肚子有点饿啦',
    noticeId: 'hunger-1',
    priority: 'interactive',
    actions: [
      { id: 'feed', label: '喂一口', primary: true },
      { id: 'snooze', label: '晚点' },
    ],
  }))

  // Reject > 3 actions or oversized label / unknown keys
  await expect(invoke(PET_IPC.notice, primary, {
    ownerToken: token,
    petId: 'alpha',
    generation: 1,
    text: '超出上限',
    actions: [
      { id: 'a1', label: '一' },
      { id: 'a2', label: '二' },
      { id: 'a3', label: '三' },
      { id: 'a4', label: '四' },
    ],
  })).rejects.toThrow(/actions/u)
  await expect(invoke(PET_IPC.notice, primary, {
    ownerToken: token,
    petId: 'alpha',
    generation: 1,
    text: '标签过长',
    actions: [{ id: 'a1', label: 'x'.repeat(33) }],
  })).rejects.toThrow(/label/u)

  // Valid companion-state command & out-of-range rejection
  await invoke(PET_IPC.command, primary, {
    ownerToken: token,
    petId: 'alpha',
    kind: 'companion-state',
    generation: 1,
    petName: '小橘',
    mood: { energy: 0.7, warmth: 0.8, calm: 0.6 },
    vitals: { hunger: 0.4, thirst: 0.3, sleepiness: 0.2 },
    resting: 'awake',
  })
  expect(win.webContents.send).toHaveBeenCalledWith(PET_IPC.message, {
    type: 'command',
    command: {
      kind: 'companion-state',
      generation: 1,
      petName: '小橘',
      mood: { energy: 0.7, warmth: 0.8, calm: 0.6 },
      vitals: { hunger: 0.4, thirst: 0.3, sleepiness: 0.2 },
      resting: 'awake',
    },
  })
  await expect(invoke(PET_IPC.command, primary, {
    ownerToken: token,
    petId: 'alpha',
    kind: 'companion-state',
    generation: 1,
    petName: 'x'.repeat(49),
  })).rejects.toThrow(/petName/u)
  await expect(invoke(PET_IPC.command, primary, {
    ownerToken: token,
    petId: 'alpha',
    kind: 'companion-state',
    generation: 1,
    mood: { energy: 1.5, warmth: 0.5, calm: 0.5 },
  })).rejects.toThrow(/energy/u)

  // Valid gesture & bubble-action renderer reports
  await invoke(PET_IPC.rendererReport, win, {
    type: 'gesture',
    generation: 1,
    kind: 'petting',
    gestureId: 1,
  })
  expect(primary.webContents.send).toHaveBeenCalledWith(PET_IPC.event, {
    type: 'gesture',
    petId: 'alpha',
    ownerToken: token,
    generation: 1,
    kind: 'petting',
    gestureId: 1,
  })

  await invoke(PET_IPC.rendererReport, win, {
    type: 'bubble-action',
    generation: 1,
    actionId: 'open-session',
    noticeId: 'hunger-1',
    sessionId: 's-1',
  })
  expect(primary.webContents.send).toHaveBeenCalledWith(PET_IPC.event, {
    type: 'bubble-action',
    petId: 'alpha',
    ownerToken: token,
    generation: 1,
    actionId: 'open-session',
    noticeId: 'hunger-1',
    sessionId: 's-1',
  })

  // Valid explain reaction + draft in notice & invalid reaction rejection
  await invoke(PET_IPC.notice, primary, {
    ownerToken: token,
    petId: 'alpha',
    generation: 1,
    text: '「事件循环」一下子通透了！',
    noticeId: 'exp-ipc-1',
    priority: 'interactive',
    reaction: 'aha',
    actions: [{ id: 'quick-chat', label: '聊两句', primary: true, draft: '关于「事件循环」，我们继续聊聊~' }],
  })
  expect(win.webContents.send).toHaveBeenCalledWith(PET_IPC.message, expect.objectContaining({
    type: 'notice',
    generation: 1,
    reaction: 'aha',
    actions: [{ id: 'quick-chat', label: '聊两句', primary: true, draft: '关于「事件循环」，我们继续聊聊~' }],
  }))
  await expect(invoke(PET_IPC.notice, primary, {
    ownerToken: token,
    petId: 'alpha',
    generation: 1,
    text: '非法反应',
    reaction: 'unknown-reaction',
  })).rejects.toThrow(/reaction/u)
})

it('forwards PET_IPC.setVoiceHotkey from primary frame and dispatches global-voice-toggle to the active pet lease', async () => {
  const onSetVoiceHotkey = vi.fn()
  const broker = install(onSetVoiceHotkey)
  const token = await claimOwner(null)
  await invoke(PET_IPC.open, primary, { ownerToken: token, petId: 'alpha', generation: 1 })
  const win = windows.at(-1)!
  win.resolveLoad()
  await flush()
  await invoke(PET_IPC.rendererReady, win)

  await invoke(PET_IPC.setVoiceHotkey, primary, 'F9')
  expect(onSetVoiceHotkey).toHaveBeenCalledWith('F9')
  await invoke(PET_IPC.setVoiceHotkey, primary, '')
  expect(onSetVoiceHotkey).toHaveBeenLastCalledWith('')
  await expect(invoke(PET_IPC.setVoiceHotkey, primary, 'bad\nkey')).rejects.toThrow(/hotkey/u)

  expect(broker.triggerGlobalVoiceToggle()).toBe(true)
  expect(primary.webContents.send).toHaveBeenCalledWith(PET_IPC.event, {
    type: 'global-voice-toggle',
    petId: 'alpha',
    ownerToken: token,
    generation: 1,
  })
})

it('allows empty-string clear-bubble notice, resets commands/primarySide on generation upgrade, and handles destroyed windows cleanly on close', async () => {
  const broker = install()
  const token = await claimOwner(null)
  await invoke(PET_IPC.open, primary, { ownerToken: token, petId: 'alpha', generation: 1 })
  const win = windows.at(-1)!
  win.resolveLoad()
  await invoke(PET_IPC.rendererReady, win)
  await invoke(PET_IPC.present, primary, { ...appearance(1, 1), ownerToken: token, petId: 'alpha' })
  await invoke(PET_IPC.rendererReport, win, { type: 'prepared', generation: 1, requestId: 'prepare-1', appearanceRevision: 1, ok: true })
  await invoke(PET_IPC.activate, primary, { ownerToken: token, petId: 'alpha', generation: 1, requestId: 'prepare-1', appearanceRevision: 1 })
  await invoke(PET_IPC.rendererReport, win, { type: 'activated', generation: 1, requestId: 'prepare-1', appearanceRevision: 1 })

  // 1. Empty string notice without interactive/extra fields is allowed to clear bubble; mixed empty notice still throws
  await invoke(PET_IPC.notice, primary, { ownerToken: token, petId: 'alpha', generation: 1, text: '' })
  expect(win.webContents.send).toHaveBeenCalledWith(PET_IPC.message, {
    type: 'notice',
    generation: 1,
    text: '',
  })
  await expect(invoke(PET_IPC.notice, primary, {
    ownerToken: token,
    petId: 'alpha',
    generation: 1,
    text: '',
    actions: [{ id: 'dismiss', label: '继续' }],
  })).rejects.toThrow(TypeError)
  await invoke(PET_IPC.notice, primary, {
    ownerToken: token,
    petId: 'alpha',
    generation: 1,
    text: '第一行\n第二行\t带制表符',
  })
  expect(win.webContents.send).toHaveBeenCalledWith(PET_IPC.message, {
    type: 'notice',
    generation: 1,
    text: '第一行\n第二行\t带制表符',
  })
  await invoke(PET_IPC.notice, primary, {
    ownerToken: token,
    petId: 'alpha',
    generation: 1,
    text: '傍晚记得休息哦',
    actionHint: 'care',
  })
  expect(win.webContents.send).toHaveBeenCalledWith(PET_IPC.message, {
    type: 'notice',
    generation: 1,
    text: '傍晚记得休息哦',
    actionHint: 'care',
  })
  await expect(invoke(PET_IPC.notice, primary, {
    ownerToken: token,
    petId: 'alpha',
    generation: 1,
    text: '非法动作',
    actionHint: 'invalid-hint',
  })).rejects.toThrow(TypeError)
  await invoke(PET_IPC.command, primary, {
    ownerToken: token,
    petId: 'alpha',
    kind: 'companion-state',
    generation: 1,
    activity: '傍晚散步与晚餐',
    moodLabel: '心情暖洋洋',
  })
  const companionGen1 = win.webContents.send.mock.calls.find(
    ([channel, msg]) => channel === PET_IPC.message
      && msg.type === 'command'
      && msg.command.kind === 'companion-state'
      && msg.command.generation === 1
      && msg.command.activity === '傍晚散步与晚餐',
  )
  expect(companionGen1?.[1]).toEqual({
    type: 'command',
    command: {
      kind: 'companion-state',
      generation: 1,
      activity: '傍晚散步与晚餐',
      moodLabel: '心情暖洋洋',
    },
  })
  await expect(invoke(PET_IPC.notice, primary, {
    ownerToken: token,
    petId: 'alpha',
    generation: 1,
    text: 'bad\u0007bell',
  })).rejects.toThrow(TypeError)
  await expect(invoke(PET_IPC.notice, primary, {
    ownerToken: token,
    petId: 'alpha',
    generation: 1,
    text: ' untrimmed ',
  })).rejects.toThrow(TypeError)

  // 2. Generation upgrade clears stale lease.commands & lastPrimarySide
  primary.visible = true
  primary.bounds = { x: 0, y: 0, width: 600, height: 600 }
  primary.emit('moved')
  await invoke(PET_IPC.command, primary, {
    ...command(1, 1),
    identity: { ...identity('c1', 1, 1), petId: 'alpha' },
    ownerToken: token,
    petId: 'alpha',
  })
  await invoke(PET_IPC.open, primary, { ownerToken: token, petId: 'alpha', generation: 2 })
  await expect(invoke(PET_IPC.rendererReport, win, {
    type: 'receipt',
    generation: 2,
    report: { ...identity('c1', 1, 1), petId: 'alpha', status: 'ended' },
  })).rejects.toThrow(/identity mismatch/u)
  await invoke(PET_IPC.present, primary, { ...appearance(2, 2), ownerToken: token, petId: 'alpha' })
  await invoke(PET_IPC.rendererReport, win, { type: 'prepared', generation: 2, requestId: 'prepare-2', appearanceRevision: 2, ok: true })
  await invoke(PET_IPC.activate, primary, { ownerToken: token, petId: 'alpha', generation: 2, requestId: 'prepare-2', appearanceRevision: 2 })
  await invoke(PET_IPC.rendererReport, win, { type: 'activated', generation: 2, requestId: 'prepare-2', appearanceRevision: 2 })
  const companionGen2 = win.webContents.send.mock.calls.find(
    ([channel, msg]) => channel === PET_IPC.message
      && msg.type === 'command'
      && msg.command.kind === 'companion-state'
      && msg.command.generation === 2,
  )
  expect(companionGen2).toBeDefined()

  // 3. Teardown settles pending waiters and handle disposal even if windows/webContents are already destroyed
  await invoke(PET_IPC.open, primary, { ownerToken: token, petId: 'beta', generation: 1 })
  const betaWin = windows.at(-1)!
  const pendingPresent = invoke(PET_IPC.present, primary, { ...appearance(1, 1), ownerToken: token, petId: 'beta' })
  await flush()
  win.destroyed = true
  betaWin.destroyed = true
  primary.destroyed = true
  const throwIfRemoved = () => { throw new Error('already destroyed') }
  win.removeListener = throwIfRemoved
  win.webContents.removeListener = throwIfRemoved
  betaWin.removeListener = throwIfRemoved
  betaWin.webContents.removeListener = throwIfRemoved
  primary.removeListener = throwIfRemoved
  primary.webContents.removeListener = throwIfRemoved

  expect(() => { broker.dispose() }).not.toThrow()
  await expect(pendingPresent).rejects.toThrow(/closed/u)
})

it('accepts up to 8 work sessions in PET_IPC.command, normalizes control chars, and truncates safely by UTF-16/code points', async () => {
  install()
  const token = await claimOwner(null)
  await invoke(PET_IPC.open, primary, { ownerToken: token, petId: 'alpha', generation: 1 })
  const win = windows.at(-1)!
  win.resolveLoad()
  await invoke(PET_IPC.rendererReady, win)
  const rawSessions = Array.from({ length: 10 }, (_, idx) => ({
    sessionId: `sess-${idx}`,
    title: idx === 0
      ? `  标题\r\n\t含控制符\x07 ${'🎉'.repeat(30)}`
      : `会话 ${idx}`,
    state: idx % 2 === 0 ? 'working' : 'waiting',
    task: idx === 0
      ? `  任务\n\x1f检查 ${'🐳'.repeat(25)}`
      : `步骤 ${idx}`,
    updatedAt: 1000 + idx,
  }))
  await invoke(PET_IPC.command, primary, {
    ownerToken: token,
    petId: 'alpha',
    kind: 'work',
    generation: 1,
    state: 'working',
    task: '编辑文件',
    sessions: rawSessions,
  })
  const sent = win.webContents.send.mock.calls.find(
    ([channel, msg]) => channel === PET_IPC.message
      && msg.type === 'command'
      && msg.command.kind === 'work',
  )
  expect(sent).toBeDefined()
  const sentMsg = sent?.[1]
  if (!sentMsg || sentMsg.type !== 'command' || sentMsg.command.kind !== 'work') {
    throw new Error('expected work command')
  }
  const sessions = sentMsg.command.sessions ?? []
  expect(sessions).toHaveLength(8)
  const first = sessions[0]!
  expect(first.title.startsWith('标题 含控制符 ')).toBe(true)
  expect(first.title.length).toBeLessThanOrEqual(48)
  expect(() => encodeURIComponent(first.title)).not.toThrow()
  expect(first.task).not.toBeNull()
  expect(first.task!.startsWith('任务 检查 ')).toBe(true)
  expect(first.task!.length).toBeLessThanOrEqual(40)
  expect(() => encodeURIComponent(first.task!)).not.toThrow()
})

it('restores, shows, and focuses primary window on PET_IPC.focusMainWindow and rejects non-primary senders', async () => {
  install()
  const restore = vi.fn()
  const show = vi.fn()
  const focus = vi.fn()
  primary.isMinimized = () => true
  primary.restore = restore
  primary.show = show
  primary.focus = focus
  try {
    await invoke(PET_IPC.focusMainWindow, primary)
    expect(restore).toHaveBeenCalledTimes(1)
    expect(show).toHaveBeenCalledTimes(1)
    expect(focus).toHaveBeenCalledTimes(1)

    const outsider = new Window()
    await expect(invoke(PET_IPC.focusMainWindow, outsider)).rejects.toThrow(/primary/u)
  } finally {
    delete primary.isMinimized
    delete primary.restore
    delete primary.show
    delete primary.focus
  }
})

it('forwards validated cursor-gaze telemetry after activation and enforces petName byte/char caps', async () => {
  vi.useFakeTimers()
  try {
    const { validateCursorGazeMessage } = await import('../src/pet-ipc-validators.ts')
    expect(() => validateCursorGazeMessage({ type: 'cursor-gaze', generation: 1, nx: 1.5, ny: 0 })).toThrow(/cursor-gaze/u)
    expect(() => validateCursorGazeMessage({ type: 'cursor-gaze', generation: 0, nx: 0, ny: 0 })).toThrow(/generation/u)

    install()
    const claim: unknown = await invoke(PET_IPC.claimOwner, primary, { expectedOwner: null })
    if (typeof claim !== 'object' || claim === null || !('ownerToken' in claim) || typeof claim.ownerToken !== 'string') {
      throw new Error('missing fixture owner claim')
    }
    const token = claim.ownerToken
    await invoke(PET_IPC.open, primary, { ownerToken: token, petId: 'alpha', generation: 1 })
    const win = windows.at(-1)!
    win.resolveLoad()
    await invoke(PET_IPC.rendererReady, win)
    await flush()
    await invoke(PET_IPC.present, primary, { ...appearance(1, 1), ownerToken: token, petId: 'alpha' })
    await invoke(PET_IPC.rendererReport, win, {
      type: 'prepared',
      generation: 1,
      requestId: 'prepare-1',
      appearanceRevision: 1,
      ok: true,
    })
    await invoke(PET_IPC.activate, primary, {
      ownerToken: token,
      petId: 'alpha',
      generation: 1,
      requestId: 'prepare-1',
      appearanceRevision: 1,
    })
    await invoke(PET_IPC.rendererReport, win, {
      type: 'activated',
      generation: 1,
      requestId: 'prepare-1',
      appearanceRevision: 1,
    })

    // Valid UTF-8 bounded petName (16 emojis = 16 chars, 64 bytes) passes, >64 bytes rejects
    await invoke(PET_IPC.command, primary, {
      ownerToken: token,
      petId: 'alpha',
      kind: 'companion-state',
      generation: 1,
      petName: '🐳'.repeat(16),
    })
    await expect(invoke(PET_IPC.command, primary, {
      ownerToken: token,
      petId: 'alpha',
      kind: 'companion-state',
      generation: 1,
      petName: '啊'.repeat(22),
    })).rejects.toThrow(/petName/u)

    // Companion-state accepts boolean silent and rejects non-boolean values
    await invoke(PET_IPC.command, primary, {
      ownerToken: token,
      petId: 'alpha',
      kind: 'companion-state',
      generation: 1,
      silent: true,
      vibePreset: 'normal-buddy',
    })
    expect(win.webContents.send).toHaveBeenCalledWith(PET_IPC.message, {
      type: 'command',
      command: {
        kind: 'companion-state',
        generation: 1,
        silent: true,
        vibePreset: 'normal-buddy',
      },
    })
    await expect(invoke(PET_IPC.command, primary, {
      ownerToken: token,
      petId: 'alpha',
      kind: 'companion-state',
      generation: 1,
      silent: 'yes',
    })).rejects.toThrow(/silent/u)
  } finally {
    vi.useRealTimers()
  }
})

it('validates and forwards walk-to, edge-peek, window-supervisor, notice imageName/capsule, 512-char draft, and organize drop mode', async () => {
  install()
  const claim: unknown = await invoke(PET_IPC.claimOwner, primary, { expectedOwner: null })
  const token = (claim as { ownerToken: string }).ownerToken
  await invoke(PET_IPC.open, primary, { ownerToken: token, petId: 'alpha', generation: 1 })
  const win = windows.at(-1)!
  win.resolveLoad()
  await invoke(PET_IPC.rendererReady, win)

  await invoke(PET_IPC.command, primary, {
    ownerToken: token,
    petId: 'alpha',
    kind: 'walk-to',
    generation: 1,
    x: 420,
    y: 260,
    clip: 'walk-cycle',
    returnAfterMs: 1500,
    taskId: 'watch-1',
    priority: 'background',
  })
  expect(win.webContents.send).toHaveBeenCalledWith(PET_IPC.message, {
    type: 'command',
    command: {
      kind: 'walk-to',
      generation: 1,
      x: 420,
      y: 260,
      clip: 'walk-cycle',
      returnAfterMs: 1500,
      taskId: 'watch-1',
      priority: 'background',
    },
  })
  await expect(invoke(PET_IPC.command, primary, {
    ownerToken: token,
    petId: 'alpha',
    kind: 'walk-to',
    generation: 1,
    x: Number.NaN,
    y: 0,
  })).rejects.toThrow(TypeError)

  await invoke(PET_IPC.command, primary, {
    ownerToken: token,
    petId: 'alpha',
    kind: 'edge-peek',
    generation: 1,
    enabled: true,
    side: 'right',
  })
  expect(win.webContents.send).toHaveBeenCalledWith(PET_IPC.message, {
    type: 'command',
    command: { kind: 'edge-peek', generation: 1, enabled: true, side: 'right' },
  })
  await expect(invoke(PET_IPC.command, primary, {
    ownerToken: token,
    petId: 'alpha',
    kind: 'edge-peek',
    generation: 1,
    enabled: true,
    side: 'top',
  })).rejects.toThrow(TypeError)

  await invoke(PET_IPC.command, primary, {
    ownerToken: token,
    petId: 'alpha',
    kind: 'window-supervisor',
    generation: 1,
    enabled: true,
  })
  expect(win.webContents.send).toHaveBeenCalledWith(PET_IPC.message, {
    type: 'command',
    command: { kind: 'window-supervisor', generation: 1, enabled: true },
  })
  await expect(invoke(PET_IPC.command, primary, {
    ownerToken: token,
    petId: 'alpha',
    kind: 'window-supervisor',
    generation: 1,
    enabled: 'yes',
  })).rejects.toThrow(TypeError)

  const longDraft = 'd'.repeat(512)
  await invoke(PET_IPC.notice, primary, {
    ownerToken: token,
    petId: 'alpha',
    generation: 1,
    text: '已收进仓库',
    noticeId: 'org-1',
    imageName: 'Ciallo',
    capsule: { tone: 'green', label: '已归档' },
    actions: [
      { id: 'open-organized', label: '打开', primary: true, draft: longDraft },
      { id: 'refile-organized', label: '换类目', draft: 'entry-1' },
      { id: 'undo-organized', label: '撤回', draft: 'entry-1' },
    ],
  })
  expect(win.webContents.send).toHaveBeenCalledWith(PET_IPC.message, {
    type: 'notice',
    generation: 1,
    text: '已收进仓库',
    noticeId: 'org-1',
    imageName: 'Ciallo',
    capsule: { tone: 'green', label: '已归档' },
    actions: [
      { id: 'open-organized', label: '打开', primary: true, draft: longDraft },
      { id: 'refile-organized', label: '换类目', draft: 'entry-1' },
      { id: 'undo-organized', label: '撤回', draft: 'entry-1' },
    ],
  })
  await expect(invoke(PET_IPC.notice, primary, {
    ownerToken: token,
    petId: 'alpha',
    generation: 1,
    text: 'bad imageName',
    imageName: '../secret',
  })).rejects.toThrow(TypeError)
  await expect(invoke(PET_IPC.notice, primary, {
    ownerToken: token,
    petId: 'alpha',
    generation: 1,
    text: 'bad capsule',
    capsule: { tone: 'blue', label: 'bad' },
  })).rejects.toThrow(TypeError)
  await expect(invoke(PET_IPC.notice, primary, {
    ownerToken: token,
    petId: 'alpha',
    generation: 1,
    text: 'too long draft',
    actions: [{ id: 'open-organized', label: '打开', draft: 'd'.repeat(513) }],
  })).rejects.toThrow(TypeError)

  const autoWhisperExpiry = Date.now() + 5000
  await invoke(PET_IPC.notice, primary, {
    ownerToken: token,
    petId: 'alpha',
    generation: 1,
    text: '自动碎碎念配图',
    imageName: '吃白饭的大肥鱼',
    capsule: { tone: 'dark', label: '摸鱼中' },
    whisper: { state: 'result', requestId: 'w-auto-1', expiresAt: autoWhisperExpiry, automatic: true },
  })
  expect(win.webContents.send).toHaveBeenCalledWith(PET_IPC.message, expect.objectContaining({
    type: 'notice',
    generation: 1,
    text: '自动碎碎念配图',
    imageName: '吃白饭的大肥鱼',
    capsule: { tone: 'dark', label: '摸鱼中' },
    whisper: { state: 'result', requestId: 'w-auto-1', expiresAt: autoWhisperExpiry, automatic: true },
  }))
  await expect(invoke(PET_IPC.notice, primary, {
    ownerToken: token,
    petId: 'alpha',
    generation: 1,
    text: 'failed whisper with meme',
    imageName: 'Ciallo',
    whisper: { state: 'failed', requestId: 'w-fail-1' },
  })).rejects.toThrow(TypeError)

  await invoke(PET_IPC.rendererReport, win, {
    type: 'bubble-action',
    generation: 1,
    actionId: 'refile-organized',
    draft: longDraft,
  })
  expect(primary.webContents.send).toHaveBeenCalledWith(PET_IPC.event, expect.objectContaining({
    type: 'bubble-action',
    actionId: 'refile-organized',
    draft: longDraft,
  }))

  await invoke(PET_IPC.rendererReport, win, {
    type: 'drop-files',
    generation: 1,
    paths: [],
    inlineText: 'organize note',
    mode: 'organize',
  })
  expect(primary.webContents.send).toHaveBeenCalledWith(PET_IPC.event, expect.objectContaining({
    type: 'drop-files',
    mode: 'organize',
  }))
})

it('reports and toggles live pet window visibility while notifying onVisibilityChange', async () => {
  const onVisibilityChange = vi.fn()
  const broker = install(undefined, onVisibilityChange)

  expect(broker.isVisible()).toBe(false)
  expect(broker.toggleVisibility()).toBe(false)
  expect(onVisibilityChange).not.toHaveBeenCalled()

  const win = await opened(1)
  expect(broker.isVisible()).toBe(true)
  expect(onVisibilityChange).toHaveBeenCalledOnce()

  expect(broker.toggleVisibility()).toBe(true)
  expect(win.hide).toHaveBeenCalledOnce()
  expect(broker.isVisible()).toBe(false)
  expect(onVisibilityChange).toHaveBeenCalledTimes(2)

  expect(broker.toggleVisibility()).toBe(true)
  expect(win.showInactive).toHaveBeenCalledTimes(2)
  expect(broker.isVisible()).toBe(true)
  expect(onVisibilityChange).toHaveBeenCalledTimes(3)

  await invoke(PET_IPC.hide, primary)
  expect(broker.isVisible()).toBe(false)
  expect(broker.toggleVisibility()).toBe(false)
  expect(onVisibilityChange).toHaveBeenCalledTimes(4)
})

it('publishes CoDrive gaze/notices, sanitizes & replays pending R2 confirmations on ready, and routes r2-confirm bubble-actions', async () => {
  const decisions: unknown[] = []
  const broker = install(undefined, undefined, (ev) => { decisions.push(ev) })

  const validPng = `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64')}`
  // Queued before renderer is ready: presentR2Confirm returns false now, then replays once ready() completes.
  expect(broker.presentR2Confirm({
    token: 'tok-queued',
    eventId: 'ev-queued',
    sessionId: 'sess-queued',
    actionSummary: '  点击\u0007「提交」 ',
    targetLabel: 'WeChat',
    detail: '风险操作',
    previewDataUrl: validPng,
  })).toBe(false)

  const win = await opened(1)
  expect(win.webContents.send).toHaveBeenCalledWith(PET_IPC.message, {
    type: 'r2-confirm',
    generation: 1,
    payload: {
      token: 'tok-queued',
      eventId: 'ev-queued',
      sessionId: 'sess-queued',
      actionSummary: '点击 「提交」',
      targetLabel: 'WeChat',
      detail: '风险操作',
      previewDataUrl: validPng,
    },
  })

  // Unsafe previewDataUrl (javascript: / data:text/html) is stripped on host before reaching renderer.
  win.webContents.send.mockClear()
  expect(broker.presentR2Confirm({
    token: 'tok-unsafe',
    eventId: 'ev-unsafe',
    sessionId: 'sess-2',
    actionSummary: '运行危险命令',
    targetLabel: 'Terminal',
    previewDataUrl: 'javascript:alert(1)',
  })).toBe(true)
  expect(win.webContents.send).toHaveBeenCalledWith(PET_IPC.message, {
    type: 'r2-confirm',
    generation: 1,
    payload: {
      token: 'tok-unsafe',
      eventId: 'ev-unsafe',
      sessionId: 'sess-2',
      actionSummary: '运行危险命令',
      targetLabel: 'Terminal',
    },
  })

  // publishCoDrive computes normalized gaze (nx, ny) toward targetRect and emits dark HUD notice when hudText is present.
  win.webContents.send.mockClear()
  expect(broker.publishCoDrive({
    active: true,
    sessionId: 'sess-2',
    phase: 'spotlight',
    targetRect: { x: 1600, y: 200, w: 120, h: 60 },
    label: '点击发送',
    hudText: '接管执行中',
  })).toBe(true)
  const sentMessages: readonly unknown[] = win.webContents.send.mock.calls.map(call => call[1])
  const coDriveMsg = sentMessages.find((msg): msg is Record<string, unknown> => (
    typeof msg === 'object' && msg !== null && Reflect.get(msg, 'type') === 'co-drive'
  ))
  expect(coDriveMsg).toMatchObject({
    type: 'co-drive',
    generation: 1,
    active: true,
    phase: 'spotlight',
    label: '点击发送',
  })
  expect(Number.isFinite(coDriveMsg?.nx)).toBe(true)
  expect(Number.isFinite(coDriveMsg?.ny)).toBe(true)
  // Default bottom-right pet is centered right/below (1660, 230), so normalized vector points left & up.
  expect(coDriveMsg?.nx).toBeLessThan(0)
  expect(coDriveMsg?.nx).toBeGreaterThanOrEqual(-1)
  expect(coDriveMsg?.ny).toBeLessThan(0)
  expect(coDriveMsg?.ny).toBeGreaterThanOrEqual(-1)
  expect(win.webContents.send).toHaveBeenCalledWith(PET_IPC.message, {
    type: 'notice',
    generation: 1,
    text: '接管执行中',
    capsule: { tone: 'dark', label: '接管控制' },
    reaction: 'confused',
  })
  win.webContents.send.mockClear()
  expect(broker.publishCoDrive({
    active: true,
    sessionId: 'sess-2',
    phase: 'spotlight',
    targetRect: { x: 1860, y: 1020, w: 40, h: 40 },
    label: '右下角目标',
  })).toBe(true)
  const rightDownMessages: readonly unknown[] = win.webContents.send.mock.calls.map(call => call[1])
  const rightDownMsg = rightDownMessages.find(
    (msg): msg is Record<string, unknown> => typeof msg === 'object' && msg !== null && Reflect.get(msg, 'type') === 'co-drive',
  )
  expect(Number.isFinite(rightDownMsg?.nx)).toBe(true)
  expect(Number.isFinite(rightDownMsg?.ny)).toBe(true)
  expect(rightDownMsg?.nx).toBeGreaterThan(0)
  expect(rightDownMsg?.nx).toBeLessThanOrEqual(1)
  expect(rightDownMsg?.ny).toBeGreaterThan(0)
  expect(rightDownMsg?.ny).toBeLessThanOrEqual(1)

  // Renderer bubble-action for r2-confirm: requires a live matching token and uses matched.sessionId (never renderer override).
  for (const [actionId, expectedDecision] of [
    ['r2-approve-once', 'allow-once'],
    ['r2-approve-session', 'allow-session'],
    ['r2-deny', 'deny'],
  ] as const) {
    expect(broker.presentR2Confirm({
      token: 'tok-unsafe',
      eventId: 'ev-unsafe',
      sessionId: 'sess-2',
      actionSummary: '运行危险命令',
      targetLabel: 'Terminal',
    })).toBe(true)
    await invoke(PET_IPC.rendererReport, win, {
      type: 'bubble-action',
      generation: 1,
      actionId,
      noticeId: 'r2-confirm:tok-unsafe',
      sessionId: 'evil-override',
    })
    expect(decisions.at(-1)).toEqual({
      token: 'tok-unsafe',
      eventId: 'ev-unsafe',
      sessionId: 'sess-2',
      decision: expectedDecision,
    })
  }
  const decisionCount = decisions.length
  // Replaying an already-consumed token or sending an unknown/empty token must not forward onR2Decision.
  for (const staleNoticeId of ['r2-confirm:tok-unsafe', 'r2-confirm:unknown', 'r2-confirm:']) {
    await invoke(PET_IPC.rendererReport, win, {
      type: 'bubble-action',
      generation: 1,
      actionId: 'r2-approve-once',
      noticeId: staleNoticeId,
      sessionId: 'sess-2',
    })
  }
  expect(decisions).toHaveLength(decisionCount)

  // presentR2Confirm(null) explicitly clears the active R2 HUD prompt on live renderers.
  win.webContents.send.mockClear()
  expect(broker.presentR2Confirm(null)).toBe(true)
  expect(win.webContents.send).toHaveBeenCalledWith(PET_IPC.message, {
    type: 'r2-confirm',
    generation: 1,
    payload: null,
  })
})

it('returns updated viewport from transient rendererMove only when viewport slides, without emitting layout IPC', async () => {
  install()
  const window = await opened()
  window.webContents.send.mockClear()
  // Default opened() places pet at bottom-right (1600, 760) with viewport x=200..1920; moving nearby keeps viewport fixed
  const sameViewportResult = await invoke(PET_IPC.rendererMove, window, {
    generation: 1,
    transient: true,
    bounds: { x: 1500, y: 700, width: 320, height: 320 },
  })
  expect(sameViewportResult).toBeUndefined()
  expect(window.webContents.send).not.toHaveBeenCalledWith(PET_IPC.message, expect.objectContaining({ type: 'layout' }))

  const shiftedResult = await invoke(PET_IPC.rendererMove, window, {
    generation: 1,
    transient: true,
    bounds: { x: -900, y: 200, width: 320, height: 320 },
  })
  expect(shiftedResult).toEqual({ viewport: window.bounds })
  expect(window.webContents.send).not.toHaveBeenCalledWith(PET_IPC.message, expect.objectContaining({ type: 'layout' }))
})

it('pushes full layout sync on cross-monitor transient rendererMove when sizePercent changes pet dimensions without persisting placement', async () => {
  const large = { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1080 } }
  const small = { bounds: { x: -600, y: 0, width: 600, height: 900 }, workArea: { x: -600, y: 0, width: 600, height: 900 } }
  const displaysSpy = vi.spyOn(screen, 'getAllDisplays').mockReturnValue([large, small] as ReturnType<typeof screen.getAllDisplays>)
  const matchSpy = vi.spyOn(screen, 'getDisplayMatching').mockImplementation(
    rect => (rect.x < 0 ? small : large) as ReturnType<typeof screen.getDisplayMatching>,
  )
  try {
    install()
    await invoke(PET_IPC.open, primary, {
      generation: 1,
      bounds: { x: 100, y: 100, width: 1000, height: 1000 },
      sizePercent: 20,
    })
    const window = windows[0]!
    window.resolveLoad()
    await flush()
    window.webContents.send.mockClear()
    primary.webContents.send.mockClear()

    // Drag onto smaller secondary display: effective bounds shrink 1000 -> 320, pushing full layout sync
    const shrinkResult = await invoke(PET_IPC.rendererMove, window, {
      generation: 1,
      transient: true,
      bounds: { x: -550, y: 50, width: 1000, height: 1000 },
    })
    expect(shrinkResult).toBeUndefined()
    expect(window.webContents.send).toHaveBeenCalledWith(PET_IPC.message, {
      type: 'layout',
      generation: 1,
      layout: { bounds: { x: -550, y: 50, width: 320, height: 320 }, viewport: window.bounds },
    })
    expect(primary.webContents.send).not.toHaveBeenCalledWith(PET_IPC.event, expect.objectContaining({ type: 'placement' }))

    // Drag back onto larger primary display using renderer's current 320x320: restores configured 1000x1000 live
    window.webContents.send.mockClear()
    const restoreResult = await invoke(PET_IPC.rendererMove, window, {
      generation: 1,
      transient: true,
      bounds: { x: 100, y: 50, width: 320, height: 320 },
    })
    expect(restoreResult).toBeUndefined()
    expect(window.webContents.send).toHaveBeenCalledWith(PET_IPC.message, {
      type: 'layout',
      generation: 1,
      layout: { bounds: { x: 100, y: 50, width: 1000, height: 1000 }, viewport: window.bounds },
    })
    expect(primary.webContents.send).not.toHaveBeenCalledWith(PET_IPC.event, expect.objectContaining({ type: 'placement' }))
  } finally {
    displaysSpy.mockRestore()
    matchSpy.mockRestore()
  }
})

it('suppresses PET_IPC.focusMainWindow and locks live pet windows passive while setSkydivePassive(true) is active', async () => {
  const broker = install()
  const show = vi.fn()
  const focus = vi.fn()
  primary.show = show
  primary.focus = focus
  try {
    await invoke(PET_IPC.open, primary, { generation: 1, bounds: { x: 100, y: 100, width: 320, height: 320 } })
    const win = windows[0]!
    win.resolveLoad()
    await flush()

    broker.setSkydivePassive(true)
    expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })
    await invoke(PET_IPC.rendererReady, win)
    expect(win.webContents.send).toHaveBeenCalledWith(PET_IPC.message, {
      type: 'skydive-passive',
      generation: 1,
      passive: true,
    })

    await invoke(PET_IPC.focusMainWindow, primary)
    expect(show).not.toHaveBeenCalled()
    expect(focus).not.toHaveBeenCalled()

    win.webContents.send.mockClear()
    broker.setSkydivePassive(false)
    expect(win.webContents.send).toHaveBeenCalledWith(PET_IPC.message, {
      type: 'skydive-passive',
      generation: 1,
      passive: false,
    })
    await invoke(PET_IPC.focusMainWindow, primary)
    expect(show).toHaveBeenCalledTimes(1)
    expect(focus).toHaveBeenCalledTimes(1)
  } finally {
    delete primary.show
    delete primary.focus
  }
})

it('forwards setCaptureExcluded to existing and newly opened pet leases and resets on dispose', async () => {
  const broker = install()
  const alpha = await openedNamed('alpha', 1)
  expect(alpha.setContentProtection).not.toHaveBeenCalled()

  broker.setCaptureExcluded(true)
  expect(alpha.setContentProtection).toHaveBeenCalledTimes(1)
  expect(alpha.setContentProtection).toHaveBeenLastCalledWith(true)

  // Redundant call is idempotent
  broker.setCaptureExcluded(true)
  expect(alpha.setContentProtection).toHaveBeenCalledTimes(1)

  // Newly opened pet inherits active capture exclusion immediately
  const beta = await openedNamed('beta', 1)
  expect(beta.setContentProtection).toHaveBeenCalledTimes(1)
  expect(beta.setContentProtection).toHaveBeenLastCalledWith(true)

  broker.setCaptureExcluded(false)
  expect(alpha.setContentProtection).toHaveBeenLastCalledWith(false)
  expect(beta.setContentProtection).toHaveBeenLastCalledWith(false)

  broker.dispose()
  broker.setCaptureExcluded(true)
  expect(alpha.setContentProtection).toHaveBeenCalledTimes(2)
  expect(beta.setContentProtection).toHaveBeenCalledTimes(2)
})

it('P1-1: resets windowSupervisor on generation replacement and excludes primary window HWND from supervisor overlap', async () => {
  install()
  const primaryHandle = Buffer.alloc(8)
  primaryHandle.writeBigUInt64LE(0x4242n, 0)
  ;(primary as Window & { getNativeWindowHandle?: () => Buffer }).getNativeWindowHandle = () => primaryHandle
  try {
    const win = await opened(1)
    // Primary window overlapping pet must NOT yield alwaysOnTop.
    setForegroundWindowProbeForTest(() => ({
      hwnd: 0x4242n,
      rect: { x: 0, y: 0, width: 1920, height: 1080 },
      isZoomed: true,
      title: 'Avenlo',
    }))
    win.setAlwaysOnTop.mockClear()
    await invoke(PET_IPC.command, primary, { kind: 'window-supervisor', generation: 1, enabled: true })
    expect(win.setAlwaysOnTop).not.toHaveBeenCalledWith(false)

    // External window overlapping pet yields alwaysOnTop.
    setForegroundWindowProbeForTest(() => ({
      hwnd: 0x9999n,
      rect: { x: 0, y: 0, width: 1920, height: 1080 },
      isZoomed: true,
      title: 'Other App',
    }))
    vi.advanceTimersByTime(300)
    expect(win.setAlwaysOnTop).toHaveBeenLastCalledWith(false)

    // Generation replacement resets windowSupervisor(false) and restores topmost.
    win.setAlwaysOnTop.mockClear()
    await invoke(PET_IPC.open, primary, { generation: 2 })
    expect(win.setAlwaysOnTop).toHaveBeenCalledWith(true, process.platform === 'darwin' ? 'floating' : 'screen-saver')
    // Advancing timers with overlapping external window stays topmost because supervisor was reset on new generation.
    win.setAlwaysOnTop.mockClear()
    vi.advanceTimersByTime(600)
    expect(win.setAlwaysOnTop).not.toHaveBeenCalledWith(false)
  } finally {
    setForegroundWindowProbeForTest(undefined)
    delete (primary as Window & { getNativeWindowHandle?: () => Buffer }).getNativeWindowHandle
  }
})

it('P1-5: pushes viewport message on OS move/resize and preserves configuredBounds across display shrink and sizePercent increase', async () => {
  const large = { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1080 } }
  const small = { bounds: { x: 0, y: 0, width: 600, height: 900 }, workArea: { x: 0, y: 0, width: 600, height: 900 } }
  let activeDisplay = large
  const displaysSpy = vi.spyOn(screen, 'getAllDisplays').mockImplementation(() => [activeDisplay] as ReturnType<typeof screen.getAllDisplays>)
  const matchSpy = vi.spyOn(screen, 'getDisplayMatching').mockImplementation(() => activeDisplay as ReturnType<typeof screen.getDisplayMatching>)
  try {
    install()
    await invoke(PET_IPC.open, primary, {
      generation: 1,
      bounds: { x: 100, y: 100, width: 1000, height: 1000 },
      sizePercent: 20,
    })
    const win = windows[0]!
    win.resolveLoad()
    await invoke(PET_IPC.rendererReady, win)
    await flush()

    // 1. OS move/resize pushes { type: 'viewport', generation, viewport } to the renderer.
    win.webContents.send.mockClear()
    win.bounds = { ...win.bounds, x: win.bounds.x + 15, y: win.bounds.y + 30 }
    win.emit('move')
    expect(win.webContents.send).toHaveBeenCalledWith(PET_IPC.message, {
      type: 'viewport',
      generation: 1,
      viewport: win.bounds,
    })

    // 2. Display shrinks -> pet clamps to 320x320, then display widens back -> pet restores configured 1000x1000.
    const onDisplayChange = ipc.displayOn.mock.calls.find(([name]) => name === 'display-metrics-changed')?.[1]
    if (onDisplayChange === undefined) throw new Error('missing display-metrics-changed handler')
    activeDisplay = small
    onDisplayChange()
    const shrunk = await invoke(PET_IPC.rendererReady, win) as { layout: { bounds: { width: number; height: number } } }
    expect(shrunk.layout.bounds).toMatchObject({ width: 320, height: 320 })

    activeDisplay = large
    onDisplayChange()
    const restored = await invoke(PET_IPC.rendererReady, win) as { layout: { bounds: { width: number; height: number } } }
    expect(restored.layout.bounds).toMatchObject({ width: 1000, height: 1000 })

    // 3. Clamped by small sizePercent then increased even when caller echoes clamped placement bounds -> restores configured 1000x1000.
    await invoke(PET_IPC.open, primary, { generation: 1, sizePercent: 5 })
    expect((await invoke(PET_IPC.rendererReady, win) as { layout: { bounds: { width: number } } }).layout.bounds.width).toBe(256)
    await invoke(PET_IPC.open, primary, {
      generation: 1,
      bounds: { x: 100, y: 100, width: 256, height: 256 },
      sizePercent: 100,
    })
    const expanded = await invoke(PET_IPC.rendererReady, win) as { layout: { bounds: { width: number; height: number } } }
    expect(expanded.layout.bounds).toMatchObject({ width: 1000, height: 1000 })
  } finally {
    displaysSpy.mockRestore()
    matchSpy.mockRestore()
  }
})

it('forwards panic-hide command to main-process pet window to immediately release click-through and focus hotzones', async () => {
  install()
  await invoke(PET_IPC.open, primary, { generation: 1, bounds: { x: 100, y: 100, width: 320, height: 320 } })
  const win = windows[0]!
  win.resolveLoad()
  await invoke(PET_IPC.rendererReady, win)
  await flush()

  // Open menu/panel so window becomes focusable and interactive.
  await invoke(PET_IPC.rendererInput, win, {
    generation: 1,
    state: {
      interactive: true, dragging: false, menuOpen: true, panelOpen: true,
      body: { x: 100, y: 100, width: 120, height: 160 }, rects: [],
    },
  })
  expect(win.setFocusable).toHaveBeenLastCalledWith(true)

  // panic-hide(true) immediately releases focusable and forces click-through on the native window.
  await invoke(PET_IPC.command, primary, { kind: 'panic-hide', generation: 1, hidden: true })
  expect(win.setFocusable).toHaveBeenLastCalledWith(false)
  expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })
  expect(win.webContents.send).toHaveBeenCalledWith(PET_IPC.message, {
    type: 'command',
    command: { kind: 'panic-hide', generation: 1, hidden: true },
  })

  // panic-hide(false) re-enables live hit detection when renderer reports restored body hit box.
  const cursorSpy = vi.spyOn(screen, 'getCursorScreenPoint').mockReturnValue({ x: win.bounds.x + 150, y: win.bounds.y + 150 })
  try {
    await invoke(PET_IPC.command, primary, { kind: 'panic-hide', generation: 1, hidden: false })
    await invoke(PET_IPC.rendererInput, win, {
      generation: 1,
      state: {
        interactive: false, dragging: false, menuOpen: false,
        body: { x: 100, y: 100, width: 120, height: 160 }, rects: [],
      },
    })
    expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true })
    expect(win.webContents.send).toHaveBeenCalledWith(PET_IPC.message, {
      type: 'command',
      command: { kind: 'panic-hide', generation: 1, hidden: false },
    })
  } finally {
    cursorSpy.mockRestore()
  }
})
