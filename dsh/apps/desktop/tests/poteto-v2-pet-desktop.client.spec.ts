// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PetDesktopAppearance, PetDesktopMessage, PetRendererApi } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { PetPlayer, PetPlayerAppearance, PetPlayerOptions } from '@deepseek-ai/dsh-client-ui-avenlo-pet/player'
import { createPetBehaviorBrain, type PetBehaviorContext } from '../src/client/pet-behavior-brain.ts'
import { createPetLivingRig } from '../src/client/pet-living-rig.ts'
import { mountPetDocument } from '../src/client/pet-document.ts'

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

function basicAppearance(generation = 1): PetDesktopAppearance {
  const mkAsset = (name: string, role: 'idle' | 'action' | 'speaking' = 'action', seed = 'a') => ({
    name,
    role,
    mime: 'video/webm' as const,
    dataBase64: btoa(`clip-${seed}`),
    digest: seed.repeat(64).slice(0, 64),
  })
  return {
    generation,
    requestId: 'prepare-1',
    appearanceId: 'fish',
    appearanceVersion: '1',
    appearanceRevision: 1,
    assets: [
      mkAsset('idle', 'idle', '0'),
      mkAsset('talk', 'speaking', '1'),
    ],
    catalog: {
      actions: [
        { name: 'idle', role: 'idle', pool: 'idle' },
        { name: 'talk', role: 'speaking', pool: 'event', category: 'workStatus' },
      ],
      scheduler: { top: { idle: 80, turn: 10, move: 10 }, categories: {} },
    },
  }
}

async function mountActivatedPet() {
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
  dispatch({ type: 'appearance', appearance: basicAppearance() })
  players[0]?.resolve()
  await flush()
  dispatch({ type: 'activate', generation: 1, requestId: 'prepare-1', appearanceRevision: 1 })
  return { container, api, dispatch }
}

