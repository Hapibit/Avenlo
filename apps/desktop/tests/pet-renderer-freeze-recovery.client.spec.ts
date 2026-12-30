// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import type { PetDesktopAppearance, PetDesktopMessage, PetRendererApi } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type {
  PetPlayer, PetPlayerAppearance, PetPlayerOptions,
} from '@deepseek-ai/dsh-client-ui-avenlo-pet/player'
import { mountPetDocument } from '../src/client/pet-document.ts'
import { createPetLayoutController } from '../src/client/pet-document-layout.ts'
import { createPetDomTree } from '../src/client/pet-document-dom.ts'
import { createInitialPetDocumentState, type DesktopPetHudMessage, type Shape } from '../src/client/pet-document-types.ts'
import { createPetMotionRunner } from '../src/client/pet-motion-runner.ts'
import {
  DEFAULT_PHYSICS, nearestIndex, throwSpace, toPhysicsParams, type Rect,
} from '../src/client/pet-motion/index.ts'
import { createViewportMoveBridge, pruneFailedLocals } from '../src/client/pet-motion/document-wiring.ts'

const flush = async (): Promise<void> => {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

const makeAppearance = (overrides?: Partial<PetDesktopAppearance>): PetDesktopAppearance => ({
  generation: 1,
  requestId: 'prepare-1',
  appearanceId: 'dragon',
  appearanceVersion: 'v1',
  appearanceRevision: 1,
  assets: [
    { name: 'idle', role: 'idle', mime: 'video/webm', dataBase64: btoa('idle'), digest: '0'.repeat(64) },
    { name: 'wave', role: 'action', mime: 'video/webm', dataBase64: btoa('wave'), digest: '0'.repeat(64) },
  ],
  catalog: {
    actions: [
      { name: 'idle', role: 'idle', pool: 'idle' },
      { name: 'wave', role: 'action', pool: 'click' },
      { name: 'talk', role: 'speaking', pool: 'event', category: 'workStatus' },
      { name: 'sleep-start', role: 'action', pool: 'sleep', sleepPhase: 'start' },
      { name: 'sleep-loop', role: 'action', pool: 'sleep', sleepPhase: 'loop' },
      { name: 'sleep-end', role: 'action', pool: 'sleep', sleepPhase: 'end' },
      { name: '期待开饭', role: 'action', pool: 'category', category: 'feed' },
      { name: '拆礼物', role: 'action', pool: 'category', category: 'feed' },
      { name: 'drag', role: 'action', pool: 'drag' },
      { name: 'walk-clip', role: 'action', pool: 'move', movement: { minDist: 80, maxDist: 120, margin: 20, leadSec: 0, tailSec: 0 } },
    ],
    scheduler: { top: { idle: 10, turn: 0, move: 0 }, categories: { feed: 10 } },
  },
  ...overrides,
})

const cleanups: (() => void)[] = []

afterEach(() => {
  vi.useRealTimers()
  for (const cleanup of cleanups.splice(0)) cleanup()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

interface MountedFixture {
  container: HTMLElement
  api: {
    ready: Mock<PetRendererApi['ready']>
    report: Mock<PetRendererApi['report']>
    input: Mock<PetRendererApi['input']>
    move: Mock<PetRendererApi['move']>
    subscribe: Mock<PetRendererApi['subscribe']>
  }
  players: {
    options: PetPlayerOptions
    resolve: () => void
    reject: (error: Error) => void
    setAppearance: Mock<(input: PetPlayerAppearance) => Promise<void>>
    play: Mock<PetPlayer['play']>
    cancel: Mock<(commandId: string) => void>
    dispose: Mock<() => void>
  }[]
  setHidden: (hidden: boolean) => void
  dispatch: (message: PetDesktopMessage | DesktopPetHudMessage) => void
  mounted: { dispose(): void }
}

async function mountActivated(loaded = makeAppearance()): Promise<MountedFixture> {
  const container = document.createElement('main')
  document.body.append(container)
  let docHidden = false
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => docHidden)
  let listener: ((message: PetDesktopMessage | DesktopPetHudMessage) => void) | undefined
  const api = {
    ready: vi.fn<PetRendererApi['ready']>(async () => ({ generation: 1, identity: { petId: 'alpha', ownerEpoch: 'epoch-1' } })),
    report: vi.fn<PetRendererApi['report']>(async () => {}),
    input: vi.fn<PetRendererApi['input']>(async () => {}),
    move: vi.fn<PetRendererApi['move']>(async () => {}),
    subscribe: vi.fn<PetRendererApi['subscribe']>((callback) => {
      listener = callback as (message: PetDesktopMessage | DesktopPetHudMessage) => void
      return () => { listener = undefined }
    }),
  }
  const players: MountedFixture['players'] = []
  const mounted = mountPetDocument(container, api, {
    loadTimeoutMs: 100,
    createPlayer: (options) => {
      let resolve!: () => void
      let reject!: (error: Error) => void
      const preparing = new Promise<void>((res, rej) => { resolve = res; reject = rej })
      const player = {
        options,
        resolve: () => { resolve() },
        reject: (error: Error) => { reject(error) },
        setAppearance: vi.fn<(input: PetPlayerAppearance) => Promise<void>>(() => preparing),
        play: vi.fn<PetPlayer['play']>(() => ({ accepted: true })),
        cancel: vi.fn<(commandId: string) => void>(),
        dispose: vi.fn<() => void>(),
      }
      players.push(player)
      return player
    },
  })
  cleanups.push(() => { mounted.dispose() })
  await flush()
  listener?.({ type: 'appearance', appearance: loaded })
  players[0]!.resolve()
  await flush()
  listener?.({ type: 'activate', generation: 1, requestId: loaded.requestId, appearanceRevision: loaded.appearanceRevision })
  return {
    container,
    api,
    players,
    setHidden: (hidden) => { docHidden = hidden },
    dispatch: (message) => { listener?.(message) },
    mounted,
  }
}

const pointer = (type: string, x: number, y: number, buttons: number, button = 0): MouseEvent => (
  new MouseEvent(type, { bubbles: true, screenX: x, screenY: y, button, buttons })
)

describe('P0: viewport hysteresis inset & pendingViewportToken recovery', () => {
  it('uses bodyVerticalInset in willShiftViewport so near-floor/ceiling moves do not freeze anchor, and releases pending token on 250ms timeout', () => {
    vi.useFakeTimers()
    const container = document.createElement('main')
    document.body.append(container)
    const dom = createPetDomTree(document, window, () => '大肥鱼')
    container.append(dom.anchor)
    const state = createInitialPetDocumentState()
    state.displays = [{ bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 } }]
    const layoutCtrl = createPetLayoutController({
      document, view: window, container, dom, state,
      bodyBox: () => ({ width: 462, height: 260, offsetX: 0, offsetY: 101 }),
      motionSpace: box => throwSpace({
        areas: [{ x: 0, y: 0, width: 1920, height: 1040 }], size: box.width, height: box.height, sideAllow: 0,
      }),
      displayPanels: () => [{ x: 0, y: 0, width: 1920, height: 1080 }],
      stopMotion: () => {},
      moveWindow: () => {},
      isAffectUpset: () => false,
      syncStatusPill: () => {},
      layoutMenu: () => {},
      requestInputSync: () => {},
    })
    layoutCtrl.applyLayout({
      bounds: { x: 400, y: 463, width: 462, height: 462 },
      viewport: { x: 0, y: 0, width: 1920, height: 1040 },
    })

    // Near floor: raw targetY + 462 = 1041 > 1040, but bodyBottom = targetY + 462 - 101 = 940 <= 1040 -> must NOT defer transform!
    const nearFloorToken = layoutCtrl.prepareViewportMove(430, 579, { width: 462, height: 462 })
    expect(nearFloorToken).toBeUndefined()
    expect(dom.anchor.style.transform).toBe('translate3d(30px, 116px, 0)')

    // Near ceiling: raw targetY = -80 < 0, but bodyTop = -80 + 101 = 21 >= 0 -> must NOT defer transform!
    const nearCeilingToken = layoutCtrl.prepareViewportMove(440, -80, { width: 462, height: 462 })
    expect(nearCeilingToken).toBeUndefined()
    expect(dom.anchor.style.transform).toBe('translate3d(40px, -543px, 0)')

    // True viewport overflow defers transform, then 250ms safety timeout releases it if IPC never responds
    const shiftToken = layoutCtrl.prepareViewportMove(1800, 463, { width: 462, height: 462 })
    expect(shiftToken).toBeDefined()
    expect(dom.anchor.style.transform).toBe('translate3d(40px, -543px, 0)')
    vi.advanceTimersByTime(250)
    expect(dom.anchor.style.transform).toBe('translate3d(1400px, 0px, 0)')

    layoutCtrl.clearPendingLayout()
    layoutCtrl.edgePeek.dispose()
  })

  it('confirmViewportSync always settles when createViewportMoveBridge skips stale generation or api.move rejects', async () => {
    const state = createInitialPetDocumentState()
    state.generation = 2
    const confirmViewportSync = vi.fn()
    const syncViewport = vi.fn()
    const layoutStub = { confirmViewportSync, syncViewport }
    const api: PetRendererApi = {
      ready: vi.fn(async () => ({ generation: 2 })),
      report: vi.fn(async () => {}),
      input: vi.fn(async () => {}),
      move: vi.fn(async () => { throw new Error('ipc-down') }),
      subscribe: vi.fn(() => () => {}),
    }
    const bridge = createViewportMoveBridge({
      api,
      state,
      getLayoutCtrl: () => layoutStub,
      setStatus: () => {},
    })

    // Stale generation skips sendMove and must immediately release viewport token
    bridge.move(1, { x: 10, y: 10, width: 200, height: 200 }, true, 7)
    expect(confirmViewportSync).toHaveBeenCalledWith(7)

    // Rejected move must also release viewport token in finally / onError
    confirmViewportSync.mockClear()
    bridge.move(2, { x: 20, y: 20, width: 200, height: 200 }, false, 8)
    await flush()
    expect(confirmViewportSync).toHaveBeenCalledWith(8)
  })
})

describe('P0: pointer press clip-end, soft-sleep stop, file-drag preview & playLocal/applyWork recovery', () => {
  it('resumes idle & ambient scheduling when a non-looping clip ends during an un-dragged pointer press', async () => {
    vi.useFakeTimers()
    const { container, players } = await mountActivated()
    const body = container.querySelector<HTMLElement>('[data-pet-body]')!

    // Trigger non-looping click clip (`wave`)
    body.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }))
    const waveCmd = players[0]!.play.mock.calls.at(-1)?.[0]
    expect(waveCmd?.name).toBe('wave')

    // User holds mouse down without dragging while `wave` finishes
    body.dispatchEvent(pointer('pointerdown', 200, 200, 1))
    players[0]!.play.mockClear()
    players[0]!.options.onReceipt({ ...waveCmd!, status: 'ended' })
    // Blocked during press, so no idle started yet
    expect(players[0]!.play).not.toHaveBeenCalled()

    // Release without dragging (no click event emitted, e.g. pointerup outside body)
    window.dispatchEvent(pointer('pointerup', 201, 200, 0))
    expect(players[0]!.play).toHaveBeenCalledWith(expect.objectContaining({ name: 'idle' }), { local: true, loop: true })
  })

  it('endSoftSleep stops the looping sleep clip before resuming idle', async () => {
    const { dispatch, players } = await mountActivated()
    dispatch({ type: 'command', command: { kind: 'soft-sleep', generation: 1, sleeping: true } })
    const startCmd = players[0]!.play.mock.calls.at(-1)?.[0]
    expect(startCmd?.name).toBe('sleep-start')
    players[0]!.options.onReceipt({ ...startCmd!, status: 'ended' })
    const loopCmd = players[0]!.play.mock.calls.at(-1)?.[0]
    expect(loopCmd?.name).toBe('sleep-loop')

    players[0]!.cancel.mockClear()
    players[0]!.play.mockClear()
    dispatch({ type: 'command', command: { kind: 'soft-sleep', generation: 1, sleeping: false } })
    expect(players[0]!.cancel).toHaveBeenCalledWith(loopCmd!.commandId)
    expect(players[0]!.play).toHaveBeenCalledWith(expect.objectContaining({ name: 'idle' }), { local: true, loop: true })
  })

  it('stops looping external drag preview clip on drag abandon and on organize drop', async () => {
    vi.useFakeTimers()
    const { container, players } = await mountActivated()
    const file = new File(['hello'], 'notes.txt', { type: 'text/plain' })
    const dt = { types: ['Files'], files: [file], items: [{ kind: 'file', type: 'text/plain' }], dropEffect: 'none' }

    const dispatchDrag = (target: EventTarget, type: string): void => {
      const ev = new Event(type, { bubbles: true, cancelable: true })
      Object.defineProperty(ev, 'dataTransfer', { value: dt })
      target.dispatchEvent(ev)
    }

    // 1. Drag enter -> looping `期待开饭`, drag leave -> must cancel preview clip and resume idle
    dispatchDrag(container, 'dragenter')
    const previewCmd = players[0]!.play.mock.calls.at(-1)?.[0]
    expect(previewCmd?.name).toBe('期待开饭')
    players[0]!.cancel.mockClear()
    players[0]!.play.mockClear()
    dispatchDrag(container, 'dragleave')
    expect(players[0]!.cancel).toHaveBeenCalledWith(previewCmd!.commandId)
    expect(players[0]!.play).toHaveBeenCalledWith(expect.objectContaining({ name: 'idle' }), { local: true, loop: true })

    // 2. Drag enter -> drop onto organize pill (playEat === false) -> must cancel preview clip and resume idle
    dispatchDrag(container, 'dragenter')
    const previewCmd2 = players[0]!.play.mock.calls.at(-1)?.[0]
    expect(previewCmd2?.name).toBe('期待开饭')
    players[0]!.cancel.mockClear()
    players[0]!.play.mockClear()
    const organizePill = container.querySelector<HTMLElement>('[data-pet-drop-mode="organize"]')!
    dispatchDrag(organizePill, 'drop')
    expect(players[0]!.cancel).toHaveBeenCalledWith(previewCmd2!.commandId)
    expect(players[0]!.play).toHaveBeenCalledWith(expect.objectContaining({ name: 'idle' }), { local: true, loop: true })
  })

  it('preserves scheduler on playLocal rejection and resets terminal applyWork lock when clip is missing or rejected', async () => {
    vi.useFakeTimers()
    const noWorkAppearance = makeAppearance({
      catalog: {
        actions: [
          { name: 'idle', role: 'idle', pool: 'idle' },
          { name: 'wave', role: 'action', pool: 'click' },
          { name: 'cheer', role: 'action', pool: 'category', category: 'fun' },
        ],
        scheduler: { top: { idle: 0, turn: 0, move: 0 }, action: 100, categories: { fun: 100 } },
      },
    })
    const { dispatch, players } = await mountActivated(noWorkAppearance)
    dispatch({
      type: 'command',
      command: {
        kind: 'behavior',
        generation: 1,
        frequency: { idle: 0, turn: 0, move: 0, action: 100 },
        physics: {
          gravity: 1400, elasticity: 0.78, friction: 2.5, force: 1,
          topBounce: true, petCollision: true, collisionShake: false, tiltGravity: true, shakeThrow: true,
        },
        switches: { clickSound: false, notifications: false, lockScreen: false, tray: true },
        fixed: false,
      },
    })

    // Terminal work ('success') with no workStatus action must reset work.state='idle' so ambient scheduling continues!
    dispatch({ type: 'command', command: { kind: 'work', generation: 1, state: 'success', task: '构建完成' } })
    const idleCmd = players[0]!.play.mock.calls.at(-1)?.[0]
    expect(idleCmd?.name).toBe('idle')
    players[0]!.options.onReceipt({ ...idleCmd!, status: 'playing' })

    // Reject next playLocal attempt -> schedule timer must stay alive and retry after AMBIENT_RETRY_MS
    players[0]!.play.mockClear()
    players[0]!.play.mockReturnValueOnce({ accepted: false, reason: 'busy' })
    vi.advanceTimersByTime(9_000)
    expect(players[0]!.play).toHaveBeenCalledWith(expect.objectContaining({ name: 'cheer' }), { local: true, loop: false })

    // Retry fires 1_500ms later and succeeds!
    players[0]!.play.mockClear()
    vi.advanceTimersByTime(1_600)
    expect(players[0]!.play).toHaveBeenCalledWith(expect.objectContaining({ name: 'cheer' }), { local: true, loop: false })
  })
})

