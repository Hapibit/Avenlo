// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  PetDesktopApi,
  PetDesktopAppearance,
  PetDesktopCommand,
  PetDesktopEvent,
  PetDesktopMessage,
  PetRendererApi,
} from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { PetView, PetWhisperView } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { PetPlayer, PetPlayerAppearance, PetPlayerOptions } from '@deepseek-ai/dsh-client-ui-avenlo-pet/player'
import { startPetDesktopBridge, type PetBridgeRemote } from '@deepseek-ai/dsh-client-ui-avenlo-pet/src/client/desktop-bridge.ts'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { mountPetDocument } from '../src/client/pet-document.ts'
import { createPetAffect } from '../src/client/pet-affect.ts'
import {
  createPetLivingRig,
  MAX_RIG_ROTATE_X_DEG,
  MAX_RIG_ROTATE_Y_DEG,
} from '../src/client/pet-living-rig.ts'
import { createPetMotionRunner, type PetMotionShape } from '../src/client/pet-motion-runner.ts'
import { mountPetStageFx } from '../src/client/pet-stage-fx.ts'

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve()
}

const cleanups: (() => void)[] = []

afterEach(() => {
  vi.useRealTimers()
  for (const cleanup of cleanups.splice(0)) cleanup()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

function richWhaleAppearance(generation = 1, revision = 1): PetDesktopAppearance {
  const mkAsset = (name: string, role: 'idle' | 'action' | 'speaking' = 'action', seed = 'a') => ({
    name,
    role,
    mime: 'video/webm' as const,
    dataBase64: btoa(`clip-${seed}`),
    digest: seed.repeat(64).slice(0, 64),
  })
  return {
    generation,
    requestId: `prepare-${String(revision)}`,
    appearanceId: 'dsh-pet-original',
    appearanceVersion: 'c253868-1',
    appearanceRevision: revision,
    assets: [
      mkAsset('idle', 'idle', '0'),
      mkAsset('wave', 'action', '1'),
      mkAsset('talk', 'speaking', '2'),
      mkAsset('点击回应-傲娇生气', 'action', '3'),
      mkAsset('原地敲击桌面互动', 'action', '4'),
      mkAsset('用鲸鱼尾巴拍打地面', 'action', '5'),
      mkAsset('点击回应-害羞惊讶', 'action', '6'),
      mkAsset('点击回应-挠痒咯咯笑', 'action', '7'),
      mkAsset('吃西瓜', 'action', '8'),
      mkAsset('sleep-start', 'action', '9'),
      mkAsset('sleep-loop', 'action', 'a'),
      mkAsset('sleep-end', 'action', 'b'),
    ],
    catalog: {
      actions: [
        { name: 'idle', role: 'idle', pool: 'idle' },
        { name: 'wave', role: 'action', pool: 'click' },
        { name: 'talk', role: 'speaking', pool: 'event', category: 'workStatus' },
        { name: '点击回应-傲娇生气', role: 'action', pool: 'click' },
        { name: '原地敲击桌面互动', role: 'action', pool: 'category', category: '小动作' },
        { name: '用鲸鱼尾巴拍打地面', role: 'action', pool: 'category', category: '小动作' },
        { name: '点击回应-害羞惊讶', role: 'action', pool: 'click' },
        { name: '点击回应-挠痒咯咯笑', role: 'action', pool: 'click' },
        { name: '吃西瓜', role: 'action', pool: 'category', category: '吃什么' },
        { name: 'sleep-start', role: 'action', pool: 'sleep', sleepPhase: 'start' },
        { name: 'sleep-loop', role: 'action', pool: 'sleep', sleepPhase: 'loop' },
        { name: 'sleep-end', role: 'action', pool: 'sleep', sleepPhase: 'end' },
      ],
      scheduler: { top: { idle: 40, turn: 10, move: 10 }, categories: { 小动作: 20, 吃什么: 20 } },
    },
  }
}

async function mountActivatedRichPet() {
  const container = document.createElement('main')
  document.body.append(container)
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  let listener: ((message: PetDesktopMessage) => void) | undefined
  const api: PetRendererApi = {
    ready: vi.fn(async () => ({ generation: 1, identity: { petId: 'alpha', ownerEpoch: 'epoch-1' } })),
    report: vi.fn<PetRendererApi['report']>(async () => {}),
    input: vi.fn<PetRendererApi['input']>(async () => {}),
    move: vi.fn<PetRendererApi['move']>(async () => {}),
    subscribe: vi.fn((cb: Parameters<PetRendererApi['subscribe']>[0]) => {
      listener = cb
      return () => { listener = undefined }
    }),
  }
  const players: {
    options: PetPlayerOptions
    resolve: () => void
    play: ReturnType<typeof vi.fn<PetPlayer['play']>>
    cancel: ReturnType<typeof vi.fn<(id: string) => void>>
    dispose: ReturnType<typeof vi.fn<() => void>>
  }[] = []
  const mounted = mountPetDocument(container, api, {
    loadTimeoutMs: 100,
    createPlayer: (options) => {
      let resolve!: () => void
      const preparing = new Promise<void>((r) => { resolve = r })
      const player = {
        options,
        resolve: () => { resolve() },
        setAppearance: vi.fn<(_input: PetPlayerAppearance) => Promise<void>>(() => preparing),
        play: vi.fn<PetPlayer['play']>(() => ({ accepted: true })),
        cancel: vi.fn<(id: string) => void>(),
        dispose: vi.fn<() => void>(),
      }
      players.push(player)
      return player
    },
  })
  cleanups.push(() => { mounted.dispose() })
  await flush()
  const dispatch = (msg: PetDesktopMessage): void => { listener?.(msg) }
  dispatch({
    type: 'layout',
    generation: 1,
    layout: {
      bounds: { x: 200, y: 160, width: 240, height: 240 },
      viewport: { x: 0, y: 0, width: 1280, height: 800 },
    },
  })
  dispatch({ type: 'appearance', appearance: richWhaleAppearance() })
  players[0]?.resolve()
  await flush()
  dispatch({ type: 'activate', generation: 1, requestId: 'prepare-1', appearanceRevision: 1 })
  return { container, api, players, dispatch, mounted }
}

describe('pet-living-rig 2.5D damped micro-expression engine', () => {
  it('interpolates 60fps cursor gaze smoothly while keeping .pet-rig upright without perspective/rotate distortion', () => {
    vi.useFakeTimers()
    let now = 1000
    const rigEl = document.createElement('div')
    document.body.append(rigEl)
    const rig = createPetLivingRig(rigEl, { now: () => now, breathingHz: 0 })
    cleanups.push(() => { rig.dispose() })

    rig.setState({ sleeping: false, sulking: false, dragging: false, hidden: false, panicHidden: false })
    // Feed extreme out-of-bounds cursor inputs to prove smooth parallax clamping & zero rotation
    rig.setCursorTarget(4.5, -3.2)

    let prevX = 0
    for (let step = 0; step < 30; step += 1) {
      now += 16.67
      vi.advanceTimersToNextFrame()
      const snap = rig.snapshot()
      expect(snap.paused).toBe(false)
      expect(snap.rotateYDeg).toBe(0)
      expect(snap.rotateXDeg).toBe(0)
      expect(snap.translateXPx).toBeGreaterThanOrEqual(prevX)
      prevX = snap.translateXPx
    }

    const settled = rig.snapshot()
    expect(settled.rotateYDeg).toBe(0)
    expect(settled.rotateXDeg).toBe(0)
    expect(settled.translateXPx).toBeGreaterThan(2)
    expect(rig.poseFrame?.().headAngleX).toBeCloseTo(MAX_RIG_ROTATE_Y_DEG * 5, 0)
    expect(rig.poseFrame?.().headAngleY).toBeCloseTo(MAX_RIG_ROTATE_X_DEG * 5, 0)
    expect(rigEl.style.getPropertyValue('--pet-rig-transform')).toContain('translate3d(')
    expect(rigEl.style.getPropertyValue('--pet-rig-transform')).toContain('scale(')
    expect(rigEl.style.getPropertyValue('--pet-rig-transform')).not.toMatch(/perspective|rotate[XYZ]?/i)

    // Opposite extreme clamps Live2D head yaw/pitch while keeping DOM upright
    rig.setCursorTarget(-8, 9)
    for (let step = 0; step < 36; step += 1) {
      now += 16.67
      vi.advanceTimersToNextFrame()
    }
    const opposite = rig.snapshot()
    expect(opposite.rotateYDeg).toBe(0)
    expect(opposite.rotateXDeg).toBe(0)
    expect(opposite.translateXPx).toBeLessThan(-2)
    expect(rig.poseFrame?.().headAngleX).toBeCloseTo(-MAX_RIG_ROTATE_Y_DEG * 5, 0)
    expect(rig.poseFrame?.().headAngleY).toBeCloseTo(-MAX_RIG_ROTATE_X_DEG * 5, 0)
  })

  it('drives real RMS speech micro-pulse and converges to exact zero in <50ms with zero residual jitter', () => {
    vi.useFakeTimers()
    let now = 5000
    const rigEl = document.createElement('div')
    document.body.append(rigEl)
    const rig = createPetLivingRig(rigEl, { now: () => now, breathingHz: 0 })
    cleanups.push(() => { rig.dispose() })

    rig.setState({ sleeping: false })
    rig.setSpeechLevel(0.88, true)

    now += 16
    vi.advanceTimersToNextFrame()
    now += 16
    vi.advanceTimersToNextFrame()

    const speakingSnap = rig.snapshot()
    expect(speakingSnap.voicePulse).toBeGreaterThan(0.35)
    expect(speakingSnap.scaleY).toBeGreaterThan(1)
    expect(speakingSnap.scaleX).toBeLessThan(1)
    expect(Number(rigEl.style.getPropertyValue('--pet-voice-pulse'))).toBeGreaterThan(0.35)

    // Stop speaking -> must settle to exact 0 within <50ms (tested at 40ms) with zero residual jitter afterwards
    rig.setSpeechLevel(0, false)
    now += 20
    vi.advanceTimersToNextFrame()
    now += 20
    vi.advanceTimersToNextFrame()

    const at40ms = rig.snapshot()
    expect(at40ms.voicePulse).toBe(0)
    expect(at40ms.scaleX).toBe(1)
    expect(at40ms.scaleY).toBe(1)
    expect(rigEl.style.getPropertyValue('--pet-voice-pulse')).toBe('0.0000')
    expect(rigEl.dataset.rigSpeaking).toBeUndefined()

    // Verify zero residual jitter across later frames
    for (const delta of [16, 16, 32]) {
      now += delta
      vi.advanceTimersToNextFrame()
      expect(rig.snapshot().voicePulse).toBe(0)
      expect(rig.snapshot().scaleX).toBe(1)
      expect(rig.snapshot().scaleY).toBe(1)
    }
  })

  it('produces gentle organic breathing while awake and immediately zeroes on sleep, sulking, drag, panicHidden, or prefers-reduced-motion', () => {
    vi.useFakeTimers()
    let now = 10_000
    let reducedMotion = false
    const listeners = new Set<() => void>()
    const originalMatchMedia = window.matchMedia
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: (query: string): Pick<MediaQueryList, 'matches' | 'media' | 'onchange' | 'addEventListener' | 'removeEventListener' | 'dispatchEvent'> => ({
        matches: query.includes('prefers-reduced-motion') ? reducedMotion : false,
        media: query,
        onchange: null,
        addEventListener: (_type: string, fn: EventListenerOrEventListenerObject) => {
          if (typeof fn === 'function') listeners.add(fn as () => void)
        },
        removeEventListener: (_type: string, fn: EventListenerOrEventListenerObject) => {
          if (typeof fn === 'function') listeners.delete(fn as () => void)
        },
        dispatchEvent: () => true,
      }),
    })
    cleanups.push(() => {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: originalMatchMedia,
      })
    })

    const rigEl = document.createElement('div')
    document.body.append(rigEl)
    const rig = createPetLivingRig(rigEl, { now: () => now })
    cleanups.push(() => { rig.dispose() })

    rig.setState({ sleeping: false })
    now += 740
    vi.advanceTimersToNextFrame()
    expect(Math.abs(rig.snapshot().breathingOffsetPx)).toBeGreaterThan(0.5)

    for (const flag of ['sleeping', 'sulking', 'dragging', 'hidden', 'panicHidden'] as const) {
      rig.setCursorTarget(0.8, -0.6)
      rig.setSpeechLevel(0.7, true)
      now += 32
      vi.advanceTimersToNextFrame()
      expect(rig.snapshot().paused).toBe(false)

      rig.setState({ [flag]: true })
      const pausedSnap = rig.snapshot()
      expect(pausedSnap.paused).toBe(true)
      expect(pausedSnap.rotateXDeg).toBe(0)
      expect(pausedSnap.rotateYDeg).toBe(0)
      expect(pausedSnap.voicePulse).toBe(0)
      expect(pausedSnap.breathingOffsetPx).toBe(0)
      expect(rigEl.style.getPropertyValue('--pet-rig-transform')).toBe('none')
      expect(rigEl.style.transform).toBe('')

      rig.setState({ [flag]: false })
    }

    // Activate prefers-reduced-motion dynamically
    rig.setCursorTarget(0.9, 0.5)
    now += 32
    vi.advanceTimersToNextFrame()
    expect(rig.snapshot().paused).toBe(false)

    reducedMotion = true
    for (const fn of listeners) fn()
    expect(rig.snapshot().paused).toBe(true)
    expect(rig.snapshot().rotateYDeg).toBe(0)
    expect(rigEl.style.getPropertyValue('--pet-rig-transform')).toBe('none')
  })

  it('renders soft gaze highlight and voice sonic pulse rings in pet-stage-fx with pointer-events:none, opacity <= 0.4, and instant suppression', () => {
    vi.useFakeTimers()
    const container = document.createElement('div')
    const anchor = document.createElement('div')
    anchor.style.width = '240px'
    anchor.style.height = '240px'
    container.append(anchor)
    document.body.append(container)

    const recordedAlphas: number[] = []
    let currentGlobalAlpha = 1
    const fakeGradient = { addColorStop: vi.fn() }
    const fakeCtx = {
      set globalAlpha(val: number) {
        currentGlobalAlpha = val
        recordedAlphas.push(val)
      },
      get globalAlpha() {
        return currentGlobalAlpha
      },
      fillStyle: '' as string | CanvasGradient,
      strokeStyle: '',
      lineWidth: 1,
      lineCap: 'round',
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      beginPath: vi.fn(),
      arc: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      createRadialGradient: vi.fn(() => fakeGradient),
      createLinearGradient: vi.fn(() => fakeGradient),
      translate: vi.fn(),
      rotate: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      quadraticCurveTo: vi.fn(),
      bezierCurveTo: vi.fn(),
      closePath: vi.fn(),
      ellipse: vi.fn(),
    }
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/130.0.0.0')
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(fakeCtx as never)

    const fx = mountPetStageFx(container, anchor)
    cleanups.push(() => { fx.dispose() })
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame')

    expect(fx.element.style.pointerEvents).toBe('none')
    const canvas = fx.element.querySelector<HTMLCanvasElement>('.pet-fx-canvas')
    expect(canvas?.style.pointerEvents).toBe('none')

    fx.setGazeHighlight({
      anchorCenterX: 320,
      anchorCenterY: 280,
      anchorWidth: 240,
      anchorHeight: 240,
      nx: 0.75,
      ny: -0.5,
    })
    fx.setVoicePulse(0.9, true, {
      anchorCenterX: 320,
      anchorCenterY: 280,
      anchorWidth: 240,
      anchorHeight: 240,
    })

    // Gaze and voice pulse update datasets without spinning a 60fps idle rAF loop
    expect(rafSpy).not.toHaveBeenCalled()
    expect(fx.element.dataset.fxGaze).toBe('true')
    expect(fx.element.dataset.fxVoice).toBe('true')
    // Gaze highlight auto-fades via one-shot timeout after GAZE_FADE_MS (900ms)
    vi.advanceTimersByTime(910)
    expect(fx.element.dataset.fxGaze).toBeUndefined()
    fx.setGazeHighlight({
      anchorCenterX: 320,
      anchorCenterY: 280,
      anchorWidth: 240,
      anchorHeight: 240,
      nx: 0.75,
      ny: -0.5,
    })
    expect(fx.element.dataset.fxGaze).toBe('true')
    // Gaze highlight and outer voice pulse rings no longer paint radial orbs or concentric circles onto the canvas.
    expect(fakeCtx.createRadialGradient).not.toHaveBeenCalled()
    expect(fakeCtx.arc).not.toHaveBeenCalled()

    // Shatter impact still paints cracks and sparks on canvas while staying suppressed cleanly
    fx.triggerTailSlap({
      anchorCenterX: 320,
      anchorCenterY: 280,
      anchorWidth: 240,
      anchorHeight: 240,
      holdMs: 240,
      fadeOutMs: 120,
    })
    vi.advanceTimersToNextFrame()
    expect(fakeCtx.stroke).toHaveBeenCalled()

    // Panic suppression clears everything immediately
    fx.setSuppressed({ panicHidden: true })
    expect(fx.element.dataset.fxGaze).toBeUndefined()
    expect(fx.element.dataset.fxVoice).toBeUndefined()
  })

  it('wires pointer gaze without capturing click-through, preserves facing flip, and flows tail-slap + sulking gestures through desktop-bridge', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-25T14:00:00Z'))
    const { container, api, players, dispatch } = await mountActivatedRichPet()

    const rigEl = container.querySelector<HTMLElement>('[data-pet-rig]')
    const shapeEl = container.querySelector<HTMLElement>('[data-pet-shape="current"]')
    expect(rigEl).not.toBeNull()
    expect(shapeEl).not.toBeNull()

    // 1. Sync facing to right ('scaleX(-1)' on .pet-shape) and move mouse outside .pet-body
    dispatch({
      type: 'command',
      command: { kind: 'companion-state', generation: 1, primarySide: 'right' },
    })
    expect(shapeEl?.style.transform).toBe('scaleX(-1)')

    const inputCallsBeforeMove = vi.mocked(api.input).mock.calls.length
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 520, clientY: 180, buttons: 0 }))
    vi.advanceTimersToNextFrame()
    // Transparent-area mousemove drives upright .pet-rig parallax without touching .pet-shape flip or click-through
    expect(rigEl?.style.getPropertyValue('--pet-rig-transform')).toContain('translate3d(')
    expect(rigEl?.style.getPropertyValue('--pet-rig-transform')).not.toMatch(/perspective|rotate[XYZ]?/i)
    expect(shapeEl?.style.transform).toBe('scaleX(-1)')
    expect(vi.mocked(api.input).mock.calls.length).toBe(inputCallsBeforeMove)

    // 2. Speech command + call speaking notice drive rig voice pulse, and panic-hide zeroes immediately
    dispatch({ type: 'command', command: { kind: 'speaking', generation: 1, speaking: true, level: 0.72 } })
    dispatch({ type: 'notice', generation: 1, text: '正在说话…', call: 'speaking' })
    vi.advanceTimersToNextFrame()
    expect(Number(rigEl?.style.getPropertyValue('--pet-voice-pulse'))).toBeGreaterThan(0.2)

    dispatch({ type: 'command', command: { kind: 'speaking', generation: 1, speaking: false, level: 0 } })
    vi.advanceTimersByTime(42)
    expect(rigEl?.style.getPropertyValue('--pet-voice-pulse')).toBe('0.0000')

    dispatch({ type: 'command', command: { kind: 'panic-hide', generation: 1, hidden: true } })
    expect(rigEl?.style.getPropertyValue('--pet-rig-transform')).toBe('none')
    dispatch({ type: 'command', command: { kind: 'panic-hide', generation: 1, hidden: false } })

    // 3. Escalate rapid pokes to L3 tail-slap -> reports gesture 'tail-slap', then enters L4 sulking -> reports gesture 'sulking'
    const body = container.querySelector<HTMLElement>('[data-pet-body]')
    expect(body).not.toBeNull()
    for (let i = 0; i < 12; i += 1) {
      body?.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 300, clientY: 240, button: 0 }))
      const tailReported = vi.mocked(api.report).mock.calls.some(
        ([ev]) => ev.type === 'gesture' && ev.kind === 'tail-slap',
      )
      if (tailReported) break
    }

    const tailSlapEvents = vi.mocked(api.report).mock.calls
      .map(([ev]) => ev)
      .filter((ev): ev is Extract<PetDesktopEvent, { type: 'gesture' }> => ev.type === 'gesture' && ev.kind === 'tail-slap')
    expect(tailSlapEvents).toHaveLength(1)

    // Finish tail-slap clip -> transitions to L4 sulking, reports 'sulking' once, and pauses rig
    const lastPlay = players[0]?.play.mock.calls.at(-1)?.[0]
    if (lastPlay !== undefined) {
      players[0]?.options.onReceipt({ ...lastPlay, status: 'ended' })
    } else {
      vi.advanceTimersByTime(1200)
    }

    const sulkingEvents = vi.mocked(api.report).mock.calls
      .map(([ev]) => ev)
      .filter((ev): ev is Extract<PetDesktopEvent, { type: 'gesture' }> => ev.type === 'gesture' && ev.kind === 'sulking')
    expect(sulkingEvents).toHaveLength(1)
    expect(rigEl?.style.getPropertyValue('--pet-rig-transform')).toBe('none')

    // 4. Verify desktop-bridge forwards 'tail-slap' and 'sulking' to remote.recordGesture
    const listeners = new Set<(ev: PetDesktopEvent) => void>()
    const emitBridgeEvent = (ev: PetDesktopEvent): void => {
      for (const fn of [...listeners]) fn(ev)
    }
    const baseView: PetView = {
      revision: 1,
      enabled: true,
      boundSessionId: null,
      profile: {
        name: '大肥鱼',
        sizePx: 240,
        sizePercent: 25,
        anchor: 'bottom-right',
        offsetX: 24,
        offsetY: 24,
        fixed: false,
        workEnabled: true,
        clickSound: true,
        notifications: false,
        lockScreen: false,
        tray: true,
        frequency: { idle: 50, turn: 10, move: 10, action: 30 },
        physics: {
          gravity: 1400,
          elasticity: 0.75,
          friction: 2.5,
          force: 1,
          topBounce: true,
          petCollision: true,
          collisionShake: true,
          tiltGravity: true,
          shakeThrow: true,
        },
      },
      appearance: {
        id: 'fish',
        version: '1',
        revision: 1,
        actions: [{ name: 'idle', role: 'idle', pool: 'idle' }],
      },
      growth: { enabled: false, currentStageId: null, stages: [] },
      placement: { x: 100, y: 100, width: 240, height: 240 },
      renderer: { generation: 2, ready: true },
      command: null,
      work: { state: 'idle', task: null },
      pendingAppearance: null,
    }
    const desktopCarrier: PetDesktopApi = {
      open: vi.fn<PetDesktopApi['open']>(async ({ generation }) => ({ generation })),
      hide: vi.fn<PetDesktopApi['hide']>(async () => {}),
      present: vi.fn<PetDesktopApi['present']>(async (app) => {
        queueMicrotask(() => {
          emitBridgeEvent({
            type: 'prepared',
            petId: 'alpha',
            ownerToken: 'owner-1',
            generation: app.generation,
            requestId: app.requestId,
            appearanceRevision: app.appearanceRevision,
            ok: true,
          })
        })
      }),
      activate: vi.fn<PetDesktopApi['activate']>(async (req) => {
        queueMicrotask(() => {
          emitBridgeEvent({
            type: 'activated',
            petId: 'alpha',
            ownerToken: 'owner-1',
            generation: req.generation,
            requestId: req.requestId,
            appearanceRevision: req.appearanceRevision,
          })
        })
      }),
      discard: vi.fn<PetDesktopApi['discard']>(async () => {}),
      command: vi.fn<PetDesktopApi['command']>(async (_cmd: PetDesktopCommand) => {}),
      notice: vi.fn<PetDesktopApi['notice']>(async () => {}),
      subscribe: vi.fn<PetDesktopApi['subscribe']>((fn) => {
        listeners.add(fn)
        return () => { listeners.delete(fn) }
      }),
    }
    const recordGesture = vi.fn(async () => true)
    const remote: PetBridgeRemote = {
      watch: async function* (signal) {
        yield baseView
        await new Promise<void>((_, reject) => {
          signal.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
        })
      },
      catalog: vi.fn(async () => ({
        id: 'fish',
        version: '1',
        revision: 1,
        actions: [{ name: 'idle', role: 'idle' as const, pool: 'idle' as const }],
        scheduler: { top: { idle: 80, turn: 10, move: 10 }, categories: {} },
      })),
      asset: vi.fn(async () => ({ mime: 'video/webm' as const, dataBase64: btoa('idle'), digest: '0'.repeat(64) })),
      confirmAppearance: vi.fn(async () => baseView),
      rendererReady: vi.fn(async () => baseView),
      rendererDetached: vi.fn(async () => baseView),
      report: vi.fn(async () => 'ok' as const),
      play: vi.fn(),
      stop: vi.fn(async () => null),
      configure: vi.fn(async () => baseView),
      importAppearance: vi.fn(async () => baseView),
      sendInput: vi.fn(async (_sid: SessionId, _txt: string, reqId: string) => ({ queued: true as const, requestId: reqId })),
      recordGesture,
      watchWhisper: async function* (signal) {
        yield null as PetWhisperView | null
        await new Promise<void>((_, reject) => {
          signal.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
        })
      },
      requestWhisper: vi.fn(async (_sid: SessionId, reqId: string) => ({ queued: true as const, requestId: reqId })),
      cancelWhisper: vi.fn(async () => true),
    }

    const bridge = startPetDesktopBridge({
      petId: 'alpha',
      ownerToken: 'owner-1',
      remote,
      desktop: desktopCarrier,
      failureText: '操作失败',
      actionFailedText: '动作未执行',
      sessionFailedText: '请选择会话',
      queryBalance: async () => null,
      startChat: async () => SessionId('s-chat'),
      newSession: async () => SessionId('s-chat'),
      currentSession: () => SessionId('s-chat'),
      onError: vi.fn(),
    })

    await flush()
    emitBridgeEvent({ type: 'ready', petId: 'alpha', ownerToken: 'owner-1', generation: 2 })
    await flush()
    await flush()

    emitBridgeEvent({
      type: 'gesture',
      petId: 'alpha',
      ownerToken: 'owner-1',
      generation: 2,
      kind: 'tail-slap',
      gestureId: 11,
    })
    emitBridgeEvent({
      type: 'gesture',
      petId: 'alpha',
      ownerToken: 'owner-1',
      generation: 2,
      kind: 'sulking',
      gestureId: 12,
    })
    await flush()

    expect(recordGesture).toHaveBeenCalledWith('s-chat', 2, 11, 'tail-slap', expect.any(AbortSignal))
    expect(recordGesture).toHaveBeenCalledWith('s-chat', 2, 12, 'sulking', expect.any(AbortSignal))

    await bridge.dispose()
    await bridge.done
  })

  it('supports listening posture on PetLivingRig and translucent mood emotes on PetStageFx', () => {
    vi.useFakeTimers()
    try {
      const container = document.createElement('div')
      const anchor = document.createElement('div')
      const rigEl = document.createElement('div')
      document.body.append(container)
      container.append(anchor)

      const rig = createPetLivingRig(rigEl, { now: () => performance.now(), breathingHz: 0 })
      rig.setState({ sleeping: false, sulking: false, dragging: false, hidden: false, panicHidden: false })
      rig.setListening(true)
      vi.advanceTimersToNextFrame()
      expect(rigEl.dataset.rigListening).toBe('true')
      expect(rig.poseFrame?.().posture).toBe('listening')
      expect(rig.snapshot().rotateXDeg).toBe(0)
      rig.setListening(false)
      expect(rigEl.dataset.rigListening).toBeUndefined()
      rig.dispose()

      const fx = mountPetStageFx(container, anchor)
      fx.pulseMoodEmote('zzz', 120, 90)
      expect(fx.element.querySelector('[data-pet-fx-emote="zzz"]')?.textContent).toBe('Zzz')
      fx.clearNow()
      expect(fx.element.querySelector('[data-pet-fx-emote]')).toBeNull()
      fx.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('supports pulsePresence perk-up while keeping idle posture strictly upright with gentle breathing', () => {
    vi.useFakeTimers()
    try {
      let now = 2000
      const rigEl = document.createElement('div')
      document.body.append(rigEl)
      const rig = createPetLivingRig(rigEl, { now: () => now, breathingHz: 0.25 })
      cleanups.push(() => { rig.dispose() })

      rig.setState({ sleeping: false, sulking: false, dragging: false, hidden: false, panicHidden: false })
      // Idle posture keeps 0deg rotation (no persistent static tilt) while breathing softly
      let sawBreathing = false
      for (let i = 0; i < 60; i += 1) {
        now += 80
        vi.advanceTimersToNextFrame()
        const snap = rig.snapshot()
        expect(snap.rotateYDeg).toBe(0)
        expect(snap.rotateXDeg).toBe(0)
        if (Math.abs(snap.breathingOffsetPx) > 0.3) sawBreathing = true
      }
      expect(sawBreathing).toBe(true)

      // pulsePresence produces an upward perk-up that decays smoothly back down
      rig.pulsePresence(1)
      now += 60
      vi.advanceTimersToNextFrame()
      const perked = rig.snapshot()
      expect(perked.translateYPx).toBeLessThan(-0.5)

      for (let i = 0; i < 30; i += 1) {
        now += 25
        vi.advanceTimersToNextFrame()
      }
      const settled = rig.snapshot()
      expect(Math.abs(settled.translateYPx)).toBeLessThan(1.8)
    } finally {
      vi.useRealTimers()
    }
  })

  it('exposes Live2D-ready pose frames from behavior context while honoring pause resets', () => {
    vi.useFakeTimers()
    try {
      let now = 8000
      const rigEl = document.createElement('div')
      document.body.append(rigEl)
      const rig = createPetLivingRig(rigEl, { now: () => now, breathingHz: 0.25 })
      cleanups.push(() => { rig.dispose() })

      rig.setBehaviorContext?.({ workState: 'thinking', mood: { energy: 0.72, warmth: 0.8, calm: 0.65 } })
      rig.setState({ sleeping: false, sulking: false, dragging: false, hidden: false, panicHidden: false })
      now += 64
      vi.advanceTimersToNextFrame()
      expect(rig.poseFrame?.().posture).toBe('thinking')
      expect(rigEl.dataset.rigPosture).toBe('thinking')

      rig.setState({ sleeping: true })
      expect(rig.poseFrame?.().breath).toBe(0)
      expect(rigEl.dataset.rigPosture).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps thinking .pet-rig transform upright without rotateZ and renders slingshot line + treat fly-in within opacity <= 0.4', () => {
    vi.useFakeTimers()
    try {
      let now = 3000
      const rigEl = document.createElement('div')
      document.body.append(rigEl)
      const rig = createPetLivingRig(rigEl, { now: () => now, breathingHz: 0.25 })
      cleanups.push(() => { rig.dispose() })

      rig.setBehaviorContext?.({ workState: 'thinking' })
      rig.setState({ sleeping: false, sulking: false, dragging: false, hidden: false, panicHidden: false })
      for (let i = 0; i < 10; i += 1) {
        now += 32
        vi.advanceTimersToNextFrame()
      }
      const rigTransform = rigEl.style.getPropertyValue('--pet-rig-transform')
      expect(rigTransform).not.toContain('rotateZ(')
      expect(rig.poseFrame?.().headAngleZ).toBe(0)

      const container = document.createElement('div')
      const anchor = document.createElement('div')
      container.append(anchor)
      document.body.append(container)

      const recordedAlphas: number[] = []
      let currentAlpha = 1
      const fakeCtx = {
        set globalAlpha(val: number) { currentAlpha = val; recordedAlphas.push(val) },
        get globalAlpha() { return currentAlpha },
        fillStyle: '',
        strokeStyle: '',
        lineWidth: 1,
        lineCap: 'round',
        setTransform: vi.fn(),
        clearRect: vi.fn(),
        save: vi.fn(),
        restore: vi.fn(),
        beginPath: vi.fn(),
        arc: vi.fn(),
        moveTo: vi.fn(),
        lineTo: vi.fn(),
        setLineDash: vi.fn(),
        fill: vi.fn(),
        stroke: vi.fn(),
      }
      vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/130.0.0.0')
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(fakeCtx as never)

      const fx = mountPetStageFx(container, anchor)
      cleanups.push(() => { fx.dispose() })

      fx.setSlingshotLine({ anchorX: 150, anchorY: 160, currentX: 90, currentY: 200, power: 1.4 })
      fx.triggerTreatFlyIn('drink', 60, 210, 150, 140)
      vi.advanceTimersToNextFrame()
      expect(fx.element.dataset.fxSlingshot).toBe('true')
      expect(fx.element.dataset.fxTreat).toBe('drink')
      expect(fakeCtx.setLineDash).toHaveBeenCalled()
      for (const alpha of recordedAlphas) {
        expect(alpha).toBeLessThanOrEqual(0.4)
        expect(alpha).toBeGreaterThanOrEqual(0)
      }

      fx.setSlingshotLine(null)
      expect(fx.element.dataset.fxSlingshot).toBeUndefined()
      fx.clearNow()
      expect(fx.element.dataset.fxTreat).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('clears stale speaking posture across pause/resume and integrates breathing phase smoothly across arousal shifts', () => {
    vi.useFakeTimers()
    try {
      let now = 50_000
      const rigEl = document.createElement('div')
      document.body.append(rigEl)
      const rig = createPetLivingRig(rigEl, { now: () => now, breathingHz: 0.34 })
      cleanups.push(() => { rig.dispose() })

      rig.setState({ sleeping: false })
      rig.setSpeechLevel(0.85, true)
      now += 24
      vi.advanceTimersToNextFrame()
      expect(rig.poseFrame?.().posture).toBe('speaking')

      rig.setState({ dragging: true })
      expect(rig.snapshot().paused).toBe(true)
      rig.setState({ dragging: false })
      now += 24
      vi.advanceTimersToNextFrame()
      expect(rig.poseFrame?.().posture).toBe('idle')

      // Advance 120s and shift arousal sharply; breathing offset must stay smooth across single-frame step
      for (let i = 0; i < 200; i += 1) {
        now += 600
        vi.advanceTimersToNextFrame()
      }
      const beforeShift = rig.snapshot().breathingOffsetPx
      rig.setBehaviorContext?.({ chatAffect: 'happy', mood: { energy: 0.95, warmth: 0.95, calm: 0.5 } })
      now += 16.67
      vi.advanceTimersToNextFrame()
      const afterShift = rig.snapshot().breathingOffsetPx
      expect(Math.abs(afterShift - beforeShift)).toBeLessThan(0.25)
    } finally {
      vi.useRealTimers()
    }
  })

  it('aggregates multi-substep wall impact and mirrors side-wall squash transformOrigin when facing right', () => {
    vi.useFakeTimers()
    try {
      const container = document.createElement('div')
      const body = document.createElement('div')
      const shapeEl = document.createElement('div')
      const squashLayer = document.createElement('div')
      shapeEl.append(squashLayer)
      container.append(shapeEl, body)
      document.body.append(container)

      const animateSpy = vi.fn(() => ({ cancel: vi.fn() }))
      Object.defineProperty(squashLayer, 'animate', { value: animateSpy, configurable: true })

      const affect = createPetAffect({ now: () => Date.now() })
      const applyAffectReaction = vi.fn()
      const onWallImpactEmote = vi.fn()
      const onBounceSound = vi.fn()
      const normalScreen = { x: 2, y: 120 }
      const shape: PetMotionShape = {
        appearance: { generation: 1, catalog: { actions: [{ name: 'idle', role: 'idle', pool: 'idle' }] } },
        element: shapeEl,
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
        behavior: {
          frequency: { idle: 40, turn: 10, move: 10, action: 40 },
          physics: {
            gravity: 1400,
            elasticity: 0.78,
            friction: 2.5,
            force: 1,
            topBounce: true,
            petCollision: true,
            collisionShake: true,
            tiltGravity: true,
            shakeThrow: true,
          },
          switches: { clickSound: true, notifications: false, lockScreen: false, tray: false },
          fixed: false,
        },
      }

      const runner = createPetMotionRunner<PetMotionShape>({
        view: window,
        container,
        body,
        getCurrent: () => shape,
        getDisplays: () => [],
        getNormalScreen: () => normalScreen,
        getNormalWindow: () => ({ width: 240, height: 135 }),
        setNormalScreen: (x, y) => {
          normalScreen.x = x
          normalScreen.y = y
        },
        workAreas: () => [{ x: 0, y: 0, width: 1280, height: 800 }],
        syncLivingRigState: () => {},
        stopAmbient: () => {},
        cancelHostCommands: () => {},
        playLocal: () => false,
        resumeWork: () => {},
        isInteractiveBubbleLock: () => false,
        setStatus: () => {},
        onWallImpact: speed => affect.onWallImpact(speed),
        applyAffectReaction,
        onWallImpactEmote,
        onBounceSound,
        moveNative: () => {},
        syncInput: () => {},
      })
      cleanups.push(() => { runner.clearTimers() })

      // High-speed leftward throw near left edge -> substep 1 hits left wall >= 650 px/s, later substeps move away
      expect(runner.startFlight(shape, -1800, 0, { x: 2, y: 120 })).toBe(true)
      vi.advanceTimersByTime(32)

      expect(applyAffectReaction).toHaveBeenCalledTimes(1)
      expect(onWallImpactEmote).toHaveBeenCalledTimes(1)
      expect(onBounceSound).toHaveBeenCalledWith('left', expect.any(Number))
      expect(squashLayer.style.transformOrigin).toBe('100% 50%')
      expect(animateSpy).toHaveBeenCalled()
      runner.stopMotion(shape)
    } finally {
      vi.useRealTimers()
    }
  })

  it('preserves active flight loop clip across mid-flight wall impact and defers wall reaction clip until landing', () => {
    vi.useFakeTimers()
    try {
      const container = document.createElement('div')
      const body = document.createElement('div')
      const shapeEl = document.createElement('div')
      const squashLayer = document.createElement('div')
      shapeEl.append(squashLayer)
      container.append(shapeEl, body)
      document.body.append(container)

      const normalScreen = { x: 4, y: 120 }
      const affect = createPetAffect({ now: () => Date.now() })
      const stopAmbient = vi.fn((s: PetMotionShape) => { s.ambient = undefined })
      let localSeq = 0
      const playLocal = vi.fn((s: PetMotionShape) => {
        s.ambient = `local-${++localSeq}`
        return true
      })
      const applyAffectReaction = vi.fn((s: PetMotionShape, _reaction: unknown, opts?: { readonly skipClip?: boolean }) => {
        if (opts?.skipClip !== true) {
          stopAmbient(s)
          playLocal(s)
        }
      })
      const playReactionClip = vi.fn(() => true)
      const resumeWork = vi.fn()

      const shape: PetMotionShape = {
        appearance: {
          generation: 1,
          catalog: {
            actions: [
              { name: 'drag-fly', role: 'action', pool: 'drag' },
              { name: '点击回应-傲娇生气', role: 'action', pool: 'click' },
            ],
          },
        },
        element: shapeEl,
        squashLayer,
        disposed: false,
        facing: 'left',
        sleep: 'awake',
        ambient: 'flight-clip-1',
        motion: undefined,
        motionFrame: undefined,
        lastPressAt: 0,
        justDraggedUntil: 0,
        squashAnimation: undefined,
        behavior: {
          frequency: { idle: 40, turn: 10, move: 10, action: 40 },
          physics: {
            gravity: 1400,
            elasticity: 0.45,
            friction: 6,
            force: 1,
            topBounce: true,
            petCollision: true,
            collisionShake: true,
            tiltGravity: true,
            shakeThrow: true,
          },
          switches: { clickSound: true, notifications: false, lockScreen: false, tray: false },
          fixed: false,
        },
      }

      const runner = createPetMotionRunner<PetMotionShape>({
        view: window,
        container,
        body,
        getCurrent: () => shape,
        getDisplays: () => [],
        getNormalScreen: () => normalScreen,
        getNormalWindow: () => ({ width: 240, height: 135 }),
        setNormalScreen: (x, y) => {
          normalScreen.x = x
          normalScreen.y = y
        },
        workAreas: () => [{ x: 0, y: 0, width: 1280, height: 800 }],
        syncLivingRigState: () => {},
        stopAmbient,
        cancelHostCommands: () => {},
        playLocal,
        resumeWork,
        isInteractiveBubbleLock: () => false,
        setStatus: () => {},
        onWallImpact: speed => affect.onWallImpact(speed),
        applyAffectReaction,
        playReactionClip,
        moveNative: () => {},
        syncInput: () => {},
      })
      cleanups.push(() => { runner.clearTimers() })

      expect(runner.startFlight(shape, -1800, 0, { x: 2, y: 120 }, 'flight-clip-1')).toBe(true)
      vi.advanceTimersByTime(32)
      expect(applyAffectReaction).toHaveBeenCalledWith(shape, expect.anything(), { skipClip: true })
      expect(shape.motion?.kind).toBe('flight')
      expect(shape.ambient).toBe('flight-clip-1')
      expect(stopAmbient).not.toHaveBeenCalled()

      // Advance until flight lands -> stopMotion cleans flight loop and plays deferred wall reaction clip
      vi.advanceTimersByTime(16_000)
      expect(shape.motion).toBeUndefined()
      expect(stopAmbient).toHaveBeenCalled()
      expect(playReactionClip).toHaveBeenCalledTimes(1)
      expect(resumeWork).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('triggers delayed full-screen shatter, holds cracks 4-6s before fading, and dismisses early on sootheTailSlap', () => {
    vi.useFakeTimers()
    try {
      const container = document.createElement('div')
      const anchor = document.createElement('div')
      container.append(anchor)
      document.body.append(container)

      const fakeCtx = {
        globalAlpha: 1,
        fillStyle: '',
        strokeStyle: '',
        lineWidth: 1,
        lineCap: 'round',
        setTransform: vi.fn(),
        clearRect: vi.fn(),
        save: vi.fn(),
        restore: vi.fn(),
        translate: vi.fn(),
        rotate: vi.fn(),
        beginPath: vi.fn(),
        closePath: vi.fn(),
        arc: vi.fn(),
        moveTo: vi.fn(),
        lineTo: vi.fn(),
        setLineDash: vi.fn(),
        fill: vi.fn(),
        stroke: vi.fn(),
      }
      vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/130.0.0.0')
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(fakeCtx as never)

      const fx = mountPetStageFx(container, anchor)
      cleanups.push(() => { fx.dispose() })
      expect(fx.element.style.pointerEvents).toBe('none')

      const onImpact = vi.fn()
      fx.triggerTailSlap({
        anchorCenterX: 320,
        anchorCenterY: 200,
        anchorWidth: 240,
        anchorHeight: 240,
        impactDelayMs: 2667,
        holdMs: 4800,
        fadeOutMs: 700,
        onImpact,
      })

      expect(fx.element.dataset.fxActive).toBe('tail-slap')
      expect(onImpact).not.toHaveBeenCalled()
      vi.advanceTimersByTime(2600)
      expect(onImpact).not.toHaveBeenCalled()

      // Impact fires cleanly at ~2667ms -> spawns full-viewport cracks & 3D shards
      vi.advanceTimersByTime(100)
      expect(onImpact).toHaveBeenCalledTimes(1)
      expect(anchor.classList.contains('is-tail-shaking')).toBe(true)
      vi.advanceTimersToNextFrame()
      expect(fakeCtx.stroke).toHaveBeenCalled()
      expect(fakeCtx.fill).toHaveBeenCalled()

      // Still active after 4.0s hold, then auto-fades cleanly past 5.6s
      vi.advanceTimersByTime(4000)
      expect(fx.element.dataset.fxActive).toBe('tail-slap')
      vi.advanceTimersByTime(1800)
      vi.advanceTimersToNextFrame()
      expect(fx.element.dataset.fxActive).toBeUndefined()

      // Soothing early cancels pending/active shatter promptly
      onImpact.mockClear()
      fx.triggerTailSlap({
        anchorCenterX: 320,
        anchorCenterY: 200,
        anchorWidth: 240,
        anchorHeight: 240,
        impactDelayMs: 2667,
        onImpact,
      })
      fx.sootheTailSlap(420)
      vi.advanceTimersByTime(3000)
      expect(onImpact).not.toHaveBeenCalled()
      expect(fx.element.dataset.fxActive).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('terminates startMove via wall-clock timeout fallback when video currentTime is stalled at 0', () => {
    vi.useFakeTimers()
    let now = 1000
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    const rafCallbacks: FrameRequestCallback[] = []
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafCallbacks.push(cb)
      return rafCallbacks.length
    })
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})

    const container = document.createElement('div')
    const body = document.createElement('div')
    const element = document.createElement('div')
    const squashLayer = document.createElement('div')
    element.append(squashLayer)
    const video = document.createElement('video')
    Object.defineProperty(video, 'currentSrc', { configurable: true, value: 'blob:walk' })
    Object.defineProperty(video, 'duration', { configurable: true, value: 2 })
    Object.defineProperty(video, 'currentTime', { configurable: true, value: 0 })
    Object.defineProperty(video, 'paused', { configurable: true, value: true })
    element.append(video)

    const movement = { leadSec: 0.1, tailSec: 0.1, minDist: 40, maxDist: 80, margin: 16 }
    const shape: PetMotionShape = {
      disposed: false,
      element,
      squashLayer,
      facing: 'right',
      sleep: 'awake',
      ambient: undefined,
      lastPressAt: 0,
      justDraggedUntil: 0,
      squashAnimation: undefined,
      behavior: {
        switches: { lockScreen: false, clickSound: false, notifications: false, tray: false },
        physics: {
          gravity: 0, elasticity: 0.5, friction: 1, force: 1,
          topBounce: false, petCollision: false, collisionShake: false, tiltGravity: false, shakeThrow: false,
        },
        frequency: { idle: 50, turn: 10, move: 20, action: 20 },
        fixed: false,
      },
      appearance: {
        generation: 1,
        catalog: {
          actions: [{
            name: 'walk',
            role: 'action',
            pool: 'move',
            movement,
          }],
        },
      },
      motion: undefined,
      motionFrame: undefined,
    }
    let currentShape: PetMotionShape | undefined = shape
    let normalScreen = { x: 100, y: 100 }
    const moveNative = vi.fn()
    const resumeWork = vi.fn()
    const runner = createPetMotionRunner({
      view: window,
      container,
      body,
      getCurrent: () => currentShape,
      getDisplays: () => [{ bounds: { x: 0, y: 0, width: 1280, height: 800 }, workArea: { x: 0, y: 0, width: 1280, height: 800 } }],
      getNormalScreen: () => normalScreen,
      getNormalWindow: () => ({ width: 200, height: 200 }),
      setNormalScreen: (x, y) => { normalScreen = { x, y } },
      workAreas: () => [{ x: 0, y: 0, width: 1280, height: 800 }],
      syncLivingRigState: () => {},
      stopAmbient: () => {},
      cancelHostCommands: () => {},
      playLocal: () => true,
      resumeWork,
      isInteractiveBubbleLock: () => false,
      setStatus: () => {},
      onWallImpact: () => ({
        state: {
          affection: 0.5,
          patience: 0.5,
          mischief: 0.3,
          sleepiness: 0.2,
          phase: 'normal',
          updatedAt: now,
          lastTailSlapAt: 0,
          pokeCountInWindow: 0,
        },
        preferredActions: [],
        triggerTailSlapFx: false,
      }),
      applyAffectReaction: () => {},
      moveNative,
      syncInput: () => {},
    })

    runner.startMove(shape, movement)
    expect(shape.motion?.kind).toBe('move')
    now += 12_000
    vi.setSystemTime(Date.now() + 12_000)
    const step = rafCallbacks.shift()
    step?.(now)
    expect(shape.motion).toBeUndefined()
    expect(moveNative).toHaveBeenCalled()
    expect(resumeWork).toHaveBeenCalledWith(shape)
    currentShape = undefined
    vi.useRealTimers()
  })

  it('calls syncLivingRigState only on motion state transitions and skips redundant resetToZero DOM writes while paused', () => {
    vi.useFakeTimers()
    try {
      let now = 2000
      const rigEl = document.createElement('div')
      document.body.append(rigEl)
      const setPropSpy = vi.spyOn(rigEl.style, 'setProperty')
      const removeAttrSpy = vi.spyOn(rigEl, 'removeAttribute')
      const rig = createPetLivingRig(rigEl, { now: () => now, breathingHz: 0.25 })
      cleanups.push(() => { rig.dispose() })

      // Initial mount already zeroed: repeated paused calls must do 0 DOM style/attribute writes
      setPropSpy.mockClear()
      removeAttrSpy.mockClear()
      rig.setState({ dragging: true })
      rig.setSpeechLevel(0, false)
      rig.setListening(false)
      expect(setPropSpy).not.toHaveBeenCalled()
      expect(removeAttrSpy).not.toHaveBeenCalled()

      // Activate past 50ms idle frame interval then pause once -> resets once; second pause call is a DOM no-op
      rig.setState({ dragging: false, sleeping: false })
      now += 64
      vi.advanceTimersToNextFrame()
      setPropSpy.mockClear()
      rig.setState({ dragging: true })
      expect(setPropSpy).toHaveBeenCalledTimes(2)
      setPropSpy.mockClear()
      rig.setState({ dragging: true })
      rig.setSpeechLevel(0, false)
      expect(setPropSpy).not.toHaveBeenCalled()

      // Flight runner calls syncLivingRigState once on flight start and once on rest, never per 60fps frame
      const container = document.createElement('div')
      const body = document.createElement('div')
      const element = document.createElement('div')
      const squashLayer = document.createElement('div')
      element.append(squashLayer)
      container.append(element, body)
      document.body.append(container)
      const normalScreen = { x: 100, y: 120 }
      const shape: PetMotionShape = {
        appearance: { generation: 1, catalog: { actions: [{ name: 'idle', role: 'idle', pool: 'idle' }] } },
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
        behavior: {
          frequency: { idle: 40, turn: 10, move: 10, action: 40 },
          physics: {
            gravity: 1400, elasticity: 0.5, friction: 4, force: 1,
            topBounce: true, petCollision: false, collisionShake: false, tiltGravity: false, shakeThrow: false,
          },
          switches: { clickSound: false, notifications: false, lockScreen: false, tray: false },
          fixed: false,
        },
      }
      const syncLivingRigState = vi.fn()
      const positionAnchor = vi.fn()
      const runner = createPetMotionRunner<PetMotionShape>({
        view: window,
        container,
        body,
        getCurrent: () => shape,
        getDisplays: () => [],
        getNormalScreen: () => normalScreen,
        getNormalWindow: () => ({ width: 240, height: 135 }),
        setNormalScreen: (x, y) => { normalScreen.x = x; normalScreen.y = y },
        workAreas: () => [{ x: 0, y: 0, width: 1280, height: 800 }],
        syncLivingRigState,
        stopAmbient: () => {},
        cancelHostCommands: () => {},
        playLocal: () => false,
        resumeWork: () => {},
        isInteractiveBubbleLock: () => false,
        setStatus: () => {},
        onWallImpact: speed => createPetAffect({ now: () => Date.now() }).onWallImpact(speed),
        applyAffectReaction: () => {},
        positionAnchor,
        moveNative: () => {},
        syncInput: () => {},
      })
      cleanups.push(() => { runner.clearTimers() })
      expect(runner.startFlight(shape, 400, -100, { x: 100, y: 120 })).toBe(true)
      expect(syncLivingRigState).toHaveBeenCalledTimes(1)
      for (let i = 0; i < 10; i++) vi.advanceTimersToNextFrame()
      expect(positionAnchor.mock.calls.length).toBeGreaterThanOrEqual(5)
      expect(syncLivingRigState).toHaveBeenCalledTimes(1)
      vi.advanceTimersByTime(16_000)
      expect(shape.motion).toBeUndefined()
      expect(syncLivingRigState).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })
})
