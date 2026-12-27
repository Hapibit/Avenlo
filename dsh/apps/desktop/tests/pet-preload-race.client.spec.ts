// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { PetDesktopApi, PetDesktopBounds, PetDesktopMessage, PetRendererApi } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import { PET_IPC } from '../src/pet-ipc.ts'
import { createCoalescedPetMoveDispatcher, createDefaultBehavior } from '../src/client/pet-document-types.ts'
import { createPetMotionRunner, type PetMotionShape } from '../src/client/pet-motion-runner.ts'

type IpcListener = (event: unknown, message: unknown) => void

const electron = vi.hoisted(() => ({
  contextBridge: { exposeInMainWorld: vi.fn<(name: string, api: PetDesktopApi | PetRendererApi) => void>() },
  ipcRenderer: {
    invoke: vi.fn<(channel: string, payload?: unknown) => Promise<unknown>>(),
    on: vi.fn<(channel: string, listener: IpcListener) => void>(),
    off: vi.fn<(channel: string, listener: IpcListener) => void>(),
  },
}))
vi.mock('electron', () => electron)

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  vi.stubGlobal('process', { ...process, isMainFrame: true })
  vi.stubGlobal('location', new URL('dsh-app://pet/index.html'))
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function installPreloadApi(): Promise<{
  api: PetRendererApi
  received: unknown[]
  emitMain: (message: PetDesktopMessage) => void
  dispose: () => void
}> {
  await import('../src/preload-pet.ts')
  const api = electron.contextBridge.exposeInMainWorld.mock.calls[0]?.[1]
  if (!api || !('move' in api)) throw new Error('missing pet renderer API')
  const received: unknown[] = []
  const dispose = api.subscribe((message) => { received.push(message) })
  const handler = electron.ipcRenderer.on.mock.calls[0]?.[1]
  if (!handler) throw new Error('missing PET_IPC.message listener')
  return {
    api,
    received,
    emitMain: (message) => { handler({}, message) },
    dispose,
  }
}

it('drops stale in-flight transient viewport emission when superseded by a non-transient move', async () => {
  let resolveStaleTransient!: (value: unknown) => void
  const stalePromise = new Promise<unknown>((resolve) => { resolveStaleTransient = resolve })
  electron.ipcRenderer.invoke
    .mockImplementationOnce(() => stalePromise)
    .mockResolvedValueOnce(undefined)

  const { api, received, dispose } = await installPreloadApi()
  const staleMove = api.move(1, { x: 100, y: 100, width: 320, height: 320 }, { transient: true })
  await api.move(1, { x: 400, y: 200, width: 320, height: 320 }, { transient: false })

  resolveStaleTransient({ viewport: { x: -100, y: -100, width: 1720, height: 1280 } })
  await staleMove

  expect(received).toEqual([])
  dispose()
})

it('drops stale in-flight transient viewport emission when a fresh main layout or init arrives', async () => {
  let resolveFirst!: (value: unknown) => void
  let resolveSecond!: (value: unknown) => void
  electron.ipcRenderer.invoke
    .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve }))
    .mockImplementationOnce(() => new Promise((resolve) => { resolveSecond = resolve }))

  const { api, received, emitMain, dispose } = await installPreloadApi()
  const firstMove = api.move(1, { x: 100, y: 100, width: 320, height: 320 }, { transient: true })
  const freshLayout: PetDesktopMessage = {
    type: 'layout',
    generation: 1,
    layout: {
      bounds: { x: 500, y: 300, width: 320, height: 320 },
      viewport: { x: 0, y: 0, width: 1720, height: 1280 },
    },
  }
  emitMain(freshLayout)
  resolveFirst({ viewport: { x: -500, y: -200, width: 1720, height: 1280 } })
  await firstMove

  const secondMove = api.move(1, { x: 600, y: 300, width: 320, height: 320 }, { transient: true })
  const freshInit: PetDesktopMessage = {
    type: 'init',
    generation: 2,
    layout: {
      bounds: { x: 200, y: 200, width: 320, height: 320 },
      viewport: { x: 0, y: 0, width: 1720, height: 1280 },
    },
  }
  emitMain(freshInit)
  resolveSecond({ viewport: { x: 1200, y: 0, width: 1720, height: 1280 } })
  await secondMove

  expect(received).toEqual([freshLayout, freshInit])
  dispose()
})

