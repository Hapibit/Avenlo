// @vitest-environment jsdom
import { Context, Service } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { PetDesktopApi, PetDesktopCommand, PetDesktopEvent } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { PetAsset, PetView } from '@deepseek-ai/dsh-avenlo-pet/types'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startPetDesktopBridge, type PetBridgeRemote, type PetVoiceControl } from '../src/client/desktop-bridge.ts'
import { inject, mountPetUi } from '../src/client/mount.ts'
import { buildPetOrganizerInjected } from '../src/client/mount-organizer.ts'
import { playReminderPcm, resetReminderAudioContext } from '../src/client/todo-reminder-client.ts'
import {
  createVoiceSettingsReadinessCache,
  resolveVoiceSettingsUrl,
  startPetAsrStreamRecorder,
} from '../src/client/pet-asr-stream.ts'
import { createWebPetVoicePackPlayer } from '../src/client/web-pet-voice-pack.ts'
import { createBrowserPetCarrier } from '../src/client/web-pet-carrier.ts'
import { clearStageTilt, startStageSquash } from '../src/client/web-pet-carrier-motion.ts'
import { petFixture } from './fixture.client.ts'

async function flush(turns = 30): Promise<void> {
  for (let i = 0; i < turns; i += 1) await Promise.resolve()
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((r, f) => { resolve = r; reject = f })
  return { promise, resolve, reject }
}

function makeBridgeFixture(initialSession: SessionId = SessionId('sess-1')) {
  const first = petFixture()
  first.enabled = true
  first.pendingAppearance = { requestId: 'candidate', id: 'fish', version: '1', revision: 1, actions: [{ name: 'idle', role: 'idle' }] }
  let listener: ((event: PetDesktopEvent) => void) | undefined
  const asset = deferred<PetAsset>()
  const desktop: PetDesktopApi = {
    open: vi.fn<PetDesktopApi['open']>(async ({ generation }) => {
      listener?.({ type: 'ready', generation, petId: 'alpha' })
      listener?.({ type: 'sleep-state', generation, petId: 'alpha', sleeping: false })
      listener?.({ type: 'visibility-state', generation, petId: 'alpha', visible: true })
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
    watch: async function* (signal: AbortSignal) {
      yield first
      await new Promise<void>((resolve) => {
        if (signal.aborted) { resolve(); return }
        signal.addEventListener('abort', () => { resolve() }, { once: true })
      })
    },
    asset: vi.fn(async () => await asset.promise),
    catalog: vi.fn<PetBridgeRemote['catalog']>(async () => ({
      id: 'fish',
      version: '1',
      revision: 1,
      actions: [{ name: 'idle', role: 'idle', pool: 'idle' }],
      scheduler: { top: { idle: 10, turn: 5, move: 5 }, categories: {} },
    })),
    configure: vi.fn(async () => first),
    importAppearance: vi.fn(async () => first),
    play: vi.fn(),
    stop: vi.fn(async () => null),
    confirmAppearance: vi.fn(async () => ({ ...first, pendingAppearance: null, appearance: first.pendingAppearance })),
    rendererReady: vi.fn(async () => first),
    rendererDetached: vi.fn(async () => first),
    report: vi.fn(async () => 'ok' as const),
    sendInput: vi.fn<PetBridgeRemote['sendInput']>(async (_s, _t, requestId) => ({ queued: true as const, requestId })),
    transcribeSpeech: vi.fn(async () => '回退识别文本'),
  }
  return {
    first,
    asset,
    desktop,
    remote,
    onError: vi.fn(),
    emit: (event: PetDesktopEvent) => listener?.(event),
    getSession: () => initialSession,
  }
}

async function mountUiFixture() {
  const ctx = new Context()
  class Remote extends Service {
    constructor() { super(ctx, 'remote') }
    $mount = vi.fn(async () => () => {})
  }
  new Remote()
  ctx.provide('connection', { generation: { getSnapshot: () => undefined, subscribe: () => () => {} } } as never)

  const alpha: PetView = {
    ...petFixture(),
    enabled: true,
    renderer: { generation: 2, ready: true },
    profile: { ...petFixture().profile, startupGreeting: { enabled: false, mode: 'off' } },
    appearance: { id: 'fish', version: '1', revision: 1, actions: [{ name: 'idle', role: 'idle', pool: 'idle' }] },
  }
  const sendInput = vi.fn(async (_s: SessionId, _t: string, requestId: string) => ({
    ok: true as const,
    value: { queued: true as const, requestId },
  }))
  const transcribeSpeech = vi.fn(async () => ({ ok: true as const, value: '回退听写结果' }))
  const owner = {
    watch: vi.fn(async function* (signal: AbortSignal) {
      yield alpha
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve()
        else signal.addEventListener('abort', () => { resolve() }, { once: true })
      })
    }),
    watchPets: vi.fn(async function* (signal: AbortSignal) {
      yield { revision: 1, pets: [{ petId: 'avenlo-pet', name: '小鱼', placement: alpha.placement }] }
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve()
        else signal.addEventListener('abort', () => { resolve() }, { once: true })
      })
    }),
    watchPet: vi.fn(async function* (_petId: string, signal: AbortSignal) {
      yield alpha
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve()
        else signal.addEventListener('abort', () => { resolve() }, { once: true })
      })
    }),
    configure: vi.fn(async () => ({ ok: true as const, value: alpha })),
    importAppearance: vi.fn(async () => ({ ok: true as const, value: alpha })),
    play: vi.fn(),
    stop: vi.fn(async () => ({ ok: true as const, value: null })),
    configurePet: vi.fn(async () => ({ ok: true as const, value: alpha })),
    importPetAppearance: vi.fn(async () => ({ ok: true as const, value: alpha })),
    catalogPet: vi.fn(async () => ({ ok: true as const, value: { id: 'fish', version: '1', revision: 1, actions: [], scheduler: { top: { idle: 10, turn: 5, move: 5 }, categories: {} } } })),
    assetPet: vi.fn(async () => ({ ok: true as const, value: { mime: 'video/webm', dataBase64: 'AA==', digest: 'd' } })),
    confirmPetAppearance: vi.fn(async () => ({ ok: true as const, value: alpha })),
    rendererPetReady: vi.fn(async () => ({ ok: true as const, value: alpha })),
    rendererPetDetached: vi.fn(async () => ({ ok: true as const, value: alpha })),
    reportPet: vi.fn(async () => ({ ok: true as const, value: 'ok' as const })),
    playPet: vi.fn(),
    stopPet: vi.fn(async () => ({ ok: true as const, value: null })),
    sendInput,
    transcribeSpeech,
  }
  ctx.provide('remote:avenloPet', owner as never)
  ctx.provide('sessions', {
    create: vi.fn(async () => SessionId('shared-session')),
    list: {
      getSnapshot: () => ({ byId: { 'shared-session': { id: SessionId('shared-session'), retainedBy: { mainView: 1 } } } }),
      subscribe: () => () => {},
    },
  } as never)

  const recordUtterance = vi.fn(async () => ({
    stop: vi.fn(async () => 'AQID'),
    cancel: vi.fn(),
  }))
  const voice = {
    sessionOf: vi.fn(() => ({
      snapshot: { phase: 'idle' },
      subscribe: (l: (s: { phase: string }) => void) => { l({ phase: 'idle' }); return () => {} },
      start: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      interrupt: vi.fn(),
      toggleMute: vi.fn(),
    })),
    stopFence: { state: 'clear', stop: vi.fn(async () => {}), retry: vi.fn(async () => {}) },
    recordUtterance,
  }
  ctx.provide('avenloVoice', voice as never)
  ctx.provide('workspaces', { list: { getSnapshot: () => ({ items: [] }) } } as never)
  ctx.provide('uiWorkspace', { openSession: vi.fn() } as never)
  ctx.provide('locale', new LocaleRuntime(ctx))
  class Resources extends Service {
    constructor() { super(ctx, 'resources') }
    register = vi.fn(() => () => {})
  }
  new Resources()
  await ctx.plugin(SlotRegistry)
  ctx.slots.register({
    name: 'root',
    children: {
      main: { kind: 'keyed', scope: 'root' },
      'sidebar.panellist': { kind: 'list', scope: 'root' },
      'settings.section': { kind: 'list', scope: 'root' },
    },
  } as never, () => null)

  const listeners = new Set<(event: PetDesktopEvent) => void>()
  let ownerToken: string | null = null
  const desktop: PetDesktopApi = {
    currentOwner: () => ownerToken,
    claimOwner: vi.fn(async () => { ownerToken = 'owner-1'; return { ownerToken } }),
    open: vi.fn<PetDesktopApi['open']>(async req => ({ generation: req.generation })),
    hide: vi.fn(async () => {}),
    present: vi.fn(async () => {}),
    activate: vi.fn(async () => {}),
    discard: vi.fn(async () => {}),
    command: vi.fn(async () => {}),
    notice: vi.fn(async () => {}),
    subscribe: vi.fn<PetDesktopApi['subscribe']>((l) => {
      listeners.add(l)
      return () => { listeners.delete(l) }
    }),
  }
  const emit = (ev: PetDesktopEvent): void => {
    for (const l of [...listeners]) {
      l({ ...ev, ...(ownerToken === null ? {} : { ownerToken }) })
    }
  }
  const activate = async (): Promise<void> => {
    emit({ type: 'ready', petId: 'avenlo-pet', generation: 2 })
    await flush()
    emit({ type: 'prepared', petId: 'avenlo-pet', generation: 2, requestId: 'resume:1', appearanceRevision: 1, ok: true })
    await flush()
    emit({ type: 'activated', petId: 'avenlo-pet', generation: 2, requestId: 'resume:1', appearanceRevision: 1 })
    await flush()
    emit({ type: 'sleep-state', petId: 'avenlo-pet', generation: 2, sleeping: false })
    emit({ type: 'visibility-state', petId: 'avenlo-pet', generation: 2, visible: true })
    await flush()
  }
  return { ctx, owner, voice, recordUtterance, sendInput, transcribeSpeech, desktop, emit, activate }
}

