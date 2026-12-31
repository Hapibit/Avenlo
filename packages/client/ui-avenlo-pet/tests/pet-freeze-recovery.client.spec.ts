// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PetDesktopApi, PetDesktopEvent } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type {
  PetActionMeta,
  PetAsset,
  PetCommandId,
  PetId,
  PetView,
  PlaybackId,
  PlaybackRecord,
} from '@deepseek-ai/dsh-avenlo-pet/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { startPetDesktopBridge, type PetBridgeRemote } from '../src/client/desktop-bridge.ts'
import { createPetSpeechController, type PetSpeechControllerOptions } from '../src/client/mount-speech.ts'
import {
  createPetPlayer,
  type PetPlayerAppearance,
  type PetPlayerCommand,
  type PetPlayerReceipt,
  type PetVideoTarget,
} from '../src/client/player.ts'
import { resetReminderAudioContext } from '../src/client/todo-reminder-client.ts'
import { watchPetWithSlowRecovery } from '../src/client/watch-retry.ts'
import { createBrowserPetCarrier, type BrowserPetCarrier } from '../src/client/web-pet-carrier.ts'
import {
  createAssetBlobCache,
  playBaseLoop,
  playClip,
  type PetSlotState,
} from '../src/client/web-pet-carrier-assets.ts'
import { DEFAULT_WEB_PHYSICS } from '../src/client/web-pet-physics.ts'
import { petFixture } from './fixture.client.ts'

async function flush(ticks = 20): Promise<void> {
  for (let i = 0; i < ticks; i += 1) await Promise.resolve()
}

class MockPlayerVideo extends EventTarget implements PetVideoTarget {
  src = ''
  loop = false
  muted = false
  autoplay = false
  playsInline = false
  paused = true
  ended = false
  currentTime = 0
  duration = Number.NaN
  readyState = 2
  classes = new Set<string>()
  classList = {
    add: (name: string) => { this.classes.add(name) },
    remove: (name: string) => { this.classes.delete(name) },
  }
  resolvePlay: (() => void) | undefined
  rejectPlay: ((reason: Error) => void) | undefined
  frames = new Map<number, VideoFrameRequestCallback>()
  nextFrame = 0
  load = vi.fn()
  pause = vi.fn(() => { this.paused = true })
  play = vi.fn(() => new Promise<void>((resolve, reject) => {
    this.resolvePlay = () => { this.paused = false; this.ended = false; resolve() }
    this.rejectPlay = reject
  }))
  removeAttribute(name: string) { if (name === 'src') this.src = '' }
  requestVideoFrameCallback = (callback: VideoFrameRequestCallback) => {
    const id = ++this.nextFrame
    this.frames.set(id, callback)
    return id
  }
  cancelVideoFrameCallback = vi.fn((id: number) => { this.frames.delete(id) })
  emit(name: string) { this.dispatchEvent(new Event(name)) }
  frame() {
    const callbacks = [...this.frames.values()]
    this.frames.clear()
    for (const callback of callbacks) {
      callback(0, {
        presentationTime: 0,
        expectedDisplayTime: 0,
        width: 1,
        height: 1,
        mediaTime: 0,
        presentedFrames: 1,
        processingDuration: 0,
      })
    }
  }
}

const makeAppearance = (): PetPlayerAppearance => ({
  id: 'fish',
  version: 'v1',
  appearanceRevision: 1,
  actions: [
    { name: 'idle', role: 'idle', blob: new Blob(['idle'], { type: 'video/webm' }) },
    { name: 'eat', role: 'action', blob: new Blob(['eat'], { type: 'video/webm' }) },
  ],
})

const makeCmd = (commandId: string): PetPlayerCommand => ({
  commandId,
  appearanceId: 'fish',
  appearanceVersion: 'v1',
  appearanceRevision: 1,
  rendererGeneration: 1,
  name: 'eat',
})

async function commitVideo(video: MockPlayerVideo): Promise<void> {
  video.emit('loadeddata')
  video.resolvePlay?.()
  await flush(5)
  video.frame()
  await flush(5)
}