it('drops older transient viewport emission when superseded by a newer transient move or ready()', async () => {
  let resolveOlder!: (value: unknown) => void
  let resolveNewer!: (value: unknown) => void
  let resolveBeforeReady!: (value: unknown) => void
  electron.ipcRenderer.invoke
    .mockImplementationOnce(() => new Promise((resolve) => { resolveOlder = resolve }))
    .mockImplementationOnce(() => new Promise((resolve) => { resolveNewer = resolve }))
    .mockImplementationOnce(() => new Promise((resolve) => { resolveBeforeReady = resolve }))
    .mockResolvedValueOnce({ generation: 2 })

  const { api, received, dispose } = await installPreloadApi()
  const older = api.move(1, { x: 100, y: 100, width: 320, height: 320 }, { transient: true })
  const newer = api.move(1, { x: 2000, y: 100, width: 320, height: 320 }, { transient: true })
  const newerViewport = { x: 1920, y: -100, width: 1720, height: 1280 }
  resolveOlder({ viewport: { x: -400, y: -100, width: 1720, height: 1280 } })
  resolveNewer({ viewport: newerViewport })
  await Promise.all([older, newer])
  expect(received).toEqual([{ type: 'viewport', generation: 1, viewport: newerViewport }])

  const beforeReady = api.move(1, { x: 2100, y: 100, width: 320, height: 320 }, { transient: true })
  await api.ready()
  resolveBeforeReady({ viewport: { x: 2500, y: 0, width: 1720, height: 1280 } })
  await beforeReady
  expect(received).toHaveLength(1)
  dispose()
})

it('invalidates in-flight transient coalescing epoch on non-transient move and reset()', async () => {
  let rejectStale!: (error: Error) => void
  let resolveStale2!: () => void
  const sent: Array<{ gen: number; bounds: PetDesktopBounds; transient?: boolean }> = []
  const onError = vi.fn()
  const sendMove = vi.fn((gen: number, bounds: PetDesktopBounds, transient?: boolean) => {
    sent.push({ gen, bounds, ...(transient === undefined ? {} : { transient }) })
    if (sent.length === 1) return new Promise<void>((_resolve, reject) => { rejectStale = reject })
    if (sent.length === 3) return new Promise<void>((resolve) => { resolveStale2 = resolve })
    return Promise.resolve()
  })
  const dispatcher = createCoalescedPetMoveDispatcher({
    canSend: () => true,
    sendMove,
    onError,
  })

  // Start transient 1, queue transient 2, then supersede with non-transient commit
  dispatcher.move(1, { x: 10, y: 10, width: 320, height: 320 }, true)
  dispatcher.move(1, { x: 20, y: 20, width: 320, height: 320 }, true)
  dispatcher.move(1, { x: 30, y: 30, width: 320, height: 320 }, false)
  // Subsequent transient after non-transient commit dispatches immediately without waiting for stale #1
  dispatcher.move(1, { x: 40, y: 40, width: 320, height: 320 }, true)
  dispatcher.move(1, { x: 50, y: 50, width: 320, height: 320 }, true)
  expect(sent).toEqual([
    { gen: 1, bounds: { x: 10, y: 10, width: 320, height: 320 }, transient: true },
    { gen: 1, bounds: { x: 30, y: 30, width: 320, height: 320 } },
    { gen: 1, bounds: { x: 40, y: 40, width: 320, height: 320 }, transient: true },
  ])

  // Stale #1 rejecting does NOT fire onError or disturb in-flight #3
  rejectStale(new Error('stale transient failure'))
  await Promise.resolve()
  await Promise.resolve()
  expect(onError).not.toHaveBeenCalled()
  expect(sent).toHaveLength(3)

  // reset() invalidates in-flight #3 so queued #50 is NOT flushed when #3 resolves
  dispatcher.reset()
  resolveStale2()
  await Promise.resolve()
  await Promise.resolve()
  expect(sent).toHaveLength(3)
  expect(PET_IPC.rendererMove).toBe('dsh:pet:renderer-move')
})

