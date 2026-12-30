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

vi.mock('../src/client/api.js', async () => ({
  ...(await vi.importActual<typeof import('../src/client/api.js')>('../src/client/api.js')),
  fetchLiveStatus: vi.fn(async (_signal?: AbortSignal, skydive = false) => ({
    ...(skydive ? { skydive: true } : {}),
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
import { fetchLiveStatus, startLiveCall } from '../src/client/api.ts'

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

  it.each([
    [false, 'API_KEY_REQUIRED'],
    [true, 'API_KEY_REQUIRED'],
    [false, 'WORKSPACE_ID_REQUIRED'],
    [true, 'WORKSPACE_ID_REQUIRED'],
  ] as const)('preflights Skydive sharing=%s before audio and exposes %s', async (shareScreen, errorCode) => {
    const owner = new LiveVoiceOwner()
    const session = owner.sessionOf('preflight')
    vi.mocked(startLiveCall).mockClear()
    vi.mocked(fetchLiveStatus).mockResolvedValueOnce({
      skydive: true, ready: false, voices: [], defaultVoice: 'Tina',
      provider: { kind: 'aliyun', ready: false, errorCode },
    })
    try {
      await session.toggle({ skydive: true, shareScreen })
      expect(fetchLiveStatus).toHaveBeenLastCalledWith(expect.any(AbortSignal), true)
      expect(session.snapshot).toMatchObject({ phase: 'idle', errorCode, microphoneBlocked: false })
      expect(mocks.audioContextCtorCount).toBe(0)
      expect(mocks.peerOptions).toBeUndefined()
      expect(startLiveCall).not.toHaveBeenCalled()
      await session.start()
      expect(session.snapshot.phase).toBe('listening')
      expect(session.snapshot.errorCode).toBeUndefined()
    } finally { owner.dispose() }
  })

  it('ignores an ordinary status from an older host before opening audio', async () => {
    const owner = new LiveVoiceOwner()
    const session = owner.sessionOf('old-host')
    vi.mocked(fetchLiveStatus).mockResolvedValueOnce({
      ready: true, voices: [], defaultVoice: 'Tina', provider: { kind: 'aliyun', ready: true },
    })
    try {
      await session.toggle({ skydive: true })
      expect(session.snapshot.errorCode).toBe('SKYDIVE_REALTIME_REQUIRED')
      expect(mocks.audioContextCtorCount).toBe(0)
    } finally { owner.dispose() }
  })

  it('requires explicit confirmation from the host before connecting a Skydive microphone', async () => {
    const owner = new LiveVoiceOwner()
    const session = owner.sessionOf('sky')
    try {
      await session.toggle({ skydive: true, shareScreen: false })
      expect(vi.mocked(startLiveCall).mock.lastCall?.[0]).toMatchObject({ skydive: true, shareScreen: false })
      expect(session.snapshot.phase).toBe('idle')
      expect(mocks.peerOptions).toBeUndefined()
      expect(mocks.stopConfirmed).toHaveBeenCalledTimes(1)
      await session.start()
      expect(vi.mocked(startLiveCall).mock.lastCall?.[0]).not.toHaveProperty('skydive')
      expect(mocks.peerOptions).toBeDefined()
    } finally { owner.dispose() }
  })

  it('accepts an OpenAI-compatible voice provider configuration for Skydive', async () => {
    const owner = new LiveVoiceOwner()
    vi.mocked(fetchLiveStatus).mockResolvedValueOnce({
      skydive: true, ready: true, voices: [], defaultVoice: 'alloy', provider: { kind: 'openai-compatible', ready: true },
    })
    vi.mocked(startLiveCall).mockClear()
    vi.mocked(startLiveCall).mockResolvedValueOnce({
      callToken: 'openai-sky-token-1',
      callId: 'openai-sky-1',
      voice: 'alloy',
      transport: 'aliyun-websocket',
      audioPath: '/plugins/avenlo-voice/audio?call=openai-sky-token-1',
      skydive: true,
      shareScreen: false,
    })
    try {
      const session = owner.sessionOf('local-only')
      await session.toggle({ skydive: true, shareScreen: false })
      expect(vi.mocked(startLiveCall).mock.lastCall?.[0]).toMatchObject({ skydive: true, shareScreen: false })
      expect(session.snapshot.errorCode).toBeUndefined()
    } finally { owner.dispose() }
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

  it('blocks Skydive cross-surface dials with CALL_BUSY while allowing chat <-> pet conversation handoff across sessions', async () => {
    const owner = new LiveVoiceOwner()
    try {
      const chatA = owner.sessionOf('chat-a')
      const chatB = owner.sessionOf('chat-b')
      const skydive = owner.sessionOf('avenloSkydive1')
      const pet = owner.sessionOf('pet-session')

      // setVoice propagates through voiceHub to sibling idle sessions.
      chatA.setVoice('Momo')
      expect(chatA.snapshot.voice).toBe('Momo')
      expect(chatB.snapshot.voice).toBe('Momo')
      expect(skydive.snapshot.voice).toBe('Momo')

      // Active chat call blocks Skydive with CALL_BUSY without mutating rejected session callOwner.
      await chatA.start()
      expect(chatA.snapshot.phase).toBe('listening')
      expect(pet.callOwner).toBe('chat')
      await skydive.start({ skydive: true, shareScreen: true })
      expect(skydive.snapshot).toMatchObject({ phase: 'idle', errorCode: 'CALL_BUSY' })
      expect(skydive.callOwner).toBe('chat')

      // Conversation handoff: chat -> pet stops chatA before connecting pet-session.
      await pet.start({ pet: true, petId: 'pet-1' })
      expect(chatA.snapshot.phase).toBe('idle')
      expect(pet.snapshot.phase).toBe('listening')
      expect(pet.callOwner).toBe('pet')

      // Active pet call also blocks Skydive with CALL_BUSY.
      await skydive.start({ skydive: true, shareScreen: true })
      expect(skydive.snapshot).toMatchObject({ phase: 'idle', errorCode: 'CALL_BUSY' })

      // Conversation handoff: pet -> chat stops pet-session before connecting chatB (no CALL_BUSY, no dual call).
      await chatB.start()
      expect(pet.snapshot.phase).toBe('idle')
      expect(chatB.snapshot.phase).toBe('listening')
      expect(chatB.snapshot.errorCode).toBeUndefined()
      await chatB.stop()

      // Failed closeSkydiveCall keeps retry ownership until stopConfirmed succeeds.
      vi.mocked(startLiveCall).mockResolvedValueOnce({
        callToken: 'sky-token-1',
        callId: 'sky-1',
        voice: 'Tina',
        transport: 'aliyun-websocket',
        audioPath: '/plugins/avenlo-voice/audio?call=sky-token-1',
        skydive: true,
        shareScreen: true,
      })
      await skydive.start({ skydive: true, shareScreen: true })
      expect(skydive.snapshot.phase).toBe('listening')
      mocks.stopConfirmed.mockRejectedValueOnce(new Error('host unreachable'))
      await expect(owner.closeSkydiveCall('avenloSkydive1')).rejects.toThrow('host unreachable')
      expect(owner.get('avenloSkydive1')).toBe(skydive)
      mocks.stopConfirmed.mockResolvedValueOnce(undefined)
      await owner.closeSkydiveCall('avenloSkydive1')
      expect(owner.get('avenloSkydive1')).toBeUndefined()
    } finally {
      owner.dispose()
    }
  })

  it('aborts a connecting chat session before dialing a replacement chat session', async () => {
    const owner = new LiveVoiceOwner()
    try {
      const chatA = owner.sessionOf('chat-connect-a')
      const chatB = owner.sessionOf('chat-connect-b')
      let releaseStatusA: (() => void) | undefined
      vi.spyOn(chatA, 'refreshStatus').mockImplementationOnce(() => new Promise<void>((resolve) => { releaseStatusA = resolve }))
      const dialA = chatA.start()
      expect(chatA.snapshot.phase).toBe('connecting')
      const dialB = chatB.start()
      await Promise.resolve()
      expect(chatA.snapshot.phase).toBe('idle')
      releaseStatusA?.()
      await Promise.all([dialA, dialB])
      expect(chatB.snapshot.phase).toBe('listening')
      await chatB.stop()
    } finally {
      owner.dispose()
    }
  })

  it('arbitrates concurrent B + C conversation dials during A teardown so at most one AudioContext opens', async () => {
    const owner = new LiveVoiceOwner()
    try {
      const a = owner.sessionOf('race-a')
      const b = owner.sessionOf('race-b')
      const c = owner.sessionOf('race-c')
      const skydive = owner.sessionOf('race-skydive')

      await a.start()
      expect(a.snapshot.phase).toBe('listening')
      mocks.audioContextCtorCount = 0

      let releaseStopA: () => void = () => {}
      const stopGate = new Promise<void>((resolve) => { releaseStopA = resolve })
      const origStopA = a.stop.bind(a)
      vi.spyOn(a, 'stop').mockImplementationOnce(async () => {
        await stopGate
        await origStopA()
      })

      const dialB = b.start()
      const dialC = c.start()
      await Promise.resolve()

      // Cross-surface Skydive dial during in-flight conversation handoff is rejected with CALL_BUSY.
      await skydive.start({ skydive: true, shareScreen: true })
      expect(skydive.snapshot).toMatchObject({ phase: 'idle', errorCode: 'CALL_BUSY' })

      releaseStopA()
      await Promise.all([dialB, dialC])

      expect(mocks.audioContextCtorCount).toBe(1)
      expect(a.snapshot.phase).toBe('idle')
      expect(b.snapshot.phase).toBe('idle')
      expect(c.snapshot.phase).toBe('listening')
      await c.stop()
    } finally {
      owner.dispose()
    }
  })

  it('blocks concurrent B + C dials with zero AudioContexts while A hangup stopFence is still pending', async () => {
    const owner = new LiveVoiceOwner()
    try {
      const a = owner.sessionOf('hangup-a')
      const b = owner.sessionOf('hangup-b')
      const c = owner.sessionOf('hangup-c')

      await a.start()
      expect(a.snapshot.phase).toBe('listening')
      mocks.audioContextCtorCount = 0

      let releaseRemoteStop: () => void = () => {}
      const remoteStopGate = new Promise<void>((resolve) => { releaseRemoteStop = resolve })
      mocks.stopConfirmed.mockImplementationOnce(async () => {
        await remoteStopGate
      })

      const hangupA = a.stop()
      expect(a.snapshot.phase).toBe('idle')
      expect(owner.activity.stopState).toBe('pending')

      await Promise.all([b.start(), c.start({ pet: true })])
      expect(mocks.audioContextCtorCount).toBe(0)
      expect(b.snapshot).toMatchObject({ phase: 'idle', errorCode: 'CALL_STOP_UNCONFIRMED' })
      expect(c.snapshot).toMatchObject({ phase: 'idle', errorCode: 'CALL_STOP_UNCONFIRMED' })

      releaseRemoteStop()
      await hangupA
      expect(owner.activity.stopState).toBe('clear')
    } finally {
      owner.dispose()
    }
  })
})
