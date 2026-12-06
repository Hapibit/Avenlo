// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LiveUiEvent } from '../src/events.ts'

const mocks = vi.hoisted(() => ({
  stopEvents: vi.fn(),
  stopPlayback: vi.fn(),
  closePeer: vi.fn(),
  peerOptions: undefined as undefined | { onInputLevel?: (level: number) => void },
  audioContextCtorCount: 0,
  stopConfirmed: vi.fn(async (_token: string) => {}),
  onSseEvent: undefined as undefined | ((event: LiveUiEvent) => void),
}))

vi.mock('../src/client/api.js', () => ({
  LiveCallError: class LiveCallError extends Error {
    constructor(message: string, readonly kind = 'unknown') { super(message) }
  },
  fetchLiveStatus: vi.fn(async () => ({
    ready: true,
    transport: 'aliyun-websocket',
    voices: [],
    defaultVoice: 'Tina',
    voiceId: 'Tina',
    provider: { kind: 'aliyun', ready: true, voiceId: 'Tina' },
  })),
  startLiveCall: vi.fn(async () => ({
    callToken: 'call-token-1',
    callId: 'call-1',
    voice: 'Tina',
    transport: 'aliyun-websocket',
    audioPath: '/plugins/avenlo-voice/audio?call=call-token-1',
  })),
  subscribeLiveEvents: vi.fn((_token: string, listener: (event: LiveUiEvent) => void) => {
    mocks.onSseEvent = listener
    return mocks.stopEvents
  }),
  stopLiveCallConfirmed: mocks.stopConfirmed,
  stopLiveSessionConfirmed: vi.fn(async (_sessionId: string) => {}),
  cancelLiveSpeech: vi.fn(async () => {}),
}))

vi.mock('../src/client/aliyun.js', () => ({
  createAliyunPeer: vi.fn(async (opts: { onInputLevel?: (level: number) => void }) => {
    mocks.peerOptions = opts
    mocks.onSseEvent?.({ type: 'ready' })
    return {
      localStream: {} as MediaStream,
      captureLabel: 'Mock Mic',
      isMicrophoneUsable: () => true,
      setMuted: () => {},
      clearPlayback: () => {},
      close: mocks.closePeer,
    }
  }),
}))

class FixtureAudioContext extends EventTarget {
  readonly state = 'running'
  constructor() {
    super()
    mocks.audioContextCtorCount += 1
  }
  close = async (): Promise<void> => { mocks.stopPlayback() }
}

import { chooseStoredVoice, LiveVoiceOwner } from '../src/client/session.ts'

describe('LiveVoiceOwner and LiveClientSession teardown', () => {
  beforeEach(() => {
    window.localStorage.clear()
    vi.stubGlobal('AudioContext', FixtureAudioContext)
    mocks.stopEvents.mockClear()
    mocks.stopPlayback.mockClear()
    mocks.closePeer.mockClear()
    mocks.peerOptions = undefined
    mocks.audioContextCtorCount = 0
    mocks.stopConfirmed.mockClear()
    mocks.onSseEvent = undefined
  })

  afterEach(() => {
    window.localStorage.clear()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('unsubscribes disposed sessions from stored voice broadcasts', () => {
    chooseStoredVoice('Tina')
    const owner = new LiveVoiceOwner()
    const session = owner.sessionOf('session-1')
    const seenVoices: string[] = []
    session.subscribe((state) => { seenVoices.push(state.voice) })
    expect(session.snapshot.voice).toBe('Tina')

    owner.dispose()
    const countAfterDispose = seenVoices.length
    chooseStoredVoice('Momo')

    expect(session.snapshot.voice).toBe('Tina')
    expect(seenVoices).toHaveLength(countAfterDispose)
  })

  it('stops active calls, media peers, and SSE subscriptions when owner disposes', async () => {
    const owner = new LiveVoiceOwner()
    const session = owner.sessionOf('session-active')
    await session.start()
    expect(session.snapshot.phase).toBe('listening')

    owner.dispose()
    await Promise.resolve()
    await Promise.resolve()

    expect(session.snapshot.phase).toBe('idle')
    expect(mocks.audioContextCtorCount).toBe(1)
    expect(typeof mocks.peerOptions?.onInputLevel).toBe('function')
    expect(mocks.stopEvents).toHaveBeenCalledTimes(1)
    expect(mocks.stopPlayback).toHaveBeenCalledTimes(1)
    expect(mocks.closePeer).toHaveBeenCalledTimes(1)
    expect(mocks.stopConfirmed).toHaveBeenCalledWith('call-token-1')
  })
})