it('finishDrag commits non-transient resting position when startFlight returns false', () => {
  let now = 1000
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  const container = document.createElement('div')
  const body = document.createElement('div')
  const element = document.createElement('div')
  const squashLayer = document.createElement('div')
  element.append(squashLayer)
  const normalScreen = { x: 200, y: 150 }
  const moveNative = vi.fn()
  const rafQueue: Array<(time: number) => void> = []
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
    rafQueue.push(cb)
    return rafQueue.length
  })
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})

  const shape: PetMotionShape = {
    appearance: { generation: 1, catalog: { actions: [] } },
    element,
    squashLayer,
    disposed: false,
    facing: 'left',
    sleep: 'awake',
    ambient: undefined,
    motion: undefined,
    motionFrame: undefined,
    lastPressAt: 0,
    justDraggedUntil: 0,
    squashAnimation: undefined,
    behavior: createDefaultBehavior(),
  }
  const runner = createPetMotionRunner({
    view: window,
    container,
    body,
    getCurrent: () => shape,
    getDisplays: () => [],
    getNormalScreen: () => normalScreen,
    getNormalWindow: () => ({ width: 240, height: 240 }),
    setNormalScreen: (x, y) => { normalScreen.x = x; normalScreen.y = y },
    workAreas: () => [],
    syncLivingRigState: () => {},
    stopAmbient: () => {},
    cancelHostCommands: () => {},
    playLocal: () => false,
    resumeWork: () => {},
    isInteractiveBubbleLock: () => false,
    setStatus: () => {},
    onWallImpact: () => ({
      state: {
        affection: 0.5,
        patience: 0.5,
        mischief: 0,
        sleepiness: 0,
        phase: 'normal',
        updatedAt: 0,
        lastTailSlapAt: 0,
        pokeCountInWindow: 0,
      },
      preferredActions: [],
      heartPulse: false,
    }),
    applyAffectReaction: () => {},
    moveNative,
    syncInput: () => {},
  })

  runner.beginDragPress(shape, new MouseEvent('pointerdown', { screenX: 300, screenY: 250 }), () => {})
  now += 16
  runner.stepDragPointerMove(shape, shape.motion as Extract<NonNullable<PetMotionShape['motion']>, { kind: 'drag' }>,
    new MouseEvent('pointermove', { screenX: 460, screenY: 250 }))
  now += 16
  runner.stepDragPointerMove(shape, shape.motion as Extract<NonNullable<PetMotionShape['motion']>, { kind: 'drag' }>,
    new MouseEvent('pointermove', { screenX: 620, screenY: 250 }))

  // Run one drag frame so x advances transiently without settling (pendingTransientCommit = true)
  const firstFrame = rafQueue.shift()
  expect(firstFrame).toBeDefined()
  firstFrame?.(now)
  expect(moveNative).toHaveBeenLastCalledWith(1, expect.objectContaining({ width: 240, height: 240 }), true, undefined)
  const dragState = shape.motion as Extract<NonNullable<PetMotionShape['motion']>, { kind: 'drag' }>
  expect(dragState.pendingTransientCommit).toBe(true)
  // Align target to current rounded position so finishDrag's immediate dragStep has moved === false,
  // leaving pendingTransientCommit === true when velocity triggers startFlight (which returns false for empty workAreas).
  dragState.targetX = Math.round(dragState.x)
  dragState.targetY = Math.round(dragState.y)
  const restingX = Math.round(dragState.x)
  const restingY = Math.round(dragState.y)
  moveNative.mockClear()

  runner.finishDrag(shape, false, () => {})

  expect(shape.motion).toBeUndefined()
  expect(moveNative).toHaveBeenCalledTimes(1)
  expect(moveNative).toHaveBeenCalledWith(1, { x: restingX, y: restingY, width: 240, height: 240 }, false, undefined)
  expect(normalScreen).toEqual({ x: restingX, y: restingY })
})

