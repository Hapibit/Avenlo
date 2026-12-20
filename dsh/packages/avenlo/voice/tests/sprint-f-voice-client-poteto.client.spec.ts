// @vitest-environment jsdom
/**
 * Sprint F Wave F2 (Poteto Rule 2: RED-before-GREEN) client voice regressions:
 * - P2-Voice-1a: repeated WS flapping hits rolling reconnect cycle cap instead of looping indefinitely
 * - P2-Voice-2: switching chat->chat stops the previous chat session BEFORE opening the new session's AudioContext/dial
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
  stopSession: vi.fn(),
  subscribe: vi.fn<(_token: string, callback: (value: unknown) => void) => () => void>(),
  peer: vi.fn(),
}))

vi.mock('../src/client/api.js', () => {
  class LiveCallError extends Error {
    readonly kind: string
    readonly code?: string | undefined
    constructor(message: string, kind = 'unknown', _upstream?: number, code?: string) {
      super(message)
      this.name = 'LiveCallError'
      this.kind = kind
      this.code = code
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

import { LiveVoiceOwner } from '../src/client/session.ts'

async function settle(): Promise<void> {
  for (let i = 0; i < 30; i++) await Promise.resolve()
}

describe('Sprint F Wave F2 Client Voice Poteto Regressions (P2-Voice-1a + P2-Voice-2)', () => {
  const originalAudioContext = globalThis.AudioContext
  let audioContextEvents: string[] = []

  beforeEach(() => {
    vi.useFakeTimers()
    audioContextEvents = []
    mocks.status.mockReset().mockResolvedValue({
      ready: true,
      provider: { kind: 'aliyun', ready: true, hasKey: true, voices: ['Cherry'] },
      defaultVoice: 'Cherry',
    })
    mocks.start.mockReset()
    mocks.stop.mockReset().mockResolvedValue({ outcome: 'confirmed' })
    mocks.stopSession.mockReset().mockResolvedValue({ outcome: 'confirmed' })
    mocks.subscribe.mockReset()
    mocks.peer.mockReset()

    class FakeAudioContext {
      state = 'running'
      constructor() { audioContextEvents.push('audio-open') }
      addEventListener(): void {}
      removeEventListener(): void {}
      resume(): Promise<void> { return Promise.resolve() }
      close(): Promise<void> { audioContextEvents.push('audio-close'); return Promise.resolve() }
    }
    vi.stubGlobal('AudioContext', FakeAudioContext)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.stubGlobal('AudioContext', originalAudioContext)
    vi.restoreAllMocks()
  })

  it('P2-Voice-1a: stops active call once rolling WS flap reconnect cap is exceeded instead of resetting attempts forever', async () => {
    let emitEvent: ((ev: unknown) => void) | undefined
    mocks.subscribe.mockImplementation((_tok, cb) => { emitEvent = cb; return () => {} })
    mocks.start.mockResolvedValue({
      callId: 'flap-call-1',
      callToken: 'flap-tok-1',
      transport: 'aliyun-websocket',
      voice: 'Cherry',
    })
    let peerOnClose: ((reason: string, detail?: { code?: number; serverClosed?: boolean }) => void) | undefined
    const reconnectSocket = vi.fn(async () => {})
    mocks.peer.mockImplementation(async (opts: { onClose?: typeof peerOnClose }) => {
      peerOnClose = opts.onClose
      return {
        captureLabel: 'mic',
        isMicrophoneUsable: () => true,
        setMuted: () => {},
        clearPlayback: () => {},
        reportPlaybackDrained: () => {},
        reconnectSocket,
        close: () => {},
      }
    })

    const owner = new LiveVoiceOwner()
    const live = owner.sessionOf('sess-flap')
    const starting = live.start()
    await settle()
    emitEvent?.({ type: 'ready' })
    await starting
    expect(live.snapshot.phase).toBe('listening')

    // Simulate 8 consecutive flaps (each connects, then drops 1s later) within 15s -> MUST stop instead of looping forever!
    for (let i = 0; i < 8; i++) {
      if (live.snapshot.phase === 'idle') break
      peerOnClose?.('阿里云音频通道已断开（1006）', { code: 1006, serverClosed: false })
      await vi.advanceTimersByTimeAsync(1_000)
      await settle()
    }
    expect(live.snapshot.phase).toBe('idle')
    expect(mocks.stop).toHaveBeenCalledWith('flap-tok-1')
    owner.dispose()
  })

  it('P2-Voice-2: chat->chat switch stops old chat session BEFORE opening AudioContext for the new session', async () => {
    const timeline: string[] = []
    let emitA: ((ev: unknown) => void) | undefined
    let emitB: ((ev: unknown) => void) | undefined
    mocks.subscribe
      .mockImplementationOnce((_tok, cb) => { emitA = cb; return () => {} })
      .mockImplementationOnce((_tok, cb) => { emitB = cb; return () => {} })
    mocks.start
      .mockResolvedValueOnce({ callId: 'cA', callToken: 'tok-A', transport: 'aliyun-websocket', voice: 'Cherry' })
      .mockResolvedValueOnce({ callId: 'cB', callToken: 'tok-B', transport: 'aliyun-websocket', voice: 'Cherry' })
    mocks.stop.mockImplementation(async (tok: string) => {
      timeline.push(`stop:${tok}`)
      return { outcome: 'confirmed' }
    })
    mocks.peer.mockImplementation(async () => ({
      captureLabel: 'mic',
      isMicrophoneUsable: () => true,
      setMuted: () => {},
      clearPlayback: () => {},
      reportPlaybackDrained: () => {},
      close: () => { timeline.push('peer-close') },
    }))

    const owner = new LiveVoiceOwner()
    const sessA = owner.sessionOf('chat-a')
    const sessB = owner.sessionOf('chat-b')

    const startA = sessA.start()
    await settle()
    emitA?.({ type: 'ready' })
    await startA
    expect(sessA.snapshot.phase).toBe('listening')

    timeline.length = 0
    audioContextEvents.length = 0
    const origClose = globalThis.AudioContext
    class TrackedAudioContext extends origClose {
      constructor() {
        super()
        timeline.push('new-audio-open')
      }
    }
    vi.stubGlobal('AudioContext', TrackedAudioContext)

    const startB = sessB.start()
    await settle()
    emitB?.({ type: 'ready' })
    await startB

    // Old chat-a peer/stop MUST finish BEFORE new-audio-open for chat-b!
    const stopIdx = timeline.indexOf('stop:tok-A')
    const openIdx = timeline.indexOf('new-audio-open')
    expect(stopIdx).toBeGreaterThanOrEqual(0)
    expect(openIdx).toBeGreaterThan(stopIdx)
    owner.dispose()
  })
})