function makeMinimalSlot(video: HTMLVideoElement, onClipRecover?: () => void): PetSlotState {
  const root = document.createElement('div')
  const stage = document.createElement('div')
  const holdCanvas = document.createElement('canvas')
  holdCanvas.dataset.holding = 'true'
  stage.append(holdCanvas, video)
  root.append(stage)
  document.body.append(root)
  const actions: PetActionMeta[] = [
    { name: 'idle', role: 'idle', pool: 'idle' },
    { name: 'wave', role: 'action', pool: 'category', category: 'demo' },
    { name: 'jump', role: 'action', pool: 'category', category: 'demo' },
  ]
  const assets = new Map([
    ['idle', { name: 'idle', role: 'idle' as const, mime: 'video/webm' as const, dataBase64: btoa('idle'), digest: '1'.repeat(64) }],
    ['wave', { name: 'wave', role: 'action' as const, mime: 'video/webm' as const, dataBase64: btoa('wave'), digest: '2'.repeat(64) }],
    ['jump', { name: 'jump', role: 'action' as const, mime: 'video/webm' as const, dataBase64: btoa('jump'), digest: '3'.repeat(64) }],
  ])
  return {
    petId: 'avenlo-pet',
    generation: 1,
    visible: true,
    speaking: false,
    speakingLevel: 0,
    callSpeaking: false,
    callSpeakingLevel: 0,
    sleeping: false,
    softSleeping: false,
    sleepPhase: 'awake',
    clickSound: true,
    interactionId: 0,
    sleepStarting: undefined,
    fixed: false,
    userDragged: false,
    dragging: false,
    motionKind: 'idle',
    motionRafId: undefined,
    flightVelocity: null,
    squashAnimation: undefined,
    tiltAnimation: undefined,
    squashTimer: undefined,
    lastPressAt: 0,
    lastDizzyBounceAt: Number.NEGATIVE_INFINITY,
    physics: { ...DEFAULT_WEB_PHYSICS },
    requestedWidth: 220,
    home: { anchor: 'bottom-right', offsetX: 24, offsetY: 24 },
    lastHomeKey: undefined,
    workState: 'idle',
    workTask: null,
    root,
    stage,
    video,
    holdCanvas,
    idleTimer: undefined,
    impactTimer: undefined,
    shakeTimer: undefined,
    sulkingCooldownTimer: undefined,
    affectPhase: 'normal',
    lastTailSlapAt: Number.NEGATIVE_INFINITY,
    sulkingReversed: false,
    facing: 'left',
    frequency: { idle: 68, turn: 5, move: 5, action: 22 },
    companionState: undefined,
    gestureId: 0,
    lastPettingAt: Number.NEGATIVE_INFINITY,
    pettingCursor: 0,
    awakeClickTimes: [],
    tickleClickTimes: [],
    recentClickNames: [],
    recentActionNames: [],
    currentObjectUrl: undefined,
    currentClipName: undefined,
    playGeneration: 0,
    clipWatchdogTimer: undefined,
    clipWatchdogCleanup: undefined,
    onClipRecover,
    cancelActiveDrag: undefined,
    videoPlayPending: false,
    lastPlayErrorAt: 0,
    activeCommandId: undefined,
    activeCommandIdentity: undefined,
    activeCommandGeneration: undefined,
    assetCache: createAssetBlobCache(),
    prepared: undefined,
    active: {
      requestId: 'r1',
      appearanceId: 'fish',
      appearanceVersion: '1',
      appearanceRevision: 1,
      assets,
      catalog: { actions, scheduler: { top: { idle: 100, turn: 0, move: 0 }, categories: {} } },
      idleName: 'idle',
      speakingName: undefined,
      actionNames: ['wave', 'jump'],
    },
    bounds: { x: 100, y: 100, width: 220, height: 220 },
  }
}