it('prefers the .is-front video with src in startMove and throttles syncInput during flight/move/walk-to', () => {
  let now = 2000
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  const container = document.createElement('div')
  const body = document.createElement('div')
  const element = document.createElement('div')
  const squashLayer = document.createElement('div')
  const staleBack = document.createElement('video')
  Object.defineProperty(staleBack, 'currentSrc', { configurable: true, value: 'blob:stale-back' })
  Object.defineProperty(staleBack, 'duration', { configurable: true, value: 99 })
  Object.defineProperty(staleBack, 'currentTime', { configurable: true, value: 0 })
  Object.defineProperty(staleBack, 'paused', { configurable: true, value: true })
  const activeFront = document.createElement('video')
  activeFront.className = 'is-front'
  Object.defineProperty(activeFront, 'currentSrc', { configurable: true, value: 'blob:active-front' })
  Object.defineProperty(activeFront, 'duration', { configurable: true, value: 1 })
  Object.defineProperty(activeFront, 'currentTime', { configurable: true, value: 0.95 })
  Object.defineProperty(activeFront, 'paused', { configurable: true, value: false })
  squashLayer.append(staleBack, activeFront)
  element.append(squashLayer)
  document.body.append(element)

  const normalScreen = { x: 400, y: 200 }
  const moveNative = vi.fn()
  const syncInput = vi.fn()
  const rafQueue: Array<(time: number) => void> = []
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
    rafQueue.push(cb)
    return rafQueue.length
  })
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})
  vi.spyOn(Math, 'random').mockReturnValue(0.5)

  const shape: PetMotionShape = {
    appearance: { generation: 1, catalog: { actions: [] } },
    element,
    squashLayer,
    disposed: false,
    facing: 'right',
    sleep: 'awake',
    ambient: undefined,
    motion: undefined,
    motionFrame: undefined,
    lastPressAt: 0,
    justDraggedUntil: 0,
    squashAnimation: undefined,
    behavior: createDefaultBehavior(),
  }
  const area = { x: 0, y: 0, width: 1920, height: 1080 }
  const runner = createPetMotionRunner({
    view: window,
    container,
    body,
    getCurrent: () => shape,
    getDisplays: () => [{ bounds: area, workArea: area }],
    getNormalScreen: () => normalScreen,
    getNormalWindow: () => ({ width: 240, height: 240 }),
    setNormalScreen: (x, y) => { normalScreen.x = x; normalScreen.y = y },
    workAreas: () => [area],
    syncLivingRigState: () => {},
    stopAmbient: () => {},
    cancelHostCommands: () => {},
    playLocal: () => false,
    resumeWork: () => {},
    isInteractiveBubbleLock: () => false,
    setStatus: () => {},
    onWallImpact: () => ({
      state: {
        affection: 0.5, patience: 0.5, mischief: 0, sleepiness: 0, phase: 'normal',
        updatedAt: 0, lastTailSlapAt: 0, pokeCountInWindow: 0,
      },
      preferredActions: [],
      heartPulse: false,
    }),
    applyAffectReaction: () => {},
    moveNative,
    syncInput,
  })

  // 1. startMove must pick activeFront (duration=1, currentTime=0.95 -> progress=1 immediately) rather than staleBack (duration=99)
  runner.startMove(shape, { minDist: 80, maxDist: 80, margin: 20, leadSec: 0.05, tailSec: 0.05 })
  expect(shape.motion?.kind).toBe('move')
  now += 16
  rafQueue.shift()?.(now)
  expect(shape.motion).toBeUndefined()
  expect(syncInput).toHaveBeenCalled()

  // 2. startFlight throttles syncInput (~100ms) while flying across the screen so catch-score clicks track the moving body
  syncInput.mockClear()
  rafQueue.length = 0
  expect(runner.startFlight(shape, 900, 0, { x: 400, y: 200 })).toBe(true)
  for (let i = 0; i < 12; i += 1) {
    now += 25
    rafQueue.shift()?.(now)
  }
  expect(syncInput.mock.calls.length).toBeGreaterThanOrEqual(2)
  expect(syncInput.mock.calls.length).toBeLessThanOrEqual(4)
  runner.stopMotion(shape)
  element.remove()
})
