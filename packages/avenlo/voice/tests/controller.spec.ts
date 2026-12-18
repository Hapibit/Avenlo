import { afterEach, describe, expect, it, vi } from 'vitest'
import { LiveCallRegistry } from '../src/controller.ts'
import { VoiceInputBuffer } from '../src/controller-helpers.ts'
import type { VoiceProvider, VoiceProviderEvents } from '../src/provider/types.ts'
import { createTestAgent } from './test-doubles.ts'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

async function createControllerFixture(options: { sessionOwned?: boolean; turnSettleMs?: number; turnContinuationMs?: number } = {}) {
  const built = createTestAgent('controller-spec-session')
  let events!: VoiceProviderEvents
  const cancelSpeech = vi.fn(async () => {})
  const provider: VoiceProvider = {
    kind: 'aliyun',
    status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
    start: async (_input, providerEvents) => {
      events = providerEvents
      return {
        kind: 'aliyun',
        callId: 'call-controller-spec',
        transport: 'aliyun-websocket',
        sessionOwned: options.sessionOwned ?? true,
        connect: async () => {},
        send: async () => {},
        sendAudio: async () => {},
        cancelSpeech,
        close: async () => {},
      }
    },
  }
  const registry = new LiveCallRegistry(() => built.agent, {
    aliyun: provider,
    ...(options.turnSettleMs === undefined ? {} : { turnSettleMs: options.turnSettleMs }),
    ...(options.turnContinuationMs === undefined ? {} : { turnContinuationMs: options.turnContinuationMs }),
  })
  const call = await registry.start({ sessionId: 'controller-spec-session' })
  return { call, events, followup: built.followup, cancelSpeech }
}

describe('VoiceInputBuffer continuation timer re-scheduling', () => {
  it('re-schedules remaining continuation ms directly without inflating back to 3000ms on open speechItem', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(10_000)
    const committed: string[] = []
    const buffer = new VoiceInputBuffer({
      t0: 10_000,
      turnContinuationMs: 3_000,
      isTerminated: () => false,
      getSpeechStoppedAt: () => undefined,
      onCommit: (pending) => {
        if (pending.final !== undefined) committed.push(pending.final.text)
      },
    })

    buffer.speechItem = 'seg-open'
    buffer.pending = { final: { id: 'seg-1', text: '测试终于通过。', observedAt: 10_000 } }
    buffer.speechActivityAt = 10_100
    buffer.settle(300)
    const initialEval = buffer.lastSemanticEvaluation
    expect(initialEval?.decision).toBe('complete')

    // At t = 13_000, timer fires with remaining = 10_100 + 3_000 - 13_000 = 100ms.
    // Must reschedule for 100ms (commit at t = 13_100), NOT pass 100ms back into resolveVoiceInputSettle (-> 3000ms).
    await vi.advanceTimersByTimeAsync(2_999)
    expect(committed).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(committed).toEqual([])
    expect(buffer.lastSemanticEvaluation).toBe(initialEval)

    await vi.advanceTimersByTimeAsync(99)
    expect(committed).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(committed).toEqual(['测试终于通过。'])
  })

  it('re-schedules remaining continuation ms directly without distoring 100ms via 0.55x or 1350ms on local resume', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(10_000)
    const committed: string[] = []
    const buffer = new VoiceInputBuffer({
      t0: 10_000,
      turnContinuationMs: 300,
      isTerminated: () => false,
      getSpeechStoppedAt: () => 9_900,
      onCommit: (pending) => {
        if (pending.final !== undefined) committed.push(pending.final.text)
      },
    })

    // Complete utterance tightens base 300ms -> 165ms; at t=10_165 remaining = 9_965 + 300 - 10_165 = 100ms.
    // Previously re-entering resolveVoiceInputSettle(100) clamped minSettleMs=150ms (delayed to 10_315).
    buffer.pending = { final: { id: 'seg-local', text: '测试终于通过。', observedAt: 10_000 } }
    buffer.speechActivityAt = 9_965
    buffer.settle(300)

    await vi.advanceTimersByTimeAsync(264)
    expect(committed).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(committed).toEqual(['测试终于通过。'])

    // Incomplete clause with turnContinuationMs = 1_500: initial settle is 1350ms; at t = 10_000 + 1350 + ... remaining = 100ms.
    // Must fire after 100ms, NOT re-inflate remaining=100ms back to incomplete floor 1350ms.
    const committedIncomplete: string[] = []
    const bufferIncomplete = new VoiceInputBuffer({
      t0: 10_000,
      turnContinuationMs: 1_500,
      isTerminated: () => false,
      getSpeechStoppedAt: () => 10_000,
      onCommit: (pending) => {
        if (pending.final !== undefined) committedIncomplete.push(pending.final.text)
      },
    })
    vi.setSystemTime(20_000)
    bufferIncomplete.pending = { final: { id: 'seg-inc', text: '先跑一下然后', observedAt: 20_000 } }
    bufferIncomplete.speechActivityAt = 19_950
    bufferIncomplete.settle(300)

    await vi.advanceTimersByTimeAsync(1_449)
    expect(committedIncomplete).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(committedIncomplete).toEqual(['先跑一下然后'])
  })
})

