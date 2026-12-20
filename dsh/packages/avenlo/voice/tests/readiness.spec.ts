import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
  stopSession: vi.fn(),
  subscribe: vi.fn<(_token: string, callback: (value: unknown) => void) => () => void>(),
  peer: vi.fn(),
  levels: vi.fn(),
}))

vi.mock('../src/client/api.js', () => {
  class LiveCallError extends Error {
    readonly kind: string
    readonly upstreamStatus?: number | undefined
    readonly code?: string | undefined
    readonly status?: number | undefined
    readonly cancelled?: boolean | undefined
    constructor(
      message: string,
      kind = 'unknown',
      upstreamStatus?: number,
      code?: string,
      status?: number,
      cancelled?: boolean,
    ) {
      super(message)
      this.name = 'LiveCallError'
      this.kind = kind
      this.upstreamStatus = upstreamStatus
      this.code = code
      this.status = status
      this.cancelled = cancelled
    }
  }
  return {
    fetchLiveStatus: mocks.status,
    startLiveCall: mocks.start,
    stopLiveCall: mocks.stop,
    stopLiveCallConfirmed: mocks.stop,
    stopLiveSessionConfirmed: mocks.stopSession,
    cancelLiveSpeech: async () => {},
    subscribeLiveEvents: mocks.subscribe,
    LiveCallError,
  }
})
vi.mock('../src/client/aliyun.js', () => ({ createAliyunPeer: mocks.peer }))
vi.mock('../src/client/levels.js', async () => {
  const actual = await vi.importActual<typeof import('../src/client/levels.js')>('../src/client/levels.js')
  return { ...actual, createLevelMonitor: mocks.levels }
})

import { LiveClientSession, PTT_STANDBY_TIMEOUT_MS, storedLiveVoice } from '../src/client/session.ts'
import * as voiceSessionModule from '../src/client/session.ts'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((r, fail) => { resolve = r; reject = fail })
  return { promise, resolve, reject }
}

async function settle() { for (let i = 0; i < 30; i++) await Promise.resolve() }

function peer() {
  return {
    captureLabel: 'fixture mic',
    localStream: {},
    isMicrophoneUsable: vi.fn(() => true),
    isPlayingOutput: vi.fn(() => false),
    setMuted: vi.fn(),
    clearPlayback: vi.fn(),
    close: vi.fn(),
  }
}

let sessions: LiveClientSession[]
let event: (value: unknown) => void
let peerConnect: ReturnType<typeof deferred<ReturnType<typeof peer>>>
let currentPeer: ReturnType<typeof peer>
let storage: Map<string, string>
let contexts: FixtureAudioContext[]

class FixtureAudioContext extends EventTarget {
  state: AudioContextState = 'suspended'
  constructor() {
    super()
    contexts.push(this)
  }

  resume = vi.fn().mockRejectedValue(new Error('activation required'))
  close = vi.fn().mockResolvedValue(undefined)
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.useFakeTimers()
  contexts = []
  vi.stubGlobal('AudioContext', FixtureAudioContext)
  storage = new Map<string, string>()
  vi.stubGlobal('window', {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value) },
      removeItem: (key: string) => { storage.delete(key) },
    },
  })
  sessions = []
  peerConnect = deferred<ReturnType<typeof peer>>()
  currentPeer = peer()
  mocks.status.mockResolvedValue({
    ready: true,
    transport: 'aliyun-websocket',
    voices: [],
    defaultVoice: 'Tina',
    voiceId: 'Tina',
    provider: { kind: 'aliyun', ready: true, voiceId: 'Tina' },
  })
  mocks.start.mockResolvedValue({
    callToken: 'fixture-token',
    callId: 'fixture-call',
    transport: 'aliyun-websocket',
    audioPath: '/plugins/avenlo-voice/audio',
    voice: 'Tina',
  })
  mocks.stop.mockResolvedValue(undefined)
  mocks.subscribe.mockImplementation((_token, callback) => { event = callback; return vi.fn() })
  mocks.peer.mockImplementation(() => peerConnect.promise)
  mocks.levels.mockReturnValue(vi.fn())
})