describe('P1: speaking watchdog, multi-button/uncaptured drag, flight NaN safety & secondary safeguards', () => {
  it('expires stuck speaking state after 45s watchdog and resumes idle playback', async () => {
    vi.useFakeTimers()
    const { container, dispatch, players } = await mountActivated()
    dispatch({ type: 'notice', generation: 1, text: '正在播报…' })
    dispatch({ type: 'command', command: { kind: 'speaking', generation: 1, speaking: true, level: 0.6 } })
    const shapeEl = container.querySelector<HTMLElement>('[data-pet-shape="current"]')!
    const bubble = container.querySelector<HTMLElement>('.pet-bubble')!
    expect(shapeEl.dataset.speaking).toBe('true')
    expect(bubble.dataset.bubblePaused).toBe('true')

    // Refreshing speech level at 30s extends the 45s watchdog
    vi.advanceTimersByTime(30_000)
    dispatch({ type: 'command', command: { kind: 'speaking', generation: 1, speaking: true, level: 0.4 } })
    vi.advanceTimersByTime(30_000)
    expect(shapeEl.dataset.speaking).toBe('true')

    // 15s more (45s since last update) -> watchdog releases speaking & speakingHold and resumes idle!
    players[0]!.play.mockClear()
    vi.advanceTimersByTime(15_100)
    expect(shapeEl.dataset.speaking).toBeUndefined()
    expect(bubble.dataset.bubblePaused).toBeUndefined()
    expect(players[0]!.play).toHaveBeenCalledWith(expect.objectContaining({ name: 'idle' }), { local: true, loop: true })
  })

  it('finishes drag on multi-button left-release (buttons=2) and via watchdog when setPointerCapture throws', async () => {
    vi.useFakeTimers()
    const { container } = await mountActivated()
    const body = container.querySelector<HTMLElement>('[data-pet-body]')!

    // 1. Multi-button chord: left down (buttons=1) -> move -> left released while right held (buttons=2)
    body.dispatchEvent(pointer('pointerdown', 200, 200, 1))
    window.dispatchEvent(pointer('pointermove', 230, 200, 1))
    expect(container.dataset.petMotion).toBe('drag')
    window.dispatchEvent(pointer('pointermove', 235, 200, 2))
    expect(container.dataset.petMotion).toBe('idle')

    // 2. Failed setPointerCapture -> bounded inactivity watchdog releases stuck drag
    Object.defineProperty(body, 'setPointerCapture', {
      configurable: true,
      value: () => { throw new DOMException('capture failed', 'NotFoundError') },
    })
    const downEv = pointer('pointerdown', 200, 200, 1)
    Object.defineProperty(downEv, 'pointerId', { value: 9 })
    body.dispatchEvent(downEv)
    window.dispatchEvent(pointer('pointermove', 230, 200, 1))
    expect(container.dataset.petMotion).toBe('drag')
    vi.advanceTimersByTime(5_100)
    expect(container.dataset.petMotion).toBe('idle')
  })

  it('clears stuck renderer drag and resumes idle playback when main sends drag-cancel IPC', async () => {
    vi.useFakeTimers()
    const { container, dispatch, players } = await mountActivated()
    const body = container.querySelector<HTMLElement>('[data-pet-body]')!

    // Enter active drag with pointer capture succeeding (so renderer inactivity watchdog is NOT armed)
    Object.defineProperty(body, 'setPointerCapture', { configurable: true, value: vi.fn() })
    const downEv = pointer('pointerdown', 200, 200, 1)
    Object.defineProperty(downEv, 'pointerId', { value: 11 })
    body.dispatchEvent(downEv)
    window.dispatchEvent(pointer('pointermove', 240, 220, 1))
    expect(container.dataset.petMotion).toBe('drag')

    // Stale generation drag-cancel must be ignored
    dispatch({ type: 'drag-cancel', generation: 99 })
    expect(container.dataset.petMotion).toBe('drag')

    // Matching generation drag-cancel clears drag state and resumes idle loop
    players[0]!.play.mockClear()
    dispatch({ type: 'drag-cancel', generation: 1 })
    expect(container.dataset.petMotion).toBe('idle')
    expect(players[0]!.play).toHaveBeenCalledWith(expect.objectContaining({ name: 'idle' }), { local: true, loop: true })
  })

  it('guards physics params, nearestIndex, and flight rAF step against NaN / RangeError without deadlocking shape.motion', () => {
    vi.useFakeTimers()
    const sanitized = toPhysicsParams({
      gravity: Number.NaN, elasticity: Number.POSITIVE_INFINITY, friction: Number.NaN, force: Number.NaN,
      topBounce: true, petCollision: false, collisionShake: false, tiltGravity: false, shakeThrow: false,
    })
    expect(sanitized).toEqual(DEFAULT_PHYSICS)

    const areas: Rect[] = [{ x: 0, y: 0, width: 1920, height: 1080 }]
    expect(nearestIndex(areas, Number.NaN, 100)).toBe(0)
    expect(nearestIndex([], Number.NaN, 100)).toBe(-1)

    const container = document.createElement('div')
    const body = document.createElement('div')
    const element = document.createElement('div')
    const squashLayer = document.createElement('div')
    const resumeWork = vi.fn()
    const shape: Shape = {
      appearance: makeAppearance(),
      element,
      squashLayer,
      player: {
        setAppearance: vi.fn(async () => {}),
        play: vi.fn((): { accepted: true } | { accepted: false; reason: string } => ({ accepted: true })),
        cancel: vi.fn(),
        dispose: vi.fn(),
      },
      commands: new Map(),
      prepared: true,
      disposed: false,
      facing: 'left',
      sleep: 'awake',
      lastAction: undefined,
      ambient: undefined,
      ambientIdle: undefined,
      flipFacingOnEnd: false,
      timer: undefined,
      motion: undefined,
      motionFrame: undefined,
      lastPressAt: 0,
      justDraggedUntil: 0,
      squashAnimation: undefined,
      callSpeaking: false,
      callAmbient: undefined,
      failedLocals: new Set(),
      sleepTransition: false,
      behavior: {
        frequency: { idle: 30, turn: 10, move: 14, action: 46 },
        physics: {
          gravity: 1400, elasticity: 0.78, friction: 2.5, force: 1,
          topBounce: true, petCollision: true, collisionShake: false, tiltGravity: true, shakeThrow: true,
        },
        switches: { clickSound: false, notifications: false, lockScreen: false, tray: true },
        fixed: false,
      },
      work: { state: 'idle', task: null, local: undefined },
    }
    let badMoveOnce = true
    const runner = createPetMotionRunner<Shape>({
      view: window,
      container,
      body,
      getCurrent: () => shape,
      getDisplays: () => [{ bounds: areas[0]!, workArea: areas[0]! }],
      getNormalScreen: () => ({ x: 400, y: 200 }),
      getNormalWindow: () => ({ width: 320, height: 320 }),
      setNormalScreen: () => {},
      workAreas: () => areas,
      syncLivingRigState: () => {},
      stopAmbient: () => {},
      cancelHostCommands: () => {},
      playLocal: () => true,
      resumeWork,
      isInteractiveBubbleLock: () => false,
      setStatus: () => {},
      onWallImpact: () => ({
        state: {
          phase: 'normal',
          patience: 1,
          pokeCountInWindow: 0,
          affection: 0.5,
          mischief: 0.2,
          sleepiness: 0.1,
          updatedAt: 0,
          lastTailSlapAt: 0,
        },
        heartPulse: false,
        preferredActions: [],
      }),
      applyAffectReaction: () => {},
      moveNative: () => {
        if (badMoveOnce) {
          badMoveOnce = false
          throw new RangeError('synthetic flight fault')
        }
      },
      syncInput: () => {},
    })

    expect(runner.startFlight(shape, Number.NaN, 100)).toBe(false)
    expect(runner.startFlight(shape, 400, -200)).toBe(true)
    expect(shape.motion?.kind).toBe('flight')
    vi.advanceTimersToNextFrame()
    expect(shape.motion).toBeUndefined()
    expect(resumeWork).toHaveBeenCalledWith(shape)
  })

  it('requests input sync on visibility:true, times out stalled asset fetch at 15s, and wakes paused video on visibilitychange', async () => {
    vi.useFakeTimers()
    const { container, api, dispatch, players, setHidden } = await mountActivated()

    // 1. visibility: false -> visibility: true must call api.input so hit-test regions recover
    dispatch({ type: 'visibility', visible: false })
    api.input.mockClear()
    dispatch({ type: 'visibility', visible: true })
    expect(api.input).toHaveBeenCalled()

    // 2. Stalled assetUrl fetch times out after 15_000ms and reports prepared ok:false
    vi.spyOn(window, 'fetch').mockImplementation(() => new Promise<Response>(() => {}))
    api.report.mockClear()
    dispatch({
      type: 'appearance-begin',
      appearance: {
        generation: 1,
        requestId: 'req-timeout-1',
        appearanceId: 'dragon',
        appearanceVersion: 'v1',
        appearanceRevision: 2,
        catalog: makeAppearance().catalog,
      },
    })
    dispatch({
      type: 'appearance-asset',
      generation: 1,
      requestId: 'req-timeout-1',
      appearanceRevision: 2,
      asset: { name: 'idle', role: 'idle', mime: 'video/webm', dataBase64: '', digest: '0'.repeat(64), assetUrl: 'https://pet.local/hang.webm' },
    })
    await vi.advanceTimersByTimeAsync(15_100)
    await flush()
    expect(api.report).toHaveBeenCalledWith(expect.objectContaining({
      type: 'prepared',
      requestId: 'req-timeout-1',
      ok: false,
      reason: 'asset-fetch-failed',
    }))

    // 3. Re-activate and test visibilitychange true -> false waking paused <video> and resuming playback
    dispatch({ type: 'appearance', appearance: makeAppearance({ requestId: 'prepare-3', appearanceRevision: 3 }) })
    players.at(-1)!.resolve()
    await flush()
    dispatch({ type: 'activate', generation: 1, requestId: 'prepare-3', appearanceRevision: 3 })
    const frontVideo = container.querySelector<HTMLVideoElement>('[data-pet-shape="current"] video')!
    frontVideo.classList.add('is-front')
    frontVideo.setAttribute('src', 'blob:idle')
    Object.defineProperty(frontVideo, 'paused', { configurable: true, value: true })
    const playSpy = vi.spyOn(frontVideo, 'play').mockResolvedValue()
    players.at(-1)!.play.mockClear()
    setHidden(true)
    document.dispatchEvent(new Event('visibilitychange'))
    setHidden(false)
    document.dispatchEvent(new Event('visibilitychange'))
    expect(playSpy).toHaveBeenCalledTimes(1)
    expect(players.at(-1)!.play).toHaveBeenCalledWith(expect.objectContaining({ name: 'idle' }), { local: true, loop: true })
  })

  it('self-heals failedLocals after 60s cooldown or full pool exhaustion and clears edgePeekWindowX on SUPPRESSED', () => {
    const mockShape: Shape = {
      appearance: makeAppearance(),
      element: document.createElement('div'),
      squashLayer: document.createElement('div'),
      player: {
        setAppearance: vi.fn(async () => {}),
        play: vi.fn((): { accepted: true } | { accepted: false; reason: string } => ({ accepted: true })),
        cancel: vi.fn(),
        dispose: vi.fn(),
      },
      commands: new Map(),
      prepared: true,
      disposed: false,
      facing: 'left',
      sleep: 'awake',
      lastAction: undefined,
      ambient: undefined,
      ambientIdle: undefined,
      flipFacingOnEnd: false,
      timer: undefined,
      motion: undefined,
      motionFrame: undefined,
      lastPressAt: 0,
      justDraggedUntil: 0,
      squashAnimation: undefined,
      callSpeaking: false,
      callAmbient: undefined,
      failedLocals: new Set(['期待开饭']),
      failedLocalsAt: new Map([['期待开饭', 1_000]]),
      sleepTransition: false,
      behavior: {
        frequency: { idle: 30, turn: 10, move: 14, action: 46 },
        physics: {
          gravity: 1400, elasticity: 0.78, friction: 2.5, force: 1,
          topBounce: true, petCollision: true, collisionShake: false, tiltGravity: true, shakeThrow: true,
        },
        switches: { clickSound: false, notifications: false, lockScreen: false, tray: true },
        fixed: false,
      },
      work: { state: 'idle', task: null, local: undefined },
    }
    pruneFailedLocals(mockShape, 30_000)
    expect(mockShape.failedLocals.has('期待开饭')).toBe(true)
    pruneFailedLocals(mockShape, 61_000)
    expect(mockShape.failedLocals.size).toBe(0)

    // Full schedulable pool exhaustion clears failedLocals immediately
    mockShape.failedLocals.add('期待开饭')
    mockShape.failedLocals.add('拆礼物')
    mockShape.failedLocals.add('walk-clip')
    pruneFailedLocals(mockShape, 61_000)
    expect(mockShape.failedLocals.size).toBe(0)

    // edgePeek entering SUPPRESSED clears state.edgePeekWindowX
    const container = document.createElement('main')
    document.body.append(container)
    const dom = createPetDomTree(document, window, () => '大肥鱼')
    container.append(dom.anchor)
    const state = createInitialPetDocumentState()
    state.current = mockShape
    state.displays = [{ bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 } }]
    const layoutCtrl = createPetLayoutController({
      document, view: window, container, dom, state,
      bodyBox: () => ({ width: 320, height: 180, offsetX: 0, offsetY: 70 }),
      motionSpace: box => throwSpace({
        areas: [{ x: 0, y: 0, width: 1920, height: 1040 }], size: box.width, height: box.height, sideAllow: 0,
      }),
      displayPanels: () => [{ x: 0, y: 0, width: 1920, height: 1080 }],
      stopMotion: () => {},
      moveWindow: () => {},
      isAffectUpset: () => false,
      syncStatusPill: () => {},
      layoutMenu: () => {},
      requestInputSync: () => {},
    })
    layoutCtrl.applyLayout({
      bounds: { x: -100, y: 200, width: 320, height: 320 },
      viewport: { x: 0, y: 0, width: 1920, height: 1040 },
    })
    layoutCtrl.edgePeek.setEnabled(true, 'left')
    layoutCtrl.evaluateEdgePeekAtRest()
    layoutCtrl.edgePeek.tick(100)
    layoutCtrl.edgePeek.tick(500)
    expect(state.edgePeekWindowX).toBeDefined()
    layoutCtrl.edgePeek.setSuppressed(true)
    expect(state.edgePeekWindowX).toBeUndefined()
    layoutCtrl.edgePeek.dispose()
  })

  it('anchors statusPill and skydiveChip right above pet body head (not pinned to overlay top=6px) and clamps horizontally', () => {
    const container = document.createElement('main')
    document.body.append(container)
    const dom = createPetDomTree(document, window, () => '大肥鱼')
    container.append(dom.anchor)
    dom.body.style.left = '80px'
    dom.body.style.top = '180px'
    dom.body.style.width = '160px'
    dom.body.style.height = '140px'
    dom.statusPill.hidden = false
    dom.statusPill.textContent = '傍晚买花与回家煮锅 · 心情暖洋洋'
    Object.defineProperty(dom.statusPill, 'offsetWidth', { configurable: true, value: 180 })
    Object.defineProperty(dom.statusPill, 'offsetHeight', { configurable: true, value: 24 })
    dom.skydiveChip.hidden = false
    Object.defineProperty(dom.skydiveChip, 'offsetWidth', { configurable: true, value: 150 })
    Object.defineProperty(dom.skydiveChip, 'offsetHeight', { configurable: true, value: 24 })

    const state = createInitialPetDocumentState()
    state.displays = [{ bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 } }]
    const layoutCtrl = createPetLayoutController({
      document, view: window, container, dom, state,
      bodyBox: () => ({ width: 160, height: 140, offsetX: 80, offsetY: 180 }),
      motionSpace: box => throwSpace({
        areas: [{ x: 0, y: 0, width: 1920, height: 1040 }], size: box.width, height: box.height, sideAllow: 0,
      }),
      displayPanels: () => [{ x: 0, y: 0, width: 1920, height: 1080 }],
      stopMotion: () => {},
      moveWindow: () => {},
      isAffectUpset: () => false,
      syncStatusPill: () => {},
      layoutMenu: () => {},
      requestInputSync: () => {},
    })
    layoutCtrl.applyLayout({
      bounds: { x: 200, y: 120, width: 320, height: 360 },
      viewport: { x: 0, y: 0, width: 1920, height: 1040 },
    })

    // applyLayout recomputes updateBodyHit() for 320x360 -> bodyTop = 90 + 180*(50/360) = 115px;
    // STATUS_GAP=8, pillH=24 -> expected 115 - 8 - 24 = 83px (directly above pet head, NOT overlay top=6px!)
    const bodyTop = parseFloat(dom.body.style.top)
    expect(bodyTop).toBe(115)
    expect(parseFloat(dom.statusPill.style.top)).toBe(bodyTop - 8 - 24)
    expect(parseFloat(dom.statusPill.style.left)).toBe(160)
    expect(parseFloat(dom.skydiveChip.style.top)).toBe(bodyTop - 8 - 24)
    expect(parseFloat(dom.skydiveChip.style.left)).toBe(160)

    // Near right edge of 1920 workArea: statusPill clamps horizontally inside [minX, maxX] instead of clipping offscreen
    layoutCtrl.applyLayout({
      bounds: { x: 1740, y: 120, width: 320, height: 360 },
      viewport: { x: 0, y: 0, width: 1920, height: 1040 },
    })
    const rightEdgeCenter = 1740 + parseFloat(dom.statusPill.style.left)
    expect(rightEdgeCenter + 180 / 2).toBeLessThanOrEqual(1920 - 4)
    layoutCtrl.edgePeek.dispose()
  })
})