describe('pet freeze recovery regressions', () => {
  let activeCarrier: BrowserPetCarrier | undefined

  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(async () => {
    activeCarrier?.dispose()
    activeCarrier = undefined
    await resetReminderAudioContext()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    document.body.innerHTML = ''
    document.getElementById('avenlo-web-pet-styles')?.remove()
  })

  it('player.ts recovers stalled non-looping clip via completion watchdog and treats near-end timeout as ended', async () => {
    let urlSeq = 0
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:p-${++urlSeq}`)
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const front = new MockPlayerVideo()
    const back = new MockPlayerVideo()
    const receipts: PetPlayerReceipt[] = []
    const player = createPetPlayer({
      front,
      back,
      rendererGeneration: 1,
      loadTimeoutMs: 500,
      onReceipt: (receipt) => { receipts.push(receipt) },
    })

    const init = player.setAppearance(makeAppearance())
    await commitVideo(back)
    await init

    // 1. Non-looping 10.042s clip stalls at 3.0s -> watchdog fires at 14.042s, reports playback-stalled, restores idle
    front.duration = 10.042
    front.currentTime = 3.0
    expect(player.play(makeCmd('c-stall'))).toEqual({ accepted: true })
    await commitVideo(front)
    expect(receipts.at(-1)).toMatchObject({ commandId: 'c-stall', status: 'playing' })

    vi.advanceTimersByTime(14_100)
    expect(receipts.at(-1)).toMatchObject({ commandId: 'c-stall', status: 'failed', reason: 'playback-stalled' })
    expect(back.src).not.toBe('')
    await commitVideo(back)
    expect(back.classes.has('is-front')).toBe(true)

    // 2. Non-looping clip reaches near end (duration - 0.1s) without firing ended -> watchdog treats as ended and restores idle
    front.duration = 5.0
    front.currentTime = 4.9
    expect(player.play(makeCmd('c-near-end'))).toEqual({ accepted: true })
    await commitVideo(front)
    vi.advanceTimersByTime(9_000)
    expect(receipts.at(-1)).toMatchObject({ commandId: 'c-near-end', status: 'ended', reason: 'video-ended' })
    await commitVideo(back)

    player.dispose()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('player.ts handles short-clip ended-before-rVFC, unexpected pause/stalled 2-strike recovery, and 5s idle budget reset', async () => {
    let urlSeq = 0
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:race-${++urlSeq}`)
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const front = new MockPlayerVideo()
    const back = new MockPlayerVideo()
    const receipts: PetPlayerReceipt[] = []
    const diagnostics: unknown[] = []
    const player = createPetPlayer({
      front,
      back,
      rendererGeneration: 1,
      loadTimeoutMs: 500,
      onReceipt: (receipt) => { receipts.push(receipt) },
      onDiagnostic: (diag) => { diagnostics.push(diag) },
    })

    const init = player.setAppearance(makeAppearance())
    await commitVideo(back)
    await init

    // 1. Short clip ends after play() resolves but before rVFC fires -> completes cleanly as playing -> ended
    expect(player.play(makeCmd('c-short'))).toEqual({ accepted: true })
    front.emit('loadeddata')
    front.resolvePlay?.()
    await flush(5)
    front.paused = true
    front.ended = true
    front.emit('ended')
    expect(receipts.filter(r => r.commandId === 'c-short').map(r => r.status)).toEqual(['playing', 'ended'])
    await commitVideo(back)

    // 2. Unexpected pause triggers play() nudge, and if still frozen across 2 checks (5s), fails cleanly with playback-stalled
    front.duration = 20
    front.currentTime = 1
    expect(player.play(makeCmd('c-pause'))).toEqual({ accepted: true })
    await commitVideo(front)
    const playsBeforePause = front.play.mock.calls.length
    front.paused = true
    front.emit('pause')
    expect(front.play.mock.calls.length).toBeGreaterThan(playsBeforePause)
    // Simulate play nudge staying paused/unrecovered
    vi.advanceTimersByTime(2_500)
    vi.advanceTimersByTime(2_500)
    expect(receipts.at(-1)).toMatchObject({ commandId: 'c-pause', status: 'failed', reason: 'playback-stalled' })
    await commitVideo(back)

    // 3. Idle recovery budget resets after 5s of stable idle playback
    back.emit('error')
    await commitVideo(front)
    vi.advanceTimersByTime(5_000)
    front.emit('error')
    expect(diagnostics).toEqual([])
    expect(back.src).not.toBe('')
    await commitVideo(back)

    player.dispose()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('playClip isolates stale AbortError from interrupted Clip A, re-attaches onended on same-clip replay, and recovers holdCanvas on failure', async () => {
    let urlSeq = 0
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:slot-${++urlSeq}`)
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})

    const video = document.createElement('video')
    let rejectClipA: ((err: Error) => void) | undefined
    let resolveClipB: (() => void) | undefined
    let playCall = 0
    const playSpy = vi.spyOn(video, 'play').mockImplementation(() => {
      playCall += 1
      if (playCall === 1) {
        return new Promise<void>((_resolve, reject) => { rejectClipA = reject })
      }
      if (playCall === 2) {
        return new Promise<void>((resolve) => { resolveClipB = resolve })
      }
      return Promise.resolve()
    })

    const onClipRecover = vi.fn()
    const slot = makeMinimalSlot(video, onClipRecover)
    const clipAFailed = vi.fn()
    const clipBEnded = vi.fn()
    const clipBFailed = vi.fn()

    playClip(slot, 'wave', false, undefined, undefined, clipAFailed)
    playClip(slot, 'jump', false, clipBEnded, undefined, clipBFailed)

    // Stale AbortError from Clip A must NOT null Clip B's onended or fail Clip B
    rejectClipA?.(new DOMException('interrupted by new load', 'AbortError'))
    await flush(5)
    expect(clipAFailed).not.toHaveBeenCalled()
    expect(clipBFailed).not.toHaveBeenCalled()
    expect(video.onended).not.toBeNull()

    resolveClipB?.()
    await flush(5)
    video.onended?.(new Event('ended'))
    expect(clipBEnded).toHaveBeenCalledTimes(1)

    // Same-clip fast-path re-attaches onended, resets currentTime = 0, and retries even if paused within 400ms
    slot.lastPlayErrorAt = Date.now()
    Object.defineProperty(video, 'paused', { configurable: true, value: true })
    video.currentTime = 3.5
    const secondEnded = vi.fn()
    playClip(slot, 'jump', false, secondEnded)
    expect(video.currentTime).toBe(0)
    expect(playSpy).toHaveBeenCalledTimes(3)
    video.onended?.(new Event('ended'))
    expect(secondEnded).toHaveBeenCalledTimes(1)

    // Failure with onFailed === undefined clears holdCanvas.dataset.holding and calls onClipRecover
    slot.holdCanvas.dataset.holding = 'true'
    playSpy.mockRejectedValueOnce(new Error('decoder lost'))
    playClip(slot, 'wave', false)
    await flush(5)
    expect(slot.holdCanvas.dataset.holding).not.toBe('true')
    expect(onClipRecover).toHaveBeenCalledTimes(1)
  })

  it('Web Pet carrier resets terminal workState on interruption, releases drag on window.blur / fixed, and supports preview()', async () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    let urlSeq = 0
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:web-${++urlSeq}`)
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(function (this: HTMLMediaElement) {
      if (!this.getAttribute('src')) return
      Object.defineProperties(this, { videoWidth: { value: 320 }, videoHeight: { value: 180 } })
      queueMicrotask(() => { this.dispatchEvent(new Event('loadeddata')) })
    })

    const carrier = createBrowserPetCarrier()
    activeCarrier = carrier
    if (!carrier?.claimOwner || !carrier.preview) throw new Error('browser carrier with preview unavailable')
    const { ownerToken } = await carrier.claimOwner({ expectedOwner: null })
    await carrier.open({ petId: 'avenlo-pet', generation: 1, visible: true, ownerToken })

    // 1. preview() paints idle immediately without emitting prepared/activated
    await carrier.preview({
      petId: 'avenlo-pet',
      generation: 1,
      requestId: 'resume:1',
      appearanceId: 'fish',
      appearanceVersion: '1',
      appearanceRevision: 1,
      ownerToken,
      assets: [{ name: 'idle', role: 'idle', mime: 'video/webm', digest: 'a'.repeat(64), dataBase64: btoa('idle') }],
      catalog: { actions: [{ name: 'idle', role: 'idle', pool: 'idle' }], scheduler: { top: { idle: 100, turn: 0, move: 0 }, categories: {} } },
    })
    const root = document.querySelector<HTMLElement>('[data-avenlo-web-pet="avenlo-pet"]')!
    const video = root.querySelector<HTMLVideoElement>('video')!
    expect(video.src).toBe('blob:web-1')

    // Full present + activate promotes all actions
    await carrier.present({
      petId: 'avenlo-pet',
      generation: 1,
      requestId: 'resume:1',
      appearanceId: 'fish',
      appearanceVersion: '1',
      appearanceRevision: 1,
      ownerToken,
      assets: [
        { name: 'idle', role: 'idle', mime: 'video/webm', digest: 'a'.repeat(64), dataBase64: btoa('idle') },
        { name: 'celebrate', role: 'action', mime: 'video/webm', digest: 'b'.repeat(64), dataBase64: btoa('cel') },
        { name: 'wave', role: 'action', mime: 'video/webm', digest: 'c'.repeat(64), dataBase64: btoa('wav') },
      ],
      catalog: {
        actions: [
          { name: 'idle', role: 'idle', pool: 'idle' },
          { name: 'celebrate', role: 'action', pool: 'event', category: 'workStatus' },
          { name: 'wave', role: 'action', pool: 'category', category: 'demo' },
        ],
        scheduler: { top: { idle: 100, turn: 0, move: 0 }, categories: {} },
      },
    })
    await carrier.activate({ petId: 'avenlo-pet', generation: 1, requestId: 'resume:1', appearanceRevision: 1, ownerToken })

    // 2. Terminal work ('success') interrupted by Host 'play' resets workState to 'idle'
    await carrier.command({ petId: 'avenlo-pet', generation: 1, ownerToken, kind: 'work', state: 'success', task: '完成' })
    expect(root.dataset.workState).toBe('success')
    await carrier.command({
      petId: 'avenlo-pet',
      generation: 1,
      ownerToken,
      kind: 'play',
      appearanceId: 'fish',
      appearanceVersion: '1',
      name: 'wave',
      identity: {
        petId: 'avenlo-pet' as PetId,
        sessionId: 's1' as SessionId,
        playbackId: 'pb1' as PlaybackId,
        commandId: 'cmd1' as PetCommandId,
        appearanceRevision: 1,
        rendererGeneration: 1,
      },
    })
    expect(root.dataset.workState).toBe('idle')
    video.onended?.(new Event('ended'))

    // 3. Drag released cleanly on window.blur
    const stage = root.querySelector<HTMLElement>('.avenlo-web-pet-stage')!
    stage.setPointerCapture = vi.fn()
    stage.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1, clientX: 200, clientY: 200 }))
    stage.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 1, clientX: 240, clientY: 220 }))
    expect(root.dataset.petMotion).toBe('drag')
    window.dispatchEvent(new Event('blur'))
    expect(root.dataset.petMotion).toBe('idle')
  })

  it('desktop-bridge times out hung lazy action hydration (reporting failed receipt), times out hung handshake, and disposes on closed rendererDetached failure', async () => {
    const actions: PetActionMeta[] = [
      { name: 'idle', role: 'idle', pool: 'idle' },
      { name: 'wave', role: 'action', pool: 'category', category: 'demo' },
    ]
    const first = petFixture()
    first.enabled = true
    first.renderer.ready = true
    first.pendingAppearance = null
    first.appearance = { id: 'fish', version: '1', revision: 1, actions }
    const queue: PetView[] = [first]
    let wake: (() => void) | undefined
    let listener: ((event: PetDesktopEvent) => void) | undefined
    const report = vi.fn<PetBridgeRemote['report']>(async () => 'ok')

    const desktop: PetDesktopApi = {
      open: vi.fn<PetDesktopApi['open']>(async ({ generation }) => {
        listener?.({ type: 'ready', generation })
        listener?.({ type: 'sleep-state', generation, sleeping: false })
        listener?.({ type: 'visibility-state', generation, visible: true })
        return { generation }
      }),
      hide: vi.fn(async () => {}),
      present: vi.fn(async () => {}),
      command: vi.fn(async () => {}),
      activate: vi.fn(async () => {}),
      discard: vi.fn(async () => {}),
      notice: vi.fn(async () => {}),
      subscribe: vi.fn<PetDesktopApi['subscribe']>((handler) => {
        listener = handler
        return () => { listener = undefined }
      }),
    }
    const remote: PetBridgeRemote = {
      watch: async function* (signal) {
        const abort = () => wake?.()
        signal.addEventListener('abort', abort)
        try {
          while (!signal.aborted) {
            const frame = queue.shift()
            if (frame !== undefined) yield frame
            else await new Promise<void>((resolve) => { wake = resolve })
          }
        } finally { signal.removeEventListener('abort', abort) }
      },
      asset: vi.fn<PetBridgeRemote['asset']>(async (_id, _v, name): Promise<PetAsset> => ({
        mime: 'video/webm', dataBase64: btoa(name), digest: `d-${name}`,
      })),
      catalog: vi.fn<PetBridgeRemote['catalog']>(async () => ({
        id: 'fish', version: '1', revision: 1, actions,
        scheduler: { top: { idle: 100, turn: 0, move: 0 }, categories: {} },
      })),
      configure: vi.fn(async () => first),
      importAppearance: vi.fn(async () => first),
      play: vi.fn<PetBridgeRemote['play']>(async (name, rev): Promise<PlaybackRecord> => ({
        petId: 'avenlo-pet' as PetId, sessionId: 's1' as SessionId, playbackId: 'pb1' as PlaybackId,
        commandId: 'cmd1' as PetCommandId, name, appearanceRevision: rev, rendererGeneration: 2,
        status: 'accepted', createdAt: 0, updatedAt: 0, rendererTerminalReported: false,
      })),
      stop: vi.fn(async () => null),
      confirmAppearance: vi.fn(async () => first),
      rendererReady: vi.fn(async () => first),
      rendererDetached: vi.fn(async () => { throw new Error('host unreachable') }),
      report,
      sendInput: vi.fn<PetBridgeRemote['sendInput']>(async (_s, _t, requestId) => ({ queued: true as const, requestId })),
    }
    const onError = vi.fn()
    const bridge = startPetDesktopBridge({
      remote, desktop, failureText: 'fail', actionFailedText: 'fail', sessionFailedText: 'fail',
      queryBalance: vi.fn(async () => null),
      startChat: vi.fn(async () => 's1' as SessionId),
      newSession: vi.fn(async () => 's1' as SessionId),
      onError,
    })

    await flush()
    listener?.({ type: 'prepared', generation: 2, requestId: 'resume:1', appearanceRevision: 1, ok: true })
    await flush()
    listener?.({ type: 'activated', generation: 2, requestId: 'resume:1', appearanceRevision: 1 })
    await flush()

    // Push a Host play command for lazy action 'wave' and never answer 'prepared' -> 15s timeout reports failed receipt
    queue.push({
      ...first,
      revision: 2,
      command: {
        petId: 'avenlo-pet' as PetId,
        sessionId: 's1' as SessionId,
        playbackId: 'pb-lazy' as PlaybackId,
        commandId: 'cmd-lazy' as PetCommandId,
        name: 'wave',
        appearanceRevision: 1,
        rendererGeneration: 2,
        status: 'accepted',
        createdAt: 0,
        updatedAt: 0,
        rendererTerminalReported: false,
      },
    })
    wake?.()
    await flush()
    await vi.advanceTimersByTimeAsync(15_000)
    await flush()
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({ commandId: 'cmd-lazy', status: 'failed', reason: 'lazy-asset-unavailable' }),
      expect.any(AbortSignal),
    )

    // Closed event whose rendererDetached rejects cleanly disposes the bridge instead of leaving a zombie
    listener?.({ type: 'closed', generation: 2 })
    await flush()
    await bridge.done
    expect(desktop.hide).toHaveBeenCalled()
    expect(onError).toHaveBeenCalled()
  })

  it('mount-speech aborts stalled streaming TTS after 15s so speaking lock always clears', async () => {
    const scheduled: { onended: (() => void) | null }[] = []
    class FakeAudioContext {
      state = 'running'
      currentTime = 0
      destination = {}
      createBuffer(_c: number, len: number, rate: number) {
        return { duration: len / rate, getChannelData: () => new Float32Array(len) }
      }
      createBufferSource() {
        const node = {
          buffer: null,
          onended: null as (() => void) | null,
          connect: () => {},
          disconnect: () => {},
          stop: () => {},
          start: () => { scheduled.push(node) },
        }
        return node
      }
      createAnalyser() {
        return { fftSize: 32, connect: () => {}, disconnect: () => {}, getFloatTimeDomainData: (s: Float32Array) => s.fill(0) }
      }
      resume() { return Promise.resolve() }
      close() { this.state = 'closed'; return Promise.resolve() }
    }
    vi.stubGlobal('AudioContext', FakeAudioContext)

    const remote: PetBridgeRemote = {
      watch: async function* () { yield* [] as never[] },
      asset: vi.fn(async () => ({ mime: 'video/webm' as const, dataBase64: '', digest: '' })),
      catalog: vi.fn(async () => ({ id: 'a', version: '1', revision: 1, actions: [], scheduler: { top: { idle: 100, turn: 0, move: 0 }, categories: {} } })),
      configure: vi.fn(async () => petFixture()),
      importAppearance: vi.fn(async () => petFixture()),
      play: vi.fn(),
      stop: vi.fn(async () => null),
      confirmAppearance: vi.fn(async () => petFixture()),
      rendererReady: vi.fn(async () => petFixture()),
      rendererDetached: vi.fn(async () => null),
      report: vi.fn(async () => 'ok' as const),
      sendInput: vi.fn<PetBridgeRemote['sendInput']>(async (_s, _t, requestId) => ({ queued: true as const, requestId })),
      synthesizeSpeechStream: async function* () {
        yield 'AAAA'
        await new Promise<void>(() => {})
      },
    }
    const translate: PetSpeechControllerOptions['t'] = key => key
    const speechCtrl = createPetSpeechController({
      remote,
      desktop: undefined,
      t: translate,
      canPlayPetSpeech: () => true,
      watchActivity: () => () => {},
      supportsCollection: true,
      ignoreOptional: () => () => {},
    })
    const started = vi.fn()
    const outcome = speechCtrl.petSpeech('测试流式卡死', new AbortController().signal, started).then(
      () => 'resolved',
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    )
    await flush()
    expect(started).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(15_000)
    await flush()
    expect(await outcome).toContain('stalled')
  })

  it('watchPetWithSlowRecovery recovers automatically after fast retries exhaust during a transient outage', async () => {
    let attempts = 0
    const fastExhausted = vi.fn()
    const controller = new AbortController()
    const received: number[] = []
    const task = (async () => {
      for await (const value of watchPetWithSlowRecovery(
        async function* () {
          attempts += 1
          if (attempts <= 4) throw new Error('transient outage')
          yield 42
          controller.abort()
        },
        controller.signal,
        'ended',
        { onFastRetriesExhausted: fastExhausted },
      )) {
        received.push(value)
      }
    })()

    // Fast retries: 250 + 500 + 1000 = 1750ms -> 4 attempts fail -> fastExhausted fires
    await vi.advanceTimersByTimeAsync(1_750)
    await flush()
    expect(fastExhausted).toHaveBeenCalledTimes(1)
    expect(attempts).toBe(4)

    // Slow recovery: +10_000ms -> 5th attempt succeeds and yields 42
    await vi.advanceTimersByTimeAsync(10_000)
    await flush()
    await task
    expect(received).toEqual([42])
  })

  it('player.ts does not falsely kill healthy looping idle clip when currentTime wraps around after a transient waiting event', async () => {
    let urlSeq = 0
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:wrap-${++urlSeq}`)
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const front = new MockPlayerVideo()
    const back = new MockPlayerVideo()
    const diagnostics: Array<{ stage: string; reason: string }> = []
    const player = createPetPlayer({
      front,
      back,
      rendererGeneration: 1,
      loadTimeoutMs: 500,
      onReceipt: () => {},
      onDiagnostic: (diag) => { diagnostics.push(diag) },
    })
    const init = player.setAppearance(makeAppearance())
    back.duration = 3.0
    back.readyState = 4
    back.currentTime = 1.8
    await commitVideo(back)
    await init

    // Transient waiting event on healthy 3s loop: 1.8s -> wraps to 1.3s -> wraps to 0.8s
    back.emit('waiting')
    back.currentTime = 1.3
    await vi.advanceTimersByTimeAsync(2_500)
    await flush()
    back.currentTime = 0.8
    await vi.advanceTimersByTimeAsync(2_500)
    await flush()

    expect(back.paused).toBe(false)
    expect(diagnostics).toHaveLength(0)
    player.dispose()
  })

  it('desktop-bridge renews 15s handshake timer on asset-ack across >15s transfer and clears timer during slow confirmAppearance(true)', async () => {
    const actions: PetActionMeta[] = [
      { name: 'idle', role: 'idle', pool: 'idle' },
      { name: 'wave', role: 'action', pool: 'category', category: 'demo' },
    ]
    const first = petFixture()
    first.enabled = true
    first.pendingAppearance = { requestId: 'candidate', id: 'fish', version: '1', revision: 1, actions }
    const committed: PetView = {
      ...first,
      revision: first.revision + 1,
      appearance: { id: 'fish', version: '1', revision: 1, actions },
      pendingAppearance: null,
    }
    const queue: PetView[] = [first]
    let wake: (() => void) | undefined
    let listener: ((event: PetDesktopEvent) => void) | undefined
    let resolveConfirm!: (view: PetView) => void
    const confirmAppearance = vi.fn<PetBridgeRemote['confirmAppearance']>(
      () => new Promise<PetView>((resolve) => { resolveConfirm = resolve }),
    )
    const desktop: PetDesktopApi = {
      open: vi.fn<PetDesktopApi['open']>(async ({ generation }) => {
        listener?.({ type: 'ready', generation })
        return { generation }
      }),
      hide: vi.fn(async () => {}),
      present: vi.fn(async () => {}),
      command: vi.fn(async () => {}),
      activate: vi.fn(async () => {}),
      discard: vi.fn(async () => {}),
      notice: vi.fn(async () => {}),
      subscribe: vi.fn<PetDesktopApi['subscribe']>((handler) => {
        listener = handler
        return () => { listener = undefined }
      }),
    }
    const remote: PetBridgeRemote = {
      watch: async function* (signal) {
        const abort = () => wake?.()
        signal.addEventListener('abort', abort)
        try {
          while (!signal.aborted) {
            const frame = queue.shift()
            if (frame !== undefined) yield frame
            else await new Promise<void>((resolve) => { wake = resolve })
          }
        } finally { signal.removeEventListener('abort', abort) }
      },
      asset: vi.fn<PetBridgeRemote['asset']>(async (_id, _v, name): Promise<PetAsset> => ({
        mime: 'video/webm', dataBase64: btoa(name), digest: `d-${name}`,
      })),
      catalog: vi.fn<PetBridgeRemote['catalog']>(async () => ({
        id: 'fish', version: '1', revision: 1, actions,
        scheduler: { top: { idle: 100, turn: 0, move: 0 }, categories: {} },
      })),
      configure: vi.fn(async () => committed),
      importAppearance: vi.fn(async () => first),
      play: vi.fn(),
      stop: vi.fn(async () => null),
      confirmAppearance,
      rendererReady: vi.fn(async () => committed),
      rendererDetached: vi.fn(async () => null),
      report: vi.fn(async () => 'ok' as const),
      sendInput: vi.fn<PetBridgeRemote['sendInput']>(async (_s, _t, requestId) => ({ queued: true as const, requestId })),
    }
    const onError = vi.fn()
    const bridge = startPetDesktopBridge({
      remote, desktop, failureText: 'fail', actionFailedText: 'fail', sessionFailedText: 'fail',
      queryBalance: vi.fn(async () => null),
      startChat: vi.fn(async () => 's1' as SessionId),
      newSession: vi.fn(async () => 's1' as SessionId),
      onError,
    })

    try {
      await flush()
      expect(desktop.present).toHaveBeenCalledTimes(1)
      // (a) Active chunk transfer >15s: asset-ack at 10s & 20s keeps handshake alive without timing out
      await vi.advanceTimersByTimeAsync(10_000)
      listener?.({ type: 'asset-ack', generation: 2, requestId: 'candidate', appearanceRevision: 1, name: 'idle' })
      await flush()
      await vi.advanceTimersByTimeAsync(10_000)
      listener?.({ type: 'asset-ack', generation: 2, requestId: 'candidate', appearanceRevision: 1, name: 'wave' })
      await flush()
      await vi.advanceTimersByTimeAsync(8_000)
      expect(confirmAppearance).not.toHaveBeenCalled()
      expect(desktop.discard).not.toHaveBeenCalled()

      // (b) prepared(ok:true) clears handshake timer during slow confirmAppearance(true) (>20s) -> zero confirmAppearance(false) / discard
      listener?.({ type: 'prepared', generation: 2, requestId: 'candidate', appearanceRevision: 1, ok: true })
      await flush()
      expect(confirmAppearance).toHaveBeenCalledTimes(1)
      expect(confirmAppearance).toHaveBeenCalledWith('candidate', true, '', expect.any(AbortSignal))
      await vi.advanceTimersByTimeAsync(20_000)
      expect(confirmAppearance).toHaveBeenCalledTimes(1)
      expect(desktop.discard).not.toHaveBeenCalled()

      resolveConfirm(committed)
      await flush()
      expect(desktop.activate).toHaveBeenCalledWith({ generation: 2, requestId: 'candidate', appearanceRevision: 1 })
      listener?.({ type: 'activated', generation: 2, requestId: 'candidate', appearanceRevision: 1 })
      await flush()
      expect(onError).not.toHaveBeenCalled()
    } finally {
      await bridge.dispose()
      await bridge.done
    }
  })

  it('ensureLazyActionLoaded times out hung desktop.present at 15s, discards candidate, and unblocks subsequent lazy command', async () => {
    const actions: PetActionMeta[] = [
      { name: 'idle', role: 'idle', pool: 'idle' },
      { name: 'wave', role: 'action', pool: 'category', category: 'demo' },
      { name: 'jump', role: 'action', pool: 'category', category: 'demo' },
    ]
    const first = petFixture()
    first.enabled = true
    first.renderer.ready = true
    first.pendingAppearance = null
    first.appearance = { id: 'fish', version: '1', revision: 1, actions }
    const queue: PetView[] = [first]
    let wake: (() => void) | undefined
    let listener: ((event: PetDesktopEvent) => void) | undefined
    let lazyPresentCount = 0
    const report = vi.fn<PetBridgeRemote['report']>(async () => 'ok')

    const desktop: PetDesktopApi = {
      open: vi.fn<PetDesktopApi['open']>(async ({ generation }) => {
        listener?.({ type: 'ready', generation })
        return { generation }
      }),
      hide: vi.fn(async () => {}),
      present: vi.fn<PetDesktopApi['present']>(async (appearance) => {
        if (!appearance.requestId.startsWith('lazy:')) return
        lazyPresentCount += 1
        if (lazyPresentCount === 1) {
          await new Promise<void>(() => {})
        }
        listener?.({
          type: 'prepared',
          generation: appearance.generation,
          requestId: appearance.requestId,
          appearanceRevision: appearance.appearanceRevision,
          ok: true,
        })
      }),
      command: vi.fn(async () => {}),
      activate: vi.fn<PetDesktopApi['activate']>(async (decision) => {
        listener?.({
          type: 'activated',
          generation: decision.generation,
          requestId: decision.requestId,
          appearanceRevision: decision.appearanceRevision,
        })
      }),
      discard: vi.fn(async () => {}),
      notice: vi.fn(async () => {}),
      subscribe: vi.fn<PetDesktopApi['subscribe']>((handler) => {
        listener = handler
        return () => { listener = undefined }
      }),
    }
    const remote: PetBridgeRemote = {
      watch: async function* (signal) {
        const abort = () => wake?.()
        signal.addEventListener('abort', abort)
        try {
          while (!signal.aborted) {
            const frame = queue.shift()
            if (frame !== undefined) yield frame
            else await new Promise<void>((resolve) => { wake = resolve })
          }
        } finally { signal.removeEventListener('abort', abort) }
      },
      asset: vi.fn<PetBridgeRemote['asset']>(async (_id, _v, name): Promise<PetAsset> => ({
        mime: 'video/webm', dataBase64: btoa(name), digest: `d-${name}`,
      })),
      catalog: vi.fn<PetBridgeRemote['catalog']>(async () => ({
        id: 'fish', version: '1', revision: 1, actions,
        scheduler: { top: { idle: 100, turn: 0, move: 0 }, categories: {} },
      })),
      configure: vi.fn(async () => first),
      importAppearance: vi.fn(async () => first),
      play: vi.fn(),
      stop: vi.fn(async () => null),
      confirmAppearance: vi.fn(async () => first),
      rendererReady: vi.fn(async () => first),
      rendererDetached: vi.fn(async () => null),
      report,
      sendInput: vi.fn<PetBridgeRemote['sendInput']>(async (_s, _t, requestId) => ({ queued: true as const, requestId })),
    }
    const bridge = startPetDesktopBridge({
      remote, desktop, failureText: 'fail', actionFailedText: 'fail', sessionFailedText: 'fail',
      queryBalance: vi.fn(async () => null),
      startChat: vi.fn(async () => 's1' as SessionId),
      newSession: vi.fn(async () => 's1' as SessionId),
      onError: vi.fn(),
    })

    try {
      await flush()
      listener?.({ type: 'prepared', generation: 2, requestId: 'resume:1', appearanceRevision: 1, ok: true })
      await flush()
      listener?.({ type: 'activated', generation: 2, requestId: 'resume:1', appearanceRevision: 1 })
      await flush()

      // 1st lazy command hangs inside desktop.present -> 15s timeout calls discard + reports failure
      queue.push({
        ...first,
        revision: 2,
        command: {
          petId: 'avenlo-pet' as PetId, sessionId: 's1' as SessionId, playbackId: 'pb-hung' as PlaybackId,
          commandId: 'cmd-hung' as PetCommandId, name: 'wave', appearanceRevision: 1, rendererGeneration: 2,
          status: 'accepted', createdAt: 0, updatedAt: 0, rendererTerminalReported: false,
        },
      })
      wake?.()
      await flush()
      await vi.advanceTimersByTimeAsync(15_000)
      await flush()
      expect(desktop.discard).toHaveBeenCalledWith({ generation: 2, requestId: 'lazy:1:1', appearanceRevision: 1 })
      expect(report).toHaveBeenCalledWith(
        expect.objectContaining({ commandId: 'cmd-hung', status: 'failed', reason: 'lazy-asset-unavailable' }),
        expect.any(AbortSignal),
      )

      // 2nd lazy command is NOT deadlocked behind the hung 1st promise and dispatches play cleanly
      queue.push({
        ...first,
        revision: 3,
        command: {
          petId: 'avenlo-pet' as PetId, sessionId: 's1' as SessionId, playbackId: 'pb-ok' as PlaybackId,
          commandId: 'cmd-ok' as PetCommandId, name: 'jump', appearanceRevision: 1, rendererGeneration: 2,
          status: 'accepted', createdAt: 1, updatedAt: 1, rendererTerminalReported: false,
        },
      })
      wake?.()
      await flush()
      expect(desktop.command).toHaveBeenCalledWith(expect.objectContaining({ kind: 'play', name: 'jump' }))
    } finally {
      await bridge.dispose()
      await bridge.done
    }
  })

  it('playBaseLoop falls back to idle under previewPack with sleeping/speaking and carrier onClipRecover avoids stack overflow on failing speaking blob', async () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    let urlSeq = 0
    const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:safe-${++urlSeq}`)
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(function (this: HTMLMediaElement) {
      if (!this.getAttribute('src')) return
      Object.defineProperties(this, { videoWidth: { value: 320 }, videoHeight: { value: 180 } })
      queueMicrotask(() => { this.dispatchEvent(new Event('loadeddata')) })
    })

    // 1. Unit: previewPack has ONLY 'idle' in assets while catalog declares sleep-loop & talk
    const video = document.createElement('video')
    const slot = makeMinimalSlot(video, () => { playBaseLoop(slot) })
    slot.active = {
      requestId: 'preview',
      appearanceId: 'fish',
      appearanceVersion: '1',
      appearanceRevision: 1,
      assets: new Map([
        ['idle', { name: 'idle', role: 'idle', mime: 'video/webm', dataBase64: btoa('idle'), digest: '1'.repeat(64) }],
      ]),
      catalog: {
        actions: [
          { name: 'idle', role: 'idle', pool: 'idle' },
          { name: 'sleep-loop', role: 'action', pool: 'sleep', sleepPhase: 'loop' },
          { name: 'talk', role: 'speaking', pool: 'event', category: 'workStatus' },
        ],
        scheduler: { top: { idle: 100, turn: 0, move: 0 }, categories: {} },
      },
      idleName: 'idle',
      speakingName: 'talk',
      actionNames: [],
    }
    slot.sleeping = true
    expect(() => { playBaseLoop(slot) }).not.toThrow()
    expect(slot.currentClipName).toBe('idle')

    slot.sleeping = false
    slot.speaking = true
    expect(() => { playBaseLoop(slot) }).not.toThrow()
    expect(slot.currentClipName).toBe('idle')

    // 2. Integration: real BrowserPetCarrier with failing speaking blob recovers cleanly to idle without stack overflow
    const carrier = createBrowserPetCarrier()
    activeCarrier = carrier
    if (!carrier?.claimOwner) throw new Error('browser carrier unavailable')
    const { ownerToken } = await carrier.claimOwner({ expectedOwner: null })
    await carrier.open({ petId: 'avenlo-pet', generation: 1, visible: true, ownerToken })
    await carrier.present({
      petId: 'avenlo-pet', generation: 1, requestId: 'resume:1',
      appearanceId: 'fish', appearanceVersion: '1', appearanceRevision: 1, ownerToken,
      assets: [
        { name: 'idle', role: 'idle', mime: 'video/webm', digest: 'a'.repeat(64), dataBase64: btoa('idle') },
        { name: 'talk', role: 'speaking', mime: 'video/webm', digest: 'b'.repeat(64), dataBase64: btoa('talk') },
      ],
      catalog: {
        actions: [
          { name: 'idle', role: 'idle', pool: 'idle' },
          { name: 'talk', role: 'speaking', pool: 'event', category: 'workStatus' },
        ],
        scheduler: { top: { idle: 100, turn: 0, move: 0 }, categories: {} },
      },
    })
    await carrier.activate({ petId: 'avenlo-pet', generation: 1, requestId: 'resume:1', appearanceRevision: 1, ownerToken })
    const root = document.querySelector<HTMLElement>('[data-avenlo-web-pet="avenlo-pet"]')!
    const carrierVideo = root.querySelector<HTMLVideoElement>('video')!
    const idleSrc = carrierVideo.src

    // Make createObjectURL fail synchronously when 'talk' blob is requested -> must recover directly to idle with zero recursion
    createObjectUrlSpy.mockImplementation(() => { throw new Error('blob url exhausted') })
    await expect(carrier.command({
      petId: 'avenlo-pet', generation: 1, ownerToken, kind: 'speaking', speaking: true, level: 0.7,
    })).resolves.toBeUndefined()
    expect(carrierVideo.src).toBe(idleSrc)
  })

  it('player.ts resets healthy idle recoveries after 5s and uses bounded exponential backoff with one onDiagnostic per failure streak', async () => {
    let urlSeq = 0
    const createObjectUrl = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:cap-${++urlSeq}`)
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const front = new MockPlayerVideo()
    const back = new MockPlayerVideo()
    const diagnostics: Array<{ stage: string; reason: string }> = []
    const player = createPetPlayer({
      front, back, rendererGeneration: 1, loadTimeoutMs: 500,
      onReceipt: () => {},
      onDiagnostic: (diag) => { diagnostics.push(diag) },
    })

    const init = player.setAppearance(makeAppearance())
    await commitVideo(back)
    await init

    // Spaced idle failures (>5s apart) reset the streak and recover immediately without diagnostics
    let active: MockPlayerVideo = back
    let standby: MockPlayerVideo = front
    for (let retry = 0; retry < 5; retry += 1) {
      active.emit('error')
      expect(diagnostics).toHaveLength(0)
      expect(standby.src).not.toBe('')
      await commitVideo(standby)
      vi.advanceTimersByTime(5_000)
      ;[active, standby] = [standby, active]
    }

    // Consecutive idle failures enter bounded backoff (1s -> 3s -> 10s -> 30s -> 30s) with one diagnostic per streak
    active.emit('error')
    expect(standby.src).not.toBe('')
    expect(diagnostics).toHaveLength(0)
    let expectedUrls = createObjectUrl.mock.calls.length
    for (const [failing, delayMs] of [
      [standby, 1_000],
      [active, 3_000],
      [standby, 10_000],
      [active, 30_000],
      [standby, 30_000],
    ] as const) {
      failing.emit('error')
      expect(diagnostics).toEqual([{ stage: 'idle-recovery', reason: 'decode-error' }])
      expect(createObjectUrl).toHaveBeenCalledTimes(expectedUrls)
      vi.advanceTimersByTime(delayMs - 1)
      expect(createObjectUrl).toHaveBeenCalledTimes(expectedUrls)
      vi.advanceTimersByTime(1)
      expectedUrls += 1
      expect(createObjectUrl).toHaveBeenCalledTimes(expectedUrls)
    }

    player.dispose()
  })
})