describe('poteto-v2 desktop pet regressions', () => {
  it('P0: keeps headAngleZ strictly 0deg across all macro postures in pet-behavior-brain', () => {
    const cases: readonly { label: string; context: PetBehaviorContext; expectedPosture: string }[] = [
      { label: 'idle', context: { workState: 'idle', listening: false, speaking: false, resting: 'awake' }, expectedPosture: 'idle' },
      { label: 'listening', context: { listening: true }, expectedPosture: 'listening' },
      { label: 'thinking', context: { listening: false, workState: 'thinking' }, expectedPosture: 'thinking' },
      { label: 'working', context: { workState: 'working' }, expectedPosture: 'thinking' },
      { label: 'speaking', context: { workState: 'idle', speaking: true }, expectedPosture: 'speaking' },
      { label: 'empathizing', context: { speaking: false, workState: 'waiting' }, expectedPosture: 'empathizing' },
      { label: 'celebrating', context: { workState: 'success' }, expectedPosture: 'celebrating' },
      { label: 'resting', context: { workState: 'idle', resting: 'sleep', sleeping: true }, expectedPosture: 'resting' },
      { label: 'sulking', context: { resting: 'awake', sleeping: false, sulking: true, anger: 0.8 }, expectedPosture: 'sulking' },
    ]
    const brain = createPetBehaviorBrain({ breathingHz: 0.25, seed: 11 })
    let nowMs = 0
    for (const item of cases) {
      brain.reset()
      brain.setContext({
        workState: 'idle',
        listening: false,
        speaking: false,
        resting: 'awake',
        sleeping: false,
        sulking: false,
        anger: 0,
        chatAffect: undefined,
        coDrivePhase: undefined,
        reaction: undefined,
        ...item.context,
      })
      let frame = brain.snapshot()
      for (let i = 0; i < 6; i += 1) {
        nowMs += 100
        frame = brain.step({
          dtMs: 100,
          nowMs,
          paused: false,
          voicePulse: item.expectedPosture === 'speaking' ? 0.6 : 0,
          headYawDeg: 0,
          headPitchDeg: 0,
          translateXPx: 0,
          translateYPx: 0,
          scaleX: 1,
          scaleY: 1,
        })
      }
      expect(frame.posture, item.label).toBe(item.expectedPosture)
      expect(frame.headAngleZ, `${item.label} headAngleZ must stay upright at 0`).toBe(0)
    }
  })

  it('P0: keeps .pet-rig strictly upright with zero perspective/rotate distortion while preserving breathing and speech pulse', () => {
    vi.useFakeTimers()
    let now = 1000
    const rigEl = document.createElement('div')
    document.body.append(rigEl)
    const rig = createPetLivingRig(rigEl, { now: () => now, breathingHz: 0.34 })
    cleanups.push(() => { rig.dispose() })

    rig.setState({ sleeping: false, sulking: false, dragging: false, hidden: false, panicHidden: false })
    rig.setBehaviorContext?.({ workState: 'thinking' })
    rig.setCursorTarget(0.8, -0.7)
    rig.setListening(true)

    let sawBreathing = false
    for (let i = 0; i < 40; i += 1) {
      now += 60
      vi.advanceTimersToNextFrame()
      const snap = rig.snapshot()
      expect(snap.rotateXDeg).toBe(0)
      expect(snap.rotateYDeg).toBe(0)
      expect(snap.transform).not.toMatch(/perspective|rotateX|rotateY|rotateZ/i)
      expect(rigEl.style.transform).not.toMatch(/perspective|rotateX|rotateY|rotateZ/i)
      expect(rigEl.style.getPropertyValue('--pet-rig-transform')).not.toMatch(/perspective|rotateX|rotateY|rotateZ/i)
      if (Math.abs(snap.breathingOffsetPx) > 0.3) sawBreathing = true
    }
    expect(sawBreathing).toBe(true)

    rig.setSpeechLevel(0.8, true)
    now += 32
    vi.advanceTimersToNextFrame()
    const speakingSnap = rig.snapshot()
    expect(speakingSnap.voicePulse).toBeGreaterThan(0.2)
    expect(speakingSnap.scaleY).toBeGreaterThan(1)
    expect(speakingSnap.transform).toContain('translate3d(')
    expect(speakingSnap.transform).toContain('scale(')
    expect(speakingSnap.transform).not.toMatch(/perspective|rotate[XYZ]?/i)
  })

  it('P0: resets both stage transform and transformOrigin when disabling edge-peek', async () => {
    const { container, dispatch } = await mountActivatedPet()
    const stage = container.querySelector<HTMLElement>('.pet-stage')!
    expect(stage).not.toBeNull()

    stage.style.transform = 'rotateZ(45deg)'
    stage.style.transformOrigin = '50% 50%'

    dispatch({ type: 'command', command: { kind: 'edge-peek', generation: 1, enabled: false } })
    expect(stage.style.transform).toBe('')
    expect(stage.style.transformOrigin).toBe('')
  })

  it('P1: restores callPanel when closing pet quick composer during an active Live Call', async () => {
    const { container, dispatch } = await mountActivatedPet()
    const callPanel = container.querySelector<HTMLElement>('[data-pet-call-panel]')!
    const composer = container.querySelector<HTMLFormElement>('[data-pet-composer]')!
    const chatBtn = container.querySelector<HTMLButtonElement>('[data-pet-chat]')!

    // Enter active Live Call
    dispatch({ type: 'notice', generation: 1, text: '通话中', call: 'connected', sessionId: 'sess-call' })
    expect(callPanel.hidden).toBe(false)

    // Open quick composer -> temporarily hides callPanel
    chatBtn.click()
    expect(composer.hidden).toBe(false)
    expect(callPanel.hidden).toBe(true)

    // Close quick composer via Escape -> MUST restore callPanel because Live Call is still active!
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(composer.hidden).toBe(true)
    expect(callPanel.hidden).toBe(false)

    // Re-open composer and close via outside pointerdown -> also restores callPanel
    chatBtn.click()
    expect(composer.hidden).toBe(false)
    expect(callPanel.hidden).toBe(true)
    document.dispatchEvent(new MouseEvent('pointerdown', { button: 0, bubbles: true }))
    expect(composer.hidden).toBe(true)
    expect(callPanel.hidden).toBe(false)

    // After call ends, opening & closing composer keeps callPanel hidden
    dispatch({ type: 'notice', generation: 1, text: '通话已结束。', call: 'ended', sessionId: 'sess-call' })
    expect(callPanel.hidden).toBe(true)
    chatBtn.click()
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(callPanel.hidden).toBe(true)
  })

  it('P0: silences work-done/error offline voice pack and notifications whenever a global Chat or Skydive voice call is active (voiceCallActive: true)', async () => {
    const originalAudio = window.Audio
    const originalNotification = globalThis.Notification
    const playedSrcs: string[] = []
    const pausedAudio: Array<{ src: string; pause: ReturnType<typeof vi.fn> }> = []
    class FakeAudio {
      src: string
      volume = 1
      currentTime = 0
      pause = vi.fn()
      load = vi.fn()
      removeAttribute = vi.fn()
      play = vi.fn(async () => { playedSrcs.push(this.src) })
      constructor(src = '') {
        this.src = src
        pausedAudio.push({ src, pause: this.pause })
      }
    }
    const notifSpy = vi.fn()
    function FakeNotification(title: string, opts?: NotificationOptions) { notifSpy(title, opts) }
    Object.defineProperty(window, 'Audio', { configurable: true, writable: true, value: FakeAudio })
    Object.defineProperty(globalThis, 'Notification', { configurable: true, writable: true, value: FakeNotification })

    try {
      const { dispatch } = await mountActivatedPet()

      // 1. Active global Chat/Skydive call arrives via companion-state (state.callRequested stays false)
      dispatch({
        type: 'command',
        command: { kind: 'companion-state', generation: 1, voiceCallActive: true },
      })

      // 2. Work transitions to success/error during active call must not play done/error audio or Notification
      dispatch({ type: 'command', command: { kind: 'work', generation: 1, state: 'working', task: '执行屏幕操作' } })
      dispatch({ type: 'command', command: { kind: 'work', generation: 1, state: 'success', task: '完成' } })
      dispatch({ type: 'command', command: { kind: 'work', generation: 1, state: 'error', task: '失败' } })
      expect(playedSrcs.some(src => src.includes('done-') || src.includes('error-'))).toBe(false)
      expect(notifSpy).not.toHaveBeenCalled()

      // 3. After call ends (voiceCallActive: false), work success resumes; next call stops playing audio
      dispatch({
        type: 'command',
        command: { kind: 'companion-state', generation: 1, voiceCallActive: false },
      })
      dispatch({ type: 'command', command: { kind: 'work', generation: 1, state: 'working', task: '后台编译' } })
      dispatch({ type: 'command', command: { kind: 'work', generation: 1, state: 'success', task: '编译完成' } })
      expect(playedSrcs.some(src => src.includes('done-'))).toBe(true)

      const lastPlayed = pausedAudio.at(-1)!
      dispatch({
        type: 'command',
        command: { kind: 'companion-state', generation: 1, voiceCallActive: true },
      })
      expect(lastPlayed.pause).toHaveBeenCalled()
    } finally {
      Object.defineProperty(window, 'Audio', { configurable: true, writable: true, value: originalAudio })
      Object.defineProperty(globalThis, 'Notification', { configurable: true, writable: true, value: originalNotification })
    }
  })
})