describe('LiveSessionController speechItem === null race handling', () => {
  it('promotes anonymous speechItem === null on handleSpeechProgress and commits cleanly without 3000ms lock', async () => {
    vi.useFakeTimers()
    const f = await createControllerFixture({ sessionOwned: true, turnSettleMs: 300, turnContinuationMs: 3_000 })
    try {
      f.events.onEvent({ type: 'user.speech.started' })
      f.events.onSpeechProgress?.('seg-anon-progress')
      f.events.onFinalTranscript?.('seg-anon-progress', '测试终于通过。')

      // Must settle near ~165ms (< 300ms), NOT lock into 3000ms continuation wait.
      await vi.advanceTimersByTimeAsync(300)
      expect(f.followup).toHaveBeenCalledTimes(1)
      expect(f.followup.mock.calls[0]?.[0].content).toEqual([{ type: 'text', text: '测试终于通过。' }])
    } finally {
      await f.call.close()
    }
  })

  it('clears anonymous speechItem === null when handleFinalTranscript arrives directly without progress or stopped', async () => {
    vi.useFakeTimers()
    const f = await createControllerFixture({ sessionOwned: true, turnSettleMs: 300, turnContinuationMs: 3_000 })
    try {
      f.events.onEvent({ type: 'user.speech.started' })
      f.events.onFinalTranscript?.('seg-anon-direct', '1）先运行测试。')

      await vi.advanceTimersByTimeAsync(300)
      expect(f.followup).toHaveBeenCalledTimes(1)
      expect(f.followup.mock.calls[0]?.[0].content).toEqual([{ type: 'text', text: '1）先运行测试。' }])

      // Late speech_stopped for the already-finalized anonymous segment must not duplicate or trigger extra work.
      f.events.onSpeechStopped?.('seg-anon-direct')
      await vi.advanceTimersByTimeAsync(3_500)
      expect(f.followup).toHaveBeenCalledTimes(1)
    } finally {
      await f.call.close()
    }
  })

  it('does not let a late final or progress for a closed segment clear an active anonymous speechItem === null window', async () => {
    vi.useFakeTimers()
    const f = await createControllerFixture({ sessionOwned: true, turnSettleMs: 300, turnContinuationMs: 3_000 })
    try {
      f.events.onEvent({ type: 'user.speech.started', itemId: 'seg-old' })
      f.events.onSpeechStopped?.('seg-old')
      // Next utterance starts without itemId -> speechItem = null.
      f.events.onEvent({ type: 'user.speech.started' })

      // Late progress/final for already-stopped 'seg-old' must preserve open speechItem = null window.
      f.events.onSpeechProgress?.('seg-old')
      f.events.onFinalTranscript?.('seg-old', '我想查一下，')
      await vi.advanceTimersByTimeAsync(750)
      expect(f.followup).not.toHaveBeenCalled()

      // New anonymous segment finishes -> commits combined utterance cleanly without 3000ms stall.
      f.events.onFinalTranscript?.('seg-new', '项目文档。')
      await vi.advanceTimersByTimeAsync(300)
      expect(f.followup).toHaveBeenCalledTimes(1)
      expect(f.followup.mock.calls[0]?.[0].content).toEqual([{ type: 'text', text: '我想查一下，项目文档。' }])
    } finally {
      await f.call.close()
    }
  })

  it('ignores speech progress when call is non-sessionOwned or already closed', async () => {
    const f = await createControllerFixture({ sessionOwned: false, turnSettleMs: 300 })
    f.events.onEvent({ type: 'user.speech.started' })
    f.events.onSpeechProgress?.('omni-seg')
    await f.call.close()
    f.events.onSpeechProgress?.('after-close')
    expect(f.followup).not.toHaveBeenCalled()
  })

  it('clears speechItem and settles in turnSettleMs when an empty final transcript arrives instead of locking 3000ms', async () => {
    vi.useFakeTimers()
    const f = await createControllerFixture({ sessionOwned: true, turnSettleMs: 300, turnContinuationMs: 3_000 })
    try {
      // 1. Named speech.started followed by whitespace-only breath transcript settles within 300ms (not 3000ms).
      f.events.onFinalTranscript?.('seg-1', '测试终于通过。')
      f.events.onEvent({ type: 'user.speech.started', itemId: 'seg-breath' })
      f.events.onFinalTranscript?.('seg-breath', '   ')

      await vi.advanceTimersByTimeAsync(300)
      expect(f.followup).toHaveBeenCalledTimes(1)
      expect(f.followup.mock.calls[0]?.[0].content).toEqual([{ type: 'text', text: '测试终于通过。' }])

      // 2. Anonymous speech.started (speechItem = null) followed by empty transcript settles cleanly too,
      // while a late empty transcript for an already-closed segment does NOT clear an active anonymous window.
      f.events.onFinalTranscript?.('seg-2', '帮我查一下日志。')
      f.events.onEvent({ type: 'user.speech.started' })
      f.events.onFinalTranscript?.('seg-breath', '') // already closed -> must NOT clear active anonymous window!
      await vi.advanceTimersByTimeAsync(400)
      expect(f.followup).toHaveBeenCalledTimes(1)

      f.events.onFinalTranscript?.('seg-anon-empty', '') // resolves active anonymous speechItem = null -> settles in <=300ms
      await vi.advanceTimersByTimeAsync(300)
      expect(f.followup).toHaveBeenCalledTimes(2)
      expect(f.followup.mock.calls[1]?.[0].content).toEqual([{ type: 'text', text: '帮我查一下日志。' }])
    } finally {
      await f.call.close()
    }
  })

  it('preserves ASR finalization grace on handleSpeechStopped while still flushing well before turnContinuationMs', async () => {
    vi.useFakeTimers()
    for (const sessionOwned of [true, false]) {
      const f = await createControllerFixture({ sessionOwned, turnSettleMs: 300, turnContinuationMs: 3_000 })
      try {
        f.events.onFinalTranscript?.('seg-main', '帮我看一下测试结果。')
        f.events.onEvent({ type: 'user.speech.started', itemId: 'seg-tail' })
        f.events.onSpeechStopped?.('seg-tail')

        // Still holds past typical 180ms remote ASR finalization latency so a 2-segment question is never cut off.
        await vi.advanceTimersByTimeAsync(180)
        expect(f.followup).not.toHaveBeenCalled()

        // Flushes cleanly within 500ms grace when no second transcript arrives (6x faster than 3000ms continuation).
        await vi.advanceTimersByTimeAsync(320)
        expect(f.followup).toHaveBeenCalledTimes(1)
      } finally {
        await f.call.close()
      }
    }
  })
})