afterEach(async () => {
  for (const session of sessions) await session.stop()
  peerConnect.resolve(currentPeer)
  await settle()
  await vi.runAllTimersAsync()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function session() {
  const result = new LiveClientSession('fixture-session')
  sessions.push(result)
  return result
}

describe('live call readiness follows evidence, never elapsed time or mute state', () => {
  it('resumes the single gesture-time context passed to the peer and shows recovery until it runs', async () => {
    const live = session()
    const starting = live.start()
    try {
      expect(contexts).toHaveLength(1)
      const context = contexts[0]!
      expect(context.resume).toHaveBeenCalledOnce()
      await settle()
      expect(mocks.peer).toHaveBeenCalledWith(expect.objectContaining({ context }))
      expect(live.snapshot.mediaWarning).toBe('media.playbackBlocked')
      context.resume.mockImplementationOnce(async () => {
        context.state = 'running'
        context.dispatchEvent(new Event('statechange'))
      })
      live.retryPlayback()
      expect(context.resume).toHaveBeenCalledTimes(2)
      await settle()
      expect(live.snapshot.mediaWarning).toBeUndefined()
    } finally {
      peerConnect.resolve(currentPeer)
      await live.stop()
      await starting
    }
    expect(contexts[0]?.close).toHaveBeenCalledOnce()
  })
  it('fails and releases resources when audio peer connects but no service proof arrives', async () => {
    const live = session()
    const starting = live.start()
    await settle()
    peerConnect.resolve(currentPeer)
    await settle()
    expect(live.snapshot.phase).toBe('connecting')
    await vi.advanceTimersByTimeAsync(20_001)
    await starting
    expect(live.snapshot.phase).toBe('idle')
    expect(live.snapshot.error).toBeTruthy()
    expect(currentPeer.close).toHaveBeenCalledOnce()
    expect(mocks.stop).toHaveBeenCalledWith('fixture-token')
  })

  it('mute and unmute cannot bypass incomplete media/service readiness', async () => {
    const live = session()
    void live.start()
    await settle()
    live.toggleMute()
    expect(live.snapshot.muted).toBe(true)
    expect(live.snapshot.phase).toBe('connecting')
    live.toggleMute()
    expect(live.snapshot.muted).toBe(false)
    expect(live.snapshot.phase).toBe('connecting')
  })

  it('does not promote backend activity to service readiness before ready proof', async () => {
    const live = session()
    const starting = live.start()
    await settle()
    peerConnect.resolve(currentPeer)
    await settle()
    event({ type: 'phase', phase: 'working' })
    expect(live.snapshot.phase).toBe('connecting')
    await vi.advanceTimersByTimeAsync(20_001)
    await starting
    expect(live.snapshot.phase).toBe('idle')
  })

  it('accepts explicit backend ready proof once audio peer connects', async () => {
    const live = session()
    const starting = live.start()
    await settle()
    peerConnect.resolve(currentPeer)
    await settle()
    event({ type: 'ready' })
    await starting
    expect(live.snapshot.phase).toBe('listening')
    expect(live.snapshot.dialStartedAt).toBeUndefined()
    expect(currentPeer.setMuted).toHaveBeenLastCalledWith(false)
  })

  it('preserves user mute on successful connection', async () => {
    const live = session()
    const starting = live.start()
    await settle()
    live.toggleMute()
    peerConnect.resolve(currentPeer)
    await settle()
    event({ type: 'ready' })
    await starting
    expect(live.snapshot.phase).toBe('muted')
    expect(currentPeer.setMuted).toHaveBeenLastCalledWith(true)
  })

  it('does not announce readiness if the microphone ended during negotiation', async () => {
    const live = session()
    const starting = live.start()
    await settle()
    currentPeer.isMicrophoneUsable.mockReturnValue(false)
    peerConnect.resolve(currentPeer)
    await settle()
    event({ type: 'ready' })
    await starting
    expect(live.snapshot.phase).toBe('idle')
    expect(live.snapshot.error).toMatch(/Microphone/)
    expect(currentPeer.close).toHaveBeenCalledOnce()
    expect(mocks.stop).toHaveBeenCalledWith('fixture-token')
  })
})

describe('cancelled dial generations cannot resurrect calls', () => {
  it('closes a peer that finishes connecting after cancellation', async () => {
    const live = session()
    const starting = live.start()
    await settle()
    await live.stop()
    peerConnect.resolve(currentPeer)
    await settle()
    expect(currentPeer.close).toHaveBeenCalledOnce()
    expect(mocks.stop).toHaveBeenCalledWith('fixture-token')
    expect(live.snapshot.phase).toBe('idle')
    await starting
  })

  it('closes a server call that arrives after cancellation and never subscribes it', async () => {
    const pending = deferred<{ callToken: string; transport: 'aliyun-websocket'; voice: string }>()
    mocks.start.mockReturnValueOnce(pending.promise)
    const live = session()
    const starting = live.start()
    await settle()
    await live.stop()
    pending.resolve({ callToken: 'late-token', transport: 'aliyun-websocket', voice: 'Tina' })
    await settle()
    expect(mocks.stop).toHaveBeenCalledWith('late-token')
    expect(mocks.subscribe).not.toHaveBeenCalled()
    expect(live.snapshot.phase).toBe('idle')
    await starting
  })
})

describe('voice-confirm retains uncertainty until the actual stop is acknowledged', () => {
  it('retains one uncertain start when another session finishes its pending stop', async () => {
    const owner = new voiceSessionModule.LiveVoiceOwner()
    const first = new voiceSessionModule.LiveClientSession('first', owner.stopFence)
    const second = new voiceSessionModule.LiveClientSession('second', owner.stopFence)
    const third = owner.sessionOf('third')
    sessions.push(first, second, third)
    const lost = deferred<{ callToken: string }>()
    const late = deferred<{ callToken: string }>()
    mocks.start.mockReturnValueOnce(lost.promise).mockReturnValueOnce(late.promise)
    const firstStart = first.start(), secondStart = second.start()
    await settle()
    await second.stop()
    lost.reject(new Error('synthetic lost start response'))
    await firstStart
    late.resolve({ callToken: 'late-token' })
    await secondStart
    await settle()
    const thirdStart = third.start()
    await settle()
    try {
      expect(owner.stopFence.state).toBe('unknown')
      expect(mocks.start).toHaveBeenCalledTimes(2)
    } finally {
      peerConnect.resolve(currentPeer)
      await third.stop()
      await thirdStart
    }
  })

  it('does not redial when the start response is lost after the host may have received it', async () => {
    const owner = new voiceSessionModule.LiveVoiceOwner()
    const first = owner.sessionOf('first'), second = owner.sessionOf('second')
    sessions.push(first, second)
    mocks.start.mockRejectedValueOnce(new TypeError('synthetic network failure after send'))
    await first.start()
    const redial = second.start()
    await settle()
    try {
      expect(mocks.start).toHaveBeenCalledTimes(1)
      expect(owner.stopFence.state).not.toBe('clear')
    } finally {
      peerConnect.resolve(currentPeer)
      await second.stop()
      await redial
    }
  })

  it('keeps the same call identity available for retry after an unconfirmed stop', async () => {
    const live = session(), starting = live.start()
    await settle()
    peerConnect.resolve(currentPeer)
    await settle()
    event({ type: 'ready' })
    await starting
    mocks.stop.mockRejectedValue(new Error('synthetic stop failure'))
    try {
      await live.stop()
      const confirmed = Reflect.get(live, 'stopConfirmed')
      const retry: Promise<void> = typeof confirmed === 'function' ? confirmed.call(live) : live.stop()
      await expect(retry).rejects.toThrow(/stop|failure/i)
      expect(mocks.stop).toHaveBeenCalledTimes(2)
      expect(mocks.stop).toHaveBeenNthCalledWith(1, 'fixture-token')
      expect(mocks.stop).toHaveBeenNthCalledWith(2, 'fixture-token')
      mocks.stop.mockResolvedValue(undefined)
      await confirmed.call(live)
      expect(mocks.stop).toHaveBeenLastCalledWith('fixture-token')
    } finally { mocks.stop.mockResolvedValue(undefined) }
  })

  it('blocks a different Session while a cancelled dial and its late stop are unresolved', async () => {
    const owner = new voiceSessionModule.LiveVoiceOwner()
    const first = owner.sessionOf('first'), second = owner.sessionOf('second')
    sessions.push(first, second)
    const pending = deferred<{ callToken: string }>(), stopping = deferred<undefined>()
    mocks.start.mockReturnValueOnce(pending.promise)
    mocks.stop.mockReturnValueOnce(stopping.promise)
    const firstStart = first.start()
    await settle()
    await first.stop()
    await second.start()
    await settle()
    const beforeLateCall = mocks.start.mock.calls.length
    pending.resolve({ callToken: 'late-token' })
    await settle()
    await second.start()
    await settle()
    const beforeStopConfirmed = mocks.start.mock.calls.length
    let secondStart: Promise<void> | undefined
    try {
      expect(beforeLateCall).toBe(1)
      expect(beforeStopConfirmed).toBe(1)
      expect(mocks.stop).toHaveBeenCalledWith('late-token')
      stopping.resolve(undefined)
      await firstStart
      await settle()
      secondStart = second.start()
      await settle()
      expect(mocks.start).toHaveBeenCalledTimes(2)
    } finally {
      stopping.resolve(undefined)
      peerConnect.resolve(currentPeer)
      mocks.stop.mockResolvedValue(undefined)
      await second.stop()
      await secondStart
    }
  })
})

it('publishes aggregate activity synchronously for any session and cleans up subscriptions', async () => {
  const owner = new voiceSessionModule.LiveVoiceOwner()
  const events: { idle: boolean; muted: boolean; stopState: string }[] = []
  const unsubscribe = owner.subscribeActivity((state) => { events.push(state) })
  expect(events.at(-1)?.idle).toBe(true)
  const first = owner.sessionOf('first'), second = owner.sessionOf('second')
  sessions.push(first, second)
  const waiting = deferred<unknown>()
  mocks.status.mockReturnValue(waiting.promise)
  const started = second.start()
  expect(events.at(-1)?.idle).toBe(false)
  expect(owner.activity.idle).toBe(false)
  second.toggleMute()
  expect(events.at(-1)?.muted).toBe(true)
  await second.stop()
  waiting.resolve({ ready: false })
  await started
  expect(owner.activity.idle).toBe(true)
  const close = deferred<undefined>()
  const pending = owner.stopFence.track({}, () => close.promise)
  expect(owner.activity).toMatchObject({ idle: false, stopState: 'pending' })
  close.resolve(undefined)
  await pending
  expect(owner.activity).toMatchObject({ idle: true, stopState: 'clear' })
  unsubscribe()
  const count = events.length
  owner.dispose()
  expect(() => owner.sessionOf('third')).toThrow(/disposed/u)
  expect(events).toHaveLength(count)
  expect(owner.activity.idle).toBe(false)
})

it('keeps the aggregate unavailable while a stop is unknown and cleans up owner listeners', async () => {
  const owner = new voiceSessionModule.LiveVoiceOwner()
  const states: voiceSessionModule.LiveVoiceActivity[] = []
  owner.subscribeActivity((state) => { states.push(state) })
  const target = {}, close = vi.fn().mockRejectedValueOnce(new Error('unconfirmed')).mockResolvedValue(undefined)
  await expect(owner.stopFence.track(target, close)).rejects.toThrow('unconfirmed')
  expect(owner.activity).toMatchObject({ idle: false, stopState: 'unknown' })
  expect(states.at(-1)).toMatchObject({ idle: false, stopState: 'unknown' })
  await owner.stopFence.retry()
  expect(owner.activity).toMatchObject({ idle: true, stopState: 'clear' })
  const first = owner.sessionOf('one'), second = owner.sessionOf('two')
  sessions.push(first, second)
  const pending = deferred<unknown>()
  mocks.status.mockReturnValue(pending.promise)
  const one = first.start(), two = second.start()
  await first.stop()
  expect(owner.activity.idle).toBe(false)
  owner.dispose()
  expect(states.at(-1)?.idle).toBe(false)
  const count = states.length
  await second.stop()
  pending.resolve({ ready: false })
  await Promise.all([one, two])
  expect(states).toHaveLength(count)
  expect(owner.activity.idle).toBe(false)
})

it('migrates legacy localStorage voice key and normalizes legacy OpenAI voice to Tina', async () => {
  storage.set('dsh-livevoice.voice', 'sol')
  expect(storedLiveVoice()).toBe('Tina')
  expect(storage.get('avenlo-voice.voice')).toBe('Tina')
  expect(storage.has('dsh-livevoice.voice')).toBe(false)

  storage.clear()
  storage.set('dsh-livevoice.voice', 'Momo')
  expect(storedLiveVoice()).toBe('Momo')
  expect(storage.get('avenlo-voice.voice')).toBe('Momo')
  expect(storage.has('dsh-livevoice.voice')).toBe(false)

  mocks.status.mockResolvedValue({
    ready: true,
    transport: 'aliyun-websocket',
    silent: true,
    voices: [],
    defaultVoice: 'Serena',
    voiceId: 'Serena',
    provider: { kind: 'aliyun', ready: true, voiceId: 'Serena' },
  })
  const live = session()
  await live.refreshStatus()
  expect(live.snapshot.voice).toBe('Serena')
  expect(live.snapshot.silent).toBe(true)
})

it('automatically reconnects /audio WebSocket with bounded backoff during an active call and stops when exhausted', async () => {
  let peerOptions: {
    onClose?: (reason: string, detail?: { readonly code?: number; readonly serverClosed?: boolean }) => void
    onPlaybackIdle?: (responseId?: string) => void
  } | undefined
  const reportPlaybackDrained = vi.fn<(responseId: string) => void>()
  const reconnectSocket = vi.fn<() => Promise<void>>()
  mocks.peer.mockImplementation(async (opts: typeof peerOptions) => {
    peerOptions = opts
    return {
      ...currentPeer,
      reportPlaybackDrained,
      reconnectSocket,
    }
  })

  const live = session()
  const starting = live.start()
  await settle()
  event({ type: 'ready' })
  await starting
  expect(live.snapshot.phase).toBe('listening')

  // Playback idle forwards responseId to peer.reportPlaybackDrained.
  peerOptions?.onPlaybackIdle?.('resp-client-1')
  expect(reportPlaybackDrained).toHaveBeenCalledWith('resp-client-1')

  // Unexpected /audio WS drop -> attempt 1 (250ms) fails -> attempt 2 (1000ms) succeeds; call stays active!
  reconnectSocket
    .mockRejectedValueOnce(new Error('ws transient 1'))
    .mockResolvedValueOnce(undefined)
  peerOptions?.onClose?.('阿里云音频通道已断开（1006）', { code: 1006, serverClosed: false })
  expect(live.snapshot.phase).toBe('listening')

  await vi.advanceTimersByTimeAsync(250)
  expect(reconnectSocket).toHaveBeenCalledTimes(1)
  expect(live.snapshot.phase).toBe('listening')

  await vi.advanceTimersByTimeAsync(1_000)
  expect(reconnectSocket).toHaveBeenCalledTimes(2)
  expect(live.snapshot.phase).toBe('listening')
  expect(mocks.stop).not.toHaveBeenCalled()

  // Exhaust all 3 bounded attempts (250ms, 1000ms, 3000ms) -> cleanly stops the call.
  reconnectSocket.mockRejectedValue(new Error('ws down permanently'))
  peerOptions?.onClose?.('阿里云音频通道已断开（1006）', { code: 1006, serverClosed: false })
  await vi.advanceTimersByTimeAsync(250)
  await vi.advanceTimersByTimeAsync(1_000)
  expect(live.snapshot.phase).toBe('listening')
  await vi.advanceTimersByTimeAsync(3_000)
  await settle()
  expect(live.snapshot.phase).toBe('idle')
  expect(mocks.stop).toHaveBeenCalledWith('fixture-token')
})

describe('barge-in, PTT dial release, playback wakeups, reconnect states, and CALL_STOP_UNCONFIRMED', () => {
  it('requires consecutive frames above dynamic echo threshold for barge-in, keeps 150ms tail window, and preserves 0ms interrupt()', async () => {
    let peerOptions: {
      onInputLevel?: (level: number) => void
      onOutputLevel?: (level: number) => void
    } | undefined
    mocks.peer.mockImplementation(async (opts: typeof peerOptions) => {
      peerOptions = opts
      return currentPeer
    })
    const live = session()
    const starting = live.start()
    await settle()
    event({ type: 'ready' })
    await starting

    event({ type: 'phase', phase: 'speaking' })
    peerOptions?.onOutputLevel?.(0.4)
    expect(live.snapshot.outputLevel).toBe(0.4)

    // Below dynamic threshold max(0.10, 0.4 * 0.85 = 0.34) -> never interrupts.
    peerOptions?.onInputLevel?.(0.25)
    peerOptions?.onInputLevel?.(0.25)
    expect(live.snapshot.phase).toBe('speaking')

    // First frame above threshold does not interrupt; second consecutive frame triggers interrupt().
    peerOptions?.onInputLevel?.(0.38)
    expect(live.snapshot.phase).toBe('speaking')
    peerOptions?.onInputLevel?.(0.38)
    expect(live.snapshot.phase).toBe('listening')
    expect(currentPeer.clearPlayback).toHaveBeenCalledOnce()

    // Echo tail suppression window (~150ms) gates residual echo after outputLevel drops to 0.
    peerOptions?.onOutputLevel?.(0)
    peerOptions?.onInputLevel?.(0.15)
    expect(live.snapshot.inputLevel).toBe(0)
    await vi.advanceTimersByTimeAsync(160)
    peerOptions?.onInputLevel?.(0.15)
    expect(live.snapshot.inputLevel).toBe(0.15)

    // Explicit interrupt() cuts off immediately in 0ms without frame waiting.
    event({ type: 'phase', phase: 'speaking' })
    live.interrupt()
    expect(live.snapshot.phase).toBe('listening')
  })

  it('defers PTT standby until dial finishes when released during starting without corrupting connecting phase', async () => {
    const reportPlaybackDrained = vi.fn<(responseId: string) => void>()
    mocks.peer.mockImplementation(async () => ({ ...currentPeer, reportPlaybackDrained }))
    const live = session()
    const pressing = live.setPushToTalk(true)
    await settle()
    expect(live.snapshot.phase).toBe('connecting')

    // Releasing PTT while still dialing records muted=true without overwriting phase='connecting' or scheduling commit.
    await live.setPushToTalk(false)
    await vi.advanceTimersByTimeAsync(250)
    expect(live.snapshot.phase).toBe('connecting')
    expect(live.snapshot.muted).toBe(true)
    expect(reportPlaybackDrained).not.toHaveBeenCalled()

    // Completing dial enters warm standby muted state and auto-stops after standby timeout.
    event({ type: 'ready' })
    await pressing
    expect(live.snapshot.phase).toBe('muted')
    expect(live.snapshot.muted).toBe(true)
    expect(currentPeer.setMuted).toHaveBeenLastCalledWith(true)

    await vi.advanceTimersByTimeAsync(PTT_STANDBY_TIMEOUT_MS + 10)
    await settle()
    expect(live.snapshot.phase).toBe('idle')
  })

  it('triggers retryPlayback on toggleMute, interrupt, and setPushToTalk(true), and handles track ended/mute', async () => {
    let peerOptions: {
      onMicrophoneMuted?: (muted: boolean) => void
      onMicrophoneEnded?: (reason: string) => void
    } | undefined
    mocks.peer.mockImplementation(async (opts: typeof peerOptions) => {
      peerOptions = opts
      return currentPeer
    })
    const live = session()
    const starting = live.start()
    await settle()
    event({ type: 'ready' })
    await starting
    const ctx = contexts[0]!
    const initialCalls = ctx.resume.mock.calls.length

    live.toggleMute()
    live.toggleMute()
    live.interrupt()
    await live.setPushToTalk(true)
    expect(ctx.resume.mock.calls.length).toBeGreaterThanOrEqual(initialCalls + 4)

    peerOptions?.onMicrophoneMuted?.(true)
    expect(live.snapshot.mediaWarning).toBe('media.microphoneMuted')
    peerOptions?.onMicrophoneMuted?.(false)
    expect(live.snapshot.mediaWarning).toBe('media.playbackBlocked')

    peerOptions?.onMicrophoneEnded?.('麦克风连接已断开，通话已结束。')
    await settle()
    expect(live.snapshot.phase).toBe('idle')
    expect(live.snapshot.errorKind).toBe('media')
  })

  it('allows bounded reconnect while built peer awaits ready, blocks error phase reconnect, and emits CALL_STOP_UNCONFIRMED', async () => {
    let peerOptions: {
      onClose?: (reason: string, detail?: { readonly code?: number; readonly serverClosed?: boolean }) => void
    } | undefined
    const reconnectSocket = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
    mocks.peer.mockImplementation(async (opts: typeof peerOptions) => {
      peerOptions = opts
      return { ...currentPeer, reconnectSocket }
    })

    const live = session()
    const starting = live.start()
    await settle()
    // Peer is now built and waiting for SSE 'ready' while phase is 'connecting'.
    expect(live.snapshot.phase).toBe('connecting')
    peerOptions?.onClose?.('transient drop before ready', { code: 1006, serverClosed: false })
    await vi.advanceTimersByTimeAsync(250)
    expect(reconnectSocket).toHaveBeenCalledOnce()

    event({ type: 'ready' })
    await starting
    expect(live.snapshot.phase).toBe('listening')

    // In 'error' phase, reconnect must be blocked.
    event({ type: 'phase', phase: 'error' })
    peerOptions?.onClose?.('error phase close', { code: 1006, serverClosed: false })
    await vi.advanceTimersByTimeAsync(250)
    expect(reconnectSocket).toHaveBeenCalledOnce()

    // Lost startLiveCall emits CALL_STOP_UNCONFIRMED instead of misleading 'session'.
    await live.stop()
    mocks.start.mockRejectedValueOnce(new TypeError('lost response'))
    await live.start()
    expect(live.snapshot.errorCode).toBe('CALL_STOP_UNCONFIRMED')
    expect(live.snapshot.errorKind).toBe('network')
    await live.start()
    expect(live.snapshot.errorCode).toBe('CALL_STOP_UNCONFIRMED')
    expect(live.snapshot.errorKind).toBe('network')
  })

  it('does not poison stopFence on definite HTTP LiveCallError or caller-aborted pendingCall, while keeping network timeout unconfirmed', async () => {
    const owner = new voiceSessionModule.LiveVoiceOwner()
    const live = owner.sessionOf('http-error-session')
    sessions.push(live)
    const { LiveCallError } = await import('../src/client/api.js')

    // 1. Definite HTTP 409 from Host in receiveCall rethrows directly and leaves stopFence clear.
    mocks.start.mockRejectedValueOnce(new LiveCallError('session unavailable', 'session', 409, undefined, 409))
    await live.start()
    expect(live.snapshot.phase).toBe('idle')
    expect(live.snapshot.errorKind).toBe('session')
    expect(live.snapshot.errorCode).toBeUndefined()
    expect(owner.stopFence.state).toBe('clear')

    // 2. Definite HTTP 401 rejecting pendingCall during initiateStop clears stopAction and stopFence.
    const pendingHttpReject = deferred<{ callToken: string }>()
    mocks.start.mockReturnValueOnce(pendingHttpReject.promise)
    const startWithStop = live.start()
    await settle()
    await live.stop()
    pendingHttpReject.reject(new LiveCallError('invalid key', 'auth', 401, 'API_KEY_INVALID', 401))
    await startWithStop
    await settle()
    expect(owner.stopFence.state).toBe('clear')

    // 3. Caller abort before response (cancelled: true, status: undefined) also leaves stopFence clear.
    const pendingAbort = deferred<{ callToken: string }>()
    mocks.start.mockReturnValueOnce(pendingAbort.promise)
    const abortedStart = live.start()
    await settle()
    await live.stop()
    pendingAbort.reject(new LiveCallError('Live voice request was cancelled.', 'network', undefined, undefined, undefined, true))
    await abortedStart
    await settle()
    expect(owner.stopFence.state).toBe('clear')

    // 4. Transport timeout without HTTP status STILL locks stopFence and emits CALL_STOP_UNCONFIRMED.
    mocks.start.mockRejectedValueOnce(new LiveCallError('Live voice request timed out after 40s', 'network'))
    await live.start()
    expect(live.snapshot.errorCode).toBe('CALL_STOP_UNCONFIRMED')
    expect(owner.stopFence.state).toBe('unknown')
    expect(mocks.stopSession).not.toHaveBeenCalled()

    // 5. Failed retryStop keeps stopFence unknown; succeeding retryStop reconciles by sessionId and unlocks start.
    mocks.stopSession.mockRejectedValueOnce(new LiveCallError('still offline', 'network'))
    await expect(live.retryStop()).rejects.toThrow('still offline')
    expect(owner.stopFence.state).toBe('unknown')
    expect(live.snapshot.errorCode).toBe('CALL_STOP_UNCONFIRMED')

    mocks.stopSession.mockResolvedValueOnce(undefined)
    await live.retryStop()
    expect(mocks.stopSession).toHaveBeenLastCalledWith('http-error-session')
    expect(owner.stopFence.state).toBe('clear')
    expect(live.snapshot.errorCode).toBeUndefined()

    const recovered = live.start()
    await settle()
    peerConnect.resolve(currentPeer)
    await settle()
    event({ type: 'ready' })
    await recovered
    expect(live.snapshot.phase).toBe('listening')
  })

  it('reconciles pendingCall timeout during stop via stopLiveSessionConfirmed and tokenStop when callToken arrives', async () => {
    const owner = new voiceSessionModule.LiveVoiceOwner()
    const live = owner.sessionOf('pending-stop-session')
    sessions.push(live)

    // 1. Stop during dial, then pendingCall rejects with transport timeout -> retryStop reconciles via sessionId.
    const timedOutDial = deferred<{ callToken: string }>()
    mocks.start.mockReturnValueOnce(timedOutDial.promise)
    const firstDial = live.start()
    await settle()
    await live.stop()
    timedOutDial.reject(new TypeError('dial socket dropped'))
    await firstDial
    await settle()
    expect(owner.stopFence.state).toBe('unknown')
    expect(mocks.stopSession).not.toHaveBeenCalled()

    mocks.stopSession.mockResolvedValueOnce(undefined)
    await live.retryStop()
    expect(mocks.stopSession).toHaveBeenCalledExactlyOnceWith('pending-stop-session')
    expect(owner.stopFence.state).toBe('clear')

    // 2. Stop during dial, pendingCall resolves with token, stopLiveCallConfirmed fails -> retryStop retries tokenStop.
    const lateDial = deferred<{ callToken: string }>()
    mocks.start.mockReturnValueOnce(lateDial.promise)
    mocks.stop.mockRejectedValueOnce(new Error('transient stop failure'))
    const secondDial = live.start()
    await settle()
    await live.stop()
    lateDial.resolve({ callToken: 'late-token-recover' })
    await secondDial
    await settle()
    expect(owner.stopFence.state).toBe('unknown')

    mocks.stop.mockResolvedValueOnce(undefined)
    await live.retryStop()
    expect(mocks.stop).toHaveBeenLastCalledWith('late-token-recover')
    expect(owner.stopFence.state).toBe('clear')
  })

  it('closes a late token independently instead of reusing an earlier unconfirmed stopAction', async () => {
    const owner = new voiceSessionModule.LiveVoiceOwner()
    const live = owner.sessionOf('late-token-chain')
    sessions.push(live)
    const starting = live.start()
    await settle()
    peerConnect.resolve(currentPeer)
    await settle()
    event({ type: 'ready' })
    await starting
    mocks.stop.mockRejectedValueOnce(new Error('old token stop failed'))
    await live.stop()
    expect(owner.stopFence.state).toBe('unknown')
    mocks.stop.mockRejectedValueOnce(new Error('new token stop failed'))
    const closeLate = Reflect.get(live, 'closeLateCall') as (token: string) => Promise<void>
    await expect(closeLate.call(live, 'new-late-token')).rejects.toThrow('new token stop failed')
    expect(mocks.stop).toHaveBeenCalledWith('fixture-token')
    expect(mocks.stop).toHaveBeenCalledWith('new-late-token')
    mocks.stop.mockResolvedValue(undefined)
    await live.retryStop()
    expect(owner.stopFence.state).toBe('clear')
  })

  it('preserves network failure diagnostics when /live/status fails instead of blaming auth configuration, and passes dial=1 on normal dial', async () => {
    mocks.status.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    const live = session()
    await live.start()
    expect(mocks.status).toHaveBeenCalledWith(expect.any(AbortSignal), false, true)
    expect(live.snapshot.phase).toBe('idle')
    expect(live.snapshot.errorKind).toBe('network')
    expect(live.snapshot.error).toContain('Failed to fetch')
    expect(live.snapshot.error).not.toContain('not configured')

    const { LiveCallError } = await import('../src/client/api.js')
    mocks.status.mockRejectedValueOnce(new LiveCallError('Live voice request failed (500)', 'network', 500))
    await live.start()
    expect(live.snapshot.errorKind).toBe('network')
    expect(live.snapshot.error).toContain('500')
    expect(live.snapshot.error).not.toContain('not configured')
  })
})