describe('poteto-v2 client pet regressions', () => {
  afterEach(async () => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    await resetReminderAudioContext()
    document.body.innerHTML = ''
    document.head.innerHTML = ''
  })

  it('P0: zeroes out Web pet persistent gaze rotation (--pet-gaze-rot: 0deg)', async () => {
    vi.useFakeTimers()
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0')
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-pet')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(function (this: HTMLVideoElement) {
      Object.defineProperty(this, 'videoWidth', { configurable: true, value: 180 })
      Object.defineProperty(this, 'videoHeight', { configurable: true, value: 180 })
      setTimeout(() => { this.dispatchEvent(new Event('loadeddata')) }, 0)
    })

    const carrier = createBrowserPetCarrier()
    expect(carrier).toBeDefined()
    try {
      const claim = await carrier!.claimOwner!({ expectedOwner: null })
      await carrier!.open({ petId: 'avenlo-pet', generation: 1, ownerToken: claim.ownerToken, bounds: { x: 900, y: 500, width: 200, height: 200 } })
      const p = carrier!.present({
        petId: 'avenlo-pet',
        generation: 1,
        ownerToken: claim.ownerToken,
        requestId: 'gaze-pack',
        appearanceId: 'fish',
        appearanceVersion: '1',
        appearanceRevision: 1,
        assets: [{ name: 'idle', role: 'idle', mime: 'video/webm', dataBase64: btoa('clip'), digest: 'a'.repeat(64) }],
        catalog: { actions: [{ name: 'idle', role: 'idle', pool: 'idle' }], scheduler: { top: { idle: 100, turn: 0, move: 0 }, categories: {} } },
      })
      await vi.advanceTimersByTimeAsync(10)
      await p
      await carrier!.activate({ petId: 'avenlo-pet', generation: 1, ownerToken: claim.ownerToken, requestId: 'gaze-pack', appearanceRevision: 1 })

      const stage = document.querySelector<HTMLElement>('.avenlo-web-pet-stage')!
      stage.getBoundingClientRect = () => ({
        x: 900, y: 500, left: 900, right: 1100, top: 500, bottom: 700, width: 200, height: 200, toJSON: () => ({}),
      })
      window.dispatchEvent(new PointerEvent('pointermove', { clientX: 500, clientY: 500 }))
      vi.advanceTimersByTime(30)

      expect(stage.style.getPropertyValue('--pet-gaze-rot')).toBe('0deg')
    } finally {
      carrier!.dispose()
    }
  })

  it('P0: blocks starting Pet PTT whenever ANY Live Call is active, including THIS pet own Live Call', async () => {
    const f = makeBridgeFixture(SessionId('sess-call'))
    const recordSpeech = vi.fn(async () => ({ stop: vi.fn(async () => 'AQID'), cancel: vi.fn() }))
    const ownActiveSession = {
      callOwner: 'pet' as const,
      petCallId: 'alpha',
      snapshot: { phase: 'listening' },
      subscribe: () => () => {},
      start: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      interrupt: vi.fn(),
      toggleMute: vi.fn(),
    }
    const voiceControl: PetVoiceControl = {
      activeSessionId: () => 'sess-call',
      sessionOf: () => ownActiveSession,
    }

    const bridge = startPetDesktopBridge({
      petId: 'alpha',
      remote: f.remote,
      desktop: f.desktop,
      failureText: '操作失败',
      actionFailedText: '动作未执行',
      sessionFailedText: '无法打开新会话',
      queryBalance: async () => null,
      startChat: async () => SessionId('sess-call'),
      newSession: async () => SessionId('sess-call'),
      currentSession: () => SessionId('sess-call'),
      voice: () => voiceControl,
      recordSpeech,
      onError: f.onError,
    })
    try {
      await flush()
      f.asset.resolve({ mime: 'video/webm', dataBase64: 'video', digest: 'digest' })
      f.emit({ type: 'ready', petId: 'alpha', generation: 2 }); await flush()
      f.emit({ type: 'prepared', petId: 'alpha', generation: 2, requestId: 'candidate', appearanceRevision: 1, ok: true }); await flush()
      f.emit({ type: 'activated', petId: 'alpha', generation: 2, requestId: 'candidate', appearanceRevision: 1 }); await flush()

      f.emit({ type: 'ptt-voice', petId: 'alpha', generation: 2, active: true })
      await flush()

      expect(recordSpeech).not.toHaveBeenCalled()
      expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({
        petId: 'alpha',
        call: 'failed',
      }))
    } finally {
      await bridge.dispose()
      await bridge.done
    }
  })

  it('P1: opens Pet microphone immediately (0ms) without blocking on a hanging voice settings fetch', async () => {
    const f = await mountUiFixture()
    const neverResolvingFetch = vi.fn(() => new Promise<Response>(() => {}))
    vi.stubGlobal('fetch', neverResolvingFetch)

    try {
      const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
      await fiber
      await flush()
      await f.activate()

      // Even though plugins/avenlo-voice/settings fetch never resolves, PTT opens mic immediately
      f.emit({ type: 'bubble-action', petId: 'avenlo-pet', generation: 2, actionId: 'voice-reply' })
      await flush()

      expect(f.recordUtterance).toHaveBeenCalledTimes(1)
      expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({
        petId: 'avenlo-pet',
        actionHint: 'listen',
      }))
      await fiber.dispose()
    } finally {
      await f.ctx.fiber.dispose()
    }
  })

  it('P1: streams 40ms 16kHz PCM16 over WebSocket plugins/avenlo-voice/asr-stream, displays live partials, submits done text, and falls back when WS fails', async () => {
    const f = await mountUiFixture()
    vi.stubGlobal('__DSH_TRANSPORT__', { streamBaseUrl: 'http://127.0.0.1:4321/' })
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ ready: true, hasKey: true }) })))

    const trackStop = vi.fn()
    const fakeStream = { getTracks: () => [{ stop: trackStop }] }
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: vi.fn(async () => fakeStream) },
    })

    const scriptProcessorRef: { fn: ((ev: { inputBuffer: { getChannelData(ch: number): Float32Array } }) => void) | null } = { fn: null }
    class MockAudioContext {
      state: AudioContextState = 'running'
      sampleRate = 16_000
      destination = {}
      resume = vi.fn(async () => {})
      close = vi.fn(async () => { this.state = 'closed' })
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }))
      createGain = vi.fn(() => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }))
      createScriptProcessor = vi.fn(() => {
        const node = {
          connect: vi.fn(),
          disconnect: vi.fn(),
          set onaudioprocess(fn: typeof scriptProcessorRef.fn) { scriptProcessorRef.fn = fn },
          get onaudioprocess() { return scriptProcessorRef.fn },
        }
        return node
      })
    }
    vi.stubGlobal('AudioContext', MockAudioContext)

    let failNextSocket = false
    const sockets: FakeSocket[] = []
    class FakeSocket {
      static readonly CONNECTING = 0
      static readonly OPEN = 1
      static readonly CLOSING = 2
      static readonly CLOSED = 3
      readonly CONNECTING = 0
      readonly OPEN = 1
      readonly CLOSING = 2
      readonly CLOSED = 3
      readyState = 0
      binaryType = 'blob'
      readonly url: string
      readonly sent: Array<string | ArrayBuffer | ArrayBufferView> = []
      private readonly listeners = new Map<string, Set<(ev: unknown) => void>>()

      constructor(url: string) {
        this.url = url
        sockets.push(this)
        queueMicrotask(() => {
          if (failNextSocket) {
            this.readyState = 3
            this.dispatch('error', {})
            this.dispatch('close', { code: 1006 })
            return
          }
          this.readyState = 1
          this.dispatch('open', {})
          this.dispatch('message', { data: JSON.stringify({ type: 'ready' }) })
        })
      }

      addEventListener(type: string, cb: (ev: unknown) => void): void {
        let set = this.listeners.get(type)
        if (set === undefined) { set = new Set(); this.listeners.set(type, set) }
        set.add(cb)
      }

      removeEventListener(type: string, cb: (ev: unknown) => void): void {
        this.listeners.get(type)?.delete(cb)
      }

      dispatch(type: string, ev: unknown): void {
        for (const cb of [...(this.listeners.get(type) ?? [])]) cb(ev)
      }

      send(data: string | ArrayBuffer | ArrayBufferView): void {
        this.sent.push(data)
        if (typeof data === 'string') {
          const parsed = JSON.parse(data) as { type?: string }
          if (parsed.type === 'finish') {
            queueMicrotask(() => {
              this.dispatch('message', { data: JSON.stringify({ type: 'done', text: '今天天气真好' }) })
            })
          }
        }
      }

      close(): void {
        this.readyState = 3
      }
    }
    vi.stubGlobal('WebSocket', FakeSocket)

    try {
      const fiber = f.ctx.plugin({ inject: [...inject], apply: ctx => mountPetUi(ctx, [], f.desktop) })
      await fiber
      await flush()
      await f.activate()

      // 1. Streaming ASR happy path
      f.emit({ type: 'ptt-voice', petId: 'avenlo-pet', generation: 2, active: true })
      await flush()

      expect(sockets).toHaveLength(1)
      expect(sockets[0]!.url).toBe('ws://127.0.0.1:4321/plugins/avenlo-voice/asr-stream')

      // Feed 640 float samples (40ms at 16kHz) -> expect 1280-byte binary PCM16 frame over WS
      const pcmChunk = new Float32Array(640).fill(0.25)
      scriptProcessorRef.fn?.({ inputBuffer: { getChannelData: () => pcmChunk } })
      const binaryFrames = sockets[0]!.sent.filter(item => item instanceof ArrayBuffer || ArrayBuffer.isView(item))
      expect(binaryFrames.length).toBeGreaterThanOrEqual(1)
      const firstFrameByteLength = binaryFrames[0] instanceof ArrayBuffer
        ? binaryFrames[0].byteLength
        : (binaryFrames[0] as ArrayBufferView).byteLength
      expect(firstFrameByteLength).toBe(1280)

      // Partial transcript displays live in pet bubble
      sockets[0]!.dispatch('message', { data: JSON.stringify({ type: 'partial', text: '今天天气' }) })
      await flush()
      expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({
        petId: 'avenlo-pet',
        generation: 2,
        text: '今天天气',
      }))

      // Release PTT -> sends { type: 'finish' } and submits { type: 'done', text } directly without transcribeSpeech
      f.emit({ type: 'ptt-voice', petId: 'avenlo-pet', generation: 2, active: false })
      await flush()
      expect(sockets[0]!.sent).toContain(JSON.stringify({ type: 'finish' }))
      expect(f.transcribeSpeech).not.toHaveBeenCalled()
      expect(f.sendInput).toHaveBeenCalledWith(
        SessionId('shared-session'),
        '今天天气真好',
        expect.any(String),
        expect.any(AbortSignal),
      )

      // 2. Graceful fallback when streaming WS fails before ready -> falls back to recordUtterance + transcribeSpeech
      failNextSocket = true
      f.emit({ type: 'ptt-voice', petId: 'avenlo-pet', generation: 2, active: true })
      await flush()
      expect(f.recordUtterance).toHaveBeenCalledTimes(1)

      f.emit({ type: 'ptt-voice', petId: 'avenlo-pet', generation: 2, active: false })
      await flush()
      expect(f.transcribeSpeech).toHaveBeenCalledWith('AQID', expect.any(AbortSignal))
      expect(f.sendInput).toHaveBeenCalledWith(
        SessionId('shared-session'),
        '回退听写结果',
        expect.any(String),
        expect.any(AbortSignal),
      )

      await fiber.dispose()
    } finally {
      await f.ctx.fiber.dispose()
    }
  })

  it('P1: does not cancel drag-release tilt-recovery WAAPI animation when startStageSquash fires on the same frame', () => {
    const root = document.createElement('div')
    const stage = document.createElement('div')
    root.append(stage)
    document.body.append(root)

    const createdAnimations: Array<{ keyframes: Keyframe[]; cancel: ReturnType<typeof vi.fn> }> = []
    Object.defineProperty(stage, 'animate', {
      configurable: true,
      value: vi.fn((keyframes: Keyframe[]) => {
        const anim = { keyframes, cancel: vi.fn() }
        createdAnimations.push(anim)
        return anim as never
      }),
    })

    const slot = {
      root,
      stage,
      squashAnimation: undefined,
      squashTimer: undefined,
    } as never

    stage.style.transformOrigin = '50% 20%'
    stage.style.transform = 'rotateZ(12.50deg)'

    clearStageTilt(slot, true)
    startStageSquash(slot, 0.82, 'floor')

    expect(createdAnimations).toHaveLength(2)
    // First animation (tilt recovery) MUST NOT be cancelled by same-frame floor squash!
    expect(createdAnimations[0]!.cancel).not.toHaveBeenCalled()
    expect(createdAnimations[1]!.cancel).not.toHaveBeenCalled()
  })

  it('P2: preserves shared AudioContext when browser cold-start autoplay blocks playback instead of destroying and recreating it', async () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    Object.defineProperty(window.navigator, 'userActivation', {
      configurable: true,
      value: { hasBeenActive: false, isActive: false },
    })

    let constructedCount = 0
    const closeSpy = vi.fn(async () => {})
    class SuspendedAudioContext {
      state = 'suspended'
      destination = {}
      constructor() { constructedCount += 1 }
      createBuffer() { return { getChannelData: () => new Float32Array(1) } }
      createBufferSource() {
        return { buffer: null, onended: null, connect: () => {}, start: () => {}, stop: () => {}, disconnect: () => {} }
      }
      resume = vi.fn(() => new Promise<void>(() => {}))
      close = closeSpy
    }
    vi.stubGlobal('AudioContext', SuspendedAudioContext)

    await expect(playReminderPcm('AAA=', new AbortController().signal)).rejects.toThrow('Audio context did not start')
    await expect(playReminderPcm('AAA=', new AbortController().signal)).rejects.toThrow('Audio context did not start')

    expect(closeSpy).not.toHaveBeenCalled()
    expect(constructedCount).toBe(1)
  })

  it('P2: returns descriptive error messages when organizer Host RPC methods are unavailable', async () => {
    const owner = {}
    const injected = buildPetOrganizerInjected(owner, () => true)
    const signal = new AbortController().signal

    const openRes = await injected.openOrganizedEntry!({ entryId: 'e-1' }, signal)
    const refileRes = await injected.refileOrganizedEntry!({ entryId: 'e-1', category: '文档' }, signal)
    const undoRes = await injected.undoOrganizedEntry!({ entryId: 'e-1' }, signal)

    expect(openRes.ok).toBe(false)
    expect(typeof openRes.error).toBe('string')
    expect(openRes.error!.trim().length).toBeGreaterThan(0)

    expect(refileRes.ok).toBe(false)
    expect(typeof refileRes.error).toBe('string')
    expect(refileRes.error!.trim().length).toBeGreaterThan(0)

    expect(undoRes.ok).toBe(false)
    expect(typeof undoRes.error).toBe('string')
    expect(undoRes.error!.trim().length).toBeGreaterThan(0)
  })

  it('P0: pushes companion-state voiceCallActive true/false when global Chat or Skydive voice activity toggles', async () => {
    const f = makeBridgeFixture(SessionId('sess-chat'))
    let activityListener: (() => void) | undefined
    let callIdle = true
    const voiceControl: PetVoiceControl = {
      get activity() {
        return { idle: callIdle, muted: false, stopState: 'clear' as const }
      },
      sessionOf: () => ({
        snapshot: { phase: callIdle ? 'idle' : 'listening' },
        subscribe: () => () => {},
        start: vi.fn(async () => {}),
        stop: vi.fn(async () => {}),
        interrupt: vi.fn(),
        toggleMute: vi.fn(),
      }),
    }

    const bridge = startPetDesktopBridge({
      petId: 'alpha',
      remote: f.remote,
      desktop: f.desktop,
      failureText: '操作失败',
      actionFailedText: '动作未执行',
      sessionFailedText: '无法打开新会话',
      queryBalance: async () => null,
      startChat: async () => SessionId('sess-chat'),
      newSession: async () => SessionId('sess-chat'),
      currentSession: () => SessionId('sess-chat'),
      voice: () => voiceControl,
      watchActivity: (listener) => {
        activityListener = listener
        return () => { activityListener = undefined }
      },
      onError: f.onError,
    })

    try {
      await flush()
      f.asset.resolve({ mime: 'video/webm', dataBase64: 'video', digest: 'digest' })
      f.emit({ type: 'ready', petId: 'alpha', generation: 2 }); await flush()
      f.emit({ type: 'prepared', petId: 'alpha', generation: 2, requestId: 'candidate', appearanceRevision: 1, ok: true }); await flush()
      f.emit({ type: 'activated', petId: 'alpha', generation: 2, requestId: 'candidate', appearanceRevision: 1 }); await flush()

      vi.mocked(f.desktop.command).mockClear()

      // Chat or Skydive live voice call starts globally -> bridge must immediately push companion-state voiceCallActive: true
      callIdle = false
      activityListener?.()
      await flush()

      const companionCmdsStart = vi.mocked(f.desktop.command).mock.calls
        .map(call => call[0])
        .filter((cmd): cmd is Extract<typeof cmd, { kind: 'companion-state' }> => cmd.kind === 'companion-state')
      expect(companionCmdsStart.some(cmd => cmd.voiceCallActive === true)).toBe(true)

      vi.mocked(f.desktop.command).mockClear()

      // Call hangs up globally -> bridge pushes companion-state voiceCallActive: false
      callIdle = true
      activityListener?.()
      await flush()

      const companionCmdsEnd = vi.mocked(f.desktop.command).mock.calls
        .map(call => call[0])
        .filter((cmd): cmd is Extract<typeof cmd, { kind: 'companion-state' }> => cmd.kind === 'companion-state')
      expect(companionCmdsEnd.some(cmd => cmd.voiceCallActive === false)).toBe(true)
    } finally {
      await bridge.dispose()
      await bridge.done
    }
  })

  it('BRK-8: startPetAsrStreamRecorder aborts promptly while getUserMedia is pending and deduplicates concurrent finish()', async () => {
    vi.stubGlobal('__DSH_TRANSPORT__', { streamBaseUrl: 'http://127.0.0.1:4321/' })
    const lateTrackStop = vi.fn()
    let resolvePendingMic!: (stream: MediaStream) => void
    const pendingMic = new Promise<MediaStream>((resolve) => { resolvePendingMic = resolve })
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: vi.fn(() => pendingMic) },
    })
    class MinimalAudioContext {
      state: AudioContextState = 'running'
      sampleRate = 16_000
      destination = {}
      resume = vi.fn(async () => {})
      close = vi.fn(async () => { this.state = 'closed' })
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }))
      createGain = vi.fn(() => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }))
      createScriptProcessor = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn(), onaudioprocess: null }))
    }
    vi.stubGlobal('AudioContext', MinimalAudioContext)

    let socketBehavior: 'hang-open' | 'ready-done' = 'hang-open'
    class TestWs extends EventTarget {
      static readonly CONNECTING = 0
      static readonly OPEN = 1
      static readonly CLOSING = 2
      static readonly CLOSED = 3
      readonly CONNECTING = 0
      readonly OPEN = 1
      readonly CLOSING = 2
      readonly CLOSED = 3
      readyState = 1
      binaryType = 'blob'
      close = vi.fn(() => { this.readyState = 3 })
      send = vi.fn((data: string | ArrayBuffer) => {
        if (typeof data === 'string' && data.includes('"finish"')) {
          setTimeout(() => {
            this.dispatchEvent(new MessageEvent('message', {
              data: JSON.stringify({ type: 'done', text: '并发定稿文本' }),
            }))
          }, 10)
        }
      })
      constructor() {
        super()
        if (socketBehavior === 'ready-done') {
          queueMicrotask(() => {
            this.dispatchEvent(new Event('open'))
            this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'ready' }) }))
          })
        }
      }
    }
    vi.stubGlobal('WebSocket', TestWs)

    // 1. Aborting while getUserMedia is still pending MUST reject immediately without hanging!
    const ac = new AbortController()
    const started = startPetAsrStreamRecorder({ signal: ac.signal })
    await Promise.resolve()
    ac.abort(new Error('user aborted'))
    const outcome = await Promise.race([
      started.then(() => 'resolved', (err: unknown) => (err instanceof Error ? err.message : String(err))),
      new Promise<string>(resolve => setTimeout(() => { resolve('TIMED_OUT_HANG') }, 200)),
    ])
    expect(outcome).not.toBe('TIMED_OUT_HANG')
    // Late mic resolution still cleans up tracks!
    resolvePendingMic({ getTracks: () => [{ stop: lateTrackStop }] } as never)
    await flush()
    expect(lateTrackStop).toHaveBeenCalledTimes(1)

    // 2. Concurrent finish() calls MUST share the same Promise and both resolve '并发定稿文本'
    socketBehavior = 'ready-done'
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] })) },
    })
    const rec = await startPetAsrStreamRecorder()
    const [firstText, secondText] = await Promise.all([rec.finish(), rec.finish()])
    expect(firstText).toBe('并发定稿文本')
    expect(secondText).toBe('并发定稿文本')
  })

  it('BRK-9: retries voiceCallActive false on next companion-state update when hangup IPC fails', async () => {
    const f = makeBridgeFixture(SessionId('sess-chat-retry'))
    let activityListener: (() => void) | undefined
    let callIdle = false
    let failNextCompanionCmd = false
    const origCommand = f.desktop.command
    f.desktop.command = vi.fn(async (cmd: PetDesktopCommand) => {
      if (failNextCompanionCmd && cmd.kind === 'companion-state') {
        failNextCompanionCmd = false
        throw new Error('IPC drop')
      }
      return origCommand(cmd)
    })
    const voiceControl: PetVoiceControl = {
      get activity() {
        return { idle: callIdle, muted: false, stopState: 'clear' as const }
      },
      sessionOf: () => ({
        snapshot: { phase: callIdle ? 'idle' : 'listening' },
        subscribe: () => () => {},
        start: vi.fn(async () => {}),
        stop: vi.fn(async () => {}),
        interrupt: vi.fn(),
        toggleMute: vi.fn(),
      }),
    }

    const bridge = startPetDesktopBridge({
      petId: 'alpha',
      remote: f.remote,
      desktop: f.desktop,
      failureText: '操作失败',
      actionFailedText: '动作未执行',
      sessionFailedText: '无法打开新会话',
      queryBalance: async () => null,
      startChat: async () => SessionId('sess-chat-retry'),
      newSession: async () => SessionId('sess-chat-retry'),
      currentSession: () => SessionId('sess-chat-retry'),
      voice: () => voiceControl,
      watchActivity: (listener) => {
        activityListener = listener
        return () => { activityListener = undefined }
      },
      onError: f.onError,
    })

    try {
      await flush()
      f.asset.resolve({ mime: 'video/webm', dataBase64: 'video', digest: 'digest' })
      f.emit({ type: 'ready', petId: 'alpha', generation: 2 }); await flush()
      f.emit({ type: 'prepared', petId: 'alpha', generation: 2, requestId: 'candidate', appearanceRevision: 1, ok: true }); await flush()
      f.emit({ type: 'activated', petId: 'alpha', generation: 2, requestId: 'candidate', appearanceRevision: 1 }); await flush()

      // Call ends, but the IPC sending { voiceCallActive: false } drops!
      failNextCompanionCmd = true
      callIdle = true
      activityListener?.()
      await flush()

      vi.mocked(f.desktop.command).mockClear()
      // Subsequent companion-state update MUST still carry voiceCallActive: false so pet never stays stuck muted!
      bridge.setCompanionState?.({ moodLabel: 'happy' })
      await flush()

      const retries = vi.mocked(f.desktop.command).mock.calls
        .map(call => call[0])
        .filter((cmd): cmd is Extract<typeof cmd, { kind: 'companion-state' }> => cmd.kind === 'companion-state')
      expect(retries.some(cmd => cmd.voiceCallActive === false)).toBe(true)
    } finally {
      await bridge.dispose()
      await bridge.done
    }
  })

  it('7B/C6: cleans up sync AudioContext/getUserMedia failures without unhandled rejections, keeps pre-finish done text, and isolates track.stop throws', async () => {
    vi.stubGlobal('__DSH_TRANSPORT__', { streamBaseUrl: 'http://127.0.0.1:4321/' })
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    try {
      let wsClosed = 0
      const wsRef: { current?: FakeAsrWs } = {}
      class FakeAsrWs extends EventTarget {
        static readonly CONNECTING = 0
        static readonly OPEN = 1
        static readonly CLOSING = 2
        static readonly CLOSED = 3
        readyState = 1
        binaryType = 'blob'
        send(): void {}
        close(): void {
          wsClosed += 1
          this.readyState = 3
          this.dispatchEvent(new Event('close'))
        }
        emitJson(payload: unknown): void {
          this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(payload) }))
        }
      }
      function FakeAsrWsCtor(): FakeAsrWs {
        const instance = new FakeAsrWs()
        wsRef.current = instance
        return instance
      }
      vi.stubGlobal('WebSocket', Object.assign(FakeAsrWsCtor, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 }))

      // 7B-1: sync AudioContext throw yields zero unhandledRejection from readyPromise
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] })) },
      })
      function ThrowingAudioContext(): never {
        throw new Error('AudioContext denied')
      }
      vi.stubGlobal('AudioContext', ThrowingAudioContext)
      await expect(startPetAsrStreamRecorder()).rejects.toThrow('AudioContext denied')
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(unhandled).toHaveLength(0)

      // C6: sync getUserMedia throw closes WebSocket without leaking
      wsClosed = 0
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: { getUserMedia: () => { throw new Error('sync SecurityError') } },
      })
      await expect(startPetAsrStreamRecorder()).rejects.toThrow('sync SecurityError')
      expect(wsClosed).toBe(1)
      expect(unhandled).toHaveLength(0)

      // 7B-2: server done arriving before finish() is returned cleanly even after socket close
      class OkAudioContext {
        state: AudioContextState = 'running'
        sampleRate = 16_000
        destination = {}
        close = vi.fn(async () => { this.state = 'closed' })
        createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }))
        createGain = vi.fn(() => ({ gain: { value: 0 }, connect: vi.fn(), disconnect: vi.fn() }))
        createScriptProcessor = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn(), onaudioprocess: null }))
      }
      vi.stubGlobal('AudioContext', OkAudioContext)
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] })) },
      })
      const started = startPetAsrStreamRecorder()
      await flush()
      wsRef.current?.emitJson({ type: 'ready' })
      const rec = await started
      wsRef.current?.emitJson({ type: 'done', text: '提前到达的定稿文本' })
      wsRef.current?.close()
      await expect(rec.finish()).resolves.toBe('提前到达的定稿文本')

      // 7B-3: throwing track[0].stop() does not leak track[1], skip AudioContext.close(), or throw from cancel()
      const track1Stop = vi.fn()
      let ctxClosed = false
      vi.stubGlobal('AudioContext', class extends OkAudioContext {
        override close = vi.fn(async () => { ctxClosed = true; this.state = 'closed' })
      })
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: {
          getUserMedia: vi.fn(async () => ({
            getTracks: () => [
              { stop: () => { throw new Error('track 0 boom') } },
              { stop: track1Stop },
            ],
          })),
        },
      })
      const started3 = startPetAsrStreamRecorder()
      await flush()
      wsRef.current?.emitJson({ type: 'ready' })
      const rec3 = await started3
      expect(() => { rec3.cancel() }).not.toThrow()
      expect(track1Stop).toHaveBeenCalledTimes(1)
      expect(ctxClosed).toBe(true)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('8A/8C/8D: cleans up Audio handles and preserves retry window when ctor, volume setter, or play() throws synchronously', () => {
    let nowMs = 1000
    let failCtor = true
    let failVolume = false
    let failPlay = false
    const pauses = vi.fn()
    const removes = vi.fn()
    vi.stubGlobal('Audio', class {
      currentTime = 0
      constructor() {
        if (failCtor) throw new Error('ctor fail')
      }
      set volume(_v: number) {
        if (failVolume) throw new RangeError('volume denied')
      }
      pause(): void { pauses() }
      removeAttribute(): void { removes() }
      load(): void {}
      play(): Promise<void> {
        if (failPlay) throw new Error('sync play error')
        return Promise.resolve()
      }
    })

    const player = createWebPetVoicePackPlayer({ canPlay: () => true, now: () => nowMs })
    // 8C: ctor throws -> does not consume 100ms throttle window
    expect(player.play('tap')).toBe(false)
    failCtor = false
    failVolume = true
    nowMs = 1010
    // 8D: volume setter throws -> cleans up element and does not consume throttle window
    expect(player.play('tap')).toBe(false)
    expect(pauses).toHaveBeenCalledTimes(1)
    expect(removes).toHaveBeenCalledTimes(1)
    failVolume = false
    failPlay = true
    nowMs = 1020
    // 8A: sync play() throws -> cleans up element and allows immediate retry within 100ms
    expect(player.play('tap')).toBe(false)
    expect(pauses).toHaveBeenCalledTimes(2)
    expect(removes).toHaveBeenCalledTimes(2)
    failPlay = false
    nowMs = 1050
    expect(player.play('tap')).toBe(true)
    player.dispose()
  })

  it('pet-asr-stream rejects immediately when server error arrives during the 50ms AudioWorklet flush window', async () => {
    vi.stubGlobal('__DSH_TRANSPORT__', { streamBaseUrl: 'http://127.0.0.1:4321/' })
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] })) },
    })

    let fakePort: { onmessage: ((ev: MessageEvent) => void) | null; postMessage: (msg: unknown) => void; close: () => void } | undefined
    const wsInstances: TestWorkletWs[] = []

    class TestWorkletWs extends EventTarget {
      static readonly CONNECTING = 0
      static readonly OPEN = 1
      static readonly CLOSING = 2
      static readonly CLOSED = 3
      readonly CONNECTING = 0
      readonly OPEN = 1
      readonly CLOSING = 2
      readonly CLOSED = 3
      readyState = 1
      binaryType = 'blob'
      close = vi.fn(() => { this.readyState = 3 })
      send = vi.fn()
      constructor() {
        super()
        queueMicrotask(() => {
          this.dispatchEvent(new Event('open'))
          this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'ready' }) }))
        })
      }
    }

    class WorkletAudioContext {
      state: AudioContextState = 'running'
      sampleRate = 16_000
      destination = {}
      audioWorklet = { addModule: vi.fn(async () => {}) }
      resume = vi.fn(async () => {})
      close = vi.fn(async () => { this.state = 'closed' })
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }))
      createGain = vi.fn(() => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }))
    }

    class FakeWorkletNode {
      port = {
        onmessage: null as ((ev: MessageEvent) => void) | null,
        postMessage: (msg: unknown) => {
          if (msg === 'flush') {
            // Simulate server error arriving while awaiting worklet 'flushed' reply.
            wsInstances[0]?.dispatchEvent(new MessageEvent('message', {
              data: JSON.stringify({ type: 'error', message: 'upstream ASR boom' }),
            }))
            queueMicrotask(() => {
              this.port.onmessage?.(new MessageEvent('message', { data: 'flushed' }))
            })
          }
        },
        close: vi.fn(),
      }
      connect = vi.fn()
      disconnect = vi.fn()
      constructor() {
        fakePort = this.port
      }
    }

    vi.stubGlobal('URL', Object.assign(URL, {
      createObjectURL: vi.fn(() => 'blob:mock-worklet'),
      revokeObjectURL: vi.fn(),
    }))
    vi.stubGlobal('AudioContext', WorkletAudioContext)
    vi.stubGlobal('AudioWorkletNode', FakeWorkletNode)
    vi.stubGlobal('WebSocket', new Proxy(TestWorkletWs, {
      construct(target, args, newTarget) {
        const instance = Reflect.construct(target, args, newTarget) as TestWorkletWs
        wsInstances.push(instance)
        return instance
      },
    }))

    const rec = await startPetAsrStreamRecorder()
    expect(fakePort).toBeDefined()
    const outcome = await Promise.race([
      rec.finish().then(
        text => ({ ok: true, text }),
        (err: unknown) => ({ ok: false, message: err instanceof Error ? err.message : String(err) }),
      ),
      new Promise<{ ok: false; message: string }>(resolve => setTimeout(() => { resolve({ ok: false, message: 'TIMED_OUT_HANG' }) }, 300)),
    ])
    expect(outcome).toEqual({ ok: false, message: 'upstream ASR boom' })
    expect(wsInstances[0]?.send).not.toHaveBeenCalledWith(JSON.stringify({ type: 'finish' }))
  })

  it('P2-2a: resolves voice settings URL against document.baseURI and skips non-HTTP(S) or non-document environments without ERR_INVALID_URL noise', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ ready: true, hasKey: true }) }))
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {})
    vi.stubGlobal('fetch', fetchMock)

    try {
      // 1. Resolves relative path against http(s) document.baseURI (preserving subpath mount)
      vi.stubGlobal('document', { baseURI: 'https://example.com/avenlo/' })
      expect(resolveVoiceSettingsUrl()).toBe('https://example.com/avenlo/plugins/avenlo-voice/settings')

      vi.stubGlobal('document', { baseURI: 'http://127.0.0.1:4173/' })
      expect(resolveVoiceSettingsUrl()).toBe('http://127.0.0.1:4173/plugins/avenlo-voice/settings')

      const cache = createVoiceSettingsReadinessCache(() => 'missing key')
      cache.prefetch()
      await flush(5)
      expect(fetchMock).toHaveBeenCalledWith(
        'http://127.0.0.1:4173/plugins/avenlo-voice/settings',
        expect.objectContaining({ credentials: 'same-origin' }),
      )
      cache.dispose()

      // 2. Non-HTTP(S), about:blank, empty, malformed, missing document, or missing fetch return undefined & skip fetch
      fetchMock.mockClear()
      for (const baseURI of ['about:blank', 'file:///C:/app/index.html', '', '://not-a-url']) {
        vi.stubGlobal('document', { baseURI })
        expect(resolveVoiceSettingsUrl()).toBeUndefined()
      }

      vi.stubGlobal('document', { baseURI: 'about:blank' })
      const blankCache = createVoiceSettingsReadinessCache(() => 'missing key')
      blankCache.prefetch()
      await flush(5)
      expect(fetchMock).not.toHaveBeenCalled()
      expect(debugSpy).not.toHaveBeenCalled()
      blankCache.dispose()

      vi.stubGlobal('document', undefined)
      expect(resolveVoiceSettingsUrl()).toBeUndefined()

      vi.stubGlobal('document', { baseURI: 'http://127.0.0.1:4173/' })
      vi.stubGlobal('fetch', undefined)
      expect(resolveVoiceSettingsUrl()).toBeUndefined()
    } finally {
      debugSpy.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it('P1: resolves voice settings URL in packaged Electron (dsh-app://app/) while rejecting other dsh-app hosts', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ ready: false, hasKey: false }) }))
    vi.stubGlobal('fetch', fetchMock)

    try {
      vi.stubGlobal('document', { baseURI: 'dsh-app://app/' })
      expect(resolveVoiceSettingsUrl()).toBe('dsh-app://app/plugins/avenlo-voice/settings')

      vi.stubGlobal('document', { baseURI: 'dsh-app://app/index.html' })
      expect(resolveVoiceSettingsUrl()).toBe('dsh-app://app/plugins/avenlo-voice/settings')

      for (const disallowed of ['dsh-app://pet/index.html', 'dsh-app://shell/index.html', 'dsh-app://evil.example/']) {
        vi.stubGlobal('document', { baseURI: disallowed })
        expect(resolveVoiceSettingsUrl()).toBeUndefined()
      }

      // Packaged Electron readiness check detects missing key via dsh-app://app/
      vi.stubGlobal('document', { baseURI: 'dsh-app://app/' })
      const cache = createVoiceSettingsReadinessCache(() => 'missing bailian key')
      cache.prefetch()
      await flush(5)
      expect(fetchMock).toHaveBeenCalledWith(
        'dsh-app://app/plugins/avenlo-voice/settings',
        expect.objectContaining({ credentials: 'same-origin' }),
      )
      await expect(cache.ensureReady()).rejects.toThrow('missing bailian key')
      cache.dispose()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('P2: ensureReady honors caller AbortSignal promptly when joining an in-flight prefetch without aborting shared fetch or leaking listeners', async () => {
    vi.stubGlobal('document', { baseURI: 'dsh-app://app/' })
    let fetchAttempt = 0
    const pendingSecond = deferred<{ ok: boolean; json: () => Promise<{ ready: boolean; hasKey: boolean }> }>()
    const observedSignals: AbortSignal[] = []
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      if (init?.signal !== undefined && init.signal !== null) observedSignals.push(init.signal)
      fetchAttempt += 1
      if (fetchAttempt === 1) {
        return Promise.resolve({ ok: true, json: async () => ({ ready: false, hasKey: false }) })
      }
      return pendingSecond.promise
    })
    vi.stubGlobal('fetch', fetchMock)

    const cache = createVoiceSettingsReadinessCache(() => 'missing bailian key')
    try {
      // Prime cache into 'missing-key' and consume first cached warning so next ensureReady awaits refresh()
      cache.prefetch()
      await flush(5)
      await expect(cache.ensureReady()).rejects.toThrow('missing bailian key')

      // Start shared background prefetch (fetchAttempt === 2, still pending)
      cache.prefetch()
      expect(fetchMock).toHaveBeenCalledTimes(2)
      const sharedSignal = observedSignals[1]!
      expect(sharedSignal.aborted).toBe(false)

      // Caller joins the in-flight prefetch with an AbortController and aborts promptly
      const caller = new AbortController()
      const removeSpy = vi.spyOn(caller.signal, 'removeEventListener')
      const cancelReason = new Error('caller cancelled PTT')
      const joined = cache.ensureReady(caller.signal)
      caller.abort(cancelReason)

      await expect(joined).rejects.toBe(cancelReason)
      expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function))
      // Shared background fetch MUST NOT be aborted by a single caller cancelling!
      expect(sharedSignal.aborted).toBe(false)

      // Once shared background prefetch resolves with ready: true, subsequent ensureReady succeeds immediately
      pendingSecond.resolve({ ok: true, json: async () => ({ ready: true, hasKey: true }) })
      await flush(5)
      await expect(cache.ensureReady()).resolves.toBeUndefined()
      expect(fetchMock).toHaveBeenCalledTimes(2)

      // Non-aborted caller joining a completing in-flight refresh also cleans up its abort listener in finally
      const thirdPending = deferred<{ ok: boolean; json: () => Promise<{ ready: boolean; hasKey: boolean }> }>()
      fetchMock.mockImplementationOnce((_url: string, init?: RequestInit) => {
        if (init?.signal !== undefined && init.signal !== null) observedSignals.push(init.signal)
        return Promise.resolve({ ok: true, json: async () => ({ ready: false, hasKey: false }) })
      }).mockImplementationOnce((_url: string, init?: RequestInit) => {
        if (init?.signal !== undefined && init.signal !== null) observedSignals.push(init.signal)
        return thirdPending.promise
      })
      cache.dispose()

      const cache2 = createVoiceSettingsReadinessCache(() => 'missing bailian key')
      try {
        cache2.prefetch()
        await flush(5)
        await expect(cache2.ensureReady()).rejects.toThrow('missing bailian key')
        cache2.prefetch()
        const steadyCaller = new AbortController()
        const steadyRemoveSpy = vi.spyOn(steadyCaller.signal, 'removeEventListener')
        const waiting = cache2.ensureReady(steadyCaller.signal)
        thirdPending.resolve({ ok: true, json: async () => ({ ready: true, hasKey: true }) })
        await expect(waiting).resolves.toBeUndefined()
        expect(steadyRemoveSpy).toHaveBeenCalledWith('abort', expect.any(Function))
      } finally {
        cache2.dispose()
      }
    } finally {
      cache.dispose()
      vi.unstubAllGlobals()
    }
  })

  it('P2: dispose() during or before ensureReady cancels cleanly without throwing bogus webPttNeedsBailianKey', async () => {
    vi.stubGlobal('document', { baseURI: 'dsh-app://app/' })
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)

    try {
      // Case 1: real abort-aware fetch rejects with AbortError when dispose() runs during in-flight ensureReady
      let attempt = 0
      const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
        attempt += 1
        if (attempt === 1) {
          return Promise.resolve({ ok: true, json: async () => ({ ready: false, hasKey: false }) })
        }
        return new Promise<never>((_resolve, reject) => {
          const abortNow = (): void => { reject(new DOMException('Aborted', 'AbortError')) }
          if (init?.signal?.aborted === true) abortNow()
          else init?.signal?.addEventListener('abort', abortNow, { once: true })
        })
      })
      vi.stubGlobal('fetch', fetchMock)

      const cache = createVoiceSettingsReadinessCache(() => 'webPttNeedsBailianKey')
      cache.prefetch()
      await flush(5)
      // Consume first cached missing-key warning so next ensureReady enters await refresh(signal)
      await expect(cache.ensureReady()).rejects.toThrow('webPttNeedsBailianKey')

      const inFlightEnsure = cache.ensureReady()
      await Promise.resolve()
      cache.dispose()
      await expect(inFlightEnsure).rejects.toThrow('Voice settings check cancelled')
      // Calling ensureReady after dispose must also cancel rather than throwing missing-key
      await expect(cache.ensureReady()).rejects.toThrow('Voice settings check cancelled')

      // Case 2: hanging fetch ignoring AbortSignal still settles promptly on dispose() without throwing missing-key
      attempt = 0
      vi.stubGlobal('fetch', vi.fn(() => {
        attempt += 1
        if (attempt === 1) {
          return Promise.resolve({ ok: true, json: async () => ({ ready: false, hasKey: false }) })
        }
        return new Promise<Response>(() => {})
      }))
      const hangingCache = createVoiceSettingsReadinessCache(() => 'webPttNeedsBailianKey')
      hangingCache.prefetch()
      await flush(5)
      await expect(hangingCache.ensureReady()).rejects.toThrow('webPttNeedsBailianKey')

      const hangingEnsure = hangingCache.ensureReady()
      await Promise.resolve()
      hangingCache.dispose()
      const outcome = await Promise.race([
        hangingEnsure.then(
          () => 'RESOLVED',
          (err: unknown) => (err instanceof Error ? err.message : String(err)),
        ),
        new Promise<string>(resolve => setTimeout(() => { resolve('TIMED_OUT') }, 200)),
      ])
      expect(outcome).toBe('Voice settings check cancelled')
      expect(outcome).not.toContain('webPttNeedsBailianKey')

      await flush(10)
      expect(unhandled).toHaveLength(0)
    } finally {
      process.off('unhandledRejection', onUnhandled)
      vi.unstubAllGlobals()
    }
  })
})
