import { EventEmitter } from 'node:events'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { attachWebRtcControlBridge, type AudioSocket } from '../src/controller-helpers.ts'
import { LiveCallRegistry } from '../src/controller.ts'
import {
  classifySkydiveInstantKeyOrScroll,
} from '../src/skydive-reflex.ts'
import {
  parseVoiceWebRtcStreamViewport,
  UtteranceLifecycleMachine,
} from '../src/utterance-lifecycle.ts'
import type { VoiceProvider, VoiceProviderEvents, VoiceProviderSession } from '../src/provider/types.ts'

afterEach(() => {
  vi.useRealTimers()
})

describe('Phase B Skydive Voice Refactor (P1-VOICE-1, P0-MM-1)', () => {
  it('routes named clicks to Route B and keeps negation out of Route A reflexes', () => {
    expect(classifySkydiveInstantKeyOrScroll('点击一下设置')).toBeUndefined()
    expect(classifySkydiveInstantKeyOrScroll('千万别按esc')).toBeUndefined()
    expect(classifySkydiveInstantKeyOrScroll('往左')).toEqual({ kind: 'key', key: 'ArrowLeft', label: '左' })
  })

  it('parseVoiceWebRtcStreamViewport round-trips encodedFrameSize and encodedContentRect metadata', () => {
    const rawViewport = {
      displayId: 'display-1610',
      physicalBounds: { x: 0, y: 0, width: 2560, height: 1600 },
      logicalBounds: { x: 0, y: 0, width: 1707, height: 1067 },
      dpiScale: 1.5,
      captureEpoch: 2,
      encodedFrameSize: { width: 1280, height: 720 },
      encodedContentRect: { left: 0.05, top: 0, width: 0.9, height: 1 },
    }
    expect(parseVoiceWebRtcStreamViewport(rawViewport)).toEqual(rawViewport)
  })

  it('P1-VOICE-1: UtteranceLifecycleMachine enforces atomic claimDispatch and ignores noise partials', () => {
    const machine = new UtteranceLifecycleMachine()

    // 1. Atomic single-winner claimDispatch rejects concurrent second lane
    expect(machine.claimDispatch('utt-1', 1, 'local_reflex')).toBe(true)
    expect(machine.state).toMatchObject({ phase: 'dispatched', utteranceId: 'utt-1', token: 1, lane: 'local_reflex' })
    expect(machine.claimDispatch('utt-1', 2, 'agent')).toBe(false)

    // Releasing strictly on explicit zero-input fallback with matching token allows next lane to claim
    machine.releaseClaimForFallback('utt-1', 999) // wrong token -> ignored
    expect(machine.isDispatchClaimed('utt-1')).toBe(true)
    machine.releaseClaimForFallback('utt-1', 1)
    expect(machine.isDispatchClaimed('utt-1')).toBe(false)
    expect(machine.claimDispatch('utt-1', 2, 'agent')).toBe(true)

    // 2. Noise partial is ignored; real speech partial transitions to asr_partial without freezing
    machine.promoteToAsrPartial('utt-cough', '嗯')
    expect(machine.state).toMatchObject({ phase: 'dispatched', utteranceId: 'utt-1' })
    machine.promoteToAsrPartial('utt-real', '帮我打开')
    expect(machine.state).toMatchObject({ phase: 'asr_partial', utteranceId: 'utt-real', text: '帮我打开' })
  })

  it('P1-VOICE-1 & P0-MM-1: LiveCallSession never freezes/interrupts control on raw VAD onset or noise and relays webrtc-viewport', async () => {
    vi.useFakeTimers()
    const hostCtx = new Context()
    const freezeDispatch = vi.fn(() => true)
    const resumeDispatch = vi.fn(() => true)
    const interruptForRedirect = vi.fn(() => true)
    const clearSkydiveSpeculation = vi.fn()
    const setWebRtcViewport = vi.fn()
    hostCtx.provide('avenloDesktopPulse' as never, {
      current: () => ({ enabled: true, category: 'desktop', paused: false, continuousCategoryMs: 0 }),
      freezeDispatch,
      resumeDispatch,
      interruptForRedirect,
      clearSkydiveSpeculation,
      setWebRtcViewport,
      prewarmSkydivePerception: vi.fn(),
      releaseSkydiveLease: vi.fn(),
    } as never)

    let providerEvents!: VoiceProviderEvents
    const providerSession: VoiceProviderSession = {
      callId: 'call-phase-b-voice',
      kind: 'aliyun',
      transport: 'aliyun-webrtc',
      connect: vi.fn(async () => {}),
      send: vi.fn(async () => {}),
      sendAudio: vi.fn(async () => {}),
      cancelSpeech: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    }
    const provider: VoiceProvider = {
      kind: 'aliyun',
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, events) => {
        providerEvents = events
        return providerSession
      },
    }

    const agentCtx = new Context()
    const fakeAgent = {
      ctx: agentCtx,
      status: 'idle' as const,
      session: { id: 'sess-voice-pb', append: vi.fn() },
      inbox: { remove: vi.fn() },
      followup: vi.fn(),
      steer: vi.fn(),
    }
    const registry = new LiveCallRegistry(() => fakeAgent as never, {
      ctx: hostCtx,
      aliyun: provider,
      turnSettleMs: 0,
    })

    const call = await registry.start({ sessionId: 'sess-voice-pb', skydive: true, transport: 'aliyun-webrtc' })
    try {
      // 1. Attach WebRTC control bridge and relay webrtc-viewport -> observation setWebRtcViewport
      const fakeSocket = new EventEmitter() as EventEmitter & AudioSocket
      fakeSocket.send = vi.fn()
      fakeSocket.close = vi.fn()
      await call.attachAudio?.(fakeSocket as never)
      const vp = {
        displayId: '2002',
        physicalBounds: { x: 1920, y: 0, width: 2560, height: 1440 },
        logicalBounds: { x: 1920, y: 0, width: 2560, height: 1440 },
        dpiScale: 1,
        captureEpoch: 2,
      }
      expect(parseVoiceWebRtcStreamViewport(vp)).toEqual(vp)
      fakeSocket.emit('message', JSON.stringify({ type: 'webrtc-viewport', viewport: vp }), false)
      expect(setWebRtcViewport).toHaveBeenCalledWith('sess-voice-pb', vp)

      // 2. Raw VAD start, noise final, and partial ASR never freeze or interrupt desktop control.
      providerEvents.onEvent({ type: 'user.speech.started', itemId: 'item-cough' })
      expect(freezeDispatch).not.toHaveBeenCalled()
      expect(interruptForRedirect).not.toHaveBeenCalled()

      providerEvents.onFinalTranscript?.('item-cough', '嗯')
      expect(resumeDispatch).not.toHaveBeenCalled()
      expect(interruptForRedirect).not.toHaveBeenCalled()

      providerEvents.onEvent({ type: 'user.speech.started', itemId: 'item-cmd' })
      providerEvents.onEvent({
        type: 'input_transcript.added',
        item: { itemId: 'item-cmd', text: '点击设置', snapshot: true },
      })
      vi.advanceTimersByTime(2000)
      expect(freezeDispatch).not.toHaveBeenCalled()
      expect(interruptForRedirect).not.toHaveBeenCalled()
    } finally {
      await call.close()
      expect(setWebRtcViewport).toHaveBeenLastCalledWith('sess-voice-pb', null)
      await hostCtx.fiber.dispose()
      await agentCtx.fiber.dispose()
    }
  })

  it('attachWebRtcControlBridge ignores malformed webrtc-viewport frames safely', () => {
    const sock = new EventEmitter() as EventEmitter & AudioSocket
    const onWebRtcViewport = vi.fn()
    const bridge = attachWebRtcControlBridge({
      socket: sock as never,
      onOpen: () => {},
      onEvent: () => {},
      onWebRtcViewport,
      onClose: () => {},
    })
    sock.emit('data', JSON.stringify({ type: 'webrtc-viewport', viewport: { displayId: '', dpiScale: -1 } }))
    expect(onWebRtcViewport).not.toHaveBeenCalled()
    bridge.detach()
  })
})
